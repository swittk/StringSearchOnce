import { performance } from 'node:perf_hooks';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPostingGeneration, PostingReader } from '../../../dist/index.js';
import { dictionaryFrom } from './dictionary.mjs';
import { buildPackedTrie, encodePackedTrie, decodePackedTrie } from './packed-trie.mjs';
import { makeIo } from './native.mjs';
import { searchFuzzy } from './search.mjs';
import { kinds, makeCorpus, queries, generatedQueries } from './fixture.mjs';

const count = Number(process.argv[2] ?? 1000000);
const repetitions = Number(process.argv[3] ?? 2);
const method = process.argv[4] ?? 'native-hybrid';
const rows = makeCorpus(count), byId = new Map(rows.map(row => [row.id, row]));
const memory = () => {
  global.gc?.();
  const value = process.memoryUsage();
  return { heapUsed: value.heapUsed, external: value.external, rss: value.rss, maxRssKiB: process.resourceUsage().maxRSS };
};
const sourceMemory = memory();
const buildStart = performance.now(), buildCpu = process.cpuUsage();
const built = buildPostingGeneration(rows, { generation: 'fuzzy-native-scale-' + count, kinds });
const cpu = process.cpuUsage(buildCpu);
const build = { elapsedMs: performance.now() - buildStart, cpuMs: (cpu.user + cpu.system) / 1000, memory: memory() };
const pageBytes = {};
for (const [kind, pages] of built.pages) pageBytes[kind] = pages.reduce((sum, page) => sum + page.byteLength, 0);
function makeAuxiliary() {
  const start = performance.now(), cpu = process.cpuUsage();
  const dictionary = dictionaryFrom(rows, kinds);
  const dictionaryMemory = process.memoryUsage();
  const built = buildPackedTrie(dictionary, kinds);
  const constructionMemory = process.memoryUsage();
  const builtMs = performance.now() - start, buildUsed = process.cpuUsage(cpu);
  const encodeStart = performance.now(), encoded = encodePackedTrie(built);
  const encodingMs = performance.now() - encodeStart;
  const decodeStart = performance.now(), index = decodePackedTrie(encoded, kinds);
  const startupMs = performance.now() - decodeStart;
  return { index, metrics: { nodes: index.offsets.length - 1, buildMs: builtMs,
    buildCpuMs: (buildUsed.user + buildUsed.system) / 1000, encodingMs, startupMs,
    compressedBytes: encoded.compressedBytes, rawBytes: encoded.rawBytes, queryBytes: index.byteLength,
    dictionaryMemory, constructionMemory, maxRssKiB: process.resourceUsage().maxRSS } };
}
const auxiliary = method === 'packed-hybrid' || method === 'packed-trie' ? makeAuxiliary() : undefined;
const auxiliaryMemory = memory();
const directory = await mkdtemp(join(tmpdir(), 'ssonce-fuzzy-scale-'));
const storedStart = performance.now();
for (const [kind, pages] of built.pages) {
  await mkdir(join(directory, kind));
  for (let offset = 0; offset < pages.length; offset += 16) {
    const writes = [];
    for (let page = offset; page < Math.min(pages.length, offset + 16); page++)
      writes.push(writeFile(join(directory, kind, String(page)), pages[page]));
    await Promise.all(writes);
  }
}
const persistMs = performance.now() - storedStart;
function reader(io) {
  return new PostingReader(built.manifest, {
    async readPages(generation, kind, numbers) {
      if (generation !== built.manifest.generation) throw Error('wrong generation');
      io.calls++; io.pages += numbers.length; io.byKind[kind] = (io.byKind[kind] ?? 0) + numbers.length;
      const pages = new Map();
      await Promise.all(numbers.map(async number => {
        const bytes = await readFile(join(directory, kind, String(number)));
        io.bytes += bytes.byteLength; pages.set(number, bytes);
      }));
      return pages;
    },
  });
}
const selected = new Set(['cofee', 'Alic Morgan', 'acbd', 'Silvr cof', 'ทรยแดง', 'sliver', 'cofee silvr', 'blue lamp']);
const suite = queries.filter(item => selected.has(item.text));
const generated = generatedQueries(rows, 4);
suite.push(...generated.filter(item => item.group.startsWith('generated-')).slice(0, 6));
const limits = { probes: 200000, termTests: 2000000, matchedTerms: 30000,
  candidates: 10000, sourceCandidates: 10000, cursorSteps: 2000000, trieStates: 2000000 };
const records = [];
try {
  const warmIo = makeIo(), warmReader = reader(warmIo);
  const context = {
    reader: warmReader, packedTrie: auxiliary?.index,
    fetchSources: async ids => ids.flatMap(id => byId.has(id) ? [byId.get(id)] : []),
  };
  for (const item of suite) await searchFuzzy(context, item.text, { ...item, method, limits });
  for (const state of ['new-reader', 'warm-reader']) {
    for (let repeat = 0; repeat < repetitions; repeat++) for (const item of suite) {
      const io = state === 'new-reader' ? makeIo() : warmIo;
      io.calls = 0; io.bytes = 0; io.pages = 0; io.byKind = {};
      const current = state === 'new-reader' ? { ...context, reader: reader(io) } : context;
      const started = performance.now(), cpu = process.cpuUsage();
      const result = await searchFuzzy(current, item.text, { ...item, method, limits });
      const used = process.cpuUsage(cpu);
      records.push({
        state, repeat, query: item.text, scope: item.scope, radius: item.radius,
        elapsedMs: performance.now() - started, cpuMs: (used.user + used.system) / 1000,
        io: { ...io, byKind: { ...io.byKind } },
        stats: { ...result.stats, caps: [...result.stats.caps] }, complete: result.complete,
        matches: result.allMatches.length, targetInTop10: item.target ? result.matches.some(match => match.id === item.target) : undefined,
        top: result.matches.map(match => match.id),
      });
    }
  }
  const summary = [];
  const percentile = (values, p) => values.slice().sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)] ?? 0;
  for (const state of ['new-reader', 'warm-reader']) {
    const xs = records.filter(row => row.state === state);
    summary.push({ state, samples: xs.length,
      p50Ms: percentile(xs.map(row => row.elapsedMs), .5), p95Ms: percentile(xs.map(row => row.elapsedMs), .95),
      p99Ms: percentile(xs.map(row => row.elapsedMs), .99), incomplete: xs.filter(row => !row.complete).length,
      pageP50: percentile(xs.map(row => row.io.pages), .5), pageP95: percentile(xs.map(row => row.io.pages), .95),
      sourceP50: percentile(xs.map(row => row.stats.sourceCandidates), .5), sourceP95: percentile(xs.map(row => row.stats.sourceCandidates), .95) });
  }
  console.log(JSON.stringify({
    node: process.version, unicode: process.versions.unicode, count, repetitions,
    method, sourceMemory, build, persistMs, manifest: built.manifest, pageBytes,
    auxiliary: auxiliary?.metrics, auxiliaryBytes: auxiliary?.index.byteLength ?? 0, auxiliaryMemory, finalMemory: memory(), limits, summary, records,
    note: 'Selected-query scale probe, not a full million-row relevance/oracle evaluation. Native candidate correctness is established separately by verify.mjs and lower-scale exhaustive comparisons. The optional packed mode releases its construction dictionary before measuring retained memory. new-reader empties library caches but does not flush OS filesystem caches.',
  }));
} finally { await rm(directory, { recursive: true, force: true }); }
