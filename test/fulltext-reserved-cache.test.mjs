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
