import { createReadStream, readFileSync, writeFileSync, mkdirSync, openSync, closeSync, readSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { compileAnalyzer } from './analyzer.mjs';
import { restoreIndex, openPageFile } from './index.mjs';
import { PackedTextReader } from './packed.mjs';
import { TouchedTextReader } from './touched.mjs';
import { WandTextReader, BlockWandTextReader } from './wand.mjs';
import { SparseTextReader } from './sparse.mjs';
import { queryMetrics, summarizeMetrics } from './metrics.mjs';
const [profileDirectory, indexDirectory, outputDirectory, candidate = 'touched'] = process.argv.slice(2);
mkdirSync(outputDirectory, { recursive: true });
const sourcePolicy = process.env.TEXT_SOURCE_POLICY ?? 'current', resultLimit = Number(process.env.TEXT_RESULT_LIMIT ?? 100);
function reportedMetrics(value) { if (resultLimit >= 100) return value; const { recall100, ...rest } = value; return { ...rest, recallAtRetrievedLimit: recall100 }; }
const corpus = JSON.parse(readFileSync(join(profileDirectory, 'manifest.json'))), allQueries = JSON.parse(readFileSync(join(profileDirectory, 'queries.json')));
const queries = allQueries.slice(0, Number(process.env.TEXT_QUERY_COUNT ?? Infinity));
const implementation = Object.fromEntries(['run-queries.mjs', 'packed.mjs', 'touched.mjs', 'sparse.mjs', 'wand.mjs', 'index.mjs', 'analyzer.mjs', 'metrics.mjs'].map(name => [name, createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex')]));
const build = JSON.parse(readFileSync(join(indexDirectory, 'build.json')));
if (build.corpus.documentFileSha256 !== corpus.documentFileSha256) throw new Error('Index belongs to another corpus');
const index = restoreIndex(readFileSync(join(indexDirectory, 'metadata.bin'))); compileAnalyzer(index.analyzer);
const store = openPageFile(join(indexDirectory, 'postings.bin'), index.pageSizes);
const Reader = { packed: PackedTextReader, touched: TouchedTextReader, sparse: SparseTextReader, wand: WandTextReader, blockwand: BlockWandTextReader }[candidate];
const reader = new Reader(index, store, { cacheBytes: Number(process.env.TEXT_CACHE_BYTES ?? 4194304) });
const offsets = [], sizes = [], hash = createHash('sha256'); let offset = 0;
if (sourcePolicy === 'current') for await (const line of createInterface({ input: createReadStream(join(profileDirectory, 'docs.jsonl')), crlfDelay: Infinity })) {
  const size = Buffer.byteLength(line) + 1; offsets.push(offset); sizes.push(size); offset += size; hash.update(line + '\n');
}
if (sourcePolicy === 'current' && hash.digest('hex') !== corpus.documentFileSha256) throw new Error('Source fingerprint mismatch');
const sourceFd = sourcePolicy === 'current' ? openSync(join(profileDirectory, 'docs.jsonl'), 'r') : null; let sourceReads = 0, sourceBytes = 0;
async function fetchSources(ids) {
  const rows = [];
  for (const id of ids) {
    const ordinal = Number(id), bytes = Buffer.allocUnsafe(sizes[ordinal]); let received = 0;
    while (received < bytes.length) received += readSync(sourceFd, bytes, received, bytes.length - received, offsets[ordinal] + received);
    sourceReads++; sourceBytes += bytes.length; rows.push(JSON.parse(bytes));
  }
  return rows;
}
const reference = process.env.TEXT_REFERENCE_RESULTS ? new Map(JSON.parse(readFileSync(process.env.TEXT_REFERENCE_RESULTS)).samples.map(row => [row.id, row])) : null;
const samples = [], start = performance.now(), cpuStarted = process.cpuUsage(); global.gc?.();
const memoryBeforeQueries = process.memoryUsage();
function report() {
  const perLanguage = {};
  for (const language of new Set(samples.map(sample => sample.language))) perLanguage[language] = reportedMetrics(summarizeMetrics(samples.filter(sample => sample.language === language)));
  const times = samples.map(sample => sample.elapsedMs).sort((a, b) => a - b);
  return { corpus, implementation, sourcePolicy, resultLimit, allProfileQueries: allQueries.length, requestedQueries: queries.length, analyzer: index.analyzer, candidate, positions: index.positions, node: process.version, samples: samples.map(sample => ({ ...sample, metrics: reportedMetrics(sample.metrics) })),
    metrics: reportedMetrics(summarizeMetrics(samples)), perLanguage, incompleteQueries: samples.filter(sample => !sample.complete).length,
    latency: { state: 'shared-reader-sequence', samples: times.length, p50: times[Math.ceil(times.length * .5) - 1], p95: times[Math.ceil(times.length * .95) - 1] },
    queryRunMs: performance.now() - start, queryCpu: process.cpuUsage(cpuStarted), memoryBeforeQueries,
    memoryAfterQueries: process.memoryUsage(), peakRssKiB: process.resourceUsage().maxRSS, retainedCacheBytes: reader.retained,
    referenceCompared: reference ? samples.length : 0, completeSweep: samples.length === allQueries.length, completeRequestedSweep: samples.length === queries.length,
    limitations: ['All requested query IDs and original positive denominators are retained; unjudged results receive zero gain.',
      sourcePolicy === 'current' ? 'Raw source reads and same-analyzer current-source verification are included in query time.' : 'Immutable snapshot retrieval omits current-source eligibility and verification callbacks.',
      'OS file cache is uncontrolled; this is a shared-reader sequence, not physical-cold latency.',
      'Enriched subset and mixed-language relevance tasks do not inherit full-corpus MIRACL scores.'] };
}
try {
  for (let q = 0; q < queries.length; q++) {
    const query = queries[q]; sourceReads = 0; sourceBytes = 0; const cpu = process.cpuUsage(), begin = performance.now();
    const found = await reader.search({ text: query.text, mode: 'or', limit: resultLimit, weights: [1, 1], rankHeap: true, sourcePolicy, ...(sourcePolicy === 'current' ? { fetchSources } : {}), sourceBatch: 32 });
    const ids = found.results.map(row => row.id), scores = found.results.map(row => row.score), elapsedMs = performance.now() - begin, usedCpu = process.cpuUsage(cpu);
    if (reference) {
      const expected = reference.get(query.id);
      if (!expected || JSON.stringify(ids) !== JSON.stringify(expected.ids.slice(0, resultLimit)) || JSON.stringify(scores) !== JSON.stringify(expected.scores.slice(0, resultLimit)) || found.complete !== expected.complete)
        throw new Error('Result/score/completeness differs from reference for query ' + query.id);
    }
    samples.push({ id: query.id, language: query.language, elapsedMs, cpu: usedCpu, ids, scores, metrics: queryMetrics(query, ids),
      complete: found.complete, stats: found.stats, sourceReads, sourceBytes });
    if ((q + 1) % 25 === 0 || q + 1 === queries.length) {
      writeFileSync(join(outputDirectory, 'results.json'), JSON.stringify(report()) + '\n');
      console.log(JSON.stringify({ stage: 'queries', completed: q + 1, total: queries.length, metrics: summarizeMetrics(samples) }));
    }
  }
  const final = report(); global.gc?.(); global.gc?.(); final.memoryAfterGc = process.memoryUsage();
  writeFileSync(join(outputDirectory, 'results.json'), JSON.stringify(final) + '\n');
  console.log(JSON.stringify({ stage: 'complete', metrics: final.metrics, latency: final.latency, referenceCompared: final.referenceCompared, peakRssKiB: final.peakRssKiB }));
} finally { if (sourceFd !== null) closeSync(sourceFd); store.close(); }
