import test from 'node:test';
import assert from 'node:assert/strict';
import { PacketRansReader } from '../src/fulltext/runtime/packet-rans.mjs';
import { PacketEncoder } from '../src/fulltext/runtime/packet-encode.mjs';
import { packetStart, wideBlock, fusedLoad } from '../src/fulltext/runtime/packet.mjs';
import { packetResidues } from '../src/fulltext/runtime/packet-position-reader.mjs';
import { createPositionBudget } from '../src/fulltext/runtime/bounded-position-reader.mjs';

/** Independent inverse state transform for exact uniform-bit boundary vectors. */
function bitsFrame(value, width) {
  const symbols = [];
  function append(value, width) {
    if (width > 12) { append(Math.floor(value / 4096), width - 12); value %= 4096; width = 12; }
    if (width) symbols.push([value, width]);
  }
  append(value, width);
  let state = 8388608;
  const tail = [];
  for (let i = symbols.length - 1; i >= 0; i--) {
    const [value, width] = symbols[i], frequency = 2 ** (12 - width);
    while (state >= frequency * 524288) { tail.push(state % 256); state = Math.floor(state / 256); }
    state = state * 2 ** width + value;
  }
  const head = Buffer.alloc(4); head.writeUInt32BE(state);
  return Buffer.concat([head, Buffer.from(tail.reverse())]);
}

test('packet uniform bits preserve unsigned 32-bit boundaries and exact frame extent', () => {
  for (const value of [0, 1, 65535, 65536, 0x7fffffff, 0x80000000, 0xffffffff]) {
    const bytes = bitsFrame(value, 32), reader = new PacketRansReader(bytes);
    assert.equal(reader.raw(32), value); reader.finish();
    for (let size = 0; size < bytes.length; size++) assert.throws(() => {
      const truncated = new PacketRansReader(bytes.subarray(0, size));
      truncated.raw(32); truncated.finish();
    });
    const trailing = new PacketRansReader(Buffer.concat([bytes, Buffer.from([0])]));
    assert.equal(trailing.raw(32), value); assert.throws(() => trailing.finish(), /extent/);
  }
  assert.throws(() => new PacketRansReader(Buffer.alloc(4)), /state/);
  assert.throws(() => new PacketRansReader(bitsFrame(0, 0)).raw(33), /width/);
});

test('reset packet state preserves every uniform chunk width', () => {
  const reader = new PacketRansReader(bitsFrame(0, 0));
  let seed = 0x8f00ffff;
  for (let width = 0; width <= 32; width++) {
    const limit = 2 ** width;
    for (let sample = 0; sample < 10; sample++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const value = sample === 0 ? 0 : sample === 1 ? limit - 1 : seed % limit;
      const input = bitsFrame(value, width);
      reader.reset(input);
      assert.equal(reader.raw(width), value);
      reader.finish();
    }
  }
});

async function generation(blocks, { documents, totalTokens, length, offsetBytes = 4 }) {
  const chunks = new Map();
  const encoder = new PacketEncoder({ documents, totalTokens, length, offsetBytes, check() {},
    write(name, bytes) {
      let parts = chunks.get(name);
      if (!parts) { parts = []; chunks.set(name, parts); }
      parts.push(Buffer.from(bytes));
    },
  });
  for (const row of blocks) await encoder.block(row.df, row.block);
  encoder.freeze();
  for (const row of blocks) await encoder.block(row.df, row.block);
  await encoder.finish();
  const sections = {}, heads = [], positions = [];
  const packet = { version: 4, offsetBytes, 'long.h': 0, 'short.p': 0,
    modelMap: encoder.modelMap, modelBytes: encoder.modelBytes, tableSlots: encoder.tableSlots };
  let headSize = 0, positionSize = 0;
  for (const name of ['long.h', 'short.h', 'long.k', 'short.k', 'model', 'table']) {
    const data = Buffer.concat(chunks.get(name) ?? []);
    packet[name] = headSize; headSize += data.length; heads.push(data); sections[name] = data;
  }
  for (const name of ['short.p', 'long.p']) {
    const data = Buffer.concat(chunks.get(name) ?? []);
    packet[name] = positionSize; positionSize += data.length; positions.push(data);
  }
  packet.rank = packet.model;
  const files = { 'postings.heads': Buffer.concat(heads), 'postings.positions': Buffer.concat(positions) };
  const stats = { readCalls: 0, bytes: 0, cacheHits: 0, postingBytes: 0 };
  const bytes = { manifest: { packet, documents, blocks: blocks.length, streams: { heads: { bytes: headSize }, positions: { bytes: positionSize } } },
    listSpan(start, count) { return Promise.resolve(files['postings.heads'].subarray(start, start + count)); },
    range(file, start, count) { return Promise.resolve(files[file].subarray(start, start + count)); },
    async documentPage(number) { return { number }; },
    documentLength(page, at) { return length(page.number * 512 + at / 16); },
    documentPageBackingBytes() { return 2048; },
  };
  const reader = { bytes, manifest: { documents, totalTokens },
    denseLengths: { enabled: true, readEncodedLength: doc => Math.min(65535, length(doc)) },
    metadata: { async document(doc) { return { length: length(doc) }; } },
  };
  return { bytes, reader, stats, files, sections };
}
function cursor(fixture, term) {
  return { reader: fixture.reader, stats: fixture.stats, term, scratch: {},
    positionBudget: createPositionBudget(), at: 0, finishLoad() {} };
}
function block(docs, counts, masks) {
  return { docs: Uint32Array.from(docs), counts: Uint32Array.from(counts), masks: Uint16Array.from(masks) };
}

for (const width of [4, 8]) test('packet short prefixes are lazy at offset width ' + width, async () => {
  const blocks = [];
  for (let doc = 0; doc < 32; doc++)
    blocks.push({ df: 1, block: block([doc], [0, 1], [0, 1 << (doc % 8)]) });
  const fixture = await generation(blocks, { documents: 64, totalTokens: 512, length: () => 8, offsetBytes: width });
  const current = cursor(fixture, { df: 1, blocks: 1, firstBlock: 31, short: 31 });
  const meta = await packetStart(fixture.bytes, 31, {}, fixture.stats, current, {});
  assert.deepEqual([...meta.short.docs], [31]); assert.deepEqual([...meta.short.counts], [0, 1]);
  assert.equal(Object.hasOwn(meta, 'prefix'), false);
  assert.equal(current.scratch.charge, 268);
  current.meta = meta; current.block = meta.short;
  await packetResidues(current);
  assert.deepEqual([...current.masks.subarray(0, 2)], [0, 1 << 7]);
});

test('a long-list singleton tail preserves frequencies above uint16', async () => {
  const docs = [], counts = [], masks = [];
  for (let doc = 0; doc < 256; doc++) {
    docs.push(doc); counts.push(0, 1); masks.push(0, 1 << (doc % 8));
  }
  const blocks = [{ df: 257, block: block(docs, counts, masks) },
    { df: 257, block: block([256], [0, 65536], [0, 4095]) }];
  const fixture = await generation(blocks, { documents: 257, totalTokens: 72048, length: doc => doc === 256 ? 70000 : 8 });
  const current = cursor(fixture, { df: 257, blocks: 2, firstBlock: 0, short: 0 }), slots = {};
  current.meta = await packetStart(fixture.bytes, 0, {}, fixture.stats, current, slots);
  await fusedLoad(current);
  const full = current.block, decoder = current.scratch.packetReader;
  assert.equal(decoder.bytes, undefined);
  await fusedLoad(current);
  assert.strictEqual(current.block, full);
  assert.strictEqual(current.scratch.packetReader, decoder);
  assert.equal(decoder.bytes, undefined);
  current.meta = await wideBlock(fixture.bytes, 1, {}, fixture.stats, slots); current.at = 1;
  assert(current.meta.headBytes > 0);
  await fusedLoad(current);
  assert.deepEqual([...current.block.docs], [256]);
  assert.deepEqual([...current.block.counts], [0, 65536]);
  await packetResidues(current);
  assert.deepEqual([...current.masks.subarray(0, 2)], [0, 4095]);
  // A malformed next frame must release its borrowed backing on rejection too.
  current.meta = { ...current.meta, headBytes: current.meta.headBytes + 1 };
  await assert.rejects(Promise.resolve().then(() => fusedLoad(current)), /extent|Truncated|state|range/);
  assert.equal(decoder.bytes, undefined);
  current.meta.headBytes--;
  fixture.files['postings.heads'].writeUInt32BE(0, current.meta.headOffset);
  await assert.rejects(Promise.resolve().then(() => fusedLoad(current)), /state/);
  assert.equal(decoder.bytes, undefined);
});

test('cancelled position reads never publish a partial block', async () => {
  const reason = new Error('cancel positions'), abort = new AbortController();
  const rows = [{ df: 2, block: block([0, 1], [0, 1, 0, 2], [0, 1, 0, 3]) }];
  const fixture = await generation(rows, { documents: 2, totalTokens: 140000, length: () => 70000 });
  const current = cursor(fixture, { df: 2, blocks: 1, firstBlock: 0, short: 0 });
  current.meta = await packetStart(fixture.bytes, 0, {}, fixture.stats, current, {});
  current.block = current.meta.short; current.signal = abort.signal;
  // Lengths above uint16 come from a document page; cancel while one loads.
  fixture.bytes.documentPage = async number => { abort.abort(reason); return { number }; };
  await assert.rejects(packetResidues(current), error => error === reason);
  assert.equal(current.masks, undefined);
});

test('final partial short groups reject trailing head and position state', async () => {
  const blocks = [];
  for (let doc = 0; doc < 3; doc++)
    blocks.push({ df: 1, block: block([doc], [0, 1], [0, 1 << doc]) });
  for (const damaged of ['head', 'position']) {
    const fixture = await generation(blocks, { documents: 3, totalTokens: 24, length: () => 8 });
    const cfg = fixture.bytes.manifest.packet, files = fixture.files;
    if (damaged === 'head') {
      const original = files['postings.heads'], at = cfg['long.k'];
      files['postings.heads'] = Buffer.concat([original.subarray(0, at), Buffer.from([0]), original.subarray(at)]);
      for (const name of ['long.k', 'short.k', 'rank', 'model', 'table']) cfg[name]++;
      const sentinel = cfg['short.k'] + 8, heads = files['postings.heads'];
      heads.writeUInt32LE(heads.readUInt32LE(sentinel) + 1, sentinel);
      fixture.bytes.manifest.streams.heads.bytes++;
    } else {
      files['postings.positions'] = Buffer.concat([files['postings.positions'], Buffer.from([0])]);
      const sentinel = cfg['short.k'] + 12, heads = files['postings.heads'];
      heads.writeUInt32LE(heads.readUInt32LE(sentinel) + 1, sentinel);
      cfg['long.p']++; fixture.bytes.manifest.streams.positions.bytes++;
    }
    const current = cursor(fixture, { df: 1, blocks: 1, firstBlock: 2, short: 2 });
    if (damaged === 'head') {
      await assert.rejects(packetStart(fixture.bytes, 2, {}, fixture.stats, current, {}), /extent/);
      assert.equal(current.scratch.docs, undefined);
    } else {
      current.meta = await packetStart(fixture.bytes, 2, {}, fixture.stats, current, {});
      assert.equal(current.meta.shortLast, true); current.block = current.meta.short;
      await assert.rejects(packetResidues(current), /extent/);
      assert.equal(current.masks, undefined);
    }
  }
});

test('shared probability models omit unused tables and reject a damaged directory', async () => {
  const rows = [];
  for (let i = 0; i < 32; i++)
    rows.push({ df: 1, block: block([i], [i % 2, 1 - i % 2], i % 2 ? [1 << (i % 8), 0] : [0, 1 << (i % 8)]) });
  const options = { documents: 64, totalTokens: 512, length: () => 8 };
  const current = await generation(rows, options);
  const cfg = current.bytes.manifest.packet;
  assert(cfg.modelMap); assert(cfg.modelBytes < 47564);
  assert(cfg.tableSlots.every(slot => slot === -1));
  assert.equal(current.sections.table.length, 0);
  const value = cursor(current, { df: 1, blocks: 1, firstBlock: 31, short: 31 });
  const meta = await packetStart(current.bytes, 31, {}, current.stats, value, {});
  assert.deepEqual([...meta.short.docs], [31]);
  assert.deepEqual([...meta.short.counts], [1, 0]);
  // The context directory is untrusted persisted data, just like the CDF.
  current.files['postings.heads'].writeUInt16LE(65535, cfg.model + 2 * 1080);
  const invalid = cursor(current, { df: 1, blocks: 1, firstBlock: 31, short: 31 });
  await assert.rejects(packetStart(current.bytes, 31, {}, current.stats, invalid, {}), /model extent/);
});
