import { PACKET_FORMAT } from '../src/fulltext/runtime/packet-format.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { buildFullTextIndex, FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { prepareDenseDocumentLengths } from '../src/fulltext/runtime/dense-document-lengths.mjs';
import { createDocumentLengthWriter } from '../src/fulltext/runtime/repack-document-groups.mjs';
import { encodePackedDocumentLengths, PACKED_DOCUMENT_LENGTH_FILE,
  PACKED_DOCUMENT_LENGTH_ENCODING } from '../src/fulltext/runtime/packed-document-lengths-codec.mjs';
import { BOUNDED_POSITION_FORMAT } from '../src/fulltext/runtime/bounded-position-codec.mjs';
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
