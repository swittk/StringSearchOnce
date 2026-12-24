import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFullTextIndex, FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';

const getId = row => row.id, getFields = row => row.fields;
const turn = () => new Promise(resolve => setImmediate(resolve));
const analyzer = createFullTextAnalyzer();
const segmenter = new Intl.Segmenter(analyzer.resolvedLocale, { granularity: 'word' });
function tokens(field) {
  const folded = field.normalize('NFC').toLowerCase().replaceAll('ς', 'σ').normalize('NFC');
  const result = [];
  for (const part of segmenter.segment(folded)) if (part.isWordLike) result.push(part.segment);
  return result;
}
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'fulltext-composite-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function build(t, directory, generation, rows) {
  const parts = new Map();
  const manifest = await buildFullTextIndex((async function* () { yield* rows; })(), {
    generation, scratchDirectory: directory, getId, getFields, analyzer,
    runBytes: 65536, mergeFanIn: 4,
  }, { async write(id, name, offset, bytes) {
    assert.equal(id, generation);
    let stream = parts.get(name);
    if (!stream) { stream = { bytes: 0, chunks: [] }; parts.set(name, stream); }
    assert.equal(offset, stream.bytes);
    stream.chunks.push(Buffer.from(bytes)); stream.bytes += bytes.length;
  } });
  const files = new Map();
  for (const [name, stream] of parts) files.set(name, Buffer.concat(stream.chunks));
  const reader = await FullTextReader.open(manifest, { async read(id, name, offset, length) {
    assert.equal(id, generation);
    await turn();
    return files.get(name).subarray(offset, offset + length);
  } }, { pageCacheBytes: 1024 * 1024 });
  t.after(() => reader.clear());
  return reader;
}
function snapshot(generation, live, owners) {
  const frequencies = new Map(), generations = new Map(owners); let totalTokens = 0;
  for (const row of live.values()) {
    const unique = new Set();
    for (const field of row.fields) for (const term of tokens(field)) { unique.add(term); totalTokens++; }
    for (const term of unique) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
  }
  return { generation, documents: live.size, totalTokens,
    async documentFrequencies(terms) { await turn(); return terms.map(term => frequencies.get(term) ?? 0); },
    async documentGenerations(ids) { await turn(); return ids.map(id => generations.get(id) ?? null); } };
}
function request(live, extra = {}) {
  return { text: 'alpha beta', mode: 'or', getId, getFields, limit: 7, sourceBatch: 5,
    async fetchSources(ids) { await turn(); return ids.filter(id => live.has(id)).map(id => live.get(id)); }, ...extra };
}
function ranks(result) {
  return result.results.map(hit => {
    const word = Buffer.alloc(8); word.writeDoubleLE(hit.score);
    return [hit.object.id, word.toString('hex')];
  });
}

test('composite scores use the live corpus instead of merging local segment rankings', async t => {
  const directory = await fixture(t), base = [];
  for (let i = 0; i < 600; i++) base.push({ id: String(i).padStart(4, '0'), fields: [i ? 'alpha' : 'alpha alpha', ''] });
  const delta = [{ id: 'new', fields: ['alpha', 'filler '.repeat(100)] }, { id: 'other', fields: ['beta', ''] }];
  const a = await build(t, directory, 'base', base), b = await build(t, directory, 'delta', delta);
  const live = new Map([...base, ...delta].map(row => [row.id, row]));
  const owners = new Map([...base.map(row => [row.id, 'base']), ...delta.map(row => [row.id, 'delta'])]);
  const full = await build(t, directory, 'rebuilt', [...live.values()]);
  const options = request(live, { text: 'alpha', weights: [1, 1], limit: 1 });
  const local = [await a.search(options), await b.search(options)];
  const naive = local.flatMap(result => result.results).sort((x, y) => y.score - x.score)[0];
  const exact = await full.search(options);
  assert.notEqual(naive.object.id, exact.results[0].object.id);
  const result = await FullTextReader.searchComposite([a, b], { ...options, snapshot: snapshot('live', live, owners) });
  assert.deepEqual(ranks(result), ranks(exact));
  assert.equal(result.generation, 'live');
  assert.strictEqual(result.results[0].object, live.get(result.results[0].object.id));
});

test('mutated segments match a fresh live rebuild across scores, positions, Unicode and eligibility', async t => {
  const directory = await fixture(t), base = [];
  for (let i = 0; i < 720; i++) base.push({ id: 'id-' + String(i).padStart(4, '0'),
    fields: [i < 160 ? 'alpha alpha beta' : i % 3 ? 'alpha beta' : 'beta alpha',
      'gamma '.repeat(i % 11) + (i % 7 ? 'alpha beta' : 'ภาษาไทย 日本語 cafe\u0301 ΟΣ')] });
  const a = await build(t, directory, 'base', base);
  const live = new Map(base.map(row => [row.id, row])), owners = new Map(base.map(row => [row.id, 'base']));
  for (let i = 0; i < 160; i++) { live.delete(base[i].id); owners.set(base[i].id, null); }
  const changed = [];
  for (let i = 160; i < 360; i++) changed.push({ id: base[i].id,
    fields: [i % 2 ? 'beta gamma' : 'alpha alpha', 'beta '.repeat(i % 19) + 'ภาษาไทย 日本語 café οσ'] });
  for (let i = 0; i < 120; i++) changed.push({ id: 'new-' + String(i).padStart(4, '0'),
    fields: ['alpha beta', 'gamma '.repeat(20 + i % 31)] });
  for (const row of changed) { live.set(row.id, row); owners.set(row.id, 'delta'); }
  const b = await build(t, directory, 'delta', changed);
  const view = snapshot('after-mutations', live, owners);
  const full = await build(t, directory, 'rebuilt', [...live.values()]);
  const queries = [
    ['alpha beta', 'or'], ['alpha beta', 'and'], ['alpha beta', 'phrase'],
    ['beta alpha', 'near'], ['alpha alpha', 'phrase'],
    ['ภาษาไทย 日本語', 'or'], ['café οσ', 'and'], ['missing alpha', 'or'],
  ];
  for (const weights of [[1, 1], [3, 1], [2, 4], [0, 1], [1, 0], [2 ** -128, 2 ** 128]]) {
    for (const [text, mode] of queries) for (const filtered of [false, true]) {
      const current = filtered ? new Map([...live].filter(([id]) => Number(id.slice(-4)) % 5 === 0)) : live;
      const options = request(current, { text, mode, slop: 3, weights, limit: filtered ? 20 : 7 });
      const expected = await full.search(options);
      const actual = await FullTextReader.searchComposite([a, b], { ...options, snapshot: view });
      assert.deepEqual(ranks(actual), ranks(expected), JSON.stringify({ text, mode, weights, filtered }));
      assert.equal(actual.complete, true);
      for (const hit of actual.results) assert.strictEqual(hit.object, current.get(hit.object.id));
    }
  }
  const previousLive = new Map(live), again = [];
  for (let i = 0; i < 30; i++) again.push({ id: base[i].id, fields: ['alpha beta', 'alpha'] });
  for (const row of again) { live.set(row.id, row); owners.set(row.id, 'reinserted'); }
  const c = await build(t, directory, 'reinserted', again);
  const next = snapshot('after-reinsert', live, owners);
  const rebuilt = await build(t, directory, 'rebuilt-next', [...live.values()]);
  const options = request(live, { weights: [2, 4], limit: 25 });
  const oldOptions = request(previousLive, { weights: [2, 4], limit: 25 });
  const expected = [await full.search(oldOptions), await rebuilt.search(options)];
  const pending = [
    FullTextReader.searchComposite([a, b], { ...oldOptions, snapshot: view }),
    FullTextReader.searchComposite([a, b, c], { ...options, snapshot: next }),
  ];
  await turn(); a.clear(); b.clear(); c.clear();
  const results = await Promise.all(pending);
  for (let i = 0; i < results.length; i++) assert.deepEqual(ranks(results[i]), ranks(expected[i]));
});

test('composite cancellation waits for version lookup and prevents a later source callback', async t => {
  const directory = await fixture(t), rows = [{ id: 'one', fields: ['alpha', 'beta'] }];
  const reader = await build(t, directory, 'base', rows), live = new Map(rows.map(row => [row.id, row]));
  const view = snapshot('live', live, new Map([['one', 'base']]));
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const controller = new AbortController(), reason = new Error('cancelled'), calls = [];
  const running = FullTextReader.searchComposite([reader], {
    ...request(live), signal: controller.signal,
    snapshot: { ...view, async documentGenerations() { entered(); await held; return ['base']; } },
    async fetchSources(ids) { calls.push(ids); return rows; },
  });
  await started; controller.abort(reason); release();
  await assert.rejects(running, error => error === reason);
  assert.deepEqual(calls, []);
});


test('deleting the entire live corpus suppresses physical postings without fetching stale sources', async t => {
  const directory = await fixture(t), rows = [{ id: 'one', fields: ['alpha', 'beta'] }];
  const reader = await build(t, directory, 'base', rows), calls = [];
  const view = snapshot('empty', new Map(), new Map([['one', null]]));
  const result = await FullTextReader.searchComposite([reader], {
    ...request(new Map()), snapshot: view,
    async fetchSources(ids) { calls.push(ids); return rows; },
  });
  assert.deepEqual(result.results, []);
  assert.deepEqual(calls, []);
  assert.equal(result.complete, true);
});

test('composite keeps equal scores across segments and retries after an obsolete physical prefix', async t => {
  const directory = await fixture(t);
  const groups = [['m', 'n'], ['r', 's'], ['b', 'a', 'c']].map(ids =>
    ids.map(id => ({ id, fields: ['alpha', 'extra extra'] })));
  for (let i = 0; i < 700; i++) groups[2].push({ id: 'obsolete-' + i, fields: ['alpha alpha', ''] });
  const live = new Map(), owners = new Map(), readers = [];
  for (const [i, rows] of groups.entries()) {
    const label = 'piece-' + i;
    readers.push(await build(t, directory, label, rows));
    for (const row of rows) if (!row.id.startsWith('obsolete-')) {
      live.set(row.id, row); owners.set(row.id, label);
    }
  }
  const options = request(live, { text: 'alpha', weights: [3, 1], limit: 3 });
  const full = await build(t, directory, 'merged', [...live.values()]);
  const expected = ranks(await full.search(options));
  assert.deepEqual(expected.map(([id]) => id), ['a', 'b', 'c']);
  for (const sequence of [readers, [...readers].reverse()]) {
    const actual = await FullTextReader.searchComposite(sequence, {
      ...options, snapshot: snapshot('pinned', live, owners),
    });
    assert.deepEqual(ranks(actual), expected);
    assert(actual.stats.shortlistFallbacks > 0);
  }
});
