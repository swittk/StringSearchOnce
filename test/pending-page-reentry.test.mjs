import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration, PostingReader } from '../dist/index.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function within(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out: ' + label)), 2000);
    })]);
  } finally { clearTimeout(timer); }
}
const outcome = promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }));

for (const transportFails of [false, true]) {
  test('reentrant ID enumeration shares a pending batch through ' +
    (transportFails ? 'transport failure and retry' : 'one caller cancellation'), { timeout: 8000 }, async () => {
    const rows = [0, 1].map(index => ({ id: 'doc-' + index, names: [{ kind: 'title', text: 'alpha' }] }));
    const built = buildPostingGeneration(rows, { generation: 'reentrant-id-pages', kinds: ['title'], idsPerPage: 1 });
    const controller = new AbortController(), reason = { cancelled: 'outer-waiter' };
    const failure = new Error('shared transport failure'), entered = deferred(), gate = deferred(), reads = [];
    let released = false, reentered = false, nested, nestedOutcome, retry;
    const reader = new PostingReader(built.manifest, {
      async readPages(generation, kind, pages) {
        assert.equal(generation, built.manifest.generation);
        if (kind === 'ids') {
          reads.push([...pages]);
          if (!released) {
            if (!reentered) {
              reentered = true;
              nested = reader.idBatches();
              nestedOutcome = outcome(nested.next());
              controller.abort(reason);
              entered.resolve();
            }
            await gate.promise;
          }
        }
        return new Map(pages.map(page => [page, built.pages.get(kind)[page]]));
      },
    });
    const outer = reader.termIdBatches([['w|alpha']], { batchSize: 2, signal: controller.signal });
    const outerOutcome = outcome(outer.next());
    try {
      await within(entered.promise, 'store reentry');
      const cancelled = await within(outerOutcome, 'cancelled caller before transport release');
      assert.equal(cancelled.ok, false); assert.equal(cancelled.error, reason);
      assert.deepEqual(reads, [[0, 1]], 'Both pages must be registered before the store reenters');
      released = true;
      if (transportFails) gate.reject(failure); else gate.resolve();
      const first = await within(nestedOutcome, 'active enumeration');
      if (transportFails) {
        assert.equal(first.ok, false); assert.equal(first.error, failure);
        retry = reader.idBatches();
        for (const row of rows) {
          const next = await within(retry.next(), 'retry page');
          assert.equal(next.done, false); assert.deepEqual(next.value, [row.id]);
        }
        assert.equal((await within(retry.next(), 'retry completion')).done, true);
        assert.deepEqual(reads, [[0, 1], [0, 1]], 'A failed shared batch is retried once');
      } else {
        assert.equal(first.ok, true); assert.equal(first.value.done, false);
        assert.deepEqual(first.value.value, [rows[0].id]);
        const second = await within(nested.next(), 'second shared page');
        assert.equal(second.done, false); assert.deepEqual(second.value, [rows[1].id]);
        assert.equal((await within(nested.next(), 'shared enumeration completion')).done, true);
        assert.deepEqual(reads, [[0, 1]]);
      }
    } finally {
      // Resolving an unused gate is safe even when entry itself timed out.
      released = true; gate.resolve();
      await within(Promise.allSettled([outerOutcome, nestedOutcome]), 'pending cleanup');
      await within(Promise.allSettled([outer.return(), nested?.return(), retry?.return()]), 'iterator cleanup');
      reader.clearCache();
    }
  });
}
