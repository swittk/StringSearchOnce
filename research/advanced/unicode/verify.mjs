import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { profiles, normalizeText, normalizeWithSourceMap, sourceCover, firstLiteralCover, units, distance, runtimeSignature } from './profiles.mjs';
import { equivalentPairs, distinctionPairs, editPairs, sourceExamples } from './fixture.mjs';
import { parseDefaultCaseFolding, defaultCaseFold, canonicalCaselessText } from './casefold.mjs';

const result = { runtime: runtimeSignature(), equivalences: [], collisions: [], edits: [], maps: {}, baseline: {} };
for (const pair of equivalentPairs) {
  const matched = [];
  for (const profile of profiles) {
    if (normalizeText(pair.a, profile) === normalizeText(pair.b, profile)) matched.push(profile);
  }
  assert.deepEqual(matched, pair.expected, pair.label);
  result.equivalences.push({ label: pair.label, matched });
}
for (const pair of distinctionPairs) {
  const collapsed = [];
  for (const profile of profiles) {
    if (normalizeText(pair.a, profile) === normalizeText(pair.b, profile)) collapsed.push(profile);
  }
  assert(!collapsed.includes('strict'), pair.label);
  assert(!collapsed.includes('thai-sara-am'), pair.label);
  result.collisions.push({ label: pair.label, collapsed });
}
for (const pair of editPairs) {
  result.edits.push({ ...pair, codepoint: distance(pair.a, pair.b),
    grapheme: distance(pair.a, pair.b, { unit: 'grapheme' }) });
}
assert.equal(distance('abcd', 'acbd'), 1);
assert.equal(distance('abcd', 'acbd', { transpose: false }), 2);
assert.equal(distance('กิ่', 'ขู๊'), 3);
assert.equal(distance('กิ่', 'ขู๊', { unit: 'grapheme' }), 1);
assert.equal(distance('x👩🏽‍💻y', 'xy'), 4);
assert.equal(distance('x👩🏽‍💻y', 'xy', { unit: 'grapheme' }), 1);

// Independent radius-one edit-script enumeration for short words.
const alphabet = ['a', 'b', '🪴'];
let generatedChecks = 0;
function enumerateEdits(word) {
  const points = Array.from(word);
  const found = new Set([word]);
  for (let i = 0; i <= points.length; i++) {
    for (const char of alphabet) found.add([...points.slice(0, i), char, ...points.slice(i)].join(''));
    if (i === points.length) continue;
    found.add([...points.slice(0, i), ...points.slice(i + 1)].join(''));
    for (const char of alphabet) found.add([...points.slice(0, i), char, ...points.slice(i + 1)].join(''));
    if (i + 1 < points.length) found.add([...points.slice(0, i), points[i + 1], points[i], ...points.slice(i + 2)].join(''));
  }
  return found;
}
let words = [''];
for (let depth = 0, frontier = ['']; depth < 3; depth++) {
  const next = [];
  for (const prefix of frontier) for (const char of alphabet) next.push(prefix + char);
  words.push(...next);
  frontier = next;
}
for (const a of words) {
  const edits = enumerateEdits(a);
  for (const b of words) {
    assert.equal(distance(a, b) <= 1, edits.has(b), JSON.stringify([a, b]));
    generatedChecks++;
  }
}
result.generatedEditChecks = generatedChecks;

const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
const precisionCounts = {};
let mappingChecks = 0;
function checkMap(source, profile, allWindows = true) {
  const mapped = normalizeWithSourceMap(source, profile);
  assert.equal(mapped.text, normalizeText(source, profile));
  assert.equal(mapped.points.length, mapped.sourceStarts.length);
  assert.equal(mapped.points.length, mapped.sourceEnds.length);
  precisionCounts[mapped.precision] = (precisionCounts[mapped.precision] || 0) + 1;
  const boundaries = new Set([0, source.length]);
  for (const part of segmenter.segment(source)) boundaries.add(part.index);
  for (let i = 0; i < mapped.points.length; i++) {
    assert(boundaries.has(mapped.sourceStarts[i]));
    assert(boundaries.has(mapped.sourceEnds[i]));
    assert(mapped.sourceStarts[i] < mapped.sourceEnds[i]);
    if (i) assert(mapped.sourceStarts[i] >= mapped.sourceStarts[i - 1]);
  }
  const n = mapped.points.length;
  for (let i = 0; i < n; i++) {
    const last = allWindows ? n : i + 1;
    for (let end = i + 1; end <= last; end++) {
      const cover = sourceCover(mapped, i, end);
      const actual = normalizeText(source.slice(cover.start, cover.end), profile, { trim: false });
      assert(actual.includes(mapped.points.slice(i, end).join('')), JSON.stringify({ source, profile, i, end, actual }));
      mappingChecks++;
    }
  }
}
for (const source of sourceExamples) for (const profile of profiles) checkMap(source, profile);
for (const pair of equivalentPairs) for (const source of [pair.a, pair.b]) for (const profile of profiles) checkMap(source, profile);

assert.deepEqual(firstLiteralCover('xx Cafe\u0301 yy', 'café'), { start: 3, end: 8, text: 'Cafe\u0301', precision: 'grapheme-cover' });
assert.deepEqual(firstLiteralCover('xx İx yy', 'i\u0307x'), { start: 3, end: 5, text: 'İx', precision: 'grapheme-cover' });
assert.deepEqual(firstLiteralCover('xㄱㅏy', '가', 'compatibility'), { start: 1, end: 3, text: 'ㄱㅏ', precision: 'merged-grapheme-cover' });
assert.equal(firstLiteralCover('น้ำ', 'น\u0e4d\u0e49\u0e32', 'thai-sara-am').text, 'น้ำ');
assert.equal(firstLiteralCover('x👩🏽‍💻y', '👩').text, '👩🏽‍💻');

// Optional official Unicode conformance files are supplied by path, never downloaded by this runner.
const ucdDirectory = process.argv[3];
if (ucdDirectory) {
  const normalizationBytes = await readFile(resolve(ucdDirectory, 'NormalizationTest.txt'));
  const foldingBytes = await readFile(resolve(ucdDirectory, 'CaseFolding.txt'));
  const mappings = parseDefaultCaseFolding(foldingBytes.toString('utf8'));
  for (const [point, expected] of mappings) {
    assert.equal(defaultCaseFold(point, mappings), expected);
    assert.equal(defaultCaseFold(expected, mappings), expected);
  }
  for (const [a, b] of [['Straße', 'STRASSE'], ['ſ', 's'], ['ﬃ', 'ffi'], ['Ꭰ', 'ꭰ'], ['ϑ', 'θ']]) {
    assert.equal(canonicalCaselessText(a, mappings), canonicalCaselessText(b, mappings));
  }
  assert.notEqual(canonicalCaselessText('İ', mappings), canonicalCaselessText('I', mappings));
  assert.notEqual(canonicalCaselessText('ปา', mappings), canonicalCaselessText('ป่า', mappings));
  let records = 0;
  for (const line of normalizationBytes.toString('utf8').split('\n')) {
    const body = line.split('#')[0].trim();
    if (!body || body.startsWith('@')) continue;
    const columns = body.split(';').slice(0, 5).map((col) =>
      String.fromCodePoint(...col.trim().split(/\s+/u).map((hex) => parseInt(hex, 16))));
    const [c1, c2, c3, c4, c5] = columns;
    assert.equal(canonicalCaselessText(c1, mappings), canonicalCaselessText(c2, mappings));
    assert.equal(canonicalCaselessText(c1, mappings), canonicalCaselessText(c3, mappings));
    for (const text of [c1, c2, c3]) {
      assert.equal(text.normalize('NFC'), c2);
      assert.equal(text.normalize('NFD'), c3);
    }
    for (const text of columns) {
      assert.equal(text.normalize('NFKC'), c4);
      assert.equal(text.normalize('NFKD'), c5);
    }
    for (const profile of ['strict', 'compatibility']) checkMap(c1, profile, false);
    records++;
  }
  const graphemeBytes = await readFile(resolve(ucdDirectory, 'GraphemeBreakTest.txt'));
  let graphemeRecords = 0;
  for (const line of graphemeBytes.toString('utf8').split('\n')) {
    const body = line.split('#')[0].trim();
    if (!body) continue;
    const expected = [];
    let current = '';
    for (const item of body.split(/\s+/u)) {
      if (item === '÷') { if (current) expected.push(current); current = ''; }
      else if (item !== '×') current += String.fromCodePoint(parseInt(item, 16));
    }
    if (current) expected.push(current);
    assert.deepEqual(units(expected.join(''), 'grapheme'), expected, body);
    graphemeRecords++;
  }
  result.ucd = { normalizationRecords: records, graphemeRecords,
    caseFoldMappings: mappings.size, caseFoldSha256: createHash('sha256').update(foldingBytes).digest('hex'),
    normalizationSha256: createHash('sha256').update(normalizationBytes).digest('hex'),
    graphemeSha256: createHash('sha256').update(graphemeBytes).digest('hex') };
}
result.maps = { windowsChecked: mappingChecks, precisionCounts };

// Exercise the actual released engine against a separate direct scanning oracle.
const baselineFile = process.argv[2] || resolve('dist/index.js');
const { buildPostingGeneration, PostingReader, foldPostingText } = await import(pathToFileURL(baselineFile));
const strings = [...sourceExamples];
for (const pair of [...equivalentPairs, ...distinctionPairs, ...editPairs]) {
  strings.push(pair.a, pair.b);
}
const rows = strings.map((text, i) => ({ id: 'u' + String(i).padStart(5, '0'),
  names: [{ kind: 'title', text }, { kind: 'alias', text: 'item ' + i }] }));
const built = buildPostingGeneration(rows, { generation: 'unicode-research', kinds: ['title', 'alias'] });
const byId = new Map(rows.map(row => [row.id, row]));
const reader = new PostingReader(built.manifest, {
  async readPages(generation, kind, numbers) {
    assert.equal(generation, built.manifest.generation);
    return new Map(numbers.map(n => [n, built.pages.get(kind)[n]]));
  },
});
const queries = new Set(['café', 'cafe', 'ΟΣ', 'Σ', 'ος', 'İ', 'i\u0307', 'I', 'i',
  'ตำ', 'ต\u0e4dา', 'น้ำ', 'น\u0e4d้า', 'ป่า', 'กิน', 'หลังอาหาร', '👩', '👩🏽‍💻',
  '🪴', '𐐀', 'oﬃ', 'office', 'H₂', 'H2', '각', 'กิ่', 'a b', 'café item']);
for (const pair of equivalentPairs) { queries.add(pair.a); queries.add(pair.b); }
for (const text of strings) assert.equal(foldPostingText(text), normalizeText(text));
function directIds(query, caseSensitive) {
  const fold = text => caseSensitive ? text.normalize('NFC').trim() :
    text.normalize('NFC').toLowerCase().replaceAll('ς', 'σ').normalize('NFC').trim();
  const phrase = fold(query);
  const words = phrase.split(/\s+/u);
  const prefixOnly = Array.from(phrase).length === 1 && !/^\p{S}$/u.test(phrase);
  const ranked = [];
  for (const row of byId.values()) {
    let rank = Infinity;
    const texts = row.names.map(name => fold(name.text));
    for (let i = 0; i < texts.length; i++) {
      if (texts[i] === phrase) rank = Math.min(rank, i);
      else if (texts[i].startsWith(phrase)) rank = Math.min(rank, 2 + i);
    }
    if (!prefixOnly && rank === Infinity) {
      const tokens = texts.flatMap(text => text.split(/\s+/u));
      if (words.every(word => tokens.some(token => token.startsWith(word)))) rank = 4;
      else if (words.every(word => texts.some(text => text.includes(word)))) rank = 5;
    }
    if (rank < Infinity) ranked.push({ id: row.id, rank });
  }
  ranked.sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : Number(a.id > b.id)));
  return ranked.map(row => row.id);
}
let baselineQueries = 0;
let unsupported = 0;
for (const text of queries) {
  for (const caseSensitive of [false, true]) {
    const options = { text, caseSensitive, limit: rows.length,
      fetchSources: async ids => ids.flatMap(id => byId.has(id) ? [byId.get(id)] : []),
      getId: row => row.id, getNames: row => row.names };
    try {
      const actual = await reader.search(options);
      assert.deepEqual(actual.results.map(hit => hit.object.id), directIds(text, caseSensitive),
        JSON.stringify({ text, caseSensitive }));
      baselineQueries++;
    } catch (error) {
      const folded = caseSensitive ? text.normalize('NFC').trim() : normalizeText(text);
      const points = folded.split(/\s+/u).map(word => Array.from(word));
      if (points.length > 1 && points.every(chars => chars.length === 1 && !/^\p{S}$/u.test(chars[0]))) {
        assert.match(String(error), /POSTING_QUERY_TOO_SHORT/);
        unsupported++;
      } else throw error;
    }
  }
}
result.baseline = { rows: rows.length, queries: baselineQueries, unsupported,
  compressedBytes: [...built.pages.values()].reduce((sum, pages) => sum + pages.reduce((s, p) => s + p.length, 0), 0) };
result.passed = true;
console.log(JSON.stringify(result, null, 2));
