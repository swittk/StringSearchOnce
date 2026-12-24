import { RemappedDocumentBytes, RemappedDocumentMetadata } from '../src/fulltext/runtime/remapped-document-storage.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { buildIndex } from '../src/fulltext/runtime/index.mjs';
import { writePagedIndex, pagedFiles } from './helpers/fulltext-fixtures.mjs';
import { repackHybrid } from '../src/fulltext/runtime/repack-hybrid.mjs';
import { BASE_GROUP_FILES } from '../src/fulltext/runtime/repack-document-groups.mjs';
import { writeRemappedDocuments } from '../src/fulltext/runtime/remapped-document-build.mjs';
import { ReorderingBudget } from '../src/fulltext/runtime/reordering-build-budget.mjs';
import { REMAPPED_DOCUMENT_FILES, packOrdinals, unpackOrdinal } from '../src/fulltext/runtime/compact-original-identities.mjs';
import { encodePackedDocumentLengths, PACKED_DOCUMENT_LENGTH_FILE, PACKED_DOCUMENT_LENGTH_ENCODING
} from '../src/fulltext/runtime/packed-document-lengths-codec.mjs';
import { memoryStore, deferred, within } from './helpers/fulltext-fixtures.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const getId = row => row.key, getFields = row => row.lines;
const turn = () => new Promise(resolve => setImmediate(resolve));
const limits = { maximumInputGroupBytes: 65536, maximumInputRawBytes: 16384,
  scoreDictionary: { maximumRows: 16384, maximumHashSlots: 32768, maximumWorkspaceBytes: 2097152,
    maximumProbe: 4096, maximumProbes: 2097152, maximumSortComparisons: 2097152 } };
function sink(names) {
  const chunks = new Map(names.map(name => [name, []]));
  return {
    write(name, bytes) { assert(chunks.has(name)); chunks.get(name).push(Buffer.from(bytes)); },
    size(name) { return chunks.get(name).reduce((sum, bytes) => sum + bytes.length, 0); },
    pin(name) { const bytes = Buffer.concat(chunks.get(name)); return { bytes: bytes.length, sha256: sha(bytes) }; },
    files() { return new Map([...chunks].map(([name, parts]) => [name, Buffer.concat(parts)])); },
  };
}
async function fixture(rows = 600, suffix = '', longLengths) {
  const directory = mkdtempSync(join(tmpdir(), 'public-remapped-'));
  try {
    const original = Array.from({ length: rows }, (_, row) => ({
      key: 'row-' + String(row).padStart(4, '0') + suffix,
      lines: [row % 3 ? 'alpha beta' : 'beta', row % 5 ? 'alpha beta gamma' : 'beta gamma alpha'],
      payload: { row },
    }));
    [original[0].key, original[1].key, original[2].key, original[3].key, original[4].key] =
      ['missing', 'stale', '\ud800', '', '"\\\n🙂'];
    if (longLengths) {
      // One title bigram and length - 1 body bigrams. Spread positions
      // across terms to keep each input frame within the usual limit.
      const body = 'abcdefghijklmnopqrstuvwxy0123456789';
      for (const [index, length] of longLengths.entries())
        original[10 + index].lines = ['zz', body.repeat(Math.ceil(length / body.length)).slice(0, length)];
    }
    const count = original.length, newToOld = new Uint32Array(count), oldToNew = new Uint32Array(count);
    for (let row = 0; row < count; row++) newToOld[row] = oldToNew[row] = count - row - 1;
    const indexRows = Array.from(newToOld, old => ({ id: original[old].key,
      title: original[old].lines[0], body: original[old].lines[1] }));
    const index = buildIndex(indexRows, { positions: true, chunkRows: 128,
      analyzer: longLengths ? createFullTextAnalyzer('character-bigram') : undefined });
    const source = writePagedIndex(index, number => index.pages[number], join(directory, 'paged'));
    const native = new Map(pagedFiles.map(name => [name, readFileSync(join(directory, 'paged', name))]));
    const reorderedLengths = new Uint32Array(count), originalLengths = new Uint32Array(count);
    for (let row = 0; row < count; row++) {
      reorderedLengths[row] = native.get('documents.bin').readUInt32LE(row * 16);
      originalLengths[newToOld[row]] = reorderedLengths[row];
    }
    const encoded = original.map(row => Buffer.from(JSON.stringify(row.key))), offsets = new Uint32Array(count + 1);
    for (let row = 0; row < count; row++) offsets[row + 1] = offsets[row] + encoded[row].length;
    const mirror = { lengths: originalLengths, offsets, identities: Buffer.concat(encoded) };
    const baseSink = sink(BASE_GROUP_FILES);
    const base = await repackHybrid({ manifest: source, store: memoryStore(native), sink: baseSink, limits,
      sourceManifestSha256: sha(Buffer.from(JSON.stringify(source) + '\n')) });
    const identitySink = sink(REMAPPED_DOCUMENT_FILES);
    const budget = new ReorderingBudget();
    const remapped = await writeRemappedDocuments({ mirror, permutation: { newToOld, oldToNew },
      files: identitySink, budget, check: () => {} });
    assert.equal(budget.snapshot().activeBytes, 0);
    const packed = encodePackedDocumentLengths(reorderedLengths), pin = { bytes: packed.length, sha256: sha(packed) };
    const layout = { ...base.manifest, format: 'hybrid-document-groups-v1', documents: count,
      remappedDocuments: { ...remapped.remappedDocuments,
        lengths: { encoding: PACKED_DOCUMENT_LENGTH_ENCODING, file: pin } },
      metadata: base.manifest.metadata.map(record =>
        record.name === 'documents.bin' || record.name === 'identities.bin' ?
          { name: record.name, virtual: true, firstSlot: base.manifest.directory.bytes / 16,
            pageCount: 0, storedBytes: 0, decodedBytes: record.name === 'documents.bin' ? count * 16 : mirror.identities.length } :
          record) };
    const files = new Map([...baseSink.files(), ...identitySink.files(), [PACKED_DOCUMENT_LENGTH_FILE, packed]]);
    const raw = Buffer.alloc(count * 2);
    for (let row = 0; row < count; row++) raw.writeUInt16LE(Math.min(reorderedLengths[row], 65535), row * 2);
    const withRaw = { ...layout, documentLengths: { encoding: 'uint16-le-65535-overflow',
      file: { bytes: raw.length, sha256: sha(raw) } } };
    const current = original.filter(row => row.key !== 'missing').map(row =>
      row.key === 'stale' ? { ...row, lines: ['changed', 'no match'] } : row);
    const envelope = value => ({ generation: 'public-remapped-fixture', source, layout: value });
    return { original, current, manifest: envelope(layout), files, inventory: remapped.inventory,
      withRaw: { manifest: envelope(withRaw), files: new Map([...files, ['document-lengths.u16', raw]]) },
      control: { manifest: envelope(base.manifest), files: baseSink.files() } };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
function byteStore(data, before) {
  return {
    calls: [], closed: 0,
    async read(generation, name, offset, length) {
      assert.equal(generation, data.manifest.generation);
      this.calls.push({ name, offset, length });
      await before?.(name, offset, length);
      const bytes = data.files.get(name);
      assert(bytes && offset >= 0 && length >= 0 && offset + length <= bytes.length);
      return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
    },
    close() { this.closed++; },
  };
}
function request(rows, trace = [], extra = {}) {
  const objects = new Map(rows.map(row => [row.key, row]));
  return { text: 'alpha beta', mode: 'or', slop: 2, limit: 7, weights: [3, 1], sourceBatch: 13, getId, getFields,
    fetchSources: async ids => {
      trace.push([...ids]);
      return ids.filter(id => objects.has(id)).map(id => objects.get(id)).reverse();
    }, ...extra };
}
function bits(result) {
  return result.results.map(hit => {
    const bytes = Buffer.alloc(8); bytes.writeDoubleLE(hit.score);
    return [hit.object.key, bytes.toString('hex')];
  });
}
async function rejectsSame(promise, reason) {
  let caught = false;
  try { await promise; } catch (error) { caught = true; assert.strictEqual(error, reason); }
  assert(caught, 'Expected the original rejection');
}
function assertObjects(result, rows) {
  for (const hit of result.results) assert.strictEqual(hit.object, rows.find(row => row.key === hit.object.key));
}
let shared;
const data = () => shared ??= fixture();

test('public remapped constructor and opening preserve exact queries at zero and prepared budgets', { timeout: 20000 }, async () => {
  const f = await data();
  assert(f.manifest.layout.remappedDocuments.lengths.file.bytes < f.original.length * 2,
    'The default fixture must exercise the smaller resident packed representation');
  for (const candidate of [f, f.withRaw]) for (const pageCacheBytes of [0, 131072]) {
    const preparedBytes = candidate.manifest.layout.documentLengths ? f.original.length * 2 :
      candidate.manifest.layout.remappedDocuments.lengths.file.bytes;
    const preparedCharge = preparedBytes + 256;
    const store = byteStore(candidate), controlStore = byteStore(f.control);
    const constructed = new FullTextReader(candidate.manifest, store, { pageCacheBytes });
    assert.equal(store.calls.length, 0, 'Synchronous construction must not read the caller store');
    const opened = await FullTextReader.open(candidate.manifest, store, { pageCacheBytes });
    if (!pageCacheBytes) assert.equal(store.calls.length, 0, 'Insufficient preparation budget must retain no-read opening');
    else {
      assert(store.calls.length > 0);
      assert(store.calls.every(call => call.name === PACKED_DOCUMENT_LENGTH_FILE || call.name === 'document-lengths.u16'));
      assert.equal(opened.cacheUsage().bytes, preparedCharge);
    }
    const controlConstructed = new FullTextReader(f.control.manifest, controlStore, { pageCacheBytes });
    const controlOpened = await FullTextReader.open(f.control.manifest, controlStore, { pageCacheBytes });
    try {
      for (const [reader, control] of [[constructed, controlConstructed], [opened, controlOpened]])
        for (const mode of ['or', 'and', 'phrase', 'near']) {
        const traces = [[], []];
        const expected = await control.search(request(f.current, traces[0], { mode }));
        const actual = await reader.search(request(f.current, traces[1], { mode }));
        assert.deepEqual(bits(actual), bits(expected));
        assert.deepEqual(traces[1], traces[0]);
        assert.equal(actual.generation, f.manifest.generation); assert.equal(actual.complete, true);
        assertObjects(actual, f.current);
        assert(reader.cacheUsage().bytes <= pageCacheBytes);
      }
    } finally { constructed.clear(); opened.clear(); controlConstructed.clear(); controlOpened.clear(); }
    assert.equal(constructed.cacheUsage().bytes, 0);
    assert.equal(opened.cacheUsage().bytes, pageCacheBytes ? preparedCharge : 0);
    assert.equal(store.closed, 0); assert.equal(controlStore.closed, 0);
  }
});

test('public lazy packed headers allow a reentrant query on the same reader', { timeout: 10000 }, async () => {
  const f = await data(); let reader, nested, reentered = false;
  const store = byteStore(f, async (name, offset, length) => {
    if (!reentered && name === PACKED_DOCUMENT_LENGTH_FILE && offset === 0 && length === 32) {
      reentered = true;
      nested = await reader.search(request(f.current));
    }
  });
  reader = new FullTextReader(f.manifest, store, { pageCacheBytes: 131072 });
  try {
    const actualPromise = reader.search(request(f.current));
    await within(actualPromise, 'A reentrant lazy header read deadlocked');
    const actual = await actualPromise;
    assert(reentered); assert.deepEqual(bits(actual), bits(nested));
    assertObjects(actual, f.current); assertObjects(nested, f.current);
    assert.equal(store.calls.filter(call => call.name === PACKED_DOCUMENT_LENGTH_FILE &&
      call.offset === 0 && call.length === 32).length, 2);
  } finally { reader.clear(); }
  assert.equal(reader.cacheUsage().bytes, 0); assert.equal(store.closed, 0);
});

test('public lazy header cancellation waits for storage and survives clear without stale cache fills', { timeout: 10000 }, async () => {
  const f = await data(), entered = deferred(), release = deferred(), controller = new AbortController();
  let blocked = false, finished = false;
  const store = byteStore(f, async (name, offset, length) => {
    if (!blocked && name === PACKED_DOCUMENT_LENGTH_FILE && offset === 0 && length === 32) {
      blocked = true; entered.resolve(); await release.promise;
    }
  });
  const reader = new FullTextReader(f.manifest, store, { pageCacheBytes: 131072 });
  const pending = reader.search(request(f.current, [], { signal: controller.signal }));
  const settled = pending.then(() => { finished = true; }, () => { finished = true; });
  try {
    await within(entered.promise, 'Query did not reach the lazy packed header');
    const reason = Symbol('one lazy-header query canceled'); controller.abort(reason); reader.clear();
    await turn(); assert.equal(finished, false);
    release.resolve(); await rejectsSame(pending, reason); await settled;
    assert.equal(reader.cacheUsage().bytes, 0, 'The pre-clear read must not populate the new cache epoch');
    const actual = await reader.search(request(f.current));
    assert(actual.results.length > 0); assertObjects(actual, f.current);
  } finally { release.resolve(); await settled; reader.clear(); }
  assert.equal(store.closed, 0);
});

test('public prepared opening cancels a pending header and does not retain the opening signal', { timeout: 10000 }, async () => {
  const f = await data(), entered = deferred(), release = deferred(), controller = new AbortController();
  let blocked = false, finished = false;
  const store = byteStore(f, async (name, offset, length) => {
    if (!blocked && name === PACKED_DOCUMENT_LENGTH_FILE && offset === 0 && length === 32) {
      blocked = true; entered.resolve(); await release.promise;
    }
  });
  const pending = FullTextReader.open(f.manifest, store, { pageCacheBytes: 131072, signal: controller.signal });
  const settled = pending.then(() => { finished = true; }, () => { finished = true; });
  try {
    await within(entered.promise, 'Opening did not validate its prepared packed header');
    const reason = Symbol('prepared header canceled'); controller.abort(reason);
    await turn(); assert.equal(finished, false);
    release.resolve(); await rejectsSame(pending, reason); await settled;
    const later = new AbortController();
    const reader = await FullTextReader.open(f.manifest, store, { pageCacheBytes: 131072, signal: later.signal });
    try {
      later.abort(Symbol('opening already completed'));
      const actual = await reader.search(request(f.current));
      assert(actual.results.length > 0); assertObjects(actual, f.current);
    } finally { reader.clear(); }
  } finally { release.resolve(); await settled; }
  assert.equal(store.closed, 0);
});

test('bounded identity memo owns its bytes, survives collisions and retires on clear', async () => {
  const f = await fixture(4600), store = memoryStore(f.files), cache = new PageCache(4 * 1024 * 1024);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const seen = new Map();
  let collision;
  for (let ordinal = 0; ordinal < f.original.length; ordinal++) {
    const bucket = Math.imul(ordinal, 0x9e3779b1) >>> 23;
    const group = seen.get(bucket) ?? [];
    group.push(ordinal);
    if (group.length === 5) { collision = group; break; }
    seen.set(bucket, group);
  }
  assert(collision);
  const [first, second, third, fourth, fifth] = collision;
  const check = async ordinal => {
    const raw = await bytes.identityBytes(ordinal, {});
    assert.equal(JSON.parse(raw), f.original[f.original.length - ordinal - 1].key);
    assert(cache.retained <= cache.maxBytes);
    return raw;
  };
  const original = await check(first), held = Buffer.from(original);
  const hits = {}; const copy = await bytes.identityBytes(first, hits);
  assert.equal(hits.cacheHits, 1); assert(copy.equals(held));
  copy.fill(0);
  await check(first); await check(second); await check(third); await check(fourth);
  for (const index of collision.slice(0, 4)) assert(bytes.identityMemo.read(index));
  await check(fifth);
  for (const index of collision) assert(bytes.identityMemo.read(index));
  await check(first);
  assert(original.equals(held));
  assert.equal(bytes.documentSnapshot().identityMemoBytes, 32768);
  bytes.clear();
  assert.equal(cache.retained, 0);
  const before = store.reads.length;
  await check(first);
  assert(store.reads.length > before);
  bytes.clear();
});

test('shortlist JSON owns multibyte and escaped identities across cache clear', async () => {
  const f = await data(), cache = new PageCache(), store = memoryStore(f.files);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const memo = bytes.identityMemo, find = memo.find.bind(memo);
  let probes = 0;
  memo.find = key => { probes++; return find(key); };
  assert.equal(bytes.cachedIdentityJSON(0, {}), undefined);
  const count = probes, pending = bytes.identityJSON(0, {}, undefined, true);
  assert.equal(probes, count);
  assert.equal(await pending, JSON.stringify(f.original.at(-1).key));
  await assert.rejects(bytes.identityJSON(-1, {}, undefined, true), /ordinal outside generation/);
  bytes.clear();
  for (const i of [2, 3, 4]) {
    const ordinal = f.original.length - i - 1, raw = await bytes.identityBytes(ordinal, {});
    const stats = {}, before = store.reads.length;
    const immediate = {}, hit = bytes.cachedIdentityJSON(ordinal, immediate);
    const key = bytes.identityJSON(ordinal, stats);
    bytes.clear(); raw.fill(0);
    const miss = {};
    assert.equal(bytes.cachedIdentityJSON(ordinal, miss), undefined);
    assert.deepEqual(miss, {});
    assert.equal(hit, JSON.stringify(f.original[i].key));
    assert.deepEqual(immediate, stats);
    const value = await key;
    assert.equal(store.reads.length, before); assert.equal(stats.cacheHits, 1);
    assert.equal(stats.remappedIdentityOutputBytes, Buffer.byteLength(value));
    assert.equal(value, JSON.stringify(f.original[i].key));
    assert.equal(JSON.parse(value), f.original[i].key);
    assert.equal(cache.retained, 0);
  }
});

test('pending remapped identity reads cannot fill a cleared cache', async () => {
  const f = await fixture(), store = memoryStore(f.files), cache = new PageCache(4 * 1024 * 1024);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  for (const blocked of ['document-identities.offsets', 'document-identities.pages']) {
    const started = deferred(), release = deferred(), read = store.read;
    store.read = async (...args) => {
      if (args[0] === blocked && args[2] > 32) {
        started.resolve(); await release.promise;
      }
      return read(...args);
    };
    const pending = bytes.identityBytes(0, {});
    await started.promise;
    bytes.clear(); release.resolve();
    assert.equal(JSON.parse(await pending), f.original.at(-1).key);
    assert.equal(bytes.documentSnapshot().identityMemoBytes, 0);
    assert.equal(cache.retained, 0);
    store.read = read;
  }
});

test('term key slots compare both range fields, bypass wide keys and respect the cache limit', async () => {
  const f = await fixture(), store = memoryStore(f.files), cache = new PageCache(4194304);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const calls = [], keys = bytes.termKeys;
  const encoded = (off, len) => Buffer.from(String(off).padStart(14, '0') + 'ไทย'.repeat(16)).subarray(0, len);
  bytes.range = (file, off, len) => {
    assert.equal(file, 'terms.bin'); calls.push([off, len]); return encoded(off, len);
  };
  const check = async (off, len) => assert.equal(await keys.key(off, len, {}), encoded(off, len).toString());
  const colliding = [];
  for (let off = 0; colliding.length < 5; off++)
    if ((Math.imul(off ^ off >>> 16, 0x9e3779b1) >>> 0) < Math.ceil(2 ** 32 / 384)) colliding.push(off);
  const [a, b, c, d, e] = colliding;
  await check(a, 23); await check(b, 23); await check(a, 23); assert.equal(calls.length, 2);
  await check(c, 23); await check(d, 23); await check(a, 23); assert.equal(calls.length, 4);
  await check(e, 23); await check(a, 23); assert.equal(calls.length, 5);
  await check(a, 14); await check(a, 23); assert.equal(calls.length, 6);
  await check(a, 28); await check(a, 28); assert.equal(calls.length, 7);
  await check(a, 122); await check(a, 122); assert.equal(calls.length, 8);
  await check(b, 1); await check(b, 1); await check(a, 122); assert.equal(calls.length, 9);
  for (let i = 0; i < 2; i++) { await check(a, 123); await check(2 ** 32, 23); }
  assert.equal(calls.length, 13);
  assert.equal(cache.retained, 384 * 128 + 512);
  bytes.clear(); assert.equal(cache.retained, 0);
  const before = calls.length;
  for (const key of [a, b, a, b, c, a, b, c]) await check(key, 122);
  assert.equal(calls.length - before, 5);
  bytes.clear(); assert.equal(cache.retained, 0);
  await check(a, 23); await check(b, 23); await check(c, 23); await check(d, 23);
  await check(e, 23); await check(a, 122);
  const filled = calls.length;
  await check(e, 23); await check(a, 122);
  assert.equal(calls.length, filled);
  bytes.clear(); assert.equal(cache.retained, 0);
  // Exercise every high byte, including the final truncated bucket.
  // Each offset xor-folds to a whole multiple of 2^24.
  for (let i = 0; i < 256; i++) await check(i * 0x1000100, 14);
  const allPairs = calls.length;
  for (let i = 255; i >= 0; i--) await check(i * 0x1000100, 14);
  assert.equal(calls.length, allPairs);
  await check(2 ** 32, 14); await check(0, 14);
  assert.equal(calls.length, allPairs + 1);
  bytes.clear(); assert.equal(cache.retained, 0);
  // Exercise both address words, including the last uint32 offset.
  // Stored lengths differ even when several probes share an address.
  for (let row = 0; row < 2048; row++) {
    const pos = (0xffffffff - row * 65537) >>> 0;
    await check(pos, 13 + row % 73);
    await check(pos, 13 + row % 73);
  }
  assert.equal(cache.retained, 384 * 128 + 512);
  bytes.clear(); assert.equal(cache.retained, 0);
  const tiny = new PageCache(8192);
  const other = new RemappedDocumentBytes(store, f.manifest.layout, tiny);
  other.range = bytes.range;
  await other.termKeys.key(b, 23); assert.equal(tiny.retained, 0);
});

test('real remapped lexicon keys survive eviction without admitting a pending read after clear', async () => {
  const f = await fixture(), store = memoryStore(f.files), cache = new PageCache(4194304);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const metadata = new RemappedDocumentMetadata(f.manifest.source, bytes);
  const before = await metadata.term('alpha', { cacheHits: 0, bytes: 0, readCalls: 0, metadataPages: 0 });
  assert.equal(before.term, 'alpha');
  for (const key of cache.entries.keys()) if (key.includes(':terms.bin:')) cache.remove(key);
  const n = store.reads.length;
  assert.deepEqual(await metadata.term('alpha'), before);
  assert.equal(store.reads.length, n);
  bytes.clear(); assert.equal(cache.retained, 0);
  const started = deferred(), release = deferred(), range = bytes.range.bind(bytes);
  bytes.range = async (...args) => {
    const raw = await range(...args); started.resolve(); await release.promise; return raw;
  };
  const key = bytes.termKeys.key(0, 5);
  await started.promise;
  bytes.clear(); release.resolve(); assert.equal(await key, 'alpha');
  assert.equal(cache.retained, 0);
});

for (const [file, owner, maximum] of [
  ['lexicon.bin', 'lexiconPages', 262144],
  ['blocks.bin', 'blockColumns', 393216],
]) {
  test(file + ' pages outlive streamed cache entries and release with their reader', async () => {
    const f = await fixture(), store = memoryStore(f.files), cache = new PageCache(4194304);
    const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
    const page = await bytes.page(file, 0), snapshot = Buffer.from(page);
    const owned = bytes[owner].get(0);
    assert.equal(owned.buffer.byteLength, owned.length);
    if (file === 'blocks.bin') assert.notEqual(owned.buffer, page.buffer);
    else assert.equal(owned, page);
    assert.ok(bytes[owner].token.charge <= maximum);
    const before = store.reads.length, block = Buffer.alloc(8192, 42);
    for (let i = 0; i < 640; i++) cache.set('other:' + i, block);
    assert.ok(cache.retained <= cache.maxBytes);
    if (file === 'blocks.bin') {
      const count = bytes.transport.blockMaterializations;
      assert.deepEqual(await bytes.page(file, 0), snapshot);
      assert.equal(bytes.transport.blockMaterializations, count + 1);
    } else assert.equal(bytes.page(file, 0), page);
    assert.equal(store.reads.length, before);
    cache.clear(); assert.equal(cache.retained, 0);
    assert.equal(bytes[owner].token, undefined);
    assert.deepEqual(await bytes.page(file, 0), snapshot);
    assert.ok(store.reads.length > before); assert.deepEqual(page, snapshot);
    bytes.clear(); assert.equal(cache.retained, 0);
  });

  test(file + ' pending or tiny-cache reads cannot populate a cleared or undersized cache', async () => {
    const f = await fixture(), store = memoryStore(f.files), cache = new PageCache(4194304);
    const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
    const started = deferred(), release = deferred(), read = store.read.bind(store);
    store.read = async (...args) => {
      if (args[0] === 'metadata.pages') { started.resolve(); await release.promise; }
      return read(...args);
    };
    const page = bytes.page(file, 0);
    await started.promise;
    bytes.clear(); release.resolve();
    const raw = await page;
    assert.equal(bytes[owner].token, undefined); assert.equal(cache.retained, 0);
    const tiny = new RemappedDocumentBytes(store, f.manifest.layout, new PageCache(8192));
    assert.deepEqual(await tiny.page(file, 0), raw);
    assert.equal(tiny[owner].token, undefined);
  });
}

test('identity overflow preserves exact bytes at saturation and full-width keys', async () => {
  const f = await data(), cache = new PageCache();
  const bytes = new RemappedDocumentBytes(memoryStore(f.files), f.manifest.layout, cache);
  const memo = bytes.identityMemo, held = [];
  // Key zero hashes to the same address twice. Fill its primary first
  // and verify the adjacent fallback without evicting a primary key.
  const siblings = [];
  for (let i = 1; i < 20000 && siblings.length < 4; i++)
    if (memo.start(i) === memo.start(0)) siblings.push(i);
  assert.equal(siblings.length, 4);
  let neighbor = 1;
  while (neighbor < 20000 && memo.start(neighbor) !== 64) neighbor++;
  assert.equal(memo.start(neighbor), 64);
  const fourth = siblings[3], extra = memo.alternate(fourth, memo.start(fourth));
  assert.notEqual(extra, 64);
  const fill = [];
  for (let i = 1; i < 20000 && fill.length < 3; i++)
    if (memo.start(i) === extra) fill.push(i);
  assert.equal(fill.length, 3);
  const put = key => memo.remember(key, Buffer.from(String(key)));
  // Verify early placement separately from forced overflow. Equal
  // occupancies must preserve primary preference.
  for (const key of siblings) put(key);
  assert.equal(memo.find(fourth), extra);
  assert.equal(memo.used(0), 3 * 16);
  for (const key of siblings) assert.equal(memo.read(key).toString(), String(key));
  bytes.clear();
  put(fill[0]);
  for (const key of siblings) put(key);
  assert.equal(memo.find(fourth), extra);
  assert.equal(memo.read(fill[0]).toString(), String(fill[0]));
  assert.equal(memo.used(0), 3 * 16);
  bytes.clear();
  put(neighbor);
  for (const key of fill) put(key);
  for (const key of siblings) put(key);
  assert.equal(memo.find(fourth), 0);
  assert.equal(memo.used(0), 4 * 16);
  for (const key of fill) assert.equal(memo.read(key).toString(), String(key));
  assert.equal(memo.read(neighbor).toString(), String(neighbor));
  memo.remember(0, Buffer.from('0'));
  assert.equal(memo.read(neighbor).toString(), String(neighbor));
  assert.equal(memo.find(0), 64);
  for (const key of [...siblings, 0]) assert.equal(memo.read(key).toString(), String(key));
  bytes.clear();
  assert.equal(cache.retained, 0);
  for (let i = 0; i < 16000; i++) {
    const key = (Math.imul(i, 0x45d9f3b) ^ 0xffffffff) >>> 0;
    const value = Buffer.from(String(key));
    memo.remember(key, value);
    assert.deepEqual(memo.read(key), value);
    if (i % 503 === 0) held.push([key, memo.read(key)]);
    value.fill(0);
  }
  let hits = 0;
  for (let i = 0; i < 16000; i++) {
    const key = (Math.imul(i, 0x45d9f3b) ^ 0xffffffff) >>> 0;
    const hit = memo.read(key);
    if (hit) { hits++; assert.equal(hit.toString(), String(key)); }
  }
  assert.equal(hits, 2048);
  assert.equal(memo.table.byteLength, 32768);
  bytes.clear();
  // Variable widths at saturation must never match a truncated older value.
  const expected = new Map();
  for (let i = 0; i < 12000; i++) {
    const key = Math.imul(i, 0x27d4eb2d) >>> 0;
    const length = [1, 11, 12, 27, 10][i % 5];
    const v = Buffer.alloc(length, i % 251);
    expected.set(key, Buffer.from(v)); memo.remember(key, v); v.fill(0);
    assert.deepEqual(memo.read(key), expected.get(key));
  }
  for (const [key, value] of expected) {
    const hit = memo.read(key);
    if (hit) assert.deepEqual(hit, value);
  }
  memo.remember(0xffffffff, Buffer.alloc(28));
  assert.equal(memo.read(0xffffffff), undefined);
  bytes.clear(); assert.equal(cache.retained, 0);
  for (const [key, value] of held) {
    assert.equal(memo.read(key), undefined); assert.equal(value.toString(), String(key));
  }
});

test('a compacted dictionary releases redundant descriptor capacity without clearing the lexicon', async () => {
  const f = await fixture(), store = memoryStore(f.files), cache = new PageCache(4194304);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const page = await bytes.page('blocks.bin', 0), snapshot = Buffer.from(page);
  const lexicon = await bytes.page('lexicon.bin', 0);
  const owner = bytes.blockColumns, held = owner.get(0);
  const columns = Buffer.from(held);
  const additional = Buffer.alloc(64, 107);
  assert(owner.store(1, additional));
  const prior = cache.reservedBytes, released = owner.token.charge;
  Object.defineProperty(bytes.residentScores, 'compacted', { value: true, configurable: true });
  const token = owner.token;
  assert.strictEqual(owner.get(0), held);
  assert.equal(owner.get(0), undefined);
  assert.equal(token.charge, additional.length + 256 + 512);
  assert.equal(cache.reservedBytes, prior - released + token.charge);
  const during = cache.retained;
  for (const charge of [0, -1, NaN, 2.5, token.charge + 1]) cache.shrinkReservation(token, charge);
  assert.equal(cache.retained, during);
  assert.equal(owner.store(2, additional), undefined);
  assert.deepEqual(owner.get(1), additional);
  cache.shrinkReservation(token, 1);
  assert.equal(owner.token, undefined);
  assert.equal(cache.reservedBytes, prior - released);
  assert.equal(owner.pages.size, 0); assert.equal(owner.used, 0);
  assert.strictEqual(bytes.lexiconPages.get(0), lexicon);
  cache.remove(bytes.scope + ':compact:blocks.bin:0');
  assert.deepEqual(await bytes.page('blocks.bin', 0), snapshot);
  assert.equal(owner.token, undefined);
  assert.deepEqual(held, columns);
  bytes.clear(); assert.equal(cache.retained, 0);
  delete bytes.residentScores.compacted;
  assert.deepEqual(await bytes.page('blocks.bin', 0), snapshot);
  assert(owner.get(0)); bytes.clear(); assert.equal(cache.retained, 0);
});


test('resident identity pages finish before a same-turn clear without sharing mutable results', async () => {
  const f = await fixture(), store = memoryStore(f.files), cache = new PageCache();
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  try {
    const initial = await bytes.identityBytes(0, {});
    assert.equal(JSON.parse(initial), f.original.at(-1).key);
    const before = store.reads.length, stats = {};
    const pending = bytes.identityBytes(1, stats);
    assert(pending instanceof Promise);
    assert.equal(stats.cacheHits, 2);
    assert.equal(stats.remappedIdentityLookups, 1);
    const text = bytes.cachedIdentityJSON(1, {});
    bytes.clear();
    const raw = await pending;
    assert.equal(JSON.parse(raw), f.original.at(-2).key);
    raw.fill(0);
    assert.equal(JSON.parse(text), f.original.at(-2).key);
    assert.equal(store.reads.length, before);
    assert.equal(cache.retained, 0);
    assert.equal(bytes.cachedIdentityJSON(1, {}), undefined);
  } finally { bytes.clear(); }
});

test('both public reader formats decode compressed identity pages above one workspace page', async () => {
  const { createRequire } = await import('node:module');
  const common = createRequire(import.meta.url)('../dist/fulltext.cjs');
  const f = await fixture(256, 'x'.repeat(48));
  assert.equal(f.inventory.groups, 1);
  assert.equal(f.inventory.compressedPages, 1);
  assert(f.inventory.maximumRawPageBytes > 8192);
  // Preparation enables a shortlist. Compare exact source requests for
  // like preparations, and require identical ranks across both budgets.
  let ranks;
  for (const pageCacheBytes of [0, 131072]) {
    const baseline = await FullTextReader.open(f.control.manifest, byteStore(f.control), { pageCacheBytes });
    try {
      const expectedTrace = [];
      const expected = await baseline.search(request(f.current, expectedTrace));
      assert(expected.results.length > 0);
      ranks ??= bits(expected);
      assert.deepEqual(bits(expected), ranks);
      for (const Reader of [FullTextReader, common.FullTextReader]) {
        const store = byteStore(f), trace = [];
        const reader = await Reader.open(f.manifest, store, { pageCacheBytes });
        try {
          const actual = await reader.search(request(f.current, trace));
          assert(store.calls.some(call => call.name === REMAPPED_DOCUMENT_FILES[1]));
          assert.deepEqual(bits(actual), ranks);
          assert.deepEqual(trace, expectedTrace);
          assertObjects(actual, f.current);
        } finally { reader.clear(); }
      }
    } finally { baseline.clear(); }
  }
});

test('generic reads preserve offset views and synchronous store failures at open and search', async () => {
  const f = await data();
  const store = byteStore(f);
  const original = store.read.bind(store);
  let failure;
  store.read = (...args) => {
    if (failure) throw failure;
    return original(...args).then(bytes => {
      const outer = new Uint8Array(bytes.length + 18).fill(0xad);
      outer.set(bytes, 7);
      return outer.subarray(7, 7 + bytes.length);
    });
  };
  failure = Object.freeze({ step: 'preparation' });
  await rejectsSame(FullTextReader.open(f.manifest, store, { pageCacheBytes: 131072 }), failure);
  const lazy = new FullTextReader(f.manifest, store, { pageCacheBytes: 0 });
  failure = Object.freeze({ step: 'lookup' });
  try { await rejectsSame(lazy.search(request(f.current)), failure); }
  finally { lazy.clear(); }
  failure = undefined;
  for (const pageCacheBytes of [0, 131072]) {
    const baseline = await FullTextReader.open(f.manifest, byteStore(f), { pageCacheBytes });
    const reader = await FullTextReader.open(f.manifest, store, { pageCacheBytes });
    try {
      for (const mode of ['or', 'phrase']) {
        const a = [], b = [];
        const expected = await baseline.search(request(f.current, a, { mode }));
        const actual = await reader.search(request(f.current, b, { mode }));
        assert.deepEqual(bits(actual), bits(expected));
        assert.deepEqual(b, a);
        assertObjects(actual, f.current);
      }
    } finally { reader.clear(); baseline.clear(); }
  }
});

test('compressed identity reuse validates every row and separates reads from decodes', async () => {
  const f = await fixture(512), store = memoryStore(f.files), cache = new PageCache();
  const source = store.read.bind(store);
  let transport;
  store.read = async (...args) => {
    const value = await source(...args);
    if (args[0] !== REMAPPED_DOCUMENT_FILES[1] || args[1] === 0) return value;
    transport = new Uint8Array(value.length); transport.set(value); return transport;
  };
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const key = bytes.scope + ':I0';
  const first = await bytes.identityBytes(0, {});
  assert.equal(JSON.parse(first), f.original.at(-1).key);
  const compact = cache.get(key);
  assert(compact.readUInt32LE(0) > 512);
  assert.strictEqual(compact.buffer, transport.buffer);
  const saved = Buffer.from(compact);
  const before = bytes.documentSnapshot(), calls = store.reads.length;
  assert.equal(before.identityPageReads, 1);
  assert.equal(before.identityFrameAllocations, 0);
  assert.equal(before.identityFrameBytes, 0);
  assert.equal(first.buffer.byteLength, first.length);
  assert.equal(before.identityStoredBytes, compact.length);
  assert(before.identityDecodedBytes >= 2 * compact.length);
  const stats = {};
  const next = bytes.identityBytes(1, stats);
  assert.equal(stats.remappedIdentityLookups, 1);
  assert.equal(stats.cacheHits, 2);
  assert.equal(stats.remappedIdentityPageReads, undefined);
  assert.equal(stats.remappedIdentityDecodedBytes, before.identityDecodedBytes);
  assert.equal(JSON.parse(await next), f.original.at(-2).key);
  const promoted = cache.get(key);
  assert.notStrictEqual(promoted, compact);
  assert.equal(promoted.readUInt32LE(0), 512);
  assert.equal(promoted.length, before.identityDecodedBytes + 144);
  assert.equal(stats.remappedIdentityFrameBytes, promoted.length);
  assert.equal(JSON.parse(await bytes.identityBytes(2, {})), f.original.at(-3).key);
  const after = bytes.documentSnapshot();
  assert.equal(after.identityFrameAllocations, 1);
  assert.equal(after.identityFrameBytes, promoted.length);
  assert.equal(JSON.parse(first), f.original.at(-1).key);
  assert.equal(after.identityPageReads, 1);
  assert.equal(after.identityStoredBytes, before.identityStoredBytes);
  assert.equal(store.reads.length, calls);
  assert(cache.retained <= cache.maxBytes);
  bytes.clear();
  assert.equal(cache.retained, 0);
  assert.deepEqual(compact, saved);
  const read = store.read.bind(store);
  store.read = async (...args) => {
    const value = await read(...args);
    if (args[0] !== REMAPPED_DOCUMENT_FILES[1] || args[1] === 0) return value;
    const copy = Buffer.from(value);
    copy.writeUInt32LE(copy.readUInt32LE(16) + 1, 16);
    return copy;
  };
  await assert.rejects(bytes.identityBytes(0, {}), /identity page coverage differs/);
  assert.equal(cache.get(key), undefined);
  bytes.clear();
});

test('independent permutation spans address all rows and check final padding', async () => {
  const f = await fixture(597), name = REMAPPED_DOCUMENT_FILES[2], reads = [];
  const store = memoryStore(f.files), read = store.read.bind(store);
  store.read = async (file, offset, length) => {
    if (file === name && offset >= 32) reads.push([offset, length]);
    return read(file, offset, length);
  };
  const cache = new PageCache(65536);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  assert.equal(bytes.documents.ordinalBits, 10);
  for (let i = 0; i < 597; i++) {
    const actual = await bytes.identityJSON(i);
    assert.equal(actual, JSON.stringify(f.original[596 - i].key));
  }
  assert.equal(reads[0][0], 32);
  const spanBytes = reads[0][1];
  assert(spanBytes <= 320);
  let at = 32;
  for (const [offset, length] of reads) {
    assert.equal(at, offset);
    assert.equal(length, Math.min(spanBytes, f.files.get(name).length - offset));
    at += length;
  }
  assert.equal(at, f.files.get(name).length);
  bytes.clear();
  assert.equal(cache.retained, 0);
  const raw = f.files.get(name);
  const roomy = new PageCache(4194304);
  const grouped = new RemappedDocumentBytes(store, f.manifest.layout, roomy);
  reads.length = 0;
  for (const i of [596, 256, 511, 512, 0, 255, 1])
    assert.equal(await grouped.identityJSON(i), JSON.stringify(f.original[596 - i].key));
  assert.deepEqual(reads, [[32, raw.length - 32]]);
  assert(roomy.retained <= roomy.maxBytes);
  grouped.clear();
  assert.equal(roomy.retained, 0);
  raw[raw.length - 1] |= 128;
  await assert.rejects(bytes.identityJSON(596), /permutation padding/);
  await assert.rejects(grouped.identityJSON(0), /permutation padding/);
  bytes.clear(); grouped.clear();
});

test('a completed frame releases duplicate columns on a hit during draining', async () => {
  const f = await fixture(), cache = new PageCache(4194304), store = memoryStore(f.files);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const page = await bytes.page('blocks.bin', 0), reference = Buffer.from(page);
  const columns = bytes.blockColumns.get(0), snapshot = Buffer.from(columns);
  const before = cache.reservedBytes, charge = bytes.blockColumns.token.charge;
  const reads = store.reads.length, materializations = bytes.transport.blockMaterializations;
  Object.defineProperty(bytes.residentScores, 'drainingColumns', { value: true });
  assert.deepEqual(bytes.page('blocks.bin', 0), reference);
  assert.equal(bytes.blockColumns.token, undefined);
  assert.equal(bytes.blockColumns.used, 0);
  assert.equal(cache.reservedBytes, before - charge);
  assert.equal(store.reads.length, reads);
  assert.equal(bytes.transport.blockMaterializations, materializations);
  bytes.clear();
  assert.equal(cache.retained, 0);
  assert.deepEqual(columns, snapshot); assert.deepEqual(page, reference);
});

test('packed ordinals preserve all widths, bit alignments and exact final extents', () => {
  for (let bits = 0; bits <= 32; bits++) {
    const range = 2 ** bits;
    const values = Uint32Array.from({ length: 521 }, (_, i) =>
      i % 9 === 0 ? range - 1 : (Math.imul(i, 0x9e3779b1) >>> 0) % range);
    for (const count of [1, 2, 3, 7, 8, 9, 255, 256, 257, 521]) {
      const raw = packOrdinals(values.subarray(0, count), bits);
      const frame = Buffer.alloc(raw.length + 2, 255);
      frame.set(raw, 1);
      const slice = frame.subarray(1, raw.length + 1);
      for (let i = 0; i < count; i++)
        assert.equal(unpackOrdinal(slice, i, bits), values[i]);
    }
  }
});


test('compressed identity hits under pressure keep their admission until space returns', async () => {
  const f = await fixture(512), store = memoryStore(f.files), cache = new PageCache();
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const key = bytes.scope + ':I0';
  const first = await bytes.identityBytes(0, {});
  assert.equal(JSON.parse(first), f.original.at(-1).key);
  const compact = cache.get(key), before = Buffer.from(compact);
  assert(compact.readUInt32LE(0) > 512);
  const calls = store.reads.length;
  const token = cache.reserve('peer', cache.maxBytes - cache.retained - 32768,
    { retire() { cache.releaseReservation(token); } }, 'peer:immutable:');
  assert(token && cache.reservedBytes * 2 >= cache.maxBytes);
  for (const ordinal of [1, 2, 3]) {
    const stats = {};
    const value = await bytes.identityBytes(ordinal, stats);
    assert.equal(JSON.parse(value), f.original.at(-1 - ordinal).key);
    assert.equal(value.buffer.byteLength, value.length);
    assert.equal(stats.remappedIdentityFrameBytes, undefined);
    assert(stats.remappedIdentityDecodedBytes > 0);
    assert.strictEqual(cache.get(key), compact);
    value.fill(1); assert.deepEqual(compact, before);
    assert(cache.retained <= cache.maxBytes);
  }
  cache.releaseReservation(token);
  const stats = {};
  assert.equal(JSON.parse(await bytes.identityBytes(4, stats)), f.original.at(-5).key);
  assert(stats.remappedIdentityFrameBytes > 0);
  assert.equal(cache.get(key).readUInt32LE(0), 512);
  assert.equal(store.reads.length, calls);
  bytes.clear(); assert.equal(cache.retained, 0);
  assert.deepEqual(compact, before);
});


test('paired permutation spans require two misses and keep epoch, order and tail checks', async () => {
  const f = await fixture(1025), name = REMAPPED_DOCUMENT_FILES[2], reads = [];
  const store = memoryStore(f.files), read = store.read.bind(store);
  const cache = new PageCache(65536), bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const expected = n => JSON.stringify(f.original[1024 - n].key);
  const length = 256 * 11 / 8;
  let before, short;
  store.read = async (file, offset, size) => {
    const raw = await read(file, offset, size);
    if (file === name && offset >= 32) {
      reads.push([offset, size]);
      if (before) before();
      if (short) return raw.subarray(0, raw.length - 1);
    }
    return raw;
  };
  for (const [first, second] of [[2, 257], [257, 2]]) {
    reads.length = 0; const stats = {};
    assert.equal(await bytes.identityJSON(first, stats, second), expected(first));
    assert.equal(await bytes.identityJSON(second, stats), expected(second));
    assert.deepEqual(reads, [[32, 2 * length]]);
    assert.equal(stats.remappedMapReads, 1); assert.equal(stats.remappedMapBytes, 2 * length);
    assert(cache.retained <= cache.maxBytes); bytes.clear();
  }
  reads.length = 0;
  for (const [first, hint] of [[1, 513], [260, 2], [771, 1024], [1024, 771]])
    assert.equal(await bytes.identityJSON(first, {}, hint), expected(first));
  assert.deepEqual(reads, [[32, length], [32 + length, length], [32 + 3 * length, length],
    [32 + 4 * length, 2]]);
  bytes.clear(); short = true;
  await assert.rejects(bytes.identityJSON(7, {}, 258), /incomplete permutation page/);
  assert(![...cache.entries.keys()].some(key => key.startsWith(bytes.scope + ':P')));
  short = false; before = () => bytes.clear();
  assert.equal(await bytes.identityJSON(7, {}, 258), expected(7));
  assert.equal(cache.retained, 0);
  before = undefined;
  assert.equal(await bytes.identityJSON(258, {}), expected(258));
  bytes.clear(); assert.equal(cache.retained, 0);

  // Exercise the narrower spans and non-power-of-two widths on the
  // same verified generation, including its final partial span.
  for (const width of [128, 136, 160, 200, 240]) {
    bytes.mapRows = width;
    const size = width * 11 / 8;
    for (const [a, b] of [[width - 1, width], [width, width - 1]]) {
      reads.length = 0;
      assert.equal(await bytes.identityJSON(a, {}, b), expected(a));
      assert.equal(await bytes.identityJSON(b, {}), expected(b));
      assert.deepEqual(reads, [[32, 2 * size]]);
      assert.equal(await bytes.identityJSON(1024, {}), expected(1024));
      const tail = 32 + Math.floor(1024 / width) * size;
      assert.deepEqual(reads.at(-1), [tail, f.files.get(name).length - tail]);
      bytes.clear(); assert.equal(cache.retained, 0);
    }
  }
});

test('verified block columns grow on demand without displacing a peer reservation', async () => {
  const f = await fixture(), cache = new PageCache(4194304);
  const bytes = new RemappedDocumentBytes(memoryStore(f.files), f.manifest.layout, cache);
  // Exercise admission with a large section and independent owned inputs.
  bytes.files.set('blocks.bin', { ...bytes.files.get('blocks.bin'), pageCount: 512 });
  const owner = bytes.blockColumns, data = Buffer.alloc(4096, 78);
  const held = owner.store(0, data), token = owner.token;
  assert.equal(token.charge, 32768);
  const initial = cache.reservedBytes;
  data.fill(79);
  for (let i = 1; i < 8; i++) {
    assert.deepEqual(owner.store(i, data), data);
    assert(owner.used + 512 <= token.charge);
    assert.equal(cache.reservedBytes, initial + token.charge - 32768);
  }
  assert.equal(token.charge, 65536);
  const prior = cache.retained;
  for (const bad of [0, NaN, 2.5, 1, token.charge, cache.maxBytes + 1]) cache.growReservation(token, bad);
  assert.equal(cache.retained, prior);
  const peer = cache.reserve('peer', cache.maxBytes - cache.reservedBytes - 1024,
    { retire() { cache.releaseReservation(peer); } }, 'peer:');
  assert(peer);
  for (let i = 8; i < 32; i++) assert(owner.store(i, data));
  assert.equal(token.charge, 65536);
  assert.strictEqual(cache.reservedBytes, cache.maxBytes - 1024);
  assert.equal(owner.get(0), undefined);
  cache.releaseReservation(peer);
  for (let i = 0; i < 700; i++) cache.set('ordinary:' + i, data);
  for (let i = 32; i < 140; i++) {
    assert(owner.store(i, data)); assert(cache.retained <= cache.maxBytes);
    assert(owner.used + 512 <= token.charge);
  }
  assert.equal(token.charge, 393216);
  assert.equal(held[0], 78);
  cache.clear(); cache.growReservation(token, 400000);
  assert.equal(cache.retained, 0); assert.equal(cache.reservedBytes, 0);
  assert.equal(owner.pages.size, 0); assert.equal(held[4095], 78);
});

test('a directory prefix validates all headers before admitting any offset bytes', async () => {
  const f = await fixture(), name = REMAPPED_DOCUMENT_FILES[0], size = f.files.get(name).length;
  for (const mode of ['ok', 'small', 'short', 'bad', 'clear', 'busy']) {
    const store = memoryStore(f.files), read = store.read, calls = [];
    const cache = new PageCache(mode === 'small' ? 32768 : 4194304);
    const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
    const open = () => bytes.headers({}, bytes.cacheEpoch, cache.epoch);
    store.read = async (stream, at, length) => {
      if (stream === name) {
        calls.push(length);
        if (mode === 'busy' && calls.length === 1) await open();
      }
      const value = await read(stream, at, length);
      if (stream === name && mode === 'short') return value.subarray(0, value.length - 1);
      if (stream === REMAPPED_DOCUMENT_FILES[2]) {
        if (mode === 'bad') value[0] ^= 1;
        if (mode === 'clear') bytes.clear();
      }
      return value;
    };
    if (mode === 'bad' || mode === 'short') await assert.rejects(open(), /header/);
    else await open();
    assert.deepEqual(calls, mode === 'busy' ? [size, 32] : [mode === 'small' ? 32 : size]);
    const held = cache.get(bytes.scope + ':identity-directory:0');
    if (mode === 'ok' || mode === 'busy') {
      assert.deepEqual(held, f.files.get(name));
      assert.equal(held.buffer.byteLength, size);
      assert.strictEqual(bytes.identityDirectory(0), held);
    } else assert.equal(held, undefined);
    assert(!bytes.readingDirectory);
    cache.clear(); assert.equal(cache.retained, 0);
  }
});

test('small grouped directories charge exact independent pages and leave oversized ones paged', async () => {
  const f = await fixture(), name = REMAPPED_DOCUMENT_FILES[0];
  for (const size of [8192, 8192 + 16, 4 * 8192, 4 * 8192 + 16]) {
    const store = memoryStore(f.files), cache = new PageCache(4194304);
    const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
    // Isolate transport after the ordinary profile validation. Keep the
    // original header and exercise multiple boundaries without a large build.
    const directory = Buffer.alloc(size, 7);
    f.files.get(name).copy(directory);
    bytes.documents = { ...bytes.documents, directory: { ...bytes.documents.directory, bytes: size } };
    const read = store.read, spans = [];
    store.read = async (stream, at, length) => {
      if (stream !== name) return read(stream, at, length);
      spans.push([at, length]); return directory.subarray(at, at + length);
    };
    const stats = { bytes: 0, readCalls: 0 };
    await bytes.headers(stats, bytes.cacheEpoch, cache.epoch);
    const n = size <= 4 * 8192 ? size : 32;
    assert.deepEqual(spans, [[0, n]]);
    assert.equal(stats.bytes, n + 64); assert.equal(stats.readCalls, 3);
    if (n > 32) {
      for (let at = 0; at < size; at += 8192) {
        const page = bytes.identityDirectory(at / 8192);
        assert.deepEqual(page, directory.subarray(at, at + 8192));
        assert.equal(page.buffer.byteLength, page.length);
      }
      assert.equal(spans.length, 1);
      cache.remove(bytes.scope + ':identity-directory:0');
      assert.equal(cache.entries.size, Math.ceil(n / 8192) - 1);
    } else assert.equal(cache.entries.size, 0);
    cache.clear(); assert.equal(cache.retained, 0);
  }
});

test('packed scoring uses exact full lengths across the sentinel and preserves overflow counts', { timeout: 20000 }, async () => {
  const f = await fixture(128, '', [65534, 65535, 65536]);
  const store = byteStore(f), raw = byteStore(f.withRaw);
  const prepared = await FullTextReader.open(f.manifest, store);
  const baseline = await FullTextReader.open(f.withRaw.manifest, raw);
  const paged = new FullTextReader(f.manifest, byteStore(f));
  try {
    assert(f.manifest.layout.remappedDocuments.lengths.file.bytes < 256);
    store.calls.length = 0;
    const traces = [[], [], []];
    const query = trace => request(f.current, trace, { text: 'zz' });
    const a = await prepared.search(query(traces[0]));
    const b = await baseline.search(query(traces[1]));
    const c = await paged.search(query(traces[2]));
    assert.equal(a.results.length, 3);
    assert.deepEqual(bits(a), bits(b)); assert.deepEqual(bits(a), bits(c));
    assertObjects(a, f.current); assert.deepEqual(traces[0], traces[1]);
    // The paged traversal requests ordinal order, the shortlist rank order.
    const batches = list => list.map(ids => [...ids].sort());
    assert.deepEqual(batches(traces[0]), batches(traces[2]));
    assert.equal(c.stats.denseLengthOverflowReads, 0);
    assert.equal(a.stats.denseLengthOverflowReads, 2);
    assert.equal(a.stats.denseLengthReads, b.stats.denseLengthReads);
    assert.equal(b.stats.denseLengthOverflowReads, 2);
    assert(!store.calls.some(v => v.name === PACKED_DOCUMENT_LENGTH_FILE));
  } finally { prepared.clear(); baseline.clear(); paged.clear(); }
});

test('an isolated ordinal reads only aligned bytes and never publishes a partial map span', async () => {
  for (const count of [255, 515, 1025, 2051]) {
    const f = await fixture(count), name = REMAPPED_DOCUMENT_FILES[2], reads = [];
    const store = memoryStore(f.files), read = store.read.bind(store);
    const cache = new PageCache(65536), bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
    const expected = n => JSON.stringify(f.original[count - 1 - n].key);
    bytes.mapRows = 128;
    const bits = bytes.documents.ordinalBits;
    let group = 1;
    while (group * bits % 8) group++;
    const length = group * bits / 8;
    let short, clear;
    store.read = async (file, offset, size) => {
      const raw = await read(file, offset, size);
      if (file === name && offset >= 32) {
        reads.push([offset, size]);
        if (clear) bytes.clear();
        if (short) return raw.subarray(0, size - 1);
      }
      return raw;
    };
    for (const i of [0, 1, 3, 4, 7, 8, 15, 127]) {
      const stats = {};
      assert.equal(await bytes.identityJSON(i, stats, undefined, true, true), expected(i));
      assert.deepEqual(reads.at(-1), [32 + Math.floor(i / group) * length, length]);
      assert.equal(stats.remappedMapReads, 1); assert.equal(stats.remappedMapBytes, length);
    }
    assert(![...cache.entries.keys()].some(k => k.startsWith(bytes.scope + ':P')));
    // A normal read can still fill the full span and satisfy another isolated lookup.
    assert.equal(await bytes.identityJSON(10, {}), expected(10));
    assert.deepEqual(reads.at(-1), [32, 16 * bits]);
    const before = reads.length;
    assert.equal(await bytes.identityJSON(11, {}, undefined, true, true), expected(11));
    assert.equal(reads.length, before);
    const tail = count - 1, offset = 32 + Math.floor(tail / 128) * 16 * bits;
    assert.equal(await bytes.identityJSON(tail, {}, undefined, true, true), expected(tail));
    assert.deepEqual(reads.at(-1), [offset, f.files.get(name).length - offset]);
    bytes.clear(); short = true;
    await assert.rejects(bytes.identityJSON(60, {}, undefined, true, true), /incomplete permutation page/);
    short = false; clear = true;
    assert.equal(await bytes.identityJSON(61, {}, undefined, true, true), expected(61));
    assert.equal(cache.retained, 0);
  }
});

test('a live cursor hint releases the duplicate block columns during draining', async () => {
  const f = await fixture(), cache = new PageCache(4194304), store = memoryStore(f.files);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const metadata = new RemappedDocumentMetadata(f.manifest.source, bytes);
  const cursor = {}, first = await metadata.blockInto(0, {}, undefined, cursor);
  const frame = cache.frameHit(cursor, bytes.scope, 0), reference = Buffer.from(frame);
  const columns = bytes.blockColumns.get(0), copy = Buffer.from(columns);
  const charge = bytes.blockColumns.token.charge, prior = cache.reservedBytes;
  const reads = store.reads.length, builds = bytes.transport.blockMaterializations;
  assert.deepEqual(metadata.blockInto(0, {}, undefined, cursor), first);
  assert.equal(cache.reservedBytes, prior);
  Object.defineProperty(bytes.residentScores, 'drainingColumns', { value: true });
  const stats = { cacheHits: 0 };
  assert.deepEqual(metadata.blockInto(0, {}, stats, cursor), first);
  assert.equal(stats.cacheHits, 1);
  assert.equal(stats.compactBlockLookups, 1);
  assert.equal(bytes.blockColumns.token, undefined);
  assert.equal(cache.reservedBytes, prior - charge);
  assert.deepEqual(metadata.blockInto(0, {}, undefined, cursor), first);
  assert.equal(store.reads.length, reads);
  assert.equal(bytes.transport.blockMaterializations, builds);
  bytes.clear();
  assert.equal(cache.frameHit(cursor, bytes.scope, 0), undefined);
  assert.equal(cache.retained, 0);
  assert.deepEqual(columns, copy);
  assert.deepEqual(frame, reference);
});

test('draining keeps unmatched columns while dropping other complete groups', async () => {
  const f = await fixture(), cache = new PageCache(4194304), store = memoryStore(f.files);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const page = await bytes.page('blocks.bin', 0), reference = Buffer.from(page);
  const owner = bytes.blockColumns, held = owner.get(0), copy = Buffer.from(held);
  const extra = Buffer.alloc(64, 5);
  assert(owner.store(1, extra));
  const token = owner.token, base = cache.reservedBytes - token.charge;
  const last = cache.newest;
  Object.defineProperty(bytes.residentScores, 'drainingColumns', { value: true });
  assert.equal(owner.get(2), undefined);
  assert.equal(owner.pages.has(0), false);
  assert.equal(owner.pages.size, 1);
  assert.strictEqual(cache.newest, last);
  assert.equal(cache.reservedBytes, base + 512 + extra.length + 256);
  assert.deepEqual(owner.get(1), extra);
  assert.equal(owner.token, undefined);
  assert.equal(cache.reservedBytes, base);
  assert.deepEqual(bytes.page('blocks.bin', 0), reference);
  bytes.clear();
  assert.equal(cache.retained, 0);
  assert.deepEqual(held, copy);
  assert.deepEqual(page, reference);
});

test('resident term comparisons preserve UTF-16 order, truncated UTF-8, duplicates and query prefixes', async () => {
  const f = await fixture(), store = memoryStore(f.files), cache = new PageCache(4194304);
  const bytes = new RemappedDocumentBytes(store, f.manifest.layout, cache);
  const keys = bytes.termKeys;
  const queries = ['', 'a', 'abc', 'z', 'a\0b', 'éß', 'aéß', 'ภาษาไทย', 'ภาษา', '中文',
    '字'.repeat(40), '𐀀', '𐀀中文', '\ue000中文', '漢字🌲林', '\ud800', '\udffe', '\ufffd'];
  const values = queries.slice(1).map(text => Buffer.from(text));
  values.push(Buffer.from([255, 3, 2]), Buffer.from([97, 224, 129]), Buffer.from([0xf0, 0x90]),
    Buffer.concat([Buffer.from('東京の風'), Buffer.from([0xed, 0xa0, 0x80])]));
  let offset = 0;
  for (const data of values) {
    bytes.range = () => data;
    const expected = data.toString();
    assert.equal(await keys.key(offset, data.length), expected);
    assert.equal(await keys.key(offset, data.length), expected);
    for (const query of [...queries, expected, expected + 'x']) {
      const got = await keys.key(offset, data.length, {}, query);
      if (typeof got === 'number') {
        assert.notEqual(got, 0);
        assert.equal(Math.sign(got), expected < query ? -1 : expected > query ? 1 : 0);
      } else assert.equal(got, expected);
      assert.equal(got === query, expected === query);
    }
    if (data[0] !== 255 && expected.length * 2 + 2 <= data.length)
      assert.equal(typeof keys.key(offset, data.length, {}, ''), 'number');
    offset += 149;
  }
  assert.equal(cache.retained, 384 * 128 + 512);
  bytes.clear(); assert.equal(cache.retained, 0);
});

test('compact identity keys keep file pages and independent reader scopes separate', async () => {
  const f = await fixture(512), cache = new PageCache();
  const open = () => new RemappedDocumentBytes(memoryStore(f.files), f.manifest.layout, cache);
  const a = open(), b = open();
  assert.notEqual(a.scope, b.scope);
  for (const reader of [a, b]) {
    for (const file of ['I', 'P'])
      cache.set(reader.scope + ':' + file + ':0', Buffer.from([99]));
    assert.equal(await reader.identityJSON(0), JSON.stringify(f.original.at(-1).key));
    assert(cache.get(reader.scope + ':I0'));
    assert(cache.get(reader.scope + ':P0'));
    for (const file of ['I', 'P'])
      assert.deepEqual(cache.get(reader.scope + ':' + file + ':0'), Buffer.from([99]));
  }
  const identity = cache.get(b.scope + ':I0');
  const map = cache.get(b.scope + ':P0');
  a.clear();
  assert(!cache.get(a.scope + ':I0'));
  assert(!cache.get(a.scope + ':P0'));
  assert.strictEqual(cache.get(b.scope + ':I0'), identity);
  assert.strictEqual(cache.get(b.scope + ':P0'), map);
  assert(cache.retained <= cache.maxBytes);
  b.clear(); assert.equal(cache.retained, 0);
});

test('ranked identity paths preserve arbitrary caller order and exact JSON bytes', async () => {
  const { identityGraph } = await import('../src/fulltext/runtime/identity-graph-build.mjs');
  const { selectIdentity, IdentityWalk } = await import('../src/fulltext/runtime/identity-graph.mjs');
  const keys = ['a', 'b', 'ab', 'ก', 'é', 'e\u0301', '"', '\ud800', '', '🙂'];
  const values = Array.from({ length: 32768 }, (_, i) => Buffer.from(JSON.stringify(String(Math.floor(i / keys.length)).padStart(4, "0") + keys[i % keys.length])));
  const chunk = (first, values) => {
    const offsets = new Uint32Array(values.length + 1);
    for (let i = 0; i < values.length; i++) offsets[i + 1] = offsets[i] + values[i].length;
    return { first, offsets, identities: Buffer.concat(values) };
  };
  const mirror = { chunks: () => [chunk(0, values.slice(0, 5120)), chunk(5120, values.slice(5120))],
    rows: values.length, bytes: values.reduce((sum, value) => sum + value.length, 0) }, budget = new ReorderingBudget();
  const build = (check = () => {}) => identityGraph(mirror, budget, check);
  assert.equal(await identityGraph(mirror, new ReorderingBudget(1), () => {}), undefined);
  const reason = new Error('abort graph');
  await rejectsSame(build(() => { throw reason; }), reason);
  assert.equal(budget.snapshot().activeBytes, 0);
  const graph = await build();
  assert(graph);
  for (let i = 0; i < values.length; i++) assert(selectIdentity(graph, i).equals(values[i]));
  const walk = new IdentityWalk(graph);
  for (const value of values) { walk.next(); assert(value.equals(walk.path.subarray(0, walk.level))); }
  assert.throws(() => selectIdentity(graph, values.length));
  assert.equal(budget.snapshot().activeBytes, 0);
});

test('public ranked identity reader needs no identity frames and preserves ties', { timeout: 30000 }, async () => {
  const f = await fixture(24576);
  const profile = f.manifest.layout.remappedDocuments;
  assert.equal(profile.version, 2);
  assert.equal(profile.payload.bytes, 32);
  assert(profile.directory.bytes <= 8192);
  const store = byteStore(f), control = new FullTextReader(f.control.manifest, byteStore(f.control));
  const expected = await control.search(request(f.current));
  for (const pageCacheBytes of [0, 131072]) {
    const reader = await FullTextReader.open(f.manifest, store, { pageCacheBytes });
    try {
      const actual = await reader.search(request(f.current));
      assert.deepEqual(bits(actual), bits(expected));
      assertObjects(actual, f.current);
      assert(reader.cacheUsage().bytes <= pageCacheBytes);
    } finally { reader.clear(); }
  }
  control.clear();
  assert(!store.calls.some(call => call.name === REMAPPED_DOCUMENT_FILES[1] && call.offset >= 32));
});
