import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { buildFullTextIndex, FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { buildIndex, TextReader } from '../src/fulltext/runtime/index.mjs';
import { buildPagedSpillIndex, buildPagedSpillIndexAsync } from '../src/fulltext/runtime/paged-spill.mjs';
import { pagedFiles } from '../src/fulltext/runtime/paged-build.mjs';

const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const getId = row => row.key;
const getFields = row => row.lines;
function deferred() {
  let resolve; const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function* source(rows) {
  let count = 0;
  for (const row of rows) { if ((++count & 31) === 0) await nextTurn(); yield row; }
}
function memory() {
  const pending = new Map(), generations = new Map();
  return {
    generations,
    async write(generation, name, offset, bytes) {
      await nextTurn(); // The borrowed view must survive the asynchronous write.
      let streams = pending.get(generation);
      if (!streams) { streams = new Map(); pending.set(generation, streams); }
      let stream = streams.get(name);
      if (!stream) { stream = { bytes: 0, parts: [] }; streams.set(name, stream); }
      assert.equal(offset, stream.bytes);
      stream.parts.push(Buffer.from(bytes)); stream.bytes += bytes.length;
    },
    finish(generation) {
      const files = new Map();
      for (const [name, stream] of pending.get(generation)) files.set(name, Buffer.concat(stream.parts));
      generations.set(generation, files); return files;
    },
    async read(generation, name, offset, length) {
      const bytes = generations.get(generation).get(name);
      assert(offset >= 0 && offset + length <= bytes.length);
      return bytes.subarray(offset, offset + length);
    },
  };
}
function fixture() {
  const rows = [];
  for (let i = 0; i < 320; i++) rows.push({ key: 'doc-' + (319 - i),
    lines: [i % 3 ? 'alpha beta' : 'beta alpha', i % 2 ? 'alpha red beta item' + i : 'alpha beta item' + i] });
  rows.push({ key: 'arabic', lines: ['العين الزرقاء', 'العين'] },
    { key: 'japanese', lines: ['青い 空', '青い'] },
    { key: 'korean', lines: ['푸른 하늘', '하늘'] },
    { key: 'thai', lines: ['ทดสอบ ภาษา', 'ภาษา'] },
    { key: 'chinese', lines: ['蓝色 天空', '天空'] });
  return rows;
}
function options(scratchDirectory, generation, extra = {}) {
  return { scratchDirectory, generation, getId, getFields, runBytes: 4096, mergeFanIn: 3,
    analyzer: createFullTextAnalyzer(), ...extra };
}
async function assertScratch(parent) {
  assert.deepEqual(await readdir(parent), ['keep.txt']);
  assert.equal(await readFile(join(parent, 'keep.txt'), 'utf8'), 'caller-owned');
}
async function scratch(t) {
  const parent = await mkdtemp(join(tmpdir(), 'fulltext-public-build-'));
  await writeFile(join(parent, 'keep.txt'), 'caller-owned');
  t.after(() => rm(parent, { recursive: true, force: true })); return parent;
}
function actualPins(manifest) {
  const layout = manifest.layout;
  const pins = { 'metadata.pages': layout.payload, 'metadata.offsets': layout.directory,
    'postings.heads': layout.streams.heads, 'postings.positions': layout.streams.positions,
    'scores.bin': layout.scores.file };
  if (layout.format === 'hybrid-document-groups-v1') {
    pins['document-groups.offsets'] = layout.documentGroups.directory;
    pins['document-groups.pages'] = layout.documentGroups.payload;
    pins['identity-overflow.offsets'] = layout.documentGroups.overflowDirectory;
    pins['identity-overflow.pages'] = layout.documentGroups.overflowPayload;
  }
  return pins;
}

test('async generic generation preserves exact ranked positional results and awaited sink views', async t => {
  const parent = await scratch(t), rows = fixture(), byId = new Map(rows.map(row => [row.key, row]));
  const legacyRows = rows.map(row => ({ id: row.key, title: row.lines[0], body: row.lines[1] }));
  const oracleRows = new Map(legacyRows.map(row => [row.id, row]));
  const reference = new TextReader(buildIndex(legacyRows, { positions: true, chunkRows: 128 }));
  t.after(() => reference.clear());
  const readers = [];
  for (const [generation, scoreDictionaryBytes] of [['dictionary', 1024 * 1024], ['literal', 0]]) {
    const store = memory();
    const manifest = await buildFullTextIndex(source(rows), options(parent, generation, { scoreDictionaryBytes }), store);
    const files = store.finish(generation), pins = actualPins(manifest);
    for (const [name, expected] of Object.entries(pins)) {
      const bytes = files.get(name);
      assert.equal(bytes.length, expected.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256);
    }
    assert.equal(manifest.source.documents, rows.length);
    assert.equal(manifest.source.positions, true);
    assert.equal(manifest.layout.scores.mode, generation === 'literal' ? 'literal' : 'global');
    const reader = new FullTextReader(manifest, store); readers.push(reader);
    t.after(() => reader.clear());
    for (const mode of ['or', 'and', 'phrase', 'near']) {
      for (const text of ['alpha beta', 'العين', '青い', '하늘', 'ภาษา', '天空']) {
        const request = { text, mode, slop: 2, limit: 7 };
        const expected = await reference.search({ ...request,
          fetchSources: async ids => ids.map(id => oracleRows.get(id)) });
        const actual = await reader.search({ ...request, getId, getFields,
          fetchSources: async ids => ids.map(id => byId.get(id)) });
        assert.deepEqual(actual.results.map(hit => ({ id: hit.object.key, score: hit.score })), expected.results);
        for (const hit of actual.results) assert.strictEqual(hit.object, byId.get(hit.object.key));
      }
    }
    await assertScratch(parent);
  }
});

test('asynchronous and synchronous spill paths produce the same paged generation', async t => {
  const parent = await scratch(t), rows = fixture().slice(0, 80).map(row => ({ id: row.key, title: row.lines[0], body: row.lines[1] }));
  const first = join(parent, 'sync'), second = join(parent, 'async');
  const config = { positions: true, chunkRows: 128, pendingByteBudget: 2048, fanIn: 2 };
  const expected = buildPagedSpillIndex(rows, { ...config, directory: first });
  const actual = await buildPagedSpillIndexAsync(source(rows), { ...config, directory: second });
  assert.deepEqual(actual.manifest, expected.manifest);
  for (const name of [...pagedFiles, 'manifest.json'])
    assert.deepEqual(await readFile(join(second, name)), await readFile(join(first, name)));
});

test('source failures and source cancellation close the iterator and remove only owned scratch', async t => {
  const parent = await scratch(t), reason = new Error('source rejected'); let closed = false;
  async function* failing() {
    try { yield { key: 'a', lines: ['alpha', 'beta'] }; throw reason; }
    finally { closed = true; }
  }
  const store = memory();
  await assert.rejects(buildFullTextIndex(failing(), options(parent, 'failed-source'), store), error => error === reason);
  assert(closed); await assertScratch(parent);
  const entered = deferred(), release = deferred(), controller = new AbortController(); closed = false;
  async function* waiting() {
    try { yield { key: 'a', lines: ['alpha', 'beta'] }; entered.resolve(); await release.promise;
      yield { key: 'b', lines: ['beta', 'alpha'] }; }
    finally { closed = true; }
  }
  const pending = buildFullTextIndex(waiting(), options(parent, 'canceled-source', { signal: controller.signal }), store);
  await entered.promise; controller.abort(reason); release.resolve();
  await assert.rejects(pending, error => error === reason);
  assert(closed); await assertScratch(parent);
});

test('output failure and cancellation preserve a previously published generation', async t => {
  const parent = await scratch(t), rows = fixture().slice(0, 20), store = memory();
  const previous = await buildFullTextIndex(source(rows), options(parent, 'published'), store);
  store.finish('published');
  const reader = new FullTextReader(previous, store); t.after(() => reader.clear());
  const reason = new Error('sink rejected');
  await assert.rejects(buildFullTextIndex(source(rows), options(parent, 'failed-output'), {
    async write() { await nextTurn(); throw reason; },
  }), error => error === reason);
  await assertScratch(parent);
  const controller = new AbortController();
  await assert.rejects(buildFullTextIndex(source(rows), options(parent, 'canceled-output', { signal: controller.signal }), {
    async write() { await nextTurn(); controller.abort(reason); },
  }), error => error === reason);
  await assertScratch(parent);
  const byId = new Map(rows.map(row => [row.key, row]));
  const result = await reader.search({ text: 'alpha beta', getId, getFields,
    fetchSources: async ids => ids.map(id => byId.get(id)) });
  assert(result.results.length > 0); assert.equal(result.generation, 'published');
});

test('concurrent builds own distinct scratch children and preserve empty streams', async t => {
  const parent = await scratch(t), stores = [memory(), memory()];
  const results = await Promise.all([
    buildFullTextIndex(source([]), options(parent, 'empty'), stores[0]),
    buildFullTextIndex(source([{ key: 'one', lines: ['alpha', 'beta'] }]), options(parent, 'one'), stores[1]),
  ]);
  for (let i = 0; i < results.length; i++) {
    stores[i].finish(results[i].generation);
    const reader = new FullTextReader(results[i], stores[i]);
    t.after(() => reader.clear());
    const result = await reader.search({ text: 'alpha', getId, getFields,
      fetchSources: async ids => ids.map(key => ({ key, lines: ['alpha', 'beta'] })) });
    assert.equal(result.results.length, i);
  }
  await assertScratch(parent);
});
