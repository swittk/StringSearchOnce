import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { catalog, kinds, token, readerState, signature, counters } from './fixture.mjs';

const [beforeArg, afterArg, countArg = '100000', repeatArg = '11', longArg = '100000'] = process.argv.slice(2);
assert(beforeArg && afterArg, 'Provide two built checkout paths, then optional rows/repetitions/long-name points.');
const count = Number(countArg), repetitions = Number(repeatArg), longPoints = Number(longArg);
assert(Number.isSafeInteger(count) && count > 1000);
assert(Number.isSafeInteger(repetitions) && repetitions > 0);
assert(Number.isSafeInteger(longPoints) && longPoints > 0);
const roots = { before: resolve(beforeArg), after: resolve(afterArg) };
async function provenance(root) {
  const hashes = {};
  for (const name of ['src/fuzzy.ts', 'src/fuzzyMatch.ts', 'src/PostingReader.ts', 'src/fuzzyFormat.ts',
    'dist/index.js', 'dist/fuzzy.js']) hashes[name] = createHash('sha256').update(await readFile(resolve(root, name))).digest('hex');
  return { head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    latestSourceCommit: execFileSync('git', ['log', '-1', '--format=%H', '--', 'src'],
      { cwd: root, encoding: 'utf8' }).trim(), hashes };
}
const source = { before: await provenance(roots.before), after: await provenance(roots.after) };
const core = await import(pathToFileURL(resolve(roots.before, 'dist/index.js'))), apis = {};
for (const [name, root] of Object.entries(roots)) apis[name] = await import(pathToFileURL(resolve(root, 'dist/fuzzy.js')));
const rows = catalog(count), byId = new Map(rows.map(row => [row.id, row]));
let began = performance.now();
const native = core.buildPostingGeneration(rows, { generation: 'fuzzy-loop-comparison', kinds });
const nativeBuildMs = performance.now() - began;
began = performance.now();
const fuzzy = apis.before.buildFuzzyIndex(rows, native.manifest), fuzzyBuildMs = performance.now() - began;
const states = {};
for (const name of ['before', 'after']) {
  states[name] = readerState(apis[name], native, fuzzy, byId); await states[name].reader.open();
}
const original = rows[25], rare = token(25);
const query = rare.slice(0, 3) + (rare[3] === 'z' ? 'q' : 'z') + rare.slice(4);
const cases = [];
for (const [label, point] of [['ascii', 'x'], ['supplementary', '🪴']]) {
  for (const scope of ['whole', 'prefix']) cases.push({ label: 'long-' + label + '-' + scope,
    current: { ...original, names: [{ kind: 'title', text: rare + point.repeat(longPoints) }, ...original.names.slice(1)] },
    options: { text: query, radius: 1, scope }, expectedTarget: scope === 'prefix' });
}
cases.push(
  { label: 'common-capped-whole', current: original,
    options: { text: 'cofee', scope: 'whole', radius: 1, maxSourceCandidates: 1000 }, capped: true },
  { label: 'common-capped-multiword', current: original,
    options: { text: 'cofee grindr', scope: 'multiword', radius: 2, maxSourceCandidates: 1000 }, capped: true },
);
const samples = [], summaries = [];
const semantic = result => ({ complete: result.complete, reasons: result.reasons, hits: signature(result), counters: counters(result) });
for (const item of cases) {
  byId.set(original.id, item.current);
  let expected;
  for (const name of ['before', 'after']) for (let i = 0; i < 2; i++) {
    const state = states[name], actual = semantic(await state.reader.search({
      ...state.access, activation: 'always', limit: 20, ...item.options }));
    if (expected) assert.deepEqual(actual, expected, item.label + ' shared result/work contract'); else expected = actual;
  }
  if (item.capped) {
    assert.equal(expected.complete, false); assert(expected.reasons.includes('sourceCandidates'));
    assert.equal(expected.counters.sourceCandidates, 1000);
  } else {
    assert.equal(expected.complete, true);
    assert.equal(expected.hits.some(hit => hit[0] === original.id), item.expectedTarget);
  }
  for (let i = 0; i < 3; i++) { global.gc?.(); await new Promise(resolve => setImmediate(resolve)); }
  for (let repetition = 0; repetition < repetitions; repetition++) {
    for (const name of repetition % 2 ? ['after', 'before'] : ['before', 'after']) {
      const state = states[name], began = performance.now();
      const result = await state.reader.search({ ...state.access, activation: 'always', limit: 20, ...item.options });
      const ms = performance.now() - began;
      assert.deepEqual(semantic(result), expected, item.label + ' repeat result/work contract');
      samples.push({ label: item.label, version: name, repetition, ms });
    }
  }
  for (const name of ['before', 'after']) {
    const values = samples.filter(sample => sample.label === item.label && sample.version === name)
      .map(sample => sample.ms).sort((a, b) => a - b);
    summaries.push({ label: item.label, version: name, options: item.options,
      p50Ms: values[Math.floor(values.length / 2)], p95Ms: values[Math.ceil(values.length * .95) - 1], ...expected });
  }
  process.stderr.write(JSON.stringify({ finished: item.label }) + '\n');
}
for (const name of ['before', 'after']) assert.deepEqual((await provenance(roots[name])).hashes,
  source[name].hashes, name + ' source changed during comparison');
console.log(JSON.stringify({ passed: true, source, count, repetitions, longPoints,
  runtime: { node: process.version, unicode: process.versions.unicode, explicitGc: typeof global.gc === 'function' },
  method: 'One shared generated paired index; both readers opened; two warmups per case; alternating old/new order; resident Map sources; all results and work counters must agree.',
  limits: 'Only one current title changes between cases. Long-name measurements include normalization/tokenization, whose costs remain. This bounded check does not retime all routes.',
  build: { nativeBuildMs, fuzzyBuildMs }, summaries, samples }, null, 2));
