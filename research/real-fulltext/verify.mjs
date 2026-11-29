import assert from 'node:assert/strict';
import { analyzerProfile, compileAnalyzer, tokenize } from './analyzer.mjs';
import { buildChunkedIndex } from './chunked.mjs';
import { PackedTextReader } from './packed.mjs';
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
console.log(JSON.stringify({ passed: true, comparisons, analyzer: analyzerProfile() }));
