import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spillPostingRuns, mergeRuns } from './spill.mjs';
import { buildPagedSpillIndex } from './paged-spill.mjs';
import { PagedBytes, PageCache, LexiconWriter, fileByteStore } from './paged-storage.mjs';

const directory = mkdtempSync(join(tmpdir(), 'spill-resource-test-'));
const rows = [];
for (let i = 0; i < 40; i++) rows.push({ id: String(i), title: 'alpha beta unique' + i, body: 'alpha delta' });
let checks = 0;
try {
  for (const options of [{ fanIn: 0 }, { fanIn: 1 }, { fanIn: 1.5 }, { chunkRows: 0 }, { chunkRows: NaN }]) {
    const output = join(directory, 'invalid-' + checks);
    assert.throws(() => buildPagedSpillIndex(rows, { directory: output, ...options }), RangeError);
    assert.equal(existsSync(output), false); checks++;
  }
  const output = join(directory, 'owned'); mkdirSync(output);
  const sentinel = join(output, 'keep.txt'); writeFileSync(sentinel, 'existing unrelated evidence');
  const generated = spillPostingRuns(rows, { directory: output, pendingByteBudget: 256, fanIn: 2, chunkRows: 4, compressRuns: false });
  try {
    assert(generated.stats.mergePasses > 1); assert(generated.runs.length <= 2);
    const work = readdirSync(output).find(name => name.startsWith('spill-runs-'));
    assert.deepEqual(readdirSync(join(output, work)).sort(), generated.runs.map(path => path.slice(path.lastIndexOf('/') + 1)).sort()); checks++;
  } finally { generated.cleanup(); }
  assert.equal(readFileSync(sentinel, 'utf8'), 'existing unrelated evidence');
  assert.deepEqual(readdirSync(output), ['keep.txt']); checks++;

  const reason = new Error('progress callback stopped the build');
  assert.throws(() => spillPostingRuns(rows, { directory: output, pendingByteBudget: 256, fanIn: 2,
    onProgress() { throw reason; } }), error => error === reason);
  assert.deepEqual(readdirSync(output), ['keep.txt']); checks++;

  const truncated = join(directory, 'truncated-run.bin'), header = Buffer.alloc(8);
  header.writeUInt32LE(1, 0); header.writeUInt32LE(5, 4);
  writeFileSync(truncated, Buffer.concat([header, Buffer.from('a'), Buffer.from([1, 2])]));
  assert.throws(() => mergeRuns([truncated], false, 4, () => {},
    { maxOpenRuns: 0, spillBytesRead: 0, compressRuns: false }), /Unexpected end of spill run/); checks++;

  const built = buildPagedSpillIndex(rows, { directory: output, pendingByteBudget: 256, fanIn: 2, chunkRows: 4 });
  assert.equal(built.manifest.documents, rows.length);
  assert(!readdirSync(output).some(name => name.startsWith('spill-runs-') || name.startsWith('lexicon-levels-')));
  assert.equal(readFileSync(sentinel, 'utf8'), 'existing unrelated evidence'); checks++;

  const backing = new PageCache(32768), cache = {
    get(key) { return backing.get(key); },
    set(key, bytes) { backing.set(key, bytes); },
    clear(scope) { backing.clear(scope); },
  };
  const bytes = new PagedBytes({ sizes: { 'terms.bin': 6 }, async read() { return Buffer.from('abcdef'); } }, cache);
  assert.equal((await bytes.range('terms.bin', 1, 3)).toString(), 'bcd');
  assert.equal((await bytes.range('terms.bin', 2, 2)).toString(), 'cd');
  bytes.clear(); assert.equal(backing.retained, 0); checks++;
  for (const maxBytes of [0, 162, 163, 200, 208, 4096]) {
    const tiny = new PageCache(maxBytes), held = [];
    for (const [i, key] of ['a', 'ab', 'abc', 'a', 'long'.repeat(50)].entries()) {
      const value = tiny.set(key, Buffer.from([23 + i])); held.push([value, 23 + i]);
      assert(tiny.retained <= maxBytes, 'Slab and entry must fit even with an empty map');
    }
    for (const [value, expected] of held) assert.equal(value[0], expected);
    tiny.clear(); assert.equal(tiny.retained, 0); checks++;
  }

  const readFixtures = {
    'read-a.bin': Buffer.from(Array.from({ length: 80 }, (_, i) => i)),
    'read-b.bin': Buffer.from(Array.from({ length: 80 }, (_, i) => 255 - i)),
  };
  for (const [name, data] of Object.entries(readFixtures)) writeFileSync(join(directory, name), data);
  const reads = [['read-a.bin', 0, 5], ['read-b.bin', 7, 6], ['read-a.bin', 10, 5],
    ['read-b.bin', 17, 1], ['read-a.bin', 30, 20], ['read-b.bin', 23, 4], ['read-a.bin', 60, 7]];
  for (const readSlabBytes of [0, 16]) {
    const store = fileByteStore(directory, Object.keys(readFixtures), { readSlabBytes }); let held;
    try {
      held = await Promise.all(reads.map(([name, offset, length]) => store.read(name, offset, length)));
      for (const [i, [name, offset, length]] of reads.entries())
        assert.deepEqual(held[i], readFixtures[name].subarray(offset, offset + length));
      assert.deepEqual(store.allocationStats, { readCalls: 7, readBytes: 48,
        backingAllocations: readSlabBytes ? 3 : 7, backingBytes: readSlabBytes ? 52 : 48,
        slabAllocations: readSlabBytes ? 2 : 0, directAllocations: readSlabBytes ? 1 : 7,
        activeSlabBytes: readSlabBytes });
    } finally { store.close(); }
    assert.equal(store.allocationStats.activeSlabBytes, 0);
    for (const [i, [name, offset, length]] of reads.entries())
      assert.deepEqual(held[i], readFixtures[name].subarray(offset, offset + length));
    checks++;
  }

  const failingDirectory = join(directory, 'summary-open-failure'); mkdirSync(failingDirectory);
  const lexicon = new LexiconWriter(failingDirectory), work = lexicon.work;
  try {
    for (let i = 0; i < 171; i++) lexicon.add('term' + String(i).padStart(4, '0'),
      { df: 1, firstBlock: i, blocks: 1, maxScore: 1, maxTitle: 1, maxBody: 1, minLength: 1 });
    mkdirSync(join(work, 'level-1.tmp'));
    assert.throws(() => lexicon.finish(), error => error.code === 'EISDIR');
    assert.equal(existsSync(work), false);
    if (existsSync('/proc/self/fd')) {
      for (const fd of readdirSync('/proc/self/fd')) {
        let target;
        try { target = readlinkSync(join('/proc/self/fd', fd)); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        assert(!target.startsWith(work + '/'), 'Input descriptor leaked after output open failed');
      }
    }
    checks++;
  } finally { lexicon.close(); }
  console.log(JSON.stringify({ checks, status: 'passed' }));
} finally { rmSync(directory, { recursive: true, force: true }); }
