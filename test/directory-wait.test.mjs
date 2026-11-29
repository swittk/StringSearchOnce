import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration, PostingReader } from '../dist/index.js';
import { buildFuzzyIndex, FuzzyReader } from '../dist/fuzzy.js';

const rows = Array.from({ length: 12 }, (_, i) => ({
  id: 'doc-' + String(i).padStart(2, '0'), names: [{ kind: 'title', text: 'key' + i }],
}));
rows.push({ id: 'target', names: [{ kind: 'title', text: 'a b' }] });
const built = buildPostingGeneration(rows, {
  generation: 'directory-wait', kinds: ['title'], metadataPageBytes: 8,
});
assert(built.manifest.directoryPages > 4);
const pagesFor = (kind, pages) => new Map(pages.map(page => [page, built.pages.get(kind)[page]]));
const tick = () => new Promise(resolve => setImmediate(resolve));
async function enumerate(reader, signal) {
  const found = [];
  for await (const batch of reader.termIdBatches([['w|key0']], { signal })) found.push(...batch);
  return found;
}

test('optional directory waiters detach before a later stalled batch while the shared fill survives', async () => {
  for (const mode of ['coverage', 'terms']) {
    const controller = new AbortController(), reason = new Error('cancel ' + mode);
    controller.signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true });
    let release, entered, calls = 0, cancelled = false;
    const gate = new Promise(resolve => { release = resolve; });
    const stalled = new Promise(resolve => { entered = resolve; });
    const directoryPages = [];
    const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
      if (kind === 'directory') {
        calls++; directoryPages.push(...pages);
        if (calls === 1) controller.abort(reason);
        if (calls === 2) { entered(); await gate; }
      }
      return pagesFor(kind, pages);
    } });
    const pending = (mode === 'coverage'
      ? reader.rankCoverage({ text: 'key0', signal: controller.signal })
      : enumerate(reader, controller.signal))
      .then(() => assert.fail('cancelled optional request completed'), error => {
        assert.equal(error, reason); cancelled = true;
      });
    await stalled;
    const survivor = reader.open();
    await tick();
    const cancelledWhileLoading = cancelled;
    release();
    await Promise.all([pending, survivor]);
    assert.equal(cancelledWhileLoading, true, mode);
    assert.deepEqual(await enumerate(reader, new AbortController().signal), ['doc-00']);
    const covered = await reader.rankCoverage({ text: 'key0', signal: new AbortController().signal });
    assert.equal(await covered('doc-00', 0), true);
    assert.deepEqual(directoryPages, Array.from({ length: built.manifest.directoryPages }, (_, i) => i));
  }
});

test('a failed directory fill is observed after all optional waiters cancel and a fresh request retries', async () => {
  const controllers = [new AbortController(), new AbortController()];
  const reasons = controllers.map((_, i) => new Error('cancel directory waiter ' + i));
  const failure = new Error('directory storage unavailable');
  let fail, entered, attempts = 0;
  const gate = new Promise((_, reject) => { fail = reject; });
  const stalled = new Promise(resolve => { entered = resolve; });
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    if (kind === 'directory') {
      if (pages[0] === 0) attempts++;
      if (attempts === 1 && pages[0] === 4) { entered(); await gate; }
    }
    return pagesFor(kind, pages);
  } });
  const cancelled = [false, false];
  const pending = [
    reader.rankCoverage({ text: 'key0', signal: controllers[0].signal }),
    enumerate(reader, controllers[1].signal),
  ].map((promise, i) => promise.then(() => assert.fail('cancelled request completed'), error => {
    assert.equal(error, reasons[i]); cancelled[i] = true;
  }));
  await stalled;
  controllers.forEach((controller, i) => controller.abort(reasons[i]));
  await tick();
  const cancelledWhileLoading = [...cancelled];
  fail(failure);
  await Promise.all(pending);
  await tick();
  assert.deepEqual(cancelledWhileLoading, [true, true]);
  assert.deepEqual(await enumerate(reader, new AbortController().signal), ['doc-00']);
  assert.equal(attempts, 2);
  const covered = await reader.rankCoverage({ text: 'key0' });
  assert.equal(await covered('doc-00', 0), true);
  assert.equal(attempts, 2);
});

test('directory load state is installed before a storage callback reenters open', async () => {
  let release, entered, reentrant, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const directoryPages = [];
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    if (kind === 'directory') {
      directoryPages.push(...pages);
      if (++calls === 1) { reentrant = reader.open(); entered(); await gate; }
    }
    return pagesFor(kind, pages);
  } });
  const pending = reader.rankCoverage({ text: 'key0', signal: new AbortController().signal });
  await started;
  release();
  const [covered] = await Promise.all([pending, reentrant]);
  assert(reentrant);
  assert.equal(await covered('doc-00', 0), true);
  assert.deepEqual(directoryPages, Array.from({ length: built.manifest.directoryPages }, (_, i) => i));
});

test('fuzzy-only multiword search cancels its native directory wait without cancelling a survivor', async () => {
  const sidecar = buildFuzzyIndex(rows, built.manifest), controller = new AbortController();
  const reason = new Error('cancel fuzzy native directory wait');
  let release, entered, calls = 0, cancelled = false, sourceCalls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const stalled = new Promise(resolve => { entered = resolve; });
  const directoryPages = [];
  const sidecarStore = { async readPages(_generation, pages) {
    return new Map(pages.map(page => [page, sidecar.pages[page]]));
  } };
  const reader = new FuzzyReader(built.manifest, { async readPages(_generation, kind, pages) {
    if (kind === 'directory') {
      calls++; directoryPages.push(...pages);
      if (calls === 1) controller.abort(reason);
      if (calls === 2) { entered(); await gate; }
    }
    return pagesFor(kind, pages);
  } }, sidecar.manifest, sidecarStore);
  const request = {
    text: 'a b', scope: 'multiword', radius: 0, activation: 'always',
    getId: value => value.id, getNames: value => value.names,
    fetchSources: async ids => { sourceCalls++; return rows.filter(value => ids.includes(value.id)); },
  };
  await reader.open();
  const pending = reader.search({ ...request, signal: controller.signal })
    .then(() => assert.fail('cancelled fuzzy request completed'), error => {
      assert.equal(error, reason); cancelled = true;
    });
  await stalled;
  const survivor = reader.search({ ...request, signal: new AbortController().signal });
  await tick();
  const cancelledWhileLoading = cancelled, sourcesWhileLoading = sourceCalls;
  release();
  const [, result] = await Promise.all([pending, survivor]);
  assert.equal(cancelledWhileLoading, true);
  assert.equal(sourcesWhileLoading, 0);
  assert(result.complete); assert.deepEqual(result.results.map(hit => hit.object.id), ['target']);
  assert.deepEqual(directoryPages, Array.from({ length: built.manifest.directoryPages }, (_, i) => i));
  const failure = new Error('POSTING_CURSOR_LIMIT');
  const failedReader = new FuzzyReader(built.manifest, { async readPages() { throw failure; } },
    sidecar.manifest, sidecarStore);
  await assert.rejects(failedReader.search({ ...request, signal: new AbortController().signal }),
    error => error === failure);
});
