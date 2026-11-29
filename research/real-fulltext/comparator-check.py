"""Generated exact-token and relevance-denominator qualification; no downloaded text."""
import argparse
from collections import Counter
import json
import math
import runpy
from pathlib import Path
import sqlite3
import subprocess
import sys
from comparator_common import quality, sha256, write_json

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--sqlite-headers", type=Path, required=True)
    parser.add_argument("--dependencies", type=Path, required=True)
    args = parser.parse_args()
    output = args.output.resolve(); output.mkdir(parents=True, exist_ok=True)
    profile = output / "profile"; analyzed = profile / "analyzed" / "saved"
    analyzed.mkdir(parents=True, exist_ok=True)
    documents = [
        {"id": "000000001", "titleTokens": ["don't", "3.14", "naïve"], "bodyTokens": ["กาแฟ", "ก้", "a\u0301", "x\u200dy", "𐐨", 'x"y']},
        {"id": "000000002", "titleTokens": ["กาแฟ", "a b", "hello-world"], "bodyTokens": ["é", "é", "e\u0301", "AND"]},
        {"id": "000000003", "titleTokens": ["emoji", "👩‍💻"], "bodyTokens": ["a" * 300, "a\tb", "a\nb"]},
        {"id": "000000004", "titleTokens": ["bravo"], "bodyTokens": ["alpha", "alpha", "alpha"]},
        {"id": "000000005", "titleTokens": ["alpha"], "bodyTokens": ["bravo"]},
        {"id": "000000006", "titleTokens": ["tie"], "bodyTokens": []},
        {"id": "000000007", "titleTokens": ["tie"], "bodyTokens": []},
        {"id": "000000008", "titleTokens": [], "bodyTokens": []},
    ]
    terms = sorted({token for row in documents for token in row["titleTokens"] + row["bodyTokens"]})
    sets = [[token] for token in terms] + [["กาแฟ", "don't"], ["alpha", "alpha"], [], ["absent"]]
    queries = []
    expected = {}
    for index, tokens in enumerate(sets):
        identifier = "q" + str(index).zfill(3)
        hits = {row["id"] for row in documents if set(tokens) & set(row["titleTokens"] + row["bodyTokens"])}
        expected[identifier] = hits
        qrels = {hit: 1 for hit in hits} if hits else {"not-in-index": 1}
        queries.append({"id": identifier, "language": "fixture", "text": "", "tokens": tokens,
                        "qrels": qrels, "originalRelevant": len(qrels), "missingRelevant": int(not hits),
                        "originalJudged": len(qrels), "missingJudged": int(not hits)})
    with (analyzed / "tokens.jsonl").open("w") as target:
        for row in documents:
            target.write(json.dumps(row, ensure_ascii=False) + "\n")
    write_json(analyzed / "queries.tokens.json", queries)
    write_json(analyzed / "manifest.json", {
        "analyzer": {"kind": "generated-preanalyzed-adapter-controls"},
        "sourceDocumentSha256": "generated-fixture", "tokenFileSha256": sha256(analyzed / "tokens.jsonl"),
        "queryFileSha256": sha256(analyzed / "queries.tokens.json"), "documents": len(documents),
        "tokens": sum(len(row["titleTokens"]) + len(row["bodyTokens"]) for row in documents), "queryCount": len(queries),
    })
    write_json(profile / "manifest.json", {"completeCorpus": True, "profile": "generated-adapter-controls"})
    code = Path(__file__).parent
    commands = [
        [sys.executable, str(code / "sqlite-real.py"), str(analyzed), str(output / "sqlite"), "--sqlite-headers", str(args.sqlite_headers)],
        [sys.executable, str(code / "lucene-real.py"), str(analyzed), str(output / "lucene"), "--dependencies", str(args.dependencies), "--max-heap", "512m"],
        [sys.executable, str(code / "lucene-real.py"), str(analyzed), str(output / "lucene"), "--dependencies", str(args.dependencies), "--phase", "inspect", "--max-heap", "512m"],
    ]
    for index, command in enumerate(commands):
        result = subprocess.run(command, capture_output=True, text=True)
        (output / ("command-" + str(index) + ".log")).write_text(result.stdout + result.stderr)
        result.check_returncode()
    for engine in ("sqlite", "lucene"):
        report = json.loads((output / engine / "report.json").read_text())
        assert report["quality"]["queries"] == len(queries)
        assert report["quality"]["zeroTokenQueries"] == 1
        assert report["quality"]["noHitQueries"] == 2
        for sample in report["samples"]:
            assert set(sample["ids"]) == expected[sample["query"]], (engine, sample)
            if queries[int(sample["query"][1:])]["tokens"] == ["tie"]:
                assert sample["ids"] == ["000000006", "000000007"]
    connection = sqlite3.connect(output / "sqlite" / "index.sqlite")
    connection.enable_load_extension(True); connection.load_extension(str(output / "sqlite" / "exacttokens.so"))
    connection.execute("create virtual table temp.instances using fts5vocab(main,ft,'instance')")
    actual = Counter(connection.execute("select term,ids.id,col,offset from instances join ids on ids.rowid=instances.doc"))
    wanted = Counter((term, row["id"], field, position) for row in documents
                     for field in ("title", "body") for position, term in enumerate(row[field + "Tokens"]))
    assert actual == wanted, (actual - wanted, wanted - actual)
    adapters = runpy.run_path(str(code / "sqlite-real.py"))
    cutoff_checks = 0
    for query in queries:
        tokens = list(dict.fromkeys(query["tokens"]))
        expression = " OR ".join('"' + token.replace('"', '""') + '"' for token in tokens)
        for cutoff in (1, 2, 3, 100):
            reference = connection.execute(adapters["SQL"], (expression, cutoff)).fetchall() if tokens else []
            selected = connection.execute(adapters["MATERIALIZED_SQL"], (expression, cutoff)).fetchall() if tokens else []
            assert selected == reference, (query["id"], cutoff, selected, reference)
            cutoff_checks += 1
    connection.close()
    # FTS5 otherwise truncates overlong terms silently; the transport must not.
    ceiling = sqlite3.connect(":memory:")
    ceiling.enable_load_extension(True)
    ceiling.load_extension(str(output / "sqlite" / "exacttokens.so"))
    ceiling.execute("create virtual table limits using fts5(body, tokenize='saved_tokens')")
    ceiling.execute("insert into limits(body) values(?)", ("a" * 32768,))
    assert ceiling.execute("select count(*) from limits where limits match ?", ('"' + "a" * 32768 + '"',)).fetchone() == (1,)
    rejected = 0
    for statement, token in (
        ("insert into limits(body) values(?)", "a" * 32769),
        ("insert into limits(body) values(?)", "ก" * 10923),
        ("select count(*) from limits where limits match ?", '"' + "a" * 32769 + '"'),
    ):
        try:
            ceiling.execute(statement, (token,)).fetchall()
        except sqlite3.DatabaseError:
            rejected += 1
        else:
            raise AssertionError("Oversized saved token was silently accepted")
    ceiling.close()
    instances = json.loads((output / "lucene" / "java-inspect.json").read_text())["instances"]
    actual = Counter((row["term"], row["id"], position) for row in instances for position in row["positions"])
    wanted = Counter((term, row["id"], position) for row in documents
                     for position, term in enumerate(row["titleTokens"] + row["bodyTokens"]))
    assert actual == wanted, (actual - wanted, wanted - actual)
    metric = quality(["a"], {"qrels": {"a": 1}, "originalRelevant": 2, "missingRelevant": 1})
    assert metric["recallAt100"] == .5
    assert abs(metric["ndcgAt10"] - 1 / (1 + 1 / math.log2(3))) < 1e-12
    receipt = {"passed": True, "documents": len(documents), "queries": len(queries),
               "terms": len(terms), "positions": sum(wanted.values()),
               "sqliteCutoffComparisons": cutoff_checks, "sqliteOversizedTokenRejections": rejected,
               "checks": ["Exact UTF-8 tokens and positions from both indexes", "OR candidate sets",
                          "Repeated terms and ID ties", "Empty/no-hit queries retained",
                          "Original positive denominator includes missing documents",
                          "Materialized SQLite selection matches reference through cutoff ties",
                          "SQLite byte ceiling preserves valid long terms and rejects truncation",
                          "Apostrophe, punctuation, Thai, combining marks, supplementary characters, long token"],
               "sourceSha256": {path.name: sha256(path) for path in
                                [code / name for name in ("sqlite-real.py", "exact-tokenizer.c", "LuceneReal.java",
                                                         "lucene-real.py", "comparator_common.py", "comparator-check.py")]}}
    write_json(output / "verification.json", receipt)
    print(json.dumps(receipt))

if __name__ == "__main__":
    main()
