import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildPostingGeneration } from '../dist/index.js';
import { buildFuzzyIndex, FuzzyReader } from '../dist/fuzzy.js';

function fixture(rows, options = {}) {
  const native = buildPostingGeneration(rows, { generation: 'paged', kinds: ['title'], ...options });
  const fuzzy = buildFuzzyIndex(rows, native.manifest);
  const store = { async readPages(g, kind, pages) {
    return new Map(pages.map(page => [page, native.pages.get(kind)[page]]));
  } };
  const sidecar = { async readPages(g, pages) {
    return new Map(pages.map(page => [page, fuzzy.pages[page]]));
  } };
  return { native, fuzzy, store, sidecar };
}
const access = rows => ({
  getId: row => row.id, getNames: row => row.names,
  fetchSources: async ids => rows.filter(row => ids.includes(row.id)),
});

test('ESM and CommonJS readers share a bounded cache across indexes and release their entries', async () => {
  const fixtures = ['a', 'b'].map(letter => fixture([
    { id: 'long-' + letter, names: [{ kind: 'title', text: letter.repeat(5000) }] },
  ], { generation: 'paged-shared-' + letter }));
  for (const f of fixtures) assert(f.fuzzy.manifest.pages > 1);
  const common = createRequire(import.meta.url)('../dist/fuzzy.cjs');
  const readers = [], generations = [];
  try {
    for (const f of fixtures) {
      const group = [];
      for (let i = 0; i < 80; i++) {
        const Reader = i % 2 ? common.FuzzyReader : FuzzyReader;
        const reader = new Reader(f.native.manifest, f.store, f.fuzzy.manifest, f.sidecar);
        readers.push(reader); group.push(reader);
        await reader.open();
      }
      const retained = group.reduce((bytes, reader) => bytes + reader.cacheUsage().trie, 0);
      const limit = group[0].cacheUsage().sharedLimit;
      assert(group.every(reader => reader.cacheUsage().trie > 0));
      assert(retained > limit / 2 && retained < limit, 'Each generation fits independently');
      generations.push(group);
    }
    const usage = readers.at(-1).cacheUsage();
    assert(usage.sharedBytes <= usage.sharedLimit);
    assert(usage.sharedBytes > usage.sharedLimit - 65536 * 2);
    assert.equal(readers[0].cacheUsage().trie, 0);
    for (const reader of readers) assert.equal(reader.cacheUsage().sharedBytes, usage.sharedBytes);
    const survivingBytes = generations[1].reduce((bytes, reader) => bytes + reader.cacheUsage().trie, 0);
    for (const reader of generations[0]) reader.clearCache();
    assert.equal(generations[1][0].cacheUsage().sharedBytes, survivingBytes);
    assert(generations[1].every(reader => reader.cacheUsage().trie > 0));
  } finally {
    for (const reader of readers) reader.clearCache();
  }
  assert.equal(readers.at(-1).cacheUsage().sharedBytes, 0);
});

test('a smaller local page cache evicts its least recently used page within the shared budget', async () => {
  const rows = Array.from({ length: 3 }, (_, index) => ({
    id: 'doc-' + String(index).padStart(3, '0'), names: [{ kind: 'title', text: 'alpha' }],
  }));
  const f = fixture(rows, { generation: 'paged-local-recency', idsPerPage: 1 }), reads = [];
  const reader = new FuzzyReader(f.native.manifest, {
    async readPages(generation, kind, pages) {
      if (kind === 'ids') reads.push(...pages);
      return f.store.readPages(generation, kind, pages);
    },
  }, f.fuzzy.manifest, f.sidecar, { posting: { pageCacheBytes: 2100, idCacheBytes: 0 } });
  try {
    // Exercise the native ID path used by optional coverage without a separate ID cache.
    for (const ordinal of [0, 1, 0, 2, 0]) {
      assert.deepEqual(await reader.posting.objectIds([ordinal]), [rows[ordinal].id]);
      assert(reader.cacheUsage().posting.pages <= 2100);
    }
    assert.deepEqual(reads, [0, 1, 2], 'The recent page survives local pressure');
    assert.deepEqual(await reader.posting.objectIds([1]), [rows[1].id]);
    assert.deepEqual(reads, [0, 1, 2, 1], 'The untouched older page is reread');
  } finally { reader.clearCache(); }
  assert.equal(reader.cacheUsage().posting.pages, 0);
  assert.equal(reader.cacheUsage().sharedBytes, 0);
});

test('cancellation detaches from a later directory page while a survivor finishes', async () => {
  const rows = [];
  for (let i = 0; i < 300; i++)
    rows.push({ id: 'row' + i.toString().padStart(4, '0'),
      names: [{ kind: 'title', text: 'a b token' + i.toString(36).padStart(4, '0') }] });
  const f = fixture(rows, { metadataPageBytes: 128 });
  assert(f.native.manifest.directoryPages > 4);
  let release, blocked = false;
  const gate = new Promise(resolve => { release = resolve; });
  const reader = new FuzzyReader(f.native.manifest, { async readPages(g, kind, pages) {
    if (kind === 'directory' && pages.some(page => page > 0) && !blocked) {
      blocked = true; await gate;
    }
    return f.store.readPages(g, kind, pages);
  } }, f.fuzzy.manifest, f.sidecar);
  const controller = new AbortController(), reason = { cancelled: true };
  const request = { ...access(rows), text: 'a b', scope: 'multiword', radius: 0, activation: 'always' };
  let observed, survivor;
  const cancelled = reader.search({ ...request, signal: controller.signal }).then(
    value => { observed = { rejected: false, value }; },
    error => { observed = { rejected: true, error }; });
  try {
    for (let turn = 0; turn < 32 && !blocked; turn++)
      await new Promise(resolve => setImmediate(resolve));
    const started = blocked;
    if (started) survivor = reader.search(request).then(
      value => ({ rejected: false, value }),
      error => ({ rejected: true, error }));
    controller.abort(reason);
    await new Promise(resolve => setImmediate(resolve));
    const detachedWhileBlocked = observed;
    release();
    const [, result] = await Promise.all([cancelled, survivor]);
    assert(started, 'the later directory page read must start');
    assert(detachedWhileBlocked, 'cancellation must settle while the directory read is blocked');
    assert.equal(detachedWhileBlocked.rejected, true);
    assert.equal(detachedWhileBlocked.error, reason);
    assert.equal(result.rejected, false);
    assert(result.value.complete);
    assert.equal(result.value.results.length, 10);
  } finally {
    release(); await Promise.all([cancelled, survivor]); reader.clearCache();
  }
});

test('an abort at a terminal-mask page precedes later key-limit handling', async () => {
  const kinds = [], names = [];
  for (let i = 0; i < 32; i++) kinds.push('kind' + i);
  for (const kind of kinds) names.push({ kind, text: 'a'.repeat(2730) });
  const rows = [{ id: 'long', names }], f = fixture(rows, { kinds });
  assert.equal(f.fuzzy.manifest.pages, 2);
  for (let jobs = 0; jobs <= 5; jobs++) {
    const controller = new AbortController(), reason = { jobs };
    let armed = false;
    const reader = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, {
      async readPages(g, pages) {
        if (armed && pages.includes(1)) {
          const abortAfter = remaining => queueMicrotask(() => {
            if (remaining) abortAfter(remaining - 1);
            else controller.abort(reason);
          });
          abortAfter(jobs);
        }
        return f.sidecar.readPages(g, pages);
      },
    });
    await reader.open(); armed = true;
    try {
      await assert.rejects(reader.search({ ...access(rows), text: 'z', scope: 'prefix',
        radius: 1, caseSensitive: true, maxTermKeys: 32, activation: 'always',
        signal: controller.signal }), error => error === reason);
    } finally { reader.clearCache(); }
  }
});
