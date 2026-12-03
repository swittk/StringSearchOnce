// Endpoint-bounded binary interpolative coding for at most 256 ordered uint32s.
// Tag 36 belongs only to the document column; ordinary integer groups stay 0..35.
export const INTERPOLATIVE_TAG = 36;
const MAX = 0xffffffff;
const assert = (ok, message) => { if (!ok) throw new Error(message); };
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
