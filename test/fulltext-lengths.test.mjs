import { Worker } from 'node:worker_threads';
import { PACKET_FORMAT } from '../src/fulltext/runtime/packet-format.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { buildFullTextIndex, FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { prepareDenseDocumentLengths } from '../src/fulltext/runtime/resident-packed-document-lengths.mjs';
import { createDocumentLengthWriter } from '../src/fulltext/runtime/repack-remapped-index.mjs';
import {
  encodePackedDocumentLengths, PACKED_DOCUMENT_LENGTH_FILE, PACKED_DOCUMENT_LENGTH_ENCODING,
  PackedDocumentLengthDecoder, createPackedDocumentLengthOwner, openPackedDocumentLengthOwner,
} from '../src/fulltext/runtime/packed-document-lengths-codec.mjs';
import { BOUNDED_POSITION_FORMAT } from '../src/fulltext/runtime/bounded-position-codec.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';

const PLANE = 'document-lengths.u16', ENCODING = 'uint16-le-65535-overflow';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const turn = () => new Promise(resolve => setImmediate(resolve));
const getId = row => row.key, getFields = row => row.lines;
let sequence = 0;
function deferred() {
  let resolve; const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function rejectsSame(promise, reason) {
  let rejected = false;
  try { await promise; } catch (error) { rejected = true; assert.strictEqual(error, reason); }
  assert(rejected);
}
async function scratch(t) {
  const parent = await mkdtemp(join(tmpdir(), 'fulltext-lengths-'));
  await writeFile(join(parent, 'keep.txt'), 'caller-owned');
  t.after(() => rm(parent, { recursive: true, force: true })); return parent;
}
async function clean(parent) {
  assert.deepEqual(await readdir(parent), ['keep.txt']);
  assert.equal(await readFile(join(parent, 'keep.txt'), 'utf8'), 'caller-owned');
}
async function* source(rows) { yield* rows; }
function output() {
  const parts = new Map();
  return {
    async write(_generation, name, offset, bytes) {
      await Promise.resolve();
      let row = parts.get(name);
      if (!row) { row = { bytes: 0, parts: [] }; parts.set(name, row); }
      assert.equal(offset, row.bytes);
      row.parts.push(Buffer.from(bytes)); row.bytes += bytes.length;
    },
    files() { return new Map([...parts].map(([name, row]) => [name, Buffer.concat(row.parts)])); },
  };
}
async function build(parent, rows, options = {}, sink = output()) {
  const manifest = await buildFullTextIndex(rows[Symbol.asyncIterator] ? rows : source(rows), {
    generation: 'length-fixture-' + (++sequence), scratchDirectory: parent,
    getId, getFields, analyzer: createFullTextAnalyzer(), runBytes: 65536, mergeFanIn: 4, ...options,
  }, sink);
  await clean(parent); return { manifest, files: sink.files(), rows };
}
function byteStore(data, before) {
  return {
    calls: [], closed: 0,
    async read(generation, stream, offset, length) {
      assert.equal(generation, data.manifest.generation);
      this.calls.push({ generation, stream, offset, length });
      const replacement = before ? await before(stream, offset, length) : undefined;
      if (replacement !== undefined) return replacement;
      const bytes = data.files.get(stream);
      assert(bytes && offset >= 0 && length >= 0 && offset + length <= bytes.length);
      return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
    },
    close() { this.closed++; },
  };
}
function request(rows, extra = {}) {
  const objects = new Map(rows.map(row => [row.key, row]));
  return { text: 'alpha beta', mode: 'or', limit: 7, sourceBatch: 2, getId, getFields,
    fetchSources: async ids => ids.filter(id => objects.has(id)).map(id => objects.get(id)), ...extra };
}
function bits(results) {
  return results.map(hit => {
    const bytes = Buffer.alloc(8); bytes.writeDoubleLE(hit.score);
    return [hit.object.key, bytes.toString('hex')];
  });
}
function withoutPlane(data) {
  const { documentLengths: unused, ...layout } = data.manifest.layout;
  return { ...data, manifest: { ...data.manifest, layout } };
}
const rows = [
  { key: 'z', lines: ['alpha beta', 'alpha gamma'], payload: { keep: true } },
  { key: 'a', lines: ['beta alpha', 'alpha x beta'], payload: { keep: true } },
  { key: 'empty', lines: ['', ''], payload: { keep: true } },
  { key: 'missing', lines: ['alpha', 'beta'], payload: { keep: true } },
  { key: 'stale', lines: ['alpha beta', 'gamma'], payload: { keep: true } },
  { key: '日本語', lines: ['日本語 検索', 'alpha beta'], payload: { keep: true } },
];

test('persisted lengths are opt-in and preserve public build bytes, ranking and caller objects', async t => {
  const parent = await scratch(t), ordinary = await build(parent, rows);
  const data = await build(parent, rows, { persistDocumentLengths: true });
  assert.equal(ordinary.manifest.layout.documentLengths, undefined); assert(!ordinary.files.has(PLANE));
  const plane = data.files.get(PLANE), metadata = data.manifest.layout.documentLengths;
  assert.equal(metadata.encoding, ENCODING);
  assert.deepEqual(metadata.file, { bytes: rows.length * 2, sha256: hash(plane) });
  const segmenter = new Intl.Segmenter(data.manifest.source.analyzer.resolvedLocale, { granularity: 'word' });
  // The map leads to IDs in the order of their JSON bytes.
  const json = row => Buffer.from(JSON.stringify(row.key));
  const sourceLengths = rows.slice().sort((a, b) => Buffer.compare(json(a), json(b))).map(row => {
    let length = 0;
    for (const field of row.lines) for (const part of segmenter.segment(field))
      if (part.isWordLike) length++;
    return length;
  });
  const mapping = data.manifest.layout.remappedDocuments;
  const packed = data.files.get('document-permutation.bin'), originals = new Set();
  assert.equal(hash(packed), mapping.permutation.sha256);
  for (let ordinal = 0; ordinal < rows.length; ordinal++) {
    // Decode the public bit-packed map independently of the production reader.
    let original = 0;
    for (let bit = 0; bit < mapping.ordinalBits; bit++) {
      const at = ordinal * mapping.ordinalBits + bit;
      original += ((packed[mapping.headerBytes + Math.floor(at / 8)] >>> (at % 8)) & 1) * 2 ** bit;
    }
    assert(original < rows.length);
    originals.add(original);
    assert.equal(plane.readUInt16LE(ordinal * 2), sourceLengths[original]);
  }
  assert.equal(originals.size, rows.length);
  assert.deepEqual([...data.files.keys()].sort(), [...ordinary.files.keys(), PLANE].sort());
  for (const [name, bytes] of ordinary.files) assert.deepEqual(data.files.get(name), bytes, name);
  const current = rows.filter(row => row.key !== 'missing').map(row =>
    row.key === 'stale' ? { ...row, lines: ['changed', 'no match'] } : row);
  const store = byteStore(data), legacyStore = byteStore(ordinary);
  const prepared = await FullTextReader.open(data.manifest, store, { pageCacheBytes: 65536 });
  const reference = await FullTextReader.open(ordinary.manifest, legacyStore, { pageCacheBytes: 65536 });
  t.after(() => { prepared.clear(); reference.clear(); });
  assert.deepEqual(store.calls.map(({ stream, offset, length }) => ({ stream, offset, length })), [
    { stream: PLANE, offset: 0, length: rows.length * 2 },
    { stream: PACKED_DOCUMENT_LENGTH_FILE, offset: 0, length: 32 },
  ]);
  assert(legacyStore.calls.length > 0 &&
    legacyStore.calls.every(call => call.stream === PACKED_DOCUMENT_LENGTH_FILE));
  assert.deepEqual(prepared.cacheUsage(), { bytes: rows.length * 2 + 256, limit: 65536 });
  for (const mode of ['or', 'and', 'phrase', 'near']) for (const weights of [[3, 1], [1, 1], [2, 4]]) {
    const traces = [[], []], found = [];
    for (const [i, reader] of [reference, prepared].entries()) {
      const options = request(current, { mode, weights, slop: 1 }), fetch = options.fetchSources;
      found.push(await reader.search({ ...options, fetchSources: async ids => {
        traces[i].push([...ids]); return fetch(ids);
      } }));
    }
    assert.deepEqual(bits(found[1].results), bits(found[0].results));
    assert.deepEqual(traces[1], traces[0]); assert.equal(found[1].complete, true);
    for (const hit of found[1].results) assert.strictEqual(hit.object, current.find(row => row.key === hit.object.key));
  }
  prepared.clear();
  assert.deepEqual(prepared.cacheUsage(), { bytes: rows.length * 2 + 256, limit: 65536 });
});

test('persisted length writer encodes uint32 sentinels exactly and bounds its row count', () => {
  const lengths = [0, 1, 65534, 65535, 65536, 0xffffffff], chunks = [];
  const writer = createDocumentLengthWriter({ documents: lengths.length, write: bytes => chunks.push(Buffer.from(bytes)) });
  try {
    for (const length of lengths) writer.append(length);
    const metadata = writer.finish(), bytes = Buffer.concat(chunks);
    assert.equal(bytes.toString('hex'), '00000100feffffffffffffff');
    assert.equal(metadata.encoding, ENCODING);
    assert.deepEqual(metadata.file, { bytes: 12, sha256: hash(bytes) });
  } finally { writer.close(); }
  for (const count of [0, 2]) {
    const wrong = createDocumentLengthWriter({ documents: 1, write() {} });
    try {
      if (!count) assert.throws(() => wrong.finish());
      else { wrong.append(1); assert.throws(() => wrong.append(2)); }
    } finally { wrong.close(); }
  }
});

test('raw preparation matches packed full-width metadata without retaining immutable wide views', async () => {
  const lengths = [0, 1, 65534, 65535, 65536, 0xffffffff];
  const plane = Buffer.from('00000100feffffffffffffff', 'hex');
  const packed = encodePackedDocumentLengths(Uint32Array.from(lengths));
  const manifest = { documents: lengths.length, totalTokens: lengths.reduce((a, b) => a + b, 0) };
  const layout = { format: BOUNDED_POSITION_FORMAT,
    payload: { bytes: 0, sha256: hash(Buffer.alloc(0)) },
    directory: { bytes: 0, sha256: hash(Buffer.alloc(0)) },
    remappedDocuments: { lengths: { encoding: PACKED_DOCUMENT_LENGTH_ENCODING,
      file: { bytes: packed.length, sha256: hash(packed) } } } };
  const extended = { ...layout, documentLengths: {
    encoding: ENCODING, file: { bytes: plane.length, sha256: hash(plane) } } };
  const backings = new Map(), originals = new Map();
  for (const [name, bytes] of [[PLANE, plane], [PACKED_DOCUMENT_LENGTH_FILE, packed]]) {
    const backing = Buffer.alloc(bytes.length + 8192, 0x5a); bytes.copy(backing, 3);
    backings.set(name, backing); originals.set(name, Buffer.from(backing));
  }
  const store = { sizes: { [PLANE]: plane.length, [PACKED_DOCUMENT_LENGTH_FILE]: packed.length },
    async read(name, offset, length) { return backings.get(name).subarray(3 + offset, 3 + offset + length); } };
  let reconstructed, loaded;
  try {
    reconstructed = await prepareDenseDocumentLengths({ manifest, compactManifest: layout, store, budgetBytes: 65536 });
    loaded = await prepareDenseDocumentLengths({ manifest, compactManifest: extended, store, budgetBytes: 65536 });
    assert.equal(loaded.preparation.planeSha256, reconstructed.preparation.planeSha256);
    assert.equal(loaded.preparation.planeSource, 'persisted');
    assert.equal(loaded.preparation.logicalDocumentPages, 0);
    assert.equal(loaded.preparation.stats.metadataPages, 0);
    assert.equal(loaded.preparation.overflowRows, 3);
    assert.equal(loaded.preparation.maximumLength, null);
    assert.equal(loaded.preparation.sourceLengthSum, null);
    assert.equal(loaded.preparation.lengthSumMatchesManifest, null);
    assert.equal(reconstructed.preparation.maximumLength, 0xffffffff);
    assert.equal(reconstructed.preparation.sourceLengthSum, manifest.totalTokens);
    assert.equal(reconstructed.preparation.lengthSumMatchesManifest, true);
    assert.equal(loaded.snapshot().planeBackingBytes, plane.length);
    assert.equal(loaded.retained, plane.length + 256);
    assert(loaded.preparation.maximumBorrowedLengthRangeBackingBytes > plane.length);
    for (let ordinal = 0; ordinal < lengths.length; ordinal++) {
      assert.equal(loaded.readEncodedLength(ordinal), Math.min(lengths[ordinal], 65535));
      assert.equal(reconstructed.readEncodedLength(ordinal), loaded.readEncodedLength(ordinal));
    }
    loaded.assertGeneration(manifest, extended, store);
    assert.throws(() => loaded.assertGeneration({ ...manifest }, extended, store));
    for (const [name, backing] of backings) assert.deepEqual(backing, originals.get(name));
  } finally { reconstructed?.close(); loaded?.close(); }
  assert.equal(loaded.retained, 0);
});

test('persisted corruption and range failures reject opening without closing the caller store', async t => {
  const parent = await scratch(t), data = await build(parent, rows, { persistDocumentLengths: true }), plane = data.files.get(PLANE);
  const extent = { ...data.manifest, layout: { ...data.manifest.layout, documentLengths: {
    ...data.manifest.layout.documentLengths, file: { ...data.manifest.layout.documentLengths.file, bytes: plane.length + 2 } } } };
  await assert.rejects(FullTextReader.open(extent, byteStore({ ...data, manifest: extent })), /extent/);
  for (const kind of ['short', 'long', 'changed']) {
    const store = byteStore(data, (name, offset, length) => {
      assert.equal(name, PLANE);
      if (kind === 'short') return plane.subarray(offset, offset + length - 1);
      if (kind === 'long') return Buffer.alloc(length + 1);
      const changed = Buffer.from(plane.subarray(offset, offset + length)); changed[0] ^= 1; return changed;
    });
    await assert.rejects(FullTextReader.open(data.manifest, store), kind === 'changed' ? /SHA-256/ : /inexact range/);
    assert.equal(store.closed, 0);
  }
  const reason = Symbol('plane read rejection'); let fail = true;
  const store = byteStore(data, () => { if (fail) { fail = false; throw reason; } });
  await rejectsSame(FullTextReader.open(data.manifest, store), reason);
  const reader = await FullTextReader.open(data.manifest, store); t.after(() => reader.clear());
  assert((await reader.search(request(rows))).results.length > 0); assert.equal(store.closed, 0);
});

test('persisted empty streams and exact budget boundaries retain no-read paged behavior', async t => {
  const parent = await scratch(t);
  for (const values of [[], rows]) {
    const data = await build(parent, values, { persistDocumentLengths: true }), bytes = values.length * 2, store = byteStore(data);
    assert.equal(data.files.get(PLANE).length, bytes);
    assert.equal(data.manifest.layout.documentLengths.file.sha256, hash(data.files.get(PLANE)));
    const constructed = new FullTextReader(data.manifest, store);
    assert.equal(store.calls.length, 0); constructed.clear();
    const paged = await FullTextReader.open(data.manifest, store, { pageCacheBytes: bytes + 255 });
    assert.equal(store.calls.length, 0); assert.deepEqual(paged.cacheUsage(), { bytes: 0, limit: bytes + 255 }); paged.clear();
    const exact = await FullTextReader.open(data.manifest, store, { pageCacheBytes: bytes + 256 });
    try {
      assert.deepEqual(exact.cacheUsage(), { bytes: bytes + 256, limit: bytes + 256 });
      const result = await exact.search(request(values));
      assert.equal(result.complete, true); assert.equal(result.results.length > 0, values.length > 0);
      exact.clear(); assert.deepEqual(exact.cacheUsage(), { bytes: bytes + 256, limit: bytes + 256 });
    } finally { exact.clear(); }
    if (!bytes) assert.equal(store.calls.filter(call => call.stream === PLANE).length, 0);
  }
  const fallback = await build(parent, rows, { persistDocumentLengths: true, scoreDictionaryBytes: 0 });
  assert.equal(fallback.manifest.layout.format, PACKET_FORMAT);
  assert.equal(fallback.manifest.layout.scores.mode, 'literal');
  assert.equal(fallback.manifest.layout.documentLengths.encoding, ENCODING); assert(fallback.files.has(PLANE));
  const reader = await FullTextReader.open(fallback.manifest, byteStore(fallback)); t.after(() => reader.clear());
  assert((await reader.search(request(rows))).results.length > 0);
});

test('persisted sentinel queries read exact original lengths at and above 65535', async t => {
  // One title bigram plus length - 1 body bigrams preserves the exact field counts
  // and positions without using a large repeated-word segmentation fixture.
  const parent = await scratch(t), values = [65534, 65535, 65536].map((length, ordinal) => ({
    key: 'long-' + ordinal, lines: ['aa', 'b'.repeat(length)], detail: { length },
  }));
  const data = await build(parent, values, {
    persistDocumentLengths: true, analyzer: createFullTextAnalyzer('character-bigram'),
  });
  assert.equal(data.manifest.source.totalTokens, 196605);
  const plane = data.files.get(PLANE);
  assert.equal(plane.length, values.length * 2);
  assert.deepEqual(values.map((_, ordinal) => plane.readUInt16LE(ordinal * 2)), [65534, 65535, 65535]);
  const reader = await FullTextReader.open(data.manifest, byteStore(data));
  const paged = new FullTextReader(withoutPlane(data).manifest, byteStore(data));
  t.after(() => { reader.clear(); paged.clear(); });
  const query = request(values, { text: 'aa bb' });
  const actual = await reader.search(query), expected = await paged.search(query);
  assert.equal(actual.results.length, values.length); assert.deepEqual(bits(actual.results), bits(expected.results));
  assert.equal(actual.stats.denseLengthOverflowReads, 2);
  for (const hit of actual.results) assert.strictEqual(hit.object, values.find(row => row.key === hit.object.key));
});

test('persisted opening waits for pending reads on abort and ignores its signal after success', { timeout: 5000 }, async t => {
  const parent = await scratch(t), data = await build(parent, rows, { persistDocumentLengths: true });
  const cancelled = new AbortController(), before = Symbol('before persisted open'); cancelled.abort(before);
  const untouched = byteStore(data);
  await rejectsSame(FullTextReader.open(data.manifest, untouched, { signal: cancelled.signal }), before);
  assert.equal(untouched.calls.length, 0);
  const entered = deferred(), release = deferred(), controller = new AbortController();
  let paused = false, completed = false;
  const store = byteStore(data, async () => { if (!paused) { paused = true; entered.resolve(); await release.promise; } });
  const pending = FullTextReader.open(data.manifest, store, { signal: controller.signal });
  pending.then(() => { completed = true; }, () => { completed = true; });
  await entered.promise; const reason = Symbol('pending plane cancelled'); controller.abort(reason);
  await turn(); assert.equal(completed, false); release.resolve(); await rejectsSame(pending, reason);
  const at = store.calls.length; await turn(); assert.equal(store.calls.length, at); assert.equal(store.closed, 0);
  const later = new AbortController(), reader = await FullTextReader.open(data.manifest, store, { signal: later.signal });
  t.after(() => reader.clear()); later.abort(Symbol('opening already done'));
  assert((await reader.search(request(rows))).results.length > 0);
});

test('persisted opening yields after 32768 rows with an immediately resolving memory store', { timeout: 15000 }, async t => {
  const parent = await scratch(t), count = 64 * 512 + 1;
  async function* documents() {
    for (let ordinal = 0; ordinal < count; ordinal++) yield { key: String(ordinal), lines: ['alpha', ''] };
  }
  const data = await build(parent, documents(), { persistDocumentLengths: true });
  const store = byteStore(data), controller = new AbortController(), reason = Symbol('yield after 65536 bytes');
  const immediate = setImmediate(() => controller.abort(reason));
  try { await rejectsSame(FullTextReader.open(data.manifest, store, { signal: controller.signal }), reason); }
  finally { clearImmediate(immediate); }
  assert(store.calls.every(call => call.stream === PLANE && call.length <= 8192));
  assert.equal(store.calls.reduce((sum, call) => sum + call.length, 0), 65536);
  assert.equal(store.calls.at(-1).offset + store.calls.at(-1).length, 65536);
  assert.equal(data.files.get(PLANE).length, 65538); assert.equal(store.closed, 0);
});

test('persisted opens and queries retain independent reentrant ownership through abort and clear', { timeout: 10000 }, async t => {
  const parent = await scratch(t), data = await build(parent, rows, { persistDocumentLengths: true });
  const entered = deferred(), release = deferred(), controller = new AbortController(); let firstRead = true;
  const store = byteStore(data, async () => {
    if (firstRead) { firstRead = false; entered.resolve(); await release.promise; }
  });
  const pending = FullTextReader.open(data.manifest, store, { signal: controller.signal });
  const settled = pending.then(() => undefined, () => undefined);
  await entered.promise; const peer = await FullTextReader.open(data.manifest, store);
  const reason = Symbol('one opening cancelled'); controller.abort(reason); release.resolve();
  await rejectsSame(pending, reason); await settled;
  let nested, reentered = false;
  const reentrantStore = byteStore(data, async () => {
    if (!reentered) { reentered = true; nested = await FullTextReader.open(data.manifest, reentrantStore); }
  });
  const outer = await FullTextReader.open(data.manifest, reentrantStore);
  t.after(() => { peer.clear(); nested?.clear(); outer.clear(); });
  const context = new AsyncLocalStorage(), queryEntered = deferred(), queryRelease = deferred();
  const options = request(rows), fetch = options.fetchSources; let paused = false;
  const query = context.run('outer', () => outer.search({ ...options, fetchSources: async ids => {
    assert.equal(context.getStore(), 'outer');
    if (!paused) {
      paused = true; queryEntered.resolve(); await queryRelease.promise;
      await context.run('nested', () => nested.search(request(rows)));
    }
    assert.equal(context.getStore(), 'outer'); return fetch(ids);
  } }));
  await queryEntered.promise; outer.clear();
  assert(outer.cacheUsage().bytes >= rows.length * 2 + 256 && outer.cacheUsage().bytes <= outer.cacheUsage().limit);
  const expected = await peer.search(request(rows)); queryRelease.resolve(); const actual = await query;
  assert.deepEqual(bits(actual.results), bits(expected.results));
  for (const hit of actual.results) assert.strictEqual(hit.object, rows.find(row => row.key === hit.object.key));
  outer.clear(); assert.equal(outer.cacheUsage().bytes, rows.length * 2 + 256);
  assert.equal(store.closed, 0); assert.equal(reentrantStore.closed, 0);
});

test('persisted stream sink failures and cancellation clean only owned builder scratch', async t => {
  const parent = await scratch(t), old = await build(parent, rows);
  const previous = new FullTextReader(old.manifest, byteStore(old)); t.after(() => previous.clear());
  for (const cancel of [false, true]) {
    const reason = Symbol(cancel ? 'plane sink cancellation' : 'plane sink failure');
    const controller = new AbortController(), sink = output(); let sawPlane = false;
    const failing = { ...sink, async write(generation, name, offset, bytes) {
      await sink.write(generation, name, offset, bytes);
      if (name === PLANE) { sawPlane = true; if (cancel) controller.abort(reason); else throw reason; }
    } };
    await rejectsSame(build(parent, rows, { persistDocumentLengths: true, signal: controller.signal }, failing), reason);
    assert(sawPlane); await clean(parent);
  }
  assert((await previous.search(request(rows))).results.length > 0);
});

function fixture(values, wire = encodePackedDocumentLengths(values)) {
  const manifest = { documents: values.length, totalTokens: values.reduce((a,b) => a+b, 0) };
  const pin = { bytes: wire.length, sha256: hash(wire) };
  const compactManifest = { payload: { bytes: 0, sha256: 'a'.repeat(64) },
    directory: { bytes: 0, sha256: 'b'.repeat(64) },
    remappedDocuments: { lengths: { encoding: PACKED_DOCUMENT_LENGTH_ENCODING, file: pin } } };
  const backing = Buffer.alloc(wire.length + 16384);
  wire.copy(backing, 8192);
  const store = { sizes: { [PACKED_DOCUMENT_LENGTH_FILE]: wire.length }, calls: [],
    async read(name, at, length) {
      assert.equal(name, PACKED_DOCUMENT_LENGTH_FILE); this.calls.push([at, length]);
      return backing.subarray(8192 + at, 8192 + at + length);
    } };
  return { manifest, compactManifest, store, backing, wire, pin,
    budgetBytes: wire.length + 256 + 8192 };
}
const lengths = Array.from({ length: 2561 }, (_, i) => i % 254);
for (const [i,value] of [0,254,255,256,383,384,65534,65535,65536,0xffffffff].entries()) {
  lengths[i * 257] = value;
}
lengths[511] = 0xffffffff; lengths[512] = 255; lengths[1023] = 65535; lengths[2560] = 65536;

test('resident packed lengths own fewer bytes and retain every exact uint32 and logical uint16 value', async () => {
  const f = fixture(lengths), owner = await prepareDenseDocumentLengths(f);
  const expected = Buffer.alloc(lengths.length * 2);
  for (let i=0;i<lengths.length;i++) expected.writeUInt16LE(Math.min(lengths[i],65535),i*2);
  assert(owner.enabled); assert.equal(owner.preparation.mode, 'resident-packed');
  assert.equal(owner.preparation.preparedRows,lengths.length);
  assert.equal(owner.preparation.planeSha256,hash(expected));
  assert.equal(owner.preparation.storedPlaneSha256,hash(f.wire));
  assert.equal(owner.preparation.maximumLength,0xffffffff);
  assert.equal(owner.preparation.sourceLengthSum,f.manifest.totalTokens);
  assert.equal(owner.preparation.planeBackingBytes,f.wire.length);
  assert.equal(owner.preparation.validationScratchBytes,1024);
  assert(owner.preparation.maximumBorrowedLengthRangeBackingBytes > f.wire.length);
  assert.equal(owner.snapshot().reservationBytes,f.wire.length+256);
  assert.equal(owner.cache.maxBytes,8192);
  owner.assertGeneration(f.manifest,f.compactManifest,f.store);
  assert.throws(()=>owner.assertGeneration({...f.manifest},f.compactManifest,f.store));
  for(let i=lengths.length-1;i>=0;i--) {
    assert.equal(owner.readEncodedLength(i),Math.min(lengths[i],65535));
    assert.equal(owner.readFullLength(i),lengths[i]);
  }
  const paged=createPackedDocumentLengthOwner({store:f.store,pin:f.pin,documents:lengths.length,
    cache:owner.cache,denseLengths:owner});
  await paged.ensureHeader();
  for(const ordinal of [0,511,512,1023,2056,2560]) {
    const page=await paged.readPage(Math.floor(ordinal/512));
    assert.equal(paged.readFullLength(page.lengths,ordinal),lengths[ordinal]);
  }
  paged.close(); owner.cache.clear(); f.backing.fill(0);
  for(let i=0;i<lengths.length;i++) assert.equal(owner.readFullLength(i),lengths[i]);
  owner.close(); assert.equal(owner.retained,0); assert.equal(owner.enabled,false);
  assert.throws(()=>owner.readEncodedLength(0)); assert.throws(()=>owner.assertGeneration(f.manifest,f.compactManifest,f.store));
});

test('resident packed selection obeys the exact shared budget and leaves optional raw planes unchanged', async () => {
  const f=fixture(lengths);
  const paged=await prepareDenseDocumentLengths({...f,budgetBytes:f.wire.length+255});
  assert.equal(paged.enabled,false); assert.equal(paged.preparation.mode,'paged'); paged.close();
  const raw=Buffer.alloc(lengths.length*2);
  lengths.forEach((value,i)=>raw.writeUInt16LE(Math.min(value,65535),2*i));
  f.compactManifest.documentLengths={encoding:'uint16-le-65535-overflow',file:{bytes:raw.length,sha256:hash(raw)}};
  f.store.sizes['document-lengths.u16']=raw.length;
  const read=f.store.read;
  f.store.read=function(name,at,n){return name==='document-lengths.u16'?Promise.resolve(raw.subarray(at,at+n)):read.call(this,name,at,n);};
  const owner=await prepareDenseDocumentLengths({...f,budgetBytes:raw.length+256});
  assert.equal(owner.preparation.mode,'dense'); assert.equal(owner.preparation.planeBackingBytes,raw.length);
  for(let i=0;i<lengths.length;i++) assert.equal(owner.readEncodedLength(i),Math.min(lengths[i],65535));
  owner.close();
});

test('resident packed opening rejects malformed extents and canonical exceptions even with a matching file hash', async () => {
  const examples=[];
  const badDirectory=Buffer.from(encodePackedDocumentLengths(lengths));
  badDirectory.writeUInt32LE(badDirectory.readUInt32LE(32)+1,32); examples.push(badDirectory);
  const badHeader=Buffer.from(encodePackedDocumentLengths(lengths));badHeader.writeUInt32LE(1,28);examples.push(badHeader);
  const single=Array(1024).fill(1);single[0]=255;
  const malformed=Buffer.from(encodePackedDocumentLengths(single));
  malformed[malformed.readUInt32LE(32)+512]=128; examples.push({values:single,bytes:malformed});
  for(const example of examples) {
    const f=Buffer.isBuffer(example)?fixture(lengths,example):fixture(example.values,example.bytes);
    await assert.rejects(prepareDenseDocumentLengths(f));
  }
  const wrongHash=fixture(lengths);wrongHash.compactManifest.remappedDocuments.lengths.file.sha256='0'.repeat(64);
  await assert.rejects(prepareDenseDocumentLengths(wrongHash),/SHA-256 mismatch/);
  const short=fixture(lengths);const read=short.store.read;
  short.store.read=async function(...args){return (await read.apply(this,args)).subarray(1);};
  await assert.rejects(prepareDenseDocumentLengths(short),/inexact read/);
});

test('resident packed opening cooperates with cancellation and preserves arbitrary rejection identity', async () => {
  const f=fixture(Array.from({length:100000},(_,i)=>i%255)),controller=new AbortController();
  const reason={cancelled:true};setImmediate(()=>controller.abort(reason));
  let caught;
  try {await prepareDenseDocumentLengths({...f,signal:controller.signal});} catch(error){caught=error;}
  assert.strictEqual(caught,reason);
  assert(f.store.calls.reduce((n,row)=>n+row[1],0)<f.wire.length);
  const g=fixture(lengths);g.store.read=async()=>{throw reason;};
  try {await prepareDenseDocumentLengths(g);assert.fail('must reject');} catch(error){assert.strictEqual(error,reason);}
});

test('reentrant and concurrent preparation keep independent owners and caches', async () => {
  const f=fixture(lengths),g=fixture(lengths),read=f.store.read;let peer;
  f.store.read=async function(...args){
    if(!peer){peer=prepareDenseDocumentLengths(g);await peer;}
    return read.apply(this,args);
  };
  const first=await prepareDenseDocumentLengths(f),second=await peer;
  assert.notStrictEqual(first.cache,second.cache);
  const budget = first.snapshot().totalBudgetBytes;
  assert.strictEqual(first.readEncodedLength, second.readEncodedLength);
  assert.strictEqual(first.readFullLength, second.readFullLength);
  first.close();
  assert.equal(first.snapshot().totalBudgetBytes, budget);
  assert.equal(first.snapshot().closed, true);
  assert.equal(first.snapshot().totalRetainedBytes, 0);
  assert.throws(() => first.readFullLength(511));
  assert.equal(second.readEncodedLength(511), 65535);
  assert.equal(second.readFullLength(511), 0xffffffff);
  second.close();
});

test('interleaved exception lookups may repeat, reverse and change pages', async () => {
  const values = Array.from({ length: 2113 }, (_, i) =>
    i % 512 < 24 || i % 512 >= 488 ? (i % 4 ? i * 831 + 255 : 0xffffffff) : 25);
  const owner = await prepareDenseDocumentLengths(fixture(values));
  assert.equal(owner.preparation.mode, 'resident-packed');
  try {
    for (let i = 1; i < values.length; i += 7) {
      for (const row of [i, i, i - 1, values.length - i, 0, 511, 512, 1023, 1024, 2112]) {
        assert.equal(owner.readFullLength(row), values[row]);
        assert.equal(owner.readEncodedLength(row), Math.min(65535, values[row]));
      }
    }
  } finally { owner.close(); }
});

test('accelerated validation preserves logical hashes and releases opening memory', async () => {
  const values = Array.from({ length: 65539 }, (_, i) =>
    i % 53 === 0 ? 0xffffffff : i % 13 === 0 ? 65535 : i % 301);
  const f = fixture(values);
  const plain = await prepareDenseDocumentLengths(f);
  const large = await prepareDenseDocumentLengths({ ...f, budgetBytes: 4194304 });
  try {
    assert.equal(large.preparation.validationScratchBytes, 65536);
    assert.equal(large.preparation.validationReservationBytes, 69632);
    assert.equal(large.cache.retained, 0);
    assert.equal(plain.preparation.validationScratchBytes, 1024);
    for (const key of ['planeSha256', 'storedPlaneSha256', 'exceptionRows', 'overflowRows',
      'sourceLengthSum', 'maximumLength', 'preparedRows'])
      assert.equal(large.preparation[key], plain.preparation[key], key);
  } finally { plain.close(); large.close(); }
  const bad = Buffer.from(f.wire);
  bad.fill(0x80, bad.readUInt32LE(32) + 512, bad.readUInt32LE(32) + 517);
  await assert.rejects(prepareDenseDocumentLengths({ ...fixture(values, bad), budgetBytes: 4194304 }),
    /incomplete exception/);
});

test('out-of-range ordinals cannot wrap into a validated packed page', async () => {
  const owner = await prepareDenseDocumentLengths(fixture(lengths));
  try {
    for (const ordinal of [-1, 0.5, lengths.length, 2 ** 32, 2 ** 32 + 511, NaN, Infinity]) {
      assert.throws(() => owner.readEncodedLength(ordinal), /ordinal/);
      assert.throws(() => owner.readFullLength(ordinal), /ordinal/);
    }
    assert.equal(owner.readFullLength(511), 0xffffffff);
    assert.equal(owner.readEncodedLength(511), 65535);
    assert.equal(owner.readFullLength(512), 255);
  } finally { owner.close(); }
});

test('grouped length validation splits dense exceptions and preserves partial groups', async () => {
  const values = Array.from({ length: 65539 }, (_, i) =>
    i < 8192 ? 0xffffffff : i % 82 ? i % 255 : 65535);
  const f = fixture(values);
  const plain = await prepareDenseDocumentLengths(f);
  assert(f.wire.length < values.length * 2);
  assert(f.wire.readUInt32LE(32 + 8 * 4) - f.wire.readUInt32LE(32) > 18432);
  const grouped = await prepareDenseDocumentLengths({ ...f, budgetBytes: 4194304 });
  try {
    assert.equal(grouped.preparation.validationReservationBytes, 69632);
    assert.equal(grouped.cache.retained, 0);
    for (const key of ['planeSha256', 'storedPlaneSha256', 'exceptionRows', 'overflowRows',
      'sourceLengthSum', 'maximumLength', 'preparedRows'])
      assert.equal(grouped.preparation[key], plain.preparation[key], key);
    for (const ordinal of [0, 512, 8191, 8192, 16383, 16384, 32768, 65538])
      assert.equal(grouped.readFullLength(ordinal), values[ordinal]);
  } finally { grouped.close(); plain.close(); }
});

test('grouped length validation reports the first corrupt interior page', async () => {
  const values = Array(65536).fill(7);
  const f = fixture(values);
  const offset = 32 + 5 * 4;
  const bad = Buffer.from(f.wire);
  bad.writeUInt32LE(bad.readUInt32LE(offset) - 1, offset);
  await assert.rejects(prepareDenseDocumentLengths({ ...fixture(values, bad), budgetBytes: 4194304 }),
    /page directory extent/);
  const missing = Buffer.from(f.wire);
  missing[missing.readUInt32LE(offset) + 42] = 255;
  await assert.rejects(prepareDenseDocumentLengths({ ...fixture(values, missing), budgetBytes: 4194304 }),
    /incomplete exception/);
});

test('a header followed by a bounded length request respects budget, extent and pending cancellation', async () => {
  const values = Array.from({ length: 103111 }, (_, i) => i % 259 ? i % 255 : 0xffffffff);
  const plain = fixture(values), prior = await prepareDenseDocumentLengths(plain);
  for (const fits of [false, true]) for (const exact of [false, true]) {
    const f = fixture(values), budgetBytes = f.wire.length * 4 - Number(!fits);
    const read = f.store.read.bind(f.store);
    if (exact) f.store.read = async (...args) => {
      const bytes = await read(...args), copy = Buffer.allocUnsafeSlow(bytes.length);
      copy.set(bytes); return copy;
    };
    const owner = await prepareDenseDocumentLengths({ ...f, budgetBytes, signal: new AbortController().signal });
    try {
      assert.equal(f.store.calls.length, fits ? 2 : Math.ceil(f.wire.length / 32768));
      if (fits) assert.deepEqual(f.store.calls, [[0, 32], [0, f.wire.length]]);
      const paged = createPackedDocumentLengthOwner({ store: f.store, pin: f.pin,
        documents: values.length, cache: owner.cache, denseLengths: owner });
      try {
        await paged.ensureHeader();
        assert.equal(paged.snapshot().headerReads, Number(!fits));
        assert.equal(f.store.calls.length, fits ? 2 : Math.ceil(f.wire.length / 32768) + 1);
      } finally { paged.close(); }
      assert.equal(owner.preparation.planeSha256, prior.preparation.planeSha256);
      assert.equal(owner.preparation.storedPlaneSha256, hash(f.wire));
      assert.equal(owner.snapshot().reservationBytes, f.wire.length + 256);
      f.backing.fill(0);
      for (const row of [0, 1, 16383, 32768, 65536, 103110])
        assert.equal(owner.readFullLength(row), values[row]);
    } finally { owner.close(); }
  }
  prior.close();
  const large = fixture(Array(1048576).fill(10));
  const segmented = await prepareDenseDocumentLengths({ ...large, budgetBytes: 8388608 });
  assert(large.store.calls.length > 1 && large.store.calls.every(row => row[1] <= 32768));
  segmented.close();
  const f = fixture(values), controller = new AbortController(), reason = Symbol('pending');
  let signalRead, settle, count = 0, done = false;
  const started = new Promise(resolve => { signalRead = resolve; });
  f.store.read = async (_, start, size) => {
    count++; assert.equal(start, 0);
    if (count === 1) { assert.equal(size, 32); return f.wire.subarray(0, 32); }
    assert.equal(size, f.wire.length); signalRead();
    return new Promise(resolve => { settle = resolve; });
  };
  const pending = prepareDenseDocumentLengths({ ...f, budgetBytes: 4194304, signal: controller.signal });
  pending.then(() => { done = true; }, () => { done = true; });
  await started;
  controller.abort(reason);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false); assert.equal(count, 2);
  settle(f.wire); await assert.rejects(pending, error => error === reason);
});
test('cancellation after a synchronous header stops the fitted body and malformed headers fail early', async () => {
  const f = fixture(Array(40001).fill(2)), controller = new AbortController(), reason = Symbol('header');
  const options = { ...f, budgetBytes: 4194304 };
  setImmediate(() => controller.abort(reason));
  await assert.rejects(prepareDenseDocumentLengths({ ...options, signal: controller.signal }), e => e === reason);
  assert.deepEqual(f.store.calls, [[0, 32]]);
  f.backing[8192] ^= 1;
  await assert.rejects(prepareDenseDocumentLengths(options), /header/);
  assert.deepEqual(f.store.calls, [[0, 32], [0, 32]]);
});

test('packed exception scans distinguish all marker lanes without crossing the selected row', async () => {
  const values = Array.from({ length: 4099 }, (_, i) => [0, 127, 128, 254][i & 3]);
  const wide = [255, 382, 383, 16638, 16639, 65535, 65536, 0xffffffff];
  for (let mask = 0; mask < 16; mask++) {
    for (let lane = 0; lane < 4; lane++)
      if (mask & (1 << lane)) values[mask * 256 + 184 + lane] = wide[(mask + lane) % 8];
    for (let i = 0; i < 5; i++) values[mask * 256 + 251 + i] = wide[(i + mask) % 8];
  }
  values[4096] = 0xffffffff; values[4098] = 65535;
  const owner = await prepareDenseDocumentLengths(fixture(values));
  try {
    assert.equal(owner.preparation.mode, 'resident-packed');
    for (let i = 0; i < values.length; i++) {
      const row = i * 199 % values.length;
      assert.equal(owner.readFullLength(row), values[row]);
      assert.equal(owner.readEncodedLength(row), Math.min(values[row], 65535));
    }
    for (let i = values.length - 1; i >= 0; i--)
      if (values[i] >= 255) assert.equal(owner.readFullLength(i), values[i]);
  } finally { owner.close(); }
});

test('a bound resident wire serves overflow lengths without reading payloads or skipping header checks', async () => {
  for (const count of [2561, 66117]) {
    const values = Array.from({ length: count }, (_, i) => i % 251);
    values[511] = 65535; values[512] = 65536; values[count - 1] = 0xffffffff;
    const f = fixture(values), owner = await prepareDenseDocumentLengths({ ...f, budgetBytes: 4 * f.wire.length });
    const create = pin => createPackedDocumentLengthOwner({ store: f.store, pin,
      documents: count, cache: owner.cache, denseLengths: owner });
    const view = create(f.pin), separate = create({ ...f.pin });
    try {
      const header = Number(count === 2561);
      assert.equal(view.canOmitLengthPage(), !header);
      f.store.calls.length = 0;
      for (const i of [count - 1, 511, 512, 0, count - 1]) {
        const page = await view.readPage(Math.floor(i / 512));
        assert.equal(page.lengths, null);
        assert.equal(view.readFullLength(page.lengths, i), values[i]);
        assert.equal(view.canOmitLengthPage(), true);
        view.clear();
      }
      assert.deepEqual(f.store.calls, header ? [[0, 32]] : []);
      assert.equal(view.snapshot().payloadReads, 0);
      assert.equal(view.snapshot().pageRequests, 5);
      assert.equal(owner.cache.retained, 0);
      const page = await separate.readPage(1);
      assert.equal(separate.canOmitLengthPage(), false);
      assert.equal(separate.snapshot().payloadReads, 1);
      assert.equal(separate.readFullLength(page.lengths, 512), 65536);
    } finally { separate.close(); view.close(); owner.close(); }
  }
  // Even a complete nonsaturated plane may not answer for a different
  // store with the same document count, encoding and file size.
  const f = fixture(Array(1024).fill(7)), other = fixture(Array(1024).fill(8));
  const owner = await prepareDenseDocumentLengths(f);
  const view = createPackedDocumentLengthOwner({ store: other.store, pin: other.pin,
    documents: 1024, cache: owner.cache, denseLengths: owner });
  try {
    const page = await view.readPage(0);
    assert.equal(view.canOmitLengthPage(), false);
    assert.equal(view.readFullLength(page.lengths, 0), 8);
    assert.equal(owner.readFullLength(0), 7);
  } finally { view.close(); owner.close(); }
});

test('reverse length scans stop at the first exception byte on full and short pages', async () => {
  const values = Array.from({ length: 4096 + 71 }, () => 254);
  const exceptions = [255, 382, 383, 16638, 16639, 2097406, 2097407, 268435710, 268435711, 0xffffffff];
  const indices = [];
  for (let page = 0; page < 9; page++) {
    const end = Math.min((page + 1) * 512, values.length);
    for (let i = 0; i < exceptions.length; i++) {
      const row = end - 1 - i * 3;
      values[row] = exceptions[(i + page) % exceptions.length];
      indices.push(row);
    }
  }
  const owner = await prepareDenseDocumentLengths(fixture(values));
  try {
    assert.equal(owner.preparation.mode, 'resident-packed');
    for (const list of [indices, indices.slice().reverse(), indices]) {
      for (const row of list) {
        assert.equal(owner.readFullLength(row), values[row]);
        assert.equal(owner.readEncodedLength(row), Math.min(65535, values[row]));
        assert.equal(owner.readFullLength(row - 1), 254);
      }
    }
  } finally { owner.close(); }
});

const cases = [
  new Uint32Array(0),
  Uint32Array.from([0, 1, 127, 254, 255, 256, 382, 383, 65534, 65535, 65536, 0xfffffffe, 0xffffffff]),
  Uint32Array.from({ length: 8193 }, (_, i) => i % 19 === 0 ? 0xffffffff : i % 13 === 0 ? 65535 + i : i % 3477)
];
test('packed lengths preserve uint32 counts across arbitrary read boundaries', () => {
  for (const values of cases) {
    const wire = encodePackedDocumentLengths(values);
    for (const width of [1, 2, 7, 31, 32, 8192, wire.length || 1]) {
      const plane = Buffer.allocUnsafeSlow(values.length * 2), overflows = new Map();
      const decoder = new PackedDocumentLengthDecoder(plane, values.length, (row, value) => overflows.set(row, value));
      for (let at = 0; at < wire.length; at += width) decoder.push(wire.subarray(at, Math.min(wire.length, at + width)));
      const result = decoder.finish();
      let sum = 0;
      for (let i = 0; i < values.length; i++) {
        assert.equal(plane.readUInt16LE(i * 2), Math.min(values[i], 65535));
        if (values[i] >= 65535) assert.equal(overflows.get(i), values[i]);
        sum += values[i];
      }
      assert.equal(result.sourceLengthSum, sum);
      assert.equal(result.storedBytes, wire.length);
    }
  }
});
test('packed length frames reject incomplete and inconsistent storage', () => {
  const values = Uint32Array.from([1, 255, 65535, 0xffffffff]), valid = encodePackedDocumentLengths(values);
  const fail = bytes => {
    const decoder = new PackedDocumentLengthDecoder(Buffer.alloc(values.length * 2), values.length);
    assert.throws(() => { decoder.push(bytes); decoder.finish(); });
  };
  for (const at of [0, 7, 31, 32, valid.length - 1]) fail(valid.subarray(0, at));
  fail(Buffer.concat([valid, Buffer.from([0])]));
  for (const [at, value] of [[0, 0], [4, 2], [8, 3], [12, 0], [16, 1], [20, 0], [24, valid.length + 1], [28, 1]]) {
    const bytes = Buffer.from(valid); bytes.writeUInt32LE(value, at); fail(bytes);
  }
  const overlong = Buffer.from(valid); overlong[40 + values.length] = 128; fail(overlong);
  const overflow = Buffer.from(valid); overflow.fill(255, overflow.length - 5); fail(overflow);
});

test('paged full-width lengths read an offset pair across the physical page boundary', async () => {
  const values = new Uint32Array(2040 * 512 + 1);
  for (let row = 0; row < values.length; row++) values[row] = row % 1001;
  values[2039 * 512] = 0xffffffff;
  values[2039 * 512 + 511] = 65535;
  values[2040 * 512] = 65536;
  const wire = encodePackedDocumentLengths(values), requests = [];
  const file = 'document-lengths.packed';
  const store = {
    sizes: { [file]: wire.length },
    async read(name, offset, length) {
      assert.equal(name, file);
      requests.push([offset, length]);
      return Buffer.from(wire.subarray(offset, offset + length));
    },
  };
  const owner = await openPackedDocumentLengthOwner({
    store, pin: { bytes: wire.length }, documents: values.length, cache: new PageCache(0),
    denseLengths: { enabled: true, preparation: { maximumLength: null },
      readEncodedLength() { throw new Error('Overflow sentinel must use full-width storage'); } },
  });
  for (const number of [2039, 2040, 2038]) {
    const page = await owner.readPage(number);
    assert.equal(page.firstOrdinal, number * 512);
    for (let row = page.firstOrdinal; row < Math.min(values.length, page.firstOrdinal + 512); row++)
      assert.equal(owner.readFullLength(page.lengths, row), values[row]);
  }
  assert(requests.some(([offset]) => offset === 8192), 'second directory page was required');
  assert.equal(owner.snapshot().directDense, false);
  assert.equal(owner.snapshot().extraDensePlaneBytes, 0);
  owner.close();
});

test('a host with another byte order decodes heads and lengths without the accelerator', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'fulltext-order-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // The byte order is probed when the modules load, so each case has its own thread.
  const run = bigEndian => new Promise((resolve, reject) => new Worker(`(async () => {
    const { workerData, parentPort } = require('node:worker_threads');
    if (workerData.bigEndian) Uint16Array.of = value => new Uint16Array([value << 8]);
    let accelerators = 0;
    const { Instance } = WebAssembly;
    WebAssembly.Instance = function (...args) { accelerators++; return new Instance(...args); };
    const { buildFullTextIndex, FullTextReader } = await import(workerData.url), files = new Map();
    const store = {
      read: async (generation, stream, offset, length) => files.get(stream).subarray(offset, offset + length),
      write: async (generation, stream, offset, bytes) => { files.set(stream, Buffer.concat([files.get(stream) ?? Buffer.alloc(0), bytes])); },
    };
    const rows = Array.from({ length: 40000 }, (_, i) => ({ id: 'row-' + i,
      fields: ['alpha '.repeat(1 + i % 5) + (i % 3 ? 'beta' : 'gamma'), 'delta '.repeat(i % 7) + 'word' + i % 50] }));
    async function* input() { yield* rows; }
    const getId = row => row.id, getFields = row => row.fields, found = [];
    const manifest = await buildFullTextIndex(input(), { generation: 'g', scratchDirectory: workerData.directory, compressPositions: true, getId, getFields }, store);
    const reader = await FullTextReader.open(manifest, store, { pageCacheBytes: 4194304 });
    const opening = accelerators;
    for (const text of ['alpha beta', 'gamma word7', 'delta', 'beta word49']) for (const mode of ['or', 'and', 'phrase']) {
      const { results } = await reader.search({ text, mode, limit: 20, getId, getFields,
        fetchSources: async ids => ids.map(id => rows[+id.slice(4)]) });
      found.push(results.map(({ object, score }) => [object.id, score]));
    }
    parentPort.postMessage({ opening, searching: accelerators - opening, found });
  })()`, { eval: true, workerData: { bigEndian, directory,
    url: new URL('../dist/fulltext.js', import.meta.url).href } }).once('message', resolve).once('error', reject));
  const [native, portable] = await Promise.all([run(false), run(true)]);
  assert(native.opening > 0 && native.searching > 0);
  assert.deepEqual([portable.opening, portable.searching], [0, 0]);
  assert(native.found.some(results => results.length === 20));
  assert.deepEqual(portable.found, native.found);
});
