import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompactTextReader } from '../src/fulltext/runtime/paged-compact.mjs';
import { HybridTextReader } from '../src/fulltext/runtime/hybrid-reader.mjs';
import { buildIndex } from '../src/fulltext/runtime/index.mjs';
import { writePagedIndex, pagedFiles } from './helpers/fulltext-fixtures.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import { compactFixture, memoryStore, sha256, deferred, within } from './helpers/fulltext-fixtures.mjs';
import { repackHybrid } from '../src/fulltext/runtime/repack-hybrid.mjs';
import { hybridFiles } from './helpers/fulltext-fixtures.mjs';

const root = mkdtempSync(join(tmpdir(), 'sso-maxscore-'));
after(() => rmSync(root, { recursive: true, force: true }));
let serial = 0;
const limits = { maximumInputGroupBytes: 65536, maximumInputRawBytes: 16384,
  scoreDictionary: { maximumRows: 16384, maximumHashSlots: 32768, maximumWorkspaceBytes: 2097152,
    maximumProbe: 4096, maximumProbes: 1048576, maximumSortComparisons: 1048576 } };
async function fixture(rows, chunkRows = 2) {
  const index = buildIndex(rows, { positions: true, chunkRows });
  const directory = join(root, 'native-' + serial++);
  const manifest = writePagedIndex(index, number => index.pages[number], directory);
  const files = new Map(); let sourceBytes = 0;
  for (const name of pagedFiles) {
    const bytes = readFileSync(join(directory, name)); files.set(name, bytes); sourceBytes += bytes.length;
  }
  assert(sourceBytes < 1048576);
  const chunks = new Map();
  for (const name of hybridFiles) chunks.set(name, []);
  const packed = await repackHybrid({ manifest, store: memoryStore(files), limits,
    sourceManifestSha256: sha256(Buffer.from(JSON.stringify(manifest) + '\n')),
    sink: { write(name, bytes) { if (bytes.length) chunks.get(name).push(Buffer.from(bytes)); } } });
  const hybrid = new Map();
  for (const [name, values] of chunks) hybrid.set(name, Buffer.concat(values));
  return { rows, manifest, compact: compactFixture(files, manifest),
    hybrid: { manifest: packed.manifest, files: hybrid } };
}
function readerFor(data, kind = 'hybrid') {
  const layout = data[kind], Reader = kind === 'hybrid' ? HybridTextReader : CompactTextReader;
  return new Reader(data.manifest, memoryStore(layout.files), {
    compactManifest: layout.manifest, cache: new PageCache(65536) });
}
function sourceMap(rows, start = 0) {
  const sources = new Map();
  for (let at = start; at < rows.length; at++) sources.set(rows[at].id, rows[at]);
  return sources;
}
function sourceRows(ids, sources) {
  const rows = [];
  for (const id of ids) if (sources.has(id)) rows.push(sources.get(id));
  return rows;
}
function bits(value) { const bytes = Buffer.alloc(8); bytes.writeDoubleLE(value); return bytes.toString('hex'); }
function exact(actual, expected) {
  assert.equal(actual.complete, true); assert.equal(expected.complete, true);
  assert.deepEqual(actual.expansion, expected.expansion);
  assert.equal(actual.results.length, expected.results.length);
  for (let at = 0; at < actual.results.length; at++) {
    assert.equal(actual.results[at].id, expected.results[at].id);
    assert.equal(bits(actual.results[at].score), bits(expected.results[at].score));
  }
}
function conserved(result) {
  const s = result.stats, distinct = new Set();
  for (const group of result.expansion.groups) for (const row of group) distinct.add(row.term);
  const terms = distinct.size;
  for (const [name, value] of Object.entries(s)) assert(Number.isFinite(value) && value >= 0, name);
  assert.equal(s.pages, s.decodes); assert(s.scoreEvaluations <= s.postings);
  assert(s.nominated <= s.steps); assert(s.nominated <= s.scoreEvaluations);
  assert(s.verified <= s.sourceCandidates); assert(s.sourceCandidates <= s.nominated);
  assert(s.maxScoreActivations <= 1); assert(s.maxScoreNonEssentialTerms <= terms);
  assert(s.maxScorePartialRejections <= s.maxScoreCandidates);
  assert(s.maxScoreNonEssentialProbes <= terms * s.maxScoreCandidates);
  assert.equal(s.maxScoreStateAllocatedBytes, terms * 30);
}
async function compare(data, kind, options, controlAlgorithm = 'exhaustive') {
  const active = readerFor(data, kind), oracle = readerFor(data, kind);
  try {
    const actual = await active.search({ ...options, algorithm: 'blockmax' });
    const expected = await oracle.search({ ...options, algorithm: controlAlgorithm });
    exact(actual, expected); return { actual, expected };
  } finally { active.clear(); oracle.clear(); }
}
async function rejectsSame(pending, reason) {
  let rejected = false;
  try { await pending; } catch (error) { rejected = true; assert.strictEqual(error, reason); }
  assert(rejected);
}
const strongRows = Array.from({ length: 384 }, (_, at) => ({
  id: String(1000 - at).padStart(4, '0'), title: 'common',
  body: at === 0 || at === 1 || at === 320 ? 'rare rare rare'
    : at === 80 || at === 160 || at === 240 ? 'rare ' + 'padding '.repeat(128) : 'padding',
}));
const basic = { text: 'common rare', mode: 'or', limit: 1, weights: [1, 1], sourcePolicy: 'snapshot' };

test('global MaxScore preserves exact scores while nonessential cursors lag and exhaust safely', async () => {
  const data = await fixture(strongRows);
  for (const kind of ['compact', 'hybrid']) for (const weights of [[1, 1], [3, 1]]) {
    const active = readerFor(data, kind), oracle = readerFor(data, kind), cursors = [];
    const create = active.createCursor.bind(active);
    active.createCursor = (...args) => { const cursor = create(...args); cursors.push(cursor); return cursor; };
    try {
      const actual = await active.search({ ...basic, weights, algorithm: 'blockmax' });
      const expected = await oracle.search({ ...basic, weights, algorithm: 'exhaustive' });
      exact(actual, expected); conserved(actual);
      assert.equal(actual.stats.maxScoreActivations, 1);
      assert.equal(actual.stats.maxScoreNonEssentialTerms, 1);
      assert(actual.stats.maxScorePartialRejections > 0); assert(actual.stats.maxScoreNonEssentialProbes > 0);
      assert(actual.stats.decodes < expected.stats.decodes);
      assert(actual.stats.scoreEvaluations < expected.stats.scoreEvaluations);
      let common, rare;
      for (const cursor of cursors) {
        if (cursor.term.df === strongRows.length) common = cursor;
        else if (cursor.term.df === 6) rare = cursor;
      }
      assert.equal(common.doc, 320); assert.equal(rare.doc, Infinity);
      assert.equal(actual.results[0].id, strongRows[320].id);
    } finally { active.clear(); oracle.clear(); }
  }
});

test('MaxScore keeps original Float64 query-order sums for skewed and repeated terms', async () => {
  const words = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'theta', 'kappa', 'omega'], rows = [];
  for (let at = 0; at < 80; at++) {
    const title = [], body = [];
    for (let word = 0; word < words.length; word++) if (at % (word + 1) === 0)
      for (let count = 0; count < 1 + (at + word) % 4; count++) (word % 2 ? title : body).push(words[word]);
    rows.push({ id: String(80 - at).padStart(3, '0'), title: title.join(' '), body: body.join(' ') });
  }
  const data = await fixture(rows, 3); let activations = 0;
  for (let shift = 0; shift < words.length; shift++) {
    const query = [];
    for (let at = 0; at < words.length; at++) query.push(words[(shift + at) % words.length]);
    if (shift % 2) query.push(query[0]);
    for (const weights of [[1, 1], [3, 1]]) {
      const { actual } = await compare(data, 'hybrid', {
        text: query.join(' '), mode: 'or', weights, limit: 4, sourcePolicy: 'snapshot' });
      conserved(actual); activations += actual.stats.maxScoreActivations;
    }
  }
  assert(activations > 0);
  const unicode = await fixture([
    { id: 'z', title: '東京 café กา', body: 'alpha' },
    { id: 'a', title: '東京', body: 'cafe\u0301 กา' },
    { id: 'b', title: 'alpha', body: 'กา' },
  ], 1);
  for (const text of ['東京 café กา', 'cafe\u0301 東京 東京', 'กา alpha'])
    await compare(unicode, 'hybrid', { text, mode: 'or', weights: [3, 1], limit: 2, sourcePolicy: 'snapshot' });
});

test('MaxScore retains equality at prefix and partial-bound tie boundaries', async () => {
  const prefixData = await fixture([
    { id: 'z', title: 'alpha', body: '' }, { id: 'a', title: 'beta', body: '' },
  ], 1);
  const prefix = await compare(prefixData, 'hybrid', { ...basic, text: 'alpha beta' });
  assert.equal(prefix.actual.results[0].id, 'a');
  assert.equal(prefix.actual.stats.maxScoreNonEssentialTerms, 0);
  const rows = Array.from({ length: 64 }, (_, at) => ({
    id: at === 0 ? 'z' : at === 32 ? 'a' : 'n' + String(at).padStart(3, '0'),
    title: 'common', body: at === 0 || at === 32 ? 'rare' : 'padding',
  }));
  const data = await fixture(rows, 1), active = readerFor(data), oracle = readerFor(data), cursors = [];
  const create = active.createCursor.bind(active);
  active.createCursor = (...args) => { const cursor = create(...args); cursors.push(cursor); return cursor; };
  try {
    const expected = await oracle.search({ ...basic, algorithm: 'exhaustive' });
    const actual = await active.search({ ...basic, algorithm: 'blockmax' });
    exact(actual, expected); conserved(actual); assert.equal(actual.results[0].id, 'a');
    assert.equal(bits(cursors[0].termMaximum + cursors[1].termMaximum), bits(expected.results[0].score));
    assert.equal(actual.stats.maxScoreActivations, 1);
    assert(actual.stats.maxScoreNonEssentialProbes > 0); assert.equal(actual.stats.maxScorePartialRejections, 0);
  } finally { active.clear(); oracle.clear(); }
});

test('MaxScore derives thresholds only from current-source eligible retained hits', async () => {
  const rows = Array.from({ length: 48 }, (_, at) => ({
    id: String(48 - at).padStart(3, '0'), title: 'common', body: at < 20 ? 'rare' : '',
  }));
  const data = await fixture(rows), current = sourceMap(rows, 20);
  const options = { ...basic, sourcePolicy: 'current', sourceBatch: 32, limit: 3,
    fetchSources: async ids => sourceRows(ids, current) };
  const found = await compare(data, 'hybrid', options);
  assert.equal(found.actual.results.length, 3);
  assert(found.actual.results.every(row => current.has(row.id))); conserved(found.actual);
  const missing = await compare(data, 'hybrid', { ...options, fetchSources: async () => [] });
  assert.deepEqual(missing.actual.results, []); assert.equal(missing.actual.stats.maxScoreActivations, 0);
  const strong = await fixture(strongRows);
  const { actual } = await compare(strong, 'hybrid', { ...basic, sourcePolicy: 'current', sourceBatch: 1,
    fetchSources: async ids => ids.map(id => ({ id, title: 'common', body: '' })) });
  // Essential indexed terms do not become required current-source terms.
  assert.equal(actual.results[0].id, strongRows[320].id);
  assert.equal(actual.stats.maxScoreActivations, 1); conserved(actual);
});

test('MaxScore falls back exactly for other modes unsupported weights and empty requests', async () => {
  const data = await fixture([
    { id: 'd', title: 'alpha beta', body: 'gamma' },
    { id: 'c', title: 'alpha gamma beta', body: 'alpha' },
    { id: 'b', title: 'beta alpha', body: '' },
    { id: 'a', title: 'alpha', body: 'beta gamma' },
  ], 1);
  const cases = [];
  for (const mode of ['and', 'phrase', 'near']) for (const weights of [[1, 1], [3, 1]])
    cases.push({ text: 'alpha beta', mode, weights, slop: 2, limit: 3, sourcePolicy: 'snapshot' });
  for (const weights of [[2, 1], [0, 1], [1, 0], [0, 0]])
    cases.push({ text: 'alpha beta', mode: 'or', weights, limit: 3, sourcePolicy: 'snapshot' });
  cases.push({ ...basic, limit: 0 }, { ...basic, text: '' }, { ...basic, text: 'missing' });
  for (const options of cases) {
    const { actual, expected } = await compare(data, 'hybrid', options, 'blockmax');
    assert.deepEqual(actual.stats, expected.stats);
    assert.equal(actual.stats.maxScoreStateAllocatedBytes, undefined);
  }
});

test('MaxScore held nonessential I/O preserves ALS cancellation concurrent searches and recovery', async () => {
  const data = await fixture(strongRows), active = readerFor(data), oracle = readerFor(data);
  const context = new AsyncLocalStorage(), held = { query: 'held' }, surviving = { query: 'surviving' }, recovery = { query: 'recovery' };
  const owners = new Map(), observed = new Set(), fetched = new Set(), finished = new Set();
  const entered = deferred(), release = deferred(), controller = new AbortController(), reason = Object.freeze({ cancelled: 'nonessential' });
  const sources = sourceMap(strongRows);
  const create = active.createCursor.bind(active), readBlock = active.metadata.blockInto.bind(active.metadata);
  const finish = active.finishQuery.bind(active); let hold = true, pending;
  active.createCursor = (term, stats, query, signal, constant) => {
    const owner = context.getStore(); assert([held, surviving, recovery].includes(owner));
    if (owners.has(stats)) assert.strictEqual(owners.get(stats), owner); else owners.set(stats, owner);
    const cursor = create(term, stats, query, signal, constant);
    if (term.df === strongRows.length) {
      const seek = cursor.seek.bind(cursor);
      cursor.seek = target => { if (target >= 320) owner.nonessential = true; return seek(target); };
    }
    return cursor;
  };
  active.metadata.blockInto = async (ordinal, output, stats) => {
    const owner = owners.get(stats); assert.strictEqual(context.getStore(), owner);
    const value = await readBlock(ordinal, output, stats); assert.strictEqual(context.getStore(), owner);
    if (owner.nonessential) {
      assert.equal(stats.maxScoreActivations, 1); assert(stats.maxScoreNonEssentialProbes > 0);
      observed.add(owner);
      if (hold && owner === held) { hold = false; entered.resolve(); await release.promise; assert.strictEqual(context.getStore(), held); }
    }
    return value;
  };
  active.finishQuery = async query => {
    const owner = context.getStore();
    try { await finish(query); } finally { assert.strictEqual(context.getStore(), owner); finished.add(owner); }
  };
  const fetchSources = owner => async ids => {
    assert.strictEqual(context.getStore(), owner); await Promise.resolve();
    assert.strictEqual(context.getStore(), owner); fetched.add(owner); return sourceRows(ids, sources);
  };
  const options = { ...basic, sourcePolicy: 'current', sourceBatch: 1 };
  try {
    pending = context.run(held, () => active.search({ ...options, algorithm: 'blockmax',
      fetchSources: fetchSources(held), signal: controller.signal }));
    await within(entered.promise, 'Nonessential descriptor read did not suspend');
    assert.equal(context.getStore(), undefined); active.clear();
    const survivor = await context.run(surviving, () => active.search({ ...options,
      algorithm: 'blockmax', fetchSources: fetchSources(surviving) }));
    const expected = await oracle.search({ ...options, algorithm: 'exhaustive',
      fetchSources: async ids => sourceRows(ids, sources) });
    exact(survivor, expected); conserved(survivor); const saved = JSON.stringify(survivor.results);
    controller.abort(reason); release.resolve(); await rejectsSame(pending, reason);
    assert.equal(context.getStore(), undefined); assert.equal(JSON.stringify(survivor.results), saved);
    const recovered = await context.run(recovery, () => active.search({ ...options,
      algorithm: 'blockmax', fetchSources: fetchSources(recovery) }));
    exact(recovered, expected); conserved(recovered);
    assert.deepEqual(observed, new Set([held, surviving, recovery]));
    assert.deepEqual(fetched, new Set([held, surviving, recovery]));
    assert.deepEqual(finished, new Set([held, surviving, recovery]));
    assert.equal(owners.size, 3); assert.equal(context.getStore(), undefined);
  } finally {
    release.resolve(); if (pending) await pending.catch(() => {});
    active.clear(); oracle.clear(); context.disable();
  }
});

test('MaxScore preserves native source reentry and arbitrary failure identity after activation', async () => {
  const data = await fixture(strongRows), active = readerFor(data), oracle = readerFor(data);
  const context = new AsyncLocalStorage(), outer = { query: 'outer' }, inner = { query: 'inner' };
  const sources = sourceMap(strongRows);
  const options = { ...basic, sourcePolicy: 'current', sourceBatch: 1 };
  const readBlock = active.metadata.blockInto.bind(active.metadata);
  active.metadata.blockInto = async (ordinal, output, stats) => {
    const owner = context.getStore(); assert(owner === outer || owner === inner);
    const value = await readBlock(ordinal, output, stats); assert.strictEqual(context.getStore(), owner); return value;
  };
  let nested;
  try {
    const actual = await context.run(outer, () => active.search({ ...options, algorithm: 'blockmax',
      fetchSources: async ids => {
        assert.strictEqual(context.getStore(), outer);
        if (!nested) {
          nested = await context.run(inner, () => active.search({ ...basic, algorithm: 'blockmax' }));
          assert.strictEqual(context.getStore(), outer);
        }
        await Promise.resolve(); assert.strictEqual(context.getStore(), outer);
        return sourceRows(ids, sources);
      } }));
    exact(actual, await oracle.search({ ...options, algorithm: 'exhaustive',
      fetchSources: async ids => sourceRows(ids, sources) }));
    exact(nested, await oracle.search({ ...basic, algorithm: 'exhaustive' }));
    conserved(actual); conserved(nested); assert.equal(context.getStore(), undefined);
  } finally { active.clear(); oracle.clear(); context.disable(); }
  for (const reason of [undefined, null, false, 0, 'source failure', Object.freeze({ failure: 'source' }), new Error('source')]) {
    const faulty = readerFor(data); let calls = 0, finished = 0, queryStats;
    const create = faulty.createCursor.bind(faulty), finish = faulty.finishQuery.bind(faulty);
    faulty.createCursor = (...args) => { queryStats = args[1]; return create(...args); };
    faulty.finishQuery = async query => { try { await finish(query); } finally { finished++; } };
    try {
      await rejectsSame(faulty.search({ ...options, algorithm: 'blockmax', fetchSources: async ids => {
        if (++calls > 1) { await Promise.resolve(); throw reason; }
        return sourceRows(ids, sources);
      } }), reason);
      assert.equal(queryStats.maxScoreActivations, 1); assert.equal(finished, 1);
      const recovered = await faulty.search({ ...basic, algorithm: 'blockmax' });
      assert.equal(recovered.results[0].id, strongRows[320].id); conserved(recovered); assert.equal(finished, 2);
    } finally { faulty.clear(); }
  }
  for (const reason of [undefined, Object.freeze({ failure: 'metadata' })]) {
    const faulty = readerFor(data); let probing = false, finished = 0, queryStats;
    const create = faulty.createCursor.bind(faulty), block = faulty.metadata.blockInto.bind(faulty.metadata);
    const finish = faulty.finishQuery.bind(faulty);
    faulty.createCursor = (...args) => {
      queryStats = args[1]; const cursor = create(...args);
      if (args[0].df === strongRows.length) {
        const seek = cursor.seek.bind(cursor); cursor.seek = target => { if (target >= 320) probing = true; return seek(target); };
      }
      return cursor;
    };
    faulty.metadata.blockInto = async (...args) => { if (probing) throw reason; return await block(...args); };
    faulty.finishQuery = async query => { try { await finish(query); } finally { finished++; } };
    try {
      await rejectsSame(faulty.search({ ...basic, algorithm: 'blockmax' }), reason);
      assert.equal(queryStats.maxScoreActivations, 1); assert(queryStats.maxScoreNonEssentialProbes > 0); assert.equal(finished, 1);
      faulty.metadata.blockInto = block;
      const recovered = await faulty.search({ ...basic, algorithm: 'blockmax' });
      assert.equal(recovered.results[0].id, strongRows[320].id); conserved(recovered); assert.equal(finished, 2);
    } finally { faulty.clear(); }
  }
});

test('covered block bounds reject weak candidates before document length and score reads', async () => {
  const data = await fixture(strongRows);
  for (const kind of ['compact', 'hybrid']) for (const weights of [[1, 1], [3, 1]]) {
    const { actual, expected } = await compare(data, kind, { ...basic, weights });
    conserved(actual);
    assert(actual.stats.maxScoreBlockRejections > 0);
    assert(actual.stats.maxScoreBlockRejections <= actual.stats.maxScorePartialRejections);
    assert(actual.stats.documentLengthReads < expected.stats.documentLengthReads);
    assert(actual.stats.scoreEvaluations < expected.stats.scoreEvaluations);
  }
});

test('covered block bounds retain the global maximum beyond a lagging descriptor', async () => {
  const rows = Array.from({ length: 96 }, (_, at) => {
    const common = at === 80 ? 40 : 1;
    const rare = at === 0 || at === 80 ? 3 : at === 32 || at === 64 ? 1 : 0;
    const length = at === 80 ? 1001 : 1000;
    return { id: at === 0 ? 'z-seed' : at === 80 ? 'a-late' : 'x-' + String(at),
      title: 'common '.repeat(common),
      body: 'rare '.repeat(rare) + 'padding '.repeat(length - common - rare) };
  });
  const data = await fixture(rows);
  for (const kind of ['compact', 'hybrid']) for (const weights of [[1, 1], [3, 1]]) {
    const active = readerFor(data, kind), oracle = readerFor(data, kind);
    const create = active.createCursor.bind(active);
    let lateSeekWasBeyondDescriptor = false;
    active.createCursor = (...args) => {
      const cursor = create(...args);
      if (cursor.term.df === rows.length) {
        const seek = cursor.seek.bind(cursor);
        cursor.seek = target => {
          if (target === 80 && cursor.meta.last < target) lateSeekWasBeyondDescriptor = true;
          return seek(target);
        };
      }
      return cursor;
    };
    try {
      const actual = await active.search({ ...basic, weights, algorithm: 'blockmax' });
      const expected = await oracle.search({ ...basic, weights, algorithm: 'exhaustive' });
      exact(actual, expected); conserved(actual);
      assert.equal(actual.results[0].id, 'a-late');
      assert(actual.stats.maxScoreActivations > 0);
      assert(lateSeekWasBeyondDescriptor);
    } finally { active.clear(); oracle.clear(); }
  }
});

test('covered block bounds retain equal-score candidates for lexical tie resolution', async () => {
  const rows = Array.from({ length: 96 }, (_, at) => ({
    id: at === 0 ? 'z-first' : at === 80 ? 'a-later' : 'x-' + String(at),
    title: 'common', body: at === 0 || at === 80 ? 'rare rare rare' : 'padding padding padding',
  }));
  const data = await fixture(rows, 1);
  for (const kind of ['compact', 'hybrid']) for (const weights of [[1, 1], [3, 1]]) {
    const { actual, expected } = await compare(data, kind, { ...basic, weights });
    conserved(actual);
    assert.equal(actual.results[0].id, 'a-later');
    assert.equal(actual.stats.maxScoreActivations, 1);
    assert(actual.stats.maxScoreCandidates > 0);
    assert.equal(actual.stats.maxScoreBlockRejections, 0);
    assert.equal(bits(actual.results[0].score), bits(expected.results[0].score));
  }
});

test('covered block windows stop before an absent cursor enters an unloaded block', async () => {
  const rows = Array.from({ length: 96 }, (_, at) => {
    const alpha = at === 90 ? 8 : [0, 24, 40, 64].includes(at) ? 1 : 0;
    const beta = at === 94 ? 8 : [0, 16, 32, 64].includes(at) ? 1 : 0;
    const length = at === 90 || at === 94 ? 10 : at === 64 ? 80
      : alpha || beta ? (at === 0 ? 100 : 120) : 100;
    return { id: at === 64 ? 'a-combined' : 'z-' + String(at), title: 'common',
      body: 'alpha '.repeat(alpha) + 'beta '.repeat(beta) + 'padding '.repeat(length - 1 - alpha - beta) };
  });
  const data = await fixture(rows);
  for (const kind of ['compact', 'hybrid']) for (const weights of [[1, 1], [3, 1]]) {
    const active = readerFor(data, kind), oracle = readerFor(data, kind);
    const create = active.createCursor.bind(active);
    let partialUnloadedWindow = false;
    active.createCursor = (...args) => {
      const cursor = create(...args), seek = cursor.seek.bind(cursor);
      cursor.seek = target => {
        if (target === 40 && !cursor.block && cursor.meta.first === 32 && cursor.meta.last === 64)
          partialUnloadedWindow = true;
        return seek(target);
      };
      return cursor;
    };
    try {
      const options = { ...basic, text: 'common alpha beta', weights };
      const actual = await active.search({ ...options, algorithm: 'blockmax' });
      const expected = await oracle.search({ ...options, algorithm: 'exhaustive' });
      exact(actual, expected); conserved(actual);
      assert.equal(actual.results[0].id, 'a-combined');
      assert(actual.stats.maxScoreBlockRejections > 0);
      assert(partialUnloadedWindow);
    } finally { active.clear(); oracle.clear(); }
  }
});

test('covered block skips leave nonessential cursors for competitive probes', async () => {
  const data = await fixture(strongRows);
  for (const kind of ['compact', 'hybrid']) for (const weights of [[1, 1], [3, 1]]) {
    const active = readerFor(data, kind), oracle = readerFor(data, kind);
    const create = active.createCursor.bind(active);
    let activeSeeks = 0, seeksWithoutProbe = 0, previousProbes = 0;
    active.createCursor = (...args) => {
      const cursor = create(...args), stats = args[1];
      if (cursor.term.df === strongRows.length) {
        const seek = cursor.seek.bind(cursor);
        cursor.seek = target => {
          if (stats.maxScoreActivations) {
            activeSeeks++;
            if (stats.maxScoreNonEssentialProbes <= previousProbes) seeksWithoutProbe++;
            previousProbes = stats.maxScoreNonEssentialProbes;
          }
          return seek(target);
        };
      }
      return cursor;
    };
    try {
      const actual = await active.search({ ...basic, weights, algorithm: 'blockmax' });
      const expected = await oracle.search({ ...basic, weights, algorithm: 'exhaustive' });
      exact(actual, expected); conserved(actual);
      assert.equal(actual.stats.maxScoreActivations, 1);
      assert.equal(actual.stats.maxScoreNonEssentialTerms, 1);
      assert(actual.stats.maxScoreBlockRejections > 0);
      assert(activeSeeks > 0);
      assert.equal(seeksWithoutProbe, 0);
      assert.equal(actual.results[0].id, strongRows[320].id);
    } finally { active.clear(); oracle.clear(); }
  }
});
