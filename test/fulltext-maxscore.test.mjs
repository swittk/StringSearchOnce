import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildIndex, inverseDocumentFrequency, lengthNormalization, scorePreparedFrequency, scoreFrequency,
  scoreTerm,
} from '../src/fulltext/runtime/index.mjs';
import {
  writePagedIndex, pagedFiles, NativeFixtureReader, memoryStore, deferred, within,
} from './helpers/fulltext-fixtures.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import {
  weighted31Upper, useCorpusStatistics, scaleCorpusBlock, scaleCorpusTerm,
} from '../src/fulltext/runtime/ranking.mjs';

const root = mkdtempSync(join(tmpdir(), 'sso-maxscore-'));
after(() => rmSync(root, { recursive: true, force: true }));
let serial = 0;
async function fixture(rows, chunkRows = 2) {
  const index = buildIndex(rows, { positions: true, chunkRows });
  const directory = join(root, 'native-' + serial++);
  const manifest = writePagedIndex(index, number => index.pages[number], directory);
  const files = new Map(); let sourceBytes = 0;
  for (const name of pagedFiles) {
    const bytes = readFileSync(join(directory, name)); files.set(name, bytes); sourceBytes += bytes.length;
  }
  assert(sourceBytes < 1048576);
  return { rows, manifest, files };
}
function readerFor(data) {
  return new NativeFixtureReader(data.manifest, memoryStore(data.files), {
    cache: new PageCache(65536) });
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
async function compare(data, options, controlAlgorithm = 'exhaustive') {
  const active = readerFor(data), oracle = readerFor(data);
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
  for (const weights of [[1, 1], [3, 1]]) {
    const active = readerFor(data), oracle = readerFor(data), cursors = [];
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
      const { actual } = await compare(data, {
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
    await compare(unicode, { text, mode: 'or', weights: [3, 1], limit: 2, sourcePolicy: 'snapshot' });
});

test('MaxScore keeps exact scores and still prunes with more terms than the short sort takes', async () => {
  const words = Array.from({ length: 90 }, (_, i) => 'word' + i), rows = [];
  for (let at = 0; at < 160; at++) {
    const fields = [[], []];
    for (let word = 0; word < words.length; word++) if ((at * 7 + word * word) % (1 + word % 23) === 0)
      for (let count = 0; count <= (at + word) % 3; count++) fields[word % 2].push(words[word]);
    rows.push({ id: String(at).padStart(3, '0'), title: fields[0].join(' '), body: fields[1].join(' ') });
  }
  const data = await fixture(rows, 3); let nonEssential = 0;
  for (const length of [16, 17, 40, 90]) for (const weights of [[1, 1], [3, 1]]) for (const limit of [1, 5]) {
    const text = words.map((_, at) => words[(at * 37 + length) % words.length]).slice(0, length).join(' ');
    const { actual } = await compare(data, { text, mode: 'or', weights, limit, sourcePolicy: 'snapshot' });
    conserved(actual); if (length > 16) nonEssential += actual.stats.maxScoreNonEssentialTerms;
  }
  assert(nonEssential > 0);
});

test('MaxScore retains equality at prefix and partial-bound tie boundaries', async () => {
  const prefixData = await fixture([
    { id: 'z', title: 'alpha', body: '' }, { id: 'a', title: 'beta', body: '' },
  ], 1);
  const prefix = await compare(prefixData, { ...basic, text: 'alpha beta' });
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
  const found = await compare(data, options);
  assert.equal(found.actual.results.length, 3);
  assert(found.actual.results.every(row => current.has(row.id))); conserved(found.actual);
  const missing = await compare(data, { ...options, fetchSources: async () => [] });
  assert.deepEqual(missing.actual.results, []); assert.equal(missing.actual.stats.maxScoreActivations, 0);
  const strong = await fixture(strongRows);
  const { actual } = await compare(strong, { ...basic, sourcePolicy: 'current', sourceBatch: 1,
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
    const { actual } = await compare(data, options);
    assert.equal(actual.stats.maxScoreStateAllocatedBytes, undefined);
  }
});

test('MaxScore held nonessential I/O preserves ALS cancellation concurrent searches and recovery', async () => {
  const data = await fixture(strongRows), active = readerFor(data), oracle = readerFor(data);
  const context = new AsyncLocalStorage(), held = { query: 'held' }, surviving = { query: 'surviving' }, recovery = { query: 'recovery' };
  const owners = new Map(), observed = new Set(), fetched = new Set(), finished = new Set();
  const entered = deferred(), release = deferred(), controller = new AbortController(), reason = Object.freeze({ cancelled: 'nonessential' });
  const sources = sourceMap(strongRows);
  const create = active.createCursor.bind(active), readBlock = active.metadata.block.bind(active.metadata);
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
  active.metadata.block = async (ordinal, stats) => {
    const owner = owners.get(stats); assert.strictEqual(context.getStore(), owner);
    const value = await readBlock(ordinal, stats); assert.strictEqual(context.getStore(), owner);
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
  const readBlock = active.metadata.block.bind(active.metadata);
  active.metadata.block = async (ordinal, stats) => {
    const owner = context.getStore(); assert(owner === outer || owner === inner);
    const value = await readBlock(ordinal, stats); assert.strictEqual(context.getStore(), owner); return value;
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
    const create = faulty.createCursor.bind(faulty), block = faulty.metadata.block.bind(faulty.metadata);
    const finish = faulty.finishQuery.bind(faulty);
    faulty.createCursor = (...args) => {
      queryStats = args[1]; const cursor = create(...args);
      if (args[0].df === strongRows.length) {
        const seek = cursor.seek.bind(cursor); cursor.seek = target => { if (target >= 320) probing = true; return seek(target); };
      }
      return cursor;
    };
    faulty.metadata.block = async (...args) => { if (probing) throw reason; return await block(...args); };
    faulty.finishQuery = async query => { try { await finish(query); } finally { finished++; } };
    try {
      await rejectsSame(faulty.search({ ...basic, algorithm: 'blockmax' }), reason);
      assert.equal(queryStats.maxScoreActivations, 1); assert(queryStats.maxScoreNonEssentialProbes > 0); assert.equal(finished, 1);
      faulty.metadata.block = block;
      const recovered = await faulty.search({ ...basic, algorithm: 'blockmax' });
      assert.equal(recovered.results[0].id, strongRows[320].id); conserved(recovered); assert.equal(finished, 2);
    } finally { faulty.clear(); }
  }
});

test('covered block bounds reject weak candidates before document length and score reads', async () => {
  const data = await fixture(strongRows);
  for (const weights of [[1, 1], [3, 1]]) {
    const { actual, expected } = await compare(data, { ...basic, weights });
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
  for (const weights of [[1, 1], [3, 1]]) {
    const active = readerFor(data), oracle = readerFor(data);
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
  for (const weights of [[1, 1], [3, 1]]) {
    const { actual, expected } = await compare(data, { ...basic, weights });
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
  for (const suspend of [false, true]) for (const weights of [[1, 1], [3, 1]]) {
    const active = readerFor(data), oracle = readerFor(data);
    const create = active.createCursor.bind(active);
    let partialUnloadedWindow = false;
    active.createCursor = (...args) => {
      const cursor = create(...args), seek = cursor.seek.bind(cursor);
      const observe = target => {
        if (target === 40 && !cursor.block && cursor.meta.first === 32 && cursor.meta.last === 64)
          partialUnloadedWindow = true;
        return seek(target);
      };
      // A delayed skip must retain the original membership of later
      // cursors even after an earlier cursor has crossed the window.
      cursor.seek = suspend ? async target => {
        await new Promise(resolve => setImmediate(resolve));
        return observe(target);
      } : observe;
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
  for (const weights of [[1, 1], [3, 1]]) {
    const active = readerFor(data), oracle = readerFor(data);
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

test('prepared scoring preserves the original binary64 operation order at short length boundaries', async () => {
  const lengths = [1, 2, 3, 31, 127, 254, 255, 256, 257, 511];
  const total = 1103, inputs = new Map();
  const rows = Array.from({ length: total }, (_, i) => {
    const length = i % 13 ? 4 + i % 7 : lengths[Math.floor(i / 13) % lengths.length];
    const title = i % 2, body = Math.min(length - title, title ? i % 3 : 1 + i % 3);
    const id = 'row-' + String(i).padStart(4, '0');
    inputs.set(id, { title, body, length });
    return { id, title: 'word '.repeat(title), body: 'word '.repeat(body) + 'extra '.repeat(length - title - body) };
  });
  const data = await fixture(rows, 256);
  const average = data.manifest.totalTokens / total, idf = Math.log1p(0.5 / (total + 0.5));
  for (const weights of [[1, 1], [3, 1], [0.5, 0.5]]) {
    const reader = readerFor(data);
    let pageWaits = 0, headWaits = 0;
    // Exercise both waits around the length lookup. One pass keeps
    // asynchronous boundaries even for a resident page or posting.
    if (weights[0] === 3) {
      const page = reader.bytes.documentPage.bind(reader.bytes);
      reader.bytes.documentPage = async (...args) => {
        pageWaits++;
        await new Promise(resolve => setImmediate(resolve));
        return page(...args);
      };
      const create = reader.createCursor.bind(reader);
      reader.createCursor = (...args) => {
        const cursor = create(...args), load = cursor.load.bind(cursor);
        cursor.load = async () => {
          headWaits++;
          await new Promise(resolve => setImmediate(resolve));
          await load();
        };
        return cursor;
      };
    }
    try {
      const actual = await reader.search({ ...basic, text: 'word', weights, limit: total, algorithm: 'blockmax' });
      if (weights[0] === 3) assert(pageWaits > 0 && headWaits > 0);
      assert.equal(actual.results.length, total);
      for (const hit of actual.results) {
        const { title, body, length } = inputs.get(hit.id);
        const tf = weights[0] * title + weights[1] * body;
        const ref = idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * length / average));
        assert.equal(bits(hit.score), bits(ref));
      }
    } finally { reader.clear(); }
  }
});

test('weighted block ceilings preserve every outward rounding at exponent boundaries', () => {
  const data = new DataView(new ArrayBuffer(8)), margin = 1 + 2 ** -50;
  const step = (x, shift) => {
    if (x === Infinity && shift > 0n) return x;
    if (x === 0 && shift < 0n) return 0;
    data.setFloat64(0, x);
    data.setBigUint64(0, data.getBigUint64(0) + shift);
    return data.getFloat64(0);
  };
  const up = x => step(x, 1n), down = x => step(x, -1n);
  function reference(m, c) {
    if (m === 0) return 0;
    if (!(m >= 2 ** -100 && m <= 128 && c > 0 && Number.isFinite(c))) return Infinity;
    const high = up(m * margin);
    const numerator = up(up(c * 3) * high);
    const denominator = down(c + down(2 * high));
    if (!(denominator > 0) || !Number.isFinite(denominator) || !Number.isFinite(numerator)) return Infinity;
    const result = up(up(numerator / denominator) * margin);
    return Number.isFinite(result) && result >= 0 ? result : Infinity;
  }
  const inputs = [0, -0, -1, NaN, Infinity, Number.MIN_VALUE, Number.MAX_VALUE];
  for (let e = -100; e <= 7; e++) {
    const power = 2 ** e, transition = power / margin;
    for (const x of [power, transition, 1.5 * power]) inputs.push(down(x), x, up(x));
  }
  // Sweep the small-product cutoff and the subnormal transition, and
  // sample bounded positive significands throughout the exponent range.
  let seed = 17031;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const check = (m, c) => assert.equal(weighted31Upper(m, c), reference(m, c));
  for (let e = -1074; e <= 1023; e++) {
    const power = 2 ** e;
    for (const c of [down(power), power, up(power), (1 + random()) * power]) {
      check(2 ** -100, c);
      check(128, c);
      check((1 + random()) * 2 ** (Math.floor(107 * random()) - 100), c);
    }
  }
  for (let i = 0; i < 16384; i++)
    check((1 + random()) * 2 ** (Math.floor(107 * random()) - 100),
      (1 + random()) * 2 ** (Math.floor(40 * random()) - 34));
  for (const edge of [2 ** -256, 2 ** 256]) {
    for (const c of [down(edge), edge, up(edge)]) {
      for (const m of inputs) check(m, c);
    }
  }
  for (const maximum of inputs) {
    for (const constant of [0, -1, NaN, Infinity, Number.MIN_VALUE, 2 ** -34, 0.1, 1, 2.2, 32,
      70.40000000000002, 2 ** 1021, Number.MAX_VALUE]) {
      assert.equal(weighted31Upper(maximum, constant), reference(maximum, constant));
    }
  }
});

test('query-order scores preserve moving absent prefixes and suffixes beyond a word', async () => {
  const terms = Array.from({ length: 40 }, (_, at) => 'unit' + at);
  const rows = Array.from({ length: 240 }, (_, at) => ({
    id: String(400 - at), title: terms[at % terms.length],
    body: 'shared ' + terms[(at * 11 + 3) % terms.length] + (at % 5 ? '' : ' ' + terms[at % terms.length]),
  }));
  const data = await fixture(rows, 12);
  let active = 0;
  for (const weights of [[1, 1], [3, 1]]) {
    for (const position of [0, 20, 40]) {
      const tokens = terms.slice(); tokens.splice(position, 0, 'shared');
      const { actual } = await compare(data, { ...basic, weights, limit: 5, text: tokens.join(' ') });
      conserved(actual);
      assert.equal(actual.stats.maxScoreStateAllocatedBytes, tokens.length * 30);
      active += actual.stats.maxScoreCandidates;
    }
  }
  assert(active > 0);
  // The eligible set never fills this heap, even with every term
  // present. No threshold is published during this search.
  const { actual } = await compare(data, {
    ...basic, limit: rows.length + 1, text: ['shared', ...terms].join(' '),
  });
  assert.equal(actual.results.length, rows.length);
  assert.equal(actual.stats.maxScorePartitions, 0);
  assert.equal(actual.stats.maxScoreNonEssentialTerms, 0);
  assert.equal(actual.stats.maxScoreStateAllocatedBytes, (terms.length + 1) * 30);
});

test('tied essentials inside an absent interval preserve weak blocks and a later winner', async () => {
  const rows = strongRows.map((row, at) => {
    let body = 'padding';
    if (at < 2 || (at >= 340 && at % 2 === 0)) body = 'seed';
    if (at === 80 || at === 160 || at === 240) body = 'alpha beta ' + 'padding '.repeat(128);
    if (at === 320) body = 'alpha alpha alpha beta beta beta';
    if (at === 361) body = 'left';
    if (at === 379) body = 'right';
    return { ...row, body };
  });
  const data = await fixture(rows);
  let rejected = 0;
  for (const weights of [[1, 1], [3, 1]]) {
    for (const text of ['left common alpha seed beta right', 'right beta seed alpha common left']) {
      const { actual } = await compare(data, { ...basic, weights, text });
      conserved(actual);
      assert.equal(actual.results[0].id, rows[320].id);
      assert(actual.stats.maxScoreCandidates > 0);
      rejected += actual.stats.maxScoreBlockRejections;
    }
  }
  assert(rejected > 0);
});

test('missing outer terms at competitive documents preserve exact scores in both orders', async () => {
  const rows = strongRows.map((row, at) => ({ ...row,
    title: at === 320 ? '' : at === 1 ? 'common' : 'common frequent often' }));
  const data = await fixture(rows);
  // Every placement of the rare cursor, and probes on either side,
  // must preserve the original addition order and the covered endpoint.
  for (const text of ['rare frequent common often', 'often common frequent rare', 'often rare common frequent',
    'frequent often rare common', 'rare common often frequent', 'common rare often frequent',
    'common often rare frequent', 'common often frequent rare']) {
    const { actual } = await compare(data, { ...basic, text });
    conserved(actual);
    assert(actual.stats.maxScoreNonEssentialProbes > 0);
    assert.equal(actual.results[0].id, rows[320].id);
  }
});

test('essential membership survives suspended loads and advances across a tie', async () => {
  // Seed the heap with a more frequent term. Its threshold should
  // eliminate the shared title while leaving all three rarer terms essential.
  const rows = strongRows.map((row, at) => ({ ...row, body:
    at < 4 || at >= 230 ? 'seed' : at >= 100 && at < 128 ? 'north east west' : 'padding' }));
  const data = await fixture(rows);
  for (const text of ['north common east seed west', 'common north east seed west', 'north east seed west common']) {
    const active = readerFor(data), oracle = readerFor(data);
    const create = active.createCursor.bind(active), calls = new Map();
    active.createCursor = (...args) => {
      const [term, stats] = args, cursor = create(...args);
      const move = cursor.next.bind(cursor), load = cursor.load.bind(cursor);
      const seek = cursor.seek.bind(cursor);
      cursor.seek = async target => {
        await seek(target);
        if (stats.maxScoreActivations) await new Promise(resolve => setImmediate(resolve));
      };
      cursor.load = async () => {
        await new Promise(resolve => setImmediate(resolve));
        return load();
      };
      cursor.next = async () => {
        if (term.df === 28 && stats.maxScoreActivations > 0) {
          const ordinal = cursor.doc;
          const seen = calls.get(ordinal) ?? new Set();
          assert(!seen.has(cursor));
          seen.add(cursor); calls.set(ordinal, seen);
          await new Promise(resolve => setImmediate(resolve));
        }
        return move();
      };
      return cursor;
    };
    try {
      const options = { ...basic, text, sourceBatch: 1 };
      const actual = await active.search({ ...options, algorithm: 'blockmax' });
      const expected = await oracle.search({ ...options, algorithm: 'exhaustive' });
      exact(actual, expected); conserved(actual);
      assert([...calls.values()].some(seen => seen.size === 3),
        JSON.stringify([actual.stats.maxScoreNonEssentialTerms, [...calls.values()].map(s => s.size)]));
    } finally { active.clear(); oracle.clear(); }
  }
});

test('short and long token lists resolve repeated hits and misses only once', async () => {
  const data = await fixture(strongRows);
  const reader = readerFor(data), oracle = readerFor(data);
  const calls = [], lookup = reader.metadata.term.bind(reader.metadata);
  reader.metadata.term = async (token, ...args) => {
    calls.push(token);
    return lookup(token, ...args);
  };
  try {
    const baseline = await oracle.search({ ...basic, algorithm: 'exhaustive' });
    for (const length of [1, 15, 16, 17, 33]) {
      const words = Array.from({ length }, (_, i) => ['common', 'absentword', 'rare', 'common'][i % 4]);
      calls.length = 0;
      const actual = await reader.search({ ...basic, text: words.join(' ') });
      assert.deepEqual(calls, [...new Set(words)]);
      assert.deepEqual(actual.expansion.tokens, words);
      const groups = actual.expansion.groups;
      assert.equal(groups.length, length);
      assert.equal(new Set(groups).size, length);
      for (let i = 0; i < length; i++) {
        const term = words[i];
        if (term === 'absentword') assert.deepEqual(groups[i], []);
        else {
          assert.equal(groups[i][0].term, term);
          if (i !== words.indexOf(term)) assert.notStrictEqual(groups[i][0], groups[words.indexOf(term)][0]);
        }
      }
      if (length > 1) {
        assert.equal(actual.results[0].id, baseline.results[0].id);
        assert.equal(bits(actual.results[0].score), bits(baseline.results[0].score));
        assert.equal(actual.stats.maxScoreStateAllocatedBytes, 60);
      }
    }
  } finally { reader.clear(); oracle.clear(); }
});

test('queries of many terms stop at the same documents with bounds that are summed less often', async () => {
  for (const terms of [127, 128, 129, 700]) {
    const word = i => 'w' + i.toString(36) + 'q', body = (at, i) => (i * 7 + at) % 13 ? word(i) : word(i) + ' ' + word(i);
    // Half of the rows lack most of the words, so that their bounds fall below the score of the others.
    const rows = Array.from({ length: 48 }, (_, at) => ({ id: 'row-' + String(at).padStart(3, '0'), title: 'common',
      body: Array.from({ length: terms }, (_, i) => at % 2 && i % 5 ? 'padding' : body(at, i)).join(' ') }));
    const data = await fixture(rows, 8), text = Array.from({ length: terms }, (_, i) => word(i)).join(' ');
    for (const limit of [1, 5]) {
      const active = readerFor(data), oracle = readerFor(data);
      try {
        const actual = await active.search({ ...basic, text, limit, algorithm: 'blockmax' });
        exact(actual, await oracle.search({ ...basic, text, limit, algorithm: 'exhaustive' })); conserved(actual);
        assert(actual.stats.maxScorePartialRejections > 0); assert(actual.stats.maxScoreNonEssentialProbes > terms);
      } finally { active.clear(); oracle.clear(); }
    }
  }
});

test('MaxScore ranks equal maxima in query order on each side of the short sort boundary', async () => {
  const words = Array.from({ length: 21 }, (_, i) => 'term' + String.fromCharCode(97 + i));
  const rows = Array.from({ length: 71 }, (_, i) => {
    const title = [], body = [];
    for (let n = 0; n < words.length; n++) {
      const pair = n >>> 1;
      if (i % (pair + 1) === 0) (pair % 2 ? title : body).push(words[n]);
    }
    return { id: String(1000 - i), title: title.join(' '), body: body.join(' ') };
  });
  const data = await fixture(rows, 8);
  for (const count of [2, 15, 16, 17, 21]) {
    const keys = words.slice(0, count);
    for (const terms of [keys, [...keys].reverse(), [...keys.slice(3), ...keys.slice(0, 3)]]) {
      for (const weights of [[1, 1], [3, 1]]) {
        const { actual } = await compare(data, {
          text: terms.join(' '), mode: 'or', weights, limit: 4, sourcePolicy: 'snapshot',
        });
        conserved(actual);
        assert.equal(actual.stats.maxScoreStateAllocatedBytes, 30 * count);
      }
    }
  }
});

// Independent frozen expression from the scorer before preparation. Keeping its
// operation order here detects rounded-value changes in the shared production formula.
function originalScore(tf, length, average, df, total) {
  const idf = Math.log1p((total - df + 0.5) / (df + 0.5));
  return idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * length / (average || 1)));
}
const scoreView = new DataView(new ArrayBuffer(8));
function scoreBits(value) {
  scoreView.setFloat64(0, value);
  return scoreView.getBigUint64(0);
}

test('prepared BM25 factors preserve score bits across document and corpus scales', () => {
  const weights = [[3, 1], [1, 1], [0, 1], [1, 0], [0, 0], [0.1, 1.25]];
  for (const total of [1, 3, 1000000, 0xffffffff]) {
    for (const df of new Set([1, Math.ceil(total / 2), total])) {
      const idf = inverseDocumentFrequency(df, total);
      for (const length of [1, 31, 65534, 65535, 65536, 0xffffffff]) {
        // Both token totals can describe a real corpus: the selected document
        // owns length tokens, and each other matching document needs at least one.
        const minimumTokens = length + df - 1;
        for (const totalTokens of [minimumTokens, Math.max(minimumTokens, total * 67)]) {
          const average = totalTokens / total;
          const normalization = lengthNormalization(length, average);
          const counts = [Math.floor(length / 3), length - Math.floor(length / 3)];
          for (const weight of weights) {
            const tf = counts[0] * weight[0] + counts[1] * weight[1];
            const expected = scoreBits(originalScore(tf, length, average, df, total));
            assert.equal(scoreBits(scorePreparedFrequency(tf, idf, normalization)), expected);
            assert.equal(scoreBits(scoreFrequency(tf, length, average, df, total)), expected);
            assert.equal(scoreBits(scoreTerm(counts, weight, length, average, df, total)), expected);
          }
        }
      }
    }
  }
});

test('prepared BM25 components retain the original query-order sum', () => {
  const total = 1000000, average = 64.6, length = 97;
  const terms = [
    { df: total, counts: [0, 1] },
    { df: 1, counts: [1, 17] },
    { df: total - 1, counts: [3, 1] },
    { df: 273, counts: [0, 7] },
  ];
  for (const weights of [[3, 1], [0.1, 1.25], [0, 1]]) {
    const normalization = lengthNormalization(length, average);
    let expected = 0, actual = 0;
    for (const term of terms) {
      const tf = term.counts[0] * weights[0] + term.counts[1] * weights[1];
      expected += originalScore(tf, length, average, term.df, total);
      actual += scorePreparedFrequency(tf, inverseDocumentFrequency(term.df, total), normalization);
      assert.equal(scoreBits(actual), scoreBits(expected));
    }
  }
});

function transformed(local, oldDf, corpus, newDf, maximum, current) {
  const cursor = { reader: { manifest: local }, idf: inverseDocumentFrequency(oldDf, local.documents),
    weightedConstant: 1, termMaximum: maximum, weightedTermMaximum: maximum,
    weightedBlockMaximum: maximum, meta: { maxScore: maximum, lower64: maximum } };
  useCorpusStatistics(cursor, corpus, newDf);
  scaleCorpusTerm(cursor); scaleCorpusBlock(cursor);
  if (current !== undefined) assert(cursor.meta.lower64 > 0 && cursor.meta.lower64 <= current);
  assert.equal(cursor.idf, inverseDocumentFrequency(newDf, corpus.documents));
  assert.equal(cursor.unitNumerator, cursor.idf * 1 * 2.2);
  assert.equal(cursor.termMaximum, cursor.meta.maxScore);
  assert.equal(cursor.weightedBlockMaximum, cursor.meta.maxScore);
  assert.equal(cursor.weightedTermMaximum, cursor.meta.maxScore);
  return cursor.meta.maxScore;
}

test('corpus envelopes bound current rounded scores as IDF and normalization move in both directions', () => {
  const populations = [
    [1, 1, 1], [2, 1, 2], [257, 256, 4112],
    [1000000, 1, 64616338], [1000000, 999999, 1000000],
    [100000000, 1, 9000000000000000],
  ];
  const rows = [[1, 1], [2, 100], [7, 11], [511, 4095], [65535, 65536], [0xffffffff, 0xffffffff]];
  const weights = [2 ** -128, 1, 3, 2 ** 128];
  for (const [oldN, oldDf, oldTokens] of populations) {
    const local = { documents: oldN, totalTokens: oldTokens };
    for (const [newN, newDf, newTokens] of populations) {
      const corpus = { documents: newN, totalTokens: newTokens };
      for (const [count, length] of rows) for (const weight of weights) {
        const f = count * weight;
        const old = scoreFrequency(f, length, oldTokens / oldN, oldDf, oldN);
        const current = scoreFrequency(f, length, newTokens / newN, newDf, newN);
        const upper = transformed(local, oldDf, corpus, newDf, old, current);
        assert(upper >= current, JSON.stringify({ oldN, oldDf, oldTokens, newN, newDf, newTokens, count, length, weight, upper, current }));
      }
    }
  }
});

test('a prior maximum witness can lose its rank after average length changes', () => {
  const local = { documents: 100, totalTokens: 100 }, corpus = { documents: 100, totalTokens: 100000 };
  const df = 50, rows = [[1, 1], [2, 100]];
  const before = rows.map(([tf, length]) => scoreFrequency(tf, length, 1, df, 100));
  const after = rows.map(([tf, length]) => scoreFrequency(tf, length, 1000, df, 100));
  assert(before[0] > before[1]);
  assert(after[0] < after[1]);
  assert(transformed(local, df, corpus, df, before[0]) >= after[1]);
});
