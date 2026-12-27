import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, buildFullTextIndex, createFullTextAnalyzer } from '../dist/fulltext.js';
import {
  versionKey, catalogStream, changeVersions, readVersions, versionReferences, decodeBranch,
} from '../src/fulltext/runtime/version-catalog.mjs';

const turn = () => new Promise(resolve => setImmediate(resolve));
const getId = row => row.id, getFields = row => row.fields;
async function* input(rows) { yield* rows; }
function byteStore() {
  const files = new Map();
  return {
    files, reads: 0, writes: 0, failure: undefined,
    async read(generation, stream, offset, length) {
      this.reads++; await turn();
      const bytes = files.get(generation + '/' + stream);
      assert(bytes && offset >= 0 && offset + length <= bytes.length);
      return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
    },
    async write(generation, stream, offset, bytes) {
      this.writes++; await turn();
      if (this.failure) throw this.failure;
      const key = generation + '/' + stream, previous = files.get(key);
      assert.equal(offset, previous?.length ?? 0);
      files.set(key, previous ? Buffer.concat([previous, bytes]) : Buffer.from(bytes));
    },
  };
}
function ranks(result) {
  return result.results.map(hit => {
    const bytes = Buffer.alloc(8); bytes.writeDoubleLE(hit.score);
    return [hit.object.id, bytes.toString('hex')];
  });
}
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'fulltext-compact-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = byteStore(), analyzer = createFullTextAnalyzer(), options = { scratchDirectory: directory,
    runBytes: 65536, mergeFanIn: 4, analyzer, getId, getFields };
  async function build(generation, rows, extra = {}) {
    const manifest = await buildFullTextIndex(input(rows), { ...options, generation, ...extra }, store);
    const reader = await FullTextReader.open(manifest, store, { pageCacheBytes: 512 * 1024 });
    t.after(() => reader.clear()); return { reader, manifest };
  }
  return { directory, store, analyzer, options, build };
}

test('compaction merges live positions and score bits across shards and partial blocks', async t => {
  const { directory, store, options, build } = await setup(t);
  const base = [], delta = [], live = new Map(), owners = new Map();
  for (let i = 0; i < 720; i++) {
    const unique = Array.from({ length: 8 }, (_, j) => 'token' + i + 'letter' + j).join(' ');
    const row = { id: 'row-' + i, fields: [
      (i % 3 ? 'alpha beta ' : 'beta alpha alpha ') + unique,
      i % 2 ? 'gamma alpha beta กินยา café ' : 'delta beta gamma กินยา ΩΣ ',
    ] };
    base.push(row); live.set(row.id, row); owners.set(row.id, 'base');
  }
  for (let i = 300; i < 860; i++) {
    const row = { id: 'row-' + i, fields: [
      i % 4 ? 'alpha gamma beta alpha' : 'beta gamma delta',
      ('beta alpha '.repeat(i % 9)) + 'cafe\u0301 กินยา 𐐀 \ufffd',
    ] };
    delta.push(row); live.set(row.id, row); owners.set(row.id, 'delta');
  }
  for (let i = 0; i < 170; i++) { live.delete('row-' + i); owners.delete('row-' + i); }
  const additional = [
    { id: 'row-401', fields: ['alpha '.repeat(540), 'beta gamma'] },
    { id: 'new\ud800', fields: ['alpha beta alpha', 'กินยา café'] },
    { id: '', fields: ['', ''] },
  ];
  for (const row of additional) { live.set(row.id, row); owners.delete(row.id); }
  const left = await build('base', base), right = await build('delta', delta, { compressPositions: true });
  assert(left.manifest.layout.packet.shards.pages > 1);
  const before = store.reads;
  const merged = await FullTextReader.compact([left.reader, right.reader], {
    ...options, generation: 'merged', documentGenerations: async ids => {
      await turn(); return ids.map(id => owners.get(id) ?? null);
    }, additionalDocuments: { input: input(additional), getId, getFields },
  }, store);
  assert.equal(merged.stats.readCalls, store.reads - before);
  assert.equal(merged.manifest.source.documents, live.size);
  assert.equal(merged.stats.outputDocuments, live.size);
  assert.equal(merged.stats.inputDocuments, base.length + delta.length + additional.length);
  assert.equal(merged.stats.mappingBytes, (merged.stats.inputDocuments - additional.length) * 4);
  assert.equal(merged.stats.temporarySegmentWriteBytes, 0);
  assert.equal(merged.stats.temporarySegmentReadBytes, 0);
  assert(merged.stats.additionalSpillWriteBytes > 0);
  assert.equal(merged.stats.additionalSpillReadBytes, merged.stats.additionalSpillWriteBytes);
  assert.equal(merged.stats.outputPositions, merged.manifest.source.totalTokens);
  assert.deepEqual(await readdir(directory), []);
  const reader = await FullTextReader.open(merged.manifest, store);
  t.after(() => reader.clear());
  const expected = await build('expected', [...live.values()]);
  for (const text of ['alpha beta', 'beta gamma', 'alpha alpha', 'กินยา', 'café', 'ΩΣ', 'token650letter3']) {
    for (const mode of ['or', 'and', 'phrase', 'near']) for (const weights of [[3, 1], [0.2, 7], [0, 1]]) {
      const request = { text, mode, slop: 3, weights, limit: 24, sourceBatch: 7, getId, getFields,
        async fetchSources(ids) { await turn(); return ids.filter(id => live.has(id)).map(id => live.get(id)); } };
      const actual = await reader.search(request), oracle = await expected.reader.search(request);
      assert.deepEqual(ranks(actual), ranks(oracle), JSON.stringify({ text, mode, weights }));
      for (const hit of actual.results) assert.equal(hit.object, live.get(hit.object.id));
    }
  }
  // Old readers remain usable after compaction and through a cache clear.
  left.reader.clear(); right.reader.clear();
  const request = { text: 'token12letter3', mode: 'or', limit: 2, getId, getFields,
    fetchSources: async ids => base.filter(row => ids.includes(row.id)) };
  assert.equal((await left.reader.search(request)).results[0].object.id, 'row-12');
});

test('compaction keeps empty rows and removes every stale version without source reads', async t => {
  const { directory, store, options, build } = await setup(t);
  const rows = [{ id: 'a', fields: ['', ''] }, { id: 'b', fields: ['alpha beta', 'alpha'] }];
  const source = await build('source', rows);
  const empty = await FullTextReader.compact([source.reader], { ...options, generation: 'empty',
    documentGenerations: async ids => ids.map(() => null) }, store);
  assert.equal(empty.manifest.source.documents, 0);
  assert.equal(empty.manifest.source.totalTokens, 0);
  const only = await FullTextReader.compact([source.reader], { ...options, generation: 'only',
    documentGenerations: async ids => ids.map(id => id === 'a' ? 'source' : null) }, store);
  assert.equal(only.manifest.source.documents, 1);
  assert.equal(only.manifest.source.totalTokens, 0);
  assert.equal(only.manifest.source.vocabulary, 0);
  assert.deepEqual(await readdir(directory), []);
});

test('compaction cancellation and failed output preserve inputs and remove owned scratch', async t => {
  const { directory, store, options, build } = await setup(t);
  const rows = [{ id: 'a', fields: ['alpha beta', 'gamma'] }];
  const source = await build('source', rows), abort = new AbortController(), reason = new Error('cancel merge');
  await assert.rejects(FullTextReader.compact([source.reader], {
    ...options, generation: 'aborted', signal: abort.signal,
    documentGenerations: async ids => { abort.abort(reason); return ids.map(() => 'source'); },
  }, store), error => error === reason);
  assert.deepEqual(await readdir(directory), []);
  // Neither other documents nor their owners are asked for after a cancelled lookup.
  const more = await build('more', ['a', 'b', 'c'].map(id => ({ id, fields: ['alpha', ''] }))), { metadata } = more.reader.reader;
  for (const name of ['document', 'id']) {
    const lookup = metadata[name], controller = new AbortController(), calls = [];
    for (const each of ['document', 'id']) {
      const own = metadata[each];
      metadata[each] = function (...args) { calls.push(each); if (each === name) controller.abort(reason); return own.apply(this, args); };
    }
    await assert.rejects(FullTextReader.compact([more.reader], {
      ...options, generation: 'aborted-' + name, signal: controller.signal,
      documentGenerations: async ids => { calls.push('owners'); return ids.map(() => 'more'); },
    }, store), error => error === reason);
    assert.deepEqual(calls, name === 'id' ? ['document', 'id'] : ['document']);
    delete metadata.document; delete metadata.id;
    assert.equal(metadata[name], lookup);
  }
  // The same for the document lengths of a list, which a reader without a cache reads one after another.
  const uncached = await FullTextReader.open(more.manifest, store, { pageCacheBytes: 0 });
  const pending = new AbortController(), lookups = uncached.reader.metadata, { document } = lookups;
  let owned = false, lengths = 0;
  lookups.document = function (...args) { if (owned) { lengths++; pending.abort(reason); } return document.apply(this, args); };
  await assert.rejects(FullTextReader.compact([uncached], {
    ...options, generation: 'aborted-list', signal: pending.signal,
    documentGenerations: async ids => { owned = true; return ids.map(() => 'more'); },
  }, store), error => error === reason);
  assert.equal(lengths, 1);
  const failure = new Error('sink failed'); store.failure = failure;
  await assert.rejects(FullTextReader.compact([source.reader], {
    ...options, generation: 'failed', documentGenerations: async ids => ids.map(() => 'source'),
  }, store), error => error === failure);
  store.failure = undefined;
  assert.deepEqual(await readdir(directory), []);
  const result = await source.reader.search({ text: 'alpha', getId, getFields, fetchSources: async () => rows });
  assert.equal(result.results[0].object, rows[0]);
});

test('compaction retains full-width document lengths beyond uint16', async t => {
  const { store, options, build } = await setup(t);
  const rows = [{ id: 'long', fields: ['aa', 'b'.repeat(65541)] },
    { id: 'short', fields: ['aa bb', 'cc'] }];
  const source = await build('wide-source', rows, { analyzer: createFullTextAnalyzer('character-bigram') });
  const merged = await FullTextReader.compact([source.reader], { ...options, generation: 'wide-merged',
    documentGenerations: async ids => ids.map(() => 'wide-source') }, store);
  assert.equal(merged.manifest.source.totalTokens, 65544);
  assert.equal(merged.stats.outputPositions, 65544);
  const reader = await FullTextReader.open(merged.manifest, store); t.after(() => reader.clear());
  const request = { text: 'aa bb', weights: [3, 1], limit: 2, getId, getFields, fetchSources: async () => rows };
  assert.deepEqual(ranks(await reader.search(request)), ranks(await source.reader.search(request)));
});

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
function compositeRanks(result) {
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
  assert.deepEqual(compositeRanks(result), compositeRanks(exact));
  assert.equal(result.generation, 'live');
  assert.strictEqual(result.results[0].object, live.get(result.results[0].object.id));
});

test('composite search ignores source rows which a generation no longer owns', async t => {
  const directory = await fixture(t);
  const base = Array.from({ length: 20 }, (_, i) => ({ id: 'row' + i, fields: [i ? 'alpha filler' : 'alpha alpha alpha', ''] }));
  const delta = [{ id: 'row0', fields: ['beta alpha ' + 'filler '.repeat(30), ''] }];
  const a = await build(t, directory, 'base', base), b = await build(t, directory, 'delta', delta);
  const live = new Map([...base, ...delta].map(row => [row.id, row]));
  const owners = new Map([...base.map(row => [row.id, 'base']), ...delta.map(row => [row.id, 'delta'])]);
  const full = await build(t, directory, 'rebuilt', [...live.values()]);
  for (const sourceBatch of [1, 5, 100]) {
    const options = request(live, { text: 'alpha', weights: [1, 1], limit: 20, sourceBatch });
    const result = await FullTextReader.searchComposite([a, b], { ...options, snapshot: snapshot('live', live, owners),
      fetchSources: async () => [...live.values()] });
    assert.deepEqual(compositeRanks(result), compositeRanks(await full.search(options)));
  }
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
      assert.deepEqual(compositeRanks(actual), compositeRanks(expected), JSON.stringify({ text, mode, weights, filtered }));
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
  for (let i = 0; i < results.length; i++) assert.deepEqual(compositeRanks(results[i]), compositeRanks(expected[i]));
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
  const expected = compositeRanks(await full.search(options));
  assert.deepEqual(expected.map(([id]) => id), ['a', 'b', 'c']);
  for (const sequence of [readers, [...readers].reverse()]) {
    const actual = await FullTextReader.searchComposite(sequence, {
      ...options, snapshot: snapshot('pinned', live, owners),
    });
    assert.deepEqual(compositeRanks(actual), expected);
    assert(actual.stats.shortlistFallbacks > 0);
  }
});

const refKey = ref => ref.generation + '/' + catalogStream(ref.id);
const hex = key => key.toString('hex');
function memory() {
  const files = new Map(), calls = [];
  return { files, calls,
    async read(generation, stream, offset, length) {
      calls.push(['read', generation, stream, length]);
      await Promise.resolve();
      const bytes = files.get(generation + '/' + stream);
      assert(bytes); assert(offset >= 0 && offset + length <= bytes.length);
      return bytes.subarray(offset, offset + length);
    },
    async write(generation, stream, offset, bytes) {
      calls.push(['write', generation, stream, bytes.length]);
      await Promise.resolve();
      assert.equal(offset, 0);
      const key = generation + '/' + stream; assert(!files.has(key));
      files.set(key, Buffer.from(bytes));
    } };
}
const number = revision => 4 * revision;
function reachable(store, root) {
  const nodes = new Map(), pending = root ? [root] : [];
  while (pending.length) {
    const ref = pending.pop(), key = refKey(ref);
    assert(!nodes.has(key), 'one tree must not repeat a node');
    const bytes = store.files.get(key); assert(bytes); assert.equal(bytes.length, ref.bytes);
    nodes.set(key, ref.bytes);
    if (ref.height) for (const { child } of decodeBranch(bytes, ref.height)) pending.push(child);
  }
  return nodes;
}
const sum = values => [...values].reduce((total, value) => total + value, 0);
async function equalsOracle(store, root, keys, oracle) {
  const values = await readVersions(store, root, keys);
  assert.equal(values.length, keys.length);
  for (let i = 0; i < keys.length; i++) assert.deepEqual(values[i], oracle.get(hex(keys[i])), hex(keys[i]));
}

test('catalog mutations preserve old snapshots and exact reachable-byte accounting', async () => {
  const store = memory(), keys = [];
  for (let i = 0; i < 1400; i++) keys.push(versionKey('entry-' + String(i * 37 % 1400).padStart(4, '0')));
  for (const text of ['', 'é', 'e\u0301', 'ภาษาไทย', '日本語', '\ud800', '\ud801', '\ufffd', 'ก'.repeat(24000)])
    keys.push(versionKey(text));
  for (let i = 1; i <= 140; i++) keys.push(versionKey('a'.repeat(i)));
  assert.equal(new Set(keys.map(hex)).size, keys.length);
  let oracle = new Map(), root = null, bytes = 0, seed = 9234;
  const history = [];
  const random = maximum => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % maximum; };
  for (let epoch = 0; epoch < 12; epoch++) {
    const changes = [];
    if (!epoch) for (let i = 0; i < keys.length; i++) changes.push({ key: keys[i], value: number(i) });
    else for (const index of new Set(Array.from({ length: 90 }, () => random(keys.length)))) {
      const i = changes.length;
      changes.push({ key: keys[index], value: i % 3 ? number(epoch * 100000 + index) : undefined });
    }
    const before = reachable(store, root), next = new Map(oracle);
    for (const change of changes) {
      if (change.value === undefined) next.delete(hex(change.key)); else next.set(hex(change.key), change.value);
    }
    const built = await changeVersions(store, store, root, 'generation-' + epoch, changes);
    const after = reachable(store, built.root);
    const retired = new Set(built.retired.map(refKey)), added = new Set(built.written.map(refKey));
    assert.deepEqual(retired, new Set([...before.keys()].filter(key => !after.has(key))));
    assert.deepEqual(added, new Set([...after.keys()].filter(key => !before.has(key))));
    bytes += built.stats.writeBytes - built.stats.retiredBytes;
    assert.equal(bytes, sum(after.values()));
    assert.equal(built.stats.writeCalls, added.size);
    root = built.root; oracle = next;
    await equalsOracle(store, root, keys, oracle);
    history.push({ root, oracle });
  }
  for (const snapshot of [history[0], history[5], history[10]])
    await equalsOracle(store, snapshot.root, keys, snapshot.oracle);
  const deleted = await changeVersions(store, store, root, 'deleted', keys.map(key => ({ key, value: undefined })));
  assert.equal(deleted.root, null);
  assert.equal(bytes + deleted.stats.writeBytes - deleted.stats.retiredBytes, 0);
  assert.equal(deleted.stats.writeCalls, 0);
  await equalsOracle(store, history[0].root, keys, history[0].oracle);
});

test('catalog write failure cannot alter the preceding immutable root', async () => {
  const store = memory(), keys = [];
  for (let i = 0; i < 8192; i++) keys.push(versionKey('term-' + i));
  const changes = keys.map((key, i) => ({ key, value: number(i) }));
  const old = await changeVersions(store, store, null, 'base', changes);
  const before = reachable(store, old.root), error = new Error('storage write failed');
  let writes = 0;
  const sink = { async write(...args) { if (++writes === 3) throw error; return store.write(...args); } };
  await assert.rejects(changeVersions(store, sink, old.root, 'unpublished',
    keys.map((key, i) => ({ key, value: number(i + 1) }))), value => value === error);
  await equalsOracle(store, old.root, keys, new Map(changes.map(change => [hex(change.key), change.value])));
  assert.deepEqual(reachable(store, old.root), before);
});

test('an update rewrites only the pages along its paths', async () => {
  const store = memory(), keys = Array.from({ length: 2049 }, (_, i) =>
    versionKey(String(i).padStart(5, '0') + 'ก'.repeat(350)));
  const first = await changeVersions(store, store, null, 'a', keys.map(key => ({ key, value: number(7) })));
  assert(first.root.height >= 2);
  const next = await changeVersions(store, store, first.root, 'b',
    [{ key: keys[0], value: undefined }, { key: keys[60], value: number(8) }]);
  assert(next.retired.length < first.written.length / 4);
  const ids = [60, 1000, 2, 0, 1, 2048, 60];
  const values = async root => (await readVersions(store, root, ids.map(i => keys[i]))).map(v => v && v / 4);
  assert.deepEqual(await values(first.root), ids.map(() => 7));
  assert.deepEqual(await values(next.root), [8, 7, 7, undefined, 7, 7, 8]);
  const active = new Set();
  for (const result of [first, next]) {
    for (const ref of result.retired) assert(active.delete(refKey(ref)));
    for (const ref of result.written) active.add(refKey(ref));
    const found = new Set();
    for await (const ref of versionReferences(store, result.root)) found.add(refKey(ref));
    assert.deepEqual(found, active);
  }
});
test('one request reads each catalog page once for keys in any order', async () => {
  const store = memory(), keys = [], reads = new Map();
  for (let i = 0; i < 12000; i++) keys.push(versionKey('entry-' + i * 7919 % 12000));
  const { root } = await changeVersions(store, store, null, 'one', keys.map((key, i) => ({ key, value: number(i) })));
  const counting = { read(generation, stream, offset, length) {
    reads.set(stream, (reads.get(stream) ?? 0) + 1);
    return store.read(generation, stream, offset, length);
  } };
  assert.deepEqual(await readVersions(counting, root, keys), keys.map((_, i) => number(i)));
  assert(reads.size > 17); assert.deepEqual(new Set(reads.values()), new Set([1]));
});
