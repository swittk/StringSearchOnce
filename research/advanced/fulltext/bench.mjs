import { performance } from 'node:perf_hooks';
import { openSync, closeSync, readSync, writeSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { buildIndex, TextReader, fileStore, memoryStore, restoreIndex, tokenize } from './index.mjs';
import { PackedTextReader } from './packed.mjs';
import { buildChunkedIndex } from './chunked.mjs';
import { makeCorpus, queries } from './fixture.mjs';

const [command = 'bench', countText = '10000', variant = 'positions', directory = '.', adapter = 'file'] = process.argv.slice(2);
const count = Number(countText), analyzer = variant.includes('whitespace') ? 'whitespace' : 'segment';
const positions = !variant.startsWith('frequency'), rows = makeCorpus(count, { sections: variant.includes('long') ? 10 : 1 });
mkdirSync(directory, { recursive: true });
function save(name, object) { writeFileSync(join(directory, name), JSON.stringify(object) + '\n'); }
if (command === 'export') {
  const fd = openSync(join(directory, 'corpus-' + count + '.jsonl'), 'w');
  for (const row of rows) writeSync(fd, JSON.stringify({ ...row,
    segmentedTitle: tokenize(row.title).join(' '), segmentedBody: tokenize(row.body).join(' ') }) + '\n');
  closeSync(fd); save('queries.json', queries.map(query => ({ ...query, tokens: tokenize(query.text) })));
  console.log(JSON.stringify({ exported: rows.length, node: process.version, icu: process.versions.icu }));
  process.exit(0);
}
let sourceBytes = 0;
for (const row of rows) sourceBytes += Buffer.byteLength(row.title) + Buffer.byteLength(row.body);
const byId = new Map(rows.map(row => [row.id, row])), sourceOffsets = new Map();
const sourceFile = join(directory, 'sources-' + count + '-' + variant + '.jsonl');
const writeFd = openSync(sourceFile, 'w'), corpusHasher = createHash('sha256'); let sourceOffset = 0, hashedRows = 0;
corpusHasher.update('[');
for (const row of rows) {
  const serialized = JSON.stringify(row);
  if (hashedRows++) corpusHasher.update(','); corpusHasher.update(serialized);
  const bytes = Buffer.from(serialized + '\n');
  sourceOffsets.set(row.id, [sourceOffset, bytes.length]); let written = 0;
  while (written < bytes.length) written += writeSync(writeFd, bytes, written, bytes.length - written);
  sourceOffset += bytes.length;
}
closeSync(writeFd); corpusHasher.update(']'); const corpusHash = corpusHasher.digest('hex');
const sourceFd = openSync(sourceFile, 'r'), sourceIO = { reads: 0, bytes: 0 };
async function fetchSources(ids) {
  if (adapter === 'memory') return ids.map(id => byId.get(id));
  const values = [];
  for (const id of ids) {
    const [offset, size] = sourceOffsets.get(id), bytes = Buffer.allocUnsafe(size); let read = 0;
    while (read < size) read += readSync(sourceFd, bytes, read, size - read, offset + read);
    sourceIO.reads++; sourceIO.bytes += size; values.push(JSON.parse(bytes));
  }
  return values;
}
global.gc?.();
const memoryBefore = process.memoryUsage(), cpuBefore = process.cpuUsage(), buildStart = performance.now();
const builder = variant.includes('chunked') ? buildChunkedIndex : buildIndex;
let built = builder(rows, { positions, analyzer });
const buildMs = performance.now() - buildStart, buildCpu = process.cpuUsage(cpuBefore), buildMemory = process.memoryUsage(), buildPeakRssKiB = process.resourceUsage().maxRSS;
const buildStats = built.stats, metadataBytes = built.metadataBytes;
writeFileSync(join(directory, 'metadata-' + count + '-' + variant + '.bin'), metadataBytes);
const store = adapter === 'file' ? fileStore(join(directory, 'postings-' + count + '-' + variant + '.bin'), built.pages) : memoryStore(built.pages);
const restored = restoreIndex(metadataBytes);
built = null; global.gc?.();
const Reader = variant.includes('packed') ? PackedTextReader : TextReader;
const reader = new Reader(restored, store);
const retainedBeforeQueries = process.memoryUsage(), samples = [];
function percentile(values, percentage) {
  const sorted = values.slice().sort((a, b) => a - b); return sorted[Math.max(0, Math.ceil(sorted.length * percentage) - 1)];
}
function quality(query, results) {
  if (query.relevantTopic === undefined) return undefined;
  let relevant = 0, dcg = 0, ideal = 0;
  for (let i = 0; i < 10; i++) {
    const row = byId.get(results[i]?.id);
    const grade = row?.topic === query.relevantTopic ? 3 : row?.secondary === query.relevantTopic ? 1 : 0;
    if (grade === 3) relevant++;
    dcg += (2 ** grade - 1) / Math.log2(i + 2); ideal += 7 / Math.log2(i + 2);
  }
  return { precisionAt10: relevant / 10, ndcgAt10: dcg / ideal };
}
async function measure(query, state, repetition) {
  sourceIO.reads = 0; sourceIO.bytes = 0;
  const cpu = process.cpuUsage(), start = performance.now();
  const result = await reader.search({ ...query, limit: 10, fetchSources, sourceBatch: 16, earlyPositions: variant.includes('first'), rankHeap: variant.includes('heap') });
  const elapsedMs = performance.now() - start, used = process.cpuUsage(cpu);
  samples.push({ query: query.name, state, repetition, elapsedMs, cpuMs: (used.user + used.system) / 1000,
    ...result.stats, sourceReads: sourceIO.reads, sourceBytes: sourceIO.bytes, complete: result.complete,
    hits: result.results.length, ids: result.results.map(row => row.id), quality: quality(query, result.results) });
}
try {
  for (const query of queries) {
    reader.clear(); await measure(query, 'fresh-reader', 0);
    const repetitions = Number(process.env.TEXT_REPEATS ?? 3);
    for (let repetition = 0; repetition < repetitions; repetition++) await measure(query, 'warm-repeat', repetition);
  }
  global.gc?.();
  const summaries = [];
  for (const state of ['fresh-reader', 'warm-repeat']) {
    const selected = samples.filter(sample => sample.state === state);
    summaries.push({ state, samples: selected.length,
      elapsed: { p50: percentile(selected.map(s => s.elapsedMs), 0.5), p95: percentile(selected.map(s => s.elapsedMs), 0.95), max: Math.max(...selected.map(s => s.elapsedMs)) },
      cpuMs: selected.reduce((sum, sample) => sum + sample.cpuMs, 0),
      pageBytes: selected.reduce((sum, sample) => sum + sample.bytes, 0),
      sourceBytes: selected.reduce((sum, sample) => sum + sample.sourceBytes, 0) });
  }
  const report = { base: '28099177afc789b322c203d33673b2668390c31f', implementationHash: createHash('sha256').update(readFileSync(new URL('./index.mjs', import.meta.url))).update(readFileSync(new URL('./packed.mjs', import.meta.url))).update(readFileSync(new URL('./chunked.mjs', import.meta.url))).digest('hex'), count, variant, adapter, sections: variant.includes('long') ? 10 : 1,
    node: process.version, icu: process.versions.icu, unicode: process.versions.unicode,
    corpusHash, sourceBytes,
    build: { ...buildStats, wallMs: buildMs, cpuMs: (buildCpu.user + buildCpu.system) / 1000,
      memoryBefore, memoryAfter: buildMemory, retainedBeforeQueries, peakRssKiB: buildPeakRssKiB },
    retainedAfterQueries: process.memoryUsage(), processPeakRssKiB: process.resourceUsage().maxRSS, cacheEstimate: reader.retained, summaries, samples,
    limitations: ['Generated topic relevance is not real-world search quality.', 'Fresh reader clears decoded pages only; OS file cache is uncontrolled.',
      'All term postings are read and all candidate scores accumulated; no top-k pruning.', 'Sources and generation metadata remain resident in this harness.',
      'Source matches are rechecked; BM25 corpus statistics and scores describe the immutable snapshot.'] };
  save('bench-' + count + '-' + variant + '-' + adapter + '.json', report);
  console.log(JSON.stringify({ count, variant, adapter, build: { ...buildStats, wallMs: buildMs }, summaries }));
} finally { closeSync(sourceFd); store.close?.(); }
