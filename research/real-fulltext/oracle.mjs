import { defaultAnalyzer } from './analyzer.mjs';
import { tokenize } from './index.mjs';

// Independent source-scan oracle: no posting encoder, reader, position matcher or edit DP.
function oneEdit(left, right) {
  const a = Array.from(left), b = Array.from(right);
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const differences = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) differences.push(i);
    if (differences.length <= 1) return true;
    return differences.length === 2 && differences[1] === differences[0] + 1 &&
      a[differences[0]] === b[differences[1]] && a[differences[1]] === b[differences[0]];
  }
  const longer = a.length > b.length ? a : b, shorter = a.length > b.length ? b : a;
  for (let removed = 0; removed < longer.length; removed++) {
    let equal = true;
    for (let i = 0; i < shorter.length; i++) if (shorter[i] !== longer[i < removed ? i : i + 1]) { equal = false; break; }
    if (equal) return true;
  }
  return false;
}
function orderedSource(tokens, groups, slop) {
  function walk(group, previous, start) {
    if (group === groups.length) return previous - start - (groups.length - 1) <= slop;
    for (let position = previous + 1; position < tokens.length; position++) {
      if (position - start > groups.length - 1 + slop) break;
      if (groups[group].has(tokens[position]) && walk(group + 1, position, start)) return true;
    }
    return false;
  }
  for (let start = 0; start < tokens.length; start++)
    if (groups[0].has(tokens[start]) && walk(1, start, start)) return true;
  return false;
}
export function prepareOracle(rows, analyzer = defaultAnalyzer) {
  const docs = [], df = new Map();
  let totalLength = 0;
  for (const row of rows) {
    const parts = [tokenize(row.title ?? '', analyzer), tokenize(row.body ?? '', analyzer)];
    const unique = new Set([...parts[0], ...parts[1]]);
    for (const term of unique) df.set(term, (df.get(term) ?? 0) + 1);
    const length = parts[0].length + parts[1].length;
    totalLength += length; docs.push({ id: row.id, parts, length });
  }
  return { docs, df, average: totalLength / rows.length, analyzer };
}
export function oracle(data, { text, mode = 'and', slop = 0, weights = [3, 1], maxEdits = 0, limit = Infinity } = {}) {
  if (maxEdits > 1) throw Error('oracle covers exact or radius-one OSA');
  const query = tokenize(text, data.analyzer), groups = [];
  for (const value of query) {
    const choices = new Set();
    for (const term of data.df.keys()) if (term === value || (maxEdits && oneEdit(value, term))) choices.add(term);
    groups.push(choices);
  }
  if (!query.length) return [];
  const results = [];
  for (const doc of data.docs) {
    const present = groups.map(group => doc.parts.some(part => part.some(term => group.has(term))));
    if (mode === 'or' ? !present.some(Boolean) : !present.every(Boolean)) continue;
    if ((mode === 'phrase' || mode === 'near') && !doc.parts.some(part => orderedSource(part, groups, mode === 'phrase' ? 0 : slop))) continue;
    let score = 0; const seen = new Set();
    for (let i = 0; i < query.length; i++) {
      if (seen.has(query[i])) continue;
      seen.add(query[i]); let best = 0;
      for (const term of groups[i]) {
        let frequency = 0;
        for (let field = 0; field < doc.parts.length; field++)
          for (const actual of doc.parts[field]) if (actual === term) frequency += weights[field];
        if (!frequency) continue;
        const idf = Math.log(1 + (data.docs.length - data.df.get(term) + 0.5) / (data.df.get(term) + 0.5));
        const value = idf * (frequency * (1.2 + 1)) /
          (frequency + 1.2 * (1 - 0.75 + 0.75 * doc.length / (data.average || 1))) / (term === query[i] ? 1 : 2);
        best = Math.max(best, value);
      }
      score += best;
    }
    results.push({ id: doc.id, score });
  }
  results.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  return results.slice(0, limit);
}
