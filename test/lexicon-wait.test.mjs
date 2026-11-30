import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration, PostingReader } from '../dist/index.js';

// Existing optional-io fixture shape: twelve immutable words in separate pages.
const rows = Array.from({ length: 12 }, (_, i) => ({
  id: 'doc-' + String(i).padStart(2, '0'), names: [{ kind: 'title', text: 'key' + i }],
}));
const built = buildPostingGeneration(rows, {
  generation: 'lexicon-wait-regression', kinds: ['title'], metadataPageBytes: 8,
});
const keys = rows.map(row => 'w|' + row.names[0].text);
const expected = rows.map(row => row.id);
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function observe(promise) {
  const outcome = { state: 'pending' };
  outcome.done = promise.then(value => { outcome.state = 'fulfilled'; outcome.value = value; },
    error => { outcome.state = 'rejected'; outcome.error = error; });
  return outcome;
}
async function collect(reader, options = {}) {
  const iterator = reader.termIdBatches([keys], options), ids = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) return { ids, stats: next.value };
    ids.push(...next.value);
  }
}
function stalledReader() {
  const entered = deferred(), gate = deferred(), lexiconReads = [];
  let idReads = 0;
  const reader = new PostingReader(built.manifest, {
    async readPages(generation, kind, pages) {
      assert.equal(generation, built.manifest.generation);
      if (kind === 'lexicon') {
        lexiconReads.push([...pages]);
        if (lexiconReads.length === 1) { entered.resolve(); await gate.promise; }
      }
      if (kind === 'ids') idReads += pages.length;
      return new Map(pages.map(page => {
        const bytes = built.pages.get(kind)[page]; assert(bytes);
        return [page, bytes];
      }));
    },
  });
  return { reader, entered, gate, lexiconReads, get idReads() { return idReads; } };
}

test('an aborted exact-key waiter detaches before a stalled shared lexicon fill returns', { timeout: 10000 }, async () => {
  const f = stalledReader(), controller = new AbortController();
  const reason = new Error('detach exact-key waiter');
  await f.reader.open();
  const cancelled = observe(collect(f.reader, { signal: controller.signal }));
  let survivor, beforeRelease;
  try {
    await f.entered.promise;
    survivor = observe(collect(f.reader)); // The no-signal waiter remains active.
    await turn();
    controller.abort(reason); await turn();
    beforeRelease = { cancelled: cancelled.state, error: cancelled.error, survivor: survivor.state,
      reads: f.lexiconReads.length, idReads: f.idReads };
  } finally {
    f.gate.resolve();
    await Promise.all([cancelled.done, survivor?.done]);
  }
  assert.equal(beforeRelease.cancelled, 'rejected', 'abort must settle while the lexicon gate is still closed');
  assert.equal(beforeRelease.error, reason);
  assert.equal(beforeRelease.survivor, 'pending', 'cancelling one waiter must not settle the active caller');
  assert.equal(beforeRelease.reads, 1); assert.equal(beforeRelease.idReads, 0);
  assert.equal(cancelled.error, reason);
  assert.equal(survivor.state, 'fulfilled'); assert(survivor.value.stats.complete);
  assert.deepEqual(survivor.value.ids, expected);
  const readPages = f.lexiconReads.flat();
  assert.equal(f.lexiconReads[0].length, 4);
  assert.equal(readPages.length, keys.length); assert.equal(new Set(readPages).size, keys.length);
  assert(f.lexiconReads.every(pages => pages.length <= 4));
  const reads = f.lexiconReads.length;
  const warm = await collect(f.reader);
  assert(warm.stats.complete); assert.deepEqual(warm.ids, expected);
  assert.equal(f.lexiconReads.length, reads, 'the completed reader-owned fill remains reusable');
});

test('a detached exact-key waiter preserves active fill failure and a fresh request can retry', { timeout: 10000 }, async () => {
  const f = stalledReader(), controller = new AbortController();
  const reason = new Error('detach before fill failure'), failure = new Error('temporary lexicon storage failure');
  await f.reader.open();
  const cancelled = observe(collect(f.reader, { signal: controller.signal }));
  let survivor, beforeFailure;
  try {
    await f.entered.promise;
    survivor = observe(collect(f.reader));
    await turn();
    controller.abort(reason); await turn();
    beforeFailure = { cancelled: cancelled.state, error: cancelled.error,
      survivor: survivor.state, reads: f.lexiconReads.length, idReads: f.idReads };
  } finally {
    // The generation bytes remain valid and immutable; only one transport fails.
    f.gate.reject(failure);
    await Promise.all([cancelled.done, survivor?.done]);
  }
  assert.equal(beforeFailure.cancelled, 'rejected', 'abort must precede even a later shared fill failure');
  assert.equal(beforeFailure.error, reason); assert.equal(beforeFailure.survivor, 'pending');
  assert.equal(beforeFailure.reads, 1); assert.equal(beforeFailure.idReads, 0);
  assert.equal(cancelled.error, reason);
  assert.equal(survivor.state, 'rejected'); assert.equal(survivor.error, failure);
  const retried = await collect(f.reader, { signal: new AbortController().signal });
  assert(retried.stats.complete); assert.deepEqual(retried.ids, expected);
  const failedPages = new Set(f.lexiconReads[0]), counts = new Map();
  for (const page of f.lexiconReads.flat()) counts.set(page, (counts.get(page) ?? 0) + 1);
  assert.equal(failedPages.size, 4); assert.equal(counts.size, keys.length);
  for (const [page, count] of counts) assert.equal(count, failedPages.has(page) ? 2 : 1);
  const reads = f.lexiconReads.length;
  const warm = await collect(f.reader);
  assert(warm.stats.complete); assert.deepEqual(warm.ids, expected); assert.equal(f.lexiconReads.length, reads);
});

test('a synchronous store abort still observes a later failed prefetched lexicon fill and permits retry', { timeout: 10000 }, async () => {
  const controller = new AbortController(), entered = deferred(), gate = deferred();
  const reason = new Error('abort during lexicon prefetch'), failure = new Error('prefetched transport failed');
  const lexiconReads = []; let idReads = 0;
  const reader = new PostingReader(built.manifest, {
    async readPages(generation, kind, pages) {
      assert.equal(generation, built.manifest.generation);
      if (kind === 'lexicon') {
        lexiconReads.push([...pages]);
        if (lexiconReads.length === 1) {
          // This happens inside startPageReads, before exactMany attaches its
          // decoded-page waiters. No active caller will observe the later failure.
          controller.abort(reason); entered.resolve(); await gate.promise;
        }
      }
      if (kind === 'ids') idReads += pages.length;
      return new Map(pages.map(page => {
        const bytes = built.pages.get(kind)[page]; assert(bytes);
        return [page, bytes];
      }));
    },
  });
  await reader.open();
  const cancelled = observe(collect(reader, { signal: controller.signal }));
  let beforeFailure;
  try {
    await entered.promise; await turn();
    beforeFailure = { state: cancelled.state, error: cancelled.error, reads: lexiconReads.length, idReads };
  } finally {
    gate.reject(failure); await cancelled.done;
    // Drain the failed reader-owned fill before retrying. The test runner will
    // report any unhandled rejection; do not install a listener that suppresses it.
    await turn();
  }
  assert.equal(beforeFailure.state, 'rejected', 'synchronous cancellation must settle before the transport failure');
  assert.equal(beforeFailure.error, reason); assert.equal(cancelled.error, reason);
  assert.equal(beforeFailure.reads, 1); assert.equal(beforeFailure.idReads, 0);
  const retried = await collect(reader, { signal: new AbortController().signal });
  assert(retried.stats.complete); assert.deepEqual(retried.ids, expected);
  const failedPages = new Set(lexiconReads[0]), counts = new Map();
  for (const page of lexiconReads.flat()) counts.set(page, (counts.get(page) ?? 0) + 1);
  assert.equal(failedPages.size, 4); assert.equal(counts.size, keys.length);
  for (const [page, count] of counts) assert.equal(count, failedPages.has(page) ? 2 : 1);
  const reads = lexiconReads.length, warm = await collect(reader);
  assert(warm.stats.complete); assert.deepEqual(warm.ids, expected); assert.equal(lexiconReads.length, reads);
});
