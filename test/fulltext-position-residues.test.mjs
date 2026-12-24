import test from 'node:test';
import assert from 'node:assert/strict';
import { PacketRansReader } from '../src/fulltext/runtime/packet-rans.mjs';
import { orderedWithin } from '../src/fulltext/runtime/ranking.mjs';
import { foldPositions, mayMatchOrdered, readResidues, writeResidues } from '../src/fulltext/runtime/position-residues.mjs';

// Reverse the writer's symbols into one frame, independently of its stack.
function frame(codes) {
  let state = 8388608;
  const tail = [];
  for (const code of [...codes].reverse()) {
    const low = code & 4095, width = 1 + (code >>> 12);
    while (state >= width * 524288) { tail.push(state % 256); state = Math.floor(state / 256); }
    state = Math.floor(state / width) * 4096 + state % width + low;
  }
  const head = Buffer.alloc(4); head.writeUInt32BE(state);
  return Buffer.concat([head, Buffer.from(tail.reverse())]);
}
const population = mask => mask.toString(2).replaceAll('0', '').length;

test('every admissible residue mask survives one packet symbol', () => {
  for (const length of [1, 2, 3, 7, 11, 12, 13, 24, 70000]) for (const count of [1, 2, 3, 4, 5, 6, 7, 11, 12, 13, 500]) {
    if (count > length) continue;
    const masks = [], codes = [];
    for (let mask = 1; mask < 4096; mask++) {
      const size = population(mask);
      if (length <= 12 ? size === count && mask < 2 ** length : size <= count) masks.push(mask);
    }
    for (const mask of masks) writeResidues({ push: code => codes.push(code) }, mask, count, length);
    assert(codes.length === (masks.length === 1 ? 0 : masks.length));
    const reader = new PacketRansReader(frame(codes));
    for (const mask of masks) assert.equal(readResidues(reader, count, length), mask);
    reader.finish();
  }
});

test('residues never reject an ordered match', () => {
  let seed = 1;
  const random = limit => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % limit;
  let rejected = 0;
  for (let sample = 0; sample < 20000; sample++) {
    const length = 2 + random(sample % 2 ? 11 : 60), vocabulary = 2 + random(6);
    const tokens = Array.from({ length }, () => random(vocabulary));
    const query = Array.from({ length: 1 + random(4) }, () => random(vocabulary)), slop = random(4) * random(9);
    const lists = query.map(term => tokens.flatMap((token, at) => token === term ? [at] : []));
    const exact = orderedWithin(lists, slop);
    const sequence = lists.map(list => ({ row: 0, masks: [0, foldPositions(list, 0, list.length)] }));
    const possible = mayMatchOrdered(sequence, slop);
    assert(possible || !exact);
    if (!possible) rejected++;
  }
  assert(rejected > 2000);
});
