import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration } from '../dist/index.js';
import { buildFuzzyIndex, FuzzyReader } from '../dist/fuzzy.js';

const kinds = ['title', 'alias'];
const row = (id, text, kind = 'title') => ({ id, names: [{ kind, text }] });
let generationNumber = 0;
function fixture(rows, current = new Map(rows.map(value => [value.id, value]))) {
  const generation = 'fuzzy-shortcuts-' + ++generationNumber;
  const native = buildPostingGeneration(rows, { generation, kinds });
  const fuzzy = buildFuzzyIndex(rows, native.manifest);
  const reader = new FuzzyReader(native.manifest, {
    async readPages(generationRead, kind, pages) {
      assert.equal(generationRead, generation);
      return new Map(pages.map(page => [page, native.pages.get(kind)[page]]));
    },
  }, fuzzy.manifest, {
    async readPages(generationRead, pages) {
      assert.equal(generationRead, generation);
      return new Map(pages.map(page => [page, fuzzy.pages[page]]));
    },
  });
  return { reader, request: {
    getId: value => value.id, getNames: value => value.names,
    fetchSources: async ids => ids.flatMap(id => current.has(id) ? [current.get(id)] : []),
  } };
}
const ids = result => result.results.map(hit => hit.object.id);
function search(f, method, options) {
  return f.reader[method]({ ...f.request, activation: 'always', ...options,
    ...(method === 'searchPage' ? { scopeKey: 'shortcuts', signingKey: 'fuzzy-shortcuts-signing-key' } : {}) });
}
async function rejectsWith(promise, expected) {
  const settled = await promise.then(value => ({ fulfilled: true, value }),
    error => ({ fulfilled: false, error }));
  assert.equal(settled.fulfilled, false, 'request must reject');
  assert.strictEqual(settled.error, expected);
}

test('an empty required fuzzy group stops nomination and preserves ordinary hits', async () => {
  const empty = fixture([row('only', 'alpha')]);
  try {
    const result = await search(empty, 'search', {
      text: 'x a', scope: 'multiword', radius: 0, maxStates: 1,
    });
    assert.deepEqual(ids(result), []);
    assert.equal(result.complete, true);
    assert.deepEqual(result.reasons, []);
    assert.equal(result.states, 1);
    assert.equal(result.termKeys, 0);
    assert.equal(result.sourceReads, 0);
    assert.equal(result.cursorSteps, 0);
  } finally { empty.reader.clearCache(); }

  const ordinary = fixture([row('ordinary', 'xalpha beta')]);
  try {
    const options = { text: 'alpha beta', scope: 'multiword', radius: 0, maxStates: 1 };
    const native = await search(ordinary, 'search', { ...options, activation: 'off' });
    assert.deepEqual(ids(native), ['ordinary']);
    const result = await search(ordinary, 'search', options);
    assert.deepEqual(result.results, native.results);
    assert.equal(result.complete, true);
    assert.deepEqual(result.reasons, []);
    assert.equal(result.states, 1);
    assert.equal(result.sourceReads, native.sourceReads);
    assert.equal(result.sourceCandidates, native.sourceCandidates);
    assert.equal(result.cursorSteps, native.cursorSteps);
  } finally { ordinary.reader.clearCache(); }
});

test('nonempty fuzzy word groups still intersect all required words', async () => {
  const f = fixture([row('both', 'alphx beta'), row('first', 'alphx'), row('second', 'beta')]);
  try {
    const result = await search(f, 'search', {
      text: 'alpha beta', scope: 'multiword', radius: 1, lastWordPrefix: false,
    });
    assert.equal(result.complete, true);
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(ids(result), ['both']);
    assert.equal(result.results[0].distance, 1);
    assert.equal(result.results[0].kind, 'title');
    assert.equal(result.sourceCandidates, 1);
    assert(result.states > 1);
  } finally { f.reader.clearCache(); }
});

test('fuzzy work ceilings preserve cancellation reasons including null', async () => {
  for (const method of ['search', 'searchPage']) {
    for (const reason of [null, new Error('cancelled at source scoring')]) {
      const f = fixture([row('one', 'cot')]);
      const controller = new AbortController();
      let names = 0;
      try {
        await rejectsWith(search(f, method, {
          text: 'cat', radius: 1, maxEditCells: 12, signal: controller.signal,
          getNames() {
            names++;
            controller.abort(reason);
            return [{ kind: 'title', text: 'cut' }];
          },
        }), reason);
        assert.equal(names, 1);
      } finally { f.reader.clearCache(); }
    }
  }
});

test('live fuzzy ceilings remain incomplete and callback failures retain identity', async () => {
  for (const method of ['search', 'searchPage']) {
    const live = fixture([row('one', 'cot')]);
    try {
      const result = await search(live, method, {
        text: 'cat', radius: 1, maxEditCells: 12,
        getNames: () => [{ kind: 'title', text: 'cut' }],
      });
      assert.equal(result.complete, false);
      assert.deepEqual(result.reasons, ['editCells']);
      assert.deepEqual(ids(result), []);
      assert.equal(result.editCells, 12);
      assert.equal(result.nextCursor, undefined);
    } finally { live.reader.clearCache(); }

    for (const failure of [new Error('POSTING_CURSOR_LIMIT'), null]) {
      const f = fixture([row('one', 'cot')]);
      const controller = new AbortController();
      let names = 0;
      try {
        await rejectsWith(search(f, method, {
          text: 'cat', radius: 1, maxEditCells: 12, signal: controller.signal,
          getNames() {
            names++;
            controller.abort(new Error('separate cancellation'));
            throw failure;
          },
        }), failure);
        assert.equal(names, 1);
      } finally { f.reader.clearCache(); }
    }
  }
});

test('the best whole-name fuzzy score completes at the exact edit budget', async () => {
  for (const method of ['search', 'searchPage']) {
    const f = fixture([row('one', 'cot')], new Map([['one', row('one', 'cat')]]));
    try {
      const result = await search(f, method, { text: 'cat', radius: 1, maxEditCells: 24 });
      assert.equal(result.complete, true);
      assert.deepEqual(result.reasons, []);
      assert.deepEqual(ids(result), ['one']);
      assert.equal(result.results[0].stage, 'fuzzy');
      assert.equal(result.results[0].kind, 'title');
      assert.equal(result.results[0].distance, 0);
      assert.equal(result.editCells, 24);
      assert.equal(result.nextCursor, undefined);
    } finally { f.reader.clearCache(); }
  }
});

test('fuzzy scoring continues while distance scope or name priority can improve', async () => {
  const cases = [
    { names: [{ kind: 'alias', text: 'cut' }, { kind: 'title', text: 'cat' }], kind: 'title' },
    { names: [{ kind: 'title', text: 'cat suffix' }, { kind: 'alias', text: 'cat' }], kind: 'alias' },
    { names: [{ kind: 'alias', text: 'cat' }, { kind: 'title', text: 'cat' }], kind: 'title' },
  ];
  for (const value of cases) {
    const current = { id: 'one', names: value.names };
    const f = fixture([row('one', 'cot')], new Map([['one', current]]));
    try {
      const result = await search(f, 'search', { text: 'cat', radius: 1 });
      assert.equal(result.complete, true);
      assert.deepEqual(ids(result), ['one']);
      assert.equal(result.results[0].distance, 0);
      assert.equal(result.results[0].kind, value.kind);
    } finally { f.reader.clearCache(); }
  }
});
