"""SQLite FTS5 baseline over persisted analyzer tokens, with natural OR queries."""
import argparse
import hashlib
import json
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from comparator_common import memory, read_inputs, sha256, summarize, token_text, write_json

def extension(output, headers):
    source = Path(__file__).with_name("exact-tokenizer.c")
    library = output / "exacttokens.so"
    stamp = output / "extension.json"
    source_hash = sha256(source)
    if stamp.exists() and library.exists():
        previous = json.loads(stamp.read_text())
        if previous["sourceSha256"] == source_hash and previous["librarySha256"] == sha256(library):
            return library, previous
    if headers is None:
        raise ValueError("--sqlite-headers is required to compile the exact-token adapter")
    start = time.perf_counter()
    result = subprocess.run(["cc", "-std=c99", "-O2", "-fPIC", "-shared", "-I", str(headers),
                             str(source), "-o", str(library)], capture_output=True, text=True)
    (output / "compile.log").write_text(result.stdout + result.stderr)
    result.check_returncode()
    receipt = {"sourceSha256": source_hash, "librarySha256": sha256(library),
               "headerSha256": {name: sha256(headers / name) for name in ("sqlite3.h", "sqlite3ext.h")},
               "compileMs": (time.perf_counter() - start) * 1000}
    write_json(stamp, receipt)
    return library, receipt

def connect(database, library, cache_mib, readonly=False):
    connection = sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) if readonly else sqlite3.connect(database)
    connection.enable_load_extension(True)
    connection.load_extension(str(library))
    connection.enable_load_extension(False)
    connection.execute("pragma cache_size=" + str(-cache_mib * 1024))
    return connection

def build(directory, output, library, manifest, cache_mib):
    database = output / "index.sqlite"
    if database.exists():
        raise FileExistsError("Build output already exists; choose a new directory or use --phase query")
    start, cpu = time.perf_counter(), time.process_time()
    connection = connect(database, library, cache_mib)
    connection.execute("pragma journal_mode=delete")
    connection.execute("pragma synchronous=full")
    connection.execute("create table ids(rowid integer primary key,id text not null)")
    connection.execute("create virtual table ft using fts5(title,body,content='',tokenize='saved_tokens')")
    connection.execute("begin")
    digest, rows, total_tokens, empty, longest, last_id = hashlib.sha256(), 0, 0, 0, 0, None
    pending, identifiers = [], []
    def flush():
        connection.executemany("insert into ids(rowid,id) values(?,?)", identifiers)
        connection.executemany("insert into ft(rowid,title,body) values(?,?,?)", pending)
        identifiers.clear(); pending.clear()
    with (directory / "tokens.jsonl").open("rb") as source:
        for raw in source:
            digest.update(raw); row = json.loads(raw)
            identifier = row["id"]
            if last_id is not None and identifier <= last_id:
                raise ValueError("Comparator rowid tie order requires ascending opaque IDs")
            last_id = identifier
            title, body = row["titleTokens"], row["bodyTokens"]
            title_text, body_text = token_text(title), token_text(body)
            count = len(title) + len(body)
            total_tokens += count; empty += not count; rows += 1
            longest = max(longest, max((len(term.encode()) for term in title + body), default=0))
            identifiers.append((rows, identifier)); pending.append((rows, title_text, body_text))
            if len(pending) == 1024:
                flush()
            if rows % 100000 == 0:
                print(json.dumps({"phase": "sqlite-build", "documents": rows}), flush=True)
    if pending:
        flush()
    if digest.hexdigest() != manifest["tokenFileSha256"] or rows != manifest["documents"] or total_tokens != manifest["tokens"]:
        raise ValueError("Token export differs from its manifest")
    connection.execute("insert into ft(ft) values('optimize')")
    connection.commit()
    build_ms, build_cpu_ms = (time.perf_counter() - start) * 1000, (time.process_time() - cpu) * 1000
    connection.execute("create virtual table temp.vocabulary using fts5vocab(main,ft,'row')")
    vocabulary, indexed_tokens = connection.execute("select count(*),sum(cnt) from vocabulary").fetchone()
    if (indexed_tokens or 0) != total_tokens:
        raise ValueError("FTS5 token count differs from the exported analyzer")
    connection.close()
    result = {
        "tokenFileSha256": manifest["tokenFileSha256"],
        "documents": rows, "tokens": total_tokens, "vocabulary": vocabulary,
        "zeroTokenDocuments": empty, "longestTokenBytes": longest,
        "bytes": database.stat().st_size, "buildMs": build_ms, "buildCpuMs": build_cpu_ms,
        "sqlite": sqlite3.sqlite_version, "python": sys.version.split()[0], "cacheMiB": cache_mib,
        "durability": "One transaction, DELETE journal, synchronous FULL; optimize and commit included",
        "input": "Saved-token JSON decoding, token transport, ID mapping, and insertions included; shared analyzer export excluded",
        "memory": memory(),
    }
    write_json(output / "build.json", result)
    return result

SQL = """select ids.id,ft.rank from ft join ids on ids.rowid=ft.rowid
         where ft match ? and ft.rank match 'bm25(1.0,1.0)'
         order by ft.rank,ft.rowid limit ?"""

MATERIALIZED_SQL = """with selected as materialized (
    select rowid,rank as score from ft
    where ft match ? and ft.rank match 'bm25(1.0,1.0)'
    order by rank,rowid limit ?
) select ids.id,selected.score from selected join ids on ids.rowid=selected.rowid
  order by selected.score,selected.rowid"""

def run_queries(directory, output, library, queries, cache_mib, repetitions, limit, schedule, plan):
    sql = MATERIALIZED_SQL if plan == "deferred-ids" else SQL
    samples, start_all, cpu_all = [], time.perf_counter(), time.process_time()
    plan = None
    modes = ("shared-reader", "fresh-repeat") if schedule == "both" else (schedule,)
    for mode in modes:
        shared = None; shared_first = None
        if mode == "shared-reader":
            opened, open_cpu = time.perf_counter(), time.process_time()
            shared = connect(output / "index.sqlite", library, cache_mib, readonly=True)
            shared_open_ms = (time.perf_counter() - opened) * 1000
            shared_open_cpu = (time.process_time() - open_cpu) * 1000
        for number, query in enumerate(queries):
            if shared is not None:
                connection = shared
                open_ms, open_cpu_ms = (shared_open_ms, shared_open_cpu) if number == 0 else (0, 0)
            else:
                opened, open_cpu = time.perf_counter(), time.process_time()
                connection = connect(output / "index.sqlite", library, cache_mib, readonly=True)
                open_ms = (time.perf_counter() - opened) * 1000
                open_cpu_ms = (time.process_time() - open_cpu) * 1000
            first_sample = None
            for repetition in range(1 if shared is not None else repetitions):
                start, cpu = time.perf_counter(), time.process_time()
                tokens = list(dict.fromkeys(query["tokens"])); token_text(tokens)
                expression = " OR ".join('"' + token.replace('"', '""') + '"' for token in tokens)
                hits = connection.execute(sql, (expression, limit)).fetchall() if tokens else []
                elapsed_ms, cpu_ms = (time.perf_counter() - start) * 1000, (time.process_time() - cpu) * 1000
                sample = {
                    "query": query["id"],
                    "state": "shared-reader" if shared is not None else "fresh-connection" if repetition == 0 else "warm-repeat",
                    "repetition": repetition, "elapsedMs": elapsed_ms, "cpuMs": cpu_ms,
                    "openMs": open_ms if repetition == 0 else 0,
                    "openCpuMs": open_cpu_ms if repetition == 0 else 0,
                    "ids": [hit[0] for hit in hits], "scores": [hit[1] for hit in hits],
                }
                samples.append(sample)
                if repetition == 0:
                    first_sample = sample
                if shared is not None and shared_first is None:
                    shared_first = sample
            if plan is None and query["tokens"]:
                plan = connection.execute("explain query plan " + sql, (expression, limit)).fetchall()
            if shared is None:
                close_start = time.perf_counter(); connection.close()
                first_sample["closeMs"] = (time.perf_counter() - close_start) * 1000
            if (number + 1) % 50 == 0:
                print(json.dumps({"phase": "sqlite-query", "state": mode, "queries": number + 1}), flush=True)
        if shared is not None:
            close_start = time.perf_counter(); shared.close()
            shared_first["closeMs"] = (time.perf_counter() - close_start) * 1000
    return {"samples": samples, "queryPlan": plan,
            "queryRunMs": (time.perf_counter() - start_all) * 1000,
            "queryRunCpuMs": (time.process_time() - cpu_all) * 1000, "memory": memory()}

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("analyzed", type=Path); parser.add_argument("output", type=Path)
    parser.add_argument("--sqlite-headers", type=Path)
    parser.add_argument("--phase", choices=("build", "query", "all"), default="all")
    parser.add_argument("--cache-mib", type=int, default=16)
    parser.add_argument("--plan", choices=("deferred-ids", "joined"), default="deferred-ids")
    parser.add_argument("--schedule", choices=("shared-reader", "fresh-repeat", "both"), default="both")
    parser.add_argument("--repetitions", type=int, default=2)
    parser.add_argument("--limit", type=int, default=100)
    args = parser.parse_args()
    directory, output = args.analyzed.resolve(), args.output.resolve(); output.mkdir(parents=True, exist_ok=True)
    manifest, queries, inputs = read_inputs(directory)
    library, extension_receipt = extension(output, args.sqlite_headers)
    built = build(directory, output, library, manifest, args.cache_mib) if args.phase in ("build", "all") else json.loads((output / "build.json").read_text())
    if built["tokenFileSha256"] != manifest["tokenFileSha256"]:
        raise ValueError("SQLite index belongs to another token export")
    if args.phase == "build":
        print(json.dumps(built)); return
    report = {
        "engine": "SQLite FTS5", "sqlite": sqlite3.sqlite_version, "inputs": inputs,
        "executionPlan": args.plan,
        "queryMode": "OR over unique saved analyzer tokens", "limit": args.limit,
        "weights": [1, 1], "ties": "Opaque ID ascending (verified input order equals rowid order)",
        "scorer": "Stock FTS5 BM25, k1=1.2,b=0.75, total title+body length; IDF clamped to 1e-6; smaller scores rank first",
        "tokenizer": "Exact saved token bytes, separator-only research extension",
        "extension": extension_receipt, "build": built,
        **run_queries(directory, output, library, queries, args.cache_mib, args.repetitions, args.limit, args.schedule, args.plan),
        "limitations": [
            "Immutable snapshot retrieval omits application current-source verification and eligibility callbacks.",
            "Full natural-query denominators are retained; subset/enriched profiles are not official full-corpus scores.",
            "Preprocessing uses the persisted analyzer; its export time is separate from this index build.",
            "FTS5 IDF differs from the positive-IDF JavaScript baseline; scores are not expected to match.",
            "The SQLite file includes a persistent arbitrary-ID map and field positions but excludes original source content.",
            "Fresh connections reset SQLite page caches; operating-system file cache is uncontrolled.",
            "Warm repetitions immediately repeat the same query; they are not mixed-workload latency.",
            "Process peak RSS is cumulative in --phase all; separate build/query processes isolate phase peaks.",
        ],
    }
    summarize(report, queries)
    write_json(output / "report.json", report)
    print(json.dumps({key: report[key] for key in ("engine", "sqlite", "quality", "summaries")}))

if __name__ == "__main__":
    main()
