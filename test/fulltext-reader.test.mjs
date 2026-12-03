import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, buildFullTextIndex, createFullTextAnalyzer } from '../dist/fulltext.js';
import { buildIndex } from '../src/fulltext/runtime/index.mjs';
import { writePagedIndex, memoryStore, sha256 } from './helpers/fulltext-fixtures.mjs';
import { pagedFiles } from '../src/fulltext/runtime/paged-build.mjs';
import { repackHybrid } from '../src/fulltext/runtime/repack-hybrid.mjs';
import { prepareDocumentRepack, repackDocumentGroups, BASE_GROUP_FILES, GROUP_INDEX_FILES } from '../src/fulltext/runtime/repack-document-groups.mjs';
import { DocumentGroupTextReader } from '../src/fulltext/runtime/document-groups-reader.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'sso-public-fulltext-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let fixtureNumber = 0;
const repackLimits = {
  maximumInputGroupBytes: 65536, maximumInputRawBytes: 65536,
  scoreDictionary: { maximumRows: 16384, maximumHashSlots: 32768, maximumWorkspaceBytes: 2097152,
    maximumProbe: 4096, maximumProbes: 2097152, maximumSortComparisons: 2097152 },
};
const documentLimits = { maximumDocuments: 8192, maximumInputFileBytes: 2097152, maximumOutputFileBytes: 2097152 };
const json = value => Buffer.from(JSON.stringify(value) + '\n');
const pin = bytes => ({ bytes: bytes.length, sha256: sha256(bytes) });
function collectingSink(names) {
  const parts = new Map(names.map(name => [name, []]));
  return {
    write(name, bytes) { parts.get(name).push(Buffer.from(bytes)); },
    files() {
      const files = new Map();
      for (const [name, chunks] of parts) files.set(name, Buffer.concat(chunks));
      return files;
    },
  };
}
async function fixture(rows) {
  const index = buildIndex(rows, { positions: true, chunkRows: 2, analyzer: createFullTextAnalyzer() });
  const directory = join(scratch, String(fixtureNumber++));
  const source = writePagedIndex(index, number => index.pages[number], directory);
  const originals = new Map(pagedFiles.map(name => [name, readFileSync(join(directory, name))]));
  const sourceBytes = json(source), baseSink = collectingSink(BASE_GROUP_FILES);
  const base = await repackHybrid({
    manifest: source, store: memoryStore(originals), sink: baseSink,
    sourceManifestSha256: sha256(sourceBytes), limits: repackLimits,
  });
  const baseStore = memoryStore(baseSink.files()), baseManifestBytes = json(base.manifest), baseProofBytes = json(base.report);
  const plan = await prepareDocumentRepack({
    sourceManifestBytes: sourceBytes, baseManifestBytes, baseProofBytes, store: baseStore,
    inputPins: { sourceManifest: pin(sourceBytes), baseManifest: pin(baseManifestBytes), baseProof: pin(baseProofBytes) },
    limits: documentLimits,
  });
  const output = collectingSink(GROUP_INDEX_FILES);
  const grouped = await repackDocumentGroups({ plan, store: baseStore, sink: output, limits: documentLimits });
  const files = output.files(), manifest = { generation: 'synthetic-' + fixtureNumber, source, layout: grouped.manifest };
  return { rows, manifest, files };
}
function byteStore(data, beforeRead) {
  const calls = [];
  return {
    calls,
    async read(generation, stream, offset, length) {
      assert.equal(generation, data.manifest.generation);
      calls.push({ generation, stream, offset, length });
      if (beforeRead) await beforeRead(stream, offset, length);
      const bytes = data.files.get(stream);
      assert(offset >= 0 && length >= 0 && offset + length <= bytes.length);
      // Exercise Uint8Array transport without copying or requiring Buffer methods.
      return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
    },
  };
}
function sources(rows) {
  const objects = new Map();
  for (const row of rows) objects.set(row.id, { key: row.id, text: [row.title, row.body], detail: { keepIdentity: true } });
  return {
    objects,
    fetchSources: async ids => {
      const result = [];
      for (const id of ids) if (objects.has(id)) result.push(objects.get(id));
      return result;
    },
    getId: object => object.key,
    getFields: object => object.text,
  };
}
function query(source, extra) {
  return {
    text: 'alpha beta', fetchSources: source.fetchSources, getId: source.getId,
    getFields: source.getFields, limit: 10, ...extra,
  };
}
function oracle(data) {
  return new DocumentGroupTextReader(data.manifest.source, memoryStore(data.files), {
    compactManifest: data.manifest.layout, cache: new PageCache(65536),
  });
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function rejectsSame(promise, reason) {
  let rejected = false;
  try { await promise; } catch (error) { rejected = true; assert.strictEqual(error, reason); }
  assert.equal(rejected, true);
}

const rows = [
  { id: 'a', title: 'alpha beta', body: 'gamma alpha' },
  { id: 'b', title: 'beta alpha', body: 'alpha x beta' },
  { id: 'c', title: 'alpha', body: 'beta gamma beta' },
  { id: 'd', title: 'gamma beta', body: 'delta' },
  { id: 'e', title: 'ภาษาไทย ทดสอบ', body: 'alpha beta' },
  { id: 'f', title: '日本語 検索', body: 'alpha' },
  { id: 'g', title: 'العربية', body: 'beta' },
];

test('opt-in reader preserves exact ranking, current-source eligibility and original T objects', async () => {
  const data = await fixture(rows), store = byteStore(data), reader = new FullTextReader(data.manifest, store, { pageCacheBytes: 65536 });
  const current = sources(rows), reference = oracle(data);
  current.objects.delete('c');
  current.objects.set('d', { key: 'd', text: ['no longer matching', 'delta'] });
  const currentRows = [];
  for (const object of current.objects.values()) currentRows.push({ id: object.key, title: object.text[0], body: object.text[1] });
  const fetchReference = async ids => currentRows.filter(row => ids.includes(row.id));
  assert.equal(store.calls.length, 0, 'construction remains lazy');
  try {
    for (const mode of ['or', 'and', 'phrase', 'near']) for (const weights of [[1, 1], [3, 1], [2, 4]]) {
      const actual = await reader.search(query(current, { mode, weights, slop: 1, sourceBatch: 2 }));
      const expected = await reference.search({
        text: 'alpha beta', mode, weights, slop: 1, sourceBatch: 2, limit: 10,
        fetchSources: fetchReference, algorithm: 'exhaustive',
      });
      assert.equal(actual.generation, data.manifest.generation);
      assert.equal(actual.complete, true);
      assert.deepEqual(actual.results.map(hit => hit.object.key), expected.results.map(hit => hit.id));
      for (let at = 0; at < actual.results.length; at++) {
        const hit = actual.results[at];
        assert.strictEqual(hit.object, current.objects.get(hit.object.key));
        assert(Object.is(hit.score, expected.results[at].score));
        assert.deepEqual(Object.keys(hit).sort(), ['object', 'score']);
      }
      for (const hit of expected.results) assert.deepEqual(Object.keys(hit).sort(), ['id', 'score']);
      assert(actual.stats.sourcePeakBatch <= 2);
      assert(reader.cacheUsage().bytes <= reader.cacheUsage().limit);
    }
    for (const text of ['ภาษาไทย', '日本語', 'العربية']) {
      const actual = await reader.search(query(current, { text, mode: 'and' }));
      const expected = await reference.search({ text, mode: 'and', limit: 10, fetchSources: fetchReference, algorithm: 'exhaustive' });
      assert.deepEqual(actual.results.map(hit => hit.object.key), expected.results.map(hit => hit.id));
      for (let at = 0; at < actual.results.length; at++) assert(Object.is(actual.results[at].score, expected.results[at].score));
    }
    const phrase = await reader.search(query(current, { mode: 'phrase' }));
    assert.deepEqual(phrase.results.map(hit => hit.object.key).sort(), ['a', 'e']);
  } finally { reader.clear(); reference.clear(); }
  assert.equal(reader.cacheUsage().bytes, 0);
});

test('source values can be falsy without changing original result identity', async () => {
  const values = [0, false, '', undefined];
  const records = values.map((value, at) => ({ id: String(at), title: 'shared term', body: '', value }));
  const data = await fixture(records), reader = new FullTextReader(data.manifest, byteStore(data));
  const byValue = new Map(records.map(row => [row.value, row])), byId = new Map(records.map(row => [row.id, row]));
  try {
    const result = await reader.search({
      text: 'shared', mode: 'or', limit: 4,
      fetchSources: async ids => ids.map(id => byId.get(id).value),
      getId: object => byValue.get(object).id,
      getFields: object => { const row = byValue.get(object); return [row.title, row.body]; },
    });
    assert.deepEqual(result.results.map(hit => hit.object), values);
  } finally { reader.clear(); }
});

test('concurrent and reentrant searches retain their callback contexts', async () => {
  const data = await fixture(rows), reader = new FullTextReader(data.manifest, byteStore(data));
  const current = sources(rows), context = new AsyncLocalStorage();
  let reentered = false, nested;
  const fetchSources = async ids => {
    const captured = context.getStore();
    await Promise.resolve();
    assert.equal(context.getStore(), captured);
    if (captured === 'outer' && !reentered) {
      reentered = true;
      nested = await context.run('nested', () => reader.search(query(current, { text: 'gamma', mode: 'or' })));
      assert.equal(context.getStore(), 'outer');
    }
    return current.fetchSources(ids);
  };
  try {
    const [first, second] = await Promise.all([
      context.run('outer', () => reader.search(query(current, { fetchSources, mode: 'or' }))),
      context.run('peer', () => reader.search(query(current, { fetchSources, text: 'beta', mode: 'and' }))),
    ]);
    assert(first.results.length > 0 && second.results.length > 0 && nested.results.length > 0);
    for (const result of [first, second, nested]) for (const hit of result.results)
      assert.strictEqual(hit.object, current.objects.get(hit.object.key));
  } finally { reader.clear(); }
});

test('cancel during a range read preserves the exact reason and prevents source callbacks', { timeout: 5000 }, async () => {
  const data = await fixture(rows), entered = deferred(), release = deferred(), controller = new AbortController();
  let paused = false, sourceCalls = 0;
  const reader = new FullTextReader(data.manifest, byteStore(data, async () => {
    if (!paused) { paused = true; entered.resolve(); await release.promise; }
  }));
  const current = sources(rows), reason = Symbol('read cancellation');
  const pending = reader.search(query(current, {
    signal: controller.signal,
    fetchSources: async ids => { sourceCalls++; return current.fetchSources(ids); },
  }));
  await entered.promise;
  controller.abort(reason); release.resolve();
  await rejectsSame(pending, reason);
  assert.equal(sourceCalls, 0);
  reader.clear();
  assert.equal(reader.cacheUsage().bytes, 0);
});

test('clear during a pending source callback leaves query objects and future searches intact', { timeout: 5000 }, async () => {
  const data = await fixture(rows), entered = deferred(), release = deferred();
  const reader = new FullTextReader(data.manifest, byteStore(data)), current = sources(rows);
  let paused = false;
  const pending = reader.search(query(current, {
    mode: 'or',
    fetchSources: async ids => {
      if (!paused) { paused = true; entered.resolve(); await release.promise; }
      return current.fetchSources(ids);
    },
  }));
  await entered.promise;
  reader.clear();
  const peer = await reader.search(query(current, { mode: 'or' }));
  release.resolve();
  const result = await pending;
  assert.deepEqual(result.results, peer.results);
  reader.clear();
  assert.equal(reader.cacheUsage().bytes, 0);
});

test('source rejection and cancellation keep exact caller reasons', { timeout: 5000 }, async () => {
  const data = await fixture(rows), reader = new FullTextReader(data.manifest, byteStore(data)), current = sources(rows);
  const failure = Symbol('source failure');
  const storageFailure = Symbol('storage failure');
  const failedStore = new FullTextReader(data.manifest, { async read() { throw storageFailure; } });
  await rejectsSame(failedStore.search(query(current)), storageFailure);
  failedStore.clear();
  await rejectsSame(reader.search(query(current, { fetchSources: async () => { throw failure; } })), failure);
  const entered = deferred(), release = deferred(), controller = new AbortController(), reason = Symbol('source cancellation');
  const pending = reader.search(query(current, {
    signal: controller.signal,
    fetchSources: async ids => { entered.resolve(); await release.promise; return current.fetchSources(ids); },
  }));
  await entered.promise; controller.abort(reason); release.resolve();
  await rejectsSame(pending, reason);
  reader.clear();
});

test('prepared opening keeps exact ranking and caller objects within the total cache budget', async () => {
  const data = await fixture(rows), current = sources(rows);
  current.objects.delete('c');
  current.objects.set('d', { key: 'd', text: ['no match', 'changed'], detail: { keepIdentity: true } });
  const store = byteStore(data), budget = 65536, opening = new AbortController();
  const prepared = await FullTextReader.open(data.manifest, store, { pageCacheBytes: budget, signal: opening.signal });
  opening.abort(Symbol('opening already completed'));
  const paged = new FullTextReader(data.manifest, byteStore(data), { pageCacheBytes: budget });
  const planeCharge = data.manifest.source.documents * 2 + 256;
  assert(store.calls.length > 0);
  assert.deepEqual(prepared.cacheUsage(), { bytes: planeCharge, limit: budget });
  let denseReads = 0;
  try {
    for (const mode of ['or', 'and', 'phrase', 'near']) for (const weights of [[3, 1], [1, 1], [2, 4]]) {
      const options = query(current, { mode, weights, slop: 1 });
      const expected = await paged.search(options), actual = await prepared.search(options);
      assert.equal(actual.complete, true);
      assert.deepEqual(actual.results.map(hit => [hit.object.key, hit.score]),
        expected.results.map(hit => [hit.object.key, hit.score]));
      for (const hit of actual.results) assert.strictEqual(hit.object, current.objects.get(hit.object.key));
      denseReads += actual.stats.denseLengthReads;
      assert(prepared.cacheUsage().bytes <= budget);
    }
    assert(denseReads > 0);
    prepared.clear();
    assert.deepEqual(prepared.cacheUsage(), { bytes: planeCharge, limit: budget });
    const afterClear = await prepared.search(query(current, { mode: 'or' }));
    assert(afterClear.stats.denseLengthReads > 0);
  } finally { prepared.clear(); paged.clear(); }
});

test('prepared opening uses the paged path without storage reads when lengths do not fit', async () => {
  const data = await fixture(rows), store = byteStore(data), current = sources(rows);
  const budget = data.manifest.source.documents * 2 + 255;
  const reader = await FullTextReader.open(data.manifest, store, { pageCacheBytes: budget });
  const reference = new FullTextReader(data.manifest, byteStore(data), { pageCacheBytes: budget });
  assert.equal(store.calls.length, 0);
  assert.deepEqual(reader.cacheUsage(), { bytes: 0, limit: budget });
  try {
    const actual = await reader.search(query(current, { mode: 'or' }));
    const expected = await reference.search(query(current, { mode: 'or' }));
    assert.deepEqual(actual.results, expected.results);
    assert.equal(actual.stats.denseLengthReads, 0);
  } finally { reader.clear(); reference.clear(); }
});

test('opening cancellation waits for the caller read and preserves its exact reason', { timeout: 5000 }, async () => {
  const data = await fixture(rows), cancelled = new AbortController(), before = Symbol('before open');
  cancelled.abort(before);
  const untouched = byteStore(data);
  await rejectsSame(FullTextReader.open(data.manifest, untouched, { signal: cancelled.signal }), before);
  assert.equal(untouched.calls.length, 0);
  const entered = deferred(), release = deferred(), controller = new AbortController();
  let paused = false, closed = 0, completed = false;
  const store = byteStore(data, async () => {
    if (!paused) { paused = true; entered.resolve(); await release.promise; }
  });
  store.close = () => { closed++; };
  const pending = FullTextReader.open(data.manifest, store, { signal: controller.signal });
  pending.then(() => { completed = true; }, () => { completed = true; });
  await entered.promise;
  const reason = Symbol('opening cancellation');
  controller.abort(reason);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false, 'The caller still owns an outstanding read');
  release.resolve();
  await rejectsSame(pending, reason);
  assert.equal(closed, 0);
  const calls = store.calls.length;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.calls.length, calls, 'Rejected opening leaves no further reads');
  const reader = await FullTextReader.open(data.manifest, store);
  try {
    assert((await reader.search(query(sources(rows), { mode: 'or' }))).results.length > 0);
  } finally { reader.clear(); }
});

test('opening an immediately resolving memory store yields to external cancellation', { timeout: 10000 }, async () => {
  const count = 64 * 512 + 1, output = collectingSink(GROUP_INDEX_FILES);
  async function* documents() {
    for (let ordinal = 0; ordinal < count; ordinal++)
      yield { id: String(ordinal).padStart(5, '0'), title: 'alpha', body: '' };
  }
  const manifest = await buildFullTextIndex(documents(), {
    generation: 'memory-opening-cancellation', scratchDirectory: scratch,
    getId: row => row.id, getFields: row => [row.title, row.body],
  }, {
    async write(_generation, name, _offset, bytes) { output.write(name, bytes); },
  });
  const store = byteStore({ manifest, files: output.files() }), controller = new AbortController();
  const reason = Symbol('cancel memory-backed opening');
  const immediate = setImmediate(() => controller.abort(reason));
  try {
    await rejectsSame(FullTextReader.open(manifest, store, { signal: controller.signal }), reason);
  } finally { clearImmediate(immediate); }
  let documentPages = 0;
  for (const call of store.calls)
    if (call.stream === 'document-groups.pages' && call.offset >= 64) documentPages++;
  assert(documentPages > 0 && documentPages < Math.ceil(count / 512),
    'Cancellation must interrupt preparation after progress and before completion');
});

test('opening read errors leave the caller store available for another reader', async () => {
  const data = await fixture(rows), failure = Symbol('opening read failed');
  let fail = true, closed = 0;
  const store = byteStore(data, () => { if (fail) { fail = false; throw failure; } });
  store.close = () => { closed++; };
  await rejectsSame(FullTextReader.open(data.manifest, store), failure);
  assert.equal(closed, 0);
  const reader = await FullTextReader.open(data.manifest, store);
  try {
    assert((await reader.search(query(sources(rows), { mode: 'phrase' }))).results.length > 0);
    assert(reader.cacheUsage().bytes <= reader.cacheUsage().limit);
  } finally { reader.clear(); }
});

test('prepared queries may overlap and clear keeps their immutable length plane', { timeout: 5000 }, async () => {
  const data = await fixture(rows), current = sources(rows), reader = await FullTextReader.open(data.manifest, byteStore(data));
  const entered = deferred(), release = deferred(), planeCharge = rows.length * 2 + 256;
  let paused = false;
  const options = query(current, { mode: 'or', sourceBatch: 1, limit: 3 });
  const pending = reader.search({ ...options, fetchSources: async ids => {
    if (!paused) { paused = true; entered.resolve(); await release.promise; }
    return current.fetchSources(ids);
  } });
  try {
    await entered.promise;
    reader.clear();
    assert(reader.cacheUsage().bytes >= planeCharge);
    assert(reader.cacheUsage().bytes <= reader.cacheUsage().limit);
    const peer = await reader.search(options);
    release.resolve();
    const result = await pending;
    assert.deepEqual(result.results, peer.results);
    assert(result.stats.denseLengthReads > 0 && peer.stats.denseLengthReads > 0);
    reader.clear();
    assert.deepEqual(reader.cacheUsage(), { bytes: planeCharge, limit: 4 * 1024 * 1024 });
  } finally { release.resolve(); await pending.catch(() => {}); reader.clear(); }
});

test('failed length preparation clears its owned cache for abort and read errors', async () => {
  for (const cancel of [false, true]) {
    const { prepareDenseDocumentLengths } = await import('../src/fulltext/runtime/dense-document-lengths.mjs');
    const controller = new AbortController(), reason = Symbol(cancel ? 'abort page' : 'read page');
    let cache, clearCalls = 0, retired = 0;
    class PreparationBytes {
      constructor(_store, _manifest, ownerCache) {
        cache = ownerCache;
        const owner = { retire() { retired++; cache.releaseReservation(token); } };
        const token = cache.reserve('preparation-test', 128, owner, 'preparation-test:');
        assert(token);
      }
      async documentPage() {
        if (cancel) { controller.abort(reason); return Buffer.alloc(16); }
        throw reason;
      }
      clear() { clearCalls++; cache.clear('preparation-test'); }
    }
    const pending = prepareDenseDocumentLengths({
      manifest: { documents: 1, totalTokens: 1 },
      compactManifest: { payload: { bytes: 16, sha256: 'payload' }, directory: { bytes: 16, sha256: 'directory' } },
      store: {}, budgetBytes: 1024, signal: controller.signal, Bytes: PreparationBytes,
    });
    await rejectsSame(pending, reason);
    assert(clearCalls > 0 && retired > 0);
    assert.equal(cache.retained, 0);
    assert.equal(cache.reservedBytes, 0);
  }
});
