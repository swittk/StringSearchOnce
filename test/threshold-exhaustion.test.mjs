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
  for (let pulls = 0; pulls <= reader.manifest.documents; pulls++) {
    const next = await iterator.next();
    if (next.done) return { batches, ids: batches.flat(), stats: next.value };
    batches.push([...next.value]);
  }
  assert.fail('ID enumeration exceeded the fixture document count');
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

test('a known-empty required group is complete with a zero cursor-step ceiling', async () => {
  for (const groups of [[[], ['w|alpha']], [['w|alpha'], ['w|missing']]]) {
    const f = fixture([row(0, 'alpha'), row(1, 'alpha')]), progress = [];
    const found = await collect(f.reader, groups, {
      maxCursorSteps: 0, onProgress: steps => progress.push(steps),
    });
    assert.deepEqual(found.ids, []);
    assert.deepEqual(found.stats, { cursorSteps: 0, complete: true });
    assert.deepEqual(progress, [0]);
    assert.equal(f.reads.descriptors, 0); assert.equal(f.reads.postings, 0); assert.equal(f.reads.ids, 0);
  }
  const f = fixture([row(0, 'alpha')]), controller = new AbortController(), reason = { emptyAbort: true };
  await assert.rejects(collect(f.reader, [[], ['w|alpha']], {
    maxCursorSteps: 0, signal: controller.signal, onProgress: () => controller.abort(reason),
  }), error => error === reason);
});

test('threshold enumeration stops inspecting exhausted groups while live groups keep matching', async () => {
  const short = Array.from({ length: 16 }, (_, i) => 'short' + String(i).padStart(2, '0'));
  const rows = Array.from({ length: 12 }, (_, i) => row(i, 'alpha beta' + (i === 0 ? ' ' + short.join(' ') : '')));
  const f = fixture(rows), createCursor = f.reader.cooperativeCursor.bind(f.reader);
  let exhaustedPeeks = 0, exhaustedGroups = 0;
  // Observe real group cursors without replacing their ordinal or work behavior.
  f.reader.cooperativeCursor = async (...args) => {
    const stream = await createCursor(...args), cursor = stream.cursor;
    let exhausted = false;
    return { size: stream.size, cursor: {
      peek() { if (exhausted) exhaustedPeeks++; return cursor.peek(); },
      async seek(target) {
        const ordinal = await cursor.seek(target);
        if (ordinal === Infinity && !exhausted) { exhausted = true; exhaustedGroups++; }
        return ordinal;
      },
    } };
  };
  const found = await collect(f.reader, [['w|alpha'], ['w|beta'], ...short.map(term => ['w|' + term])],
    { minimumGroups: 2, batchSize: 5, maxCursorSteps: 128 });
  assert.equal(found.stats.complete, true);
  assert.deepEqual(found.ids, rows.map(row => row.id));
  assert.deepEqual(found.batches.map(batch => batch.length), [5, 5, 2]);
  assert(exhaustedGroups >= short.length);
  assert.equal(exhaustedPeeks, 0, 'Retired groups must not participate in later threshold scans');
});
