import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, buildFullTextIndex, createFullTextAnalyzer } from '../dist/fulltext.js';
import { BlockCursor } from '../src/fulltext/runtime/paged-compact.mjs';
import { prepareDenseDocumentLengths } from '../src/fulltext/runtime/resident-packed-document-lengths.mjs';
import { RemappedDocumentTextReader } from '../src/fulltext/runtime/remapped-document-storage.mjs';
import { createPackedDocumentLengthOwner } from '../src/fulltext/runtime/packed-document-lengths-codec.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import { memoryStore } from './helpers/fulltext-fixtures.mjs';

const MIB = 1048576, scratch = mkdtempSync(join(tmpdir(), 'fulltext-continuation-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function rejectsSame(pending, reason) {
  let rejected = false;
  try { await pending; } catch (error) { rejected = true; assert.strictEqual(error, reason); }
  assert(rejected, 'The operation must reject even when its reason is falsy');
}
async function enteredBeforeCompletion(entered, pending) {
  await Promise.race([entered.promise, pending.then(() => {
    throw new Error('The fixture completed before its requested suspension');
  })]);
}
function bits(value) {
  const bytes = Buffer.alloc(8); bytes.writeDoubleLE(value); return bytes.toString('hex');
}
function seekFixture({ pauseOrdinal, pauseLoad = false, reject = false, reason } = {}) {
  const records = Array.from({ length: 16 }, (_, at) =>
    ({ first: at * 10, last: at * 10 + 8, maxScore: 1 }));
  const accesses = [], loads = [], entered = deferred(), release = deferred();
  let armed = true;
  const delay = run => {
    entered.resolve();
    return release.promise.then(() => { if (reject) throw reason; return run(); });
  };
  const reader = { manifest: { documents: 160 }, metadata: {
    block(ordinal) {
      accesses.push(ordinal);
      if (armed && ordinal === pauseOrdinal) { armed = false; return delay(() => records[ordinal]); }
      return records[ordinal];
    },
  } };
  class Cursor extends BlockCursor {
    load() {
      const run = () => {
        loads.push(this.at);
        this.block = { docs: Uint32Array.of(this.meta.first, this.meta.first + 4, this.meta.last) };
        this.row = 0;
      };
      if (armed && pauseLoad) { armed = false; return delay(run); }
      run();
    }
  }
  const stats = { skippedPages: 0 }, cursor = new Cursor(reader, { df: 48, blocks: 16, firstBlock: 0 }, stats);
  cursor.meta = records[0]; cursor.doc = records[0].first;
  return { cursor, records, accesses, loads, stats, entered, release };
}

test('synchronous seeks preserve exact descriptor probes and decoded row positions', () => {
  const data = seekFixture(), { cursor } = data;
  assert.equal(cursor.seek(70), undefined);
  assert.deepEqual(data.accesses, [1, 2, 4, 8, 6, 7]);
  assert.deepEqual(data.loads, []);
  assert.equal(cursor.doc, 70); assert.equal(cursor.at, 7);
  assert.equal(data.stats.skippedPages, 7);
  const continuation = cursor.seekState;
  assert.equal(cursor.seek(74), undefined);
  assert.equal(cursor.doc, 74); assert.equal(cursor.row, 1);
  assert.deepEqual(data.loads, [7]);
  assert.equal(cursor.seek(84), undefined);
  assert.equal(cursor.doc, 84); assert.equal(cursor.at, 8);
  assert.strictEqual(cursor.seekState, continuation);
  assert.deepEqual(data.accesses, [1, 2, 4, 8, 6, 7, 8]);
  assert.equal(cursor.seek(81), undefined); assert.equal(cursor.doc, 84);
  assert.equal(cursor.seek(200), undefined); assert.equal(cursor.doc, Infinity);
  assert.deepEqual(data.accesses.slice(7), [9, 10, 12, 15]);
  assert.deepEqual(data.loads, [7, 8]);
});

test('seek continuations resume delayed probes and head loads without replay', { timeout: 10000 }, async () => {
  for (const pause of [{ pauseOrdinal: 1 }, { pauseOrdinal: 8 }, { pauseOrdinal: 6 },
    { pauseOrdinal: 7 }, { pauseLoad: true }]) {
    const data = seekFixture(pause), pending = data.cursor.seek(74);
    assert(pending instanceof Promise);
    try {
      await enteredBeforeCompletion(data.entered, pending);
      data.release.resolve(); await pending;
      assert.equal(data.cursor.doc, 74); assert.equal(data.cursor.row, 1);
      assert.deepEqual(data.accesses, [1, 2, 4, 8, 6, 7]);
      assert.deepEqual(data.loads, [7]);
      assert.equal(data.stats.skippedPages, 7);
      assert.equal(data.cursor.seekState.value, undefined);
      assert.equal(data.cursor.seekState.found, undefined);
    } finally { data.release.resolve(); await pending.catch(() => {}); }
  }
  for (const reason of [undefined, null, false, 0, Symbol('descriptor failure')]) {
    const data = seekFixture({ pauseOrdinal: 6, reject: true, reason });
    const pending = data.cursor.seek(74), rejection = rejectsSame(pending, reason);
    await data.entered.promise; data.release.resolve(); await rejection;
    assert.deepEqual(data.accesses, [1, 2, 4, 8, 6]);
    assert.deepEqual(data.loads, []);
    assert.equal(data.cursor.at, 0);
  }
  const data = seekFixture({ pauseOrdinal: 8 }), controller = new AbortController(), reason = Symbol('cancelled');
  data.cursor.signal = controller.signal;
  const rejection = rejectsSame(data.cursor.seek(74), reason);
  controller.abort(reason); data.release.resolve(); await rejection;
  assert.deepEqual(data.accesses, [1, 2, 4, 8]);
});

const words = text => text ? text.toLowerCase().trim().split(/\s+/u) : [];
const rows = Array.from({ length: 80 }, (_, at) => ({
  id: 'doc-' + String(80 - at).padStart(3, '0'),
  title: ['alpha beta gamma', 'beta alpha', 'alpha', 'gamma beta', 'alpha gamma beta'][at % 5],
  body: ['gamma', 'gamma alpha beta', 'beta gamma gamma', 'alpha beta', 'alpha x beta'][at % 5] +
    ' delta'.repeat(at % 11),
}));
let fixturePromise;
async function fixture() {
  if (!fixturePromise) fixturePromise = (async () => {
    const parts = new Map();
    async function* documents() { yield* rows; }
    const manifest = await buildFullTextIndex(documents(), {
      generation: 'continuation-fixture', scratchDirectory: scratch,
      getId: row => row.id, getFields: row => [row.title, row.body],
      analyzer: createFullTextAnalyzer(), runBytes: 65536, mergeFanIn: 4,
      persistDocumentLengths: true,
    }, {
      async write(_generation, name, offset, bytes) {
        let stream = parts.get(name);
        if (!stream) { stream = { bytes: 0, chunks: [] }; parts.set(name, stream); }
        assert.equal(offset, stream.bytes);
        stream.chunks.push(Buffer.from(bytes)); stream.bytes += bytes.length;
      },
    });
    return { rows, manifest,
      files: new Map([...parts].map(([name, stream]) => [name, Buffer.concat(stream.chunks)])) };
  })();
  return fixturePromise;
}
function sources(data, filtered = false) {
  const objects = new Map(), metadata = new Map(), records = new Map();
  for (let at = 0; at < data.rows.length; at++) {
    const row = data.rows[at];
    if (filtered && at > 3 && at % 17 === 0) continue;
    const fields = filtered && at > 3 && at % 13 === 0 ? ['retired', 'unrelated'] : [row.title, row.body];
    const object = at === 0 ? 0 : at === 1 ? false : at === 2 ? '' : Object.freeze({ key: row.id });
    objects.set(row.id, object); metadata.set(object, { id: row.id, fields }); records.set(row.id, fields);
  }
  return {
    objects, records, metadata,
    getId: object => metadata.get(object).id,
    getFields: object => metadata.get(object).fields,
    async fetchSources(ids) {
      const found = [];
      for (let at = ids.length - 1; at >= 0; at--)
        if (objects.has(ids[at])) found.push(objects.get(ids[at]));
      return found;
    },
  };
}
function ordered(field, terms, slop) {
  const search = (at, previous, first) => {
    if (at === terms.length) return previous - first - (terms.length - 1) <= slop;
    for (let position = previous + 1; position < field.length; position++)
      if (field[position] === terms[at] && search(at + 1, position, first)) return true;
    return false;
  };
  for (let first = 0; first < field.length; first++)
    if (field[first] === terms[0] && search(1, first, first)) return true;
  return false;
}
function matches(fields, terms, mode, slop) {
  const present = term => fields.some(field => field.includes(term));
  if (mode === 'or') return terms.some(present);
  if (!terms.every(present)) return false;
  return mode === 'and' || fields.some(field => ordered(field, terms, mode === 'phrase' ? 0 : slop));
}
function exhaustive(data, view, options) {
  const terms = words(options.text), unique = [...new Set(terms)];
  const indexed = data.rows.map(row => [words(row.title), words(row.body)]);
  const lengths = indexed.map(fields => fields[0].length + fields[1].length);
  const average = lengths.reduce((sum, value) => sum + value, 0) / data.rows.length;
  const dfs = unique.map(term => indexed.filter(fields => fields.some(field => field.includes(term))).length);
  const ranked = [];
  for (let ordinal = 0; ordinal < data.rows.length; ordinal++) {
    const row = data.rows[ordinal], fields = indexed[ordinal], current = view.records.get(row.id);
    if (!current || !matches(fields, terms, options.mode, options.slop ?? 0) ||
        !matches(current.map(words), terms, options.mode, options.slop ?? 0)) continue;
    let score = 0;
    for (let at = 0; at < unique.length; at++) {
      const term = unique[at];
      const first = fields[0].filter(token => token === term).length;
      const second = fields[1].filter(token => token === term).length;
      if (!first && !second) continue;
      const frequency = first * options.weights[0] + second * options.weights[1];
      const idf = Math.log1p((data.rows.length - dfs[at] + 0.5) / (dfs[at] + 0.5));
      const normalization = 1.2 * (0.25 + 0.75 * lengths[ordinal] / (average || 1));
      score += idf * frequency * 2.2 / (frequency + normalization);
    }
    ranked.push({ id: row.id, score, object: view.objects.get(row.id) });
  }
  ranked.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return ranked.slice(0, options.limit);
}
function assertAnswer(actual, expected, view) {
  assert.equal(actual.complete, true);
  assert.deepEqual(actual.results.map(hit => [view.getId(hit.object), bits(hit.score)]),
    expected.map(hit => [hit.id, bits(hit.score)]));
  for (let at = 0; at < expected.length; at++)
    assert.strictEqual(actual.results[at].object, expected[at].object);
}
function assertSameWork(actual, expected) {
  for (const name of ['steps', 'scoreEvaluations', 'documentLengthReads', 'denseLengthReads',
    'denseLengthOverflowReads', 'nominated', 'positionalRejected', 'pages', 'postings', 'decodes',
    'skippedPages', 'sourceCalls', 'sourceCandidates', 'sourcePeakBatch', 'verified',
    'competitiveDocumentLookups', 'shortlistPasses', 'shortlistFallbacks', 'shortlistCandidates',
    'shortlistIdentityLookups', 'shortlistTieIdentityLookups'])
    assert.equal(actual.stats[name] ?? 0, expected.stats[name] ?? 0, name);
}
function options(view, extra = {}) {
  return { text: 'gamma alpha beta', mode: 'or', slop: 1, limit: 7,
    weights: [3, 1], sourceBatch: 3, retainObjects: true,
    fetchSources: view.fetchSources, getId: view.getId, getFields: view.getFields, ...extra };
}
async function observed(reader, view, extra = {}) {
  const trace = [], query = options(view, extra);
  query.fetchSources = async ids => { trace.push([...ids]); return view.fetchSources(ids); };
  const result = await reader.search(query);
  assert.equal(result.stats.sourceCalls, trace.length);
  assert.equal(result.stats.sourceCandidates, trace.reduce((sum, ids) => sum + ids.length, 0));
  assert.equal(result.stats.sourcePeakBatch, Math.max(0, ...trace.map(ids => ids.length)));
  for (const ids of trace) assert(ids.length > 0 && ids.length <= query.sourceBatch);
  return { result, trace };
}
async function runtime(data, dense = true) {
  const store = memoryStore(data.files);
  const lengths = dense ? await prepareDenseDocumentLengths({
    manifest: data.manifest.source, compactManifest: data.manifest.layout, store, budgetBytes: MIB,
  }) : undefined;
  if (dense) assert.equal(lengths.enabled, true);
  const cache = lengths?.cache ?? new PageCache(MIB);
  const documentLengths = createPackedDocumentLengthOwner({
    store, cache, denseLengths: lengths, documents: data.manifest.source.documents,
    pin: data.manifest.layout.remappedDocuments.lengths.file,
  });
  if (dense) await documentLengths.ensureHeader();
  const reader = new RemappedDocumentTextReader(data.manifest.source, store, {
    compactManifest: data.manifest.layout, cache, denseLengths: lengths, documentLengths,
  });
  return { reader, close() { reader.clear(); documentLengths.close(); lengths?.close(); store.close(); } };
}

function installGate(reader, kind, { context, reject = false, reason } = {}) {
  const entered = deferred(), release = deferred();
  let armed = true, hits = 0, held, saved, scoreEvaluations;
  const pause = (run, cursor) => {
    if (!armed || context && context.getStore() !== 'outer' ||
        cursor && cursor.term.term !== 'beta') return run();
    armed = false; hits++;
    scoreEvaluations = cursor?.stats.scoreEvaluations;
    if (cursor?.block) { held = cursor.block.docs; saved = Array.from(held); }
    entered.resolve();
    return release.promise.then(() => {
      if (context) assert.equal(context.getStore(), 'outer');
      if (reject) throw reason;
      return run();
    });
  };
  if (kind === 'page' || kind === 'identity') {
    const name = kind === 'page' ? 'documentPage' : 'documentIdentityBytes';
    const original = reader.bytes[name].bind(reader.bytes);
    reader.bytes[name] = (...args) => pause(() => original(...args));
  } else {
    const create = reader.createCursor.bind(reader);
    reader.createCursor = (...args) => {
      const cursor = create(...args), name = kind === 'positions' ? 'loadPositions' : kind;
      const original = cursor[name].bind(cursor);
      cursor[name] = (...values) => pause(() => original(...values), cursor);
      return cursor;
    };
  }
  return { entered, release, get hits() { return hits; }, get scoreEvaluations() { return scoreEvaluations; },
    assertHeld() { if (held) assert.deepEqual(Array.from(held), saved); } };
}

test('traversal drain preserves exhaustive score bits current eligibility and original values', { timeout: 20000 }, async () => {
  const data = await fixture(), view = sources(data, true), internal = await runtime(data);
  const reader = await FullTextReader.open(data.manifest, {
    async read(generation, name, offset, length) {
      assert.equal(generation, data.manifest.generation);
      const bytes = data.files.get(name);
      return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
    },
  }, { pageCacheBytes: MIB });
  try {
    for (const mode of ['or', 'and', 'phrase', 'near'])
      for (const weights of [[1, 1], [3, 1], [2, 4], [0, 0]]) {
        const query = options(view, { mode, weights }), expected = exhaustive(data, view, query);
        const first = await observed(reader, view, query), repeat = await observed(reader, view, query);
        assertAnswer(first.result, expected, view); assertAnswer(repeat.result, expected, view);
        assert.deepEqual(repeat.trace, first.trace);
        for (const algorithm of ['blockmax', 'wand', 'exhaustive']) {
          const actual = await observed(internal.reader, view, { ...query, algorithm });
          assertAnswer(actual.result, expected, view);
        }
      }
    for (const mode of ['near', 'phrase']) for (const text of ['alpha', 'alpha alpha', 'alpha beta alpha', 'gamma gamma']) {
      const query = options(view, { mode, text, slop: 4 }), expected = exhaustive(data, view, query);
      const { result } = await observed(reader, view, query);
      assertAnswer(result, expected, view);
      assert.equal(Object.hasOwn(result.stats, 'positionCounters'), false);
      // Every stored field contains at most one alpha. These repeated
      // occurrences are impossible before opening any position frame.
      if (text === 'alpha alpha' || text === 'alpha beta alpha') {
        assert.equal(result.stats.hybridPositionBlocks ?? 0, 0);
        assert.equal(result.stats.hybridPositionEncodedBytes ?? 0, 0);
        assert.equal(result.stats.positionalRejected, result.stats.nominated);
      } else {
        assert(result.stats.hybridPositionBlocks > 0);
        assert(result.stats.hybridPositionEncodedBytes > 0);
      }
    }
    const all = await observed(reader, view, { limit: 80, weights: [0, 0] });
    assertAnswer(all.result, exhaustive(data, view, options(view, { limit: 80, weights: [0, 0] })), view);
    for (const value of [0, false, '']) assert(all.result.results.some(hit => Object.is(hit.object, value)));
  } finally { reader.clear(); internal.close(); }
});

test('partial scoring and positional continuations preserve ALS views and nested query ownership', { timeout: 20000 }, async () => {
  const data = await fixture();
  for (const kind of ['load', 'positions']) {
    const owner = await runtime(data), view = sources(data), context = new AsyncLocalStorage();
    const query = options(view, { mode: kind === 'positions' ? 'phrase' : 'and', weights: [2, 4] });
    const reference = await observed(owner.reader, view, query);
    owner.reader.clear();
    const gate = installGate(owner.reader, kind, { context });
    const originalFetch = view.fetchSources, callbackContexts = [];
    let nested, nestedStarted = false, pending;
    view.fetchSources = async ids => {
      const label = context.getStore(); callbackContexts.push(label);
      if (label === 'outer' && !nestedStarted) {
        nestedStarted = true;
        nested = await context.run('nested', () => observed(owner.reader, view, { text: 'alpha beta' }));
        assert.equal(context.getStore(), 'outer');
      }
      return originalFetch(ids);
    };
    try {
      pending = context.run('outer', () => observed(owner.reader, view, query));
      await enteredBeforeCompletion(gate.entered, pending);
      if (kind === 'load') assert.equal(gate.scoreEvaluations, 2);
      else assert.equal(gate.scoreEvaluations, 3);
      assert.equal(owner.reader.bytes.metadataInflater.snapshot().activeLeases, 0);
      owner.reader.clear();
      const peer = await context.run('peer', () => observed(owner.reader, view, { text: 'beta gamma' }));
      assertAnswer(peer.result, exhaustive(data, view, options(view, { text: 'beta gamma' })), view);
      gate.assertHeld(); gate.release.resolve();
      const actual = await pending;
      assertAnswer(actual.result, exhaustive(data, view, query), view);
      assert.deepEqual(actual.trace, reference.trace); assertSameWork(actual.result, reference.result);
      assert.equal(gate.hits, 1); gate.assertHeld();
      assert(nestedStarted);
      assertAnswer(nested.result, exhaustive(data, view, options(view, { text: 'alpha beta' })), view);
      assert(callbackContexts.includes('outer') && callbackContexts.includes('peer') && callbackContexts.includes('nested'));
      assert.equal(owner.reader.bytes.metadataInflater.snapshot().activeLeases, 0);
    } finally {
      gate.release.resolve();
      if (pending) await pending.catch(() => {});
      owner.close();
    }
  }
});

test('document and identity continuations preserve source batches across cache clears', { timeout: 20000 }, async () => {
  const data = await fixture(), view = sources(data, true);
  for (const { dense, kind } of [{ dense: false, kind: 'page' },
    { dense: true, kind: 'page' }, { dense: true, kind: 'identity' }, { dense: true, kind: 'next' }]) {
    const owner = await runtime(data, dense), query = options(view, { mode: 'and', weights: [2, 4], limit: 65 });
    const reference = await observed(owner.reader, view, query);
    owner.reader.clear();
    const gate = installGate(owner.reader, kind);
    let pending;
    try {
      pending = observed(owner.reader, view, query);
      await enteredBeforeCompletion(gate.entered, pending);
      owner.reader.clear(); gate.release.resolve();
      const actual = await pending;
      assertAnswer(actual.result, exhaustive(data, view, query), view);
      assert.deepEqual(actual.trace, reference.trace); assertSameWork(actual.result, reference.result); assert.equal(gate.hits, 1);
      assert.equal(owner.reader.bytes.metadataInflater.snapshot().activeLeases, 0);
    } finally {
      gate.release.resolve();
      if (pending) await pending.catch(() => {});
      owner.close();
    }
  }
});

test('traversal continuations preserve falsy failures cancellation and cleanup before callbacks', { timeout: 20000 }, async () => {
  const data = await fixture(), view = sources(data);
  for (const kind of ['load', 'positions', 'page', 'identity', 'next'])
    for (const cancel of [false, true]) {
      const owner = await runtime(data, kind !== 'page');
      const reason = cancel ? 0 : undefined, controller = new AbortController();
      const gate = installGate(owner.reader, kind, { reject: !cancel, reason });
      const originalFinish = owner.reader.finishQuery.bind(owner.reader);
      let cleanups = 0, sourceCalls = 0, pending;
      owner.reader.finishQuery = query => { cleanups++; return originalFinish(query); };
      const query = options(view, {
        mode: kind === 'positions' ? 'phrase' : 'and', weights: [2, 4], limit: 65, signal: controller.signal,
        fetchSources: async ids => { sourceCalls++; return view.fetchSources(ids); },
      });
      try {
        pending = owner.reader.search(query);
        const rejection = rejectsSame(pending, reason);
        await enteredBeforeCompletion(gate.entered, pending);
        if (cancel) controller.abort(reason);
        owner.reader.clear(); gate.release.resolve(); await rejection;
        assert.equal(cleanups, 1); assert.equal(sourceCalls, 0); assert.equal(gate.hits, 1);
        assert.equal(owner.reader.bytes.metadataInflater.snapshot().activeLeases, 0);
        const recovered = await observed(owner.reader, view, { mode: 'and', weights: [2, 4] });
        assertAnswer(recovered.result,
          exhaustive(data, view, options(view, { mode: 'and', weights: [2, 4] })), view);
      } finally {
        gate.release.resolve();
        if (pending) await pending.catch(() => {});
        owner.close();
      }
    }
});

test('a search cancelled while one cursor advances does not advance another', async () => {
  const data = await fixture(), { reader, close } = await runtime(data), createCursor = reader.createCursor.bind(reader);
  const controller = new AbortController(), reason = Symbol('cancelled');
  let advances = 0;
  reader.createCursor = (...values) => {
    const cursor = createCursor(...values), next = cursor.next.bind(cursor);
    cursor.next = async () => { advances++; await next(); controller.abort(reason); };
    return cursor;
  };
  try {
    await rejectsSame(reader.search({ text: 'alpha beta', mode: 'or', limit: 5, signal: controller.signal, fetchSources: () => assert.fail() }), reason);
    assert.equal(advances, 1);
  } finally { close(); }
});

test('cursor exhaustion is distinct from high unsigned document ordinals', () => {
  const cursor = new BlockCursor({ manifest: { documents: 0xffffffff }, metadata: {} },
    { df: 4, blocks: 1 }, {});
  assert.equal(cursor.doc, Infinity);
  cursor.meta = { first: 0, last: 0xfffffffe };
  cursor.block = { docs: Uint32Array.of(0, 0x7fffffff, 0x80000000, 0xfffffffe) };
  cursor.doc = 0;
  cursor.next(); assert.equal(cursor.doc, 0x7fffffff);
  cursor.next(); assert.equal(cursor.doc, 0x80000000);
  cursor.seek(0xfffffffd); assert.equal(cursor.doc, 0xfffffffe);
  cursor.next(); assert.equal(cursor.doc, Infinity);
});

test('reusing a hybrid head invalidates its positions even on a repeated load', async () => {
  const data = await fixture(), owner = await runtime(data), reader = owner.reader;
  const query = reader.beginQuery(), stats = { pages: 0, decodes: 0, postings: 0, postingBytes: 0,
    cacheHits: 0, metadataPages: 0, bytes: 0, readCalls: 0 };
  try {
    const term = await reader.metadata.term('alpha', stats);
    const cursor = reader.createCursor(term, stats, query);
    await cursor.initialize(); await cursor.load(); await cursor.loadPositions();
    const saved = cursor.masks.slice(0, cursor.block.counts.length);
    assert(saved.some(mask => mask));
    assert.equal(stats.hybridPositionBlocks, 1);
    assert.equal(cursor.loadPositions(), undefined);
    cursor.block = undefined;
    await cursor.load();
    assert.equal(cursor.masks, undefined);
    await cursor.loadPositions();
    assert.equal(stats.hybridPositionBlocks, 2);
    assert.deepEqual(cursor.masks.slice(0, saved.length), saved);
  } finally { await reader.finishQuery(query); owner.close(); }
});

test('prepared remapped shortlist needs no page to reconstruct a known ordinal', async () => {
  const data = await fixture(), view = sources(data), owner = await runtime(data);
  try {
    const bytes = owner.reader.bytes, lengths = bytes.documentLengths, query = options(view);
    const before = lengths.snapshot().pageRequests;
    const direct = await observed(owner.reader, view, query);
    assert(direct.result.stats.shortlistIdentityLookups > 0);
    assert.equal(lengths.snapshot().pageRequests, before);
    assertAnswer(direct.result, exhaustive(data, view, query), view);
    owner.reader.clear();
    bytes.canReadIdentityOrdinal = () => false;
    const paged = await observed(owner.reader, view, query);
    assert(lengths.snapshot().pageRequests > before);
    assertAnswer(paged.result, exhaustive(data, view, query), view);
    assert.deepEqual(direct.trace, paged.trace);
    assertSameWork(direct.result, paged.result);
  } finally { owner.close(); }
});

test('mixed immediate and pending ties preserve ranking, source order and work', async () => {
  const data = await fixture(), view = sources(data), owner = await runtime(data);
  try {
    const bytes = owner.reader.bytes, cached = bytes.cachedIdentityJSON.bind(bytes);
    const query = options(view, { limit: 52 });
    const cold = await observed(owner.reader, view, query);
    let hits = 0, misses = 0;
    bytes.cachedIdentityJSON = (ordinal, stats) => {
      if (hits > misses) { misses++; return undefined; }
      const json = cached(ordinal, stats);
      if (json !== undefined) hits++;
      return json;
    };
    const mixed = await observed(owner.reader, view, query);
    assert(hits > 0 && misses > 0);
    assertAnswer(mixed.result, exhaustive(data, view, query), view);
    assert.deepEqual(mixed.trace, cold.trace);
    assertSameWork(mixed.result, cold.result);
  } finally { owner.close(); }
});

test('in-block seeks choose the first eligible row across short and long jumps', () => {
  const docs = Uint32Array.from({ length: 256 }, (_, i) => 0xff000000 + i * i);
  const { cursor } = seekFixture();
  cursor.block = { docs }; cursor.meta = { first: docs[0], last: docs[255] };
  cursor.doc = docs[0];
  for (const row of [1, 2, 3, 7, 8, 15, 16, 17, 19, 128, 129, 191, 193, 254, 255]) {
    cursor.seek(docs[row - 1] + 1);
    assert.equal(cursor.row, row);
    assert.equal(cursor.doc, docs[row]);
    cursor.seek(docs[row]);
    assert.equal(cursor.row, row);
  }
});

test('warm finalists still fetch fresh objects and preserve the original abort reason', async () => {
  const data = await fixture(), a = sources(data), b = sources(data), owner = await runtime(data);
  try {
    const bytes = owner.reader.bytes, original = bytes.identityJSON.bind(bytes);
    const cold = await observed(owner.reader, a, options(a));
    let slow = 0;
    bytes.identityJSON = (...args) => { slow++; return original(...args); };
    const warm = await observed(owner.reader, b, options(b));
    assertAnswer(warm.result, exhaustive(data, b, options(b)), b);
    assert.deepEqual(warm.trace, cold.trace); assertSameWork(warm.result, cold.result);
    assert(warm.result.stats.shortlistIdentityLookups > warm.result.stats.shortlistTieIdentityLookups);
    assert.equal(slow, 0);
    const controller = new AbortController(), reason = Object.freeze({ at: 'cached identity' });
    const cached = bytes.cachedIdentityJSON.bind(bytes);
    bytes.cachedIdentityJSON = (...args) => {
      const value = cached(...args);
      if (value !== undefined) controller.abort(reason);
      return value;
    };
    await rejectsSame(owner.reader.search(options(b, { signal: controller.signal })), reason);
  } finally { owner.close(); }
});

test('full heads select every exact and in-gap ordinal on resident and delayed loads', async () => {
  for (const count of [2, 3, 15, 16, 17, 18, 19, 127, 239, 240, 241, 255, 256, 257]) {
    const docs = Uint32Array.from({ length: count }, (_, i) => 0xffe00000 + i * i + 5 * i);
    const meta = { first: docs[0], last: docs[count - 1], maxScore: 1 };
    const reader = { manifest: { documents: 0xffffffff }, metadata: {} };
    const cursor = new BlockCursor(reader, { df: count, blocks: 1, firstBlock: 0 }, { skippedPages: 0 });
    cursor.meta = meta;
    let loads = 0;
    cursor.load = () => Promise.resolve().then(() => {
      loads++; cursor.block = { docs }; cursor.row = 0;
    });
    for (let i = 1; i < count; i++) {
      for (const target of [docs[i - 1] + 1, docs[i]]) {
        cursor.row = 0; cursor.doc = docs[0]; cursor.block = undefined;
        await cursor.seek(target);
        assert.equal(cursor.row, i); assert.equal(cursor.doc, docs[i]);
        for (const from of [0, i >> 1, i - 19, i - 18, i - 17, i - 3, i - 2, i - 1]) {
          if (from < 0) continue;
          cursor.row = from; cursor.doc = docs[from];
          assert.equal(cursor.seek(target), undefined);
          assert.equal(cursor.row, i); assert.equal(cursor.doc, docs[i]);
        }
      }
    }
    assert.equal(loads, (count - 1) * 2);
    assert.equal(cursor.stats.skippedPages, 0);
    assert.equal(cursor.seek(meta.last + 1), undefined);
    assert.equal(cursor.doc, Infinity);
  }
});

test('descriptor bisection keeps high ordinals through synchronous and pending reads', async () => {
  for (const pending of [false, true]) {
    const blocks = 0xffffffff;
    const term = { firstBlock: 0, df: blocks, blocks, maxScore: 1 };
    const stats = { skippedPages: 0 };
    let reads = 0;
    const cursor = new BlockCursor({ manifest: { documents: blocks }, metadata: {
      block(id) {
        assert(Number.isInteger(id) && id >= 0 && id < blocks);
        assert(++reads < 200);
        const meta = { first: id, last: id, maxScore: 1 };
        return pending ? Promise.resolve(meta) : meta;
      },
    } }, term, stats);
    await cursor.initialize();
    for (const target of [0x80000003, 0xf1234567, blocks - 1]) {
      await cursor.seek(target);
      assert.equal(cursor.doc, target);
      assert.equal(cursor.blockLast, target);
      assert.equal(cursor.at, target);
      assert.equal(stats.skippedPages, target);
    }
    await cursor.seek(blocks);
    assert.equal(cursor.doc, Infinity);
    assert.equal(stats.skippedPages, blocks);
  }
});

test('the selected cursor boundary changes on commit, never on a speculative descriptor', async () => {
  for (const reject of [false, true]) {
    const reason = Symbol('probe');
    const { cursor, records, entered, release } = seekFixture({ pauseOrdinal: 6, reject, reason });
    await cursor.initialize();
    assert.equal(cursor.blockLast, 8);
    const pending = cursor.seek(74);
    await enteredBeforeCompletion(entered, pending);
    assert.equal(cursor.blockLast, 8);
    assert.strictEqual(cursor.meta, records[0]);
    release.resolve();
    if (reject) {
      await rejectsSame(pending, reason);
      assert.equal(cursor.blockLast, 8);
      assert.strictEqual(cursor.meta, records[0]);
    } else {
      await pending;
      assert.equal(cursor.blockLast, 78);
      assert.equal(cursor.doc, 74);
      await cursor.next();
      assert.equal(cursor.doc, 78);
      assert.equal(cursor.blockLast, 78);
      await cursor.next();
      assert.equal(cursor.doc, 80);
      assert.equal(cursor.blockLast, 88);
    }
  }
});

test('a synchronous traversal failure after resumption cleans up exactly once and preserves its reason',
  { timeout: 20000 }, async () => {
  const data = await fixture(), view = sources(data);
  for (const reason of [undefined, false, Symbol('synchronous next')]) {
    const owner = await runtime(data), { reader } = owner;
    const create = reader.createCursor.bind(reader), finish = reader.finishQuery.bind(reader);
    let advances = 0, cleanups = 0, callbacks = 0;
    reader.finishQuery = query => { cleanups++; return finish(query); };
    reader.createCursor = (...args) => {
      const cursor = create(...args), next = cursor.next.bind(cursor);
      cursor.next = () => {
        advances++;
        if (advances === 1) return Promise.resolve().then(next);
        if (advances === 2) throw reason;
        return next();
      };
      return cursor;
    };
    try {
      await rejectsSame(reader.search(options(view, {
        fetchSources: async ids => { callbacks++; return view.fetchSources(ids); },
      })), reason);
      assert.equal(advances, 2);
      assert.equal(cleanups, 1);
      assert.equal(callbacks, 0);
      assert.equal(reader.bytes.metadataInflater.snapshot().activeLeases, 0);
      reader.createCursor = create;
      const recovered = await observed(reader, view);
      assertAnswer(recovered.result, exhaustive(data, view, options(view)), view);
    } finally { owner.close(); }
  }
});

test('successive suspensions preserve the qualifying descriptor in a three-record cursor', async () => {
  for (const delayed of [false, true]) {
    const visits = [], targets = new Set();
    let hints;
    const reader = { manifest: { documents: 160 }, metadata: {
      blockInto(ordinal, output, stats, firstCursor, owner) {
        assert.strictEqual(firstCursor, ordinal === 0 ? cursor : undefined);
        assert.notStrictEqual(owner, cursor);
        if (ordinal === 0) hints = owner;
        assert.strictEqual(owner, hints);
        assert.equal(owner.frameGroup, visits.at(-1));
        owner.frameGroup = ordinal;
        visits.push(ordinal); targets.add(output);
        const fill = () => Object.assign(output, { first: ordinal * 10, last: ordinal * 10 + 8, maxScore: 1 });
        return delayed ? Promise.resolve().then(fill) : fill();
      },
    } };
    class Cursor extends BlockCursor {
      load() {
        const read = () => {
          this.block = { docs: Uint32Array.of(this.meta.first, this.meta.first + 4, this.meta.last) };
          this.row = 0;
        };
        if (delayed) return Promise.resolve().then(read);
        read();
      }
    }
    const stats = { skippedPages: 0 };
    const cursor = new Cursor(reader, { firstBlock: 0, blocks: 16, df: 48, maxScore: 1 }, stats);
    await cursor.initialize();
    const pending = cursor.seek(54);
    assert.equal(pending instanceof Promise, delayed);
    await pending;
    assert.deepEqual(visits, [0, 1, 2, 4, 8, 6, 5]);
    assert.equal(cursor.doc, 54); assert.equal(cursor.meta.first, 50);
    assert.equal(cursor.at, 5); assert.equal(cursor.row, 1);
    assert.equal(stats.skippedPages, 5);
    const saved = cursor.seekState;
    await cursor.seek(119);
    assert.strictEqual(cursor.seekState, saved);
    assert.equal(cursor.at, 12); assert.equal(cursor.doc, 120);
    assert.equal(cursor.meta.last, 128); assert.equal(stats.skippedPages, 11);
    assert.equal(targets.size, 3);
    assert.equal(Object.hasOwn(cursor, 'frameGroup'), false);
    assert.equal(cursor.seekState?.found, undefined);
  }
});
