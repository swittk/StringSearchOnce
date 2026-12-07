// Private [3,1] bound over stored [1,1] maxima. See PROOF.md and the
// separately required current-scorer maxima receipt for the measured terms.
const bits = new DataView(new ArrayBuffer(8));
const UINT32_MAX = 0xffffffff;
const MARGIN = 1 + 2 ** -50; // 1 + 8u, u = 2^-53; exactly representable.
const MIN_STORED_SCORE = 2 ** -100;
const MAX_STORED_SCORE = 128;

// Positive IEEE-754 stepping is synchronous and cannot yield while using the
// shared eight-byte scratch. No per-operation BigInt or backing allocation.
function nextUp(value) {
  if (value === Infinity) return value;
  if (value === 0) return Number.MIN_VALUE;
  bits.setFloat64(0, value);
  let high = bits.getUint32(0), low = bits.getUint32(4);
  if (low === UINT32_MAX) { high++; low = 0; } else low++;
  bits.setUint32(0, high); bits.setUint32(4, low);
  return bits.getFloat64(0);
}
function nextDown(value) {
  if (value === 0) return 0;
  bits.setFloat64(0, value);
  let high = bits.getUint32(0), low = bits.getUint32(4);
  if (low === 0) { high--; low = UINT32_MAX; } else low--;
  bits.setUint32(0, high); bits.setUint32(4, low);
  return bits.getFloat64(0);
}
const mulUp = (a, b) => a === 0 || b === 0 ? 0 : nextUp(a * b);
const mulDown = (a, b) => a === 0 || b === 0 ? 0 : nextDown(a * b);
const addDown = (a, b) => nextDown(a + b);
const divUp = (a, b) => a === 0 ? 0 : nextUp(a / b);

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

export function weighted31Upper(maximum, constantUpper) {
  // Zero is exact under the current-scorer maximum precondition and normal
  // domain; a rounded-to-zero positive product below never takes this shortcut.
  if (maximum === 0) return 0;
  if (!(maximum >= MIN_STORED_SCORE && maximum <= MAX_STORED_SCORE &&
        constantUpper > 0 && Number.isFinite(constantUpper))) return Infinity;
  const maximumUpper = mulUp(maximum, MARGIN);
  const numeratorUpper = mulUp(mulUp(constantUpper, 3), maximumUpper);
  const denominatorLower = addDown(constantUpper, mulDown(2, maximumUpper));
  if (!(denominatorLower > 0) || !Number.isFinite(numeratorUpper) || !Number.isFinite(denominatorLower))
    return Infinity;
  const result = mulUp(divUp(numeratorUpper, denominatorLower), MARGIN);
  return Number.isFinite(result) && result >= 0 ? result : Infinity;
}
