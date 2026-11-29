import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { variants, modes } from './variants.mjs';
import { kinds, catalog, token, readerState, signature, counters, delta } from './fixture.mjs';

const count = Number(process.argv[2] ?? '100000');
const repetitions = Number(process.argv[3] ?? '3');
const sourceDelayMs = Number(process.argv[4] ?? '0');
assert(Number.isSafeInteger(count) && count > 0);
assert(Number.isSafeInteger(repetitions) && repetitions > 0);
assert(Number.isFinite(sourceDelayMs) && sourceDelayMs >= 0);
const bundle = await variants();
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
async function settledMemory() {
  for (let i = 0; i < 3; i++) { global.gc?.(); await new Promise(resolve => setImmediate(resolve)); }
  return { ...process.memoryUsage(), processHighWaterRss: process.resourceUsage().maxRSS * 1024 };
}
try {
  const rows = catalog(count), byId = new Map(rows.map(row => [row.id, row]));
  const fixtureHash = createHash('sha256');
  for (const row of rows) fixtureHash.update(JSON.stringify(row)).update('\n');
  const beforeBuild = await settledMemory();
  let began = performance.now();
  const native = bundle.core.buildPostingGeneration(rows, { generation: 'routing-catalog-' + count, kinds });
  const nativeBuildMs = performance.now() - began;
  began = performance.now();
  const fuzzy = bundle.apis.baseline.buildFuzzyIndex(rows, native.manifest);
  const fuzzyBuildMs = performance.now() - began;
  const afterBuild = await settledMemory();
  const sidecarCompressedBytes = fuzzy.pages.reduce((n, bytes) => n + bytes.length, 0);
  const nativeBytes = [...native.pages.values()].reduce((n, pages) =>
    n + pages.reduce((total, bytes) => total + bytes.length, 0), 0);
  const rareIndex = Math.min(25, count - 1), rare = token(rareIndex), rareId = rows[rareIndex].id;
  const replace = (text, at) => text.slice(0, at) + (text[at] === 'z' ? 'q' : 'z') + text.slice(at + 1);
  const rareOne = replace(rare, 3), rareTwo = replace(replace(rare, 2), 6);
  const queries = [
    { label: 'ordinary-filled-fallback', options: { text: 'coffee', activation: 'underfilled' } },
    { label: 'ordinary-only-disabled', options: { text: 'coffee', activation: 'off' } },
    { label: 'zero-edit-selective', expectedId: rareId, options: { text: rare, radius: 0 } },
    { label: 'rare-whole-radius1', expectedId: rareId, options: { text: rareOne, scope: 'whole', radius: 1 } },
    { label: 'rare-whole-radius2', expectedId: rareId, options: { text: rareTwo, scope: 'whole', radius: 2 } },
    { label: 'rare-whole-levenshtein', expectedId: rareId,
      options: { text: rareOne, scope: 'whole', radius: 1, metric: 'levenshtein' } },
    { label: 'rare-prefix-radius1', expectedId: rareId,
      options: { text: replace(rare.slice(0, 7), 3), scope: 'prefix', radius: 1 } },
    { label: 'rare-infix-radius1', expectedId: rareId,
      options: { text: replace(rare.slice(1, 9), 3), scope: 'infix', radius: 1 } },
    { label: 'rare-multiword-radius1', expectedId: rareId,
      options: { text: rareOne + ' grin', scope: 'multiword', radius: 1 } },
    { label: 'rare-case-sensitive-name', expectedId: rareId,
      options: { text: 'silver ' + rare + ' coffee grinder', scope: 'whole', radius: 1, caseSensitive: true } },
    { label: 'common-whole-radius1', options: { text: 'cofee', scope: 'whole', radius: 1 } },
    { label: 'common-prefix-radius1', options: { text: 'cof', scope: 'prefix', radius: 1 } },
    { label: 'common-multiword-radius2', options: { text: 'cofee grindr', scope: 'multiword', radius: 2 } },
    { label: 'multilingual-latin-accent', options: { text: 'Cafè', scope: 'whole', radius: 1, caseSensitive: true } },
    { label: 'multilingual-thai-edit', options: { text: 'โคไฟ', scope: 'whole', radius: 1 } },
    { label: 'short-infix-state-budget', options: { text: 'qz', scope: 'infix', radius: 1, maxStates: 10000 } },
    { label: 'common-source-budget', options: { text: 'cofee', scope: 'whole', radius: 1, maxSourceCandidates: 1000 } },
    { label: 'broad-key-budget', options: { text: 'c', scope: 'prefix', radius: 2, maxTermKeys: 20 } },
    { label: 'absent-selective', empty: true,
      options: { text: 'neverpresentxxxxxxxxxxxx', scope: 'whole', radius: 2 } },
  ];
  const samples = [], opens = [], semanticComparisons = [];
  for (let queryNumber = 0; queryNumber < queries.length; queryNumber++) {
    const query = queries[queryNumber], rotation = queryNumber % modes.length;
    // Rotate policy order to avoid always timing one implementation last.
    const order = [...modes.slice(rotation), ...modes.slice(0, rotation)];
    for (const mode of order) {
      let active = readerState(bundle.apis[mode], native, fuzzy, byId, sourceDelayMs);
      await settledMemory();
      const options = { ...active.access, activation: 'always', limit: 20, ...query.options };
      for (const temperature of ['fresh', 'warm', 'resident']) {
        if (temperature === 'resident') {
          const before = { ...active.io }, memoryBefore = await settledMemory();
          const began = performance.now(); await active.reader.open();
          const ms = performance.now() - began, memoryAfter = await settledMemory();
          opens.push({ label: query.label, mode, ms, io: delta(active.io, before),
            memoryBefore, memoryAfter });
        }
        const repeat = temperature === 'fresh' ? 1 : repetitions;
        let expected;
        for (let repetition = 0; repetition < repeat; repetition++) {
          const before = { ...active.io }, began = performance.now();
          const result = await active.reader.search(options), ms = performance.now() - began;
          const semantics = { complete: result.complete, reasons: result.reasons, hits: signature(result) };
          const work = counters(result);
          if (expected) assert.deepEqual({ ...semantics, work }, expected, query.label + ' same-temperature parity');
          else expected = { ...semantics, work };
          for (const [field, ceiling] of [
            ['states', options.maxStates ?? 1000000], ['editCells', options.maxEditCells ?? 20000000],
            ['termKeys', options.maxTermKeys ?? 30000], ['sourceCandidates', options.maxSourceCandidates ?? 10000],
            ['cursorSteps', options.maxCursorSteps ?? 1000000],
          ]) assert(result[field] <= ceiling, query.label + ' ' + mode + ' ' + field);
          if (result.complete && query.expectedId)
            assert(result.results.some(hit => hit.object.id === query.expectedId), query.label + ' missing target');
          if (result.complete && query.empty) assert.equal(result.results.length, 0);
          samples.push({ label: query.label, options: query.options, mode, temperature, repetition, ms,
            io: delta(active.io, before), ...semantics, counters: work,
            sidecarStarted: active.io.fuzzyBytes > 0 });
        }
      }
      process.stderr.write(JSON.stringify({ finished: query.label, mode }) + '\n');
      active = null; await settledMemory();
    }
    for (const temperature of ['fresh', 'warm', 'resident']) {
      const group = samples.filter(sample => sample.label === query.label &&
        sample.temperature === temperature && sample.repetition === 0);
      const baseline = group.find(sample => sample.mode === 'baseline');
      for (const sample of group.filter(sample => sample.mode !== 'baseline')) {
        if (baseline.complete && sample.complete)
          assert.deepEqual(sample.hits, baseline.hits, query.label + ' complete-policy parity');
        semanticComparisons.push({ label: query.label, temperature, mode: sample.mode,
          baselineComplete: baseline.complete, candidateComplete: sample.complete,
          comparedCompleteResults: baseline.complete && sample.complete });
      }
    }
  }
  const summaries = [];
  for (const query of queries) for (const temperature of ['fresh', 'warm', 'resident']) {
    const baseline = samples.find(sample => sample.label === query.label &&
      sample.temperature === temperature && sample.mode === 'baseline' && sample.repetition === 0);
    for (const mode of modes) {
      const selected = samples.filter(sample => sample.label === query.label &&
        sample.temperature === temperature && sample.mode === mode);
      const first = selected[0], sourceDelta = first.counters.sourceCandidates - baseline.counters.sourceCandidates;
      summaries.push({ label: query.label, mode, temperature, repetitions: selected.length,
        p50Ms: percentile(selected.map(sample => sample.ms), .5),
        p95Ms: percentile(selected.map(sample => sample.ms), .95),
        complete: first.complete, reasons: first.reasons, hits: first.hits.length,
        counters: first.counters, io: first.io, sidecarStarted: first.sidecarStarted,
        sourceCandidateDelta: sourceDelta,
        sourceCandidateRatio: baseline.counters.sourceCandidates
          ? first.counters.sourceCandidates / baseline.counters.sourceCandidates : null,
        freshSidecarReadBytesAvoided: temperature === 'fresh'
          ? baseline.io.fuzzyBytes - first.io.fuzzyBytes : null,
        decodedArrayBytesNotLoaded: first.sidecarStarted ? 0 : fuzzy.manifest.bytes });
    }
  }
  console.log(JSON.stringify({
    passed: true, source: bundle.provenance,
    runtime: { node: process.version, icu: process.versions.icu, unicode: process.versions.unicode,
      explicitGc: typeof global.gc === 'function' },
    fixture: { count, names: count * 3, kinds, sha256: fixtureHash.digest('hex') },
    repetitions, sourceDelayMs,
    definitions: {
      corpus: 'Generated three-name catalog: unique tokens, common English terms, six alias scripts, numbers and emoji.',
      source: 'Resident Map with an optional fixed callback delay. A single dataset and paired indexes serve all policies.',
      fresh: 'New reader with encoded pages resident. Includes decode/load if this query starts the sidecar.',
      warm: 'Repeat the same query on the same reader; a gram-only reader may still have no decoded sidecar.',
      resident: 'Explicitly open the sidecar before querying; cold-gram-first then returns to the original route.',
      completeness: 'Work budgets remain equal. Partial results are not a guaranteed global top-k prefix; only complete result sets are compared for equality.',
      bytesAvoided: 'Compressed sidecar bytes not requested and decoded array payload not loaded, not disk I/O or complete process RSS savings.',
      memory: 'GC-settled process observations; high-water RSS includes previous stages and is not isolated builder scratch.',
      statistics: 'One cold sample and a configurable small number of repeated warm samples per case; these do not establish deployment tail latency.',
    },
    build: { nativeBuildMs, fuzzyBuildMs, beforeBuild, afterBuild },
    index: { nativeBytes, sidecarCompressedBytes, fuzzy: fuzzy.manifest },
    summaries, semanticComparisons, opens, samples,
  }, null, 2));
} finally { await bundle.dispose(); }
