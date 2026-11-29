import { performance } from 'node:perf_hooks';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPostingGeneration, PostingReader } from '../../../dist/index.js';
import { prepareNames, prepareQuery, scorePrepared } from './model.mjs';
import { dictionaryFrom, buildDeletes, buildTrie, packDictionary, packDeletes,
  unpackDictionary, unpackDeletes } from './dictionary.mjs';
import { buildPackedTrie, encodePackedTrie, decodePackedTrie } from './packed-trie.mjs';
import { measuredReader, makeIo } from './native.mjs';
import { searchFuzzy } from './search.mjs';
import { kinds, makeCorpus, queries, generatedQueries } from './fixture.mjs';

const count = Number(process.argv[2] ?? 10000);
const repetitions = Number(process.argv[3] ?? 2);
const storage = process.argv[4] ?? 'memory';
const methodArg = process.argv[5] ?? 'lexicon,gram-union,gram-safe,delete7,trie,length-hybrid,native-hybrid,hybrid';
const methods = methodArg.split(',');
const suiteName = process.argv[6] ?? 'extended';
const limits = { probes: 100000, termTests: 400000, matchedTerms: 30000,
  candidates: 10000, sourceCandidates: 10000, cursorSteps: 1000000,
  deleteKeys: 10000, deleteReferences: 200000, trieStates: 1000000 };
const memory = () => {
  global.gc?.();
  const m = process.memoryUsage();
  return { heapUsed: m.heapUsed, rss: m.rss, external: m.external, maxRssKiB: process.resourceUsage().maxRSS };
};
const measure = (action) => {
  const cpu = process.cpuUsage(), started = performance.now(), value = action();
  const used = process.cpuUsage(cpu);
  return { value, ms: performance.now() - started, cpuMs: (used.user + used.system) / 1000, retained: memory() };
};
const rows = makeCorpus(count), source = new Map(rows.map(row => [row.id, row]));
const initialMemory = memory();
const build = measure(() => buildPostingGeneration(rows, { generation: 'fuzzy-' + count, kinds }));
let built = build.value;
delete build.value;
const indexBytes = {};
for (const [kind, pages] of built.pages) indexBytes[kind] = pages.reduce((sum, page) => sum + page.byteLength, 0);
const dictBuild = measure(() => dictionaryFrom(rows, kinds)), dictionary = dictBuild.value;
delete dictBuild.value;
const deletesBuild = measure(() => buildDeletes(dictionary)), deletes = deletesBuild.value;
delete deletesBuild.value;
const trieBuild = measure(() => buildTrie(dictionary)), trie = trieBuild.value;
delete trieBuild.value;
const packedTrieBuild = measure(() => buildPackedTrie(dictionary, kinds)), packedTrie = packedTrieBuild.value;
delete packedTrieBuild.value;
const packedTrieEncoding = measure(() => encodePackedTrie(packedTrie)), encodedTrie = packedTrieEncoding.value;
delete packedTrieEncoding.value;
const dictionaryEncoding = measure(() => packDictionary(dictionary)), packedDictionary = dictionaryEncoding.value;
delete dictionaryEncoding.value;
const deletesEncoding = measure(() => packDeletes(deletes)), packedDeletes = deletesEncoding.value;
delete deletesEncoding.value;
const startup = {};
for (const method of ['delete7', 'trie']) {
  const cpu = process.cpuUsage(), start = performance.now();
  const restored = unpackDictionary(packedDictionary);
  const extra = method === 'delete7' ? unpackDeletes(packedDeletes) : buildTrie(restored);
  const used = process.cpuUsage(cpu);
  startup[method] = { ms: performance.now() - start, cpuMs: (used.user + used.system) / 1000,
    entries: restored.length, extra: method === 'delete7' ? extra.buckets.size : extra.length };
}

{
  const start = performance.now(), cpu = process.cpuUsage();
  const restored = decodePackedTrie(encodedTrie, kinds), used = process.cpuUsage(cpu);
  startup['packed-trie'] = { ms: performance.now() - start, cpuMs: (used.user + used.system) / 1000,
    nodes: restored.offsets.length - 1, bytes: restored.byteLength };
}

let directory;
if (storage === 'file') {
  directory = await mkdtemp(join(tmpdir(), 'ssonce-fuzzy-pages-'));
  for (const [kind, pages] of built.pages) {
    await mkdir(join(directory, kind));
    for (let page = 0; page < pages.length; page++) await writeFile(join(directory, kind, String(page)), pages[page]);
  }
}
function readerFor(io) {
  if (!directory) return measuredReader(built, io);
  return new PostingReader(built.manifest, {
    async readPages(generation, kind, numbers) {
      if (generation !== built.manifest.generation) throw Error('wrong generation');
      io.calls++; io.pages += numbers.length; io.byKind[kind] = (io.byKind[kind] ?? 0) + numbers.length;
      const pages = new Map();
      await Promise.all(numbers.map(async page => {
        const bytes = await readFile(join(directory, kind, String(page)));
        io.bytes += bytes.byteLength; pages.set(page, bytes);
      }));
      return pages;
    },
  });
}
const generated = generatedQueries(rows);
const suite = [...queries, ...(suiteName === 'core' ? generated.filter(item => item.group !== 'generated-full-name' && item.group !== 'adaptive-policy') : generated)];
const prepared = rows.map(row => ({ row, names: prepareNames(row, kinds) }));
const references = [];
for (const item of suite) {
  const query = prepareQuery(item.text, item), ids = new Set();
  const start = performance.now(), cpu = process.cpuUsage();
  for (const { row, names } of prepared) if (scorePrepared(names, query)) ids.add(row.id);
  const used = process.cpuUsage(cpu);
  references.push({ ids, elapsedMs: performance.now() - start, cpuMs: (used.user + used.system) / 1000 });
}
const records = [];
const resetIo = (io) => { io.calls = 0; io.bytes = 0; io.pages = 0; io.byKind = {}; };
try {
  for (const method of methods) {
    const warmIo = makeIo(), warmReader = readerFor(warmIo);
    const warmContext = { reader: warmReader, dictionary, deletes, trie, packedTrie,
      fetchSources: async ids => ids.flatMap(id => source.has(id) ? [source.get(id)] : []) };
    for (const item of suite) await searchFuzzy(warmContext, item.text, { ...item, method, limits });
    for (const state of ['new-reader', 'warm-reader']) {
      for (let repeat = 0; repeat < repetitions; repeat++) {
        for (let position = 0; position < suite.length; position++) {
          const index = (position + repeat * 17) % suite.length, item = suite[index], reference = references[index];
          const io = state === 'new-reader' ? makeIo() : warmIo;
          const context = state === 'new-reader' ? { ...warmContext, reader: readerFor(io) } : warmContext;
          resetIo(io);
          const cpu = process.cpuUsage(), start = performance.now();
          const result = await searchFuzzy(context, item.text, { ...item, method, limits });
          const elapsedMs = performance.now() - start, used = process.cpuUsage(cpu);
          let oracleFound = 0, unsupported = 0;
          for (const match of result.allMatches) {
            if (reference.ids.has(match.id)) oracleFound++;
            else unsupported++;
          }
          if (unsupported) throw Error('verifier/oracle disagreement');
          const rank = item.target ? result.matches.findIndex(match => match.id === item.target) + 1 : 0;
          records.push({
            method, state, repeat, query: item.text, scope: item.scope, radius: item.radius, group: item.group,
            elapsedMs, cpuMs: (used.user + used.system) / 1000,
            io: { ...io, byKind: { ...io.byKind } },
            stats: { ...result.stats, caps: [...result.stats.caps] },
            complete: result.complete, oracleCount: reference.ids.size, oracleFound,
            targetInContract: item.target ? reference.ids.has(item.target) : false, targetRank: rank,
            top: result.matches.map(match => match.id),
          });
        }
      }
    }
  }
  const summary = [];
  const percentile = (values, p) => values.slice().sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)] ?? 0;
  for (const method of methods) for (const state of ['new-reader', 'warm-reader']) {
    for (const scope of ['all', 'whole', 'prefix', 'infix', 'multiword']) {
      const xs = records.filter(row => row.method === method && row.state === state && (scope === 'all' || row.scope === scope));
      const totalOracle = xs.reduce((sum, row) => sum + row.oracleCount, 0);
      summary.push({
        method, state, scope, samples: xs.length,
        latency: { p50: percentile(xs.map(row => row.elapsedMs), .5), p95: percentile(xs.map(row => row.elapsedMs), .95),
          p99: percentile(xs.map(row => row.elapsedMs), .99) },
        cpuMean: xs.reduce((sum, row) => sum + row.cpuMs, 0) / xs.length,
        pages: { p50: percentile(xs.map(row => row.io.pages), .5), p95: percentile(xs.map(row => row.io.pages), .95) },
        sourceCandidates: { p50: percentile(xs.map(row => row.stats.sourceCandidates), .5), p95: percentile(xs.map(row => row.stats.sourceCandidates), .95) },
        incomplete: xs.filter(row => !row.complete).length,
        oracleFound: xs.reduce((sum, row) => sum + row.oracleFound, 0), totalOracle,
        targetQueries: xs.filter(row => row.targetInContract).length,
        targetHits: xs.filter(row => row.targetInContract && row.targetRank > 0).length,
      });
    }
  }
  const output = {
    node: process.version, unicode: process.versions.unicode, count, repetitions, storage, suiteName, limits,
    note: 'new-reader empties library caches only; sidecar maps/typed arrays and filesystem page cache remain resident. Startup reports sidecar decoding separately. Synthetic corpus and labels do not establish human relevance. Scan control uses pre-normalized source names. The source oracle, sources and all sidecars coexist in this benchmark process; individual build deltas, not whole-process RSS, describe per-structure retention.',
    initialMemory, build, indexBytes, manifest: built.manifest, dictionary: { count: dictionary.length, build: dictBuild,
      rawBytes: packedDictionary.rawBytes, compressedBytes: packedDictionary.compressedBytes, encoding: dictionaryEncoding },
    deletes: { keys: deletes.buckets.size, references: deletes.references, build: deletesBuild, prefixLength: deletes.prefixLength,
      rawBytes: packedDeletes.rawBytes, compressedBytes: packedDeletes.compressedBytes, encoding: deletesEncoding },
    trie: { nodes: trie.length, build: trieBuild },
    packedTrie: { nodes: packedTrie.offsets.length - 1, build: packedTrieBuild,
      rawBytes: encodedTrie.rawBytes, compressedBytes: encodedTrie.compressedBytes, queryBytes: packedTrie.byteLength,
      encoding: packedTrieEncoding }, startup, after: memory(),
    scan: references.map((reference, i) => ({ query: suite[i].text, scope: suite[i].scope, radius: suite[i].radius,
      elapsedMs: reference.elapsedMs, cpuMs: reference.cpuMs, count: reference.ids.size })),
    summary, records,
  };
  console.log(JSON.stringify(output));
} finally {
  if (directory) await rm(directory, { recursive: true, force: true });
}
