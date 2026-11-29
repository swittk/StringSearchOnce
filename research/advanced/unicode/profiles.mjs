// Experimental text profiles. This module is not part of the package runtime.
const graphemeSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
const latinWithMarks = /(\p{Script=Latin})(\p{M}+)/gu;
const diacritic = /^\p{Diacritic}$/u;

export const profiles = ['strict', 'latin-accent', 'thai-sara-am', 'compatibility', 'drop-marks'];

export function normalizeText(source, profile = 'strict', options = {}) {
  const { caseSensitive = false, trim = true } = options;
  let text = source.normalize(profile === 'compatibility' ? 'NFKC' : 'NFC');
  if (!caseSensitive) text = text.toLowerCase().replaceAll('ς', 'σ');
  if (profile === 'latin-accent') {
    text = text.normalize('NFD').replace(latinWithMarks, (_match, base, marks) => {
      let retained = base;
      for (const point of marks) if (!diacritic.test(point)) retained += point;
      return retained;
    });
  } else if (profile === 'thai-sara-am') {
    // Optional representation rule, not Unicode canonical equality.
    // Put sara am's nikhahit before preceding tone marks, retaining the tone.
    text = text.replace(/([\u0e48-\u0e4b]*)\u0e33/gu, '\u0e4d$1\u0e32');
    text = text.replace(/([\u0e48-\u0e4b]+)\u0e4d\u0e32/gu, '\u0e4d$1\u0e32');
  } else if (profile === 'drop-marks') {
    // Lossy negative control: this also erases Thai vowels and tones.
    text = text.normalize('NFD').replace(/\p{M}/gu, '');
  }
  text = text.normalize('NFC');
  return trim ? text.trim() : text;
}

export function units(text, unit = 'codepoint') {
  if (unit === 'codepoint') return Array.from(text);
  const result = [];
  for (const part of graphemeSegmenter.segment(text)) result.push(part.segment);
  return result;
}

// Unbounded reference-sized matrices are only used for short-string experiments.
export function distance(left, right, { unit = 'codepoint', profile = 'strict', transpose = true } = {}) {
  const a = units(normalizeText(left, profile), unit);
  const b = units(normalizeText(right, profile), unit);
  const rows = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = 0; i <= a.length; i++) rows[i][0] = i;
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      let value = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + Number(a[i - 1] !== b[j - 1]));
      if (transpose && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        value = Math.min(value, rows[i - 2][j - 2] + 1);
      rows[i][j] = value;
    }
  }
  return rows[a.length][b.length];
}

/**
 * A source cover, not a one-to-one character offset promise.
 * Every normalized code point maps to its original grapheme(s).
 * Merge adjacent groups if normalization crosses their original boundary.
 * Wider contexts get an explicit, correct but coarse whole-source cover.
 */
export function normalizeWithSourceMap(source, profile = 'strict', options = {}) {
  const untrimmed = { ...options, trim: false };
  const groups = [];
  let merged = 0;
  for (const part of graphemeSegmenter.segment(source)) {
    let group = { start: part.index, end: part.index + part.segment.length,
      text: normalizeText(part.segment, profile, untrimmed) };
    while (groups.length) {
      const prior = groups[groups.length - 1];
      const joined = normalizeText(source.slice(prior.start, group.end), profile, untrimmed);
      if (joined === prior.text + group.text) break;
      groups.pop();
      group = { start: prior.start, end: group.end, text: joined };
      merged++;
    }
    groups.push(group);
  }
  const full = normalizeText(source, profile, untrimmed);
  let joined = '';
  for (const group of groups) joined += group.text;
  let precision = merged ? 'merged-grapheme-cover' : 'grapheme-cover';
  if (joined !== full) {
    groups.length = 0;
    groups.push({ start: 0, end: source.length, text: full });
    precision = 'whole-source-cover';
  }
  const points = [];
  const starts = [];
  const ends = [];
  for (const group of groups) {
    for (const point of group.text) {
      points.push(point);
      starts.push(group.start);
      ends.push(group.end);
    }
  }
  let first = 0;
  let last = points.length;
  if (options.trim !== false) {
    while (first < last && !points[first].trim()) first++;
    while (last > first && !points[last - 1].trim()) last--;
  }
  return {
    text: points.slice(first, last).join(''),
    points: points.slice(first, last),
    sourceStarts: Uint32Array.from(starts.slice(first, last)),
    sourceEnds: Uint32Array.from(ends.slice(first, last)),
    precision,
    merged,
  };
}

export function sourceCover(mapped, startPoint, endPoint) {
  let start = Infinity;
  let end = 0;
  for (let i = startPoint; i < endPoint; i++) {
    start = Math.min(start, mapped.sourceStarts[i]);
    end = Math.max(end, mapped.sourceEnds[i]);
  }
  return { start, end };
}

export function firstLiteralCover(source, query, profile = 'strict', options = {}) {
  const mapped = normalizeWithSourceMap(source, profile, options);
  const needle = Array.from(normalizeText(query, profile, options));
  if (!needle.length) return;
  outer: for (let i = 0; i + needle.length <= mapped.points.length; i++) {
    for (let j = 0; j < needle.length; j++) if (needle[j] !== mapped.points[i + j]) continue outer;
    const cover = sourceCover(mapped, i, i + needle.length);
    return { ...cover, text: source.slice(cover.start, cover.end), precision: mapped.precision };
  }
}

export function runtimeSignature(profile = 'strict', unit = 'codepoint') {
  return { profile, profileVersion: 1, unit, node: process.version,
    unicode: process.versions.unicode, icu: process.versions.icu,
    segmenter: 'Intl.Segmenter/und/grapheme' };
}
