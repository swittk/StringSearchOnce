import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { buildIndex, TextReader } from '../src/fulltext/runtime/index.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import { decodeSingleton } from '../src/fulltext/runtime/hybrid-codec.mjs';
import { decodeBoundedPositions } from '../src/fulltext/runtime/bounded-position-reader.mjs';
import { deferred, buildFixtureIndex } from './helpers/fulltext-fixtures.mjs';
const getId = row => row.key, getFields = row => row.lines;
const scratchDirectory = mkdtempSync(join(tmpdir(), 'fulltext-bounded-positions-'));
after(() => rmSync(scratchDirectory, { recursive: true, force: true }));
function publicStore(data, before) {
  const calls = [];
  return { calls, async read(generation, name, offset, length) {
    assert.equal(generation, data.manifest.generation);
    calls.push({ name, offset, length });
    if (before) await before(name, offset, length);
    const bytes = data.files.get(name);
    assert(bytes && offset >= 0 && offset + length <= bytes.length);
    return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
  } };
}
function query(f, calls = []) {
  return { getId, getFields, async fetchSources(ids) {
    calls.push([...ids]);
    return ids.flatMap(id => f.current.has(id) ? [f.current.get(id)] : []);
  } };
}
function compare(actual, expected, current) {
  assert.deepEqual(actual.results.map(hit => hit.object.key), expected.results.map(hit => hit.id));
  for (let i = 0; i < actual.results.length; i++) {
    assert(Object.is(actual.results[i].score, expected.results[i].score));
    assert.strictEqual(actual.results[i].object, current.get(actual.results[i].object.key));
  }
  assert(actual.complete);
}
async function within(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Finite positional operation did not settle')), 10000);
    })]);
  } finally { clearTimeout(timer); }
}
async function phase(t, label, operation) {
  const started = process.hrtime.bigint();
  try { return await operation(); }
  finally {
    t.diagnostic(label + ': ' + (Number(process.hrtime.bigint() - started) / 1e6).toFixed(3) + ' ms');
  }
}
async function buildFixture(rows, analyzer, generation, t) {
  const options = { generation, analyzer, getId, getFields };
  const direct = await buildFixtureIndex(rows, scratchDirectory, options);
  const bounded = await buildFixtureIndex(rows, scratchDirectory, { ...options, persistDocumentLengths: true });
  const current = new Map(rows.map(row => [row.key, { ...row, marker: {} }]));
  const originals = rows.map(row => ({ id: row.key, title: row.lines[0], body: row.lines[1] }));
  const oracle = await phase(t, generation + ' exhaustive oracle build', () => new TextReader(buildIndex(originals,
    { positions: true, chunkRows: 256, analyzer })));
  after(() => oracle.clear());
  const oracleSources = async ids => ids.flatMap(id => {
    const row = current.get(id);
    return row ? [{ id, title: row.lines[0], body: row.lines[1] }] : [];
  });
  return { direct, bounded, rows, current, oracle, oracleSources };
}
let fixturePromise;
function fixture(t) {
  fixturePromise ??= (async () => {
    const rows = [];
    for (let i = 0; i < 520; i++) rows.push({ key: 'd' + String(i).padStart(4, '0'),
      lines: i < 300 ? ['', Array(128).fill('alpha').join(' ')] :
        [i % 7 ? '' : 'alpha beta', i % 3 ? 'alpha beta gamma delta' : 'alpha red beta gamma'] });
    rows.push({ key: 'split-fields', lines: ['alpha', 'beta'] });
    rows.push({ key: 'tie', lines: ['', 'unique'] });
    const result = await buildFixture(rows, createFullTextAnalyzer(), 'position-original', t);
    result.current.delete('d0001');
    result.current.set('d0302', { key: 'd0302', lines: ['', 'unrelated replacement'], marker: {} });
    return result;
  })();
  return fixturePromise;
}
let longFixturePromise;
function longFixture(t) {
  longFixturePromise ??= (async () => {
    const longKey = 'z-reference-' + 'x'.repeat(10000);
    // Keep the real u16 sentinel and referenced identity while avoiding a giant
    // word-segmentation fixture in every ordinary query. This is 70,002 bigrams.
    const rows = [{ key: longKey, lines: ['', 'o'.repeat(70003)] }];
    const result = await buildFixture(rows, createFullTextAnalyzer('character-bigram'), 'position-long-bigram', t);
    return { ...result, longKey };
  })();
  return longFixturePromise;
}

test('bounded position readers keep exact scores source schedules and T identity with lazy OR AND and ordered modes', async t => {
  const f = await fixture(t), store = publicStore(f.bounded);
  const reader = await FullTextReader.open(f.bounded.manifest, store, { pageCacheBytes: 1024 * 1024 });
  const control = await FullTextReader.open(f.direct.manifest, publicStore(f.direct),
    { pageCacheBytes: 1024 * 1024 });
  let boundedBlocks = 0;
  try {
    for (const request of [
      { text: 'alpha beta', mode: 'or' }, { text: 'alpha beta', mode: 'and' },
      { text: 'alpha alpha', mode: 'phrase' }, { text: 'alpha beta', mode: 'phrase' },
      { text: 'alpha beta gamma', mode: 'near', slop: 1 }, { text: 'beta gamma', mode: 'phrase' },
    ]) {
      const candidateCalls = [], controlCalls = [], before = store.calls.length;
      const expected = await f.oracle.search({ ...request, limit: 17, fetchSources: f.oracleSources });
      const actual = await reader.search({ ...query(f, candidateCalls), ...request, limit: 17 });
      const original = await control.search({ ...query(f, controlCalls), ...request, limit: 17 });
      compare(actual, expected, f.current);
      assert.deepEqual(actual.results, original.results); assert.deepEqual(candidateCalls, controlCalls);
      assert(actual.results.length > 0);
      boundedBlocks += actual.stats.boundedPositionBlocks ?? 0;
      if (request.mode === 'or' || request.mode === 'and') {
        assert.equal(store.calls.slice(before).filter(row => row.name === 'postings.positions').length, 0);
        assert.equal(actual.stats.boundedPositionLengthReads ?? 0, 0);
      }
      assert(reader.cacheUsage().bytes <= reader.cacheUsage().limit);
    }
    assert(boundedBlocks > 0);
  } finally { reader.clear(); control.clear(); }
});

test('bounded positions resolve exact sentinel and referenced-document lengths with dense and paged owners', async t => {
  const f = await longFixture(t), ordinal = f.rows.length - 1;
  assert.equal(f.bounded.files.get('document-lengths.u16').readUInt16LE(ordinal * 2), 65535);
  const noPlane = f.direct;
  const dense = await FullTextReader.open(f.bounded.manifest, publicStore(f.bounded));
  const pagedReader = new FullTextReader(noPlane.manifest, publicStore(noPlane), { pageCacheBytes: 0 });
  const control = await FullTextReader.open(f.direct.manifest, publicStore(f.direct));
  const request = { text: 'ooo', mode: 'phrase', limit: 10 };
  try {
    const expected = await phase(t, 'long bigram exact oracle query', () =>
      f.oracle.search({ ...request, fetchSources: f.oracleSources }));
    const controlCalls = [];
    const original = await control.search({ ...query(f, controlCalls), ...request });
    compare(original, expected, f.current);
    for (const reader of [dense, pagedReader]) {
      const calls = [], actual = await reader.search({ ...query(f, calls), ...request });
      compare(actual, expected, f.current);
      assert.deepEqual(actual.results, original.results); assert.deepEqual(calls, controlCalls);
      assert.equal(actual.results.length, 1); assert.equal(actual.results[0].object.key, f.longKey);
      assert(actual.stats.boundedPositionLengthReads > 0);

      assert(actual.stats.boundedPositionMaximumLengthBackingBytes > 0);
      assert(actual.stats.boundedPositionValues >= 70002);
      assert(actual.stats.boundedPositionWorkUnits >= 70002); assert(actual.stats.boundedPositionYields > 0);
      if (reader === dense) assert(actual.stats.boundedPositionOverflowLengthReads > 0);
      else assert.equal(actual.stats.boundedPositionDenseLengthReads ?? 0, 0);
    }
  } finally { dense.clear(); pagedReader.clear(); control.clear(); }
});

test('bounded positional reads preserve held views through clear concurrent queries and adapter reentry', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred();
  let reader, blocked = false, nested;
  const store = publicStore(f.bounded, async name => {
    if (name !== 'postings.positions' || blocked) return;
    blocked = true;
    nested = await reader.search({ ...query(f), text: 'unique', mode: 'or', limit: 1 });
    entered.resolve(); await release.promise;
  });
  reader = new FullTextReader(f.bounded.manifest, store, { pageCacheBytes: 300000 });
  const firstRequest = { text: 'alpha alpha', mode: 'phrase', limit: 11 };
  const pending = reader.search({ ...query(f), ...firstRequest });
  try {
    await within(entered.promise); assert.equal(nested.results[0].object.key, 'tie');
    reader.clear();
    const secondRequest = { text: 'beta gamma', mode: 'phrase', limit: 10 };
    const second = await within(reader.search({ ...query(f), ...secondRequest }));
    compare(second, await f.oracle.search({ ...secondRequest, fetchSources: f.oracleSources }), f.current);
    reader.clear(); release.resolve();
    compare(await within(pending),
      await f.oracle.search({ ...firstRequest, fetchSources: f.oracleSources }), f.current);
  } finally { release.resolve(); await pending.catch(() => {}); reader.clear(); }
  const cache = new PageCache(16384), ready = deferred(), length = deferred(), scratch = {};
  cache.set('position', Buffer.from([39]));
  const held = cache.get('position'), before = Buffer.from(held);
  const block = decodeSingleton({ first: 0, last: 0, title: 0, body: 8192 }, scratch);
  const decoding = decodeBoundedPositions(held, block, scratch, {
    getLength() { ready.resolve(); return length.promise; },
  });
  await ready.promise; cache.clear(); cache.set('replacement', Buffer.alloc(4096, 0xa5));
  length.resolve(8192); await decoding;
  assert.deepEqual(held, before); assert.equal(block.points[8191], 8191);
  cache.clear(); assert.equal(cache.retained, 0);
});

test('bounded position transport preserves weighted MaxScore ties during concurrent ordered reads', async t => {
  // Limit one retains a thirteen-entry source shortlist before verification.
  // Sixteen early strong rows fill it before the later lexical tie winner.
  const rows = Array.from({ length: 128 }, (_, at) => ({
    key: String(2000 - at).padStart(4, '0'),
    lines: ['common', (at < 16 || at === 96 ? 'rare rare rare '
      : at === 24 || at === 48 || at === 72 ? 'rare ' + 'padding '.repeat(128) : '') +
      'common '.repeat(128)],
  }));
  const f = await buildFixture(rows, createFullTextAnalyzer(), 'bp-maxscore-integration', t);

  const reader = await FullTextReader.open(f.bounded.manifest, publicStore(f.bounded),
    { pageCacheBytes: 300000 });
  const control = await FullTextReader.open(f.direct.manifest, publicStore(f.direct),
    { pageCacheBytes: 300000 });
  const ranked = { text: 'common rare', mode: 'or', weights: [3, 1], limit: 1 };
  const ordered = { text: 'common common', mode: 'phrase', weights: [3, 1], limit: 5 };
  const rankedCalls = [], orderedCalls = [], controlRankedCalls = [], controlOrderedCalls = [];
  try {
    const outcomes = await Promise.allSettled([
      reader.search({ ...query(f, rankedCalls), ...ranked }),
      reader.search({ ...query(f, orderedCalls), ...ordered }),
    ]);
    for (const outcome of outcomes) assert.equal(outcome.status, 'fulfilled');
    const actual = outcomes[0].value, positions = outcomes[1].value;
    const original = await control.search({ ...query(f, controlRankedCalls), ...ranked });
    const originalPositions = await control.search({ ...query(f, controlOrderedCalls), ...ordered });
    compare(actual, await f.oracle.search({ ...ranked, fetchSources: f.oracleSources }), f.current);
    compare(positions, await f.oracle.search({ ...ordered, fetchSources: f.oracleSources }), f.current);
    assert.deepEqual(actual.results, original.results);
    assert.deepEqual(positions.results, originalPositions.results);
    assert.deepEqual(rankedCalls, controlRankedCalls);
    assert.deepEqual(orderedCalls, controlOrderedCalls);
    assert.equal(actual.results[0].object.key, rows[96].key);
    assert(actual.stats.maxScoreActivations > 0);
    assert(actual.stats.maxScoreNonEssentialTerms > 0);
    assert(actual.stats.maxScorePartialRejections > 0);
    assert.equal(actual.stats.boundedPositionValues ?? 0, 0);
    assert(positions.stats.boundedPositionValues > 0);
  } finally { reader.clear(); control.clear(); }
});
