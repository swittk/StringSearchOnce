import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { buildSpillIndex } from './spill.mjs';
import { jsonLines } from './io.mjs';
const [profileDirectory, outputDirectory, variant = 'positions', kind = 'intl-word'] = process.argv.slice(2);
mkdirSync(outputDirectory, { recursive: true });
const corpus = JSON.parse(readFileSync(join(profileDirectory, 'manifest.json'))), analyzed = join(profileDirectory, 'analyzed', kind);
const tokenManifest = JSON.parse(readFileSync(join(analyzed, 'manifest.json')));
if (corpus.documentFileSha256 !== tokenManifest.sourceDocumentSha256) throw new Error('Input fingerprint mismatch');
const tokenDigest = createHash('sha256');
const implementation = Object.fromEntries(['run-spill.mjs', 'spill.mjs', 'index.mjs', 'analyzer.mjs', 'io.mjs'].map(name => [name, createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex')]));
function* input() { for (const row of jsonLines(join(analyzed, 'tokens.jsonl'), tokenDigest)) yield { id: row.id, title: row.titleTokens, body: row.bodyTokens }; }
global.gc?.(); const memoryBefore = process.memoryUsage(), cpu = process.cpuUsage(), start = performance.now();
let built = buildSpillIndex(input(), { directory: outputDirectory, positions: variant === 'positions', analyzer: tokenManifest.analyzer, preAnalyzed: true,
  compressRuns: process.env.TEXT_SPILL_COMPRESSION !== 'raw',
  pendingRowBudget: Number(process.env.TEXT_SPILL_ROWS ?? 250000), pendingPositionBudget: Number(process.env.TEXT_SPILL_POSITIONS ?? 2000000),
  onProgress: value => { if (value.stage !== 'spill' || value.runs % 10 === 0) console.log(JSON.stringify(value)); } });
const actualTokenSha256 = tokenDigest.digest('hex');
if (actualTokenSha256 !== tokenManifest.tokenFileSha256 || built.stats.documents !== tokenManifest.documents || built.stats.occurrences !== tokenManifest.tokens) throw new Error('Token export integrity mismatch');
const report = { corpus, tokenManifest, variant, implementation, actualTokenSha256, durability: 'File writes and close included; no fsync or directory sync', node: process.version, build: { ...built.stats, wallMs: performance.now() - start,
  cpu: process.cpuUsage(cpu), memoryBefore, memoryAfter: process.memoryUsage(), peakRssKiB: process.resourceUsage().maxRSS } };
built = null; global.gc?.(); global.gc?.(); report.memoryAfterRelease = process.memoryUsage();
writeFileSync(join(outputDirectory, 'build.json'), JSON.stringify(report) + '\n'); console.log(JSON.stringify(report.build));
