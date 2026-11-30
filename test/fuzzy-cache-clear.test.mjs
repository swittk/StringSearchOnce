import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { buildPostingGeneration } from '../dist/index.js';
import { buildFuzzyIndex, FuzzyReader } from '../dist/fuzzy.js';

const turn = () => new Promise(resolve => setImmediate(resolve));
async function observeTurns(predicate) {
  for (let count = 0; count < 32 && !predicate(); count++) await turn();
  return predicate();
}
function observe(promise) {
  const state = { settled: false, rejected: false, value: undefined, error: undefined };
  state.done = promise.then(value => { state.settled = true; state.value = value; }, error => {
    state.settled = true; state.rejected = true; state.error = error;
  });
  return state;
}
function fixture(text = 'coffee') {
  const rows = [{ id: 'a', names: [{ kind: 'title', text }] }];
  const native = buildPostingGeneration(rows, { generation: 'fuzzy-clear', kinds: ['title'] });
  const fuzzy = buildFuzzyIndex(rows, native.manifest);
  const postingStore = { async readPages(generation, kind, pages) {
    assert.equal(generation, native.manifest.generation);
    return new Map(pages.map(page => [page, native.pages.get(kind)[page]]));
  } };
  const sidecar = { async readPages(generation, pages) {
    assert.equal(generation, fuzzy.manifest.generation);
    return new Map(pages.map(page => [page, fuzzy.pages[page]]));
  } };
  return { rows, native, fuzzy, postingStore, sidecar,
    request: { text: 'cofee', activation: 'always', radius: 1,
      fetchSources: async ids => rows.filter(row => ids.includes(row.id)),
      getId: row => row.id, getNames: row => row.names } };
}
const ids = result => result.results.map(hit => hit.object.id);

test('clearing a pending cold root prevents late cache retention and preserves its shared open', { timeout: 10000 }, async () => {
  const f = fixture(), controller = new AbortController(), reason = new Error('cold root waiter cancelled');
  let release, entered = false, loads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const reader = new FuzzyReader(f.native.manifest, f.postingStore, f.fuzzy.manifest, {
    async readPages(generation, pages) {
      loads++; entered = true; await gate; return f.sidecar.readPages(generation, pages);
    },
  });
  const first = observe(reader.search({ ...f.request, signal: controller.signal }));
  let sharedOpen;
  try {
    const started = await observeTurns(() => entered);
    sharedOpen = observe(reader.open());
    controller.abort(reason);
    const detachedWhileBlocked = await observeTurns(() => first.settled);
    reader.clearCache();
    const emptyAtClear = reader.cacheUsage().trie === 0, coldLoads = loads;
    release(); await Promise.all([first.done, sharedOpen.done]);
    assert(started); assert(detachedWhileBlocked, 'cancellation must detach before releasing storage');
    assert(first.rejected); assert.equal(first.error, reason);
    assert.equal(sharedOpen.rejected, false); assert.equal(coldLoads, 1); assert.equal(loads, 1);
    assert(emptyAtClear);
    assert.equal(reader.cacheUsage().trie, 0, 'a root fill started before clear must not retain a late entry');
    assert.deepEqual(ids(await reader.search(f.request)), ['a']);
    assert.equal(loads, 2, 'the next source query must refill the cleared root once');
    assert(reader.cacheUsage().trie > 0);
  } finally {
    release(); await Promise.all([first.done, sharedOpen?.done]); reader.clearCache();
  }
});

test('clearing a loaded trie skips pending page retention while preserving immutable shared views', { timeout: 10000 }, async () => {
  const f = fixture('a'.repeat(4200));
  assert.equal(f.fuzzy.manifest.pages, 2, 'the bounded fixture must have a nonroot page');
  const expected = inflateRawSync(f.fuzzy.pages[1]), expectedWord = expected.readUInt32LE(0);
  let release, entered = false, loads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const reader = new FuzzyReader(f.native.manifest, f.postingStore, f.fuzzy.manifest, {
    async readPages(generation, pages) {
      loads++;
      if (pages.includes(1)) { entered = true; await gate; }
      return f.sidecar.readPages(generation, pages);
    },
  });
  const controller = new AbortController(), reason = new Error('nonroot page waiter cancelled');
  let first, survivor, held, afterClear;
  try {
    await reader.open(); assert.equal(loads, 1);
    // Target a real logical word without a large edit-distance query. These existing
    // internal methods let the test hold the exact immutable page used by traversal.
    const trie = reader.loaded.value, word = 65536 / 4;
    first = observe(trie.word(word, controller.signal));
    survivor = observe(trie.word(word));
    held = observe(trie.loadPage(1).promise);
    const started = await observeTurns(() => entered);
    controller.abort(reason);
    const detachedWhileBlocked = await observeTurns(() => first.settled);
    reader.clearCache();
    afterClear = observe(trie.word(word));
    const coldLoads = loads;
    release(); await Promise.all([first.done, survivor.done, held.done, afterClear.done]);
    assert(started); assert(detachedWhileBlocked);
    assert(first.rejected); assert.equal(first.error, reason);
    for (const state of [survivor, held, afterClear]) assert.equal(state.rejected, false);
    assert.equal(survivor.value, expectedWord); assert.equal(afterClear.value, expectedWord);
    assert.equal(coldLoads, 2); assert.equal(loads, 2, 'post-clear callers must still share the existing fill');
    const view = held.value, bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    assert.deepEqual(Buffer.from(bytes), expected);
    assert.equal(reader.cacheUsage().trie, 0, 'a pre-clear page fill must not restore cache ownership');
    assert.equal(await trie.word(word), expectedWord); assert.equal(loads, 3);
    assert(reader.cacheUsage().trie > 0, 'fresh demand may cache a new fill');
    assert.deepEqual(Buffer.from(bytes), expected, 'refill must not mutate an earlier held page');
    reader.clearCache(); assert.deepEqual(Buffer.from(bytes), expected, 'clear must preserve held immutable bytes');
  } finally {
    release(); await Promise.all([first?.done, survivor?.done, held?.done, afterClear?.done]); reader.clearCache();
  }
});

test('a cleared pending root preserves failure identity and retries without stale ownership', { timeout: 10000 }, async () => {
  const f = fixture(), controller = new AbortController(), reason = new Error('cancel before failed root');
  const failure = new Error('immutable root transport failed');
  let release, fail, entered = false, loads = 0;
  const gate = new Promise((resolve, reject) => { release = resolve; fail = reject; });
  const reader = new FuzzyReader(f.native.manifest, f.postingStore, f.fuzzy.manifest, {
    async readPages(generation, pages) {
      if (++loads === 1) { entered = true; await gate; }
      return f.sidecar.readPages(generation, pages);
    },
  });
  const first = observe(reader.search({ ...f.request, signal: controller.signal }));
  let survivor;
  try {
    const started = await observeTurns(() => entered);
    survivor = observe(reader.search(f.request)); await turn();
    controller.abort(reason);
    const detachedWhileBlocked = await observeTurns(() => first.settled);
    reader.clearCache();
    if (entered) fail(failure); else release();
    await Promise.all([first.done, survivor.done]); await turn();
    assert(started); assert(detachedWhileBlocked);
    assert(first.rejected); assert.equal(first.error, reason);
    assert(survivor.rejected); assert.equal(survivor.error, failure);
    assert.equal(loads, 1); assert.equal(reader.cacheUsage().trie, 0);
    assert.deepEqual(ids(await reader.search(f.request)), ['a']);
    assert.equal(loads, 2); assert(reader.cacheUsage().trie > 0);
  } finally {
    if (entered) fail(failure); else release();
    await Promise.all([first.done, survivor?.done]); await turn(); reader.clearCache();
  }
});
