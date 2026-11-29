import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration, PostingReader } from '../dist/index.js';

const built = buildPostingGeneration([
  { id: 'a', names: [{ kind: 'title', text: 'catfish' }] },
  { id: 'b', names: [{ kind: 'title', text: 'catsup' }] },
], { generation: 'prefix-abort', kinds: ['title'], metadataPageBytes: 4096 });
assert.equal(built.manifest.lexiconPages, 1);
const pagesFor = (kind, pages) => new Map(pages.map(page => [page, built.pages.get(kind)[page]]));
const termLimit = error => error.message === 'POSTING_MATCHED_TERM_LIMIT';

test('active word-prefix coverage retains the matched-term ceiling', async () => {
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    return pagesFor(kind, pages);
  } }, { maxMatchedTerms: 1 });
  const covered = await reader.rankCoverage({ text: 'cat', signal: new AbortController().signal });
  await assert.rejects(covered('a', 2), termLimit);
  const selective = await reader.rankCoverage({ text: 'catf', signal: new AbortController().signal });
  assert.equal(await selective('a', 2), true);
});

test('word-prefix cancellation after a lexicon read precedes processing its term ceiling', async () => {
  const controller = new AbortController(), reason = new Error('cancel returning lexicon page');
  let reads = 0;
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    if (kind === 'lexicon') { reads++; controller.abort(reason); }
    return pagesFor(kind, pages);
  } }, { maxMatchedTerms: 1 });
  const covered = await reader.rankCoverage({ text: 'cat', signal: controller.signal });
  await assert.rejects(covered('a', 2), error => error === reason);
  assert.equal(reads, 1);
  const selective = await reader.rankCoverage({ text: 'catf', signal: new AbortController().signal });
  assert.equal(await selective('a', 2), true);
  assert.equal(reads, 1, 'the completed immutable page remains reusable');
});

test('a cancelled prefix probe preserves shared reads and another caller\'s term ceiling', async () => {
  const controller = new AbortController(), reason = new Error('cancel shared prefix probe');
  let release, entered, reads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    if (kind === 'lexicon') { reads++; entered(); await gate; }
    return pagesFor(kind, pages);
  } }, { maxMatchedTerms: 1 });
  const cancelledCoverage = await reader.rankCoverage({ text: 'cat', signal: controller.signal });
  const survivorCoverage = await reader.rankCoverage({ text: 'catf', signal: new AbortController().signal });
  const limitedCoverage = await reader.rankCoverage({ text: 'cat', signal: new AbortController().signal });
  const cancelled = assert.rejects(cancelledCoverage('a', 2), error => error === reason);
  await started;
  const survivor = survivorCoverage('a', 2);
  const limited = assert.rejects(limitedCoverage('a', 2), termLimit);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(reason);
  release();
  const [, survived] = await Promise.all([cancelled, survivor, limited]);
  assert.equal(survived, true);
  assert.equal(reads, 1);
  const warm = await reader.rankCoverage({ text: 'catf' });
  assert.equal(await warm('a', 2), true);
  assert.equal(reads, 1);
});
