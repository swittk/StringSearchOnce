// Private compact descriptor format; no selected reader or public API changes.
export const PAGE_BYTES = 8192, HEADER_BYTES = 32, LEAF_ROWS = 170, BLOCK_ROWS = 256;
const assert = (ok, message) => { if (!ok) throw new Error(message); };
function integer(value) {
  assert(Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0), 'Invalid integer anchor');
  return value;
}
function anchor(bytes, at) { return integer(Number(bytes.readBigUInt64LE(at))); }
function put(bytes, at, value) {
  assert(Number.isInteger(value) && value >= 0 && value <= 0xffffffff, 'Invalid u32');
  do {
    assert(at < bytes.length, 'Compact page overflow');
    const low = value & 127; value = Math.floor(value / 128);
    bytes[at++] = low | (value ? 128 : 0);
  } while (value);
  return at;
}
export function readVarint(bytes, cursor) {
  let value = 0;
  for (let word = 0; word < 5; word++) {
    assert(cursor.at < cursor.end, 'Truncated compact integer');
    const byte = bytes[cursor.at++];
    assert(word < 4 || byte <= 15, 'Compact integer exceeds u32');
    value = (value | ((byte & 127) << (word * 7))) >>> 0;
    if (!(byte & 128)) return value;
  }
  throw new Error('Unterminated compact integer');
}
function bounds(bytes, start, ends) {
  let previous = start;
  for (const end of ends) {
    assert(end >= previous && end <= bytes.length, 'Invalid compact column boundary');
    previous = end;
  }
}
function cursor(at, end) { return { at, end }; }
export function multi(bytes, row) { return Boolean(bytes[HEADER_BYTES + (row >>> 3)] & (1 << (row & 7))); }
export function sameScore(a, at, b, bt) {
  return a.readUInt32LE(at) === b.readUInt32LE(bt) && a.readUInt32LE(at + 4) === b.readUInt32LE(bt + 4);
}
export function encodeLeaf(source, output) {
  const count = source.readUInt32LE(4), bitmap = Math.ceil(count / 8);
  assert(source.readUInt32LE(0) === 0 && count > 0 && count <= LEAF_ROWS, 'Invalid source leaf');
  output.fill(0, 0, HEADER_BYTES + bitmap);
  output.writeUInt32LE(0, 0); output.writeUInt32LE(count, 4);
  output.writeBigUInt64LE(BigInt(integer(source.readDoubleLE(16))), 8);
  output.writeBigUInt64LE(BigInt(source.readUInt32LE(32)), 16);
  for (let row = 0; row < count; row++)
    if (source.readUInt32LE(16 + row * 48 + 20) > 1)
      output[HEADER_BYTES + (row >>> 3)] |= 1 << (row & 7);
  let at = HEADER_BYTES + bitmap;
  for (let row = 0; row < count; row++) at = put(output, at, source.readUInt32LE(16 + row * 48 + 8));
  output.writeUInt16LE(at, 24);
  for (let row = 0; row < count; row++) at = put(output, at, source.readUInt32LE(16 + row * 48 + 12));
  output.writeUInt16LE(at, 26);
  for (let row = 0; row < count; row++)
    if (multi(output, row)) at = put(output, at, source.readUInt32LE(16 + row * 48 + 20) - 1);
  output.writeUInt16LE(at, 28);
  for (let row = 0; row < count; row++) if (multi(output, row)) {
    assert(at + 8 <= output.length, 'Compact score column overflow');
    source.copy(output, at, 16 + row * 48 + 24, 16 + row * 48 + 32); at += 8;
  }
  output.writeUInt16LE(at, 30);
  assert(at <= PAGE_BYTES, 'Compact leaf exceeds page bound');
  return output.subarray(0, at);
}
export function encodeBlockGroup(source, firstOrdinal, output) {
  const count = source.length / 48;
  assert(Number.isInteger(count) && count > 0 && count <= BLOCK_ROWS, 'Invalid source block group');
  output.fill(0, 0, HEADER_BYTES);
  output.writeUInt32LE(2, 0); output.writeUInt32LE(count, 4);
  output.writeBigUInt64LE(BigInt(integer(firstOrdinal)), 8);
  output.writeBigUInt64LE(BigInt(integer(source.readDoubleLE(8))), 16);
  let at = HEADER_BYTES;
  const fields = [0, 4, 16, 36];
  for (let field = 0; field < fields.length; field++) {
    for (let row = 0; row < count; row++) at = put(output, at, source.readUInt32LE(row * 48 + fields[field]));
    output.writeUInt16LE(at, 24 + field * 2);
  }
  for (let row = 0; row < count; row++) {
    assert(at + 8 <= output.length, 'Compact score column overflow');
    source.copy(output, at, row * 48 + 40, row * 48 + 48); at += 8;
  }
  assert(at <= PAGE_BYTES, 'Compact block group exceeds page bound');
  return output.subarray(0, at);
}
export function leafView(bytes) {
  assert(bytes.length >= HEADER_BYTES && bytes.length <= PAGE_BYTES && bytes.readUInt32LE(0) === 0,
    'Invalid compact leaf');
  const count = bytes.readUInt32LE(4);
  assert(count > 0 && count <= LEAF_ROWS, 'Invalid compact leaf count');
  const start = HEADER_BYTES + Math.ceil(count / 8);
  const ends = [bytes.readUInt16LE(24), bytes.readUInt16LE(26), bytes.readUInt16LE(28), bytes.readUInt16LE(30)];
  bounds(bytes, start, ends);
  assert(ends[3] === bytes.length, 'Compact leaf has trailing bytes');
  if (count & 7) assert((bytes[start - 1] >>> (count & 7)) === 0, 'Nonzero unused bitmap bits');
  return { count, keyAt: anchor(bytes, 8), blockAt: anchor(bytes, 16),
    keys: cursor(start, ends[0]), dfs: cursor(ends[0], ends[1]),
    extras: cursor(ends[1], ends[2]), scoreAt: ends[2], scoreEnd: ends[3] };
}
export function blockView(bytes) {
  assert(bytes.length >= HEADER_BYTES && bytes.length <= PAGE_BYTES && bytes.readUInt32LE(0) === 2,
    'Invalid compact block group');
  const count = bytes.readUInt32LE(4);
  assert(count > 0 && count <= BLOCK_ROWS, 'Invalid compact block count');
  const ends = [bytes.readUInt16LE(24), bytes.readUInt16LE(26), bytes.readUInt16LE(28), bytes.readUInt16LE(30)];
  bounds(bytes, HEADER_BYTES, ends);
  assert(ends[3] + count * 8 === bytes.length, 'Compact block score length or tail mismatch');
  return { count, firstOrdinal: anchor(bytes, 8), postingAt: anchor(bytes, 16),
    first: cursor(HEADER_BYTES, ends[0]), last: cursor(ends[0], ends[1]),
    lengths: cursor(ends[1], ends[2]), rawLengths: cursor(ends[2], ends[3]), scoreAt: ends[3] };
}
export function consumed(...cursors) {
  for (const state of cursors) assert(state.at === state.end, 'Compact column was not completely consumed');
}
