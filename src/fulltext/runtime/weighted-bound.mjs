// Private [3,1] bound over stored [1,1] maxima. See PROOF.md and the
// separately required current-scorer maxima receipt for the measured terms.
const bits = new DataView(new ArrayBuffer(8));
const UINT32_MAX = 0xffffffff;
const MARGIN = 1 + 2 ** -50; // 1 + 8u, u = 2^-53; exactly representable.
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
  return rise(rise(numerator / denominator) * MARGIN);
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
  const padded = maximum * MARGIN;
  if (constantUpper >= 2 ** -256 && constantUpper <= 2 ** 256)
    return normalUpper(padded, constantUpper);
  const maximumUpper = nextUp(padded);
  // All factors are positive here. A product that rounds to zero
  // still goes through nextUp and becomes the smallest positive value.
  const numeratorUpper = nextUp(nextUp(constantUpper * 3) * maximumUpper);
  const denominatorLower = nextDown(constantUpper + 2 * padded);
  if (!(denominatorLower > 0) || !Number.isFinite(numeratorUpper) || !Number.isFinite(denominatorLower))
    return Infinity;
  const result = nextUp(nextUp(numeratorUpper / denominatorLower) * MARGIN);
  return Number.isFinite(result) && result >= 0 ? result : Infinity;
}
