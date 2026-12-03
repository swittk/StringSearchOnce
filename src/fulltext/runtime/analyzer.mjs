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
  const compiled = cache.get(profile); if (compiled) return compiled.analyze;
  let analyze, sourceProbe;
  if (profile.icu !== process.versions.icu || profile.unicode !== process.versions.unicode) throw new Error('Analyzer runtime differs from this generation');
  if (profile.kind === 'intl-word') {
    const segmenter = new Intl.Segmenter(profile.resolvedLocale, { granularity: 'word' });
    if (segmenter.resolvedOptions().locale !== profile.resolvedLocale) throw new Error('Persisted analyzer locale is unavailable');
    analyze = text => { const tokens = []; for (const part of segmenter.segment(fold(text))) if (part.isWordLike) tokens.push(part.segment); return tokens; };
    // Folded source and resolved groups are borrowed only for this synchronous call.
    sourceProbe = (folded, groups) => {
      let segments;
      for (let groupAt = 0; groupAt < groups.length; groupAt++) {
        const group = groups[groupAt]; if (!group.length) continue;
        const term = group[0].term;
        let at = folded.indexOf(term);
        while (at !== -1) {
          segments ??= segmenter.segment(folded);
          const part = segments.containing(at);
          if (part.isWordLike && part.index === at && part.segment === term) return true;
          // All skipped positions belong to this same nonmatching segment.
          at = folded.indexOf(term, part.index + part.segment.length);
        }
      }
      return false;
    };
  } else if (profile.kind === 'character-bigram') {
    analyze = text => {
      const tokens = [], runs = fold(text).match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
      for (const run of runs) { const points = Array.from(run); if (points.length === 1) tokens.push(points[0]); else for (let i = 1; i < points.length; i++) tokens.push(points[i - 1] + points[i]); }
      return tokens;
    };
  } else throw new Error('Unknown analyzer kind');
  cache.set(profile, { analyze, sourceProbe }); return analyze;
}
// Private probe accepts an already-folded field and uses the existing Segmenter.
export function compileSourceProbe(profile = defaultAnalyzer) {
  compileAnalyzer(profile); return cache.get(profile).sourceProbe;
}
export function tokenize(text, profile = defaultAnalyzer) { return compileAnalyzer(profile)(text); }
