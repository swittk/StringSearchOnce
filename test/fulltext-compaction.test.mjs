import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, buildFullTextIndex, createFullTextAnalyzer } from '../dist/fulltext.js';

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
