import { CompletedHeads } from '../src/fulltext/runtime/remapped-document-storage.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PageCache, PagedBytes, PAGE_BYTES } from '../src/fulltext/runtime/paged-storage.mjs';
import { CompactBytes } from '../src/fulltext/runtime/compact-storage.mjs';
import { HybridBytes } from '../src/fulltext/runtime/hybrid-storage.mjs';
import { HybridTextReader } from '../src/fulltext/runtime/hybrid-reader.mjs';
import { FullHeadDecoder } from '../src/fulltext/runtime/full-head-decoder.mjs';
import { encodeHead, decodeHead, encodePositions, decodePositions } from '../src/fulltext/runtime/hybrid-codec.mjs';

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

test('head boundaries isolate adjacent bytes on page hits and split reads', async () => {
  for (const headOffset of [43, PAGE_BYTES - head.length, PAGE_BYTES - 1]) {
    const data = Buffer.alloc(PAGE_BYTES * 2, 0x7f);
    head.copy(data, headOffset);
    const bytes = new PagedBytes({ sizes: { 'postings.heads': data.length },
      async read(file, start, length) { return data.subarray(start, start + length); } }, new PageCache(65536));
    const first = cursor(bytes, { ...meta, headOffset });
    await first.load(); assertHead(first);
    const again = cursor(bytes, { ...meta, headOffset });
    await again.load(); assertHead(again); assert.equal(again.stats.readCalls, 0);
    for (const delta of [-1, 1]) {
      const wrong = cursor(bytes, { ...meta, headOffset, headBytes: head.length + delta });
      await assert.rejects(async () => wrong.load(), /Truncated|Trailing/);
      assert.equal(wrong.stats.decodes, 0);
    }
  }
});

test('full-head accelerator owns one charged page; rejection and retirement never expose its workspace', () => {
  const cache = new PageCache(1024 * 1024);
  const source = { cache, scope: 'codec', directoryScoreReservationBytes: 0 };
  const decoder = new FullHeadDecoder(source);
  const docs = Uint32Array.from({ length: 256 }, (_, i) => i * i + 7);
  const counts = Uint32Array.from({ length: 512 }, (_, i) => 1 + (i * 31) % 11);
  const wire = encodeHead({ docs, counts });
  const page = Buffer.concat([Buffer.alloc(9, 0xff), wire, Buffer.alloc(3, 0xff)]);
  const output = { docs: new Uint32Array(256), counts: new Uint32Array(512) };
  assert(decoder.decode(page, 9, 9 + wire.length, docs[0], docs[255], output));
  assert.deepEqual(output, { docs, counts });
  assert.equal(cache.retained, 65536 + 4096);
  assert(!decoder.decode(page, 9, 8 + wire.length, docs[0], docs[255], output));
  assert.deepEqual(output, { docs, counts });
  cache.clear(); assert.equal(cache.retained, 0);
  assert.equal(decoder.api, undefined);
  const tiny = new FullHeadDecoder({ ...source, cache: new PageCache(65536) });
  assert(!tiny.decode(wire, 0, wire.length, docs[0], docs[255], output));
  assert.equal(tiny.bytes.cache.retained, 0);
  assert.deepEqual(decodeHead(wire, docs[0], docs[255], {}, 0, wire.length, tiny), { docs, counts });
});

test('an old full-head read can finish but cannot recreate the cleared decoder', async () => {
  const docs = Uint32Array.from({ length: 256 }, (_, i) => i * 4 + 2);
  const counts = new Uint32Array(512).fill(1);
  const wire = encodeHead({ docs, counts });
  const cache = new PageCache(1024 * 1024);
  const bytes = new PagedBytes({ sizes: { 'postings.heads': wire.length },
    async read() { return wire; } }, cache);
  bytes.directoryScoreReservationBytes = 0;
  bytes.headDecoder = new FullHeadDecoder(bytes);
  const details = { ...meta, first: docs[0], last: docs[255], headBytes: wire.length };
  const old = cursor(bytes, details), pending = old.load();
  bytes.clear(); await pending;
  assert.deepEqual(old.block, { docs, counts }); assert.equal(cache.retained, 0);
  const current = cursor(bytes, details);
  await current.load(); assert.deepEqual(current.block, old.block);
  assert.ok(bytes.headDecoder.api); bytes.clear(); assert.equal(cache.retained, 0);
});

test('full posting heads discard prior positions and validate truncated input after reuse', () => {
  const cache = new PageCache(1024 * 1024);
  const decoder = new FullHeadDecoder({ cache, scope: 'reuse', directoryScoreReservationBytes: 0 });
  const scratch = {}, docs = Uint32Array.from({ length: 256 }, (_, i) => i + 1);
  const counts = new Uint32Array(512).fill(1), wire = encodeHead({ docs, counts });
  const read = (bytes, base) => decodeHead(bytes, base, base + 255, scratch, 0, bytes.length, decoder);
  const first = read(wire, 1);
  const offsets = Uint32Array.from({ length: 513 }, (_, i) => i);
  const points = new Uint32Array(512).fill(3);
  decodePositions(encodePositions({ counts, offsets, points }), first, scratch);
  assert.deepEqual(first.points, points);
  const second = read(wire, 1025);
  assert.equal(second.points, undefined); assert.equal(second.offsets, undefined);
  assert.equal(second.docs[0], 1025); assert.equal(second.docs[255], 1280);
  assert.throws(() => read(wire.subarray(0, wire.length - 1), 2049), /[Tt]runcated/);
  assert.deepEqual(read(wire, 1), { docs, counts });
  cache.clear(); assert.equal(cache.retained, 0);
});

test('long head ranges share ordinary pages including a short tail and retire on clear', async () => {
  const payload = Buffer.alloc(PAGE_BYTES + head.length, 37); head.copy(payload, PAGE_BYTES);
  const cache = new PageCache(1024 * 1024), calls = [], release = deferred();
  const store = {
    sizes: { 'postings.heads': payload.length },
    async read(file, at, length) {
      calls.push([file, at, length]);
      await release.promise;
      return payload.subarray(at, at + length);
    }
  };
  const bytes = Object.assign(Object.create(HybridBytes.prototype), new PagedBytes(store, cache));
  const measured = stats(), pending = bytes.headPage(0, measured);
  bytes.clear(); release.resolve();
  const held = await pending;
  assert.equal(held.length, PAGE_BYTES); assert.equal(cache.retained, 0);
  assert.equal((await bytes.headPage(0, measured)).length, PAGE_BYTES);
  const tail = bytes.page('postings.heads', 1, measured);
  assert.deepEqual(tail, head);
  assert.deepEqual(calls, Array(2).fill(['postings.heads', 0, payload.length]));
  assert.equal(measured.bytes, 2 * payload.length); assert.equal(measured.readCalls, 2);
  assert.ok(cache.retained <= cache.maxBytes);
  bytes.clear(); assert.equal(cache.retained, 0);
  assert.equal(held[0], 37); assert.deepEqual(tail, head);
});

test('recent posting probes distinguish reader scopes and vanish on replacement or clear', async () => {
  const cache = new PageCache(256 * 1024);
  function make(value) {
    return Object.assign(Object.create(HybridBytes.prototype), new PagedBytes({
      sizes: { 'postings.heads': PAGE_BYTES * 3 },
      async read(file, at, length) { return Buffer.alloc(length, value); }
    }, cache));
  }
  const a = make(4), b = make(9), counters = stats();
  const held = await a.headPage(0, counters);
  assert.equal(cache.recentHead(a.scope, 0), held);
  assert.equal(cache.recentHead(b.scope, 0), undefined);
  assert.equal(a.page('postings.heads', 1, counters)[0], 4);
  assert.equal(cache.recentHead(a.scope, 1)[0], 4);
  assert.equal((await b.page('postings.heads', 0, counters))[0], 9);
  assert.equal(a.headPage(0, counters)[0], 4);
  assert.equal(b.page('postings.heads', 0, counters)[0], 9);
  assert.equal(counters.readCalls, 2); assert.equal(counters.cacheHits, 3);
  b.clear(); assert.equal(cache.recentHead(b.scope, 0), undefined);
  assert.equal(a.headPage(0, counters), held);
  cache.set(a.scope + ':postings.heads:0', Buffer.alloc(PAGE_BYTES, 7));
  assert.equal(cache.recentHead(a.scope, 0), undefined);
  assert.equal(a.headPage(0, counters)[0], 7); assert.equal(held[0], 4);
  cache.clear(); assert.equal(cache.recentHead(a.scope, 1), undefined);
  assert.equal(cache.retained, 0);
});

test('head workspace reuses only the same immutable cache admission', () => {
  const cache = new PageCache(1024 * 1024);
  const decoder = new FullHeadDecoder({ cache, scope: 'reader', directoryScoreReservationBytes: 0 });
  const docs = Uint32Array.from({ length: 256 }, (_, i) => i * 2);
  const block = value => ({ docs, counts: new Uint32Array(512).fill(value) });
  const one = encodeHead(block(1)), two = encodeHead(block(2));
  const make = (a, b) => Buffer.concat([Buffer.alloc(7, 255), a, b, Buffer.alloc(3, 255)]);
  const out = { docs: new Uint32Array(256), counts: new Uint32Array(512) };
  const key = 'reader:postings.heads:0';
  const page = cache.set(key, make(one, two), 'reader', 0);
  const read = (bytes, at, length) => decoder.decode(bytes, at, at + length, 0, 510, out);
  assert(read(page, 7, one.length)); assert.deepEqual(out, block(1));
  assert(!read(page, 7, one.length - 1));
  assert(!read(page, 7, one.length + 1));
  assert(read(page, 7 + one.length, two.length)); assert.deepEqual(out, block(2));
  assert(read(one, 0, one.length)); assert.deepEqual(out, block(1));
  const replacement = cache.set(key, make(two, one), 'reader', 0);
  assert(read(replacement, 7, two.length)); assert.deepEqual(out, block(2));
  assert(read(page, 7, one.length)); assert.deepEqual(out, block(1));
  assert(read(replacement, 7, two.length)); assert.deepEqual(out, block(2));
  cache.clear();
  assert.equal(cache.retained, 0);
  assert(read(one, 0, one.length)); assert.deepEqual(out, block(1));
  cache.clear();
});

test('short reads at the end of a third posting page preserve both live slots', () => {
  const cache = new PageCache(1024 * 1024);
  const decoder = new FullHeadDecoder({ cache, scope: 'tail', directoryScoreReservationBytes: 0 });
  const docs = Uint32Array.from({ length: 256 }, (_, i) => i * 2);
  const out = { docs: new Uint32Array(256), counts: new Uint32Array(512) };
  const key = i => 'tail:postings.heads:' + i;
  const add = (i, at, value) => {
    const counts = new Uint32Array(512).fill(value), wire = encodeHead({ docs, counts });
    const data = Buffer.alloc(PAGE_BYTES, 255);
    assert(at + wire.length <= data.length);
    wire.copy(data, at);
    cache.set(key(i), data, 'tail', i);
    return () => {
      const bytes = cache.get(key(i)), end = at + wire.length;
      assert(!decoder.decode(bytes, at, end - 1, 0, 510, out));
      assert(decoder.decode(bytes, at, end, 0, 510, out));
      assert.deepEqual(out, { docs, counts });
    };
  };
  const first = add(0, 0, 1), second = add(1, 9, 2);
  first(); second();
  const slots = () => [decoder.cachedSerial, decoder.secondSerial];
  const original = slots();
  assert(original[0] && original[1] && original[0] !== original[1]);
  const tail = add(2, 6144, 3);
  for (const read of [tail, first, tail, second]) {
    read(); assert.deepEqual(slots(), original);
  }
  const replacement = add(2, 7500, 4);
  replacement(); assert.deepEqual(slots(), original);
  cache.clear(); assert.equal(cache.retained, 0);
});

test('alternating cached heads remain exact after an oversized private extent', () => {
  const cache = new PageCache(1024 * 1024);
  const decoder = new FullHeadDecoder({ cache, scope: 'r', directoryScoreReservationBytes: 0 });
  const docs = Uint32Array.from({ length: 256 }, (_, i) => i * 2);
  const out = { docs: new Uint32Array(256), counts: new Uint32Array(512) };
  for (let i = 0; i < 3; i++) {
    const wire = encodeHead({ docs, counts: new Uint32Array(512).fill(i + 1) });
    cache.set('r:postings.heads:' + i, wire, 'r', i);
  }
  for (const i of [0, 1, 0, 1, 2, 1, 2, 0]) {
    const wire = cache.get('r:postings.heads:' + i);
    assert(decoder.decode(wire, 0, wire.length, 0, 510, out));
    assert.deepEqual(out.counts, new Uint32Array(512).fill(i + 1));
    if (i === 2) assert(!decoder.decode(Buffer.alloc(8000), 0, 8000, 0, 510, out));
  }
  cache.clear(); assert.equal(cache.retained, 0);
});

test('head cache retains exact immutable backing and copies oversized adapter views', async () => {
  const cache = new PageCache(128 * 1024);
  const exact = Buffer.allocUnsafeSlow(PAGE_BYTES).fill(1);
  const large = Buffer.allocUnsafeSlow(4 * PAGE_BYTES).fill(2);
  const bytes = new PagedBytes({ sizes: { 'postings.heads': 2 * PAGE_BYTES },
    async read(name, offset) { return offset === 0 ? exact : large.subarray(0, PAGE_BYTES); },
  }, cache);
  const a = await bytes.page('postings.heads', 0);
  assert.strictEqual(a.buffer, exact.buffer);
  assert.notStrictEqual(a, exact);
  assert(cache.retained >= PAGE_BYTES + 272);
  const b = await bytes.page('postings.heads', 1);
  assert.notStrictEqual(b.buffer, large.buffer);
  assert.strictEqual(bytes.page('postings.heads', 0), a);
  assert(cache.retained <= cache.maxBytes);
  bytes.clear(); assert.equal(cache.retained, 0);
  assert.equal(a[0], 1); assert.equal(b[0], 2);
  const tiny = new PageCache(PAGE_BYTES);
  assert.equal(tiny.admitHead('test', exact, 'scope', 0), undefined);
  assert.equal(tiny.retained, 0);
});

test('both eviction orders preserve a paired immutable backing until the last view leaves', async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const cache = new PageCache(256 * 1024);
    const payload = Buffer.allocUnsafeSlow(PAGE_BYTES + 193).fill(31);
    payload.fill(47, PAGE_BYTES);
    let calls = 0;
    const bytes = Object.assign(Object.create(HybridBytes.prototype), new PagedBytes({
      sizes: { 'postings.heads': payload.length },
      async read() { calls++; return payload; },
    }, cache));
    const first = await bytes.headPage(0), second = bytes.page('postings.heads', 1);
    assert.equal(calls, 1);
    assert.strictEqual(first.buffer, payload.buffer);
    assert.strictEqual(second.buffer, payload.buffer);
    assert.equal(second.length, 193);
    assert(cache.retained >= payload.length + 544 && cache.retained < payload.length + 1024);
    const key = n => bytes.scope + ':postings.heads:' + n;
    cache.remove(key(order[0]));
    assert(cache.retained >= payload.length + 272);
    assert.strictEqual(cache.get(key(order[1])), [first, second][order[1]]);
    cache.remove(key(order[1]));
    assert.equal(cache.retained, 0);
    assert.equal(first.at(-1), 31); assert.equal(second.at(-1), 47);
  }
});

import { HybridMetadata } from '../src/fulltext/runtime/hybrid-storage.mjs';

test('a complete short list crossing a page shares one exact range and observes clear', async () => {
  const latter = { ...block, docs: Uint32Array.of(17, 20, 25) };
  const second = encodeHead(latter), length = head.length + second.length;
  // Cover the range policy when heads are larger than the cache share.
  const start = PAGE_BYTES - 1, data = Buffer.alloc(8 * PAGE_BYTES, 0xff);
  head.copy(data, start); second.copy(data, start + head.length);
  const frame = Buffer.alloc(16 + 2 * 48);
  frame.writeUInt32LE(3, 0); frame.writeUInt32LE(2, 4);
  for (let i = 0; i < 2; i++) {
    const at = 16 + 48 * i;
    frame.writeUInt32LE(1 + 16 * i, at); frame.writeUInt32LE(9 + 16 * i, at + 4);
    frame.writeDoubleLE(start + (i ? head.length : 0), at + 8);
    frame.writeUInt32LE(i ? second.length : head.length, at + 16);
    frame.writeDoubleLE(1, at + 32);
  }
  for (const suspend of [false, true]) {
    const calls = [], cache = new PageCache(65536);
    const bytes = Object.assign(Object.create(HybridBytes.prototype), new PagedBytes({
      sizes: { 'postings.heads': data.length },
      async read(name, at, size) {
        calls.push([name, at, size]); return data.subarray(at, at + size);
      },
    }, cache));
    const metadata = Object.assign(Object.create(HybridMetadata.prototype), {
      bytes: { page() { return suspend ? Promise.resolve(frame) : frame; } },
    });
    const create = () => HybridTextReader.prototype.createCursor.call({
      bytes, metadata, manifest: { documents: 32 },
    }, { df: 6, firstBlock: 0, blocks: 2, maxScore: 1 }, stats());
    const stale = create(); await stale.initialize();
    const pending = stale.load(); bytes.clear(); await pending; assertHead(stale);
    assert.equal(cache.entries.size, 0);
    const active = create(); await active.initialize(); await active.load(); assertHead(active);
    await active.seek(17); assert.equal(active.load(), undefined);
    assert.deepEqual(active.block.docs, latter.docs); assert.equal(active.stats.postingBytes, length);
    assert.deepEqual(calls, Array.from({ length: 2 }, () => ['postings.heads', start, length]));
    assert(cache.retained <= cache.maxBytes);
    cache.clear(); assert.equal(cache.retained, 0);
  }
});

test('short lists share a single page on a small stream and use exact spans under pressure', async () => {
  const data = Buffer.alloc(PAGE_BYTES * 2, 0xff);
  const offsets = [19, 4096], frame = Buffer.alloc(16 + 2 * 48);
  frame.writeUInt32LE(3, 0); frame.writeUInt32LE(2, 4);
  for (let i = 0; i < offsets.length; i++) {
    head.copy(data, offsets[i]);
    const at = 16 + i * 48;
    frame.writeUInt32LE(1, at); frame.writeUInt32LE(9, at + 4);
    frame.writeDoubleLE(offsets[i], at + 8); frame.writeUInt32LE(head.length, at + 16);
    frame.writeDoubleLE(1, at + 32);
  }
  for (const fits of [false, true]) {
    const cache = new PageCache((fits ? 8 : 2) * PAGE_BYTES), calls = [];
    const bytes = Object.assign(Object.create(HybridBytes.prototype), new PagedBytes({
      sizes: { 'postings.heads': data.length },
      async read(name, offset, length) {
        assert.equal(name, 'postings.heads'); calls.push([offset, length]);
        return data.subarray(offset, offset + length);
      },
    }, cache));
    const metadata = Object.assign(Object.create(HybridMetadata.prototype), { bytes: { page: () => frame } });
    for (let round = 0; round < 2; round++) {
      for (const firstBlock of [0, 1, 0, 1]) {
        const value = HybridTextReader.prototype.createCursor.call({ bytes, metadata,
          manifest: { documents: 32 } }, { df: 3, firstBlock, blocks: 1 }, stats());
        await value.initialize(); await value.load(); assertHead(value);
        assert(cache.retained <= cache.maxBytes);
      }
      assert.deepEqual(calls, fits ? [[0, PAGE_BYTES]] : offsets.map(at => [at, head.length]));
      calls.length = 0; bytes.clear(); assert.equal(cache.retained, 0);
    }
  }
});

test('directory offsets survive restarts, partial groups, payload resets and noncontiguous pages', async () => {
  const count = 2067, cut = 2021;
  for (const gap of [0, 11, 2065]) {
    const sizes = [1, PAGE_BYTES, 4096, 4097, 255, 256, 8191, 2];
    const lengthAt = i => i < 8 || i >= count - 3 ? sizes[i % sizes.length] : 1 + i % 3;
    const offsets = Buffer.alloc(count * 16), pages = Buffer.alloc(count * 4 + 11 * PAGE_BYTES);
    const starts = [];
    let position = 0;
    for (let i = 0; i < count; i++) {
      if (i === cut) position = 0;
      if (i === 2048) position += 7; // independent first anchor of the next range
      if (gap && i === gap) position++;
      const length = lengthAt(i);
      starts.push(position);
      offsets.writeUInt32LE(position, i * 16);
      offsets.writeUInt32LE(length, i * 16 + 8);
      offsets.writeUInt32LE(length, i * 16 + 12);
      position += length;
    }
    const metadata = ['terms.bin', 'lexicon.bin', 'identities.bin', 'blocks.bin', 'documents.bin']
      .map((name, i) => ({ name, firstSlot: 0, pageCount: i ? 0 : count }));
    const manifest = { format: 'private-compact-fts-descriptors-1', identityEncoding: 'json-string-v1',
      pages: { maximumDecodedBytes: PAGE_BYTES, directorySlotBytes: 16 }, payload: { bytes: pages.length },
      directory: { bytes: offsets.length }, metadata };
    const calls = [], files = { 'metadata.pages': pages, 'metadata.offsets': offsets };
    const cache = new PageCache(256 * 1024), bytes = new CompactBytes({
      sizes: { 'metadata.pages': pages.length, 'metadata.offsets': offsets.length },
      async read(name, from, size) {
        if (name === 'metadata.pages') calls.push([from, size]);
        return files[name].subarray(from, from + size);
      }
    }, manifest, cache);
    const selected = [10, 0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 15, 16, cut - 1, cut, cut + 1, 2047, 2048, 2049, 2064, 2065, 2066];
    for (const i of selected) await bytes.page('terms.bin', i, stats());
    assert.deepEqual(calls, selected.map(i => [starts[i], lengthAt(i)]));
    assert.equal(bytes.transport.directoryLoads, Number(!gap));
    assert.equal(bytes.transport.directoryAllocations, 1);
    assert.equal(cache.reservedBytes, bytes.transport.directoryRetainedBytes);
    if (gap) assert.equal(cache.reservedBytes, 0);
    else {
      assert.equal(bytes.transport.directoryAllocatedBytes, Math.ceil(3.5 * count) + 4 * Math.ceil(count / 16));
      assert(cache.reservedBytes > 0 && cache.reservedBytes < count * 5);
    }
    bytes.clear(); assert.equal(cache.retained, 0);
  }
});

import { readVarint } from '../src/fulltext/runtime/descriptor-codec.mjs';

test('descriptor integers consume the exact column prefix through the high unsigned word', () => {
  for (const value of [0, 1, 127, 128, 129, 16383, 16384, 2097151, 2097152, 268435455, 268435456,
    0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff]) {
    const bytes = Buffer.alloc(16, 13);
    let n = value, end = 3;
    while (n >= 128) {
      bytes[end++] = (n & 127) | 128;
      n = Math.floor(n / 128);
    }
    bytes[end++] = n;
    for (let stop = 3; stop < end; stop++) {
      const part = { at: 3, end: stop };
      assert.throws(() => readVarint(bytes, part), /Truncated compact integer/);
      assert.equal(part.at, stop);
    }
    const cursor = { at: 3, end: end + 1 };
    assert.equal(readVarint(bytes, cursor), value);
    assert.equal(cursor.at, end);
    assert.equal(readVarint(bytes, cursor), 13);
    assert.equal(cursor.at, end + 1);
  }
  for (const final of [16, 127, 128, 255]) {
    const cursor = { at: 0, end: 6 };
    assert.throws(() => readVarint(Buffer.from([255, 255, 255, 255, final, 0]), cursor),
      /Compact integer exceeds u32/);
    assert.equal(cursor.at, 5);
  }
  for (let count = 1; count <= 5; count++) {
    const bytes = Buffer.alloc(count, 128); bytes[count - 1] = 0;
    const cursor = { at: 0, end: count };
    assert.equal(readVarint(bytes, cursor), 0);
    assert.equal(cursor.at, count);
  }
});


test('concurrent directory lookups use only complete spans and remain independent across clear or failure',
  { timeout: 10000 }, async () => {
  for (const mode of ['complete', 'clear', 'fail', 'wide']) {
    const count = mode === 'wide' ? 24577 : 4097, offsets = Buffer.alloc(count * 16);
    const pages = Buffer.alloc(count);
    for (let i = 0; i < count; i++) {
      offsets.writeUInt32LE(i, i * 16);
      offsets.writeUInt32LE(1, i * 16 + 8);
      offsets.writeUInt32LE(1, i * 16 + 12);
      pages[i] = i % 251;
    }
    const metadata = ['terms.bin', 'lexicon.bin', 'identities.bin', 'blocks.bin', 'documents.bin']
      .map((name, i) => ({ name, firstSlot: 0, pageCount: i ? 0 : count }));
    const manifest = { format: 'private-compact-fts-descriptors-1', identityEncoding: 'json-string-v1',
      pages: { maximumDecodedBytes: PAGE_BYTES, directorySlotBytes: 16 }, payload: { bytes: pages.length },
      directory: { bytes: offsets.length }, metadata };
    // A fixed position page needs its successor, across a raw page
    // boundary. The following group switches to a separate payload.
    metadata[4] = { name: 'documents.bin', firstSlot: 2559, pageCount: 2, fixedPages: true,
      payloadFile: 'position.pages', decodedBytes: PAGE_BYTES + 1 };
    const position = Buffer.alloc(PAGE_BYTES + 1, 77);
    offsets.writeUInt32LE(0, 2559 * 16);
    offsets.writeUInt32LE(PAGE_BYTES, 2559 * 16 + 8);
    offsets.writeUInt32LE(PAGE_BYTES, 2559 * 16 + 12);
    offsets.writeUInt32LE(PAGE_BYTES, 2560 * 16);
    for (let i = 2561; i < 2576; i++) offsets.writeUInt32LE(i - 2561, i * 16);
    const calls = [], entered = deferred(), gate = deferred(), cache = new PageCache(256 * 1024);
    const bytes = new CompactBytes({
      sizes: { 'metadata.pages': pages.length, 'metadata.offsets': offsets.length,
        'position.pages': position.length },
      async read(name, from, size) {
        if (name === 'metadata.pages') return pages.subarray(from, from + size);
        if (name === 'position.pages') return position.subarray(from, from + size);
        calls.push([from, size]);
        if (mode === 'fail' && from === 2559 * 16 && size === 32)
          return offsets.subarray(from, from + size - 1);
        if (from === 32768 && size === 32768) {
          entered.resolve(); await gate.promise;
          if (mode === 'fail') throw new Error('late directory failure');
        }
        return offsets.subarray(from, from + size);
      }
    }, manifest, cache);
    const pending = bytes.page('terms.bin', 0, stats());
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('missing pause'))]);
      const held = await bytes.page('terms.bin', 2047, stats());
      assert.equal(held[0], 2047 % 251);
      assert.deepEqual(calls, [[0, 32768], [32768, 32768]]);
      const later = await bytes.page('terms.bin', 2049, stats());
      assert.equal(later[0], 2049 % 251);
      assert.deepEqual(calls.at(-1), [2049 * 16, 16]);
      const cross = bytes.page('documents.bin', 0, stats());
      if (mode === 'fail') await assert.rejects(cross, /Incomplete compact directory interval/);
      else assert.deepEqual(await cross, position.subarray(0, PAGE_BYTES));
      assert.deepEqual(calls.at(-1), [2559 * 16, 32]);
      if (mode === 'clear') {
        bytes.clear();
        assert(cache.reservedBytes > 0);
        assert.equal((await bytes.page('terms.bin', 19, stats()))[0], 19);
        assert.deepEqual(calls.at(-1), [0, PAGE_BYTES]);
      }
      gate.resolve();
      if (mode === 'fail') await assert.rejects(pending, /late directory failure/);
      else assert.equal((await pending)[0], 0);
      if (mode === 'wide') {
        let through = 65536;
        const limit = 32 * PAGE_BYTES;
        for (const [from, size] of calls.slice(4)) {
          assert.equal(from, through);
          assert.equal(size, Math.min(limit, offsets.length - from));
          through += size;
        }
        assert.equal(through, offsets.length);
        const before = calls.length;
        const last = await bytes.page('terms.bin', count - 1, stats());
        assert.equal(last[0], (count - 1) % 251);
        assert.equal(calls.length, before);
      }
      const completed = mode === 'complete' || mode === 'wide';
      assert.equal(bytes.transport.directoryLoads, Number(completed));
      assert.equal(cache.reservedBytes > 0, completed);
      assert.equal(held[0], 2047 % 251);
      assert.equal(later[0], 2049 % 251);
      if (mode === 'wide') {
        bytes.clear(); calls.length = 0;
        assert.equal((await bytes.page('terms.bin', count - 1, stats()))[0], (count - 1) % 251);
        assert.deepEqual(calls, [[0, 32768], [32768, 32768], [65536, 65536],
          [131072, 131072], [262144, 131088]]);
        assert.equal(bytes.transport.directoryLoads, 2);
      }
    } finally { gate.resolve(); await Promise.allSettled([pending]); bytes.clear(); }
    assert.equal(cache.retained, 0);
  }
});

test('one private head allocation keeps disjoint columns across growth and short tails', () => {
  const cache = new PageCache(1024 * 1024);
  const decoder = new FullHeadDecoder({ cache, scope: 'joined', directoryScoreReservationBytes: 0 });
  const scratch = {}, other = {};
  let capacity = 0, full;
  for (const rows of [3, 127, 255, 256, 2, 256, 7, 256]) {
    const docs = Uint32Array.from({ length: rows }, (_, i) => 0xffffff00 + i);
    const counts = Uint32Array.from({ length: rows * 2 }, (_, i) => i % 2 ? i + 1 : 0);
    const wire = encodeHead({ docs, counts });
    const result = decodeHead(wire, docs[0], docs.at(-1), scratch, 0, wire.length, decoder);
    capacity = Math.max(capacity, rows);
    assert.equal(scratch.charge, capacity * 12 + 256);
    assert.deepEqual(result.docs, docs); assert.deepEqual(result.counts, counts);
    assert.strictEqual(result.docs.buffer, result.counts.buffer);
    assert.equal(result.docs.buffer.byteLength, capacity * 12);
    assert.equal(result.docs.byteOffset, capacity * 8); assert.equal(result.counts.byteOffset, 0);
    if (capacity === 256) {
      full ??= result.docs.buffer;
      assert.strictEqual(result.docs.buffer, full);
    }
    const peer = decodeHead(wire, docs[0], docs.at(-1), other);
    assert.notStrictEqual(result.docs.buffer, peer.docs.buffer);
    peer.counts.fill(0); result.docs[0] = 0;
    assert.deepEqual(peer.docs, docs); assert.deepEqual(result.counts, counts);
    cache.clear();
  }
});

test('idle head columns transfer once without displacing pages or crossing clear', () => {
  const cache = new PageCache(8192);
  const bytes = { cache, scope: 'test', current: (epoch, token) => epoch === 0 && token === cache.epoch };
  const completed = new CompletedHeads(bytes);
  const fresh = () => ({ docs: new Uint32Array(256), counts: new Uint32Array(512) });
  const input = fresh(), query = { epoch: 0, cacheEpoch: 0, columns: [input] };
  const held = cache.set('test:page', Buffer.alloc(4920, 7));
  completed.save(query);
  assert.equal(cache.reservedBytes, 0); assert.strictEqual(cache.get('test:page'), held);
  cache.remove('test:page');
  cache.clear(); query.cacheEpoch = cache.epoch;
  completed.save(query); assert.equal(cache.reservedBytes, 3840);
  const active = {}, second = {};
  completed.take(active); completed.take(second);
  assert.strictEqual(active.docs, input.docs); assert.strictEqual(active.counts, input.counts);
  assert.equal(second.docs, undefined); assert.equal(cache.retained, 0);
  active.docs.fill(7);
  completed.save({ ...query, columns: [fresh()] });
  assert(cache.retained <= cache.maxBytes); cache.clear();
  assert.equal(cache.retained, 0); assert.equal(active.docs[255], 7);
  completed.save(query); completed.take(second);
  assert.equal(second.docs, undefined); assert.equal(cache.retained, 0);
});

test('compact key probes restart their own mixed-width column across pending comparisons', async () => {
  const { encodeLeaf } = await import('../src/fulltext/runtime/descriptor-codec.mjs');
  const { CompactMetadata } = await import('../src/fulltext/runtime/compact-storage.mjs');
  const raw = Buffer.alloc(8192), count = 170, rows = [], byOffset = new Map();
  raw.writeUInt32LE(count, 4);
  let offset = 2 ** 32 + 3, block = 21;
  for (let i = 0; i < count; i++) {
    const at = 16 + i * 48, length = [3, 127, 128, 16383, 16384][i % 5];
    const term = String(i).padStart(3, '0'), blocks = i % 3 ? 1 : 2;
    raw.writeDoubleLE(offset, at); raw.writeUInt32LE(length, at + 8);
    raw.writeUInt32LE(257 + i, at + 12); raw.writeUInt32LE(block, at + 16);
    raw.writeUInt32LE(blocks, at + 20); raw.writeDoubleLE(i + 0.25, at + 24);
    rows.push({ term, df: 257 + i, firstBlock: block, blocks, maxScore: blocks === 1 ? undefined : i + 0.25 });
    byOffset.set(offset, { length, term }); offset += length; block += blocks;
  }
  const page = encodeLeaf(raw, Buffer.alloc(8192));
  const reader = { manifest: { rootPage: 0 }, bytes: { page: () => page },
    termKey(at, size) {
      const row = byOffset.get(at); assert(row); assert.equal(size, row.length);
      return at % 2 ? Promise.resolve(row.term) : row.term;
    } };
  await Promise.all([0, 1, 42, 84, 85, 129, 168, 169].map(async i => {
    const counters = {};
    assert.deepEqual(await CompactMetadata.prototype.term.call(reader, rows[i].term, counters), rows[i]);
    let lo = 0, hi = count, inspected = 0;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1; inspected += mid + 1;
      if (mid < i) lo = mid + 1; else hi = mid;
    }
    assert.equal(counters.compactLeafKeyRowsScanned, inspected);
    assert.equal(counters.compactLeafFieldRowsScanned, i + 1);
  }));
  for (const missing of ['!', '084a', '999'])
    assert.equal(await CompactMetadata.prototype.term.call(reader, missing, {}), undefined);
});

test('selected compact leaf keys require only the original lower-bound comparisons', async () => {
  const { encodeLeaf } = await import('../src/fulltext/runtime/descriptor-codec.mjs');
  const { CompactMetadata } = await import('../src/fulltext/runtime/compact-storage.mjs');
  const raw = Buffer.alloc(8192), keys = ['alpha', 'bravo', 'delta', 'omega', 'ไทย', '🪴'];
  raw.writeUInt32LE(keys.length, 4);
  const atKey = new Map();
  let offset = 3000000000;
  for (let i = 0; i < keys.length; i++) {
    const at = 16 + i * 48, length = Buffer.byteLength(keys[i]);
    raw.writeDoubleLE(offset, at); raw.writeUInt32LE(length, at + 8);
    raw.writeUInt32LE(8, at + 12); raw.writeUInt32LE(i, at + 16); raw.writeUInt32LE(1, at + 20);
    atKey.set(offset, i); offset += length;
  }
  const page = encodeLeaf(raw, Buffer.alloc(8192));
  await Promise.all([...keys, 'a', 'charlie', '😀', '🪴s'].map(async term => {
    const visits = [], stats = {};
    const reader = { manifest: { rootPage: 0 }, bytes: { page: () => page },
      async termKey(at, length) {
        const i = atKey.get(at);
        assert(!visits.includes(i)); visits.push(i);
        assert.equal(length, Buffer.byteLength(keys[i]));
        await Promise.resolve();
        return keys[i];
      } };
    const result = await CompactMetadata.prototype.term.call(reader, term, stats);
    const at = keys.indexOf(term);
    if (at < 0) assert.equal(result, undefined);
    else { assert.equal(result.term, term); assert.equal(result.firstBlock, at); }
    assert.equal(stats.compactLeafKeyRowsScanned, visits.reduce((n, i) => n + i + 1, 0));
  }));
});

test('branch comparisons can supply an exact repeated range only within this lookup', async () => {
  const { encodeLeaf } = await import('../src/fulltext/runtime/descriptor-codec.mjs');
  const { CompactMetadata } = await import('../src/fulltext/runtime/compact-storage.mjs');
  for (const [offset, length] of [[91, 4], [91, 3], [100, 4]]) {
    const branch = Buffer.alloc(8192), raw = Buffer.alloc(8192);
    branch.writeUInt32LE(1, 0); branch.writeUInt32LE(1, 4);
    branch.writeDoubleLE(91, 16); branch.writeUInt32LE(4, 24); branch.writeUInt32LE(1, 28);
    raw.writeUInt32LE(1, 4); raw.writeDoubleLE(offset, 16); raw.writeUInt32LE(length, 24);
    raw.writeUInt32LE(5, 28); raw.writeUInt32LE(1, 36);
    const leaf = encodeLeaf(raw, Buffer.alloc(8192));
    const exact = offset === 91 && length === 4;
    const reader = { manifest: { rootPage: 0 }, bytes: { page: async (_, n) => n ? leaf : branch },
      async termKey(at, size) { calls++; return at === 91 && size === 4 ? 'cats' : size === 3 ? 'cat' : 'cart'; } };
    let calls = 0;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const stats = {};
      const result = await CompactMetadata.prototype.term.call(reader, 'cats', stats);
      assert.equal(result?.term, exact ? 'cats' : undefined);
      assert.equal(calls, attempt * (exact ? 1 : 2));
      assert.equal(stats.compactLeafKeyRowsScanned, 1);
    }
  }
});

test('branch separators sharing a term page preserve every lower bound', async () => {
  const { encodeLeaf } = await import('../src/fulltext/runtime/descriptor-codec.mjs');
  const { CompactMetadata } = await import('../src/fulltext/runtime/compact-storage.mjs');
  for (const stride of [1024, 2701, 8193]) {
    const branch = Buffer.alloc(PAGE_BYTES), leaves = [branch], labels = new Map();
    const count = 29, label = i => String(i * 2).padStart(3, '0');
    branch.writeUInt32LE(1, 0); branch.writeUInt32LE(count, 4);
    for (let i = 0; i < count; i++) {
      const at = 16 + i * 16, offset = PAGE_BYTES - 1 + i * stride;
      labels.set(offset, label(i));
      branch.writeDoubleLE(offset, at); branch.writeUInt32LE(3, at + 8); branch.writeUInt32LE(i + 1, at + 12);
      const raw = Buffer.alloc(PAGE_BYTES);
      raw.writeUInt32LE(1, 4); raw.writeDoubleLE(offset, 16); raw.writeUInt32LE(3, 24);
      raw.writeUInt32LE(i + 1, 28); raw.writeUInt32LE(1, 36);
      leaves.push(encodeLeaf(raw, Buffer.alloc(PAGE_BYTES)));
    }
    for (let i = 0; i <= 2 * count; i++) {
      let chosen = 0, probes = 0;
      const reader = { manifest: { rootPage: 0 },
        bytes: { page: async (_, n) => { chosen = n; return leaves[n]; } },
        termKey(at) { probes++; return probes % 2 ? labels.get(at) : Promise.resolve(labels.get(at)); } };
      const query = label(i / 2), stats = {};
      const result = await CompactMetadata.prototype.term.call(reader, query, stats);
      const want = Math.ceil(i / 2);
      assert.equal(chosen, want < count ? want + 1 : 0);
      assert.equal(result?.term, want < count && !(i % 2) ? query : undefined);
      assert.equal(stats.compactLeafKeyRowsScanned ?? 0, chosen ? 1 : 0);
      assert.ok(probes <= count);
    }
  }
});

test('spare ordinal storage holds only live posting inputs within one decoder page', () => {
  const cache = new PageCache(1024 * 1024), scope = 'banks';
  const decoder = new FullHeadDecoder({ cache, scope, directoryScoreReservationBytes: 0 });
  const docs = Uint32Array.from({ length: 256 }, (_, i) => 2 * i);
  const output = { docs: new Uint32Array(256), counts: new Uint32Array(512) };
  const slots = 3, key = n => scope + ':postings.heads:' + n;
  function add(n, version) {
    const counts = new Uint32Array(512).fill(version);
    const wire = encodeHead({ docs, counts });
    const raw = Buffer.alloc(PAGE_BYTES);
    wire.copy(raw, 73); wire.copy(raw, PAGE_BYTES - wire.length);
    cache.set(key(n), raw, scope, n);
    return atEnd => {
      const bytes = cache.get(key(n)), start = atEnd ? PAGE_BYTES - wire.length : 73;
      assert(!decoder.decode(bytes, start, start + wire.length - 1, 0, 510, output));
      assert(decoder.decode(bytes, start, start + wire.length, 0, 510, output));
      assert.deepEqual(output, { docs, counts });
    };
  }
  const calls = Array.from({ length: slots }, (_, n) => add(n, n + 1));
  for (const use of calls) use(false);
  assert.equal(decoder.api.memory.buffer.byteLength, 65536);
  assert.equal(decoder.extra.byteLength, (slots - 2) * PAGE_BYTES);
  const held = [decoder.cachedSerial, decoder.secondSerial, decoder.thirdSerial];
  assert.equal(new Set(held).size, slots);
  for (const use of calls) use(true);
  assert.deepEqual([decoder.cachedSerial, decoder.secondSerial, decoder.thirdSerial], held);
  calls[0](true);
  add(slots - 1, 101)(false);
  assert.equal(decoder.cachedSerial, held[0]);
  assert.notEqual(decoder.secondSerial, held[1]);
  assert.equal(decoder.thirdSerial, held[2]);
  for (const use of calls.slice(0, -1)) use(false);
  cache.clear();
  assert.equal(decoder.extra, undefined);
  assert.equal(decoder.thirdSerial, undefined);
  assert.equal(cache.retained, 0);
});

test('independent term pages release all backing and never borrow reusable scratch', async () => {
  const { deflateRawSync } = await import('node:zlib');
  const { SynchronousMetadataInflater } = await import('../src/fulltext/runtime/synchronous-metadata-inflater.mjs');
  const expected = [Buffer.alloc(PAGE_BYTES, 97), Buffer.alloc(PAGE_BYTES, 100)];
  const packed = expected.map(value => deflateRawSync(value));
  const offsets = Buffer.alloc(32), payload = Buffer.concat(packed);
  for (let i = 0; i < 2; i++) {
    offsets.writeUInt32LE(i ? packed[0].length : 0, i * 16);
    offsets.writeUInt32LE(packed[i].length, i * 16 + 8);
    offsets.writeUInt32LE(0x80000000 + PAGE_BYTES, i * 16 + 12);
  }
  const metadata = ['terms.bin', 'lexicon.bin', 'identities.bin', 'blocks.bin', 'documents.bin']
    .map((name, i) => ({ name, firstSlot: 0, pageCount: i ? 0 : 2 }));
  const manifest = { format: 'private-compact-fts-descriptors-1', identityEncoding: 'json-string-v1',
    pages: { maximumDecodedBytes: PAGE_BYTES, directorySlotBytes: 16 }, payload: { bytes: payload.length },
    directory: { bytes: offsets.length }, metadata };
  const cache = new PageCache(256 * 1024), reads = [], bytes = new CompactBytes({
    sizes: { 'metadata.pages': payload.length, 'metadata.offsets': offsets.length },
    async read(name, at, length) {
      if (name === 'metadata.pages') reads.push(at);
      const value = (name === 'metadata.pages' ? payload : offsets).subarray(at, at + length);
      return new Uint8Array(value);
    }
  }, manifest, cache);
  bytes.metadataInflater = new SynchronousMetadataInflater(cache, bytes.scope);
  const key = bytes.scope + ':compact:terms.bin:0';
  const one = await bytes.page('terms.bin', 0, stats());
  assert.equal(one.buffer.byteLength, PAGE_BYTES);
  assert.notStrictEqual(one.buffer, bytes.metadataInflater.current.output.buffer);
  assert(!cache.entries.has(key));
  assert.deepEqual(cache.get(key + ':deflate'), packed[0]);
  assert.deepEqual(await bytes.page('terms.bin', 1, stats()), expected[1]);
  assert.deepEqual(one, expected[0]);
  assert.deepEqual(await bytes.page('terms.bin', 0, stats()), expected[0]);
  assert.deepEqual(reads, [0, packed[0].length]);
  assert(!cache.entries.has(key + ':deflate'));
  assert.equal(bytes.transport.payloadReads, 2);
  assert.equal(bytes.transport.inflates, 3);
  const item = cache.entries.get(key), charge = cache.retained;
  assert.equal(item.slab.refs, 1);
  assert(charge <= cache.maxBytes);
  cache.remove(key);
  assert.equal(charge - cache.retained, PAGE_BYTES + item.charge);
  bytes.clear(); assert.equal(cache.retained, 0);
  assert.deepEqual(one, expected[0]);
  const short = await bytes.range('terms.bin', PAGE_BYTES - 3, 3, stats());
  assert.equal(short.buffer.byteLength, 3);
  assert.deepEqual(short, expected[0].subarray(-3));
  assert.deepEqual(cache.get(key + ':deflate'), packed[0]);
  assert.equal((await bytes.range('terms.bin', PAGE_BYTES - 2, 5, stats())).toString(), 'aaddd');
  assert.equal((await bytes.range('terms.bin', 7, 2, stats())).toString(), 'aa');
  assert(!cache.entries.has(key + ':deflate'));
  assert.deepEqual(cache.get(key), expected[0]);
  bytes.clear();
  const pendingKey = bytes.range('terms.bin', 4, 7, stats());
  bytes.clear();
  assert.equal((await pendingKey).toString(), 'aaaaaaa');
  assert.equal(cache.retained, 0);
  assert.equal(short.toString(), 'aaa');
});

test('compact leaf and block views reject decreasing and out-of-page column limits', async () => {
  const { leafView, blockView } = await import('../src/fulltext/runtime/descriptor-codec.mjs');
  for (const view of [leafView, blockView]) {
    const leaf = view === leafView;
    const raw = Buffer.alloc(leaf ? 44 : 52);
    raw.writeUInt32LE(leaf ? 0 : 2, 0);
    raw.writeUInt32LE(1, 4);
    const limits = [35, 38, 41, 44];
    for (let i = 0; i < limits.length; i++) raw.writeUInt16LE(limits[i], 24 + 2 * i);
    assert.equal(view(raw).count, 1);
    for (let i = 0; i < limits.length; i++) {
      for (const bad of [i ? limits[i - 1] - 1 : 31, raw.length + 1]) {
        const page = Buffer.from(raw);
        page.writeUInt16LE(bad, 24 + 2 * i);
        assert.throws(() => view(page), /Invalid compact column boundary/);
      }
    }
    raw.writeUInt16LE(43, 30);
    assert.throws(() => view(raw), leaf ? /trailing bytes/ : /score length/);
  }
});

test('recent spans require both coordinates and a live admission in the same scope', async () => {
  const cache = new PageCache(1024 * 1024);
  let reads = 0;
  const reader = () => Object.assign(Object.create(HybridBytes.prototype), new PagedBytes({
    sizes: { 'postings.heads': 4 * PAGE_BYTES },
    async read(name, start, size) {
      assert.equal(name, 'postings.heads'); return Buffer.alloc(size, ++reads);
    },
  }, cache));
  const a = reader(), b = reader(), log = stats();
  const held = await a.listSpan(0, 42, log);
  assert.equal(held[0], 1);
  assert.equal(cache.recentHead(a.scope, 0), undefined);
  assert.equal(cache.recentSpan(b.scope, 0, 42), undefined);
  assert.equal(cache.recentSpan(a.scope, 1, 42), undefined);
  assert.equal(cache.recentSpan(a.scope, 0, 43), undefined);
  assert.equal((await a.listSpan(0, 43, log))[0], 2);
  assert.equal((await b.listSpan(0, 42, log))[0], 3);
  assert.strictEqual(a.listSpan(0, 42, log), held);
  assert.equal(log.cacheHits, 1);
  assert.equal(reads, 3);
  const serial = cache.newest.serial;
  assert(serial > 0);
  a.clear();
  assert.equal(cache.recentSpan(a.scope, 0, 42), undefined);
  assert.equal(cache.recentSpan(b.scope, 0, 42)[0], 3);
  assert.equal((await a.listSpan(0, 42, log))[0], 4);
  assert(cache.newest.serial > serial);
  assert.equal(held[0], 1);
  cache.clear();
  assert.equal(cache.recentSpan(b.scope, 0, 42), undefined);
  assert.equal(cache.retained, 0);
});

test('one span admission supports distinct decoder windows through replacement and clear', () => {
  const cache = new PageCache(1024 * 1024);
  const decoder = new FullHeadDecoder({ cache, scope: 'wide', directoryScoreReservationBytes: 0 });
  const docs = Uint32Array.from({ length: 256 }, (_, i) => i * 2);
  const out = { docs: new Uint32Array(256), counts: new Uint32Array(512) };
  const starts = [0, PAGE_BYTES + 1700, 2 * PAGE_BYTES + 20, 3 * PAGE_BYTES + 520,
    PAGE_BYTES - 7, 2 * PAGE_BYTES + 1800, 3 * PAGE_BYTES + 2400];
  function add(shift) {
    const data = Buffer.alloc(3 * PAGE_BYTES + 4096, 255);
    const rows = starts.map((_, i) => ({ docs, counts: new Uint32Array(512).fill(i + 1 + shift) }));
    const lengths = rows.map((block, i) => encodeHead(block).copy(data, starts[i]));
    assert(lengths[4] > 7 && lengths[4] < 1700);
    const bytes = cache.set('wide:list-span:7:28672', data, 'wide', -8);
    return i => {
      const at = starts[i], end = at + lengths[i];
      assert(!decoder.decode(bytes, at, end - 1, 0, 510, out));
      assert(decoder.decode(bytes, at, end, 0, 510, out));
      assert.deepEqual(out, rows[i]);
    };
  }
  const original = add(0);
  for (const i of [0, 1, 2]) original(i);
  const bases = () => [decoder.cachedBase, decoder.secondBase, decoder.thirdBase];
  // The third probe is still covered by the second unaligned window.
  assert.deepEqual(bases(), [0, starts[1], 0]);
  assert.equal(decoder.thirdSerial, undefined);
  original(5);
  assert.deepEqual(bases(), [0, starts[1], starts[5]]);
  original(4);
  assert(bases().includes(PAGE_BYTES - 7));
  const before = bases();
  original(3);
  assert.deepEqual(bases(), before);
  original(6);
  assert(bases().includes(2 * PAGE_BYTES + 4096));
  for (const i of [0, 1, 2, 3, 4, 0, 4, 2, 1, 3]) original(i);
  const replacement = add(8);
  for (const i of [0, 1, 4, 2, 3]) {
    replacement(i); original(i); replacement(i);
  }
  cache.clear();
  assert.equal(cache.retained, 0);
  original(4); replacement(0);
  cache.clear();
  assert.equal(cache.retained, 0);
});

test('wide immutable list ranges retain exactly one backing until replacement or eviction', async () => {
  const start = 19, size = 2 * PAGE_BYTES + 3;
  const keyFor = scope => scope + ':list-span:' + start + ':' + size;
  const cache = new PageCache(3 * PAGE_BYTES), log = stats();
  const exact = Buffer.allocUnsafeSlow(size).fill(41);
  const parent = Buffer.allocUnsafeSlow(size + 1).fill(79);
  let data = exact;
  const bytes = Object.assign(Object.create(HybridBytes.prototype), new PagedBytes({
    sizes: { 'postings.heads': 6 * PAGE_BYTES },
    async read(name, at, length) {
      assert.deepEqual([name, at, length], ['postings.heads', start, size]);
      return data;
    },
  }, cache));
  const key = keyFor(bytes.scope);
  const pending = bytes.listSpan(start, size, log);
  bytes.clear(); assert.deepEqual(await pending, exact);
  assert.equal(cache.retained, 0);
  const held = await bytes.listSpan(start, size, log);
  assert.strictEqual(held.buffer, exact.buffer);
  assert.notStrictEqual(held, exact);
  assert.equal(held.length, size);
  assert.strictEqual(bytes.listSpan(start, size, log), held);
  assert.equal(log.cacheHits, 1); assert.equal(log.readCalls, 2);
  assert.equal(cache.entries.size, 1);
  assert.equal(cache.retained, size + 272 + 2 * key.length);
  const serial = cache.newest.serial;
  const next = Buffer.allocUnsafeSlow(size).fill(61);
  assert.strictEqual(cache.admitSpan(key, next, bytes.scope, start).buffer, next.buffer);
  assert(cache.newest.serial > serial);
  assert.equal(cache.retained, size + 272 + 2 * key.length);
  assert.equal(bytes.listSpan(start, size, log)[size - 1], 61);
  assert.equal(cache.recentHead(bytes.scope, 0), undefined);
  assert.equal(cache.recentSpan(bytes.scope, start + 1, size), undefined);
  cache.admitSpan('other', next, 'elsewhere', 0);
  assert.equal(cache.get(key), undefined);
  assert.equal(cache.entries.size, 1);
  assert.equal(cache.retained, size + 272 + 2 * 'other'.length);
  cache.clear();
  data = parent.subarray(1);
  const copied = await bytes.listSpan(start, size, log);
  assert.notStrictEqual(copied.buffer, parent.buffer); assert.deepEqual(copied, data);
  assert(cache.retained <= cache.maxBytes);
  bytes.clear(); assert.equal(cache.retained, 0);
  assert.equal(held[size - 1], 41);
  assert.equal(new PageCache(size).admitSpan(key, exact, bytes.scope, start), undefined);
  const token = cache.reserve(bytes.scope, 17, {}, bytes.scope + ':list-span:');
  data = exact;
  assert.deepEqual(await bytes.listSpan(start, size, log), exact);
  assert.equal(cache.entries.size, 0); assert.equal(cache.retained, 17);
  cache.releaseReservation(token); assert.equal(cache.retained, 0);
});

test('two-page list admissions keep both tails together and leave shorter lists packed', async () => {
  const cache = new PageCache(128 * 1024);
  let data;
  const bytes = Object.assign(Object.create(HybridBytes.prototype), new PagedBytes({
    sizes: { 'postings.heads': 6 * PAGE_BYTES },
    async read() { return data; },
  }, cache));
  for (const size of [PAGE_BYTES, PAGE_BYTES + 1, 2 * PAGE_BYTES, 4 * PAGE_BYTES, 4 * PAGE_BYTES + 1]) {
    data = Buffer.allocUnsafeSlow(size).fill(15);
    const held = await bytes.listSpan(17, size);
    assert.equal(held.buffer === data.buffer, size > PAGE_BYTES && size <= 4 * PAGE_BYTES);
    assert.strictEqual(bytes.listSpan(17, size), held);
    assert.equal(cache.entries.size, 1);
    assert.equal(cache.recentHead(bytes.scope, 1), undefined);
    cache.clear(); assert.equal(cache.retained, 0);
    assert.deepEqual(held, data);
  }
});

test('a reused wide posting survives one eviction under reservation pressure', () => {
  const size = PAGE_BYTES + 17, charge = size + 280 + 'a:0'.length * 2;
  const cache = new PageCache(5 * charge + 1024);
  const token = cache.reserve('fixed', 1024, {}, 'fixed:');
  assert(token);
  const admit = n => cache.admitSpan('a:' + n.toString(16), Buffer.allocUnsafeSlow(size).fill(n), 'a', n * size);
  const held = admit(0);
  for (let n = 1; n < 5; n++) assert(admit(n));
  assert.equal(cache.retained, cache.maxBytes);
  assert.strictEqual(cache.get('a:0'), held);
  for (let n = 5; n < 10; n++) assert(admit(n));
  assert(cache.entries.has('a:0')); assert(!cache.entries.has('a:5'));
  for (let n = 10; n < 14; n++) assert(admit(n));
  assert(!cache.entries.has('a:0'));
  assert.equal(held[0], 0); assert.equal(held.at(-1), 0);
  for (const key of cache.entries.keys()) assert(cache.get(key));
  assert(admit(14));
  assert.equal(cache.entries.size, 5); assert.equal(cache.retained, cache.maxBytes);
  cache.clear('a'); assert.equal(cache.retained, 1024);
  cache.releaseReservation(token); assert.equal(cache.retained, 0);
});

test('interleaved recent list hits earn one turn while consecutive blocks do not', () => {
  const size = PAGE_BYTES + 17, charge = size + 280 + 'a:0'.length * 2;
  for (const interleaved of [false, true]) {
    const cache = new PageCache(3 * charge + 1024);
    const token = cache.reserve('fixed', 1024, {}, 'fixed:');
    const admit = n => cache.admitSpan('a:' + n, Buffer.allocUnsafeSlow(size).fill(n), 'a', n * size);
    const held = admit(0);
    if (interleaved) assert(admit(1));
    assert.strictEqual(cache.recentSpan('a', 0, size), held);
    assert.equal(cache.recentSpan('b', 0, size), undefined);
    for (let n = 2; n <= 4; n++) assert(admit(n));
    assert.equal(cache.entries.has('a:0'), interleaved);
    assert.equal(cache.entries.has('a:2'), !interleaved);
    assert.equal(cache.retained, cache.maxBytes);
    cache.clear('a'); cache.releaseReservation(token);
    assert.equal(cache.retained, 0); assert.equal(held.at(-1), 0);
  }
});

test('alternating wide list hits need new head admissions to earn extra rotations', () => {
  for (const gap of [0, 2]) {
    const size = 2 * PAGE_BYTES + 13, charge = size + 288 + 8;
    const cache = new PageCache(5 * charge + 1024);
    const token = cache.reserve('fixed', 1024, {}, 'fixed:');
    let next = 0;
    const admit = () => {
      const id = next++;
      return cache.admitSpan('p:' + String(id).padStart(2, '0'),
        Buffer.allocUnsafeSlow(size).fill(id), 'p', id * size);
    };
    const held = admit();
    for (let i = 1; i < 5; i++) assert(admit());
    assert.equal(cache.retained, cache.maxBytes);
    // A first hit must happen before applying any admission pressure.
    assert.strictEqual(cache.get('p:00'), held);
    for (let i = 0; i < 6; i++) {
      if (gap) for (let k = 0; k < gap; k++) assert(admit());
      else assert(cache.get('p:04'));
      assert.strictEqual(cache.recentSpan('p', 0, size) ?? cache.get('p:00'), held);
    }
    for (let i = 0; i < 12; i++) assert(admit());
    assert.equal(cache.entries.has('p:00'), gap > 0);
    for (let i = 0; i < 12; i++) assert(admit());
    assert(!cache.entries.has('p:00'));
    assert.equal(cache.retained, cache.maxBytes); assert.equal(held.at(-1), 0);
    cache.clear('p'); cache.releaseReservation(token);
    assert.equal(cache.retained, 0);
  }
});

test('wide list hits behind two live entries earn limited turns without a fresh admission', () => {
  const size = 2 * PAGE_BYTES + 41, charge = size + 288 + 8;
  for (const gap of [1, 2, 3, 4]) {
    const cache = new PageCache(5 * charge + 1024);
    const token = cache.reserve('fixed', 1024, {}, 'fixed:');
    const key = i => 'r:' + String(i).padStart(2, '0');
    const admit = i => cache.admitSpan(key(i), Buffer.allocUnsafeSlow(size).fill(i), 'r', i * size);
    const held = admit(0);
    for (let i = 1; i < 5; i++) assert(admit(i));
    assert.strictEqual(cache.get(key(0)), held);
    const serial = cache.headSerial;
    for (let j = 0; j < 8; j++) {
      for (let i = 1; i <= gap; i++) assert(cache.get(key(i)));
      const hit = cache.recentSpan('r', 0, size) ?? cache.get(key(0));
      assert.strictEqual(hit, held);
      assert.equal(cache.entries.get(key(0)).slab.turns, gap < 2 ? 1 : Math.min(3, j + 2));
    }
    assert.equal(cache.headSerial, serial);
    assert.equal(cache.retained, cache.maxBytes);
    // One new head earns the outstanding turn even on a short return.
    cache.remove(key(4));
    assert(admit(5));
    assert.strictEqual(cache.recentSpan('r', 0, size), held);
    assert.equal(cache.entries.get(key(0)).slab.turns, gap === 1 ? 2 : 4);
    // Exhaust even a fully credited ring without changing any borrowed view.
    for (let i = 6; i < 32; i++) assert(admit(i));
    assert(!cache.entries.has(key(0)));
    assert.equal(cache.retained, cache.maxBytes); assert.equal(held.at(-1), 0);
    cache.clear('r'); cache.releaseReservation(token);
    assert.equal(cache.retained, 0);
  }
});

test('wide list reuse earns at most one additional turn across a longer admission gap', () => {
  const size = 2 * PAGE_BYTES + 17, charge = size + 288 + 8;
  const threshold = 4;
  for (const gap of [1, 2, 3, 4, 5]) {
    const cache = new PageCache(8 * charge + 1024);
    const token = cache.reserve('reserved', 1024, {}, 'reserved:');
    const key = i => 'r:' + String(i).padStart(2, '0');
    const admit = i => cache.admitSpan(key(i), Buffer.allocUnsafeSlow(size).fill(i), 'r', i * size);
    const held = admit(0);
    let next = 1;
    for (let i = 0; i < 4; i++) {
      if (i) assert(admit(next++));
      assert.strictEqual(cache.get(key(0)), held);
      assert.equal(cache.newest.slab.turns, i + 1);
    }
    for (let repeat = 0; repeat < 3; repeat++) {
      for (let i = 0; i < gap; i++) assert(admit(next++));
      assert.strictEqual(cache.get(key(0)), held);
      assert.equal(cache.newest.slab.turns, gap >= threshold ? 5 : 4);
    }
    for (let i = 0; i < 52; i++) assert(admit(next++));
    assert(!cache.entries.has(key(0)));
    assert.equal(cache.retained, cache.maxBytes);
    cache.clear('r'); cache.releaseReservation(token);
    assert.equal(cache.retained, 0);
    assert(held.every(value => value === 0));
  }
});

test('small exact list spans get one initial turn only beside a reservation', async () => {
  const limit = PAGE_BYTES / 16, size = 256;
  const cache = new PageCache(1024 + 3 * (size + 280 + 6));
  const raw = Buffer.allocUnsafeSlow(size).fill(19);
  assert.equal(cache.admitSpan('a:0', raw, 'a', 0), undefined);
  const token = cache.reserve('owner', 1024, {}, 'owner:');
  const held = cache.admitSpan('a:0', raw, 'a', 0);
  assert.strictEqual(held.buffer, raw.buffer);
  assert.equal(cache.entries.get('a:0').slab.turns, 1);
  assert.equal(cache.retained, 1024 + size + 280 + 6);
  const fill = n => cache.admitRange('b:' + n, Buffer.allocUnsafeSlow(size).fill(n));
  for (let n = 1; n <= 3; n++) assert(fill(n));
  assert.equal(cache.entries.get('a:0').slab.turns, 0);
  assert(!cache.entries.has('b:1'));
  assert(fill(4)); assert(fill(5));
  assert(!cache.entries.has('a:0'));
  assert(held.every(v => v === 19));
  cache.releaseReservation(token); cache.clear();
  assert.equal(cache.retained, 0);
  const roomy = new PageCache(128 * 1024);
  const fixed = roomy.reserve('fixed', 1024, {}, 'fixed:');
  let data;
  const bytes = Object.assign(Object.create(HybridBytes.prototype), new PagedBytes({
    sizes: { 'postings.heads': 4 * PAGE_BYTES },
    async read() { return data; },
  }, roomy));
  const ownLimit = PAGE_BYTES / 8;
  for (const n of [limit, limit + 1, ownLimit, ownLimit + 1]) {
    data = Buffer.allocUnsafeSlow(n).fill(35);
    const span = await bytes.listSpan(31, n);
    assert.equal(span.buffer === data.buffer, n <= ownLimit);
    if (n <= ownLimit) assert.equal(roomy.newest.slab.turns, Number(n <= limit));
    assert.strictEqual(bytes.listSpan(31, n), span);
    assert.deepEqual(span, data);
  }
  data = Buffer.allocUnsafeSlow(limit + 10).fill(17).subarray(2, limit + 2);
  const pooled = await bytes.listSpan(71, limit);
  assert.notStrictEqual(pooled.buffer, data.buffer);
  assert.deepEqual(pooled, data);
  assert(roomy.retained <= roomy.maxBytes);
  roomy.releaseReservation(fixed); roomy.clear(); assert.equal(roomy.retained, 0);
});

test('independently held short lists earn one turn only from a live hit', () => {
  const n = PAGE_BYTES / 16 + 1;
  for (const reuse of [false, true]) {
    const cache = new PageCache(1024 + 3 * (n + 280 + 6));
    const add = i => cache.admitSpan('a:' + i, Buffer.allocUnsafeSlow(n).fill(i), 'a', n * i);
    assert.equal(add(1), undefined);
    const token = cache.reserve('fixed', 1024, {}, 'fixed:');
    const first = add(1);
    assert.equal(cache.retained, 1024 + n + 280 + 6);
    assert.equal(cache.newest.slab.turns, 0);
    if (reuse) {
      assert.strictEqual(cache.get('a:1'), first);
      assert.strictEqual(cache.get('a:1'), first);
      assert.equal(cache.newest.slab.turns, 1);
    }
    for (let i = 2; i <= 4; i++) assert(add(i));
    assert.equal(cache.entries.has('a:1'), reuse);
    assert.equal(cache.entries.has('a:2'), !reuse);
    assert.equal(cache.retained, cache.maxBytes);
    assert(add(5)); assert(add(6));
    assert(!cache.entries.has('a:1'));
    cache.releaseReservation(token); cache.clear();
    assert.equal(cache.retained, 0);
    assert(first.every(value => value === 1));
  }
});

test('single-block leaf runs respect the last row and all frequency boundaries', async () => {
  const { encodeLeaf, leafView } = await import('../src/fulltext/runtime/descriptor-codec.mjs');
  const { CompactMetadata } = await import('../src/fulltext/runtime/compact-storage.mjs');
  const count = 51, raw = Buffer.alloc(8192), rows = [], keys = new Map();
  raw.writeUInt32LE(count, 4);
  let offset = 2 ** 32 + 17, block = 11;
  for (let i = 0; i < count; i++) {
    const at = 16 + i * 48, term = String(i).padStart(3, '0'), width = i === 10 ? 141 : 3;
    const df = i === 16 ? 128 : i === 23 ? 0xffffffff : i === 31 ? 16384 : i + 1;
    const blocks = i === 32 ? 5 : i === 50 ? 3 : 1;
    raw.writeDoubleLE(offset, at); raw.writeUInt32LE(width, at + 8);
    raw.writeUInt32LE(df, at + 12); raw.writeUInt32LE(block, at + 16);
    raw.writeUInt32LE(blocks, at + 20); raw.writeDoubleLE(i + 0.5, at + 24);
    keys.set(offset, { term, width }); offset += width;
    rows.push({ term, df, firstBlock: block, blocks, maxScore: blocks > 1 ? i + 0.5 : undefined });
    block += blocks;
  }
  const page = encodeLeaf(raw, Buffer.alloc(8192));
  const reader = { manifest: { rootPage: 0 }, bytes: { page: () => page },
    termKey(offset, width) {
      const entry = keys.get(offset);
      assert.equal(entry.width, width);
      return width === 3 ? entry.term : Promise.resolve(entry.term);
    } };
  const lookup = (term, stats = {}) => CompactMetadata.prototype.term.call(reader, term, stats);
  await Promise.all(rows.map(async (row, i) => {
    const stats = {};
    assert.deepEqual(await lookup(row.term, stats), row);
    assert.equal(stats.compactLeafFieldRowsScanned, i + 1);
  }));
  assert.equal(await lookup('007a'), undefined);
  const { dfs, extras } = leafView(page);
  page[dfs.end - 1] = 128;
  await assert.rejects(lookup('050'), /Truncated compact integer/);
  assert.deepEqual(await lookup('049'), rows[49]);
  page[dfs.at + 28] = 16; // high word of the five-byte count at row 23
  await assert.rejects(lookup('040'), /Compact integer exceeds u32/);
  page[dfs.at + 28] = 15;
  page[extras.at] = 0;
  await assert.rejects(lookup('048'), /Invalid compact multi-block count/);
});

test('large directory spans cover every slot once and allow a separate overlapping miss',
  { timeout: 10000 }, async () => {
  for (const count of [32769, 34817, 49152, 49153, 67321]) for (const concurrent of [false, true]) {
    const initialDirectorySpans = 1;
    const span = 4 * PAGE_BYTES, limit = 32 * PAGE_BYTES;
    const wire = Buffer.alloc(count * 16);
    for (let i = 0; i < count; i++) {
      wire.writeUInt32LE(i, 16 * i);
      wire.writeUInt32LE(1, 16 * i + 8);
      wire.writeUInt32LE(1, 16 * i + 12);
    }
    const metadata = ['terms.bin', 'lexicon.bin', 'identities.bin', 'blocks.bin', 'documents.bin']
      .map((name, i) => ({ name, firstSlot: 0, pageCount: i ? 0 : count }));
    const manifest = { format: 'private-compact-fts-descriptors-1', identityEncoding: 'json-string-v1',
      pages: { maximumDecodedBytes: PAGE_BYTES, directorySlotBytes: 16 }, payload: { bytes: count },
      directory: { bytes: wire.length }, metadata };
    const calls = [], direct = [], entered = deferred(), release = deferred();
    let held = false;
    const cache = new PageCache(1024 * 1024);
    const bytes = new CompactBytes({
      sizes: { 'metadata.pages': count, 'metadata.offsets': wire.length },
      async read(file, at, length) {
        if (file === 'metadata.pages') return Buffer.alloc(length, at % 251);
        assert.equal(file, 'metadata.offsets');
        if (concurrent && at === wire.length - 16 && length === 16 && held) {
          direct.push([at, length]);
        } else {
          calls.push([at, length]);
          if (concurrent && at === span) { held = true; entered.resolve(); await release.promise; held = false; }
        }
        return wire.subarray(at, at + length);
      },
    }, manifest, cache);
    const pending = bytes.page('terms.bin', 0, stats());
    try {
      if (concurrent) {
        await entered.promise;
        const last = await bytes.page('terms.bin', count - 1, stats());
        assert.equal(last[0], (count - 1) % 251);
        assert.deepEqual(direct, [[wire.length - 16, 16]]);
        release.resolve();
      }
      assert.equal((await pending)[0], 0);
      let end = 0;
      for (const [at, length] of calls) {
        assert.equal(at, end); assert.equal(at % PAGE_BYTES, 0);
        assert(length > 0 && length <= limit);
        if (at < span * initialDirectorySpans) assert.equal(length, span);
        end += length;
      }
      assert.equal(end, wire.length);
      if (!concurrent) assert.equal(calls.length,
        initialDirectorySpans + Math.ceil((wire.length - span * initialDirectorySpans) / limit));
      assert.equal(bytes.transport.directoryLoads, 1);
      assert(cache.retained <= cache.maxBytes);
    } finally { release.resolve(); await Promise.allSettled([pending]); bytes.clear(); }
    assert.equal(cache.retained, 0);
  }
});

test('packed posting groups keep both halves and the final seven codes in low bit order', () => {
  const cache = new PageCache(1024 * 1024);
  const decoder = new FullHeadDecoder({ cache, scope: 'quads', directoryScoreReservationBytes: 0 });
  const output = { docs: new Uint32Array(256), counts: new Uint32Array(512) };
  for (let width = 1; width <= 8; width++) {
    const mask = (1 << width) - 1;
    const parts = [Buffer.from([128, 2])];
    const emit = (n, value) => {
      const page = Buffer.alloc(1 + Math.ceil(width * n / 8));
      page[0] = width + 1;
      let bit = 8;
      for (let i = 0; i < n; i++) {
        const code = value(i);
        for (let j = 0; j < width; j++, bit++)
          page[bit >>> 3] |= ((code >>> j) & 1) << (bit & 7);
      }
      parts.push(page);
    };
    const docs = new Uint32Array(256), counts = new Uint32Array(512);
    docs[0] = 37;
    for (let base = 1; base < 256; base += 128) {
      emit(Math.min(128, 256 - base), i => {
        const at = base + i, gap = (at * 13 + (i >>> 2)) & mask;
        docs[at] = docs[at - 1] + gap + 1;
        return gap;
      });
    }
    for (let field = 0; field < 2; field++) {
      for (let base = 0; base < 256; base += 128) {
        emit(128, i => {
          const x = ((base + i) * 29 + (i >>> 2)) & mask;
          const value = field ? mask ^ x : x;
          counts[2 * (base + i) + field] = value;
          return value;
        });
      }
    }
    const wire = Buffer.concat(parts);
    const page = Buffer.concat([Buffer.alloc(9, 255), wire, Buffer.alloc(9, 255)]);
    const read = end => decoder.decode(page, 9, end, docs[0], docs[255], output);
    assert(read(9 + wire.length));
    assert.deepEqual(output, { docs, counts });
    assert(!read(8 + wire.length));
    assert.deepEqual(output, { docs, counts });
  }
  cache.clear();
  assert.equal(cache.retained, 0);
});

test('spare posting columns leave page headroom and transfer unique backing once', () => {
  const cap = 2, charge = 3584, fixed = 256;
  const columns = Array.from({ length: 6 }, (_, i) => {
    const headColumns = new Uint32Array(768).fill(i + 1);
    return { headColumns, counts: headColumns.subarray(0, 512), docs: headColumns.subarray(512) };
  });
  for (const room of [charge - 1, charge, 2 * charge, PAGE_BYTES + 2 * charge - 1,
    PAGE_BYTES + 2 * charge, PAGE_BYTES + 3 * charge, PAGE_BYTES + 8 * charge]) {
    const cache = new PageCache(room + fixed);
    const owner = new CompletedHeads({ cache, scope: 'reuse', current: () => true });
    const expected = room < charge ? 0 : Math.max(1, Math.min(cap, Math.floor((room - PAGE_BYTES) / charge)));
    owner.save({ columns: [columns[0], columns[0], ...columns] });
    assert.equal(cache.retained, expected ? expected * charge + fixed : 0);
    const active = new Set();
    for (let i = expected; i > 0; i--) {
      const out = {};
      owner.take(out);
      assert.strictEqual(out.docs.buffer, out.headColumns.buffer);
      assert.strictEqual(out.counts.buffer, out.headColumns.buffer);
      assert(!active.has(out.docs.buffer));
      active.add(out.docs.buffer);
      assert.equal(cache.retained, i === 1 ? 0 : fixed + charge * (i - 1));
    }
    const empty = {};
    owner.take(empty); assert.equal(empty.docs, undefined);
    owner.save({ columns });
    const taken = {};
    owner.take(taken);
    if (expected) taken.docs.fill(17);
    cache.clear('reuse');
    owner.take(empty); assert.equal(empty.docs, undefined);
    assert.equal(cache.retained, 0);
    if (expected) assert.equal(taken.docs[255], 17);
  }
});

test('interpolative posting subtrees preserve unsigned endpoints and reject truncated or extended frames', async () => {
  const { planInterpolative, writeInterpolativeBody } = await import('../src/fulltext/runtime/interpolative-documents.mjs');
  const cache = new PageCache(1024 * 1024);
  const decoder = new FullHeadDecoder({ cache, scope: 'tree', directoryScoreReservationBytes: 0 });
  const output = { docs: new Uint32Array(256), counts: new Uint32Array(512) };
  const counts = Uint32Array.from({ length: 512 }, (_, i) => (i & 1) ? 3 : 1);
  for (const excess of [0, 1, 3, 17, 65535, 0x7ffff, 0x80000, 0xfffffff, 0x10000000, 0x80000000, 0xffffff00]) {
    for (const split of [1, 2, 3, 4, 63, 64, 126, 127, 128, 129, 191, 253, 254, 255]) {
      // Leave a single large gap on either side of each major split.
      const first = 0xffffff00 - excess;
      const docs = Uint32Array.from({ length: 256 }, (_, i) => first + i + (i >= split ? excess : 0));
      const plan = planInterpolative(docs);
      const offset = 7 + split % 8, page = Buffer.alloc(offset + 2 + plan.length + 8 + 5);
      page.set([128, 2, 36], offset);
      const at = writeInterpolativeBody(page, offset + 3, docs, plan);
      page.set([0, 1, 0, 1, 0, 3, 0, 3], at);
      const read = end => decoder.decode(page, offset, end, first, 0xffffffff, output);
      assert(read(at + 8));
      assert.deepEqual(output, { docs, counts });
      assert(!read(at + 7));
      assert(!read(at + 9));
      assert.deepEqual(output, { docs, counts });
    }
  }
  cache.clear();
  assert.equal(cache.retained, 0);
});
