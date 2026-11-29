import gc
import json
import math
import os
from pathlib import Path
import resource
import sqlite3
import sys
import time
import unicodedata

directory, count_text, analyzer = sys.argv[1:4]
directory = Path(directory)
count = int(count_text)
rows = [json.loads(line) for line in (directory / f"corpus-{count}.jsonl").open()]
queries = json.loads((directory / "queries.json").read_text())
database = directory / f"fts5-{count}-{analyzer}.sqlite"
if database.exists():
    database.unlink()
connection = sqlite3.connect(database)
connection.execute("pragma journal_mode=off")
connection.execute("pragma synchronous=off")
connection.execute("pragma cache_size=-4096")
connection.execute("""create virtual table ft using fts5(title,body,content='',tokenize="unicode61 remove_diacritics 0 categories 'L* N* Co M*'")""")
def folded(value):
    return unicodedata.normalize("NFC", value.lower()).replace("ς", "σ")
def values(row):
    if analyzer == "segment":
        return int(row["id"]), row["segmentedTitle"], row["segmentedBody"]
    return int(row["id"]), folded(row["title"]), folded(row["body"])
start = time.perf_counter()
cpu = time.process_time()
connection.executemany("insert into ft(rowid,title,body) values(?,?,?)", map(values, rows))
connection.execute("insert into ft(ft) values('optimize')")
connection.commit()
build_ms = 1000 * (time.perf_counter() - start)
build_cpu_ms = 1000 * (time.process_time() - cpu)
connection.execute("create virtual table vocabulary using fts5vocab(ft,'row')")
vocabulary = connection.execute("select count(*) from vocabulary").fetchone()[0]
connection.close()
gc.collect()

def query_expression(query):
    if query.get("maxEdits"):
        return None
    tokens = query["tokens"] if analyzer == "segment" else folded(query["text"]).split()
    quote = lambda token: '"' + token.replace('"', '""') + '"'
    mode = query.get("mode", "and")
    if mode == "phrase":
        return quote(" ".join(tokens))
    if mode == "near":
        return "NEAR(" + " ".join(map(quote, tokens)) + "," + str(query["slop"]) + ")"
    return (" OR " if mode == "or" else " AND ").join(map(quote, tokens))

samples = []
for query in queries:
    expression = query_expression(query)
    if expression is None:
        continue
    connection = sqlite3.connect(database)
    connection.execute("pragma cache_size=-4096")
    for repetition in range(4):
        start = time.perf_counter()
        cpu = time.process_time()
        hits = connection.execute("select rowid,rank from ft where ft match ? and rank match 'bm25(3.0,1.0)' order by rank,rowid limit 10", [expression]).fetchall()
        elapsed_ms = 1000 * (time.perf_counter() - start)
        ids = [str(hit[0]).zfill(9) for hit in hits]
        sample = dict(query=query["name"], state="fresh-connection" if repetition == 0 else "warm-repeat",
                      repetition=repetition, elapsedMs=elapsed_ms, cpuMs=1000 * (time.process_time() - cpu),
                      ids=ids, hits=len(hits))
        if "relevantTopic" in query:
            dcg = 0
            relevant = 0
            for i, identifier in enumerate(ids):
                row = rows[int(identifier) - 1]
                grade = 3 if row["topic"] == query["relevantTopic"] else 1 if row["secondary"] == query["relevantTopic"] else 0
                relevant += grade == 3
                dcg += (2 ** grade - 1) / math.log2(i + 2)
            sample["quality"] = dict(precisionAt10=relevant / 10, ndcgAt10=dcg / sum(7 / math.log2(i + 2) for i in range(10)))
        samples.append(sample)
    connection.close()

def percentile(values, fraction):
    return sorted(values)[max(0, math.ceil(len(values) * fraction) - 1)]
summaries = []
for state in ["fresh-connection", "warm-repeat"]:
    selected = [sample for sample in samples if sample["state"] == state]
    values = [sample["elapsedMs"] for sample in selected]
    summaries.append(dict(state=state, samples=len(selected),
                          elapsed=dict(p50=percentile(values, 0.5), p95=percentile(values, 0.95), max=max(values))))
report = dict(count=count, analyzer=analyzer, sqlite=sqlite3.sqlite_version, vocabulary=vocabulary,
              bytes=database.stat().st_size, buildMs=build_ms, buildCpuMs=build_cpu_ms,
              peakRssKiB=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss, summaries=summaries, samples=samples,
              limitations=["Contentless FTS5 returns immutable-snapshot matches without application source rechecks.",
                           "Fixture IDs derive from integer rowids; an arbitrary external-ID mapping is not included in SQLite bytes.",
                           "Fresh connection resets SQLite cache; OS file cache is uncontrolled.",
                           "FTS5 NEAR is unordered; the JavaScript prototype uses ordered total-gap proximity.",
                           "SQLite uses clamped IDF and opposite score sign; exact scores are not compared.",
                           "Segment profile receives already segmented text; its build time excludes Intl.Segmenter.",
                           "Builds do not fsync. Generated labels are not real relevance judgments."])
(directory / f"sqlite-{count}-{analyzer}.json").write_text(json.dumps(report) + "\n")
print(json.dumps({key: report[key] for key in ["count", "analyzer", "sqlite", "vocabulary", "bytes", "buildMs", "summaries"]}))
