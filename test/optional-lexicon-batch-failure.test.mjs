import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { buildPostingGeneration, PostingReader } from '../dist/index.js';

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
async function turns() { for (let index = 0; index < 4; index++) await turn(); }
const row = (id, text) => ({ id, names: [{ kind: 'title', text }] });
let generation = 0;
function fixture(rows, options = {}) {
  const original = buildPostingGeneration(rows, {
    generation: 'optional-lexicon-batch-' + ++generation, kinds: ['title'], idsPerPage: 1, chunkIds: 2,
  });
  // Repage valid generated metadata into one term per leaf. This gives each
  // gated key its own real immutable page without changing any posting entry.
  const terms = original.pages.get('lexicon').flatMap(bytes => JSON.parse(inflateRawSync(bytes).toString('utf8')));
  const encode = value => deflateRawSync(Buffer.from(JSON.stringify(value)));
  const pages = new Map(original.pages);
  pages.set('lexicon', terms.map(term => encode([term])));
  pages.set('directory', [encode(terms.map((term, number) => [term[0], number]))]);
  const manifest = { ...original.manifest, lexiconPages: terms.length, directoryPages: 1 };
  const byKey = new Map(terms.map((term, number) => [term[0], number]));
  assert.equal(terms.length, manifest.terms);
  assert([...pages.values()].flat().reduce((sum, bytes) => sum + bytes.byteLength, 0) < 65536);
  const state = { activeReads: 0, requests: [], prefixes: [], onRead: undefined, onPrefix: undefined };
  const reader = new PostingReader(manifest, {
    async readPages(name, kind, numbers) {
      assert.equal(name, manifest.generation);
      state.requests.push({ kind, pages: [...numbers] }); state.activeReads++;
      try {
        await state.onRead?.(kind, numbers);
        return new Map(numbers.map(number => {
          const bytes = pages.get(kind)[number]; assert(bytes); return [number, bytes];
        }));
      } finally { state.activeReads--; }
    },
  }, options);
  // Observe real prefix operations so cleanup joins expansions that outlive an
  // optional fatal rejection; the original Promise and behavior are unchanged.
  const prefix = reader.prefix.bind(reader);
  reader.prefix = (...args) => {
    const promise = prefix(...args), result = observe(promise);
    const entry = { term: args[0], ...result }; state.prefixes.push(entry);
    result.done.then(() => {
      entry.state = result.state; entry.value = result.value; entry.error = result.error;
      state.onPrefix?.(entry);
    });
    return promise;
  };
  return { reader, rows, state, page(key) { assert(byKey.has(key), key); return byKey.get(key); } };
}
async function collect(reader, keys, options = {}) {
  const iterator = reader.termIdBatches([keys], { batchSize: 2, ...options }), ids = [];
  for (let pull = 0; pull <= reader.manifest.documents; pull++) {
    const next = await iterator.next();
    if (next.done) return { ids, stats: next.value };
    ids.push(...next.value);
  }
  assert.fail('enumeration exceeded fixture documents');
}
function ordinary(f, text) {
  return f.reader.search({ text, limit: 10,
    fetchSources: async ids => f.rows.filter(item => ids.includes(item.id)),
    getId: item => item.id, getNames: item => item.names });
}
async function drain(f, observations, label) {
  await bounded(Promise.all(observations.filter(Boolean).map(item => item.done)), label + ' callers');
  await bounded(Promise.all(f.state.prefixes.map(item => item.done)), label + ' prefix operations');
  await turn();
  assert.equal(f.state.activeReads, 0, 'all store callbacks finish before cleanup');
}
async function close(f, observations, releases) {
  for (const release of releases) release();
  try { await drain(f, observations, 'cleanup'); }
  finally { f.reader.clearCache(); }
}
function gatePages(f, heldKey, failedKey, failure) {
  const entered = deferred(), failed = deferred(), gate = deferred();
  const heldPage = f.page(heldKey), failedPage = failedKey === undefined ? undefined : f.page(failedKey);
  let holding = false, failedOnce = false;
  if (failedPage !== undefined) assert.notEqual(heldPage, failedPage);
  f.state.onRead = async (kind, numbers) => {
    if (kind !== 'lexicon') return;
    if (numbers.includes(heldPage) && !holding) {
      holding = true; entered.resolve(); await gate.promise;
    }
    if (failedPage !== undefined && numbers.includes(failedPage) && !failedOnce) {
      failedOnce = true; failed.resolve(); throw failure;
    }
  };
  return { entered, failed, heldPage, failedPage,
    release(reason) { if (reason !== undefined && holding) gate.reject(reason); else gate.resolve(); },
    heldReads() { return f.state.requests.filter(read => read.kind === 'lexicon' && read.pages.includes(heldPage)).length; },
  };
}

const exactCases = [
  { name: 'optional exact-key batches reject before an unrelated shared lexicon success', coverage: false, lateFailure: false },
  { name: 'optional exact-key batches keep the first failure before a later shared lexicon failure', coverage: false, lateFailure: true },
  { name: 'optional substring coverage rejects before an unrelated shared lexicon fill', coverage: true, lateFailure: false },
];
for (const scenario of exactCases) test(scenario.name, { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'xcatx xdogx'), row('b', 'other')]);
  const failure = { exactStorage: scenario.name }, late = { laterSharedStorage: true };
  const g = gatePages(f, 'g3|cat', 'g3|dog', failure), operations = [];
  let shared, subject, before;
  const release = () => g.release(scenario.lateFailure ? late : undefined);
  try {
    await bounded(f.reader.open(), 'open exact fixture');
    shared = observe(collect(f.reader, ['g3|cat'])); operations.push(shared);
    await bounded(g.entered.promise, 'shared exact page entered');
    if (scenario.coverage) {
      const checker = await bounded(f.reader.rankCoverage({ text: 'cat dog' }), 'create substring coverage');
      subject = observe(checker('a', 3));
    } else subject = observe(collect(f.reader, ['g3|cat', 'g3|dog']));
    operations.push(subject);
    try {
      await bounded(g.failed.promise, 'exact sibling failure'); await turns();
      before = { state: subject.state, error: subject.error, shared: shared.state };
    } finally {
      release(); await drain(f, operations, 'exact failure');
    }
    assert.equal(before.state, 'rejected', 'optional exact batch must reject while the shared page is still gated');
    assert.equal(before.error, failure); assert.equal(before.shared, 'pending');
    assert.equal(subject.error, failure, 'later failures cannot replace the first optional error');
    if (scenario.lateFailure) { assert.equal(shared.state, 'rejected'); assert.equal(shared.error, late); }
    else { assert.equal(shared.state, 'fulfilled'); assert.deepEqual(shared.value.ids, ['a']); }
    assert.equal(g.heldReads(), 1, 'the two consumers share the cold immutable page');
    const retried = await bounded(collect(f.reader, ['g3|cat', 'g3|dog']), 'retry exact pages');
    assert.deepEqual(retried.ids, ['a']); assert.equal(retried.stats.complete, true);
    const reads = f.state.requests.length;
    const warm = await bounded(collect(f.reader, ['g3|cat', 'g3|dog']), 'warm exact pages');
    assert.deepEqual(warm.ids, ['a']); assert.equal(f.state.requests.length, reads);
  } finally { await close(f, operations, [release]); }
});

test('ordinary substring lookup preserves the pending lexicon callback lifetime', { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'xcatx xdogx'), row('b', 'other')]), failure = { ordinaryExactStorage: true };
  const g = gatePages(f, 'g3|cat', 'g3|dog', failure), operations = [];
  let before;
  try {
    await bounded(f.reader.open(), 'open ordinary exact fixture');
    const shared = observe(collect(f.reader, ['g3|cat'])); operations.push(shared);
    await bounded(g.entered.promise, 'ordinary shared exact page entered');
    const subject = observe(ordinary(f, 'cat dog')); operations.push(subject);
    try {
      await bounded(g.failed.promise, 'ordinary exact sibling failure'); await turns();
      before = { state: subject.state, shared: shared.state, active: f.state.activeReads };
    } finally { g.release(); await drain(f, operations, 'ordinary exact failure'); }
    assert.equal(before.state, 'pending', 'ordinary exact failure must wait for every started callback');
    assert.equal(before.shared, 'pending'); assert.equal(before.active, 1);
    assert.equal(subject.state, 'rejected'); assert.equal(subject.error, failure);
    assert.equal(shared.state, 'fulfilled'); assert.deepEqual(shared.value.ids, ['a']);
  } finally { await close(f, operations, [() => g.release()]); }
});

test('optional word-prefix coverage rejects a fatal error before a shared expansion settles', { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'cat middle dog'), row('b', 'other')]), failure = { optionalPrefixStorage: true };
  const g = gatePages(f, 'w|cat', 'w|dog', failure), operations = [];
  let before;
  try {
    await bounded(f.reader.open(), 'open optional prefix fixture');
    const shared = observe(collect(f.reader, ['w|cat'])); operations.push(shared);
    await bounded(g.entered.promise, 'shared prefix page entered');
    const checker = await bounded(f.reader.rankCoverage({ text: 'cat dog' }), 'create word-prefix coverage');
    const subject = observe(checker('a', 2)); operations.push(subject);
    try {
      await bounded(g.failed.promise, 'word-prefix sibling failure'); await turns();
      before = { state: subject.state, error: subject.error, shared: shared.state };
    } finally { g.release(); await drain(f, operations, 'word-prefix failure'); }
    assert.equal(before.state, 'rejected', 'optional prefix failure must settle while another expansion is gated');
    assert.equal(before.error, failure); assert.equal(before.shared, 'pending');
    assert.equal(subject.error, failure); assert.equal(shared.state, 'fulfilled');
    assert.equal(g.heldReads(), 1, 'the optional expansion shares the existing page fill');
    const retry = await bounded(f.reader.rankCoverage({ text: 'cat dog' }), 'new prefix checker');
    assert.equal(await bounded(retry('a', 2), 'retry prefix coverage'), true);
  } finally { await close(f, operations, [() => g.release()]); }
});

test('ordinary word-prefix lookup preserves the pending expansion callback lifetime', { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'cat middle dog'), row('b', 'other')]), failure = { ordinaryPrefixStorage: true };
  const g = gatePages(f, 'w|cat', 'w|dog', failure), operations = [];
  let before;
  try {
    await bounded(f.reader.open(), 'open ordinary prefix fixture');
    const shared = observe(collect(f.reader, ['w|cat'])); operations.push(shared);
    await bounded(g.entered.promise, 'ordinary shared prefix page entered');
    const subject = observe(ordinary(f, 'cat dog')); operations.push(subject);
    try {
      await bounded(g.failed.promise, 'ordinary prefix sibling failure'); await turns();
      before = { state: subject.state, shared: shared.state, active: f.state.activeReads };
    } finally { g.release(); await drain(f, operations, 'ordinary prefix failure'); }
    assert.equal(before.state, 'pending', 'ordinary prefix failure must wait for every started callback');
    assert.equal(before.shared, 'pending'); assert.equal(before.active, 1);
    assert.equal(subject.state, 'rejected'); assert.equal(subject.error, failure);
    assert.equal(shared.state, 'fulfilled'); assert.deepEqual(shared.value.ids, ['a']);
  } finally { await close(f, operations, [() => g.release()]); }
});

test('optional word-prefix recovery rejects a later fatal error while another group is stalled', { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'cat dog elk'), row('b', 'cater')], { maxMatchedTerms: 1 });
  const held = deferred(), gate = deferred(), fatalEntered = deferred(), fatalGate = deferred(), limited = deferred();
  const elk = f.page('w|elk'), dog = f.page('w|dog'), failure = { fatalAfterLimit: true }, operations = [];
  let holding = false, failing = false, before;
  f.state.onRead = async (kind, numbers) => {
    if (kind !== 'lexicon') return;
    if (numbers.includes(elk) && !holding) { holding = true; held.resolve(); await gate.promise; }
    if (numbers.includes(dog) && !failing) { failing = true; fatalEntered.resolve(); await fatalGate.promise; }
  };
  f.state.onPrefix = result => {
    if (result.term === 'w|cat' && result.state === 'rejected' && result.error === f.reader.matchedTermLimitError)
      limited.resolve(result.error);
  };
  try {
    await bounded(f.reader.open(), 'open limit recovery fixture');
    const shared = observe(collect(f.reader, ['w|elk'])); operations.push(shared);
    await bounded(held.promise, 'shared recovery page entered');
    const checker = await bounded(f.reader.rankCoverage({ text: 'cat dog elk' }), 'create recovering coverage');
    const subject = observe(checker('a', 2)); operations.push(subject);
    try {
      const limitError = await bounded(limited.promise, 'first group hit matched-term limit');
      assert.equal(limitError, f.reader.matchedTermLimitError);
      await bounded(fatalEntered.promise, 'fatal sibling entered');
      fatalGate.reject(failure); await turns();
      before = { state: subject.state, error: subject.error, shared: shared.state };
    } finally {
      fatalGate.resolve(); gate.resolve(); await drain(f, operations, 'recovery failure');
    }
    assert.equal(before.state, 'rejected', 'a recoverable limit must not hide a later terminal failure behind stalled work');
    assert.equal(before.error, failure); assert.equal(before.shared, 'pending');
    assert.equal(subject.error, failure); assert.equal(shared.state, 'fulfilled');
    const retry = await bounded(f.reader.rankCoverage({ text: 'cat dog elk' }), 'new recovering checker');
    assert.equal(await bounded(retry('a', 2), 'retry recovered complete groups'), true);
  } finally { await close(f, operations, [() => fatalGate.resolve(), () => gate.resolve()]); }
});

test('optional word-prefix limits preserve complete groups including empty groups', { timeout: 10000 }, async () => {
  for (const scenario of [
    { text: 'cat dog', second: 'cater', expected: true },
    { text: 'cat zzz', second: 'cater', expected: false },
    { text: 'cat dog', second: 'cater dogma', overflow: true },
  ]) {
    const f = fixture([row('a', 'cat dog'), row('b', scenario.second)], { maxMatchedTerms: 1 }), operations = [];
    try {
      const checker = await bounded(f.reader.rankCoverage({ text: scenario.text }), 'create limit checker');
      const subject = observe(checker('a', 2)); operations.push(subject);
      await bounded(subject.done, 'complete group recovery');
      assert(f.reader.matchedTermLimitError, 'the fixture must exceed a real prefix expansion limit');
      if (scenario.overflow) {
        assert.equal(subject.state, 'rejected'); assert.equal(subject.error, f.reader.matchedTermLimitError);
      } else {
        assert.equal(subject.state, 'fulfilled'); assert.equal(subject.value, scenario.expected);
      }
    } finally { await close(f, operations, []); }
  }
});

test('optional exact-key cancellation detaches without cancelling the shared lexicon fill', { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'xcatx xdogx'), row('b', 'other')]);
  const g = gatePages(f, 'g3|cat'), controller = new AbortController(), reason = Symbol('exact caller abort');
  const operations = []; let before;
  try {
    await bounded(f.reader.open(), 'open cancellation fixture');
    const shared = observe(collect(f.reader, ['g3|cat'])); operations.push(shared);
    await bounded(g.entered.promise, 'shared cancellation page entered');
    const subject = observe(collect(f.reader, ['g3|cat', 'g3|dog'], { signal: controller.signal })); operations.push(subject);
    try {
      await turns(); controller.abort(reason); await turns();
      before = { state: subject.state, error: subject.error, shared: shared.state };
    } finally { g.release(); await drain(f, operations, 'cancelled exact batch'); }
    assert.equal(before.state, 'rejected'); assert.equal(before.error, reason);
    assert.equal(before.shared, 'pending'); assert.equal(subject.error, reason);
    assert.equal(shared.state, 'fulfilled'); assert.deepEqual(shared.value.ids, ['a']);
    assert.equal(g.heldReads(), 1);
    const fresh = await bounded(collect(f.reader, ['g3|cat', 'g3|dog']), 'fresh after cancellation');
    assert.deepEqual(fresh.ids, ['a']); assert.equal(fresh.stats.complete, true);
  } finally { await close(f, operations, [() => g.release()]); }
});
