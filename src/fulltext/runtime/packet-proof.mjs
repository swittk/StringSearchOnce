import {scoreFrequency} from './ranking.mjs';

// For f=3a+b and query frequency g=w0*a+w1*b, m*f <= g <= M*f
// with m=min(w0/3,w1), M=max(w0/3,w1). Ranking by rounded f/D,
// where D is the scorer's positive normalization, preserves these bounds
// within (1+u)/(1-u), u=2^-53. Comparing the computed row and witness
// scores needs fewer than 20 such rounding factors. The admitted positive
// weight range [2^-128,2^128], uint32 counts/lengths and checked totals
// keep all operations normal and finite. This margin exceeds that envelope,
// including the last multiplication. Exact per-hit scoring is unchanged.
const MARGIN = 2 ** -40;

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
  return value * (lower ? 1 - MARGIN : 1 + MARGIN);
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
        if (output.tightTerm * (1 + MARGIN) < output.tightBlock) throw Error('Invalid term witness');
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
