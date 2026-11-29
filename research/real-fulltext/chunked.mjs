import { defaultAnalyzer, compileAnalyzer } from './analyzer.mjs';
import { fields, tokenize, encodePostingEntries, finishIndex } from './index.mjs';

// Bound the pending posting rows per term; dictionary, metadata and compressed
// output still grow with the corpus. A disk sink would be a separate candidate.
export function buildChunkedIndex(rows, { positions = true, analyzer = defaultAnalyzer, chunkRows = 256, preAnalyzed = false } = {}) {
  compileAnalyzer(analyzer);
  if (!Number.isSafeInteger(chunkRows) || chunkRows < 1) throw new RangeError('chunkRows must be a positive integer');
  const terms = new Map(), ids = [], documentLengths = [], pages = [], lexicon = new Map();
  let totalTokens = 0, occurrences = 0, rawPostingBytes = 0, pendingRows = 0, pendingPositions = 0;
  let maxPendingRows = 0, maxPendingPositions = 0;
  function flush(term) {
    if (!term.entries.length) return;
    const encoded = encodePostingEntries(term.entries, 0, term.entries.length, positions);
    // Copy away from the compressor's oversized output slab before retaining a page.
    term.chunks.push(pages.length); pages.push(Buffer.from(encoded.page)); rawPostingBytes += encoded.rawBytes;
    pendingRows -= term.entries.length; pendingPositions -= term.pendingPositions;
    term.entries = []; term.pendingPositions = 0;
  }
  for (const row of rows) {
    const doc = ids.length, perDoc = new Map(); let length = 0;
    ids.push(row.id);
    for (let field = 0; field < fields.length; field++) {
      const tokens = preAnalyzed ? row[fields[field]] : tokenize(row[fields[field]] ?? '', analyzer); length += tokens.length;
      for (let position = 0; position < tokens.length; position++) {
        const token = tokens[position]; let entry = perDoc.get(token);
        if (!entry) { entry = { doc, fields: positions ? [[], []] : [0, 0] }; perDoc.set(token, entry); }
        if (positions) entry.fields[field].push(position); else entry.fields[field]++;
      }
    }
    documentLengths.push(length); totalTokens += length; occurrences += length;
    for (const [token, entry] of perDoc) {
      let term = terms.get(token);
      if (!term) { term = { df: 0, entries: [], chunks: [], pendingPositions: 0 }; terms.set(token, term); }
      term.df++; term.entries.push(entry); pendingRows++;
      const added = positions ? entry.fields[0].length + entry.fields[1].length : 0;
      pendingPositions += added; term.pendingPositions += added;
      maxPendingRows = Math.max(maxPendingRows, pendingRows); maxPendingPositions = Math.max(maxPendingPositions, pendingPositions);
      if (term.entries.length === chunkRows) flush(term);
    }
  }
  for (const token of [...terms.keys()].sort()) {
    const term = terms.get(token); flush(term); lexicon.set(token, { df: term.df, chunks: term.chunks });
  }
  const index = finishIndex({ positions, analyzer, chunkRows, ids, lengths: Uint32Array.from(documentLengths),
    totalTokens, lexicon, pages, occurrences, rawPostingBytes });
  index.stats.builder = 'chunked'; index.stats.maxPendingRows = maxPendingRows; index.stats.maxPendingPositions = maxPendingPositions;
  return index;
}
