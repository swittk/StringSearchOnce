import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { analyzerProfile, tokenize } from './analyzer.mjs';
import { jsonLines } from './io.mjs';
import { buildSpillIndex } from './spill.mjs';
import { restoreIndex, openPageFile } from './index.mjs';
import { PackedTextReader } from './packed.mjs';
import { WandTextReader, BlockWandTextReader } from './wand.mjs';
import { prepareOracle, oracle } from './oracle.mjs';
const [profileDirectory, outputDirectory, count = '1000'] = process.argv.slice(2);
mkdirSync(outputDirectory, { recursive: true });
const corpus = JSON.parse(readFileSync(join(profileDirectory, 'manifest.json'))), analyzer = analyzerProfile(), rows = [];
// Cohort selection uses evaluation metadata; the index still receives only id/title/body.
const languages = Object.keys(corpus.quotas ?? { [corpus.language ?? 'unlabeled']: 0 }).sort();
const target = Math.min(Number(count), corpus.documents), buckets = new Map(languages.map(language => [language, []])), rowLanguage = new Map();
const quotas = new Map(languages.map((language, n) => [language, Math.floor(target / languages.length) + Number(n < target % languages.length)]));
const identityPath = join(profileDirectory, 'identity.jsonl'), identities = existsSync(identityPath) ? jsonLines(identityPath) : null;
let picked = 0;
try {
  for (const row of jsonLines(join(profileDirectory, 'docs.jsonl'))) {
    const identity = identities?.next().value, language = identity?.language ?? languages[0];
    if (identity) assert.equal(identity.id, row.id);
    const bucket = buckets.get(language);
    if (bucket.length < quotas.get(language)) { bucket.push(row); rowLanguage.set(row.id, language); if (++picked === target) break; }
  }
} finally { identities?.return(); }
assert.equal(picked, target);
for (let i = 0; rows.length < target; i++) for (const language of languages) if (buckets.get(language)[i]) rows.push(buckets.get(language)[i]);
const sourceLanguageCounts = Object.fromEntries(languages.map(language => [language, buckets.get(language).length])), probeSourceLanguageCounts = {}, probeQueryLanguageCounts = {};
let activeProbeLanguage;
const previous = new Map(rows.map(row => [row.id, row]));
const updated = rows.filter((row, n) => n % 53 !== 0).map((row, n) => n % 97 === 0 ? { ...row, body: rows[(n + 37) % rows.length].body } : row);
for (let i = 0; i < 13; i++) updated.push({ ...rows[(i * 41) % rows.length], id: 'inserted-' + i });
const current = new Map(updated.map(row => [row.id, row]));
const requests = [], seen = new Set();
function add(tokens, mode, slop, category) {
  if (!tokens.length) return;
  const text = tokens.join(' '), key = mode + ':' + slop + ':' + text;
  if (seen.has(key) || JSON.stringify(tokenize(text, analyzer)) !== JSON.stringify(tokens)) return;
  seen.add(key); requests.push({ text, mode, slop, category, weights: [1, 1] });
  probeQueryLanguageCounts[activeProbeLanguage] = (probeQueryLanguageCounts[activeProbeLanguage] ?? 0) + 1;
}
for (let i = 0; i < Math.min(rows.length, 150); i += 5) {
  const title = tokenize(rows[i].title, analyzer), body = tokenize(rows[i].body, analyzer);
  const language = rowLanguage.get(rows[i].id); activeProbeLanguage = language; probeSourceLanguageCounts[language] = (probeSourceLanguageCounts[language] ?? 0) + 1;
  if (body.length >= 5) {
    add(body.slice(0, 3), 'phrase', 0, 'real-adjacent');
    add(body.slice(0, 3).reverse(), 'phrase', 0, 'reversed');
    add([body[0], body[2], body[4]], 'near', 2, 'ordered-gap');
    add([body[0], body[0]], 'phrase', 0, 'repeated-token');
    add(body.slice(0, 4), 'or', 0, 'natural-token-or');
    if (title.length) add([title[title.length - 1], body[0]], 'phrase', 0, 'field-boundary');
  }
}
const summaries = [], retained = [];
function compare(actual, expected, context) {
  assert.deepEqual(actual.map(row => row.id), expected.map(row => row.id), context);
  for (let i = 0; i < actual.length; i++) assert(Math.abs(actual[i].score - expected[i].score) < 1e-10, context + ' score');
}
try {
  for (const [generation, source] of [['before', rows], ['after', updated]]) {
    const scan = prepareOracle(source, analyzer), fetchSources = async ids => ids.flatMap(id => {
      const value = (generation === 'before' ? previous : current).get(id); return value ? [value] : [];
    });
    for (const positions of [false, true]) {
      const started = performance.now(), directory = join(outputDirectory, generation + (positions ? '-positions' : '-frequency'));
      const built = buildSpillIndex(source, { directory, positions, analyzer, compressRuns: false, pendingRowBudget: 10000 });
      const index = restoreIndex(built.metadataBytes), store = openPageFile(built.postingsPath, index.pageSizes), reader = new PackedTextReader(index, store);
      retained.push({ generation, positions, index, store, reader });
      const samples = [];
      for (const request of requests) {
        const expected = oracle(scan, { ...request, limit: 100 }), start = performance.now();
        const actual = await reader.search({ ...request, limit: 100, rankHeap: true, fetchSources, sourceBatch: 16 });
        compare(actual.results, expected, generation + '/' + positions + '/' + request.category);
        samples.push({ category: request.category, mode: request.mode, elapsedMs: performance.now() - start, matches: expected.length, stats: actual.stats });
      }
      summaries.push({ generation, positions, documents: source.length, build: built.stats, wallMs: performance.now() - started, samples });
    }
  }
  // A pinned old generation keeps its own BM25 statistics; current-source verification only admits eligible matching rows.
  const old = retained.find(value => value.generation === 'before' && value.positions), scan = prepareOracle(rows, analyzer);
  let eligibilityChecks = 0;
  for (const Reader of [PackedTextReader, WandTextReader, BlockWandTextReader]) {
    const reader = new Reader(old.index, old.store);
    for (const request of requests.filter(request => request.mode === 'or')) {
      const tokens = new Set(tokenize(request.text, analyzer));
      const eligible = oracle(scan, request).filter(hit => {
        const row = current.get(hit.id); return row && ['title', 'body'].some(field => tokenize(row[field], analyzer).some(token => tokens.has(token)));
      }).slice(0, 15);
      const actual = await reader.search({ ...request, limit: 15, rankHeap: true, sourceBatch: 5,
        fetchSources: async ids => ids.flatMap(id => current.has(id) ? [current.get(id)] : []) });
      compare(actual.results, eligible, 'current-source eligibility'); eligibilityChecks++;
    }
  }
  const report = { corpus, analyzer, sourceLanguageCounts, probeSourceLanguageCounts, probeQueryLanguageCounts,
    selection: 'Balanced language quotas selected from evaluation sidecar; round-robin fixture order; labels excluded from core records',
    sourceDocuments: rows.length, afterDocuments: updated.length, probes: requests.length, eligibilityChecks, summaries,
    passed: true, notes: [
      'Queries are controlled capability probes derived from actual corpus passages, not additional human relevance judgments.',
      'Phrase/proximity scans independently preserve repeated positions and field boundaries.',
      'Both generations are complete rebuilds; this does not implement or claim an incremental update service.',
      'Publishing the new generation updates document frequency, length statistics, positions, deletions, and additions together.',
      'A pinned old generation can reject stale source matches; newly added terms/documents require the new generation.',
      'Small probe timing includes memory-backed source callbacks and is not a disk-serving latency benchmark.' ] };
  writeFileSync(join(outputDirectory, 'results.json'), JSON.stringify(report) + '\n');
  console.log(JSON.stringify({ passed: true, sourceLanguageCounts, probeSourceLanguageCounts, probeQueryLanguageCounts, sourceDocuments: rows.length, afterDocuments: updated.length, probes: requests.length, eligibilityChecks }));
} finally { for (const value of retained) value.store.close(); }
