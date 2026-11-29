import { performance } from 'node:perf_hooks';
import { readFile } from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';
import { parseDefaultCaseFolding, canonicalCaselessText } from './casefold.mjs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { profiles, normalizeText, normalizeWithSourceMap, distance, units, runtimeSignature } from './profiles.mjs';
import { corpus, editPairs, equivalentPairs, distinctionPairs } from './fixture.mjs';

const size = Number(process.argv[2] || 100000);
const baselineFile = process.argv[3] || resolve('dist/index.js');
const { buildPostingGeneration, PostingReader } = await import(pathToFileURL(baselineFile));
const texts = corpus(size);
let checksum = 0;
function measure(run, count, rounds = 5) {
  run(); // Warm the implementation before measured samples.
  const samples = [];
  for (let round = 0; round < rounds; round++) {
    const cpuBefore = process.cpuUsage();
    const start = performance.now();
    run();
    const elapsedMs = performance.now() - start;
    const cpu = process.cpuUsage(cpuBefore);
    samples.push({ elapsedMs, cpuMs: (cpu.user + cpu.system) / 1000 });
  }
  samples.sort((a, b) => a.elapsedMs - b.elapsedMs);
  return { count, rounds, medianMs: samples[Math.floor(rounds / 2)].elapsedMs,
    maxMs: samples[samples.length - 1].elapsedMs, samples };
}
const report = { runtime: runtimeSignature(), fixture: { count: size, synthetic: true,
  purpose: 'transformation and offset cost; not an estimate of corpus retrieval relevance' },
  normalize: {}, sourceMap: {}, segmentation: {}, edits: {}, indexes: [], memory: {} };
for (const profile of profiles) {
  report.normalize[profile] = measure(() => {
    for (const text of texts) checksum += normalizeText(text, profile).length;
  }, texts.length);
}
if (process.argv[4]) {
  const bytes = await readFile(process.argv[4]);
  const mappings = parseDefaultCaseFolding(bytes.toString('utf8'));
  const serialized = Buffer.from(JSON.stringify([...mappings]));
  report.caseFoldTable = { entries: mappings.size, sourceBytes: bytes.length, serializedMappingsBytes: serialized.length, compressedMappingsBytes: deflateRawSync(serialized).length };
  report.normalize['unicode-casefold'] = measure(() => {
    for (const text of texts) checksum += canonicalCaselessText(text, mappings).length;
  }, texts.length);
}
const mapCount = Math.min(10000, texts.length);
for (const profile of ['strict', 'latin-accent', 'thai-sara-am', 'compatibility']) {
  report.sourceMap[profile] = measure(() => {
    for (let i = 0; i < mapCount; i++) checksum += normalizeWithSourceMap(texts[i], profile).points.length;
  }, mapCount, 3);
}
for (const unit of ['codepoint', 'grapheme']) {
  report.segmentation[unit] = measure(() => {
    for (const text of texts) checksum += units(text, unit).length;
  }, texts.length);
  const comparisons = 10000;
  report.edits[unit] = measure(() => {
    for (let i = 0; i < comparisons; i++) {
      const pair = editPairs[i % editPairs.length];
      checksum += distance(pair.a, pair.b, { unit });
    }
  }, comparisons);
}

// The same public builder and source callbacks are used for every profile.
// Profiles are selected for an entire experimental generation, never query-only.
const indexRows = Math.min(size, 10000);
const sourceRows = texts.slice(0, indexRows).map((text, i) =>
  ({ id: String(i).padStart(8, '0'), names: [{ kind: 'title', text }] }));
const byId = new Map(sourceRows.map(row => [row.id, row]));
for (const profile of ['strict', 'latin-accent', 'thai-sara-am', 'compatibility']) {
  const rows = sourceRows.map(row => ({ id: row.id,
    names: row.names.map(name => ({ kind: name.kind, text: normalizeText(name.text, profile) })) }));
  const start = performance.now();
  const built = buildPostingGeneration(rows, { generation: 'profile-' + profile, kinds: ['title'] });
  const buildMs = performance.now() - start;
  let pageBytes = 0;
  let pageReads = 0;
  let sourceReads = 0;
  let candidates = 0;
  const createReader = () => new PostingReader(built.manifest, {
    async readPages(_generation, kind, ids) {
      const loaded = new Map();
      for (const id of ids) {
        const bytes = built.pages.get(kind)[id];
        pageReads++; pageBytes += bytes.length;
        loaded.set(id, bytes);
      }
      return loaded;
    },
  });
  const queries = ['café', 'cafe', 'น้ำ', 'น\u0e4d้า', 'office', 'ＡＢＣ', 'หลังอาหาร', '👩', 'i\u0307'];
  const runQuery = async (reader, query) => {
    const result = await reader.search({
      text: normalizeText(query, profile), caseSensitive: true, limit: 10,
      async fetchSources(ids) {
        sourceReads++; candidates += ids.length;
        return ids.map(id => byId.get(id));
      },
      getId: row => row.id,
      getNames: row => row.names.map(name => ({ kind: name.kind, text: normalizeText(name.text, profile) })),
    });
    for (const hit of result.results) {
      assert(normalizeText(hit.object.names[0].text, profile).includes(normalizeText(query, profile)));
    }
    return result.results.length;
  };
  const runs = [];
  for (const state of ['fresh-reader', 'warm-reader']) {
    const reader = createReader();
    if (state === 'warm-reader') for (const query of queries) await runQuery(reader, query);
    for (const query of queries) {
      pageBytes = 0; pageReads = 0; sourceReads = 0; candidates = 0;
      const searchStart = performance.now();
      const results = await runQuery(state === 'fresh-reader' ? createReader() : reader, query);
      runs.push({ state, query, elapsedMs: performance.now() - searchStart, results,
        pageBytes, pageReads, sourceReads, candidates });
    }
  }
  let compressedBytes = 0;
  for (const pages of built.pages.values()) for (const page of pages) compressedBytes += page.length;
  const keys = new Set();
  for (const row of rows) keys.add(row.names[0].text);
  report.indexes.push({ profile, rows: indexRows, buildMs, compressedBytes,
    uniqueWholeNames: keys.size, runs,
    foldedEquivalences: equivalentPairs.filter(pair => normalizeText(pair.a, profile) === normalizeText(pair.b, profile)).map(pair => pair.label),
    collapsedDistinctions: distinctionPairs.filter(pair => normalizeText(pair.a, profile) === normalizeText(pair.b, profile)).map(pair => pair.label) });
}
report.memory = { ...process.memoryUsage(), peakRssKiB: process.resourceUsage().maxRSS,
  note: 'Includes retained synthetic inputs and sequential experimental generations, not isolated per-profile peak memory.' };
report.checksum = checksum;
console.log(JSON.stringify(report, null, 2));
