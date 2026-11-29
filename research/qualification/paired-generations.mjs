import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const [coreArg, fuzzyArg] = process.argv.slice(2);
const corePath = resolve(coreArg), fuzzyPath = resolve(fuzzyArg);
const core = await import(pathToFileURL(corePath)), api = await import(pathToFileURL(fuzzyPath));
const kinds = ['title', 'alias'], row = (id, text) => ({ id, names: [{ kind: 'title', text }] });
const snapshot = [row('removed', 'cat'), row('denied', 'cut'), row('renamed-away', 'cat'),
  row('new-name', 'unrelated'), row('stable-a', 'cat'), row('stable-b', 'cut')];
const current = new Map(snapshot.map(row => [row.id, row])), denied = new Set();
const access = { getId: row => row.id, getNames: row => row.names,
  fetchSources: async ids => ids.flatMap(id => !denied.has(id) && current.has(id) ? [current.get(id)] : []) };
function create(rows, generation) {
  const native = core.buildPostingGeneration(rows, { generation, kinds }), fuzzy = api.buildFuzzyIndex(rows, native.manifest);
  const store = { async readPages(gen, kind, pages) {
    assert.equal(gen, generation); return new Map(pages.map(page => [page, native.pages.get(kind)[page]]));
  } };
  const sidecar = { async readPages(gen, pages) {
    assert.equal(gen, generation); return new Map(pages.map(page => [page, fuzzy.pages[page]]));
  } };
  return { native, fuzzy, store, sidecar, reader: new api.FuzzyReader(native.manifest, store, fuzzy.manifest, sidecar) };
}
function pagesHash(generation) {
  const hash = createHash('sha256');
  for (const [, pages] of generation.native.pages) for (const page of pages) hash.update(page);
  for (const page of generation.fuzzy.pages) hash.update(page);
  return hash.digest('hex');
}
const hits = result => result.results.map(hit => ({ id: hit.object.id, stage: hit.stage, distance: hit.distance, kind: hit.kind }));
const first = create(snapshot, 'paired-v1'), snapshotHash = pagesHash(first);
const pageOptions = { ...access, text: 'cot', radius: 1, activation: 'always', limit: 1,
  scopeKey: 'catalog:revision1', signingKey: 'example-private-signing-key' };
const initialPage = await first.reader.searchPage(pageOptions);
assert(initialPage.complete); assert(initialPage.nextCursor);
current.delete('removed'); denied.add('denied'); current.set('renamed-away', row('renamed-away', 'zzzzzz'));
current.set('new-name', row('new-name', 'cut'));
const changedSnapshot = await first.reader.search({ ...access, text: 'cot', radius: 1, activation: 'always', limit: 10 });
assert(changedSnapshot.complete); assert.deepEqual(changedSnapshot.results.map(h => h.object.id), ['stable-a', 'stable-b']);
assert.equal(pagesHash(first), snapshotHash);
await assert.rejects(first.reader.searchPage({ ...pageOptions, scopeKey: 'catalog:revision2', cursor: initialPage.nextCursor }), /CURSOR_INVALID/);
const second = create([...current.values()], 'paired-v2');
const changedGeneration = await second.reader.search({ ...access, text: 'cot', radius: 1, activation: 'always', limit: 10 });
assert(changedGeneration.complete); assert.deepEqual(changedGeneration.results.map(h => h.object.id), ['new-name', 'stable-a', 'stable-b']);
await assert.rejects(second.reader.searchPage({ ...pageOptions, cursor: initialPage.nextCursor }), /CURSOR_INVALID/);
assert.throws(() => new api.FuzzyReader(second.native.manifest, second.store, first.fuzzy.manifest, first.sidecar), /GENERATION_MISMATCH/);
const limited = await second.reader.search({ ...access, text: 'cot', radius: 1, activation: 'always', limit: 1,
  filterCandidates: async rows => rows.filter(row => row.id !== 'new-name') });
assert(limited.complete); assert.deepEqual(limited.results.map(h => h.object.id), ['stable-a']);
const rankSnapshot = [row('promoted', 'xcotx'), row('demoted', 'cat')];
const ranking = create(rankSnapshot, 'rank-current-v1'), rankCurrent = new Map([
  ['promoted', row('promoted', 'cut')], ['demoted', row('demoted', 'catt')] ]);
const rescored = await ranking.reader.search({ ...access, text: 'cot', radius: 2, activation: 'always', limit: 2,
  fetchSources: async ids => ids.map(id => rankCurrent.get(id)).filter(Boolean) });
assert(rescored.complete); assert.deepEqual(hits(rescored).map(h => [h.id, h.distance]), [['promoted', 1], ['demoted', 2]]);
const root = dirname(dirname(corePath));
console.log(JSON.stringify({ passed: true, node: process.version,
  source: { commit: execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    coreSha256: createHash('sha256').update(await readFile(corePath)).digest('hex'),
    fuzzySha256: createHash('sha256').update(await readFile(fuzzyPath)).digest('hex') },
  initialPage: hits(initialPage), afterCurrentDeletionDenialRename: hits(changedSnapshot),
  afterPairedRebuild: hits(changedGeneration), filterBeforeLimit: hits(limited), admittedCurrentRank: hits(rescored),
  assertions: ['Current source deletion and denial removed before limit', 'Current renamed-away source rejected',
    'New name absent from stale nomination; paired rebuild exposes it',
    'Original immutable native and sidecar page bytes unchanged by source edits',
    'Source revision invalidates cursor', 'New generation invalidates cursor',
    'Mixed native/fuzzy generations rejected', 'Current admitted candidates ranked before limit'] }, null, 2));
