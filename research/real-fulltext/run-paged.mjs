import { readFileSync, writeFileSync, openSync, closeSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileByteStore, PageCache, writeAll } from './paged-storage.mjs';
import { pagedFiles } from './convert-paged.mjs';
import { PagedTextReader } from './paged.mjs';
import { sourceFile } from './paged-source.mjs';
import { queryMetrics } from './metrics.mjs';
const [profileDirectory, indexDirectory, outputDirectory, sourceOffsets, algorithm = 'blockmax'] = process.argv.slice(2);
mkdirSync(outputDirectory, { recursive: true });
const allQueries = JSON.parse(readFileSync(join(profileDirectory, 'queries.json')));
const perLanguage = Number(process.env.TEXT_PER_LANGUAGE ?? 0), count = Number(process.env.TEXT_QUERY_COUNT ?? allQueries.length);
const queries = [], counts = {};
for (const query of allQueries) {
  if (queries.length === count) break;
  if (perLanguage && (counts[query.language] ?? 0) >= perLanguage) continue;
  counts[query.language] = (counts[query.language] ?? 0) + 1; queries.push(query);
}
const resultLimit = Number(process.env.TEXT_RESULT_LIMIT ?? 100), repetitions = Number(process.env.TEXT_REPETITIONS ?? 1);
const sourcePolicy = process.env.TEXT_SOURCE_POLICY ?? 'current';
let reference = null;
if (process.env.TEXT_REFERENCE_RESULTS) {
  const report = JSON.parse(readFileSync(process.env.TEXT_REFERENCE_RESULTS));
  if (!Array.isArray(report?.samples))
    throw new Error('TEXT_REFERENCE_RESULTS requires run-queries.mjs results.json with a samples array');
  reference = new Map(report.samples.map(sample => [sample.id, sample]));
}
function reportedMetrics(value) {
  if (resultLimit >= 100) return value;
  const { recall100, ...rest } = value;
  return { ...rest, recallAtRetrievedLimit: recall100 };
}
const implementation = {};
for (const name of ['paged.mjs', 'paged-storage.mjs', 'query-inflater.mjs', 'packed.mjs', 'index.mjs', 'analyzer.mjs', 'run-paged.mjs', 'owned-resources.mjs'])
  implementation[name] = createHash('sha256').update(readFileSync(new URL(name, import.meta.url))).digest('hex');
const statsSum = {}, times = [], cpuStart = process.cpuUsage(), start = performance.now();
const output = openSync(join(outputDirectory, 'samples.jsonl'), 'w');
global.gc?.(); global.gc?.();
const nativeMemory = () => { try { return readFileSync('/proc/self/smaps_rollup', 'utf8'); } catch { return null; } };
const nativeBefore = nativeMemory();
try { writeFileSync(join(outputDirectory, 'smaps-before.txt'), readFileSync('/proc/self/smaps')); } catch {}
const before = process.memoryUsage(), manifest = JSON.parse(readFileSync(join(indexDirectory, 'manifest.json')));
const corpus = JSON.parse(readFileSync(join(profileDirectory, 'manifest.json')));
if (manifest.provenance.corpus.documentFileSha256 !== corpus.documentFileSha256) throw new Error('Index and sources belong to different corpora');
const readSlabBytes = Number(process.env.TEXT_READ_SLAB_BYTES ?? 0);
const cache = new PageCache(Number(process.env.TEXT_CACHE_BYTES ?? 4 * 1024 * 1024)), store = fileByteStore(indexDirectory, pagedFiles, { readSlabBytes });
const reuseRawBuffer = process.env.TEXT_RAW_SCRATCH !== '0';
const reader = new PagedTextReader(manifest, store, { cache, reuseRawBuffer });
const source = sourcePolicy === 'current' ? sourceFile(join(profileDirectory, 'docs.jsonl'), sourceOffsets) : null;
const opened = process.memoryUsage(); global.gc?.(); global.gc?.(); const idle = process.memoryUsage();
let completed = 0, metrics = { ndcg10: 0, recall100: 0, mrr10: 0, precision10: 0 }, maxActive = 0;
try {
  for (let repetition = 0; repetition < repetitions; repetition++) for (const query of queries) {
    const begin = performance.now(), used = process.cpuUsage(), ioBefore = source ? { ...source.stats } : null;
    if (process.env.TEXT_COLD_READER === '1') reader.clear();
    const found = await reader.search({ text: query.text, mode: 'or', limit: resultLimit, weights: [1, 1],
      sourceBatch: 32, algorithm, sourcePolicy, ...(source ? { fetchSources: source.fetch } : {}) });
    const elapsedMs = performance.now() - begin, cpu = process.cpuUsage(used);
    const ids = found.results.map(row => row.id), scores = found.results.map(row => row.score);
    if (reference) {
      const expected = reference.get(query.id);
      if (JSON.stringify(ids) !== JSON.stringify(expected.ids.slice(0, resultLimit)) ||
          JSON.stringify(scores) !== JSON.stringify(expected.scores.slice(0, resultLimit)) || found.complete !== expected.complete)
        throw new Error('Result/score/completeness differs for ' + query.id);
    }
    const quality = queryMetrics(query, ids);
    for (const key of Object.keys(metrics)) metrics[key] += quality[key];
    for (const [key, value] of Object.entries(found.stats)) {
      const previous = statsSum[key] ?? 0;
      statsSum[key] = key === 'maxRawBytes' || key === 'rawScratchPeakBytes'
        ? Math.max(previous, value) : previous + value;
    }
    maxActive = Math.max(maxActive, found.stats.activeBlockBytes);
    const sample = { id: query.id, language: query.language, repetition, elapsedMs, cpu,
      ids, scores, complete: found.complete, metrics: reportedMetrics(quality), stats: found.stats, memory: process.memoryUsage(),
      sourceReads: source ? source.stats.reads - ioBefore.reads : 0, sourceBytes: source ? source.stats.bytes - ioBefore.bytes : 0 };
    writeAll(output, Buffer.from(JSON.stringify(sample) + '\n')); times.push(elapsedMs); completed++;
    if (completed % 10 === 0) console.log(JSON.stringify({ completed, planned: queries.length * repetitions, lastMs: elapsedMs }));
  }
  const nativeAfter = nativeMemory(); const after = process.memoryUsage(); global.gc?.(); global.gc?.(); const settled = process.memoryUsage(), cacheBytes = cache.retained;
  reader.clear(); global.gc?.(); global.gc?.(); const evicted = process.memoryUsage(), nativeEvicted = nativeMemory();
  try { writeFileSync(join(outputDirectory, 'smaps-evicted.txt'), readFileSync('/proc/self/smaps')); } catch {}
  times.sort((a, b) => a - b);
  for (const key of Object.keys(metrics)) metrics[key] /= completed || 1;
  const report = { node: process.version, implementation, algorithm, sourcePolicy, resultLimit, repetitions, perLanguage: counts,
    readSlabBytes, readAllocations: { ...store.allocationStats }, reuseRawBuffer,
    samples: completed, allQueries: allQueries.length, referenceCompared: reference ? completed : 0,
    latency: { p50: times[Math.ceil(times.length * 0.5) - 1], p95: times[Math.ceil(times.length * 0.95) - 1],
      max: times.at(-1), state: process.env.TEXT_COLD_READER === '1' ? 'evicted reader per query; OS cache uncontrolled' : 'shared reader sequence; OS cache uncontrolled' },
    metrics: reportedMetrics(metrics), statsSum, maxActiveBlockBytes: maxActive, cacheBytes, memory: { before, opened, idle, after, settled, evicted },
    native: { before: nativeBefore, after: nativeAfter, evicted: nativeEvicted },
    peakRssKiB: process.resourceUsage().maxRSS, totalMs: performance.now() - start, cpu: process.cpuUsage(cpuStart),
    manifest, corpus, limitations: ['Reference result/query fixtures are harness-owned and loaded before baseline.',
      'Source records are fetched from JSONL using a disk-backed ordinal-offset adapter.',
      'Idle and peak memory are separate; OS file cache is not included in JS/external counters.',
      'Read allocation counters are cumulative backing requests; activeSlabBytes is the current store-owned slab, released on close; returned views can outlive it.',
      'Read slabs are per store; this single-index experiment does not establish a shared multi-index budget.',
      'Raw scratch, when enabled, is owned by each active query; rawScratchPeakBytes is separate from activeBlockBytes and remains inside process memory measurements.',
      'This is a paged research reader, not a production FTS or update API.'] };
  writeFileSync(join(outputDirectory, 'results.json'), JSON.stringify(report) + '\n'); console.log(JSON.stringify(report));
} finally { closeSync(output); source?.close(); store.close(); }
