"""Lucene 9.12 comparator over the same persisted analyzer tokens as the prototype."""
import argparse
import base64
import hashlib
import json
import os
import subprocess
import time
from pathlib import Path
from comparator_common import memory, read_inputs, sha256, summarize, token_text, write_json

PINNED = {
    "lucene-core-9.12.0.jar": "6c7b774b75cd8f369e246f365a47caa54ae991cae6afa49c7f339e9921ca58a0",
    "lucene-analysis-common-9.12.0.jar": "8c79d8741f711cc6d7501805b03f7b5f505805d09cab1beb95f0be24b6d27655",
}
def encode(text):
    return base64.b64encode(text.encode()).decode()

def prepare(directory, output, manifest, queries, inputs):
    receipt_path = output / "preparation.json"
    if receipt_path.exists() and (output / "corpus.tsv").exists() and (output / "queries.tsv").exists():
        receipt = json.loads(receipt_path.read_text())
        if receipt["tokenFileSha256"] == manifest["tokenFileSha256"] and receipt["queryFileSha256"] == inputs["queryFileSha256"]:
            return receipt
    start, cpu = time.perf_counter(), time.process_time()
    digest, transport_digest = hashlib.sha256(), hashlib.sha256()
    documents, total_tokens, longest, empty, last_id = 0, 0, 0, 0, None
    with (directory / "tokens.jsonl").open("rb") as source, (output / "corpus.tsv").open("wb") as target:
        for raw in source:
            digest.update(raw); row = json.loads(raw); identifier = row["id"]
            if last_id is not None and identifier <= last_id:
                raise ValueError("Saved token IDs must be in ascending order")
            last_id = identifier
            title, body = row["titleTokens"], row["bodyTokens"]
            title_text, body_text = token_text(title), token_text(body)
            longest = max(longest, max((len(token.encode()) for token in title + body), default=0))
            if longest > 32766:
                raise ValueError("Saved token exceeds Lucene's 32766-byte term limit; none was silently omitted")
            count = len(title) + len(body); total_tokens += count; empty += not count; documents += 1
            serialized = ("\t".join((encode(identifier), encode(title_text), encode(body_text))) + "\n").encode()
            target.write(serialized); transport_digest.update(serialized)
    if digest.hexdigest() != manifest["tokenFileSha256"] or documents != manifest["documents"] or total_tokens != manifest["tokens"]:
        raise ValueError("Saved token file differs from its manifest")
    with (output / "queries.tsv").open("w") as target:
        for query in queries:
            target.write(encode(query["id"]) + "\t" + encode(token_text(query["tokens"])) + "\n")
    receipt = {
        "tokenFileSha256": digest.hexdigest(), "queryFileSha256": inputs["queryFileSha256"],
        "transportSha256": transport_digest.hexdigest(), "transportBytes": (output / "corpus.tsv").stat().st_size,
        "queryTransportSha256": sha256(output / "queries.tsv"), "documents": documents, "tokens": total_tokens,
        "longestTokenBytes": longest, "zeroTokenDocuments": empty,
        "prepareMs": (time.perf_counter() - start) * 1000, "prepareCpuMs": (time.process_time() - cpu) * 1000,
        "memory": memory(), "description": "JSON decoding, exact-token separator/Base64 transport, and hashes; no analysis",
    }
    write_json(receipt_path, receipt)
    return receipt

def compile_runner(output, dependencies):
    jars, hashes = [], {}
    for name, expected in PINNED.items():
        jar = dependencies / name; actual = sha256(jar)
        if actual != expected:
            raise ValueError("Pinned Lucene dependency differs: " + name)
        jars.append(jar); hashes[name] = actual
    source = Path(__file__).with_name("LuceneReal.java")
    classes = output / "classes"; classes.mkdir(exist_ok=True)
    classpath = os.pathsep.join(map(str, jars)); receipt_path = output / "compile.json"
    if receipt_path.exists() and (classes / "LuceneReal.class").exists():
        receipt = json.loads(receipt_path.read_text())
        if receipt["sourceSha256"] == sha256(source) and receipt["dependencySha256"] == hashes:
            return str(classes) + os.pathsep + classpath, receipt
    start = time.perf_counter()
    result = subprocess.run(["javac", "-cp", classpath, "-d", str(classes), str(source)], capture_output=True, text=True)
    (output / "compile.log").write_text(result.stdout + result.stderr); result.check_returncode()
    receipt = {"sourceSha256": sha256(source), "dependencySha256": hashes,
               "compileMs": (time.perf_counter() - start) * 1000,
               "javac": subprocess.run(["javac", "-version"], capture_output=True, text=True, check=True).stdout.strip()}
    write_json(receipt_path, receipt)
    return str(classes) + os.pathsep + classpath, receipt

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("analyzed", type=Path); parser.add_argument("output", type=Path)
    parser.add_argument("--dependencies", type=Path, required=True)
    parser.add_argument("--phase", choices=("prepare", "build", "query", "all", "inspect"), default="all")
    parser.add_argument("--schedule", choices=("shared-reader", "fresh-repeat", "both"), default="both")
    parser.add_argument("--repetitions", type=int, default=2); parser.add_argument("--limit", type=int, default=100)
    parser.add_argument("--ram-buffer-mib", type=float, default=128); parser.add_argument("--max-heap", default="4g")
    args = parser.parse_args()
    directory, output = args.analyzed.resolve(), args.output.resolve(); output.mkdir(parents=True, exist_ok=True)
    manifest, queries, inputs = read_inputs(directory)
    preparation = prepare(directory, output, manifest, queries, inputs)
    if args.phase == "prepare":
        print(json.dumps(preparation)); return
    classpath, compilation = compile_runner(output, args.dependencies.resolve())
    built = None
    if args.phase in ("query", "inspect"):
        built = json.loads((output / "build.json").read_text())
        if built["inputs"]["tokenFileSha256"] != inputs["tokenFileSha256"]:
            raise ValueError("Lucene index belongs to another token export")
    result_path = output / ("java-" + args.phase + ".json")
    command = ["java", "-Xmx" + args.max_heap, "-cp", classpath, "LuceneReal", args.phase,
               str(output / "corpus.tsv"), str(output / "queries.tsv"), str(output / "index"), str(result_path),
               str(args.repetitions), str(args.limit), str(args.ram_buffer_mib), args.schedule]
    started = time.perf_counter()
    with (output / ("run-" + args.phase + ".log")).open("w") as log:
        process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        for line in process.stdout:
            log.write(line); log.flush(); print(line, end="", flush=True)
        if process.wait():
            raise subprocess.CalledProcessError(process.returncode, command)
    process_ms = (time.perf_counter() - started) * 1000
    report = json.loads(result_path.read_text())
    if "build" in report:
        if report["build"]["documents"] != manifest["documents"] or report["build"]["tokens"] != manifest["tokens"]:
            raise ValueError("Lucene build counts differ from the persisted tokens")
        built = {"build": report["build"], "inputs": inputs, "preparation": preparation, "compilation": compilation,
                 "maxHeap": args.max_heap, "javaProcessMs": process_ms}
        write_json(output / "build.json", built)
    if args.phase in ("build", "inspect"):
        print(json.dumps({"phase": args.phase, "javaProcessMs": process_ms, "complete": True})); return
    statistics = report["statistics"]
    if statistics["documents"] != manifest["documents"] or statistics["tokens"] != manifest["tokens"]:
        raise ValueError("Lucene index token counts differ from the analyzed generation")
    report.update({
        "inputs": inputs, "preparation": preparation, "compilation": compilation, "build": built["build"],
        "javaProcessMs": process_ms, "maxHeap": args.max_heap, "queryMode": "OR over unique saved analyzer tokens",
        "limit": args.limit, "weights": [1, 1], "ties": "Opaque ID ascending using SortedDocValues",
        "scorer": "Stock BM25Similarity k1=1.2,b=0.75; one combined field; positive IDF and quantized length norms",
        "tokenizer": "Pre-analyzed TokenStream; exact saved term bytes and one position per token",
        "limitations": [
            "Immutable snapshot retrieval omits application current-source verification and eligibility callbacks.",
            "The combined field matches this OR baseline's total term frequencies and lengths but loses title/body position boundaries.",
            "Lucene quantizes norms and uses float scores; score/rank identity with the JavaScript scorer is not promised.",
            "Lucene field document counts omit zero-token documents; their count is reported explicitly.",
            "The index includes stored IDs and ID sort values, but excludes original source text.",
            "Shared analyzer export and transport preparation are separate costs; the temporary transport is not an index.",
            "Fresh readers close Lucene caches; operating-system file cache and JVM JIT state are uncontrolled.",
            "Warm repetitions immediately repeat the same query; query result caching is disabled.",
            "Full natural-query denominators are retained; enriched subsets are not official full-corpus evaluations.",
            "Process peak RSS includes any preceding build in --phase all; separate phases isolate memory peaks.",
        ],
    })
    summarize(report, queries)
    write_json(output / "report.json", report)
    print(json.dumps({key: report[key] for key in ("engine", "lucene", "quality", "summaries")}))

if __name__ == "__main__":
    main()
