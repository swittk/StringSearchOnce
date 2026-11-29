import { foldPostingText, findBestPostingRank, createPostingKindRanks } from '../../../dist/index.js';

export const fold = foldPostingText;

// Unit-cost OSA is intentionally different from unrestricted Damerau-Levenshtein.
export function distance(query, candidate, radius = 2, scope = 'whole', transpose = true) {
  const a = typeof query === 'string' ? Array.from(query) : query;
  const b = typeof candidate === 'string' ? Array.from(candidate) : candidate;
  const m = a.length, n = b.length, stop = radius + 1;
  if (scope === 'whole' && Math.abs(m - n) > radius) return stop;
  if (n < m - radius) return stop;
  let older = new Uint16Array(m + 1);
  let previous = new Uint16Array(m + 1);
  let current = new Uint16Array(m + 1);
  for (let j = 0; j <= m; j++) previous[j] = Math.min(stop, j);
  let best = previous[m];
  for (let i = 1; i <= n; i++) {
    current[0] = scope === 'infix' ? 0 : Math.min(stop, i);
    for (let j = 1; j <= m; j++) {
      let value = Math.min(stop, previous[j] + 1, current[j - 1] + 1,
        previous[j - 1] + Number(a[j - 1] !== b[i - 1]));
      if (transpose && i > 1 && j > 1 && b[i - 1] === a[j - 2] && b[i - 2] === a[j - 1])
        value = Math.min(value, older[j - 2] + 1);
      current[j] = value;
    }
    if (scope !== 'whole') best = Math.min(best, current[m]);
    const spare = older; older = previous; previous = current; current = spare;
    if (scope === 'prefix' && i >= m + radius) break;
  }
  return scope === 'whole' ? previous[m] : best;
}

// Independent recursive alignment oracle. Prefix/infix enumerate target windows;
// they do not use free-start/free-end recurrence from distance().
export function oracleDistance(query, candidate, radius = 2, scope = 'whole', transpose = true) {
  const a = Array.from(query), b = Array.from(candidate);
  const align = (target) => {
    if (Math.abs(a.length - target.length) > radius) return radius + 1;
    const memo = new Map();
    const visit = (i, j) => {
      if (i === a.length) return target.length - j;
      if (j === target.length) return a.length - i;
      const key = i * (target.length + 1) + j;
      if (memo.has(key)) return memo.get(key);
      let best = Math.min(visit(i + 1, j) + 1, visit(i, j + 1) + 1,
        visit(i + 1, j + 1) + Number(a[i] !== target[j]));
      if (transpose && i + 1 < a.length && j + 1 < target.length &&
          a[i] === target[j + 1] && a[i + 1] === target[j])
        best = Math.min(best, visit(i + 2, j + 2) + 1);
      memo.set(key, best);
      return best;
    };
    return visit(0, 0);
  };
  if (scope === 'whole') return Math.min(radius + 1, align(b));
  let best = radius + 1;
  const lastStart = scope === 'prefix' ? 0 : b.length;
  for (let start = 0; start <= lastStart; start++) {
    for (let length = Math.max(0, a.length - radius); length <= a.length + radius; length++) {
      if (start + length <= b.length) best = Math.min(best, align(b.slice(start, start + length)));
    }
  }
  return best;
}

export function adaptiveRadius(text) {
  const length = Array.from(fold(text)).length;
  return length < 3 ? 0 : length < 7 ? 1 : 2;
}

export function prepareQuery(text, options = {}) {
  const folded = fold(text);
  return {
    text: folded, points: Array.from(folded), words: folded.split(/\s+/u).filter(Boolean),
    radius: options.radius === 'adaptive' ? adaptiveRadius(text) : options.radius ?? 1,
    scope: options.scope ?? 'whole', transpose: options.transpose ?? true,
    lastPrefix: options.lastPrefix ?? true,
  };
}

function compareTuple(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

export function prepareNames(row, kinds) {
  const names = [];
  for (const name of row.names) {
    const kind = kinds.indexOf(name.kind);
    if (kind < 0) continue;
    const text = fold(name.text);
    const words = text.split(/\s+/u).filter(Boolean);
    names.push({ text, points: Array.from(text), words, kind });
  }
  return names;
}

export function scorePrepared(names, query, metric = distance) {
  const { text, radius, scope, transpose } = query;
  let best;
  const consider = (candidate, within, tier, kind) => {
    const edits = metric(text, candidate, radius, within, transpose);
    if (edits > radius) return;
    const score = [edits, tier, kind];
    if (!best || compareTuple(score, best) < 0) best = score;
  };
  if (scope === 'multiword') {
    let total = 0, maxKind = 0;
    for (let i = 0; i < query.words.length; i++) {
      let edits = radius + 1, selectedKind = 0;
      const within = query.lastPrefix && i === query.words.length - 1 ? 'prefix' : 'whole';
      for (const name of names) {
        for (const word of name.words) {
          const found = metric(query.words[i], word, radius, within, transpose);
          if (found < edits || found === edits && name.kind < selectedKind) { edits = found; selectedKind = name.kind; }
        }
      }
      total += edits; maxKind = Math.max(maxKind, selectedKind);
      if (total > radius) return;
    }
    return [total, 4, maxKind];
  }
  for (const name of names) {
    consider(name.text, 'whole', 0, name.kind);
    for (const word of name.words) consider(word, 'whole', 1, name.kind);
    if (scope === 'prefix') {
      consider(name.text, 'prefix', 2, name.kind);
      for (const word of name.words) consider(word, 'prefix', 2, name.kind);
    } else if (scope === 'infix') consider(name.text, 'infix', 3, name.kind);
  }
  return best;
}

export function scoreRow(row, query, kinds, metric = distance) {
  const score = scorePrepared(prepareNames(row, kinds), query, metric);
  if (!score) return;
  const ordinaryRank = findBestPostingRank(row.names, {
    phrase: query.text, words: query.words, kindRanks: createPostingKindRanks(kinds), prefixOnly: /^[^\p{S}]$/u.test(query.text),
  });
  return { id: row.id, score, ordinaryRank, row };
}

export function compareMatches(a, b) {
  const ordinaryA = Number(!Number.isFinite(a.ordinaryRank));
  const ordinaryB = Number(!Number.isFinite(b.ordinaryRank));
  return ordinaryA - ordinaryB ||
    (ordinaryA ? compareTuple(a.score, b.score) : a.ordinaryRank - b.ordinaryRank) ||
    (a.id < b.id ? -1 : Number(a.id > b.id));
}

export function scanPrepared(prepared, query, kinds) {
  const hits = [];
  for (const { row, names } of prepared) {
    if (!scorePrepared(names, query)) continue;
    hits.push(scoreRow(row, query, kinds));
  }
  hits.sort(compareMatches);
  return hits;
}

export function mergeOrdinary(ordinary, fuzzy, limit) {
  const seen = new Set(), merged = [];
  for (const item of ordinary) if (!seen.has(item.id)) { seen.add(item.id); merged.push(item); }
  for (const item of fuzzy) if (!seen.has(item.id)) { seen.add(item.id); merged.push(item); }
  return merged.slice(0, limit);
}
