import { inverseDocumentFrequency } from './ranking.mjs';

// For c = 0.3, d = 0.9*length and nonnegative weighted frequency f,
// (f+c+d/A_old)/(f+c+d/A_new) <= max(1, A_new/A_old).
// Swapping old and new gives the matching min(1, A_new/A_old) lower
// factor for each physical row. This preserves the witness count even
// when a different row would now be the 64th highest.
// Multiply each old maximum by this envelope and IDF_new/IDF_old.
// Evaluating only its old witness under new A would not preserve maxima.
// In the admitted uint32-document/safe-integer-token domain, IDFs and
// averages stay normal. This margin exceeds all rounding in both scorers
// and the envelope, including its final multiplication.
const MARGIN = 1 + 2 ** -40;
const MIN_IDF = 2 ** -34;
const MAX_AVERAGE = Number.MAX_SAFE_INTEGER;

export function useCorpusStatistics(cursor, corpus, df) {
  const local = cursor.reader.manifest;
  const oldAverage = local.totalTokens / local.documents;
  const average = corpus.totalTokens / corpus.documents;
  const idf = inverseDocumentFrequency(df, corpus.documents);
  const oldIdf = cursor.idf;
  const admitted = corpus.documents <= 0xffffffff && corpus.documents >= 1 &&
    Number.isSafeInteger(corpus.totalTokens) &&
    oldIdf >= MIN_IDF && oldIdf <= 32 && idf >= MIN_IDF && idf <= 32 &&
    oldAverage >= 2 ** -32 && oldAverage <= MAX_AVERAGE &&
    average >= 2 ** -32 && average <= MAX_AVERAGE;
  cursor.corpusScale = admitted ? idf / oldIdf * Math.max(1, average / oldAverage) * MARGIN : Infinity;
  cursor.corpusFloor = admitted ? idf / oldIdf * Math.min(1, average / oldAverage) / MARGIN : 0;
  cursor.idf = idf;
  cursor.unitNumerator = idf * 1 * 2.2;
}
const upper = (value, scale) => value === 0 ? 0 : value * scale;

export function scaleCorpusBlock(cursor) {
  const scale = cursor.corpusScale;
  cursor.meta.maxScore = upper(cursor.meta.maxScore, scale);
  if (cursor.weightedConstant !== undefined)
    cursor.weightedBlockMaximum = upper(cursor.weightedBlockMaximum, scale);
  if (cursor.meta.lower64 !== undefined) cursor.meta.lower64 *= cursor.corpusFloor;
}

export function scaleCorpusTerm(cursor) {
  const scale = cursor.corpusScale;
  cursor.termMaximum = upper(cursor.termMaximum, scale);
  if (cursor.weightedConstant !== undefined)
    cursor.weightedTermMaximum = upper(cursor.weightedTermMaximum, scale);
}
