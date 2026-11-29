import { PackedTextReader } from './packed.mjs';
import { finishTextSearch } from './index.mjs';

/** Sparse exact-OR control: no document-sized scratch arrays, one Map entry per touched document. */
export class SparseTextReader extends PackedTextReader {
  async search(options = {}) {
    const { text, mode = 'and', slop = 0, limit = 10, weights = [3, 1], maxEdits = 0,
      maxExpansions = Infinity, fetchSources, sourceBatch = 64, maxCandidates = Infinity, sourcePolicy = 'current' } = options;
    if (mode !== 'or' || maxEdits) return super.search(options);
    const stats = { readCalls: 0, pages: 0, bytes: 0, decodes: 0, postings: 0, nominated: 0,
      positionalRejected: 0, earlyCandidates: 0, earlyRejected: 0, sourceCalls: 0, sourceCandidates: 0, verified: 0 };
    const expansion = this.expand(text, { maxEdits, maxExpansions }), { tokens, groups } = expansion;
    if (!tokens.length) return { results: [], stats, complete: !expansion.truncated.length, expansion };
    const total = this.index.ids.length, average = this.index.totalTokens / total, ranked = new Map(), seen = new Set();
    for (let i = 0; i < tokens.length; i++) {
      if (seen.has(tokens[i])) continue; seen.add(tokens[i]);
      for (const choice of groups[i]) {
        const blocks = await this.loadPacked(choice.term, stats), idf = Math.log1p((total - choice.df + .5) / (choice.df + .5));
        for (const block of blocks) for (let row = 0; row < block.docs.length; row++) {
          const doc = block.docs[row], frequency = block.counts[row * 2] * weights[0] + block.counts[row * 2 + 1] * weights[1];
          const score = idf * frequency * 2.2 / (frequency + 1.2 * (.25 + .75 * this.index.lengths[doc] / (average || 1)));
          const previous = ranked.get(doc); if (previous) previous.score += score; else ranked.set(doc, { doc, score });
        }
      }
    }
    stats.nominated = ranked.size;
    return finishTextSearch(this.index, [...ranked.values()], expansion,
      { mode, slop, limit, fetchSources, sourceBatch, maxCandidates, rankHeap: true, sourcePolicy }, stats);
  }
}
