"""Shared reporting for exact-token retrieval comparators; no language routing."""
import hashlib
import json
import math
import resource
from pathlib import Path

SEPARATOR = "\x1f"

def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for block in iter(lambda: source.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()

def read_inputs(directory):
    directory = Path(directory)
    manifest = json.loads((directory / "manifest.json").read_text())
    queries = json.loads((directory / "queries.tokens.json").read_text())
    if len(queries) != manifest["queryCount"]:
        raise ValueError("Query count differs from analyzed manifest")
    query_hash = sha256(directory / "queries.tokens.json")
    expected = manifest.get("queryFileSha256")
    if expected and query_hash != expected:
        raise ValueError("Query tokens differ from analyzed manifest")
    profile_path = directory.parent.parent / "manifest.json"
    profile = json.loads(profile_path.read_text()) if profile_path.exists() else {}
    return manifest, queries, {
        "analyzer": manifest["analyzer"],
        "tokenFileSha256": manifest["tokenFileSha256"],
        "queryFileSha256": query_hash,
        "sourceDocumentSha256": manifest["sourceDocumentSha256"],
        "documents": manifest["documents"],
        "tokens": manifest["tokens"],
        "queries": len(queries),
        "sharedAnalysis": {key: value for key, value in manifest.items()
                           if key not in ("analyzer", "tokenFileSha256", "queryFileSha256")},
        "corpus": profile,
    }

def token_text(tokens):
    for token in tokens:
        if not token or SEPARATOR in token:
            raise ValueError("Saved token is empty or contains the transport separator")
    return SEPARATOR.join(tokens)

def quality(ids, query):
    """Binary relevance; the original positive count includes omitted documents."""
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate ranked ID")
    qrels = query["qrels"]
    relevant = query["originalRelevant"]
    gains = [int(qrels.get(identifier, 0) > 0) for identifier in ids]
    ideal = sum(1 / math.log2(rank + 2) for rank in range(min(10, relevant)))
    dcg = sum(gain / math.log2(rank + 2) for rank, gain in enumerate(gains[:10]))
    return {
        "ndcgAt10": dcg / ideal if ideal else 0.0,
        "recallAt100": sum(gains[:100]) / relevant if relevant else 0.0,
        "mrrAt10": next((1 / (rank + 1) for rank, gain in enumerate(gains[:10]) if gain), 0.0),
        "relevantAt100": sum(gains[:100]),
        "precisionAt10": sum(gains[:10]) / 10,
        "judgedAt10": sum(identifier in qrels for identifier in ids[:10]),
        "unjudgedAt10": sum(identifier not in qrels for identifier in ids[:10]),
        "originalRelevant": relevant,
        "missingRelevant": query.get("missingRelevant", 0),
    }

def percentile(values, fraction):
    values = sorted(values)
    return values[max(0, math.ceil(len(values) * fraction) - 1)] if values else None

def distribution(values):
    return {"p50": percentile(values, .5), "p95": percentile(values, .95),
            "max": max(values) if values else None, "mean": sum(values) / len(values) if values else None}

def summarize(report, queries):
    lookup = {query["id"]: query for query in queries}
    if len(lookup) != len(queries):
        raise ValueError("Duplicate query ID in one comparator profile")
    first = {}
    for sample in report["samples"]:
        query = lookup[sample["query"]]
        sample["quality"] = quality(sample["ids"], query)
        if sample["query"] in first:
            if sample["ids"] != first[sample["query"]]["ids"]:
                raise ValueError("Repeated query changed ranked IDs")
        else:
            first[sample["query"]] = sample
    if set(first) != set(lookup):
        raise ValueError("Report does not contain every selected natural query")
    quality_keys = ("ndcgAt10", "recallAt100", "mrrAt10", "precisionAt10", "judgedAt10", "unjudgedAt10")
    report["quality"] = {
        "queries": len(queries),
        "denominator": "Every selected natural query, including empty and no-hit queries",
        "relevance": "Binary grade > 0; unjudged hits receive zero gain",
        "originalPositives": sum(query["originalRelevant"] for query in queries),
        "missingPositives": sum(query.get("missingRelevant", 0) for query in queries),
        "noHitQueries": sum(not sample["ids"] for sample in first.values()),
        "zeroTokenQueries": sum(not query["tokens"] for query in queries),
        "zeroPositiveQueries": sum(not query["originalRelevant"] for query in queries),
        **{key: sum(sample["quality"][key] for sample in first.values()) / len(queries)
           for key in quality_keys},
    }
    report["summaries"] = []
    for state in dict.fromkeys(sample["state"] for sample in report["samples"]):
        selected = [sample for sample in report["samples"] if sample["state"] == state]
        report["summaries"].append({
            "state": state, "samples": len(selected),
            "queryMs": distribution([sample["elapsedMs"] for sample in selected]),
            "openMs": distribution([sample.get("openMs", 0) for sample in selected]),
            "openPlusQueryMs": distribution([sample["elapsedMs"] + sample.get("openMs", 0) for sample in selected]),
            "cpuMs": distribution([sample["cpuMs"] for sample in selected]) if all("cpuMs" in sample for sample in selected) else None,
        })
    return report

def memory():
    usage = resource.getrusage(resource.RUSAGE_SELF)
    return {"peakRssKiB": usage.ru_maxrss,
            "blockInputs": usage.ru_inblock, "blockOutputs": usage.ru_oublock}

def write_json(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n")
