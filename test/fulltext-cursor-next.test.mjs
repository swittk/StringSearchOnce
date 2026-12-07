import assert from 'node:assert/strict';
import test from 'node:test';
import { BlockCursor } from '../src/fulltext/runtime/paged-compact.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function fixture({ groups = [[2, 5, 8], [11, 14], [20]], gates = new Map(),
  firstBlock = 7, maximums = [0.1, 0.2, 0.3] } = {}) {
  const postings = groups.map(docs => Uint32Array.from(docs));
  const records = postings.map((docs, at) => ({
    first: docs[0], last: docs[docs.length - 1], maxScore: maximums[at],
  }));
  const accesses = [];
  const reader = { manifest: { documents: 100 }, metadata: {
    blockInto(ordinal, output) {
      accesses.push(ordinal);
      const at = ordinal - firstBlock, queued = gates.get(at);
      const gate = Array.isArray(queued) ? queued.shift() : queued;
      const fill = () => Object.assign(output, records[at]);
      return gate ? gate.promise.then(fill) : fill();
    },
  } };
  function cursor() {
    return new BlockCursor(reader, {
      df: groups.reduce((total, docs) => total + docs.length, 0),
      blocks: groups.length, firstBlock, maxScore: Math.max(...maximums),
    }, {}, undefined, undefined, undefined, 1);
  }
  function load(value) {
    value.block = { docs: postings[value.at] };
    value.row = 0;
  }
  return { cursor, load, accesses, records, postings };
}

async function rejectsSame(pending, reason) {
  let rejected = false;
  try { await pending; } catch (error) {
    rejected = true;
    assert.strictEqual(error, reason);
  }
  assert(rejected, 'A falsy rejection must remain a rejection');
}

test('next traverses every posting across cached boundaries and exhausts without another lookup', async () => {
  const data = fixture(), cursor = data.cursor();
  await cursor.initialize();
  const visited = [];
  while (cursor.doc !== Infinity) {
    if (!cursor.block) data.load(cursor);
    visited.push(cursor.doc);
    assert.equal(cursor.next(), undefined);
  }
  assert.deepEqual(visited, [2, 5, 8, 11, 14, 20]);
  assert.deepEqual(data.accesses, [7, 8, 9]);
  assert.equal(cursor.at, 3);
  assert.equal(cursor.block, undefined);
});

test('a delayed boundary preserves its descriptor while another cursor uses the same metadata source', async () => {
  const firstGate = deferred(), secondGate = deferred();
  const data = fixture({ gates: new Map([[1, [firstGate, secondGate]]]) });
  const first = data.cursor(), second = data.cursor();
  await Promise.all([first.initialize(), second.initialize()]);
  const previous = first.meta, previousValues = { ...previous };
  data.load(first);
  first.next(); first.next();
  const firstPending = first.next();
  data.load(second);
  second.next(); second.next();
  const secondPending = second.next();
  assert(firstPending instanceof Promise);
  assert(secondPending instanceof Promise);
  assert.strictEqual(first.meta, previous);
  assert.deepEqual(previous, previousValues);
  assert.equal(first.doc, 8);

  secondGate.resolve();
  await secondPending;
  assert.equal(second.doc, 11);
  assert.equal(first.doc, 8);
  data.load(second);
  assert.equal(second.next(), undefined);
  assert.equal(second.doc, 14);
  assert.equal(second.next(), undefined);
  assert.equal(second.doc, 20);
  data.load(second);
  assert.equal(second.next(), undefined);
  assert.equal(second.doc, Infinity);

  firstGate.resolve();
  await firstPending;
  assert.equal(first.doc, 11);
  assert.notStrictEqual(first.meta, previous);
  assert.deepEqual(previous, previousValues);
  const exactUpper = 3 * 0.2 / (1 + 2 * 0.2);
  assert(first.weightedBlockMaximum >= exactUpper);
  assert(first.weightedBlockMaximum - exactUpper < 1e-8);
  data.load(first);
  assert.equal(first.next(), undefined);
  assert.equal(first.doc, 14);
  assert.equal(first.next(), undefined);
  assert.equal(first.doc, 20);
  assert.deepEqual(data.accesses, [7, 7, 8, 8, 9, 9]);
});

test('delayed metadata failures preserve arbitrary reasons without changing an independent cursor', async () => {
  for (const reason of [undefined, null, false, 0, Symbol('failure'), { failure: true }]) {
    const gate = deferred(), gates = new Map([[1, gate]]);
    const data = fixture({ groups: [[2], [11]], gates,
      maximums: [0.1, 0.2] });
    const failed = data.cursor();
    await failed.initialize();
    data.load(failed);
    const previous = failed.meta, previousValues = { ...previous };
    const pending = failed.next();
    const checked = rejectsSame(pending, reason);
    gate.reject(reason);
    await checked;
    assert.strictEqual(failed.meta, previous);
    assert.deepEqual(previous, previousValues);
    assert.equal(failed.doc, 2);
    assert.deepEqual(data.accesses, [7, 8]);

    gates.clear();
    const peer = data.cursor();
    await peer.initialize();
    data.load(peer);
    assert.equal(peer.next(), undefined);
    assert.equal(peer.doc, 11);
    assert.deepEqual(data.accesses, [7, 8, 7, 8]);
  }
});
