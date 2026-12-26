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

// Private patched frame-of-reference group. One tag, one width byte, one
// exception-count byte, packed low bits, then (index-gap, high-part) ULEB pairs.
// No escape value and no reserved data integer; all uint32 values remain exact.
export const PATCHED_TAG = 34;


/** Exact byte minimization over widths 0..31. Existing codecs win ties.
 * For a <=128-value group every exception index gap occupies one ULEB byte.
 * The bit-width suffix histogram gives high-part ULEB cost without 32 rescans.
 * This is an independent block-local variant, not a reproduction of OptPFD. */
export function planPatched(values, start, end, incumbentBytes) {
  const count = end - start;
  if (incumbentBytes <= 5 || count < 2) return undefined;
  const tails = new Uint16Array(33);
  for (let i = start; i < end; i++) tails[32 - Math.clz32(values[i])]++;
  let above = 0;
  for (let bit = 32; bit >= 0; bit--) {
    const at = tails[bit]; tails[bit] = above; above += at;
  }
  let best;
  for (let width = 0; width < 32; width++) {
    const exceptions = tails[width];
    if (!exceptions) continue;
    let highBytes = exceptions;
    for (let bit = width + 7; bit < 33; bit += 7) highBytes += tails[bit];
    const length = 3 + Math.ceil(count * width / 8) + exceptions + highBytes;
    if (length < incumbentBytes) {
      best = { width, exceptions, length }; incumbentBytes = length;
    }
  }
  return best;
}

export function writePatchedBody(output, at, values, start, end, plan, putUint) {
  const begin = at - 1, width = plan.width;
  output[at++] = width; output[at++] = plan.exceptions;
  const packedEnd = at + Math.ceil((end - start) * width / 8);
  output.fill(0, at, packedEnd);
  let used = 0;
  for (let i = start; i < end; i++) {
    let value = values[i], remaining = width;
    while (remaining) {
      const take = Math.min(8 - used, remaining);
      output[at] |= (value & ((1 << take) - 1)) << used;
      value = Math.floor(value / (2 ** take)); used += take; remaining -= take;
      if (used === 8) { used = 0; at++; }
    }
  }
  if (used) at++;
  assert(at === packedEnd, 'Patched low-bit writer extent differs');
  let previous = -1, exceptions = 0;
  const divisor = 2 ** width;
  for (let i = start; i < end; i++) {
    const high = Math.floor(values[i] / divisor);
    if (!high) continue;
    const index = i - start;
    at = putUint(output, at, index - previous - 1);
    at = putUint(output, at, high);
    previous = index; exceptions++;
  }
  assert(exceptions === plan.exceptions && at - begin === plan.length,
    'Patched exception writer extent differs');
  return at;
}

export function readPatchedBody(bytes, cursor, count, target, offset, stride, readUint) {
  assert(cursor.at + 2 <= cursor.end, 'Truncated patched header');
  const width = bytes[cursor.at++], exceptions = bytes[cursor.at++];
  assert(width <= 31 && exceptions > 0 && exceptions <= count, 'Invalid patched header');
  const length = Math.ceil(count * width / 8), end = cursor.at + length;
  assert(end <= cursor.end, 'Truncated patched low bits');
  let at = cursor.at, used = 0;
  for (let i = 0; i < count; i++) {
    let value = 0, shift = 0, remaining = width;
    while (remaining) {
      const take = Math.min(8 - used, remaining);
      value += ((bytes[at] >>> used) & ((1 << take) - 1)) * (2 ** shift);
      used += take; remaining -= take; shift += take;
      if (used === 8) { used = 0; at++; }
    }
    target[offset + i * stride] = value;
  }
  if (used) assert((bytes[at] >>> used) === 0, 'Nonzero patched padding');
  cursor.at = end;
  let previous = -1;
  const multiplier = 2 ** width;
  for (let i = 0; i < exceptions; i++) {
    const index = previous + 1 + readUint(bytes, cursor);
    assert(index < count, 'Patched exception index outside group');
    const high = readUint(bytes, cursor);
    assert(high > 0, 'Zero patched exception high part');
    const targetAt = offset + index * stride, value = target[targetAt] + high * multiplier;
    assert(value <= 0xffffffff, 'Patched exception exceeds uint32');
    target[targetAt] = value; previous = index;
  }
}

// Endpoint-bounded binary interpolative coding for at most 256 ordered uint32s.
// Tag 36 belongs only to the document column; ordinary integer groups stay 0..35.
export const INTERPOLATIVE_TAG = 36;
const MAX = 0xffffffff;

const uint32 = value => Number.isInteger(value) && value >= 0 && value <= MAX;
function bounds(count, first, last) {
  assert(Number.isInteger(count) && count >= 2 && count <= 256 &&
    uint32(first) && uint32(last) && last - first >= count - 1,
  'Invalid interpolative endpoints');
}
function measure(values, start, count, low, high) {
  if (!count || high - low + 1 === count) return 0;
  const middle = Math.floor(count / 2), value = values[start + middle];
  const range = high - low - count + 1;
  const width = 32 - Math.clz32(range);
  if (count === 1) return width;
  return width +
    measure(values, start, middle, low, value - 1) +
    measure(values, start + middle + 1, count - middle - 1, value + 1, high);
}

/** Exact wire bytes include the tag and zero padding. The old encoding wins ties. */
export function planInterpolative(values, ceiling = Infinity) {
  const count = values.length, first = values[0], last = values[count - 1];
  bounds(count, first, last);
  for (let i = 1; i < count; i++)
    assert(uint32(values[i]) && values[i] > values[i - 1], 'Interpolative documents must increase');
  const bits = measure(values, 1, count - 2, first + 1, last - 1);
  const length = 1 + Math.ceil(bits / 8);
  return length < ceiling ? { bits, length } : undefined;
}

function writeTree(output, limit, values, start, count, low, high, bitAt) {
  if (!count || high - low + 1 === count) return bitAt;
  const middle = Math.floor(count / 2), point = values[start + middle];
  const range = high - low - count + 1, width = 32 - Math.clz32(range);
  let value = point - low - middle, remaining = width;
  assert(value >= 0 && value <= range && bitAt + width <= limit,
    'Invalid interpolative writer extent');
  while (remaining) {
    const at = Math.floor(bitAt / 8), used = bitAt % 8;
    const take = Math.min(8 - used, remaining), mask = (1 << take) - 1;
    output[at] |= (value & mask) << used;
    value = Math.floor(value / (2 ** take)); bitAt += take; remaining -= take;
  }
  if (count === 1) return bitAt;
  bitAt = writeTree(output, limit, values, start, middle, low, point - 1, bitAt);
  return writeTree(output, limit, values, start + middle + 1, count - middle - 1,
    point + 1, high, bitAt);
}

/** The caller writes tag 36; this writes only its bounded, byte-aligned body. */
export function writeInterpolativeBody(output, at, values, plan) {
  const end = at + plan.length - 1, count = values.length;
  bounds(count, values[0], values[count - 1]);
  assert(Number.isInteger(at) && at >= 0 && Number.isInteger(plan.bits) && plan.bits >= 0 &&
    plan.length === 1 + Math.ceil(plan.bits / 8) && end <= output.length,
  'Invalid interpolative writer extent');
  output.fill(0, at, end);
  const bitAt = writeTree(output, end * 8, values, 1, count - 2,
    values[0] + 1, values[count - 1] - 1, at * 8);
  assert(bitAt - at * 8 === plan.bits && Math.ceil(bitAt / 8) === end,
    'Interpolative writer plan differs');
  return end;
}

function readTree(bytes, limit, target, start, stride, count, low, high, bitAt) {
  if (!count) return bitAt;
  const range = high - low - count + 1;
  assert(range >= 0, 'Impossible interpolative range');
  if (!range) {
    for (let i = 0; i < count; i++) target[start + i * stride] = low + i;
    return bitAt;
  }
  const middle = Math.floor(count / 2), width = 32 - Math.clz32(range);
  assert(bitAt + width <= limit, 'Truncated interpolative column');
  let value = 0, remaining = width, shift = 0;
  while (remaining) {
    const at = Math.floor(bitAt / 8), used = bitAt % 8;
    const take = Math.min(8 - used, remaining), mask = (1 << take) - 1;
    value += ((bytes[at] >>> used) & mask) * (2 ** shift);
    remaining -= take; bitAt += take; shift += take;
  }
  assert(value <= range, 'Interpolative value exceeds range');
  const point = low + middle + value;
  target[start + middle * stride] = point;
  if (count === 1) return bitAt;
  bitAt = readTree(bytes, limit, target, start, stride, middle, low, point - 1, bitAt);
  return readTree(bytes, limit, target, start + (middle + 1) * stride, stride,
    count - middle - 1, point + 1, high, bitAt);
}

/** Decode directly into existing query-owned storage. Recursion depth is at most eight. */
export function readInterpolativeBody(bytes, cursor, count, first, last, target, offset = 0, stride = 1) {
  bounds(count, first, last);
  assert(Number.isInteger(cursor.at) && Number.isInteger(cursor.end) && cursor.at >= 0 &&
    cursor.at <= cursor.end && cursor.end <= bytes.length, 'Invalid interpolative cursor');
  assert(target instanceof Uint32Array && Number.isInteger(offset) && offset >= 0 &&
    Number.isInteger(stride) && stride > 0 && offset + (count - 1) * stride < target.length,
  'Invalid interpolative target');
  target[offset] = first; target[offset + (count - 1) * stride] = last;
  const bitAt = readTree(bytes, cursor.end * 8, target, offset + stride, stride,
    count - 2, first + 1, last - 1, cursor.at * 8);
  if (bitAt % 8) assert((bytes[Math.floor(bitAt / 8)] >>> (bitAt % 8)) === 0,
    'Nonzero interpolative padding');
  cursor.at = Math.ceil(bitAt / 8);
}
