import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { test } from 'node:test';
import { buildPostingGeneration, PostingReader } from 'stringsearchonce';

test('disjoint overlapping chunks keep pending seek continuations bounded', async () => {
  const peaks = [];
  for (const documents of [1024, 32768]) {
    const rows = Array.from({ length: documents }, (_, ordinal) => ({
      id: String(ordinal).padStart(8, '0'),
      names: [{ kind: 'title', text: ordinal % 2 ? 'bb' : 'aa' }],
    }));
    const built = buildPostingGeneration(rows, {
      generation: 'disjoint-windows-' + documents, kinds: ['title'], chunkIds: 4,
    });
    const reader = new PostingReader(built.manifest, {
      async readPages(_generation, kind, pages) {
        return new Map(pages.map(page => [page, built.pages.get(kind)[page]]));
      },
    });
    const options = {
      text: 'aa bb', limit: 1,
      fetchSources: async () => { assert.fail('Disjoint postings must not nominate sources'); },
      getId: row => row.id, getNames: row => row.names,
    };
    const first = await reader.search(options);
    const pending = new Set();
    let peak = 0;
    const hook = createHook({
      init(id, type) {
        if (type !== 'PROMISE') return;
        pending.add(id);
        peak = Math.max(peak, pending.size);
      },
      promiseResolve(id) { pending.delete(id); },
    });
    let result;
    hook.enable();
    try { result = await reader.search(options); }
    finally { hook.disable(); }
    assert.deepEqual(result.results, []);
    assert.equal(result.sourceCandidates, 0);
    assert.equal(result.cursorSteps, first.cursorSteps);
    peaks.push(peak);
  }
  assert(peaks[1] <= peaks[0] + 16,
    `Pending continuations grew with the window count: ${peaks[0]} to ${peaks[1]}`);
});

test('changing local membership drivers preserve winning buffers across chunks and pages', async () => {
  const words = ['red', 'green', 'blue'];
  const periods = [[2, 3, 5], [5, 2, 3], [3, 5, 2]];
  const rows = Array.from({ length: 6000 }, (_, ordinal) => ({
    id: String(ordinal).padStart(8, '0'),
    names: words.filter((_, index) => ordinal % periods[Math.floor(ordinal / 1000) % 3][index] === 0)
      .map(text => ({ kind: 'title', text })),
  }));
  const sources = new Map(rows.map(row => [row.id, row]));
  const expected = rows.filter((row, ordinal) => row.names.length === 3 && ordinal % 7 !== 0).map(row => row.id);
  const built = buildPostingGeneration(rows, {
    generation: 'changing-membership-drivers', kinds: ['title'], chunkIds: 32,
  });
  const reader = new PostingReader(built.manifest, {
    async readPages(_generation, kind, pages) {
      return new Map(pages.map(page => [page, built.pages.get(kind)[page]]));
    },
  }, { pageCacheBytes: 0, chunkCacheBytes: 0 });
  const options = {
    text: 'red green blue',
    fetchSources: async ids => ids.filter(id => Number(id) % 7 !== 0).map(id => sources.get(id)),
    getId: row => row.id, getNames: row => row.names,
    signingKey: 'membership-driver-buffer-test-key', scopeKey: 'readable-not-seven',
  };
  const complete = await reader.search({ ...options, limit: 500 });
  assert.deepEqual(complete.results.map(hit => hit.object.id), expected);
  assert(complete.results.every(hit => hit.stage === 'word-prefix' && hit.kind === 'all'));
  let cursor;
  const paged = [];
  do {
    const page = await reader.searchPage({ ...options, limit: 37, cursor });
    paged.push(...page.results.map(hit => hit.object.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(paged, expected);
});
