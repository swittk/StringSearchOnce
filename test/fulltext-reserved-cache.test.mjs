import { materializeIdentityPage, identityFromFrame, identityFromPage, putUnsigned } from '../src/fulltext/runtime/compact-original-identities.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PageCache, PagedBytes, PAGE_BYTES } from '../src/fulltext/runtime/paged-storage.mjs';

test('fixed reservations leave a useful multi-page cache below the original slab size', async () => {
  // A million-row dense plane already owns 2,000,256 bytes outside this cache.
  const cache = new PageCache(2194048), tokens = [];
  for (const charge of [1574712, 273744, 141971]) {
    let token;
    token = cache.reserve('owner-' + tokens.length, charge,
      { retire() { cache.releaseReservation(token); } }, 'reserved-only-' + tokens.length);
    assert(token); tokens.push(token);
  }
  const remaining = cache.maxBytes - cache.reservedBytes;
  assert.equal(remaining, 203621);
  let reads = 0;
  const bytes = new PagedBytes({
    sizes: { 'fixture.bin': 96 * PAGE_BYTES },
    async read(name, position, length) {
      assert.equal(name, 'fixture.bin'); reads++;
      return Buffer.alloc(length, position / PAGE_BYTES + 1);
    },
  }, cache);
  const held = [];
  for (let page = 0; page < 16; page++) held.push(await bytes.page('fixture.bin', page));
  assert.equal(reads, 16);
  for (let page = 0; page < 16; page++) {
    const found = await bytes.page('fixture.bin', page);
    assert.equal(found[0], page + 1); assert.equal(found.at(-1), page + 1);
  }
  assert.equal(reads, 16, 'A second working-set pass must reuse cached pages');
  for (let page = 16; page < 96; page++) {
    await bytes.page('fixture.bin', page);
    assert(cache.retained <= cache.maxBytes);
  }
  for (let page = 0; page < held.length; page++) {
    assert.equal(held[page][0], page + 1); assert.equal(held[page].at(-1), page + 1);
  }
  bytes.clear();
  assert.equal(cache.retained, cache.reservedBytes);
  cache.clear(); assert.equal(cache.retained, 0); assert.equal(cache.reservedBytes, 0);
  for (let page = 0; page < held.length; page++) assert.equal(held[page][0], page + 1);
});

function reserveMeasuredOwners(cache) {
  for (const [number, charge] of [1574712, 273744, 141971].entries()) {
    let token;
    token = cache.reserve('fixed-' + number, charge,
      { retire() { cache.releaseReservation(token); } }, 'fixed-' + number + ':');
    assert(token);
  }
  assert.equal(cache.maxBytes - cache.reservedBytes, 203621);
}

test('reserved page cache keeps mixed remapping pages and pages larger than an adaptive slab', () => {
  const cache = new PageCache(2194048);
  reserveMeasuredOwners(cache);
  const held = [];
  const sizes = [1280, 2531, 6160, 8192];
  for (let number = 0; number < 20; number++) {
    const key = 'reader:mixed:' + number, source = Buffer.alloc(sizes[number % sizes.length], number + 1);
    const stored = cache.set(key, source);
    assert.notStrictEqual(stored, source);
    source.fill(0);
    held.push({ key, bytes: stored, value: number + 1 });
    assert(cache.retained <= cache.maxBytes);
  }
  for (const { key, bytes, value } of held) {
    assert.strictEqual(cache.get(key), bytes, 'The mixed working set must remain reusable');
    assert.equal(bytes[0], value); assert.equal(bytes.at(-1), value);
  }

  // A single decoded page may exceed one quarter of the available page budget.
  cache.clear('reader');
  const largeSource = Buffer.alloc(100000, 211);
  const large = cache.set('reader:large', largeSource);
  const small = cache.set('reader:small', Buffer.alloc(8192, 213));
  assert.notStrictEqual(large, largeSource);
  assert.strictEqual(cache.get('reader:large'), large);
  assert.strictEqual(cache.get('reader:small'), small);
  assert(cache.retained <= cache.maxBytes);
  largeSource.fill(0);
  for (let number = 0; number < 80; number++) {
    cache.set('reader:churn:' + number, Buffer.alloc(8192, number));
    assert(cache.retained <= cache.maxBytes);
  }
  cache.clear();
  assert.equal(cache.retained, 0); assert.equal(cache.reservedBytes, 0);
  for (const { bytes, value } of held) {
    assert.equal(bytes[0], value); assert.equal(bytes.at(-1), value);
  }
  assert.equal(large[0], 211); assert.equal(large.at(-1), 211);
  assert.equal(small[0], 213); assert.equal(small.at(-1), 213);
});

test('a new reservation shrinks slab allocation while pending owners retain their charge through clear', () => {
  const cache = new PageCache(1024 * 1024);
  const old = cache.set('reader:before-reserve', Buffer.alloc(65536, 17));
  assert(cache.retained >= 256 * 1024);
  let retireCalls = 0;
  const charge = cache.maxBytes - 150000;
  const token = cache.reserve('pending', charge, { retire() { retireCalls++; } }, 'pending:');
  assert(token);
  assert.equal(cache.get('reader:before-reserve'), undefined);
  assert.equal(cache.retained, charge);
  assert.equal(cache.reservedBytes, charge);
  const held = [];
  for (let number = 0; number < 12; number++) {
    const key = 'reader:after-reserve:' + number;
    held.push({ key, bytes: cache.set(key, Buffer.alloc(8192, number + 32)), value: number + 32 });
    assert(cache.retained <= cache.maxBytes);
  }
  for (const { key, bytes } of held) assert.strictEqual(cache.get(key), bytes);
  const excluded = Buffer.alloc(8192, 222);
  assert.strictEqual(cache.set('pending:owned-page', excluded), excluded);
  assert.equal(cache.get('pending:owned-page'), undefined);

  cache.clear('reader');
  assert.equal(retireCalls, 0);
  assert.equal(cache.retained, charge);
  cache.clear();
  assert.equal(retireCalls, 1);
  assert.equal(cache.retained, charge, 'A retired owner remains charged until its pending work settles');
  assert.equal(cache.reservedBytes, charge);
  cache.releaseReservation(token);
  assert.equal(cache.retained, 0); assert.equal(cache.reservedBytes, 0);
  cache.releaseReservation(token);
  assert.equal(cache.retained, 0, 'Reservation release is idempotent');
  assert.equal(old[0], 17); assert.equal(old.at(-1), 17);
  for (const { bytes, value } of held) {
    assert.equal(bytes[0], value); assert.equal(bytes.at(-1), value);
  }
});

test('a hot page survives pressure and scoped clears preserve the other reader', () => {
  const cache = new PageCache(4096);
  for (let i = 1; i <= 5; i++) cache.set((i % 2 ? 'a:' : 'b:') + i, Buffer.alloc(512, i));
  const held = cache.get('a:1');
  assert.equal(held[0], 1);
  cache.set('b:6', Buffer.alloc(512, 6));
  assert.equal(cache.get('b:2'), undefined);
  assert.equal(cache.get('a:1'), held);
  assert.ok(cache.retained <= cache.maxBytes);
  cache.clear('a');
  assert.equal(cache.get('a:1'), undefined);
  assert.equal(cache.get('b:4')[0], 4);
  assert.equal(cache.get('b:6')[0], 6);
  cache.set('b:4', Buffer.alloc(512, 14));
  assert.equal(cache.get('b:4')[0], 14);
  cache.clear(); assert.equal(cache.retained, 0);
  assert.equal(held[0], 1); assert.equal(held.at(-1), 1);
  cache.set('a:1', Buffer.alloc(512, 9)); assert.equal(cache.get('a:1')[0], 9);
});

test('a constrained page cache has room for both full pages and entry charges', () => {
  const cache = new PageCache(2 * 1024 * 1024);
  const capacity = 20, available = capacity * (PAGE_BYTES + 256);
  const token = cache.reserve('fixed', cache.maxBytes - available,
    { retire() { cache.releaseReservation(token); } }, 'fixed:');
  assert(token);
  const key = n => 'r:postings.heads:' + n;
  const held = [];
  for (let n = 0; n < capacity; n++) {
    held.push(cache.set(key(n), Buffer.alloc(PAGE_BYTES, n + 1), 'r', n));
    assert(cache.retained <= cache.maxBytes);
  }
  for (let n = 0; n < capacity; n++) assert.strictEqual(cache.get(key(n)), held[n]);
  for (let n = capacity; n < capacity * 3; n++) {
    cache.set(key(n), Buffer.alloc(PAGE_BYTES, 0), 'r', n);
    assert(cache.retained <= cache.maxBytes);
  }
  assert.equal(cache.get(key(0)), undefined);
  cache.clear();
  assert.equal(cache.retained, 0);
  for (let n = 0; n < capacity; n++) {
    assert.equal(held[n][0], n + 1);
    assert.equal(held[n].at(-1), n + 1);
  }
});

import { createHash } from 'node:crypto';
import { encodeScoreHeader } from '../src/fulltext/runtime/score-dictionary.mjs';
import { SHORT_FRAME_TAG } from '../src/fulltext/runtime/hybrid-descriptors.mjs';
import { ResidentScores, ResidentHybridBytes } from '../src/fulltext/runtime/resident-score-dictionary.mjs';

// Before the first late miss each eight-word group owns an absolute
// rank and two words of byte offsets. Late insertion expands these ranks.
function compactScoreBytes(entries, rows) {
  return 8 * rows + 4 * Math.ceil(entries / 32) + 12 * Math.ceil(entries / 256);
}

test('a verified sparse score set preserves both words, late misses and pending clear', async () => {
  const entries = 32771, data = Buffer.alloc(64 + entries * 8);
  const hash = b => createHash('sha256').update(b).digest('hex');
  for (let i = 0; i < entries; i++) {
    data.writeUInt32LE(Math.imul(i, 0xf2384713) >>> 0, 64 + i * 8);
    data.writeUInt32LE((0x7ff80000 ^ Math.imul(i, 17)) >>> 0, 68 + i * 8);
  }
  const valuesSha256 = hash(data.subarray(64));
  encodeScoreHeader(entries, entries * 2, valuesSha256).copy(data);
  const scores = { entries, rows: entries * 2, valuesSha256, file: { bytes: data.length, sha256: hash(data) } };
  let onRead;
  const cache = new PageCache(2 * 1024 * 1024), calls = [];
  const owner = new PagedBytes({
    sizes: { 'scores.bin': data.length },
    async read(name, at, length) {
      calls.push([name, at, length]); onRead?.();
      return data.subarray(at, at + length);
    }
  }, cache);
  owner.manifest = { scores, remappedDocuments: {} };
  owner.dictionaryTransport = { activeFrames: 0, peakActiveFrames: 0, headersValidated: 0, rowsResolved: 0, pageRequests: 0 };
  owner.ensureScoreHeader = async () => assert(owner.scoreHeaderValidated);
  const table = owner.residentScores = new ResidentScores(owner);
  const sample = [...Array.from({ length: 64 }, (_, i) => i), 127, 511, 16384, 24575, entries - 1,
    ...Array.from({ length: 32 }, (_, i) => 256 + i * 32 + (i * 5 & 31))];
  assert.equal(new Set(sample).size, sample.length);
  async function check(ids, short) {
    const stride = short ? 28 : 48, dest = short ? 20 : 32;
    const frame = Buffer.alloc(16 + ids.length * stride), words = Uint32Array.from(ids);
    frame.writeUInt32LE(short ? SHORT_FRAME_TAG : 3);
    const result = await table.resolve(frame, words, null, owner.cacheEpoch, cache.epoch);
    assert.strictEqual(result, frame);
    for (let i = 0; i < ids.length; i++) {
      const out = 16 + i * stride + dest, at = 64 + 8 * ids[i];
      assert.deepEqual(result.subarray(out, out + 8), data.subarray(at, at + 8));
      assert.equal(words[i], 0xffffffff);
    }
    assert(cache.retained <= cache.maxBytes);
  }
  data[data.length - 1] ^= 1;
  await assert.rejects(check(sample, false), /digest differs/);
  assert.equal(cache.reservedBytes, 0);
  data[data.length - 1] ^= 1;
  // The initial distinct set does not count towards the repeat threshold.
  const before = Math.ceil(entries / 8 / (sample.length * 1.5));
  assert.equal(table.drainingColumns, false);
  for (let i = 0; i < before; i++) {
    await check(sample, i % 2);
    assert.equal(table.drainingColumns, i * sample.length >= entries / 16);
  }
  assert.equal(table.drainingColumns, true);
  assert.equal(table.snapshot().compact, false);
  assert.equal(table.snapshot().sampledWords, sample.length);
  await check(sample, false);
  assert.equal(table.snapshot().compact, true);
  for (let i = before + 1; i < 122; i++) await check(sample, i % 2);
  const ready = table.snapshot(), prior = calls.length;
  assert.equal(ready.compact, true); assert.equal(ready.sampledWords, sample.length);
  assert.equal(ready.backingBytes, compactScoreBytes(entries, sample.length));
  assert(ready.peakReservationBytes <= cache.maxBytes && ready.peakReservationBytes > data.length);
  assert.equal(ready.reservationBytes, cache.reservedBytes);
  await check([...sample].reverse(), true); assert.equal(calls.length, prior);
  await check([sample.at(-1), 0, 31, 32, 31, 32770, 127, sample.at(-1)], false);
  assert.equal(calls.length, prior);
  await check([31, 93, 97, 63, 32770], false);
  assert.equal(calls.length, prior + 1);
  const grown = table.snapshot();
  assert.equal(grown.backingBytes,
    8 * (sample.length + Math.ceil(entries / 32) + Math.ceil(entries / 512) * 16));
  assert.equal(grown.reservationBytes, cache.reservedBytes);
  assert.equal(grown.sampledWords, sample.length);
  assert(grown.peakBackingBytes >= ready.backingBytes + grown.backingBytes - Math.ceil(entries / 32) * 4);
  assert(grown.peakReservationBytes <= cache.maxBytes);
  await check([97, 31, 93, 93, 32770], true);
  assert.equal(calls.length, prior + 1);
  // Fill the first region out of order and cross the next boundary.
  // Page admission is separate. Removing it must leave the ranks intact.
  const more = [510, 509, 65, 94, 95, 96, 98, 99, 100, 101, 102, 103, 104, 105];
  await check([...more, 512, 543, 544, 553], false);
  await check([106, 32769, 32768], true);
  for (const key of [...cache.entries.keys()]) cache.remove(key);
  const filled = calls.length;
  await check([...sample, ...more, 93, 97, 512, 543, 544, 553, 32768, 32769].reverse(), false);
  assert.equal(calls.length, filled);
  await check([106], true);
  assert.equal(calls.length, filled + 1);
  onRead = () => owner.clear();
  await check([12345, 32770, 31], true);
  assert.equal(calls.length, filled + 2); assert.equal(cache.retained, 0);
  assert.equal(table.snapshot().state, 'absent'); assert.equal(table.snapshot().sampledWords, 0);
  assert.equal(table.drainingColumns, false);
  assert.equal(owner.dictionaryTransport.activeFrames, 0);
});

test('pending score charge includes occupancy only when it fits and never charges it twice', () => {
  const getter = Object.getOwnPropertyDescriptor(ResidentHybridBytes.prototype, 'directoryScoreReservationBytes').get;
  for (const entries of [32767, 32768, 32769, 64001]) for (const remapped of [false, true]) {
    const size = entries * 8 + 64, bitmap = Math.ceil(entries / 32) * 4;
    const scores = { mode: 'global', file: { bytes: size }, entries };
    const cache = new PageCache(size + 32 * PAGE_BYTES + bitmap);
    const bytes = { cache, manifest: { scores, remappedDocuments: remapped ? {} : undefined }, residentScores: {} };
    const first = size + 256 + (remapped && entries >= 32768 ? bitmap + 256 : 0);
    assert.equal(getter.call(bytes), first);
    assert.equal(cache.retained, 0);
    const other = cache.reserve('another', 1, {}, 'another:');
    assert.equal(getter.call(bytes), size + 256);
    cache.releaseReservation(other);
    bytes.residentScores.token = cache.reserve('reader', first, {}, 'reader:scores.bin:');
    assert.equal(getter.call(bytes), 0);
    assert.equal(cache.reservedBytes, first);
    cache.releaseReservation(bytes.residentScores.token);
    bytes.residentScores.token = undefined;
    scores.mode = 'literal';
    assert.equal(getter.call(bytes), 0);
  }
});

test('large score ranks preserve every literal across the 65536 distinct word boundary', async () => {
  const entries = 524288, data = Buffer.alloc(64 + entries * 8);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  for (let i = 0; i < entries; i += 8) {
    data.writeUInt32LE(i, 64 + i * 8);
    data.writeUInt32LE((0xfff80000 ^ i) >>> 0, 68 + i * 8);
  }
  const valuesSha256 = hash(data.subarray(64));
  encodeScoreHeader(entries, entries, valuesSha256).copy(data);
  const scores = { entries, rows: entries, valuesSha256, file: { bytes: data.length, sha256: hash(data) } };
  const cache = new PageCache(8 * 1024 * 1024);
  const owner = new PagedBytes({
    sizes: { 'scores.bin': data.length },
    async read(name, at, length) { return data.subarray(at, at + length); }
  }, cache);
  owner.manifest = { scores, remappedDocuments: {} };
  owner.dictionaryTransport = { activeFrames: 0, peakActiveFrames: 0, headersValidated: 0, rowsResolved: 0, pageRequests: 0 };
  owner.ensureScoreHeader = async () => assert.fail('missing retained score');
  const table = owner.residentScores = new ResidentScores(owner);
  const frame = Buffer.alloc(16 + 128 * 28), ids = new Uint32Array(128);
  frame.writeUInt32LE(SHORT_FRAME_TAG);
  for (let pass = 0; pass < 3; pass++) {
    if (pass === 1) assert.equal(table.snapshot().compact, false);
    for (let i = 0; i < entries; i += 1024) {
      for (let j = 0; j < 128; j++) ids[j] = i + 8 * j;
      await table.resolve(frame, ids, null, owner.cacheEpoch, cache.epoch);
      for (let j = 0; j < 128; j++) {
        const id = i + 8 * j;
        assert.equal(frame.readUInt32LE(36 + 28 * j), id);
        assert.equal(frame.readUInt32LE(40 + 28 * j), (0xfff80000 ^ id) >>> 0);
      }
    }
  }
  const ready = table.snapshot();
  assert(ready.compact); assert.equal(ready.sampledWords, 65536);
  assert.equal(ready.backingBytes, compactScoreBytes(entries, 65536));
  assert(ready.peakReservationBytes <= cache.maxBytes);
  owner.clear(); assert.equal(cache.retained, 0);
});

test('descriptor hints promote the live entry and relinquish backing on every removal path', () => {
  const cache = new PageCache(64 * 1024), cursor = {}, second = {}, key = 'a:compact:blocks.bin:4';
  const first = cache.set(key, Buffer.alloc(3600, 81));
  const occupied = cache.retained;
  cache.hintFrame(cursor, 'a', 4, first); cache.hintFrame(second, 'a', 4, first);
  assert.equal(cache.retained, occupied);
  cache.set('b:other', Buffer.alloc(17, 7));
  assert.equal(cache.frameHit(cursor, 'b', 4), undefined);
  assert.equal(cache.frameHit(cursor, 'a', 5), undefined);
  assert.equal(new PageCache().frameHit(cursor, 'a', 4), undefined);
  assert.strictEqual(cache.frameHit(cursor, 'a', 4), first);
  assert.equal(cache.newest.key, key);
  const next = cache.set(key, Buffer.alloc(3600, 82));
  for (const hint of [cursor, second]) {
    assert.equal(cache.frameHit(hint, 'a', 4), undefined);
    assert.equal(hint.frameHint.slab, undefined); assert.equal(hint.frameHint.older, undefined);
    assert.equal(hint.frameHint.newer, undefined); assert.equal(hint.frameHint.bytes, undefined);
  }
  cache.set('b:later', Buffer.alloc(17, 9));
  cache.hintFrame(cursor, 'a', 4, first);
  assert.equal(cache.frameHit(cursor, 'a', 4), undefined);
  cache.hintFrame(cursor, 'a', 4, next);
  assert.equal(cache.newest.key, 'b:later');
  cache.clear('b'); assert.strictEqual(cache.frameHit(cursor, 'a', 4), next);
  cache.clear('a'); assert.equal(cache.frameHit(cursor, 'a', 4), undefined);
  assert.equal(cache.retained, 0);
  for (const action of ['evict', 'clear']) {
    const held = cache.set(key, Buffer.alloc(3600, 83));
    cache.hintFrame(cursor, 'a', 4, held);
    for (let i = 0; i < (action === 'evict' ? 20 : 2); i++)
      cache.set('b:' + i, Buffer.alloc(PAGE_BYTES, i));
    if (action === 'clear') cache.clear();
    assert.equal(cache.frameHit(cursor, 'a', 4), undefined);
    assert.equal(cursor.frameHint.slab, undefined);
    assert.equal(cursor.frameHint.bytes, undefined);
    assert.equal(cursor.frameHint.newer, undefined);
    assert.equal(held.at(-1), 83);
    cache.clear(); assert.equal(cache.retained, 0);
  }
  assert.equal(first[0], 81); assert.equal(next[0], 82);
});


test('reserved dictionary loads cover the exact tail and discard failed ranges before retry', async () => {
  const entries = 65539, data = Buffer.alloc(64 + entries * 8);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  for (let i = 0; i < entries; i++) data.writeDoubleLE(i + 0.25, 64 + i * 8);
  const valuesSha256 = hash(data.subarray(64));
  encodeScoreHeader(entries, entries, valuesSha256).copy(data);
  const scores = { entries, rows: entries, valuesSha256, file: { bytes: data.length, sha256: hash(data) } };
  const cache = new PageCache(2 * 1024 * 1024), calls = [];
  const failure = Object.freeze({ failed: true });
  let fail = true;
  const owner = new PagedBytes({
    sizes: { 'scores.bin': data.length },
    async read(file, start, length) {
      assert.equal(file, 'scores.bin');
      assert.equal(start, calls.length ? calls.at(-1)[0] + calls.at(-1)[1] : 0);
      assert.equal(length, Math.min(8 * 8192, data.length - start));
      calls.push([start, length]);
      assert(cache.reservedBytes >= data.length && cache.retained <= cache.maxBytes);
      if (start && fail) throw failure;
      return data.subarray(start, start + length);
    }
  }, cache);
  owner.manifest = { scores, remappedDocuments: {} };
  owner.dictionaryTransport = { activeFrames: 0, peakActiveFrames: 0, headersValidated: 0, rowsResolved: 0, pageRequests: 0 };
  const table = owner.residentScores = new ResidentScores(owner);
  const run = () => table.resolve(Buffer.alloc(16 + 3 * 48), Uint32Array.of(0, 16376, entries - 1),
    null, owner.cacheEpoch, cache.epoch);
  await assert.rejects(run(), reason => reason === failure);
  assert.equal(owner.dictionaryTransport.activeFrames, 0);
  assert.equal(cache.reservedBytes, 0);
  assert.equal(table.snapshot().state, 'absent');
  assert.equal(calls.length, 2);
  fail = false; calls.length = 0;
  const frame = await run();
  assert.equal(calls.at(-1)[1], 88);
  assert.equal(frame.readDoubleLE(48), 0.25);
  assert.equal(frame.readDoubleLE(96), 16376.25);
  assert.equal(frame.readDoubleLE(144), entries - 0.75);
  owner.clear();
  assert.equal(cache.reservedBytes, 0);
});


test('admit only fully checked identity groups and preserve exact fallback across restart boundaries', () => {
  const parts = [], expected = [];
  for (let row = 0; row < 33; row++) {
    const text = Buffer.from(JSON.stringify('group-' + row));
    const prefix = row % 16 ? 7 : 0;
    parts.push(Buffer.from([prefix, text.length - prefix]), text.subarray(prefix));
    expected.push(text);
  }
  const raw = Buffer.concat(parts), header = { count: expected.length, rawBytes: raw.length,
    identityBytes: expected.reduce((n, b) => n + b.length, 0), maximumIdentityBytes: expected[32].length };
  const reference = materializeIdentityPage(raw, header);
  const direct = expected.map((_, row) => identityFromPage(raw, header, row));
  assert.throws(() => identityFromPage(raw, header, 33), /outside/);
  assert.throws(() => identityFromPage(raw, { ...header, identityBytes: 1 }, 0), /coverage/);
  const broken = Buffer.from(raw);
  broken[broken.length - expected[32].length - 2] = 1;
  assert.throws(() => identityFromPage(broken, header, 0), /row extent/);
  const cache = new PageCache(), key = 'a:id:3';
  const stored = materializeIdentityPage(raw, header, cache, key);
  assert.deepEqual(stored, reference);
  assert.strictEqual(cache.get(key), stored);
  const charge = cache.retained;
  assert.throws(() => materializeIdentityPage(raw, { ...header, identityBytes: 1 }, cache, key), /coverage/);
  assert.strictEqual(cache.get(key), stored);
  assert.equal(cache.retained, charge);
  const tiny = new PageCache(raw.length + 184 + 2 * key.length);
  const owned = materializeIdentityPage(raw, header, tiny, key);
  assert.equal(tiny.retained, 0);
  assert.equal(owned.buffer.byteLength, reference.length);
  cache.clear(); raw.fill(0);
  assert.deepEqual(direct, expected);
  for (const frame of [stored, owned]) {
    assert.deepEqual(frame, reference);
    for (const [i, text] of expected.entries()) assert.deepEqual(identityFromFrame(frame, i), text);
    assert.throws(() => identityFromFrame(frame, 33), /outside/);
  }
});


test('identity prefix and suffix integers remain canonical at each short boundary', () => {
  const number = n => {
    const b = Buffer.alloc(5);
    return b.subarray(0, putUnsigned(b, 0, n));
  };
  for (const length of [2, 3, 125, 126, 127, 128, 129, 16382, 16383, 16384]) {
    const key = x => Buffer.from(JSON.stringify('a'.repeat(length - 1) + x));
    const a = key('x'), b = key('y'), c = Buffer.from(JSON.stringify('z'.repeat(length - 2)));
    const raw = Buffer.concat([number(0), number(a.length), a,
      number(length), number(2), b.subarray(length), number(0), number(c.length), c]);
    const header = { rawBytes: raw.length, count: 3,
      identityBytes: a.length + b.length + c.length, maximumIdentityBytes: a.length };
    const frame = materializeIdentityPage(raw, header);
    assert.deepEqual(identityFromPage(raw, header, 0), a);
    assert.deepEqual(identityFromPage(raw, header, 1), b);
    assert.deepEqual(identityFromPage(raw, header, 2), c);
    assert.deepEqual(identityFromFrame(frame, 0), a);
    assert.deepEqual(identityFromFrame(frame, 1), b);
    assert.deepEqual(identityFromFrame(frame, 2), c);
  }
  const invalid = input => materializeIdentityPage(Buffer.from(input),
    { rawBytes: input.length, count: 1, identityBytes: 2, maximumIdentityBytes: 2 });
  for (const part of [[], [0], [128], [0, 128], [0, 128, 128, 128, 128, 128, 1]])
    assert.throws(() => invalid(part), /truncated identity integer/);
  for (const part of [[128, 0], [0, 130, 0, 34, 34], [0, 255, 255, 255, 255, 16]])
    assert.throws(() => invalid(part), /noncanonical identity integer/);
  for (const part of [[1, 1, 34], [0, 1, 34], [0, 2, 34]])
    assert.throws(() => invalid(part), /identity row extent differs/);
  assert.throws(() => invalid([0, 2, 34, 34, 0]), /identity page coverage differs/);
});

test('identity directory pages are independently evictable with exact backing', () => {
  const cache = new PageCache(PAGE_BYTES + 600);
  const full = Buffer.alloc(PAGE_BYTES, 1);
  const first = cache.admitDirectory('a:d:0', full);
  assert.strictEqual(first.buffer, full.buffer);
  assert.strictEqual(cache.get('a:d:0'), first);
  assert.equal(cache.active, undefined); assert.equal(cache.headSerial, 0);
  const view = Buffer.alloc(PAGE_BYTES * 2, 9).subarray(10, 1010);
  const last = cache.admitDirectory('a:d:1', view);
  assert.equal(last.buffer.byteLength, view.length); assert.deepEqual(last, view);
  assert.equal(cache.get('a:d:0'), undefined);
  assert.strictEqual(cache.get('a:d:1'), last);
  assert(cache.retained <= cache.maxBytes);
  assert.equal(cache.admitDirectory('a:d:2', Buffer.alloc(PAGE_BYTES + 1)), undefined);
  const token = cache.reserve('b', 1024, {}, 'b:d:');
  assert(token); assert.equal(cache.admitDirectory('b:d:0', view), undefined);
  assert.equal(cache.admitDirectory('a:d:3', full), undefined);
  cache.clear('a'); assert.equal(cache.retained, 1024);
  cache.releaseReservation(token); assert.equal(cache.retained, 0);
  assert.equal(first.at(-1), 1); assert.equal(last.at(-1), 9);
});

test('a busy score load widens only its remaining reads and never blocks a second frame', { timeout: 5000 }, async () => {
  const entries = 96001, data = Buffer.alloc(64 + entries * 8);
  const hash = b => createHash('sha256').update(b).digest('hex');
  data.writeDoubleLE(1.25, 64); data.writeDoubleLE(2.75, data.length - 8);
  const valuesSha256 = hash(data.subarray(64));
  encodeScoreHeader(entries, entries * 2, valuesSha256).copy(data);
  const scores = { entries, rows: entries * 2, valuesSha256, file: { bytes: data.length, sha256: hash(data) } };
  const cache = new PageCache(4 * 1024 * 1024), reads = [];
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const owner = new PagedBytes({
    sizes: { 'scores.bin': data.length },
    async read(name, at, length) {
      if (length !== 8) {
        reads.push([at, length]);
        if (reads.length === 1) await first;
      }
      return data.subarray(at, at + length);
    }
  }, cache);
  owner.manifest = { scores };
  owner.dictionaryTransport = { activeFrames: 0, peakActiveFrames: 0, headersValidated: 1, rowsResolved: 0, pageRequests: 0 };
  owner.scoreHeaderValidated = true; owner.ensureScoreHeader = async () => {};
  const table = owner.residentScores = new ResidentScores(owner);
  const resolve = async id => {
    const frame = Buffer.alloc(64); frame.writeUInt32LE(3);
    const result = await table.resolve(frame, Uint32Array.of(id), null, owner.cacheEpoch, cache.epoch);
    assert.strictEqual(result, frame);
    return frame.readDoubleLE(48);
  };
  const pending = resolve(0);
  try {
    assert.equal(await resolve(entries - 1), 2.75);
    assert.equal(table.state, 'loading');
    assert.equal(table.busyFallbacks, 1);
  } finally { release(); }
  assert.equal(await pending, 1.25);
  assert.deepEqual(reads[0], [0, 8 * PAGE_BYTES]);
  assert.deepEqual(reads[1], [8 * PAGE_BYTES, 64 * PAGE_BYTES]);
  let end = 0;
  for (const [at, size] of reads) {
    assert.equal(at, end); assert(size <= 64 * PAGE_BYTES); end += size;
  }
  assert.equal(end, data.length);
  table.retire(); reads.length = 0;
  assert.equal(await resolve(entries - 1), 2.75);
  assert(reads.every(([, size]) => size <= 8 * PAGE_BYTES));
  assert.equal(table.loadsCompleted, 2);
  assert.equal(owner.dictionaryTransport.activeFrames, 0);
  table.retire();
});

test('score byte columns reconstruct colliding final bytes and preserve sparse ranks', async () => {
  const entries = 65537, hash = b => createHash('sha256').update(b).digest('hex');
  for (const collision of [-1, 2, 8184, 32769, entries - 1]) {
    const data = Buffer.alloc(entries * 8 + 64);
    for (let i = 0; i < entries; i++) {
      data.writeUInt32LE(Math.imul(i, 0xcf441713) >>> 0, 64 + 8 * i);
      data.writeUInt32LE((0x7ff80000 ^ (i & 65535) ^ ((i & 1) << 31) ^ ((i & 1) << 16)) >>> 0, 68 + 8 * i);
    }
    if (collision > 0) data[71 + collision * 8] ^= 1;
    const valuesSha256 = hash(data.subarray(64));
    encodeScoreHeader(entries, entries * 2, valuesSha256).copy(data);
    const scores = { entries, rows: entries * 2, valuesSha256, file: { bytes: data.length, sha256: hash(data) } };
    const cache = new PageCache(2 * 1024 * 1024);
    const owner = new PagedBytes({
      sizes: { 'scores.bin': data.length },
      async read(name, at, length) {
        const outer = new Uint8Array(length + 8);
        const start = at % 131072 ? 3 : 0;
        outer.set(data.subarray(at, at + length), start);
        return outer.subarray(start, start + length);
      }
    }, cache);
    owner.manifest = { scores, remappedDocuments: {} };
    owner.dictionaryTransport = { activeFrames: 0, peakActiveFrames: 0, headersValidated: 0, rowsResolved: 0, pageRequests: 0 };
    owner.ensureScoreHeader = async () => assert.fail('sampled literal lost');
    const table = owner.residentScores = new ResidentScores(owner);
    const sample = [0, 1, 2, 31, 32, 8183, 8184, 32768, 32769, 65535, 65536];
    const frame = Buffer.alloc(16 + sample.length * 28);
    frame.writeUInt32LE(SHORT_FRAME_TAG);
    const check = async () => {
      const ids = Uint32Array.from(sample);
      await table.resolve(frame, ids, null, owner.cacheEpoch, cache.epoch);
      for (let j = 0; j < sample.length; j++) {
        const pos = 64 + sample[j] * 8;
        assert.deepEqual(frame.subarray(36 + j * 28, 44 + j * 28), data.subarray(pos, pos + 8));
        assert.equal(ids[j], 0xffffffff);
      }
    };
    data[70] ^= 1;
    await assert.rejects(check(), /digest differs/);
    assert.equal(cache.reservedBytes, 0);
    data[70] ^= 1;
    await check();
    const ready = table.snapshot(), bitmap = Math.ceil(entries / 32) * 4;
    const nativeLittleEndian = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
    const columns = entries * 7 + 256 + (collision < 0 ? 0 : entries - collision);
    assert.equal(ready.backingBytes, bitmap + (nativeLittleEndian ? columns : data.length));
    assert.equal(ready.reservationBytes, cache.reservedBytes);
    assert(ready.peakBackingBytes <= ready.peakReservationBytes);
    for (let i = 0; i < 560; i++) await check();
    assert(table.snapshot().compact);
    assert.equal(table.snapshot().backingBytes, compactScoreBytes(entries, sample.length));
    owner.clear();
    assert.equal(cache.retained, 0);
  }
});

test('identity reconstruction handles growing and shrinking prefixes and empty suffixes', () => {
  const expected = [], parts = [], lengths = [2, 31, 32, 33, 128, 266, 1, 0, 3, 95, 31, 32, 33];
  const encode = n => {
    const b = Buffer.alloc(5);
    return b.subarray(0, putUnsigned(b, 0, n));
  };
  let prior = Buffer.alloc(0);
  for (let row = 0; row < 512; row++) {
    let prefix = row % 16 ? (row * 79) % (prior.length + 1) : 0;
    const n = row % 16 ? lengths[row % lengths.length] : 160;
    if (n === 0) prefix = prior.length;
    const tail = Buffer.alloc(Math.max(n, 2 - prefix), (row * 97) & 255);
    parts.push(encode(prefix), encode(tail.length), tail);
    prior = Buffer.concat([prior.subarray(0, prefix), tail]);
    expected.push(prior);
  }
  const raw = Buffer.concat(parts);
  const header = { count: expected.length, rawBytes: raw.length,
    identityBytes: expected.reduce((n, b) => n + b.length, 0),
    maximumIdentityBytes: Math.max(...expected.map(b => b.length)) };
  const frame = materializeIdentityPage(raw, header);
  const outputs = expected.map((_, row) => identityFromPage(raw, header, row));
  raw.fill(255);
  for (const [row, bytes] of expected.entries()) {
    assert.deepEqual(outputs[row], bytes);
    assert.equal(outputs[row].buffer.byteLength, bytes.length);
    const fromFrame = identityFromFrame(frame, row);
    assert.deepEqual(fromFrame, bytes);
    fromFrame.fill(0);
    assert.deepEqual(identityFromFrame(frame, row), bytes);
  }
});

test('reservation exclusions follow reordered entries, shared prefixes and paired pages', () => {
  const cache = new PageCache(1024 * 1024), retired = [];
  function reserve(scope, prefix) {
    const token = cache.reserve(scope, 256, { retire() {
      retired.push(scope); cache.releaseReservation(token);
    } }, prefix);
    assert(token); return token;
  }
  const keep = cache.set('keep:0', Buffer.from([1]));
  const held = cache.set('busy:0', Buffer.from([2]));
  cache.set('busy:1', Buffer.from([3]));
  assert.strictEqual(cache.get('keep:0'), keep);
  cache.set('busy:2', Buffer.from([4]));
  const first = reserve('first', 'busy:');
  assert.equal(cache.entries.size, 1);
  assert.strictEqual(cache.get('keep:0'), keep);
  assert.equal(cache.oldest, cache.newest);
  assert.equal(held[0], 2);
  const pair = Buffer.alloc(2 * PAGE_BYTES, 7);
  const attempt = () => cache.admitHead('keep:1', pair, 'keep', 1, 'busy:3');
  assert.equal(attempt(), undefined);
  assert.equal(cache.get('keep:1'), undefined);
  reserve('shared', 'busy:');
  cache.releaseReservation(first);
  cache.set('busy:0', held);
  assert.equal(cache.get('busy:0'), undefined);
  const extra = reserve('other', 'keep:');
  assert.equal(cache.entries.size, 0);
  assert.equal(cache.admitDirectory('keep:4', keep), undefined);
  cache.clear('shared');
  assert.deepEqual(retired, ['shared']);
  assert.strictEqual(cache.set('busy:0', held), cache.get('busy:0'));
  assert.equal(attempt(), undefined);
  cache.releaseReservation(extra);
  assert(attempt());
  assert.equal(cache.get('busy:3').at(-1), 7);
  assert(cache.retained <= cache.maxBytes);
  cache.clear(); assert.equal(cache.retained, 0);
});

test('score tiles preserve every bit width through split reads, sparse promotion and clear', async () => {
  const hash = b => createHash('sha256').update(b).digest('hex');
  for (const mode of ['mixed', 'wide', 'same', 'partial']) {
    const entries = mode === 'partial' ? 131131 : 131073;
    const data = Buffer.alloc(64 + entries * 8);
    for (let i = 0; i < entries; i++) {
      const width = mode === 'partial' ? 11 : mode === 'same' ? 0 : mode === 'wide' ? 32 : Math.floor(i / 128) % 33;
      const mask = 2 ** width - 1;
      const value = i % 32 === 0 ? 0 : i % 32 === 1 ? mask : (Math.imul(i, 0x9e3779b1) & mask) >>> 0;
      data.writeUInt32LE(Math.imul(i, 0x27d4eb2d) >>> 0, 64 + i * 8);
      data.writeUInt32LE(0xffffffff - value, 68 + i * 8);
    }
    const valuesSha256 = hash(data.subarray(64));
    encodeScoreHeader(entries, entries, valuesSha256).copy(data);
    const scores = { entries, rows: entries, valuesSha256, file: { bytes: data.length, sha256: hash(data) } };
    const cache = new PageCache(4 * 1024 * 1024);
    const owner = new PagedBytes({
      sizes: { 'scores.bin': data.length },
      async read(name, at, length) {
        if (table.state === 'loading') ranges.push([at, length]);
        const view = new Uint8Array(length + 4).subarray(at ? 3 : 0, (at ? 3 : 0) + length);
        view.set(data.subarray(at, at + length)); return view;
      },
    }, cache);
    owner.manifest = { scores, remappedDocuments: {} };
    owner.dictionaryTransport = { activeFrames: 0, peakActiveFrames: 0, headersValidated: 0, rowsResolved: 0, pageRequests: 0 };
    owner.ensureScoreHeader = async () => assert.fail('missing score');
    const table = owner.residentScores = new ResidentScores(owner);
    const ranges = [];
    const sample = [...Array.from({ length: 128 * 33 }, (_, i) => i), 8183, 8184, 8191, 8192,
      32767, 32768, 65535, 65536, entries - 10, entries - 2, entries - 1];
    if (mode === 'partial') {
      for (let i = entries - 59; i < entries; i++) if (!sample.includes(i)) sample.push(i);
    }
    async function check(keys) {
      const ids = Uint32Array.from(keys), frame = Buffer.alloc(16 + keys.length * 28);
      frame.writeUInt32LE(SHORT_FRAME_TAG);
      await table.resolve(frame, ids, null, owner.cacheEpoch, cache.epoch);
      for (let i = 0; i < keys.length; i++) {
        const src = 64 + keys[i] * 8, dst = 36 + i * 28;
        assert.equal(frame.readUInt32LE(dst), data.readUInt32LE(src));
        assert.equal(frame.readUInt32LE(dst + 4), data.readUInt32LE(src + 4));
      }
      assert(cache.retained <= cache.maxBytes);
    }
    for (let i = 0; i < sample.length; i += 128) await check(sample.slice(i, i + 128));
    const initial = table.snapshot();
    // Both final extents include the header and a partial tile.
    assert.deepEqual(ranges, [[0, 65536], [65536, 262144], [327680, 262144],
      [589824, 262144], [851968, data.length - 851968]]);
    const limit = 32 * PAGE_BYTES;
    let consumed = 0;
    for (const [at, size] of ranges) {
      assert.equal(at, consumed);
      assert.equal(at % PAGE_BYTES, 0);
      assert(size > 0 && size <= limit);
      consumed += size;
    }
    assert.equal(consumed, data.length);
    assert.equal(ranges.length, 1 + Math.ceil((data.length - 65536) / limit));
    assert.equal(initial.loadReadBytes, data.length);
    assert(!initial.compact); assert(initial.backingBytes <= initial.reservationBytes);
    assert(initial.peakBackingBytes <= initial.peakReservationBytes);
    if (mode === 'same' && new Uint8Array(Uint16Array.of(1).buffer)[0] === 1)
      assert(initial.backingBytes < 5 * entries);
    // Leave too little space for a second owner. Mixed and full-width
    // tile runs can release the high words within the existing charge.
    const press = mode !== 'same' && new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
    const peer = press && cache.reserve('peer', cache.maxBytes - cache.retained - 64,
      { retire() { cache.releaseReservation(peer); } }, 'peer:immutable:');
    if (press) assert(peer);
    for (let pass = 0; pass < 4; pass++)
      for (let i = 0; i < sample.length; i += 128) await check(sample.slice(i, i + 128));
    assert(table.compacted);
    // Re-read full upper lanes and a partial group before any insertion.
    await check([255, 224, 127, 96, 0, 256, 511, 1023, entries - 1]);
    if (press) {
      const compact = table.snapshot();
      assert.equal(compact.peakReservationBytes, initial.peakReservationBytes);
      assert(compact.peakBackingBytes <= compact.peakReservationBytes);
      assert.equal(compact.backingBytes, compactScoreBytes(entries, sample.length));
      assert.equal(cache.reservedBytes, compact.reservationBytes + peer.charge);
      cache.releaseReservation(peer);
      owner.ensureScoreHeader = async () => assert(owner.scoreHeaderValidated);
      await check([9004, 9002, 9001, 9003]);
      assert([...cache.entries.keys()].some(key => key.startsWith(owner.scope + ':scores.bin:')));
      for (const key of [...cache.entries.keys()]) cache.remove(key);
      await check([9001, 9003, 9004, 9002]);
      assert.equal(cache.entries.size, 0);
    }
    for (let i = 0; i < sample.length; i += 128) await check(sample.slice(i, i + 128).reverse());
    owner.clear(); assert.equal(cache.retained, 0);
  }
});

test('familiar score runs restart on a new frame and release the table only under pressure', async () => {
  const entries = 32768, data = Buffer.alloc(64 + entries * 8);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  for (let i = 0; i < entries; i++) {
    data.writeUInt32LE(i, 64 + i * 8);
    data.writeUInt32LE(0xfff80000 + i, 68 + i * 8);
  }
  const valuesSha256 = hash(data.subarray(64));
  encodeScoreHeader(entries, entries, valuesSha256).copy(data);
  const scores = { entries, rows: entries, valuesSha256, file: { bytes: data.length, sha256: hash(data) } };
  const cache = new PageCache(1024 * 1024);
  let reads = 0;
  const owner = new PagedBytes({
    sizes: { 'scores.bin': data.length },
    async read(name, at, length) { reads++; return data.subarray(at, at + length); },
  }, cache);
  owner.manifest = { scores, remappedDocuments: {} };
  owner.dictionaryTransport = { activeFrames: 0, peakActiveFrames: 0, headersValidated: 0, rowsResolved: 0, pageRequests: 0 };
  owner.ensureScoreHeader = async () => assert(owner.scoreHeaderValidated);
  const table = owner.residentScores = new ResidentScores(owner);
  async function frame(start) {
    const ids = Uint32Array.from({ length: 128 }, (_, i) => i + start);
    const bytes = Buffer.alloc(16 + ids.length * 28);
    bytes.writeUInt32LE(SHORT_FRAME_TAG);
    await table.resolve(bytes, ids, null, owner.cacheEpoch, cache.epoch);
    for (let i = 0; i < ids.length; i++) {
      assert.equal(bytes.readUInt32LE(36 + 28 * i), i + start);
      assert.equal(bytes.readUInt32LE(40 + 28 * i), 0xfff80000 + i + start);
    }
    assert(cache.retained <= cache.maxBytes);
  }
  for (let i = 0; i < 15; i++) await frame(128 * i);
  for (let i = 0; i < 8; i++) await frame(128 * i);
  assert(!table.compacted);
  const peer = cache.reserve('peer', cache.maxBytes - cache.retained - 65536,
    { retire() { cache.releaseReservation(peer); } }, 'peer:');
  assert(peer);
  await frame(1920);
  const loaded = reads, original = table.snapshot().reservationBytes;
  for (let i = 0; i < 7; i++) await frame(128 * i);
  assert(!table.compacted);
  await frame(0);
  assert(table.compacted);
  assert.equal(table.snapshot().sampledWords, 2048);
  assert(table.snapshot().reservationBytes < original);
  await frame(1920); assert.equal(reads, loaded);
  await frame(entries - 128); assert(reads > loaded);
  cache.clear(); assert.equal(cache.retained, 0); assert(!table.compacted);
});

test('integer score slopes reconstruct ascending and descending tiles and sparse ranks', async () => {
  const entries = 131073, hash = b => createHash('sha256').update(b).digest('hex');
  for (const mode of ['linear', 'uneven', 'ordered']) {
    const data = Buffer.alloc(64 + entries * 8);
    for (let i = 0; i < entries; i++) {
      const row = i % 128, k = i >>> 7;
      const step = (k & 1) ? 157 : 43;
      const offset = mode === 'linear' ? 0 : ((row * 17 + k) % 31);
      // Repeated endpoints, both orders and low widths from zero to
      // 25. Keep an occasional inversion to exercise the fallback.
      const bits = 3 + (((k >>> 2) * 2 + (k & 1)) % 30);
      const span = 2 ** bits - 1, x = Math.max(0, Math.min(96, row - 16));
      let delta = step * row + offset;
      if (mode === 'ordered') {
        delta = Math.floor(span * x * x / (96 * 96));
        if (k % 32 === 31 && row === 41) delta = span;
      }
      const value = (k & 2) ? 0xffffffff - delta : delta;
      data.writeUInt32LE(Math.imul(i, 0x27d4eb2d) >>> 0, 64 + i * 8);
      data.writeUInt32LE(0xffffffff - value, 68 + i * 8);
    }
    const valuesSha256 = hash(data.subarray(64));
    encodeScoreHeader(entries, entries, valuesSha256).copy(data);
    const scores = { entries, rows: entries, valuesSha256, file: { bytes: data.length, sha256: hash(data) } };
    const cache = new PageCache(4 * 1024 * 1024);
    const owner = new PagedBytes({
      sizes: { 'scores.bin': data.length },
      async read(name, at, length) {
        const view = new Uint8Array(length + 4).subarray(at ? 3 : 0, (at ? 3 : 0) + length);
        view.set(data.subarray(at, at + length)); return view;
      },
    }, cache);
    owner.manifest = { scores, remappedDocuments: {} };
    owner.dictionaryTransport = { activeFrames: 0, peakActiveFrames: 0, headersValidated: 0, rowsResolved: 0, pageRequests: 0 };
    owner.ensureScoreHeader = async () => assert.fail('missing score');
    const table = owner.residentScores = new ResidentScores(owner);
    const sample = [...Array.from({ length: 128 * (mode === 'ordered' ? 64 : 33) }, (_, i) => i), 8183, 8184, 8191, 8192,
      32767, 32768, 65535, 65536, entries - 10, entries - 2, entries - 1];
    async function check(keys) {
      const ids = Uint32Array.from(keys), frame = Buffer.alloc(16 + keys.length * 28);
      frame.writeUInt32LE(SHORT_FRAME_TAG);
      await table.resolve(frame, ids, null, owner.cacheEpoch, cache.epoch);
      for (let i = 0; i < keys.length; i++) {
        const src = 64 + keys[i] * 8, dst = 36 + i * 28;
        assert.equal(frame.readUInt32LE(dst), data.readUInt32LE(src));
        assert.equal(frame.readUInt32LE(dst + 4), data.readUInt32LE(src + 4));
      }
      assert(cache.retained <= cache.maxBytes);
    }
    for (let i = 0; i < sample.length; i += 128) await check(sample.slice(i, i + 128));
    const initial = table.snapshot();
    assert(!initial.compact); assert(initial.backingBytes <= initial.reservationBytes);
    assert(initial.peakBackingBytes <= initial.peakReservationBytes);
    if (mode === 'linear' && new Uint8Array(Uint16Array.of(1).buffer)[0] === 1)
      assert(initial.backingBytes < 5 * entries);
    for (let pass = 0; pass < 4; pass++)
      for (let i = 0; i < sample.length; i += 128) await check(sample.slice(i, i + 128));
    assert(table.compacted);
    for (let i = 0; i < sample.length; i += 128) await check(sample.slice(i, i + 128).reverse());
    owner.clear(); assert.equal(cache.retained, 0);
  }
});

test('identity validation alternates short lengths and canonical continuations across restarts', () => {
  const rows = [], parts = [];
  for (let i = 0; i < 49; i++) {
    const prefix = i % 16 === 0 ? 0 : i % 3 === 1 ? 130 : 2;
    const suffix = i % 3 === 0 ? 145 : 3;
    const sizes = Buffer.alloc(10), value = Buffer.alloc(suffix, i + 1);
    const end = putUnsigned(sizes, putUnsigned(sizes, 0, prefix), suffix);
    parts.push(sizes.subarray(0, end), value);
    rows.push(prefix ? Buffer.concat([rows.at(-1).subarray(0, prefix), value]) : value);
  }
  const raw = Buffer.concat(parts), lengths = rows.map(x => x.length);
  const header = { count: rows.length, rawBytes: raw.length,
    identityBytes: lengths.reduce((a, b) => a + b), maximumIdentityBytes: Math.max(...lengths) };
  const frame = materializeIdentityPage(raw, header);
  for (const [i, bytes] of rows.entries()) {
    assert.deepEqual(identityFromPage(raw, header, i), bytes);
    assert.deepEqual(identityFromFrame(frame, i), bytes);
  }
  const bad = Buffer.from(raw);
  bad[bad.length - 146] = 0;
  assert.throws(() => identityFromPage(bad, header, 0), /noncanonical/);
  assert.throws(() => materializeIdentityPage(bad, header), /noncanonical/);
});

test('every full and partial restart rejects a borrowed prefix before admission', () => {
  const count = 497, raw = Buffer.from([0, 2, 34, 34]);
  const page = Buffer.concat(Array(count).fill(raw));
  const header = { count, rawBytes: page.length, identityBytes: count * 2, maximumIdentityBytes: 2 };
  const cache = new PageCache(), key = 'group:independent';
  for (let row = 0; row < count; row += 16) {
    page[row * 4] = 1;
    assert.throws(() => identityFromPage(page, header, 0), /row extent/);
    assert.throws(() => materializeIdentityPage(page, header, cache, key), /row extent/);
    assert.equal(cache.retained, 0);
    page[row * 4] = 0;
  }
  assert.deepEqual(identityFromPage(page, header, count - 1), raw.subarray(2));
});

test('a reused directory survives one rotation under posting pressure and remains independently evictable', () => {
  const size = PAGE_BYTES, cost = size + 280 + 6;
  const cache = new PageCache(3 * cost + 1024);
  const token = cache.reserve('fixed', 1024, {}, 'fixed:');
  const add = n => cache.admitRange('x:' + n, Buffer.allocUnsafeSlow(size).fill(n));
  const original = Buffer.allocUnsafeSlow(size).fill(89);
  const page = cache.admitDirectory('d:0', original);
  assert.strictEqual(page.buffer, original.buffer);
  assert.equal(cache.retained, cost + 1024);
  assert(add(1)); assert(add(2));
  assert.strictEqual(cache.get('d:0'), page);
  assert(add(3)); assert(add(4)); assert(add(5));
  assert(cache.entries.has('d:0')); assert(!cache.entries.has('x:3'));
  assert(add(6)); assert(add(7)); assert(!cache.entries.has('d:0'));
  assert.equal(cache.headSerial, 0);
  assert(cache.retained <= cache.maxBytes);
  cache.clear('x'); cache.releaseReservation(token);
  assert.equal(cache.retained, 0); assert.equal(page.at(-1), 89);
});

test('verified identity pages retain one eviction turn under reservation pressure', () => {
  const size = 288, key = 'i:0', cost = size + 280 + 6;
  const cache = new PageCache(3 * cost + 1024);
  const token = cache.reserve('fixed', 1024, {}, 'fixed:');
  const draw = n => cache.admitRange('x:' + n, Buffer.allocUnsafeSlow(size).fill(n));
  const raw = Buffer.allocUnsafeSlow(size).fill(27);
  assert.equal(cache.admitIdentity(key, raw.subarray(1)), undefined);
  assert.equal(cache.admitIdentity(key, Buffer.allocUnsafeSlow(PAGE_BYTES + 1)), undefined);
  assert.equal(cache.admitIdentity('fixed:i', raw), undefined);
  const page = cache.admitIdentity(key, raw);
  assert.strictEqual(page.buffer, raw.buffer);
  assert.equal(cache.retained, cost + 1024);
  assert.equal(cache.entries.get(key).slab.turns, 0);
  assert(draw(1)); assert(draw(2));
  assert.strictEqual(cache.get(key), page);
  assert.strictEqual(cache.get(key), page);
  assert.equal(cache.entries.get(key).slab.turns, 1);
  assert(draw(3)); assert(draw(4)); assert(draw(5));
  assert(cache.entries.has(key)); assert(!cache.entries.has('x:3'));
  assert(draw(6)); assert(draw(7)); assert(!cache.entries.has(key));
  assert.equal(cache.headSerial, 0);
  assert(cache.retained <= cache.maxBytes);
  cache.clear('x'); cache.releaseReservation(token);
  assert.equal(cache.retained, 0);
  assert(page.every(value => value === 27));
});

test('a new owner replaces its own cached ranges before evicting older unrelated pages', () => {
  const cache = new PageCache(3 * PAGE_BYTES);
  const older = cache.admitDirectory('other:dir:0', Buffer.alloc(PAGE_BYTES, 9));
  const held = cache.admitDirectory('own:dir:0', Buffer.alloc(PAGE_BYTES, 7));
  const initial = cache.retained;
  assert(initial + PAGE_BYTES > cache.maxBytes);
  assert.equal(cache.reserve('own', cache.maxBytes + 1, {}, 'own:dir:'), undefined);
  assert.equal(cache.retained, initial);
  assert.equal(cache.entries.size, 2);
  const token = cache.reserve('own', PAGE_BYTES, {
    retire() { cache.releaseReservation(token); },
  }, 'own:dir:');
  assert(token);
  assert.equal(cache.get('own:dir:0'), undefined);
  assert.equal(cache.get('other:dir:0'), older);
  assert(cache.retained <= cache.maxBytes);
  assert.equal(cache.admitDirectory('own:dir:1', Buffer.alloc(PAGE_BYTES, 4)), undefined);
  assert.equal(held[0], 7);
  cache.clear();
  assert.equal(held.at(-1), 7);
  assert.equal(cache.retained, 0);
});

test('empty active slabs yield to growing owners and independent ranges before live pages', () => {
  for (const removed of [true, false]) for (const action of ['reserve', 'grow', 'range']) {
    const cache = new PageCache(5 * PAGE_BYTES / 2);
    const held = cache.set('tmp:0', Buffer.alloc(2048, 19));
    const older = cache.admitDirectory('old:dir:0', Buffer.alloc(PAGE_BYTES, 11));
    // Either the last reference is gone at entry, or the first eviction
    // drops it while the independent directory is still a live candidate.
    if (removed) cache.remove('tmp:0');
    assert.equal(cache.active.refs, removed ? 0 : 1);
    assert(cache.retained + PAGE_BYTES > cache.maxBytes);
    if (action === 'range') {
      assert(cache.admitDirectory('new:dir:0', Buffer.alloc(PAGE_BYTES, 4)));
    } else {
      const token = cache.reserve('owner', action === 'grow' ? 1024 : PAGE_BYTES, {
        retire() { cache.releaseReservation(token); },
      }, 'owner:');
      assert(token);
      if (action === 'grow') cache.growReservation(token, PAGE_BYTES);
      assert.equal(token.charge, PAGE_BYTES);
    }
    assert.equal(cache.active, undefined);
    assert.equal(cache.get('tmp:0'), undefined);
    assert.equal(cache.get('old:dir:0'), older);
    assert(cache.retained <= cache.maxBytes);
    cache.clear();
    assert.equal(cache.retained, 0);
    assert.equal(held.at(-1), 19);
  }
});

test('reserved slabs cross one MiB without a sudden jump or invalidating held bytes', () => {
  const max = 4 * 1024 * 1024, boundary = 1024 * 1024;
  let previous = 0;
  for (const available of [boundary - 1, boundary, boundary + 1, 1351680, 2097152, 3145728, max]) {
    const cache = new PageCache(max);
    let token;
    if (available < max) {
      token = cache.reserve('held', max - available,
        { retire() { cache.releaseReservation(token); } }, 'other:');
      assert(token);
    }
    const input = Buffer.alloc(319, 11);
    const first = cache.set('live:0', input);
    input.fill(0);
    const pages = Math.floor(available / (8 * (PAGE_BYTES + 256)));
    const growth = available < boundary ? pages : Math.max(15, Math.floor(available / (12 * (PAGE_BYTES + 256))));
    const target = Math.min(32, growth) * PAGE_BYTES;
    assert.equal(cache.active.bytes.length, target);
    if (available === boundary) assert(target >= previous && target - previous <= PAGE_BYTES);
    previous = target;
    for (let i = 1; i <= 260; i++) {
      const n = i % 12 ? PAGE_BYTES : 173;
      const body = cache.set('live:' + i, Buffer.alloc(n, i & 255));
      assert.equal(body.at(-1), i & 255);
      assert(cache.retained <= max);
    }
    assert.equal(first.at(0), 11); assert.equal(first.at(-1), 11);
    cache.clear(); assert.equal(cache.retained, 0);
    assert.equal(first[117], 11);
  }
});
test('an evicted slab is filled again only after every operation that could read it', () => {
  const cache = new PageCache(1024 * 1024), memory = new Set(), page = Buffer.alloc(PAGE_BYTES);
  let number = 0;
  // Admit pages, by default as many as the cache holds, and return the first with its contents.
  const churn = (pages = 128) => {
    let first;
    for (let i = 0; i < pages; i++) {
      page.fill(++number % 251);
      const stored = cache.set('a:' + number, page);
      memory.add(stored.buffer); first ??= { stored, value: number % 251 };
    }
    return first;
  };
  const intact = ({ stored, value }) => stored.every(byte => byte === value);
  const early = cache.begin(), held = churn();
  // Its own later pages, and those of operations that start and end meanwhile, leave a read page alone.
  for (let i = 0; i < 6; i++) { const other = cache.begin(); churn(); cache.end(other, true); }
  assert(intact(held)); cache.end(early, true);
  const settled = memory.size;
  for (let i = 0; i < 24; i++) { const start = cache.begin(); churn(32); cache.end(start, true); }
  assert(memory.size <= settled + 2, 'later operations fill evicted slabs again');
  // A failed operation can still have a page in use.
  const failing = cache.begin(), left = churn(); cache.end(failing, false);
  for (let i = 0; i < 12; i++) { const start = cache.begin(); churn(); cache.end(start, true); }
  assert(intact(left)); assert(cache.retained <= cache.maxBytes);
});
