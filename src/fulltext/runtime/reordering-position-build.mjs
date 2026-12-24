import { createPositionWorkspace, BOUNDED_POSITION_FORMAT } from './bounded-position-codec.mjs';
import { encodeBoundedPositions } from './bounded-position-writer.mjs';
import { decodeBoundedPositions, createPositionBudget } from './bounded-position-reader.mjs';
import { decodePositions } from './hybrid-codec.mjs';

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
