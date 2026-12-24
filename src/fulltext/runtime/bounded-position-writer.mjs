import {
  countPositionValues, assertRowCounts, positionLossBitLimit, planPositionBytes,
  createPositionWriter, finishPositionWriter,
  startPositionEncode, stepPositionEncode, finishPositionEncode,
} from './bounded-position-codec.mjs';
import { createPositionBudget, positionWork } from './bounded-position-reader.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };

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
