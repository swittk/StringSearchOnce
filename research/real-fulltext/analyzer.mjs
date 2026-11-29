// Analyzer descriptors belong to immutable generations; no document language labels.
const cache = new WeakMap();
export function fold(text) { return text.normalize('NFC').toLowerCase().replaceAll('ς', 'σ').normalize('NFC'); }
export function analyzerProfile(kind = 'intl-word', requestedLocale = 'und') {
  const resolvedLocale = kind === 'intl-word' ? new Intl.Segmenter(requestedLocale, { granularity: 'word' }).resolvedOptions().locale : null;
  return { kind, requestedLocale: kind === 'intl-word' ? requestedLocale : null, resolvedLocale,
    normalization: 'NFC-lowercase-sigma-NFC', icu: process.versions.icu, unicode: process.versions.unicode };
}
export const defaultAnalyzer = analyzerProfile();
export function compileAnalyzer(profile = defaultAnalyzer) {
  let analyze = cache.get(profile); if (analyze) return analyze;
  if (profile.icu !== process.versions.icu || profile.unicode !== process.versions.unicode) throw new Error('Analyzer runtime differs from this generation');
  if (profile.kind === 'intl-word') {
    const segmenter = new Intl.Segmenter(profile.resolvedLocale, { granularity: 'word' });
    if (segmenter.resolvedOptions().locale !== profile.resolvedLocale) throw new Error('Persisted analyzer locale is unavailable');
    analyze = text => { const tokens = []; for (const part of segmenter.segment(fold(text))) if (part.isWordLike) tokens.push(part.segment); return tokens; };
  } else if (profile.kind === 'character-bigram') {
    analyze = text => {
      const tokens = [], runs = fold(text).match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
      for (const run of runs) { const points = Array.from(run); if (points.length === 1) tokens.push(points[0]); else for (let i = 1; i < points.length; i++) tokens.push(points[i - 1] + points[i]); }
      return tokens;
    };
  } else throw new Error('Unknown analyzer kind');
  cache.set(profile, analyze); return analyze;
}
export function tokenize(text, profile = defaultAnalyzer) { return compileAnalyzer(profile)(text); }
