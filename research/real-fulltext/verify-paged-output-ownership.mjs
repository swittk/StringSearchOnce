import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildIndex } from './index.mjs';
import { writePagedIndex } from './convert-paged.mjs';
import { buildPagedSpillIndex } from './paged-spill.mjs';
import { pagedFiles } from './paged-build.mjs';

const directory = mkdtempSync(join(tmpdir(), 'paged-output-ownership-test-'));
after(() => rmSync(directory, { recursive: true, force: true }));
const rows = [
  { id: 'zero', title: 'alpha zeta', body: 'zeta' },
  { id: 'one', title: 'beta zeta', body: 'alpha zeta' },
  { id: 'two', title: 'alpha', body: 'zeta zeta' },
];
const replacementRows = [{ id: 'replacement-identifier', title: 'changed replacement', body: 'replacement' }];
const index = buildIndex(rows, { positions: true, chunkRows: 1 });
const replacement = buildIndex(replacementRows, { positions: true, chunkRows: 1 });
function output(name) { const path = join(directory, name); mkdirSync(path); return path; }
function options(path) { return { directory: path, positions: true, chunkRows: 1, pendingByteBudget: 128, fanIn: 2 }; }
function build(kind, path) {
  if (kind === 'converter') return writePagedIndex(index, number => index.pages[number], path);
  return buildPagedSpillIndex(rows, options(path)).manifest;
}
function failInput(kind, path, observed, reason) {
  if (kind === 'converter') return writePagedIndex(replacement, () => { observed.count++; throw reason; }, path);
  function* input() { observed.count++; yield replacementRows[0]; observed.count++; throw reason; }
  return buildPagedSpillIndex(input(), options(path));
}
function snapshot(path) {
  return readdirSync(path).sort().map(name => [name, readFileSync(join(path, name))]);
}
function rejectedWithoutChange(kind, path) {
  const before = snapshot(path), observed = { count: 0 }, reason = new Error('replacement input failure');
  let caught;
  try { failInput(kind, path, observed, reason); } catch (error) { caught = error; }
  // Check preservation first so the old control fails on actual payload damage.
  assert.deepEqual(snapshot(path), before, 'pre-existing generation bytes and directory entries must be preserved');
  assert.equal(observed.count, 0, 'reject destination before consuming input');
  assert.match(caught?.message ?? '', /^Output already contains paged index file: /);
}
function unpublished(path) {
  assert.equal(existsSync(join(path, 'manifest.json')), false);
  assert(!readdirSync(path).some(name => name.startsWith('spill-runs-') ||
    name.startsWith('lexicon-levels-') || name.startsWith('manifest-')));
}

test('direct converter preserves a published generation before reading replacement pages', () => {
  const path = output('published-converter');
  build('converter', path); writeFileSync(join(path, 'keep.txt'), 'unrelated evidence');
  rejectedWithoutChange('converter', path);
});

test('direct spill builder preserves a published generation before consuming replacement rows', () => {
  const path = output('published-spill');
  build('spill', path); writeFileSync(join(path, 'keep.txt'), 'unrelated evidence');
  rejectedWithoutChange('spill', path);
});

test('direct builders preserve every existing paged output name', () => {
  for (const kind of ['converter', 'spill']) for (const name of [...pagedFiles, 'manifest.json']) {
    const path = output('reserved-' + kind + '-' + name);
    writeFileSync(join(path, name), 'pre-existing ' + name);
    writeFileSync(join(path, 'keep.txt'), 'unrelated evidence');
    rejectedWithoutChange(kind, path);
  }
});

test('direct builders preserve fresh, empty and sentinel-only output behavior', () => {
  const reference = output('reference'), expectedManifest = build('converter', reference);
  for (const kind of ['converter', 'spill']) for (const mode of ['fresh', 'empty', 'sentinel']) {
    const path = join(directory, kind + '-' + mode);
    if (mode !== 'fresh') mkdirSync(path);
    if (mode === 'sentinel') writeFileSync(join(path, 'keep.txt'), 'unrelated evidence');
    const manifest = build(kind, path);
    assert.deepEqual(manifest, expectedManifest);
    for (const name of [...pagedFiles, 'manifest.json'])
      assert.deepEqual(readFileSync(join(path, name)), readFileSync(join(reference, name)), kind + '/' + mode + '/' + name);
    assert.deepEqual(readdirSync(path).sort(), [...pagedFiles, 'manifest.json', ...(mode === 'sentinel' ? ['keep.txt'] : [])].sort());
    if (mode === 'sentinel') assert.equal(readFileSync(join(path, 'keep.txt'), 'utf8'), 'unrelated evidence');
  }
});

test('accepted direct outputs preserve input failures and unrelated files', () => {
  for (const kind of ['converter', 'spill']) {
    const path = output('failed-' + kind), reason = new Error(kind + ' input failure'), observed = { count: 0 };
    writeFileSync(join(path, 'keep.txt'), 'unrelated evidence');
    assert.throws(() => failInput(kind, path, observed, reason), error => error === reason);
    assert(observed.count > 0);
    assert.equal(readFileSync(join(path, 'keep.txt'), 'utf8'), 'unrelated evidence');
    unpublished(path);
  }
});
