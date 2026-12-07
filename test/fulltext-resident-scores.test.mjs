import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIndex } from '../src/fulltext/runtime/index.mjs';
import { writePagedIndex, pagedFiles } from './helpers/fulltext-fixtures.mjs';
import { hybridFiles } from './helpers/fulltext-fixtures.mjs';
import { repackHybrid } from '../src/fulltext/runtime/repack-hybrid.mjs';
import { HybridTextReader, prepareHybridDocumentLengths } from '../src/fulltext/runtime/hybrid-reader.mjs';
import { ResidentHybridTextReader } from '../src/fulltext/runtime/resident-hybrid-reader.mjs';
import { buildScoreDictionary } from '../src/fulltext/runtime/score-dictionary-build.mjs';
import { encodeHybridGroup, HYBRID_FORMAT } from '../src/fulltext/runtime/hybrid-descriptors.mjs';
import { SCORE_FILE } from '../src/fulltext/runtime/score-dictionary.mjs';
import { HybridBytes } from '../src/fulltext/runtime/hybrid-storage.mjs';
import { CompactBytes } from '../src/fulltext/runtime/compact-storage.mjs';
import { ResidentHybridBytes, RESIDENT_SCORE_BOOKKEEPING_BYTES } from '../src/fulltext/runtime/resident-score-dictionary.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import { memoryStore, deferred, within } from './helpers/fulltext-fixtures.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const stats = () => ({ readCalls: 0, bytes: 0, metadataPages: 0, cacheHits: 0 });
const checks = { bitPatterns: 0, loadedPages: 0, directFrames: 0, noFitBudgets: 0, literalFallbacks: 0,
  reentrantPeers: 0, clearWindows: 0, retiredCharges: 0, exactFailures: 0,
  digestFailures: 0, heldFrames: 0, sharedCacheOwners: 0, readerComparisons: 0, sourceTraces: 0, ownerCloses: 0 };
const limits = { scoreDictionary: { maximumRows: 4096, maximumHashSlots: 8192,
  maximumWorkspaceBytes: 1024 * 1024, maximumProbe: 4096,
  maximumProbes: 1024 * 1024, maximumSortComparisons: 1024 * 1024 } };

async function fixture(entries = 1033, blocks = 2048) {
  const values = Buffer.alloc(entries * 8), source = Buffer.alloc(blocks * 48);
  for (let i = 0; i < entries; i++) {
    values.writeUInt32LE(i + 1, i * 8); values.writeUInt32LE(0x3ff00000, i * 8 + 4);
  }
  const patterns = [[0, 0], [0, 0x80000000], [1, 0x7ff80000], [2, 0x7ff80000],
    [1, 0xfff80000], [0, 0x3ff00000], [0, 0xbff00000], [0, 0x7ff00000],
    [0, 0xfff00000], [0xffffffff, 0xffffffff], [0x89abcdef, 0x01234567]];
  for (let i = 0; i < Math.min(entries, patterns.length); i++) {
    values.writeUInt32LE(patterns[i][0], i * 8); values.writeUInt32LE(patterns[i][1], i * 8 + 4);
  }
  for (let row = 0; row < blocks; row++)
    values.copy(source, row * 48 + 40, (row % entries) * 8, (row % entries + 1) * 8);
  const table = await buildScoreDictionary({
    store: memoryStore(new Map([['blocks.bin', source]])), blocks, limits,
  });
  try {
    const scoreChunks = [];
    const scores = table.write((name, bytes) => { assert.equal(name, SCORE_FILE); scoreChunks.push(Buffer.from(bytes)); });
    const dictionary = Buffer.concat(scoreChunks);
    scores.file = { bytes: dictionary.length, sha256: hash(dictionary) };
    const chunks = [], directory = Buffer.alloc(Math.ceil(blocks / 128) * 16);
    let offset = 0;
    for (let first = 0; first < blocks; first += 128) {
      const count = Math.min(128, blocks - first), records = [], ids = table.enabled ? new Uint32Array(count) : undefined;
      for (let row = 0; row < count; row++) {
        const ordinal = first + row, bits = source.subarray(ordinal * 48 + 40, ordinal * 48 + 48);
        records.push({ first: ordinal, last: ordinal, headBytes: 0, positionBytes: 0,
          title: 1, body: 0, scoreBits: bits });
        if (ids) ids[row] = table.idFor(bits);
      }
      const encoded = Buffer.from(encodeHybridGroup(records, first, 0, 0, Buffer.alloc(8192), ids));
      chunks.push(encoded);
      const slot = first / 128 * 16;
      directory.writeBigUInt64LE(BigInt(offset), slot);
      directory.writeUInt32LE(encoded.length, slot + 8); directory.writeUInt32LE(encoded.length, slot + 12);
      offset += encoded.length;
    }
    const payload = Buffer.concat(chunks), pages = Math.ceil(blocks / 128);
    const metadata = [{ name: 'blocks.bin', firstSlot: 0, pageCount: pages }];
    for (const name of ['lexicon.bin', 'terms.bin', 'documents.bin', 'identities.bin'])
      metadata.push({ name, firstSlot: pages, pageCount: 0 });
    return { source, files: new Map([['metadata.pages', payload], ['metadata.offsets', directory],
      ['postings.heads', Buffer.alloc(0)], ['postings.positions', Buffer.alloc(0)], [SCORE_FILE, dictionary]]),
      manifest: { format: HYBRID_FORMAT, identityEncoding: 'json-string-v1', positions: false,
        integerBlock: 128, postingRows: 256, blockGroupRows: 128,
        pages: { maximumDecodedBytes: 8192, directorySlotBytes: 16 }, vocabulary: 0, blocks,
        rootPage: null, lexiconPages: 0, metadata,
        payload: { bytes: payload.length, sha256: hash(payload) },
        directory: { bytes: directory.length, sha256: hash(directory) },
        streams: { heads: { bytes: 0 }, positions: { bytes: 0 } }, scores } };
  } finally { table.close(); }
}
function exactFrame(frame, group, f) {
  const first = group * 128, count = Math.min(128, f.manifest.blocks - first);
  assert.equal(frame.length, 16 + count * 48);
  assert.equal(frame.readUInt32LE(0), 3); assert.equal(frame.readUInt32LE(4), count);
  assert.equal(Number(frame.readBigUInt64LE(8)), first);
  for (let row = 0; row < count; row++) {
    const at = 16 + row * 48, ordinal = first + row;
    assert.equal(frame.readUInt32LE(at), ordinal); assert.equal(frame.readUInt32LE(at + 4), ordinal);
    assert(frame.subarray(at + 32, at + 40).equals(f.source.subarray(ordinal * 48 + 40, ordinal * 48 + 48)));
  }
}
function context(f, budget = 32768) {
  const store = memoryStore(f.files), cache = new PageCache(budget);
  return { store, cache, bytes: new ResidentHybridBytes(store, f.manifest, cache) };
}
function zero(bytes, cache) {
  const value = bytes.residentSnapshot();
  assert.equal(value.backingBytes, 0); assert.equal(value.reservationBytes, 0);
  assert.equal(value.activeLoads, 0); assert.equal(value.retiredLoadsActive, 0);
  assert.equal(bytes.dictionaryTransport.activeFrames, 0);
  assert.equal(cache.reservedBytes, 0); assert.equal(cache.retained, 0);
}
async function rejectsSame(promise, reason) {
  let caught = false;
  try { await promise; } catch (error) { caught = true; assert.strictEqual(error, reason); }
  assert(caught); checks.exactFailures++;
}

test('resident scores copy exact literal bits once under the shared cache budget', async () => {
  const f = await fixture(), { store, cache, bytes } = context(f);
  try {
    const charge = f.manifest.scores.file.bytes + RESIDENT_SCORE_BOOKKEEPING_BYTES;
    const held = await bytes.page('blocks.bin', 0, stats()), saved = Buffer.from(held);
    exactFrame(held, 0, f);
    let snapshot = bytes.residentSnapshot();
    assert.equal(snapshot.loadsStarted, 1); assert.equal(snapshot.loadsCompleted, 1);
    assert.equal(snapshot.loadReadCalls, 2); assert.equal(snapshot.loadReadBytes, 8328);
    assert.equal(snapshot.backingBytes, 8328); assert.equal(snapshot.reservationBytes, charge);
    assert.equal(cache.reservedBytes, charge + bytes.transport.directoryRetainedBytes); assert(cache.retained <= cache.maxBytes);
    // Every original row is compared, including signed-zero/NaN/infinity patterns and unsigned words
    // and both sides of the dictionary's 8 KiB boundary.
    for (let group = 1; group < 16; group++) exactFrame(await bytes.page('blocks.bin', group, stats()), group, f);
    snapshot = bytes.residentSnapshot();
    assert.equal(snapshot.loadsCompleted, 1); assert.equal(snapshot.loadReadCalls, 2);
    assert.equal(snapshot.directFrames, 16); assert.equal(snapshot.directRows, 2048);
    assert.equal(bytes.dictionaryTransport.pageRequests, 0);
    assert.equal(bytes.dictionaryTransport.maximumIdBackingBytes, 512);
    assert(![...cache.entries.keys()].some(key => key.startsWith(bytes.scope + ':' + SCORE_FILE + ':')));
    assert(held.equals(saved)); checks.bitPatterns += 11; checks.loadedPages += 2;
    checks.directFrames += 16; checks.heldFrames++;
    bytes.clear(); zero(bytes, cache);
    exactFrame(await bytes.page('blocks.bin', 0, stats()), 0, f);
    assert.equal(bytes.residentSnapshot().loadsCompleted, 2);
    assert(held.equals(saved)); checks.heldFrames++;
  } finally { bytes.clear(); store.close(); zero(bytes, cache); }
});

test('resident score admission falls back without reserving a table when it cannot fit', async () => {
  const f = await fixture(), charge = f.manifest.scores.file.bytes + RESIDENT_SCORE_BOOKKEEPING_BYTES;
  for (const budget of [0, charge - 1]) {
    const { store, cache, bytes } = context(f, budget);
    try {
      exactFrame(await bytes.page('blocks.bin', 7, stats()), 7, f);
      const snapshot = bytes.residentSnapshot();
      assert.equal(snapshot.loadsStarted, 0); assert.equal(snapshot.backingBytes, 0);
      assert.equal(snapshot.reservationBytes, 0); assert.equal(cache.reservedBytes, bytes.transport.directoryRetainedBytes);
      assert.equal(snapshot.budgetFallbacks, 1); assert(bytes.dictionaryTransport.pageRequests > 0);
      assert(cache.retained <= budget); checks.noFitBudgets++;
    } finally { bytes.clear(); store.close(); zero(bytes, cache); }
  }
  const literal = await fixture(1, 1), { store, cache, bytes } = context(literal);
  try {
    assert.equal(literal.manifest.scores.mode, 'literal');
    exactFrame(await bytes.page('blocks.bin', 0, stats()), 0, literal);
    assert.equal(bytes.residentSnapshot().loadsStarted, 0); assert(!store.reads.includes(SCORE_FILE));
    checks.literalFallbacks++;
  } finally { bytes.clear(); store.close(); zero(bytes, cache); }
});

function directoryContext() {
  const pages = 515, payload = Buffer.alloc(pages * 8192), directory = Buffer.alloc(pages * 16);
  for (let number = 0; number < pages; number++) {
    payload.writeUInt32LE(number, number * 8192);
    directory.writeBigUInt64LE(BigInt(number * 8192), number * 16);
    directory.writeUInt32LE(8192, number * 16 + 8); directory.writeUInt32LE(8192, number * 16 + 12);
  }
  const metadata = [{ name: 'terms.bin', firstSlot: 0, pageCount: pages }];
  for (const name of ['lexicon.bin', 'blocks.bin', 'documents.bin', 'identities.bin'])
    metadata.push({ name, firstSlot: pages, pageCount: 0 });
  const manifest = { format: 'private-compact-fts-descriptors-1', identityEncoding: 'json-string-v1',
    pages: { maximumDecodedBytes: 8192, directorySlotBytes: 16 }, metadata,
    payload: { bytes: payload.length }, directory: { bytes: directory.length } };
  const store = memoryStore(new Map([['metadata.pages', payload], ['metadata.offsets', directory], ['postings.bin', Buffer.alloc(0)]]));
  const cache = new PageCache(32768), bytes = new CompactBytes(store, manifest, cache);
  return { store, cache, bytes, charge: directory.length / 2 + 512 };
}

test('compact directory fills bounded slices and permits an adapter-reentrant peer', async () => {
  const { store, cache, bytes, charge } = directoryContext(), read = store.read, ranges = [];
  let triggered = false, peer;
  store.read = async (name, at, length) => {
    if (name === 'metadata.offsets') {
      assert(length <= 8192); ranges.push([at, length]);
      if (!triggered) { triggered = true; peer = await bytes.page('terms.bin', 1, stats()); }
    }
    return read(name, at, length);
  };
  try {
    const pending = bytes.page('terms.bin', 514, stats());
    await within(pending, 'Directory loader joined its reentrant peer');
    const held = await pending;
    assert.equal(held.readUInt32LE(0), 514); assert.equal(peer.readUInt32LE(0), 1);
    assert.deepEqual(ranges, [[0, 8192], [0, 8192], [8192, 48]]);
    assert.equal(bytes.transport.directoryLoads, 1); assert.equal(bytes.transport.directoryBusyFallbacks, 1);
    assert.equal(bytes.transport.directoryRetainedBytes, charge); assert.equal(cache.reservedBytes, charge);
    assert(cache.retained <= cache.maxBytes);
    bytes.clear(); assert.equal(cache.reservedBytes, 0); assert.equal(cache.retained, 0);
    assert.equal(held.readUInt32LE(0), 514); assert.equal(peer.readUInt32LE(0), 1);
  } finally { bytes.clear(); store.close(); }
});

test('compact directory clear keeps a pending charge until settlement and permits recovery', async () => {
  const { store, cache, bytes, charge } = directoryContext(), read = store.read;
  const started = deferred(), release = deferred(); let triggered = false;
  store.read = async (name, at, length) => {
    if (!triggered && name === 'metadata.offsets') {
      triggered = true; started.resolve(); await release.promise;
    }
    return read(name, at, length);
  };
  const first = bytes.page('terms.bin', 514, stats()), settled = Promise.allSettled([first]);
  try {
    await within(started.promise, 'Directory read did not start');
    assert.equal(cache.reservedBytes, charge); bytes.clear(); assert.equal(cache.reservedBytes, charge);
    const independent = bytes.page('terms.bin', 1, stats());
    await within(independent, 'Retired directory blocked its peer');
    const peer = await independent;
    assert.equal(peer.readUInt32LE(0), 1); release.resolve();
    const result = await settled; assert.equal(result[0].status, 'fulfilled');
    assert.equal(result[0].value.readUInt32LE(0), 514);
    assert.equal(bytes.transport.directoryRetainedBytes, 0); assert.equal(cache.reservedBytes, 0);
    assert.equal(bytes.transport.directoryLoads, 0);
    assert.equal((await bytes.page('terms.bin', 514, stats())).readUInt32LE(0), 514);
    assert.equal(bytes.transport.directoryLoads, 1); assert.equal(cache.reservedBytes, charge);
  } finally { release.resolve(); await settled; bytes.clear(); store.close(); }
});

test('resident score exact-fit admission takes precedence over directory retention', async () => {
  const f = await fixture(), charge = f.manifest.scores.file.bytes + RESIDENT_SCORE_BOOKKEEPING_BYTES;
  const { store, cache, bytes } = context(f, charge);
  try {
    exactFrame(await bytes.page('blocks.bin', 7, stats()), 7, f);
    assert.equal(bytes.residentSnapshot().loadsCompleted, 1);
    assert.equal(bytes.residentSnapshot().reservationBytes, charge);
    assert.equal(bytes.transport.directoryRetainedBytes, 0);
    assert(bytes.transport.directoryBudgetDeclines > 0);
    assert.equal(cache.reservedBytes, charge); assert.equal(cache.retained, charge);
  } finally { bytes.clear(); store.close(); zero(bytes, cache); }
});

test('resident score loading permits an adapter-reentrant paged peer without a join cycle', async () => {
  const f = await fixture(), { store, cache, bytes } = context(f);
  const started = deferred(), peerDone = deferred(), release = deferred(), read = store.read;
  let triggered = false, second, secondFrame;
  store.read = async (name, at, length) => {
    if (!triggered && name === SCORE_FILE) {
      triggered = true; started.resolve();
      second = bytes.page('blocks.bin', 8, stats());
      secondFrame = await second; peerDone.resolve();
      await release.promise;
    }
    return read(name, at, length);
  };
  const first = bytes.page('blocks.bin', 7, stats());
  try {
    await within(started.promise, 'Resident load did not start');
    await within(peerDone.promise, 'Reentrant paged peer joined the resident loader');
    exactFrame(secondFrame, 8, f);
    const saved = Buffer.from(secondFrame), snapshot = bytes.residentSnapshot();
    assert.equal(snapshot.state, 'loading'); assert.equal(snapshot.loadsStarted, 1);
    assert.equal(snapshot.busyFallbacks, 1);
    assert.equal(snapshot.reservationBytes, 8328 + RESIDENT_SCORE_BOOKKEEPING_BYTES);
    assert.equal(cache.reservedBytes, snapshot.reservationBytes + bytes.transport.directoryRetainedBytes);
    assert(![...cache.entries.keys()].some(key => key.startsWith(bytes.scope + ':' + SCORE_FILE + ':')));
    release.resolve(); exactFrame(await first, 7, f);
    assert(secondFrame.equals(saved)); assert.equal(bytes.residentSnapshot().loadsCompleted, 1);
    assert.equal(bytes.dictionaryTransport.peakActiveFrames, 2); checks.reentrantPeers++;
  } finally {
    release.resolve(); await Promise.allSettled([first, ...(second ? [second] : [])]);
    bytes.clear(); store.close(); zero(bytes, cache);
  }
});

test('resident loading retains retired charges across scoped global and repeated clear', async () => {
  const f = await fixture();
  for (const specification of [{ at: 0, global: false }, { at: 8192, global: true }]) {
    const { store, cache, bytes } = context(f);
    const started = deferred(), release = deferred(), read = store.read;
    let blocked = false, second;
    store.read = async (name, at, length) => {
      if (!blocked && name === SCORE_FILE && at === specification.at) {
        blocked = true; started.resolve(); await release.promise;
      }
      return read(name, at, length);
    };
    const first = bytes.page('blocks.bin', 7, stats()), firstSettled = Promise.allSettled([first]);
    try {
      await within(started.promise, 'Clear window did not start');
      for (let n = 0; n < 3; n++) {
        if (specification.global) cache.clear(); else bytes.clear();
        const snapshot = bytes.residentSnapshot();
        assert.equal(snapshot.state, 'retired-loading');
        assert.equal(snapshot.backingBytes, 8328);
        assert.equal(snapshot.reservationBytes, 8584);
        assert.equal(cache.reservedBytes, 8584); assert.equal(cache.retained, 8584);
        assert.equal(snapshot.loadsStarted, 1); checks.retiredCharges++;
      }
      second = bytes.page('blocks.bin', 8, stats());
      await within(second.then(value => { exactFrame(value, 8, f); }), 'Retired owner blocked an independent peer');
      assert.equal(bytes.residentSnapshot().loadsStarted, 1);
      assert(![...cache.entries.keys()].some(key => key.startsWith(bytes.scope + ':' + SCORE_FILE + ':')));
      // Clear the peer's ordinary entries too. The first call keeps its original
      // captured epochs, so neither fallback pages nor its final frame reenter the cache.
      if (specification.global) cache.clear(); else bytes.clear();
      release.resolve(); const settled = await firstSettled;
      assert.equal(settled[0].status, 'fulfilled'); exactFrame(settled[0].value, 7, f);
      zero(bytes, cache);
      assert.equal(bytes.residentSnapshot().loadsCompleted, 0);
      assert.equal(bytes.residentSnapshot().retiredLoads, 1);
      exactFrame(await bytes.page('blocks.bin', 7, stats()), 7, f);
      assert.equal(bytes.residentSnapshot().loadsStarted, 2);
      assert.equal(bytes.residentSnapshot().loadsCompleted, 1); checks.clearWindows++;
    } finally {
      release.resolve(); await firstSettled; if (second) await Promise.allSettled([second]);
      bytes.clear(); store.close(); zero(bytes, cache);
    }
  }
});

test('resident score failures preserve arbitrary primary reasons and release their exact reservation', async () => {
  const f = await fixture();
  for (const specification of [{ at: 0, reason: Object.freeze({ readFailure: true }) }, { at: 8192, reason: undefined }]) {
    const { store, cache, bytes } = context(f), read = store.read;
    let failing = true;
    store.read = async (name, at, length) => {
      if (failing && name === SCORE_FILE && at === specification.at) throw specification.reason;
      return read(name, at, length);
    };
    try {
      await rejectsSame(bytes.page('blocks.bin', 7, stats()), specification.reason);
      const snapshot = bytes.residentSnapshot();
      assert.equal(snapshot.backingBytes, 0); assert.equal(snapshot.reservationBytes, 0);
      assert.equal(snapshot.loadFailures, 1); assert.equal(snapshot.activeLoads, 0);
      assert.equal(cache.reservedBytes, bytes.transport.directoryRetainedBytes); assert.equal(bytes.dictionaryTransport.activeFrames, 0);
      bytes.clear(); failing = false;
      exactFrame(await bytes.page('blocks.bin', 7, stats()), 7, f);
      assert.equal(bytes.residentSnapshot().loadsCompleted, 1);
    } finally { bytes.clear(); store.close(); zero(bytes, cache); }
  }
  // A corrupt persisted value has valid dimensions/header but differs from the
  // pinned body/file digest. It must not become a resident table or cached frame.
  const broken = await fixture(), original = broken.files.get(SCORE_FILE);
  const bad = Buffer.from(original); bad[bad.length - 1] ^= 1;
  broken.files.set(SCORE_FILE, bad);
  const { store, cache, bytes } = context(broken);
  try {
    await assert.rejects(bytes.page('blocks.bin', 7, stats()), /digest differs/);
    assert.equal(bytes.residentSnapshot().backingBytes, 0);
    assert.equal(cache.reservedBytes, bytes.transport.directoryRetainedBytes); assert.equal(bytes.dictionaryTransport.activeFrames, 0);
    assert(!cache.entries.has(bytes.scope + ':compact:blocks.bin:7')); checks.digestFailures++;
  } finally { bytes.clear(); store.close(); zero(bytes, cache); }
});

test('resident table reservations share the real cache limit and clear only their owner scope', async () => {
  const f = await fixture(), cache = new PageCache(20000);
  const stores = [memoryStore(f.files), memoryStore(f.files)];
  const first = new ResidentHybridBytes(stores[0], f.manifest, cache);
  const second = new ResidentHybridBytes(stores[1], f.manifest, cache);
  try {
    const held = await first.page('blocks.bin', 0, stats()), saved = Buffer.from(held);
    exactFrame(await second.page('blocks.bin', 0, stats()), 0, f);
    assert.equal(first.residentSnapshot().loadsCompleted, 1);
    assert.equal(second.residentSnapshot().loadsCompleted, 1);
    assert.equal(cache.reservedBytes, 2 * 8584 + first.transport.directoryRetainedBytes + second.transport.directoryRetainedBytes);
    assert(cache.retained <= cache.maxBytes);
    first.clear();
    assert.equal(first.residentSnapshot().backingBytes, 0);
    assert.equal(second.residentSnapshot().backingBytes, 8328);
    assert.equal(cache.reservedBytes, 8584 + second.transport.directoryRetainedBytes);
    const reads = second.residentSnapshot().loadReadCalls;
    exactFrame(await second.page('blocks.bin', 1, stats()), 1, f);
    assert.equal(second.residentSnapshot().loadReadCalls, reads);
    assert(held.equals(saved)); checks.sharedCacheOwners += 2;
    cache.clear(); zero(first, cache); zero(second, cache);
  } finally { first.clear(); second.clear(); for (const store of stores) store.close(); }
});

test('resident and paged descriptor projections preserve all current fields and literal score hashes', async () => {
  const f = await fixture(), leftStore = memoryStore(f.files), rightStore = memoryStore(f.files);
  const leftCache = new PageCache(32768), rightCache = new PageCache(32768);
  const paged = new HybridBytes(leftStore, f.manifest, leftCache);
  const resident = new ResidentHybridBytes(rightStore, f.manifest, rightCache);
  const expected = createHash('sha256'), observed = createHash('sha256');
  try {
    for (let group = 0; group < 16; group++) {
      const a = await paged.page('blocks.bin', group, stats());
      const b = await resident.page('blocks.bin', group, stats());
      assert(a.equals(b)); exactFrame(b, group, f);
      for (let row = 0; row < 128; row++) {
        const ordinal = group * 128 + row;
        expected.update(f.source.subarray(ordinal * 48 + 40, ordinal * 48 + 48));
        observed.update(b.subarray(16 + row * 48 + 32, 16 + row * 48 + 40));
      }
    }
    assert.equal(expected.digest('hex'), observed.digest('hex'));
    assert.equal(resident.residentSnapshot().directRows, 2048);
    assert.equal(resident.residentSnapshot().loadsCompleted, 1);
  } finally { paged.clear(); resident.clear(); leftStore.close(); rightStore.close(); zero(resident, rightCache); }
});

test('resident reader preserves source ranking and cancellation when its owner closes during a table read', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'resident-scores-reader-'));
  let control, candidate, controlOwner, candidateOwner, controlStore, candidateStore;
  try {
    const rows = Array.from({ length: 48 }, (_, i) => ({
      id: i === 0 ? 'missing' : i === 1 ? 'stale' : i === 2 ? '\ud800' : 'id-' + i,
      title: 'alpha beta', body: i % 2 ? 'alpha beta' : 'alpha alpha beta',
    }));
    const index = buildIndex(rows, { positions: true, chunkRows: 2 });
    const original = join(directory, 'original');
    const manifest = writePagedIndex(index, number => index.pages[number], original);
    const originalFiles = new Map(pagedFiles.map(name => [name, readFileSync(join(original, name))]));
    assert([...originalFiles.values()].reduce((sum, bytes) => sum + bytes.length, 0) < 131072);
    const sourceManifestBytes = Buffer.from(JSON.stringify(manifest) + '\n');
    const chunks = new Map(hybridFiles.map(name => [name, []]));
    const packed = await repackHybrid({ manifest, sourceManifestSha256: hash(sourceManifestBytes),
      store: memoryStore(originalFiles),
      sink: { write(name, bytes) { chunks.get(name).push(Buffer.from(bytes)); } },
      limits: { maximumInputGroupBytes: 65536, maximumInputRawBytes: 16384, ...limits } });
    assert.equal(packed.manifest.scores.mode, 'global');
    assert.equal(packed.report.buildScoreOwnerReleasedBeforeReturn, true);
    assert.equal(packed.report.scoreDictionary.activeOwnedBackingBytes, 0);
    const files = new Map();
    for (const [name, parts] of chunks) files.set(name, Buffer.concat(parts));
    const generationIdentity = { sourceManifestSha256: hash(sourceManifestBytes),
      compactManifestSha256: hash(Buffer.from(JSON.stringify(packed.manifest))) };
    controlStore = memoryStore(files); candidateStore = memoryStore(files);
    controlOwner = await prepareHybridDocumentLengths({ manifest, compactManifest: packed.manifest,
      store: controlStore, budgetBytes: 32768, generationIdentity });
    candidateOwner = await prepareHybridDocumentLengths({ manifest, compactManifest: packed.manifest,
      store: candidateStore, budgetBytes: 32768, generationIdentity });
    assert.equal(candidateOwner.preparation.planeSha256, controlOwner.preparation.planeSha256);
    control = new HybridTextReader(manifest, controlStore,
      { compactManifest: packed.manifest, denseLengths: controlOwner });
    candidate = new ResidentHybridTextReader(manifest, candidateStore,
      { compactManifest: packed.manifest, denseLengths: candidateOwner });
    const current = rows.filter(row => row.id !== 'missing')
      .map(row => row.id === 'stale' ? { ...row, title: 'changed', body: 'changed' } : row);
    const work = ['pages', 'decodes', 'postings', 'nominated', 'positionalRejected', 'sourceCalls', 'sourceCandidates',
      'verified', 'skippedPages', 'scoreEvaluations', 'steps', 'sourcePeakBatch', 'documentLengthReads',
      'denseLengthReads', 'denseLengthOverflowReads', 'competitiveDocumentLookups', 'weightedBoundQueries'];
    for (const options of [
      { text: 'alpha beta', mode: 'or', sourcePolicy: 'current', weights: [3, 1], limit: 7 },
      { text: 'alpha alpha', mode: 'phrase', sourcePolicy: 'snapshot', weights: [1, 1], limit: 7 },
    ]) {
      control.clear(); candidate.clear();
      const traces = [[], []], fetch = trace => async ids => {
        trace.push([...ids]); return current.filter(row => ids.includes(row.id)).reverse();
      };
      const expected = await control.search({ ...options, sourceBatch: 3,
        ...(options.sourcePolicy === 'current' ? { fetchSources: fetch(traces[0]) } : {}) });
      const actual = await candidate.search({ ...options, sourceBatch: 3,
        ...(options.sourcePolicy === 'current' ? { fetchSources: fetch(traces[1]) } : {}) });
      assert.deepEqual(actual.results, expected.results); assert.deepEqual(actual.expansion, expected.expansion);
      assert.equal(actual.complete, expected.complete); assert.deepEqual(traces[1], traces[0]);
      for (const key of work) {
        assert.equal(Object.hasOwn(actual.stats, key), Object.hasOwn(expected.stats, key), key);
        assert.equal(actual.stats[key], expected.stats[key], key);
      }
      assert(candidate.bytes.residentSnapshot().loadsCompleted > 0);
      assert(candidate.retained <= 32768); checks.readerComparisons++; checks.sourceTraces++;
    }

    candidate.clear();
    const started = deferred(), release = deferred(), read = candidateStore.read;
    const controller = new AbortController(), reason = Symbol('resident owner closed');
    let blocked = false, sourceCalled = false;
    candidateStore.read = async (name, at, length) => {
      if (!blocked && name === SCORE_FILE) {
        blocked = true; started.resolve(); await release.promise;
      }
      return read(name, at, length);
    };
    const pending = candidate.search({ text: 'alpha', mode: 'or', signal: controller.signal,
      fetchSources: async ids => { sourceCalled = true; return rows.filter(row => ids.includes(row.id)); } });
    const settled = Promise.allSettled([pending]);
    try {
      await within(started.promise, 'Resident reader did not reach its pending table read');
      controller.abort(reason); candidateOwner.close();
      const charge = packed.manifest.scores.file.bytes + RESIDENT_SCORE_BOOKKEEPING_BYTES;
      const snapshot = candidate.bytes.residentSnapshot();
      assert.equal(snapshot.state, 'retired-loading'); assert.equal(snapshot.reservationBytes, charge);
      assert.equal(snapshot.activeLoads, 1); assert.equal(snapshot.retiredLoadsActive, 1);
      assert.equal(candidateOwner.snapshot().planeBackingBytes, 0);
      assert.equal(candidateOwner.snapshot().totalRetainedBytes, charge);
      release.resolve(); await rejectsSame(pending, reason); await settled;
      assert.equal(sourceCalled, false); zero(candidate.bytes, candidateOwner.cache);
      assert.equal(candidateOwner.snapshot().totalRetainedBytes, 0); checks.ownerCloses++;
    } finally { release.resolve(); await settled; }
  } finally {
    control?.clear(); candidate?.clear(); controlOwner?.close(); candidateOwner?.close();
    controlStore?.close(); candidateStore?.close(); rmSync(directory, { recursive: true, force: true });
  }
  assert.deepEqual(checks, { bitPatterns: 11, loadedPages: 2, directFrames: 16, noFitBudgets: 2, literalFallbacks: 1,
    reentrantPeers: 1, clearWindows: 2, retiredCharges: 6, exactFailures: 3,
    digestFailures: 1, heldFrames: 2, sharedCacheOwners: 2, readerComparisons: 2, sourceTraces: 2, ownerCloses: 1 });
  t.diagnostic(JSON.stringify({ residentScoreFocused: checks, projectedBlocks: 2048, projectedGroups: 16 }));
});
