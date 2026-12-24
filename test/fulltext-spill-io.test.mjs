import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, stat, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spillPostingRunsAsync, mergeRunsAsync } from '../src/fulltext/runtime/spill.mjs';

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'fulltext-spill-io-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
function fixture() {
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
  const directory = await scratch(t), rows = fixture();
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
  const directory = await scratch(t);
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
  const directory = await scratch(t);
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
