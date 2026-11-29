"""Balanced, judgment-enriched MIRACL mixtures; labels remain outside index rows."""
import argparse, hashlib, heapq, json, time
from pathlib import Path
from itertools import zip_longest
from extract import SEED, rank, loads

def encoded(value):
    return (json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n').encode()

parser = argparse.ArgumentParser()
parser.add_argument('directory', type=Path)
parser.add_argument('--sizes', type=int, nargs='+', default=[10000, 100000, 1000000])
args = parser.parse_args()
root, sizes, started = args.directory, sorted(set(args.sizes)), time.monotonic()
assert sizes and sizes[0] > 0
pools = []
for path in sorted((root / 'profiles').glob('*-pool')):
    m = json.loads((path / 'manifest.json').read_text())
    q = json.loads((path / 'queries.json').read_text())
    pools.append(dict(path=path, manifest=m, queries=q, required={key for item in q for key in item['qrels']}))
assert pools
pools.sort(key=lambda pool: pool['manifest']['language'])
languages = [pool['manifest']['language'] for pool in pools]
assert len(set(languages)) == len(languages)
for field in ['dataset', 'corpusRevision', 'topicsRevision']:
    assert len({pool['manifest'][field] for pool in pools}) == 1, field
for index, pool in enumerate(pools):
    quotas = {n: n // len(pools) + (index < n % len(pools)) for n in sizes}
    assert min(quotas.values()) >= len(pool['required']), 'Judgments exceed quota'
    assert max(quotas.values()) <= pool['manifest']['documents'], 'Pool too small'
    chosen = {n: set(pool['required']) for n in sizes}
    missing, previous = set(pool['required']), None
    required_ranks, cutoffs = {}, {}
    positive = {key for query in pool['queries'] for key, grade in query['qrels'].items() if grade > 0}
    negative = {key for query in pool['queries'] for key, grade in query['qrels'].items() if grade <= 0}
    with (pool['path'] / 'identity.jsonl').open('rb') as stream:
        for ordinal, line in enumerate(stream, 1):
            item = loads(line)
            key = rank('document', item['language'], item['docid']), item['docid']
            assert previous is None or key >= previous
            previous = key
            missing.discard(item['id'])
            if item['id'] in pool['required']:
                required_ranks[item['id']] = key
            for n in sizes:
                if ordinal == quotas[n]:
                    cutoffs[n] = key
            if item['id'] not in pool['required']:
                for n in sizes:
                    if len(chosen[n]) < quotas[n]:
                        chosen[n].add(item['id'])
    assert not missing and all(len(chosen[n]) == quotas[n] for n in sizes)
    enrichment = {}
    for n in sizes:
        added = sum(key > cutoffs[n] for key in required_ranks.values())
        enrichment[n] = dict(judgedPositiveDocuments=len(positive), judgedNegativeDocuments=len(negative),
            judgedDocuments=len(pool['required']), addedBeyondUnenrichedBottomQuota=added,
            retainedFromUnenrichedBottomQuota=quotas[n] - added)
    pool.update(chosen=chosen, quotas=quotas, enrichment=enrichment)
outputs = {}
for n in sizes:
    path = root / 'profiles' / ('mixed-' + str(n))
    if path.exists():
        raise FileExistsError('Refusing to overwrite ' + str(path))
    path.mkdir(parents=True)
    outputs[n] = dict(path=path, docs=(path / 'docs.jsonl').open('wb'),
        identities=(path / 'identity.jsonl').open('wb'), digest=hashlib.sha256(),
        count=0, sourceBytes=0, mapping={language: {} for language in languages})

def selected_rows(pool):
    digest, count = hashlib.sha256(), 0
    with (pool['path'] / 'docs.jsonl').open('rb') as docs, (pool['path'] / 'identity.jsonl').open('rb') as identities:
        for raw_doc, raw_identity in zip_longest(docs, identities):
            assert raw_doc is not None and raw_identity is not None, 'Mismatched source/identity lengths'
            digest.update(raw_doc)
            identity = loads(raw_identity)
            count += 1
            if identity['id'] not in pool['chosen'][sizes[-1]]:
                continue
            row = loads(raw_doc)
            assert row['id'] == identity['id'], 'Mismatched source/identity ID'
            yield rank('document', identity['language'], identity['docid']), identity, row
    assert count == pool['manifest']['documents']
    assert digest.hexdigest() == pool['manifest']['documentFileSha256'], 'Source fingerprint changed'

streams = [iter(selected_rows(pool)) for pool in pools]
heap = []
def advance(index):
    try:
        score, identity, row = next(streams[index])
        heapq.heappush(heap, (score, identity['language'], identity['docid'], index, identity, row))
    except StopIteration:
        pass
try:
    for index in range(len(pools)):
        advance(index)
    processed = 0
    while heap:
        _, language, docid, index, identity, row = heapq.heappop(heap)
        pool = pools[index]
        for n in sizes:
            if identity['id'] not in pool['chosen'][n]:
                continue
            output = outputs[n]
            new_id = str(output['count']).zfill(9)
            payload = encoded(dict(id=new_id, title=row['title'], body=row['body']))
            output['docs'].write(payload)
            output['digest'].update(payload)
            output['identities'].write(encoded(dict(id=new_id, language=language, docid=docid)))
            output['count'] += 1
            output['sourceBytes'] += len(row['title'].encode()) + len(row['body'].encode())
            if identity['id'] in pool['required']:
                output['mapping'][language][identity['id']] = new_id
        processed += 1
        if processed % 100000 == 0:
            print(json.dumps(dict(merged=processed)), flush=True)
        advance(index)
finally:
    for output in outputs.values():
        output['docs'].close()
        output['identities'].close()

for n, output in outputs.items():
    assert output['count'] == n
    queries = []
    for pool in pools:
        language = pool['manifest']['language']
        mapping = output['mapping'][language]
        for query in pool['queries']:
            assert set(query['qrels']) <= mapping.keys(), 'Lost a judged document'
            queries.append(dict(query, id=language + ':' + query['id'], originalQueryId=query['id'],
                qrels={mapping[key]: grade for key, grade in query['qrels'].items()}))
    queries.sort(key=lambda q: (rank('query', q['language'], q['originalQueryId']), q['id']))
    (output['path'] / 'queries.json').write_bytes(encoded(queries))
    first = pools[0]['manifest']
    manifest = dict(dataset=first['dataset'], profile='mixed-' + str(n), language='mixed',
        completeCorpus=False, corpusRevision=first['corpusRevision'], topicsRevision=first['topicsRevision'],
        documents=n, sourceTextBytes=output['sourceBytes'], documentFileSha256=output['digest'].hexdigest(),
        queries=len(queries), allDevQueries=sum(pool['manifest']['allDevQueries'] for pool in pools),
        missingRelevant=sum(q['missingRelevant'] for q in queries),
        missingJudged=sum(q['missingJudged'] for q in queries), seed=SEED,
        quotas={languages[index]: pool['quotas'][n] for index, pool in enumerate(pools)},
        judgmentEnrichment={pool['manifest']['language']: pool['enrichment'][n] for pool in pools},
        enrichmentNote='Positive and negative document unions can overlap across different queries. The comparison sample uses the same per-language quota without judgment enrichment.',
        selection='Balanced quotas: all selected judged positives/negatives, then lowest original corpus hash; globally hash-interleaved.',
        evaluation='Enriched mixed-corpus task. MIRACL monolingual judgments do not judge cross-language hits.',
        pools=[dict(language=pool['manifest']['language'], profile=pool['manifest']['profile'],
            documents=pool['manifest']['documents'], scannedDocuments=pool['manifest']['scannedDocuments'],
            documentFileSha256=pool['manifest']['documentFileSha256']) for pool in pools],
        seconds=time.monotonic() - started)
    (output['path'] / 'manifest.json').write_bytes(encoded(manifest))
    print(json.dumps(dict(profile=manifest['profile'], documents=n, queries=len(queries),
        missingRelevant=manifest['missingRelevant'], missingJudged=manifest['missingJudged'])), flush=True)
