const assert = (ok, message) => { if (!ok) throw new Error('Remapped documents: ' + message); };
export const REMAPPED_DOCUMENT_FILES = [
  'document-identities.offsets', 'document-identities.pages', 'document-permutation.bin',
];
export const REMAPPED_GROUP_ROWS = 512;
export const REMAPPED_HEADER_BYTES = 32;
export const IDENTITY_PAGE_HEADER_BYTES = 24;
const MAGIC = 0x31444952, ID_MAGIC = 0x31504952;
/** Obsolete and new ordinals of one document can share an identity. Such a
 * generation records how many identities it stores. */
export const identityRows = manifest => manifest.rows ?? manifest.documents;
export const ordinalBits = documents => documents < 2 ? 0 : Math.ceil(Math.log2(documents));

export function remappedFileHeader(kind, documents, identityBytes, version = 1, rows = documents) {
  const bytes = Buffer.alloc(REMAPPED_HEADER_BYTES);
  bytes.writeUInt32LE(MAGIC, 0); bytes.writeUInt32LE(version, 4);
  bytes.writeUInt32LE(kind, 8); bytes.writeUInt32LE(documents, 12);
  bytes.writeUInt32LE(Math.ceil(rows / REMAPPED_GROUP_ROWS), 16);
  bytes.writeUInt32LE(kind === 2 ? ordinalBits(rows) : 16, 20);
  bytes.writeDoubleLE(identityBytes, 24); return bytes;
}
export function validateRemappedHeader(bytes, kind, manifest) {
  assert(bytes.length === REMAPPED_HEADER_BYTES && bytes.readUInt32LE(0) === MAGIC &&
    bytes.readUInt32LE(4) === manifest.version && bytes.readUInt32LE(8) === kind &&
    bytes.readUInt32LE(12) === manifest.documents &&
    bytes.readUInt32LE(16) === Math.ceil(identityRows(manifest) / REMAPPED_GROUP_ROWS) &&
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
  if (bits + shift <= 24 && first + 3 <= bytes.length) {
    const word = bytes[first] | (bytes[first + 1] << 8) | (bytes[first + 2] << 16);
    return (word >>> shift) & ((1 << bits) - 1);
  }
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
  // A terminating first byte is already canonical. Do not advance the
  // cursor for a missing byte or a continuation until the checked loop.
  const at = state.at;
  if (at < bytes.length && bytes[at] < 128) { state.at = at + 1; return bytes[at]; }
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
export function materializeIdentityPage(raw, header, cache, key) {
  assert(raw.length === header.rawBytes, 'identity decoded extent differs');
  const restarts = Math.ceil(header.count / 16), start = 16 + restarts * 4;
  // Scratch is at most 144 bytes for a full group. Only validated
  // bytes are submitted to the cache while the inflate lease is live.
  const frame = cache ? Buffer.allocUnsafe(start) : Buffer.allocUnsafeSlow(start + raw.length);
  frame.writeUInt32LE(header.count, 0); frame.writeUInt32LE(start, 4);
  frame.writeUInt32LE(raw.length, 8); frame.writeUInt32LE(header.maximumIdentityBytes, 12);
  validateIdentityRows(raw, header, frame, -1, -1);
  if (cache) {
    const retained = cache.setParts?.(key, raw, undefined, undefined, frame);
    if (retained && retained !== raw) return retained;
    const owned = Buffer.allocUnsafeSlow(start + raw.length);
    owned.set(frame); owned.set(raw, start); return owned;
  }
  raw.copy(frame, start); return frame;
}

/** Visit every JSON string of a page. All share one buffer, which is overwritten. */
export function visitIdentityPage(raw, header, visit) {
  const identity = Buffer.allocUnsafe(header.maximumIdentityBytes), state = { at: 0 };
  let previous = 0, total = 0;
  for (let row = 0; row < header.count; row++) {
    const prefix = unsigned(raw, state), suffix = unsigned(raw, state), length = prefix + suffix;
    assert(prefix <= (row % 16 ? previous : 0) && length >= 2 && length <= identity.length &&
      state.at + suffix <= raw.length, 'identity row extent differs');
    copyPart(raw, state.at, identity, prefix, suffix);
    state.at += suffix; total += length; previous = length;
    visit(identity, length);
  }
  assert(state.at === raw.length && total === header.identityBytes, 'identity page coverage differs');
}

/** Reconstruct only the requested JSON string, with exact-sized owned output.
 * Earlier rows need only the prefix that can survive into that final identity. */
export function identityFromFrame(frame, row) {
  const count = frame.readUInt32LE(0), start = frame.readUInt32LE(4);
  assert(Number.isInteger(row) && row >= 0 && row < count, 'identity ordinal outside page');
  const raw = frame.subarray(start), first = Math.floor(row / 16) * 16;
  const restart = frame.readUInt32LE(16 + Math.floor(row / 16) * 4);
  return readIdentityRow(raw, first, row, restart);
}

// Validate the whole stream, including rows after the requested identity.
// On a compact admission only the chosen restart is needed. The output
// owns its bytes before returning the inflate workspace to the reader.
export function identityFromPage(raw, header, row) {
  assert(raw.length === header.rawBytes, 'identity decoded extent differs');
  assert(Number.isInteger(row) && row >= 0 && row < header.count, 'identity ordinal outside page');
  const first = Math.floor(row / 16) * 16;
  return validateIdentityRows(raw, header, undefined, first, row);
}

function validateIdentityRows(raw, header, frame, first, selected) {
  let restart = 0, size = 0, prefixBytes = 0, tail = 0;
  const state = { at: 0 }; let at = 0, total = 0, maximum = 0;
  // Reset the previous length at each restart. The same prefix check
  // enforces independence for the first row and continuity thereafter.
  for (let base = 0; base < header.count; base += 16) {
    if (frame) frame.writeUInt32LE(at, 16 + (base / 16) * 4);
    else if (base === first) restart = at;
    let previous = 0;
    const end = Math.min(base + 16, header.count);
    for (let row = base; row < end; row++) {
      // Two short lengths share one extent check during full-page
      // validation. Keep the canonical decoder for every wider pair.
      let prefix, suffix;
      if (at + 1 < raw.length && (raw[at] | raw[at + 1]) < 128) {
        prefix = raw[at]; suffix = raw[at + 1]; at += 2;
      } else {
        state.at = at;
        prefix = unsigned(raw, state); suffix = unsigned(raw, state);
        at = state.at;
      }
      const length = prefix + suffix;
      assert(prefix <= previous && length >= 2 && length <= 0xffffffff &&
        at + suffix <= raw.length, 'identity row extent differs');
      if (row === selected) { size = length; prefixBytes = prefix; tail = at; }
      total += length; maximum = Math.max(maximum, length); previous = length; at += suffix;
    }
  }
  assert(at === raw.length && total === header.identityBytes &&
    maximum === header.maximumIdentityBytes, 'identity page coverage differs');
  if (!frame) return copyIdentityRow(raw, first, selected, restart, size, state, prefixBytes, tail);
}

function readIdentityRow(raw, first, row, restart) {
  const state = { at: restart };
  let prefix = 0, suffix = 0;
  for (let i = first; i <= row; i++) {
    const at = state.at;
    if (at + 1 < raw.length && (raw[at] | raw[at + 1]) < 128) {
      prefix = raw[at]; suffix = raw[at + 1]; state.at += 2;
    } else {
      prefix = unsigned(raw, state); suffix = unsigned(raw, state);
    }
    if (i < row) state.at += suffix;
  }
  return copyIdentityRow(raw, first, row, restart, prefix + suffix, state, prefix, state.at);
}

// Small front-coded suffixes are frequent. Copy into the owned output
// directly, keeping the native bulk operation for longer runs.
function copyPart(raw, at, result, start, count) {
  if (count > 32) raw.copy(result, start, at, at + count);
  else for (let i = 0; i < count; i++) result[start + i] = raw[at + i];
}

function copyIdentityRow(raw, first, row, restart, size, state, prefixBytes, tail) {
  // The final suffix is already located. Earlier rows can only supply
  // the prefix before it, possibly none even within a restart group.
  const result = Buffer.allocUnsafeSlow(size);
  copyPart(raw, tail, result, prefixBytes, size - prefixBytes);
  if (!prefixBytes) return result;
  state.at = restart;
  for (let i = first; i < row; i++) {
    const at = state.at;
    let prefix, suffix;
    if (at + 1 < raw.length && (raw[at] | raw[at + 1]) < 128) {
      prefix = raw[at]; suffix = raw[at + 1]; state.at += 2;
    } else {
      prefix = unsigned(raw, state); suffix = unsigned(raw, state);
    }
    if (prefix < prefixBytes)
      copyPart(raw, state.at, result, prefix, Math.min(suffix, prefixBytes - prefix));
    state.at += suffix;
  }
  return result;
}
