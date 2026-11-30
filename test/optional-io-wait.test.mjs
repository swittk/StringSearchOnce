import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration, PostingReader } from '../dist/index.js';

// Valid, immutable two-row native generation. The first ordinal is inline in
// its lexicon term; advancing to the second needs a descriptor and posting chunk.
const rows = ['a', 'b'].map(id => ({ id, names: [{ kind: 'title', text: 'cat' }] }));
const built = buildPostingGeneration(rows, {
  generation: 'optional-io-wait-regression', kinds: ['title'], chunkIds: 2, idsPerPage: 1,
});
const expected = rows.map(row => row.id);
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function observe(promise) {
  const result = { state: 'pending' };
  result.done = promise.then(value => { result.state = 'fulfilled'; result.value = value; },
    error => { result.state = 'rejected'; result.error = error; });
  return result;
}
async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('regression guard: ' + label)), 3000);
    })]);
  } finally { clearTimeout(timer); }
}
async function cooperativeTurns() {
  // A single key batch and the first yielded ID each have one setImmediate.
  // Four turns let concurrent callers reach the already-entered cold wait;
  // cancellation itself is checked while the explicit store gate stays closed.
  for (let index = 0; index < 4; index++) await turn();
}
function pagesFor(generation, kind, pages) {
  return new Map(pages.map(page => {
    const bytes = generation.pages.get(kind)[page]; assert(bytes);
    return [page, bytes];
  }));
}
async function collect(reader, options = {}) {
  const iterator = reader.termIdBatches([['w|cat']], { batchSize: 1, ...options }), ids = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) return { ids, stats: next.value };
    ids.push(...next.value);
  }
}
function gatedReader(kind, generation = built, onFirstRead) {
  const entered = deferred(), gate = deferred(), requests = [], allReads = [], state = { gateEntered: false };
  const reader = new PostingReader(generation.manifest, {
    async readPages(name, readKind, pages) {
      assert.equal(name, generation.manifest.generation);
      allReads.push({ kind: readKind, pages: [...pages] });
      if (readKind === kind) {
        requests.push([...pages]);
        if (requests.length === 1) {
          onFirstRead?.(); state.gateEntered = true; entered.resolve(); await gate.promise;
        }
      }
      return pagesFor(generation, readKind, pages);
    },
  });
  return { reader, entered, gate, requests, allReads, state };
}
function capture(cancelled, active, noSignal, f) {
  return { cancelled: cancelled.state, reason: cancelled.error, active: active.state,
    noSignal: noSignal.state, requests: f.requests.map(pages => [...pages]) };
}
function assertDetached(before, reason) {
  assert.equal(before.cancelled, 'rejected', 'cancelled waiter must settle while storage is still gated');
  assert.equal(before.reason, reason, 'cancellation preserves the caller-supplied reason object');
  assert.equal(before.active, 'pending'); assert.equal(before.noSignal, 'pending');
  assert.equal(before.requests.length, 1, 'all three consumers share the one cold transport');
}
function assertComplete(result) {
  assert.equal(result.state, 'fulfilled'); assert.equal(result.value.stats.complete, true);
  assert.deepEqual(result.value.ids, expected);
}

for (const kind of ['descriptors', 'postings', 'ids']) {
  test('an aborted optional ' + kind + ' waiter detaches before its shared cold fill returns', { timeout: 10000 }, async () => {
    const f = gatedReader(kind), controller = new AbortController(), reason = new Error('detach ' + kind);
    await f.reader.open();
    const cancelled = observe(collect(f.reader, { signal: controller.signal }));
    let active, noSignal, before;
    try {
      await bounded(f.entered.promise, 'enter ' + kind);
      active = observe(collect(f.reader, { signal: new AbortController().signal }));
      noSignal = observe(collect(f.reader));
      await cooperativeTurns();
      controller.abort(reason); await turn();
      before = capture(cancelled, active, noSignal, f);
    } finally {
      f.gate.resolve();
      await bounded(Promise.all([cancelled.done, active?.done, noSignal?.done]), 'drain ' + kind);
    }
    assertDetached(before, reason); assert.equal(cancelled.error, reason);
    assertComplete(active); assertComplete(noSignal);
    const numbers = f.requests.flat();
    assert.equal(new Set(numbers).size, numbers.length, 'successful immutable pages are shared and retained');
    const reads = f.allReads.length, warm = await bounded(collect(f.reader), 'warm ' + kind);
    assert.equal(warm.stats.complete, true); assert.deepEqual(warm.ids, expected);
    assert.equal(f.allReads.length, reads, 'a fresh request reuses the completed fills');
  });

  test('a detached optional ' + kind + ' waiter preserves active fill failure and fresh retry', { timeout: 10000 }, async () => {
    const f = gatedReader(kind), controller = new AbortController();
    const reason = new Error('detach failed ' + kind), failure = new Error('temporary ' + kind + ' transport failure');
    await f.reader.open();
    const cancelled = observe(collect(f.reader, { signal: controller.signal }));
    let active, noSignal, before;
    try {
      await bounded(f.entered.promise, 'enter failed ' + kind);
      active = observe(collect(f.reader, { signal: new AbortController().signal }));
      noSignal = observe(collect(f.reader));
      await cooperativeTurns();
      controller.abort(reason); await turn();
      before = capture(cancelled, active, noSignal, f);
    } finally {
      if (f.state.gateEntered) f.gate.reject(failure); else f.gate.resolve();
      await bounded(Promise.all([cancelled.done, active?.done, noSignal?.done]), 'drain failed ' + kind);
    }
    assertDetached(before, reason); assert.equal(cancelled.error, reason);
    assert.equal(active.state, 'rejected'); assert.equal(active.error, failure);
    assert.equal(noSignal.state, 'rejected'); assert.equal(noSignal.error, failure);
    const retried = await bounded(collect(f.reader, { signal: new AbortController().signal }), 'retry ' + kind);
    assert.equal(retried.stats.complete, true); assert.deepEqual(retried.ids, expected);
    const failed = new Set(f.requests[0]), counts = new Map();
    for (const page of f.requests.flat()) counts.set(page, (counts.get(page) ?? 0) + 1);
    for (const [page, count] of counts) assert.equal(count, failed.has(page) ? 2 : 1);
    const reads = f.allReads.length, warm = await bounded(collect(f.reader), 'warm retry ' + kind);
    assert.equal(warm.stats.complete, true); assert.deepEqual(warm.ids, expected);
    assert.equal(f.allReads.length, reads);
  });
}

test('an aborted coverage waiter detaches from the shared midpoint ID-page fill', { timeout: 10000 }, async () => {
  const f = gatedReader('ids'), controller = new AbortController(), reason = new Error('detach midpoint ID');
  const cancelledChecker = await f.reader.rankCoverage({ text: 'cat', signal: controller.signal });
  const activeChecker = await f.reader.rankCoverage({ text: 'cat', signal: new AbortController().signal });
  const noSignalChecker = await f.reader.rankCoverage({ text: 'cat' });
  const cancelled = observe(cancelledChecker('b', 0));
  let active, noSignal, before;
  try {
    await bounded(f.entered.promise, 'enter midpoint ID');
    active = observe(activeChecker('b', 0)); noSignal = observe(noSignalChecker('b', 0));
    await cooperativeTurns();
    controller.abort(reason); await turn();
    before = capture(cancelled, active, noSignal, f);
  } finally {
    f.gate.resolve();
    await bounded(Promise.all([cancelled.done, active?.done, noSignal?.done]), 'drain midpoint ID');
  }
  assertDetached(before, reason); assert.equal(cancelled.error, reason);
  assert.deepEqual(before.requests, [[1]], 'the midpoint page is the gated rank-position read');
  assert.equal(active.state, 'fulfilled'); assert.equal(active.value, true);
  assert.equal(noSignal.state, 'fulfilled'); assert.equal(noSignal.value, true);
  assert.deepEqual(f.requests, [[1]], 'the shared midpoint also supplies the subsequent exact ID lookup');
  const reads = f.allReads.length, fresh = await f.reader.rankCoverage({ text: 'cat' });
  assert.equal(await bounded(fresh('b', 0), 'warm midpoint'), true); assert.equal(f.allReads.length, reads);
});

test('a synchronous ID-prefetch abort observes the later failed transport and permits retry', { timeout: 10000 }, async () => {
  const manyRows = Array.from({ length: 5 }, (_, index) => ({
    id: 'doc-' + index, names: [{ kind: 'title', text: 'cat' }],
  }));
  const generation = buildPostingGeneration(manyRows, {
    generation: 'optional-id-prefetch-wait', kinds: ['title'], chunkIds: 2, idsPerPage: 1,
  });
  const controller = new AbortController(), reason = new Error('abort inside ID prefetch');
  const failure = new Error('ID prefetch transport failed');
  const f = gatedReader('ids', generation, () => controller.abort(reason));
  await f.reader.open();
  const cancelled = observe(collect(f.reader, { batchSize: 5, signal: controller.signal }));
  let before;
  try {
    await bounded(f.entered.promise, 'enter ID prefetch'); await turn();
    before = { state: cancelled.state, error: cancelled.error, requests: f.requests.map(pages => [...pages]) };
  } finally {
    if (f.state.gateEntered) f.gate.reject(failure); else f.gate.resolve();
    await bounded(cancelled.done, 'drain cancelled ID prefetch');
    // All reader-owned page fills must observe rejection even though this caller
    // detached before the transport failed. Do not suppress unhandled rejections.
    await turn();
  }
  assert.equal(before.state, 'rejected', 'synchronous abort must settle before transport failure');
  assert.equal(before.error, reason); assert.equal(cancelled.error, reason);
  assert.deepEqual(before.requests, [[0, 1, 2, 3]]);
  const retried = await bounded(collect(f.reader, { batchSize: 5, signal: new AbortController().signal }), 'retry ID prefetch');
  assert.equal(retried.stats.complete, true); assert.deepEqual(retried.ids, manyRows.map(row => row.id));
  assert.deepEqual(f.requests, [[0, 1, 2, 3], [0, 1, 2, 3], [4]], 'failed pages retry once and the later page is not prefetched after abort');
  const reads = f.allReads.length, warm = await bounded(collect(f.reader, { batchSize: 5 }), 'warm ID prefetch');
  assert.equal(warm.stats.complete, true); assert.deepEqual(warm.ids, manyRows.map(row => row.id));
  assert.equal(f.allReads.length, reads);
});
