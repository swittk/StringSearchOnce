"""Create attributed MIRACL corpus profiles; labels stay outside core documents."""
import argparse, gzip, hashlib, heapq, json, time
from pathlib import Path
try:
    import orjson
    loads = orjson.loads
except ImportError:
    loads = json.loads

SEED = 'miracl-real-v1'

def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n'

def judgments(root, language):
    base = root / 'raw' / 'judgments' / language
    topics = {}
    for line in (base / 'topics.dev.tsv').read_text().splitlines():
        qid, text = line.split('\t', 1); topics[qid] = text
    qrels = {}
    for line in (base / 'qrels.dev.tsv').read_text().splitlines():
        qid, _, docid, grade = line.split(); qrels.setdefault(qid, {})[docid] = int(grade)
    return topics, qrels

def rank(kind, language, key):
    return int.from_bytes(hashlib.sha256((SEED + '\0' + kind + '\0' + language + '\0' + key).encode()).digest()[:8], 'big')

def extract(root, language, full, sample_count, query_count):
    started = time.monotonic(); topics, qrels = judgments(root, language)
    selected = sorted(topics, key=lambda key: (rank('query', language, key), key))[:query_count] if query_count else list(topics)
    wanted = {docid for qid in selected for docid in qrels.get(qid, {})}
    profile = language + ('-full' if full else '-pool')
    out = root / 'profiles' / profile; out.mkdir(parents=True, exist_ok=True)
    files = sorted((root / 'raw' / 'corpus' / language).glob('docs-*.jsonl.gz'), key=lambda f: int(f.name.split('-')[1].split('.')[0]))
    corpus_rows = 0; source_bytes = 0; kept = []; required = {}; length_sample = []
    acquisition = json.loads((root / 'acquisition.json').read_text())
    source_files = [item for item in acquisition['files'] if item['kind'] == 'corpus' and item['language'] == language]
    docs = (out / 'docs.jsonl').open('w'); identities = (out / 'identity.jsonl').open('w')
    mapping = {}; fingerprint = hashlib.sha256(); output_count = 0
    def emit(row):
        nonlocal output_count, source_bytes
        identity = str(output_count).zfill(9); output_count += 1
        serialized = dump({'id': identity, 'title': row['title'], 'body': row['text']})
        docs.write(serialized); fingerprint.update(serialized.encode())
        identities.write(dump({'id': identity, 'language': language, 'docid': row['docid']}))
        if row['docid'] in wanted: mapping[row['docid']] = identity
        source_bytes += len(row['title'].encode()) + len(row['text'].encode())
    for file in files:
        with gzip.open(file, 'rb') as stream:
            for line in stream:
                row = loads(line); corpus_rows += 1
                if full:
                    emit(row)
                else:
                    if row['docid'] in wanted: required[row['docid']] = row
                    score = rank('document', language, row['docid'])
                    entry = (-score, row['docid'], row)
                    if len(kept) < sample_count: heapq.heappush(kept, entry)
                    elif score < -kept[0][0]: heapq.heapreplace(kept, entry)
        print(dump({'language': language, 'scanned': corpus_rows, 'file': file.name}).strip(), flush=True)
    sampled_ids = {row['docid'] for _, _, row in kept}
    if not full:
        combined = {row['docid']: row for _, _, row in kept}; combined.update(required)
        for docid in sorted(combined, key=lambda key: (rank('document', language, key), key)):
            emit(combined[docid])
    docs.close(); identities.close()
    queries = []
    for qid in selected:
        original = qrels.get(qid, {}); mapped = {mapping[docid]: grade for docid, grade in original.items() if docid in mapping}
        queries.append({'id': qid, 'language': language, 'text': topics[qid], 'qrels': mapped,
                        'originalRelevant': sum(grade > 0 for grade in original.values()),
                        'missingRelevant': sum(grade > 0 and docid not in mapping for docid, grade in original.items()),
                        'originalJudged': len(original), 'missingJudged': sum(docid not in mapping for docid in original)})
    (out / 'queries.json').write_text(dump(queries))
    manifest = {'dataset': 'MIRACL', 'profile': profile, 'language': language, 'completeCorpus': full,
                'corpusRevision': acquisition['corpusRevision'], 'topicsRevision': acquisition['topicsRevision'],
                'sourceFiles': [{'file': item['file'], 'sha256': item['sha256']} for item in source_files],
                'scannedDocuments': corpus_rows, 'documents': output_count, 'sourceTextBytes': source_bytes,
                'documentFileSha256': fingerprint.hexdigest(), 'queries': len(queries), 'allDevQueries': len(topics),
                'missingRelevant': sum(q['missingRelevant'] for q in queries), 'missingJudged': sum(q['missingJudged'] for q in queries),
                'selection': 'complete corpus and all dev queries' if full else 'corpus-wide SHA256 bottom-k sample union all selected judged positives and negatives',
                'sampleCount': None if full else sample_count, 'sampleDocuments': None if full else len(sampled_ids),
                'selectedJudgedDocuments': len(wanted), 'presentJudgedDocuments': len(mapping),
                'enrichmentDocuments': 0 if full else len(set(required) - sampled_ids),
                'selectedPositiveDocuments': len({docid for qid in selected for docid, grade in qrels.get(qid, {}).items() if grade > 0}),
                'selectedNegativeDocuments': len({docid for qid in selected for docid, grade in qrels.get(qid, {}).items() if grade == 0}), 'seed': SEED, 'seconds': time.monotonic() - started}
    (out / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(dump(manifest).strip(), flush=True)

if __name__ == '__main__':
    parser = argparse.ArgumentParser(); parser.add_argument('directory', type=Path); parser.add_argument('--language', required=True)
    parser.add_argument('--full', action='store_true'); parser.add_argument('--sample', type=int, default=200000); parser.add_argument('--queries', type=int, default=100)
    args = parser.parse_args(); extract(args.directory, args.language, args.full, args.sample, 0 if args.full else args.queries)
