import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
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
