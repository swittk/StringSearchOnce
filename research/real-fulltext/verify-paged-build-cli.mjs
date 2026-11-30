import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { defaultAnalyzer } from './analyzer.mjs';

const directory = mkdtempSync(join(tmpdir(), 'paged-build-cli-test-')), profile = join(directory, 'profile');
const analyzed = join(profile, 'analyzed', 'intl-word'); mkdirSync(analyzed, { recursive: true });
const rows = [{ id: '0', titleTokens: ['alpha', 'beta'], bodyTokens: ['gamma'] },
  { id: '1', titleTokens: ['alpha', 'delta'], bodyTokens: ['beta'] }];
const bytes = Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const hash = value => createHash('sha256').update(value).digest('hex');
const corpus = { documentFileSha256: 'synthetic-source-fingerprint' };
const tokenManifest = { sourceDocumentSha256: corpus.documentFileSha256, tokenFileSha256: hash(bytes),
  documents: 2, tokens: 6, analyzer: defaultAnalyzer };
const tokenPath = join(analyzed, 'tokens.jsonl'), manifestPath = join(analyzed, 'manifest.json');
writeFileSync(join(profile, 'manifest.json'), JSON.stringify(corpus));
writeFileSync(tokenPath, bytes); writeFileSync(manifestPath, JSON.stringify(tokenManifest));
let checks = 0;
function run(output, budget) {
  const env = { ...process.env }; delete env.TEXT_SPILL_BYTES;
  if (budget !== undefined) env.TEXT_SPILL_BYTES = budget;
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./run-paged-build.mjs', import.meta.url)), profile, output],
    { env, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
  assert.equal(result.error, undefined); assert.equal(result.signal, null);
  return result;
}
function rejected(result, message) { assert.notEqual(result.status, 0); assert.match(result.stderr, message); }
function unpublished(output) {
  const names = readdirSync(output);
  assert(!names.includes('manifest.json')); assert(!names.includes('build.json'));
  assert(!names.includes('postings.bin')); assert(!names.includes('blocks.bin'));
  assert(!names.some(name => name.startsWith('spill-runs-') || name.startsWith('lexicon-levels-')));
  // An unsuccessful fresh build may retain its incomplete document payloads.
  assert(names.every(name => name === 'documents.bin' || name === 'identities.bin'));
}
try {
  for (const budget of ['8MiB', '0', '-1', '1.5', 'Infinity', '9007199254740992', '']) {
    const output = join(directory, 'invalid-' + checks);
    rejected(run(output, budget), /TEXT_SPILL_BYTES must be a positive safe integer/);
    assert.equal(existsSync(output), false); checks++;
  }
  const reused = join(directory, 'reused'); mkdirSync(reused);
  const sentinel = '{"existing":"generation"}\n', postings = Buffer.from('existing immutable postings');
  writeFileSync(join(reused, 'manifest.json'), sentinel); writeFileSync(join(reused, 'postings.bin'), postings);
  rejected(run(reused, '256'), /Output directory must be empty/);
  assert.equal(readFileSync(join(reused, 'manifest.json'), 'utf8'), sentinel);
  assert.deepEqual(readFileSync(join(reused, 'postings.bin')), postings);
  assert.deepEqual(readdirSync(reused).sort(), ['manifest.json', 'postings.bin']); checks++;

  const valid = join(directory, 'valid');
  const success = run(valid); assert.equal(success.status, 0, success.stderr);
  const report = JSON.parse(readFileSync(join(valid, 'build.json')));
  assert.equal(report.actualTokenSha256, tokenManifest.tokenFileSha256);
  assert.equal(report.build.pendingByteBudget, 8388608);
  assert.equal(report.manifest.documents, 2); assert.equal(report.manifest.totalTokens, 6);
  assert.equal(report.manifest.identityEncoding, 'json-string-v1'); checks++;

  const wrongBytes = Buffer.from(bytes.toString().replaceAll('alpha', 'omega'));
  writeFileSync(tokenPath, wrongBytes);
  const wrongDigest = join(directory, 'wrong-digest');
  rejected(run(wrongDigest, '1'), /Token export integrity mismatch/); unpublished(wrongDigest);
  assert.equal(hash(readFileSync(tokenPath)), hash(wrongBytes)); checks++;
  writeFileSync(tokenPath, bytes);

  for (const field of ['documents', 'tokens']) {
    writeFileSync(manifestPath, JSON.stringify({ ...tokenManifest, [field]: tokenManifest[field] + 1 }));
    const output = join(directory, 'wrong-' + field);
    rejected(run(output, '1'), /Token export integrity mismatch/); unpublished(output); checks++;
  }
  writeFileSync(manifestPath, JSON.stringify(tokenManifest));
  const small = join(directory, 'small-budget'), smallResult = run(small, '256');
  assert.equal(smallResult.status, 0, smallResult.stderr);
  const smallReport = JSON.parse(readFileSync(join(small, 'build.json')));
  assert.equal(smallReport.build.pendingByteBudget, 256); assert(smallReport.build.initialRuns > 0); checks++;
  console.log(JSON.stringify({ checks, status: 'passed' }));
} finally { rmSync(directory, { recursive: true, force: true }); }
