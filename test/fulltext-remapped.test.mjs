import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader } from '../dist/fulltext.js';
import { buildIndex } from '../src/fulltext/runtime/index.mjs';
import { writePagedIndex, pagedFiles } from './helpers/fulltext-fixtures.mjs';
import { repackHybrid } from '../src/fulltext/runtime/repack-hybrid.mjs';
import { BASE_GROUP_FILES } from '../src/fulltext/runtime/repack-document-groups.mjs';
import { writeRemappedDocuments } from '../src/fulltext/runtime/remapped-document-build.mjs';
import { ReorderingBudget } from '../src/fulltext/runtime/reordering-build-budget.mjs';
import { REMAPPED_DOCUMENT_FILES } from '../src/fulltext/runtime/compact-original-identities.mjs';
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
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'public-remapped-'));
  try {
    const original = Array.from({ length: 600 }, (_, row) => ({
      key: 'row-' + String(row).padStart(4, '0'),
      lines: [row % 3 ? 'alpha beta' : 'beta', row % 5 ? 'alpha beta gamma' : 'beta gamma alpha'],
      payload: { row },
    }));
    [original[0].key, original[1].key, original[2].key, original[3].key, original[4].key] =
      ['missing', 'stale', '\ud800', '', '"\\\n🙂'];
    const count = original.length, newToOld = new Uint32Array(count), oldToNew = new Uint32Array(count);
    for (let row = 0; row < count; row++) newToOld[row] = oldToNew[row] = count - row - 1;
    const indexRows = Array.from(newToOld, old => ({ id: original[old].key,
      title: original[old].lines[0], body: original[old].lines[1] }));
    const index = buildIndex(indexRows, { positions: true, chunkRows: 128 });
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
    return { original, current, manifest: envelope(layout), files,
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
