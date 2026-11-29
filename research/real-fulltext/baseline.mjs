import { createReadStream, readFileSync, writeFileSync, mkdirSync, openSync, closeSync, readSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { compileAnalyzer } from './analyzer.mjs';
import { buildChunkedIndex } from './chunked.mjs';
import { fileStore, restoreIndex } from './index.mjs';
import { PackedTextReader } from './packed.mjs';
import { queryMetrics, summarizeMetrics } from './metrics.mjs';
import { jsonLines } from './io.mjs';
const [profileDirectory, outputDirectory, variant = 'frequency', kind = 'intl-word'] = process.argv.slice(2);
mkdirSync(outputDirectory, { recursive: true });
const corpus = JSON.parse(readFileSync(join(profileDirectory, 'manifest.json'))), queries = JSON.parse(readFileSync(join(profileDirectory, 'queries.json')));
const analyzed = join(profileDirectory, 'analyzed', kind), tokenManifest = JSON.parse(readFileSync(join(analyzed, 'manifest.json'))), analyzer = tokenManifest.analyzer;
compileAnalyzer(analyzer);
const offsets = [], sizes = [], hash = createHash('sha256'); let offset = 0;
for await (const line of createInterface({ input: createReadStream(join(profileDirectory, 'docs.jsonl')), crlfDelay: Infinity })) {
  const size = Buffer.byteLength(line) + 1; offsets.push(offset); sizes.push(size); offset += size; hash.update(line + '\n');
}
const corpusHash = hash.digest('hex');
if (corpus.documentFileSha256 !== corpusHash || tokenManifest.sourceDocumentSha256 !== corpusHash) throw new Error('Corpus/analyzer export fingerprint mismatch');
function* input() { for (const row of jsonLines(join(analyzed, 'tokens.jsonl'))) yield { id: row.id, title: row.titleTokens, body: row.bodyTokens }; }
global.gc?.(); const memoryBefore = process.memoryUsage(), cpuBefore = process.cpuUsage(), started = performance.now();
console.log(JSON.stringify({ stage: 'build-start', documents: corpus.documents, variant, analyzer, corpusHash }));
let built = buildChunkedIndex(input(), { positions: variant !== 'frequency', analyzer, preAnalyzed: true });
const build = { ...built.stats, wallMs: performance.now() - started, cpu: process.cpuUsage(cpuBefore), memoryBefore, memoryAfter: process.memoryUsage(), peakRssKiB: process.resourceUsage().maxRSS };
writeFileSync(join(outputDirectory, 'metadata.bin'), built.metadataBytes);
const store = fileStore(join(outputDirectory, 'postings.bin'), built.pages), index = restoreIndex(built.metadataBytes);
built = null; global.gc?.(); global.gc?.();
writeFileSync(join(outputDirectory, 'build.json'), JSON.stringify({ corpus, corpusHash, tokenManifest, variant, build }) + '\n');
console.log(JSON.stringify({ stage: 'build-complete', build }));
const sourceFd = openSync(join(profileDirectory, 'docs.jsonl'), 'r');
let sourceReads = 0, sourceBytes = 0;
async function fetchSources(ids) {
  const result = [];
  for (const id of ids) {
    const ordinal = Number(id), bytes = Buffer.allocUnsafe(sizes[ordinal]); let received = 0;
    while (received < bytes.length) received += readSync(sourceFd, bytes, received, bytes.length - received, offsets[ordinal] + received);
    sourceReads++; sourceBytes += bytes.length; result.push(JSON.parse(bytes));
  }
  return result;
}
const reader = new PackedTextReader(index, store, { cacheBytes: Number(process.env.TEXT_CACHE_BYTES ?? 4194304) });
const samples = [];
try {
  for (let q = 0; q < queries.length; q++) {
    const query = queries[q]; sourceReads = 0; sourceBytes = 0; const cpu = process.cpuUsage(), begin = performance.now();
    const found = await reader.search({ text: query.text, mode: 'or', limit: 100, weights: [1, 1], rankHeap: true, fetchSources, sourceBatch: 32 });
    const ids = found.results.map(row => row.id);
    samples.push({ id: query.id, language: query.language, elapsedMs: performance.now() - begin, cpu: process.cpuUsage(cpu), ids,
      scores: found.results.map(row => row.score), metrics: queryMetrics(query, ids), complete: found.complete, stats: found.stats, sourceReads, sourceBytes });
    if ((q + 1) % 25 === 0 || q + 1 === queries.length) {
      const progress = { stage: 'queries', completed: q + 1, total: queries.length, metrics: summarizeMetrics(samples) };
      console.log(JSON.stringify(progress)); writeFileSync(join(outputDirectory, 'progress.json'), JSON.stringify(progress) + '\n');
    }
  }
  const perLanguage = {};
  for (const language of new Set(samples.map(sample => sample.language))) perLanguage[language] = summarizeMetrics(samples.filter(sample => sample.language === language));
  const times = samples.map(sample => sample.elapsedMs).sort((a, b) => a - b);
  const report = { corpus, corpusHash, tokenManifest, analyzer, variant, node: process.version, build, samples,
    metrics: summarizeMetrics(samples), perLanguage, incompleteQueries: samples.filter(sample => !sample.complete).length,
    latency: { state: 'shared-reader-sequence', samples: samples.length, p50: times[Math.ceil(times.length * 0.5) - 1], p95: times[Math.ceil(times.length * 0.95) - 1] },
    memoryAfterQueries: process.memoryUsage(), peakRssKiB: process.resourceUsage().maxRSS, retainedCacheBytes: reader.retained,
    limitations: ['All query IDs are included, including zero hits; unjudged documents count as nonrelevant.',
      'Binary relevance uses each query original relevant count, including missing corpus positives.',
      'Index build consumes shared analyzed tokens; shared tokenization cost is separate.',
      'Sources are rechecked through actual file reads; source documents are not retained in memory.',
      'The OS page cache is uncontrolled; sequential-query latency is exploratory, not physical-cold latency.',
      'Only a complete corpus with all dev queries supports that corpus evaluation; enriched subsets are separate tasks.'] };
  writeFileSync(join(outputDirectory, 'results.json'), JSON.stringify(report) + '\n');
  console.log(JSON.stringify({ stage: 'complete', metrics: report.metrics, latency: report.latency, incompleteQueries: report.incompleteQueries }));
} finally { closeSync(sourceFd); store.close(); }
