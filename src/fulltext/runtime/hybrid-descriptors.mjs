import { putUint, readUint, encodeIntegers, readIntegers } from './hybrid-codec.mjs';
export const HYBRID_FORMAT = 'private-hybrid-fts-postings-5';
export const HYBRID_GROUP_ROWS = 128, HYBRID_HEADER_BYTES = 48;
export const HYBRID_FRAME_HEADER = 16, HYBRID_RECORD_BYTES = 48;
// In-memory only. Singletons have last === first, so the second word
// stores the two field counts instead. Neither representation rounds scores.
export const SHORT_FRAME_TAG = 0x31534843, SHORT_RECORD_BYTES = 28;
const assert = (ok, message) => { if (!ok) throw new Error(message); };
// Both words are unsigned. The power-of-two shift and sum are exact for
// every admissible offset; reject wider values before using them as numbers.
export function hybridAnchor(bytes, at) {
  const value = bytes.readUInt32LE(at + 4) * 0x100000000 + bytes.readUInt32LE(at);
  assert(Number.isSafeInteger(value) && value >= 0, 'Invalid hybrid anchor');
  return value;
}
function endColumn(bytes, column, at) {
  assert(at <= bytes.length && at <= 8192, 'Hybrid descriptor page overflow');
  bytes.writeUInt16LE(at, 32 + column * 2);
}

/** Format5 retains the current literal group (tag3) and adds an integer-ID
 * score column (tag4). The six other columns, block boundaries and score bits
 * are unchanged. A local ID representation must be strictly shorter. */
export function encodeHybridGroup(records, firstOrdinal, headAt, positionAt, output, scoreIds, inventory) {
  assert(records.length > 0 && records.length <= HYBRID_GROUP_ROWS, 'Invalid hybrid descriptor count');
  assert(!scoreIds || scoreIds.length === records.length, 'Hybrid score ID count differs');
  const encodedScores = scoreIds ? encodeIntegers(scoreIds) : undefined;
  const dictionary = encodedScores && encodedScores.length < records.length * 8;
  output.fill(0, 0, HYBRID_HEADER_BYTES);
  output.writeUInt32LE(dictionary ? 4 : 3, 0); output.writeUInt32LE(records.length, 4);
  output.writeBigUInt64LE(BigInt(firstOrdinal), 8);
  output.writeBigUInt64LE(BigInt(headAt), 16); output.writeBigUInt64LE(BigInt(positionAt), 24);
  let at = HYBRID_HEADER_BYTES;
  for (const row of records) at = putUint(output, at, row.first);
  endColumn(output, 0, at);
  for (const row of records) at = putUint(output, at, row.last - row.first);
  endColumn(output, 1, at);
  for (const row of records) at = putUint(output, at, row.headBytes);
  endColumn(output, 2, at);
  for (const row of records) at = putUint(output, at, row.positionBytes);
  endColumn(output, 3, at);
  for (const row of records) if (!row.headBytes) at = putUint(output, at, row.title);
  endColumn(output, 4, at);
  for (const row of records) if (!row.headBytes) at = putUint(output, at, row.body);
  endColumn(output, 5, at);
  if (dictionary) { encodedScores.copy(output, at); at += encodedScores.length; }
  else for (const row of records) { row.scoreBits.copy(output, at, 0, 8); at += 8; }
  endColumn(output, 6, at);
  if (inventory) {
    inventory.groups++; inventory.literalBytes += records.length * 8;
    inventory.encodedIdBytes += encodedScores?.length ?? 0;
    inventory.chosenBytes += dictionary ? encodedScores.length : records.length * 8;
    inventory.idGroups += Number(Boolean(dictionary)); inventory.literalGroups += Number(!dictionary);
  }
  return output.subarray(0, at);
}

/** Consume all borrowed decoded bytes synchronously. Fields and IDs are owned;
 * callers keep the frame private until every literal score has been copied. */
export function decodeHybridGroup(bytes, group, blocks, sizes, scoreEntries = 0, compact = false) {
  assert(bytes.length >= HYBRID_HEADER_BYTES && bytes.length <= 8192 &&
    (bytes.readUInt32LE(0) === 3 || bytes.readUInt32LE(0) === 4) &&
    bytes.readUInt16LE(46) === 0, 'Invalid hybrid descriptor header');
  const dictionary = bytes.readUInt32LE(0) === 4;
  const count = bytes.readUInt32LE(4), firstOrdinal = hybridAnchor(bytes, 8);
  assert(firstOrdinal === group * HYBRID_GROUP_ROWS && count > 0 &&
    count === Math.min(HYBRID_GROUP_ROWS, blocks - firstOrdinal), 'Hybrid descriptor ordinal/count differs');
  const columns = [];
  let previous = HYBRID_HEADER_BYTES;
  for (let i = 0; i < 7; i++) {
    const end = bytes.readUInt16LE(32 + i * 2);
    assert(end >= previous && end <= bytes.length, 'Invalid hybrid descriptor column');
    columns.push({ at: previous, end }); previous = end;
  }
  const scoreBytes = columns[6].end - columns[6].at;
  assert(previous === bytes.length && (dictionary ? scoreBytes < count * 8 : scoreBytes === count * 8),
    'Hybrid score extent differs');
  let ids;
  if (dictionary) {
    assert(Number.isInteger(scoreEntries) && scoreEntries > 0 && scoreEntries <= 0xffffffff,
      'Missing hybrid score dictionary');
    ids = new Uint32Array(count); readIntegers(bytes, columns[6], count, ids);
    for (let row = 0; row < count; row++) assert(ids[row] < scoreEntries, 'Hybrid score dictionary ID outside table');
  }
  let headAt = hybridAnchor(bytes, 16), positionAt = hybridAnchor(bytes, 24);
  const stride = compact ? SHORT_RECORD_BYTES : HYBRID_RECORD_BYTES;
  const frame = Buffer.allocUnsafeSlow(HYBRID_FRAME_HEADER + count * stride);
  bytes.copy(frame, 0, 0, HYBRID_FRAME_HEADER); frame.writeUInt32LE(compact ? SHORT_FRAME_TAG : 3, 0);
  for (let row = 0; row < count; row++) {
    const at = HYBRID_FRAME_HEADER + row * stride;
    const first = readUint(bytes, columns[0]), span = readUint(bytes, columns[1]);
    const headBytes = readUint(bytes, columns[2]), positionBytes = readUint(bytes, columns[3]);
    const title = headBytes ? 0 : readUint(bytes, columns[4]);
    const body = headBytes ? 0 : readUint(bytes, columns[5]), last = first + span;
    assert(last <= 0xffffffff && (headBytes ? span > 0 : span === 0 && (title || body)),
      'Invalid hybrid descriptor endpoint');
    frame.writeUInt32LE(first, at);
    if (compact) {
      // A wide value restarts this bounded group exactly once. No partially
      // resolved frame has escaped; all columns are still immutable.
      if (headAt > 0xffffffff || positionAt > 0xffffffff || headBytes > 65535 ||
          positionBytes > 65535 || title > 65535 || body > 65535)
        return decodeHybridGroup(bytes, group, blocks, sizes, scoreEntries, false);
      if (headBytes) frame.writeUInt32LE(last, at + 4);
      else { frame.writeUInt16LE(title, at + 4); frame.writeUInt16LE(body, at + 6); }
      frame.writeUInt32LE(headAt, at + 8); frame.writeUInt32LE(positionAt, at + 12);
      frame.writeUInt16LE(headBytes, at + 16); frame.writeUInt16LE(positionBytes, at + 18);
    } else {
      frame.writeUInt32LE(last, at + 4);
      frame.writeDoubleLE(headAt, at + 8); frame.writeUInt32LE(headBytes, at + 16);
      frame.writeUInt32LE(positionBytes, at + 20); frame.writeDoubleLE(positionAt, at + 24);
      frame.writeUInt32LE(title, at + 40); frame.writeUInt32LE(body, at + 44);
    }
    if (!dictionary) {
      bytes.copy(frame, at + (compact ? 20 : 32), columns[6].at, columns[6].at + 8);
      columns[6].at += 8;
    }
    headAt += headBytes; positionAt += positionBytes;
  }
  for (const column of columns) assert(column.at === column.end, 'Trailing hybrid descriptor column');
  assert(Number.isSafeInteger(headAt) && Number.isSafeInteger(positionAt) &&
    headAt <= sizes['postings.heads'] && positionAt <= sizes['postings.positions'],
    'Hybrid posting extent differs');
  return { frame, ids };
}

/** Offline roundtrip uses the bounded build owner synchronously. Runtime uses
 * decodeHybridGroup followed by paged resolution, never this build table. */
export function materializeHybridGroup(bytes, group, blocks, sizes, dictionary) {
  const view = decodeHybridGroup(bytes, group, blocks, sizes, dictionary?.enabled ? dictionary.entries : 0);
  if (view.ids) {
    for (let row = 0; row < view.ids.length; row++)
      dictionary.copyScore(view.ids[row], view.frame, HYBRID_FRAME_HEADER + row * HYBRID_RECORD_BYTES + 32);
  }
  return view.frame;
}
