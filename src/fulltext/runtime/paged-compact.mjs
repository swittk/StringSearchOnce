import { sharedPageCache, PAGE_BYTES, DOCUMENT_BYTES, decodeIdentity } from './query-pages.mjs';
import { compileAnalyzer, compileSourceProbe, compileOrderedProbe, fold } from './analyzer.mjs';
import {
  inverseDocumentFrequency, lengthNormalization, scorePreparedFrequency, orderedWithin, canUseWeighted31,
  weighted31Constant, weighted31Upper, useCorpusStatistics, scaleCorpusBlock, scaleCorpusTerm,
} from './ranking.mjs';
import { decodePackedRaw, QueryInflater } from './query-inflater.mjs';
import { mayMatchOrdered } from './bounded-position-codec.mjs';

const SEEK_GROW = 0, SEEK_GROWN = 1, SEEK_BINARY = 2, SEEK_BISECTED = 3;
const SEEK_SELECT = 4, SEEK_LOAD = 5, SEEK_LOADED = 6, SEEK_DONE = 7;

// A complete head has exactly 256 increasing ordinals. Each comparison
// selects the half containing the first row at or beyond the target.
// The caller verifies that row at + 15 qualifies.
function nearLowerBound(docs, target, at) {
  at += docs[at + 7] < target ? 8 : 0;
  at += docs[at + 3] < target ? 4 : 0;
  at += docs[at + 1] < target ? 2 : 0;
  return at + (docs[at] < target ? 1 : 0);
}

// The caller verifies that the last row qualifies.
function fullLowerBound(docs, target) {
  let at = docs[127] < target ? 128 : 0;
  at += docs[at + 63] < target ? 64 : 0;
  at += docs[at + 31] < target ? 32 : 0;
  at += docs[at + 15] < target ? 16 : 0;
  at += docs[at + 7] < target ? 8 : 0;
  at += docs[at + 3] < target ? 4 : 0;
  at += docs[at + 1] < target ? 2 : 0;
  return at + (docs[at] < target ? 1 : 0);
}

// Each cursor owns its descriptor outputs. Both compact and wide
// frames overwrite all scalar fields, including the singleton counts.
function blockRecord() {
  return { listStart: 0, listSize: 0, first: 0, headOffset: 0, positionOffset: 0,
    headBytes: 0, positionBytes: 0, last: 0, title: 0, body: 0, maxScore: 0 };
}

export class BlockCursor {
  constructor(reader, term, stats, inflater, signal, rawScratch, weightedConstant) {
    this.weightedConstant = weightedConstant;
    this.blockLast = -1;
    this.idf = inverseDocumentFrequency(term.df, reader.manifest.documents);
    // Match the scorer's original multiplication order. Other frequencies
    // must still multiply by idf before applying the scale.
    this.unitNumerator = this.idf * 1 * 2.2;
    this.inflater = inflater; this.signal = signal; this.rawScratch = rawScratch;
    this.reader = reader; this.term = term; this.stats = stats; this.at = 0; this.row = 0; this.doc = Infinity;
    // A cursor can receive completed columns, allocate a short head or
    // decode a full head first. Keep the same fields in all cases.
    this.scratch = { charge: 0, completed: undefined, headColumns: undefined,
      counts: undefined, docs: undefined, fullHead: undefined,
      offsets: undefined, points: undefined, positionWorkspace: undefined,
      positionBookkeepingBytes: 0, fused: undefined, packetReader: undefined, masks: undefined };
    // A decoded block and a suspended seek can arrive in either order.
    // The records themselves are still created only when needed.
    this.block = undefined;
    this.seekState = undefined;
    this.positionBlock = undefined; this.positionBudget = undefined; this.masks = undefined;
    this.profile = undefined; this.meta = undefined;
    this.termMaximum = this.weightedBlockMaximum = this.weightedTermMaximum = Infinity;
    this.corpusScale = undefined; this.corpusFloor = undefined; this.originalWeightedBound = false;
    // A frame hint belongs to the three reusable descriptors. Installing
    // the first hint must not add fields to a cursor during traversal.
    this.metadataRecords = reader.metadata.blockInto ?
      { first: blockRecord(), second: blockRecord(), third: blockRecord() } : undefined;
  }
  readMetadataBlock(ordinal, found) {
    const records = this.metadataRecords;
    if (!records) return this.reader.metadata.block(ordinal, this.stats);
    // The current descriptor and the best seek candidate remain stable while a
    // third record receives the next probe. Each cursor belongs to one query.
    let output = records.first;
    if (output === this.meta || output === found) output = records.second;
    if (output === this.meta || output === found) output = records.third;
    return this.reader.metadata.blockInto(ordinal, output, this.stats, undefined, records);
  }
  async initialize() {
    if (!this.term.blocks) return;
    let meta = this.metadataRecords ?
      this.reader.metadata.blockInto(this.term.firstBlock, this.metadataRecords.first,
        this.stats, this, this.metadataRecords) :
      this.readMetadataBlock(this.term.firstBlock);
    if (meta instanceof Promise) meta = await meta;
    this.meta = meta; this.doc = meta.first; this.blockLast = meta.last;
    this.termMaximum = this.term.blocks === 1 ? this.meta.maxScore : this.term.maxScore;
    this.originalWeightedBound = !this.profile || this.profile[0] === 3 && this.profile[1] === 1;
    if (this.weightedConstant !== undefined) {
      this.weightedBlockMaximum = this.meta.tightBlock ?? (this.originalWeightedBound ? weighted31Upper(this.meta.maxScore, this.weightedConstant) : Infinity);
      this.weightedTermMaximum = this.term.blocks === 1 ? this.weightedBlockMaximum : this.meta.tightTerm ?? (this.originalWeightedBound ? weighted31Upper(this.termMaximum, this.weightedConstant) : Infinity);
    }
    if (this.corpusScale !== undefined) { scaleCorpusTerm(this); scaleCorpusBlock(this); }
  }
  async load() {
    if (this.block) return;
    const bytes = await this.reader.bytes.range('postings.bin', this.meta.offset, this.meta.bytes, this.stats, this.signal);
    let raw;
    if (this.rawScratch) {
      if (!this.rawScratch.bytes || this.rawScratch.bytes.byteLength < this.meta.rawBytes) {
        this.rawScratch.bytes = Buffer.allocUnsafeSlow(this.meta.rawBytes);
        this.stats.rawScratchAllocations++; this.stats.rawScratchAllocatedBytes += this.meta.rawBytes;
        this.stats.rawScratchPeakBytes = Math.max(this.stats.rawScratchPeakBytes, this.meta.rawBytes);
      }
      raw = await this.inflater.decodeInto(bytes, this.rawScratch.bytes.subarray(0, this.meta.rawBytes), { signal: this.signal });
    } else raw = await this.inflater.decode(bytes, this.meta.rawBytes, { signal: this.signal });
    // Parse synchronously before another cursor can reuse this query's raw view.
    this.block = decodePackedRaw(raw, this.reader.manifest.positions, this.scratch); this.row = 0;
    this.stats.pages++; this.stats.decodes++; this.stats.postings += this.block.docs.length;
    this.stats.postingBytes += this.meta.bytes; this.stats.rawBytes += raw.byteLength;
    this.stats.maxRawBytes = Math.max(this.stats.maxRawBytes, raw.byteLength);
  }
  next() {
    if (this.block && ++this.row < this.block.docs.length) { this.doc = this.block.docs[this.row]; return; }
    this.at++; this.block = undefined; this.row = 0;
    if (this.at === this.term.blocks) { this.doc = Infinity; return; }
    const meta = this.readMetadataBlock(this.term.firstBlock + this.at);
    if (meta instanceof Promise) return this.resumeNext(meta);
    this.setBlock(meta);
  }
  // Only crossing into an unloaded descriptor needs an async continuation.
  // A row advance within a decoded block does not capture this cursor.
  async resumeNext(pending) { this.setBlock(await pending); }
  setBlock(meta) {
    this.meta = meta; this.doc = meta.first; this.blockLast = meta.last;
    if (this.weightedConstant !== undefined) this.weightedBlockMaximum = meta.tightBlock ?? (this.originalWeightedBound ? weighted31Upper(meta.maxScore, this.weightedConstant) : Infinity);
    if (this.corpusScale !== undefined) scaleCorpusBlock(this);
  }
  seek(target) {
    if (this.doc >= target) return;
    if (!this.block || this.meta.last < target) return this.seekPage(target);
    this.seekDecoded(target);
  }
  seekDecoded(target) {
    // This row is already known to precede the target. For dense
    // intersections the next posting often satisfies the seek alone.
    const docs = this.block.docs;
    let low = this.row + 1, high = docs.length;
    const next = docs[low];
    if (next < target && high === 256 && docs[255] >= target) {
      // The last row qualifies and the next row does not, so a second
      // row is present even when this seek finishes at the block edge.
      if (docs[low + 1] >= target) low++;
      else {
        // Near the end, the final sixteen rows contain every possible
        // match. Earlier positions in that window are below target.
        const start = Math.min(low + 2, 240);
        low = docs[start + 15] >= target
          ? nearLowerBound(docs, target, start) : fullLowerBound(docs, target);
      }
    } else if (next < target) {
      low++;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (docs[middle] < target) low = middle + 1; else high = middle;
      }
    }
    this.row = low; this.doc = docs[low];
  }
  seekPage(target) {
    if (this.doc >= target) return;
    const phase = this.meta.last < target ? SEEK_GROW : SEEK_LOAD;
    const pending = this.drainSeekPage(phase, target, this.at + 1, this.term.blocks, 1, 0);
    if (pending) return this.resumeSeekPage(this.seekState, pending);
  }
  // Keep the interval and its qualifying descriptor in local variables.
  // Save them only when a descriptor read or posting load needs to wait.
  pauseSeek(phase, target, low, high, step, probe, found, pending) {
    const state = this.seekState ??= { phase: SEEK_DONE, target: 0, low: 0, high: 0,
      step: 0, probe: 0, found: undefined };
    state.phase = phase; state.target = target; state.low = low; state.high = high;
    state.step = step; state.probe = probe; state.found = found;
    return pending;
  }
  async resumeSeekPage(state, pending) {
    try {
      do {
        const value = await pending;
        if (this.signal?.aborted) throw this.signal.reason;
        pending = this.drainSeekPage(state.phase, state.target, state.low, state.high,
          state.step, state.probe, state.found, value);
      } while (pending);
    } finally { state.phase = SEEK_DONE; state.found = undefined; }
  }
  drainSeekPage(phase, target, low, high, step, probe, found, value) {
    for (;;) {
      switch (phase) {
        case SEEK_GROW: {
          if (low >= high) { phase = SEEK_BINARY; continue; }
          // Most crossings need the next descriptor. Grow only the unknown range.
          probe = Math.min(this.at + step, high - 1);
          phase = SEEK_GROWN;
          value = this.readMetadataBlock(this.term.firstBlock + probe, found);
          if (value instanceof Promise)
            return this.pauseSeek(phase, target, low, high, step, probe, found, value);
          // Fall through on synchronous descriptor hits.
        }
        case SEEK_GROWN: {
          const meta = value; value = undefined;
          if (meta.last >= target) {
            high = probe; found = meta;
          } else {
            low = probe + 1; step *= 2; phase = SEEK_GROW;
            continue;
          }
          // The qualifying high descriptor is already available.
        }
        case SEEK_BINARY: {
          // high is a known qualifying descriptor, or the exhausted-list sentinel.
          if (low >= high) { phase = SEEK_SELECT; continue; }
          // Shift only the distance. The endpoints may both be above
          // 2^31, and the sum of two valid ordinals can exceed 2^32.
          const width = high - low;
          probe = low + (width <= 0xffffffff ? width >>> 1 : Math.floor(width / 2));
          phase = SEEK_BISECTED;
          value = this.readMetadataBlock(this.term.firstBlock + probe, found);
          if (value instanceof Promise)
            return this.pauseSeek(phase, target, low, high, step, probe, found, value);
          // Fall through on synchronous descriptor hits.
        }
        case SEEK_BISECTED: {
          const meta = value; value = undefined;
          if (meta.last < target) low = probe + 1;
          else { high = probe; found = meta; }
          phase = SEEK_BINARY; continue;
        }
        case SEEK_SELECT: {
          this.stats.skippedPages += low - this.at - Number(Boolean(this.block));
          this.at = low; this.block = undefined; this.row = 0;
          if (low === this.term.blocks) {
            this.doc = Infinity; return;
          }
          this.setBlock(found); found = undefined;
          // Continue directly to the selected descriptor's first row.
        }
        case SEEK_LOAD: {
          if (this.doc >= target) { return; }
          phase = SEEK_LOADED;
          const pending = this.load();
          if (pending) return this.pauseSeek(phase, target, low, high, step, probe, found, pending);
          // A synchronous head is ready for the same row search.
        }
        case SEEK_LOADED: {
          const docs = this.block.docs;
          let low = this.row, high = docs.length;
          // Check the newly decoded endpoints. Keep an exclusive
          // sentinel if the last posting does not reach this ordinal.
          if (low < high && docs[low] < target) low++;
          if (low < high && docs[high - 1] >= target) high--;
          while (low < high) {
            const distance = high - low;
            const middle = low + (distance <= 0xffffffff ? distance >>> 1 : Math.floor(distance / 2));
            if (docs[middle] < target) low = middle + 1; else high = middle;
          }
          this.row = low; this.doc = docs[low]; return;
        }
        case SEEK_DONE: return;
      }
    }
  }
  loadPositions() {}
  positions(field) {
    const at = this.row * 2 + field;
    return this.block.points.subarray(this.block.offsets[at], this.block.offsets[at + 1]);
  }
}
// For a cursor at or behind the essential minimum, the partition
// already supplies the code: 0 at the minimum or 1 for a possible probe.
// A cursor ahead of it, or a failed probe, contributes nothing.
const ESSENTIAL_HERE = 0, POSSIBLE_PROBE = 1, TERM_ABSENT = 2, EXACT_PROBE = 3;

// One fixed-width allocation belongs to this query; no state scales with doc IDs.
class MaxScoreState {
  constructor(cursors, weighted31, stats) {
    const length = cursors.length, backing = new ArrayBuffer(length * 30);
    this.maxima = new Float64Array(backing, 0, length);
    this.prefix = new Float64Array(backing, length * 8, length);
    this.scores = new Float64Array(backing, length * 16, length);
    this.order = new Uint32Array(backing, length * 24, length);
    this.nonEssential = new Uint8Array(backing, length * 28, length);
    this.membership = new Uint8Array(backing, length * 29, length);
    this.count = 0; this.threshold = -Infinity; this.stats = stats; this.weighted31 = weighted31;
    this.singleEssential = -1; this.nextEssential = Infinity;
    this.scoreStart = 0; this.scoreEnd = length;
    this.probeStart = length; this.probeEnd = 0;
    stats.maxScoreStateAllocatedBytes = (stats.maxScoreStateAllocatedBytes ?? 0) + backing.byteLength;
    stats.maxScoreActivations ??= 0; stats.maxScorePartitions ??= 0;
    stats.maxScoreNonEssentialTerms ??= 0; stats.maxScoreCandidates ??= 0;
    stats.maxScorePartialRejections ??= 0; stats.maxScoreNonEssentialProbes ??= 0;
    stats.maxScoreBlockRejections ??= 0;
    for (let i = 0; i < length; i++) {
      const value = weighted31 ? cursors[i].weightedTermMaximum : cursors[i].termMaximum;
      this.maxima[i] = value;
      // Insert in query order, moving only strictly greater maxima.
      // The small-list bound keeps this work independent of long queries.
      let at = i;
      if (length <= 16) {
        while (at && this.maxima[this.order[at - 1]] > value) {
          this.order[at] = this.order[at - 1];
          at--;
        }
      }
      this.order[at] = i;
    }
    if (length > 16) this.order.sort((a, b) => this.maxima[a] - this.maxima[b] || a - b);
    if (length > 16) {
      // Sums of the same terms in any two orders differ by less than this margin.
      const margin = 1 + 2 * length * Number.EPSILON;
      for (let at = 0, sum = 0; at < length; at++) this.prefix[at] = (sum += this.maxima[this.order[at]]) * margin;
      return;
    }
    for (let at = 0; at < length; at++) {
      this.nonEssential[this.order[at]] = 1;
      let sum = 0;
      // A sorted prefix still needs its bound folded in original query order.
      for (let i = 0; i < length; i++) if (this.nonEssential[i]) sum += this.maxima[i];
      this.prefix[at] = sum;
    }
    this.nonEssential.fill(0);
  }
  update(threshold) {
    this.threshold = threshold; this.stats.maxScorePartitions++;
    const previous = this.count;
    while (this.count < this.order.length && this.prefix[this.count] < threshold) {
      const index = this.order[this.count++];
      this.nonEssential[index] = 1;
      this.probeStart = Math.min(this.probeStart, index);
      this.probeEnd = Math.max(this.probeEnd, index + 1);
      this.stats.maxScoreNonEssentialTerms++;
    }
    if (!previous && this.count) this.stats.maxScoreActivations++;
  }
  firstEssential(cursors) {
    // Only the suffix after the nonessential prefix competes. Equality
    // requires rescanning after the matching essential cursors advance.
    const order = this.order;
    if (this.count === order.length) return Infinity;
    let single = order[this.count], first = cursors[single].doc, next = Infinity;
    for (let at = this.count + 1; at < order.length; at++) {
      const i = order[at], doc = cursors[i].doc;
      if (doc < first) { next = first; first = doc; single = i; }
      else if (doc === first) { next = first; single = -1; }
      else if (doc < next) next = doc;
    }
    this.singleEssential = single; this.nextEssential = next;
    return first;
  }
  initialUpper(cursors, doc) {
    // Record absences for the window and the remaining probe prefix.
    // A scored term never reenters that prefix. Keep the original
    // query order for all sums, including a stale term's global maximum.
    // Probes can only eliminate possible matches. An already absent
    // prefix or suffix contributes zeros through every refold.
    // If the winner is unique, all other essential cursors are ahead.
    // The remaining probes belong to a prefix of the sorted order. Its
    // extent in query order expands only when the partition grows.
    const winner = this.singleEssential;
    const begin = winner < 0 ? 0 : Math.min(winner, this.probeStart);
    const stop = winner < 0 ? cursors.length : Math.max(winner + 1, this.probeEnd);
    let sum = 0, start = cursors.length, end = 0;
    for (let i = begin; i < stop; i++) {
      const cursor = cursors[i];
      // A lagging cursor is nonessential. If the entire seek is in its
      // decoded block, expose the next gap before scoring any term.
      if (cursor.doc < doc && cursor.block && cursor.blockLast >= doc) cursor.seekDecoded(doc);
      if (cursor.doc > doc) { this.membership[i] = TERM_ABSENT; this.scores[i] = 0; continue; }
      if (!end) start = i;
      const probe = this.nonEssential[i];
      end = i + 1; this.membership[i] = probe;
      const maximum = cursor.blockLast < doc ? this.maxima[i] :
        this.weighted31 ? cursor.weightedBlockMaximum : cursor.meta.maxScore;
      // This bound is consumed immediately. Every essential cursor at
      // this document supplies its exact score before the next fold.
      // Rejected windows only inspect absence and descriptor coverage.
      if (probe) this.scores[i] = maximum;
      sum += maximum;
    }
    this.scoreStart = start; this.scoreEnd = end;
    return sum;
  }
  /** Drop a probed term which has no posting for the current document. */
  absent(index) {
    this.membership[index] = TERM_ABSENT; this.scores[index] = 0;
    // This probe removed a possible contribution until the next document.
    if (index === this.scoreStart) {
      do { this.scoreStart++; }
      while (this.scoreStart < this.scoreEnd && this.membership[this.scoreStart] === TERM_ABSENT);
    } else if (index + 1 === this.scoreEnd) {
      do { this.scoreEnd--; }
      while (this.scoreEnd > this.scoreStart && this.membership[this.scoreEnd - 1] === TERM_ABSENT);
    }
  }
  skipEnd(cursors, doc) {
    // No cursor may advance between initialUpper and this rejection. Only
    // a rejected bound needs the last document the bound still covers.
    let end = Infinity;
    for (let i = 0; i < cursors.length; i++) {
      const cursor = cursors[i];
      // Check all live ordinals, including cursors outside the fold.
      if (cursor.doc > doc) end = Math.min(end, cursor.doc - 1);
      else if (cursor.blockLast >= doc) end = Math.min(end, cursor.blockLast);
    }
    return end;
  }
}

function better(a, b) { return a.score > b.score || a.score === b.score && a.id < b.id; }
function retain(heap, item, limit) {
  if (heap.length === limit && !better(item, heap[0])) return;
  if (heap.length < limit) {
    let at = heap.length; heap.push(item);
    while (at) {
      const parent = Math.floor((at - 1) / 2);
      if (!better(heap[parent], item)) break;
      heap[at] = heap[parent]; at = parent;
    }
    heap[at] = item; return;
  }
  let at = 0;
  for (;;) {
    let child = at * 2 + 1;
    if (child >= heap.length) break;
    if (child + 1 < heap.length && better(heap[child], heap[child + 1])) child++;
    if (!better(item, heap[child])) break;
    heap[at] = heap[child]; at = child;
  }
  heap[at] = item;
}
// Resolve identities only when an exact score tie needs the lexical key.
// No heap entry moves before every comparison on its insertion path is known.
function shortlistBetter(a, b, state) {
  if (a.score !== b.score) return a.score > b.score;
  // Preserve left-to-right lookup order. An unresolved left operand
  // must suspend before even consulting the right operand.
  if (a.id === undefined && !state.tryIdentity(a, true)) return undefined;
  if (b.id === undefined && !state.tryIdentity(b, true)) return undefined;
  return a.id < b.id;
}
function retainShortlist(heap, item, limit, state) {
  if (heap.length === limit) {
    const before = shortlistBetter(item, heap[0], state);
    if (before === undefined) return resolveShortlistTie(heap, item, limit, state, item, heap[0]);
    if (!before) { state.spare = item; return; }
  }
  if (heap.length < limit) {
    let at = heap.length;
    while (at) {
      const parent = Math.floor((at - 1) / 2), before = shortlistBetter(heap[parent], item, state);
      if (before === undefined) return resolveShortlistTie(heap, item, limit, state, heap[parent], item);
      if (!before) break;
      at = parent;
    }
    let from = heap.length; heap.push(item);
    while (from > at) {
      const parent = Math.floor((from - 1) / 2);
      heap[from] = heap[parent]; from = parent;
    }
    heap[at] = item; return;
  }
  let at = 0;
  for (;;) {
    let child = at * 2 + 1;
    if (child >= heap.length) break;
    if (child + 1 < heap.length) {
      const before = shortlistBetter(heap[child], heap[child + 1], state);
      if (before === undefined) return resolveShortlistTie(heap, item, limit, state, heap[child], heap[child + 1]);
      if (before) child++;
    }
    const before = shortlistBetter(item, heap[child], state);
    if (before === undefined) return resolveShortlistTie(heap, item, limit, state, item, heap[child]);
    if (!before) break;
    at = child;
  }
  // In a one-based heap each child appends one bit to its parent.
  // The shortlist holds at most 64 entries. Recover the path from
  // prefixes only after all comparisons and lexical ties are settled.
  // Once comparisons have finished, recycle only the removed root.
  // No heap entry or pending tie still needs this object.
  state.spare = heap[0];
  const leaf = at + 1;
  let parent = 0;
  for (let bit = 30 - Math.clz32(leaf); bit >= 0; bit--) {
    const child = (leaf >>> bit) - 1;
    heap[parent] = heap[child]; parent = child;
  }
  heap[at] = item;
}
// The traversal advances in ordinal order. Once it leaves a span,
// only current heap entries could still need a second ordinal there.
// Check the exact boundary even for the preceding span's last row.
function loneEarlierMember(heap, member, incoming, span) {
  const page = Math.floor(member.ordinal / span);
  if (page >= Math.floor(incoming.ordinal / span)) return false;
  const begin = page * span, end = begin + span;
  for (const other of heap) {
    if (other !== member && other.id === undefined &&
        other.ordinal >= begin && other.ordinal < end) return false;
  }
  return true;
}
async function resolveShortlistTie(heap, item, limit, state, a, b) {
  const missingLeft = a.id === undefined, span = state.span;
  if (missingLeft) {
    const next = b.id === undefined ? b.ordinal : undefined;
    // Preserve the hint whenever two adjacent pages can be combined.
    const single = item !== a && (next === undefined ||
      Math.abs(Math.floor(a.ordinal / span) - Math.floor(next / span)) > 1) &&
      loneEarlierMember(heap, a, item, span);
    await state.resolve(a, true, single ? undefined : next, true, single);
  }
  // Do not probe the right identity until the left operand settles.
  if (b.id === undefined) {
    const single = item !== b && loneEarlierMember(heap, b, item, span);
    await state.resolve(b, true, undefined, !missingLeft, single);
  }
  const pending = retainShortlist(heap, item, limit, state);
  if (pending) await pending;
}

export function newStats() {
  return { readCalls: 0, pages: 0, metadataPages: 0, bytes: 0, postingBytes: 0, cacheHits: 0, decodes: 0,
    postings: 0, nominated: 0, positionalRejected: 0, sourceCalls: 0, sourceCandidates: 0,
    verified: 0, skippedPages: 0, scoreEvaluations: 0, steps: 0, sourcePeakBatch: 0, activeBlockBytes: 0,
    rawBytes: 0, maxRawBytes: 0, rawScratchAllocations: 0, rawScratchAllocatedBytes: 0, rawScratchPeakBytes: 0,
    documentLengthReads: 0, denseLengthReads: 0, denseLengthOverflowReads: 0, competitiveDocumentLookups: 0,
    // Keep counters in stable slots across hits and misses. Optional fields
    // start absent in value and are removed before exposing the result.
    compactPayloadReads: undefined, compactStoredBytes: undefined, compactDecodedBytes: undefined,
    compactInflates: undefined, compactInflateChunkBackingBytes: undefined,
    compactMaxInflateChunkBackingBytes: undefined, compactBlockPages: undefined,
    compactLeafKeyRowsScanned: undefined, compactLeafFieldRowsScanned: undefined,
    compactBlockMaterializations: undefined, compactBlockRowsMaterialized: undefined,
    compactBlockRowsScanned: undefined, compactBlockMaterializedBackingBytes: undefined,
    compactMaxBlockMaterializedBackingBytes: undefined, compactBlockLookups: undefined,
    synchronousMetadataInflates: undefined, synchronousMetadataCompressedBytes: undefined,
    synchronousMetadataDecodedBytes: undefined,
    hybridScoreIdFrames: undefined, hybridScoreIdBackingBytes: undefined, hybridMaximumScoreIdBackingBytes: undefined,
    hybridScoreHeadersValidated: undefined, hybridScorePageRequests: undefined, hybridScoreRowsResolved: undefined,
    hybridHeadBlocks: undefined, hybridInlineBlocks: undefined, hybridHeadEncodedBytes: undefined,
    hybridDecodedIntegerBytes: undefined, weightedBoundQueries: undefined,
    maxScoreStateAllocatedBytes: undefined, maxScoreActivations: undefined, maxScorePartitions: undefined,
    maxScoreNonEssentialTerms: undefined, maxScoreCandidates: undefined, maxScorePartialRejections: undefined,
    maxScoreNonEssentialProbes: undefined, maxScoreBlockRejections: undefined,
    shortlistPasses: undefined, shortlistFallbacks: undefined, shortlistCandidates: undefined,
    shortlistIdentityLookups: undefined, shortlistTieIdentityLookups: undefined,
    remappedHeaderReads: undefined, remappedHeaderBytes: undefined,
    remappedMapReads: undefined, remappedMapBytes: undefined, remappedIdentityPageReads: undefined,
    remappedIdentityStoredBytes: undefined, remappedIdentityDecodedBytes: undefined,
    remappedIdentityFrameBytes: undefined, remappedIdentityLookups: undefined, remappedIdentityOutputBytes: undefined,
    positionCounters: undefined };
}

export function completedStats(stats) {
  const result = {}, { positionCounters } = stats;
  stats.positionCounters = undefined;
  for (const key in stats) if (stats[key] !== undefined) result[key] = stats[key];
  return Object.assign(result, positionCounters);
}

// One fixed query-owned Float64 plane holds the partial score, normalization and
// cached window bound. Arithmetic and storage both retain IEEE-754 double precision.
const SCORE_SLOT = 0, NORMALIZATION_SLOT = 1, BLOCK_UPPER_SLOT = 2;

// Dense tags keep the continuation switch independent of string comparisons.
const TRAVERSE_STEP = 0, TRAVERSE_YIELD_READY = 1;
const TRAVERSE_SKIP_WINDOW = 3;
const TRAVERSE_SEEK_PIVOT = 4, TRAVERSE_PIVOT_READY = 5;
const TRAVERSE_LENGTH = 6, TRAVERSE_LENGTH_PAGE_READY = 7, TRAVERSE_SCORE = 9;
const TRAVERSE_MAXSCORE_ESSENTIAL = 10, TRAVERSE_MAXSCORE_BOUND = 11;
const TRAVERSE_MAXSCORE_SEEK_READY = 13;
const TRAVERSE_MAXSCORE_LOAD = 14, TRAVERSE_POSITIONS = 15;
const TRAVERSE_POSITIONS_READY = 16, TRAVERSE_RETAIN = 17;
const TRAVERSE_IDENTITY_PAGE_READY = 18, TRAVERSE_IDENTITY = 19;
const TRAVERSE_IDENTITY_READY = 20, TRAVERSE_NEXT = 21;
const TRAVERSE_NEXT_READY = 22, TRAVERSE_DONE = 23;

// Search the offset intervals directly. The ordered cursor list includes
// every occurrence of a repeated term. Strict advancement prevents two
// occurrences from matching the same position.
export function matchesOrdered(sequence, slop) {
  const first = sequence[0], head = first.positionBlock ?? first.block;
  for (let field = 0; field < 2; field++) {
    const at = first.row * 2 + field, end = head.offsets[at + 1];
    for (let row = head.offsets[at]; row < end; row++) {
      const start = head.points[row];
      let previous = start, i = 1;
      for (; i < sequence.length; i++) {
        const cursor = sequence[i], block = cursor.positionBlock ?? cursor.block;
        const column = cursor.row * 2 + field, stop = block.offsets[column + 1];
        let low = block.offsets[column], high = stop;
        while (low < high) {
          const middle = low + ((high - low) >>> 1);
          if (block.points[middle] <= previous) low = middle + 1;
          else high = middle;
        }
        if (low === stop) break;
        previous = block.points[low];
        // Later positions only increase, so the gap cannot shrink again.
        if (previous - start - i > slop) break;
      }
      if (i === sequence.length) return true;
    }
  }
  return false;
}

// Repeated query occurrences need distinct positions in one common field.
// Build multiplicities once; each candidate then examines each distinct term once.
function orderedRequirements(cursors, sequence) {
  if (sequence.length === cursors.length) return undefined;
  const counts = new Map();
  for (const cursor of sequence) counts.set(cursor, (counts.get(cursor) ?? 0) + 1);
  const required = new Uint32Array(cursors.length);
  for (let i = 0; i < cursors.length; i++) required[i] = counts.get(cursors[i]);
  return required;
}
function possibleOrderedFields(cursors, required) {
  let fields = 3;
  for (let i = 0; i < cursors.length && fields; i++) {
    const cursor = cursors[i], at = cursor.row * 2, need = required ? required[i] : 1;
    if (cursor.block.counts[at] < need) fields &= 2;
    if (cursor.block.counts[at + 1] < need) fields &= 1;
  }
  return fields !== 0;
}

// One position load per distinct cursor. The prepared sequence may use
// that cursor several times, but only after all position reads settle.
function drainPositions(state) {
  state.value = undefined;
  if (state.phase === TRAVERSE_POSITIONS_READY) state.check();
  while (state.cursor < state.cursors.length) {
    const pending = state.cursors[state.cursor++].loadPositions();
    if (pending) { state.phase = TRAVERSE_POSITIONS_READY; return pending; }
    state.check();
  }
  state.admitted = state.residues ? mayMatchOrdered(state.sequence, state.slop)
    : matchesOrdered(state.sequence, state.slop);
  if (!state.admitted) state.stats.positionalRejected++;
  state.phase = TRAVERSE_RETAIN;
  return state;
}

// Competitive rows outside a shortlist resolve their document page and
// identity in sequence. A pending read resumes at its consumer. Returning
// the state hands control back to the query driver without an extra await.
function drainIdentity(state) {
  const { reader, documentView, stats, heap, limit } = state;
  let value = state.value;
  state.value = undefined;
  if (state.phase !== TRAVERSE_IDENTITY_READY) {
    // Scoring cannot advance this ordinal until the identity is resolved.
    // Reconstruct the address locally even after a delayed document read.
    const address = state.first * DOCUMENT_BYTES;
    if (state.denseLengths) {
      const page = Math.floor(address / PAGE_BYTES);
      if (state.phase === TRAVERSE_IDENTITY && page !== documentView.number) {
        state.phase = TRAVERSE_IDENTITY_PAGE_READY;
        value = reader.bytes.documentPage(page, stats);
        if (value instanceof Promise) return value;
      }
      if (state.phase === TRAVERSE_IDENTITY_PAGE_READY) {
        documentView.bytes = value; documentView.number = page;
        state.check();
      }
    }
    stats.competitiveDocumentLookups++;
    state.phase = TRAVERSE_IDENTITY_READY;
    value = reader.bytes.documentIdentityBytes(documentView.bytes, address % PAGE_BYTES, stats);
    if (value instanceof Promise) return value;
  }
  const item = { id: decodeIdentity(value), score: state.numbers[SCORE_SLOT] };
  state.cursor = 0; state.phase = TRAVERSE_NEXT;
  if (state.sourcePolicy === 'snapshot') retain(heap, item, limit);
  else {
    state.pending.push(item);
    if (state.pending.length >= state.sourceBatch) return state.flush();
  }
  return state;
}

// Drain one query's existing traversal in ordinary synchronous code. Each
// function below handles a few phases and leaves the next one in the state. It
// returns nothing to continue, a pending operation or the cooperative yield to
// wait for, or the state itself for a phase of the async driver.
function drainTraversal(state) {
  for (;;) {
    const { phase } = state;
    const waiting = phase <= TRAVERSE_SKIP_WINDOW ? selectDocument(state)
      : phase <= TRAVERSE_PIVOT_READY ? seekPivot(state)
      : phase <= TRAVERSE_SCORE ? scoreDocument(state)
      : phase <= TRAVERSE_MAXSCORE_LOAD ? scoreMaxScore(state) : finishDocument(state);
    if (waiting) return waiting;
    if (state.phase === TRAVERSE_DONE) return;
  }
}

/** Find the next document whose bound can still reach the threshold. */
function selectDocument(state) {
  const { stats, cursors, ordered, heap, heapLimit, numbers, bounded, algorithm, maxScore, upper } = state;
  for (;;) {
    if (state.phase === TRAVERSE_SKIP_WINDOW) {
      const pending = skipWindow(state);
      if (pending) return pending;
    }
    // Both paths check cancellation. A cooperative resume continues
    // the step already counted before the yield.
    state.check();
    if (state.phase === TRAVERSE_STEP && ++stats.steps % 4096 === 0) {
      state.phase = TRAVERSE_YIELD_READY;
      return new Promise(resolve => setImmediate(resolve));
    }
    const threshold = heap.length === heapLimit ? Math.max(state.seed, heap[0].score) : state.seed;
    // Check the current heap after every resume, including pending
    // ties. Only a changed value needs a partition update.
    if (maxScore && threshold !== maxScore.threshold) maxScore.update(threshold);
    const maxScoreActive = state.maxScoreActive = Boolean(maxScore && maxScore.count);
    let first = Infinity;
    if (maxScoreActive) {
      // Cursors only move forward and the essential set only shrinks.
      // A unique winner below the previous runner-up is still unique.
      // Equality, exhaustion and repartitioning of the winner rescan.
      const previous = maxScore.singleEssential;
      if (previous >= 0 && !maxScore.nonEssential[previous] &&
          cursors[previous].doc < maxScore.nextEssential) {
        first = cursors[previous].doc;
      } else first = maxScore.firstEssential(cursors);
    } else {
      for (let i = 0; i < cursors.length; i++) {
        if (cursors[i].doc < first) first = cursors[i].doc;
      }
    }
    if (first === Infinity) { state.phase = TRAVERSE_DONE; return; }
    // Every required list must reach at least the greatest current ordinal.
    // Keep cursors in query order for scoring. Only the seek order changes.
    if (state.minimumMatches > 1) {
      let target = first;
      for (const cursor of cursors) if (cursor.doc > target) target = cursor.doc;
      if (target === Infinity) { state.phase = TRAVERSE_DONE; return; }
      if (first < target) {
        state.target = target; state.cursor = 0; state.phase = TRAVERSE_SEEK_PIVOT; return;
      }
    }
    state.first = first;
    if (maxScoreActive) {
      // Only nonessential cursors can move during the probes. The set
      // of essential matches stays fixed until this candidate advances.
      stats.maxScoreCandidates++;
      // Reject only strictly lower bounds before length/scoring work.
      // Seek past the covered interval: next() on an unloaded cursor would
      // skip its whole block, which may extend past this interval.
      if (maxScore.initialUpper(cursors, first) < threshold) {
        stats.maxScorePartialRejections++; stats.maxScoreBlockRejections++;
        state.blockEnd = maxScore.skipEnd(cursors, first);
        state.cursor = maxScore.scoreStart; state.phase = TRAVERSE_SKIP_WINDOW; continue;
      }
    } else if (bounded && threshold !== -Infinity && algorithm !== 'exhaustive') {
      if (algorithm === 'blockmax') {
        if (state.blockBoundsStale) {
          let end = Infinity;
          for (let i = 0; i < cursors.length; i++) {
            const cursor = cursors[i];
            if (cursor.doc !== Infinity) end = Math.min(end, cursor.blockLast);
          }
          state.blockEnd = end;
          // Keep the scorer's query-order sum until descriptor/window membership changes.
          numbers[BLOCK_UPPER_SLOT] = upper(end, true); state.blockBoundsStale = false;
        }
        if (numbers[BLOCK_UPPER_SLOT] < threshold) {
          state.cursor = 0; state.phase = TRAVERSE_SKIP_WINDOW; continue;
        }
      }
      const pivot = pivotDocument(ordered, upper, threshold);
      if (pivot === Infinity) { state.phase = TRAVERSE_DONE; return; }
      if (pivot > first) {
        state.target = pivot; state.cursor = 0; state.phase = TRAVERSE_SEEK_PIVOT; return;
      }
    }
    state.phase = TRAVERSE_LENGTH; return;
  }
}
function pivotDocument(ordered, upper, threshold) {
  // Preserve the previous order of equal ordinals, including exhausted cursors.
  for (let at = 1; at < ordered.length; at++) {
    const cursor = ordered[at], doc = cursor.doc;
    let to = at;
    while (to > 0 && ordered[to - 1].doc > doc) {
      ordered[to] = ordered[to - 1]; to--;
    }
    ordered[to] = cursor;
  }
  for (let i = 0; i < ordered.length; i++) {
    const cursor = ordered[i];
    if (cursor.doc !== Infinity && upper(cursor.doc, false) >= threshold) return cursor.doc;
  }
  return Infinity;
}
function skipWindow(state) {
  const { cursors, maxScore, maxScoreActive, blockEnd } = state;
  // skipEnd included every absent term's next document minus one.
  // Those outside the bound range already lie beyond the window.
  const stop = maxScoreActive ? maxScore.scoreEnd : cursors.length;
  while (state.cursor < stop) {
    const index = state.cursor++;
    // The covered interval ends before any absent cursor can
    // enter it. Move exactly the essentials at its first ordinal.
    if (maxScoreActive ? maxScore.membership[index] === ESSENTIAL_HERE :
        cursors[index].doc <= blockEnd) {
      const pending = cursors[index].seek(blockEnd + 1);
      if (pending) return pending;
    }
  }
  state.blockBoundsStale = true; state.phase = TRAVERSE_STEP;
}

/** Move the lists which are behind the target up to it. */
function seekPivot(state) {
  const { ordered, blockEnd } = state;
  let { target } = state;
  for (;;) {
    if (state.phase === TRAVERSE_PIVOT_READY) {
      const cursor = state.activeCursor;
      if (state.minimumMatches > 1) {
        if (cursor.doc === Infinity) { state.phase = TRAVERSE_DONE; return; }
        // A seek can overshoot. Later lists can skip the same gap.
        target = state.target = cursor.doc;
      }
      leaveWindow(state, cursor);
      state.phase = TRAVERSE_SEEK_PIVOT;
    }
    let index = state.cursor;
    while (index < ordered.length && ordered[index].doc >= target) index++;
    state.cursor = index + 1;
    if (index >= ordered.length) { state.phase = TRAVERSE_STEP; return; }
    const cursor = ordered[index];
    state.activeCursor = cursor; state.previousMeta = cursor.meta;
    state.inWindow = cursor.doc <= blockEnd;
    state.phase = TRAVERSE_PIVOT_READY;
    const pending = cursor.seek(target);
    if (pending) return pending;
  }
}
/** Note whether a moved cursor changed the block bounds. */
function leaveWindow(state, cursor) {
  if (cursor.meta !== state.previousMeta || state.inWindow && cursor.doc > state.blockEnd)
    state.blockBoundsStale = true;
  state.activeCursor = undefined; state.previousMeta = undefined;
}

/** Read the length of the selected document and score every list there. */
function scoreDocument(state) {
  const { cursors, numbers, weights, heap, first } = state;
  if (state.phase !== TRAVERSE_SCORE) {
    const pending = prepareLength(state);
    if (pending) return pending;
    if (state.maxScoreActive) return;
  }
  const normalization = numbers[state.normalizationAt];
  for (; state.cursor < cursors.length; state.cursor++) {
    const cursor = cursors[state.cursor];
    if (cursor.doc !== first) continue;
    if (!cursor.block) {
      const pending = cursor.load();
      if (pending) return pending;
    }
    state.check();
    numbers[SCORE_SLOT] += scorePosting(cursor, weights, normalization);
    state.matched++; state.stats.scoreEvaluations++;
  }
  // Every candidate already has a posting. Each distinct cursor
  // contributes at most once, including across a pending load.
  state.admitted = state.matched >= state.minimumMatches;
  if (state.admitted) state.stats.nominated++;
  state.phase = TRAVERSE_RETAIN;
  // A lower score cannot enter the unchanged heap after position loads.
  // Equality still needs positions and the ordinary identity tie break.
  if (state.admitted && state.sequence && (heap.length < state.heapLimit || numbers[SCORE_SLOT] >= heap[0].score)) {
    if (possibleOrderedFields(cursors, state.positionRequirements)) {
      state.cursor = 0; state.phase = TRAVERSE_POSITIONS; return state;
    }
    state.admitted = false; state.stats.positionalRejected++;
  }
}
function scorePosting(cursor, weights, normalization) {
  const at = cursor.row * 2, { counts } = cursor.block;
  const frequency = counts[at] * weights[0] + counts[at + 1] * weights[1];
  return frequency === 1 ? cursor.unitNumerator / (1 + normalization) :
    scorePreparedFrequency(frequency, cursor.idf, normalization);
}
/** Choose the normalization of the selected document and start its score. */
function prepareLength(state) {
  const { reader, stats, documentView, numbers, denseLengths, first } = state;
  let length = 0;
  if (state.phase === TRAVERSE_LENGTH) {
    stats.documentLengthReads++;
    let known = false;
    // A validated packed owner already has the exact uint32.
    // Account for each logical overflow without decoding it twice.
    if (denseLengths?.readFullLength) {
      length = denseLengths.readFullLength(first); known = true;
      stats.denseLengthReads++;
      if (length >= 65535) stats.denseLengthOverflowReads++;
    } else if (denseLengths) {
      length = denseLengths.readEncodedLength(first); known = length !== 65535;
      stats.denseLengthReads++;
    }
    if (!known) {
      const number = Math.floor(first * DOCUMENT_BYTES / PAGE_BYTES);
      if (number !== documentView.number) {
        state.phase = TRAVERSE_LENGTH_PAGE_READY;
        const value = reader.bytes.documentPage(number, stats);
        if (value instanceof Promise) return value;
        state.value = value;
      } else length = overflowLength(state);
    }
  }
  if (state.phase === TRAVERSE_LENGTH_PAGE_READY) {
    documentView.bytes = state.value; state.value = undefined;
    documentView.number = Math.floor(first * DOCUMENT_BYTES / PAGE_BYTES); state.check();
    length = overflowLength(state);
  }
  // Choose one slot before scoring. A suspended head or probe
  // resumes with the same index, including on an uncached length.
  if (length < numbers.length - 3) state.normalizationAt = length + 3;
  else {
    state.normalizationAt = NORMALIZATION_SLOT;
    numbers[NORMALIZATION_SLOT] = lengthNormalization(length, state.average);
  }
  state.matched = 0; state.cursor = 0;
  if (state.maxScoreActive) {
    // The initial ordered bound excludes only absent leading and
    // trailing terms. All matching essentials are still in this range.
    const { maxScore } = state;
    state.cursor = maxScore.singleEssential >= 0 ? maxScore.singleEssential : maxScore.scoreStart;
    state.phase = TRAVERSE_MAXSCORE_ESSENTIAL;
  } else { numbers[SCORE_SLOT] = 0; state.phase = TRAVERSE_SCORE; }
}
function overflowLength({ reader, stats, documentView, denseLengths, first }) {
  if (denseLengths) stats.denseLengthOverflowReads++;
  return reader.bytes.documentLength(documentView.bytes, first * DOCUMENT_BYTES % PAGE_BYTES);
}

/** Score the essential lists, then probe others while the bound allows it. */
function scoreMaxScore(state) {
  const { stats, cursors, numbers, maxScore, weights, first } = state;
  const normalization = numbers[state.normalizationAt];
  if (state.phase === TRAVERSE_MAXSCORE_ESSENTIAL) {
    // The first ordinal is the essential minimum. Inside this fold
    // a present essential must equal it, even after a suspended load.
    for (; state.cursor < maxScore.scoreEnd; state.cursor++) {
      if (maxScore.membership[state.cursor] !== ESSENTIAL_HERE) continue;
      const cursor = cursors[state.cursor];
      if (!cursor.block) {
        const pending = cursor.load();
        if (pending) return pending;
      }
      state.check();
      maxScore.scores[state.cursor] = scorePosting(cursor, weights, normalization);
      state.matched++; stats.scoreEvaluations++;
      if (maxScore.singleEssential >= 0) break;
    }
    state.cursor = maxScore.scoreStart;
    numbers[SCORE_SLOT] = 0;
    state.maxScoreIndex = maxScore.count; state.maxScoreSummed = Infinity;
    state.phase = TRAVERSE_MAXSCORE_BOUND;
  }
  for (;;) {
    if (state.phase === TRAVERSE_MAXSCORE_BOUND) {
      const cursor = nextProbe(state);
      if (!cursor) { state.phase = TRAVERSE_RETAIN; return; }
      state.activeCursor = cursor; state.previousMeta = cursor.meta;
      state.inWindow = cursor.doc <= state.blockEnd; state.phase = TRAVERSE_MAXSCORE_SEEK_READY;
      const pending = cursor.seek(first);
      if (pending) return pending;
      // A synchronous seek has the same postcondition as a settled one.
    }
    const cursor = state.activeCursor, index = maxScore.order[state.maxScoreIndex];
    state.check();
    if (state.phase === TRAVERSE_MAXSCORE_SEEK_READY) {
      if (cursor.meta !== state.previousMeta || state.inWindow && cursor.doc > state.blockEnd)
        state.blockBoundsStale = true;
      state.previousMeta = undefined;
      if (cursor.doc !== first) {
        maxScore.absent(index);
        state.phase = TRAVERSE_MAXSCORE_BOUND; continue;
      }
      // A matching document can proceed directly to its frequencies.
      state.phase = TRAVERSE_MAXSCORE_LOAD;
      if (!cursor.block) {
        const pending = cursor.load();
        if (pending) return pending;
        state.check();
      }
    }
    maxScore.membership[index] = EXACT_PROBE;
    maxScore.scores[index] = scorePosting(cursor, weights, normalization);
    state.matched++; stats.scoreEvaluations++;
    state.phase = TRAVERSE_MAXSCORE_BOUND;
  }
}
/** The next list to probe, or nothing when the score is exact or too low. */
function nextProbe(state) {
  const { stats, numbers, maxScore } = state, values = maxScore.scores;
  state.activeCursor = undefined; state.previousMeta = undefined;
  // Extend the exact prefix whenever a probe resolves. Continue
  // the same left-to-right sum across both seeks and loads.
  let total = numbers[SCORE_SLOT], at = state.cursor;
  while (at < maxScore.scoreEnd && maxScore.membership[at] !== POSSIBLE_PROBE) total += values[at++];
  state.cursor = at; numbers[SCORE_SLOT] = total;
  // With very many terms, sum the rest again only after probes for a part of it.
  if (state.maxScoreSummed - state.maxScoreIndex >= (maxScore.scoreEnd - at) >>> 6) {
    state.maxScoreSummed = state.maxScoreIndex;
    for (; at < maxScore.scoreEnd; at++) total += values[at];
    if (total < maxScore.threshold) {
      stats.maxScorePartialRejections++; state.admitted = false; return;
    }
  }
  // Resolve larger nonessential contributions first, then fold exact
  // component scores in the original query order. Decrement before looking
  // up the next term, so each nonessential index is visited once.
  while (--state.maxScoreIndex >= 0) {
    const index = maxScore.order[state.maxScoreIndex];
    if (maxScore.membership[index] === TERM_ABSENT) continue;
    stats.maxScoreNonEssentialProbes++;
    return state.cursors[index];
  }
  // All remaining terms were already absent. The last bound is exact.
  numbers[SCORE_SLOT] = total;
  state.admitted = true; stats.nominated++;
}

/** Retain an admitted document and advance every list there. */
function finishDocument(state) {
  const { cursors, numbers, maxScore, maxScoreActive, heap, heapLimit, first } = state;
  if (state.phase === TRAVERSE_RETAIN) {
    countActiveBytes(state);
    state.cursor = 0;
    const score = numbers[SCORE_SLOT];
    if (state.admitted && score >= state.seed && (heap.length < heapLimit || score >= heap[0].score) && !state.dead?.has(first)) {
      const { shortlist } = state;
      if (!shortlist) { state.phase = TRAVERSE_IDENTITY; return state; }
      state.phase = TRAVERSE_NEXT;
      const offer = shortlist.spare ?? { ordinal: 0, score: 0, id: undefined };
      shortlist.spare = undefined;
      offer.ordinal = first; offer.score = score; offer.id = undefined;
      const pending = retainShortlist(heap, offer, heapLimit, shortlist);
      if (pending) return pending;
    }
    state.phase = TRAVERSE_NEXT;
  }
  if (state.phase === TRAVERSE_NEXT && maxScoreActive && maxScore.singleEssential >= 0) {
    // MaxScore partitions only grow: ordinary pivot bounds cannot
    // become active again. No window bookkeeping is needed here.
    state.phase = TRAVERSE_STEP;
    return cursors[maxScore.singleEssential].next();
  }
  for (;;) {
    if (state.phase === TRAVERSE_NEXT_READY) {
      leaveWindow(state, state.activeCursor);
      state.phase = TRAVERSE_NEXT;
    }
    let index = state.cursor;
    while (index < cursors.length &&
        (cursors[index].doc !== first || maxScoreActive && maxScore.nonEssential[index])) index++;
    state.cursor = index + 1;
    if (index >= cursors.length) { state.phase = TRAVERSE_STEP; return; }
    const cursor = cursors[index];
    state.activeCursor = cursor; state.previousMeta = cursor.meta;
    state.inWindow = cursor.doc <= state.blockEnd; state.phase = TRAVERSE_NEXT_READY;
    const pending = cursor.next();
    if (pending) return pending;
  }
}
// Head scratch changes only on decode. Positional queries can also grow
// scratch when they fetch positions, so keep full accounting for them.
function countActiveBytes(state) {
  const { stats, cursors } = state;
  if (!state.orderedMode && state.countedDecodes === stats.decodes) return;
  let active = 0;
  for (let i = 0; i < cursors.length; i++) {
    // A chain keeps what each of its parts decoded last.
    const parts = cursors[i].cursors;
    if (parts) for (let j = 0; j < parts.length; j++) active += parts[j].scratch.charge ?? 0;
    else if (cursors[i].scratch.charge) active += cursors[i].scratch.charge;
  }
  stats.activeBlockBytes = Math.max(stats.activeBlockBytes, active);
  state.countedDecodes = stats.decodes;
}

/** Open one cursor per distinct indexed term, in query order. */
async function openCursors(reader, tokens, { groups, cursors, slots, byTerm, corpus, limit, stats, query, signal, check,
  weightedDomain, profile }) {
  for (const token of tokens) {
    // A populated slot may hold an earlier miss. Only the first
    // occurrence owns the term lookup and cursor initialization.
    const first = slots ? tokens.indexOf(token) : -1;
    let cursor = slots ? slots[first] : byTerm.get(token);
    if (slots ? first === slots.length : !byTerm.has(token)) {
      const term = corpus?.terms ? corpus.terms.get(token) : await reader.term(token, stats); check();
      const liveDf = corpus?.frequencies.get(token);
      if (term?.df && (!corpus || liveDf > 0)) {
        const constant = weightedDomain && limit !== 0 ? weighted31Constant((term.owner ?? reader).manifest.documents, term.df) : undefined;
        cursor = reader.createCursor(term, stats, query, signal, constant);
        if (corpus) {
          if (cursor.useCorpus) cursor.useCorpus(corpus, liveDf, inverseDocumentFrequency(liveDf, corpus.documents));
          else useCorpusStatistics(cursor, corpus, liveDf);
        }
        if (profile) cursor.profile = profile;
        if (limit !== 0) await cursor.initialize();
        check(); cursors.push(cursor);
      }
      if (byTerm) byTerm.set(token, cursor);
    }
    if (slots) slots.push(cursor);
    groups.push(cursor ? [{ term: token, edits: 0, df: cursor.term.df }] : []);
  }
}

/** Best rows by ordinal. An identity is read only when a tie or a result needs it. */
function createShortlist(reader, stats, check, documentView) {
  return { spare: undefined, span: reader.bytes.mapRows ?? Infinity, tryIdentity: (item, tie) => {
    check();
    if (!reader.bytes.canReadIdentityOrdinal?.()) return false;
    const json = reader.bytes.cachedIdentityJSON(item.ordinal, stats);
    if (json === undefined) return false;
    stats.competitiveDocumentLookups++; stats.shortlistIdentityLookups++;
    if (tie) stats.shortlistTieIdentityLookups++;
    item.id = JSON.parse(json); check();
    return true;
  }, resolve: async (item, tie, nextOrdinal, justMissed = false, isolated = false) => {
    check();
    const direct = reader.bytes.canReadIdentityOrdinal?.();
    if (!direct) {
      const pageNumber = Math.floor(item.ordinal * DOCUMENT_BYTES / PAGE_BYTES);
      if (pageNumber !== documentView.number) {
        documentView.bytes = await reader.bytes.documentPage(pageNumber, stats);
        documentView.number = pageNumber; check();
      }
    }
    stats.competitiveDocumentLookups++; stats.shortlistIdentityLookups++;
    if (tie) stats.shortlistTieIdentityLookups++;
    item.id = direct ? JSON.parse(await reader.bytes.identityJSON(item.ordinal, stats, nextOrdinal, justMissed, isolated))
      : decodeIdentity(await reader.bytes.documentIdentityBytes(
        documentView.bytes, item.ordinal * DOCUMENT_BYTES % PAGE_BYTES, stats));
    check();
  } };
}

/** Whether a current source row still matches the query. */
function sourceMatcher(reader, { tokens, groups, mode, slop, orderedMode, getFields }) {
  // Wide proximity restarts would revisit words, so analyze those once.
  const sourceProbe = orderedMode ? undefined : reader.sourceProbe;
  // A repeated query term is looked for once.
  const distinct = sourceProbe && [...new Map(groups.map(group => [group[0]?.term, group])).values()];
  const orderedProbe = orderedMode && slop <= 8 ? reader.orderedProbe : undefined;
  return row => {
    const selected = getFields ? getFields(row) : undefined;
    const firstField = selected ? selected[0] : row.title ?? '';
    const secondField = selected ? selected[1] : row.body ?? '';
    if (sourceProbe) {
      const title = fold(firstField), body = fold(secondField);
      if (mode === 'or') return sourceProbe(title, distinct) || sourceProbe(body, distinct);
      for (const group of distinct) {
        const one = [group];
        if (!sourceProbe(title, one) && !sourceProbe(body, one)) return false;
      }
      return true;
    }
    if (orderedProbe) return orderedProbe(fold(firstField), tokens, mode === 'phrase' ? 0 : slop) ||
      orderedProbe(fold(secondField), tokens, mode === 'phrase' ? 0 : slop);
    const fields = [reader.analyze(firstField), reader.analyze(secondField)];
    // A repeated query term is looked for once.
    const known = new Map();
    let present = 0;
    for (const [first] of groups) {
      if (!first) continue;
      const { term } = first;
      let found = known.get(term);
      if (found === undefined) known.set(term, found = fields.some(field => field.includes(term)));
      if (found) present++;
    }
    if (mode === 'or' ? !present : present !== groups.length) return false;
    if (!orderedMode) return true;
    for (const field of fields) {
      // Repeated query terms share one list.
      const lists = [], known = new Map();
      for (const [{ term }] of groups) {
        let positions = known.get(term);
        if (!positions) {
          known.set(term, positions = []);
          for (let i = 0; i < field.length; i++) if (field[i] === term) positions.push(i);
        }
        lists.push(positions);
      }
      if (orderedWithin(lists, mode === 'phrase' ? 0 : slop)) return true;
    }
    return false;
  };
}

/** Check pending rows against their current sources and retain the matches. */
async function verifyPending(batch, ranked) {
  const { heap, pending, limit, stats, check, fetchSources, getId, retainObjects, sourceMatches } = batch;
  if (!pending.length) return;
  // Each shortlist batch is already a slice of the sorted finalists.
  // Only this pass can touch pending while its traversal is suspended.
  if (!ranked) pending.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ids = [];
  for (let at = 0; at < pending.length; at++) {
    const item = pending[at];
    if (heap.length < limit || better(item, heap[0])) {
      pending[ids.length] = item;
      ids.push(item.id);
    }
  }
  pending.length = ids.length;
  if (!ids.length) return;
  check(); stats.sourceCalls++; stats.sourceCandidates += ids.length; stats.sourcePeakBatch = Math.max(stats.sourcePeakBatch, ids.length);
  const rows = await fetchSources(ids); check();
  // Collect IDs once, in callback order. Both the requested and
  // returned batch must be small for linear lookup. A caller may
  // supply additional objects, duplicates and even undefined values.
  let current = pending.length > 64 ? new Map() : undefined;
  // For a verified in-order prefix the private pending items
  // already contain every key. The request array is caller-owned.
  // Migrate the prefix in order on the first mismatch or extra.
  const values = current ? undefined : new Array(pending.length);
  let used = 0;
  for (const row of rows) {
    const id = getId ? getId(row) : row.id;
    if (!current && (used === pending.length || typeof id !== 'string' || id !== pending[used].id)) {
      current = new Map();
      for (let i = 0; i < used; i++) current.set(pending[i].id, values[i]);
      values.length = 0;
    }
    if (current) current.set(id, row);
    else values[used++] = row;
  }
  for (const item of pending) {
    // Ranked batches are consecutive slices of one total ordering.
    // Filtering can only remove hits, so the first limit matches win.
    if (ranked && heap.length === limit) break;
    if (heap.length === limit && !better(item, heap[0])) continue;
    let row;
    if (current) {
      row = current.get(item.id);
      if (row === undefined && !current.has(item.id)) continue;
    } else {
      let at = used - 1;
      while (at >= 0 && pending[at].id !== item.id) at--;
      if (at < 0) continue;
      row = values[at];
    }
    stats.verified++;
    if (sourceMatches(row)) {
      // Do not leak the private ordinal into a result, or allocate a
      // second record for a skipped, stale or missing finalist.
      let hit;
      if (ranked) {
        hit = retainObjects ? { id: item.id, score: item.score, object: row } :
          { id: item.id, score: item.score };
      } else {
        hit = item;
        if (retainObjects) hit.object = row;
      }
      if (ranked) heap.push(hit);
      else retain(heap, hit, limit);
    }
  }
  pending.length = 0;
}

/** Read the identities the traversal did not need, then sort by rank. */
async function rankFinalists(finalists, shortlist, span) {
  for (let at = 0; at < finalists.length; at++) {
    const item = finalists[at];
    if (item.id === undefined && !shortlist.tryIdentity(item, false)) {
      // These finalists all need their IDs before sorting. Find
      // one in a neighboring span without changing validation order.
      let neighbor, shared = false;
      if (span) {
        const page = Math.floor(item.ordinal / span);
        for (let i = at + 1; i < finalists.length; i++) {
          const next = finalists[i];
          if (next.id !== undefined) continue;
          const distance = Math.abs(Math.floor(next.ordinal / span) - page);
          if (!distance) shared = true;
          if (distance === 1) {
            neighbor = next.ordinal;
            break;
          }
        }
      }
      await shortlist.resolve(item, false, neighbor, true, !shared && neighbor === undefined);
    }
  }
  finalists.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Bound the score of a document, or of a block, over the lists up to an ordinal. */
function upperBound(cursors, weighted31) {
  return weighted31 ? (end, block) => {
    let sum = 0;
    // Match the scorer query order; monotone additions preserve the component bounds.
    for (let i = 0; i < cursors.length; i++) {
      const cursor = cursors[i];
      if (cursor.doc <= end) sum += block ? cursor.weightedBlockMaximum : cursor.weightedTermMaximum;
    }
    return sum;
  } : (end, block) => {
    let sum = 0;
    // Sum in scorer query order so rounding cannot turn an upper bound downward.
    for (let i = 0; i < cursors.length; i++) {
      const cursor = cursors[i];
      if (cursor.doc <= end) sum += block ? cursor.meta.maxScore : cursor.termMaximum;
    }
    return sum;
  };
}
/** The traversal's numbers followed by the normalization of short documents. */
function scoreNumbers(cursors, average) {
  // Amortize a 256-value normalization table over a long list.
  // This is query scratch shared by all traversal modes, with no
  // dependency on the collection size beyond the admission decision.
  const prepared = cursors.some(cursor => cursor.term.df >= 1024);
  const numbers = new Float64Array(prepared ? 3 + 256 : 3);
  if (prepared) for (let i = 0; i < 256; i++)
    numbers[3 + i] = lengthNormalization(i, average);
  return numbers;
}
/** Run the traversal, waiting for its reads between synchronous stretches. */
async function traverse(traversal) {
  try {
    for (;;) {
      const phase = traversal.phase;
      let waiting;
      if (phase === TRAVERSE_POSITIONS || phase === TRAVERSE_POSITIONS_READY)
        waiting = drainPositions(traversal);
      else if (phase >= TRAVERSE_IDENTITY_PAGE_READY && phase <= TRAVERSE_IDENTITY_READY)
        waiting = drainIdentity(traversal);
      else waiting = drainTraversal(traversal);
      if (!waiting) break;
      if (waiting !== traversal) { traversal.value = await waiting; traversal.check(); }
    }
  } finally {
    traversal.value = undefined; traversal.activeCursor = undefined;
    traversal.previousMeta = undefined; traversal.shortlist = undefined; traversal.maxScore = undefined;
  }
}
/** Check finalists in rank order until enough of them match. */
async function verifyFinalists(batch, finalists, size) {
  for (let at = 0; at < finalists.length; at++) {
    batch.pending.push(finalists[at]);
    if (batch.pending.length >= size || at + 1 === finalists.length) {
      await verifyPending(batch, true); batch.check();
      if (batch.heap.length === batch.limit) break;
    }
  }
}

/** Private uint16 dense-length probe with exact original-record overflow reads. */
export class CompactTextReader {
  constructor(manifest, store, { compactManifest, cache = sharedPageCache, analyze, reuseRawBuffer = true, denseLengths } = {}) {
    if (denseLengths) { denseLengths.assertGeneration(manifest, compactManifest, store); cache = denseLengths.cache; }
    this.denseLengths = denseLengths;
    this.manifest = manifest; this.bytes = this.createBytes(store, compactManifest, cache); this.reuseRawBuffer = reuseRawBuffer;
    this.metadata = this.createMetadata(manifest, this.bytes); this.analyze = analyze ?? compileAnalyzer(manifest.analyzer);
    this.sourceProbe = analyze == null ? compileSourceProbe(manifest.analyzer) : undefined;
    this.orderedProbe = analyze == null ? compileOrderedProbe(manifest.analyzer) : undefined;
  }
  beginQuery() {
    return { inflater: new QueryInflater({ maxRawBytes: 0xffffffff, maxCompressedBytes: 0xffffffff }),
      rawScratch: this.reuseRawBuffer ? { bytes: undefined } : undefined };
  }
  createCursor(term, stats, query, signal, constant) {
    return new BlockCursor(this, term, stats, query.inflater, signal, query.rawScratch, constant);
  }
  async finishQuery(query) {
    try { await query.inflater.close(); }
    finally { if (query.rawScratch) query.rawScratch.bytes = undefined; }
  }
  clear() { this.bytes.clear(); }
  get retained() { return this.denseLengths ? this.denseLengths.retained : this.bytes.cache.retained; }
  term(term, stats) { return this.metadata.term(term, stats); }
  async documentFrequencies(terms) {
    const stats = newStats(), frequencies = [];
    for (const term of terms) {
      const row = await this.term(term, stats);
      frequencies.push(row?.df ?? 0);
    }
    return { frequencies, stats: completedStats(stats) };
  }
  async search(options = {}) {
    const stats = newStats(), result = await this.searchPass(options, stats, true);
    if (result !== undefined) return result;
    // Only a completed, normally ineligible shortlist can request this one retry.
    stats.shortlistFallbacks++;
    return this.searchPass(options, stats, false);
  }
  async searchPass({ text, mode = 'and', slop = 0, limit = 10, weights = [3, 1],
    fetchSources, getId, getFields, retainObjects = false,
    sourceBatch = 64, sourcePolicy = 'current', algorithm = 'blockmax',
    maxEdits = 0, maxCandidates = Infinity, signal, corpus } = {}, stats, allowShortlist) {
    if (maxEdits || maxCandidates !== Infinity) throw new TypeError('This paged experiment supports exact tokens and complete candidate traversal');
    if (sourcePolicy === 'snapshot' && fetchSources) throw new TypeError('Snapshot mode cannot carry a source filter');
    if (sourcePolicy === 'snapshot' && (mode === 'phrase' || mode === 'near') && this.manifest.positions !== true)
      throw new TypeError('Snapshot phrase/proximity needs exact stored positions');
    if (!['or', 'and', 'phrase', 'near'].includes(mode) || !['exhaustive', 'wand', 'blockmax'].includes(algorithm))
      throw new TypeError('Unsupported paged query mode');
    if (weights[0] < 0 || weights[1] < 0) throw new TypeError('BM25 weights must be nonnegative');
    const check = () => { if (signal?.aborted) throw signal.reason; }; check();
    // Decoder resources belong to this search; the storage implementation supplies them.
    // Query traversal awaits each posting decode before reusing cursor scratch.
    const query = this.beginQuery();
    let queryOpen = true;
    try {
      const tokens = corpus?.tokens ?? this.analyze(text), groups = [], cursors = [];
      // Short token lists can use their original positions directly.
      // Bound the scan and keep a map for larger or iterable inputs.
      const slots = Array.isArray(tokens) && tokens.length <= 16 ? [] : undefined;
      const byTerm = slots ? undefined : new Map();
      const expansion = { tokens, groups, truncated: [] };
      const original31 = canUseWeighted31(this.manifest, weights);
      const generic = this.bytes.manifest?.packet &&
        canUseWeighted31(this.manifest, [3, 1]) && weights.length === 2 &&
        !(weights[0] === 1 && weights[1] === 1) &&
        weights.every(x => x === 0 || (x >= 2 ** -128 && x <= 2 ** 128));
      const weightedDomain = original31 || generic;
      await openCursors(this, tokens, { groups, cursors, slots, byTerm, corpus, limit, stats, query, signal, check,
        weightedDomain, profile: generic ? weights : undefined });
      check();
      if (limit === 0 || !tokens.length || !cursors.length || (mode !== 'or' && groups.some(group => !group.length)))
        return { results: [], stats: completedStats(stats), complete: true, expansion };
      const total = corpus?.documents ?? this.manifest.documents;
      const average = (corpus?.totalTokens ?? this.manifest.totalTokens) / total;
      const orderedMode = mode === 'phrase' || mode === 'near';
      // Position-only counters appear on the first successful read or decode.
      // Keep them separate until the query publishes its flat statistics.
      if (orderedMode && this.manifest.positions) stats.positionCounters ??= {};
      // [1,1] uses stored maxima; guarded [3,1] uses outward-transformed query-private maxima.
      const weighted31 = weightedDomain && cursors.every(cursor => cursor.weightedConstant !== undefined);
      const bounded = weights[0] === 1 && weights[1] === 1 || weighted31;
      const denseLengths = this.denseLengths?.enabled ? this.denseLengths : undefined;
      if (weighted31 && algorithm !== 'exhaustive')
        stats.weightedBoundQueries = (stats.weightedBoundQueries ?? 0) + 1;
      // Ordered matches lose more finalists to current-source checks, so
      // rank more of them. Source batches still stop once the limit is met.
      const shortlistLimit = allowShortlist && sourcePolicy === 'current' &&
        bounded && algorithm !== 'exhaustive' && denseLengths && Number.isInteger(limit) && limit > 0 && limit <= 64 ?
        orderedMode ? 64 : Math.min(64, limit + 12) : 0;
      const heapLimit = shortlistLimit || limit;
      let heap = [];
      const pending = [], ordered = [...cursors];
      if (mode !== 'or') ordered.sort((a, b) => a.term.df - b.term.df);
      // Keep the public query options unchanged. Other modes, weights and
      // explicit internal algorithms retain their established traversal.
      const maxScore = algorithm === 'blockmax' && mode === 'or' && bounded
        ? new MaxScoreState(cursors, weighted31, stats) : undefined;
      const documentView = { bytes: undefined, number: -1 };
      let shortlist;
      if (shortlistLimit) {
        stats.shortlistPasses = 1; stats.shortlistFallbacks = 0; stats.shortlistCandidates = 0;
        stats.shortlistIdentityLookups = 0; stats.shortlistTieIdentityLookups = 0;
        shortlist = createShortlist(this, stats, check, documentView);
      }
      const batch = { heap, pending, limit, stats, check, fetchSources, getId, retainObjects,
        sourceMatches: sourceMatcher(this, { tokens, groups, mode, slop, orderedMode, getFields }) };
      const upper = upperBound(cursors, weighted31), numbers = scoreNumbers(cursors, average);
      const sequence = orderedMode && this.manifest.positions ? slots ?? tokens.map(token => byTerm.get(token)) : undefined;
      const positionRequirements = sequence ? orderedRequirements(cursors, sequence) : undefined;
      // A previous segment's eligible floor survives retries. The 64-row
      // witness covers indexed matches only, so discard it on any retry
      // after stale or deleted sources exhaust the initial OR shortlist.
      let seed = corpus?.floor ?? -Infinity;
      if (shortlistLimit && mode === 'or' && weighted31) {
        for (const cursor of cursors) if (cursor.meta.lower64 > seed) seed = cursor.meta.lower64;
      }
      const traversal = {
        seed,
        reader: this, dead: this.dead, stats, check, cursors, ordered, heap, heapLimit, documentView,
        bounded, algorithm, maxScore, upper, average, denseLengths, weights,
        minimumMatches: mode === 'or' ? 0 : cursors.length, slop: mode === 'phrase' ? 0 : slop,
        orderedMode, sequence, positionRequirements, residues: Boolean(this.bytes.residues || this.bytes.manifest?.packet),
        shortlist, pending, sourcePolicy, sourceBatch, limit, flush: () => verifyPending(batch, false),
        phase: TRAVERSE_STEP, cursor: 0, first: Infinity, target: Infinity,
        blockEnd: Infinity, blockBoundsStale: true, numbers,
        countedDecodes: -1, normalizationAt: NORMALIZATION_SLOT,
        matched: 0, admitted: false, inWindow: false, maxScoreActive: false, maxScoreIndex: -1, maxScoreSummed: Infinity,
        value: undefined, activeCursor: undefined, previousMeta: undefined,
      };
      await traverse(traversal);
      if (shortlist) {
        // No further traversal can change the ranks. Keep them in place
        // and reuse the finished cursor-order array for accepted hits.
        const finalists = heap;
        await rankFinalists(finalists, shortlist, this.bytes.mapRows);
        stats.shortlistCandidates = finalists.length;
        cursors.length = 0; ordered.length = 0; byTerm?.clear();
        if (slots) slots.length = 0;
        heap = batch.heap = ordered;
        documentView.bytes = undefined; shortlist = undefined;
        // Close first-pass resources before invoking any current-source callback.
        // A cleanup failure rejects; it cannot be mistaken for normal insufficiency.
        queryOpen = false; await this.finishQuery(query); check();
        await verifyFinalists(batch, finalists, Math.min(sourceBatch, limit + 12));
        // Obsolete rows can count towards the seed, so fewer finalists may be left.
        const fallback = (finalists.length === shortlistLimit || this.dead?.size && seed > -Infinity) && heap.length < limit;
        finalists.length = 0; pending.length = 0;
        if (fallback) {
          // Source objects are owned by this completed pass, never carried into
          // the fresh original traversal or retained in a validation memo.
          heap.length = 0; return undefined;
        }
      } else if (sourcePolicy !== 'snapshot') await verifyPending(batch, false);
      check();
      if (!shortlistLimit) heap.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return { results: heap, stats: completedStats(stats), complete: true, expansion };
    } finally {
      if (queryOpen) await this.finishQuery(query);
    }
  }
}
