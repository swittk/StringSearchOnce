import assert from 'node:assert/strict';

export const kinds = ['title', 'alias', 'tag'];
export function token(n) {
  let x = (n + 1) >>> 0, text = '';
  for (let i = 0; i < 9; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    text += String.fromCharCode(97 + x % 26);
  }
  return text + n.toString(36);
}
const aliases = [
  (text, i) => 'โคมไฟ ' + text + ' รุ่น ' + i % 43,
  (text, i) => '光の庭 ' + text + ' 電気 ' + i % 43,
  (text, i) => 'مصباح ' + text + ' إصدار ' + i % 43,
  (text, i) => 'Café ' + text + ' Édition ' + i % 43,
  (text, i) => 'Λάμπα ' + text + ' σειρά ' + i % 43,
  (text, i) => 'Абажур ' + text + ' серия ' + i % 43,
];
/** Same deterministic three-name fixture used for the product qualification. */
export function catalog(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: 'item-' + String(i).padStart(8, '0'),
    names: [
      { kind: 'title', text: 'Silver ' + token(i) + ' coffee grinder' },
      { kind: 'alias', text: aliases[i % aliases.length](token(i + count), i) },
      { kind: 'tag', text: 'category ' + i % 37 + (i % 307 === 0 ? ' 🪴' : '') },
    ],
  }));
}
export function readerState(Api, native, fuzzy, rows, sourceDelayMs = 0) {
  const byId = rows instanceof Map ? rows : new Map(rows.map(row => [row.id, row]));
  const generation = native.manifest.generation;
  const io = { nativeCalls: 0, nativePages: 0, nativeBytes: 0, fuzzyCalls: 0, fuzzyPages: 0,
    fuzzyBytes: 0, sourceCalls: 0, sourceIds: 0, sourceRows: 0 };
  const nativeStore = { async readPages(gen, kind, numbers) {
    assert.equal(gen, generation); io.nativeCalls++;
    const result = new Map();
    for (const number of numbers) {
      const bytes = native.pages.get(kind)[number]; result.set(number, bytes);
      io.nativePages++; io.nativeBytes += bytes.length;
    }
    return result;
  } };
  const sidecar = { async readPages(gen, numbers) {
    assert.equal(gen, generation); io.fuzzyCalls++;
    const result = new Map();
    for (const number of numbers) {
      const bytes = fuzzy.pages[number]; result.set(number, bytes);
      io.fuzzyPages++; io.fuzzyBytes += bytes.length;
    }
    return result;
  } };
  const access = { getId: row => row.id, getNames: row => row.names, async fetchSources(ids) {
    io.sourceCalls++; io.sourceIds += ids.length;
    if (sourceDelayMs) await new Promise(resolve => setTimeout(resolve, sourceDelayMs));
    const result = ids.flatMap(id => byId.has(id) ? [byId.get(id)] : []);
    io.sourceRows += result.length; return result;
  } };
  return { reader: new Api.FuzzyReader(native.manifest, nativeStore, fuzzy.manifest, sidecar),
    nativeStore, access, io };
}
export const signature = result => result.results.map(hit =>
  [hit.object.id, hit.stage, hit.kind, hit.distance ?? null, hit.scope ?? null]);
export const counters = result => Object.fromEntries(
  ['sourceReads', 'sourceCandidates', 'sourceRows', 'cursorSteps', 'states', 'editCells', 'termKeys']
    .map(key => [key, result[key]]));
export const delta = (now, previous) =>
  Object.fromEntries(Object.keys(now).map(key => [key, now[key] - previous[key]]));
