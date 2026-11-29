import { PostingReader, postingGrams, postingNameKey } from '../../../dist/index.js';
import { distance } from './model.mjs';
import { nextRow } from './dictionary.mjs';

export function makeIo() { return { calls: 0, bytes: 0, pages: 0, byKind: {} }; }
export function measuredReader(built, io = makeIo(), storeDelay = 0) {
  return new PostingReader(built.manifest, {
    async readPages(generation, kind, numbers) {
      if (generation !== built.manifest.generation) throw Error('wrong generation');
      if (storeDelay) await new Promise(resolve => setTimeout(resolve, storeDelay));
      io.calls++; io.pages += numbers.length;
      io.byKind[kind] = (io.byKind[kind] ?? 0) + numbers.length;
      const pages = new Map();
      for (const number of numbers) {
        const page = built.pages.get(kind)[number];
        pages.set(number, page); io.bytes += page.byteLength;
      }
      return pages;
    },
  });
}

export function statsFor() {
  return {
    caps: new Set(), probes: 0, termTests: 0, matchedTerms: 0, trieStates: 0,
    deleteKeys: 0, deleteReferences: 0, cursorSteps: 0, sourceCandidates: 0, sourceCalls: 0,
    sourceRows: 0, routes: [], candidateOrdinals: 0,
  };
}
export function allowed(stats, limits, key) {
  if (stats[key] >= (limits[key] ?? Infinity)) { stats.caps.add(key); return false; }
  stats[key]++;
  return true;
}
function nextPrefix(value) {
  for (let at = value.length - 1; at >= 0; at--) {
    const code = value.charCodeAt(at);
    if (code < 65535) return value.slice(0, at) + String.fromCharCode(code + 1);
  }
}

// Research-only seam: private TypeScript methods of the frozen 0.1.4 reader.
// No source changes or new public API. Actual lexicon, posting and ID pages are read.
export async function lexiconTerms(reader, query, stats, limits) {
  const found = new Map();
  const append = (entry) => {
    if (found.has(entry[0])) return true;
    if (!allowed(stats, limits, 'matchedTerms')) return false;
    found.set(entry[0], entry); return true;
  };
  const locate = async (key) => {
    if (!allowed(stats, limits, 'probes')) return;
    const pageNumber = reader.exactPage(key);
    if (pageNumber === undefined) return;
    const page = await reader.readLexiconPage(pageNumber);
    return page[reader.termLowerBound(page, key)];
  };
  const appendSubtree = async (prefix) => {
    for (let index = reader.directoryLowerBound(prefix); index < reader.directory.length; index++) {
      if (!allowed(stats, limits, 'probes')) return;
      const page = await reader.readLexiconPage(reader.directory[index][1]);
      for (let at = reader.termLowerBound(page, prefix); at < page.length; at++) {
        const entry = page[at];
        if (!entry[0].startsWith(prefix)) return;
        if (!append(entry)) return;
      }
    }
  };
  const roots = reader.manifest.kinds.map(kind => postingNameKey(kind, ''));
  roots.push('w|');
  if (query.scope === 'infix') {
    // Free starting position defeats edit-row prefix pruning. Measure the scan.
    for (const root of roots) {
      for (let index = reader.directoryLowerBound(root); index < reader.directory.length; index++) {
        const page = await reader.readLexiconPage(reader.directory[index][1]);
        let done = false;
        for (let at = reader.termLowerBound(page, root); at < page.length; at++) {
          const entry = page[at];
          if (!entry[0].startsWith(root)) { done = true; break; }
          if (!allowed(stats, limits, 'termTests')) return [...found.values()];
          if (distance(query.points, Array.from(entry[0].slice(root.length)), query.radius, 'infix', query.transpose) <= query.radius)
            if (!append(entry)) return [...found.values()];
        }
        if (done) break;
      }
    }
    return [...found.values()];
  }
  const visit = async (prefix, depth, previous, older, previousPoint) => {
    if (stats.caps.has('probes') || stats.caps.has('matchedTerms')) return;
    if (query.scope === 'prefix' && previous[query.points.length] <= query.radius) {
      await appendSubtree(prefix); return;
    }
    let entry = await locate(prefix);
    if (!entry?.[0].startsWith(prefix)) return;
    if (entry[0] === prefix) {
      if (previous[query.points.length] <= query.radius && !append(entry)) return;
      entry = await locate(prefix + '\0');
    }
    while (entry?.[0].startsWith(prefix) && entry[0].length > prefix.length) {
      const point = String.fromCodePoint(entry[0].codePointAt(prefix.length));
      const child = prefix + point;
      const { row, minimum } = nextRow(query.points, point, depth + 1, previous, older, previousPoint, query.transpose);
      stats.trieStates++;
      if (minimum <= query.radius) await visit(child, depth + 1, row, previous, point);
      if (stats.caps.has('probes') || stats.caps.has('matchedTerms')) return;
      const after = nextPrefix(child);
      if (after === undefined) return;
      entry = await locate(after);
    }
  };
  const initial = Uint16Array.from({ length: query.points.length + 1 }, (_, i) => i);
  for (const root of roots) await visit(root, 0, initial, undefined, undefined);
  return [...found.values()];
}

const cursorStop = Symbol('cursor budget');
export async function ordinalsFromTerms(reader, entries, stats, limits, intersectGroups = false) {
  const ordinals = [];
  const tick = () => { if (!allowed(stats, limits, 'cursorSteps')) throw cursorStop; };
  try {
    const cursor = intersectGroups ? reader.intersection(entries, tick) : reader.cursor(entries, tick);
    let target = 0;
    while (cursor.peek() !== Infinity) {
      const ordinal = await cursor.seek(target);
      if (ordinal === Infinity) break;
      if (ordinals.length >= (limits.candidates ?? Infinity)) { stats.caps.add('candidates'); break; }
      ordinals.push(ordinal); target = ordinal + 1;
    }
  } catch (error) { if (error !== cursorStop) throw error; }
  return ordinals;
}

// One ordinary edit destroys <=q query q-grams; a transposition destroys <=q+1.
// The bound is conservative for distinct grams and retains recall when positive.
export function gramThreshold(text, radius, width, transpose = true) {
  const keys = postingGrams(text, width);
  return { keys, threshold: keys.length - radius * (transpose ? width + 1 : width) };
}

export async function gramOrdinals(reader, query, stats, limits, unsafeUnion = false) {
  let plans;
  if (unsafeUnion) plans = [{ keys: [...postingGrams(query.text, 2), ...postingGrams(query.text, 3)], threshold: 1 }];
  else plans = [gramThreshold(query.text, query.radius, 2, query.transpose), gramThreshold(query.text, query.radius, 3, query.transpose)]
    .filter(plan => plan.threshold > 0);
  if (!plans.length) return;
  for (const plan of plans) {
    plan.groups = await reader.exactMany(plan.keys);
    plan.cost = 0;
    for (const group of plan.groups) for (const entry of group) plan.cost += entry.length === 2 ? 1 : entry[1];
  }
  plans.sort((a, b) => a.cost - b.cost);
  const plan = plans[0], ordinals = [];
  stats.routes.push({ route: unsafeUnion ? 'unsafe-gram-union' : 'bounded-gram-overlap', keys: plan.keys.length, threshold: plan.threshold, postingCount: plan.cost });
  const tick = () => { if (!allowed(stats, limits, 'cursorSteps')) throw cursorStop; };
  try {
    const cursors = plan.groups.map(group => reader.cursor(group, tick));
    let next = 0;
    for (;;) {
      let smallest = Infinity;
      for (const cursor of cursors) {
        if (cursor.peek() < next) await cursor.seek(next);
        smallest = Math.min(smallest, cursor.peek());
      }
      if (smallest === Infinity) break;
      let overlap = 0;
      for (const cursor of cursors) if (cursor.peek() === smallest) overlap++;
      if (overlap >= plan.threshold) {
        if (ordinals.length >= (limits.candidates ?? Infinity)) { stats.caps.add('candidates'); break; }
        ordinals.push(smallest);
      }
      next = smallest + 1;
    }
  } catch (error) { if (error !== cursorStop) throw error; }
  return ordinals;
}
