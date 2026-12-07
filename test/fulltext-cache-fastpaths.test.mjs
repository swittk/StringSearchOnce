import assert from 'node:assert/strict';
import test from 'node:test';
import { PageCache, PagedBytes, PAGE_BYTES } from '../src/fulltext/runtime/paged-storage.mjs';
import { CompactBytes } from '../src/fulltext/runtime/compact-storage.mjs';
import { HybridTextReader } from '../src/fulltext/runtime/hybrid-reader.mjs';
import { encodeHead } from '../src/fulltext/runtime/hybrid-codec.mjs';

const stats = () => ({ readCalls: 0, bytes: 0, metadataPages: 0, cacheHits: 0,
  pages: 0, decodes: 0, postings: 0, postingBytes: 0 });
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function rejectsSame(pending, reason) {
  let rejected = false;
  try { await pending; } catch (error) { rejected = true; assert.strictEqual(error, reason); }
  assert(rejected, 'Expected rejection, including falsy reasons');
}
function throwsSame(run, reason) {
  let rejected = false;
  try { run(); } catch (error) { rejected = true; assert.strictEqual(error, reason); }
  assert(rejected, 'Expected throw, including falsy reasons');
}
function cursor(bytes, meta, signal, counters = stats()) {
  const reader = { manifest: { documents: 32 }, metadata: {}, bytes };
  const value = HybridTextReader.prototype.createCursor.call(reader,
    { df: meta.first === meta.last ? 1 : 3, blocks: 1, firstBlock: 0 }, counters, undefined, signal);
  value.meta = meta; value.doc = meta.first;
  return value;
}
const block = { docs: Uint32Array.of(1, 4, 9), counts: Uint32Array.of(1, 2, 0, 1, 3, 0) };
const head = encodeHead(block);
const meta = { first: 1, last: 9, headOffset: 0, headBytes: head.length, title: 0, body: 0,
  positionOffset: 0, positionBytes: 0, maxScore: 1 };
function assertHead(value) {
  assert.deepEqual(value.block.docs, block.docs);
  assert.deepEqual(value.block.counts, block.counts);
  assert.equal(value.row, 0);
}

test('paged cache hits and single-page ranges are synchronous while misses and spanning ranges stay awaited', async () => {
  const data = Buffer.alloc(PAGE_BYTES * 2 + 19);
  for (let at = 0; at < data.length; at++) data[at] = at * 17 % 251;
  const calls = [], store = { sizes: { 'postings.bin': data.length },
    async read(name, offset, length) { calls.push([name, offset, length]); return data.subarray(offset, offset + length); } };
  const bytes = new PagedBytes(store, new PageCache(128 * 1024)), measured = stats();
  const pending = bytes.page('postings.bin', 0, measured);
  assert(pending instanceof Promise);
  const first = await pending;
  assert.strictEqual(bytes.page('postings.bin', 0, measured), first);
  const part = bytes.range('postings.bin', 13, 37, measured);
  assert(Buffer.isBuffer(part)); assert.deepEqual(part, data.subarray(13, 50));
  assert.equal(bytes.range('postings.bin', 13, 0).length, 0);
  const spanning = bytes.range('postings.bin', PAGE_BYTES - 2, 10, measured);
  assert(spanning instanceof Promise);
  assert.deepEqual(await spanning, data.subarray(PAGE_BYTES - 2, PAGE_BYTES + 8));
  assert.equal(calls.length, 2); assert.equal(measured.readCalls, 2);
  assert.equal(measured.bytes, PAGE_BYTES * 2); assert.equal(measured.metadataPages, 0);
  assert.equal(measured.cacheHits, 3);
  assert(Buffer.isBuffer(bytes.range('postings.bin', PAGE_BYTES + 1, 5, measured)));

  // CompactBytes overrides readPage for encoded metadata; its direct-file miss
  // must still use the PagedBytes adapter path.
  const manifest = { format: 'private-compact-fts-descriptors-1', identityEncoding: 'json-string-v1',
    pages: { maximumDecodedBytes: PAGE_BYTES, directorySlotBytes: 16 }, payload: { bytes: 0 },
    directory: { bytes: 0 }, metadata: ['blocks.bin', 'lexicon.bin', 'terms.bin', 'documents.bin', 'identities.bin']
      .map(name => ({ name, firstSlot: 0, pageCount: 0, decodedBytes: 0, storedBytes: 0 })) };
  const compact = new CompactBytes({ ...store,
    sizes: { ...store.sizes, 'metadata.pages': 0, 'metadata.offsets': 0 } }, manifest, new PageCache(128 * 1024));
  const direct = compact.range('postings.bin', 5, 9, stats());
  assert(direct instanceof Promise); assert.deepEqual(await direct, data.subarray(5, 14));
  assert(Buffer.isBuffer(compact.range('postings.bin', 5, 9, stats())));
});

test('pending direct pages respect reader and shared cache epochs while held views survive clear', async () => {
  for (const clear of [bytes => bytes.clear(), bytes => bytes.cache.clear(),
    bytes => bytes.cache.clear('another-reader')]) {
    const data = Buffer.alloc(PAGE_BYTES * 2, 73), gate = deferred();
    let blocked = true, reads = 0;
    const store = { sizes: { 'postings.bin': data.length }, async read(name, offset, length) {
      reads++;
      if (offset === PAGE_BYTES && blocked) { blocked = false; await gate.promise; }
      return data.subarray(offset, offset + length);
    } };
    const bytes = new PagedBytes(store, new PageCache(128 * 1024));
    const held = await bytes.page('postings.bin', 0), before = Buffer.from(held);
    const pending = bytes.range('postings.bin', PAGE_BYTES + 3, 17);
    assert(pending instanceof Promise);
    try {
      clear(bytes); gate.resolve();
      assert.deepEqual(await pending, data.subarray(PAGE_BYTES + 3, PAGE_BYTES + 20));
      const reload = bytes.page('postings.bin', 1);
      assert(reload instanceof Promise, 'A completion from the earlier epoch must not enter the cache');
      await reload;
      assert.equal(reads, 3); assert.deepEqual(held, before);
      assert(Buffer.isBuffer(bytes.page('postings.bin', 1)));
    } finally { gate.resolve(); await Promise.allSettled([pending]); }
  }
});

test('hybrid singleton and cached head loads complete synchronously with one decode per cursor', async () => {
  let reads = 0;
  const bytes = new PagedBytes({ sizes: { 'postings.heads': head.length },
    async read(name, offset, length) { reads++; return head.subarray(offset, offset + length); } }, new PageCache(65536));
  const cold = cursor(bytes, meta), pending = cold.load();
  assert(pending instanceof Promise); await pending; assertHead(cold);
  assert.equal(cold.stats.pages, 1); assert.equal(cold.stats.decodes, 1);
  assert.equal(cold.stats.postingBytes, head.length);
  assert.equal(cold.load(), undefined); assert.equal(cold.stats.decodes, 1);
  const warm = cursor(bytes, meta);
  assert.equal(warm.load(), undefined); assertHead(warm);
  assert.equal(warm.stats.cacheHits, 1); assert.equal(warm.stats.postings, 3);
  assert.equal(warm.stats.hybridHeadBlocks, 1); assert.equal(reads, 1);
  assert.notStrictEqual(cold.block.docs.buffer, warm.block.docs.buffer);
  const inline = cursor(bytes, { ...meta, first: 7, last: 7, headBytes: 0, title: 1, body: 2 });
  assert.equal(inline.load(), undefined);
  assert.deepEqual([...inline.block.docs], [7]); assert.deepEqual([...inline.block.counts], [1, 2]);
  assert.equal(inline.stats.hybridInlineBlocks, 1); assert.equal(inline.stats.decodes, 1);
  assert.equal(inline.load(), undefined); assert.equal(inline.stats.decodes, 1); assert.equal(reads, 1);
});

test('cancelled pending heads preserve arbitrary reasons and leave concurrent cursors exact after clear', async () => {
  for (const reason of [null, false, 0, Symbol('head cancel'), { cancel: 'head' }]) {
    const gate = deferred(), controller = new AbortController();
    const bytes = new PagedBytes({ sizes: { 'postings.heads': head.length }, async read() {
      await gate.promise; return head;
    } }, new PageCache(65536));
    const cancelled = cursor(bytes, meta, controller.signal), surviving = cursor(bytes, meta);
    const first = cancelled.load(), second = surviving.load(), rejected = rejectsSame(first, reason);
    assert(first instanceof Promise); assert(second instanceof Promise);
    try {
      bytes.clear(); controller.abort(reason); gate.resolve();
      await rejected; await second;
      assert.equal(cancelled.block, undefined); assert.equal(cancelled.stats.decodes, 0);
      assertHead(surviving); assert.equal(surviving.stats.decodes, 1);
      const reload = bytes.page('postings.heads', 0);
      assert(reload instanceof Promise); await reload;
      const cachedCancelled = cursor(bytes, meta, controller.signal);
      throwsSame(() => cachedCancelled.load(), reason);
      assert.equal(cachedCancelled.block, undefined);
      const later = cursor(bytes, meta);
      assert.equal(later.load(), undefined); assertHead(later);
    } finally { gate.resolve(); await Promise.allSettled([first, second, rejected]); }
  }
});

test('synchronous adapter reentry keeps cursor owners separate and cache completion epochs exact', async () => {
  let bytes, peer, nested, entered = false, reads = 0;
  const store = { sizes: { 'postings.heads': head.length }, read() {
    reads++;
    if (!entered) { entered = true; bytes.clear(); nested = peer.load(); }
    return Promise.resolve(head);
  } };
  bytes = new PagedBytes(store, new PageCache(65536));
  peer = cursor(bytes, meta);
  const outer = cursor(bytes, meta), pending = outer.load();
  assert(pending instanceof Promise); assert(nested instanceof Promise);
  await Promise.all([pending, nested]);
  assertHead(outer); assertHead(peer);
  assert.notStrictEqual(outer.block.docs.buffer, peer.block.docs.buffer);
  assert.equal(reads, 2);
  const after = cursor(bytes, meta);
  assert.equal(after.load(), undefined); assertHead(after); assert.equal(reads, 2);
});

test('direct-page adapter throws and promise rejections preserve non-Error identities', async () => {
  for (const reason of [undefined, null, false, 0, Symbol('adapter failed'), { failure: 'adapter' }])
    for (const synchronous of [false, true]) {
      const bytes = new PagedBytes({ sizes: { 'postings.heads': head.length }, read() {
        if (synchronous) throw reason;
        return Promise.reject(reason);
      } }, new PageCache(65536));
      const value = cursor(bytes, meta), pending = value.load();
      assert(pending instanceof Promise);
      await rejectsSame(pending, reason);
      assert.equal(value.block, undefined); assert.equal(value.stats.decodes, 0);
      assert.equal(value.stats.readCalls, 0);
    }
});
