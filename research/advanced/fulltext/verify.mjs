import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIndex, TextReader, fileStore, tokenize, orderedWithin, restoreIndex, openPageFile } from './index.mjs';
import { PackedTextReader } from './packed.mjs';
import { buildChunkedIndex } from './chunked.mjs';
import { prepareOracle, oracle } from './oracle.mjs';
import { makeCorpus, queries } from './fixture.mjs';

let compared = 0;
async function compare(rows, requests, analyzer = 'segment') {
  const byId = new Map(rows.map(row => [row.id, row])), scan = prepareOracle(rows, analyzer);
  for (const [positions, earlyPositions, Reader, rankHeap = false, builder = buildIndex] of [[false, false, TextReader], [true, false, TextReader], [true, true, TextReader], [false, false, PackedTextReader], [true, false, PackedTextReader], [false, false, PackedTextReader, true], [true, false, PackedTextReader, true], [false, false, PackedTextReader, true, buildChunkedIndex], [true, false, PackedTextReader, true, buildChunkedIndex]]) {
    const index = builder(rows, { positions, analyzer, chunkRows: 7 }), reader = new Reader(index, undefined, { cacheBytes: 2048 });
    for (const request of requests) {
      const actual = await reader.search({ ...request, earlyPositions, rankHeap, limit: rows.length + 1, fetchSources: async ids => ids.map(id => byId.get(id)), sourceBatch: 3 });
      const expected = oracle(scan, request);
      assert.deepEqual(actual.results.map(row => row.id).sort(), expected.map(row => row.id).sort(), JSON.stringify({ positions, analyzer, request }));
      const expectedScores = new Map(expected.map(row => [row.id, row.score]));
      for (let i = 0; i < actual.results.length; i++) {
        assert(Math.abs(actual.results[i].score - expectedScores.get(actual.results[i].id)) < 1e-10);
        if (i) assert(expectedScores.get(actual.results[i - 1].id) + 1e-10 >= expectedScores.get(actual.results[i].id));
        if (i && actual.results[i - 1].score === actual.results[i].score) assert(actual.results[i - 1].id < actual.results[i].id);
      }
      assert(actual.complete); compared++;
    }
  }
}
const rows = [
  { id: 'a', title: 'red blue', body: 'blue red red green' },
  { id: 'b', title: 'red', body: 'blue green' },
  { id: 'c', title: 'red red', body: 'red green blue' },
  { id: 'd', title: 'café', body: 'CAFE\u0301 Straße STRASSE Σ ς σ' },
  { id: 'e', title: 'ระบบสุริยะ', body: 'กล้องโทรทรรศน์ศึกษาระบบสุริยะ' },
  { id: 'f', title: 'blue red', body: 'red very very blue' },
  { id: 'g', title: 'telescope', body: 'orbital telescope optical study' },
  { id: 'h', title: '', body: '' },
];
const requests = [
  { text: 'red blue', mode: 'phrase' }, { text: 'red red', mode: 'phrase' },
  { text: 'red blue', mode: 'near', slop: 1 }, { text: 'red blue', mode: 'near', slop: 2 },
  { text: 'blue red', mode: 'phrase' }, { text: 'café' }, { text: 'STRASSE' },
  { text: 'σ' }, { text: 'กล้องโทรทรรศน์' }, { text: 'ระบบสุริยะ', mode: 'phrase' },
  { text: 'orbital telescpoe', maxEdits: 1 }, { text: 'red unknown', mode: 'or' },
  { text: 'red unknown', mode: 'and' }, { text: 'red', weights: [0, 1] },
  { text: 'blue green', weights: [10, 1] }, { text: 'red blue', weights: [0, 0] },
  { text: 'orbital telescpoe', mode: 'phrase', maxEdits: 1 }, { text: 'telscope optical', mode: 'near', slop: 2, maxEdits: 1 }, { text: '' },
];
await compare(rows, requests);
await compare(rows, requests, 'whitespace');
assert.deepEqual(tokenize('กล้องโทรทรรศน์ศึกษาระบบสุริยะ'), ['กล้องโทรทรรศน์', 'ศึกษา', 'ระบบ', 'สุริยะ']);
assert(orderedWithin([[0, 2], [1], [2]], 0));
assert(!orderedWithin([[0], [0]], 100));
const phrases = ['a', 'b', 'c', 'a a', 'a b', 'b a', 'a b a', 'a b c', 'c b a'];
const generated = [];
for (let n = 0; n < 243; n++) {
  let value = n, words = [];
  for (let i = 0; i < 5; i++) { words.push('abc'[value % 3]); value = Math.floor(value / 3); }
  generated.push({ id: String(n).padStart(3, '0'), title: words.slice(0, 2).join(' '), body: words.slice(2).join(' ') });
}
const queryCases = [];
for (const text of phrases) {
  queryCases.push({ text, mode: 'and' }, { text, mode: 'or' }, { text, mode: 'phrase' });
  for (const slop of [0, 1, 2, 3]) queryCases.push({ text, mode: 'near', slop });
}
await compare(generated, queryCases, 'whitespace');
await compare(makeCorpus(600), queries);
await compare(makeCorpus(30, { sections: 10 }), queries);
// Exercise position/delta values beyond 16-bit and one-byte ranges without
// conflating that encoding check with dictionary segmentation performance.
await compare([
  { id: 'long', title: 'boundary', body: 'filler '.repeat(65536) + 'red blue red' },
  { id: 'gap', title: '', body: 'red ' + 'gap '.repeat(300) + 'blue' },
  { id: 'fields', title: 'blue', body: 'red' },
], [
  { text: 'red blue', mode: 'phrase' }, { text: 'blue red', mode: 'phrase' },
  { text: 'red red', mode: 'phrase' }, { text: 'red red', mode: 'near', slop: 1 },
  { text: 'red blue', mode: 'near', slop: 299 }, { text: 'red blue', mode: 'near', slop: 300 },
], 'whitespace');

const current = new Map(rows.map(row => [row.id, row]));
current.delete('a'); // Deleted or access-denied records never reach final results.
current.set('c', { id: 'c', title: 'renamed', body: 'nothing relevant' });
const eligibleIndex = buildChunkedIndex((function* () { yield* rows; })(), { positions: true, chunkRows: 1 });
assert.equal(eligibleIndex.stats.maxPendingRows, 1);
assert.deepEqual(eligibleIndex.lengths, buildIndex(rows).lengths);
const eligibleReader = new TextReader(eligibleIndex);
const eligible = await eligibleReader.search({ text: 'red', limit: 2, sourceBatch: 1,
  fetchSources: async ids => ids.flatMap(id => current.has(id) ? [current.get(id)] : []) });
assert.deepEqual(eligible.results.map(row => row.id), ['b', 'f']);
const heapEligible = await new PackedTextReader(eligibleIndex).search({ text: 'red', limit: 2, sourceBatch: 1, rankHeap: true,
  fetchSources: async ids => ids.flatMap(id => current.has(id) ? [current.get(id)] : []) });
assert.deepEqual(heapEligible.results.map(row => row.id), ['b', 'f']);
const limited = await eligibleReader.search({ text: 'red', maxCandidates: 1, limit: 2,
  fetchSources: async ids => ids.flatMap(id => current.has(id) ? [current.get(id)] : []) });
assert.equal(limited.complete, false);
const capped = await eligibleReader.search({ text: 'red', maxEdits: 1, maxExpansions: 0,
  fetchSources: async ids => ids.map(id => current.get(id)).filter(Boolean) });
assert.equal(capped.complete, false);
assert.deepEqual(capped.results, []);
const temp = mkdtempSync(join(tmpdir(), 'fulltext-pages-'));
try {
  const store = fileStore(join(temp, 'pages.bin'), eligibleIndex.pages);
  try {
    const diskReader = new TextReader(restoreIndex(eligibleIndex.metadataBytes), store, { cacheBytes: 1024 * 1024 });
    const options = { text: 'red blue', mode: 'phrase', fetchSources: async ids => ids.map(id => rows.find(row => row.id === id)) };
    const cold = await diskReader.search(options), warm = await diskReader.search(options);
    assert.deepEqual(cold.results, warm.results);
    assert(cold.stats.pages > 0); assert.equal(warm.stats.pages, 0);
  } finally { store.close(); }
  const saved = restoreIndex(eligibleIndex.metadataBytes), reopenedStore = openPageFile(join(temp, 'pages.bin'), saved.pageSizes);
  try {
    const fresh = await new TextReader(saved, reopenedStore).search({ text: 'telescope', fetchSources: async ids => ids.map(id => rows.find(row => row.id === id)) });
    assert.deepEqual(fresh.results.map(row => row.id), ['g']);
  } finally { reopenedStore.close(); }
} finally { rmSync(temp, { recursive: true }); }

const weightRows = [
  { id: 'title', title: 'quartz', body: 'inert inert' },
  { id: 'body', title: 'inert', body: 'quartz quartz' },
];
const weightReader = new TextReader(buildIndex(weightRows));
const weightFetch = async ids => ids.map(id => weightRows.find(row => row.id === id));
const flat = await weightReader.search({ text: 'quartz', weights: [1, 1], fetchSources: weightFetch });
const boosted = await weightReader.search({ text: 'quartz', weights: [3, 1], fetchSources: weightFetch });
assert.equal(flat.results[0].id, 'body');
assert.equal(boosted.results[0].id, 'title');


for (const Reader of [TextReader, PackedTextReader]) {
  const concurrent = new Reader(eligibleIndex);
  let fetches = 0, permitted = true;
  const read = async ids => { fetches++; return permitted ? ids.map(id => rows.find(row => row.id === id)) : []; };
  const pair = await Promise.all([concurrent.search({ text: 'red', fetchSources: read }), concurrent.search({ text: 'red', fetchSources: read })]);
  assert.deepEqual(pair[0].results, pair[1].results);
  assert.equal(fetches, 2);
  let charged = 0; for (const page of concurrent.cache.values()) charged += page.charge;
  assert.equal(concurrent.retained, charged);
  permitted = false;
  assert.deepEqual((await concurrent.search({ text: 'red', fetchSources: read })).results, []);
  assert.equal(fetches, 3);
}

console.log(JSON.stringify({ passed: true, compared, generatedDocuments: generated.length,
  node: process.version, icu: process.versions.icu, unicode: process.versions.unicode }));
