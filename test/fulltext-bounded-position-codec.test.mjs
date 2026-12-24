import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOUNDED_POSITION_TAG, BOUNDED_POSITION_FORMAT, POSITION_WORKSPACE_BYTES,
  MAX_POSITION_VALUES, createPositionWorkspace, assertRowCounts,
  countPositionValues, countSequenceBits, positionLossBitLimit,
  planPositionBytes, choosePositionPayload, createPositionWriter,
  writePositionSequence, finishPositionWriter, createPositionReader,
  readPositionSequence, finishPositionReader, preparePositionScratch,
  startPositionEncode, stepPositionEncode, finishPositionEncode,
  startPositionDecode, stepPositionDecode, finishPositionDecode,
} from '../src/fulltext/runtime/bounded-position-codec.mjs';
import { decodeSingleton, encodePositions } from '../src/fulltext/runtime/hybrid-codec.mjs';

// Independent finite oracle: recursive BigInt ranges and textual bits, with no
// dense shortcut, clz32, byte-packing helper, or candidate traversal reuse.
function referenceSequence(points, length) {
  function visit(start, count, low, high) {
    if (!count) return '';
    const middle = Math.floor(count / 2), at = start + middle;
    const range = high - low - BigInt(count) + 2n;
    const value = BigInt(points[at]) - low - BigInt(middle);
    assert.ok(range > 0n && value >= 0n && value < range);
    let power = 1n, width = 0;
    while (power * 2n <= range) { power *= 2n; width++; }
    const threshold = power * 2n - range;
    const used = width + (value < threshold ? 0 : 1);
    const code = value < threshold ? value : value + threshold;
    const prefix = used ? code.toString(2).padStart(used, '0') : '';
    const pivot = BigInt(points[at]);
    return prefix + visit(start, middle, low, pivot - 1n) +
      visit(at + 1, count - middle - 1, pivot + 1n, high);
  }
  return visit(0, points.length, 0n, BigInt(length) - 1n);
}
function referenceWire(sequences) {
  const bits = sequences.map(s => referenceSequence(s.points, s.length)).join('');
  const bytes = [39];
  for (let at = 0; at < bits.length; at += 8)
    bytes.push(Number.parseInt(bits.slice(at, at + 8).padEnd(8, '0'), 2));
  return { bits: bits.length, bytes: Buffer.from(bytes) };
}
function forceWire(sequences) {
  const workspace = createPositionWorkspace();
  let bits = 0, values = 0;
  for (const { points, length } of sequences) {
    bits += countSequenceBits(points, 0, points.length, length, workspace);
    values += points.length;
  }
  const writer = createPositionWriter(bits, values);
  for (const { points, length } of sequences)
    writePositionSequence(writer, points, 0, points.length, length, workspace);
  return { bits, values, bytes: finishPositionWriter(writer) };
}
function readWire(bytes, sequences, values = sequences.reduce((n, s) => n + s.points.length, 0)) {
  const reader = createPositionReader(bytes, values);
  const output = new Uint32Array(values), workspace = createPositionWorkspace();
  let at = 0;
  for (const { points, length } of sequences) {
    readPositionSequence(reader, output, at, points.length, length, workspace);
    at += points.length;
  }
  return { points: Array.from(output), bits: finishPositionReader(reader) };
}
function exercise(sequences) {
  const reference = referenceWire(sequences), actual = forceWire(sequences);
  assert.equal(actual.bits, reference.bits);
  assert.deepEqual(actual.bytes, reference.bytes);
  assert.equal(actual.bytes.length, 1 + Math.ceil(reference.bits / 8));
  assert.deepEqual(readWire(actual.bytes, sequences),
    { points: sequences.flatMap(s => s.points), bits: reference.bits });
  return actual;
}
function originalWire(fields) {
  const counts = new Uint32Array(fields.map(points => points.length));
  const offsets = new Uint32Array(fields.length + 1), points = [];
  for (let i = 0; i < fields.length; i++) {
    offsets[i] = points.length; points.push(...fields[i]);
  }
  offsets[fields.length] = points.length;
  return encodePositions({ counts, offsets, points: new Uint32Array(points) });
}

test('independent MSB goldens include dense zero-bit output and exact legacy ties', () => {
  assert.equal(BOUNDED_POSITION_TAG, 39);
  assert.equal(BOUNDED_POSITION_FORMAT, 'hybrid-document-groups-bounded-positions-v1');
  assert.equal(MAX_POSITION_VALUES, 0xffffffff);
  assert.equal(POSITION_WORKSPACE_BYTES, 512);
  assert.equal(createPositionWorkspace().byteLength, 512);
  const dense = Array.from({ length: 129 }, (_, i) => i);
  const examples = [
    { sequences: [{ points: dense, length: 129 }, { points: [], length: 129 }],
      hex: '27', bits: 0, old: '02fe' + 'ff'.repeat(15) + '0001', selected: true },
    { sequences: [{ points: [0xfffffffe], length: 0xffffffff }, { points: [], length: 0xffffffff }],
      hex: '27ffffffff', bits: 32, old: '21feffffff', selected: false },
    { sequences: [{ points: [0, 4], length: 5 }, { points: [], length: 5 }],
      hex: '27c0', bits: 4, old: '0420', selected: false },
    // Loose-bound wire witness, not a builder-produced total-length witness.
    { sequences: [{ points: [0], length: 5 }, { points: [4], length: 5 },
      { points: [1], length: 3 }, { points: [2], length: 3 }],
      hex: '273d80', bits: 9, old: '046004', selected: false },
  ];
  for (const example of examples) {
    const actual = exercise(example.sequences);
    assert.equal(actual.bytes.toString('hex'), example.hex);
    assert.equal(actual.bits, example.bits);
    const old = originalWire(example.sequences.map(s => s.points)), before = Buffer.from(old);
    assert.equal(old.toString('hex'), example.old);
    const plan = planPositionBytes(old.length, actual.bits);
    assert.equal(plan.selected, example.selected);
    assert.equal(plan.chosenBytes, example.selected ? actual.bytes.length : old.length);
    assert.strictEqual(choosePositionPayload(old, actual.bytes), example.selected ? actual.bytes : old);
    assert.deepEqual(old, before);
  }
  assert.ok(dense.length > Buffer.from('27', 'hex').length * 128);
});

test('all subsets of finite small universes match independent bits and round trips', () => {
  const workspace = createPositionWorkspace();
  let cases = 0;
  for (let length = 0; length <= 8; length++) {
    for (let mask = 0; mask < 2 ** length; mask++) {
      const points = [];
      for (let point = 0; point < length; point++)
        if (Math.floor(mask / 2 ** point) % 2) points.push(point);
      const actual = exercise([{ points, length }]);
      for (let cap = 0; cap <= Math.min(actual.bits + 1, 6); cap++)
        assert.equal(countSequenceBits(points, 0, points.length, length, workspace, cap),
          Math.min(actual.bits, cap));
      cases++;
    }
  }
  assert.equal(cases, 511);
});

test('uint32 and power-of-two range boundaries never use signed full-value shifts', () => {
  const lengths = [1, 2, 3, 4, 7, 8, 9, 15, 16, 17, 255, 256, 257,
    65534, 65535, 65536, 65537, 2 ** 31 - 1, 2 ** 31, 2 ** 31 + 1, 0xfffffffe, 0xffffffff];
  for (const length of lengths) {
    for (const point of new Set([0, Math.floor((length - 1) / 2), length - 1]))
      exercise([{ points: [point], length }]);
    if (length >= 3) exercise([{ points: [0, Math.floor(length / 2), length - 1], length }]);
  }
  // L is an already resolved exact scalar, never the dense owner's sentinel.
  assert.equal(exercise([{ points: [65535], length: 65536 }]).bits, 16);
  assert.throws(() => forceWire([{ points: [65535], length: 65535 }]), /within document length/);
});

test('row-major sequences share one final padding region with uint32 offsets', () => {
  const sequences = [
    { points: [0], length: 4 }, { points: [0, 2], length: 4 },
    { points: [1, 3], length: 5 }, { points: [0], length: 5 },
    { points: [], length: 129 }, { points: Array.from({ length: 129 }, (_, i) => i), length: 129 },
  ];
  const counts = new Uint32Array(sequences.map(s => s.points.length));
  for (let i = 0; i < counts.length; i += 2)
    assertRowCounts(counts[i], counts[i + 1], sequences[i].length);
  const actual = exercise(sequences), scratch = {};
  assert.equal(preparePositionScratch(scratch, counts), actual.values);
  assert.deepEqual(Array.from(scratch.offsets), [0, 1, 3, 5, 6, 6, 135]);
  const separateBytes = sequences.reduce((sum, s) => sum + forceWire([s]).bytes.length, 0);
  assert.ok(actual.bytes.length < separateBytes);
});

test('original point checks survive dense shortcuts and fully censored losers', () => {
  const workspace = createPositionWorkspace();
  const invalid = [
    [[0, 1, 3], 3, 3], [[0, 2, 5], 3, 5], [[0, 0], 2, 3], [[2, 1], 2, 3],
    [[-1], 1, 3], [[0.5], 1, 3], [[0xffffffff], 1, 0xffffffff],
    [[0], 2, 3], [[0, 1], 2, 1], [[0], 1, 0], [[0], 1, 2 ** 32],
  ];
  for (const [points, count, length] of invalid)
    for (const cap of [0, 1, Infinity])
      assert.throws(() => countSequenceBits(points, 0, count, length, workspace, cap));
  assert.throws(() => assertRowCounts(2, 2, 3), /exceed total/);
  for (const counts of [[], [1], [0, 0], [-1, 1], [0.5, 1], [0xffffffff, 1]])
    assert.throws(() => countPositionValues(counts));
  assert.equal(countPositionValues([0xffffffff, 0]), 0xffffffff);
  for (const bad of [new Uint32Array(127), new Uint32Array(129),
    new Uint32Array(new ArrayBuffer(516), 4, 128), []])
    assert.throws(() => countSequenceBits([0], 0, 1, 2, bad), /workspace/);
  for (const cap of [-1, 0.5, NaN, -Infinity])
    assert.throws(() => countSequenceBits([0], 0, 1, 2, workspace, cap), /limit/);
});

test('complete-payload strict selection and censored lower bounds include tag and shared padding', () => {
  for (let oldBytes = 0; oldBytes <= 8; oldBytes++) {
    const limit = positionLossBitLimit(oldBytes);
    for (let bits = 0; bits <= 65; bits++) {
      const forced = 1 + Math.ceil(bits / 8), plan = planPositionBytes(oldBytes, bits);
      assert.equal(plan.forcedNewBytes, forced);
      assert.equal(plan.selected, forced < oldBytes);
      assert.equal(plan.chosenBytes, Math.min(oldBytes, forced));
      assert.equal(bits >= limit, forced >= oldBytes);
    }
  }
  assert.equal(planPositionBytes(2, 0).selected, true);
  assert.equal(planPositionBytes(2, 1).selected, false);
  assert.equal(planPositionBytes(3, 8).selected, true);
  assert.equal(planPositionBytes(3, 9).selected, false);
  const workspace = createPositionWorkspace(), limit = positionLossBitLimit(4);
  assert.equal(limit, 17);
  let censored = 0, exact = 0;
  for (const point of [0, 65535, 32768]) {
    censored += countSequenceBits([point], 0, 1, 65536, workspace, limit - censored);
    exact += countSequenceBits([point], 0, 1, 65536, workspace);
  }
  assert.equal(exact, 48); assert.equal(censored, 17);
  assert.deepEqual(planPositionBytes(4, censored, false), {
    selected: false, chosenBytes: 4, complete: false,
    forcedNewBytes: null, forcedNewBytesLowerBound: 4,
    bodyBits: null, bodyBitsLowerBound: 17,
  });
  assert.throws(() => countSequenceBits([65536], 0, 1, 65536, workspace, 0));
  assert.throws(() => planPositionBytes(4, 8, false), /not proved a loss/);
});

test('malformed tags, counts, bit plans, truncation, trailing bytes and nonzero padding fail', () => {
  for (const bytes of [Buffer.alloc(0), ...[0, 36, 37, 38, 255].map(tag => Buffer.from([tag]))])
    assert.throws(() => createPositionReader(bytes, 1), /payload/);
  const two = [{ points: [0, 4], length: 5 }];
  const fields = [{ points: [0], length: 5 }, { points: [4], length: 5 },
    { points: [1], length: 3 }, { points: [2], length: 3 }];
  assert.throws(() => readWire(Buffer.from('27', 'hex'), two), /Truncated/);
  assert.throws(() => readWire(Buffer.from('27c1', 'hex'), two), /padding/);
  assert.throws(() => readWire(Buffer.from('27c000', 'hex'), two), /Trailing/);
  assert.throws(() => readWire(Buffer.from('273d', 'hex'), fields), /Truncated/);
  assert.throws(() => readWire(Buffer.from('273d81', 'hex'), fields), /padding/);
  assert.throws(() => readWire(Buffer.from('27ffffffff00', 'hex'),
    [{ points: [0xfffffffe], length: 0xffffffff }]), /Trailing/);
  assert.throws(() => readWire(Buffer.from('27c0', 'hex'), two, 3), /inherited counts/);
  assert.throws(() => readWire(Buffer.from('27c0', 'hex'), two, 1));
  assert.throws(() => readWire(Buffer.from('2700', 'hex'),
    [{ points: Array.from({ length: 129 }, (_, i) => i), length: 129 }]), /Trailing/);
  const workspace = createPositionWorkspace();
  assert.throws(() => readPositionSequence(createPositionReader(Buffer.from([39]), 2),
    new Uint32Array(2), 0, 2, 1, workspace), /frequency/);
  assert.throws(() => writePositionSequence(createPositionWriter(3, 2), [0, 4], 0, 2, 5, workspace), /extent/);
  const tooLong = createPositionWriter(5, 2);
  writePositionSequence(tooLong, [0, 4], 0, 2, 5, workspace);
  assert.throws(() => finishPositionWriter(tooLong), /consume its plan/);
  assert.throws(() => createPositionWriter(33, 1), /plan/);
});

test('scratch growth preserves uint32 accounting and injected allocation failures stay finite', () => {
  const scratch = {};
  assert.equal(preparePositionScratch(scratch, [3, 3]), 6);
  const points = scratch.points, offsets = scratch.offsets;
  assert.equal(preparePositionScratch(scratch, [2, 1]), 3);
  assert.strictEqual(scratch.points, points);
  assert.strictEqual(scratch.offsets, offsets);
  assert.deepEqual(Array.from(scratch.offsets), [0, 2, 3]);
  const failed = {}, nativeFailure = new RangeError('injected native allocation failure'), requests = [];
  // Record and reject the uint32-sized request by injection; no giant allocation occurs.
  assert.throws(() => preparePositionScratch(failed, [0xffffffff, 0], size => {
    requests.push(size); throw nativeFailure;
  }), error => error === nativeFailure);
  assert.deepEqual(requests, [0xffffffff]); assert.deepEqual(failed, {});
  let calls = 0;
  assert.throws(() => preparePositionScratch({}, [0xffffffff, 1], () => {
    calls++; return new Uint32Array(1);
  }), /uint32/);
  assert.equal(calls, 0);
  const old = { points: new Uint32Array(1), offsets: new Uint32Array(1) };
  const oldPoints = old.points, oldOffsets = old.offsets;
  let step = 0;
  assert.throws(() => preparePositionScratch(old, [2, 0], size => {
    if (++step === 2) throw nativeFailure;
    assert.equal(size, 2); return new Uint32Array(size);
  }), error => error === nativeFailure);
  assert.strictEqual(old.points, oldPoints); assert.strictEqual(old.offsets, oldOffsets);
  assert.throws(() => createPositionWriter(4, 2, size => {
    assert.equal(size, 2); throw nativeFailure;
  }), error => error === nativeFailure);
});

test('private sequence decoding holds the immutable input view across scalar handoffs', async () => {
  const backing = Buffer.alloc(64), view = backing.subarray(7, 10);
  Buffer.from('273d80', 'hex').copy(view);
  const reader = createPositionReader(view, 4), output = new Uint32Array(4);
  const sequences = [{ points: [0], length: 5 }, { points: [4], length: 5 },
    { points: [1], length: 3 }, { points: [2], length: 3 }];
  const workspace = createPositionWorkspace();
  assert.strictEqual(reader.bytes, view);
  assert.strictEqual(reader.bytes.buffer, backing.buffer);
  let at = 0;
  for (const sequence of sequences) {
    const length = await Promise.resolve(sequence.length);
    assert.deepEqual(readWire(Buffer.from('27c0', 'hex'), [{ points: [0, 4], length: 5 }]),
      { points: [0, 4], bits: 4 });
    readPositionSequence(reader, output, at++, 1, length, workspace);
    assert.strictEqual(reader.bytes, view);
  }
  assert.equal(finishPositionReader(reader), 9);
  assert.deepEqual(Array.from(output), [0, 4, 1, 2]);
  assert.equal(view.toString('hex'), '273d80');
});

import { encodeBoundedPositions } from '../src/fulltext/runtime/bounded-position-writer.mjs';
import { createPositionBudget, decodeBoundedPositions } from '../src/fulltext/runtime/bounded-position-reader.mjs';

test('resumable bounded-position walks preserve independent goldens at every finite work boundary', () => {
  for (const sequence of [
    { points: [0, 1, 3], length: 4 },
    { points: [0, 1, 2], length: 3 },
    { points: [0, 1, 3, 7, 11, 18, 20, 23, 30, 31], length: 32 },
  ]) {
    const points = Uint32Array.from(sequence.points);
    const expected = referenceWire([{ points, length: sequence.length }]);
    for (const quantum of [1, 2, 3, 7, 32]) {
      const workspace = createPositionWorkspace(), writer = createPositionWriter(expected.bits, points.length);
      const state = startPositionEncode({}, points, 0, points.length, sequence.length, workspace, Infinity, writer);
      let work = 0;
      for (;;) {
        const done = stepPositionEncode(state, quantum);
        assert(state.work >= 0 && state.work <= quantum); work += state.work;
        if (done) break;
      }
      assert(work >= points.length);
      assert.equal(finishPositionEncode(state), expected.bits);
      assert.deepEqual(finishPositionWriter(writer), expected.bytes);
      const output = new Uint32Array(points.length), reader = createPositionReader(expected.bytes, points.length);
      startPositionDecode(state, reader, output, 0, output.length, sequence.length, workspace);
      work = 0;
      for (;;) {
        const done = stepPositionDecode(state, quantum);
        assert(state.work >= 0 && state.work <= quantum); work += state.work;
        if (done) break;
      }
      assert(work >= points.length);
      finishPositionDecode(state);
      assert.equal(finishPositionReader(reader), expected.bits); assert.deepEqual(output, points);
    }
  }
});

test('dense zero-bit position planning and decoding yield with exact ownership and complete work accounting', async () => {
  const count = 16384, points = Uint32Array.from({ length: count }, (_, i) => i);
  const source = { docs: Uint32Array.of(0), counts: Uint32Array.of(0, count),
    offsets: Uint32Array.of(0, 0, count), points };
  const budget = createPositionBudget(), original = encodePositions(source);
  const chosen = await encodeBoundedPositions(source, original, Uint32Array.of(count),
    { workspace: createPositionWorkspace(), budget });
  assert(chosen.selected); assert.deepEqual(chosen.bytes, Buffer.from([39]));
  assert(budget.yields > 0); assert(budget.work >= 2 * count);
  const scratch = {}, block = decodeSingleton({ first: 0, last: 0, title: 0, body: count }, scratch);
  const decodeBudget = createPositionBudget(), stats = {};
  await decodeBoundedPositions(chosen.bytes, block, scratch,
    { getLength: () => count, budget: decodeBudget, stats });
  assert.deepEqual(block.points, points); assert.deepEqual(block.offsets, source.offsets);
  assert(decodeBudget.yields > 0); assert(decodeBudget.work >= count);
  assert.equal(stats.boundedPositionValues, count);
  assert.equal(scratch.positionWorkspace.buffer.byteLength, 512);
  assert.equal(scratch.points.buffer.byteLength, count * 4);
});

test('bounded position cancellation and falsy length failures never publish partial points', async () => {
  const count = 16384, scratch = {};
  const block = decodeSingleton({ first: 0, last: 0, title: 0, body: count }, scratch);
  const reason = {}, signal = { aborted: false, reason };
  setImmediate(() => { signal.aborted = true; });
  await assert.rejects(decodeBoundedPositions(Buffer.from([39]), block, scratch, {
    getLength: () => count, check() { if (signal.aborted) throw signal.reason; },
  }), error => error === reason);
  assert.equal(block.points, undefined); assert.equal(block.offsets, undefined);
  let rejected = false;
  try {
    await decodeBoundedPositions(Buffer.from([39]), block, scratch,
      { getLength() { throw undefined; } });
  } catch (error) { rejected = true; assert.equal(error, undefined); }
  assert(rejected); assert.equal(block.points, undefined);
  await decodeBoundedPositions(Buffer.from([39]), block, scratch, { getLength: () => count });
  assert.equal(block.points.length, count); assert.equal(block.points[count - 1], count - 1);
});
