import { buildPagedSpillIndexAsync } from '../src/fulltext/runtime/paged-spill.mjs';
import { repackRemappedIndex } from '../src/fulltext/runtime/repack-remapped-index.mjs';
import { scoreDictionaryWorkspace } from '../src/fulltext/runtime/score-dictionary-build.mjs';
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { buildFullTextIndex, FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { buildIndex, TextReader } from '../src/fulltext/runtime/index.mjs';
import { writePagedIndex, pagedFiles } from './helpers/fulltext-fixtures.mjs';
import { repackHybrid } from '../src/fulltext/runtime/repack-hybrid.mjs';
import { repackDocumentGroupFiles } from './helpers/fulltext-document-output.mjs';
import { BASE_GROUP_FILES } from '../src/fulltext/runtime/repack-document-groups.mjs';
import { createDocumentGroupBytes } from '../src/fulltext/runtime/document-groups-reader.mjs';
import { RemappedDocumentBytes } from '../src/fulltext/runtime/remapped-document-storage.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import { repackPositionPages, positionPageLayout } from '../src/fulltext/runtime/repack-position-pages.mjs';
import { memoryStore, deferred } from './helpers/fulltext-fixtures.mjs';

const PAGE = 8192, POSITIONS = 'postings.positions', DIRECTORY = 'metadata.offsets';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const pin = bytes => ({ bytes: bytes.length, sha256: hash(bytes) });
const json = value => Buffer.from(JSON.stringify(value) + '\n');
const stats = () => ({ readCalls: 0, bytes: 0, metadataPages: 0, cacheHits: 0 });
const getId = row => row.key, getFields = row => row.lines;
const scratch = mkdtempSync(join(tmpdir(), 'fulltext-position-pages-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
async function* source(rows) { yield* rows; }

async function within(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), 10000);
    })]);
  } finally { clearTimeout(timer); }
}
function sink() {
  const files = new Map();
  return {
    async write(_generation, name, offset, bytes) {
      await Promise.resolve();
      let entry = files.get(name);
      if (!entry) { entry = { bytes: 0, parts: [] }; files.set(name, entry); }
      assert.equal(offset, entry.bytes);
      entry.parts.push(Buffer.from(bytes)); entry.bytes += bytes.length;
    },
    finish() { return new Map([...files].map(([name, entry]) => [name, Buffer.concat(entry.parts)])); },
  };
}
function fixtureRows() {
  const rows = [];
  for (let i = 0; i < 540; i++) {
    let seed = i + 1;
    const body = [i % 4 ? 'alpha beta' : 'alpha red beta'];
    for (let word = 0; word < 72 + i % 17; word++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      body.push('t' + ((seed >>> 16) & 511));
    }
    body.push('zeta zulu');
    rows.push({ key: String(i).padStart(4, '0'),
      lines: [i % 7 ? '' : 'alpha beta', body.join(' ')] });
  }
  rows.push({ key: 'split-fields', lines: ['alpha', 'beta'] });
  return rows;
}
// The explicit page transport uses the bounded-position profile. Build its
// unwrapped control through that same producer, independently of the default
// packet profile selected by the public builder.
async function directPositionFixture(rows) {
  const owned = mkdtempSync(join(scratch, 'position-control-'));
  try {
    async function* records() {
      for (const row of rows) yield { id: row.key, title: row.lines[0], body: row.lines[1] };
    }
    const input = join(owned, 'input'), output = join(owned, 'output');
    const built = await buildPagedSpillIndexAsync(records(), { directory: input, positions: true,
      analyzer: createFullTextAnalyzer(), chunkRows: 256, pendingByteBudget: 65536, fanIn: 4, compressPostings: false }, () => {});
    const source = built.manifest, workspace = scoreDictionaryWorkspace(source.blocks);
    const converted = await repackRemappedIndex({ source, sourceManifestSha256: hash(json(source)),
      inputDirectory: input, outputDirectory: output, workspaceDirectory: owned,
      limits: { maximumInputRawBytes: built.maximumInputRawBytes, maximumInputGroupBytes: built.maximumInputGroupBytes,
        scoreDictionary: { maximumRows: source.blocks, maximumHashSlots: Math.max(1, workspace.slots),
          maximumWorkspaceBytes: 64 * 1024 * 1024, maximumProbe: Math.max(1, workspace.slots),
          maximumProbes: Number.MAX_SAFE_INTEGER, maximumSortComparisons: Number.MAX_SAFE_INTEGER,
          allowLiteralFallback: true } },
      persistDocumentLengths: true, compressPositions: false, check() {},
    });
    const files = new Map(converted.names.map(name => [name, readFileSync(join(output, name))]));
    return { manifest: { generation: 'position-direct', source, layout: converted.manifest }, files };
  } finally { rmSync(owned, { recursive: true, force: true }); }
}

let fixturePromise;
function fixture() {
  fixturePromise ??= (async () => {
    const rows = fixtureRows(), arms = {};
    arms.direct = await directPositionFixture(rows);
    for (const compressPositions of [true]) {
      const output = sink(), generation = compressPositions ? 'position-pages' : 'position-direct';
      const manifest = await buildFullTextIndex(source(rows), {
        generation, scratchDirectory: scratch, getId, getFields, analyzer: createFullTextAnalyzer(),
        runBytes: 65536, mergeFanIn: 4, persistDocumentLengths: true, compressPositions,
      }, output);
      arms[compressPositions ? 'compressed' : 'direct'] = { manifest, files: output.finish() };
      assert.deepEqual(readdirSync(scratch), []);
    }
    const current = new Map(rows.map(row => [row.key, { ...row, marker: {} }]));
    current.delete('0000');
    current.set('0001', { key: '0001', lines: ['unrelated', 'current text'], marker: {} });
    const query = { getId, getFields,
      fetchSources: async ids => ids.flatMap(id => current.has(id) ? [current.get(id)] : []) };
    const originals = rows.map(row => ({ id: row.key, title: row.lines[0], body: row.lines[1] }));
    const oracle = new TextReader(buildIndex(originals, { positions: true, chunkRows: 256,
      analyzer: createFullTextAnalyzer() }));
    const oracleSources = async ids => ids.flatMap(id => {
      const row = current.get(id);
      return row ? [{ id, title: row.lines[0], body: row.lines[1] }] : [];
    });
    after(() => oracle.clear());
    return { ...arms, rows, current, query, oracle, oracleSources };
  })();
  return fixturePromise;
}
function publicStore(data, before) {
  const calls = [];
  return {
    calls,
    async read(generation, name, offset, length) {
      assert.equal(generation, data.manifest.generation);
      calls.push({ name, offset, length });
      if (before) await before(name, offset, length);
      const bytes = data.files.get(name);
      assert(bytes && offset >= 0 && offset + length <= bytes.length);
      return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
    },
  };
}
function physicalPins(layout) {
  const pins = { 'metadata.pages': layout.payload, [DIRECTORY]: layout.directory,
    'postings.heads': layout.streams.heads, [POSITIONS]: layout.streams.positions, 'scores.bin': layout.scores.file };
  if (layout.remappedDocuments) {
    const documents = layout.remappedDocuments;
    pins['document-identities.offsets'] = documents.directory;
    pins['document-identities.pages'] = documents.payload;
    pins['document-permutation.bin'] = documents.permutation;
    pins['document-lengths.packed'] = documents.lengths.file;
  } else if (layout.documentGroups) {
    const groups = layout.documentGroups;
    pins['document-groups.offsets'] = groups.directory; pins['document-groups.pages'] = groups.payload;
    pins['identity-overflow.offsets'] = groups.overflowDirectory; pins['identity-overflow.pages'] = groups.overflowPayload;
  }
  if (layout.documentLengths) pins['document-lengths.u16'] = layout.documentLengths.file;
  return pins;
}
function compare(actual, expected, current) {
  assert.deepEqual(actual.results.map(hit => hit.object.key), expected.results.map(hit => hit.id));
  for (let i = 0; i < actual.results.length; i++) {
    assert(Object.is(actual.results[i].score, expected.results[i].score));
    assert.strictEqual(actual.results[i].object, current.get(actual.results[i].object.key));
  }
  assert.equal(actual.complete, true);
}
function decodedPages(data) {
  const layout = data.manifest.layout, profile = layout.positionPages;
  const directory = data.files.get(DIRECTORY), payload = data.files.get(POSITIONS), pages = [];
  let physicalAt = 0;
  for (let number = 0; number < profile.pageCount; number++) {
    const at = (profile.firstSlot + number) * 16;
    const offset = Number(directory.readBigUInt64LE(at)), length = directory.readUInt32LE(at + 8);
    const word = directory.readUInt32LE(at + 12), rawLength = word & 0x7fffffff;
    assert.equal(offset, physicalAt);
    const stored = payload.subarray(offset, offset + length);
    const decoded = word >>> 31 ? inflateRawSync(stored, { maxOutputLength: rawLength }) : stored;
    assert.equal(decoded.length, Math.min(PAGE, profile.logical.bytes - number * PAGE));
    assert.equal(decoded.length, rawLength);
    pages.push(decoded); physicalAt += length;
  }
  assert.equal(physicalAt, payload.length);
  assert.equal(directory.length, (profile.firstSlot + profile.pageCount) * 16);
  const bytes = Buffer.concat(pages);
  assert.deepEqual(pin(bytes), profile.logical);
  return bytes;
}
async function transform(data, raw = data.files.get(POSITIONS)) {
  const inputFiles = new Map(data.files); inputFiles.set(POSITIONS, raw);
  const inputLayout = { ...data.manifest.layout,
    streams: { ...data.manifest.layout.streams, positions: pin(raw) } };
  const prefix = inputFiles.get(DIRECTORY), parts = new Map([[POSITIONS, []], [DIRECTORY, [prefix]]]);
  const conversion = await repackPositionPages({
    store: memoryStore(inputFiles), pin: inputLayout.streams.positions, firstSlot: prefix.length / 16,
    maximumInputBytes: raw.length, check() {},
    write(name, bytes) { parts.get(name).push(Buffer.from(bytes)); },
  });
  const files = new Map(inputFiles);
  for (const [name, chunks] of parts) files.set(name, Buffer.concat(chunks));
  const pins = { [POSITIONS]: pin(files.get(POSITIONS)), [DIRECTORY]: pin(files.get(DIRECTORY)) };
  const layout = positionPageLayout(inputLayout, conversion, pins);
  return { manifest: { ...data.manifest, layout }, files, conversion, raw };
}
function mixedWire() {
  const bytes = Buffer.alloc(PAGE * 2 + 137, 0x31);
  let seed = 0x12345678;
  for (let i = PAGE; i < PAGE * 2; i++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    bytes[i] = seed >>> 24;
  }
  return bytes;
}
function context(data, budget = 300000, before) {
  const underlying = memoryStore(data.files), store = { sizes: underlying.sizes, reads: underlying.reads,
    async read(name, offset, length) {
      if (before) {
        const replacement = await before(name, offset, length);
        if (replacement !== undefined) return replacement;
      }
      return underlying.read(name, offset, length);
    } };
  const cache = new PageCache(budget);
  const bytes = data.manifest.layout.remappedDocuments
    ? new RemappedDocumentBytes(store, data.manifest.layout, cache)
    : createDocumentGroupBytes(store, data.manifest.layout, cache);
  return { store, cache, bytes };
}
function clear(c) {
  c.bytes.clear();
  assert.equal(c.cache.retained, 0); assert.equal(c.cache.reservedBytes, 0);
  assert.equal(c.bytes.metadataInflater.snapshot().activeLeases, 0);
}

test('position-page builder and shared converter preserve the full logical stream and all physical pins', async () => {
  const f = await fixture(), direct = f.direct, compressed = f.compressed;
  const profile = compressed.manifest.layout.positionPages;
  assert(profile.pageCount >= 3);
  assert(compressed.files.get(POSITIONS).length < profile.logical.bytes);
  assert.deepEqual(decodedPages(compressed), direct.files.get(POSITIONS));
  assert.deepEqual([...compressed.files.keys()].sort(), [...direct.files.keys()].sort());
  const pins = physicalPins(compressed.manifest.layout);
  let completePhysicalBytes = 0;
  for (const [name, bytes] of compressed.files) {
    assert.deepEqual(pin(bytes), pins[name]); completePhysicalBytes += bytes.length;
    if (name !== POSITIONS && name !== DIRECTORY) assert.deepEqual(bytes, direct.files.get(name));
  }
  assert.equal(profile.firstSlot * 16, direct.files.get(DIRECTORY).length);
  assert.deepEqual(compressed.files.get(DIRECTORY).subarray(0, profile.firstSlot * 16), direct.files.get(DIRECTORY));
  const converted = await transform(direct);
  assert.deepEqual(converted.manifest.layout, compressed.manifest.layout);
  for (const name of [POSITIONS, DIRECTORY]) assert.deepEqual(converted.files.get(name), compressed.files.get(name));
  const physicalPinTotal = Object.values(pins).reduce((sum, file) => sum + file.bytes, 0);
  assert.equal(completePhysicalBytes, physicalPinTotal);
  assert.equal(converted.conversion.inventory.verifiedBytes, direct.files.get(POSITIONS).length);
  assert.equal(converted.conversion.inventory.directoryBytes, profile.pageCount * 16);
});

test('compressed positions preserve exact OR, AND, phrase, near and current-source object results', async () => {
  const f = await fixture(), store = publicStore(f.compressed);
  const reader = new FullTextReader(f.compressed.manifest, store);
  try {
    assert.equal(store.calls.length, 0);
    for (const request of [
      { text: 'alpha beta', mode: 'or' }, { text: 'zeta zulu', mode: 'and' },
      { text: 'alpha beta', mode: 'phrase' }, { text: 'zeta zulu', mode: 'phrase' },
      { text: 'alpha beta zeta zulu', mode: 'near', slop: 100 },
    ]) {
      const before = store.calls.length;
      const expected = await f.oracle.search({ ...request, limit: 19, fetchSources: f.oracleSources });
      const actual = await reader.search({ ...f.query, ...request, limit: 19 });
      compare(actual, expected, f.current);
      assert(actual.results.length > 0);
      if (request.mode === 'or' || request.mode === 'and') {
        assert.equal(store.calls.slice(before).filter(call => call.name === POSITIONS).length, 0);
        assert.equal(actual.stats.positionPageReads ?? 0, 0);
      }
      assert(reader.cacheUsage().bytes <= reader.cacheUsage().limit);
    }
    assert(store.calls.some(call => call.name === POSITIONS));
  } finally { reader.clear(); }
});

test('mixed raw/compressed pages retain exact owned views across decline, clear, reuse and concurrent ranges', async () => {
  const f = await fixture(), data = await transform(f.direct, mixedWire());
  assert.equal(data.conversion.inventory.compressedPages, 2);
  assert.equal(data.conversion.inventory.rawPages, 1);
  assert.deepEqual(decodedPages(data), data.raw);
  for (const budget of [0, 128, 300000]) {
    const c = context(data, budget), reads = stats();
    try {
      const held = await c.bytes.page(POSITIONS, 0, reads), expected = Buffer.from(held);
      const crossing = await c.bytes.range(POSITIONS, PAGE - 17, 59, reads);
      assert.deepEqual(crossing, data.raw.subarray(PAGE - 17, PAGE + 42));
      c.bytes.clear();
      const [tail, middle] = await Promise.all([
        c.bytes.page(POSITIONS, 2, reads), c.bytes.page(POSITIONS, 1, reads),
      ]);
      assert.deepEqual(tail, data.raw.subarray(PAGE * 2));
      assert.deepEqual(middle, data.raw.subarray(PAGE, PAGE * 2));
      assert.deepEqual(held, expected);
      const positionReads = c.store.reads.filter(name => name === POSITIONS).length;
      assert.equal(reads.positionPageReads, positionReads);
      assert.equal(reads.metadataPages, c.store.reads.length - positionReads);
      assert(c.cache.retained <= budget);
    } finally { clear(c); }
  }
  const entered = deferred(), release = deferred(); let waiting = false;
  const c = context(data, 300000, async name => {
    if (name === POSITIONS && !waiting) { waiting = true; entered.resolve(); await release.promise; }
  });
  const pending = c.bytes.page(POSITIONS, 0, stats());
  try {
    await within(entered.promise, 'position payload did not wait');
    c.bytes.clear();
    const peer = await c.bytes.page(POSITIONS, 2, stats()), expected = Buffer.from(peer);
    release.resolve();
    const held = await within(pending, 'stale position payload did not finish');
    assert.deepEqual(held, data.raw.subarray(0, PAGE));
    await c.bytes.page(POSITIONS, 1, stats());
    assert.deepEqual(peer, expected);
    assert(c.bytes.metadataInflater.snapshot().staleFallbacks > 0);
  } finally { release.resolve(); await pending.catch(() => {}); clear(c); }
});

test('position directory boundaries remain exact when the next slot needs another physical page', async () => {
  const f = await fixture(), raw = Buffer.alloc(PAGE * 514 + 137, 0x57);
  const data = await transform(f.direct, raw), profile = data.manifest.layout.positionPages;
  const number = 511 - profile.firstSlot % 512, directories = [];
  const c = context(data, 0, (name, offset) => {
    if (name === DIRECTORY) directories.push(offset);
  });
  try {
    const held = await c.bytes.page(POSITIONS, number, stats()), expected = Buffer.from(held);
    const directoryPage = Math.floor((profile.firstSlot + number) * 16 / PAGE);
    assert(directories.includes(directoryPage * PAGE));
    assert(directories.includes((directoryPage + 1) * PAGE));
    c.bytes.clear();
    assert.deepEqual(await c.bytes.page(POSITIONS, number + 1, stats()), raw.subarray(0, PAGE));
    assert.deepEqual(held, expected);
  } finally { clear(c); }
});

test('position manifests and directory slots enforce logical, complete-directory and physical extents', async () => {
  const f = await fixture(), good = await transform(f.direct, mixedWire());
  const layout = good.manifest.layout, profile = layout.positionPages;
  for (const patch of [
    { encoding: 'unknown' }, { pageBytes: 4096 }, { pageCount: profile.pageCount + 1 },
    { logical: { ...profile.logical, bytes: profile.logical.bytes + PAGE } },
    { logical: { ...profile.logical, sha256: 'bad-pin' } },
    { firstSlot: profile.firstSlot - 1 }, { firstSlot: profile.firstSlot + 1 },
  ]) {
    const data = { ...good, manifest: { ...good.manifest,
      layout: { ...layout, positionPages: { ...profile, ...patch } } } };
    assert.throws(() => context(data), /position/i);
  }
  for (const delta of [-16, 16]) {
    const files = new Map(good.files), old = files.get(DIRECTORY);
    const changed = delta < 0 ? old.subarray(0, old.length + delta) : Buffer.concat([old, Buffer.alloc(delta)]);
    files.set(DIRECTORY, changed);
    const data = { ...good, files, manifest: { ...good.manifest, layout: { ...layout, directory: pin(changed) } } };
    assert.throws(() => context(data), /position/i);
  }
  const slotAt = profile.firstSlot * 16, last = slotAt + (profile.pageCount - 1) * 16;
  for (const [number, edit] of [
    [0, dir => dir.writeUInt32LE((0x80000000 | (PAGE - 1)) >>> 0, slotAt + 12)],
    [2, dir => dir.writeUInt32LE((0x80000000 | 138) >>> 0, last + 12)],
    [0, dir => dir.writeBigUInt64LE(1n, slotAt)],
    [0, dir => dir.writeBigUInt64LE(dir.readBigUInt64LE(slotAt + 16) + 1n, slotAt + 16)],
    [2, dir => dir.writeUInt32LE(dir.readUInt32LE(last + 8) - 1, last + 8)],
  ]) {
    const files = new Map(good.files), changed = Buffer.from(files.get(DIRECTORY)); edit(changed); files.set(DIRECTORY, changed);
    const data = { ...good, files, manifest: { ...good.manifest, layout: { ...layout, directory: pin(changed) } } };
    const c = context(data, 0);
    try { await assert.rejects(c.bytes.page(POSITIONS, number, stats()), /position|compact page/i); }
    finally { clear(c); }
  }
  for (const target of [DIRECTORY, POSITIONS]) {
    const c = context(good, 0, (name, offset, length) => {
      if (name !== target) return;
      const raw = good.files.get(name).subarray(offset, offset + length);
      return target === DIRECTORY ? raw.subarray(0, slotAt % PAGE + 15) : raw.subarray(0, raw.length - 1);
    });
    try { await assert.rejects(c.bytes.page(POSITIONS, 0, stats()), /truncated|incomplete/i); }
    finally { clear(c); }
  }
});

test('shared position encoder checks input integrity and cancellation before emitting a pending page', async () => {
  const raw = mixedWire(), files = new Map([[POSITIONS, raw]]), expected = pin(raw);
  const args = { pin: expected, firstSlot: 0, maximumInputBytes: raw.length, check() {}, write() {} };
  await assert.rejects(repackPositionPages({ ...args, store: memoryStore(files),
    pin: { ...expected, sha256: '0'.repeat(64) } }), /logical hash/);
  await assert.rejects(repackPositionPages({ ...args, store: { sizes: { [POSITIONS]: raw.length },
    async read(_name, offset, length) { return raw.subarray(offset, offset + length - 1); } } }), /incomplete/i);
  const entered = deferred(), release = deferred(), controller = new AbortController(), reason = new Error('position build canceled');
  let writes = 0;
  const pending = repackPositionPages({ ...args, check: () => controller.signal.throwIfAborted(),
    write() { writes++; }, store: { sizes: { [POSITIONS]: raw.length },
      async read(_name, offset, length) { entered.resolve(); await release.promise; return raw.subarray(offset, offset + length); } } });
  await within(entered.promise, 'position encoder did not reach input');
  controller.abort(reason); release.resolve();
  await assert.rejects(pending, error => error === reason); assert.equal(writes, 0);
  const rejected = new Error('position sink rejected');
  await assert.rejects(repackPositionPages({ ...args, store: memoryStore(files), write() { throw rejected; } }),
    error => error === rejected);
});

test('a canceled positional read and clear leave concurrent public queries exact', async () => {
  const f = await fixture(), entered = deferred(), release = deferred();
  let waiting = false, sourceCalls = 0;
  const store = publicStore(f.compressed, async name => {
    if (name === POSITIONS && !waiting) { waiting = true; entered.resolve(); await release.promise; }
  });
  const reader = new FullTextReader(f.compressed.manifest, store), controller = new AbortController();
  const reason = new Error('position query canceled');
  const pending = reader.search({ ...f.query, text: 'alpha beta', mode: 'phrase', signal: controller.signal,
    fetchSources: async ids => { sourceCalls++; return f.query.fetchSources(ids); } });
  try {
    await within(entered.promise, 'query did not wait for positions');
    reader.clear(); controller.abort(reason);
    const peerRequest = { text: 'zeta zulu', mode: 'near', slop: 1, limit: 11 };
    const peer = await reader.search({ ...f.query, ...peerRequest });
    const expected = await f.oracle.search({ ...peerRequest, fetchSources: f.oracleSources });
    compare(peer, expected, f.current);
    release.resolve();
    await assert.rejects(pending, error => error === reason); assert.equal(sourceCalls, 0);
    reader.clear();
    const requests = [{ text: 'alpha beta', mode: 'phrase', limit: 13 },
      { text: 'alpha beta zeta zulu', mode: 'near', slop: 100, limit: 13 }];
    const results = await Promise.all(requests.map(request => reader.search({ ...f.query, ...request })));
    for (let i = 0; i < requests.length; i++)
      compare(results[i], await f.oracle.search({ ...requests[i], fetchSources: f.oracleSources }), f.current);
  } finally { release.resolve(); await pending.catch(() => {}); reader.clear(); }
  assert.equal(reader.cacheUsage().bytes, 0);
});

test('empty generations and persisted full projections use the same optional transport', async () => {
  const output = sink();
  const empty = await buildFullTextIndex(source([]), {
    generation: 'empty-position-pages', scratchDirectory: scratch, getId, getFields, compressPositions: true,
  }, output);
  const emptyData = { manifest: empty, files: output.finish() };
  assert.equal(empty.layout.positionPages.pageCount, 0);
  assert.equal(emptyData.files.get(POSITIONS).length, 0);
  assert.deepEqual(decodedPages(emptyData), Buffer.alloc(0));
  const reader = new FullTextReader(empty, publicStore(emptyData));
  try {
    assert.equal((await reader.search({ text: 'alpha', getId, getFields, fetchSources: async () => [] })).results.length, 0);
  } finally { reader.clear(); }

  const rows = [{ id: 'a', title: 'alpha beta', body: 'zeta zulu' },
    { id: 'b', title: 'alpha red beta', body: 'zeta zulu' }];
  const index = buildIndex(rows, { positions: true, chunkRows: 2, analyzer: createFullTextAnalyzer() });
  const paged = join(scratch, 'projection-input');
  const sourceManifest = writePagedIndex(index, number => index.pages[number], paged);
  const originals = new Map(pagedFiles.map(name => [name, readFileSync(join(paged, name))]));
  const parts = new Map(BASE_GROUP_FILES.map(name => [name, []]));
  const sourceManifestBytes = json(sourceManifest);
  const base = await repackHybrid({ manifest: sourceManifest, store: memoryStore(originals),
    sourceManifestSha256: hash(sourceManifestBytes), sink: { write(name, bytes) { parts.get(name).push(Buffer.from(bytes)); } },
    limits: { maximumInputGroupBytes: 65536, maximumInputRawBytes: 65536,
      scoreDictionary: { maximumRows: 16384, maximumHashSlots: 32768, maximumWorkspaceBytes: 2097152,
        maximumProbe: 4096, maximumProbes: 2097152, maximumSortComparisons: 2097152 } } });
  const baseFiles = new Map([...parts].map(([name, chunks]) => [name, Buffer.concat(chunks)]));
  const hybrid = await transform({ manifest: { generation: 'hybrid-position-pages',
    source: sourceManifest, layout: base.manifest }, files: baseFiles });
  const hybridStore = publicStore(hybrid), hybridReader = new FullTextReader(hybrid.manifest, hybridStore);
  const current = new Map(rows.map(row => [row.id, row]));
  try {
    for (const request of [{ text: 'alpha beta', mode: 'or' },
      { text: 'alpha beta', mode: 'phrase' }, { text: 'alpha beta', mode: 'near', slop: 1 }]) {
      const before = hybridStore.calls.length;
      const result = await hybridReader.search({ ...request, getId: row => row.id,
        getFields: row => [row.title, row.body], fetchSources: async ids => ids.map(id => current.get(id)) });
      assert.deepEqual(result.results.map(hit => hit.object.id).sort(), request.mode === 'phrase' ? ['a'] : ['a', 'b']);
      for (const hit of result.results) assert.strictEqual(hit.object, current.get(hit.object.id));
      if (request.mode === 'or') assert.equal(hybridStore.calls.slice(before).filter(call => call.name === POSITIONS).length, 0);
    }
  } finally { hybridReader.clear(); }
  assert.deepEqual(decodedPages(hybrid), baseFiles.get(POSITIONS));
  const baseManifestBytes = json(base.manifest), baseProofBytes = json(base.report);
  const directory = join(scratch, 'projection-output');
  const result = await repackDocumentGroupFiles({
    directory, sourceManifestBytes, baseManifestBytes, baseProofBytes, store: memoryStore(baseFiles), compressPositions: true,
    inputPins: { sourceManifest: pin(sourceManifestBytes), baseManifest: pin(baseManifestBytes), baseProof: pin(baseProofBytes) },
    limits: { maximumDocuments: 8192, maximumInputFileBytes: 2097152, maximumOutputFileBytes: 2097152 },
  });
  const proof = result.report.persistedProjection.positionProjection;
  assert.equal(proof.sha256, base.manifest.streams.positions.sha256);
  assert.equal(proof.pages, result.manifest.positionPages.pageCount);
  assert.equal(proof.logicalBytes, baseFiles.get(POSITIONS).length);
  let physicalBytes = 0;
  for (const [name, expected] of Object.entries(result.report.files)) {
    const actual = readFileSync(join(directory, name));
    assert.deepEqual(pin(actual), expected); physicalBytes += actual.length;
  }
  assert.equal(result.report.physicalOutputBytes, physicalBytes);
  assert.equal(result.report.persistedProjection.cacheRetainedAfterClear, 0);
});
