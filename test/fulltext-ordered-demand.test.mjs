import { PacketRansReader } from '../src/fulltext/runtime/packet-rans.mjs';
import { orderedWithin } from '../src/fulltext/runtime/ranking.mjs';
import { foldPositions, mayMatchOrdered, readResidues, writeResidues } from '../src/fulltext/runtime/position-residues.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFullTextIndex, FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { buildIndex, TextReader } from '../src/fulltext/runtime/index.mjs';

async function fixture(t, rows) {
  const directory = await mkdtemp(join(tmpdir(), 'fulltext-ordered-demand-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const parts = new Map(), reads = [];
  async function* documents() { yield* rows; }
  const manifest = await buildFullTextIndex(documents(), {
    generation: 'ordered-demand', scratchDirectory: directory,
    getId: row => row.id, getFields: row => [row.title, row.body],
    analyzer: createFullTextAnalyzer(), runBytes: 65536, mergeFanIn: 4,
  }, {
    async write(_generation, name, offset, bytes) {
      let stream = parts.get(name);
      if (!stream) { stream = { size: 0, parts: [] }; parts.set(name, stream); }
      assert.equal(offset, stream.size); stream.parts.push(Buffer.from(bytes)); stream.size += bytes.length;
    },
  });
  const files = new Map();
  for (const [name, stream] of parts) files.set(name, Buffer.concat(stream.parts));
  const reader = new FullTextReader(manifest, {
    async read(_generation, name, offset, length) {
      reads.push(name);
      const bytes = files.get(name);
      assert(offset >= 0 && offset + length <= bytes.length);
      return bytes.subarray(offset, offset + length);
    },
  });
  const reference = new TextReader(buildIndex(rows, { positions: true, chunkRows: 128 }));
  t.after(() => { reader.clear(); reference.clear(); });
  return { reader, reference, reads };
}

test('field counts reject impossible ordered matches without reading positions', async t => {
  const rows = [
    { id: 'one', title: 'alpha', body: 'beta' },
    { id: 'two', title: 'beta', body: 'alpha' },
    { id: 'three', title: 'alpha', body: 'alpha' },
  ];
  const { reader, reference, reads } = await fixture(t, rows), byId = new Map(rows.map(row => [row.id, row]));
  for (const text of ['alpha beta', 'alpha alpha', Array(17).fill('alpha').join(' ')]) {
    for (const mode of ['phrase', 'near']) {
      const request = { text, mode, slop: 20, limit: 10, fetchSources: async ids => ids.map(id => byId.get(id)) };
      const expected = await reference.search(request); reads.length = 0;
      const actual = await reader.search(request);
      assert.deepEqual(actual.results, expected.results);
      assert.equal(actual.results.length, 0);
      assert.equal(actual.stats.positionalRejected, actual.stats.nominated);
      assert.equal(actual.stats.sourceCalls, 0);
      assert.equal(actual.stats.hybridPositionBlocks ?? 0, 0);
      assert.equal(reads.includes('postings.positions'), false);
    }
  }
});

test('ordered demand preserves exact score ties and current-source filtering', async t => {
  const rows = [];
  for (let i = 0; i < 96; i++) rows.push({
    id: 'row-' + String(96 - i).padStart(3, '0'),
    title: i % 3 ? 'alpha beta' : 'beta alpha',
    body: (i % 4 ? 'alpha alpha beta' : 'alpha beta alpha') + ' filler'.repeat(i % 13),
  });
  const { reader, reference } = await fixture(t, rows), byId = new Map(rows.map(row => [row.id, row]));
  const fetchSources = async ids => ids.filter(id => Number(id.slice(4)) % 4).map(id => byId.get(id)).reverse();
  for (const weights of [[0, 0], [3, 1], [1.5, 0.5]]) for (const mode of ['phrase', 'near']) {
    for (const text of ['alpha beta', 'alpha alpha']) {
      const request = { text, mode, slop: 2, limit: 7, sourceBatch: 3, weights, fetchSources };
      const expected = await reference.search(request), actual = await reader.search(request);
      assert.deepEqual(actual.results.map(hit => ({ id: hit.object.id, score: hit.score })), expected.results);
      for (const hit of actual.results) assert.strictEqual(hit.object, byId.get(hit.object.id));
    }
  }
});

test('required tokens align across posting blocks before length or score access', async t => {
  const rows = Array.from({ length: 1057 }, (_, i) => ({
    id: String(i).padStart(4, '0'),
    title: i % 2 ? 'alpha' : 'beta',
    body: i === 512 || i === 1001 ? 'alpha beta alpha' : 'gamma',
  }));
  const { reader, reference } = await fixture(t, rows);
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const text of ['alpha beta alpha', 'beta alpha', 'gamma alpha beta']) {
    for (const mode of ['and', 'near', 'phrase']) {
      const request = { text, mode, slop: 2, limit: 20, weights: [2, 4],
        fetchSources: async ids => ids.map(id => byId.get(id)).reverse() };
      const actual = await reader.search(request), expected = await reference.search(request);
      assert.deepEqual(actual.results.map(hit => ({ id: hit.object.id, score: hit.score })), expected.results);
      const candidates = text.includes('gamma') ? 0 : 2;
      assert.equal(actual.stats.documentLengthReads, candidates);
      assert.equal(actual.stats.scoreEvaluations, candidates * 2);
      for (const hit of actual.results) assert.strictEqual(hit.object, byId.get(hit.object.id));
    }
  }
});


// Reverse the writer's symbols into one frame, independently of its stack.
function frame(codes) {
  let state = 8388608;
  const tail = [];
  for (const code of [...codes].reverse()) {
    const low = code & 4095, width = 1 + (code >>> 12);
    while (state >= width * 524288) { tail.push(state % 256); state = Math.floor(state / 256); }
    state = Math.floor(state / width) * 4096 + state % width + low;
  }
  const head = Buffer.alloc(4); head.writeUInt32BE(state);
  return Buffer.concat([head, Buffer.from(tail.reverse())]);
}
const population = mask => mask.toString(2).replaceAll('0', '').length;

test('every admissible residue mask survives one packet symbol', () => {
  for (const length of [1, 2, 3, 7, 11, 12, 13, 24, 70000]) for (const count of [1, 2, 3, 4, 5, 6, 7, 11, 12, 13, 500]) {
    if (count > length) continue;
    const masks = [], codes = [];
    for (let mask = 1; mask < 4096; mask++) {
      const size = population(mask);
      if (length <= 12 ? size === count && mask < 2 ** length : size <= count) masks.push(mask);
    }
    for (const mask of masks) writeResidues({ push: code => codes.push(code) }, mask, count, length);
    assert(codes.length === (masks.length === 1 ? 0 : masks.length));
    const reader = new PacketRansReader(frame(codes));
    for (const mask of masks) assert.equal(readResidues(reader, count, length), mask);
    reader.finish();
  }
});

test('residues never reject an ordered match', () => {
  let seed = 1;
  const random = limit => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % limit;
  let rejected = 0;
  for (let sample = 0; sample < 20000; sample++) {
    const length = 2 + random(sample % 2 ? 11 : 60), vocabulary = 2 + random(6);
    const tokens = Array.from({ length }, () => random(vocabulary));
    const query = Array.from({ length: 1 + random(4) }, () => random(vocabulary)), slop = random(4) * random(9);
    const lists = query.map(term => tokens.flatMap((token, at) => token === term ? [at] : []));
    const exact = orderedWithin(lists, slop);
    const sequence = lists.map(list => ({ row: 0, masks: [0, foldPositions(list, 0, list.length)] }));
    const possible = mayMatchOrdered(sequence, slop);
    assert(possible || !exact);
    if (!possible) rejected++;
  }
  assert(rejected > 2000);
});
