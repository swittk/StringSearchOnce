import test from 'node:test';
import assert from 'node:assert/strict';
import { PacketRansReader } from '../src/fulltext/runtime/packet-model.mjs';
import { PacketEncoder } from '../src/fulltext/runtime/packet-encode.mjs';
import { packetStart, wideBlock, fusedLoad, packetResidues } from '../src/fulltext/runtime/packet.mjs';
import { createPositionBudget } from '../src/fulltext/runtime/bounded-position-codec.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFullTextIndex, FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { buildIndex, TextReader } from '../src/fulltext/runtime/index.mjs';
import {
  scoreFrequency, lengthNormalization, Top64, witness, writeBounds, readBounds,
} from '../src/fulltext/runtime/ranking.mjs';
import {
  encodeHybridGroup, decodeHybridGroup, SHORT_FRAME_TAG,
} from '../src/fulltext/runtime/hybrid-descriptors.mjs';
import { HybridCursor, HybridTextReader, HybridMetadata } from '../src/fulltext/runtime/hybrid-storage.mjs';
import { PageCache, PagedBytes, PAGE_BYTES } from '../src/fulltext/runtime/paged-storage.mjs';
import { resolveScoreFrame } from '../src/fulltext/runtime/score-dictionary.mjs';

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

test('a cancelled read of positions across pages starts no further page', async () => {
  for (const load of [packetResidues, (current) => HybridCursor.prototype.readPositions.call(current)]) {
    const reason = new Error('cancel positions'), abort = new AbortController(), file = 'postings.positions';
    const store = { sizes: { [file]: 3 * PAGE_BYTES }, reads: 0,
      async read(_name, _offset, length) { this.reads++; abort.abort(reason); return Buffer.alloc(length); } };
    const bytes = new PagedBytes(store, new PageCache(0));
    const meta = { positionOffset: PAGE_BYTES - 1, positionBytes: PAGE_BYTES + 2 };
    await assert.rejects(load({ reader: { bytes }, meta, block: {}, stats: {}, scratch: {}, signal: abort.signal }), error => error === reason);
    assert.equal(store.reads, 1);
  }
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

test('ratio certificates cover an actual rounded-key score reversal at both directory widths', () => {
  const smaller = scoreFrequency(2, 37, 1, 350, 10000);
  const larger = scoreFrequency(5, 93, 1, 350, 10000);
  assert.equal(2 / lengthNormalization(37, 1), 5 / lengthNormalization(93, 1));
  assert(smaller < larger);
  for (const width of [4, 8]) {
    const stride = 2 * width + 16, at = 2 * width + 8;
    const bytes = Buffer.alloc(2 * stride + 2 * width);
    // Sixty-four rows have the first ratio; another has the equal rounded
    // ratio but a larger actual score. A ratio witness alone is insufficient.
    writeBounds(bytes, at, larger, witness(5, 93), witness(2, 37), witness(2, 37));
    writeBounds(bytes, at + stride, larger, witness(5, 93), witness(2, 37), witness(2, 37));
    for (const profile of [[3, 1], [0.125, 0.5], [0, 1], [1, 0], [0, 0],
      [2 ** -128, 2 ** 128], [2 ** 128, 2 ** -128]]) {
      const result = {};
      readBounds(bytes, at, result, { df: 350, documents: 10000, average: 1, profile }, true, stride);
      assert.equal(result.maxScore, larger);
      for (const [tf, length] of [[2, 37], [5, 93]]) {
        const value = scoreFrequency(tf * profile[1], length, 1, 350, 10000);
        assert(result.tightBlock >= value);
        assert(result.tightTerm >= value);
        assert(result.lower64 <= value);
      }
    }
    const literal = { tightBlock: 1, tightTerm: 1, lower64: 1 };
    writeBounds(bytes, at, larger, witness(512, 512), witness(1, 1), 0);
    writeBounds(bytes, at + stride, larger, witness(1, 4096), witness(1, 1), 0);
    readBounds(bytes, at, literal, { df: 350, documents: 10000, average: 1, profile: [3, 1] }, true, stride);
    assert.equal(literal.maxScore, larger);
    assert.equal(literal.tightBlock, undefined);
    assert.equal(literal.tightTerm, undefined);
    assert.equal(literal.lower64, undefined);
    writeBounds(bytes, at, larger, witness(2, 1), witness(2, 1), 0);
    assert.throws(() => readBounds(bytes, at, {}, {
      df: 350, documents: 10000, average: 1, profile: [3, 1],
    }, true, stride), /witness/);
  }
});

test('the bounded witness heap agrees with an independent complete ordering across resets and ties', () => {
  const heap = new Top64();
  for (const reverse of [false, true]) {
    heap.reset();
    const values = [];
    for (let i = 0; i < 1024; i++) {
      const n = reverse ? 1023 - i : i;
      const tf = 1 + n % 97, length = tf + n % 193;
      const value = tf / lengthNormalization(length, 50);
      values.push(value); heap.put(value, tf, length);
    }
    values.sort((a, b) => b - a);
    assert.equal(heap.n, 64);
    assert.equal(heap.values[0], values[63]);
    assert.equal(heap.peak, values[0]);
    for (let i = 0; i < heap.n; i++) {
      const word = heap.words[i], tf = word & 511, length = word >>> 9;
      assert.equal(tf / lengthNormalization(length, 50), heap.values[i]);
    }
    assert.equal((heap.term & 511) / lengthNormalization(heap.term >>> 9, 50), heap.peak);
  }
});

async function fixture(t, generated, version = 4) {
  const directory = await mkdtemp(join(tmpdir(), 'fulltext-packet-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rows = generated ?? [];
  if (!generated) for (let i = 0; i < 800; i++) rows.push({
    id: 'row-' + String(799 - i).padStart(4, '0'),
    // The weighted frequency of "over" exceeds the packed witness range.
    title: 'over '.repeat(200) + 'alpha '.repeat(i % 4),
    body: 'alpha beta '.repeat(1 + i % 7) + 'tail '.repeat(i % 9),
  });
  const pending = new Map();
  async function* documents() { yield* rows; }
  const manifest = await buildFullTextIndex(documents(), {
    generation: 'packet-proof', scratchDirectory: directory,
    getId: row => row.id, getFields: row => [row.title, row.body],
    analyzer: createFullTextAnalyzer(), runBytes: 65536, mergeFanIn: 4,
  }, {
    async write(generation, name, offset, bytes) {
      assert.equal(generation, 'packet-proof');
      let stream = pending.get(name);
      if (!stream) { stream = { size: 0, parts: [] }; pending.set(name, stream); }
      assert.equal(offset, stream.size);
      await new Promise(resolve => setImmediate(resolve));
      stream.parts.push(Buffer.from(bytes)); stream.size += bytes.length;
    },
  });
  assert.equal(manifest.layout.packet.version, version);
  const files = new Map();
  for (const [name, stream] of pending) files.set(name, Buffer.concat(stream.parts));
  const reader = await FullTextReader.open(manifest, {
    async read(generation, name, offset, length) {
      assert.equal(generation, manifest.generation);
      const bytes = files.get(name);
      assert(offset >= 0 && offset + length <= bytes.length);
      await Promise.resolve();
      return bytes.subarray(offset, offset + length);
    },
  });
  const reference = new TextReader(buildIndex(rows, { positions: true, chunkRows: 128 }));
  t.after(() => { reader.clear(); reference.clear(); });
  return { rows, reader, reference };
}

test('public certificates preserve exact filters, source objects and overflow records', async t => {
  const { rows, reader, reference } = await fixture(t);
  const original = new Map(rows.map(row => [row.id, row]));
  const profiles = [[3, 1], [1, 1], [0, 1], [1, 0], [1.25, 4], [0, 0],
    [2 ** -128, 2 ** 128], [2 ** 128, 2 ** -128], [2 ** -129, 1], [1, 2 ** 129]];
  for (const weights of profiles) for (const text of ['alpha', 'alpha beta over']) {
    const all = await reference.search({
      text, mode: 'or', limit: rows.length, weights,
      fetchSources: async ids => ids.map(id => original.get(id)),
    });
    const cutoff = all.results[63]?.score ?? Infinity;
    const excluded = new Set(all.results.filter(hit => hit.score >= cutoff).map(hit => hit.id));
    for (const kind of ['excluded', 'stale', 'empty']) for (const limit of [20, 64, 65]) {
      const current = new Map(original);
      if (kind === 'empty') current.clear();
      else for (const id of excluded) {
        if (kind === 'excluded') current.delete(id);
        else current.set(id, { ...current.get(id), title: 'absent', body: 'absent' });
      }
      const request = { text, mode: 'or', weights, limit, sourceBatch: 7,
        fetchSources: async ids => ids.map(id => current.get(id)).filter(Boolean).reverse() };
      const expected = await reference.search(request), actual = await reader.search(request);
      assert.deepEqual(actual.results.map(hit => ({ id: hit.object.id, score: hit.score })), expected.results,
        JSON.stringify({ text, weights, kind, limit }));
      for (const hit of actual.results) assert.strictEqual(hit.object, current.get(hit.object.id));
      if (weights.every(w => !w || w >= 2 ** -128 && w <= 2 ** 128) && limit <= 64)
        assert.equal(actual.stats.shortlistFallbacks, 1);
    }
    const request = { text, mode: 'and', limit: 20, weights,
      fetchSources: async ids => ids.map(id => original.get(id)).reverse() };
    const expected = await reference.search(request), actual = await reader.search(request);
    assert.deepEqual(actual.results.map(hit => ({ id: hit.object.id, score: hit.score })), expected.results);
  }
  const overlapping = [];
  for (const weights of [[3, 1], [0, 1], [1.25, 4], [1, 0]]) {
    const request = { text: 'alpha beta over', mode: 'or', limit: 20, weights,
      fetchSources: async ids => ids.map(id => original.get(id)).reverse() };
    overlapping.push({ request, expected: (await reference.search(request)).results });
  }
  let cleared = false;
  const results = await Promise.all(overlapping.map(({ request }) => reader.search({
    ...request,
    fetchSources: async ids => {
      if (!cleared) { cleared = true; reader.clear(); }
      await new Promise(resolve => setImmediate(resolve));
      return ids.map(id => original.get(id)).reverse();
    },
  })));
  for (let i = 0; i < results.length; i++) assert.deepEqual(
    results[i].results.map(hit => ({ id: hit.object.id, score: hit.score })), overlapping[i].expected);
});

test('position residues preserve short prefixes, ordered matches and score bits', async t => {
  const phrase = 'alpha beta gamma delta echo fox golf hotel india juliet kilo lima';
  const generated = Array.from({ length: 3000 }, (_, i) => ({
    id: String(i), title: phrase,
    body: phrase + ' item' + (i % 100) + ' ' + (i % 2 ? 'middle ' : '') + 'omega ' + 'last '.repeat(90) + 'word' + i + ' token' + (i % 2111),
  }));
  const { rows, reader, reference } = await fixture(t, generated, 8);
  const original = new Map(rows.map(row => [row.id, row]));
  for (const text of ['item42 omega', 'item73 middle omega', 'alpha beta', 'last last', 'word2750 token639', 'word987 token987']) {
    for (const mode of ['phrase', 'near']) {
      const request = { text, mode, slop: 1, limit: 10, weights: [3, 1],
        fetchSources: async ids => ids.map(id => original.get(id)).reverse() };
      const expected = await reference.search(request), actual = await reader.search(request);
      assert.deepEqual(actual.results.map(hit => ({ id: hit.object.id, score: hit.score })), expected.results);
      assert(actual.stats.hybridPositionBlocks > 0);
    }
  }
});

test('directory restarts preserve absolute offsets, inline records and all score bits', async () => {
  const { PacketDirectory } = await import('../src/fulltext/runtime/packet-build.mjs');
  const { restoreDirectory } = await import('../src/fulltext/runtime/packet-format.mjs');
  for (const n of [128, 129, 255, 256, 257]) {
    const records = [], pages = [];
    const directory = new PacketDirectory(n, bytes => pages.push(Buffer.from(bytes)));
    for (let i = 0; i < n; i++) {
      const row = Buffer.alloc(24);
      row.writeUInt32LE(0x80000000 + (i >> 1), 0);
      row.writeUInt32LE(0xf0000000 + 2 * i, 4);
      row.writeUInt32LE(i % 11 ? 1000 + i : 0, 8);
      row.writeUInt32LE(i % 2 ? 2000 + i : 0xffff0001, 12);
      if (i % 3) row.writeDoubleLE(i + 0.75, 16);
      else row.fill(255, 16);
      records.push(row);
      directory.append(row);
    }
    const sentinel = Buffer.alloc(24);
    sentinel.fill(255, 0, 8);
    directory.append(sentinel.subarray(0, 8));
    records.push(sentinel);
    const offsets = pages.pop();
    let used = 0;
    for (let j = 0; j < pages.length; j++) {
      assert.equal(offsets.readUInt32LE(j * 4), used);
      const first = 128 * j, count = Math.min(128, n - first);
      const page = restoreDirectory(pages[j], count);
      assert.deepEqual(page, Buffer.concat(records.slice(first, first + count + 1)));
      used += pages[j].length;
    }
    assert.equal(offsets.readUInt32LE(pages.length * 4), used);
  }
});

test('packet probability bands cover every state and respect cache clears during a read', async () => {
  const { bandTable, BAND_BYTES, BAND_INDEX, BAND_SYMBOLS } = await import('../src/fulltext/runtime/packet-format.mjs');
  const source = Buffer.alloc(BAND_BYTES);
  const last = BAND_BYTES - BAND_SYMBOLS * 2;
  for (let i = 0; i < BAND_SYMBOLS; i++)
    source.writeUInt16LE(i < 30 ? 10 : i < 251 ? 1000 : 4096, last + i * 2);
  const cache = {
    epoch: 0, get() {},
    set() { assert.fail('Stale probability table published'); },
  };
  const bytes = {
    cache, cacheEpoch: 0, scope: 'generation', manifest: { packet: { table: 19 } },
    async listSpan(start, length) {
      assert.equal(start, 19); assert.equal(length, BAND_BYTES);
      return source;
    },
  };
  const pending = bandTable(bytes, 63, {});
  cache.epoch++;
  const table = await pending;
  assert.equal(table.length, BAND_INDEX + 3 * 4);
  for (let i = 0; i < 4096; i++) {
    let at = BAND_INDEX + 4 * table[i >>> 2], entry = table.readUInt32LE(at);
    while (i > (entry >>> 20) + ((entry >>> 8) & 4095)) entry = table.readUInt32LE(at += 4);
    assert.equal(entry & 255, i < 10 ? 0 : i < 1000 ? 30 : 251);
    assert(entry >>> 20 <= i);
  }
  assert.throws(() => bandTable(bytes, 64, {}), /model number/);
  await assert.rejects(bandTable(bytes, 0, {}), /Incomplete/);
  source.writeUInt16LE(0, last + 2);
  await assert.rejects(bandTable(bytes, 63, {}), /interval/);
});

test('large packet directory reads one bounded range across offset windows', async () => {
  const { fetchDirectoryPage, directoryBytes } = await import('../src/fulltext/runtime/packet-format.mjs');
  const longRows = 128 * 4096 + 1, size = directoryBytes(longRows);
  const base = 99, stride = 129 * 24, stop = base + 4096 * stride + 48;
  const directory = Buffer.alloc(size);
  for (let i = 0; i <= 4096; i++) directory.writeUInt32LE(i * stride, i * 4);
  directory.writeUInt32LE(stop - base, size - 4);
  const spans = [], stats = { readCalls: 0, bytes: 0 };
  for (const page of [2047, 2048, 4095, 4096]) {
    const bytes = {
      manifest: { packet: { longRows, 'long.k': base, 'short.k': stop + size } },
      cache: { set() {} },
      async listSpan(offset, length) {
        spans.push([offset - stop, length]);
        return directory.subarray(offset - stop, offset - stop + length);
      },
      store: { async read(name, offset, length) {
        assert.equal(name, 'postings.heads');
        assert.equal(offset, base + page * stride);
        assert.equal(length, page === 4096 ? 48 : stride);
        return new Uint8Array(length);
      } },
    };
    const result = await fetchDirectoryPage(bytes, page, 'test', stats);
    assert.equal(result.length, page === 4096 ? 48 : stride);
  }
  assert.deepEqual(spans, [[0, 8196], [8192, 8196], [8192, 8196], [16384, 8]]);
});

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
