import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, buildFullTextIndex, createFullTextAnalyzer } from '../dist/fulltext.js';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import { memoryStore } from './helpers/fulltext-fixtures.mjs';
import { prepareDocumentGroupLengths } from '../src/fulltext/runtime/document-groups-reader.mjs';
import { RemappedDocumentTextReader } from '../src/fulltext/runtime/remapped-document-storage.mjs';
import { createPackedDocumentLengthOwner } from '../src/fulltext/runtime/packed-document-lengths-storage.mjs';

const MIB = 1048576, scratch = mkdtempSync(join(tmpdir(), 'fulltext-shortlist-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let generation = 0, standard;
async function* documents(rows) { yield* rows; }
async function fixture(rows) {
  const parts = new Map();
  const manifest = await buildFullTextIndex(documents(rows), {
    generation: 'shortlist-fixture-' + (++generation), scratchDirectory: scratch,
    getId: row => row.id, getFields: row => [row.title, row.body],
    analyzer: createFullTextAnalyzer(), runBytes: 65536, mergeFanIn: 4,
    persistDocumentLengths: true,
  }, {
    async write(_generation, name, offset, bytes) {
      let stream = parts.get(name);
      if (!stream) { stream = { bytes: 0, parts: [] }; parts.set(name, stream); }
      assert.equal(offset, stream.bytes);
      stream.parts.push(Buffer.from(bytes)); stream.bytes += bytes.length;
    },
  });
  assert(manifest.layout.documentLengths, 'The public fixture must enable persisted lengths');
  return { rows, manifest,
    files: new Map([...parts].map(([name, stream]) => [name, Buffer.concat(stream.parts)])) };
}
function standardFixture() {
  // Later source rows have strictly higher scores, with no score ties.
  return standard ??= fixture(Array.from({ length: 80 }, (_, at) => ({
    id: 'doc-' + String(80 - at).padStart(3, '0'),
    title: 'alpha beta', body: 'context '.repeat(80 - at),
  })));
}
function byteStore(data, beforeRead) {
  return {
    async read(generation, stream, offset, length) {
      assert.equal(generation, data.manifest.generation);
      if (beforeRead) await beforeRead(stream, offset, length);
      const bytes = data.files.get(stream);
      assert(bytes && offset >= 0 && length >= 0 && offset + length <= bytes.length);
      return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
    },
  };
}
function current(rows, { omitted = new Set(), stale = new Set(), values = new Map() } = {}) {
  const objects = new Map(), records = new Map(), metadata = new Map();
  for (const row of rows) {
    if (omitted.has(row.id)) continue;
    const fields = stale.has(row.id) ? ['retired', 'unrelated'] : [row.title, row.body];
    const object = values.has(row.id) ? values.get(row.id) :
      Object.freeze({ key: row.id, fields: Object.freeze(fields), payload: Object.freeze({ id: row.id }) });
    objects.set(row.id, object); metadata.set(object, { id: row.id, fields });
    records.set(row.id, { id: row.id, title: fields[0], body: fields[1] });
  }
  return {
    objects, records, metadata,
    getId: object => metadata.get(object).id,
    getFields: object => metadata.get(object).fields,
    async fetchSources(ids) {
      const result = [];
      for (let at = ids.length - 1; at >= 0; at--) if (objects.has(ids[at])) result.push(objects.get(ids[at]));
      return result;
    },
  };
}
function query(view, extra = {}) {
  return { text: 'alpha beta', mode: 'or', limit: 5, weights: [3, 1], sourceBatch: 4,
    fetchSources: view.fetchSources, getId: view.getId, getFields: view.getFields, ...extra };
}
function scoreBits(score) {
  const bytes = Buffer.alloc(8); bytes.writeDoubleLE(score); return bytes.toString('hex');
}
function answer(result, getId = hit => hit.id) {
  return result.results.map(hit => [getId(hit), scoreBits(hit.score)]);
}
function assertAnswer(actual, expected, view) {
  assert.equal(actual.complete, true);
  assert.deepEqual(answer(actual, hit => view.getId(hit.object)), answer(expected));
  for (const hit of actual.results) assert.strictEqual(hit.object, view.objects.get(view.getId(hit.object)));
}
function accounting(result, trace, sourceBatch) {
  assert.equal(result.stats.sourceCalls, trace.length);
  assert.equal(result.stats.sourceCandidates, trace.reduce((total, ids) => total + ids.length, 0));
  assert.equal(result.stats.sourcePeakBatch, Math.max(0, ...trace.map(ids => ids.length)));
  assert(result.stats.verified <= result.stats.sourceCandidates);
  for (const ids of trace) {
    assert(ids.length > 0 && ids.length <= sourceBatch);
    assert.equal(new Set(ids).size, ids.length);
  }
}
async function exhaustive(data, view, options = {}) {
  const store = memoryStore(data.files), cache = new PageCache(MIB);
  const documentLengths = createPackedDocumentLengthOwner({
    store, cache, documents: data.manifest.source.documents,
    pin: data.manifest.layout.remappedDocuments.lengths.file,
  });
  const reader = new RemappedDocumentTextReader(data.manifest.source, store, {
    compactManifest: data.manifest.layout, cache, documentLengths,
  });
  const trace = [];
  try {
    const result = await reader.search({ text: 'alpha beta', mode: 'or', limit: 5,
      weights: [3, 1], sourceBatch: 4, ...options, algorithm: 'exhaustive',
      fetchSources: async ids => {
        trace.push([...ids]);
        const result = [];
        for (let at = ids.length - 1; at >= 0; at--) if (view.records.has(ids[at])) result.push(view.records.get(ids[at]));
        return result;
      },
    });
    accounting(result, trace, options.sourceBatch ?? 4);
    return { result, trace };
  } finally { reader.clear(); documentLengths.close(); store.close(); }
}
async function traced(reader, view, options = {}) {
  const trace = [];
  const result = await reader.search(query(view, { ...options,
    fetchSources: async ids => { trace.push([...ids]); return view.fetchSources(ids); },
  }));
  accounting(result, trace, options.sourceBatch ?? 4);
  return { result, trace };
}
function deferred() {
  let resolve; const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function rejectsSame(pending, reason) {
  let rejected = false;
  try { await pending; } catch (error) { rejected = true; assert.strictEqual(error, reason); }
  assert(rejected, 'The exact primary failure must reject the operation');
}
async function opened(t, data, beforeRead, pageCacheBytes = MIB) {
  const reader = await FullTextReader.open(data.manifest, byteStore(data, beforeRead), { pageCacheBytes });
  t.after(() => reader.clear()); return reader;
}

test('shortlist fast path preserves exact ranks, score bits and per-arm request accounting', { timeout: 10000 }, async t => {
  const data = await standardFixture(), view = current(data.rows), reader = await opened(t, data);
  for (const [limit, sourceBatch, weights] of [[1, 1, [3, 1]], [7, 4, [1, 1]],
    [20, 7, [3, 1]], [52, 7, [1, 1]], [64, 1, [3, 1]]]) {
    const options = { limit, sourceBatch, weights }, capacity = Math.min(64, limit + 12);
    const expected = await exhaustive(data, view, options), expectedAgain = await exhaustive(data, view, options);
    assert.deepEqual(answer(expected.result), answer(expectedAgain.result));
    assert.deepEqual(expected.trace, expectedAgain.trace);
    const first = await traced(reader, view, options), second = await traced(reader, view, options);
    for (const actual of [first, second]) {
      assertAnswer(actual.result, expected.result, view);
      assert.equal(actual.result.stats.shortlistPasses, 1);
      assert.equal(actual.result.stats.shortlistFallbacks ?? 0, 0);
      assert.equal(actual.result.stats.shortlistCandidates, capacity);
      assert.equal(actual.result.stats.shortlistTieIdentityLookups ?? 0, 0);
      assert(actual.result.stats.shortlistIdentityLookups >= limit);
      assert(actual.result.stats.shortlistIdentityLookups <= capacity);
      assert(actual.result.stats.sourceCandidates >= limit);
      assert(actual.result.stats.sourceCandidates <= Math.min(capacity, limit + sourceBatch - 1));
      assert(actual.result.stats.sourceCandidates < expected.result.stats.sourceCandidates);
    }
    assert.deepEqual(first.trace, second.trace);
  }
});

test('shortlist eligibility preserves original paths outside bounded prepared OR queries', { timeout: 10000 }, async t => {
  const data = await standardFixture(), view = current(data.rows), reader = await opened(t, data);
  const unprepared = new FullTextReader(data.manifest, byteStore(data), { pageCacheBytes: MIB });
  t.after(() => unprepared.clear());
  const declined = await opened(t, data, undefined, 0);
  for (const [active, options] of [
    [reader, { limit: 0 }], [reader, { limit: 65 }], [reader, { text: '' }],
    [reader, { text: 'unindexedtoken' }], [reader, { mode: 'and' }],
    [reader, { mode: 'phrase' }], [reader, { mode: 'near', slop: 1 }],
    [reader, { weights: [2, 4] }], [reader, { weights: [0, 0] }],
    [unprepared, {}], [declined, {}],
  ]) {
    const actual = await traced(active, view, options), expected = await exhaustive(data, view, options);
    assertAnswer(actual.result, expected.result, view);
    assert.equal(actual.result.stats.shortlistPasses ?? 0, 0);
    assert.equal(actual.result.stats.shortlistFallbacks ?? 0, 0);
  }
});

test('shortlist insufficiency performs one fresh fallback with current-source filtering and T identity', { timeout: 10000 }, async t => {
  const data = await standardFixture(), limit = 5, capacity = limit + 12, sourceBatch = 4;
  const ranked = [...data.rows].reverse().map(row => row.id);
  const view = current(data.rows, {
    omitted: new Set(ranked.slice(0, 8)), stale: new Set(ranked.slice(8, capacity - 2)),
  });
  const firstObjects = new Map();
  for (const [id, object] of view.objects) {
    const first = Object.freeze({ ...object, firstPass: true });
    firstObjects.set(id, first); view.metadata.set(first, view.metadata.get(object));
  }
  const reader = await opened(t, data), legacy = new FullTextReader(data.manifest, byteStore(data), { pageCacheBytes: MIB });
  t.after(() => legacy.clear());
  const expected = await exhaustive(data, view, { limit, sourceBatch });
  const original = await traced(legacy, view, { limit, sourceBatch });
  let fetched = 0;
  const trace = [];
  const actual = await reader.search(query(view, { limit, sourceBatch, fetchSources: async ids => {
    const first = fetched < capacity;
    trace.push([...ids]); fetched += ids.length;
    const rows = await view.fetchSources(ids);
    return first ? rows.map(row => firstObjects.get(view.getId(row))) : rows;
  } }));
  accounting(actual, trace, sourceBatch);
  assertAnswer(actual, expected.result, view);
  assert.equal(actual.stats.shortlistPasses, 1); assert.equal(actual.stats.shortlistFallbacks, 1);
  assert.equal(actual.stats.shortlistCandidates, capacity);
  const firstCalls = Math.ceil(capacity / sourceBatch);
  assert.deepEqual(trace.slice(0, firstCalls).flat(), ranked.slice(0, capacity));
  assert.deepEqual(trace.slice(firstCalls), original.trace);
  assert.equal(actual.stats.sourceCandidates, capacity + original.result.stats.sourceCandidates);
  // Reference release itself is a source ownership invariant, not a GC test.
  for (const hit of actual.results) assert(!hit.object.firstPass);
});

test('shortlist all-rejected fallback and short-corpus completion stay bounded', { timeout: 10000 }, async t => {
  const data = await standardFixture(), limit = 5, capacity = limit + 12;
  const rejected = current(data.rows, { omitted: new Set(data.rows.map(row => row.id)) });
  const reader = await opened(t, data);
  for (const sourceBatch of [1, 6]) {
    const actual = await traced(reader, rejected, { limit, sourceBatch });
    assert.deepEqual(actual.result.results, []);
    assert.equal(actual.result.stats.shortlistPasses, 1); assert.equal(actual.result.stats.shortlistFallbacks, 1);
    assert.equal(actual.result.stats.shortlistCandidates, capacity);
    assert.equal(actual.result.stats.sourceCandidates, capacity + data.rows.length);
    assert.equal(actual.trace.length, Math.ceil(capacity / sourceBatch) + Math.ceil(data.rows.length / sourceBatch));
  }
  // Four eligible hits occur before the final shortlist rank. Rank L decides
  // whether validation can finish or must run exactly one fresh fallback.
  const ranked = [...data.rows].reverse().map(row => row.id), ranks = [0, 4, 8, 12, capacity - 1];
  for (const insideCount of [limit, limit - 1]) {
    const eligible = new Set(ranks.slice(0, insideCount).map(rank => ranked[rank]));
    const view = current(data.rows, {
      omitted: new Set(ranked.slice(0, capacity).filter(id => !eligible.has(id))),
    });
    const options = { limit, sourceBatch: 4 };
    const actual = await traced(reader, view, options), expected = await exhaustive(data, view, options);
    assertAnswer(actual.result, expected.result, view);
    assert.equal(actual.result.results.length, limit, 'Eligible records remain outside the shortlist');
    assert.equal(actual.result.stats.shortlistPasses, 1);
    assert.equal(actual.result.stats.shortlistCandidates, capacity);
    assert.equal(actual.result.stats.shortlistFallbacks ?? 0, insideCount === limit ? 0 : 1);
    assert.deepEqual(actual.trace.slice(0, Math.ceil(capacity / options.sourceBatch)).flat(),
      ranked.slice(0, capacity));
    if (insideCount === limit) assert.equal(actual.result.stats.sourceCandidates, capacity);
    else assert(actual.result.stats.sourceCandidates > capacity);
  }
  const small = await fixture(data.rows.slice(0, 7)), view = current(small.rows, {
    omitted: new Set([small.rows[0].id]), stale: new Set([small.rows[1].id]),
  });
  const shortReader = await opened(t, small);
  const actual = await traced(shortReader, view, { limit: 20, sourceBatch: 3 });
  const expected = await exhaustive(small, view, { limit: 20, sourceBatch: 3 });
  assertAnswer(actual.result, expected.result, view);
  assert.equal(actual.result.results.length, 5);
  assert.equal(actual.result.stats.shortlistCandidates, 7);
  assert.equal(actual.result.stats.shortlistPasses, 1);
  assert.equal(actual.result.stats.shortlistFallbacks ?? 0, 0);
  assert.equal(actual.result.stats.sourceCandidates, 7);
});

test('shortlist lazy lexical ties survive cutoff selection and higher-score eviction', { timeout: 10000 }, async t => {
  const ids = ['!', '"', 'z', 'y', 'x', 'w', 'v', 'u', 't', 's',
    'r', 'q', 'p', 'o', 'n', 'm', 'A', '_', '日本語', '😀'];
  const low = ids.map(id => ({ id, title: 'alpha beta', body: 'context padding' }));
  // These arrive after a full tied heap and must evict its lexically worse
  // minima, including ties encountered when choosing the worse heap child.
  const high = [{ id: 'high-z', title: 'alpha beta', body: '' },
    { id: 'high-a', title: 'alpha beta', body: '' }];
  const data = await fixture([...low, ...high]), reader = await opened(t, data);
  for (const omitted of [new Set(), new Set(high.map(row => row.id))]) {
    const view = current(data.rows, { omitted });
    for (const [sourceBatch, weights] of [[1, [1, 1]], [5, [3, 1]]]) {
      const options = { limit: 4, sourceBatch, weights };
      const expected = await exhaustive(data, view, options), actual = await traced(reader, view, options);
      assertAnswer(actual.result, expected.result, view);
      assert.equal(actual.result.stats.shortlistCandidates, 16);
      assert.equal(actual.result.stats.shortlistFallbacks ?? 0, 0);
      assert(actual.result.stats.shortlistTieIdentityLookups > 0);
    }
  }
});

test('shortlist validation preserves falsy T values and last returned duplicate identity', { timeout: 10000 }, async t => {
  const rows = Array.from({ length: 8 }, (_, at) => ({ id: String(at), title: 'alpha beta', body: '' }));
  const data = await fixture(rows), values = new Map([['0', 0], ['1', false], ['2', ''], ['3', undefined]]);
  const view = current(rows, { values }), reader = await opened(t, data);
  const shadow = Object.freeze({ shadow: true });
  view.metadata.set(shadow, { id: '0', fields: ['stale', 'unrelated'] });
  const trace = [], inspected = [];
  const actual = await reader.search(query(view, { limit: 4, sourceBatch: 3,
    fetchSources: async ids => {
      trace.push([...ids]);
      const selected = await view.fetchSources(ids);
      const result = ids.includes('0') ? [shadow] : [];
      for (const row of selected) result.push(row, row);
      return result;
    },
    getFields: row => { inspected.push(row); return view.getFields(row); },
  }));
  const expected = await exhaustive(data, view, { limit: 4, sourceBatch: 3 });
  accounting(actual, trace, 3); assertAnswer(actual, expected.result, view);
  assert.deepEqual(actual.results.map(hit => hit.object), [0, false, '', undefined]);
  assert(!inspected.includes(shadow));
  assert.equal(actual.stats.shortlistFallbacks ?? 0, 0);
});

test('shortlist propagates callback and storage failures without treating them as filtering', { timeout: 10000 }, async t => {
  const data = await standardFixture(), view = current(data.rows), reader = await opened(t, data);
  for (const reason of [undefined, Symbol('source callback'), Object.freeze({ sourceFailure: true })]) {
    for (const site of ['fetchSources', 'getId', 'getFields']) {
      let calls = 0;
      const options = query(view, { limit: 3, sourceBatch: 4,
        fetchSources: async ids => { calls++; if (site === 'fetchSources') throw reason; return view.fetchSources(ids); },
        getId: row => { if (site === 'getId') throw reason; return view.getId(row); },
        getFields: row => { if (site === 'getFields') throw reason; return view.getFields(row); },
      });
      await rejectsSame(reader.search(options), reason);
      assert.equal(calls, 1, 'A callback failure must not start fallback');
    }
  }
  const limit = 3, capacity = limit + 12, sourceBatch = 4;
  for (const site of ['fetchSources', 'getId', 'getFields']) {
    const reason = Symbol('fallback ' + site);
    let fetched = 0, calls = 0, fallback = false;
    await rejectsSame(reader.search(query(view, { limit, sourceBatch,
      fetchSources: async ids => {
        calls++; fallback = fetched >= capacity; fetched += ids.length;
        if (!fallback) return [];
        if (site === 'fetchSources') throw reason;
        return view.fetchSources(ids);
      },
      getId: row => { if (fallback && site === 'getId') throw reason; return view.getId(row); },
      getFields: row => { if (fallback && site === 'getFields') throw reason; return view.getFields(row); },
    })), reason);
    assert.equal(calls, Math.ceil(capacity / sourceBatch) + 1);
  }
  for (const reason of [undefined, Symbol('query storage')]) {
    let armed = false, sourceCalls = 0;
    const failed = await opened(t, data, () => { if (armed) throw reason; });
    armed = true;
    await rejectsSame(failed.search(query(view, {
      fetchSources: async ids => { sourceCalls++; return view.fetchSources(ids); },
    })), reason);
    assert.equal(sourceCalls, 0);
  }
});

test('shortlist cancellation waits for first, last and fallback source batches', { timeout: 10000 }, async t => {
  const data = await standardFixture(), view = current(data.rows);
  const limit = 3, capacity = limit + 12, sourceBatch = 4, firstCalls = Math.ceil(capacity / sourceBatch);
  for (const target of [1, firstCalls, firstCalls + 1]) {
    const reader = await opened(t, data), entered = deferred(), release = deferred(), controller = new AbortController();
    const reason = Object.freeze({ cancelledBatch: target });
    let calls = 0, settled = false, pending;
    try {
      pending = reader.search(query(view, { limit, sourceBatch, signal: controller.signal,
        fetchSources: async () => {
          calls++;
          if (calls === target) { entered.resolve(); await release.promise; }
          return [];
        },
      }));
      pending.then(() => { settled = true; }, () => { settled = true; });
      await entered.promise;
      controller.abort(reason); await Promise.resolve();
      assert.equal(settled, false, 'An outstanding caller callback must settle before rejection');
      release.resolve(); await rejectsSame(pending, reason);
      assert.equal(calls, target, 'Cancellation must prevent later callbacks or another fallback');
    } finally {
      release.resolve();
      if (pending) await pending.catch(() => {});
    }
  }
});

test('shortlist concurrent and nested callbacks preserve ALS and clear ownership', { timeout: 10000 }, async t => {
  const data = await standardFixture(), view = current(data.rows), reader = await opened(t, data);
  const context = new AsyncLocalStorage(), traces = new Map(), options = { limit: 3, sourceBatch: 4 };
  t.after(() => context.disable());
  let nested, reentered = false;
  const fetchFor = owner => async ids => {
    assert.equal(context.getStore(), owner);
    const trace = traces.get(owner) ?? []; traces.set(owner, trace); trace.push([...ids]);
    await Promise.resolve(); assert.equal(context.getStore(), owner);
    if (owner === 'outer' && !reentered) {
      reentered = true; reader.clear();
      nested = await context.run('nested', () => reader.search(query(view, {
        ...options, fetchSources: fetchFor('nested'),
      })));
      assert.equal(context.getStore(), owner);
    }
    return view.fetchSources(ids);
  };
  const [outer, peer] = await Promise.all([
    context.run('outer', () => reader.search(query(view, { ...options, fetchSources: fetchFor('outer') }))),
    context.run('peer', () => reader.search(query(view, { ...options, fetchSources: fetchFor('peer') }))),
  ]);
  const expected = await exhaustive(data, view, options);
  for (const [owner, result] of [['outer', outer], ['peer', peer], ['nested', nested]]) {
    assertAnswer(result, expected.result, view); accounting(result, traces.get(owner), options.sourceBatch);
    assert.equal(result.stats.shortlistPasses, 1); assert.equal(result.stats.shortlistFallbacks ?? 0, 0);
  }
  assert.deepEqual(traces.get('outer'), traces.get('peer'));
  assert.deepEqual(traces.get('outer'), traces.get('nested'));
  assert.equal(context.getStore(), undefined);
});

test('shortlist cancellation during identity loading prevents every source callback', { timeout: 10000 }, async t => {
  const data = await standardFixture(), view = current(data.rows), entered = deferred(), release = deferred();
  const controller = new AbortController(), reason = Symbol('shortlist identity read');
  let armed = false, paused = false, calls = 0, pending;
  const reader = await opened(t, data, async (stream, offset) => {
    if (armed && !paused && stream === 'document-identities.pages' && offset >= 32) {
      paused = true; entered.resolve(); await release.promise;
    }
  });
  try {
    armed = true;
    pending = reader.search(query(view, { limit: 3, signal: controller.signal,
      fetchSources: async ids => { calls++; return view.fetchSources(ids); },
    }));
    await Promise.race([entered.promise, pending.then(() => {
      throw new Error('The fixture completed before its identity payload read');
    })]);
    reader.clear(); controller.abort(reason); release.resolve();
    await rejectsSame(pending, reason); assert.equal(calls, 0);
  } finally {
    release.resolve();
    if (pending) await pending.catch(() => {});
  }
});

test('shortlist cleanup failure propagates before validation and never starts fallback', { timeout: 10000 }, async () => {
  const data = await standardFixture(), view = current(data.rows), store = memoryStore(data.files);
  const lengths = await prepareDocumentGroupLengths({
    manifest: data.manifest.source, compactManifest: data.manifest.layout, store, budgetBytes: MIB,
    generationIdentity: { generation: data.manifest.generation,
      sourceManifestSha256: data.manifest.layout.sourceManifestSha256 },
  });
  assert.equal(lengths.enabled, true);
  const documentLengths = createPackedDocumentLengthOwner({
    store, cache: lengths.cache, denseLengths: lengths, documents: data.manifest.source.documents,
    pin: data.manifest.layout.remappedDocuments.lengths.file,
  });
  await documentLengths.ensureHeader();
  const reader = new RemappedDocumentTextReader(data.manifest.source, store, {
    compactManifest: data.manifest.layout, cache: lengths.cache, denseLengths: lengths, documentLengths,
  });
  const original = reader.finishQuery.bind(reader), reason = Symbol('shortlist cleanup');
  let cleanups = 0, sourceCalls = 0;
  reader.finishQuery = async query => { await original(query); cleanups++; throw reason; };
  try {
    await rejectsSame(reader.search(query(view, {
      fetchSources: async ids => { sourceCalls++; return view.fetchSources(ids); },
    })), reason);
    assert.equal(cleanups, 1); assert.equal(sourceCalls, 0);
  } finally { reader.clear(); documentLengths.close(); lengths.close(); store.close(); }
});

test('shortlist first pass yields to external cancellation before source validation', { timeout: 10000 }, async t => {
  // Identical scores prevent strict-less bound pruning, so this pass reaches the
  // inherited 4096-step event-loop yield while every adapter read resolves now.
  const data = await fixture(Array.from({ length: 4101 }, (_, at) => ({
    id: 'yield-' + String(at).padStart(5, '0'), title: 'alpha beta', body: '',
  })));
  const view = current(data.rows), reader = await opened(t, data), controller = new AbortController();
  const reason = Symbol('shortlist traversal yield');
  let sourceCalls = 0;
  const immediate = setImmediate(() => controller.abort(reason));
  try {
    await rejectsSame(reader.search(query(view, {
      limit: 3, weights: [1, 1], sourceBatch: 1, signal: controller.signal,
      fetchSources: async ids => { sourceCalls++; return view.fetchSources(ids); },
    })), reason);
    assert.equal(sourceCalls, 0);
  } finally { clearImmediate(immediate); }
});
