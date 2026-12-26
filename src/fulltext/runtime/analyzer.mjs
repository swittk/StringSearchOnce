// Analyzer descriptors belong to immutable generations; no document language labels.
const cache = new WeakMap();
export function fold(text) {
  const normalized = text.normalize('NFC');
  const lower = normalized.toLowerCase();
  // Check after case conversion, which can introduce a final sigma.
  const folded = typeof lower === 'string' && !lower.includes('ς') ? lower : lower.replaceAll('ς', 'σ');
  // Equality with the first NFC result proves the final normalization
  // is redundant, regardless of script or length.
  return typeof text === 'string' && folded === normalized ? normalized : folded.normalize('NFC');
}
export function analyzerProfile(kind = 'intl-word', requestedLocale = 'und') {
  const resolvedLocale = kind === 'intl-word' ? new Intl.Segmenter(requestedLocale, { granularity: 'word' }).resolvedOptions().locale : null;
  return { kind, requestedLocale: kind === 'intl-word' ? requestedLocale : null, resolvedLocale,
    normalization: 'NFC-lowercase-sigma-NFC', icu: process.versions.icu, unicode: process.versions.unicode };
}
export const defaultAnalyzer = analyzerProfile();
// Word boundaries of folded text. ASCII letters and digits and the letters of
// scripts written with spaces always join each other. A middle character joins
// its neighbors only between two of them. Separators never join, except that a
// following combining mark belongs to them. Hangul syllables join each other,
// but only the segmenter can tell what they do next to other letters.
const OTHER = 0, WORD = 1, SEPARATOR = 2, MIDDLE = 3, HANGUL = 4;
const KINDS = new Uint8Array(128).fill(SEPARATOR);
KINDS.fill(WORD, 48, 58).fill(OTHER, 65, 91).fill(WORD, 97, 123);
KINDS[95] = OTHER;
for (const middle of ".,;:'\"") KINDS[middle.charCodeAt(0)] = MIDDLE;
function kindAt(text, at) {
  if (at < 0 || at >= text.length) return SEPARATOR;
  const code = text.charCodeAt(at);
  if (code < 128) return KINDS[code];
  // Latin, Greek, Cyrillic and Arabic.
  if (code >= 0xdf && code < 0x250 && code !== 0xf7 || code >= 0x3ac && code <= 0x3ce || code >= 0x430 && code <= 0x481 ||
    code >= 0x620 && code <= 0x64a || code >= 0x671 && code <= 0x6d3) return WORD;
  if (code >= 0xac00 && code <= 0xd7a3) return HANGUL;
  // Include the ideographic space, comma, full stop and corner brackets.
  return code >= 0x3000 && code <= 0x3002 || code >= 0x300c && code <= 0x300f ? SEPARATOR : OTHER;
}
// Some engines do not report words that end in a digit. No engine reports every
// such segment with an underscore or an emoji.
const NUMBERED = /^[^\p{ExtPict}_]*\p{Nd}[^\p{ExtPict}_]*$/u;
function isWord(part) { return part.isWordLike || NUMBERED.test(part.segment); }
/** Common characters that never attach to a preceding separator. */
function startsSegment(code) {
  return code < 128 || code >= 0xc0 && code < 0x250 || code >= 0x4e00 && code <= 0x9fff || code >= 0xac00 && code <= 0xd7a3 ||
    code >= 0xe01 && code <= 0xe30 || code >= 0x3041 && code <= 0x3096 || code >= 0x30a1 && code <= 0x30fa ||
    code >= 0x386 && code <= 0x481 || code >= 0x5d0 && code <= 0x5ea || code >= 0x620 && code <= 0x64a ||
    code >= 0x904 && code <= 0x939 || code >= 0x1e00 && code <= 0x1eff;
}
/** Whether the plain word before `end` certainly stops there. */
function wordEnds(text, end) {
  const next = kindAt(text, end);
  return next === SEPARATOR || next === MIDDLE && kindAt(text, end + 1) !== WORD &&
    (end + 1 >= text.length || text.charCodeAt(end + 1) < 128);
}
/** From a segment boundary, the end of a plain word, the negated end of a
 * separator, or 0 when only the segmenter can tell. */
function plainEnd(text, at) {
  const kind = kindAt(text, at);
  if (kind === WORD || kind === HANGUL) {
    let end = at + 1;
    while (kindAt(text, end) === kind) end++;
    return wordEnds(text, end) ? end : 0;
  }
  return kind !== OTHER && (at + 1 === text.length || startsSegment(text.charCodeAt(at + 1))) ? -at - 1 : 0;
}
/** The next certain boundary after text which needs the segmenter. */
function stretchEnd(text, at) {
  do at++; while (kindAt(text, at) !== SEPARATOR);
  return at;
}
/** The last certain boundary at or before a place, or `least` without one after it. */
function stretchStart(text, at, least) {
  while (at > least && (kindAt(text, at - 1) !== SEPARATOR || !startsSegment(text.charCodeAt(at)))) at--;
  return at;
}
/** 1 when the text at this place is certainly one word, 0 when it is
 * certainly not, and -1 when only the segmenter can tell. */
function plainWord(text, at, end) {
  const kind = kindAt(text, at);
  if (kind !== WORD && kind !== HANGUL) return -1;
  for (let i = at + 1; i < end; i++) if (kindAt(text, i) !== kind) return -1;
  const before = kindAt(text, at - 1), after = kindAt(text, end), previous = kindAt(text, at - 2);
  if (before === kind || after === kind) return 0;
  if (before !== SEPARATOR && (before !== MIDDLE || previous !== SEPARATOR && previous !== MIDDLE)) return -1;
  return wordEnds(text, end) ? 1 : -1;
}
// Segment only the stretches that need it, joined into texts of about this many
// characters. That bounds the working text without a segmenter call per stretch.
// Nothing joins across a line feed.
const JOINED = 1024;
function analyzeTexts(segmenter, texts) {
  // Plain words and the lengths of the stretches between them.
  const pieces = [], ends = [], joined = [];
  let open = '';
  for (const value of texts) {
    const text = fold(value);
    for (let at = 0; at < text.length;) {
      const end = plainEnd(text, at);
      if (end < 0) { at = -end; continue; }
      const stop = end || stretchEnd(text, at), part = text.slice(at, stop);
      if (end) pieces.push(part);
      else {
        pieces.push(part.length);
        if (open && open.length + part.length > JOINED) { joined.push(open); open = ''; }
        open += part + '\n';
      }
      at = stop;
    }
    ends.push(pieces.length);
  }
  joined.push(open);
  const result = [];
  let at = 0, text = joined[0], next = 1, parts;
  for (let i = 0, piece = 0; i < ends.length; i++) {
    const tokens = [];
    for (; piece < ends[i]; piece++) {
      const value = pieces[piece];
      if (typeof value === 'string') { tokens.push(value); continue; }
      if (at === text.length) { text = joined[next++]; at = 0; parts = undefined; }
      parts ??= segmenter.segment(text)[Symbol.iterator]();
      // Read up to the line feed, which is a segment of its own.
      for (const stop = at + value + 1; at < stop;) {
        const part = parts.next().value;
        at += part.segment.length;
        if (isWord(part)) tokens.push(part.segment);
      }
    }
    result.push(tokens);
  }
  return result;
}
/** Walks the words of folded text forward from a certain boundary. Every
 * segmenter call holds memory outside the heap until it is collected, so one
 * call covers all stretches in a window of the text. */
class WordCursor {
  constructor(segmenter, text) {
    this.segmenter = segmenter; this.text = text;
    this.window = undefined; this.windowAt = this.windowEnd = 0;
    this.moveTo(0);
  }
  /** Continue from a certain boundary. */
  moveTo(at) { this.start = this.end = this.at = this.stretchEnd = at; this.word = undefined; }
  next() {
    const { text } = this;
    while (this.at < text.length) {
      const { at } = this;
      if (at >= this.stretchEnd) {
        const end = plainEnd(text, at);
        if (end) this.at = Math.abs(end);
        if (end > 0) return this.found(at, text.slice(at, end));
        if (end) continue;
        this.stretchEnd = stretchEnd(text, at);
        if (at < this.windowAt || this.stretchEnd > this.windowEnd) {
          this.windowAt = at; this.windowEnd = stretchEnd(text, Math.min(at + JOINED, text.length) - 1);
          this.window = this.segmenter.segment(text.slice(at, this.windowEnd));
        }
      }
      // Some engines miss the segment when asked for the first half of a pair.
      const pair = text.codePointAt(at) > 0xffff ? 1 : 0;
      const part = this.window.containing(at + pair - this.windowAt);
      // Neighboring spaces can form one segment, which may start before this one.
      this.at = this.windowAt + part.index + part.segment.length;
      if (isWord(part)) return this.found(at, part.segment);
    }
    return false;
  }
  found(start, word) { this.start = start; this.end = this.at; this.word = word; return true; }
}
export function compileAnalyzer(profile = defaultAnalyzer) {
  const compiled = cache.get(profile); if (compiled) return compiled.analyze;
  let analyze, analyzeAll, sourceProbe, orderedProbe;
  if (profile.icu !== process.versions.icu || profile.unicode !== process.versions.unicode) throw new Error('Analyzer runtime differs from this generation');
  if (profile.kind === 'intl-word') {
    const segmenter = new Intl.Segmenter(profile.resolvedLocale, { granularity: 'word' });
    if (segmenter.resolvedOptions().locale !== profile.resolvedLocale) throw new Error('Persisted analyzer locale is unavailable');
    analyzeAll = texts => analyzeTexts(segmenter, texts);
    analyze = text => analyzeAll([text])[0];
    // Move forward to the first word that ends after a place.
    const reachWord = (cursor, at) => {
      const from = stretchStart(cursor.text, at, cursor.at);
      if (from > cursor.at) cursor.moveTo(from);
      while (cursor.end <= at) if (!cursor.next()) return false;
      return true;
    };
    // Folded source and resolved groups are borrowed only for this synchronous call.
    sourceProbe = (folded, groups) => {
      let cursor;
      for (let groupAt = 0; groupAt < groups.length; groupAt++) {
        const group = groups[groupAt]; if (!group.length) continue;
        const term = group[0].term;
        cursor?.moveTo(0);
        for (let at = folded.indexOf(term); at !== -1;) {
          const plain = plainWord(folded, at, at + term.length);
          if (plain === 1) return true;
          if (plain === 0) { at = folded.indexOf(term, at + term.length); continue; }
          cursor ??= new WordCursor(segmenter, folded);
          if (!reachWord(cursor, at)) break;
          if (cursor.start === at && cursor.word === term) return true;
          // A different candidate can start before the next word, but not
          // inside this one.
          at = folded.indexOf(term, cursor.start <= at ? cursor.end : at + 1);
        }
      }
      return false;
    };
    // Walk forward once, following every start whose next words may still
    // match. Without one, skip to the next occurrence of the first term.
    orderedProbe = (folded, terms, slop) => {
      for (const term of new Set(terms)) if (!folded.includes(term)) return false;
      const first = terms[0], cursor = new WordCursor(segmenter, folded);
      const matched = [], skipped = [], exact = slop === 0;
      // For an exact phrase, how many first terms also end each of its prefixes.
      const again = exact ? [0] : undefined;
      if (exact) for (let i = 1, same = 0; i < terms.length; i++) {
        while (same && terms[i] !== terms[same]) same = again[same - 1];
        again.push(terms[i] === terms[same] ? ++same : same);
      }
      for (let at = folded.indexOf(first); at !== -1;) {
        const plain = plainWord(folded, at, at + first.length);
        if (plain === 0) { at = folded.indexOf(first, at + first.length); continue; }
        if (plain === 1) cursor.moveTo(at);
        if (!reachWord(cursor, at)) return false;
        if (cursor.start !== at || cursor.word !== first) {
          at = folded.indexOf(first, cursor.start <= at ? cursor.end : at + 1); continue;
        }
        if (terms.length === 1) return true;
        // Only the longest match is needed; the shorter ones follow from it.
        for (let next = 1; exact && next;) {
          if (!cursor.next()) return false;
          while (next && cursor.word !== terms[next]) next = again[next - 1];
          if (cursor.word === terms[next] && ++next === terms.length) return true;
        }
        matched[0] = 1; skipped[0] = 0;
        for (let open = exact ? 0 : 1; open;) {
          if (!cursor.next()) return false;
          let kept = 0;
          for (let i = 0; i < open; i++) {
            let next = matched[i], extra = skipped[i];
            if (cursor.word === terms[next]) { if (++next === terms.length) return true; }
            else if (++extra > slop) continue;
            matched[kept] = next; skipped[kept++] = extra;
          }
          if (cursor.word === first) { matched[kept] = 1; skipped[kept++] = 0; }
          open = kept;
        }
        at = folded.indexOf(first, cursor.end);
      }
      return false;
    };
  } else if (profile.kind === 'character-bigram') {
    analyze = text => {
      const tokens = [], runs = fold(text).match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
      for (const run of runs) { const points = Array.from(run); if (points.length === 1) tokens.push(points[0]); else for (let i = 1; i < points.length; i++) tokens.push(points[i - 1] + points[i]); }
      return tokens;
    };
    analyzeAll = texts => texts.map(analyze);
  } else throw new Error('Unknown analyzer kind');
  cache.set(profile, { analyze, analyzeAll, sourceProbe, orderedProbe }); return analyze;
}
/** Analyze several texts at once. */
export function compileBatchAnalyzer(profile = defaultAnalyzer) {
  compileAnalyzer(profile); return cache.get(profile).analyzeAll;
}
/** Whether a folded field contains the word of any group. */
export function compileSourceProbe(profile = defaultAnalyzer) {
  compileAnalyzer(profile); return cache.get(profile).sourceProbe;
}
/** Ordered counterpart: every term in one folded field, within the slop. */
export function compileOrderedProbe(profile = defaultAnalyzer) {
  compileAnalyzer(profile); return cache.get(profile).orderedProbe;
}
export function tokenize(text, profile = defaultAnalyzer) { return compileAnalyzer(profile)(text); }
