import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, buildFullTextIndex, createFullTextAnalyzer } from '../dist/fulltext.js';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import { orderedWithin } from '../src/fulltext/runtime/ranking.mjs';
import { matchesOrdered } from '../src/fulltext/runtime/paged-compact.mjs';
import {
  fold, analyzerProfile, compileSourceProbe, compileOrderedProbe, compileAnalyzer, compileBatchAnalyzer,
} from '../src/fulltext/runtime/analyzer.mjs';
import { memoryStore } from './helpers/fulltext-fixtures.mjs';
import { prepareDenseDocumentLengths } from '../src/fulltext/runtime/resident-packed-document-lengths.mjs';
import { RemappedDocumentTextReader } from '../src/fulltext/runtime/remapped-document-storage.mjs';
import { createPackedDocumentLengthOwner } from '../src/fulltext/runtime/packed-document-lengths-codec.mjs';

const MIB = 1048576, scratch = mkdtempSync(join(tmpdir(), 'fulltext-shortlist-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let generation = 0, standard;

test('source eligibility preserves NFC and final sigma for changed and unchanged text', () => {
  const canonical = text => text.normalize('NFC').toLowerCase().replaceAll('ς', 'σ').normalize('NFC');
  const cases = ['', 'word', 'e\u0301', 'É', 'ς', 'Σ', 'ΟΣ', 'Σσςς', 'Ο\u0301Σ', 'Ἄνθρωπος',
    'İ', 'I\u0307\u0323', 'J\u030c', 'A\u030a\u0301', '\u212a', '\u1100\u1161',
    'ภาษาไทย', '日本語', 'العربية', '\ud800', '\udfff', '𐐀𐐨', 'a'.repeat(512) + 'Σ'];
  const profile = analyzerProfile(), probe = compileSourceProbe(profile);
  const segmenter = new Intl.Segmenter(profile.resolvedLocale, { granularity: 'word' });
  for (const a of cases) for (const b of cases) {
    const text = a + b, expected = canonical(text), actual = fold(text);
    assert.equal(actual, expected);
    const group = [[{ term: canonical(a) }]];
    if (!group[0][0].term) continue;
    const words = Array.from(segmenter.segment(expected)).filter(part => part.isWordLike);
    assert.equal(probe(actual, group), words.some(part => part.segment === group[0][0].term));
  }
});
test('overlapping source probes preserve full word eligibility in any group order', () => {
  const profile = analyzerProfile(), probe = compileSourceProbe(profile);
  const segmenter = new Intl.Segmenter(profile.resolvedLocale, { granularity: 'word' });
  const texts = ['redder red', 'proactive', 'กิจกรรมภาษาไทย', '𐐨𐐨 𐐀', 'cafe\u0301s café',
    'redder reddest', '我在中国', 'ΟΔΟΣ', 'a-b+c', 'cat1 cat10', '4.2', '\ud800a', ''];
  for (const value of texts) {
    const text = fold(value);
    const words = new Set(Array.from(segmenter.segment(text)).filter(p => p.isWordLike).map(p => p.segment));
    const parts = [text.slice(-2), text.slice(1, 3), text.slice(0, 2), text, ...words].filter(Boolean);
    for (const x of parts) for (const y of parts) {
      const groups = [[], [{ term: x }], [{ term: y }], [{ term: x }]];
      const expected = words.has(x) || words.has(y);
      for (let i = 0; i < groups.length; i++)
        assert.equal(probe(text, groups, i), expected);
    }
  }
});
test('ordered source probes agree with full analysis across scripts and slop', () => {
  const profile = analyzerProfile(), analyze = compileAnalyzer(profile), probe = compileOrderedProbe(profile);
  const texts = ['redder red, red redder red', 'กิจกรรมภาษาไทยและภาษาอื่น ภาษาไทย', '我在中国 我在', 'ΟΔΟΣ οδος a-b+c a b',
    'cat1 cat10 cat1', '4.2 4 2', "don't a.b a. b, a\u0301 a _a a_", '食べた。食べ「た」 x食べ', 'one two  three two one three two', 'そのうちに食べた。そのうち',
    // Runs of spaces, supplementary characters, and more text than one segmenter call covers.
    'ปลา   ไทย  ไทย ๆ ๆ', '朱常\u{30c30} \u{30c30}ไทย 1🇹🇭ไทย 𐐨', 'ไทยมาก  ๆ mix '.repeat(120) + 'จบๆ จบ', ''];
  for (const value of texts) {
    const text = fold(value), words = analyze(value);
    for (let at = 0; at < words.length; at++) for (const query of [words.slice(at, at + 1), words.slice(at, at + 2),
      words.slice(at, at + 3), [words[at], words[0]], [words[at], words[at]], [words[at], 'absent'], [words[at], words.at(-1)]]) {
      const lists = query.map(term => words.flatMap((word, i) => word === term ? [i] : []));
      for (const slop of [0, 1, 3, 8]) assert.equal(probe(text, query, slop), orderedWithin(lists, slop), JSON.stringify([value, query, slop]));
    }
  }
});
test('source probes read a long stretch a bounded number of times', () => {
  let reads = 0;
  class Counted extends String { charCodeAt(at) { reads++; return super.charCodeAt(at); } }
  const profile = analyzerProfile(), text = new Counted('北京市'.repeat(2000) + ' 北京'), term = '北京';
  assert.equal(compileSourceProbe(profile)(text, [[{ term }]]), true);
  assert.equal(compileOrderedProbe(profile)(text, [term], 0), true);
  assert(reads < 40 * text.length, reads + ' reads');
});
test('phrases of repeated words match exactly in bounded work', () => {
  let seed = 7, reads = 0;
  const random = limit => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % limit;
  const probe = compileOrderedProbe(analyzerProfile());
  // The second field of the only row in a block has the positions.
  const stored = (points, wrap = points => points) => ({ row: 0, block: { offsets: [0, 0, points.length], points: wrap(points) } });
  // Every start compared directly, independent of both matchers.
  const matches = (words, query) => words.some((_, at) => query.every((term, i) => words[at + i] === term));
  let found = 0;
  for (let sample = 0; sample < 4000; sample++) {
    const words = Array.from({ length: 1 + random(24) }, () => 'ab'[random(8) >>> 2]);
    const query = Array.from({ length: 1 + random(9) }, () => 'ab'[random(8) >>> 2]), expected = matches(words, query);
    const lists = query.map(term => words.flatMap((word, i) => word === term ? [i] : []));
    assert.equal(probe(words.join(' '), query, 0), expected, words + ' / ' + query);
    assert.equal(orderedWithin(lists, 0), expected);
    for (const slop of [0, 1, 4]) assert.equal(matchesOrdered(lists.map(list => stored(list)), slop), orderedWithin(lists, slop));
    if (expected) found++;
  }
  assert(found > 400 && found < 3600, found + ' matches');
  const count = 2000, counted = values => new Proxy(values, { get: (target, key) => { reads++; return target[key]; } });
  assert.equal(probe('alpha '.repeat(count - 1) + 'beta', counted(Array(count).fill('alpha')), 0), false);
  assert(reads < 20 * count, reads + ' reads of phrase words');
  let looks = 0;
  class Counted extends String { includes(term) { looks++; return super.includes(term); } }
  assert.equal(probe(new Counted('beta '.repeat(count) + 'alpha '.repeat(count)), Array(count).fill('alpha'), 0), true);
  assert.equal(looks, 1);
  reads = 0;
  const positions = Array.from({ length: count }, (_, i) => 2 * i);
  assert.equal(orderedWithin(counted(Array(count).fill(positions)), 9), false);
  assert(reads < 40 * count, reads + ' reads of position lists');
  reads = 0;
  assert.equal(matchesOrdered(Array(count).fill(stored(positions, counted)), 9), false);
  assert(reads < 400 * count, reads + ' reads of stored positions');
});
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
  for (const hit of actual.results) {
    assert.deepEqual(Reflect.ownKeys(hit), ['object', 'score']);
    assert.strictEqual(hit.object, view.objects.get(view.getId(hit.object)));
  }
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
    [20, 7, [3, 1]], [20, 32, [3, 1]], [20, 64, [1, 1]], [52, 7, [1, 1]], [64, 1, [3, 1]]]) {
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
    assert.notStrictEqual(first.result.results, second.result.results);
    assert.notStrictEqual(first.result.results[0], second.result.results[0]);
    first.result.results[0].score = -1;
    first.result.results.length = 0;
    assertAnswer(second.result, expected.result, view);
  }
});

test('shortlist eligibility preserves original paths outside bounded prepared queries', { timeout: 10000 }, async t => {
  const data = await standardFixture(), view = current(data.rows), reader = await opened(t, data);
  const unprepared = new FullTextReader(data.manifest, byteStore(data), { pageCacheBytes: MIB });
  t.after(() => unprepared.clear());
  const declined = await opened(t, data, undefined, 0);
  for (const options of [{ weights: [2, 4] }, { weights: [0, 0] }, { mode: 'and' }, { mode: 'phrase' }, { mode: 'near', slop: 1 }]) {
    const actual = await traced(reader, view, options), expected = await exhaustive(data, view, options);
    assertAnswer(actual.result, expected.result, view);
    assert.equal(actual.result.stats.shortlistPasses, 1);
    assert.equal(actual.result.stats.shortlistFallbacks, 0);
  }
  for (const [active, options] of [
    [reader, { limit: 0 }], [reader, { limit: 65 }], [reader, { text: '' }],
    [reader, { text: 'unindexedtoken' }],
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
    for (const [sourceBatch, weights] of [[1, [1, 1]], [5, [3, 1]], [16, [3, 1]], [64, [1, 1]]]) {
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
      controller.abort(reason); await new Promise(resolve => setImmediate(resolve));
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
  const lengths = await prepareDenseDocumentLengths({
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

test('a search cancelled while it opens a term looks no further one up', async () => {
  const data = await standardFixture(), store = memoryStore(data.files), cache = new PageCache(MIB);
  const documentLengths = createPackedDocumentLengthOwner({ store, cache, documents: data.rows.length, pin: data.manifest.layout.remappedDocuments.lengths.file });
  const reader = new RemappedDocumentTextReader(data.manifest.source, store, { compactManifest: data.manifest.layout, cache, documentLengths });
  const controller = new AbortController(), reason = new Error('stop'), { term, createCursor } = reader;
  let lookups = 0;
  reader.term = (...values) => { lookups++; return term.apply(reader, values); };
  reader.createCursor = (...values) => {
    const cursor = createCursor.apply(reader, values), { initialize } = cursor;
    cursor.initialize = async () => { await initialize.call(cursor); controller.abort(reason); };
    return cursor;
  };
  try {
    await rejectsSame(reader.search({ text: 'alpha beta context', signal: controller.signal, fetchSources: () => assert.fail() }), reason);
    assert.equal(lookups, 1);
  } finally { reader.clear(); documentLengths.close(); store.close(); }
});

test('wide proximity reads source words once, however often a term repeats', async () => {
  const words = 40, data = await fixture([{ id: 'one', title: 'other', body: 'beta ' + 'alpha '.repeat(words) }]);
  const store = memoryStore(data.files), cache = new PageCache(MIB);
  const documentLengths = createPackedDocumentLengthOwner({ store, cache, documents: 1, pin: data.manifest.layout.remappedDocuments.lengths.file });
  const reader = new RemappedDocumentTextReader(data.manifest.source, store, { compactManifest: data.manifest.layout, cache, documentLengths });
  const { analyze } = reader;
  let reads = 0, searched = 0;
  reader.analyze = text => {
    const tokens = analyze(text);
    if (tokens.length === words + 1) {
      Object.defineProperty(tokens, words, { get() { reads++; return 'alpha'; } });
      Object.defineProperty(tokens, 0, { get() { searched++; return 'beta'; } });
    }
    return tokens;
  };
  const search = repeats => reader.search({ text: 'alpha '.repeat(repeats), mode: 'near', slop: 9, limit: 1,
    fetchSources: ids => ids.map(id => data.rows.find(row => row.id === id)) });
  try {
    assert.equal((await search(words - 1)).results.length, 1); assert.equal(reads, 1); assert.equal(searched, 2);
    assert.equal((await search(words + 2)).results.length, 0);
  } finally { reader.clear(); documentLengths.close(); store.close(); }
});

test('source checks look for a repeated term once in each field', async t => {
  const rows = [{ id: 'kept', title: 'none', body: 'beta beta alpha' }, { id: 'changed', title: 'alpha', body: 'beta' }];
  const data = await fixture(rows), reader = await opened(t, data);
  const view = current(rows, { stale: new Set(['changed']) }), { indexOf } = String.prototype;
  for (const mode of ['and', 'or']) {
    const looks = new Map(['alpha', 'beta'].map(term => [term, 0]));
    const mock = t.mock.method(String.prototype, 'indexOf', function (term, ...from) {
      if (looks.has(term)) looks.set(term, looks.get(term) + 1);
      return indexOf.call(this, term, ...from);
    });
    const { results } = await reader.search(query(view, { text: 'alpha beta '.repeat(200), mode }));
    mock.mock.restore();
    assert.deepEqual(results.map(({ object }) => view.getId(object)), ['kept']);
    // Both words in two fields of two rows, and again after each other word.
    for (const [term, count] of looks) assert(count > 0 && count <= 8, mode + ' ' + term + ' ' + count);
  }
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

test('shortlist heap paths cross power-of-two boundaries with suspended lexical ties', { timeout: 10000 }, async t => {
  const rows = Array.from({ length: 156 }, (_, i) => ({
    id: (i % 3 ? 'z' : 'Ω') + String(999 - i), title: 'alpha beta',
    body: i < 104 ? 'context padding' : '',
  }));
  const data = await fixture(rows), view = current(data.rows);
  let suspended = 0;
  const reader = await opened(t, data, async file => {
    if (file === 'document-identities.pages') {
      suspended++; await new Promise(resolve => setImmediate(resolve));
    }
  });
  for (const limit of [1, 3, 4, 5, 19, 20, 21, 51, 52, 53, 64]) {
    const options = { limit, sourceBatch: 8, weights: [3, 1] };
    const expected = await exhaustive(data, view, options);
    reader.clear();
    const cold = await traced(reader, view, options), hot = await traced(reader, view, options);
    assertAnswer(cold.result, expected.result, view);
    assertAnswer(hot.result, expected.result, view);
    assert.deepEqual(hot.trace, cold.trace);
    assert.equal(cold.result.stats.shortlistCandidates, Math.min(64, limit + 12));
    assert(cold.result.stats.shortlistTieIdentityLookups > 0);
  }
  assert(suspended > 0);
});

test('ranked batches isolate mutable caller IDs from validation and earlier results', async t => {
  const data = await standardFixture(), reader = await opened(t, data);
  const ids = data.rows.map(row => row.id).reverse();
  const view = current(data.rows, {
    omitted: new Set([ids[0], ids[4]]), stale: new Set([ids[3], ids[7]]),
  });
  const retained = [];
  for (const sourceBatch of [1, 3, 5, 17, 64]) {
    const expected = await exhaustive(data, view, { sourceBatch });
    const calls = [], batches = [];
    const result = await reader.search(query(view, { sourceBatch, fetchSources: async keys => {
      calls.push([...keys]); batches.push(keys);
      const rows = await view.fetchSources(keys);
      keys.reverse(); keys.length = 0;
      await new Promise(resolve => setImmediate(resolve));
      return rows;
    } }));
    accounting(result, calls, sourceBatch);
    assertAnswer(result, expected.result, view);
    assert.equal(result.stats.shortlistFallbacks, 0);
    assert.equal(result.stats.verified, 7);
    assert.equal(new Set(batches).size, calls.length);
    assert.deepEqual(calls.flat(), ids.slice(0, Math.min(17, Math.ceil(9 / sourceBatch) * sourceBatch)));
    for (const hit of result.results) assert.deepEqual(Object.keys(hit).sort(), ['object', 'score']);
    retained.push(result);
    for (const prior of retained) assertAnswer(prior, expected.result, view);
  }
});

test('small source lookups preserve callback order and last duplicates across the map boundary', async t => {
  const data = await standardFixture(), view = current(data.rows), reader = await opened(t, data);
  const winner = data.rows.at(-1).id;
  const shadow = Object.freeze({ stale: true });
  view.metadata.set(shadow, { id: winner, fields: ['old', 'unused'] });
  const expected = await exhaustive(data, view, { limit: 5, sourceBatch: 17 });
  for (const count of [17, 31, 32, 33, 63, 64, 65, 83]) {
    const keys = [], observed = [], fields = [];
    const result = await reader.search(query(view, { sourceBatch: 17,
      fetchSources: async ids => {
        const values = await view.fetchSources(ids);
        assert.equal(values.length, 17);
        keys.push(...values);
        for (let i = keys.length; i < count; i++) keys.unshift(shadow);
        return keys.slice();
      },
      getId: object => { observed.push(object); return view.getId(object); },
      getFields: object => { fields.push(object); return view.getFields(object); },
    }));
    assertAnswer(result, expected.result, view);
    assert.equal(observed.length, count);
    for (let i = 0; i < count; i++) assert.strictEqual(observed[i], keys[i]);
    assert.equal(result.stats.sourceCalls, 1);
    assert.equal(result.stats.verified, 5);
    assert(!fields.includes(shadow));
  }
});

test('ordered source prefixes survive late replacement and modified request arrays', async t => {
  const data = await standardFixture(), view = current(data.rows), reader = await opened(t, data);
  const expected = await exhaustive(data, view, { limit: 5, sourceBatch: 17 });
  const shadow = Object.freeze({ stale: true });
  for (const change of ['none', 'middle', 'append', 'truncate']) {
    const returned = [], seen = [], fields = [];
    const result = await reader.search(query(view, { sourceBatch: 17,
      fetchSources: async ids => {
        assert.equal(ids.length, 17);
        for (const id of ids) returned.push(view.objects.get(id));
        view.metadata.set(shadow, { id: ids[0], fields: ['old', 'unused'] });
        if (change === 'middle' || change === 'append') {
          const winner = returned[0]; returned[0] = shadow;
          returned.splice(change === 'middle' ? 4 : returned.length, 0, winner);
        } else if (change === 'truncate') returned.length = 6;
        ids.fill('rewritten'); ids.length = 0;
        return returned.slice();
      },
      getId: object => { seen.push(object); return view.getId(object); },
      getFields: object => { fields.push(object); return view.getFields(object); },
    }));
    assertAnswer(result, expected.result, view);
    assert.equal(result.stats.sourceCalls, 1);
    assert.equal(seen.length, returned.length);
    for (let i = 0; i < seen.length; i++) assert.strictEqual(seen[i], returned[i]);
    assert.equal(fields.length, 5); assert(!fields.includes(shadow));
  }
});

test('late shortlist ties across permutation spans keep exact scores and callback order', { timeout: 10000 }, async () => {
  const rows = Array.from({ length: 353 }, (_, i) => ({
    id: (i % 5 ? 'δ' : '"') + String(999 - i),
    title: 'alpha beta', body: 'extra '.repeat((i * 7) % 37),
  }));
  const data = await fixture(rows), view = current(rows), store = memoryStore(data.files);
  const lengths = await prepareDenseDocumentLengths({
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
  // A small aligned span puts older heap entries behind the current
  // offer without requiring a large fixture. Suspend each map miss.
  const read = store.read.bind(store);
  let delayed = 0;
  store.read = async (stream, offset, length) => {
    if (stream === 'document-permutation.bin' && offset >= 32) {
      delayed++;
      await new Promise(resolve => setImmediate(resolve));
    }
    return read(stream, offset, length);
  };
  try {
    for (const [limit, span] of [[4, 16], [27, 16], [52, 16], [19, 24], [40, 40]]) {
      reader.bytes.mapRows = span;
      const options = { limit, weights: [3, 1], sourceBatch: 7, retainObjects: true };
      const expected = await exhaustive(data, view, options);
      reader.clear();
      const first = await traced(reader, view, options);
      const next = await traced(reader, view, options);
      for (const { result } of [first, next]) {
        assert.equal(result.complete, true);
        assert.deepEqual(answer(result), answer(expected.result));
        for (const hit of result.results) assert.strictEqual(hit.object, view.objects.get(hit.id));
      }
      assert.deepEqual(first.trace, next.trace);
      assert(first.result.stats.shortlistTieIdentityLookups > 0);
    }
    assert(delayed > 0);
  } finally { reader.clear(); documentLengths.close(); lengths.close(); store.close(); }
});

test('direct words and separators keep every Intl.Segmenter boundary', () => {
  const profile = analyzerProfile(), analyze = compileAnalyzer(profile);
  const segmenter = new Intl.Segmenter(profile.resolvedLocale, { granularity: 'word' });
  const check = text => assert.deepEqual(analyze(text),
    Array.from(segmenter.segment(fold(text))).filter(part => part.isWordLike).map(part => part.segment), JSON.stringify(text));
  for (const text of ['', "Don't stop.now 3.14,15; 1,000 a.b.c. x_y _z :a: a:b", 'end. Next\r\n\tline "quoted" (a)-b/c',
    'a \u0301b a\u0301 a.\u0301b a.é é.a', 'ภาษาไทย test ทดสอบ', '漢字 abc かな', 'שלום"א "x"', 'a\u200db a \u200d b a\u00adb'])
    check(text);
  // Every boundary rule looks at only a few neighbors, so mix short strings.
  const parts = [...'aZ19 .,;:\'_-"()\n\r\t\0@$éñกนำ漢中カアא한ợعक😀。、「」\u3000', '\u0301', '\u200d', '\u00ad', '\u0610', '\uff9e', '\u2019', '\u00b7',
    ...'яσپß각÷ـ،٣ʼ', '\u1100', '\u11a8', '\u093e'];
  const mixed = [];
  let seed = 7;
  for (let i = 0; i < 20000; i++) {
    let text = '';
    for (let j = i % 9; j >= 0; j--) {
      seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
      text += parts[(seed >>> 8) % parts.length];
    }
    check(text); mixed.push(text);
  }
  // Every letter which is read directly, alone and next to other kinds.
  for (const [from, to] of [[0xdf, 0x24f], [0x3ac, 0x3ce], [0x430, 0x481], [0x620, 0x64a], [0x671, 0x6d3], [0xac00, 0xad00]])
    for (let code = from; code <= to; code++) {
      const letter = String.fromCharCode(code);
      check(`${letter} ${letter}${letter} a${letter}b 1${letter}2 ${letter}.${letter}, ${letter}:${letter}한 ${letter}中`);
    }
  // Texts that share one segmenter keep their own boundaries.
  assert.deepEqual(compileBatchAnalyzer(profile)(mixed), mixed.map(analyze));
});
