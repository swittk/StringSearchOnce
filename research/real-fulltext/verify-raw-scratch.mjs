import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIndex } from './index.mjs';
import { writePagedIndex, pagedFiles } from './convert-paged.mjs';
import { PagedTextReader } from './paged.mjs';
import { QueryInflater } from './query-inflater.mjs';
import { fileByteStore, PageCache } from './paged-storage.mjs';

const directory = mkdtempSync(join(tmpdir(), 'paged-raw-scratch-'));
const originalInto = QueryInflater.prototype.decodeInto, originalClose = QueryInflater.prototype.close;
const owners = new Map(), bufferOwners = new WeakMap(), closed = new Set();
let injection, checks = 0, store, owned, scratch, defaults;
QueryInflater.prototype.decodeInto = function (bytes, output, options) {
  let state = owners.get(this);
  if (!state) { state = { max: -1, buffer: undefined, allocations: 0 }; owners.set(this, state); }
  assert.equal(output.byteOffset, 0);
  if (output.byteLength <= state.max) assert.strictEqual(output.buffer, state.buffer, 'Reuse one query buffer below its high-water mark');
  else {
    assert.notStrictEqual(output.buffer, state.buffer);
    state.max = output.byteLength; state.buffer = output.buffer; state.allocations++;
  }
  const owner = bufferOwners.get(output.buffer);
  assert(owner === undefined || owner === this, 'Concurrent queries must not share raw backing');
  bufferOwners.set(output.buffer, this);
  const action = injection; injection = undefined;
  if (action?.kind === 'truncated') bytes = bytes.subarray(0, bytes.byteLength - 1);
  if (action?.kind === 'trailing') bytes = Buffer.concat([bytes, Buffer.from([0])]);
  const pending = originalInto.call(this, bytes, output, options);
  if (action?.kind === 'abort') action.controller.abort(action.reason);
  return pending;
};
QueryInflater.prototype.close = function () {
  closed.add(this);
  return originalClose.call(this);
};
try {
  const rows = Array.from({ length: 48 }, (_, i) => ({
    id: 'row-' + i, title: i % 2 ? 'alpha beta' : 'alpha gamma',
    body: 'alpha '.repeat(1 + (i % 12) * 3) + 'beta gamma delta',
  }));
  const index = buildIndex(rows, { positions: true, chunkRows: 2 });
  const manifest = writePagedIndex(index, n => index.pages[n], directory);
  store = fileByteStore(directory, pagedFiles);
  owned = new PagedTextReader(manifest, store, { cache: new PageCache(0), reuseRawBuffer: false });
  scratch = new PagedTextReader(manifest, store, { cache: new PageCache(0), reuseRawBuffer: true });
  defaults = new PagedTextReader(manifest, store, { cache: new PageCache(0) });
  const options = { text: 'alpha beta', mode: 'or', limit: rows.length, weights: [1, 1], sourcePolicy: 'snapshot', algorithm: 'exhaustive' };
  const expected = await owned.search(options), found = await scratch.search(options);
  assert.deepEqual(found.results, expected.results); assert.equal(found.complete, expected.complete);
  assert.equal(found.stats.rawBytes, expected.stats.rawBytes);
  assert.equal(found.stats.maxRawBytes, expected.stats.maxRawBytes);
  assert.equal(found.stats.rawScratchPeakBytes, found.stats.maxRawBytes);
  assert(found.stats.rawScratchAllocations > 1, 'Fixture must exercise raw-buffer growth');
  assert.equal(expected.stats.rawScratchAllocations, 0); checks++;
  const defaultFound = await defaults.search(options);
  assert.deepEqual(defaultFound.results, found.results);
  assert.equal(defaultFound.complete, found.complete);
  assert.deepEqual(defaultFound.stats, found.stats);
  assert(defaultFound.stats.rawScratchAllocations > 0, 'The omitted option must exercise scratch reuse'); checks++;
  const other = { ...options, text: 'alpha gamma' }, expectedOther = await owned.search(other);
  const concurrent = await Promise.all([scratch.search(options), scratch.search(other)]);
  assert.deepEqual(concurrent[0].results, expected.results);
  assert.deepEqual(concurrent[1].results, expectedOther.results); checks++;
  const controller = new AbortController(), reason = new Error('abort during raw decode');
  injection = { kind: 'abort', controller, reason };
  await assert.rejects(scratch.search({ ...options, signal: controller.signal }), error => error === reason); checks++;
  for (const kind of ['truncated', 'trailing']) {
    injection = { kind };
    await assert.rejects(scratch.search(options), error => kind === 'trailing'
      ? error.code === 'ERR_PAGED_INFLATE_TRAILING'
      : String(error.code).startsWith('Z_') || String(error.code).startsWith('ERR_PAGED_INFLATE_'));
    assert.deepEqual((await scratch.search(options)).results, expected.results); checks++;
  }
  const sourceFailure = new Error('source callback failed');
  await assert.rejects(scratch.search({ ...options, sourcePolicy: 'current',
    fetchSources: async () => { throw sourceFailure; } }), error => error === sourceFailure); checks++;
  const empty = await scratch.search({ ...options, text: 'absent-term' });
  assert.equal(empty.stats.decodes, 0); assert.equal(empty.stats.rawScratchAllocations, 0); checks++;
  assert.deepEqual((await scratch.search(options)).results, expected.results);
  for (const owner of owners.keys()) assert(closed.has(owner), 'Every borrowed decoder closes on search exit');
  checks++;
  console.log(JSON.stringify({ checks, queryOwners: owners.size, defaultRawScratch: defaults.reuseRawBuffer, status: 'passed' }));
} finally {
  QueryInflater.prototype.decodeInto = originalInto; QueryInflater.prototype.close = originalClose;
  owned?.clear(); scratch?.clear(); defaults?.clear(); store?.close(); rmSync(directory, { recursive: true, force: true });
}
