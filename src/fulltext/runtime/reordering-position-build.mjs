import {
  createPositionWorkspace, BOUNDED_POSITION_FORMAT, decodeBoundedPositions, createPositionBudget,
  countPositionValues, assertRowCounts, positionLossBitLimit, planPositionBytes, createPositionWriter,
  finishPositionWriter, startPositionEncode, stepPositionEncode, finishPositionEncode, positionWork,
} from './bounded-position-codec.mjs';
import { decodePositions } from './hybrid-codec.mjs';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { PAGE_BYTES } from './paged-storage.mjs';
import { POSITION_FILE, POSITION_PAGE_ENCODING, positionPageRecord } from './hybrid-storage.mjs';
import { SynchronousInflate, SYNC_INFLATE_WORKSPACE_BYTES } from './synchronous-inflate.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
export const BP_POSITION_PROFILE = 'bounded-indexed-v1';
export { BOUNDED_POSITION_FORMAT };
/** One serial block owner. The existing gathered rows, original bytes and decoded
 * head stay live through selection and production decoding. No second term owner
 * or length plane is created. The caller closes this owner after its last await. */
export class ReorderingBoundedPositions {
  constructor(budget, maximumBlockPositions, check) {
    this.budget = budget; this.check = check; this.claimed = false;
    this.outputBytes = 4 * maximumBlockPositions + Math.ceil(maximumBlockPositions / 128) + 1;
    this.reservationBytes = this.outputBytes + 16 * 1024;
    budget.claim('bounded-position-codec', this.reservationBytes); this.claimed = true;
    try {
      this.lengths = new Uint32Array(256); this.workspace = createPositionWorkspace();
      this.work = createPositionBudget();
      this.inventory = { profile: BP_POSITION_PROFILE, format: BOUNDED_POSITION_FORMAT,
        blocks: 0, selectedBlocks: 0, legacyBlocks: 0, originalBytes: 0, chosenBytes: 0,
        savedBytes: 0, verifiedValues: 0, indexedLengthRows: 0, selectedBodyBits: 0,
        selectedPaddingBits: 0, maximumSelectedBytes: 0,
        strictWholePayloadChoice: true, exactIndexedLengths: true, productionDecodeEveryValue: true };
    } catch (error) { this.close(); throw error; }
  }
  async transform(block, original, decoded, scratch, mirror, permutation) {
    this.check();
    const lengths = this.lengths.subarray(0, block.docs.length);
    for (let row = 0; row < block.docs.length; row++) {
      const doc = block.docs[row], old = permutation.newToOld[doc];
      assert(old < mirror.lengths.length && permutation.oldToNew[old] === doc,
        'Bounded BP length identity projection differs');
      lengths[row] = mirror.lengths[old];
    }
    const choice = await encodeBoundedPositions(block, original, lengths, {
      workspace: this.workspace, budget: this.work, check: this.check,
      allocate: bytes => {
        assert(bytes < original.length && bytes <= this.outputBytes,
          'Bounded BP selected payload exceeds reserved backing');
        return Buffer.allocUnsafeSlow(bytes);
      },
    });
    if (choice.selected) {
      decoded = await decodeBoundedPositions(choice.bytes, decoded, scratch, {
        getLength: doc => mirror.lengths[permutation.newToOld[doc]],
        budget: this.work, check: this.check,
      });
    } else {
      assert(choice.bytes === original, 'Bounded BP fallback changed original payload ownership');
      decoded = decodePositions(original, decoded, scratch);
    }
    this.check();
    const inventory = this.inventory;
    inventory.blocks++; inventory[choice.selected ? 'selectedBlocks' : 'legacyBlocks']++;
    inventory.originalBytes += original.length; inventory.chosenBytes += choice.bytes.length;
    inventory.savedBytes += original.length - choice.bytes.length;
    inventory.verifiedValues += decoded.points.length; inventory.indexedLengthRows += block.docs.length;
    if (choice.selected) {
      inventory.selectedBodyBits += choice.bodyBits; inventory.selectedPaddingBits += choice.paddingBits;
      inventory.maximumSelectedBytes = Math.max(inventory.maximumSelectedBytes, choice.bytes.length);
    }
    return { bytes: choice.bytes, decoded };
  }
  snapshot() {
    return { ...this.inventory, workUnits: this.work?.work ?? 0, yields: this.work?.yields ?? 0,
      reservationBytes: this.reservationBytes, outputBackingCapBytes: this.outputBytes };
  }
  close() {
    this.lengths = this.workspace = undefined;
    if (this.claimed) { this.claimed = false; this.budget.release('bounded-position-codec'); }
  }
}

/** Exact whole-payload choice. The original bytes remain authoritative on ties.
 * Every original sequence is validated even after planning proves a loss.
 * The caller owns the fixed stack and consumes the returned bytes before reuse. */
export async function encodeBoundedPositions(block, original, lengths, {
  workspace, budget = createPositionBudget(), check = () => {},
  allocate = size => Buffer.allocUnsafeSlow(size),
}) {
  const total = countPositionValues(block.counts);
  assert(block.offsets.length === block.counts.length + 1 &&
    block.offsets[0] === 0 && block.offsets[block.counts.length] === total &&
    block.points.length === total && lengths.length === block.docs.length,
  'Bounded-position input extent differs');
  const limit = positionLossBitLimit(original.length), state = {};
  let bits = 0, complete = limit > 0;
  try {
    for (let row = 0; row < block.docs.length; row++) {
      check();
      assertRowCounts(block.counts[row * 2], block.counts[row * 2 + 1], lengths[row]);
      for (let field = row * 2; field < row * 2 + 2; field++) {
        assert(block.offsets[field + 1] - block.offsets[field] === block.counts[field],
          'Bounded-position input frequency differs');
        startPositionEncode(state, block.points, block.offsets[field], block.counts[field],
          lengths[row], workspace, complete ? limit - bits : 0);
        const pending = positionWork(state, stepPositionEncode, budget, check);
        if (pending) await pending;
        const used = finishPositionEncode(state);
        if (complete) {
          bits += used;
          if (bits >= limit) complete = false;
        }
      }
    }
    const plan = planPositionBytes(original.length, bits, complete);
    if (!plan.selected) return { bytes: original, selected: false, bodyBits: null, paddingBits: 0 };
    const writer = createPositionWriter(bits, total, allocate);
    for (let row = 0; row < block.docs.length; row++) {
      check();
      for (let field = row * 2; field < row * 2 + 2; field++) {
        startPositionEncode(state, block.points, block.offsets[field], block.counts[field],
          lengths[row], workspace, Infinity, writer);
        const pending = positionWork(state, stepPositionEncode, budget, check);
        if (pending) await pending;
        finishPositionEncode(state);
      }
    }
    const bytes = finishPositionWriter(writer); check();
    assert(bytes.length < original.length, 'Bounded-position selected payload is not smaller');
    return { bytes, selected: true, bodyBits: bits, paddingBits: (8 - bits % 8) % 8 };
  } finally {
    state.points = undefined; state.workspace = undefined; state.writer = undefined;
  }
}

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
