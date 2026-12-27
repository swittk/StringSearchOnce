import test, { after } from 'node:test';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { PostingIndex, PostingReader, buildPostingGeneration } from '../dist/index.js';
import { MemoryPostingStore } from './helpers/posting-index-store.mjs';

const kinds = ['title', 'alias', 'tag'];
const words = ['alpha', 'Alpine', 'beta', 'Betamax', 'gamma', 'delta', 'ΟΔΟΣ', 'café', 'Cafe\u0301', 'x', 'π', '§', '10mg', 'na', 'banana', 'ไทย', '😀', 'W\u030aren', 'tab\there'];
const queries = ['al', 'alp', 'beta', 'a', 'na', 'banana', 'gamma delta', 'be ta', 'CAFÉ', 'π', '§', 'οδος', 'ไท', 'mg', 'alpha beta', 'x', '😀', 'zzz', 'W', 'wren', '\u1e98r', 'tab here', 'tab\there', 'alpha  beta', 'a al'];
const buildLimits = { scratchDirectory: join(tmpdir(), 'posting-index-test-' + process.pid), runBytes: 1048576, mergeFanIn: 8 };
after(() => rm(buildLimits.scratchDirectory, { recursive: true, force: true }));
const signingKey = 'synthetic-signing-key';

function randomSource(seed) {
  return (limit) => {
    seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) % limit;
  };
}
function randomNames(random) {
  return Array.from({ length: random(4) }, () => ({
    kind: kinds[random(kinds.length)],
    text: Array.from({ length: 1 + random(3) }, () => words[random(words.length)]).join(random(5) ? ' ' : ''),
  }));
}
const idOf = (number) => 'row-' + String(number).padStart(5, '0');
async function* ordered(rows) {
  for (const id of [...rows.keys()].sort()) yield { id, names: rows.get(id) };
}
/** Rows deleted from the index only are still found when they are in `kept`. */
function source(rows, fetched = { rows: 0 }, kept = new Map()) {
  return {
    getId: (row) => row.id,
    getNames: (row) => row.names,
    fetchSources: async (ids) => {
      const found = ids.filter((id) => rows.has(id) || kept.has(id)).map((id) => ({ id, names: rows.get(id) ?? kept.get(id) }));
      fetched.rows += ids.length;
      return found;
    },
  };
}
const summary = ({ results }) => results.map(({ object, stage, kind }) => [object.id, stage, kind]);

function rebuilt(rows, generation) {
  const { manifest, pages } = buildPostingGeneration([...rows].map(([id, names]) => ({ id, names })), { generation, kinds });
  return new PostingReader(manifest, {
    readPages: async (_generation, kind, numbers) => new Map(numbers.map((number) => [number, pages.get(kind)[number]])),
  });
}
async function outcome(search) {
  try { return summary(await search()); } catch (error) { return error.message; }
}
async function assertSameSearch(index, rows, generation, kept) {
  const oracle = rebuilt(rows, generation);
  for (const text of queries) for (const caseSensitive of [false, true]) {
    const options = { text, caseSensitive, limit: 40, ...source(rows, undefined, kept) };
    assert.deepEqual(await outcome(() => index.search(options)), await outcome(() => oracle.search(options)), `${text} ${caseSensitive}`);
  }
}
async function allPages(index, rows, text, limit) {
  const found = [];
  let cursor;
  do {
    const page = await index.searchPage({ text, limit, cursor, signingKey, scopeKey: 'all', ...source(rows) });
    found.push(...summary(page));
    cursor = page.nextCursor;
  } while (cursor);
  return found;
}

for (const [seed, initial, batches, largest, maxMergeDocuments] of [
  [1, 0, 60, 6, undefined], [2, 700, 40, 40, undefined], [3, 1500, 12, 900, undefined], [4, 300, 25, 200, 400],
]) test(`random updates match a rebuilt generation (${initial} rows, batches up to ${largest})`, async () => {
  const random = randomSource(seed), rows = new Map(), kept = new Map(), store = new MemoryPostingStore();
  for (let number = 0; number < initial; number++) rows.set(idOf(random(3000)), randomNames(random));
  let { index } = await PostingIndex.create({
    generation: 'g0', kinds, ...(initial ? { initial: { documents: ordered(rows), ...buildLimits } } : {}),
  }, store, { cacheBytes: 65536, maxMergeDocuments });
  for (let batch = 1; batch <= batches; batch++) {
    const changed = new Map();
    for (let count = 1 + random(largest); count > 0; count--) {
      const known = [...rows.keys()], id = known.length && random(2) ? known[random(known.length)] : idOf(random(3000));
      const names = random(4) ? randomNames(random) : null;
      changed.set(id, names);
      if (rows.has(id)) kept.set(id, rows.get(id));
      if (names) rows.set(id, names); else rows.delete(id);
    }
    const written = await index.update([...changed].map(([id, names]) => ({ id, names })), { generation: 'g' + batch });
    assert.equal(written.status, 'published');
    store.remove(written.retired);
    index = written.index;
    if (batch % 6 === 0 || batch === batches) {
      await assertSameSearch(index, rows, 'oracle', kept);
      await assertSameSearch(await PostingIndex.open(store.current, store), rows, 'oracle', kept);
    }
  }
  // Only the published root and its segments remain.
  assert.equal(store.streams.size, streamCount(index));
  for (const text of ['al', 'na', 'banana'])
    assert.deepEqual(await allPages(index, rows, text, 7), await allPages(index, rows, text, 100));
  index = await compactAll(index, store, undefined, (next) => assertSameSearch(next, rows, 'oracle', kept));
  assert.equal(index.segmentEntries.length, 0);
  assert.equal(store.streams.size, streamCount(index));
});

/** The root, each segment, and the entry, numbers and slices of the base. */
const streamCount = ({ segmentEntries, baseEntry }) =>
  1 + segmentEntries.length + (baseEntry ? 1 + Number(Boolean(baseEntry.numbers)) + baseEntry.ids.length + baseEntry.slices.length : 0);
/** Publish every step until only the base is left. */
async function compactAll(index, store, options, after = () => {}) {
  for (let step = 0; ; step++) {
    const name = index.reference.generation + '.' + step, compaction = await index.compact({ generation: 'c' + name, ...options });
    if (!compaction) {
      assert.equal(index.compactionDue, false);
      return index;
    }
    const published = await index.publishCompaction(compaction, { generation: 'r' + name });
    assert.equal(published.status, 'published');
    store.remove(published.retired);
    index = published.index;
    await after(index);
  }
}

const title = (text) => [{ kind: 'title', text }];
async function indexed(count, options, size = 40) {
  const rows = new Map(), store = new MemoryPostingStore();
  let { index } = await PostingIndex.create({ generation: 'g0', kinds }, store, options);
  const write = async (generation, ids, text) => {
    for (const id of ids) if (text === null) rows.delete(id); else rows.set(id, title(text + ' ' + id));
    return index = (await index.update(ids.map((id) => ({ id, names: rows.get(id) ?? null })), { generation })).index;
  };
  for (let batch = 1; batch <= count; batch++)
    await write('g' + batch, Array.from({ length: size }, (_, at) => idOf(batch * size + at)), 'alpha');
  return { rows, store, write, get index() { return index; } };
}

test('a losing writer publishes nothing and retries on the winning snapshot', async () => {
  const { store, index, rows } = await indexed(2);
  const winner = await index.update([{ id: 'a', names: title('beta') }], { generation: 'winner' });
  const loser = await index.update([{ id: 'b', names: title('beta') }], { generation: 'loser' });
  assert.equal(loser.status, 'conflict');
  assert.equal(loser.index, index);
  assert.deepEqual(loser.retired, []);
  store.remove(loser.written);
  const current = await index.reopen(store.current);
  assert.equal(current.reference.generation, winner.index.reference.generation);
  const retried = await current.update([{ id: 'b', names: title('beta') }], { generation: 'retry' });
  rows.set('a', title('beta')).set('b', title('beta'));
  await assertSameSearch(retried.index, rows, 'oracle');
});

test('creating an index that exists already reports the streams to delete', async () => {
  const store = new MemoryPostingStore(), rows = new Map([[idOf(1), title('alpha')]]);
  await PostingIndex.create({ generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits } }, store);
  const { current } = store, before = [...store.streams.keys()];
  const error = await PostingIndex.create({ generation: 'late', kinds, initial: { documents: ordered(rows), ...buildLimits } }, store).catch((error) => error);
  assert.equal(error.message, 'POSTING_INDEX_EXISTS');
  assert.equal(store.current, current);
  assert.ok(store.streams.size > before.length);
  store.remove(error.written);
  assert.deepEqual([...store.streams.keys()], before);
});

test('a compaction keeps updates published while it ran', async () => {
  {
    const state = await indexed(9, {}, 700);
    assert.equal(state.index.compactionDue, true);
    const before = state.index;
    const compaction = await before.compact({ generation: 'compact' });
    await state.write('later', [idOf(701), idOf(5000)], 'beta');
    await state.write('deleted', [idOf(702), idOf(6999)], null);
    assert.equal((await before.publishCompaction(compaction, { generation: 'stale' })).status, 'conflict');
    const published = await state.index.publishCompaction(compaction, { generation: 'current' });
    assert.equal(published.status, 'published');
    assert.ok(published.index.segmentEntries.length < state.index.segmentEntries.length);
    await assertSameSearch(published.index, state.rows, 'oracle');
    state.store.remove(published.retired);
    await assertSameSearch(await PostingIndex.open(state.store.current, state.store), state.rows, 'oracle');
  }
});

test('updates and due compactions interleave without losing changes or streams', async () => {
  const random = randomSource(9), rows = new Map(), store = new MemoryPostingStore();
  let { index } = await PostingIndex.create({ generation: 'g0', kinds }, store);
  let compactions = 0, running, retired = [];
  for (let batch = 1; batch <= 45; batch++) {
    if (index.compactionDue) running ??= index.compact({ generation: 'c' + batch });
    const changes = new Map();
    for (let count = 1 + random(900); count > 0; count--)
      changes.set(idOf(random(20000)), random(6) ? randomNames(random) : null);
    for (const [id, names] of changes) if (names) rows.set(id, names); else rows.delete(id);
    const written = await index.update([...changes].map(([id, names]) => ({ id, names })), { generation: 'g' + batch });
    assert.equal(written.stats.readCalls, 0);
    index = written.index;
    retired.push(...written.retired);
    if (running && batch % 3 === 0) {
      const compaction = await running;
      const published = await index.publishCompaction(compaction, { generation: 'r' + batch });
      assert.equal(published.status, 'published');
      index = published.index;
      retired.push(...published.retired);
      compactions++;
      running = undefined;
    }
    // A running compaction still reads the segments of its snapshot.
    if (!running) store.remove(retired.splice(0));
    if (batch % 9 === 0) await assertSameSearch(index, rows, 'oracle');
  }
  assert.ok(compactions > 5);
  assert.ok(index.segmentEntries.length < 12);
  await assertSameSearch(await PostingIndex.open(store.current, store), rows, 'oracle');
});

test('a backlog merged by updates supersedes a slower compaction', async () => {
  const state = await indexed(5, {}, 700);
  const compaction = await state.index.compact({ generation: 'slow' });
  for (let batch = 10; batch < 25; batch++)
    await state.write('later' + batch, Array.from({ length: 700 }, (_, at) => idOf(batch * 700 + at)), 'beta');
  const result = await state.index.publishCompaction(compaction, { generation: 'late' });
  assert.equal(result.status, 'superseded');
  assert.equal(result.index, state.index);
  assert.deepEqual(result.written, compaction.written);
  assert.equal(state.store.current.generation, state.index.reference.generation);
});

test('a published step stays usable when it is published again', async () => {
  const seen = new Set();
  for (const options of [{}, { maxMergeDocuments: 400 }]) {
    const state = await indexed(6, options, 500), { store, rows } = state, steps = [];
    let { index } = state;
    const others = store.streams.size - streamCount(index);
    for (let step = 0; ; step++) {
      const compaction = await index.compact({ generation: 'c' + step, sliceBytes: 16384 });
      if (!compaction) break;
      seen.add(compaction.entry ? 'segment' : index.baseEntry?.revision === compaction.base.revision ? 'slice' : 'numbers');
      const published = await index.publishCompaction(compaction, { generation: 'r' + step });
      assert.equal(published.status, 'published');
      store.remove(published.retired);
      index = published.index;
      steps.push(compaction);
      // Neither this step nor an earlier one may change the index or offer its streams for deletion.
      for (const again of steps) {
        const result = await index.publishCompaction(again, { generation: 'again' });
        assert.equal(result.status, 'superseded');
        assert.equal(result.index, index);
        store.remove(result.written);
      }
      assert.equal(store.streams.size, others + streamCount(index));
      await assertSameSearch(await PostingIndex.open(store.current, store), rows, 'oracle');
    }
    assert.equal(index.segmentEntries.length, 0);
  }
  assert.deepEqual([...seen].sort(), ['numbers', 'segment', 'slice']);
});

test('a merge that was overtaken by the base does not bring its segments back', async () => {
  const state = await indexed(6, {}, 500), { store, rows } = state;
  const stale = await state.index.compact({ generation: 'stale' });
  assert.ok(stale.entry);
  await state.write('deleted', [idOf(501), idOf(3001)], null);
  const { retired, index: next } = await state.index.publishCompaction(await state.index.compact({ generation: 'merged' }), { generation: 'm' });
  store.remove(retired);
  let index = next;
  do {
    const step = await index.compact({ generation: 'c' + index.reference.generation });
    index = (await index.publishCompaction(step, { generation: 'r' + index.reference.generation })).index;
    const result = await index.publishCompaction(stale, { generation: 'late' });
    assert.equal(result.status, 'superseded');
    assert.deepEqual(result.written, stale.written);
  } while (index.segmentEntries.length);
  await assertSameSearch(await PostingIndex.open(store.current, store), rows, 'oracle');
});

test('a list longer than the merge limit is converted alone', async () => {
  const state = await indexed(1, { maxMergeDocuments: 400 }, 1000);
  await state.write('later', [idOf(1000), idOf(5000)], 'beta');
  assert.deepEqual(state.index.segmentEntries.map(({ weight }) => weight), [1000, 2]);
  const step = await state.index.compact({ generation: 'c' });
  assert.equal(step.stats.mergedDocuments, 1000);
  const { index } = await state.index.publishCompaction(step, { generation: 'r' });
  assert.deepEqual(index.segmentEntries.map(({ weight, posting }) => [weight, Boolean(posting)]), [[1000, true], [2, false]]);
  await assertSameSearch(index, state.rows, 'oracle');
});

test('compaction leaves nothing of rows that were all deleted', async () => {
  const rows = new Map(), store = new MemoryPostingStore(), ids = Array.from({ length: 9000 }, (_, number) => idOf(number));
  let { index } = await PostingIndex.create({ generation: 'g0', kinds }, store);
  const write = async (generation, names) => {
    const written = await index.update(ids.map((id) => ({ id, names })), { generation });
    store.remove(written.retired);
    index = written.index;
  };
  await write('g1', title('alpha'));
  await write('g2', null);
  index = await compactAll(index, store);
  assert.equal(index.baseEntry, undefined);
  assert.equal(store.streams.size, streamCount(index));
  await assertSameSearch(index, rows, 'oracle');
  for (const id of ids) rows.set(id, title('beta'));
  await write('g3', title('beta'));
  index = await compactAll(index, store);
  await assertSameSearch(await PostingIndex.open(store.current, store), rows, 'oracle');
});

test('compaction finishes after most or all rows of a base were deleted', async () => {
  const rows = new Map(), store = new MemoryPostingStore(), ids = Array.from({ length: 9000 }, (_, number) => idOf(number));
  let { index } = await PostingIndex.create({ generation: 'g0', kinds }, store);
  const write = async (generation, ids, text) => {
    const changes = ids.map((id) => ({ id, names: text === null ? null : title(text + ' ' + id) }));
    for (const { id, names } of changes) if (names) rows.set(id, names); else rows.delete(id);
    const written = await index.update(changes, { generation });
    store.remove(written.retired);
    index = written.index;
  };
  const check = async () => {
    index = await compactAll(index, store);
    assert.equal(store.streams.size, streamCount(index));
    await assertSameSearch(index, rows, 'oracle');
    await assertSameSearch(await PostingIndex.open(store.current, store), rows, 'oracle');
  };
  await write('g1', ids, 'alpha');
  await check();
  const { storedBytes } = index;
  await write('g2', ids.slice(2000), null);
  await check();
  assert.ok(index.storedBytes < storedBytes / 2);
  // An update published meanwhile stays above the removed base.
  await write('g3', ids.slice(0, 2000), null);
  await write('g4', ids.slice(0, 3000).map((id) => 'other-' + id), null);
  let step;
  while (!(step = await index.compact({ generation: 'c' + index.reference.generation })).entry || step.entry.weight || !step.replaces)
    ({ index } = await index.publishCompaction(step, { generation: 'r' + index.reference.generation }));
  await write('g5', [ids[5], ids[8000]], 'beta');
  ({ index } = await index.publishCompaction(step, { generation: 'r5' }));
  assert.equal((await index.publishCompaction(step, { generation: 'r6' })).status, 'superseded');
  assert.equal(index.baseEntry, undefined);
  await assertSameSearch(index, rows, 'oracle');
  await write('g6', ids, 'gamma');
  await compactAll(index, store);
  await assertSameSearch(await PostingIndex.open(store.current, store), rows, 'oracle');
});

test('the streams of two snapshots tell which ones a lost result retired', async () => {
  const state = await indexed(5, {}, 700), { store } = state;
  for (let index = state.index, step = 0; ; step++) {
    const compaction = await index.compact({ generation: 'c' + step });
    if (!compaction) break;
    const { retired } = await index.publishCompaction(compaction, { generation: 'r' + step });
    const head = await PostingIndex.open(store.current, store), used = new Set(head.streams.map(({ generation, stream }) => store.key(generation, stream)));
    assert.deepEqual(index.streams.filter(({ generation, stream }) => !used.has(store.key(generation, stream))), retired);
    assert.ok([...used].every((name) => store.streams.has(name)));
    index = head;
  }
});

test('a short list below a large segment is converted without merging both', async () => {
  const rows = new Map(), store = new MemoryPostingStore();
  let { index } = await PostingIndex.create({ generation: 'g0', kinds }, store, { maxMergeDocuments: 400 });
  for (const [generation, count] of [['g1', 1], ['g2', 3000]]) {
    const ids = Array.from({ length: count }, (_, number) => idOf(number));
    for (const id of ids) rows.set(id, title(generation + ' alpha ' + id));
    index = (await index.update(ids.map((id) => ({ id, names: rows.get(id) })), { generation })).index;
  }
  assert.deepEqual(index.segmentEntries.map(({ weight }) => weight), [1, 3000]);
  const step = await index.compact({ generation: 'c' });
  assert.equal(step.stats.mergedDocuments, 1);
  assert.deepEqual([step.entry.first, step.entry.revision], [1, 1]);
  index = (await index.publishCompaction(step, { generation: 'r' })).index;
  assert.deepEqual(index.segmentEntries.map(({ weight }) => weight), [1, 3000]);
  await assertSameSearch(index, rows, 'oracle');
  index = await compactAll(index, store);
  assert.deepEqual(index.baseEntry.ids.map(({ entry }) => entry.weight), [3000]);
  await assertSameSearch(index, rows, 'oracle');
});

test('an update merges the backlog when compaction never runs', async () => {
  const state = await indexed(60, {}, 700);
  assert.ok(state.index.segmentEntries.length < 12);
  assert.ok(state.index.cacheUsage().rows <= 8192);
  await assertSameSearch(state.index, state.rows, 'oracle');
  // Also if no two of its lists may be merged.
  const limited = await indexed(30, { maxMergeDocuments: 400 }, 700);
  assert.ok(limited.index.cacheUsage().rows <= 8192 + 2048);
  await assertSameSearch(limited.index, limited.rows, 'oracle');
});

test('deleted rows stay hidden when their IDs take more pages than the cache holds', async () => {
  const rows = new Map(), store = new MemoryPostingStore();
  for (let number = 0; number < 20480; number++) rows.set(idOf(number), title('alpha'));
  let { index } = await PostingIndex.create(
    { generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits } }, store, { cacheBytes: 1048576 });
  ({ index } = await index.update([...rows.keys()].map((id) => ({ id, names: null })), { generation: 'g1' }));
  assert.ok(index.segmentEntries[0].posting);
  const { results } = await index.search({ text: 'alpha', limit: 50, signingKey, ...source(rows) });
  assert.deepEqual(results, []);
});

test('a search does not fetch the many rows that newer pages replaced', async () => {
  const rows = new Map(), store = new MemoryPostingStore(), count = 20000, extra = 900;
  const isKept = (number) => number % 400 === 7;
  for (let number = 0; number < count; number++) rows.set(idOf(number), title('alpha'));
  let { index } = await PostingIndex.create({ generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits } }, store);
  const write = async (generation, from, to, text) => {
    const changes = [];
    for (let number = from; number < to; number++) if (text === 'alpha' || !isKept(number)) {
      rows.set(idOf(number), title(text));
      changes.push({ id: idOf(number), names: title(text) });
    }
    ({ index } = await index.update(changes, { generation }));
  };
  const check = async (current) => {
    const found = [], fetched = { rows: 0 };
    let cursor;
    do {
      const page = await current.searchPage({ text: 'alpha', limit: 20, cursor, signingKey, scopeKey: 'all', maxSourceCandidates: 1000, ...source(rows, fetched) });
      found.push(...page.results.map(({ object }) => object.id));
      cursor = page.nextCursor;
      assert.ok(fetched.rows < 1000, 'fetched ' + fetched.rows);
      fetched.rows = 0;
    } while (cursor);
    assert.deepEqual(found, [...rows.keys()].filter((id) => rows.get(id)[0].text === 'alpha').sort());
  };
  await write('g1', count, count + extra, 'alpha');
  assert.ok(!index.segmentEntries[0].posting);
  await write('g2', 0, count + extra, 'beta');
  assert.ok(index.segmentEntries.at(-1).posting);
  await check(index);
  await check(await PostingIndex.open(store.current, store, { cacheBytes: 65536 }));
  await write('g3', 100, 200, 'alpha');
  await write('g4', 0, count / 2, 'gamma');
  await check(index);
  await compactAll(index, store, undefined, check);
});

test('replaced rows of many segments do not use up the source candidates of a search', async () => {
  const rows = new Map(), store = new MemoryPostingStore(), segments = 10, size = 3000;
  let { index } = await PostingIndex.create({ generation: 'g0', kinds }, store, { maxMergeDocuments: 400 });
  const write = async (generation, from, to, text) => {
    const changes = [];
    for (let number = from; number < to; number++) {
      rows.set(idOf(number), title(text));
      changes.push({ id: idOf(number), names: title(text) });
    }
    ({ index } = await index.update(changes, { generation }));
  };
  for (let number = 0; number < segments; number++) await write('a' + number, number * size, (number + 1) * size, 'alpha');
  await write('b', 0, segments * size, 'beta');
  await write('c', segments * size, segments * size + 30, 'alpha');
  assert.ok(index.segmentEntries.filter(({ posting }) => posting).length > segments);
  for (const [limit, maxSourceCandidates] of [[40, 1000], [40, 100], [30, 30]]) {
    const { results } = await index.search({ text: 'alpha', limit, maxSourceCandidates, ...source(rows) });
    assert.equal(results.length, 30);
  }
});

test('a step lets other work run while it walks through lists that lost all rows', async (t) => {
  const rows = new Map(), store = new MemoryPostingStore(), total = 120000;
  for (let number = 0; number < total; number++) rows.set(idOf(number), title('alpha'));
  let { index } = await PostingIndex.create({ generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits } }, store);
  ({ index } = await index.update([...rows.keys()].map((id) => ({ id, names: title(' ') })), { generation: 'g1' }));
  ({ index } = await index.publishCompaction(await index.compact({ generation: 'c1' }), { generation: 'r1' }));
  assert.ok(index.compactionDue);
  // Every look at the clock is late, so the rests count the looks.
  let time = 0, rests = 0;
  const { setImmediate: later } = globalThis;
  t.mock.method(performance, 'now', () => time += 10);
  t.mock.method(globalThis, 'setImmediate', (...values) => { rests++; return later(...values); });
  const { base } = await index.compact({ generation: 'c2' });
  assert.equal(base.slices[0].postings, 0);
  // Seven grams and three name keys or more, each in lists of all rows.
  assert.ok(rests >= 10, rests + ' rests');
});

test('a step lets other work run while it skips the rows that newer segments replaced', async (t) => {
  const rows = new Map(), store = new MemoryPostingStore(), segments = 8, size = 20000;
  let { index } = await PostingIndex.create({ generation: 'g0', kinds, initial: { documents: ordered(new Map([[idOf(size), title('beta')]])), ...buildLimits } }, store);
  for (let segment = 0; segment < segments; segment++) {
    for (let number = 0; number < size; number++) rows.set(idOf(number), title('a' + segment));
    ({ index } = await index.update([...rows].map(([id, names]) => ({ id, names })), { generation: 'u' + segment }));
  }
  ({ index } = await index.publishCompaction(await index.compact({ generation: 'c1' }), { generation: 'r1' }));
  assert.equal(index.segmentEntries.length, segments);
  let time = 0, rests = 0;
  const { setImmediate: later } = globalThis, now = t.mock.method(performance, 'now', () => time += 10);
  t.mock.method(globalThis, 'setImmediate', (...values) => { rests++; return later(...values); });
  const { base } = await index.compact({ generation: 'c2' });
  now.mock.restore();
  assert.equal(base.slices.length, 1);
  // Each part of 4,096 entries ends with a rest.
  assert.ok(rests > segments * size / 4096, rests + ' rests');
});

test('a step lets other work run while it looks for the first term of a late slice', async (t) => {
  const rows = new Map(), store = new MemoryPostingStore(), { read } = store;
  for (let number = 0; number < 3000; number++) rows.set(idOf(number), title(number.toString(36) + ' alpha' + number));
  let { index } = await PostingIndex.create({
    generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits }, sliceBytes: 16384,
  }, store, { maxMergeDocuments: 1 });
  const changes = Array.from({ length: 5000 }, (_, number) => ({ id: idOf(3000 + number), names: title(number.toString(36) + ' beta' + number) }));
  ({ index } = await index.update(changes, { generation: 'g1' }));
  // Every look at the clock is late. The first two reads of the segment are for the search.
  let time = 0, reads = [], rests = 0, steps = 0, rested = 0;
  const { setImmediate: later } = globalThis;
  store.read = function (generation, ...range) {
    if (generation === 'g1') reads.push(rests);
    return read.call(this, generation, ...range);
  };
  for (let step = 0; ; step++) {
    reads = [];
    const now = t.mock.method(performance, 'now', () => time += 10);
    const turn = t.mock.method(globalThis, 'setImmediate', (...values) => { rests++; return later(...values); });
    const compaction = await index.compact({ generation: 'c' + step, sliceBytes: 16384 });
    now.mock.restore();
    turn.mock.restore();
    if (!compaction) break;
    steps++;
    if (reads[1] > reads[0]) rested++;
    ({ index } = await index.publishCompaction(compaction, { generation: 'r' + step }));
  }
  // The first slice has no term to look for.
  assert.ok(steps > 4 && rested >= steps - 1, rested + ' of ' + steps);
});

test('numbering takes the newest version of each row from many segments', async () => {
  const rows = new Map(), store = new MemoryPostingStore(), random = randomSource(9), segments = 40;
  for (let number = 0; number < 5000; number++) rows.set(idOf(3 * number), title('alpha ' + number % 50));
  let { index } = await PostingIndex.create({ generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits } }, store, { maxMergeDocuments: 1 });
  for (let number = 0; number < segments; number++) {
    const changes = new Map();
    while (changes.size < 2100) changes.set(idOf(random(15000)), random(5) ? title('beta ' + number + ' ' + random(50)) : null);
    for (const [id, names] of changes) if (names) rows.set(id, names); else rows.delete(id);
    ({ index } = await index.update([...changes].map(([id, names]) => ({ id, names })), { generation: 'u' + number }));
  }
  assert.ok(index.segmentEntries.length >= segments);
  index = await compactAll(index, store);
  await assertSameSearch(index, rows, 'oracle');
});

test('rows that lost their terms are not fetched from slices which have not taken them out yet', async () => {
  const total = 42000, isChanged = (number) => number % 4 === 0;
  for (const [change, initial] of [[title(' '), 'alpha'], [null, 'alpha'], [null, undefined]]) {
    const rows = new Map(), store = new MemoryPostingStore();
    // Without a shared name, each list has one row or a few.
    for (let number = 0; number < total; number++)
      rows.set(idOf(number), title(isChanged(number) ? initial ?? 'alpha ' + (number >> 1) : 'beta ' + number % 997));
    let { index } = await PostingIndex.create({ generation: 'g0', kinds, sliceBytes: 65536, initial: { documents: ordered(rows), ...buildLimits } }, store);
    const changes = [];
    for (let number = 0; number < total; number += 4) {
      changes.push({ id: idOf(number), names: change });
      if (change) rows.set(idOf(number), change); else rows.delete(idOf(number));
    }
    ({ index } = await index.update(changes, { generation: 'g1' }));
    const compaction = await index.compact({ generation: 'c1' });
    ({ index } = await index.publishCompaction(compaction, { generation: 'r1' }));
    // The segment has no terms to merge, but the slices still have the old ones.
    assert.equal(index.segmentEntries.length, 0); assert.ok(index.compactionDue);
    for (const text of ['alpha', 'alp', 'lph']) {
      const fetched = { rows: 0 };
      assert.deepEqual((await index.search({ text, limit: 5, ...source(rows, fetched) })).results, []);
      assert.ok(fetched.rows < 1000, text + ' fetched ' + fetched.rows);
    }
    const { results } = await index.search({ text: 'beta 7', limit: 100, ...source(rows) });
    assert.equal(results.length, 100);
  }
});

test('a search of the base does not look for its rows in segments which it has numbered', async () => {
  const rows = new Map(), store = new MemoryPostingStore(), total = 12000;
  for (let number = 0; number < total; number++) rows.set(idOf(number), title('alpha ' + (number >> 1)));
  let { index } = await PostingIndex.create({ generation: 'g0', kinds, sliceBytes: 65536, initial: { documents: ordered(rows), ...buildLimits } }, store);
  const changes = [];
  for (let number = 0; number < total; number += 4) {
    rows.set(idOf(number), title('beta ' + number));
    changes.push({ id: idOf(number), names: title('beta ' + number) });
  }
  ({ index } = await index.update(changes, { generation: 'g1' }));
  ({ index } = await index.publishCompaction(await index.compact({ generation: 'c1' }), { generation: 'r1' }));
  assert.equal(index.segmentEntries.length, 1); assert.ok(index.compactionDue);
  const read = store.read, found = [...rows.keys()].filter((_, number) => number % 4).slice(0, 40), reads = [];
  // The first search has no reason to look for the replaced rows, and the second one has to do so at once.
  for (const maxSourceCandidates of [10000, 40]) {
    let segmentReads = 0;
    store.read = function (generation, ...range) {
      if (generation === 'g1') segmentReads++;
      return read.call(this, generation, ...range);
    };
    const opened = await PostingIndex.open(store.current, store);
    const { results } = await opened.search({ text: 'alpha', limit: 40, maxSourceCandidates, ...source(rows) });
    assert.deepEqual(results.map(({ object }) => object.id), found);
    reads.push(segmentReads);
  }
  assert.equal(reads[1], reads[0]);
});

test('a row stays in long lists when the deleted one before it ended a chunk', async () => {
  const rows = new Map(), store = new MemoryPostingStore(), total = 60000;
  for (let number = 0; number < total; number++) rows.set(idOf(number), title('alpha' + number % 3));
  let { index } = await PostingIndex.create({ generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits } }, store);
  // Deletes about half of each list in no regular pattern, so that chunks end with deleted rows before current ones.
  const random = randomSource(5), changes = [];
  for (const id of [...rows.keys()]) if (random(2)) { rows.delete(id); changes.push({ id, names: null }); }
  ({ index } = await index.update(changes, { generation: 'g1' }));
  ({ index } = await index.publishCompaction(await index.compact({ generation: 'c1' }), { generation: 'r1' }));
  assert.equal(index.segmentEntries.length, 0); assert.ok(index.compactionDue);
  for (const text of ['alpha1', 'lpha2', 'pha']) {
    const expected = [...rows].filter(([, [{ text: name }]]) => name.includes(text)).map(([id]) => id);
    const { results } = await index.search({ text, limit: total, maxSourceCandidates: total, ...source(rows) });
    assert.deepEqual(results.map(({ object }) => object.id), expected);
  }
});

test('a search passes any number of chunks that lost all rows', async () => {
  const store = new MemoryPostingStore(), rows = new Map(Array.from({ length: 3000 }, (_, number) => [idOf(number), title('alpha')]));
  const { index } = await PostingIndex.create({ generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits } }, store);
  const { reader } = index.base, chunks = 100000, lost = Object.assign(new Uint32Array([7]), { fences: 3 }), kept = new Uint32Array([7]);
  await reader.open();
  for (const [end, expected] of [[lost, Infinity], [kept, 7]]) {
    // All chunks of the list are in memory, and have the ordinal of the row after them.
    reader.lists.descriptor = (number) => [number, 0, 1, 1, 7, 7];
    reader.lists.chunk = ([number]) => number === chunks - 1 ? end : lost;
    Object.defineProperty(reader.base, 'hasOlderSlices', { value: true, configurable: true });
    const page = { first: [chunks], lists: [0], fields: [0, chunks, 7, 7], ordinal: () => undefined };
    let steps = 0;
    const cursor = await reader.cursor({ ranges: [{ page, from: 0, to: 1 }], count: 1 }, { unchecked: 0 }, () => { steps++; });
    assert.equal(await cursor.seek(0), expected);
    // Each chunk counts for the limit of the search.
    assert.ok(steps >= chunks - 1, steps + ' steps');
  }
});

test('chunks of long lists do not nominate the rows at their bounds after these were replaced or deleted', async () => {
  const lists = 700, size = 99;
  for (const change of [title(' '), null]) {
    const rows = new Map(), store = new MemoryPostingStore(), changes = [];
    for (let number = 0; number < lists * size; number++) {
      // Every third row stays, and gets the ordinal of a deleted one.
      const isKept = number % 3 === 0, text = isKept ? 'other' : 'alpha' + Math.floor(number / size);
      rows.set(idOf(number), title(text));
      if (!isKept) changes.push({ id: idOf(number), names: change });
    }
    let { index } = await PostingIndex.create({ generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits } }, store);
    for (const { id, names } of changes) if (names) rows.set(id, names); else rows.delete(id);
    // A few rows of these lists are current again, at a bound and between.
    const again = [1, 50, size * 400 + 97, size * 699 + 98].map((number) => ({ id: idOf(number), names: title('alpha' + Math.floor(number / size)) }));
    ({ index } = await index.update(changes, { generation: 'g1' }));
    ({ index } = await index.publishCompaction(await index.compact({ generation: 'c1' }), { generation: 'r1' }));
    assert.equal(index.segmentEntries.length, 0); assert.ok(index.compactionDue);
    const search = async (text, expected) => {
      const fetched = { rows: 0 }, { results } = await index.search({ text, limit: 10, ...source(rows, fetched) });
      assert.deepEqual(results.map(({ object }) => object.id), expected);
      assert.ok(fetched.rows < 700, text + ' fetched ' + fetched.rows);
    };
    for (const text of ['alpha', 'lph', 'lpha']) await search(text, []);
    for (const { id, names } of again) rows.set(id, names);
    ({ index } = await index.update(again, { generation: 'g2' }));
    for (const text of ['alpha', 'lph', 'lpha']) await search(text, again.map(({ id }) => id));
  }
});

test('the statistics of updates and compaction include every read', async () => {
  const store = new MemoryPostingStore(), ids = Array.from({ length: 9000 }, (_, number) => idOf(number));
  let index, before = 0, steps = 0;
  const count = ({ stats, index: next }) => {
    assert.equal(store.reads - before, stats.readCalls);
    before = store.reads;
    return next;
  };
  index = count(await PostingIndex.create(
    { generation: 'g0', kinds, initial: { documents: ordered(new Map(ids.slice(0, 3000).map((id) => [id, title('alpha ' + id)]))), ...buildLimits } }, store));
  for (let update = 1; update < 4; update++)
    index = count(await index.update(ids.slice(update * 1500, update * 1500 + 3000).map((id) => ({ id, names: title('beta ' + id) })), { generation: 'g' + update }));
  for (let step; (step = await index.compact({ generation: 'c' + steps })); steps++) {
    count(step);
    index = count(await index.publishCompaction(step, { generation: 'r' + steps }));
  }
  assert.ok(steps > 2 && before > 20);
});

test('ordinary updates read neither the initial build nor source rows', async () => {
  const rows = new Map(Array.from({ length: 4000 }, (_, number) => [idOf(number), title('alpha beta ' + number)]));
  const store = new MemoryPostingStore();
  let { index } = await PostingIndex.create({
    generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits },
  }, store);
  for (let batch = 1; batch <= 50; batch++) {
    const { index: next, stats } = await index.update([{ id: idOf(batch), names: title('gamma') }], { generation: 'g' + batch });
    assert.equal(stats.readCalls, 0);
    assert.equal(stats.writeCalls, 2);
    index = next;
  }
  assert.equal(index.baseEntry.generation, 'g0');
});

test('merging posting segments keeps replacements and deletions across chunks', async () => {
  const rows = new Map(Array.from({ length: 5000 }, (_, number) => [idOf(number), title('alpha beta ' + number % 7)]));
  const store = new MemoryPostingStore();
  let { index } = await PostingIndex.create({
    generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits },
  }, store, { maxMergeDocuments: 1 });
  for (const [generation, step, text] of [['g1', 2, 'alpha gamma'], ['g2', 3, 'banana'], ['g3', 5, null]]) {
    const changes = [];
    for (let number = 0; number < 12000; number += step) {
      const id = idOf(number), names = text === null ? null : title(text + ' ' + number % 7);
      if (names) rows.set(id, names); else rows.delete(id);
      changes.push({ id, names });
    }
    ({ index } = await index.update(changes, { generation }));
  }
  assert.deepEqual(index.segmentEntries.map(({ posting }) => Boolean(posting)), [true, true, true]);
  await assertSameSearch(index, rows, 'oracle');
  index = await compactAll(index, store, { sliceBytes: 65536 }, (index) => assertSameSearch(index, rows, 'oracle'));
});

test('a failed read ends an operation only once its other reads have ended', async () => {
  const rows = new Map(Array.from({ length: 6000 }, (_, number) => [idOf(number), title('alpha ' + number.toString(36) + ' beta' + number % 90)]));
  const store = new MemoryPostingStore(), { read } = store, failure = new Error('read failed');
  let { index, reference } = await PostingIndex.create({
    generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits }, sliceBytes: 16384,
  }, store);
  assert.ok(index.baseEntry.slices.length > 4);
  for (let batch = 0; batch < 3; batch++) {
    const changes = Array.from({ length: 5000 - 2400 * batch }, (_, at) => ({ id: idOf(7000 + 7 * at + batch), names: title('alpha gamma' + at) }));
    for (const { id, names } of changes) rows.set(id, names);
    ({ index } = await index.update(changes, { generation: 'u' + batch }));
  }
  reference = index.reference;
  let calls = 0, active = 0, failing = 0, together = 0;
  store.read = async function (...range) {
    active++;
    try {
      if (++calls === failing) { together = Math.max(together, active); throw failure; }
      for (let turn = 0; turn < 3; turn++) await new Promise(setImmediate);
      return await read.apply(this, range);
    } finally { active--; }
  };
  const open = () => PostingIndex.open(reference, store);
  const operations = [open,
    async () => (await open()).search({ text: 'alpha beta1', limit: 5, ...source(rows) }),
    async () => (await open()).compact({ generation: 'c' + calls + '-' + failing })];
  for (const run of operations) {
    failing = calls = 0;
    await run();
    const last = calls, step = Math.max(1, Math.floor(last / 60));
    together = 0;
    for (let at = 1; at <= last; at += step) {
      calls = 0; failing = at;
      await assert.rejects(run(), (error) => error === failure);
      assert.equal(active, 0, 'read ' + at + ' of ' + last);
    }
  }
});

test('a slice can end at a name of any length', async () => {
  const rows = new Map([['id-1', title('z'.repeat(200000))], ['id-2', title('alpha')]]), store = new MemoryPostingStore();
  let { index } = await PostingIndex.create({ generation: 'g0', kinds }, store);
  ({ index } = await index.update([...rows].map(([id, names]) => ({ id, names })), { generation: 'g1' }));
  index = await compactAll(index, store, { sliceBytes: 1 });
  assert.ok(index.baseEntry.slices.some(({ first }) => first.length > 200000));
  await assertSameSearch(index, rows, 'oracle');
});

test('compaction rewrites one slice of the base at a time while updates continue', async () => {
  const random = randomSource(5), text = () => random(60000).toString(36) + ' ' + random(900).toString(36) + (random(4) ? '' : ' café');
  const rows = new Map(Array.from({ length: 4000 }, (_, number) => [idOf(3 * number), title(text())])), store = new MemoryPostingStore();
  const kept = new Map();
  const sliceBytes = 32768;
  let { index } = await PostingIndex.create({
    generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits }, sliceBytes,
  }, store), batch = 0;
  assert.ok(index.baseEntry.slices.length > 4);
  const check = async () => {
    const oracle = rebuilt(rows, 'oracle');
    const texts = ['caf', 'a1', 'b2 ca', 'zz', ...[...rows.values()].slice(0, 9).map(([{ text }]) => text.slice(0, 4))];
    for (const text of texts) for (const limit of [5, 100]) {
      const options = { text, limit, ...source(rows, undefined, kept) };
      assert.deepEqual(await outcome(() => index.search(options)), await outcome(() => oracle.search(options)), text);
    }
  };
  const checkNext = (next) => {
    index = next;
    return check();
  };
  const change = async (count) => {
    const changes = new Map();
    while (changes.size < count) {
      const id = idOf(random(13000));
      changes.set(id, random(4) ? title(text()) : null);
    }
    for (const [id, names] of changes) {
      if (rows.has(id)) kept.set(id, rows.get(id));
      if (names) rows.set(id, names); else rows.delete(id);
    }
    const written = await index.update([...changes].map(([id, names]) => ({ id, names })), { generation: 'u' + ++batch });
    store.remove(written.retired);
    index = written.index;
  };
  for (let round = 0; round < 3; round++) {
    // An update of this size has pages at once.
    await change(2500);
    let steps = 0, moved = 0;
    do {
      const pinned = index, compaction = await pinned.compact({ generation: 'c' + ++batch, sliceBytes });
      await change(40);
      assert.equal((await pinned.publishCompaction(compaction, { generation: 'stale' + batch })).status, 'conflict');
      store.remove([{ generation: 'stale' + batch, stream: 'root' }]);
      const published = await index.publishCompaction(compaction, { generation: 'r' + batch });
      assert.equal(published.status, 'published');
      store.remove(published.retired);
      index = published.index;
      if (compaction.base) assert.equal((await index.publishCompaction(compaction, { generation: 'late' })).status, 'superseded');
      assert.equal(store.streams.size, streamCount(index));
      if (steps++ % 3 === 0) index = await PostingIndex.open(store.current, store);
      if (compaction.base) moved++;
      await check();
    } while (index.compactionDue || !moved || index.segmentEntries.some(({ posting }) => posting));
    assert.ok(moved > 4);
    assert.ok(index.segmentEntries.every(({ posting }) => !posting));
  }
  index = (await index.update([...rows.keys()].map((id) => ({ id, names: null })), { generation: 'none' })).index;
  rows.clear();
  index = await compactAll(index, store, { sliceBytes }, checkNext);
  rows.set('one', title('alone'));
  index = (await index.update([{ id: 'one', names: rows.get('one') }], { generation: 'one' })).index;
  index = await compactAll(index, store, { sliceBytes }, checkNext);
  assert.deepEqual(index.baseEntry.ids.map(({ entry }) => entry.weight), [1]);
});

test('edits of some terms and IDs leave the other slices of the base as they are', async () => {
  const random = randomSource(8), letters = 'abcdefghijklmnopqrstuvwxyz';
  const text = (from, count) => Array.from({ length: 4 }, () => letters[from + random(count)]).join('') + ' ' + letters[from + random(count)].repeat(3);
  const rows = new Map(Array.from({ length: 66000 }, (_, number) => [idOf(number), title(text(0, 20) + ' www')])), store = new MemoryPostingStore();
  let { index } = await PostingIndex.create({
    generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits }, sliceBytes: 65536,
  }, store);
  const streams = ({ baseEntry: { ids, slices } }) => [ids, slices].map((parts) => new Set(parts.map(({ entry }) => entry.generation + entry.stream)));
  const first = streams(index), kept = (part) => [...streams(index)[part]].filter((stream) => first[part].has(stream)).length;
  assert.equal(first[0].size, 2);
  const check = async () => {
    const oracle = rebuilt(rows, 'oracle');
    for (const text of ['uv', 'xyz', 'zzz', 'vw yyy', 'ab', 'ccc', 'aaa b', 'tu', 'y', 'www', 'www ab']) {
      const options = { text, limit: 60, ...source(rows) };
      assert.deepEqual(await outcome(() => index.search(options)), await outcome(() => oracle.search(options)), text);
    }
  };
  // The list of a term that every row has is merged in parts. Later rounds replace rows of the first ones, and join slices that took in different segments.
  for (const [round, from, sliceBytes] of [[1, 20, 65536], [2, 20, 65536], [3, 19, 65536], [4, 21, 262144]]) {
    const changes = Array.from({ length: 2500 }, (_, at) => ({
      id: idOf(65600 + at) + (at % 5 ? '' : 'x'), names: random(9) ? title(text(from, 26 - from)) : null,
    })).sort((a, b) => a.id < b.id ? -1 : 1);
    for (const { id, names } of changes) if (names) rows.set(id, names); else rows.delete(id);
    const written = await index.update(changes, { generation: 'g' + round });
    store.remove(written.retired);
    index = await compactAll(written.index, store, { sliceBytes });
    if (round < 4) {
      assert.equal(kept(0), 1);
      assert.ok(kept(1) > 5);
    }
    assert.equal(store.streams.size, streamCount(index));
    if (round > 2) await check();
    index = await PostingIndex.open(store.current, store);
  }
});

/** Fills the buffer of a merge read late, as a file or database would, and can fail one of these reads. */
class FillingStore extends MemoryPostingStore {
  filled = 0;
  /** How many more merge reads succeed. */
  left = Infinity;
  async read(generation, stream, offset, length, target) {
    const bytes = await super.read(generation, stream, offset, length);
    if (!target) return bytes;
    assert.equal(target.byteLength, length);
    this.filled++;
    if (!this.left--) {
      this.left = Infinity;
      throw new Error('read failed');
    }
    return new Promise((resolve) => setTimeout(() => {
      target.set(bytes);
      resolve(target);
    }, this.filled % 3));
  }
}

test('merges write the same bytes with reused read buffers, also after a failed merge', async () => {
  const merge = async (store, fail) => {
    const rows = new Map(Array.from({ length: 6000 }, (_, number) => [idOf(number), title('alpha beta ' + number * 7919 % 9973)]));
    let { index } = await PostingIndex.create({
      generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits },
    }, store, { maxMergeDocuments: 1 });
    for (const [generation, step] of [['g1', 2], ['g2', 3]]) {
      const changes = [];
      for (let number = 0; number < 9000; number += step) {
        const id = idOf(number), names = title('gamma ' + number * step);
        rows.set(id, names);
        changes.push({ id, names });
      }
      ({ index } = await index.update(changes, { generation }));
    }
    for (const generation of ['plan', 'slice']) {
      if (fail) {
        // By then the merge holds finished pages that were not written.
        store.left = generation === 'plan' ? 2 : 5;
        await assert.rejects(index.compact({ generation: generation + '-failed' }), /read failed/);
      }
      const compaction = await index.compact({ generation });
      ({ index } = await index.publishCompaction(compaction, { generation: generation + '-root' }));
    }
    assert.equal(index.segmentEntries.length, 0);
    await assertSameSearch(index, rows, 'oracle');
    return ['plan/ids-0', 'plan/numbers', 'plan/base', 'slice/slice-0'].map((name) => Buffer.concat(store.streams.get(name)));
  };
  const store = new FillingStore();
  assert.deepEqual(await merge(store, true), await merge(new MemoryPostingStore(), false));
  assert.ok(store.filled > 2);
});

test('overlapping, failed and repeated searches match when evicted cache memory is used again', async () => {
  const random = randomSource(11), word = () => random(4000).toString(36).padStart(3, 'k');
  const rows = new Map(Array.from({ length: 12000 }, (_, number) => [idOf(number), title(`${word()} ${word()}${word()} ${random(4) ? word() : 'zebra'}`)]));
  const store = new FillingStore();
  // Far less than these searches read, so blocks are evicted while others still search them.
  const { index } = await PostingIndex.create({
    generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits },
  }, store, { cacheBytes: 1.5 * 1048576 });
  const oracle = rebuilt(rows, 'oracle');
  let failed = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let step = 0; step < 60; step++) {
      const text = word().slice(0, 2 + random(2)) + (random(3) ? '' : random(2) ? ' ebr' : ' ' + word().slice(0, 2));
      const options = { text, limit: 30, ...source(rows) };
      if (random(6) === 0) store.left = random(3);
      let found = await outcome(() => index.search(options));
      for (; found === 'read failed'; failed++) found = await outcome(() => index.search(options));
      assert.deepEqual(found, await outcome(() => oracle.search(options)), text);
      assert.ok(index.cacheUsage().cache <= 1.5 * 1048576);
    }
  }));
  assert.ok(failed > 5);
});

test('paging continues by rank and ID after an update', async () => {
  const state = await indexed(3);
  const options = { text: 'alpha', limit: 10, signingKey, scopeKey: 'all', ...source(state.rows) };
  const first = await state.index.searchPage(options);
  const last = first.results.at(-1).object.id;
  await state.write('later', ['row-00000', 'row-00055x'], 'alpha');
  const second = await state.index.searchPage({ ...options, cursor: first.nextCursor });
  const expected = [...state.rows.keys()].sort().filter((id) => id > last).slice(0, 10);
  assert.deepEqual(second.results.map(({ object }) => object.id), expected);
  await assert.rejects(state.index.searchPage({ ...options, text: 'alp', cursor: first.nextCursor }), /POSTING_CURSOR_INVALID/);
});

test('values larger than the cache are not kept in it', async () => {
  const rows = new Map(Array.from({ length: 3000 }, (_, number) => [idOf(number), title('alpha ' + number)]));
  for (const cacheBytes of [0, 4096]) {
    const { index } = await PostingIndex.create({
      generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits },
    }, new MemoryPostingStore(), { cacheBytes });
    for (const text of ['alpha', '17', 'alpha 29']) {
      assert.equal((await index.search({ text, limit: 5, ...source(rows) })).results.length, 5);
      assert.ok(index.cacheUsage().cache <= cacheBytes);
    }
  }
});

test('the cache limit includes the objects of many short lists', async () => {
  const word = (number) => 'q' + (number >> 1).toString(6).padStart(6, '0');
  const rows = new Map(Array.from({ length: 6000 }, (_, number) => [idOf(number), title(word(number))])), cacheBytes = 524288;
  const { index } = await PostingIndex.create({
    generation: 'g0', kinds, initial: { documents: ordered(rows), ...buildLimits },
  }, new MemoryPostingStore(), { cacheBytes });
  for (let number = 0; number < rows.size; number += 2) {
    assert.equal((await index.search({ text: word(number), limit: 5, ...source(rows) })).results.length, 2);
    const { cache } = index.cacheUsage(), { chunks } = index.base.reader.cacheUsage();
    assert.ok(chunks <= cache && cache <= cacheBytes, `${chunks} ${cache}`);
  }
});

test('an update rejects a name which no page can hold, and accepts the longest others', async () => {
  const { store, index, rows } = await indexed(1, undefined, 1);
  for (const text of ['z'.repeat(262144), '\u0e01'.repeat(90000), '"'.repeat(131072), 'J\u030c'.repeat(90000)])
    await assert.rejects(index.update([{ id: 'a', names: title(text) }], { generation: 'x' }), /POSTING_LEXICON_ENTRY_TOO_LARGE/);
  rows.set('a', title('z'.repeat(262000))).set('b', title('\u0e01'.repeat(87000)));
  const written = await index.update(['a', 'b'].map((id) => ({ id, names: rows.get(id) })), { generation: 'long' });
  const settled = await compactAll(written.index, store);
  for (const text of ['zz', '\u0e01\u0e01', 'alpha'])
    assert.equal((await settled.search({ text, limit: 5, ...source(rows) })).results.length, 1);
});

test('invalid changes and an aborted update leave the snapshot current', async () => {
  const { store, index } = await indexed(1);
  for (const kinds of [[], ['title', 'title'], ['']])
    await assert.rejects(PostingIndex.create({ generation: 'x', kinds }, new MemoryPostingStore()), /POSTING_BUILD_OPTIONS/);
  const { generation } = store.current;
  await assert.rejects(index.update([{ id: 'a', names: [] }, { id: 'a', names: null }], { generation: 'x' }), /POSTING_SOURCE_ID_INVALID/);
  await assert.rejects(index.update([{ id: 'a', names: [{ kind: 'other', text: 'x' }] }], { generation: 'x' }), /POSTING_UNKNOWN_NAME_KIND/);
  const abort = new AbortController();
  const write = store.write;
  store.write = async (...args) => { await write.apply(store, args); abort.abort(); };
  await assert.rejects(index.update([{ id: 'a', names: title('x') }], { generation: 'x', signal: abort.signal }), { name: 'AbortError' });
  assert.equal(store.current.generation, generation);
  assert.equal((await index.update([], { generation: 'x' })).status, 'unchanged');
});
