import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration } from '../dist/index.js';
import { buildFuzzyIndex, FuzzyReader } from '../dist/fuzzy.js';

const kinds = ['title', 'alias'];
const row = (id, text, kind = 'title') => ({ id, names: [{ kind, text }] });
let generationNumber = 0;
function fixture(rows, { current = new Map(rows.map(value => [value.id, value])),
  nativeFailure, afterFuzzyRead } = {}) {
  const generation = 'fuzzy-e4-review-' + ++generationNumber;
  const native = buildPostingGeneration(rows, { generation, kinds });
  const fuzzy = buildFuzzyIndex(rows, native.manifest);
  const calls = { native: 0, fuzzy: 0, source: 0 };
  const reader = new FuzzyReader(native.manifest, {
    async readPages(generationRead, kind, pages) {
      assert.equal(generationRead, generation); calls.native++;
      if (nativeFailure !== undefined) throw nativeFailure;
      return new Map(pages.map(page => [page, native.pages.get(kind)[page]]));
    },
  }, fuzzy.manifest, {
    async readPages(generationRead, pages) {
      assert.equal(generationRead, generation); calls.fuzzy++;
      const found = new Map(pages.map(page => [page, fuzzy.pages[page]]));
      afterFuzzyRead?.(); return found;
    },
  });
  return { reader, calls, request: {
    getId: value => value.id, getNames: value => value.names,
    fetchSources: async ids => {
      calls.source++;
      return ids.flatMap(id => current.has(id) ? [current.get(id)] : []);
    },
  } };
}
const ids = result => result.results.map(hit => hit.object.id);
function search(f, method, options) {
  return f.reader[method]({ ...f.request, activation: 'always', ...options,
    ...(method === 'searchPage' ? { scopeKey: 'e4-review', signingKey: 'fuzzy-e4-review-signing-key' } : {}) });
}
async function rejectsWith(promise, expected) {
  const outcome = await promise.then(value => ({ fulfilled: true, value }), error => ({ fulfilled: false, error }));
  assert.equal(outcome.fulfilled, false, 'request must reject');
  assert.strictEqual(outcome.error, expected);
}

test('empty single-group trie nomination completes without opening native storage', { timeout: 10000 }, async () => {
  for (const method of ['search', 'searchPage']) {
    const failure = new Error('native storage must not open after empty nomination');
    const f = fixture([row('only', 'alpha')], { nativeFailure: failure });
    try {
      const outcome = await search(f, method, { text: 'x a', scope: 'whole', radius: 0 })
        .then(value => ({ fulfilled: true, value }), error => ({ fulfilled: false, error }));
      assert.equal(outcome.fulfilled, true, 'empty trie nomination must complete without native I/O');
      assert.deepEqual(ids(outcome.value), []);
      assert.equal(outcome.value.complete, true);
      assert.deepEqual(outcome.value.reasons, []);
      assert.equal(outcome.value.termKeys, 0);
      assert.equal(outcome.value.cursorSteps, 0);
      assert.equal(outcome.value.nextCursor, undefined);
      assert.equal(f.calls.native, 0);
      assert.equal(f.calls.source, 0);
      assert(f.calls.fuzzy > 0);
    } finally { f.reader.clearCache(); }
  }
});

test('linear trie paths reuse a bounded number of edit rows', { timeout: 10000 }, async () => {
  // Build the immutable fixture before observing query allocations.
  const f = fixture([row('long', 'a'.repeat(1000))]);
  const Original = globalThis.Uint32Array;
  let allocations = 0, result;
  const Observed = new Proxy(Original, {
    construct(target, args, newTarget) {
      if (args[0] === 33) allocations++;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    globalThis.Uint32Array = Observed;
    result = await search(f, 'search', { text: 'b'.repeat(32), scope: 'infix', radius: 1 });
  } finally {
    globalThis.Uint32Array = Original;
    f.reader.clearCache();
  }
  // The request has settled and the global constructor is restored before assertions.
  assert.equal(result.complete, true);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(ids(result), []);
  assert.equal(result.states, 1001);
  assert.equal(result.editCells, 33000);
  assert.equal(result.termKeys, 0);
  assert.equal(f.calls.source, 0);
  assert(allocations <= 3, 'linear trie paths must not retain one edit row per depth');
});

test('empty and nonempty fuzzy paths preserve cancellation and storage failures', { timeout: 10000 }, async () => {
  for (const method of ['search', 'searchPage']) {
    const failure = new Error('nonempty nomination native failure');
    const live = fixture([row('only', 'a b')], { nativeFailure: failure });
    try {
      await rejectsWith(search(live, method, { text: 'a b', scope: 'whole', radius: 0 }), failure);
      assert(live.calls.native > 0);
    } finally { live.reader.clearCache(); }
    for (const reason of [null, { cancelled: 'during empty trie fill' }]) {
      const controller = new AbortController();
      const cancelled = fixture([row('only', 'alpha')], { afterFuzzyRead: () => controller.abort(reason) });
      try {
        await rejectsWith(search(cancelled, method, {
          text: 'x a', scope: 'whole', radius: 0, signal: controller.signal,
        }), reason);
        assert.equal(cancelled.calls.native, 0);
      } finally { cancelled.reader.clearCache(); }
    }
    const reason = { cancelled: 'before reuse of a single-token cost' }, controller = new AbortController();
    const scoring = fixture([row('one', 'cot')]);
    try {
      await rejectsWith(search(scoring, method, {
        text: 'cat', scope: 'whole', radius: 1, maxEditCells: 24, signal: controller.signal,
        getNames(value) { controller.abort(reason); return value.names; },
      }), reason);
    } finally { scoring.reader.clearCache(); }
  }
});

test('single-token fuzzy names complete without a duplicate whole-name edit pass', { timeout: 10000 }, async () => {
  for (const method of ['search', 'searchPage']) for (const metric of ['osa', 'levenshtein']) {
    const f = fixture([row('one', 'cot')]);
    try {
      const result = await search(f, method, {
        text: 'cat', scope: 'whole', radius: 1, metric, maxEditCells: 24,
      });
      assert.equal(result.complete, true, 'single-token whole name must not spend a second edit pass');
      assert.deepEqual(result.reasons, []);
      assert.deepEqual(ids(result), ['one']);
      assert.equal(result.results[0].stage, 'fuzzy');
      assert.equal(result.results[0].distance, 1);
      assert.equal(result.results[0].kind, 'title');
      assert.equal(result.editCells, 24);
      assert.equal(result.nextCursor, undefined);
    } finally { f.reader.clearCache(); }
  }
});

test('single-token prefixes reuse their already computed full-name prefix cost', { timeout: 10000 }, async () => {
  for (const method of ['search', 'searchPage']) {
    const f = fixture([row('one', 'cotton')]);
    try {
      const result = await search(f, method, {
        text: 'cat', scope: 'prefix', radius: 1, maxEditCells: 28,
      });
      assert.equal(result.complete, true, 'single-token prefix must not spend a second prefix edit pass');
      assert.deepEqual(result.reasons, []);
      assert.deepEqual(ids(result), ['one']);
      assert.equal(result.results[0].stage, 'fuzzy');
      assert.equal(result.results[0].distance, 1);
      assert.equal(result.editCells, 28);
      assert.equal(result.nextCursor, undefined);
    } finally { f.reader.clearCache(); }
  }
});

test('multiword names, Unicode and configured kind priority can still improve scores', { timeout: 10000 }, async () => {
  const cases = [
    { stored: 'cot', text: 'cat', names: [{ kind: 'title', text: 'red cot' }], kind: 'title', distance: 1 },
    { stored: 'cot', text: 'cat', names: [{ kind: 'alias', text: 'cat suffix' }, { kind: 'title', text: 'cot' }],
      kind: 'alias', distance: 0 },
    { stored: 'cot', text: 'cat', names: [{ kind: 'alias', text: 'cot' }, { kind: 'title', text: 'cot' }],
      kind: 'title', distance: 1 },
    { stored: 'cafè', text: 'cafe\u0301', names: [{ kind: 'title', text: 'the CAFÈ' }], kind: 'title', distance: 1 },
  ];
  for (const value of cases) {
    const current = new Map([['one', { id: 'one', names: value.names }]]);
    const f = fixture([row('one', value.stored)], { current });
    try {
      const result = await search(f, 'search', { text: value.text, scope: 'whole', radius: 1 });
      assert.equal(result.complete, true);
      assert.deepEqual(result.reasons, []);
      assert.deepEqual(ids(result), ['one']);
      assert.equal(result.results[0].distance, value.distance);
      assert.equal(result.results[0].kind, value.kind);
    } finally { f.reader.clearCache(); }
  }
  const ranking = fixture([row('a-token', 'red cot'), row('z-whole', 'cot')]);
  try {
    const result = await search(ranking, 'search', { text: 'cat', scope: 'whole', radius: 1, limit: 2 });
    assert.equal(result.complete, true);
    assert.deepEqual(ids(result), ['z-whole', 'a-token']);
  } finally { ranking.reader.clearCache(); }
});
