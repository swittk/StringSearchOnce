import { INTERPOLATIVE_TAG, planInterpolative, writeInterpolativeBody, readInterpolativeBody } from './interpolative-documents.mjs';
import { RICE_TAG, planRice, writeRiceBody, readRiceBody } from './rice-integers.mjs';
import { PATCHED_TAG, planPatched, writePatchedBody, readPatchedBody } from './patched-integers.mjs';
// Versioned direct integer postings. Little-endian packed bits; no native codec.
export const INTEGER_BLOCK = 128, POSTING_ROWS = 256;
const assert = (ok, message) => { if (!ok) throw new Error(message); };
export function uintBytes(value) {
  let count = 1;
  while (value >= 128) { value = Math.floor(value / 128); count++; }
  return count;
}
export function putUint(bytes, at, value) {
  do {
    const low = value & 127; value = Math.floor(value / 128);
    bytes[at++] = low | (value ? 128 : 0);
  } while (value);
  return at;
}
export function readUint(bytes, cursor) {
  let value = 0, scale = 1;
  for (let word = 0; word < 5; word++) {
    assert(cursor.at < cursor.end, 'Truncated hybrid integer');
    const byte = bytes[cursor.at++];
    assert(word < 4 || byte <= 15, 'Hybrid integer exceeds uint32');
    value += (byte & 127) * scale;
    if (!(byte & 128)) {
      assert(!word || byte !== 0, 'Noncanonical hybrid integer');
      return value;
    }
    scale *= 128;
  }
  throw new Error('Unterminated hybrid integer');
}

/** Each implicit 128-value group chooses its exact smallest representation.
 * Ties prefer constant, then packed, then ULEB. Tags: 0 constant, 1 ULEB,
 * 2..33 packed widths 1..32, 34 patched low bits plus exceptions, 35 Rice.
 * Counts come from the enclosing structure; each added codec must be strictly smaller. */
export function encodeIntegers(values) {
  const plans = [];
  let bytes = 0;
  for (let start = 0; start < values.length; start += INTEGER_BLOCK) {
    const end = Math.min(values.length, start + INTEGER_BLOCK), first = values[start];
    let same = true, maximum = 0, variable = 1;
    for (let i = start; i < end; i++) {
      const value = values[i];
      assert(Number.isInteger(value) && value >= 0 && value <= 0xffffffff, 'Invalid hybrid uint32');
      if (value !== first) same = false;
      maximum = Math.max(maximum, value); variable += uintBytes(value);
    }
    const width = 32 - Math.clz32(maximum);
    const packed = width ? 1 + Math.ceil((end - start) * width / 8) : Infinity;
    const constant = same ? 1 + uintBytes(first) : Infinity;
    let tag, length;
    if (constant <= packed && constant <= variable) { tag = 0; length = constant; }
    else if (packed <= variable) { tag = width + 1; length = packed; }
    else { tag = 1; length = variable; }
    const patch = planPatched(values, start, end, length);
    if (patch) { tag = PATCHED_TAG; length = patch.length; }
    const rice = planRice(values, start, end, length);
    if (rice) { tag = RICE_TAG; length = rice.length; }
    plans.push({ start, end, tag, length, patch, rice }); bytes += length;
  }
  const output = Buffer.allocUnsafeSlow(bytes);
  let at = 0;
  for (const plan of plans) {
    output[at++] = plan.tag;
    if (plan.tag === RICE_TAG) {
      at = writeRiceBody(output, at, values, plan.start, plan.end, plan.rice); continue;
    }
    if (plan.tag === PATCHED_TAG) {
      at = writePatchedBody(output, at, values, plan.start, plan.end, plan.patch, putUint); continue;
    }
    if (!plan.tag) { at = putUint(output, at, values[plan.start]); continue; }
    if (plan.tag === 1) {
      for (let i = plan.start; i < plan.end; i++) at = putUint(output, at, values[i]);
      continue;
    }
    const width = plan.tag - 1, end = at + plan.length - 1;
    output.fill(0, at, end);
    let used = 0;
    for (let i = plan.start; i < plan.end; i++) {
      let value = values[i], remaining = width;
      while (remaining) {
        const take = Math.min(8 - used, remaining), mask = (1 << take) - 1;
        output[at] |= (value & mask) << used;
        value = Math.floor(value / (2 ** take)); remaining -= take; used += take;
        if (used === 8) { used = 0; at++; }
      }
    }
    if (used) at++;
    assert(at === end, 'Hybrid packed writer extent differs');
  }
  assert(at === output.length, 'Hybrid integer writer extent differs');
  return output;
}

export function readIntegers(bytes, cursor, count, target, offset = 0, stride = 1) {
  for (let start = 0; start < count; start += INTEGER_BLOCK) {
    const n = Math.min(INTEGER_BLOCK, count - start);
    assert(cursor.at < cursor.end, 'Truncated hybrid column tag');
    const tag = bytes[cursor.at++];
    assert(tag <= RICE_TAG, 'Unknown hybrid column tag');
    if (tag === RICE_TAG) {
      readRiceBody(bytes, cursor, n, target, offset + start * stride, stride); continue;
    }
    if (tag === PATCHED_TAG) {
      readPatchedBody(bytes, cursor, n, target, offset + start * stride, stride, readUint); continue;
    }
    if (!tag) {
      const value = readUint(bytes, cursor);
      for (let i = 0; i < n; i++) target[offset + (start + i) * stride] = value;
      continue;
    }
    if (tag === 1) {
      for (let i = 0; i < n; i++) target[offset + (start + i) * stride] = readUint(bytes, cursor);
      continue;
    }
    const width = tag - 1, length = Math.ceil(n * width / 8), end = cursor.at + length;
    assert(end <= cursor.end, 'Truncated hybrid packed column');
    let at = cursor.at, used = 0;
    for (let i = 0; i < n; i++) {
      let value = 0, shift = 0, remaining = width;
      while (remaining) {
        const take = Math.min(8 - used, remaining), mask = (1 << take) - 1;
        value += ((bytes[at] >>> used) & mask) * (2 ** shift);
        remaining -= take; shift += take; used += take;
        if (used === 8) { used = 0; at++; }
      }
      target[offset + (start + i) * stride] = value;
    }
    if (used) assert((bytes[at] >>> used) === 0, 'Nonzero hybrid packed padding');
    cursor.at = end;
  }
}

function headArrays(scratch, count) {
  if (count === POSTING_ROWS && !scratch.docs) scratch.completed?.take(scratch);
  if (scratch.fullHead?.points || scratch.fullHead?.offsets) scratch.fullHead = undefined;
  if (!scratch.docs || scratch.docs.length < count || !scratch.counts || scratch.counts.length < count * 2) {
    // One private allocation, disjoint columns. Preserve the logical charge
    // and keep every short tail bounded to its actual row count.
    const storage = new ArrayBuffer(count * 12);
    scratch.headColumns = count === POSTING_ROWS ? new Uint32Array(storage) : undefined;
    scratch.counts = new Uint32Array(storage, 0, count * 2);
    scratch.docs = new Uint32Array(storage, count * 8, count);
  }
  // Full blocks already own arrays of the right extent. Only a shorter
  // block needs views to hide the unused tail of a previous allocation.
  return {
    docs: scratch.docs.length === count ? scratch.docs : scratch.docs.subarray(0, count),
    counts: scratch.counts.length === 2 * count ? scratch.counts : scratch.counts.subarray(0, 2 * count),
  };
}
export function chargeHybridScratch(scratch) {
  scratch.charge = scratch.docs.byteLength + scratch.counts.byteLength +
    (scratch.offsets?.byteLength ?? 0) + (scratch.points?.byteLength ?? 0) + 256 +
    (scratch.positionWorkspace?.byteLength ?? 0) + (scratch.positionBookkeepingBytes ?? 0);
}

/** Singleton heads live in their bound descriptor, so this encodes 2..256 rows. */
export function encodeHead(block, costs, choices) {
  const count = block.docs.length;
  assert(count >= 2 && count <= POSTING_ROWS && block.counts.length === count * 2, 'Invalid hybrid head rows');
  const gaps = new Uint32Array(count - 1), title = new Uint32Array(count), body = new Uint32Array(count);
  for (let row = 0; row < count; row++) {
    if (row) {
      assert(block.docs[row] > block.docs[row - 1], 'Hybrid documents must increase');
      gaps[row - 1] = block.docs[row] - block.docs[row - 1] - 1;
    }
    title[row] = block.counts[row * 2]; body[row] = block.counts[row * 2 + 1];
    assert(title[row] || body[row], 'Empty hybrid posting');
  }
  const size = Buffer.allocUnsafeSlow(uintBytes(count)); putUint(size, 0, count);
  const legacyDocs = encodeIntegers(gaps), titleColumn = encodeIntegers(title), bodyColumn = encodeIntegers(body);
  const plan = planInterpolative(block.docs, legacyDocs.length);
  let docColumn = legacyDocs;
  if (plan) {
    docColumn = Buffer.allocUnsafeSlow(plan.length); docColumn[0] = INTERPOLATIVE_TAG;
    writeInterpolativeBody(docColumn, 1, block.docs, plan);
  }
  if (choices) {
    choices.blocks++; choices.legacyBytes += legacyDocs.length; choices.chosenBytes += docColumn.length;
    if (plan) { choices.interpolativeBlocks++; choices.interpolativeBits += plan.bits; }
  }
  if (costs) {
    costs.rowCounts += size.length; costs.documentGaps += docColumn.length;
    costs.titleCounts += titleColumn.length; costs.bodyCounts += bodyColumn.length;
  }
  return Buffer.concat([size, docColumn, titleColumn, bodyColumn]);
}
export function decodeHead(bytes, first, last, scratch = {}, at = 0, end = bytes.length, decoder) {
  assert(Number.isInteger(at) && Number.isInteger(end) && at >= 0 && at < end && end <= bytes.length,
    'Invalid hybrid head extent');
  // Canonical ULEB for 256. The accelerator validates the count and the
  // complete body. A decline still goes through the ordinary checked decoder.
  let block;
  if (decoder && end - at >= 2 && bytes[at] === 0x80 && bytes[at + 1] === 2 && last - first >= 255) {
    block = scratch.fullHead;
    // Position readers attach views to a head. Never carry these into the
    // next block, even if the next block has exactly the same dimensions.
    if (!block || block.points || block.offsets) block = scratch.fullHead = headArrays(scratch, POSTING_ROWS);
    if (decoder.decode(bytes, at, end, first, last, block, scratch.headColumns)) {
      chargeHybridScratch(scratch);
      return block;
    }
  }
  const cursor = { at, end }, count = readUint(bytes, cursor);
  assert(count >= 2 && count <= POSTING_ROWS && last - first >= count - 1, 'Invalid hybrid head count');
  block ??= headArrays(scratch, count);
  block.docs[0] = first;
  assert(cursor.at < end, 'Truncated hybrid head');
  if (bytes[cursor.at] === INTERPOLATIVE_TAG) {
    cursor.at++;
    readInterpolativeBody(bytes, cursor, count, first, last, block.docs);
  } else {
    readIntegers(bytes, cursor, count - 1, block.docs, 1);
    let previous = first;
    for (let row = 1; row < count; row++) {
      previous += block.docs[row] + 1;
      assert(previous <= 0xffffffff, 'Hybrid document exceeds uint32');
      block.docs[row] = previous;
    }
    assert(previous === last, 'Hybrid head endpoint differs');
  }
  readIntegers(bytes, cursor, count, block.counts, 0, 2);
  readIntegers(bytes, cursor, count, block.counts, 1, 2);
  for (let row = 0; row < count; row++)
    assert(block.counts[row * 2] || block.counts[row * 2 + 1], 'Empty hybrid posting');
  assert(cursor.at === cursor.end, 'Trailing hybrid head bytes');
  chargeHybridScratch(scratch); return block;
}
export function decodeSingleton(meta, scratch = {}) {
  assert(meta.first === meta.last && (meta.title || meta.body), 'Invalid hybrid singleton');
  const block = headArrays(scratch, 1);
  block.docs[0] = meta.first; block.counts[0] = meta.title; block.counts[1] = meta.body;
  chargeHybridScratch(scratch); return block;
}

export function encodePositions(block) {
  assert(block.offsets.length === block.counts.length + 1 &&
    block.offsets[block.counts.length] === block.points.length, 'Hybrid position extent differs');
  const gaps = new Uint32Array(block.points.length);
  for (let field = 0; field < block.counts.length; field++) {
    const start = block.offsets[field], end = block.offsets[field + 1];
    assert(end - start === block.counts[field], 'Hybrid position frequency differs');
    let previous = 0;
    for (let i = start; i < end; i++) {
      const point = block.points[i];
      assert(i === start || point > previous, 'Hybrid positions must increase');
      gaps[i] = point - previous; previous = point;
    }
  }
  return encodeIntegers(gaps);
}
export function decodePositions(bytes, block, scratch) {
  let count = 0;
  for (let i = 0; i < block.counts.length; i++) count += block.counts[i];
  assert(Number.isSafeInteger(count) && count <= bytes.length * INTEGER_BLOCK, 'Invalid hybrid position count');
  if (!scratch.offsets || scratch.offsets.length < block.counts.length + 1)
    scratch.offsets = new Uint32Array(block.counts.length + 1);
  if (!scratch.points || scratch.points.length < count) {
    let capacity = Math.max(16, scratch.points?.length ?? 0);
    while (capacity < count) capacity *= 2;
    scratch.points = new Uint32Array(capacity);
  }
  const points = scratch.points.subarray(0, count), offsets = scratch.offsets.subarray(0, block.counts.length + 1);
  const cursor = { at: 0, end: bytes.length };
  readIntegers(bytes, cursor, count, points);
  assert(cursor.at === cursor.end, 'Trailing hybrid position bytes');
  let at = 0;
  for (let field = 0; field < block.counts.length; field++) {
    offsets[field] = at;
    let previous = 0;
    for (let i = 0; i < block.counts[field]; i++, at++) {
      const gap = points[at];
      assert(!i || gap > 0, 'Duplicate hybrid position');
      previous += gap;
      assert(previous <= 0xffffffff, 'Hybrid position exceeds uint32');
      points[at] = previous;
    }
  }
  offsets[block.counts.length] = at;
  block.points = points; block.offsets = offsets; chargeHybridScratch(scratch);
  return block;
}
