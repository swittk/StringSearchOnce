"""Native FTS5 rank cursor with exact cutoff ties, saved sweeps, and SQL qualification."""
import argparse
import heapq
import importlib.util
import json
import time
from pathlib import Path
from comparator_common import memory, read_inputs, summarize, write_json

spec = importlib.util.spec_from_file_location("sqlite_real_base", Path(__file__).with_name("sqlite-real.py"))
base = importlib.util.module_from_spec(spec); spec.loader.exec_module(base)
RANK_SQL = """select rowid,rank from ft where ft match ?
              and rank match 'bm25(1.0,1.0)' order by rank"""
REFERENCE_SQL = """select rowid,rank from ft where ft match ?
                   and rank match 'bm25(1.0,1.0)' order by rank,rowid limit ?"""

def expression(tokens):
    tokens = list(dict.fromkeys(tokens)); base.token_text(tokens)
    return " OR ".join('"' + token.replace('"', '""') + '"' for token in tokens)

def resolve_ids(connection, ordered):
    if not ordered:
        return []
    identifiers = dict(connection.execute("select rowid,id from ids where rowid in (" +
                       ",".join("?" for _ in ordered) + ")", [rowid for score, rowid in ordered]))
    return [(identifiers[rowid], score) for score, rowid in ordered]

def ranked_hits(connection, tokens, limit):
    if not tokens:
        return [], 0
    cursor = connection.execute(RANK_SQL, (expression(tokens),))
    best, rows_read = [], 0
    try:
        for rowid, score in cursor:
            rows_read += 1
            # An unseen score cannot improve after this boundary; tied IDs can.
            if len(best) == limit and score > -best[0][0]:
                break
            key = (-score, -rowid)
            if len(best) < limit:
                heapq.heappush(best, key)
            elif key > best[0]:
                heapq.heapreplace(best, key)
    finally:
        cursor.close()
    return resolve_ids(connection, sorted((-score, -rowid) for score, rowid in best)), rows_read

def verify(connection, queries, report, output):
    expected = {}
    for sample in report["samples"]:
        expected.setdefault(sample["query"], sample)
    start, cpu = time.perf_counter(), time.process_time()
    for number, query in enumerate(queries):
        selected = connection.execute(REFERENCE_SQL, (expression(query["tokens"]), 100)).fetchall() if query["tokens"] else []
        hits = resolve_ids(connection, [(score, rowid) for rowid, score in selected])
        wanted = expected[query["id"]]
        if [hit[0] for hit in hits] != wanted["ids"] or [hit[1] for hit in hits] != wanted["scores"]:
            write_json(output / "rank-stream-parity.json", {"passed": False, "query": query["id"], "verifiedQueries": number})
            raise ValueError("Native rank cursor differs from complete SQL score/ID order")
        if (number + 1) % 50 == 0:
            print(json.dumps({"phase": "sqlite-rank-parity", "queries": number + 1}), flush=True)
            write_json(output / "rank-stream-parity.json", {"complete": False, "verifiedQueries": number + 1})
    receipt = {"passed": True, "complete": True, "queries": len(queries),
               "scoresAndIdsEqual": True, "wallMs": (time.perf_counter() - start) * 1000,
               "cpuMs": (time.process_time() - cpu) * 1000,
               "purpose": "Correctness reference only; not included in native-rank timings"}
    write_json(output / "rank-stream-parity.json", receipt)
    report["referenceParity"] = receipt; write_json(output / "rank-stream-report.json", report)
    return receipt

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("analyzed", type=Path); parser.add_argument("sqlite_output", type=Path)
    parser.add_argument("--phase", choices=("query", "verify", "all"), default="all")
    parser.add_argument("--schedule", choices=("shared-reader", "fresh-repeat", "both"), default="both")
    parser.add_argument("--repetitions", type=int, default=2)
    args = parser.parse_args()
    directory, output = args.analyzed.resolve(), args.sqlite_output.resolve()
    manifest, queries, inputs = read_inputs(directory); built = json.loads((output / "build.json").read_text())
    if built["tokenFileSha256"] != manifest["tokenFileSha256"]:
        raise ValueError("SQLite index belongs to another token export")
    library, extension = base.extension(output, None)
    report_path = output / "rank-stream-report.json"
    if args.phase == "verify":
        report = json.loads(report_path.read_text())
    else:
        report = {
            "engine": "SQLite FTS5 rank cursor", "sqlite": base.sqlite3.sqlite_version,
            "inputs": inputs, "build": built, "extension": extension, "samples": [],
            "queryMode": "OR over unique saved analyzer tokens", "limit": 100,
            "ties": "Complete the cutoff-score tie; retain the smallest opaque IDs",
            "scorer": "Stock FTS5 BM25, k1=1.2,b=0.75; total title+body length and clamped IDF",
            "referenceParity": {"complete": False},
            "limitations": [
                "Immutable snapshot retrieval omits application current-source verification and eligibility callbacks.",
                "Same saved tokens and full query denominators; enriched pools are not full-corpus evaluations.",
                "FTS5's IDF differs from the prototype; exact score identity across engines is not promised.",
                "Index bytes include field positions and the opaque-ID map; original source text is external.",
                "Native ORDER BY rank avoids the adapter's outer sort; IDs are resolved after complete cutoff-tie selection.",
                "Boundary ties can require many cursor rows, but the adapter retains only the best100 rows.",
                "Fresh connections reset SQLite caches; OS file cache is uncontrolled.",
                "Immediate repetitions are reported separately from the shared-reader natural-query sweep.",
            ],
        }
        modes = ("shared-reader", "fresh-repeat") if args.schedule == "both" else (args.schedule,)
        for mode in modes:
            shared = None; first_shared = None
            started, cpu_started = time.perf_counter(), time.process_time()
            if mode == "shared-reader":
                opened = time.perf_counter()
                shared = base.connect(output / "index.sqlite", library, built["cacheMiB"], readonly=True)
                shared_open_ms = (time.perf_counter() - opened) * 1000
            for number, query in enumerate(queries):
                if shared is None:
                    opened = time.perf_counter()
                    connection = base.connect(output / "index.sqlite", library, built["cacheMiB"], readonly=True)
                    open_ms = (time.perf_counter() - opened) * 1000
                else:
                    connection = shared; open_ms = shared_open_ms if not number else 0
                first = None
                for repetition in range(args.repetitions if shared is None else 1):
                    start, cpu = time.perf_counter(), time.process_time()
                    hits, rows_read = ranked_hits(connection, query["tokens"], 100)
                    sample = {"query": query["id"],
                              "state": "shared-reader" if shared is not None else "fresh-connection" if not repetition else "warm-repeat",
                              "repetition": repetition, "elapsedMs": (time.perf_counter() - start) * 1000,
                              "cpuMs": (time.process_time() - cpu) * 1000, "openMs": open_ms if not repetition else 0,
                              "rankRowsRead": rows_read, "ids": [hit[0] for hit in hits], "scores": [hit[1] for hit in hits]}
                    report["samples"].append(sample)
                    if first is None: first = sample
                    if shared is not None and first_shared is None: first_shared = sample
                if shared is None:
                    close_start = time.perf_counter(); connection.close()
                    first["closeMs"] = (time.perf_counter() - close_start) * 1000
                if (number + 1) % 50 == 0:
                    progress = {"phase": "sqlite-rank-stream", "state": mode, "queries": number + 1}
                    print(json.dumps(progress), flush=True); write_json(output / "rank-stream-progress.json", progress)
            if shared is not None:
                close_start = time.perf_counter(); shared.close()
                first_shared["closeMs"] = (time.perf_counter() - close_start) * 1000
            report.setdefault("scheduleRuns", []).append({"mode": mode, "wallMs": (time.perf_counter() - started) * 1000,
                                                         "cpuMs": (time.process_time() - cpu_started) * 1000})
            report["memory"] = memory(); summarize(report, queries)
            # Persist a complete useful sweep before starting another cache state.
            write_json(report_path, report)
            print(json.dumps({"phase": "sqlite-rank-stream-sweep-complete", "state": mode,
                              "quality": report["quality"], "summary": report["summaries"][-1]}), flush=True)
            if (output / "stop-after-sweep").exists():
                break
    if args.phase in ("verify", "all"):
        connection = base.connect(output / "index.sqlite", library, built["cacheMiB"], readonly=True)
        try:
            receipt = verify(connection, queries, report, output)
        finally:
            connection.close()
        print(json.dumps(receipt))
    print(json.dumps({key: report[key] for key in ("engine", "quality", "summaries", "referenceParity")}))

if __name__ == "__main__":
    main()
