import { PackedTextReader } from './packed.mjs';
import { finishTextSearch } from './index.mjs';

/** Exact OR specialization: reusable dense scores, touched ordinals, and no ranked-row objects. */
export class TouchedTextReader extends PackedTextReader {
  constructor(index, store, options) {
    super(index, store, options);
    this.scores = new Float64Array(index.ids.length);
    this.epochs = new Uint32Array(index.ids.length);
    this.epoch = 0;
  }
  async search(options = {}) {
    const { text, mode = 'and', slop = 0, limit = 10, weights = [3, 1], maxEdits = 0,
      maxExpansions = Infinity, fetchSources, sourceBatch = 64, maxCandidates = Infinity, sourcePolicy = 'current' } = options;
    // Positional and expanded-term contracts retain the independently qualified general path.
    if (mode !== 'or' || maxEdits !== 0 || this.busy) return super.search(options);
    this.busy = true;
    try {
    const stats = { readCalls: 0, pages: 0, bytes: 0, decodes: 0, postings: 0, nominated: 0,
      positionalRejected: 0, earlyCandidates: 0, earlyRejected: 0, sourceCalls: 0, sourceCandidates: 0, verified: 0 };
    const expansion = this.expand(text, { maxEdits, maxExpansions }), { tokens, groups } = expansion;
    if (!tokens.length) return { results: [], stats, complete: !expansion.truncated.length, expansion };
    if (++this.epoch === 0x100000000) { this.epochs.fill(0); this.epoch = 1; }
    const epoch = this.epoch, scores = this.scores, epochs = this.epochs, candidates = [], seen = new Set();
    const total = this.index.ids.length, average = this.index.totalTokens / total;
    for (let term = 0; term < tokens.length; term++) {
      if (seen.has(tokens[term])) continue;
      seen.add(tokens[term]);
      for (const choice of groups[term]) {
        const blocks = await this.loadPacked(choice.term, stats);
        const idf = Math.log1p((total - choice.df + 0.5) / (choice.df + 0.5));
        for (const block of blocks) for (let row = 0; row < block.docs.length; row++) {
          const doc = block.docs[row], frequency = block.counts[row * 2] * weights[0] + block.counts[row * 2 + 1] * weights[1];
          const contribution = idf * frequency * 2.2 /
            (frequency + 1.2 * (0.25 + 0.75 * this.index.lengths[doc] / (average || 1))) / (choice.edits + 1);
          if (epochs[doc] !== epoch) { epochs[doc] = epoch; scores[doc] = contribution; candidates.push(doc); }
          else scores[doc] += contribution;
        }
      }
    }
    stats.nominated = candidates.length;
    stats.retainedScoreBytes = this.scores.byteLength + this.epochs.byteLength;
    return await finishTextSearch(this.index, candidates, expansion,
      { mode, slop, limit, fetchSources, sourceBatch, maxCandidates, rankHeap: true, rankScores: scores, sourcePolicy }, stats);
    } finally { this.busy = false; }
  }
}
