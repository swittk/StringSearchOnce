import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeHybridGroup, decodeHybridGroup, SHORT_FRAME_TAG } from '../src/fulltext/runtime/hybrid-descriptors.mjs';
import { HybridTextReader } from '../src/fulltext/runtime/hybrid-reader.mjs';
import { HybridMetadata } from '../src/fulltext/runtime/hybrid-storage.mjs';
import { resolveScoreFrame } from '../src/fulltext/runtime/score-dictionary.mjs';

function make(tail = {}, head = 123, position = 456, ids) {
  const values = [0x8000000000000000n, 0x3ff0000000000001n, 0x4008000000000000n];
  const rows = [
    { first: 0, last: 8, headBytes: 12, positionBytes: 16 },
    { first: 13, last: 13, headBytes: 0, title: 65535, body: 65535, positionBytes: 65535 },
    { first: 0xffffffff, last: 0xffffffff, headBytes: 0, title: 0, body: 17, positionBytes: 1, ...tail },
  ];
  for (let i = 0; i < rows.length; i++) {
    rows[i].scoreBits = Buffer.alloc(8); rows[i].scoreBits.writeBigUInt64LE(values[i]);
  }
  const blob = encodeHybridGroup(rows, 0, head, position, Buffer.alloc(8192), ids);
  const sizes = { 'postings.heads': head + 200000, 'postings.positions': position + 200000 };
  const read = compact => decodeHybridGroup(blob, 0, 3, sizes, 3, compact);
  return { wide: read(false), short: read(true), rows };
}
function descriptors(frame) {
  const metadata = Object.create(HybridMetadata.prototype);
  metadata.bytes = { page: () => frame };
  const result = [], output = {};
  for (let i = 0; i < 3; i++) {
    assert.equal(metadata.blockInto(i, output), output); result.push({ ...output });
  }
  return result;
}
test('short remapped descriptors preserve singleton counts, full endpoints and literal score bits', () => {
  const { short, wide, rows } = make({}, 0xffffffff - 12, 0xffffffff - 65551);
  assert.equal(short.frame.readUInt32LE(0), SHORT_FRAME_TAG);
  assert.equal(short.frame.buffer.byteLength, 16 + 28 * rows.length);
  assert.deepEqual(descriptors(short.frame), descriptors(wide.frame));
  for (const [i, row] of rows.entries())
    assert.deepEqual(short.frame.subarray(36 + i * 28, 44 + i * 28), row.scoreBits);
});
test('a late wide field restarts the group using the exact original layout', () => {
  for (const args of [[{ title: 65536 }], [{ body: 65536 }], [{ positionBytes: 65536 }],
    [{ headBytes: 65536, first: 13, last: 14 }], [{}, 0xffffffff - 11], [{}, 0, 0xffffffff - 65550]]) {
    const { short, wide } = make(...args);
    assert.equal(short.frame.readUInt32LE(0), 3);
    assert.deepEqual(short.frame, wide.frame);
  }
});
test('paged score lookup resolves all compact scores without touching adjacent descriptor fields', async () => {
  const ids = Uint32Array.of(2, 0, 1);
  const { short, rows } = make({}, 123, 456, ids);
  const page = Buffer.alloc(64 + 24);
  for (const [i, row] of rows.entries()) row.scoreBits.copy(page, 64 + 8 * ids[i]);
  const transport = { activeFrames: 0, peakActiveFrames: 0, pageRequests: 0, rowsResolved: 0 };
  const owner = { dictionaryTransport: transport, manifest: { scores: { file: { bytes: page.length } } },
    async ensureScoreHeader() {}, async page() { return page; } };
  const resolved = await resolveScoreFrame(owner, short.frame, short.ids);
  assert.deepEqual(resolved, make().short.frame);
  assert.equal(transport.rowsResolved, 3); assert.equal(transport.activeFrames, 0);
});

test('wide anchors keep the high word and reject unsafe or mismatched ordinals', () => {
  const head = Number.MAX_SAFE_INTEGER - 200000, position = 0x100000011;
  const { wide } = make({}, head, position);
  const rows = descriptors(wide.frame);
  assert.equal(rows[0].headOffset, head);
  assert.equal(rows[1].headOffset, head + 12);
  assert.equal(rows[2].positionOffset, position + 65551);
  wide.frame.writeUInt32LE(1, 12);
  assert.throws(() => descriptors(wide.frame), /ordinal differs/);
  wide.frame.writeUInt32LE(0x200000, 12);
  assert.throws(() => descriptors(wide.frame), /Invalid hybrid anchor/);
});

test('busy score resolution reads bounded intervals and never retains a partial frame on failure', async () => {
  for (const failure of ['none', 'short', 'reject', 'retire']) {
    const { short, rows } = make({}, 123, 456, Uint32Array.of(2, 0, 1));
    const target = [1021, 6, 1020];
    short.ids.set(target);
    const payload = Buffer.alloc(16384);
    for (const [i, row] of rows.entries()) row.scoreBits.copy(payload, 64 + target[i] * 8);
    const transport = { activeFrames: 0, peakActiveFrames: 0, pageRequests: 0, rowsResolved: 0 };
    const reason = Object.freeze({ stage: 'dictionary' }), calls = [];
    let live = true, pageCalls = 0;
    const owner = { dictionaryTransport: transport, manifest: { scores: { file: { bytes: payload.length } } },
      async ensureScoreHeader() {},
      residentScores: { state: 'loading', token: {}, current: () => live },
      store: { async read(name, offset, length) {
        calls.push([name, offset, length]);
        if (failure === 'reject') throw reason;
        if (failure === 'retire') live = false;
        return payload.subarray(offset, offset + length - Number(failure === 'short'));
      } },
      async page(name, number) {
        assert(!live); pageCalls++; return payload.subarray(8192 * number, 8192 * (number + 1));
      } };
    const counters = {};
    const result = resolveScoreFrame(owner, short.frame, short.ids, counters, 2, 5);
    if (failure === 'short') await assert.rejects(result, /Incomplete score dictionary range/);
    else if (failure === 'reject') await assert.rejects(result, error => error === reason);
    else {
      assert.deepEqual(await result, make().short.frame);
      assert.equal(transport.rowsResolved, 3);
      assert.equal(counters.readCalls, calls.length);
      assert.equal(counters.bytes, calls.reduce((n, c) => n + c[2], 0));
      if (calls[0][1] === 8224) {
        assert.equal(calls[0][2], 16);
        if (failure === 'none') assert.deepEqual(calls[1], ['scores.bin', 112, 8]);
        else assert.equal(pageCalls, 1);
      } else assert.deepEqual(calls, [['scores.bin', 112, 8128]]);
    }
    assert.equal(transport.activeFrames, 0);
  }
});


test('sparse busy score spans retain each exact row and preserve dense intervals', async () => {
  for (const compact of [false, true]) for (const sparse of [false, true]) {
    const input = make({}, 123, 456, Uint32Array.of(2, 0, 1));
    const target = sparse ? [10, 220, 1980] : [10, 115, 137];
    const output = compact ? input.short : input.wide;
    output.ids.set(target);
    const payload = Buffer.alloc(16384), calls = [];
    for (const [i, row] of input.rows.entries()) row.scoreBits.copy(payload, 64 + target[i] * 8);
    const transport = { activeFrames: 0, peakActiveFrames: 0, pageRequests: 0, rowsResolved: 0 };
    const owner = { dictionaryTransport: transport, manifest: { scores: { file: { bytes: payload.length } } },
      async ensureScoreHeader() {},
      residentScores: { state: 'loading', token: {}, current: () => true },
      store: { async read(name, at, length) {
        assert.equal(name, 'scores.bin'); calls.push([at, length]);
        return payload.subarray(at, at + length);
      } } };
    const stats = {};
    const result = await resolveScoreFrame(owner, output.frame, output.ids, stats, 2, 5);
    assert.deepEqual(result, compact ? make().short.frame : make().wide.frame);
    assert.deepEqual(calls, sparse ? [[144, 8], [1824, 8], [15904, 8]] : [[144, 1024]]);
    assert.equal(stats.readCalls, calls.length);
    assert.equal(stats.bytes, calls.reduce((n, v) => n + v[1], 0));
    assert.equal(transport.rowsResolved, 3);
    assert.equal(transport.activeFrames, 0);
  }
});

test('busy score reads finish independently before consulting a newly verified dictionary', async () => {
  for (const state of ['ready', 'compact', 'stale', 'short', 'reject']) {
    const { short, rows } = make({}, 123, 456, Uint32Array.of(2, 0, 1));
    const target = [6, 6000, 12000], payload = Buffer.alloc(98304);
    short.ids.set(target);
    for (const [i, row] of rows.entries()) row.scoreBits.copy(payload, 64 + target[i] * 8);
    const reason = Object.freeze({ batch: 1 });
    const transport = { activeFrames: 0, peakActiveFrames: 0, pageRequests: 0, rowsResolved: 0 };
    let reads = 0, pages = 0, copies = 0, live = true;
    const table = {
      state: 'loading', token: {}, compacted: false,
      current: (epoch, cacheEpoch) => live && epoch === 4 && cacheEpoch === 7,
      copy(frame, ids) {
        assert.equal(state, 'ready');
        assert.equal(transport.rowsResolved, 1);
        assert.deepEqual(Array.from(ids), [0xffffffff, 6000, 12000]);
        copies++;
        for (let i = 1; i < 3; i++) {
          const at = 64 + ids[i] * 8;
          payload.copy(frame, 16 + 28 * i + 20, at, at + 8);
          ids[i] = 0xffffffff;
          transport.rowsResolved++;
        }
        return frame;
      },
    };
    const owner = {
      dictionaryTransport: transport, manifest: { scores: { file: { bytes: payload.length } } },
      residentScores: table, async ensureScoreHeader() {},
      store: { async read(name, offset, length) {
        reads++;
        assert.deepEqual([name, offset, length], ['scores.bin', 112, 8]);
        await new Promise(resolve => setImmediate(resolve));
        table.state = 'ready';
        table.compacted = state === 'compact';
        live = state !== 'stale';
        if (state === 'reject') throw reason;
        return payload.subarray(offset, offset + length - Number(state === 'short'));
      } },
      async page(name, number) {
        pages++;
        return payload.subarray(8192 * number, 8192 * (number + 1));
      },
    };
    const result = resolveScoreFrame(owner, short.frame, short.ids, {}, 4, 7);
    if (state === 'reject') await assert.rejects(result, error => error === reason);
    else if (state === 'short') await assert.rejects(result, /Incomplete score dictionary range/);
    else {
      assert.deepEqual(await result, make().short.frame);
      assert.equal(transport.rowsResolved, 3);
    }
    assert.equal(reads, 1);
    assert.equal(copies, Number(state === 'ready'));
    assert.equal(pages, state === 'stale' || state === 'compact' ? 2 : 0);
    assert.equal(transport.activeFrames, 0);
  }
});


test('score page completion can use a full verified table only within the same epoch', async () => {
  for (const state of ['header', 'headerReject', 'sparse', 'stale', 'page', 'shortPage', 'badPage']) {
    const { short, rows } = make({}, 123, 456, Uint32Array.of(2, 0, 1));
    const target = [6, 6000, 12000], payload = Buffer.alloc(98304);
    short.ids.set(target);
    for (const [i, row] of rows.entries()) row.scoreBits.copy(payload, 64 + target[i] * 8);
    const reason = Object.freeze({ marker: state });
    const transport = { activeFrames: 0, peakActiveFrames: 0, pageRequests: 0, rowsResolved: 0 };
    let pages = 0, copies = 0;
    const table = {
      state: 'loading', token: {}, compacted: false,
      current: (epoch, cacheEpoch) => state !== 'stale' && epoch === 3 && cacheEpoch === 5,
      copy(frame, ids) {
        assert(state === 'page' || state === 'header');
        assert.equal(transport.rowsResolved, pages);
        copies++;
        for (const [row, id] of ids.entries()) {
          if (row < pages) { assert.equal(id, 0xffffffff); continue; }
          assert.equal(id, target[row]);
          const at = 64 + id * 8;
          payload.copy(frame, 36 + 28 * row, at, at + 8);
          ids[row] = 0xffffffff; transport.rowsResolved++;
        }
        return frame;
      },
    };
    const owner = {
      dictionaryTransport: transport, manifest: { scores: { file: { bytes: payload.length } } },
      residentScores: table,
      async ensureScoreHeader() {
        table.state = ['page', 'shortPage', 'badPage'].includes(state) ? 'absent' : 'ready';
        table.compacted = state === 'sparse';
        if (state === 'headerReject') throw reason;
      },
      async page(name, number) {
        pages++;
        assert.equal(name, 'scores.bin');
        table.state = 'ready';
        if (state === 'badPage') throw reason;
        return payload.subarray(8192 * number, 8192 * (number + 1) - Number(state === 'shortPage'));
      },
    };
    const result = resolveScoreFrame(owner, short.frame, short.ids, {}, 3, 5);
    if (state === 'badPage' || state === 'headerReject') await assert.rejects(result, e => e === reason);
    else if (state === 'shortPage') await assert.rejects(result, /Incomplete score dictionary page/);
    else {
      assert.deepEqual(await result, make().short.frame);
      assert.equal(transport.rowsResolved, 3);
    }
    const expected = { header: 1, headerReject: 0, sparse: 3, stale: 3, page: 1, shortPage: 1, badPage: 1 };
    assert.equal(pages, expected[state]);
    assert.equal(copies, Number(state === 'header' || state === 'page'));
    assert.equal(transport.activeFrames, 0);
  }
});

test('posting intervals preserve term limits and pending candidates across disjoint descriptor cuts', async () => {
  for (const compact of [false, true]) {
    const frames = [], base = compact ? 77 : 0x100000000 + 77;
    const sizes = { 'postings.heads': base + 256 * 256, 'postings.positions': 256 * 8 };
    for (let g = 0; g < 2; g++) {
      const rows = Array.from({ length: 128 }, (_, i) => ({
        first: 2 * i, last: 2 * i + 1, headBytes: 256, positionBytes: 8, scoreBits: Buffer.alloc(8),
      }));
      const blob = encodeHybridGroup(rows, g * 128, base + g * 32768, g * 1024, Buffer.alloc(8192));
      frames.push(decodeHybridGroup(blob, g, 256, sizes, 0, compact).frame);
    }
    let prefer = false;
    const bytes = { preferHeadPages: () => prefer, page: (_, n) => n ? Promise.resolve(frames[n]) : frames[n] };
    const metadata = Object.create(HybridMetadata.prototype);
    metadata.bytes = bytes;
    const reader = { bytes, metadata, manifest: { documents: 20000 } };
    async function start(firstBlock, blocks) {
      const cursor = HybridTextReader.prototype.createCursor.call(reader, { df: 1000, firstBlock, blocks, maxScore: 1 }, {});
      await cursor.initialize();
      return cursor;
    }
    const span = m => [m.listStart, m.listSize];
    const cursor = await start(121, 13);
    assert.deepEqual(span(cursor.meta), [base + 121 * 256, 7 * 256]);
    for (const [row, begin, count] of [[133, 128, 6], [125, 121, 7], [128, 128, 6]]) {
      const meta = await cursor.readMetadataBlock(row);
      assert.equal(meta.headOffset, base + row * 256);
      assert.deepEqual(span(meta), [base + begin * 256, count * 256]);
    }
    const cut = await start(109, 44);
    assert.deepEqual(span(cut.meta), [base + 109 * 256, 19 * 256]);
    for (const row of [128, 152, 118]) {
      const piece = await cut.readMetadataBlock(row);
      assert.equal(piece.headOffset, base + row * 256);
      assert.deepEqual(span(piece), row < 128 ? [base + 109 * 256, 19 * 256] : [base + 128 * 256, 25 * 256]);
    }
    const long = await start(0, 256);
    const found = await long.readMetadataBlock(70);
    const probe = await long.readMetadataBlock(200, found);
    assert.deepEqual(span(long.meta), [base, 8192]);
    assert.deepEqual(span(found), [base + 64 * 256, 8192]);
    assert.deepEqual(span(probe), [base + 192 * 256, 8192]);
    bytes.cache = { maxBytes: 65536, reservedBytes: 0 };
    const wide = await start(0, 256);
    assert.deepEqual(span(wide.meta), [base, 16384]);
    assert.deepEqual(span(await wide.readMetadataBlock(110)), [base + 64 * 256, 16384]);
    bytes.cache.reservedBytes = 1;
    assert.deepEqual(span((await start(0, 256)).meta), [base, 8192]);
    bytes.cache.maxBytes = 131072;
    assert.deepEqual(span((await start(0, 256)).meta), [base, 16384]);
    bytes.cache.reservedBytes = 0;
    const whole = await start(0, 256);
    assert.deepEqual(span(whole.meta), [base, 32768]);
    assert.deepEqual(span(await whole.readMetadataBlock(255)), [base + 32768, 32768]);
    assert.deepEqual(span(await whole.readMetadataBlock(1)), [base, 32768]);
    assert.deepEqual(span((await start(127, 1)).meta), [base + 127 * 256, 256]);
    prefer = true;
    assert.equal((await start(120, 17)).meta.listSize, 0);
  }
});

test('maximal whole head intervals skip oversize blocks and reconstruct earlier cuts', async () => {
  for (const compact of [true, false]) {
    const counts = [123, 4000, 4092, 77, 8300, 7000, 1192, 9, 88];
    const origin = compact ? 19 : 0x100000000 + 19;
    const rows = counts.map((headBytes, i) => ({
      first: 2 * i, last: 2 * i + 1, headBytes, positionBytes: 8, scoreBits: Buffer.alloc(8),
    }));
    const sizes = { 'postings.heads': origin + 100000, 'postings.positions': 72 };
    const encoded = encodeHybridGroup(rows, 0, origin, 0, Buffer.alloc(8192));
    const frame = decodeHybridGroup(encoded, 0, rows.length, sizes, 0, compact).frame;
    const metadata = Object.create(HybridMetadata.prototype);
    const bytes = metadata.bytes = { page: () => frame };
    const reader = { bytes, metadata, manifest: { documents: 20000 } };
    const term = { df: 800, firstBlock: 1, blocks: 7, maxScore: 1 };
    const cursor = HybridTextReader.prototype.createCursor.call(reader, term, {});
    await cursor.initialize();
    const base = origin + 123;
    const span = m => [m.listStart, m.listSize];
    assert.deepEqual(span(cursor.meta), [base, 8169]);
    for (const [row, start, length] of [[7, base + 24661, 9], [4, 0, 0], [3, base, 8169],
      [5, base + 16469, 8192], [6, base + 16469, 8192], [2, base, 8169]]) {
      const meta = await cursor.readMetadataBlock(row);
      assert.deepEqual(span(meta), [start, length]);
      assert.equal(meta.headBytes, counts[row]);
    }
    bytes.cache = { maxBytes: 65536, reservedBytes: 0 };
    const wide = HybridTextReader.prototype.createCursor.call(reader, term, {});
    await wide.initialize();
    assert.deepEqual(span(wide.meta), [base, 8169]);
    assert.deepEqual(span(await wide.readMetadataBlock(7)), [base + 23469, 1201]);
    assert.deepEqual(span(await wide.readMetadataBlock(4)), [base + 8169, 15300]);
  }
});

test('interval end probes include adjacent singletons at an exact capacity boundary', async () => {
  for (const compact of [false, true]) {
    const origin = compact ? 10 : 0x100000000 + 10;
    const lengths = [0, 8192, 0, 0, 37, 0, 8193];
    const rows = lengths.map((headBytes, i) => ({
      first: 2 * i, last: 2 * i + (headBytes ? 1 : 0), headBytes, title: 1, body: 2,
      positionBytes: 8, scoreBits: Buffer.alloc(8),
    }));
    const sizes = { 'postings.heads': origin + 30000, 'postings.positions': 56 };
    const encoded = encodeHybridGroup(rows, 0, origin, 0, Buffer.alloc(8192));
    const frame = decodeHybridGroup(encoded, 0, rows.length, sizes, 0, compact).frame;
    const metadata = Object.create(HybridMetadata.prototype);
    const bytes = metadata.bytes = { page: () => Promise.resolve(frame) };
    const reader = { bytes, metadata, manifest: { documents: 5000 } };
    const term = { df: 1000, firstBlock: 0, blocks: rows.length, maxScore: 1 };
    const cursor = HybridTextReader.prototype.createCursor.call(reader, term, {});
    await cursor.initialize();
    const span = m => [m.listStart, m.listSize];
    for (const row of [0, 3, 6, 2, 4, 5, 1, 6]) {
      const meta = await cursor.readMetadataBlock(row);
      const expected = row < 4 ? [origin, 8192] : row === 6 ? [0, 0] : [origin + 8192, 37];
      assert.deepEqual(span(meta), expected);
      assert.equal(meta.headBytes, lengths[row]);
    }
  }
});

test('cursor outputs overwrite singleton and wide fields across suspended frame changes', async () => {
  const compact = make().short.frame;
  const wide = make({ title: 65536 }, 0x100000000 + 43, 0x100000000 + 71).wide.frame;
  let current = compact;
  const metadata = Object.create(HybridMetadata.prototype);
  const bytes = metadata.bytes = { preferHeadPages: () => true, page: () => current };
  const reader = { bytes, metadata, manifest: { documents: 5000 } };
  const cursor = HybridTextReader.prototype.createCursor.call(reader, { firstBlock: 0, blocks: 3, df: 3, maxScore: 3 }, {});
  await cursor.initialize();
  const first = cursor.meta, original = { ...first };
  current = Promise.resolve(wide);
  const other = await cursor.readMetadataBlock(2);
  assert.deepEqual(other, descriptors(wide)[2]);
  assert.equal(other.title, 65536); assert(other.headOffset > 0xffffffff);
  current = compact;
  assert.strictEqual(cursor.readMetadataBlock(0), other);
  assert.deepEqual(other, descriptors(compact)[0]);
  assert.equal(other.title, 0); assert.equal(other.body, 0);
  assert(Object.is(other.maxScore, -0));
  assert.deepEqual(first, original);
});
