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
  const f = fixture([{ id: 'long', names: [{ kind: 'title', text: 'a'.repeat(5000) }] }]);
  assert(f.fuzzy.manifest.pages > 1);
  const common = createRequire(import.meta.url)('../dist/fuzzy.cjs');
  const readers = [];
  try {
    for (let i = 0; i < 160; i++) {
      const Reader = i % 2 ? common.FuzzyReader : FuzzyReader;
      const reader = new Reader(f.native.manifest, f.store, f.fuzzy.manifest, f.sidecar);
      readers.push(reader);
      await reader.open();
    }
    const usage = readers.at(-1).cacheUsage();
    assert(usage.sharedBytes <= usage.sharedLimit);
    assert(usage.sharedBytes > usage.sharedLimit - 65536 * 2);
    assert.equal(readers[0].cacheUsage().trie, 0);
    for (const reader of readers) assert.equal(reader.cacheUsage().sharedBytes, usage.sharedBytes);
  } finally {
    for (const reader of readers) reader.clearCache();
  }
  assert.equal(readers.at(-1).cacheUsage().sharedBytes, 0);
});

test('cancellation detaches from a later directory page while a survivor finishes', async () => {
  const rows = [];
  for (let i = 0; i < 300; i++)
    rows.push({ id: 'row' + i.toString().padStart(4, '0'),
      names: [{ kind: 'title', text: 'a b token' + i.toString(36).padStart(4, '0') }] });
  const f = fixture(rows, { metadataPageBytes: 128 });
  assert(f.native.manifest.directoryPages > 4);
  let enter, release, blocked = false;
  const entered = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const reader = new FuzzyReader(f.native.manifest, { async readPages(g, kind, pages) {
    if (kind === 'directory' && pages.some(page => page > 0) && !blocked) {
      blocked = true; enter(); await gate;
    }
    return f.store.readPages(g, kind, pages);
  } }, f.fuzzy.manifest, f.sidecar);
  const controller = new AbortController(), reason = { cancelled: true };
  const request = { ...access(rows), text: 'a b', scope: 'multiword', radius: 0, activation: 'always' };
  let observed;
  const cancelled = reader.search({ ...request, signal: controller.signal })
    .then(() => assert.fail('cancelled search completed'), error => { observed = error; });
  await entered;
  const survivor = reader.search(request);
  controller.abort(reason);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(observed, reason);
  } finally { release(); }
  await cancelled;
  const result = await survivor;
  assert(result.complete);
  assert.equal(result.results.length, 10);
  reader.clearCache();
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
