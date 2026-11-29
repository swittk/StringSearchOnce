import { prepareQuery, scoreRow, compareMatches } from './model.mjs';
import { deleteLookup, trieLookup } from './dictionary.mjs';
import { packedTrieLookup, packedTermKeys } from './packed-trie.mjs';
import { statsFor, lexiconTerms, gramOrdinals, ordinalsFromTerms } from './native.mjs';

function intersect(a, b) {
  const output = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { output.push(a[i]); i++; j++; }
    else if (a[i] < b[j]) i++;
    else j++;
  }
  return output;
}

async function nominate(context, method, query, stats, limits, termsOnly = false) {
  const { reader, dictionary, deletes, trie, packedTrie } = context;
  let termIds, entries, keys;
  if (method === 'packed-hybrid') {
    method = query.scope === 'infix' ? 'gram-safe' : 'packed-trie';
    stats.routes.push({ route: 'packed-hybrid-choice', method });
  }
  if (method === 'selective-hybrid') {
    method = query.scope === 'whole' ? 'delete-adaptive' : query.scope === 'prefix' ? 'trie' : 'gram-safe';
    stats.routes.push({ route: 'selective-hybrid-choice', method });
  }
  if (method === 'hybrid' || method === 'native-hybrid') {
    const selected = method === 'native-hybrid'
      ? query.scope === 'infix' ? 'gram-safe' : 'lexicon'
      : query.scope === 'whole' ? 'delete7' : query.scope === 'prefix' ? 'trie' : 'gram-safe';
    stats.routes.push({ route: method + '-choice', method: selected });
    method = selected;
  }
  if (method === 'length-hybrid') {
    method = query.scope === 'whole' && (query.points.length < 7 || query.radius === 2) ? 'delete7' :
      query.scope === 'prefix' ? 'lexicon' : 'gram-safe';
    stats.routes.push({ route: 'hybrid-choice', method });
  }
  if (method === 'gram-union' || method === 'gram-safe') {
    const ordinals = await gramOrdinals(reader, query, stats, limits, method === 'gram-union');
    if (ordinals) return termsOnly ? { ordinals } : ordinals;
    if (method === 'gram-union') return termsOnly ? { ordinals: [] } : [];
    stats.routes.push({ route: 'no-recall-safe-gram-threshold', fallback: 'lexicon' });
    method = 'lexicon';
  }
  if (method === 'delete7' || method === 'delete-adaptive') {
    if (query.scope !== 'whole') {
      stats.routes.push({ route: 'delete-scope-fallback', fallback: 'lexicon' });
      method = 'lexicon';
    } else {
      termIds = deleteLookup(dictionary, deletes, query, stats, limits, method === 'delete-adaptive' ? 256 : Infinity);
      if (termIds === undefined) {
        stats.routes.push({ route: 'large-delete-bucket', fallback: 'lexicon' });
        method = 'lexicon';
      } else stats.routes.push({ route: 'symmetric-delete', terms: termIds.length });
    }
  }
  if (method === 'trie') {
    termIds = trieLookup(trie, query, stats, limits);
    stats.routes.push({ route: 'resident-trie', terms: termIds.length });
  }
  if (method === 'packed-trie') {
    const matches = packedTrieLookup(packedTrie, query, stats, limits);
    stats.routes.push({ route: 'packed-trie', terms: matches.length });
    keys = [];
    for (const match of matches) {
      for (const key of packedTermKeys(packedTrie, match)) {
        if (stats.matchedTerms >= (limits.matchedTerms ?? Infinity)) { stats.caps.add('matchedTerms'); break; }
        keys.push(key); stats.matchedTerms++;
      }
      if (stats.caps.has('matchedTerms')) break;
    }
  }
  if (termIds) {
    keys = [];
    for (const id of termIds) {
      for (const key of dictionary[id].keys) {
        if (stats.matchedTerms >= (limits.matchedTerms ?? Infinity)) { stats.caps.add('matchedTerms'); break; }
        keys.push(key); stats.matchedTerms++;
      }
      if (stats.caps.has('matchedTerms')) break;
    }
  }
  if (keys) {
    entries = (await reader.exactMany(keys)).flat();
  } else {
    entries = await lexiconTerms(reader, query, stats, limits);
    stats.routes.push({ route: query.scope === 'infix' ? 'native-lexicon-scan' : 'native-lexicon-traversal', terms: entries.length });
  }
  return termsOnly ? { entries } : ordinalsFromTerms(reader, entries, stats, limits);
}

export async function searchFuzzy(context, text, options = {}) {
  const query = prepareQuery(text, options), stats = statsFor(), limits = options.limits ?? {};
  if (query.points.length < (options.minQueryPoints ?? 1)) {
    stats.caps.add('minQueryPoints');
    return { query, matches: [], allMatches: [], complete: false, stats };
  }
  await context.reader.open();
  let ordinals;
  if (query.scope === 'multiword') {
    const plans = [];
    for (let index = 0; index < query.words.length; index++) {
      const word = query.words[index];
      const part = { ...query, text: word, points: Array.from(word), words: [word],
        scope: query.lastPrefix && index === query.words.length - 1 ? 'prefix' : 'whole' };
      plans.push(await nominate(context, options.method ?? 'hybrid', part, stats, limits, true));
    }
    if (plans.every(plan => plan.entries)) {
      // Cap the intersection, not each broad word group before intersection.
      ordinals = await ordinalsFromTerms(context.reader, plans.map(plan => plan.entries), stats, limits, true);
    } else {
      for (const plan of plans) {
        const group = plan.ordinals ?? await ordinalsFromTerms(context.reader, plan.entries, stats, limits);
        ordinals = ordinals ? intersect(ordinals, group) : group;
        if (!ordinals.length) break;
      }
      ordinals ??= [];
    }
  } else ordinals = await nominate(context, options.method ?? 'hybrid', query, stats, limits);
  stats.candidateOrdinals = ordinals.length;
  const matches = [];
  const batchSize = options.batchSize ?? 64;
  for (let offset = 0; offset < ordinals.length;) {
    const capacity = (limits.sourceCandidates ?? Infinity) - stats.sourceCandidates;
    if (capacity <= 0) { stats.caps.add('sourceCandidates'); break; }
    const slice = ordinals.slice(offset, offset + Math.min(batchSize, capacity));
    offset += slice.length;
    const ids = await context.reader.objectIds(slice);
    stats.sourceCandidates += ids.length; stats.sourceCalls++;
    let rows = await context.fetchSources(ids);
    stats.sourceRows += rows.length;
    if (context.filterCandidates) rows = await context.filterCandidates(rows);
    for (const row of rows) {
      const match = scoreRow(row, query, context.reader.manifest.kinds);
      if (match) matches.push(match);
    }
  }
  matches.sort(compareMatches);
  return { query, matches: matches.slice(0, options.limit ?? 10), allMatches: matches,
    complete: stats.caps.size === 0 && options.method !== 'gram-union', stats };
}
