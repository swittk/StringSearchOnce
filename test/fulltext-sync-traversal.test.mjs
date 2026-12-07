import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, buildFullTextIndex, createFullTextAnalyzer } from '../dist/fulltext.js';
import { BlockCursor } from '../src/fulltext/runtime/paged-compact.mjs';
import { prepareDocumentGroupLengths } from '../src/fulltext/runtime/document-groups-reader.mjs';
import { RemappedDocumentTextReader } from '../src/fulltext/runtime/remapped-document-storage.mjs';
import { createPackedDocumentLengthOwner } from '../src/fulltext/runtime/packed-document-lengths-storage.mjs';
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
  const lengths = dense ? await prepareDocumentGroupLengths({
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
    const owner = await runtime(data, dense), query = options(view, { mode: 'and', weights: [2, 4] });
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
        mode: kind === 'positions' ? 'phrase' : 'and', weights: [2, 4], signal: controller.signal,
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
