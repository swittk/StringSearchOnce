import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { buildPostingGeneration } from '../../../dist/index.js';
import { dictionaryFrom, buildDeletes, buildTrie } from './dictionary.mjs';
import { measuredReader, makeIo } from './native.mjs';
import { searchFuzzy } from './search.mjs';
import { mergeOrdinary } from './model.mjs';
import { kinds, makeCorpus, queries, generatedQueries } from './fixture.mjs';

export async function searchWithPolicy(context, text, options = {}) {
  const limit = options.limit ?? 10;
  const ordinary = await context.reader.search({
    text, limit, fetchSources: context.fetchSources,
    getId: row => row.id, getNames: row => row.names, filterCandidates: context.filterCandidates,
  });
  const first = ordinary.results.map(hit => ({ id: hit.object.id, row: hit.object, stage: hit.stage }));
  const policy = options.policy ?? 'off';
  const run = policy === 'always' || policy === 'underfilled' && first.length < limit ||
    policy === 'empty' && first.length === 0;
  if (!run) return { matches: first, ordinary, fuzzy: undefined, fuzzyRan: false };
  const fuzzy = await searchFuzzy(context, text, options);
  return { matches: mergeOrdinary(first, fuzzy.matches, limit), ordinary, fuzzy, fuzzyRan: true };
}

async function experiment() {
  const rows = makeCorpus(Number(process.argv[2] ?? 10000));
  // A literal partial match can suppress a useful correction under empty-only fallback.
  rows.push({ id: 'policy-literal', names: [{ kind: 'title', text: 'cofee poster' }] });
  const byId = new Map(rows.map(row => [row.id, row]));
  const built = buildPostingGeneration(rows, { generation: 'policies', kinds });
  const dictionary = dictionaryFrom(rows, kinds), deletes = buildDeletes(dictionary), trie = buildTrie(dictionary);
  const suite = [
    { text: 'coffee', target: rows[0].id, scope: 'whole', radius: 1 },
    ...queries.filter(query => query.scope !== 'multiword'),
    ...generatedQueries(rows, 12).filter(query => query.scope !== 'multiword'),
  ];
  const output = [];
  for (const policy of ['off', 'empty', 'underfilled', 'always']) {
    const io = makeIo();
    const context = { reader: measuredReader(built, io), dictionary, deletes, trie,
      fetchSources: async ids => ids.flatMap(id => byId.has(id) ? [byId.get(id)] : []) };
    for (const item of suite) {
      const start = performance.now();
      const result = await searchWithPolicy(context, item.text, { ...item, policy, method: 'native-hybrid',
        limits: { sourceCandidates: 10000, candidates: 10000, cursorSteps: 1000000 } });
      output.push({
        policy, query: item.text, scope: item.scope, radius: item.radius, elapsedMs: performance.now() - start,
        fuzzyRan: result.fuzzyRan, ordinaryCandidates: result.ordinary.sourceCandidates,
        additionalCandidates: result.fuzzy?.stats.sourceCandidates ?? 0,
        totalSourceCalls: result.ordinary.sourceReads + (result.fuzzy?.stats.sourceCalls ?? 0),
        targetRank: item.target ? result.matches.findIndex(match => match.id === item.target) + 1 : 0,
        ids: result.matches.map(match => match.id), complete: result.fuzzy?.complete ?? true,
      });
    }
  }
  const empty = output.find(row => row.policy === 'empty' && row.query === 'cofee');
  const fill = output.find(row => row.policy === 'underfilled' && row.query === 'cofee');
  assert.equal(empty.fuzzyRan, false);
  assert.equal(empty.targetRank, 0);
  assert(fill.fuzzyRan && fill.targetRank > 0);
  assert.equal(fill.ids[0], 'policy-literal');
  for (const row of output.filter(row => row.policy === 'off')) {
    assert.equal(row.fuzzyRan, false); assert.equal(row.additionalCandidates, 0);
  }
  const summary = [];
  for (const policy of ['off', 'empty', 'underfilled', 'always']) {
    const xs = output.filter(row => row.policy === policy);
    summary.push({ policy, queries: xs.length, fuzzyRuns: xs.filter(row => row.fuzzyRan).length,
      targetHits: xs.filter(row => row.targetRank > 0).length,
      ordinaryCandidates: xs.reduce((sum, row) => sum + row.ordinaryCandidates, 0),
      additionalCandidates: xs.reduce((sum, row) => sum + row.additionalCandidates, 0),
      sourceCalls: xs.reduce((sum, row) => sum + row.totalSourceCalls, 0) });
  }
  console.log(JSON.stringify({ passed: true, count: rows.length, node: process.version, summary, rows: output,
    note: 'Policies retain ordinary results before fuzzy results; target labels are synthetic. Source counts include separate ordinary/fuzzy callbacks without per-request memoization. The off policy calls the frozen reader directly.' }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await experiment();
