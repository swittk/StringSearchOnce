"""Check quota sampling, opaque ID joins, labels, and order on generated pools."""
import hashlib, json, subprocess, sys, tempfile
from pathlib import Path
from extract import rank

def line(value):
    return (json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n').encode()

with tempfile.TemporaryDirectory(prefix='fts-mixed-') as temporary:
    root = Path(temporary)
    originals, expected = {}, {}
    for language in ['xx', 'yy']:
        path = root / 'profiles' / (language + '-pool')
        path.mkdir(parents=True)
        docids = sorted(['article#' + str(i) for i in range(20)], key=lambda key: (rank('document', language, key), key))
        rows = [dict(id=str(i).zfill(9), title='Title ' + key, body='Body ' + language + ' ' + key) for i, key in enumerate(docids)]
        payload = b''.join(line(row) for row in rows)
        (path / 'docs.jsonl').write_bytes(payload)
        (path / 'identity.jsonl').write_bytes(b''.join(line(dict(id=row['id'], language=language, docid=docids[i])) for i, row in enumerate(rows)))
        qrels = {rows[i]['id']: grade for i, grade in [(0,1),(9,0),(17,1)]}
        query = dict(id='q', language=language, text='query', qrels=qrels, originalRelevant=2,
            originalJudged=3, missingRelevant=0, missingJudged=0)
        (path / 'queries.json').write_bytes(line([query]))
        manifest = dict(dataset='fixture', profile=language+'-pool', language=language, corpusRevision='fixture',
            topicsRevision='fixture', documents=20, scannedDocuments=20, allDevQueries=1,
            documentFileSha256=hashlib.sha256(payload).hexdigest())
        (path / 'manifest.json').write_bytes(line(manifest))
        originals[language] = {docids[i]: rows[i] for i in range(20)}
        expected[language] = {8:{docids[i] for i in [0,1,9,17]},
            16:{docids[i] for i in [0,1,2,3,4,5,9,17]},40:set(docids)}
    subprocess.run([sys.executable,str(Path(__file__).with_name('assemble-mixed.py')),str(root),'--sizes','8','16','40'],check=True,stdout=subprocess.PIPE)
    checks = []
    for n in [8,16,40]:
        path = root / 'profiles' / ('mixed-' + str(n))
        rows = [json.loads(value) for value in (path / 'docs.jsonl').read_text().splitlines()]
        identities = [json.loads(value) for value in (path / 'identity.jsonl').read_text().splitlines()]
        queries = json.loads((path / 'queries.json').read_text())
        manifest = json.loads((path / 'manifest.json').read_text())
        assert len(rows) == n and len(identities) == n and len(queries) == 2
        assert hashlib.sha256((path / 'docs.jsonl').read_bytes()).hexdigest() == manifest['documentFileSha256']
        assert [row['id'] for row in rows] == [str(i).zfill(9) for i in range(n)]
        order = []
        lookup = {}
        for row, identity in zip(rows,identities):
            assert set(row) == {'id','title','body'} and row['id'] == identity['id']
            source = originals[identity['language']][identity['docid']]
            assert row['title'] == source['title'] and row['body'] == source['body']
            order.append((rank('document',identity['language'],identity['docid']),identity['language'],identity['docid']))
            lookup[row['id']] = identity
        assert order == sorted(order)
        for language in ['xx','yy']:
            assert {item['docid'] for item in identities if item['language']==language} == expected[language][n]
        for language in ['xx','yy']:
            stats = manifest['judgmentEnrichment'][language]
            added = 0 if n == 40 else 2
            assert stats == dict(judgedPositiveDocuments=2, judgedNegativeDocuments=1,
                judgedDocuments=3, addedBeyondUnenrichedBottomQuota=added,
                retainedFromUnenrichedBottomQuota=n//2-added)
        for query in queries:
            assert query['originalRelevant']==2 and query['originalJudged']==3
            assert query['missingRelevant']==0 and query['missingJudged']==0
            for key, grade in query['qrels'].items():
                identity = lookup[key]
                assert identity['language'] == query['language']
                old_id = originals[identity['language']][identity['docid']]['id']
                assert grade == {str(0).zfill(9):1,str(9).zfill(9):0,str(17).zfill(9):1}[old_id]
        checks.append(dict(documents=n,queries=len(queries),quotas=manifest['quotas']))
print(json.dumps(dict(passed=True,profiles=checks)))
