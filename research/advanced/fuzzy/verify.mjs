import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { buildPostingGeneration } from '../../../dist/index.js';
import { distance, oracleDistance, prepareQuery, prepareNames, scorePrepared, scoreRow,
  compareMatches, adaptiveRadius, mergeOrdinary } from './model.mjs';
import { dictionaryFrom, buildDeletes, buildTrie, deleteLookup, packDictionary, unpackDictionary,
  packDeletes, unpackDeletes } from './dictionary.mjs';
import { measuredReader, statsFor, gramThreshold } from './native.mjs';
import { buildPackedTrie, encodePackedTrie, decodePackedTrie, packedTrieLookup, packedTermKeys } from './packed-trie.mjs';
import { searchFuzzy } from './search.mjs';
import { kinds, makeCorpus, queries, generatedQueries } from './fixture.mjs';

const started = performance.now();
const words = [''];
for (let length = 1; length <= 4; length++) {
  const prior = words.filter(word => word.length === length - 1);
  for (const word of prior) for (const point of ['a', 'b']) words.push(word + point);
}
words.push('🪴b', 'b🪴', '\ue000b', '🪵b', 'กั่', 'ก่ั', 'İ', 'i\u0307', 'CA', 'ABC', 'a\uffff', 'a\uffffb', '🪴\uffff', 'a\0b');
let distances = 0;
for (const a of words) for (const b of words) {
  for (const radius of [0, 1, 2]) for (const transpose of [false, true]) for (const scope of ['whole', 'prefix', 'infix']) {
    assert.equal(distance(a, b, radius, scope, transpose), oracleDistance(a, b, radius, scope, transpose),
      JSON.stringify({ a, b, radius, transpose, scope }));
    distances++;
  }
}
assert.equal(distance('ca', 'abc', 2, 'whole', true), 3, 'OSA is not unrestricted DL');
assert.equal(distance('acbd', 'abcd', 1, 'whole', true), 1);
assert.equal(distance('acbd', 'abcd', 1, 'whole', false), 2);
assert.equal(gramThreshold('acbd', 1, 2, true).threshold, 0);

const tinyRows = words.filter(Boolean).map((text, i) => ({ id: 'tiny-' + String(i).padStart(4, '0'), names: [{ kind: 'title', text }] }));
const tinyBuilt = buildPostingGeneration(tinyRows, { generation: 'tiny', kinds: ['title'] });
const tinyDictionary = dictionaryFrom(tinyRows, ['title']);
const tinyDeletes = buildDeletes(tinyDictionary, 2, 3);
const tinyPacked = buildPackedTrie(tinyDictionary, ['title']);
const tinyRestoredPacked = decodePackedTrie(encodePackedTrie(tinyPacked), ['title']);
assert.deepEqual(tinyRestoredPacked, tinyPacked);
assert.deepEqual(unpackDictionary(packDictionary(tinyDictionary)), tinyDictionary);
const restoredDeletes = unpackDeletes(packDeletes(tinyDeletes));
assert.deepEqual(restoredDeletes, tinyDeletes);
let deletionPairs = 0;
for (const text of words.filter(Boolean)) for (const radius of [0, 1, 2]) for (const transpose of [false, true]) {
  const query = prepareQuery(text, { radius, transpose });
  const found = deleteLookup(tinyDictionary, tinyDeletes, query, statsFor(), {});
  const expected = [];
  for (let i = 0; i < tinyDictionary.length; i++)
    if (oracleDistance(query.text, tinyDictionary[i].text, radius, 'whole', transpose) <= radius) expected.push(i);
  assert.deepEqual(found.slice().sort((a, b) => a - b), expected);
  deletionPairs += expected.length;
}

const tinyContext = {
  reader: measuredReader(tinyBuilt), dictionary: tinyDictionary, deletes: tinyDeletes,
  trie: buildTrie(tinyDictionary), packedTrie: tinyRestoredPacked,
  fetchSources: async ids => ids.map(id => tinyRows.find(row => row.id === id)),
};
const completeMethods = ['lexicon', 'trie', 'delete7', 'gram-safe', 'native-hybrid', 'length-hybrid', 'hybrid', 'selective-hybrid', 'packed-trie', 'packed-hybrid'];
let searches = 0, unsafeMissing = 0;
for (const text of ['ab', 'aba', 'abba', 'baba', 'acbd', '🪴b', 'ก่ั', 'a']) {
  for (const radius of [0, 1, 2]) for (const scope of ['whole', 'prefix', 'infix']) for (const transpose of [false, true]) {
    const query = prepareQuery(text, { radius, scope, transpose });
    const expected = [];
    for (const row of tinyRows) if (scorePrepared(prepareNames(row, ['title']), query, oracleDistance))
      expected.push(scoreRow(row, query, ['title'], oracleDistance));
    expected.sort(compareMatches);
    for (const method of [...completeMethods, 'gram-union']) {
      const actual = await searchFuzzy(tinyContext, text, { radius, scope, transpose, method, limit: 10000 });
      if (method === 'gram-union') {
        for (const match of expected) if (!actual.allMatches.some(found => found.id === match.id)) unsafeMissing++;
      } else {
        assert(actual.complete, method + ' unexpectedly incomplete');
        assert.deepEqual(actual.allMatches.map(row => row.id), expected.map(row => row.id),
          JSON.stringify({ text, radius, scope, transpose, method }));
      }
      searches++;
    }
  }
}
assert(unsafeMissing > 0, 'counterexamples must expose naive gram nomination');

const rows = makeCorpus(240);
const built = buildPostingGeneration(rows, { generation: 'curated', kinds });
const byId = new Map(rows.map(row => [row.id, row]));
const dictionary = dictionaryFrom(rows, kinds), deletes = buildDeletes(dictionary), trie = buildTrie(dictionary);
const context = { reader: measuredReader(built), dictionary, deletes, trie, packedTrie: buildPackedTrie(dictionary, kinds), fetchSources: async ids => ids.flatMap(id => byId.has(id) ? [byId.get(id)] : []) };
let oracleMatches = 0, targetMatches = 0, targetOutsideContract = [];
const suite = [...queries, ...generatedQueries(rows)];
for (const item of suite) {
  const query = prepareQuery(item.text, item);
  const expected = [];
  for (const row of rows) {
    const match = scoreRow(row, query, kinds, oracleDistance);
    if (match) expected.push(match);
  }
  expected.sort(compareMatches);
  oracleMatches += expected.length;
  if (item.target) {
    if (expected.some(match => match.id === item.target)) targetMatches++;
    else targetOutsideContract.push(item);
  }
  for (const method of completeMethods) {
    const actual = await searchFuzzy(context, item.text, { ...item, method, limit: 10000 });
    assert.deepEqual(actual.allMatches.map(row => row.id), expected.map(row => row.id), JSON.stringify({ item, method }));
    searches++;
  }
}

// Revalidate current source names, deletions, access denial and filters in every route.
const coffeeId = rows[0].id, aliceId = rows[2].id;
const originalCoffee = byId.get(coffeeId), originalAlice = byId.get(aliceId);
const before = await context.reader.search({ text: 'coffee', limit: 10, fetchSources: context.fetchSources, getId: row => row.id, getNames: row => row.names });
byId.set(coffeeId, { id: coffeeId, names: [{ kind: 'title', text: 'changed' }] });
for (const method of completeMethods)
  assert(!(await searchFuzzy(context, 'cofee', { method })).allMatches.some(row => row.id === coffeeId));
byId.delete(aliceId);
for (const method of completeMethods)
  assert(!(await searchFuzzy(context, 'Alic Morgan', { method })).allMatches.some(row => row.id === aliceId));
byId.set(coffeeId, originalCoffee); byId.set(aliceId, originalAlice);
const denied = { ...context, fetchSources: async ids => (await context.fetchSources(ids)).filter(row => row.id !== coffeeId) };
const filtered = { ...context, filterCandidates: async rows => rows.filter(row => row.id !== coffeeId) };
for (const method of completeMethods) for (const current of [denied, filtered])
  assert(!(await searchFuzzy(current, 'cofee', { method })).allMatches.some(row => row.id === coffeeId));
const after = await context.reader.search({ text: 'coffee', limit: 10, fetchSources: context.fetchSources, getId: row => row.id, getNames: row => row.names });
assert.deepEqual(after.results, before.results);
const broadRows = Array.from({ length: 30 }, (_, i) => ({ id: 'broad-' + String(i).padStart(2, '0'), names: [{ kind: 'title', text: 'blue common ' + (i === 29 ? 'lantern' : 'table') }] }));
const broadBuilt = buildPostingGeneration(broadRows, { generation: 'broad-intersection', kinds });
const broadDictionary = dictionaryFrom(broadRows, kinds);
const broadContext = { reader: measuredReader(broadBuilt), dictionary: broadDictionary, deletes: buildDeletes(broadDictionary), trie: buildTrie(broadDictionary), packedTrie: buildPackedTrie(broadDictionary, kinds), fetchSources: async ids => broadRows.filter(row => ids.includes(row.id)) };
for (const method of ['lexicon', 'trie', 'delete7', 'native-hybrid', 'hybrid', 'selective-hybrid', 'packed-trie', 'packed-hybrid']) {
  const result = await searchFuzzy(broadContext, 'blue lantrn', { scope: 'multiword', radius: 1, method, limits: { candidates: 3 } });
  assert(result.complete, method + ' must cap the final intersection');
  assert.deepEqual(result.allMatches.map(row => row.id), ['broad-29']);
}
// Direct packing must not assume UTF-16 and code-point prefix orders coincide.
const isolatedTexts = ['\ud800a', '\ud800\udc00', '\ud800\ue000', '🪴b', '\ue000b'];
const isolatedDictionary = isolatedTexts.map(text => ({ text, points: Array.from(text), keys: ['w|' + text] }));
const isolatedPacked = buildPackedTrie(isolatedDictionary, []);
for (const text of isolatedTexts) {
  const found = packedTrieLookup(isolatedPacked, { points: Array.from(text), radius: 0, scope: 'whole', transpose: true }, statsFor(), {});
  assert.deepEqual(found.map(match => match.text), [text]);
}
const manyKinds = Array.from({ length: 65 }, (_, i) => 'kind' + i);
const manyKindRows = [{ id: 'many-kinds', names: manyKinds.map(kind => ({ kind, text: 'Shared word' })) }];
const manyDictionary = dictionaryFrom(manyKindRows, manyKinds);
const manyPacked = decodePackedTrie(encodePackedTrie(buildPackedTrie(manyDictionary, manyKinds)), manyKinds);
const sharedMatches = packedTrieLookup(manyPacked, prepareQuery('Shared word', { radius: 0 }), statsFor(), {});
assert.equal(sharedMatches.length, 1);
assert.deepEqual(packedTermKeys(manyPacked, sharedMatches[0]).sort(), manyDictionary.find(entry => entry.text === 'shared word').keys.slice().sort());
assert.equal(manyPacked.maskWords, 3);
for (const method of ['packed-trie', 'packed-hybrid']) {
  const capped = await searchFuzzy(context, 'a', { radius: 1, scope: 'prefix', method, limits: { trieStates: 3 } });
  assert(!capped.complete && capped.stats.caps.has('trieStates'));
  const termCapped = await searchFuzzy(context, 'a', { radius: 1, scope: 'prefix', method, limits: { matchedTerms: 2 } });
  assert(!termCapped.complete && termCapped.stats.caps.has('matchedTerms'));
}
// The ordinary builder accepts deep names. Prefix collection and infix
// traversal must respect budgets instead of depending on the JS call stack.
const deepRows = [
  { id: 'deep-ascii', names: [{ kind: 'title', text: 'x'.repeat(8000) + 'zz' }] },
  { id: 'deep-supplementary', names: [{ kind: 'title', text: '🪴'.repeat(5000) + 'tail' }] },
];
const deepBuilt = buildPostingGeneration(deepRows, { generation: 'deep', kinds: ['title'] });
const deepDictionary = dictionaryFrom(deepRows, ['title']);
const deepContext = { reader: measuredReader(deepBuilt),
  packedTrie: buildPackedTrie(deepDictionary, ['title']),
  fetchSources: async ids => deepRows.filter(row => ids.includes(row.id)) };
for (const [text, scope, expected] of [
  ['xx', 'prefix', ['deep-ascii']], ['🪴🪴', 'prefix', ['deep-supplementary']],
  ['zz', 'infix', ['deep-ascii']], ['tail', 'infix', ['deep-supplementary']],
]) {
  const result = await searchFuzzy(deepContext, text, { radius: 0, scope, method: 'packed-trie' });
  assert(result.complete);
  assert.deepEqual(result.allMatches.map(row => row.id), expected);
}
const deepBudget = await searchFuzzy(deepContext, 'xx', { radius: 0, scope: 'prefix',
  method: 'packed-trie', limits: { trieStates: 100 } });
assert(!deepBudget.complete && deepBudget.stats.caps.has('trieStates'));
assert.equal(deepBudget.stats.trieStates, 100);
const budget = await searchFuzzy(context, 'a', { radius: 1, scope: 'prefix', method: 'lexicon', limits: { candidates: 3, sourceCandidates: 2 } });
assert(!budget.complete && budget.stats.caps.has('candidates') && budget.stats.caps.has('sourceCandidates'));
assert.equal(budget.stats.sourceCandidates, 2);
const gated = await searchFuzzy(context, 'a', { radius: 1, minQueryPoints: 3 });
assert(!gated.complete && gated.stats.caps.has('minQueryPoints'));
assert.equal(gated.stats.sourceCandidates, 0);
assert.equal(adaptiveRadius('ab'), 0); assert.equal(adaptiveRadius('abcd'), 1); assert.equal(adaptiveRadius('abcdefg'), 2);
const aliasesFirst = { id: 'tie', names: [{ kind: 'alias', text: 'cat' }, { kind: 'title', text: 'cat' }] };
const titlesFirst = { ...aliasesFirst, names: [...aliasesFirst.names].reverse() };
const tieQuery = prepareQuery('cot cdt', { scope: 'multiword', radius: 2 });
assert.deepEqual(scoreRow(aliasesFirst, tieQuery, kinds).score, scoreRow(titlesFirst, tieQuery, kinds).score);
assert.equal(scoreRow(aliasesFirst, tieQuery, kinds).score[2], 0);
const shortRank = scoreRow({ id: 'short-rank', names: [{ kind: 'title', text: 'ba' }] }, prepareQuery('a'), kinds);
assert.equal(shortRank.ordinaryRank, Infinity);
const merged = mergeOrdinary([{ id: 'literal' }], [{ id: 'typo' }, { id: 'literal' }], 10);
assert.deepEqual(merged.map(row => row.id), ['literal', 'typo']);
console.log(JSON.stringify({ passed: true, node: process.version, unicode: process.versions.unicode,
  distances, deletionPairs, searches, unsafeMissing, oracleMatches, targetMatches,
  targetOutsideContract, elapsedMs: performance.now() - started }));
