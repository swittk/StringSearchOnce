import { BOUNDED_POSITION_FORMAT } from './bounded-position-codec.mjs';
import { nodeInflate } from './node-inflate.mjs';
import { PAGE_BYTES } from './query-pages.mjs';

export const DOCUMENT_GROUP_FORMAT = 'hybrid-document-groups-v1';
export function isDocumentGroupFormat(format) {
  return format === DOCUMENT_GROUP_FORMAT || format === BOUNDED_POSITION_FORMAT;
}
export const DOCUMENT_GROUP_ROWS = 512;
export const DOCUMENT_GROUP_HEADER_BYTES = 64;
export const DOCUMENT_GROUP_SLOT_BYTES = 32;
export const DOCUMENT_FRAME_PREFIX_BYTES = 32;
export const MAXIMUM_DOCUMENT_FRAME_BYTES = PAGE_BYTES + DOCUMENT_FRAME_PREFIX_BYTES;
export const DOCUMENT_GROUP_FILES = [
  'document-groups.offsets', 'document-groups.pages',
  'identity-overflow.offsets', 'identity-overflow.pages',
];
const MAGIC = ['SSODGD01', 'SSODGP01', 'SSODOD01', 'SSODOP01'];
export const assert = (ok, message) => { if (!ok) throw new Error(message); };
export function safe(value, message) {
  assert(Number.isSafeInteger(value) && value >= 0, message); return value;
}
export function uint64(bytes, at) {
  return safe(Number(bytes.readBigUInt64LE(at)), 'Document group integer exceeds safe offset');
}
export function groupRows(manifest, number) {
  assert(Number.isSafeInteger(number) && number >= 0 && number < Math.ceil(manifest.documents / 512),
    'Document group outside generation');
  return Math.min(512, manifest.documents - number * 512);
}
export function groupLayout(records) {
  assert(records.length > 0 && records.length % 16 === 0 && records.length <= 8192,
    'Document records outside group bound');
  const count = records.length / 16;
  let width = 2, ids = 0;
  for (let row = 0; row < count; row++) {
    if (records.readUInt32LE(row * 16) > 65535) width = 4;
    ids += records.readUInt32LE(row * 16 + 4);
  }
  safe(ids, 'Document identity sum exceeds safe offset');
  const bytes = width * count + 2 * (count + 1) + ids;
  return { count, width, ids, inline: bytes <= 8192, bytes };
}
export function documentHeader(kind, manifest) {
  assert(Number.isInteger(kind) && kind >= 0 && kind < 4, 'Unknown document file kind');
  const bytes = Buffer.alloc(64);
  bytes.write(MAGIC[kind], 0, 'ascii');
  bytes.writeUInt32LE(1, 8);
  bytes.writeUInt32LE(kind === 0 ? 32 : kind === 2 ? 16 : 0, 12);
  bytes.writeBigUInt64LE(BigInt(manifest.documents), 16);
  bytes.writeBigUInt64LE(BigInt(manifest.identityBytes), 24);
  bytes.writeBigUInt64LE(BigInt(manifest.overflowBytes), 32);
  bytes.writeBigUInt64LE(BigInt(Math.ceil(manifest.documents / 512)), 40);
  bytes.writeUInt32LE(8192, 48); bytes.writeUInt32LE(512, 52);
  return bytes;
}
export function validateDocumentHeader(bytes, kind, manifest) {
  assert(bytes.length === 64 && bytes.toString('latin1', 0, 8) === MAGIC[kind] &&
    bytes.readUInt32LE(8) === 1 &&
    bytes.readUInt32LE(12) === (kind === 0 ? 32 : kind === 2 ? 16 : 0) &&
    uint64(bytes, 16) === manifest.documents && uint64(bytes, 24) === manifest.identityBytes &&
    uint64(bytes, 32) === manifest.overflowBytes &&
    uint64(bytes, 40) === Math.ceil(manifest.documents / 512) &&
    bytes.readUInt32LE(48) === 8192 && bytes.readUInt32LE(52) === 512 &&
    bytes.readBigUInt64LE(56) === 0n, 'Document group header differs');
}
export function validateDocumentManifest(manifest, sizes) {
  const m = manifest.documentGroups;
  assert(isDocumentGroupFormat(manifest.format) && m?.version === 1 &&
    m.groupRows === 512 && m.maximumWireBytes === 8192 && m.maximumFrameBytes === 8224,
  'Unexpected document group format');
  safe(m.documents, 'Document count exceeds safe integer');
  safe(m.documents * 16, 'Document byte extent exceeds safe offset');
  safe(m.identityBytes, 'Identity byte extent exceeds safe offset');
  safe(m.overflowBytes, 'Overflow byte extent exceeds safe offset');
  assert(m.overflowBytes <= m.identityBytes && manifest.documents === m.documents,
    'Document group counts differ');
  const pins = [m.directory, m.payload, m.overflowDirectory, m.overflowPayload];
  for (let i = 0; i < pins.length; i++) {
    const p = pins[i];
    assert(p && Number.isSafeInteger(p.bytes) && p.bytes >= 64 &&
      /^[a-f0-9]{64}$/.test(p.sha256) && sizes[DOCUMENT_GROUP_FILES[i]] === p.bytes,
    'Document group file size or digest differs');
  }
  assert(m.directory.bytes === 64 + Math.ceil(m.documents / 512) * 32 &&
    m.overflowDirectory.bytes === 64 + Math.ceil(m.overflowBytes / 8192) * 16,
  'Document group directory extent differs');
  for (const [name, bytes] of [['documents.bin', m.documents * 16], ['identities.bin', m.identityBytes]]) {
    const section = manifest.metadata.find(row => row.name === name);
    assert(section?.virtual === true && section.pageCount === 0 && section.storedBytes === 0 &&
      section.decodedBytes === bytes, 'Document virtual section differs');
  }
  return m;
}
export function readDocumentSlot(bytes, at, manifest, number) {
  const count = groupRows(manifest, number);
  assert(at >= 0 && at + 32 <= bytes.length, 'Truncated document group directory');
  const slot = {
    offset: uint64(bytes, at), stored: bytes.readUInt32LE(at + 8),
    raw: bytes.readUInt16LE(at + 12), codec: bytes[at + 14], mode: bytes[at + 15],
    firstIdentity: uint64(bytes, at + 16), overflow: uint64(bytes, at + 24), count,
  };
  assert(slot.offset >= 64 && slot.raw > 0 && slot.raw <= 8192 &&
    slot.stored > 0 && slot.offset + slot.stored <= manifest.payload.bytes &&
    (slot.codec === 0 && slot.stored === slot.raw || slot.codec === 1 && slot.stored < slot.raw) &&
    (slot.mode === 0 || slot.mode === 2 || slot.mode === 4) &&
    (slot.mode !== 0 || slot.raw === count * 16) &&
    slot.firstIdentity <= manifest.identityBytes && slot.overflow <= manifest.overflowBytes &&
    (!number ? slot.firstIdentity === 0 : true) &&
    (slot.mode === 0 || slot.overflow === 0), 'Invalid document group slot');
  return slot;
}
export function writeDocumentSlot(slot) {
  const out = Buffer.alloc(32);
  out.writeBigUInt64LE(BigInt(slot.offset), 0); out.writeUInt32LE(slot.stored, 8);
  out.writeUInt16LE(slot.raw, 12); out[14] = slot.codec; out[15] = slot.mode;
  out.writeBigUInt64LE(BigInt(slot.firstIdentity), 16);
  out.writeBigUInt64LE(BigInt(slot.overflow), 24);
  return out;
}
/** Exact independent-frame validation. This creates no reusable native owner. */
export function inflateDocumentPage(stored, codec, rawLength) {
  assert((codec === 0 || codec === 1) && stored.length > 0 && rawLength > 0 && rawLength <= 8192,
    'Document page outside wire limit');
  if (!codec) {
    assert(stored.length === rawLength, 'Raw document page extent differs');
    return stored;
  }
  const out = nodeInflate().inflateRawSync(stored, { info: true, maxOutputLength: rawLength,
    chunkSize: Math.max(64, rawLength + 1) });
  assert(out.buffer.length === rawLength && out.engine.bytesWritten === stored.length,
    'Incomplete, oversized or trailing document page');
  return out.buffer;
}
/** One frame contains all scalar metadata; no retained side map. Prefix reuse
 * is internal to the proven synchronous cache-copy path. */
export function materializeDocumentGroup(raw, slot, nextIdentity, manifest, reusePrefix = false) {
  const count = slot.count;
  assert(raw.length === slot.raw && nextIdentity >= slot.firstIdentity &&
    nextIdentity <= manifest.identityBytes, 'Document identity group extent differs');
  if (slot.mode === 0) {
    let offset = slot.firstIdentity;
    for (let row = 0; row < count; row++) {
      const at = row * 16, length = raw.readUInt32LE(at + 4), source = raw.readDoubleLE(at + 8);
      assert(length >= 2 && source === offset, 'Referenced document identity coverage differs');
      offset = safe(offset + length, 'Referenced identity endpoint exceeds safe offset');
    }
    assert(offset === nextIdentity &&
      Number.isSafeInteger(slot.overflow + (nextIdentity - slot.firstIdentity)) &&
      slot.overflow + (nextIdentity - slot.firstIdentity) <= manifest.overflowBytes,
    'Referenced document group endpoint differs');
  } else {
    const table = count * slot.mode, idsAt = table + 2 * (count + 1);
    assert(idsAt <= raw.length && raw.readUInt16LE(table) === 0,
      'Inline document header differs');
    let previous = 0;
    for (let row = 0; row < count; row++) {
      const end = raw.readUInt16LE(table + (row + 1) * 2);
      assert(end >= previous + 2 && idsAt + end <= raw.length,
        'Inline identity endpoint differs');
      previous = end;
    }
    assert(idsAt + previous === raw.length && slot.firstIdentity + previous === nextIdentity,
      'Inline document trailing bytes or identity coverage differs');
  }
  const frame = reusePrefix
    ? Buffer.from(raw.buffer, raw.byteOffset - DOCUMENT_FRAME_PREFIX_BYTES, DOCUMENT_FRAME_PREFIX_BYTES + raw.length)
    : Buffer.allocUnsafeSlow(32 + raw.length);
  frame.writeUInt32LE(1, 0); frame.writeUInt32LE(count, 4);
  frame.writeDoubleLE(slot.firstIdentity, 8); frame.writeDoubleLE(slot.overflow, 16);
  frame.writeUInt32LE(slot.mode, 24); frame.writeUInt32LE(raw.length, 28);
  if (!reusePrefix) raw.copy(frame, 32);
  assert(frame.length <= 8224, 'Document frame exceeds materialized limit');
  return frame;
}
export function documentLength(frame, row) {
  const mode = frame.readUInt32LE(24);
  return mode === 2 ? frame.readUInt16LE(32 + row * 2) :
    frame.readUInt32LE(32 + row * (mode === 4 ? 4 : 16));
}
export function identityStart(frame, row) {
  const mode = frame.readUInt32LE(24);
  return mode ? frame.readDoubleLE(8) + frame.readUInt16LE(32 + frame.readUInt32LE(4) * mode + row * 2) :
    frame.readDoubleLE(32 + row * 16 + 8);
}
export function identityLength(frame, row) {
  const mode = frame.readUInt32LE(24);
  if (!mode) return frame.readUInt32LE(32 + row * 16 + 4);
  const at = 32 + frame.readUInt32LE(4) * mode + row * 2;
  return frame.readUInt16LE(at + 2) - frame.readUInt16LE(at);
}
export function inlineIdentity(frame, row) {
  const count = frame.readUInt32LE(4), mode = frame.readUInt32LE(24);
  const table = 32 + count * mode, ids = table + 2 * (count + 1);
  return frame.subarray(ids + frame.readUInt16LE(table + row * 2),
    ids + frame.readUInt16LE(table + (row + 1) * 2));
}
