// Exact uint32 Rice groups: tag, parameter, unary quotient (zeros then one),
// little-endian remainder bits, then zero padding to the next byte.
export const RICE_TAG = 35;
const assert = (ok, message) => { if (!ok) throw new Error(message); };
/** For B(k)=n*(k+1)+sum(v>>>k), m=floor(log2(mean)) restricts the
 * minimum to [m-1,m+1]; mean<1 has minimum k=0. Compare bits first,
 * then lowest parameter. Existing codecs retain every complete-byte tie. */
export function planRice(values, start, end, incumbentBytes) {
  const count = end - start;
  if (count < 2 || incumbentBytes <= 3) return undefined;
  let sum = 0;
  for (let i = start; i < end; i++) sum += values[i];
  const m = 31 - Math.clz32(Math.floor(sum / count));
  let bestBits = Infinity, bestWidth = 0;
  for (let width = Math.max(0, m - 1); width <= Math.min(31, m + 1); width++) {
    let bits = count * (width + 1);
    for (let i = start; i < end; i++) bits += values[i] >>> width;
    if (bits < bestBits) { bestBits = bits; bestWidth = width; }
  }
  const length = 2 + Math.ceil(bestBits / 8);
  return length < incumbentBytes ? { width: bestWidth, bits: bestBits, length } : undefined;
}
export function writeRiceBody(output, at, values, start, end, plan) {
  const begin = at - 1, width = plan.width, divisor = 2 ** width;
  output[at++] = width;
  const stop = at + Math.ceil(plan.bits / 8);
  assert(stop <= output.length, 'Rice writer extent outside output');
  output.fill(0, at, stop);
  let used = 0;
  for (let i = start; i < end; i++) {
    const skip = used + (values[i] >>> width);
    at += Math.floor(skip / 8); used = skip % 8;
    assert(at < stop, 'Rice unary writer exceeds plan');
    output[at] |= 1 << used;
    if (++used === 8) { used = 0; at++; }
    let low = values[i] % divisor, remaining = width;
    while (remaining) {
      const take = Math.min(8 - used, remaining);
      output[at] |= (low & ((1 << take) - 1)) << used;
      low = Math.floor(low / (2 ** take)); used += take; remaining -= take;
      if (used === 8) { used = 0; at++; }
    }
  }
  if (used) at++;
  assert(at === stop && at - begin === plan.length, 'Rice writer plan differs');
  return at;
}
export function readRiceBody(bytes, cursor, count, target, offset, stride) {
  assert(cursor.at < cursor.end, 'Truncated Rice parameter');
  const width = bytes[cursor.at++];
  assert(width <= 31, 'Invalid Rice parameter');
  const divisor = 2 ** width, remainderMask = divisor - 1;
  const maximumQuotient = Math.floor(0xffffffff / divisor);
  let at = cursor.at, used = 0;
  for (let i = 0; i < count; i++) {
    let quotient = 0;
    for (;;) {
      assert(at < cursor.end, 'Truncated Rice unary quotient');
      const tail = bytes[at] >>> used;
      if (!tail) {
        quotient += 8 - used; used = 0; at++;
        assert(quotient <= maximumQuotient, 'Rice quotient exceeds uint32');
        continue;
      }
      const zeros = 31 - Math.clz32(tail & -tail);
      quotient += zeros; used += zeros + 1;
      if (used === 8) { used = 0; at++; }
      break;
    }
    assert(quotient <= maximumQuotient, 'Rice quotient exceeds uint32');
    let low = 0;
    if (width) {
      const bits = used + width;
      assert(at + ((bits + 7) >>> 3) <= cursor.end, 'Truncated Rice remainder');
      low = bytes[at] >>> used;
      if (bits > 8) low |= bytes[at + 1] << (8 - used);
      if (bits > 16) low |= bytes[at + 2] << (16 - used);
      if (bits > 24) low |= bytes[at + 3] << (24 - used);
      if (bits > 32) low |= bytes[at + 4] << (32 - used);
      // Width is at most 31: the mask removes subsequent codewords and sign bits.
      low &= remainderMask;
      at += bits >>> 3; used = bits & 7;
    }
    const value = quotient * divisor + low;
    assert(value <= 0xffffffff, 'Rice value exceeds uint32');
    target[offset + i * stride] = value;
  }
  if (used) { assert((bytes[at] >>> used) === 0, 'Nonzero Rice padding'); at++; }
  cursor.at = at;
}
