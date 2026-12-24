import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { PAGE_BYTES } from './paged-storage.mjs';
import { POSITION_FILE, POSITION_PAGE_ENCODING, positionPageRecord } from './position-pages.mjs';
import { SynchronousInflate, SYNC_INFLATE_WORKSPACE_BYTES } from './synchronous-inflate.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
const hash = () => createHash('sha256');
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

/** Replaces the physical position stream during the existing conversion pass.
 * write consumes each borrowed page/slot synchronously. No prior position file
 * is copied to the output; every logical page is independently round-tripped. */
export async function repackPositionPages({ store, pin, firstSlot, write, maximumInputBytes, check }) {
  assert(Number.isSafeInteger(pin.bytes) && pin.bytes >= 0 && pin.bytes <= maximumInputBytes &&
    store.sizes[POSITION_FILE] === pin.bytes &&
    Number.isSafeInteger(firstSlot) && firstSlot >= 0,
  'Position conversion input extent differs');
  const inputHash = hash(), decodedHash = hash(), slot = Buffer.allocUnsafeSlow(16);
  const output = pin.bytes ? Buffer.allocUnsafeSlow(PAGE_BYTES) : undefined;
  const decoder = pin.bytes ? new SynchronousInflate() : undefined;
  const inventory = { pages: 0, rawPages: 0, compressedPages: 0,
    logicalBytes: pin.bytes, storedBytes: 0, directoryBytes: 0, verifiedBytes: 0,
    maximumInputBackingBytes: 0, maximumCompressedBackingBytes: 0,
    maximumStoredPageBytes: 0, decoderWorkspaceBytes: pin.bytes ? SYNC_INFLATE_WORKSPACE_BYTES : 0,
    verificationOutputBytes: output?.byteLength ?? 0, slotBytes: slot.byteLength,
    scope: 'Build-only encoder and strict roundtrip verifier; not query-retained memory',
    compressionBackend: 'node:zlib deflateRawSync level 6; native workspace is not a measured RSS bound',
    backingObservationsAreNotUniqueOrRetainedMemory: true };
  for (let at = 0; at < pin.bytes; at += PAGE_BYTES) {
    check();
    const rawLength = Math.min(PAGE_BYTES, pin.bytes - at);
    const raw = await store.read(POSITION_FILE, at, rawLength);
    check();
    assert(raw.length === rawLength, 'Incomplete position conversion input');
    inputHash.update(raw);
    const zipped = deflateRawSync(raw, { level: 6 }), codec = Number(zipped.length < rawLength);
    const stored = codec ? zipped : raw;
    const decoded = codec ? decoder.decode(stored, output.subarray(0, rawLength)) : raw;
    assert(decoded.equals(raw), 'Position page roundtrip differs');
    decodedHash.update(decoded);
    slot.writeBigUInt64LE(BigInt(inventory.storedBytes));
    slot.writeUInt32LE(stored.length, 8);
    slot.writeUInt32LE((rawLength | (codec ? 0x80000000 : 0)) >>> 0, 12);
    write(POSITION_FILE, stored); write('metadata.offsets', slot);
    inventory.pages++; inventory[codec ? 'compressedPages' : 'rawPages']++;
    inventory.storedBytes += stored.length; inventory.directoryBytes += slot.length;
    inventory.verifiedBytes += rawLength;
    inventory.maximumInputBackingBytes = Math.max(inventory.maximumInputBackingBytes, raw.buffer.byteLength);
    inventory.maximumCompressedBackingBytes = Math.max(inventory.maximumCompressedBackingBytes, zipped.buffer.byteLength);
    inventory.maximumStoredPageBytes = Math.max(inventory.maximumStoredPageBytes, stored.length);
    if ((inventory.pages & 127) === 0) { await nextTurn(); check(); }
  }
  check();
  const logical = { bytes: pin.bytes, sha256: inputHash.digest('hex') };
  assert(logical.sha256 === pin.sha256 && decodedHash.digest('hex') === pin.sha256,
    'Position conversion logical hash differs');
  return { profile: { encoding: POSITION_PAGE_ENCODING, pageBytes: PAGE_BYTES, firstSlot,
    pageCount: inventory.pages, logical }, inventory };
}

/** Applies the same physical pins whether conversion runs inside the public
 * builder or over an already completed direct-position generation. */
export function positionPageLayout(layout, conversion, files) {
  const { profile, inventory } = conversion;
  assert(layout.positionPages === undefined &&
    profile.logical.bytes === layout.streams.positions.bytes &&
    profile.logical.sha256 === layout.streams.positions.sha256 &&
    files[POSITION_FILE].bytes === inventory.storedBytes &&
    files['metadata.offsets'].bytes === (profile.firstSlot + profile.pageCount) * 16,
  'Position conversion output pins differ');
  const result = { ...layout, directory: files['metadata.offsets'],
    streams: { ...layout.streams, positions: files[POSITION_FILE] }, positionPages: profile };
  positionPageRecord(result);
  return result;
}
