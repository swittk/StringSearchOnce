import { PackedTextReader } from './packed.mjs';
import { tokenize } from './index.mjs';

function contribution(index, doc, title, body, weights, idf, average) {
  const frequency = title * weights[0] + body * weights[1];
  return idf * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * index.lengths[doc] / (average || 1)));
}
class Cursor {
  constructor(blocks, order, idf, bound) { this.blocks = blocks; this.order = order; this.idf = idf; this.upper = bound.upper; this.blockUpper = bound.blockUpper; this.block = 0; this.row = 0; this.refresh(); }
  refresh() { this.doc = this.block < this.blocks.length ? this.blocks[this.block].docs[this.row] : Infinity; }
  next() { if (++this.row === this.blocks[this.block].docs.length) { this.block++; this.row = 0; } this.refresh(); }
  seek(target) {
    let low = this.block, high = this.blocks.length;
    while (low < high) { const mid = (low + high) >>> 1, docs = this.blocks[mid].docs; if (docs[docs.length - 1] < target) low = mid + 1; else high = mid; }
    this.block = low; this.row = 0;
    if (low < this.blocks.length) {
      const docs = this.blocks[low].docs; low = 0; high = docs.length;
      while (low < high) { const mid = (low + high) >>> 1; if (docs[mid] < target) low = mid + 1; else high = mid; }
      this.row = low;
    }
    this.refresh();
  }
  score(index, weights, average) { const block = this.blocks[this.block]; return contribution(index, this.doc, block.counts[this.row * 2], block.counts[this.row * 2 + 1], weights, this.idf, average); }
}

/** Exact OR WAND control. All posting pages are loaded; pruning reduces score work, not page I/O. */
export class WandTextReader extends PackedTextReader {
  constructor(index, store, options) { super(index, store, options); this.upperBounds = new Map(); }
  async search(options = {}) {
    const { text, mode = 'and', limit = 10, weights = [3, 1], maxEdits = 0, maxExpansions = Infinity,
      fetchSources, sourceBatch = 64, maxCandidates = Infinity, sourcePolicy = 'current' } = options;
    if (sourcePolicy === 'snapshot' && fetchSources) throw new TypeError('Snapshot mode cannot carry a source filter');
    if (mode !== 'or' || maxEdits || maxCandidates !== Infinity || !Number.isSafeInteger(limit) || limit <= 0 ||
      weights.some(value => !Number.isFinite(value) || value < 0 || value > 1000000)) return super.search(options);
    const expansion = this.expand(text, { maxEdits, maxExpansions }), { tokens, groups } = expansion;
    const stats = { readCalls: 0, pages: 0, bytes: 0, decodes: 0, postings: 0, nominated: 0,
      positionalRejected: 0, earlyCandidates: 0, earlyRejected: 0, sourceCalls: 0, sourceCandidates: 0, verified: 0,
      boundScoredPostings: 0, wandScoredPostings: 0, seeks: 0, pivots: 0, sourceRejected: 0, blockSkips: 0 };
    if (!tokens.length) return { results: [], stats, complete: !expansion.truncated.length, expansion };
    const total = this.index.ids.length, average = this.index.totalTokens / total, cursors = [], seen = new Set(), terms = new Set();
    const weightKey = weights.join(',');
    if (this.boundWeights !== weightKey) { this.boundWeights = weightKey; this.upperBounds = new Map(); }
    const bounds = this.upperBounds;
    for (let i = 0; i < tokens.length; i++) {
      if (seen.has(tokens[i])) continue; seen.add(tokens[i]);
      for (const choice of groups[i]) {
        terms.add(choice.term);
        const blocks = await this.loadPacked(choice.term, stats), idf = Math.log1p((total - choice.df + 0.5) / (choice.df + 0.5));
        let bound = bounds.get(choice.term);
        if (bound === undefined) {
          bound = { upper: 0, blockUpper: this.blockSkipping ? new Float64Array(blocks.length) : null };
          // Maximum of the exact floating-point contribution, not an approximate BM25 formula.
          for (let b = 0; b < blocks.length; b++) {
            const block = blocks[b]; let maximum = 0;
            for (let row = 0; row < block.docs.length; row++) {
              maximum = Math.max(maximum, contribution(this.index, block.docs[row], block.counts[row * 2], block.counts[row * 2 + 1], weights, idf, average));
              stats.boundScoredPostings++;
            }
            bound.upper = Math.max(bound.upper, maximum);
            if (bound.blockUpper) bound.blockUpper[b] = maximum;
          }
          bounds.set(choice.term, bound);
        }
        if (blocks.length) cursors.push(new Cursor(blocks, cursors.length, idf, bound));
      }
    }
    const heap = [], pending = [], ids = this.index.ids;
    const worse = (a, b) => a.score < b.score || a.score === b.score && ids[a.doc] > ids[b.doc];
    function sift(at) {
      const value = heap[at];
      for (;;) { let child = at * 2 + 1; if (child >= heap.length) break;
        if (child + 1 < heap.length && worse(heap[child + 1], heap[child])) child++;
        if (!worse(heap[child], value)) break; heap[at] = heap[child]; at = child;
      }
      heap[at] = value;
    }
    function insert(value) {
      if (heap.length < limit) {
        let at = heap.length; heap.push(value);
        while (at) { const parent = (at - 1) >>> 1; if (!worse(value, heap[parent])) break; heap[at] = heap[parent]; at = parent; }
        heap[at] = value;
      } else if (worse(heap[0], value)) { heap[0] = value; sift(0); }
    }
    const useful = value => heap.length < limit || worse(heap[0], value);
    const flush = async () => {
      if (!pending.length) return;
      const requested = pending.map(value => ids[value.doc]); stats.sourceCalls++; stats.sourceCandidates += requested.length;
      const current = new Map((await fetchSources(requested)).map(row => [row.id, row]));
      for (const value of pending) {
        const row = current.get(ids[value.doc]); if (!row) { stats.sourceRejected++; continue; }
        stats.verified++;
        if (!['title', 'body'].some(field => tokenize(row[field] ?? '', this.index.analyzer).some(term => terms.has(term)))) { stats.sourceRejected++; continue; }
        insert(value);
      }
      pending.length = 0;
    };
    for (;;) {
      const active = cursors.filter(cursor => cursor.doc !== Infinity).sort((a, b) => a.doc - b.doc || a.order - b.order);
      if (!active.length) break;
      const threshold = heap.length === limit ? heap[0].score : -Infinity;
      if (this.blockSkipping && threshold !== -Infinity) {
        let end = Infinity, upper = 0;
        for (const cursor of active) { const docs = cursor.blocks[cursor.block].docs; end = Math.min(end, docs[docs.length - 1]); }
        for (const cursor of cursors) if (cursor.doc <= end) upper += cursor.blockUpper[cursor.block];
        if (upper < threshold) {
          for (const cursor of active) if (cursor.doc <= end) { cursor.seek(end + 1); stats.seeks++; }
          stats.blockSkips++; continue;
        }
      }
      let pivot = Infinity;
      for (const candidate of active) {
        let upper = 0;
        // Original query-term order makes monotone FP addition an exact upper bound on the scorer.
        // Including all equal-document cursors also preserves score ties at the cutoff.
        for (const cursor of cursors) if (cursor.doc <= candidate.doc) upper += cursor.upper;
        if (upper >= threshold) { pivot = candidate.doc; break; }
      }
      if (pivot === Infinity) break;
      stats.pivots++;
      if (active[0].doc !== pivot) {
        for (const cursor of active) { if (cursor.doc >= pivot) break; cursor.seek(pivot); stats.seeks++; }
        continue;
      }
      let score = 0;
      for (const cursor of cursors) if (cursor.doc === pivot) { score += cursor.score(this.index, weights, average); stats.wandScoredPostings++; cursor.next(); }
      stats.nominated++; const value = { doc: pivot, score };
      if (useful(value)) { if (sourcePolicy === 'snapshot') insert(value); else pending.push(value); }
      if (pending.length >= sourceBatch) await flush();
    }
    await flush();
    const results = heap.sort((a, b) => b.score - a.score || (ids[a.doc] < ids[b.doc] ? -1 : 1)).map(value => ({ id: ids[value.doc], score: value.score }));
    stats.cachedUpperBounds = bounds.size; stats.cachedBlockBoundBytes = 0;
    for (const bound of bounds.values()) stats.cachedBlockBoundBytes += bound.blockUpper?.byteLength ?? 0;
    return { results, stats, complete: !expansion.truncated.length, expansion };
  }
}

export class BlockWandTextReader extends WandTextReader {
  constructor(index, store, options) { super(index, store, options); this.blockSkipping = true; }
}
