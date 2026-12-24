import assert from 'node:assert/strict';
import test from 'node:test';
import { useCorpusStatistics, scaleCorpusBlock, scaleCorpusTerm } from '../src/fulltext/runtime/global-statistics.mjs';
import { inverseDocumentFrequency, scoreFrequency } from '../src/fulltext/runtime/ranking.mjs';

function transformed(local, oldDf, corpus, newDf, maximum, current) {
  const cursor = { reader: { manifest: local }, idf: inverseDocumentFrequency(oldDf, local.documents),
    weightedConstant: 1, termMaximum: maximum, weightedTermMaximum: maximum,
    weightedBlockMaximum: maximum, meta: { maxScore: maximum, lower64: maximum } };
  useCorpusStatistics(cursor, corpus, newDf);
  scaleCorpusTerm(cursor); scaleCorpusBlock(cursor);
  if (current !== undefined) assert(cursor.meta.lower64 > 0 && cursor.meta.lower64 <= current);
  assert.equal(cursor.idf, inverseDocumentFrequency(newDf, corpus.documents));
  assert.equal(cursor.unitNumerator, cursor.idf * 1 * 2.2);
  assert.equal(cursor.termMaximum, cursor.meta.maxScore);
  assert.equal(cursor.weightedBlockMaximum, cursor.meta.maxScore);
  assert.equal(cursor.weightedTermMaximum, cursor.meta.maxScore);
  return cursor.meta.maxScore;
}

test('corpus envelopes bound current rounded scores as IDF and normalization move in both directions', () => {
  const populations = [
    [1, 1, 1], [2, 1, 2], [257, 256, 4112],
    [1000000, 1, 64616338], [1000000, 999999, 1000000],
    [100000000, 1, 9000000000000000],
  ];
  const rows = [[1, 1], [2, 100], [7, 11], [511, 4095], [65535, 65536], [0xffffffff, 0xffffffff]];
  const weights = [2 ** -128, 1, 3, 2 ** 128];
  for (const [oldN, oldDf, oldTokens] of populations) {
    const local = { documents: oldN, totalTokens: oldTokens };
    for (const [newN, newDf, newTokens] of populations) {
      const corpus = { documents: newN, totalTokens: newTokens };
      for (const [count, length] of rows) for (const weight of weights) {
        const f = count * weight;
        const old = scoreFrequency(f, length, oldTokens / oldN, oldDf, oldN);
        const current = scoreFrequency(f, length, newTokens / newN, newDf, newN);
        const upper = transformed(local, oldDf, corpus, newDf, old, current);
        assert(upper >= current, JSON.stringify({ oldN, oldDf, oldTokens, newN, newDf, newTokens, count, length, weight, upper, current }));
      }
    }
  }
});

test('a prior maximum witness can lose its rank after average length changes', () => {
  const local = { documents: 100, totalTokens: 100 }, corpus = { documents: 100, totalTokens: 100000 };
  const df = 50, rows = [[1, 1], [2, 100]];
  const before = rows.map(([tf, length]) => scoreFrequency(tf, length, 1, df, 100));
  const after = rows.map(([tf, length]) => scoreFrequency(tf, length, 1000, df, 100));
  assert(before[0] > before[1]);
  assert(after[0] < after[1]);
  assert(transformed(local, df, corpus, df, before[0]) >= after[1]);
});
