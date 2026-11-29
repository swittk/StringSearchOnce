import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSpillIndex } from './spill.mjs';
import { restoreIndex, openPageFile } from './index.mjs';
import assert from 'node:assert/strict';
import { analyzerProfile, compileAnalyzer, tokenize } from './analyzer.mjs';
import { buildChunkedIndex } from './chunked.mjs';
import { PackedTextReader } from './packed.mjs';
import { TouchedTextReader } from './touched.mjs';
import { WandTextReader, BlockWandTextReader } from './wand.mjs';
import { SparseTextReader } from './sparse.mjs';
import { prepareOracle, oracle } from './oracle.mjs';
import { queryMetrics, summarizeMetrics } from './metrics.mjs';
const rows = [
  { id: 'a', title: 'red red', body: 'blue red study' },
  { id: 'b', title: 'red', body: 'blue green' },
  { id: 'c', title: 'กล้องโทรทรรศน์', body: 'ศึกษาระบบสุริยะและแสง' },
  { id: 'd', title: '研究 中文', body: '日本語 한국어 العربية café café' },
];
let comparisons = 0;
for (const kind of ['intl-word', 'character-bigram']) {
  const analyzer = analyzerProfile(kind), scan = prepareOracle(rows, analyzer);
  const prepared = rows.map(row => ({ id: row.id, title: tokenize(row.title, analyzer), body: tokenize(row.body, analyzer) }));
  for (const positions of [false, true]) {
    const raw = buildChunkedIndex(rows, { analyzer, positions, chunkRows: 2 });
    const ready = buildChunkedIndex(prepared, { analyzer, positions, chunkRows: 2, preAnalyzed: true });
    assert.deepEqual(ready.pages, raw.pages); assert.deepEqual(ready.metadataBytes, raw.metadataBytes);
    const reader = new PackedTextReader(ready);
    for (const text of ['red blue', 'red red', 'café', 'กล้องโทรทรรศน์', '中文 日本語', '한국어 العربية', 'absent']) {
      for (const mode of ['or', 'and', 'phrase']) {
        const request = { text, mode, weights: [1, 1] }, expected = oracle(scan, request);
        const actual = await reader.search({ ...request, limit: 100, rankHeap: true, fetchSources: async ids => ids.map(id => rows.find(row => row.id === id)) });
        assert.deepEqual(actual.results.map(row => row.id).sort(), expected.map(row => row.id).sort());
        const scores = new Map(expected.map(row => [row.id, row.score]));
        for (const result of actual.results) assert(Math.abs(result.score - scores.get(result.id)) < 1e-10);
        comparisons++;
      }
    }
  }
}
const query = { qrels: { a: 1, b: 0 }, originalRelevant: 3 }, value = queryMetrics(query, ['a', 'unjudged']);
assert.equal(value.recall100, 1 / 3); assert.equal(value.mrr10, 1); assert.equal(value.unjudged10, 0.1);
assert(Math.abs(value.ndcg10 - 1 / (1 + 1 / Math.log2(3) + 0.5)) < 1e-12);
const mean = summarizeMetrics([{ metrics: value }, { metrics: queryMetrics(query, []) }]);
assert.equal(mean.queries, 2); assert.equal(mean.zeroHitQueries, 1); assert.equal(mean.recall100, 1 / 6);
assert.throws(() => compileAnalyzer({ ...analyzerProfile(), icu: 'different' }));


for (const kind of ['intl-word', 'character-bigram']) {
  const analyzer = analyzerProfile(kind), scan = prepareOracle(rows, analyzer);
  const prepared = rows.map(row => ({ id: row.id, title: tokenize(row.title, analyzer), body: tokenize(row.body, analyzer) }));
  for (const positions of [false, true]) {
    for (const compressRuns of [true, false]) {
    const directory = mkdtempSync(join(tmpdir(), 'real-text-spill-'));
    const expectedIndex = buildChunkedIndex(prepared, { analyzer, positions, chunkRows: 2, preAnalyzed: true });
    const built = buildSpillIndex(prepared, { directory, analyzer, positions, chunkRows: 2, preAnalyzed: true, pendingRowBudget: 2, pendingPositionBudget: 5, fanIn: 2, compressRuns });
    assert(built.stats.maxPendingRows <= 2); assert(built.stats.maxOpenRuns <= 2); assert(built.stats.initialRuns > 2);
    assert.deepEqual(built.lengths, expectedIndex.lengths); assert.equal(built.totalTokens, expectedIndex.totalTokens);
    const restored = restoreIndex(built.metadataBytes), store = openPageFile(built.postingsPath, restored.pageSizes);
    try {
      for (const [term, info] of expectedIndex.lexicon) {
        const actualInfo = restored.lexicon.get(term); assert.equal(actualInfo.df, info.df);
        const actualPages = await store.readPages(actualInfo.chunks);
        assert.deepEqual(actualPages, info.chunks.map(number => expectedIndex.pages[number]));
      }
      const reader = new PackedTextReader(restored, store);
      for (const text of ['red blue', 'red red', 'café', 'กล้องโทรทรรศน์', '中文 日本語', '한국어 العربية', 'absent']) {
        for (const mode of ['or', 'and', 'phrase']) {
          const request = { text, mode, weights: [1, 1] }, expected = oracle(scan, request);
          const actual = await reader.search({ ...request, limit: 100, rankHeap: true, fetchSources: async ids => ids.map(id => rows.find(row => row.id === id)) });
          assert.deepEqual(actual.results.map(row => row.id).sort(), expected.map(row => row.id).sort());
          const scores = new Map(expected.map(row => [row.id, row.score]));
          for (const result of actual.results) assert(Math.abs(result.score - scores.get(result.id)) < 1e-10);
          comparisons++;
        }
      }
    } finally { store.close(); rmSync(directory, { recursive: true }); }
    }
  }
}
// Exercise retained epochs, zero-weight matches, rank cutoffs, and current-source exclusions.
const analyzer = analyzerProfile(), words = ['red', 'blue', 'green', 'café', '研究', '한국어', 'العربية'];
let seed = 9127;
function random(n) { seed = Math.imul(seed, 1664525) + 1013904223 | 0; return (seed >>> 0) % n; }
const many = Array.from({ length: 91 }, (_, n) => ({ id: String(n).padStart(3, '0'),
  title: Array.from({ length: random(7) }, () => words[random(words.length)]).join(' '),
  body: Array.from({ length: random(19) }, () => words[random(words.length)]).join(' ') }));
const built = buildChunkedIndex(many, { analyzer, positions: true, chunkRows: 7 });
const packed = new PackedTextReader(built), touched = new TouchedTextReader(built);
const scan = prepareOracle(many, analyzer);
for (let n = 0; n < 120; n++) {
  const text = Array.from({ length: random(5) }, () => words[random(words.length)]).join(' '), weights = n % 3 ? [1, 1] : [0, 0];
  const limit = n % 11, maxCandidates = n % 4 ? Infinity : n % 13;
  const source = new Map(many.filter((row, i) => n % 2 || i % 3).map(row => [row.id, row]));
  if (n % 5 === 0) source.set('001', { id: '001', title: 'absent', body: 'unrelated' });
  const fetchSources = async ids => ids.flatMap(id => source.has(id) ? [source.get(id)] : []);
  const request = { text, mode: 'or', weights, limit, maxCandidates, sourceBatch: 3, fetchSources, rankHeap: true };
  const expected = await packed.search(request), actual = await touched.search(request);
  assert.deepEqual(actual.results, expected.results); assert.equal(actual.complete, expected.complete);
  assert.equal(actual.stats.sourceCandidates, expected.stats.sourceCandidates); comparisons++;
  const wanted = oracle(scan, { text, mode: 'or', weights });
  const unrestricted = await touched.search({ ...request, limit: 1000, maxCandidates: Infinity, fetchSources: async ids => ids.map(id => many.find(row => row.id === id)) });
  assert.deepEqual(unrestricted.results.map(row => row.id).sort(), wanted.map(row => row.id).sort());
  for (const row of unrestricted.results) assert(Math.abs(row.score - wanted.find(value => value.id === row.id).score) < 1e-10);
  comparisons++;
}
touched.epoch = 0xffffffff;
assert.deepEqual((await touched.search({ text: 'red', mode: 'or', fetchSources: async ids => ids.map(id => many.find(row => row.id === id)) })).results,
  (await packed.search({ text: 'red', mode: 'or', rankHeap: true, fetchSources: async ids => ids.map(id => many.find(row => row.id === id)) })).results);
let release, entered;
const holding = new Promise(resolve => { release = resolve; }), arrival = new Promise(resolve => { entered = resolve; });
const first = touched.search({ text: 'red', mode: 'or', fetchSources: async ids => { entered(); await holding; return ids.map(id => many.find(row => row.id === id)); } });
await arrival;
const second = await touched.search({ text: 'blue', mode: 'or', fetchSources: async ids => ids.map(id => many.find(row => row.id === id)) });
release();
assert.deepEqual((await first).results, (await packed.search({ text: 'red', mode: 'or', rankHeap: true, fetchSources: async ids => ids.map(id => many.find(row => row.id === id)) })).results);
assert.deepEqual(second.results, (await packed.search({ text: 'blue', mode: 'or', rankHeap: true, fetchSources: async ids => ids.map(id => many.find(row => row.id === id)) })).results);
for (const Reader of [SparseTextReader, WandTextReader, BlockWandTextReader]) {
  const reader = new Reader(built);
  for (let n = 0; n < 240; n++) {
    const text = Array.from({ length: random(6) }, () => words[random(words.length)]).join(' ');
    const weights = [[1, 1], [0, 0], [0, 3], [.5, 4]][n % 4], limit = n % 17;
    const maxCandidates = n % 5 ? Infinity : n % 31;
    const source = new Map(many.filter((row, i) => n % 3 || i % 5 === 1).map(row => [row.id, row]));
    if (n % 7 === 0) source.set('001', { id: '001', title: 'absent', body: 'unrelated' });
    const request = { text, mode: 'or', weights, limit, maxCandidates, sourceBatch: n % 5 + 1,
      fetchSources: async ids => ids.flatMap(id => source.has(id) ? [source.get(id)] : []), rankHeap: true };
    const expected = await packed.search(request), actual = await reader.search(request);
    assert.deepEqual(actual.results, expected.results, Reader.name + ' query ' + n); assert.equal(actual.complete, expected.complete); comparisons++;
  }
}
for (const Reader of [PackedTextReader, TouchedTextReader, SparseTextReader, WandTextReader, BlockWandTextReader]) {
  const reader = new Reader(built);
  for (let n = 0; n < 40; n++) {
    const request = { text: [words[random(words.length)], words[random(words.length)]].join(' '), mode: 'or', limit: n % 13 + 1, weights: [1, 1], rankHeap: true };
    const expected = await packed.search({ ...request, fetchSources: async ids => ids.map(id => many.find(row => row.id === id)) });
    const actual = await reader.search({ ...request, sourcePolicy: 'snapshot' });
    assert.deepEqual(actual.results, expected.results); assert.equal(actual.stats.sourceCandidates, 0); comparisons++;
  }
  await assert.rejects(reader.search({ text: 'red', mode: 'or', sourcePolicy: 'snapshot', fetchSources: async () => [] }), /source filter/);
}
const noPositions = new PackedTextReader(buildChunkedIndex(rows, { analyzer, positions: false }));
await assert.rejects(noPositions.search({ text: 'red red', mode: 'phrase', sourcePolicy: 'snapshot' }), /stored positions/);
for (const mode of ['phrase', 'near']) {
  const request = { text: 'red blue', mode, slop: 2, rankHeap: true };
  assert.deepEqual((await packed.search({ ...request, sourcePolicy: 'snapshot' })).results,
    (await packed.search({ ...request, fetchSources: async ids => ids.map(id => many.find(row => row.id === id)) })).results);
}
console.log(JSON.stringify({ passed: true, comparisons: comparisons + 4, analyzer: analyzerProfile() }));
