import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration, PostingReader } from '../dist/index.js';

const row = (ordinal, text) => ({
  id: 'doc-' + String(ordinal).padStart(3, '0'), names: [{ kind: 'title', text }],
});
function fixture(rows) {
  const built = buildPostingGeneration(rows, { generation: 'threshold-exhaustion-regression',
    kinds: ['title'], chunkIds: 16, idsPerPage: 4 });
  const reads = { directory: 0, lexicon: 0, descriptors: 0, postings: 0, ids: 0 };
  const reader = new PostingReader(built.manifest, {
    async readPages(generation, kind, pages) {
      assert.equal(generation, built.manifest.generation); reads[kind] += pages.length;
      return new Map(pages.map(page => {
        const bytes = built.pages.get(kind)[page]; assert(bytes);
        return [page, bytes];
      }));
    },
  });
  return { reader, reads };
}
async function collect(reader, groups, options) {
  const iterator = reader.termIdBatches(groups, options), batches = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) return { batches, ids: batches.flat(), stats: next.value };
    batches.push([...next.value]);
  }
}

test('too few initially active threshold groups finish completely without scanning the surviving list', async () => {
  const f = fixture(Array.from({ length: 128 }, (_, i) => row(i, 'alpha')));
  const found = await collect(f.reader, [['w|alpha'], ['w|missingone'], ['w|missingtwo']],
    { minimumGroups: 2, batchSize: 16, maxCursorSteps: 1 });
  assert.deepEqual(found.ids, []);
  assert.equal(found.stats.complete, true, 'known exhaustion must not consume the work cap and report incomplete');
  assert.equal(found.stats.cursorSteps, 0);
  assert.equal(f.reads.descriptors, 0); assert.equal(f.reads.postings, 0); assert.equal(f.reads.ids, 0);
});

test('a threshold with active group count equal to its minimum continues through every match', async () => {
  const rows = Array.from({ length: 4 }, (_, i) => row(i, 'alpha beta')), f = fixture(rows);
  const found = await collect(f.reader, [['w|alpha'], ['w|beta'], []],
    { minimumGroups: 2, batchSize: 2, maxCursorSteps: 64 });
  assert.equal(found.stats.complete, true);
  assert.deepEqual(found.ids, rows.map(row => row.id));
  assert.deepEqual(found.batches, [rows.slice(0, 2).map(row => row.id), rows.slice(2).map(row => row.id)]);
});

test('later threshold exhaustion flushes partial batches and remains complete within a sufficient work cap', async () => {
  const rows = Array.from({ length: 128 }, (_, i) => row(i, i < 3 ? 'alpha beta' : 'alpha'));
  for (const batchSize of [2, 64]) {
    const f = fixture(rows), found = await collect(f.reader, [['w|alpha'], ['w|beta'], []],
      { minimumGroups: 2, batchSize, maxCursorSteps: 8 });
    const expected = rows.slice(0, 3).map(row => row.id);
    assert.equal(found.stats.complete, true, 'the long alpha-only tail cannot produce another threshold match');
    assert(found.stats.cursorSteps <= 8);
    assert.deepEqual(found.ids, expected);
    assert.deepEqual(found.batches, batchSize === 2 ? [expected.slice(0, 2), expected.slice(2)] : [expected]);
  }
});

test('work-cap exhaustion while enough threshold groups remain active still reports incomplete and flushes matches', async () => {
  const rows = Array.from({ length: 128 }, (_, i) => row(i, 'alpha beta')), f = fixture(rows);
  const found = await collect(f.reader, [['w|alpha'], ['w|beta'], []],
    { minimumGroups: 2, batchSize: 64, maxCursorSteps: 1 });
  assert.equal(found.stats.complete, false);
  assert.equal(found.stats.cursorSteps, 1);
  assert.deepEqual(found.batches, [[rows[0].id]]);
});
