// Optional full Unicode case-fold experiment. The caller supplies a version-pinned
// official CaseFolding.txt; data tables are not added to the package runtime.
export function parseDefaultCaseFolding(data) {
  const mappings = new Map();
  for (const line of data.split('\n')) {
    const body = line.split('#')[0].trim();
    if (!body) continue;
    const [input, status, output] = body.split(';').map(part => part.trim());
    if (status !== 'C' && status !== 'F') continue;
    mappings.set(String.fromCodePoint(parseInt(input, 16)),
      String.fromCodePoint(...output.split(/\s+/u).map(hex => parseInt(hex, 16))));
  }
  return mappings;
}

export function defaultCaseFold(text, mappings) {
  let result = '';
  for (const point of text) result += mappings.get(point) ?? point;
  return result;
}

// D145 canonical caseless matching, stored in NFC rather than NFD.
// Starting in NFD matters for Greek ypogegrammeni and related edge cases.
export function canonicalCaselessText(text, mappings, { trim = true } = {}) {
  const folded = defaultCaseFold(text.normalize('NFD'), mappings).normalize('NFC');
  return trim ? folded.trim() : folded;
}
