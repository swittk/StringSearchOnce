import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildPostingGeneration, PostingReader } from '../../dist/index.js';
import { kinds, makeDocuments, queries } from '../../bench/fixture.mjs';

const count = Number(process.argv[2] ?? 10000);
const rows = makeDocuments(count);
const byId = new Map(rows.map(row => [row.id, row]));
const directory = await mkdtemp(join(tmpdir(), 'search-baseline-'));
const cpuBefore = process.cpuUsage();
const buildStart = performance.now();
const built = buildPostingGeneration(rows, { generation: 'baseline', kinds });
const buildMs = performance.now() - buildStart;
const cpu = process.cpuUsage(cpuBefore);
const groups = {};
for (const [kind, pages] of built.pages) {
  groups[kind] = { pages: pages.length, bytes: 0 };
  for (let index = 0; index < pages.length; index++) {
    groups[kind].bytes += pages[index].length;
    await writeFile(join(directory, kind + '-' + index), pages[index]);
  }
}
global.gc?.();
const memoryAfterBuild = process.memoryUsage();
const make = adapter => {
  const io = { calls: 0, pages: 0, bytes: 0, sourceCalls: 0, sourceRows: 0 };
  const reader = new PostingReader(built.manifest, {
    async readPages(generation, kind, ids) {
      assert.equal(generation, 'baseline');
      io.calls++;
      const loaded = new Map();
      for (const id of ids) {
        const bytes = adapter === 'file'
          ? await readFile(join(directory, kind + '-' + id))
          : built.pages.get(kind)[id];
        loaded.set(id, bytes);
        io.pages++;
        io.bytes += bytes.length;
      }
      return loaded;
    },
  });
  return { reader, io };
};
const search = async (state, text) => {
  return state.reader.search({
    text, limit: 10,
    async fetchSources(ids) {
      state.io.sourceCalls++;
      state.io.sourceRows += ids.length;
      return ids.map(id => byId.get(id));
    },
    getId: row => row.id,
    getNames: row => row.names,
  });
};
const samples = [];
for (const adapter of ['memory', 'file']) {
  let state = make(adapter);
  for (const text of queries) await search(state, text);
  for (const temperature of ['fresh-reader', 'warm-reader']) {
    if (temperature === 'warm-reader') {
      state = make(adapter);
      for (const text of queries) await search(state, text);
    }
    for (let repetition = 0; repetition < 5; repetition++) {
      for (const text of queries) {
        if (temperature === 'fresh-reader') state = make(adapter);
        const before = { ...state.io };
        const start = performance.now();
        const result = await search(state, text);
        const elapsedMs = performance.now() - start;
        const measured = {};
        for (const key of Object.keys(before)) measured[key] = state.io[key] - before[key];
        samples.push({ adapter, temperature, text, repetition, elapsedMs,
          ...measured, hits: result.results.length, cursorSteps: result.cursorSteps });
      }
    }
  }
}
const summary = [];
for (const adapter of ['memory', 'file']) for (const temperature of ['fresh-reader', 'warm-reader']) {
  const list = samples.filter(s => s.adapter === adapter && s.temperature === temperature);
  const times = list.map(s => s.elapsedMs).sort((a,b) => a-b);
  summary.push({ adapter, temperature, samples: list.length,
    medianMs: times[Math.ceil(times.length * .5) - 1], p95Ms: times[Math.ceil(times.length * .95) - 1],
    meanPages: list.reduce((n,s)=>n+s.pages,0)/list.length,
    meanSourceRows: list.reduce((n,s)=>n+s.sourceRows,0)/list.length });
}
const report = {
  synthetic: true, seed: 'catalog-v1', count, node: process.version,
  unicode: process.versions.unicode, icu: process.versions.icu,
  coldDefinition: 'Fresh library reader; operating-system cache not evicted.',
  sourceAdapter: 'Resident synthetic source map; only index-file I/O is physical.',
  buildMs, buildCpuMs: (cpu.user + cpu.system)/1000,
  groups, manifest: built.manifest, memoryAfterBuild,
  processMaxRssKiB: process.resourceUsage().maxRSS, summary, samples,
};
console.log(JSON.stringify(report, null, 2));
await rm(directory, {recursive:true});
