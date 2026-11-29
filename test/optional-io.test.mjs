import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration, PostingReader } from '../dist/index.js';

const row = (id, text) => ({ id, names: [{ kind: 'title', text }] });
const generation = (rows, options = {}) =>
  buildPostingGeneration(rows, { generation: 'optional-io', kinds: ['title'], ...options });
const pagesFor = (built, kind, pages) => new Map(pages.map(page => [page, built.pages.get(kind)[page]]));
const directoryBudget = async built => {
  const probe = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    return pagesFor(built, kind, pages);
  } });
  await probe.open();
  return Math.max(1024, probe.counters.directoryBytes, probe.counters.directoryEstimatedBytes);
};

test('exact-key batches retain decoded results with directory-only decoded and tiny page caches', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => row('doc-' + String(i).padStart(2, '0'), 'key' + i));
  const built = generation(rows, { metadataPageBytes: 8 });
  const lexiconBudget = await directoryBudget(built);
  for (const budget of [0, 1]) {
    const reads = []; let activePages = 0, peakPages = 0;
    const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
      if (kind === 'lexicon') {
        reads.push(...pages); activePages += pages.length; peakPages = Math.max(peakPages, activePages);
        try { await new Promise(resolve => setImmediate(resolve)); return pagesFor(built, kind, pages); }
        finally { activePages -= pages.length; }
      }
      return pagesFor(built, kind, pages);
    } }, { pageCacheBytes: budget, chunkCacheBytes: budget, idCacheBytes: budget, maxLexiconBytes: lexiconBudget + budget });
    const found = [], keys = [...rows].reverse().map(value => 'w|' + value.names[0].text);
    for await (const batch of reader.termIdBatches([keys])) found.push(...batch);
    assert.deepEqual(found, rows.map(value => value.id));
    assert.equal(reads.length, 12); assert.equal(new Set(reads).size, 12);
    assert(peakPages <= 4); assert.equal(activePages, 0);
    assert.equal(reader.cacheUsage().lexicon, 0);
  }
});

test('batched exact resolution preserves term order and normal-before-case entries', async () => {
  const rows = [];
  for (const prefix of ['a', 'b', 'c']) {
    for (const letter of 'abcdefghijklmnopqrstuvwxyz') rows.push(row('normal-' + prefix + letter, prefix + letter));
    rows.push(row('case-' + prefix, prefix + 'J\u030c'));
  }
  const built = generation(rows, { metadataPageBytes: 64 });
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    return pagesFor(built, kind, pages);
  } }, { pageCacheBytes: 0, chunkCacheBytes: 0, idCacheBytes: 0, maxLexiconBytes: await directoryBudget(built) });
  await reader.open();
  // Internal result slots retain order even if a shared case page is processed first.
  const keys = ['g2|cj', 'g2|aj', 'g2|bj', 'g2|cj', 'g2|zz'];
  const entries = await reader.exactMany(keys, true);
  assert.deepEqual(entries.map(group => group.map(entry => entry[0])),
    keys.map(key => key === 'g2|zz' ? [] : [key, 'x|' + key]));
  const byId = new Map(rows.map(value => [value.id, value]));
  const result = await reader.search({ text: 'J\u030c', caseSensitive: true, limit: 10,
    getId: value => value.id, getNames: value => value.names,
    fetchSources: async ids => ids.map(id => byId.get(id)) });
  assert.deepEqual(result.results.map(hit => hit.object.id), ['case-a', 'case-b', 'case-c']);
});

test('optional exact-key reads stop before a later lexicon batch after abort', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => row('doc-' + String(i).padStart(2, '0'), 'key' + i));
  const built = generation(rows, { metadataPageBytes: 8 }), controller = new AbortController();
  const reason = new Error('stop later lexicon reads'), reads = [];
  let interrupted = false, yielded = 0, idReads = 0;
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    if (kind === 'lexicon') {
      reads.push(...pages);
      if (!interrupted) { interrupted = true; controller.abort(reason); }
      await new Promise(resolve => setImmediate(resolve));
    }
    if (kind === 'ids') idReads += pages.length;
    return pagesFor(built, kind, pages);
  } }, { pageCacheBytes: 0, chunkCacheBytes: 0, idCacheBytes: 0, maxLexiconBytes: await directoryBudget(built) });
  const keys = rows.map(value => 'w|' + value.names[0].text);
  await assert.rejects(async () => {
    for await (const _batch of reader.termIdBatches([keys], { signal: controller.signal })) yielded++;
  }, error => error === reason);
  assert.equal(reads.length, 4); assert.equal(yielded, 0); assert.equal(idReads, 0);
  const survivor = [];
  for await (const batch of reader.termIdBatches([keys])) survivor.push(...batch);
  assert.deepEqual(survivor, rows.map(value => value.id));
});

test('all optional yield paths stop before a later ID-page batch after abort', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => row('doc-' + i, 'cat'));
  const built = generation(rows, { idsPerPage: 1 });
  for (const [groups, minimumGroups, batchSize] of [
    [[['w|cat']], 1, 5], [[['w|cat'], []], 1, 5], [[['w|cat']], 1, 64],
  ]) {
    const controller = new AbortController(), reason = new Error('stop later ID reads');
    const requests = []; let interrupted = false, yielded = 0;
    const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
      if (kind === 'ids') {
        requests.push([...pages]);
        if (!interrupted) { interrupted = true; controller.abort(reason); }
        await new Promise(resolve => setImmediate(resolve));
      }
      return pagesFor(built, kind, pages);
    } });
    await assert.rejects(async () => {
      for await (const _batch of reader.termIdBatches(groups,
        { minimumGroups, batchSize, signal: controller.signal })) yielded++;
    }, error => error === reason);
    assert.equal(yielded, 0); assert.deepEqual(requests, [[0, 1, 2, 3]]);
    const survivor = [];
    for await (const batch of reader.termIdBatches(groups, { minimumGroups, batchSize })) survivor.push(...batch);
    assert.deepEqual(survivor, rows.map(value => value.id));
    assert.deepEqual(requests, [[0, 1, 2, 3], [4]], 'completed immutable pages remain reusable');
  }
});


test('coverage prefix, fallback and case-key scans stop before later lexicon reads after abort', async () => {
  for (const spec of [
    { label: 'name prefix', text: 'cat', tier: 1 },
    { label: 'word prefix', text: 'cat', tier: 2 },
    { label: 'overflow fallback', text: 'cat', tier: 1, maxMatchedTerms: 1, abortAt: 3 },
    { label: 'case exact', text: 'J\u030c', tier: 0, caseSensitive: true, exact: true },
    { label: 'case prefix', text: 'J\u030c', tier: 1, caseSensitive: true },
  ]) {
    const rows = ['alpha', 'beta', 'gamma', 'delta'].map((suffix, i) =>
      row(String.fromCharCode(97 + i), spec.text + (spec.exact ? '' : ' ' + suffix)));
    const built = generation(rows, { metadataPageBytes: 8, idsPerPage: 1 });
    const controller = new AbortController(), reason = new Error(spec.label), reads = [];
    const abortAt = spec.abortAt ?? 1;
    const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
      if (kind === 'lexicon') {
        reads.push(...pages);
        if (reads.length === abortAt) controller.abort(reason);
        await new Promise(resolve => setImmediate(resolve));
      }
      return pagesFor(built, kind, pages);
    } }, { maxMatchedTerms: spec.maxMatchedTerms });
    const options = { text: spec.text, caseSensitive: spec.caseSensitive };
    const covered = await reader.rankCoverage({ ...options, signal: controller.signal });
    await assert.rejects(covered('a', spec.tier), error => error === reason, spec.label);
    assert.equal(reads.length, abortAt, spec.label);
    const fresh = await reader.rankCoverage(options);
    assert.equal(await fresh('a', spec.tier), true, 'a fresh checker reuses completed immutable reads');
  }
});

test('coverage ID positioning stops before the next binary-search page after abort', async () => {
  const rows = ['a', 'b', 'c', 'd'].map(id => row(id, 'cat'));
  const built = generation(rows, { idsPerPage: 1 });
  const controller = new AbortController(), reason = new Error('stop ID positioning'), reads = [];
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    if (kind === 'ids') {
      reads.push([...pages]);
      if (reads.length === 1) controller.abort(reason);
      await new Promise(resolve => setImmediate(resolve));
    }
    return pagesFor(built, kind, pages);
  } });
  const covered = await reader.rankCoverage({ text: 'cat', signal: controller.signal });
  await assert.rejects(covered('a', 0), error => error === reason);
  assert.deepEqual(reads, [[2]]);
  const fresh = await reader.rankCoverage({ text: 'cat' });
  assert.equal(await fresh('a', 0), true);
  assert.deepEqual(reads, [[2], [1], [0]], 'the completed midpoint page remains reusable');
});


test('optional cursor cancellation stops descriptor-to-chunk and chunk-to-ID continuations', async () => {
  const rows = [row('a', 'cat'), row('b', 'cat')];
  const built = generation(rows, { chunkIds: 2, idsPerPage: 1 });
  for (const consumer of ['batches', 'coverage']) for (const abortKind of ['descriptors', 'postings']) {
    const controller = new AbortController(), reason = new Error(consumer + ':' + abortKind);
    const reads = new Map();
    const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
      reads.set(kind, (reads.get(kind) ?? 0) + pages.length);
      if (kind === abortKind && !controller.signal.aborted) controller.abort(reason);
      await new Promise(resolve => setImmediate(resolve));
      return pagesFor(built, kind, pages);
    } });
    if (consumer === 'batches') {
      const iterator = reader.termIdBatches([['w|cat']], { batchSize: 1, signal: controller.signal });
      assert.deepEqual((await iterator.next()).value, ['a'], 'the lexicon supplies the first ordinal');
      assert.equal(reads.get('descriptors') ?? 0, 0);
      await assert.rejects(iterator.next(), error => error === reason);
      assert.equal(reads.get('ids'), 1, 'no second ID page starts after cancellation');
    } else {
      const covered = await reader.rankCoverage({ text: 'cat', signal: controller.signal });
      await assert.rejects(covered('b', 0), error => error === reason);
    }
    assert.equal(reads.get('descriptors'), 1);
    assert.equal(reads.get('postings') ?? 0, abortKind === 'descriptors' ? 0 : 1);
    const fresh = await reader.rankCoverage({ text: 'cat' });
    assert.equal(await fresh('b', 0), true, 'a fresh request reuses completed shared reads');
  }
});

test('optional descriptor binary search stops before another descriptor page after abort', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => row('doc-' + i, 'cat'));
  const built = generation(rows, { chunkIds: 2, pageBytes: 24, idsPerPage: 1 });
  assert.equal(built.manifest.descriptorsPerPage, 1);
  const controller = new AbortController(), reason = new Error('stop descriptor search');
  const descriptors = []; let postingReads = 0;
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    if (kind === 'descriptors') {
      descriptors.push(...pages);
      if (!controller.signal.aborted) controller.abort(reason);
    }
    if (kind === 'postings') postingReads += pages.length;
    await new Promise(resolve => setImmediate(resolve));
    return pagesFor(built, kind, pages);
  } });
  const covered = await reader.rankCoverage({ text: 'cat', signal: controller.signal });
  await assert.rejects(covered('doc-5', 0), error => error === reason);
  assert.equal(descriptors.length, 1); assert.equal(postingReads, 0);
  const fresh = await reader.rankCoverage({ text: 'cat' });
  assert.equal(await fresh('doc-5', 0), true);
});

test('a cancelled optional cursor preserves a descriptor read shared by another consumer', async () => {
  const built = generation([row('a', 'cat'), row('b', 'cat')], { chunkIds: 2, idsPerPage: 1 });
  const controller = new AbortController(), reason = new Error('cancel one descriptor consumer');
  let release, entered, descriptorReads = 0, postingReads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    if (kind === 'descriptors') { descriptorReads += pages.length; entered(); await gate; }
    if (kind === 'postings') postingReads += pages.length;
    return pagesFor(built, kind, pages);
  } });
  const cancelled = reader.termIdBatches([['w|cat']], { batchSize: 1, signal: controller.signal });
  const survivor = reader.termIdBatches([['w|cat']], { batchSize: 1 });
  assert.deepEqual((await cancelled.next()).value, ['a']);
  assert.deepEqual((await survivor.next()).value, ['a']);
  const rejected = assert.rejects(cancelled.next(), error => error === reason);
  await started;
  const next = survivor.next();
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(reason); release();
  await rejected;
  assert.deepEqual((await next).value, ['b']);
  assert((await survivor.next()).done);
  assert.equal(descriptorReads, 1); assert.equal(postingReads, 1);
  const fresh = [];
  for await (const batch of reader.termIdBatches([['w|cat']])) fresh.push(...batch);
  assert.deepEqual(fresh, ['a', 'b']);
  assert.equal(descriptorReads, 1); assert.equal(postingReads, 1);
});

test('empty optional enumeration honors pre-abort and otherwise avoids opening the reader', async () => {
  const built = generation([row('a', 'cat')]);
  let reads = 0;
  const reader = new PostingReader(built.manifest, { async readPages(_generation, kind, pages) {
    reads += pages.length; return pagesFor(built, kind, pages);
  } });
  const controller = new AbortController(), reason = new Error('already cancelled');
  controller.abort(reason);
  await assert.rejects(reader.termIdBatches([], { signal: controller.signal }).next(), error => error === reason);
  assert.deepEqual(await reader.termIdBatches([], { signal: new AbortController().signal }).next(),
    { done: true, value: { cursorSteps: 0, complete: true } });
  assert.equal(reads, 0); assert.equal(reader.counters.cursorSteps, 0);
});
