import {
  createPositionWorkspace, preparePositionScratch, assertRowCounts,
  createPositionReader, finishPositionReader,
  startPositionDecode, stepPositionDecode, finishPositionDecode,
} from './bounded-position-codec.mjs';
import { chargeHybridScratch } from './hybrid-codec.mjs';

export const POSITION_WORK_QUANTUM = 4096;
// Disclosed reserve for cursor walk/reader/accessor and shared budget objects;
// this is bookkeeping, not a measurement of V8 object sizes.
export const POSITION_READER_BOOKKEEPING_BYTES = 256;
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const add = (stats, name, count = 1) => {
  if (stats) stats[name] = (stats[name] ?? 0) + count;
};
const peak = (stats, name, count) => {
  if (stats) stats[name] = Math.max(stats[name] ?? 0, count);
};
export function createPositionBudget() {
  return { remaining: POSITION_WORK_QUANTUM, work: 0, yields: 0 };
}
// Short walks finish synchronously. Only a spent work budget creates an
// asynchronous continuation; one query shares this budget among its cursors.
export function positionWork(state, step, budget, check) {
  const done = step(state, budget.remaining);
  budget.remaining -= state.work; budget.work += state.work;
  if (done && budget.remaining) return;
  return continuePositionWork(state, step, budget, check, done);
}
async function continuePositionWork(state, step, budget, check, done) {
  while (!done || !budget.remaining) {
    check(); await nextTurn(); check();
    budget.remaining = POSITION_WORK_QUANTUM; budget.yields++;
    if (done) return;
    done = step(state, budget.remaining);
    budget.remaining -= state.work; budget.work += state.work;
  }
}

/** Indexed total lengths only. One immutable document page may be held while
 * its scalar rows are consumed; no source callback or second dense plane. */
export function indexedPositionLengths(reader, stats, check) {
  const dense = reader.denseLengths?.enabled ? reader.denseLengths : undefined;
  // Document-page reads still contribute to the ordinary I/O totals.
  const counters = stats?.positionCounters ?? stats;
  // The lists of an index and its documents have separate readers.
  const { bytes } = reader.documents ?? reader;
  let page, pageNumber = -1;
  const scalar = (value, at) => bytes.documentLength(value, at);
  async function readPage(number, at) {
    check();
    const value = await bytes.documentPage(number, stats);
    check();
    page = value; pageNumber = number;
    peak(counters, 'boundedPositionMaximumLengthBackingBytes',
      bytes.documentPageBackingBytes(value));
    return scalar(value, at);
  }
  return {
    get(ordinal) {
      check(); add(counters, 'boundedPositionLengthReads');
      if (dense) {
        const value = dense.readEncodedLength(ordinal);
        add(counters, 'boundedPositionDenseLengthReads');
        if (value !== 65535) return value;
        add(counters, 'boundedPositionOverflowLengthReads');
      }
      const number = Math.floor(ordinal / 512), at = ordinal % 512 * 16;
      if (number === pageNumber) return scalar(page, at);
      return readPage(number, at);
    },
    close() { page = undefined; pageNumber = -1; },
  };
}

/** Encoded bytes stay immutable until this call settles. The exact input view
 * may remain live across scalar reads/yields; no inflater lease is retained. */
export async function decodeBoundedPositions(bytes, block, scratch, {
  getLength, check = () => {}, budget = createPositionBudget(), stats,
} = {}) {
  check();
  const count = preparePositionScratch(scratch, block.counts);
  if (!scratch.positionWorkspace) {
    scratch.positionWorkspace = createPositionWorkspace();
    scratch.positionBookkeepingBytes = POSITION_READER_BOOKKEEPING_BYTES;
  }
  chargeHybridScratch(scratch);
  const points = scratch.points.subarray(0, count);
  const offsets = scratch.offsets.subarray(0, block.counts.length + 1);
  const reader = createPositionReader(bytes, count), state = {};
  const beforeWork = budget.work, beforeYields = budget.yields;
  peak(stats, 'boundedPositionMaximumInputBackingBytes', bytes.buffer.byteLength);
  peak(stats, 'boundedPositionMaximumScratchBytes', scratch.charge);
  try {
    for (let row = 0; row < block.docs.length; row++) {
      let length = getLength(block.docs[row]);
      if (length instanceof Promise) length = await length;
      check();
      assertRowCounts(block.counts[row * 2], block.counts[row * 2 + 1], length);
      for (let field = row * 2; field < row * 2 + 2; field++) {
        startPositionDecode(state, reader, points, offsets[field], block.counts[field],
          length, scratch.positionWorkspace);
        const pending = positionWork(state, stepPositionDecode, budget, check);
        if (pending) await pending;
        finishPositionDecode(state);
      }
    }
    finishPositionReader(reader); check();
    // A failed or cancelled decode never publishes a partially decoded block.
    block.points = points; block.offsets = offsets;
    add(stats, 'boundedPositionBlocks'); add(stats, 'boundedPositionValues', count);
    return block;
  } finally {
    add(stats, 'boundedPositionWorkUnits', budget.work - beforeWork);
    add(stats, 'boundedPositionYields', budget.yields - beforeYields);
    reader.bytes = undefined; state.reader = undefined; state.output = undefined;
    state.workspace = undefined;
  }
}
