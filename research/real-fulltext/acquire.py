"""Download pinned public MIRACL inputs without executing dataset loading code."""
import argparse, concurrent.futures, hashlib, itertools, json, time, urllib.request
from pathlib import Path

CORPUS_REV = 'd921ec7e349ce0d28daf30b2da9da5ee698bef0d'
TOPICS_REV = '5be20db9509754dadad47689368639fcec739c00'
DOCS_REV = 'fa3a57c89ad8f61f0a02d8c27167d8141cfd77ca'


def fetch(url):
    with urllib.request.urlopen(url, timeout=90) as response:
        return response.read()


def sha(path):
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def download(root, item):
    path = root / item['file']; path.parent.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    if path.exists() and (not item.get('sha256') or sha(path) == item['sha256']):
        return {**item, 'sha256': sha(path), 'bytes': path.stat().st_size, 'cached': True}
    partial = path.with_name(path.name + '.part')
    for attempt in range(4):
        try:
            offset = partial.stat().st_size if partial.exists() else 0
            headers = {'Range': f'bytes={offset}-'} if offset else {}
            request = urllib.request.Request(item['url'], headers=headers)
            with urllib.request.urlopen(request, timeout=120) as response:
                append = offset and response.status == 206
                with partial.open('ab' if append else 'wb') as output:
                    while block := response.read(1024 * 1024):
                        output.write(block)
            digest = sha(partial)
            if item.get('sha256') and digest != item['sha256']:
                partial.unlink(); raise ValueError('download checksum differs from pinned LFS object')
            partial.replace(path)
            record = {**item, 'sha256': digest, 'bytes': path.stat().st_size, 'seconds': time.monotonic() - started}
            print(json.dumps({'downloaded': item['file'], 'bytes': record['bytes'], 'seconds': round(record['seconds'], 2)}), flush=True)
            return record
        except Exception:
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)


def main():
    parser = argparse.ArgumentParser(); parser.add_argument('directory', type=Path)
    parser.add_argument('--languages', default='th,en,zh,ja,ko,ar'); parser.add_argument('--workers', type=int, default=4)
    args = parser.parse_args(); root = args.directory; root.mkdir(parents=True, exist_ok=True)
    languages = args.languages.split(','); items = []; corpora = {}
    for repo, rev, label in [('miracl/miracl-corpus', CORPUS_REV, 'corpus'), ('miracl/miracl', TOPICS_REV, 'topics')]:
        items.append({'kind': 'provenance', 'file': f'provenance/{label}-README.md', 'url': f'https://huggingface.co/datasets/{repo}/resolve/{rev}/README.md'})
    for name in ['README.md', 'LICENSE']:
        items.append({'kind': 'provenance', 'file': f'provenance/project-{name}', 'url': f'https://raw.githubusercontent.com/project-miracl/miracl/{DOCS_REV}/{name}'})
    for language in languages:
        for kind in ['topics', 'qrels']:
            relative = f'miracl-v1.0-{language}/{kind}/{kind}.miracl-v1.0-{language}-dev.tsv'
            items.append({'kind': kind, 'language': language, 'file': f'raw/judgments/{language}/{kind}.dev.tsv',
                          'url': f'https://huggingface.co/datasets/miracl/miracl/resolve/{TOPICS_REV}/{relative}'})
        listing = json.loads(fetch(f'https://huggingface.co/api/datasets/miracl/miracl-corpus/tree/{CORPUS_REV}/miracl-corpus-v1.0-{language}?recursive=false&expand=false'))
        files = [item for item in listing if item['path'].endswith('.jsonl.gz')]
        files.sort(key=lambda item: int(Path(item['path']).name.split('-')[1].split('.')[0]))
        corpora[language] = [{'kind': 'corpus', 'language': language, 'file': f'raw/corpus/{language}/' + Path(item['path']).name,
                              'url': f'https://huggingface.co/datasets/miracl/miracl-corpus/resolve/{CORPUS_REV}/' + item['path'],
                              'sha256': item['lfs']['oid'], 'expectedBytes': item['size']} for item in files]
    for group in itertools.zip_longest(*(corpora[language] for language in languages)):
        items.extend(item for item in group if item is not None)
    manifest = {'dataset': 'MIRACL', 'split': 'dev', 'languages': languages,
                'corpusRevision': CORPUS_REV, 'topicsRevision': TOPICS_REV, 'documentationRevision': DOCS_REV,
                'declaredDatasetLicense': 'Apache-2.0', 'underlyingTextOrigin': 'Wikipedia; retain original provenance and attribution',
                'selection': 'Acquisition only; no query/document sampling yet.', 'files': items}
    (root / 'acquisition-plan.json').write_text(json.dumps(manifest, indent=2) + '\n')
    records = []
    with concurrent.futures.ThreadPoolExecutor(args.workers) as pool:
        futures = [pool.submit(download, root, item) for item in items]
        for future in concurrent.futures.as_completed(futures):
            records.append(future.result())
            (root / 'acquisition-progress.json').write_text(json.dumps({'completed': len(records), 'planned': len(items), 'files': records}, indent=2) + '\n')
    manifest['files'] = sorted(records, key=lambda item: item['file']); manifest['totalBytes'] = sum(item['bytes'] for item in records)
    (root / 'acquisition.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(json.dumps({'complete': True, 'files': len(records), 'bytes': manifest['totalBytes']}), flush=True)


if __name__ == '__main__':
    main()
