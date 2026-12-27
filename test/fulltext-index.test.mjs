import fs from 'node:fs';
import { encodeRoot, decodeRoot } from '../src/fulltext/runtime/raw-deflate.mjs';
import {
  encodeVersions, decodeVersions, decodeBranch, catalogStream, versionKey,
} from '../src/fulltext/runtime/version-catalog.mjs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import assert from 'node:assert/strict';
import test from 'node:test';
import promises, { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { FullTextIndex, FullTextReader, buildFullTextIndex, createFullTextAnalyzer } from '../dist/fulltext.js';
import { baseStreams, SliceReader } from '../src/fulltext/runtime/extents.mjs';
import { ShortLists } from '../src/fulltext/runtime/packet.mjs';
import { SharedModel } from '../src/fulltext/runtime/packet-model.mjs';
import { PageCache } from '../src/fulltext/runtime/query-pages.mjs';
import { newStats } from '../src/fulltext/runtime/paged-compact.mjs';
import { LengthPages } from '../src/fulltext/runtime/extent-build.mjs';
import { upload } from '../src/fulltext/runtime/build-index.mjs';
import { openPackedDocumentLengths } from '../src/fulltext/runtime/resident-packed-document-lengths.mjs';

const turn = () => new Promise(resolve => setImmediate(resolve));
const getId = row => row.id, getFields = row => row.fields;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
let sequence = 0;
function store() {
  const files = new Map();
  return {
    files, generations: new Map(), streams: new Set(), heads: new Map(), head: null, reads: 0, writes: 0, publishes: 0, fail: undefined, beforePublish: undefined,
    async read(generation, stream, offset, length) {
      if (stream === 'postings.heads') this.heads.set(generation, (this.heads.get(generation) ?? 0) + 1);
      this.reads++; this.streams.add(stream); this.generations.set(generation, (this.generations.get(generation) ?? 0) + 1); await turn();
      const bytes = files.get(generation + '/' + stream);
      assert(bytes && offset >= 0 && offset + length <= bytes.length);
      return bytes.subarray(offset, offset + length);
    },
    async write(generation, stream, offset, bytes) {
      this.writes++; await turn();
      if (this.fail?.(generation, stream)) throw this.failure;
      const key = generation + '/' + stream, previous = files.get(key);
      assert.equal(offset, previous?.length ?? 0);
      files.set(key, previous ? Buffer.concat([previous, bytes]) : Buffer.from(bytes));
    },
    async compareExchange(expected, next) {
      this.publishes++;
      await this.beforePublish?.(next); await turn();
      const bytes = files.get(next.generation + '/index-manifest.json');
      assert(bytes && bytes.length === next.manifest.bytes && hash(bytes) === next.manifest.sha256);
      const root = JSON.parse(decodeRoot(bytes).toString());
      const pinned = pin => {
        const wire = files.get(pin.generation + '/catalog-' + pin.id);
        assert.equal(wire.length, pin.bytes); assert.equal(hash(wire), pin.sha256);
        return JSON.parse(inflateRawSync(wire).toString());
      };
      const base = pinned(root.anchor), slices = base.tables.flatMap(table => {
        const rows = pinned(table);
        assert.equal(rows.length, table.count); return rows;
      });
      assert.equal(root.pending.length, slices.length);
      for (const { generation, stream } of baseStreams({ ...base, slices }))
        assert(files.has(generation + '/' + stream), 'publication precedes its streams');
      let ordinal = root.segments[0]?.[2];
      for (const [, generation, first, documents, , , , , size, trailer, sha256] of root.segments) {
        const raw = files.get(generation + '/postings.heads');
        assert.equal(raw.length, size);
        assert.equal(hash(raw.subarray(-trailer)), sha256);
        assert.equal(first, ordinal); ordinal += documents;
      }
      if (root.segments.length) assert.equal(ordinal, root.ordinals);
      const same = expected === null ? this.head === null : this.head?.generation === expected.generation &&
        this.head.manifest.sha256 === expected.manifest.sha256 && this.head.manifest.bytes === expected.manifest.bytes;
      if (!same) return false;
      this.head = next; return true;
    },
  };
}
async function directory(t) {
  const parent = await mkdtemp(join(tmpdir(), 'fulltext-index-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return parent;
}
function options(parent, extra = {}) {
  return { generation: 'generation-' + (++sequence), scratchDirectory: parent,
    runBytes: 65536, mergeFanIn: 4, ...extra };
}
async function* input(rows) { yield* rows; }
async function reference(t, parent, rows, analyzer) {
  const bytes = store();
  const manifest = await buildFullTextIndex(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  const reader = await FullTextReader.open(manifest, bytes, { pageCacheBytes: 1024 * 1024 });
  t.after(() => reader.clear()); return reader;
}
async function open(t, ref, bytes) {
  const reader = await FullTextIndex.open(ref, bytes, { pageCacheBytes: 1024 * 1024 });
  t.after(() => reader.clear());
  assert(reader.cacheUsage().limit <= 1024 * 1024);
  return reader;
}
function request(rows, extra = {}) {
  return { text: 'alpha beta', mode: 'or', limit: 13, sourceBatch: 4, getId, getFields,
    async fetchSources(ids) { await turn(); return ids.filter(id => rows.has(id)).map(id => rows.get(id)); }, ...extra };
}
function ranks(result) {
  return result.results.map(hit => {
    const bytes = Buffer.alloc(8); bytes.writeDoubleLE(hit.score); return [hit.object.id, bytes.toString('hex')];
  });
}
function catalogBytes(bytes, root) {
  const seen = new Set(),
    pending = root ? [root] : [];
  let total = 0;
  while (pending.length) {
    const ref = pending.pop();
    const key = ref.generation + '/' + catalogStream(ref.id);
    assert(!seen.has(key));
    seen.add(key);
    const data = bytes.files.get(key);
    assert.equal(data.length, ref.bytes);
    total += ref.bytes;
    if (ref.height) for (const { child } of decodeBranch(data, ref.height)) pending.push(child);
  }
  return total;
}
/** Publish steps until the base lacks no changes but the last documents. */
async function compact(t, parent, index, bytes, after = () => {}) {
  for (let step; (step = await index.compact(options(parent), bytes));) {
    const result = await index.publishCompaction(step, options(parent), bytes);
    assert.equal(result.status, 'published');
    index = await open(t, result.reference, bytes);
    await after(index);
  }
  assert(index.manifest.pending.every(rows => rows === 0));
  return index;
}
async function verify(t, parent, index, live, analyzer, bytes) {
  assert.equal(index.manifest.documents, live.size);
  assert.equal(index.manifest.catalogBytes, catalogBytes(bytes, index.manifest.catalog) +
    index.manifest.base.tables.reduce((sum, { bytes }) => sum + bytes, index.manifest.anchor.bytes));
  const full = await reference(t, parent, [...live.values()], analyzer);
  for (const [text, mode] of [['alpha beta', 'or'], ['alpha beta', 'and'], ['alpha beta', 'phrase'],
    ['beta alpha', 'near'], ['alpha alpha', 'phrase'], ['ภาษาไทย café', 'or']]) {
    for (const weights of [[1, 1], [3, 1], [2, 4]]) {
      const opts = request(live, { text, mode, weights, slop: 3 });
      const expected = await full.search(opts);
      const calls = []; const fetch = opts.fetchSources; const before = bytes.reads;
      const actual = await index.search({ ...opts, async fetchSources(ids) { calls.push([...ids]); return fetch(ids); } });
      assert.deepEqual(ranks(actual), ranks(expected), JSON.stringify({ text, mode, weights }));
      assert.equal(actual.generation, index.reference.generation);
      assert.equal(actual.stats.sourceCalls, calls.length);
      assert.equal(actual.stats.readCalls, bytes.reads - before);
      for (const [key, value] of Object.entries(actual.stats)) assert(Number.isFinite(value), key);
      for (const hit of actual.results) assert.strictEqual(hit.object, live.get(hit.object.id));
    }
  }
  return full;
}

test('published insert/update/delete/reinsert snapshots exactly match full live rebuilding', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const rows = [];
  for (let i = 0; i < 140; i++) rows.push({ id: 'id-' + i,
    fields: [i % 2 ? 'alpha beta' : 'alpha alpha beta',
      'gamma '.repeat(i % 9) + 'ภาษาไทย café token' + i], payload: { i } });
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  assert.equal(created.status, 'published'); assert.strictEqual(bytes.head, created.reference);
  let index = await open(t, created.reference, bytes), live = new Map(rows.map(row => [row.id, row]));
  await verify(t, parent, index, live, analyzer, bytes);
  const firstSnapshot = index, firstLive = new Map(live);
  const batches = [];
  batches.push([
    { id: 'added', before: null, after: ['alpha beta', 'gamma'] },
    { id: 'empty', before: null, after: ['', ''] },
    { id: '🦜', before: null, after: ['ภาษาไทย', 'alpha café'] },
  ]);
  batches.push(rows.slice(0, 70).map((row, i) => ({ id: row.id, before: row.fields,
    after: [i % 3 ? 'beta alpha' : 'alpha', 'gamma '.repeat(i % 17) + ' newterm' + i] })));
  for (const batch of batches) {
    const updated = await index.update(batch, options(parent), bytes);
    assert.equal(updated.status, 'published');
    for (const change of batch) live.set(change.id, { id: change.id, fields: change.after, payload: { changed: true } });
    index = await open(t, updated.reference, bytes); await verify(t, parent, index, live, analyzer, bytes);
  }
  const deleted = [...Array.from({ length: 20 }, (_, i) => 'id-' + i), 'added', 'empty', '🦜'];
  const deletion = deleted.map(id => ({ id, before: live.get(id).fields, after: null }));
  const removed = await index.update(deletion, options(parent), bytes);
  assert.equal(removed.status, 'published');
  for (const id of deleted) live.delete(id);
  index = await open(t, removed.reference, bytes); await verify(t, parent, index, live, analyzer, bytes);
  const reinsertion = ['id-0', 'empty'].map(id => ({ id, before: null, after: ['alpha beta', 'alpha alpha'] }));
  const inserted = await index.update(reinsertion, options(parent), bytes);
  for (const change of reinsertion) live.set(change.id, { id: change.id, fields: change.after });
  index = await open(t, inserted.reference, bytes);
  const latestReference = await verify(t, parent, index, live, analyzer, bytes);
  const oldReference = await reference(t, parent, [...firstLive.values()], analyzer);
  const [oldExpected, newExpected] = await Promise.all([oldReference.search(request(firstLive)), latestReference.search(request(live))]);
  const pending = [firstSnapshot.search(request(firstLive)), index.search(request(live))];
  await turn(); firstSnapshot.clear(); index.clear();
  const actual = await Promise.all(pending);
  assert.deepEqual(ranks(actual[0]), ranks(oldExpected)); assert.deepEqual(ranks(actual[1]), ranks(newExpected));
  const empty = await index.update([...live].map(([id, row]) => ({ id, before: row.fields, after: null })), options(parent), bytes);
  assert.equal(empty.status, 'published'); assert.equal(empty.manifest.documents, 0); assert.equal(empty.manifest.totalTokens, 0);
  index = await open(t, empty.reference, bytes); await verify(t, parent, index, new Map(), analyzer, bytes);
});

test('publication conflicts and failed writes preserve the active snapshot and retirement rights', async t => {
  const parent = await directory(t), bytes = store(), rows = [{ id: 'a', fields: ['alpha', 'beta'] }];
  const initial = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields }, bytes);
  let index = await open(t, initial.reference, bytes);
  const added = await index.update([{ id: 'b', before: null, after: ['beta', 'alpha'] }], options(parent), bytes);
  index = await open(t, added.reference, bytes);
  const same = await index.update([{ id: 'b', before: ['beta', 'alpha'], after: ['beta', 'alpha'] }], options(parent), bytes);
  assert.equal(same.status, 'unchanged'); assert.equal(same.stats.segmentWriteCalls, 0); assert.equal(same.stats.catalogWriteCalls, 0);
  const [a, b] = await Promise.all([
    index.update([{ id: 'a', before: rows[0].fields, after: ['alpha alpha', 'beta'] }], options(parent), bytes),
    index.update([{ id: 'b', before: ['beta', 'alpha'], after: ['beta beta', 'alpha'] }], options(parent), bytes),
  ]);
  const winner = a.status === 'published' ? a : b, loser = a.status === 'conflict' ? a : b;
  assert.equal(winner.status, 'published'); assert.equal(loser.status, 'conflict');
  assert.strictEqual(bytes.head, winner.reference);
  assert.deepEqual(loser.retiredCatalog, []); assert.deepEqual(loser.retiredStreams, []);
  const active = await open(t, winner.reference, bytes), previous = bytes.head;
  const error = new Error('catalog storage failed'); bytes.failure = error;
  bytes.fail = (_generation, stream) => stream.startsWith('catalog-');
  const publishes = bytes.publishes;
  await assert.rejects(active.update([{ id: 'new', before: null, after: ['alpha', 'gamma'] }], options(parent), bytes), value => value === error);
  assert.strictEqual(bytes.head, previous); assert.equal(bytes.publishes, publishes);
  bytes.fail = undefined;
  const oldLive = new Map([...rows, { id: 'b', fields: ['beta', 'alpha'] }].map(row => [row.id, row]));
  const old = await index.search(request(oldLive));
  assert(old.results.length > 0);
});

test('cancellation during successful atomic publication reports the committed snapshot', async t => {
  const parent = await directory(t), bytes = store(), rows = [{ id: 'a', fields: ['alpha', 'beta'] }];
  const initial = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields }, bytes);
  const index = await open(t, initial.reference, bytes), controller = new AbortController();
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  bytes.beforePublish = async () => { entered(); await held; };
  const pending = index.update([{ id: 'b', before: null, after: ['alpha', 'beta'] }],
    options(parent, { signal: controller.signal }), bytes);
  await started; controller.abort(new Error('cancelled')); release();
  const result = await pending;
  assert.equal(result.status, 'published'); assert.strictEqual(bytes.head, result.reference);
  const committed = await open(t, result.reference, bytes);
  assert.equal(committed.manifest.documents, 2);
});

test('merged runs stay exact, and updates read only the identities of the base', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const rows = Array.from({ length: 90 }, (_, i) => ({ id: 'base-' + i,
    fields: ['alpha beta', 'gamma '.repeat(i % 7) + 'ภาษาไทย café'] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes), live = new Map(rows.map(row => [row.id, row]));
  const first = index, initial = new Map(live); let compactions = 0;
  for (let epoch = 0; epoch < 48; epoch++) {
    const changes = [];
    for (let row = 0; row < 5; row++) {
      const id = row < 2 ? 'base-' + ((epoch * 3 + row) % 90) : 'delta-' + ((epoch * 5 + row) % 75);
      const before = live.get(id)?.fields ?? null;
      const after = epoch % 7 === 6 && before ? null
        : ['alpha '.repeat(1 + epoch % 5) + 'beta', 'gamma token' + epoch + ' ภาษาไทย café'];
      changes.push({ id, before, after });
    }
    bytes.streams.clear();
    const result = await index.update(changes, options(parent), bytes);
    assert.equal(result.status, 'published');
    assert(![...bytes.streams].some(name => /slice-|lengths/.test(name)));
    if (result.stats.compaction) { compactions++; assert.equal(result.stats.compaction.outputDocuments,
      result.manifest.segments.at(-1).manifest.documents); }
    for (const change of changes) {
      if (change.after) live.set(change.id, { id: change.id, fields: change.after });
      else live.delete(change.id);
    }
    const segments = result.manifest.segments;
    for (let i = 1; i < segments.length; i++) {
      assert(segments[i - 1].revision < segments[i].revision);
      assert(segments[i - 1].manifest.rows > segments[i].manifest.rows);
    }
    const previous = index;
    bytes.streams.clear();
    index = await index.reopen(result.reference);
    assert([...bytes.streams].every(name => name === 'index-manifest.json' || name === 'postings.heads'));
    assert(index.cacheUsage().limit <= 1024 * 1024);
    previous.clear();
    if (epoch % 12 === 11) await verify(t, parent, index, live, analyzer, bytes);
  }
  assert(compactions > 10);
  index = await compact(t, parent, index, bytes);
  await verify(t, parent, index, live, analyzer, bytes);
  // Earlier snapshots retain their own versions and statistics after compaction.
  const initialReference = await reference(t, parent, [...initial.values()], analyzer);
  const [old, expected] = await Promise.all([first.search(request(initial)), initialReference.search(request(initial))]);
  assert.deepEqual(ranks(old), ranks(expected));
  const id = 'base-8', before = live.get(id)?.fields ?? null, after = ['beta alpha alpha', 'café'];
  const updated = await index.update([{ id, before, after }], options(parent), bytes);
  live.set(id, { id, fields: after });
  index = await open(t, updated.reference, bytes); await verify(t, parent, index, live, analyzer, bytes);
});
test('compaction steps rewrite one part at a time while updates continue', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  // Enough versions for a catalog of several pages, of which later updates change some.
  const rows = Array.from({ length: 1500 }, (_, i) => ({ id: 'row-' + String(i).padStart(24, '0'),
    fields: ['alpha beta '.repeat(1 + i % 3), 'gamma café ภาษาไทย token' + i % 40 + ' rare' + (i >> 3)] }));
  const sliceBytes = 4096;
  const created = await FullTextIndex.create(input(rows), { ...options(parent, { sliceBytes }), getId, getFields, analyzer }, bytes);
  assert(created.manifest.base.slices.length > 3);
  let index = await open(t, created.reference, bytes), work = 0, split = false;
  const live = new Map(rows.map(row => [row.id, row]));
  const change = async (ids, text) => {
    const changes = ids.map(id => ({ id, before: live.get(id)?.fields ?? null,
      after: text && [text, 'alpha gamma rare' + ids.length + ' ' + id] }));
    const result = await index.update(changes, options(parent), bytes);
    assert.equal(result.status, 'published');
    for (const { id, after } of changes) if (after) live.set(id, { id, fields: after }); else live.delete(id);
    index = await index.reopen(result.reference);
  };
  const ids = (from, to) => rows.slice(from, to).map(getId);
  for (let round = 0; round < 2; round++) {
    await change(ids(0, 900), 'beta alpha round' + round);
    await change([...ids(20, 40), 'late-deleted', 'late-changed', 'gone'], 'alpha inserted');
    await change([...ids(40, 60), 'gone'], null);
    const steps = [], seen = new Set();
    for (;;) {
      const pinned = index;
      // Another process can run a step and send its result.
      const found = await pinned.compact(options(parent), bytes);
      if (!found || steps.length > 30) break;
      const prepared = JSON.parse(JSON.stringify(found)), before = pinned.manifest.base;
      steps.push(prepared.stats.segmentWriteBytes);
      // Each kind of change to rows of the base, of sealed runs and of earlier deletions.
      const at = 100 * (++work % 9);
      await change([...ids(at, at + 5), ...ids(1000 + work, 1005 + work), 'late-changed'], 'beta beta');
      await change([...ids(at + 5, at + 10), ...ids(1100 + work, 1103 + work), 'late-deleted'], null);
      await change([...ids(40, 45), ...ids(at + 5, at + 7), 'gone', 'late-deleted'], 'alpha again');
      await change(['brief', 'late-changed'], 'alpha brief');
      await change(['brief'], null);
      const stale = await pinned.publishCompaction(prepared, options(parent), bytes);
      assert.equal(stale.status, 'conflict'); assert.deepEqual(stale.retiredStreams, []);
      const latest = index;
      const result = await latest.publishCompaction(prepared, options(parent), bytes);
      if (prepared.next && latest.manifest.next) { assert.equal(result.status, 'superseded'); continue; }
      assert.equal(result.status, 'published');
      const after = result.manifest.base, kept = new Set(after.slices.map(({ slice }) => slice.generation + slice.id));
      if (prepared.slices) {
        const { at, count, written } = prepared.slices;
        assert.deepEqual(after.slices, [...before.slices.slice(0, at), ...written, ...before.slices.slice(at + count)]);
        assert.strictEqual(after.extents, before.extents);
      } else assert.strictEqual(after.slices, before.slices);
      for (const { slice } of before.slices.slice(0, prepared.slices?.at)) assert(kept.has(slice.generation + slice.id));
      index = await index.reopen(result.reference);
      const expected = await verify(t, parent, index, live, analyzer, bytes);
      assert.deepEqual(ranks(await latest.search(request(live))), ranks(await expected.search(request(live))));
      if (!prepared.next) {
        // The step is in use, so publishing it again offers nothing for deletion.
        const again = await index.publishCompaction(prepared, options(parent), bytes);
        assert.equal(again.status, 'superseded'); assert.deepEqual(again.retiredStreams, []);
        assert(prepared.written.length);
        // An earlier snapshot does not use them, but the head lists them.
        const early = await (await open(t, created.reference, bytes)).publishCompaction(prepared, options(parent), bytes);
        if (early.status === 'superseded') {
          const used = new Set((await index.streams()).map(({ generation, stream }) => generation + '/' + stream));
          assert(early.retiredStreams.length && early.retiredStreams.every(({ generation, stream }) => used.has(generation + '/' + stream)));
        }
        const overtaken = await index.publishCompaction({ ...prepared, written: [{ generation: 'other', stream: 'dead' }] }, options(parent), bytes);
        assert.deepEqual(overtaken.retiredStreams, [{ generation: 'other', stream: 'dead' }]);
      }
      for (const { generation, stream } of result.retiredStreams) {
        assert(!seen.has(generation + stream)); seen.add(generation + stream);
      }
    }
    assert(steps.length > 5);
    const { slices } = index.manifest.base;
    assert.equal(slices[0].first, '');
    for (let i = 1; i < slices.length; i++) assert(slices[i - 1].first < slices[i].first ||
      slices[i - 1].first === slices[i].first && (slices[i - 1].ordinal ?? -1) < slices[i].ordinal);
    split ||= slices.some(({ ordinal }) => ordinal !== undefined);
    // Nothing retired is needed again.
    for (const name of [...bytes.files.keys()]) if (seen.has(name.replace('/', ''))) bytes.files.delete(name);
    index = await FullTextIndex.open(index.reference, bytes, { pageCacheBytes: 1024 * 1024 });
    await verify(t, parent, index, live, analyzer, bytes);
    await change(ids(0, 60).filter(id => !live.has(id)), 'alpha restored');
  }
  assert(split);
  index = await compact(t, parent, index, bytes);
  await verify(t, parent, index, live, analyzer, bytes);
});

test('a compaction step reports storage failures and cancellation, and leaves no scratch files', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const rows = Array.from({ length: 300 }, (_, i) => ({ id: 'row-' + i, fields: ['alpha beta', 'gamma rare' + i] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  const changed = { id: 'row-7', fields: ['alpha changed', 'beta'] };
  const updated = await index.update([{ id: 'row-7', before: rows[7].fields, after: changed.fields }], options(parent), bytes);
  index = await index.reopen(updated.reference);
  const live = new Map([...rows, changed].map(row => [row.id, row])), read = bytes.read, failure = { reason: 'unavailable' };
  const publish = async step => {
    const result = await index.publishCompaction(step, options(parent), bytes);
    index = await index.reopen(result.reference);
  };
  await publish(await index.compact(options(parent), bytes));
  while (index.manifest.next) {
    bytes.read = async () => { throw failure; };
    await assert.rejects(index.compact(options(parent), bytes), error => error === failure);
    bytes.read = read; bytes.failure = failure; bytes.fail = () => true;
    await assert.rejects(index.compact(options(parent), bytes), error => error === failure);
    bytes.fail = undefined;
    const controller = new AbortController();
    bytes.read = function (...range) { controller.abort(failure); return read.apply(this, range); };
    await assert.rejects(index.compact(options(parent, { signal: controller.signal }), bytes), error => error === failure);
    bytes.read = read;
    assert.deepEqual(await readdir(parent), []);
    const before = bytes.reads, step = await index.compact(options(parent), bytes);
    assert.equal(step.stats.fold.readCalls, bytes.reads - before);
    await publish(step);
  }
  await verify(t, parent, index, live, analyzer, bytes);
});

test('a compaction step cancelled during a read of a large run begins no other', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer(), read = bytes.read;
  const rows = Array.from({ length: 5000 }, (_, i) => ({ id: 'row-' + createHash('sha512').update(String(i)).digest('base64'), fields: ['alpha', 'word' + i] }));
  const created = await FullTextIndex.create(input(rows.slice(0, 100)), { ...options(parent), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  const added = rows.slice(100).map(({ id, fields }) => ({ id, before: null, after: fields }));
  index = await index.reopen((await index.update(added, options(parent), bytes)).reference);
  const kinds = new Set();
  for (let step = 0; step < 2; step++) {
    kinds.add(index.manifest.next.slice === undefined);
    for (let last = 1; last <= 4; last++) {
      const controller = new AbortController(), reason = new Error('cancelled');
      let reads = 0;
      bytes.read = function (...range) { if (++reads === last) controller.abort(reason); return read.apply(this, range); };
      await assert.rejects(index.compact(options(parent, { signal: controller.signal }), bytes), error => error === reason);
      assert.equal(reads, last);
    }
    bytes.read = read;
    index = await index.reopen((await index.publishCompaction(await index.compact(options(parent), bytes), options(parent), bytes)).reference);
  }
  assert.equal(kinds.size, 2);
});

test('an update cancelled during a read of a run which it merges begins no other', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer(), read = bytes.read;
  const added = Array.from({ length: 4000 }, (_, i) => ({ id: 'row-' + createHash('sha512').update(String(i)).digest('base64'),
    before: null, after: ['alpha', 'word' + i] }));
  const created = await FullTextIndex.create(input([]), { ...options(parent), getId, getFields, analyzer }, bytes);
  // Too few documents for a compaction step, which would keep the run out of the merge.
  let index = await open(t, created.reference, bytes);
  index = await index.reopen((await index.update(added.slice(0, 2000), options(parent), bytes)).reference);
  const { generation } = index.manifest.segments[0].manifest;
  for (let last = 1; last <= 3; last++) {
    const controller = new AbortController(), reason = new Error('cancelled');
    let reads = 0;
    bytes.read = function (...range) {
      if ((reads || range[0] === generation && range[1] === 'postings.heads') && ++reads === last) controller.abort(reason);
      return read.apply(this, range);
    };
    await assert.rejects(index.update(added.slice(2000), options(parent, { signal: controller.signal }), bytes), error => error === reason);
    assert.equal(reads, last);
  }
  bytes.read = read;
});

test('slices share probability tables, also for frequencies which these have not seen', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const rows = Array.from({ length: 1200 }, (_, i) => ({ id: 'row-' + i, fields: ['alpha', 'beta word' + i % 7 + ' rare' + (i >> 2)] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent, { sliceBytes: 2048 }), getId, getFields, analyzer }, bytes);
  const models = new Set(created.manifest.base.slices.map(({ slice }) => slice.model.generation + slice.model.id));
  assert(models.size < created.manifest.base.slices.length);
  let index = await open(t, created.reference, bytes);
  const live = new Map(rows.map(row => [row.id, row]));
  // Two to seven in the body, some of them with a title, and far more.
  for (let i = 0; i < 9; i++) live.set('row-' + 99 * i, { id: 'row-' + 99 * i,
    fields: [i % 3 ? 'alpha '.repeat(i % 3) : 'title', 'beta '.repeat(i < 8 ? i : 5000) + 'alpha '.repeat(i + 1)] });
  const changes = rows.filter(row => live.get(row.id) !== row)
    .map(({ id, fields }) => ({ id, before: fields, after: live.get(id).fields }));
  index = await index.reopen((await index.update(changes, options(parent), bytes)).reference);
  index = await compact(t, parent, index, bytes);
  assert(index.manifest.base.slices.some(({ slice }) => slice.generation !== slice.model.generation));
  await verify(t, parent, index, live, analyzer, bytes);
});

test('short lists stay readable when lists between them replace the memory of their frame', async t => {
  const parent = await directory(t), bytes = store();
  // Every fourth word is in all documents, so its list is not in a frame.
  const rows = Array.from({ length: 700 }, (_, i) => ({ id: 'row-' + i, fields: ['', Array.from({ length: 12 }, (_, k) =>
    'w' + String(k * 4).padStart(3, '0') + ' w' + String(k * 4 + 1 + i % 3).padStart(3, '0')).join(' ')] }));
  const { manifest } = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields }, bytes);
  const { slices: [{ slice }], extents: [documents] } = manifest.base;
  const lengths = openPackedDocumentLengths(bytes.files.get(documents.generation + '/document-lengths.packed'), rows.length);
  const recent = [], windows = { find() {}, async read({ store }, file, start, size) {
    const memory = Buffer.from(await store.read(file, start, size));
    recent.push(memory); if (recent.length > 3) recent.shift().fill(0);
    return memory;
  } };
  const stats = newStats(), reader = new SliceReader(slice, bytes, new PageCache(1048576), { denseLengths: lengths }, windows);
  const lists = new ShortLists(reader, stats); let short = 0, long = 0;
  for await (const group of reader.metadata.termGroups(stats, () => {})) for (const term of group) {
    if (term.blocks === 1) {
      await lists.read(term); short++;
      const kind = Number(term.term.slice(1)) % 4 - 1;
      assert.deepEqual([...lists.docs.subarray(0, term.df)].map(doc => lengths.readFullLength(doc)), Array(term.df).fill(24));
      assert.equal(term.df, Math.ceil((700 - kind) / 3));
    } else {
      long++;
      const query = reader.beginQuery(), cursor = reader.createCursor(term, stats, query);
      await cursor.initialize(); await cursor.load(); await cursor.loadPositions();
    }
  }
  assert.deepEqual([short, long], [36, 12]);
});

test('an index can lose all of its documents and grow from none', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const created = await FullTextIndex.create(input([]), { ...options(parent, { sliceBytes: 2048 }), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  // Nothing else could tell later which streams to delete.
  assert.deepEqual([...bytes.files.keys()].sort(), (await index.streams()).map(({ generation, stream }) => generation + '/' + stream).sort());
  const live = new Map();
  for (const count of [700, 0, 30]) {
    const changes = [...live.values()].map(({ id, fields }) => ({ id, before: fields, after: null }));
    for (let i = 0; i < count; i++) changes.push({ id: count + '-' + i, before: null, after: ['alpha beta', 'gamma beta word' + i] });
    live.clear();
    for (const { id, after } of changes) if (after) live.set(id, { id, fields: after });
    index = await open(t, (await index.update(changes, options(parent), bytes)).reference, bytes);
    index = await compact(t, parent, index, bytes, index => verify(t, parent, index, live, analyzer, bytes));
  }
});

test('reopening preserves old concurrent snapshots, cancellation and aggregate cache bounds', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const rows = Array.from({ length: 320 }, (_, i) => ({ id: 'row-' + i,
    fields: ['alpha beta '.repeat(1 + i % 3), 'gamma café ภาษาไทย ' + (i % 5 ? 'beta' : 'alpha')] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  const initial = await open(t, created.reference, bytes), before = new Map(rows.map(row => [row.id, row]));
  const changes = [
    { id: 'row-0', before: rows[0].fields, after: ['beta alpha alpha', 'gamma café'] },
    { id: 'row-1', before: rows[1].fields, after: null },
    { id: 'new', before: null, after: ['alpha beta', 'gamma ภาษาไทย'] },
  ];
  const written = await initial.update(changes, options(parent), bytes);
  const live = new Map(before); bytes.streams.clear();
  for (const change of changes) {
    if (change.after) live.set(change.id, { id: change.id, fields: change.after });
    else live.delete(change.id);
  }
  const current = await initial.reopen(written.reference);
  t.after(() => current.clear());
  assert.deepEqual([...bytes.streams], ['index-manifest.json', 'postings.heads']);
  assert(current.cacheUsage().limit <= 1024 * 1024);
  const oldReference = await reference(t, parent, rows, analyzer);
  const newReference = await reference(t, parent, [...live.values()], analyzer);
  for (const mode of ['or', 'and', 'phrase', 'near']) {
    let release, entered;
    const pending = new Promise(resolve => { release = resolve; });
    const fetched = new Promise(resolve => { entered = resolve; });
    const options = request(before, { mode, slop: 2 });
    const readOld = initial.search({ ...options, async fetchSources(ids) {
      entered(); await pending; return options.fetchSources(ids);
    } });
    await fetched;
    current.clear(); initial.clear();
    const [actual, expected] = await Promise.all([
      current.search(request(live, { mode, slop: 2 })),
      newReference.search(request(live, { mode, slop: 2 })),
    ]);
    assert.deepEqual(ranks(actual), ranks(expected));
    release();
    const [old, oldExpected] = await Promise.all([readOld, oldReference.search(options)]);
    assert.deepEqual(ranks(old), ranks(oldExpected));
  }
  const run = written.manifest.segments[0].manifest;
  const generation = run.generation;
  const loaded = bytes.heads.get(generation);
  assert(loaded > 0);
  const same = await current.reopen(written.reference);
  t.after(() => same.clear());
  await same.search(request(live));
  assert.equal(bytes.heads.get(generation), loaded);
  assert.equal(same.cacheUsage().limit, 1024 * 1024);
  assert.deepEqual(same.cacheUsage(), current.cacheUsage());
  same.clear();
  await current.search(request(live));
  assert(bytes.heads.get(generation) > loaded);
  const retained = current.cacheUsage(), controller = new AbortController(), reason = new Error('stop opening');
  const read = bytes.read;
  bytes.read = async function(generation, stream, offset, length) {
    const result = await read.call(this, generation, stream, offset, length);
    if (stream === 'index-manifest.json') controller.abort(reason);
    return result;
  };
  await assert.rejects(current.reopen(written.reference, { signal: controller.signal }), error => error === reason);
  bytes.read = read;
  assert.deepEqual(current.cacheUsage(), retained);
  const paged = await current.reopen(written.reference, { pageCacheBytes: 0 });
  t.after(() => paged.clear());
  assert.deepEqual(paged.cacheUsage(), { bytes: 0, limit: 0 });
  const [actual, expected] = await Promise.all([
    paged.search(request(live)), newReference.search(request(live)),
  ]);
  assert.deepEqual(ranks(actual), ranks(expected));
  assert.deepEqual(current.cacheUsage(), retained);
});
test('byte and ordinal limits, field positions and stale eligibility', async (t) => {
  const parent = await directory(t),
    bytes = store(),
    analyzer = createFullTextAnalyzer();
  const rows = Array.from({ length: 64 }, (_, i) => ({
    id: 'b' + i,
    fields: ['alpha beta', 'ภาษาไทย café'],
  }));
  const created = await FullTextIndex.create(
    input(rows),
    { ...options(parent), getId, getFields, analyzer },
    bytes,
  );
  let index = await open(t, created.reference, bytes),
    live = new Map(rows.map((r) => [r.id, r])),
    seq = 0;
  for (const [n, budget] of [
    [128, 1048576],
    [128, 1048576],
    [256, 1048576],
    [512, 1048576],
    [80, 1048576],
    [80, 1024],
  ]) {
    const changes = [];
    for (let j = 0; j < n; j++) {
      const i = ++seq;
      const id = 'k' + i + (i % 29 ? '' : '\ud800');
      const fields = [
        i % 2 ? 'alpha beta' : 'beta alpha alpha',
        'ภาษาไทย café ΣΣ 中華 ' + (i % 3 ? 'alpha beta ' : '') + 'token' + i,
      ];
      changes.push({ id, before: null, after: fields });
      live.set(id, { id, fields });
    }
    const result = await index.update(changes, options(parent, { runBytes: budget }), bytes);
    assert.equal(result.status, 'published');
    index = await index.reopen(result.reference, { pageCacheBytes: 0 });
    const full = await verify(t, parent, index, live, analyzer, bytes);
    for (const mode of ['near', 'or', 'and', 'phrase']) {
      const opts = request(live, {
        mode,
        text: 'alpha beta',
        slop: 3,
        weights: [0, 0],
        limit: 70,
        sourceBatch: 11,
        async fetchSources(ids) {
          return ids
            .filter((id) => !id.endsWith('2'))
            .map((id) => (id.endsWith('4') ? { id, fields: ['', ''] } : live.get(id)))
            .reverse();
        },
      });
      assert.deepEqual(ranks(await index.search(opts)), ranks(await full.search(opts)));
    }
  }
  await verify(t, parent, await compact(t, parent, index, bytes), live, analyzer, bytes);
});

test('obsolete rows adjust term frequencies until a merge or retirement drops them', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const base = { id: 'root', fields: ['alpha', 'beta'] };
  const created = await FullTextIndex.create(input([base]), { ...options(parent), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  const live = new Map([[base.id, base]]);
  const mutate = async (changes, opts) => {
    const result = await index.update(changes, options(parent, opts), bytes);
    assert.equal(result.status, 'published');
    assert.equal(result.manifest.format, 'fulltext-index-v6');
    for (const { id, after } of changes) {
      if (after) live.set(id, { id, fields: after });
      else live.delete(id);
    }
    index = await FullTextIndex.open(result.reference, bytes, { pageCacheBytes: 0 });
    await verify(t, parent, index, live, analyzer, bytes);
    return result;
  };
  const added = Array.from({ length: 4 }, (_, i) => ({
    id: 'run-' + i, before: null, after: ['alpha beta', 'alpha alpha beta'],
  }));
  await mutate(added);
  await mutate([{ id: added[0].id, before: added[0].after, after: null }]);
  const promoted = await mutate([
    { id: added[1].id, before: added[1].after, after: ['alpha beta', 'beta '.repeat(36)] },
  ]);
  assert(promoted.stats.compaction);
  const cached = await FullTextIndex.open(promoted.reference, bytes, { pageCacheBytes: 1048576 });
  const first = await cached.search(request(live)), second = await cached.search(request(live));
  assert(first.stats.readCalls > 0);
  assert.equal(second.stats.readCalls, 0);
  assert.deepEqual(ranks(first), ranks(second));
  assert(cached.cacheUsage().bytes <= 1048576);
  cached.clear();
  assert((await cached.search(request(live))).stats.readCalls >= first.stats.readCalls);
  await mutate([{ id: added[2].id, before: added[2].after, after: ['beta', 'alpha'] }]);
  await mutate([...live.values()].filter(row => row !== base)
    .map(({ id, fields }) => ({ id, before: fields, after: null })));
});

test('the memory a search reports includes every part of a term', async t => {
  const parent = await directory(t), bytes = store();
  const row = (_, i) => ({ id: 'row-' + String(i).padStart(4, '0'), fields: ['alpha', ''] });
  const rows = Array.from({ length: 600 }, row), first = rows.slice(0, 300);
  const built = await FullTextIndex.create(input(first), { ...options(parent), getId, getFields }, bytes);
  let index = await open(t, built.reference, bytes);
  const search = () => index.search(request(new Map(rows.map(value => [value.id, value])), { text: 'alpha', limit: 1000 }));
  const { stats: { activeBlockBytes: one } } = await search();
  const changes = rows.slice(300).map(({ id, fields }) => ({ id, before: null, after: fields }));
  index = await open(t, (await index.update(changes, options(parent), bytes)).reference, bytes);
  const { results, stats } = await search();
  assert.equal(results.length, 600);
  assert(one > 0 && stats.activeBlockBytes > 1.5 * one, one + ' then ' + stats.activeBlockBytes);
});

test('single-block run derives DF 256 and two-byte first ordinals with long keys', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const base = [{ id: 'base', fields: ['other', ''] }];
  const created = await FullTextIndex.create(input(base), { ...options(parent), getId, getFields, analyzer }, bytes);
  const index = await open(t, created.reference, bytes);
  const long = 'x'.repeat(253), short = 'y'.repeat(252);
  const rows = Array.from({ length: 256 }, (_, i) => ({
    id: 'row-' + i, fields: ['common', i === 255 ? long + ' ' + short : i >= 128 ? short : ''],
  }));
  const result = await index.update(rows.map(({ id, fields }) => ({ id, before: null, after: fields })),
    options(parent, { runBytes: 1048576 }), bytes);
  const segment = result.manifest.segments[0].manifest;
  assert.equal(segment.documents, 256);
  const snapshot = await open(t, result.reference, bytes);
  const all = [...base, ...rows], live = new Map(all.map(row => [row.id, row]));
  const rebuilt = await reference(t, parent, all, analyzer);
  for (const text of ['common', long, short, long + ' ' + short]) {
    const query = request(live, { text, mode: 'phrase', limit: 300 });
    const actual = await snapshot.search(query);
    assert.deepEqual(ranks(actual), ranks(await rebuilt.search(query)));
    assert.equal(actual.results.length, text === 'common' ? 256 : text === short ? 128 : 1);
  }
});

test('snapshot roots decode independently of prior generations', () => {
  const json = Buffer.from(JSON.stringify({ format: 'fulltext-index-v6', generation: 'ก😀', totalTokens: 987654,
    ordinals: 2048, catalog: { generation: 'other', id: 7, bytes: 123, height: 0 } }));
  const wire = encodeRoot(json);
  const padded = Buffer.concat([Buffer.from([13]), wire, Buffer.from([99])]);
  const view = new Uint8Array(padded.buffer, padded.byteOffset + 1, wire.length);
  assert.deepEqual(decodeRoot(view), json);
  assert.deepEqual(Buffer.from(view), wire);
});

test('version columns restore exact sorted keys, flags and revision bits', () => {
  const ids = ['', 'กข', 'ก', '😀', 'a'.repeat(8193), '\ud800', '\u0000', '"', '😀1', 'a', 'a1', 'ก9'];
  const rows = ids.map((id, i) => {
    const key = Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(id))]);
    const value = Buffer.alloc(9);
    value[0] = i % 4;
    value.writeDoubleLE(i % 3 === 0 ? 0 : Number.MAX_SAFE_INTEGER - i, 1);
    return { key, value };
  }).sort((a, b) => Buffer.compare(a.key, b.key));
  let at = 4 * (rows.length + 1);
  const raw = Buffer.alloc(at + rows.reduce((n, row) => n + 10 + row.key.length, 0));
  for (let i = 0; i < rows.length; i++) {
    raw.writeUInt32LE(at, 4 * i);
    raw[at++] = 9;
    at += rows[i].key.copy(raw, at);
    at += rows[i].value.copy(raw, at);
  }
  raw.writeUInt32LE(at, 4 * rows.length);
  const starts = Array.from({ length: rows.length + 1 }, (_, i) => raw.readUInt32LE(4 * i));
  const bytes = encodeVersions(raw, starts, 0, rows.length);
  const padded = Buffer.concat([Buffer.from([1]), bytes, Buffer.from([2])]);
  const view = new Uint8Array(padded.buffer, padded.byteOffset + 1, bytes.length);
  assert.deepEqual(decodeVersions(view), raw);
  assert.deepEqual(Buffer.from(view), bytes);
  const bad = inflateRawSync(bytes);
  bad.writeUInt32LE(0xffffffff, 4);
  assert.throws(() => decodeVersions(deflateRawSync(bad)), /key length/);
});

test('carried postings cross the single-block boundary with repeated terms and obsolete rows', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const base = [{ id: 'base', fields: ['other', ''] }];
  const created = await FullTextIndex.create(input(base), { ...options(parent), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  const live = new Map(base.map(row => [row.id, row]));
  for (let round = 0; round < 3; round++) {
    const changes = [];
    for (let i = 0; i < 180; i++) {
      const id = String(160 * round + i), before = live.get(id)?.fields ?? null;
      const fields = ['one one two ' + round, 'ภาษาไทย one two two ' + i];
      changes.push({ id, before, after: fields });
      live.set(id, { id, fields });
    }
    const result = await index.update(changes, options(parent, { runBytes: 1048576 }), bytes);
    index = await open(t, result.reference, bytes);
  }
  const segment = index.manifest.segments[0].manifest;
  assert(segment.documents > 256);
  const rebuilt = await reference(t, parent, [...live.values()], analyzer);
  for (const text of ['one one two', 'one two two', 'ภาษาไทย', 'two 0', 'two 1', 'two 2']) {
    const query = request(live, { text, mode: 'phrase', limit: 600 });
    assert.deepEqual(ranks(await index.search(query)), ranks(await rebuilt.search(query)));
  }
});

test('a snapshot reopened from another successor has only its own deletions', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const rows = Array.from({ length: 600 }, (_, i) => ({ id: 'row-' + i, fields: ['alpha ' + i, 'beta'] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  const all = new Map(rows.map(row => [row.id, row]));
  const change = async (index, live, ids) => {
    // Both successors are written, although only one can win.
    bytes.head = index.reference;
    const result = await index.update(ids.map(id => ({ id, before: live.get(id).fields, after: null })), options(parent), bytes);
    assert.equal(result.status, 'published');
    return { reference: result.reference, live: new Map([...live].filter(([id]) => !ids.includes(id))) };
  };
  const base = await open(t, created.reference, bytes);
  const left = await change(base, all, ['row-1', 'row-2']), right = await change(base, all, ['row-3', 'row-4', 'row-5']);
  // Both also continue, which merges their runs.
  const lefts = [left, await change(await open(t, left.reference, bytes), left.live, ['row-7'])];
  const rights = [right, await change(await open(t, right.reference, bytes), right.live, ['row-1'])];
  for (const [from, to] of [[lefts, rights], [rights, lefts]]) for (const { reference } of from) for (const target of to) {
    const index = await (await open(t, reference, bytes)).reopen(target.reference);
    await verify(t, parent, index, target.live, analyzer, bytes);
  }
  // A compaction step of one successor does not fit the other, although both have the same base.
  const sides = await Promise.all([lefts[1], rights[1]].map(async side => ({ ...side, index: await open(t, side.reference, bytes) })));
  let refused = 0;
  for (let round = 0; round < 40; round++) {
    const steps = [];
    for (const side of sides) steps.push(await side.index.compact(options(parent), bytes));
    if (!steps.some(Boolean)) break;
    for (const [i, side] of sides.entries()) {
      bytes.head = side.index.reference;
      const other = steps[1 - i];
      if (other && !other.next) {
        const result = await side.index.publishCompaction(other, options(parent), bytes);
        assert.equal(result.status, 'superseded'); assert.equal(bytes.head, side.index.reference); refused++;
      }
      if (!steps[i]) continue;
      const result = await side.index.publishCompaction(steps[i], options(parent), bytes);
      assert.equal(result.status, 'published');
      side.index = await side.index.reopen(result.reference);
    }
  }
  assert(refused > 1);
  for (const { index, live } of sides) await verify(t, parent, index, live, analyzer, bytes);
});

test('reopening an index that was created again uses its own analyzer', async t => {
  const parent = await directory(t), bytes = store(), rows = new Map([['a', { id: 'a', fields: ['alpha-beta', 'gamma'] }]]);
  const create = async kind => {
    const analyzer = createFullTextAnalyzer(kind);
    bytes.head = null;
    return (await FullTextIndex.create(input(rows.values()), { ...options(parent), getId, getFields, analyzer }, bytes)).reference;
  };
  const words = await create('intl-word'), other = await create('character-bigram');
  for (const [from, to] of [[words, other], [other, words]]) {
    const expected = await open(t, to, bytes), index = await (await open(t, from, bytes)).reopen(to);
    for (const text of ['alpha', 'alpha-beta', 'pha', 'gamma'])
      assert.deepEqual(ranks(await index.search(request(rows, { text }))), ranks(await expected.search(request(rows, { text }))));
  }
});

test('a table read before the cache was cleared is not kept in it', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const rows = Array.from({ length: 3000 }, (_, i) => ({ id: 'row-' + i, fields: ['alpha '.repeat(1 + i % 5), 'beta' + i % 700 + ' gamma'] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  const { model } = created.manifest.base.slices[0].slice, cache = new PageCache(1 << 20), stats = newStats();
  const shared = new SharedModel(bytes, cache, model);
  const pending = shared.band(0, stats);
  cache.clear();
  const table = await pending;
  assert.equal(cache.retained, 0);
  assert.deepEqual(await shared.band(0, stats), table);
  assert(cache.retained > 0);
});

test('an invalid merge width fails before an update writes anything', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const created = await FullTextIndex.create(input([{ id: 'a', fields: ['alpha', ''] }]), { ...options(parent), getId, getFields, analyzer }, bytes);
  const index = await open(t, created.reference, bytes), { writes } = bytes;
  const changes = Array.from({ length: 40 }, (_, i) => ({ id: 'b' + i, before: null, after: ['alpha beta ' + i, ''] }));
  for (const mergeFanIn of [1, 0, 2.5, NaN])
    await assert.rejects(index.update(changes, options(parent, { mergeFanIn, runBytes: 64 }), bytes), RangeError);
  assert.equal(bytes.writes, writes); assert.equal(bytes.head, created.reference);
  assert.equal((await index.update(changes, options(parent, { mergeFanIn: 2, runBytes: 64 }), bytes)).status, 'published');
});

test('a long list is stored in short pages by updates and merges', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer(), live = new Map([['base', { id: 'base', fields: ['other', ''] }]]);
  const created = await FullTextIndex.create(input([...live.values()]), { ...options(parent), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  let merges = 0;
  for (let round = 0; round < 4; round++) {
    const changes = [];
    for (let i = 0; i < 3000; i++) {
      const id = 'row-' + live.size, varied = Math.imul(live.size, 0x9e3779b1) >>> 0;
      const words = Array.from({ length: 24 }, (_, at) => varied >>> at & 1 ? 'common' : 'word' + (varied >>> at & 15));
      changes.push({ id, before: null, after: [words.join(' '), 'common ' + words[varied % 24]] });
      live.set(id, { id, fields: changes.at(-1).after });
    }
    const result = await index.update(changes, options(parent, { runBytes: 1 << 24 }), bytes);
    merges += Number(result.stats.compaction !== undefined);
    // Without room for pages every one is read when it is used.
    index = await FullTextIndex.open(result.reference, bytes, { pageCacheBytes: 1 });
    const read = bytes.read; let longest = 0;
    bytes.read = function (generation, stream, offset, length) { longest = Math.max(longest, length); return read.call(this, generation, stream, offset, length); };
    await index.search(request(live, { text: 'common' }));
    bytes.read = read;
    assert(longest > 0 && longest < 4096, 'read ' + longest);
  }
  assert(merges > 0);
  await verify(t, parent, index, live, analyzer, bytes);
});

test('a reopened snapshot does not keep the earlier ones in memory', async t => {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc'), parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const rows = Array.from({ length: 40 }, (_, i) => ({ id: String(i).padStart(2, '0'), fields: ['alpha ' + i, ''] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  const live = new Map(rows.map(row => [row.id, row])), earlier = [];
  let index = await FullTextIndex.open(created.reference, bytes);
  for (const { id, fields } of rows.slice(0, 8)) {
    const after = ['beta ' + id, ''], result = await index.update([{ id, before: fields, after }], options(parent), bytes);
    live.set(id, { id, fields: after }); earlier.push(new WeakRef(index.reader));
    index = await index.reopen(result.reference);
  }
  for (let i = 0; i < 20 && earlier.some(ref => ref.deref()); i++) { await turn(); collect(); }
  assert.equal(earlier.filter(ref => ref.deref()).length, 0);
  const found = await index.search(request(live, { text: 'beta', limit: 20 }));
  assert.deepEqual(found.results.map(({ object }) => object.id).sort(), rows.slice(0, 8).map(({ id }) => id));
});

test('the streams of two snapshots tell what an unreported publication retired', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer(), live = new Map();
  const names = refs => refs.map(({ generation, stream, id }) => generation + '/' + (stream ?? catalogStream(id))).sort();
  for (let i = 0; i < 1500; i++) live.set('row-' + i, { id: 'row-' + i, fields: ['alpha beta', 'gamma rare' + i] });
  const created = await FullTextIndex.create(input(live.values()), { ...options(parent, { sliceBytes: 4096 }), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes), retired = 0;
  const publish = async run => {
    const result = await run(), next = await open(t, bytes.head, bytes), used = new Set(names(await next.streams()));
    assert.equal(result.status, 'published');
    const unused = names(await index.streams()).filter(name => !used.has(name));
    assert.deepEqual(unused, names([...result.retiredStreams, ...result.retiredCatalog, { ...index.reference, stream: 'index-manifest.json' }]));
    for (const name of unused) bytes.files.delete(name);
    for (const name of used) assert(bytes.files.has(name));
    retired += unused.length; index = next;
  };
  for (let round = 0; round < 6; round++) {
    const changes = Array.from({ length: 90 }, (_, i) => {
      const id = 'row-' + (round * 60 + i * 7), after = i % 5 ? ['alpha changed' + round, 'beta rare' + i] : null;
      return { id, before: live.get(id)?.fields ?? null, after };
    });
    await publish(() => index.update(changes, options(parent), bytes));
    for (const { id, after } of changes) if (after) live.set(id, { id, fields: after }); else live.delete(id);
    for (let step; round % 2 && (step = await index.compact(options(parent), bytes));)
      await publish(() => index.publishCompaction(step, options(parent), bytes));
  }
  assert(retired > 100);
  assert.deepEqual(names(await index.streams()), [...bytes.files.keys()].sort());
  await verify(t, parent, index, live, analyzer, bytes);
});

test('opening an index stops after the read during which it was cancelled', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: 'row-' + i, fields: ['alpha', 'beta'] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  for (const size of [60, 20, 5]) {
    const changes = rows.slice(0, size).map(({ id }) => ({ id: size + id, before: null, after: ['alpha', 'gamma'] }));
    index = await index.reopen((await index.update(changes, options(parent), bytes)).reference);
  }
  assert.equal(index.manifest.segments.length, 3);
  const controller = new AbortController(), reason = new Error('stop opening'), { read } = bytes;
  let after = 0;
  bytes.read = async function(generation, stream, offset, length) {
    if (controller.signal.aborted) after++;
    if (stream === 'postings.heads') controller.abort(reason);
    return read.call(this, generation, stream, offset, length);
  };
  await assert.rejects(FullTextIndex.open(index.reference, bytes, { signal: controller.signal }), error => error === reason);
  assert.equal(after, 0);
  bytes.read = read;
  // The lengths in memory, if there are any, have a fixed charge besides their files.
  const opened = await open(t, index.reference, bytes); opened.clear();
  assert.equal(opened.cacheUsage().bytes, 256 + index.manifest.base.extents.reduce((sum, { stored }) => sum + stored.lengths.file.bytes, 0));
  const none = store(), empty = await FullTextIndex.create(input([]), { ...options(parent), getId, getFields, analyzer }, none);
  const { reader } = await open(t, empty.reference, none);
  assert.deepEqual([reader.retained, reader.cache.maxBytes], [0, 1024 * 1024]);
});

test('an update fails before it writes anything when no ordinals are left', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const created = await FullTextIndex.create(input([{ id: 'a', fields: ['alpha', ''] }]), { ...options(parent), getId, getFields, analyzer }, bytes);
  const index = await open(t, created.reference, bytes), { writes } = bytes;
  index.manifest.ordinals = 0xffffffff - 1;
  const insert = id => ({ id, before: null, after: ['beta', ''] });
  await assert.rejects(index.update([insert('b'), insert('c')], options(parent), bytes), /No ordinals are left/);
  assert.equal(bytes.writes, writes);
});

test('a slice keeps correcting the count of a list after its own rows of it are gone', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer(), live = new Map();
  for (let i = 0; i < 2500; i++) live.set('row-' + i, { id: 'row-' + i, fields: ['middle '.repeat(1 + i % 7), 'before' + i + ' zeta' + i % 9] });
  const created = await FullTextIndex.create(input(live.values()), { ...options(parent, { sliceBytes: 4096 }), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  const { slices } = index.manifest.base, next = slices.findIndex(({ first, ordinal }) => first === 'middle' && ordinal !== undefined);
  assert(next > 0 && slices[next - 1].first < 'middle');
  const find = index.reader.finder(bytes), first = [];
  for (const id of live.keys()) if (await find(versionKey(id)) < slices[next].ordinal) first.push(id);
  assert(first.length > 100 && first.length < 2400);
  const change = async changes => {
    index = await index.reopen((await index.update(changes, options(parent), bytes)).reference);
    for (const { id, after } of changes) if (after) live.set(id, { id, fields: after }); else live.delete(id);
  };
  const check = async () => {
    const full = await reference(t, parent, [...live.values()], analyzer);
    for (const text of ['middle', 'middle zeta1'])
      assert.deepEqual(ranks(await index.search(request(live, { text }))), ranks(await full.search(request(live, { text }))));
  };
  await change(first.map(id => ({ id, before: live.get(id).fields, after: null })));
  index = await compact(t, parent, index, bytes, async latest => { index = latest; await check(); });
  assert(index.manifest.base.slices.some(({ adjust }) => adjust?.some(([term]) => term === 'middle')));
  assert.equal(index.manifest.segments.length, 0);
  // The slice before the rest of the list changes again, but not the list.
  await change(Array.from({ length: 300 }, (_, i) => ({ id: 'new-' + i, before: null, after: ['', 'before' + i] })));
  index = await compact(t, parent, index, bytes, async latest => { index = latest; await check(); });
  await verify(t, parent, index, live, analyzer, bytes);
});

test('a slice which continues a list drops the obsolete rows of its other terms', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer(), live = new Map();
  for (let i = 0; i < 2500; i++) live.set('row-' + i, { id: 'row-' + i, fields: ['middle '.repeat(1 + i % 7), i % 50 ? '' : 'zeta'] });
  for (let i = 0; i < 40; i++) live.set('other-' + i, { id: 'other-' + i, fields: ['', 'zeta'] });
  const created = await FullTextIndex.create(input(live.values()), { ...options(parent, { sliceBytes: 4096 }), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes), unguarded = 0;
  const last = index.manifest.base.slices.at(-1), { read } = bytes, { cache } = index.reader;
  assert.equal(last.first, 'middle'); assert(last.ordinal > 0);
  const changes = Array.from({ length: 30 }, (_, i) => ({ id: 'other-' + i, before: ['', 'zeta'], after: null }));
  // Pages of identities stay in memory while a row is found in them.
  bytes.read = function(generation, stream, ...range) {
    if (generation === created.reference.generation && stream !== 'index-manifest.json' && !cache.running.size) unguarded++;
    return read.call(this, generation, stream, ...range);
  };
  const updated = await index.update(changes, options(parent), bytes);
  bytes.read = read;
  assert.equal(unguarded, 0);
  for (const { id } of changes) live.delete(id);
  assert.equal(updated.manifest.pending.at(-1), 30);
  index = await compact(t, parent, await index.reopen(updated.reference), bytes);
  // Also the counts of rows which other parts of the split list have lost.
  assert.equal(index.manifest.segments.length, 0);
  assert.equal((await index.reader.slices.at(-1).metadata.term('zeta', newStats())).df, 60);
  await verify(t, parent, index, live, analyzer, bytes);
});

test('a cancelled search looks a term up in no further slices or runs', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer(), reason = new Error('stop lookups');
  const rows = Array.from({ length: 2500 }, (_, i) => ({ id: 'row-' + i, fields: ['middle '.repeat(1 + i % 7), ''] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent, { sliceBytes: 4096 }), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  for (const size of [40, 10]) {
    const changes = Array.from({ length: size }, (_, i) => ({ id: size + '-' + i, before: null, after: ['middle', ''] }));
    index = await index.reopen((await index.update(changes, options(parent), bytes)).reference);
  }
  const { slices, runs } = index.reader, parts = [...slices, ...runs];
  assert(slices.length > 2); assert.equal(runs.length, 2);
  let controller, calls, last;
  for (const { metadata } of parts) {
    const { term } = metadata;
    metadata.term = function(...args) { if (++calls === last) controller.abort(reason); return term.apply(this, args); };
  }
  for (last = 1; last <= parts.length; last++) {
    controller = new AbortController(); calls = 0;
    await assert.rejects(index.search(request(new Map(), { text: 'middle', signal: controller.signal })), error => error === reason);
    assert.equal(calls, last);
  }
});

test('a search cancelled while it reads the lengths of a list in a run looks no other up', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer(), reason = new Error('stop');
  const created = await FullTextIndex.create(input([]), { ...options(parent), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  const added = Array.from({ length: 4096 }, (_, i) => ({ id: 'row-' + i, before: null, after: [i % 40 ? 'alpha' : 'rare', ''] }));
  index = await index.reopen((await index.update(added, options(parent), bytes)).reference);
  // The base has the documents, but its slices do not have the list yet.
  while (!index.manifest.base.extents.length)
    index = await index.reopen((await index.publishCompaction(await index.compact(options(parent), bytes), options(parent), bytes)).reference);
  assert.equal(index.manifest.segments.length, 1);
  const uncached = await FullTextIndex.open(index.reference, bytes, { pageCacheBytes: 0 }), { read } = bytes;
  const controller = new AbortController();
  let reads = 0;
  bytes.read = function (generation, stream, ...range) {
    if (stream === 'document-lengths.packed') { reads++; controller.abort(reason); }
    return read.call(this, generation, stream, ...range);
  };
  await assert.rejects(uncached.search(request(new Map(), { text: 'rare', signal: controller.signal })), error => error === reason);
  bytes.read = read;
  // The first of 103 lookups reads the header, a slot and a page.
  assert.equal(reads, 3);
});

test('a search without results reports cancellation during any of its reads', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer(), reason = new Error('stop searching');
  const rows = Array.from({ length: 3000 }, (_, i) => ({ id: 'row-' + i, fields: ['common word' + i % 7, 'text' + i] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  const { read } = bytes, asked = { ...request(new Map()), mode: 'and' };
  for (const text of ['missing common', 'common missing']) for (let last = 1, more = true; more; last++) {
    const index = await FullTextIndex.open(created.reference, bytes), controller = new AbortController();
    let count = 0;
    bytes.read = async function(...range) {
      const result = await read.apply(this, range);
      if (++count === last) controller.abort(reason);
      return result;
    };
    const search = index.search({ ...asked, text, signal: controller.signal });
    if (await search.then(({ results }) => { assert.deepEqual(results, []); return true; }, error => { assert.equal(error, reason); return false; })) {
      assert(count < last && last > 1); more = false;
    }
    bytes.read = read;
  }
});

test('position statistics include the pass before a fallback', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer();
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: 'row-' + i, fields: ['alpha beta ' + 'alpha '.repeat(i % 4), 'beta alpha'] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields, analyzer }, bytes);
  const index = await open(t, created.reference, bytes), asked = { mode: 'phrase', limit: 5 };
  const single = await index.search(request(new Map(rows.map(row => [row.id, row])), asked));
  const both = await index.search(request(new Map(), asked));
  assert.equal(single.stats.shortlistFallbacks, 0); assert.equal(both.stats.shortlistFallbacks, 1);
  assert(single.stats.hybridPositionBlocks > 0);
  assert.equal(both.stats.hybridPositionBlocks, 2 * single.stats.hybridPositionBlocks);
});

test('length pages stay within their limit when wider ones replace narrow ones', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'length-pages-'));
  const lengths = new LengthPages([], undefined, directory, () => {}, 16384), value = (page, row) => page < 4 ? row % 200 : 70000 + row;
  t.after(() => { lengths.close(); return rm(directory, { recursive: true }); });
  for (let page = 0; page < 6; page++) {
    lengths.keep(page, 4096, row => value(page, row));
    assert(lengths.bytes <= 16384);
  }
  for (let page = 0; page < 6; page++) for (const row of [0, 77, 4095]) assert.equal(lengths.get(4096 * page + row), value(page, row));
});

test('length pages stop after the read during which they were cancelled', async () => {
  const reason = new Error('stop');
  for (const last of [1, 2]) {
    let reads = 0;
    const store = { async read(_, stream, offset, length) { reads++; return Buffer.alloc(length); } };
    const lengths = new LengthPages([], store, tmpdir(), () => { if (reads === last) throw reason; });
    await assert.rejects(lengths.readPages({ generation: 'g', stored: { documents: 512 } }, 0, 1, () => assert.fail()), error => error === reason);
    assert.equal(reads, last);
  }
});

test('a search without a page cache does not read the trailer of a run again', async t => {
  const parent = await directory(t), bytes = store();
  const created = await FullTextIndex.create(input([{ id: 'root', fields: ['alpha', 'beta'] }]), { ...options(parent), getId, getFields }, bytes);
  const rows = Array.from({ length: 1500 }, (_, i) => ({ id: 'row-' + i, fields: ['alpha', 'beta'] }));
  const written = await (await open(t, created.reference, bytes)).update(rows.map(({ id, fields }) => ({ id, before: null, after: fields })), options(parent), bytes);
  const index = await FullTextIndex.open(written.reference, bytes, { pageCacheBytes: 0 });
  const { generation, delta } = written.manifest.segments[0].manifest, { read } = bytes;
  let runs = 0;
  bytes.read = function(from, stream, offset, length) {
    if (from === generation && stream === 'postings.heads') { runs++; assert(offset + length <= delta.bytes - delta.trailer); }
    return read.call(this, from, stream, offset, length);
  };
  const { results } = await index.search(request(new Map(rows.map(row => [row.id, row]))));
  assert.equal(results.length, 13); assert(runs > 6);
  // Nor does an index keep the pages which list its streams.
  bytes.reads = 0; await index.streams();
  const { reads } = bytes; assert(reads > 0);
  await index.streams(); assert.equal(bytes.reads, 2 * reads);
});

test('a base build closes every output and preserves a write error when closing fails', async t => {
  const parent = await directory(t), { openSync, closeSync, writeSync } = fs;
  const writeError = new Error('write failed'), closeError = new Error('close failed');
  for (const failWrite of [false, true]) {
    const outputs = new Set();
    let failedClose = false;
    try {
      fs.openSync = (path, flags, ...args) => {
        const fd = openSync(path, flags, ...args);
        if (flags === 'w' && typeof path === 'string' && basename(dirname(path)) === 'whole') outputs.add(fd);
        return fd;
      };
      fs.writeSync = (fd, ...args) => {
        if (failWrite && outputs.size >= 2 && outputs.has(fd)) throw writeError;
        return writeSync(fd, ...args);
      };
      fs.closeSync = fd => {
        closeSync(fd);
        if (outputs.delete(fd) && !failedClose) { failedClose = true; throw closeError; }
      };
      syncBuiltinESMExports();
      const rows = input([{ id: 'root', fields: ['alpha', 'beta'] }]);
      await assert.rejects(FullTextIndex.create(rows, { ...options(parent), getId, getFields }, store()),
        error => error === (failWrite ? writeError : closeError));
      assert.ok(failedClose);
      assert.equal(outputs.size, 0);
    } finally {
      Object.assign(fs, { openSync, closeSync, writeSync });
      syncBuiltinESMExports();
      for (const fd of outputs) closeSync(fd);
    }
  }
});

test('an update reports its own failure when its scratch files cannot be removed either', async t => {
  const parent = await directory(t), bytes = store(), { rm: remove } = promises, stuck = new Error('scratch is busy');
  const created = await FullTextIndex.create(input([{ id: 'root', fields: ['alpha', 'beta'] }]), { ...options(parent), getId, getFields }, bytes);
  const index = await open(t, created.reference, bytes), change = { id: 'row', before: null, after: ['alpha', 'beta'] };
  const update = () => index.update([change, { ...change, id: 'other' }], options(parent, { runBytes: 1 }), bytes);
  const replace = rm => { promises.rm = rm; syncBuiltinESMExports(); };
  try {
    replace(async () => { throw stuck; });
    await assert.rejects(update(), error => error === stuck);
    bytes.failure = new Error('store is full'); bytes.fail = (_, stream) => stream === 'postings.heads';
    await assert.rejects(update(), error => error === bytes.failure);
  } finally { replace(remove); }
});

test('an index can be created from regular IDs in any order', async t => {
  const parent = await directory(t), count = 10000;
  // Numbers of different widths are not in byte order either.
  for (const number of [i => count - i, i => i]) {
    const bytes = store();
    const rows = Array.from({ length: count }, (_, i) => ({ id: 'x' + number(i), fields: ['alpha', i % 100 ? 'beta' : 'gamma'] }));
    const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields }, bytes);
    assert.equal(created.status, 'published');
    const { results } = await (await open(t, created.reference, bytes)).search(request(new Map(rows.map(row => [row.id, row])), { text: 'gamma', limit: 200 }));
    assert.deepEqual(results.map(({ object }) => object.id), rows.filter((_, i) => i % 100 === 0).map(({ id }) => id).sort());
  }
});

test('a search cancelled in the first part of a list does not open the next one', async t => {
  const parent = await directory(t), bytes = store(), { read } = bytes, reason = new Error('stop');
  const rows = Array.from({ length: 3000 }, (_, i) => ({ id: 'row-' + i, fields: ['alpha', 'beta'.repeat(1 + i % 3)] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields }, bytes);
  let index = await open(t, created.reference, bytes);
  const added = Array.from({ length: 4096 }, (_, i) => ({ id: 'added-' + i, before: null, after: [i % 40 ? 'other' : 'alpha', ''] }));
  index = await index.reopen((await index.update(added, options(parent), bytes)).reference);
  // The base gets the documents of the run before its lists.
  while (index.manifest.next?.slice === undefined)
    index = await index.reopen((await index.publishCompaction(await index.compact(options(parent), bytes), options(parent), bytes)).reference);
  const uncached = await FullTextIndex.open(index.reference, bytes, { pageCacheBytes: 0 });
  const controller = new AbortController(), used = [];
  bytes.read = async function (generation, stream, ...range) {
    used.push(stream);
    const found = await read.call(this, generation, stream, ...range);
    if (stream.startsWith('slice-') && stream.endsWith('heads')) controller.abort(reason);
    return found;
  };
  await assert.rejects(uncached.search(request(new Map(), { text: 'alpha', signal: controller.signal })), error => error === reason);
  bytes.read = read;
  // The part in the run needs the lengths of its documents.
  assert.equal(used.includes('document-lengths.packed'), false, used.join());
});

test('an upload cancelled while it opens or reads a file writes nothing more', async t => {
  const parent = await directory(t), bytes = store(), reason = new Error('stop');
  await writeFile(join(parent, 'some'), 'alpha'); await writeFile(join(parent, 'empty'), '');
  // The file is open at the second check, and read at the third.
  for (const [name, size, stop] of [['some', 5, 3], ['empty', 0, 2]]) {
    let checks = 0;
    await assert.rejects(upload(parent, [name], { [name]: { bytes: size } }, 'g', bytes, () => { if (++checks === stop) throw reason; }), error => error === reason);
    assert.equal(bytes.writes, 0, name);
  }
});

test('a compaction step stops after the read of identities during which it was cancelled', async t => {
  const parent = await directory(t), bytes = store(), { read } = bytes;
  const rows = Array.from({ length: 3000 }, (_, i) => ({ id: hash(String(i)), fields: ['alpha', 'beta'] }));
  const created = await FullTextIndex.create(input(rows), { ...options(parent), getId, getFields }, bytes);
  let index = await open(t, created.reference, bytes);
  const written = await index.update(rows.slice(0, 1000).map(({ id, fields }) => ({ id, before: fields, after: ['alpha', 'gamma'] })), options(parent), bytes);
  index = await index.reopen(written.reference);
  index = await index.reopen((await index.publishCompaction(await index.compact(options(parent), bytes), options(parent), bytes)).reference);
  assert.equal(index.manifest.next.slice, undefined);
  for (const name of ['document-identities.offsets', 'document-identities.pages']) {
    const controller = new AbortController(), reason = new Error('stop');
    let after = 0;
    bytes.read = function(generation, stream, offset, length) {
      if (controller.signal.aborted) after++;
      if (stream === name) controller.abort(reason);
      return read.call(this, generation, stream, offset, length);
    };
    await assert.rejects(index.compact({ ...options(parent), signal: controller.signal }, bytes), error => error === reason);
    assert.equal(after, 0, name);
  }
});

test('creation and compaction cancelled during a write or a removal of files start no further write', async t => {
  const parent = await directory(t), { rm: remove } = promises, reason = new Error('stop');
  const rows = Array.from({ length: 3000 }, (_, i) => ({ id: 'row-' + i, fields: ['alpha', 'beta' + i % 90] }));
  // Stop at each write or removal in turn, until the call runs to its end.
  const stopAtEach = async (bytes, run) => {
    const { write } = bytes;
    for (let stop = 1; ; stop++) {
      const controller = new AbortController();
      let events = 0, after = 0, result;
      bytes.write = async function(...range) {
        if (controller.signal.aborted) after++;
        await write.apply(this, range);
        if (++events === stop) controller.abort(reason);
      };
      promises.rm = async (...options) => {
        await remove(...options);
        if (++events === stop) controller.abort(reason);
      };
      syncBuiltinESMExports();
      try { result = await run({ ...options(parent), signal: controller.signal }); } catch (error) { assert.equal(error, reason); }
      finally { bytes.write = write; promises.rm = remove; syncBuiltinESMExports(); }
      assert.equal(after, 0, 'writes after event ' + stop);
      if (events < stop) return { result, stop };
    }
  };
  const bytes = store(), create = options => FullTextIndex.create(input(rows), { ...options, getId, getFields }, bytes);
  assert((await stopAtEach(bytes, async options => { bytes.head = null; return create(options); })).stop > 5);
  bytes.head = null;
  let index = await open(t, (await create(options(parent))).reference, bytes);
  const changes = rows.slice(0, 2500).map(({ id, fields }, i) => ({ id, before: fields, after: i % 9 ? ['alpha', 'gamma'] : null }));
  index = await index.reopen((await index.update(changes, options(parent), bytes)).reference);
  const steps = new Set();
  while (index.compactionDue) {
    steps.add(index.manifest.next.slice === undefined ? 'documents' : 'slice');
    const { result, stop } = await stopAtEach(bytes, options => index.compact(options, bytes));
    assert(stop > 2);
    index = await index.reopen((await index.publishCompaction(result, options(parent), bytes)).reference);
  }
  assert.equal(steps.size, 2);
});

test('a slice which only corrects the count of a list still continues it', async t => {
  const parent = await directory(t), bytes = store(), analyzer = createFullTextAnalyzer(), live = new Map();
  for (let i = 0; i < 2500; i++) live.set('row-' + i, { id: 'row-' + i, fields: i % 50 ? ['middle '.repeat(1 + i % 7), ''] : ['first', ''] });
  const created = await FullTextIndex.create(input(live.values()), { ...options(parent, { sliceBytes: 1024 }), getId, getFields, analyzer }, bytes);
  let index = await open(t, created.reference, bytes);
  const { slices } = index.manifest.base, last = slices.at(-1), find = index.reader.finder(bytes), rows = [];
  assert.equal(last.first, 'middle'); assert(last.ordinal > 0);
  for (const { id, fields } of live.values()) if (fields[0] !== 'first') rows.push([await find(versionKey(id)), id]);
  rows.sort(([a], [b]) => b - a);
  const remove = async ids => {
    const changes = ids.map(id => ({ id, before: live.get(id).fields, after: null }));
    index = await index.reopen((await index.update(changes, options(parent), bytes)).reference);
    for (const id of ids) live.delete(id);
    index = await compact(t, parent, index, bytes);
    const { results } = await index.search(request(live, { text: 'middle', limit: 2500 }));
    assert.equal(results.length, [...live.values()].filter(({ fields }) => fields[0] !== 'first').length);
    await verify(t, parent, index, live, analyzer, bytes);
  };
  const tail = rows.filter(([ordinal]) => ordinal >= last.ordinal).map(([, id]) => id);
  await remove([...tail, rows.at(-1)[1]]);
  const { rows: left, adjust } = index.manifest.base.slices.at(-1);
  assert.equal(left, 0); assert.deepEqual(adjust, [['middle', -1]]);
  // The slice is due again only for its revision.
  await remove(['row-0']);
  assert.equal(index.manifest.base.slices.at(-1).ordinal, last.ordinal);
});
