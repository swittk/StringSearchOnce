import { useCorpusStatistics, scaleCorpusBlock, scaleCorpusTerm } from '../src/fulltext/runtime/global-statistics.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  inverseDocumentFrequency, lengthNormalization, scorePreparedFrequency, scoreFrequency, scoreTerm,
} from '../src/fulltext/runtime/index.mjs';

// Independent frozen expression from the scorer before preparation. Keeping its
// operation order here detects rounded-value changes in the shared production formula.
function originalScore(tf, length, average, df, total) {
  const idf = Math.log1p((total - df + 0.5) / (df + 0.5));
  return idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * length / (average || 1)));
}
const bits = new DataView(new ArrayBuffer(8));
function scoreBits(value) {
  bits.setFloat64(0, value);
  return bits.getBigUint64(0);
}

test('prepared BM25 factors preserve score bits across document and corpus scales', () => {
  const weights = [[3, 1], [1, 1], [0, 1], [1, 0], [0, 0], [0.1, 1.25]];
  for (const total of [1, 3, 1000000, 0xffffffff]) {
    for (const df of new Set([1, Math.ceil(total / 2), total])) {
      const idf = inverseDocumentFrequency(df, total);
      for (const length of [1, 31, 65534, 65535, 65536, 0xffffffff]) {
        // Both token totals can describe a real corpus: the selected document
        // owns length tokens, and each other matching document needs at least one.
        const minimumTokens = length + df - 1;
        for (const totalTokens of [minimumTokens, Math.max(minimumTokens, total * 67)]) {
          const average = totalTokens / total;
          const normalization = lengthNormalization(length, average);
          const counts = [Math.floor(length / 3), length - Math.floor(length / 3)];
          for (const weight of weights) {
            const tf = counts[0] * weight[0] + counts[1] * weight[1];
            const expected = scoreBits(originalScore(tf, length, average, df, total));
            assert.equal(scoreBits(scorePreparedFrequency(tf, idf, normalization)), expected);
            assert.equal(scoreBits(scoreFrequency(tf, length, average, df, total)), expected);
            assert.equal(scoreBits(scoreTerm(counts, weight, length, average, df, total)), expected);
          }
        }
      }
    }
  }
});

test('prepared BM25 components retain the original query-order sum', () => {
  const total = 1000000, average = 64.6, length = 97;
  const terms = [
    { df: total, counts: [0, 1] },
    { df: 1, counts: [1, 17] },
    { df: total - 1, counts: [3, 1] },
    { df: 273, counts: [0, 7] },
  ];
  for (const weights of [[3, 1], [0.1, 1.25], [0, 1]]) {
    const normalization = lengthNormalization(length, average);
    let expected = 0, actual = 0;
    for (const term of terms) {
      const tf = term.counts[0] * weights[0] + term.counts[1] * weights[1];
      expected += originalScore(tf, length, average, term.df, total);
      actual += scorePreparedFrequency(tf, inverseDocumentFrequency(term.df, total), normalization);
      assert.equal(scoreBits(actual), scoreBits(expected));
    }
  }
});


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
