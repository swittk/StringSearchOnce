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
