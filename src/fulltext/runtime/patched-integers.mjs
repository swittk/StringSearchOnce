// Private patched frame-of-reference group. One tag, one width byte, one
// exception-count byte, packed low bits, then (index-gap, high-part) ULEB pairs.
// No escape value and no reserved data integer; all uint32 values remain exact.
export const PATCHED_TAG = 34;
const assert = (ok, message) => { if (!ok) throw new Error(message); };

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
