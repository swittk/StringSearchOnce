import base64
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys

directory, count_text, dependency_directory = sys.argv[1:4]
directory = Path(directory)
count = int(count_text)
dependency_directory = Path(dependency_directory)
jars = [dependency_directory / (name + "-9.12.0.jar") for name in ["lucene-core", "lucene-analysis-common", "lucene-queries"]]
for jar in jars:
    if not jar.is_file():
        raise SystemExit("Missing pinned dependency: " + jar.name)
classes = directory / "lucene-classes"
classes.mkdir(exist_ok=True)
classpath = os.pathsep.join(map(str, jars))
source = Path(__file__).with_name("LuceneRun.java")
compiled = subprocess.run(["javac", "-cp", classpath, "-d", str(classes), str(source)], capture_output=True, text=True)
(directory / "lucene-compile.log").write_text(compiled.stdout + compiled.stderr)
compiled.check_returncode()
encode = lambda value: base64.b64encode(value.encode()).decode()
corpus = directory / f"lucene-corpus-{count}.tsv"
with corpus.open("w") as output:
    for line in (directory / f"corpus-{count}.jsonl").open():
        row = json.loads(line)
        output.write("\t".join([row["id"], encode(row["segmentedTitle"]), encode(row["segmentedBody"]), str(row["topic"]), str(row["secondary"])]) + "\n")
queries = directory / "lucene-queries.tsv"
with queries.open("w") as output:
    for query in json.loads((directory / "queries.json").read_text()):
        output.write("\t".join([query["name"], query.get("mode", "and"), str(query.get("slop", 0)), str(query.get("maxEdits", 0)),
                               str(query.get("relevantTopic", -1)), encode(" ".join(query["tokens"]))]) + "\n")
result_file = directory / f"lucene-{count}.json"
run = subprocess.run(["java", "-cp", str(classes) + os.pathsep + classpath, "LuceneRun", str(corpus), str(queries),
                      str(directory / f"lucene-index-{count}"), str(result_file)], capture_output=True, text=True)
(directory / f"lucene-run-{count}.log").write_text(run.stdout + run.stderr)
if run.returncode:
    print(run.stdout + run.stderr)
run.check_returncode()
report = json.loads(result_file.read_text())
report["dependencySha256"] = {jar.name: hashlib.sha256(jar.read_bytes()).hexdigest() for jar in jars}
report["limitations"] = [
    "WhitespaceAnalyzer receives the same already segmented, folded text as the JavaScript segment candidate; build time excludes segmentation.",
    "Lucene applies field-local BM25 norms and query boosts; the prototype merges weighted term frequencies and uses global document length.",
    "Lucene snapshot hits omit current application source eligibility and revalidation. Stored IDs are included in index bytes.",
    "Fresh reader closes Lucene readers; OS page cache is uncontrolled. Open time is recorded separately.",
    "FuzzyQuery caps expansion at 32 per term and is not proof of exhaustive typo retrieval.",
    "Lucene performs its normal index commit; JavaScript and SQLite build comparisons do not fsync.",
    "Results use generated labels, not external relevance judgments."
]
def percentile(values, fraction):
    return sorted(values)[max(0, math.ceil(len(values) * fraction) - 1)]
report["summaries"] = []
for state in ["fresh-reader", "warm-repeat"]:
    selected = [sample for sample in report["samples"] if sample["state"] == state]
    values = [sample["elapsedMs"] for sample in selected]
    report["summaries"].append(dict(state=state, samples=len(values), elapsed=dict(p50=percentile(values, .5), p95=percentile(values, .95), max=max(values))))
result_file.write_text(json.dumps(report) + "\n")
print(json.dumps({key: report[key] for key in ["lucene", "java", "count", "bytes", "buildMs", "summaries"]}))
