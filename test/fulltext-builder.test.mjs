import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, readFile, rm, writeFile, stat, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { buildFullTextIndex, FullTextReader, createFullTextAnalyzer } from '../dist/fulltext.js';
import { buildIndex, TextReader } from '../src/fulltext/runtime/index.mjs';
import {
  buildPagedSpillIndex, buildPagedSpillIndexAsync, pagedFiles,
} from '../src/fulltext/runtime/paged-build.mjs';
import { finishFullTextIndex } from '../src/fulltext/runtime/build-index.mjs';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { spillPostingRunsAsync, mergeRunsAsync } from '../src/fulltext/runtime/spill.mjs';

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
  const documents = layout.remappedDocuments;
  pins['document-identities.offsets'] = documents.directory;
  pins['document-identities.pages'] = documents.payload;
  pins['document-permutation.bin'] = documents.permutation;
  pins['document-lengths.packed'] = documents.lengths.file;
  if (layout.documentLengths) pins['document-lengths.u16'] = layout.documentLengths.file;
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
    assert.deepEqual([...files.keys()].sort(), Object.keys(pins).sort());
    for (const [name, expected] of Object.entries(pins)) {
      const bytes = files.get(name);
      assert.equal(bytes.length, expected.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256);
    }
    assert.equal(manifest.source.documents, rows.length);
    assert.equal(manifest.source.positions, 'residues');
    assert.equal(manifest.layout.format, 'hybrid-remapped-packets-v2');
    assert.equal(manifest.layout.scores.mode, 'literal');
    assert.equal(manifest.layout.scores.entries, 0);
    assert.equal(files.get('scores.bin').length, 0);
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

test('position transport and optional length preparation preserve a pinned bigram analyzer', async t => {
  const parent = await scratch(t), rows = fixture().slice(0, 24).concat(fixture().slice(-5));
  const analyzer = createFullTextAnalyzer('character-bigram');
  const byId = new Map(rows.map(row => [row.key, row]));
  const oracleRows = rows.map(row => ({ id: row.key, title: row.lines[0], body: row.lines[1] }));
  const oracleById = new Map(oracleRows.map(row => [row.id, row]));
  const reference = new TextReader(buildIndex(oracleRows, { positions: true, analyzer }));
  t.after(() => reference.clear());
  const scoreBits = value => { const bytes = Buffer.alloc(8); bytes.writeDoubleLE(value); return bytes.toString('hex'); };
  for (const persistDocumentLengths of [false, true]) for (const compressPositions of [false, true]) {
    const generation = 'matrix-' + Number(persistDocumentLengths) + '-' + Number(compressPositions), store = memory();
    const manifest = await buildFullTextIndex(source(rows), options(parent, generation,
      { analyzer, persistDocumentLengths, compressPositions }), store);
    const files = store.finish(generation), pins = actualPins(manifest);
    assert.deepEqual([...files.keys()].sort(), Object.keys(pins).sort());
    for (const [name, pin] of Object.entries(pins)) {
      assert.equal(files.get(name).length, pin.bytes);
      assert.equal(createHash('sha256').update(files.get(name)).digest('hex'), pin.sha256);
    }
    assert.equal(files.size, persistDocumentLengths ? 10 : 9);
    assert.equal(Boolean(manifest.layout.documentLengths), persistDocumentLengths);
    assert.equal(Boolean(manifest.layout.positionPages), compressPositions);
    const reader = await FullTextReader.open(manifest, store); t.after(() => reader.clear());
    for (const [text, mode] of [['alpha beta', 'or'], ['alpha beta', 'and'],
      ['alpha beta', 'phrase'], ['alpha beta', 'near'], ['青い', 'or'], ['ภาษา', 'near']]) {
      const request = { text, mode, slop: 2, limit: 7, weights: [2, 0.5] };
      const expected = await reference.search({ ...request, fetchSources: async ids => ids.map(id => oracleById.get(id)) });
      const actual = await reader.search({ ...request, getId, getFields,
        fetchSources: async ids => ids.map(id => byId.get(id)) });
      assert.deepEqual(actual.results.map(hit => ({ id: hit.object.key, bits: scoreBits(hit.score) })),
        expected.results.map(hit => ({ id: hit.id, bits: scoreBits(hit.score) })));
      for (const hit of actual.results) assert.strictEqual(hit.object, byId.get(hit.object.key));
    }
    await assertScratch(parent);
  }
});

test('default BP reordering preserves tied identity order through a nontrivial permutation', async t => {
  const parent = await scratch(t), rows = [];
  for (let ordinal = 8191; ordinal >= 0; ordinal--) {
    const term = ordinal < 3072 || ordinal >= 7168 ? 'alpha' : 'beta';
    rows.push({ key: 'id-' + String(ordinal).padStart(5, '0'), lines: [term + ' anchor', term + ' tail'] });
  }
  const store = memory(), generation = 'bp-moved';
  const manifest = await buildFullTextIndex(source(rows), options(parent, generation, { runBytes: 1024 * 1024 }), store);
  const files = store.finish(generation), map = manifest.layout.remappedDocuments;
  const { unpackOrdinal } = await import('../src/fulltext/runtime/compact-original-identities.mjs');
  const packed = files.get('document-permutation.bin').subarray(map.headerBytes);
  let moved = 0;
  for (let row = 0; row < rows.length; row++) moved += Number(unpackOrdinal(packed, row, map.ordinalBits) !== row);
  assert(moved > 0, 'Fixture must exercise the real default BP graph and permutation');
  const byId = new Map(rows.map(row => [row.key, row]));
  const oracleRows = rows.map(row => ({ id: row.key, title: row.lines[0], body: row.lines[1] }));
  const oracleById = new Map(oracleRows.map(row => [row.id, row]));
  const reference = new TextReader(buildIndex(oracleRows, { positions: true }));
  const reader = new FullTextReader(manifest, store);
  t.after(() => { reader.clear(); reference.clear(); });
  for (const [text, mode] of [['alpha', 'or'], ['beta', 'and'], ['alpha anchor', 'phrase'],
    ['beta tail', 'near'], ['alpha beta', 'or']]) {
    const request = { text, mode, slop: 1, weights: [1.5, 0.25], limit: 19 };
    const expected = await reference.search({ ...request, fetchSources: async ids => ids.map(id => oracleById.get(id)) });
    const actual = await reader.search({ ...request, getId, getFields,
      fetchSources: async ids => ids.map(id => byId.get(id)) });
    assert.deepEqual(actual.results.map(hit => ({ id: hit.object.key, score: hit.score })), expected.results);
    for (const hit of actual.results) assert.strictEqual(hit.object, byId.get(hit.object.key));
  }
  await assertScratch(parent);
});

test('identity pages do not depend on the order of the rows', async t => {
  const parent = await scratch(t), store = memory(), builds = [];
  const opaque = i => createHash('sha256').update('row ' + i).digest('base64').slice(0, 12);
  const rows = Array.from({ length: 1500 }, (_, i) => ({ key: opaque(i), lines: ['common', 'unique' + i] }));
  const bytes = row => Buffer.from(JSON.stringify(row.key));
  const sorted = rows.slice().sort((a, b) => Buffer.compare(bytes(a), bytes(b)));
  for (const [generation, input] of [['mixed', rows], ['sorted', sorted]]) {
    const manifest = await buildFullTextIndex(source(input), options(parent, generation), store);
    assert.equal(manifest.layout.remappedDocuments.version, 1);
    builds.push({ manifest, files: store.finish(generation) });
  }
  const [mixed, control] = builds.map(({ files }) => files);
  for (const name of ['document-identities.pages', 'document-identities.offsets'])
    assert.deepEqual(mixed.get(name), control.get(name));
  const reader = await FullTextReader.open(builds[0].manifest, store);
  t.after(() => reader.clear());
  for (let i = 0; i < rows.length; i += 7) {
    const { results } = await reader.search({ text: 'unique' + i, getId, getFields,
      fetchSources: async ids => ids.map(id => rows.find(row => row.key === id)) });
    assert.deepEqual(results.map(hit => hit.object), [rows[i]]);
  }
  await assertScratch(parent);
});

test('reordering workspace exhaustion and arbitrary abort reasons clean only the owned build', async t => {
  const parent = await scratch(t), rows = fixture().slice(0, 8), store = memory();
  const previous = await buildFullTextIndex(source(rows), options(parent, 'retained'), store);
  store.finish('retained');
  await assert.rejects(buildFullTextIndex(source(rows), options(parent, 'small-workspace',
    { reorderingBytes: 1 }), store), /Reordering component budget exceeded/);
  await assertScratch(parent);
  const reason = Object.freeze({ code: 'caller-canceled' }), controller = new AbortController();
  await assert.rejects(buildFullTextIndex(source(rows), options(parent, 'abort-value',
    { signal: controller.signal }), { async write() { await nextTurn(); controller.abort(reason); } }),
  error => error === reason);
  await assertScratch(parent);
  const reader = new FullTextReader(previous, store); t.after(() => reader.clear());
  const byId = new Map(rows.map(row => [row.key, row]));
  const result = await reader.search({ text: 'alpha', getId, getFields,
    fetchSources: async ids => ids.map(id => byId.get(id)) });
  assert(result.results.length > 0);
});

test('BP graph and partition turns deliver timer aborts and release their workspace', async () => {
  const { BPPermutation } = await import('../src/fulltext/runtime/bp-permutation-build.mjs');
  const { ReorderingBudget } = await import('../src/fulltext/runtime/reordering-build-io.mjs');
  const documents = 65536, blocks = documents / 256;
  for (const phase of ['graph', 'partition']) {
    const controller = new AbortController(), reason = Object.freeze({ phase });
    const budget = new ReorderingBudget(8 * 1024 * 1024);
    const ordering = new BPPermutation(documents, documents, budget, () => controller.signal.throwIfAborted());
    const borrowed = new Uint32Array(256);
    let blockReads = 0, scheduled = false;
    const input = {
      descriptors: 0,
      reset() { this.descriptors = 0; },
      async visitTerms(visit) { await visit(0, documents, 0, blocks); },
      descriptor(ordinal) { assert.equal(ordinal, this.descriptors++); return ordinal; },
      block(ordinal) {
        for (let row = 0; row < borrowed.length; row++) borrowed[row] = ordinal * 256 + row;
        blockReads++;
        if (phase === 'graph' && !scheduled) {
          scheduled = true; setImmediate(() => controller.abort(reason));
        }
        return { docs: borrowed };
      },
      complete() { assert.equal(this.descriptors, blocks); },
    };
    try {
      if (phase === 'graph')
        await assert.rejects(ordering.build(input), error => error === reason);
      else {
        await ordering.build(input);
        setImmediate(() => controller.abort(reason));
        await assert.rejects(ordering.finish(), error => error === reason);
      }
      assert(blockReads > 0);
      assert.equal(controller.signal.aborted, true);
    } finally { ordering.close(); }
    assert.equal(budget.snapshot().activeBytes, 0);
    assert.equal(budget.snapshot().activeOwners, 0);
  }
});

test('raw intermediate postings preserve every final stream from compressed construction', async t => {
  const parent = await scratch(t), rows = fixture();
  const native = rows.map(row => ({ id: row.key, title: row.lines[0], body: row.lines[1] }));
  const generations = [];
  for (const compressPostings of [true, false]) {
    const generation = compressPostings ? 'compressed-temporary' : 'raw-temporary';
    const owned = join(parent, generation), store = memory();
    const built = await buildPagedSpillIndexAsync(source(native), {
      directory: join(owned, 'paged'), positions: 'residues', analyzer: createFullTextAnalyzer(),
      chunkRows: 256, pendingByteBudget: 4096, fanIn: 3, compressRuns: false, compressPostings,
    });
    assert.equal(built.manifest.postingsCompressed === false, !compressPostings);
    const manifest = await finishFullTextIndex(built, options(parent, generation), store, owned, () => {});
    generations.push({ manifest, files: store.finish(generation) });
  }
  assert.equal(generations[0].manifest.source.documents, generations[1].manifest.source.documents);
  assert.equal(generations[0].manifest.source.totalTokens, generations[1].manifest.source.totalTokens);
  for (const [name, bytes] of generations[0].files) assert.deepEqual(generations[1].files.get(name), bytes, name);
  assert.equal(generations[0].files.size, generations[1].files.size);
});

const dist = fileURLToPath(new URL('../dist/', import.meta.url));

test('public fulltext entries exclude the separately emitted writer graph', () => {
  for (const extension of ['js', 'cjs']) {
    const reader = readFileSync(join(dist, 'fulltext.' + extension), 'utf8');
    const writer = readFileSync(join(dist, 'fulltextBuilderRuntime.' + extension), 'utf8');
    assert(reader.includes('./fulltextBuilderRuntime.' + extension));
    for (const marker of ['BPPermutation', 'repackRemappedIndex', 'buildPagedSpillIndexAsync']) {
      assert(!reader.includes(marker), 'The public reader still embeds writer code: ' + marker);
      assert(writer.includes(marker), 'The private builder entry is incomplete: ' + marker);
    }
  }
});

async function isolatedReader() {
  const assert = require('node:assert/strict');
  const { pathToFileURL } = require('node:url');
  const mode = process.argv[1], directory = process.argv[2];
  const entry = directory + '/fulltext.' + (mode === 'esm' ? 'js' : 'cjs');
  const api = mode === 'esm' ? await import(pathToFileURL(entry).href) : require(entry);
  assert.equal(typeof api.FullTextReader, 'function');
  assert.equal(typeof api.createFullTextAnalyzer, 'function');
  assert.equal(typeof api.buildFullTextIndex, 'function');
  let pending;
  assert.doesNotThrow(() => {
    pending = api.buildFullTextIndex((async function* () {})(), {
      generation: 'unpublished', scratchDirectory: directory,
      getId: row => row.id, getFields: row => [row.title, row.body],
    }, { async write() { throw new Error('A missing builder must not reach the sink'); } });
  });
  assert(pending instanceof Promise);
  await assert.rejects(pending, reason =>
    reason.code === 'ERR_MODULE_NOT_FOUND' || reason.code === 'MODULE_NOT_FOUND');
}

test('ESM and CJS reader imports succeed without their private builder and build failures stay asynchronous', () => {
  const directory = mkdtempSync(join(tmpdir(), 'fulltext-builder-boundary-'));
  try {
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ type: 'module' }));
    for (const extension of ['js', 'cjs'])
      copyFileSync(join(dist, 'fulltext.' + extension), join(directory, 'fulltext.' + extension));
    const script = '(' + isolatedReader.toString() + ')().catch(reason => { console.error(reason); process.exitCode = 1; });';
    for (const mode of ['esm', 'cjs'])
      execFileSync(process.execPath, ['-e', script, mode, directory], { stdio: 'pipe', timeout: 10000 });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

async function spillScratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'fulltext-spill-io-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
function spillFixture() {
  const rows = [];
  for (let i = 0; i < 900; i++) rows.push({ id: String(i),
    title: ['common', 'กลุ่ม-' + i % 23, 'unique-' + String(i).padStart(4, '0') + 'x'.repeat(80)],
    body: ['shared', 'common', 'shared', 'group-' + i % 13] });
  rows.push({ id: 'large', title: ['ก'.repeat(24000)], body: Array(70000).fill('common') });
  return rows;
}
function oracle(rows, positions) {
  const terms = new Map();
  for (let doc = 0; doc < rows.length; doc++) {
    const local = new Map(), fields = [rows[doc].title, rows[doc].body];
    for (let field = 0; field < 2; field++) for (let at = 0; at < fields[field].length; at++) {
      const term = fields[field][at];
      let value = local.get(term);
      if (!value) { value = [[], []]; local.set(term, value); }
      value[field].push(at);
    }
    for (const [term, lists] of local) {
      let entries = terms.get(term);
      if (!entries) { entries = []; terms.set(term, entries); }
      entries.push({ term, doc, fields: positions ? lists : lists.map(list => list.length) });
    }
  }
  const result = [];
  for (const term of [...terms.keys()].sort()) result.push(...terms.get(term));
  return result;
}

test('spill stream boundaries and oversized fields preserve independent exact postings in both codecs', async t => {
  const directory = await spillScratch(t), rows = spillFixture();
  for (const compressed of [false, true]) for (const positions of [false, true]) {
    const generated = await spillPostingRunsAsync(rows, {
      directory, positions, preAnalyzed: true, compressRuns: compressed,
      pendingByteBudget: 8192, fanIn: 4, chunkRows: 17,
    });
    try {
      assert(generated.stats.initialRuns > 4);
      const actual = [];
      await mergeRunsAsync(generated.runs, positions, 17, (term, entries) => {
        for (const entry of entries) actual.push({ term, ...entry });
      }, generated.stats);
      assert.deepEqual(actual, oracle(rows, positions));
      assert.equal(generated.stats.spillBytesRead, generated.stats.spillBytesWritten);
      assert(generated.stats.maxOpenRuns <= 4);
    } finally { generated.cleanup(); }
  }
});

test('a truncated final spill payload rejects before exposing incomplete postings', async t => {
  const directory = await spillScratch(t);
  const rows = [{ id: 'one', title: ['alpha'], body: ['beta', 'gamma'] }];
  const generated = await spillPostingRunsAsync(rows, {
    directory, preAnalyzed: true, compressRuns: false, pendingByteBudget: 8192,
  });
  try {
    assert.equal(generated.runs.length, 1);
    const file = generated.runs[0], size = (await stat(file)).size;
    await truncate(file, size - 1);
    await assert.rejects(mergeRunsAsync(generated.runs, true, 256, () => {}, generated.stats),
      /Unexpected end of spill run/);
  } finally { generated.cleanup(); }
});

test('length column projection preserves uint32 values across cache eviction and the final partial page', async t => {
  const directory = await spillScratch(t);
  const { DocumentWriter, lengthFile } = await import('../src/fulltext/runtime/paged-build.mjs');
  const writer = new DocumentWriter(directory), values = [];
  try {
    for (let i = 0; i < 1300; i++) {
      const value = [0, 1, 65535, 65536, 0xffffffff, i * 17][i % 6];
      values.push(value); writer.add('id-' + i + 'x'.repeat(i % 31), value);
    }
  } finally { writer.finish(); }
  for (const budget of [0, 2048, 4096, 4 * 1024 * 1024]) {
    const lengths = lengthFile(directory, budget);
    try {
      for (let i = 0; i < values.length; i++) {
        const row = i * 37 % values.length;
        assert.equal(lengths.read(row), values[row]);
      }
      for (const row of [0, 511, 512, 1023, 1024, 1299]) assert.equal(lengths.read(row), values[row]);
    } finally { lengths.close(); }
  }
});
