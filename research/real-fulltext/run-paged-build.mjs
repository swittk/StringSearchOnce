import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { buildPagedSpillIndex } from './paged-spill.mjs';
import { jsonLines } from './io.mjs';
import { emptyOutput } from './owned-resources.mjs';
const [profileDirectory, outputDirectory, variant = 'positions', kind = 'intl-word'] = process.argv.slice(2);
const pendingByteBudget = Number(process.env.TEXT_SPILL_BYTES ?? 8388608);
if (!Number.isSafeInteger(pendingByteBudget) || pendingByteBudget < 1)
  throw new RangeError('TEXT_SPILL_BYTES must be a positive safe integer');
const corpus = JSON.parse(readFileSync(join(profileDirectory, 'manifest.json'))), analyzed = join(profileDirectory, 'analyzed', kind);
const tokenManifest = JSON.parse(readFileSync(join(analyzed, 'manifest.json')));
if (corpus.documentFileSha256 !== tokenManifest.sourceDocumentSha256) throw new Error('Input fingerprint mismatch');
const tokenDigest = createHash('sha256'), implementation = {};
for (const name of ['run-paged-build.mjs', 'paged-spill.mjs', 'paged-build.mjs', 'paged-storage.mjs', 'spill.mjs', 'index.mjs', 'analyzer.mjs', 'io.mjs', 'owned-resources.mjs'])
  implementation[name] = createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex');
let actualTokenSha256;
function* input() {
  let documents = 0, tokens = 0;
  for (const row of jsonLines(join(analyzed, 'tokens.jsonl'), tokenDigest)) {
    documents++; tokens += row.titleTokens.length + row.bodyTokens.length;
    yield { id: row.id, title: row.titleTokens, body: row.bodyTokens };
  }
  actualTokenSha256 = tokenDigest.digest('hex');
  if (actualTokenSha256 !== tokenManifest.tokenFileSha256 || documents !== tokenManifest.documents || tokens !== tokenManifest.tokens)
    throw new Error('Token export integrity mismatch');
}
emptyOutput(outputDirectory);
global.gc?.();
const memoryBefore = process.memoryUsage(), cpu = process.cpuUsage(), start = performance.now();
let built = buildPagedSpillIndex(input(), { directory: outputDirectory, positions: variant === 'positions',
  analyzer: tokenManifest.analyzer, preAnalyzed: true, compressRuns: false,
  pendingByteBudget, provenance: { corpus },
  onProgress: value => { if (value.stage !== 'spill' || value.runs % 50 === 0) console.log(JSON.stringify(value)); } });
const report = { corpus, tokenManifest, variant, implementation, actualTokenSha256,
  durability: 'File writes and close included; no fsync or directory sync', node: process.version,
  manifest: built.manifest, build: { ...built.stats, wallMs: performance.now() - start, cpu: process.cpuUsage(cpu),
    memoryBefore, memoryAfter: process.memoryUsage(), peakRssKiB: process.resourceUsage().maxRSS },
  limitations: ['Pending byte accounting is a conservative estimate, measured peak RSS is reported separately.',
    'One source document and one term/document entry can exceed a pending budget.',
    'Consumed merge runs and owned scratch directories are removed; peak disk remains a separately measured resource.'] };
built = null; global.gc?.(); global.gc?.(); report.memoryAfterRelease = process.memoryUsage();
writeFileSync(join(outputDirectory, 'build.json'), JSON.stringify(report) + '\n'); console.log(JSON.stringify(report.build));
