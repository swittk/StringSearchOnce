import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { buildPagedSpillIndexAsync } from '../src/fulltext/runtime/paged-spill.mjs';
import { pagedFiles } from '../src/fulltext/runtime/paged-build.mjs';
import { repackHybrid } from '../src/fulltext/runtime/repack-hybrid.mjs';
import { scoreDictionaryWorkspace } from '../src/fulltext/runtime/score-dictionary-build.mjs';
import { BASE_GROUP_FILES, GROUP_INDEX_FILES, DOCUMENT_LENGTH_FILE,
  prepareDocumentRepack, repackDocumentGroups } from '../src/fulltext/runtime/repack-document-groups.mjs';
import { buildIndex, TextReader } from '../src/fulltext/runtime/index.mjs';
import { memoryStore, deferred } from './helpers/fulltext-fixtures.mjs';
import { repackBoundedPositions } from '../src/fulltext/runtime/repack-bounded-positions.mjs';
import { repackPositionPages, positionPageLayout } from '../src/fulltext/runtime/repack-position-pages.mjs';
import { DocumentGroupTextReader } from '../src/fulltext/runtime/document-groups-reader.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import { decodeSingleton } from '../src/fulltext/runtime/hybrid-codec.mjs';
import { decodeBoundedPositions } from '../src/fulltext/runtime/bounded-position-reader.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const pin = bytes => ({ bytes: bytes.length, sha256: hash(bytes) });
const json = value => Buffer.from(JSON.stringify(value) + '\n');
const stats = () => ({ readCalls: 0, bytes: 0, metadataPages: 0, cacheHits: 0 });
const getId = row => row.key, getFields = row => row.lines;
const scratchDirectory = mkdtempSync(join(tmpdir(), 'fulltext-bounded-positions-'));
after(() => rmSync(scratchDirectory, { recursive: true, force: true }));
const limits = { maximumDocuments: 2048, maximumInputFileBytes: 16 * 1024 * 1024,
  maximumOutputFileBytes: 16 * 1024 * 1024, maximumInputBackingBytes: 16 * 1024 * 1024,
  maximumBlockPositions: 262144, componentBytes: 64 * 1024 * 1024, cacheBytes: 1024 * 1024 };
async function* source(rows) { yield* rows; }
function converterOptions(data, overrides = {}) {
  const sourceManifestBytes = json(data.manifest.source), manifestBytes = json(data.manifest.layout);
  const parts = new Map([...data.files.keys()].map(name => [name, []]));
  const store = memoryStore(data.files);
  const options = { sourceManifestBytes, manifestBytes,
    inputPins: { sourceManifest: pin(sourceManifestBytes), manifest: pin(manifestBytes) },
    store, sink: { write(name, bytes) { parts.get(name).push(Buffer.from(bytes)); } }, limits,
    ...overrides };
  return { options, parts, store };
}
async function convert(data, overrides) {
  const c = converterOptions(data, overrides), out = await repackBoundedPositions(c.options);
  return { manifest: { generation: 'bounded-' + data.manifest.generation,
    source: data.manifest.source, layout: out.manifest },
    files: new Map([...c.parts].map(([name, chunks]) => [name, Buffer.concat(chunks)])), report: out.report };
}
async function paged(data) {
  const name = 'postings.positions', directory = 'metadata.offsets';
  const prefix = data.files.get(directory), parts = new Map([[name, []], [directory, [prefix]]]);
  const conversion = await repackPositionPages({ store: memoryStore(data.files),
    pin: data.manifest.layout.streams.positions, firstSlot: prefix.length / 16,
    maximumInputBytes: data.files.get(name).length, check() {},
    write(file, bytes) { parts.get(file).push(Buffer.from(bytes)); } });
  const files = new Map(data.files);
  for (const [file, chunks] of parts) files.set(file, Buffer.concat(chunks));
  return { manifest: { ...data.manifest, generation: 'paged-' + data.manifest.generation,
    layout: positionPageLayout(data.manifest.layout, conversion,
      { [name]: pin(files.get(name)), [directory]: pin(files.get(directory)) }) }, files };
}
function filePins(layout) {
  const g = layout.documentGroups;
  return { 'metadata.pages': layout.payload, 'metadata.offsets': layout.directory,
    'postings.heads': layout.streams.heads, 'postings.positions': layout.streams.positions,
    'scores.bin': layout.scores.file, 'document-groups.offsets': g.directory,
    'document-groups.pages': g.payload, 'identity-overflow.offsets': g.overflowDirectory,
    'identity-overflow.pages': g.overflowPayload,
    ...(layout.documentLengths ? { 'document-lengths.u16': layout.documentLengths.file } : {}) };
}
function publicStore(data, before) {
  const calls = [];
  return { calls, async read(generation, name, offset, length) {
    assert.equal(generation, data.manifest.generation);
    calls.push({ name, offset, length });
    if (before) await before(name, offset, length);
    const bytes = data.files.get(name);
    assert(bytes && offset >= 0 && offset + length <= bytes.length);
    return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
  } };
}
function query(f, calls = []) {
  return { getId, getFields, async fetchSources(ids) {
    calls.push([...ids]);
    return ids.flatMap(id => f.current.has(id) ? [f.current.get(id)] : []);
  } };
}
function compare(actual, expected, current) {
  assert.deepEqual(actual.results.map(hit => hit.object.key), expected.results.map(hit => hit.id));
  for (let i = 0; i < actual.results.length; i++) {
    assert(Object.is(actual.results[i].score, expected.results[i].score));
    assert.strictEqual(actual.results[i].object, current.get(actual.results[i].object.key));
  }
  assert(actual.complete);
}
async function within(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Finite positional operation did not settle')), 10000);
    })]);
  } finally { clearTimeout(timer); }
}
async function phase(t, label, operation) {
  const started = process.hrtime.bigint();
  try { return await operation(); }
  finally {
    t.diagnostic(label + ': ' + (Number(process.hrtime.bigint() - started) / 1e6).toFixed(3) + ' ms');
  }
}
/** This converter's input must contain the direct integer position encoding.
 * Construct it explicitly with those codecs; the public builder now writes the
 * already-bounded remapped format and is tested separately. */
async function directPositionFixture(rows, analyzer, generation) {
  const owned = mkdtempSync(join(scratchDirectory, 'direct-position-input-'));
  try {
    const nativeDirectory = join(owned, 'native');
    const nativeRows = rows.map(row => ({ id: row.key, title: row.lines[0], body: row.lines[1] }));
    const built = await buildPagedSpillIndexAsync(source(nativeRows), {
      directory: nativeDirectory, positions: true, analyzer, chunkRows: 256,
      pendingByteBudget: 65536, fanIn: 4,
    });
    const nativeFiles = new Map(pagedFiles.map(name => [name, readFileSync(join(nativeDirectory, name))]));
    const sourceManifestBytes = json(built.manifest), sourcePin = pin(sourceManifestBytes);
    const workspace = scoreDictionaryWorkspace(built.manifest.blocks);
    const hybridParts = new Map(BASE_GROUP_FILES.map(name => [name, []]));
    const hybrid = await repackHybrid({
      manifest: built.manifest, sourceManifestSha256: sourcePin.sha256, store: memoryStore(nativeFiles),
      sink: { write(name, bytes) { hybridParts.get(name).push(Buffer.from(bytes)); } },
      limits: { maximumInputGroupBytes: built.maximumInputGroupBytes,
        maximumInputRawBytes: built.maximumInputRawBytes,
        scoreDictionary: { maximumRows: built.manifest.blocks,
          maximumHashSlots: Math.max(1, workspace.slots), maximumWorkspaceBytes: 64 * 1024 * 1024,
          maximumProbe: Math.max(1, workspace.slots), maximumProbes: Number.MAX_SAFE_INTEGER,
          maximumSortComparisons: Number.MAX_SAFE_INTEGER, allowLiteralFallback: true } },
    });
    const hybridFiles = new Map([...hybridParts].map(([name, parts]) => [name, Buffer.concat(parts)]));
    const baseManifestBytes = json(hybrid.manifest), baseProofBytes = json(hybrid.report);
    const store = memoryStore(hybridFiles);
    const documentLimits = { maximumDocuments: limits.maximumDocuments,
      maximumInputFileBytes: limits.maximumInputFileBytes, maximumOutputFileBytes: limits.maximumOutputFileBytes };
    const plan = await prepareDocumentRepack({ sourceManifestBytes, baseManifestBytes, baseProofBytes,
      inputPins: { sourceManifest: sourcePin, baseManifest: pin(baseManifestBytes), baseProof: pin(baseProofBytes) },
      store, limits: documentLimits });
    assert.equal(plan.mode, 'groups');
    const parts = new Map([...GROUP_INDEX_FILES, DOCUMENT_LENGTH_FILE].map(name => [name, []]));
    const grouped = await repackDocumentGroups({ plan, store, limits: documentLimits,
      persistDocumentLengths: true,
      sink: { write(name, bytes) { parts.get(name).push(Buffer.from(bytes)); } } });
    return { manifest: { generation, source: built.manifest, layout: grouped.manifest },
      files: new Map([...parts].map(([name, chunks]) => [name, Buffer.concat(chunks)])) };
  } finally { rmSync(owned, { recursive: true, force: true }); }
}

async function buildFixture(rows, analyzer, generation, t) {
  const direct = await phase(t, generation + ' direct position fixture',
    () => directPositionFixture(rows, analyzer, generation));
  assert.equal(direct.manifest.layout.format, 'hybrid-document-groups-v1');
  assert.deepEqual(readdirSync(scratchDirectory), []);
  const bounded = await phase(t, generation + ' bounded conversion', () => convert(direct));
  const current = new Map(rows.map(row => [row.key, { ...row, marker: {} }]));
  const originals = rows.map(row => ({ id: row.key, title: row.lines[0], body: row.lines[1] }));
  const oracle = await phase(t, generation + ' exhaustive oracle build', () => new TextReader(buildIndex(originals,
    { positions: true, chunkRows: 256, analyzer })));
  after(() => oracle.clear());
  const oracleSources = async ids => ids.flatMap(id => {
    const row = current.get(id);
    return row ? [{ id, title: row.lines[0], body: row.lines[1] }] : [];
  });
  return { direct, bounded, rows, current, oracle, oracleSources };
}
let fixturePromise;
function fixture(t) {
  fixturePromise ??= (async () => {
    const rows = [];
    for (let i = 0; i < 520; i++) rows.push({ key: 'd' + String(i).padStart(4, '0'),
      lines: i < 300 ? ['', Array(128).fill('alpha').join(' ')] :
        [i % 7 ? '' : 'alpha beta', i % 3 ? 'alpha beta gamma delta' : 'alpha red beta gamma'] });
    rows.push({ key: 'split-fields', lines: ['alpha', 'beta'] });
    rows.push({ key: 'tie', lines: ['', 'unique'] });
    const result = await buildFixture(rows, createFullTextAnalyzer(), 'position-original', t);
    result.current.delete('d0001');
    result.current.set('d0302', { key: 'd0302', lines: ['', 'unrelated replacement'], marker: {} });
    return result;
  })();
  return fixturePromise;
}
let longFixturePromise;
function longFixture(t) {
  longFixturePromise ??= (async () => {
    const longKey = 'z-reference-' + 'x'.repeat(10000);
    // Keep the real u16 sentinel and referenced identity while avoiding a giant
    // word-segmentation fixture in every ordinary query. This is 70,002 bigrams.
    const rows = [{ key: longKey, lines: ['', 'o'.repeat(70003)] }];
    const result = await buildFixture(rows, createFullTextAnalyzer('character-bigram'), 'position-long-bigram', t);
    return { ...result, longKey };
  })();
  return longFixturePromise;
}

test('bounded position conversion verifies complete projections and physical pins for direct and paged inputs', async t => {
  const f = await fixture(t), data = f.bounded;
  assert.equal(data.manifest.layout.format, 'hybrid-document-groups-bounded-positions-v1');
  assert(data.report.inventory.selectedBlocks > 0); assert(data.report.inventory.legacyBlocks > 0);
  assert(data.report.inventory.fullPositionProjectionVerified);
  assert.equal(data.report.inventory.blocks, data.manifest.source.blocks);
  assert.equal(data.report.inventory.originalLogicalPositionBytes, f.direct.files.get('postings.positions').length);
  assert(data.files.get('postings.positions').length < f.direct.files.get('postings.positions').length);
  const pins = filePins(data.manifest.layout);
  let physical = 0;
  for (const [name, bytes] of data.files) {
    assert.deepEqual(pin(bytes), pins[name]); assert.deepEqual(pin(bytes), data.report.files[name]);
    physical += bytes.length;
    if (!['metadata.pages', 'metadata.offsets', 'postings.positions'].includes(name))
      assert.deepEqual(bytes, f.direct.files.get(name));
  }
  assert.equal(physical, data.report.physicalOutputBytes);
  assert.equal(data.report.sourceCacheRetainedAfterClose, 0);
  assert(data.report.workspace.reservationBytes <= limits.componentBytes);
  assert.equal(data.report.publicBuilderQualified, false);
  const compressedInput = await paged(f.direct);
  const converted = await phase(t, 'word paged-input conversion', () => convert(compressedInput));
  assert(compressedInput.manifest.layout.positionPages);
  assert.equal(converted.manifest.layout.positionPages, undefined);
  assert.deepEqual(converted.manifest.layout, data.manifest.layout);
  for (const [name, bytes] of data.files) assert.deepEqual(converted.files.get(name), bytes);
});

test('bounded position readers keep exact scores source schedules and T identity with lazy OR AND and ordered modes', async t => {
  const f = await fixture(t), store = publicStore(f.bounded);
  const reader = await FullTextReader.open(f.bounded.manifest, store, { pageCacheBytes: 1024 * 1024 });
  const control = await FullTextReader.open(f.direct.manifest, publicStore(f.direct),
    { pageCacheBytes: 1024 * 1024 });
  let boundedBlocks = 0;
  try {
    for (const request of [
      { text: 'alpha beta', mode: 'or' }, { text: 'alpha beta', mode: 'and' },
      { text: 'alpha alpha', mode: 'phrase' }, { text: 'alpha beta', mode: 'phrase' },
      { text: 'alpha beta gamma', mode: 'near', slop: 1 }, { text: 'beta gamma', mode: 'phrase' },
    ]) {
      const candidateCalls = [], controlCalls = [], before = store.calls.length;
      const expected = await f.oracle.search({ ...request, limit: 17, fetchSources: f.oracleSources });
      const actual = await reader.search({ ...query(f, candidateCalls), ...request, limit: 17 });
      const original = await control.search({ ...query(f, controlCalls), ...request, limit: 17 });
      compare(actual, expected, f.current);
      assert.deepEqual(actual.results, original.results); assert.deepEqual(candidateCalls, controlCalls);
      assert(actual.results.length > 0);
      boundedBlocks += actual.stats.boundedPositionBlocks ?? 0;
      if (request.mode === 'or' || request.mode === 'and') {
        assert.equal(store.calls.slice(before).filter(row => row.name === 'postings.positions').length, 0);
        assert.equal(actual.stats.boundedPositionLengthReads ?? 0, 0);
      }
      assert(reader.cacheUsage().bytes <= reader.cacheUsage().limit);
    }
    assert(boundedBlocks > 0);
  } finally { reader.clear(); control.clear(); }
});

test('bounded positions resolve exact sentinel and referenced-document lengths with dense and paged owners', async t => {
  const f = await longFixture(t), ordinal = f.rows.length - 1;
  assert.equal(f.bounded.files.get('document-lengths.u16').readUInt16LE(ordinal * 2), 65535);
  assert.equal(f.bounded.files.get('document-groups.offsets')[64 + Math.floor(ordinal / 512) * 32 + 15], 0);
  const noPlaneFiles = new Map(f.direct.files); noPlaneFiles.delete('document-lengths.u16');
  const noPlaneLayout = { ...f.direct.manifest.layout }; delete noPlaneLayout.documentLengths;
  const noPlane = await phase(t, 'long bigram no-plane conversion', () => convert({
    manifest: { ...f.direct.manifest, layout: noPlaneLayout }, files: noPlaneFiles,
  }, { limits: { ...limits, cacheBytes: 0 } }));
  assert.equal(noPlane.report.lengthPreparation.mode, 'paged');
  assert.equal(noPlane.manifest.layout.documentLengths, undefined);
  assert.deepEqual(noPlane.files.get('postings.positions'), f.bounded.files.get('postings.positions'));
  const compressedInput = await paged(f.direct);
  const fromPages = await phase(t, 'long bigram paged-input conversion', () => convert(compressedInput));
  assert.deepEqual(fromPages.manifest.layout, f.bounded.manifest.layout);
  for (const [name, bytes] of f.bounded.files) assert.deepEqual(fromPages.files.get(name), bytes);
  const dense = await FullTextReader.open(f.bounded.manifest, publicStore(f.bounded));
  const pagedReader = new FullTextReader(noPlane.manifest, publicStore(noPlane), { pageCacheBytes: 0 });
  const control = await FullTextReader.open(f.direct.manifest, publicStore(f.direct));
  const request = { text: 'ooo', mode: 'phrase', limit: 10 };
  try {
    const expected = await phase(t, 'long bigram exact oracle query', () =>
      f.oracle.search({ ...request, fetchSources: f.oracleSources }));
    const controlCalls = [];
    const original = await control.search({ ...query(f, controlCalls), ...request });
    compare(original, expected, f.current);
    for (const reader of [dense, pagedReader]) {
      const calls = [], actual = await reader.search({ ...query(f, calls), ...request });
      compare(actual, expected, f.current);
      assert.deepEqual(actual.results, original.results); assert.deepEqual(calls, controlCalls);
      assert.equal(actual.results.length, 1); assert.equal(actual.results[0].object.key, f.longKey);
      assert(actual.stats.boundedPositionLengthReads > 0);
      assert(actual.stats.documentReferencedLookups > 0);
      assert(actual.stats.boundedPositionMaximumLengthBackingBytes > 0);
      assert(actual.stats.boundedPositionValues >= 70002);
      assert(actual.stats.boundedPositionWorkUnits >= 70002); assert(actual.stats.boundedPositionYields > 0);
      if (reader === dense) assert(actual.stats.boundedPositionOverflowLengthReads > 0);
      else assert.equal(actual.stats.boundedPositionDenseLengthReads ?? 0, 0);
    }
  } finally { dense.clear(); pagedReader.clear(); control.clear(); }
});

test('bounded positional reads preserve held views through clear concurrent queries and adapter reentry', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred();
  let reader, blocked = false, nested;
  const store = publicStore(f.bounded, async name => {
    if (name !== 'postings.positions' || blocked) return;
    blocked = true;
    nested = await reader.search({ ...query(f), text: 'unique', mode: 'or', limit: 1 });
    entered.resolve(); await release.promise;
  });
  reader = new FullTextReader(f.bounded.manifest, store, { pageCacheBytes: 300000 });
  const firstRequest = { text: 'alpha alpha', mode: 'phrase', limit: 11 };
  const pending = reader.search({ ...query(f), ...firstRequest });
  try {
    await within(entered.promise); assert.equal(nested.results[0].object.key, 'tie');
    reader.clear();
    const secondRequest = { text: 'beta gamma', mode: 'phrase', limit: 10 };
    const second = await within(reader.search({ ...query(f), ...secondRequest }));
    compare(second, await f.oracle.search({ ...secondRequest, fetchSources: f.oracleSources }), f.current);
    reader.clear(); release.resolve();
    compare(await within(pending),
      await f.oracle.search({ ...firstRequest, fetchSources: f.oracleSources }), f.current);
  } finally { release.resolve(); await pending.catch(() => {}); reader.clear(); }
  const cache = new PageCache(16384), ready = deferred(), length = deferred(), scratch = {};
  cache.set('position', Buffer.from([39]));
  const held = cache.get('position'), before = Buffer.from(held);
  const block = decodeSingleton({ first: 0, last: 0, title: 0, body: 8192 }, scratch);
  const decoding = decodeBoundedPositions(held, block, scratch, {
    getLength() { ready.resolve(); return length.promise; },
  });
  await ready.promise; cache.clear(); cache.set('replacement', Buffer.alloc(4096, 0xa5));
  length.resolve(8192); await decoding;
  assert.deepEqual(held, before); assert.equal(block.points[8191], 8191);
  cache.clear(); assert.equal(cache.retained, 0);
});

test('bounded conversion checks component file and input authorities before writes and preserves exact failures', async t => {
  const f = await fixture(t);
  let writes = 0;
  const capped = converterOptions(f.direct, {
    limits: { ...limits, componentBytes: 1 }, sink: { write() { writes++; } },
  });
  await assert.rejects(repackBoundedPositions(capped.options), /component bound/);
  assert.equal(capped.store.reads.length, 0); assert.equal(writes, 0);
  const outputCap = converterOptions(f.direct, {
    limits: { ...limits, maximumOutputFileBytes: 0 }, sink: { write() { writes++; } },
  });
  await assert.rejects(repackBoundedPositions(outputCap.options), /output file bound/);
  assert.equal(writes, 0);
  const corruptedFiles = new Map(f.direct.files), corrupt = Buffer.from(corruptedFiles.get('postings.positions'));
  corrupt[0] ^= 1; corruptedFiles.set('postings.positions', corrupt);
  const corrupted = converterOptions({ ...f.direct, files: corruptedFiles },
    { sink: { write() { writes++; } } });
  await assert.rejects(repackBoundedPositions(corrupted.options), /input hash differs/);
  assert.equal(writes, 0);
  const failure = converterOptions(f.direct, { sink: { write() { throw undefined; } } });
  let rejected = false;
  try { await repackBoundedPositions(failure.options); }
  catch (error) { rejected = true; assert.equal(error, undefined); }
  assert(rejected);
  const controller = new AbortController(), reason = {};
  const cancelled = converterOptions(f.direct, { signal: controller.signal });
  const underlying = cancelled.options.store;
  cancelled.options.store = { sizes: underlying.sizes, async read(...args) {
    const bytes = await underlying.read(...args); controller.abort(reason); return bytes;
  } };
  await assert.rejects(repackBoundedPositions(cancelled.options), error => error === reason);
  assert([...cancelled.parts.values()].every(parts => parts.length === 0));
  const recovered = await convert(f.direct);
  assert.equal(recovered.report.sourceCacheRetainedAfterClose, 0);
  assert.deepEqual(recovered.files.get('postings.positions'), f.bounded.files.get('postings.positions'));
});

test('bounded positional tags require the explicit layout and unknown tags fail in the packaged reader', async t => {
  const f = await fixture(t), internal = new DocumentGroupTextReader(f.bounded.manifest.source,
    memoryStore(f.bounded.files), { compactManifest: f.bounded.manifest.layout, cache: new PageCache(300000) });
  let meta;
  try {
    const term = await internal.metadata.term('alpha', stats());
    meta = await internal.metadata.block(term.firstBlock, stats());
  } finally { internal.clear(); }
  assert.equal(f.bounded.files.get('postings.positions')[meta.positionOffset], 39);
  const oldLayout = { ...f.bounded, manifest: { ...f.bounded.manifest,
    layout: { ...f.bounded.manifest.layout, format: 'hybrid-document-groups-v1' } } };
  const badFiles = new Map(f.bounded.files), bad = Buffer.from(badFiles.get('postings.positions'));
  bad[meta.positionOffset] = 38; badFiles.set('postings.positions', bad);
  const badData = { files: badFiles, manifest: { ...f.bounded.manifest,
    layout: { ...f.bounded.manifest.layout, streams: { ...f.bounded.manifest.layout.streams,
      positions: pin(bad) } } } };
  for (const data of [oldLayout, badData]) {
    const reader = new FullTextReader(data.manifest, publicStore(data));
    try {
      await assert.rejects(reader.search({ ...query(f), text: 'alpha alpha', mode: 'phrase', limit: 1 }));
    } finally { reader.clear(); }
  }
});

test('bounded position transport preserves weighted MaxScore ties during concurrent ordered reads', async t => {
  // Limit one retains a thirteen-entry source shortlist before verification.
  // Sixteen early strong rows fill it before the later lexical tie winner.
  const rows = Array.from({ length: 128 }, (_, at) => ({
    key: String(2000 - at).padStart(4, '0'),
    lines: ['common', (at < 16 || at === 96 ? 'rare rare rare '
      : at === 24 || at === 48 || at === 72 ? 'rare ' + 'padding '.repeat(128) : '') +
      'common '.repeat(128)],
  }));
  const f = await buildFixture(rows, createFullTextAnalyzer(), 'bp-maxscore-integration', t);
  assert(f.bounded.report.inventory.selectedBlocks > 0);
  const reader = await FullTextReader.open(f.bounded.manifest, publicStore(f.bounded),
    { pageCacheBytes: 300000 });
  const control = await FullTextReader.open(f.direct.manifest, publicStore(f.direct),
    { pageCacheBytes: 300000 });
  const ranked = { text: 'common rare', mode: 'or', weights: [3, 1], limit: 1 };
  const ordered = { text: 'common common', mode: 'phrase', weights: [3, 1], limit: 5 };
  const rankedCalls = [], orderedCalls = [], controlRankedCalls = [], controlOrderedCalls = [];
  try {
    const outcomes = await Promise.allSettled([
      reader.search({ ...query(f, rankedCalls), ...ranked }),
      reader.search({ ...query(f, orderedCalls), ...ordered }),
    ]);
    for (const outcome of outcomes) assert.equal(outcome.status, 'fulfilled');
    const actual = outcomes[0].value, positions = outcomes[1].value;
    const original = await control.search({ ...query(f, controlRankedCalls), ...ranked });
    const originalPositions = await control.search({ ...query(f, controlOrderedCalls), ...ordered });
    compare(actual, await f.oracle.search({ ...ranked, fetchSources: f.oracleSources }), f.current);
    compare(positions, await f.oracle.search({ ...ordered, fetchSources: f.oracleSources }), f.current);
    assert.deepEqual(actual.results, original.results);
    assert.deepEqual(positions.results, originalPositions.results);
    assert.deepEqual(rankedCalls, controlRankedCalls);
    assert.deepEqual(orderedCalls, controlOrderedCalls);
    assert.equal(actual.results[0].object.key, rows[96].key);
    assert(actual.stats.maxScoreActivations > 0);
    assert(actual.stats.maxScoreNonEssentialTerms > 0);
    assert(actual.stats.maxScorePartialRejections > 0);
    assert.equal(actual.stats.boundedPositionValues ?? 0, 0);
    assert(positions.stats.boundedPositionValues > 0);
  } finally { reader.clear(); control.clear(); }
});
