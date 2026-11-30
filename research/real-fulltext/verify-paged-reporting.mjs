import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildIndex } from './index.mjs';
import { writePagedIndex } from './convert-paged.mjs';

const FORMAT_ERROR = /TEXT_REFERENCE_RESULTS requires run-queries\.mjs results\.json with a samples array/;
const ROWS = 128;
function withFixture(action) {
  const root = mkdtempSync(join(tmpdir(), 'paged-reporting-test-'));
  try {
    const profile = join(root, 'profile'), legacy = join(root, 'legacy'), paged = join(root, 'paged');
    for (const path of [profile, legacy, paged]) mkdirSync(path);
    const rows = Array.from({ length: ROWS }, (_, index) => ({
      id: String(index).padStart(3, '0'), title: 'alpha', body: 'beta',
    }));
    const source = Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const corpus = { documents: rows.length, documentFileSha256: createHash('sha256').update(source).digest('hex') };
    const qrels = Object.fromEntries(rows.map(row => [row.id, 1]));
    const queries = [
      { id: 'present', language: 'en', text: 'alpha', originalRelevant: ROWS, qrels },
      { id: 'absent', language: 'en', text: 'unmatched', originalRelevant: ROWS, qrels },
    ];
    writeFileSync(join(profile, 'manifest.json'), JSON.stringify(corpus));
    writeFileSync(join(profile, 'queries.json'), JSON.stringify(queries));
    writeFileSync(join(profile, 'docs.jsonl'), source);
    const index = buildIndex(rows, { chunkRows: 16 });
    writeFileSync(join(legacy, 'metadata.bin'), index.metadataBytes);
    writeFileSync(join(legacy, 'postings.bin'), Buffer.concat(index.pages));
    writeFileSync(join(legacy, 'build.json'), JSON.stringify({ corpus }));
    writePagedIndex(index, number => index.pages[number], paged, { corpus });
    return action({ root, profile, legacy, paged, queries });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
function child(name, args, values = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (key.startsWith('TEXT_') || key === 'NODE_OPTIONS' || key === 'NODE_V8_COVERAGE') delete env[key];
  Object.assign(env, {
    TEXT_SOURCE_POLICY: 'snapshot', TEXT_QUERY_COUNT: '2', TEXT_PER_LANGUAGE: '0',
    TEXT_REPETITIONS: '1', TEXT_CACHE_BYTES: '65536', TEXT_RAW_SCRATCH: '1',
    TEXT_RESULT_LIMIT: '100', ...values,
  });
  const result = spawnSync(process.execPath,
    ['--unhandled-rejections=strict', fileURLToPath(new URL('./' + name, import.meta.url)), ...args],
    { env, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.signal, null, result.stderr);
  return result;
}
function runPaged(f, name, limit = 100, reference) {
  const output = join(f.root, name);
  const result = child('run-paged.mjs', [f.profile, f.paged, output, join(f.root, 'unused-offsets'), 'blockmax'],
    { TEXT_RESULT_LIMIT: String(limit), ...(reference ? { TEXT_REFERENCE_RESULTS: reference } : {}) });
  return { output, result };
}
function success(run) {
  assert.equal(run.result.status, 0, run.result.stderr);
  return {
    report: JSON.parse(readFileSync(join(run.output, 'results.json'))),
    samples: readFileSync(join(run.output, 'samples.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)),
  };
}

await test('paged runner accepts the array-shaped run-queries reference', { timeout: 30000 }, () => withFixture(f => {
  const output = join(f.root, 'reference');
  const result = child('run-queries.mjs', [f.profile, f.legacy, output, 'touched']);
  assert.equal(result.status, 0, result.stderr);
  const path = join(output, 'results.json'), reference = JSON.parse(readFileSync(path));
  assert(Array.isArray(reference.samples)); assert.equal(reference.samples.length, 2);
  const { report, samples } = success(runPaged(f, 'compared', 100, path));
  assert.equal(report.referenceCompared, 2); assert.equal(report.samples, 2);
  const resultFields = sample => ({ id: sample.id, ids: sample.ids, scores: sample.scores, complete: sample.complete });
  assert.deepEqual(samples.map(resultFields), reference.samples.map(resultFields));
}));

await test('paged runner rejects its numeric summary as a reference with the documented format error',
  { timeout: 30000 }, () => withFixture(f => {
    const original = runPaged(f, 'summary'), { report } = success(original);
    assert.equal(report.samples, 2);
    const rejected = runPaged(f, 'rejected', 100, join(original.output, 'results.json'));
    assert.equal(rejected.result.status, 1);
    assert.match(rejected.result.stderr, FORMAT_ERROR);
    assert.equal(existsSync(join(rejected.output, 'samples.jsonl')), false);
  }));

await test('paged runner rejects a reference without a samples array with the documented format error',
  { timeout: 30000 }, () => withFixture(f => {
    const reference = join(f.root, 'missing-array.json'); writeFileSync(reference, '{}');
    const rejected = runPaged(f, 'rejected', 100, reference);
    assert.equal(rejected.result.status, 1);
    assert.match(rejected.result.stderr, FORMAT_ERROR);
    assert.equal(existsSync(join(rejected.output, 'samples.jsonl')), false);
  }));

for (const limit of [0, 10, 100, 200]) {
  const label = limit < 100 ? 'recallAtRetrievedLimit' : 'recall100';
  await test('paged recall reports ' + label + ' at configured limit ' + limit, { timeout: 30000 }, () => withFixture(f => {
    const { report, samples } = success(runPaged(f, 'metrics', limit));
    const recall = Math.min(limit, 100, ROWS) / ROWS;
    assert.equal(report.resultLimit, limit); assert.equal(report.samples, 2); assert.equal(samples.length, 2);
    assert.equal(Object.hasOwn(report.metrics, 'recall100'), limit >= 100);
    assert.equal(Object.hasOwn(report.metrics, 'recallAtRetrievedLimit'), limit < 100);
    assert.equal(report.metrics[label], recall / 2);
    for (const [index, sample] of samples.entries()) {
      assert.equal(Object.hasOwn(sample.metrics, 'recall100'), limit >= 100);
      assert.equal(Object.hasOwn(sample.metrics, 'recallAtRetrievedLimit'), limit < 100);
      assert.equal(sample.metrics[label], index === 0 ? recall : 0);
      assert.equal(sample.ids.length, index === 0 ? Math.min(limit, ROWS) : 0);
      assert.equal(sample.complete, true);
    }
  }));
}
