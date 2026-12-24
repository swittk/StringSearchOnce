import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFullTextIndex, FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { buildIndex, TextReader } from '../src/fulltext/runtime/index.mjs';
import { scoreFrequency, lengthNormalization } from '../src/fulltext/runtime/ranking.mjs';
import { Top64, witness, writeBounds, readBounds } from '../src/fulltext/runtime/packet-proof.mjs';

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
  const { PacketDirectory } = await import('../src/fulltext/runtime/packet-directory-build.mjs');
  const { restoreDirectory } = await import('../src/fulltext/runtime/packet-directory.mjs');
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
  const { bandTable, BAND_BYTES, BAND_INDEX, BAND_SYMBOLS } = await import('../src/fulltext/runtime/packet-bands.mjs');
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
  const { fetchDirectoryPage, directoryBytes } = await import('../src/fulltext/runtime/packet-directory.mjs');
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
