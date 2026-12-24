import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
