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
