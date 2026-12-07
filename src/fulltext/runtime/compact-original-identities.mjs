const assert = (ok, message) => { if (!ok) throw new Error('Remapped documents: ' + message); };
export const REMAPPED_DOCUMENT_FILES = [
  'document-identities.offsets', 'document-identities.pages', 'document-permutation.bin',
];
export const REMAPPED_GROUP_ROWS = 512;
export const REMAPPED_HEADER_BYTES = 32;
export const IDENTITY_PAGE_HEADER_BYTES = 24;
const MAGIC = 0x31444952, ID_MAGIC = 0x31504952;
export const ordinalBits = documents => documents < 2 ? 0 : Math.ceil(Math.log2(documents));

export function remappedFileHeader(kind, documents, identityBytes) {
  const bytes = Buffer.alloc(REMAPPED_HEADER_BYTES);
  bytes.writeUInt32LE(MAGIC, 0); bytes.writeUInt32LE(1, 4);
  bytes.writeUInt32LE(kind, 8); bytes.writeUInt32LE(documents, 12);
  bytes.writeUInt32LE(Math.ceil(documents / REMAPPED_GROUP_ROWS), 16);
  bytes.writeUInt32LE(kind === 2 ? ordinalBits(documents) : 16, 20);
  bytes.writeDoubleLE(identityBytes, 24); return bytes;
}
export function validateRemappedHeader(bytes, kind, manifest) {
  assert(bytes.length === REMAPPED_HEADER_BYTES && bytes.readUInt32LE(0) === MAGIC &&
    bytes.readUInt32LE(4) === 1 && bytes.readUInt32LE(8) === kind &&
    bytes.readUInt32LE(12) === manifest.documents &&
    bytes.readUInt32LE(16) === Math.ceil(manifest.documents / REMAPPED_GROUP_ROWS) &&
    bytes.readUInt32LE(20) === (kind === 2 ? manifest.ordinalBits : 16) &&
    bytes.readDoubleLE(24) === manifest.identityBytes, 'file header differs');
}

export function packOrdinals(values, bits) {
  const bytes = Buffer.alloc(Math.ceil(values.length * bits / 8));
  if (!bits) return bytes;
  for (let row = 0; row < values.length; row++) {
    const bit = row * bits, shift = bit % 8;
    let at = Math.floor(bit / 8), value = values[row] * 2 ** shift;
    const end = Math.ceil((bit + bits) / 8);
    while (at < end) { bytes[at++] |= value % 256; value = Math.floor(value / 256); }
  }
  return bytes;
}
export function unpackOrdinal(bytes, row, bits) {
  if (!bits) return 0;
  const bit = row * bits, first = Math.floor(bit / 8), shift = bit % 8;
  let value = 0, scale = 1;
  for (let at = first; at < Math.ceil((bit + bits) / 8); at++) {
    value += bytes[at] * scale; scale *= 256;
  }
  return Math.floor(value / 2 ** shift) % 2 ** bits;
}
export function putUnsigned(bytes, at, value) {
  do {
    const byte = value % 128; value = Math.floor(value / 128);
    bytes[at++] = byte + (value ? 128 : 0);
  } while (value);
  return at;
}
function unsigned(bytes, state) {
  let value = 0, scale = 1, byte, count = 0;
  do {
    assert(state.at < bytes.length && count++ < 5, 'truncated identity integer');
    byte = bytes[state.at++]; value += (byte % 128) * scale; scale *= 128;
  } while (byte >= 128);
  assert(value <= 0xffffffff && (count === 1 || byte !== 0), 'noncanonical identity integer');
  return value;
}
export function identityPageHeader({ firstOrdinal, count, rawBytes, identityBytes, maximumIdentityBytes, codec }) {
  const bytes = Buffer.alloc(IDENTITY_PAGE_HEADER_BYTES);
  bytes.writeUInt32LE(ID_MAGIC, 0); bytes.writeUInt32LE(firstOrdinal, 4);
  bytes.writeUInt16LE(count, 8); bytes[10] = codec; bytes[11] = 4;
  bytes.writeUInt32LE(rawBytes, 12); bytes.writeUInt32LE(identityBytes, 16);
  bytes.writeUInt32LE(maximumIdentityBytes, 20); return bytes;
}
export function readIdentityPageHeader(bytes, firstOrdinal, count, expectedRawBytes) {
  assert(bytes.length >= IDENTITY_PAGE_HEADER_BYTES &&
    bytes.readUInt32LE(0) === ID_MAGIC && bytes.readUInt32LE(4) === firstOrdinal &&
    bytes.readUInt16LE(8) === count && bytes[10] <= 1 && bytes[11] === 4 &&
    bytes.readUInt32LE(12) === expectedRawBytes, 'identity page header differs');
  const rawBytes = bytes.readUInt32LE(12), bodyBytes = bytes.length - IDENTITY_PAGE_HEADER_BYTES;
  assert(rawBytes > 0 && (bytes[10] ? bodyBytes > 0 && bodyBytes < rawBytes : bodyBytes === rawBytes),
    'identity page extent differs');
  return { count, codec: bytes[10], rawBytes, identityBytes: bytes.readUInt32LE(16),
    maximumIdentityBytes: bytes.readUInt32LE(20) };
}

/** A compact immutable cached frame owns raw front coding and restart offsets.
 * It does not expand all 512 identities into strings or retain transport views. */
export function materializeIdentityPage(raw, header) {
  assert(raw.length === header.rawBytes, 'identity decoded extent differs');
  const restarts = Math.ceil(header.count / 16), start = 16 + restarts * 4;
  const frame = Buffer.allocUnsafeSlow(start + raw.length);
  frame.writeUInt32LE(header.count, 0); frame.writeUInt32LE(start, 4);
  frame.writeUInt32LE(raw.length, 8); frame.writeUInt32LE(header.maximumIdentityBytes, 12);
  const state = { at: 0 }; let previous = 0, total = 0, maximum = 0;
  for (let row = 0; row < header.count; row++) {
    if (!(row % 16)) frame.writeUInt32LE(state.at, 16 + (row / 16) * 4);
    const prefix = unsigned(raw, state), suffix = unsigned(raw, state), length = prefix + suffix;
    assert(prefix <= previous && length >= 2 && length <= 0xffffffff &&
      state.at + suffix <= raw.length && (row % 16 || prefix === 0), 'identity row extent differs');
    total += length; maximum = Math.max(maximum, length); previous = length; state.at += suffix;
  }
  assert(state.at === raw.length && total === header.identityBytes &&
    maximum === header.maximumIdentityBytes, 'identity page coverage differs');
  raw.copy(frame, start); return frame;
}

/** Reconstruct only the requested JSON string, with exact-sized owned output.
 * Earlier rows need only the prefix that can survive into that final identity. */
export function identityFromFrame(frame, row) {
  const count = frame.readUInt32LE(0), start = frame.readUInt32LE(4);
  assert(Number.isInteger(row) && row >= 0 && row < count, 'identity ordinal outside page');
  const raw = frame.subarray(start), first = Math.floor(row / 16) * 16;
  const restart = frame.readUInt32LE(16 + Math.floor(row / 16) * 4), state = { at: restart };
  let size = 0;
  for (let i = first; i <= row; i++) {
    const prefix = unsigned(raw, state), suffix = unsigned(raw, state);
    size = prefix + suffix; state.at += suffix;
  }
  const result = Buffer.allocUnsafeSlow(size); state.at = restart;
  for (let i = first; i <= row; i++) {
    const prefix = unsigned(raw, state), suffix = unsigned(raw, state);
    if (prefix < size) raw.copy(result, prefix, state.at, state.at + Math.min(suffix, size - prefix));
    state.at += suffix;
  }
  return result;
}
