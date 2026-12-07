import { HYBRID_FRAME_HEADER, HYBRID_RECORD_BYTES } from './hybrid-descriptors.mjs';

export const SCORE_FILE = 'scores.bin', SCORE_HEADER_BYTES = 64, SCORE_ENTRY_BYTES = 8;
export const SCORE_FORMAT = 'literal-score-dictionary-1';
export const SCORE_ORDER = 'frequency-descending-unsigned-high-low';
export const EMPTY_SCORE_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const MAGIC = 'SSOSCR05', PAGE_BYTES = 8192, RESOLVED = 0xffffffff;
const assert = (ok, message) => { if (!ok) throw new Error(message); };
function add(stats, key, value = 1) { if (stats) stats[key] = (stats[key] ?? 0) + value; }

/** Header and entries are eight-byte aligned; no entry spans an 8 KiB page.
 * Values are literal little-endian uint32 pairs, never converted to Number. */
export function encodeScoreHeader(entries, rows, valuesSha256) {
  assert(Number.isInteger(entries) && entries > 0 && entries <= 0xffffffff &&
    Number.isSafeInteger(rows) && rows >= entries, 'Invalid score dictionary dimensions');
  const bytes = Buffer.alloc(SCORE_HEADER_BYTES);
  bytes.write(MAGIC, 0, 'ascii'); bytes.writeUInt32LE(entries, 8);
  bytes.writeUInt32LE(1, 12); bytes.writeBigUInt64LE(BigInt(rows), 16);
  bytes.writeUInt32LE(SCORE_ENTRY_BYTES, 24); bytes.writeUInt32LE(SCORE_HEADER_BYTES, 28);
  assert(typeof valuesSha256 === 'string' && /^[0-9a-f]{64}$/.test(valuesSha256), 'Invalid score dictionary digest');
  bytes.write(valuesSha256, 32, 32, 'hex');
  return bytes;
}

export function validateScoreManifest(scores, blocks, sizes) {
  assert(scores && scores.format === SCORE_FORMAT && scores.order === SCORE_ORDER &&
    scores.entryBytes === SCORE_ENTRY_BYTES && scores.rows === blocks &&
    Number.isInteger(scores.entries) && scores.entries >= 0 && scores.entries <= 0xffffffff &&
    scores.entries <= blocks && scores.file.bytes === sizes[SCORE_FILE],
  'Invalid score dictionary manifest');
  if (scores.mode === 'literal') {
    assert(scores.entries === 0 && scores.headerBytes === 0 && scores.file.bytes === 0 &&
      scores.valuesSha256 === EMPTY_SCORE_SHA256, 'Invalid literal score fallback');
    return false;
  }
  assert(scores.mode === 'global' && scores.entries > 0 && scores.headerBytes === SCORE_HEADER_BYTES &&
    scores.file.bytes === SCORE_HEADER_BYTES + scores.entries * SCORE_ENTRY_BYTES,
  'Invalid score dictionary extent');
  return true;
}

export function validateScoreHeader(bytes, scores) {
  assert(bytes.length === Math.min(PAGE_BYTES, scores.file.bytes) && bytes.length >= SCORE_HEADER_BYTES &&
    bytes.toString('latin1', 0, 8) === MAGIC && bytes.readUInt32LE(8) === scores.entries &&
    bytes.readUInt32LE(12) === 1 && bytes.readBigUInt64LE(16) === BigInt(scores.rows) &&
    bytes.readUInt32LE(24) === SCORE_ENTRY_BYTES && bytes.readUInt32LE(28) === SCORE_HEADER_BYTES &&
    bytes.toString('hex', 32, 64) === scores.valuesSha256, 'Invalid score dictionary header');
}

/** The frame and IDs are already owned, complete snapshots of the descriptor.
 * Each borrowed dictionary page is consumed synchronously before another await.
 * A page is requested at most once per frame; resolved IDs use the one value
 * outside the format's valid range (entry count is at most 0xffffffff). */
export async function resolveScoreFrame(owner, frame, ids, stats, epoch, cacheEpoch) {
  if (!ids) return frame;
  owner.dictionaryTransport.activeFrames++;
  owner.dictionaryTransport.peakActiveFrames = Math.max(owner.dictionaryTransport.peakActiveFrames,
    owner.dictionaryTransport.activeFrames);
  try {
  await owner.ensureScoreHeader(stats, epoch, cacheEpoch);
  const scores = owner.manifest.scores;
  for (let first = 0; first < ids.length; first++) {
    if (ids[first] === RESOLVED) continue;
    const pageNumber = Math.floor((SCORE_HEADER_BYTES + ids[first] * SCORE_ENTRY_BYTES) / PAGE_BYTES);
    const bytes = await owner.page(SCORE_FILE, pageNumber, stats, epoch, cacheEpoch);
    assert(bytes.length === Math.min(PAGE_BYTES, scores.file.bytes - pageNumber * PAGE_BYTES),
      'Incomplete score dictionary page');
    owner.dictionaryTransport.pageRequests++; add(stats, 'hybridScorePageRequests');
    for (let row = first; row < ids.length; row++) {
      const id = ids[row];
      if (id === RESOLVED) continue;
      const position = SCORE_HEADER_BYTES + id * SCORE_ENTRY_BYTES;
      if (Math.floor(position / PAGE_BYTES) !== pageNumber) continue;
      const within = position % PAGE_BYTES;
      assert(within + SCORE_ENTRY_BYTES <= bytes.length, 'Score dictionary entry crosses page extent');
      bytes.copy(frame, HYBRID_FRAME_HEADER + row * HYBRID_RECORD_BYTES + 32,
        within, within + SCORE_ENTRY_BYTES);
      ids[row] = RESOLVED;
      owner.dictionaryTransport.rowsResolved++; add(stats, 'hybridScoreRowsResolved');
    }
  }
  return frame;
  } finally { owner.dictionaryTransport.activeFrames--; }
}
