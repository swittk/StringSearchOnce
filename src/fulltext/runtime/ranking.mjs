export function orderedWithin(lists, slop = 0) {
  if (!lists.length || lists.some(list => !list.length)) return false;
  for (const start of lists[0]) {
    let previous = start, found = true;
    for (let i = 1; i < lists.length; i++) {
      const list = lists[i]; let low = 0, high = list.length;
      while (low < high) { const middle = (low + high) >>> 1; if (list[middle] <= previous) low = middle + 1; else high = middle; }
      if (low === list.length) { found = false; break; }
      previous = list[low];
      // Later positions only increase, so the gap cannot shrink again.
      if (previous - start - i > slop) { found = false; break; }
    }
    if (found) return true;
  }
  return false;
}
export function scoreTerm(counts, weights, length, average, df, total) {
  let tf = 0;
  for (let field = 0; field < counts.length; field++) tf += counts[field] * weights[field];
  return scoreFrequency(tf, length, average, df, total);
}
export function inverseDocumentFrequency(df, total) {
  return Math.log1p((total - df + 0.5) / (df + 0.5));
}
export function lengthNormalization(length, average) {
  return 1.2 * (0.25 + 0.75 * length / (average || 1));
}
export function scorePreparedFrequency(tf, idf, normalization) {
  // Keep the two numerator multiplications in their original order.
  return idf * tf * 2.2 / (tf + normalization);
}
export function scoreFrequency(tf, length, average, df, total) {
  return scorePreparedFrequency(tf, inverseDocumentFrequency(df, total), lengthNormalization(length, average));
}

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

// Private [3,1] bound over stored [1,1] maxima. See PROOF.md and the
// separately required current-scorer maxima receipt for the measured terms.
const bits = new DataView(new ArrayBuffer(8));
const UINT32_MAX = 0xffffffff;
const WEIGHTED_MARGIN = 1 + 2 ** -50; // 1 + 8u, u = 2^-53; exactly representable.
const MIN_STORED_SCORE = 2 ** -100;
const MAX_STORED_SCORE = 128;

// For x = m * 2^e with 1 <= m < 2, this increment is 5m/8 units
// of 2^(e-52). Even rounded, it lies strictly between half and
// 1.5 units, so adding or subtracting rounds to the immediate neighbor.
// At a power of two the predecessor spacing halves and the decrement
// is 1.25 of those smaller units. The cutoff keeps the product normal.
// Retain exact bit stepping for smaller numbers and nonfinite inputs.
const STEP = 5 * 2 ** -55;
function nextUp(value) {
  if (value >= 2 ** -960 && value < Infinity) return value + value * STEP;
  return stepUpBits(value);
}
function stepUpBits(value) {
  if (value === Infinity) return value;
  if (value === 0) return Number.MIN_VALUE;
  bits.setFloat64(0, value);
  let high = bits.getUint32(0), low = bits.getUint32(4);
  if (low === UINT32_MAX) { high++; low = 0; } else low++;
  bits.setUint32(0, high); bits.setUint32(4, low);
  return bits.getFloat64(0);
}
function nextDown(value) {
  if (value >= 2 ** -960 && value < Infinity) return value - value * STEP;
  return stepDownBits(value);
}
function stepDownBits(value) {
  if (value === 0) return 0;
  bits.setFloat64(0, value);
  let high = bits.getUint32(0), low = bits.getUint32(4);
  if (low === 0) { high--; low = UINT32_MAX; } else low--;
  bits.setUint32(0, high); bits.setUint32(4, low);
  return bits.getFloat64(0);
}
const mulUp = (a, b) => a === 0 || b === 0 ? 0 : nextUp(a * b);

export function canUseWeighted31(manifest, weights) {
  if (weights[0] !== 3 || weights[1] !== 1) return false;
  const profile = manifest.boundsProfile, total = manifest.documents, tokens = manifest.totalTokens;
  if (profile?.weights?.[0] !== 1 || profile?.weights?.[1] !== 1 || profile.k1 !== 1.2 || profile.b !== 0.75)
    return false;
  if (!Number.isInteger(total) || total < 1 || total > UINT32_MAX || !Number.isSafeInteger(tokens) || tokens < 1)
    return false;
  const average = tokens / total;
  return average >= 2 ** -32 && average <= Number.MAX_SAFE_INTEGER;
}

export function weighted31Constant(total, df) {
  if (!Number.isInteger(df) || df < 1 || df > total) return undefined;
  // The exact same expression as the pinned scoreFrequency. This is once per
  // query term; scoreFrequency and its rounding order remain unchanged.
  const idf = Math.log1p((total - df + 0.5) / (df + 0.5));
  if (!(idf >= 2 ** -34 && idf <= 32)) return undefined;
  return mulUp(idf, 2.2);
}

// If 2^-256 <= c <= 2^256 and 2^-100 <= maximum <= 128, then
// padded is in [2^-100, 256), the twice-rounded numerator is in
// [2^-356, 2^267), and the denominator is in [2^-100, 2^257).
// Both the quotient and the padded result stay between 2^-614 and
// 2^368. Every step is in the normal range proved above, including
// the product with STEP. Preserve the exact sequence of roundings.
const rise = x => x + x * STEP;
function normalUpper(padded, c) {
  const numerator = rise(rise(c * 3) * rise(padded));
  const sum = c + 2 * padded;
  const denominator = sum - sum * STEP;
  return rise(rise(numerator / denominator) * WEIGHTED_MARGIN);
}

export function weighted31Upper(maximum, constantUpper) {
  // Zero is exact under the current-scorer maximum precondition and normal
  // domain; a rounded-to-zero positive product below never takes this shortcut.
  if (maximum === 0) return 0;
  if (!(maximum >= MIN_STORED_SCORE && maximum <= MAX_STORED_SCORE &&
        constantUpper > 0 && Number.isFinite(constantUpper))) return Infinity;
  // The range check keeps padded, its successor and their doubles
  // finite and normal. Doubling is exact and preserves adjacency even
  // at exponent transitions. Thus nextDown(2 * nextUp(padded)) is
  // exactly 2 * padded. The sum still needs its own outward step.
  const padded = maximum * WEIGHTED_MARGIN;
  if (constantUpper >= 2 ** -256 && constantUpper <= 2 ** 256)
    return normalUpper(padded, constantUpper);
  const maximumUpper = nextUp(padded);
  // All factors are positive here. A product that rounds to zero
  // still goes through nextUp and becomes the smallest positive value.
  const numeratorUpper = nextUp(nextUp(constantUpper * 3) * maximumUpper);
  const denominatorLower = nextDown(constantUpper + 2 * padded);
  if (!(denominatorLower > 0) || !Number.isFinite(numeratorUpper) || !Number.isFinite(denominatorLower))
    return Infinity;
  const result = nextUp(nextUp(numeratorUpper / denominatorLower) * WEIGHTED_MARGIN);
  return Number.isFinite(result) && result >= 0 ? result : Infinity;
}

// For f=3a+b and query frequency g=w0*a+w1*b, m*f <= g <= M*f
// with m=min(w0/3,w1), M=max(w0/3,w1). Ranking by rounded f/D,
// where D is the scorer's positive normalization, preserves these bounds
// within (1+u)/(1-u), u=2^-53. Comparing the computed row and witness
// scores needs fewer than 20 such rounding factors. The admitted positive
// weight range [2^-128,2^128], uint32 counts/lengths and checked totals
// keep all operations normal and finite. This margin exceeds that envelope,
// including the last multiplication. Exact per-hit scoring is unchanged.
const PROOF_MARGIN = 2 ** -40;

// Zero signals an unavailable witness. Exact values fit in a 21-bit integer.
export function witness(tf, length) {
  return tf > 511 || length > 4095 ? 0 : length * 512 + tf;
}

export function writeBounds(key, at, maximum, unit, weighted, extra) {
  if (!unit || !weighted) {
    key.writeDoubleLE(maximum, at);
    return;
  }
  key.writeUInt32LE((unit | (weighted << 21)) >>> 0, at);
  key.writeUInt32LE(0x80000000 + extra * 1024 + (weighted >>> 11), at + 4);
}

function score(word, slots, factor, lower = false) {
  const tf = word & 511, n = word >>> 9;
  if (!tf || !n || tf > factor * n) throw Error('Invalid packet score witness');
  if (factor === 1) return scoreFrequency(tf, n, slots.average, slots.df, slots.documents);
  const w = slots.profile;
  if (!w) return undefined;
  const r = lower ? Math.min(w[0] / 3, w[1]) : Math.max(w[0] / 3, w[1]);
  if (!r) return 0;
  const value = scoreFrequency(tf * r, n, slots.average, slots.df, slots.documents);
  return value * (lower ? 1 - PROOF_MARGIN : 1 + PROOF_MARGIN);
}

export function readBounds(data, at, output, slots, first, stride) {
  output.tightBlock = output.tightTerm = output.lower64 = undefined;
  const hi = data.readUInt32LE(at + 4);
  if (hi < 0x80000000) output.maxScore = data.readDoubleLE(at);
  else {
    const lo = data.readUInt32LE(at);
    output.maxScore = score(lo & 2097151, slots, 1);
    output.tightBlock = score((lo >>> 21) + (hi & 1023) * 2048, slots, 3);
    const term = (hi >>> 10) & 2097151;
    if (first && term) {
      output.tightTerm = score(term, slots, 3);
      // Distinct rows can tie on the ratio rounded at build but differ by
      // one ulp after the score multiplications. Never tighten the bound.
      if (output.tightTerm < output.tightBlock) {
        if (output.tightTerm * (1 + PROOF_MARGIN) < output.tightBlock) throw Error('Invalid term witness');
        output.tightTerm = output.tightBlock;
      }
    }
  }
  if (first) {
    const second = data.readUInt32LE(at + stride + 4);
    const lower = (second >>> 10) & 2097151;
    if (second >= 0x80000000 && lower) {
      output.lower64 = score(lower, slots, 3, true);
      if (output.lower64 > output.tightTerm) throw Error('Invalid threshold witness');
    }
  }
}

// Keep only the best 64 values. The minimum in the heap is a certified floor.
export class Top64 {
  constructor() {
    this.values = new Float64Array(64);
    this.words = new Uint32Array(64);
    this.reset();
  }
  reset() {
    this.n = this.peak = this.term = 0;
  }
  put(value, tf, length) {
    const a = this.values, w = this.words;
    if (this.n === 64 && value <= a[0]) return;
    const token = witness(tf, length);
    if (value > this.peak) { this.peak = value; this.term = token; }
    let i = 0;
    if (this.n < 64) {
      i = this.n++;
      while (i) {
        const p = (i - 1) >>> 1;
        if (a[p] <= value) break;
        a[i] = a[p]; w[i] = w[p]; i = p;
      }
    } else {
      while (2 * i + 1 < 64) {
        let j = 2 * i + 1;
        if (j + 1 < 64 && a[j + 1] < a[j]) j++;
        if (a[j] >= value) break;
        a[i] = a[j]; w[i] = w[j]; i = j;
      }
    }
    a[i] = value; w[i] = token;
  }
}
