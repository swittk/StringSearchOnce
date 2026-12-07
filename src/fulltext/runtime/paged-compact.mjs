import { CompactBytes, CompactMetadata } from './compact-storage.mjs';
import { sharedPageCache, PAGE_BYTES, DOCUMENT_BYTES, decodeIdentity } from './paged-storage.mjs';
import { compileAnalyzer, compileSourceProbe, fold } from './analyzer.mjs';
import { inverseDocumentFrequency, lengthNormalization, scorePreparedFrequency, orderedWithin } from './index.mjs';
import { decodePackedRaw } from './packed.mjs';
import { QueryInflater } from './query-inflater.mjs';
import { canUseWeighted31, weighted31Constant, weighted31Upper } from './weighted-bound.mjs';

export class BlockCursor {
  constructor(reader, term, stats, inflater, signal, rawScratch, weightedConstant) {
    this.weightedConstant = weightedConstant;
    this.idf = inverseDocumentFrequency(term.df, reader.manifest.documents);
    this.inflater = inflater; this.signal = signal; this.rawScratch = rawScratch;
    this.reader = reader; this.term = term; this.stats = stats; this.at = 0; this.row = 0; this.doc = Infinity; this.scratch = {};
    this.metadataRecords = reader.metadata.blockInto ? [{}, {}, {}] : undefined;
    this.block = undefined; this.seekState = undefined;
  }
  readMetadataBlock(ordinal) {
    const records = this.metadataRecords;
    if (!records) return this.reader.metadata.block(ordinal, this.stats);
    // The current descriptor and the best seek candidate remain stable while a
    // third record receives the next probe. Each cursor belongs to one query.
    const found = this.seekState?.found;
    let output = records[0];
    if (output === this.meta || output === found) output = records[1];
    if (output === this.meta || output === found) output = records[2];
    return this.reader.metadata.blockInto(ordinal, output, this.stats);
  }
  async initialize() {
    if (!this.term.blocks) return;
    let meta = this.readMetadataBlock(this.term.firstBlock);
    if (meta instanceof Promise) meta = await meta;
    this.meta = meta; this.doc = meta.first;
    this.termMaximum = this.term.blocks === 1 ? this.meta.maxScore : this.term.maxScore;
    if (this.weightedConstant !== undefined) {
      this.weightedBlockMaximum = weighted31Upper(this.meta.maxScore, this.weightedConstant);
      this.weightedTermMaximum = this.term.blocks === 1 ? this.weightedBlockMaximum : weighted31Upper(this.termMaximum, this.weightedConstant);
    }
  }
  async load() {
    if (this.block) return;
    const bytes = await this.reader.bytes.range('postings.bin', this.meta.offset, this.meta.bytes, this.stats);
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
    if (meta instanceof Promise) return this.readNextBlock(meta);
    this.setBlock(meta);
  }
  async readNextBlock(pending) { this.setBlock(await pending); }
  setBlock(meta) {
    this.meta = meta; this.doc = meta.first;
    if (this.weightedConstant !== undefined) this.weightedBlockMaximum = weighted31Upper(meta.maxScore, this.weightedConstant);
  }
  seek(target) {
    if (this.doc >= target) return;
    if (!this.block || this.meta.last < target) return this.seekPage(target);
    let low = this.row, high = this.block.docs.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.block.docs[middle] < target) low = middle + 1; else high = middle;
    }
    this.row = low; this.doc = this.block.docs[low];
  }
  seekPage(target) {
    if (this.doc >= target) return;
    // A cursor belongs to one search. Reuse its scalar continuation across seeks;
    // descriptor-only cache hits return without creating an async completion.
    const state = this.seekState ??= { phase: '', target: 0, low: 0, high: 0,
      step: 0, probe: 0, found: undefined, value: undefined };
    state.target = target; state.found = undefined; state.value = undefined;
    state.low = this.at + 1; state.high = this.term.blocks; state.step = 1;
    state.phase = this.meta.last < target ? 'grow' : 'load';
    const pending = this.drainSeekPage(state);
    if (pending) return this.resumeSeekPage(state, pending);
  }
  async resumeSeekPage(state, pending) {
    try {
      do {
        state.value = await pending;
        pending = this.drainSeekPage(state);
      } while (pending);
    } finally { state.value = undefined; state.found = undefined; }
  }
  drainSeekPage(state) {
    for (;;) {
      switch (state.phase) {
        case 'grow': {
          if (state.low >= state.high) { state.phase = 'binary'; continue; }
          // Most crossings need the next descriptor. Grow only the unknown range.
          state.probe = Math.min(this.at + state.step, state.high - 1);
          state.phase = 'grown';
          const value = this.readMetadataBlock(this.term.firstBlock + state.probe);
          if (value instanceof Promise) return value;
          state.value = value; continue;
        }
        case 'grown': {
          const meta = state.value; state.value = undefined;
          if (meta.last >= state.target) {
            state.high = state.probe; state.found = meta; state.phase = 'binary';
          } else {
            state.low = state.probe + 1; state.step *= 2; state.phase = 'grow';
          }
          continue;
        }
        case 'binary': {
          // high is a known qualifying descriptor, or the exhausted-list sentinel.
          if (state.low >= state.high) { state.phase = 'select'; continue; }
          state.probe = Math.floor((state.low + state.high) / 2);
          state.phase = 'bisected';
          const value = this.readMetadataBlock(this.term.firstBlock + state.probe);
          if (value instanceof Promise) return value;
          state.value = value; continue;
        }
        case 'bisected': {
          const meta = state.value; state.value = undefined;
          if (meta.last < state.target) state.low = state.probe + 1;
          else { state.high = state.probe; state.found = meta; }
          state.phase = 'binary'; continue;
        }
        case 'select': {
          this.stats.skippedPages += state.low - this.at - Number(Boolean(this.block));
          this.at = state.low; this.block = undefined; this.row = 0;
          if (state.low === this.term.blocks) {
            this.doc = Infinity; state.phase = 'done'; return;
          }
          this.meta = state.found; this.doc = state.found.first; state.found = undefined;
          if (this.weightedConstant !== undefined)
            this.weightedBlockMaximum = weighted31Upper(this.meta.maxScore, this.weightedConstant);
          state.phase = 'load'; continue;
        }
        case 'load': {
          if (this.doc >= state.target) { state.phase = 'done'; return; }
          state.phase = 'loaded';
          const pending = this.load();
          if (pending) return pending;
          continue;
        }
        case 'loaded': {
          let low = this.row, high = this.block.docs.length;
          while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (this.block.docs[middle] < state.target) low = middle + 1; else high = middle;
          }
          this.row = low; this.doc = this.block.docs[low]; state.phase = 'done'; return;
        }
        case 'done': return;
      }
    }
  }
  loadPositions() {}
  positions(field) {
    const at = this.row * 2 + field;
    return this.block.points.subarray(this.block.offsets[at], this.block.offsets[at + 1]);
  }
}
// One fixed-width allocation belongs to this query; no state scales with doc IDs.
class MaxScoreState {
  constructor(cursors, weighted31, stats) {
    const length = cursors.length, backing = new ArrayBuffer(length * 30);
    this.maxima = new Float64Array(backing, 0, length);
    this.prefix = new Float64Array(backing, length * 8, length);
    this.scores = new Float64Array(backing, length * 16, length);
    this.order = new Uint32Array(backing, length * 24, length);
    this.nonEssential = new Uint8Array(backing, length * 28, length);
    this.known = new Uint8Array(backing, length * 29, length);
    this.count = 0; this.threshold = -Infinity; this.stats = stats; this.weighted31 = weighted31;
    this.blockEnd = Infinity;
    stats.maxScoreStateAllocatedBytes = (stats.maxScoreStateAllocatedBytes ?? 0) + backing.byteLength;
    stats.maxScoreActivations ??= 0; stats.maxScorePartitions ??= 0;
    stats.maxScoreNonEssentialTerms ??= 0; stats.maxScoreCandidates ??= 0;
    stats.maxScorePartialRejections ??= 0; stats.maxScoreNonEssentialProbes ??= 0;
    stats.maxScoreBlockRejections ??= 0;
    for (let i = 0; i < length; i++) {
      this.order[i] = i;
      this.maxima[i] = weighted31 ? cursors[i].weightedTermMaximum : cursors[i].termMaximum;
    }
    this.order.sort((a, b) => this.maxima[a] - this.maxima[b] || a - b);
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
    if (threshold === this.threshold) return;
    this.threshold = threshold; this.stats.maxScorePartitions++;
    const previous = this.count;
    while (this.count < this.order.length && this.prefix[this.count] < threshold) {
      this.nonEssential[this.order[this.count++]] = 1;
      this.stats.maxScoreNonEssentialTerms++;
    }
    if (!previous && this.count) this.stats.maxScoreActivations++;
  }
  reset(cursors, doc) {
    // 0: unresolved, 1: absent, 2: exact contribution in scores[i].
    // An absent cursor stays absent only until its next document. A covered
    // descriptor bounds its full interval; a stale one retains the global bound.
    let end = Infinity;
    for (let i = 0; i < cursors.length; i++) {
      const cursor = cursors[i], absent = cursor.doc > doc;
      this.known[i] = absent ? 1 : 0;
      if (absent) end = Math.min(end, cursor.doc - 1);
      else if (cursor.meta.last >= doc) end = Math.min(end, cursor.meta.last);
    }
    this.blockEnd = end;
  }
  upper(cursors, doc) {
    let sum = 0;
    // Fold in the scorer's original query order. A lagging nonessential cursor
    // can use its block bound only while that descriptor still covers doc.
    // Beyond it, the global bound remains necessary until a normal seek.
    for (let i = 0; i < this.known.length; i++) {
      if (this.known[i] === 0) {
        const cursor = cursors[i];
        let maximum = this.maxima[i];
        if (cursor.meta.last >= doc)
          maximum = this.weighted31 ? cursor.weightedBlockMaximum : cursor.meta.maxScore;
        sum += maximum;
      } else if (this.known[i] === 2) sum += this.scores[i];
    }
    return sum;
  }
  score() {
    let sum = 0;
    for (let i = 0; i < this.known.length; i++) if (this.known[i] === 2) sum += this.scores[i];
    return sum;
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
function shortlistBetter(a, b) {
  if (a.score !== b.score) return a.score > b.score;
  if (a.id === undefined || b.id === undefined) return undefined;
  return a.id < b.id;
}
function retainShortlist(heap, item, limit, state) {
  if (heap.length === limit) {
    const before = shortlistBetter(item, heap[0]);
    if (before === undefined) return resolveShortlistTie(heap, item, limit, state, item, heap[0]);
    if (!before) return;
  }
  if (heap.length < limit) {
    let at = heap.length;
    while (at) {
      const parent = Math.floor((at - 1) / 2), before = shortlistBetter(heap[parent], item);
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
  const path = state.path; path.length = 0;
  let at = 0;
  for (;;) {
    let child = at * 2 + 1;
    if (child >= heap.length) break;
    if (child + 1 < heap.length) {
      const before = shortlistBetter(heap[child], heap[child + 1]);
      if (before === undefined) return resolveShortlistTie(heap, item, limit, state, heap[child], heap[child + 1]);
      if (before) child++;
    }
    const before = shortlistBetter(item, heap[child]);
    if (before === undefined) return resolveShortlistTie(heap, item, limit, state, item, heap[child]);
    if (!before) break;
    path.push(child); at = child;
  }
  at = 0;
  for (const child of path) { heap[at] = heap[child]; at = child; }
  heap[at] = item;
}
async function resolveShortlistTie(heap, item, limit, state, a, b) {
  if (a.id === undefined) await state.resolve(a, true);
  if (b.id === undefined) await state.resolve(b, true);
  const pending = retainShortlist(heap, item, limit, state);
  if (pending) await pending;
}

function newStats() {
  return { readCalls: 0, pages: 0, metadataPages: 0, bytes: 0, postingBytes: 0, cacheHits: 0, decodes: 0,
    postings: 0, nominated: 0, positionalRejected: 0, sourceCalls: 0, sourceCandidates: 0,
    verified: 0, skippedPages: 0, scoreEvaluations: 0, steps: 0, sourcePeakBatch: 0, activeBlockBytes: 0,
    rawBytes: 0, maxRawBytes: 0, rawScratchAllocations: 0, rawScratchAllocatedBytes: 0, rawScratchPeakBytes: 0,
    documentLengthReads: 0, denseLengthReads: 0, denseLengthOverflowReads: 0, competitiveDocumentLookups: 0 };
}

// One fixed query-owned Float64 plane holds the partial score, normalization and
// cached window bound. Arithmetic and storage both retain IEEE-754 double precision.
const SCORE_SLOT = 0, NORMALIZATION_SLOT = 1, BLOCK_UPPER_SLOT = 2;

// Keep the hot traversal call target stable across query-owned signals.
function checkTraversalSignal(signal) {
  if (signal?.aborted) throw signal.reason;
}

// Drain one query's existing traversal in ordinary synchronous code. Only an
// actual pending operation or the cooperative yield returns to the async driver.
// The fixed continuation record is query-owned; no per-step jobs or iterators.
function drainTraversal(state) {
  const { reader, stats, signal, cursors, ordered, heap, heapLimit, documentView, numbers,
    bounded, algorithm, maxScore, upper, average, denseLengths, weights, mode, slop, orderedMode,
    tokens, byTerm, shortlist, sourcePolicy, sourceBatch, limit, flush, pending: pendingSources } = state;
  let phase = state.phase, cursorIndex = state.cursor, firstOrdinal = state.first;
  let target = state.target, blockEnd = state.blockEnd, blockBoundsStale = state.blockBoundsStale;
  let pageNumber = state.pageNumber, documentAt = state.documentAt, documentLength = state.length;
  let matched = state.matched, admitted = state.admitted, inWindow = state.inWindow;
  let maxScoreActive = state.maxScoreActive, maxScoreIndex = state.maxScoreIndex;
  let resumedValue = state.value, activeCursor = state.activeCursor, previousMeta = state.previousMeta;
  let score = numbers[SCORE_SLOT], normalization = numbers[NORMALIZATION_SLOT], blockUpper = numbers[BLOCK_UPPER_SLOT];
  try {
    for (;;) {
      switch (phase) {
        case 'step': {
          checkTraversalSignal(signal); stats.steps++; phase = 'select';
          if (stats.steps % 4096 === 0) {
            phase = 'yield-ready';
            return new Promise(resolve => setImmediate(resolve));
          }
          continue;
        }
        case 'yield-ready': {
          // Resume the same step without incrementing its counter twice.
          checkTraversalSignal(signal); phase = 'select'; continue;
        }
        case 'select': {
          const threshold = heap.length === heapLimit ? heap[0].score : -Infinity;
          if (maxScore) maxScore.update(threshold);
          maxScoreActive = Boolean(maxScore && maxScore.count);
          let first = Infinity;
          for (let i = 0; i < cursors.length; i++) {
            const cursor = cursors[i];
            if ((!maxScoreActive || !maxScore.nonEssential[i]) && cursor.doc < first) first = cursor.doc;
          }
          if (first === Infinity) { phase = 'done'; return; }
          firstOrdinal = first;
          if (maxScoreActive) {
            stats.maxScoreCandidates++; maxScore.reset(cursors, firstOrdinal);
            // Reject only strictly lower bounds before length/scoring work.
            // Seek past the covered interval: next() on an unloaded cursor would
            // skip its whole block, which may extend past this interval.
            if (maxScore.upper(cursors, firstOrdinal) < threshold) {
              stats.maxScorePartialRejections++; stats.maxScoreBlockRejections++;
              blockEnd = maxScore.blockEnd; cursorIndex = 0; phase = 'skip-window'; continue;
            }
          }
          if (!maxScoreActive && bounded && threshold !== -Infinity && algorithm !== 'exhaustive') {
            if (algorithm === 'blockmax') {
              if (blockBoundsStale) {
                let end = Infinity;
                for (let i = 0; i < cursors.length; i++) {
                  const cursor = cursors[i];
                  if (cursor.doc !== Infinity) end = Math.min(end, cursor.meta.last);
                }
                blockEnd = end;
                // Keep the scorer's query-order sum until descriptor/window membership changes.
                blockUpper = upper(end, true); blockBoundsStale = false;
              }
              if (blockUpper < threshold) {
                cursorIndex = 0; phase = 'skip-window'; continue;
              }
            }
            // Preserve the previous order of equal ordinals, including exhausted cursors.
            for (let at = 1; at < ordered.length; at++) {
              const cursor = ordered[at], doc = cursor.doc;
              let to = at;
              while (to > 0 && ordered[to - 1].doc > doc) {
                ordered[to] = ordered[to - 1]; to--;
              }
              ordered[to] = cursor;
            }
            let pivot = Infinity;
            for (let i = 0; i < ordered.length; i++) {
              const cursor = ordered[i];
              if (cursor.doc !== Infinity && upper(cursor.doc, false) >= threshold) {
                pivot = cursor.doc; break;
              }
            }
            if (pivot === Infinity) { phase = 'done'; return; }
            if (pivot > first) {
              target = pivot; cursorIndex = 0; phase = 'seek-pivot'; continue;
            }
          }
          phase = 'length'; continue;
        }
        case 'skip-window': {
          while (cursorIndex < cursors.length) {
            const index = cursorIndex++, cursor = cursors[index];
            // Nonessential cursors stay lazy until a competitive candidate probes them.
            if ((!maxScoreActive || !maxScore.nonEssential[index]) && cursor.doc <= blockEnd) {
              const pending = cursor.seek(blockEnd + 1);
              if (pending) return pending;
            }
          }
          blockBoundsStale = true; phase = 'step'; continue;
        }
        case 'seek-pivot': {
          while (cursorIndex < ordered.length) {
            const cursor = ordered[cursorIndex++];
            if (cursor.doc < target) {
              activeCursor = cursor; previousMeta = cursor.meta;
              inWindow = cursor.doc <= blockEnd;
              phase = 'pivot-ready';
              const pending = cursor.seek(target);
              if (pending) return pending;
              break;
            }
          }
          if (phase === 'seek-pivot') phase = 'step';
          continue;
        }
        case 'pivot-ready': {
          const cursor = activeCursor;
          if (cursor.meta !== previousMeta || inWindow && cursor.doc > blockEnd)
            blockBoundsStale = true;
          activeCursor = undefined; previousMeta = undefined;
          phase = 'seek-pivot'; continue;
        }
        case 'length': {
          pageNumber = Math.floor(firstOrdinal * DOCUMENT_BYTES / PAGE_BYTES);
          documentAt = firstOrdinal * DOCUMENT_BYTES % PAGE_BYTES;
          stats.documentLengthReads++;
          if (denseLengths) {
            documentLength = denseLengths.readEncodedLength(firstOrdinal); stats.denseLengthReads++;
          }
          if (!denseLengths || documentLength === 65535) {
            if (pageNumber !== documentView.number) {
              phase = 'length-page-ready';
              const value = reader.bytes.documentPage(pageNumber, stats);
              if (value instanceof Promise) return value;
              resumedValue = value; continue;
            }
            documentLength = reader.bytes.documentLength(documentView.bytes, documentAt);
            if (denseLengths) stats.denseLengthOverflowReads++;
          }
          phase = 'score-start'; continue;
        }
        case 'length-page-ready': {
          documentView.bytes = resumedValue; resumedValue = undefined;
          documentView.number = pageNumber; checkTraversalSignal(signal);
          documentLength = reader.bytes.documentLength(documentView.bytes, documentAt);
          if (denseLengths) stats.denseLengthOverflowReads++;
          phase = 'score-start'; continue;
        }
        case 'score-start': {
          normalization = lengthNormalization(documentLength, average);
          score = 0; matched = 0; cursorIndex = 0;
          if (maxScoreActive) phase = 'maxscore-essential';
          else phase = 'score';
          continue;
        }
        case 'score': {
          while (cursorIndex < cursors.length) {
            const cursor = cursors[cursorIndex];
            if (cursor.doc === firstOrdinal) {
              if (!cursor.block) {
                const pending = cursor.load();
                if (pending) return pending;
              }
              checkTraversalSignal(signal);
              const at = cursor.row * 2;
              const frequency = cursor.block.counts[at] * weights[0] +
                cursor.block.counts[at + 1] * weights[1];
              score += scorePreparedFrequency(frequency, cursor.idf, normalization);
              matched++; stats.scoreEvaluations++;
            }
            cursorIndex++;
          }
          admitted = mode === 'or' || matched === cursors.length;
          if (admitted) stats.nominated++;
          if (admitted && orderedMode && reader.manifest.positions) {
            cursorIndex = 0; phase = 'positions'; continue;
          }
          phase = 'retain'; continue;
        }
        case 'maxscore-essential': {
          while (cursorIndex < cursors.length) {
            const cursor = cursors[cursorIndex];
            if (!maxScore.nonEssential[cursorIndex] && cursor.doc === firstOrdinal) {
              if (!cursor.block) {
                const pending = cursor.load();
                if (pending) return pending;
              }
              checkTraversalSignal(signal);
              const at = cursor.row * 2;
              const frequency = cursor.block.counts[at] * weights[0] +
                cursor.block.counts[at + 1] * weights[1];
              maxScore.scores[cursorIndex] = scorePreparedFrequency(frequency, cursor.idf, normalization);
              maxScore.known[cursorIndex] = 2; matched++; stats.scoreEvaluations++;
            }
            cursorIndex++;
          }
          maxScoreIndex = maxScore.count;
          phase = 'maxscore-bound'; continue;
        }
        case 'maxscore-bound': {
          activeCursor = undefined; previousMeta = undefined;
          if (maxScore.upper(cursors, firstOrdinal) < maxScore.threshold) {
            stats.maxScorePartialRejections++; admitted = false;
            phase = 'retain'; continue;
          }
          maxScoreIndex--; phase = 'maxscore-probe'; continue;
        }
        case 'maxscore-probe': {
          // Resolve larger nonessential contributions first, then fold exact
          // component scores in the original query order.
          while (maxScoreIndex >= 0) {
            const index = maxScore.order[maxScoreIndex];
            if (maxScore.known[index]) { maxScoreIndex--; continue; }
            const cursor = cursors[index];
            stats.maxScoreNonEssentialProbes++;
            activeCursor = cursor; previousMeta = cursor.meta;
            inWindow = cursor.doc <= blockEnd; phase = 'maxscore-seek-ready';
            const pending = cursor.seek(firstOrdinal);
            if (pending) return pending;
            break;
          }
          if (phase === 'maxscore-probe') {
            score = maxScore.score(); admitted = true; stats.nominated++;
            phase = 'retain';
          }
          continue;
        }
        case 'maxscore-seek-ready': {
          checkTraversalSignal(signal);
          const cursor = activeCursor;
          if (cursor.meta !== previousMeta || inWindow && cursor.doc > blockEnd)
            blockBoundsStale = true;
          previousMeta = undefined;
          if (cursor.doc === firstOrdinal) phase = 'maxscore-load';
          else {
            maxScore.known[maxScore.order[maxScoreIndex]] = 1;
            phase = 'maxscore-bound';
          }
          continue;
        }
        case 'maxscore-load': {
          const cursor = activeCursor;
          if (!cursor.block) {
            const pending = cursor.load();
            if (pending) return pending;
          }
          checkTraversalSignal(signal);
          const at = cursor.row * 2, index = maxScore.order[maxScoreIndex];
          const frequency = cursor.block.counts[at] * weights[0] +
            cursor.block.counts[at + 1] * weights[1];
          maxScore.scores[index] = scorePreparedFrequency(frequency, cursor.idf, normalization);
          maxScore.known[index] = 2; matched++; stats.scoreEvaluations++;
          phase = 'maxscore-bound'; continue;
        }
        case 'positions': {
          if (cursorIndex < cursors.length) {
            const cursor = cursors[cursorIndex++]; phase = 'positions-ready';
            const pending = cursor.loadPositions();
            if (pending) return pending;
            continue;
          }
          admitted = false;
          for (let field = 0; field < 2 && !admitted; field++) {
            const lists = [];
            for (const token of tokens) lists.push(byTerm.get(token).positions(field));
            admitted = orderedWithin(lists, mode === 'phrase' ? 0 : slop);
          }
          if (!admitted) stats.positionalRejected++;
          phase = 'retain'; continue;
        }
        case 'positions-ready': {
          checkTraversalSignal(signal); phase = 'positions'; continue;
        }
        case 'retain': {
          let active = 0;
          for (let i = 0; i < cursors.length; i++) {
            const cursor = cursors[i];
            if (cursor.scratch.charge) active += cursor.scratch.charge;
          }
          stats.activeBlockBytes = Math.max(stats.activeBlockBytes, active);
          if (admitted && (heap.length < heapLimit || score >= heap[0].score)) {
            if (shortlist) {
              cursorIndex = 0; phase = 'next';
              const pending = retainShortlist(heap, { ordinal: firstOrdinal, score: score },
                heapLimit, shortlist);
              if (pending) return pending;
              continue;
            }
            if (denseLengths && pageNumber !== documentView.number) {
              phase = 'identity-page-ready';
              const value = reader.bytes.documentPage(pageNumber, stats);
              if (value instanceof Promise) return value;
              resumedValue = value; continue;
            }
            phase = 'identity'; continue;
          }
          cursorIndex = 0; phase = 'next'; continue;
        }
        case 'identity-page-ready': {
          documentView.bytes = resumedValue; resumedValue = undefined;
          documentView.number = pageNumber; checkTraversalSignal(signal); phase = 'identity'; continue;
        }
        case 'identity': {
          stats.competitiveDocumentLookups++; phase = 'identity-ready';
          const value = reader.bytes.documentIdentityBytes(documentView.bytes, documentAt, stats);
          if (value instanceof Promise) return value;
          resumedValue = value; continue;
        }
        case 'identity-ready': {
          const id = decodeIdentity(resumedValue); resumedValue = undefined;
          const item = { id, score: score };
          cursorIndex = 0; phase = 'next';
          if (sourcePolicy === 'snapshot') retain(heap, item, limit);
          else {
            pendingSources.push(item);
            if (pendingSources.length >= sourceBatch) return flush();
          }
          continue;
        }
        case 'next': {
          while (cursorIndex < cursors.length) {
            const index = cursorIndex++, cursor = cursors[index];
            if (cursor.doc === firstOrdinal && (!maxScoreActive || !maxScore.nonEssential[index])) {
              activeCursor = cursor; previousMeta = cursor.meta;
              inWindow = cursor.doc <= blockEnd; phase = 'next-ready';
              const pending = cursor.next();
              if (pending) return pending;
              break;
            }
          }
          if (phase === 'next') phase = 'step';
          continue;
        }
        case 'next-ready': {
          const cursor = activeCursor;
          if (cursor.meta !== previousMeta || inWindow && cursor.doc > blockEnd)
            blockBoundsStale = true;
          activeCursor = undefined; previousMeta = undefined;
          phase = 'next'; continue;
        }
        case 'done': return;
      }
    }
  } finally {
    // Spill only when the synchronous drain suspends, completes or throws.
    state.phase = phase; state.cursor = cursorIndex; state.first = firstOrdinal;
    state.target = target; state.blockEnd = blockEnd; state.blockBoundsStale = blockBoundsStale;
    state.pageNumber = pageNumber; state.documentAt = documentAt; state.length = documentLength;
    state.matched = matched; state.admitted = admitted; state.inWindow = inWindow;
    state.maxScoreActive = maxScoreActive; state.maxScoreIndex = maxScoreIndex;
    state.value = resumedValue; state.activeCursor = activeCursor; state.previousMeta = previousMeta;
    numbers[SCORE_SLOT] = score; numbers[NORMALIZATION_SLOT] = normalization; numbers[BLOCK_UPPER_SLOT] = blockUpper;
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
  }
  createBytes(store, manifest, cache) { return new CompactBytes(store, manifest, cache); }
  createMetadata(manifest, bytes) { return new CompactMetadata(manifest, bytes); }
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
    maxEdits = 0, maxCandidates = Infinity, signal } = {}, stats, allowShortlist) {
    if (maxEdits || maxCandidates !== Infinity) throw new TypeError('This paged experiment supports exact tokens and complete candidate traversal');
    if (sourcePolicy === 'snapshot' && fetchSources) throw new TypeError('Snapshot mode cannot carry a source filter');
    if (sourcePolicy === 'snapshot' && (mode === 'phrase' || mode === 'near') && !this.manifest.positions)
      throw new TypeError('Snapshot phrase/proximity needs stored positions');
    if (!['or', 'and', 'phrase', 'near'].includes(mode) || !['exhaustive', 'wand', 'blockmax'].includes(algorithm))
      throw new TypeError('Unsupported paged query mode');
    if (weights[0] < 0 || weights[1] < 0) throw new TypeError('BM25 weights must be nonnegative');
    const check = () => { if (signal?.aborted) throw signal.reason; }; check();
    // Decoder resources belong to this search; the storage implementation supplies them.
    // Query traversal awaits each posting decode before reusing cursor scratch.
    const query = this.beginQuery();
    let queryOpen = true;
    try {
      const tokens = this.analyze(text), groups = [], byTerm = new Map(), cursors = [];
      const expansion = { tokens, groups, truncated: [] };
      const weightedDomain = canUseWeighted31(this.manifest, weights);
      for (const token of tokens) {
        let cursor = byTerm.get(token);
        if (!byTerm.has(token)) {
          const term = await this.metadata.term(token, stats); check();
          if (term) {
            const constant = weightedDomain && limit !== 0 ? weighted31Constant(this.manifest.documents, term.df) : undefined;
            cursor = this.createCursor(term, stats, query, signal, constant);
            if (limit !== 0) await cursor.initialize(); cursors.push(cursor);
          }
          byTerm.set(token, cursor);
        }
        groups.push(cursor ? [{ term: token, edits: 0, df: cursor.term.df }] : []);
      }
      if (limit === 0 || !tokens.length || !cursors.length || (mode !== 'or' && groups.some(group => !group.length)))
        return { results: [], stats, complete: true, expansion };
      const total = this.manifest.documents, average = this.manifest.totalTokens / total, orderedMode = mode === 'phrase' || mode === 'near';
      // [1,1] uses stored maxima; guarded [3,1] uses outward-transformed query-private maxima.
      const weighted31 = weightedDomain && cursors.every(cursor => cursor.weightedConstant !== undefined);
      const bounded = weights[0] === 1 && weights[1] === 1 || weighted31;
      const denseLengths = this.denseLengths?.enabled ? this.denseLengths : undefined;
      if (weighted31 && algorithm !== 'exhaustive')
        stats.weightedBoundQueries = (stats.weightedBoundQueries ?? 0) + 1;
      const shortlistLimit = allowShortlist && sourcePolicy === 'current' && mode === 'or' &&
        bounded && algorithm !== 'exhaustive' && denseLengths && Number.isInteger(limit) && limit > 0 && limit <= 64 ?
        Math.min(64, limit + 12) : 0;
      const heapLimit = shortlistLimit || limit;
      const heap = [], pending = [], ordered = [...cursors];
      // Keep the public query options unchanged. Other modes, weights and
      // explicit internal algorithms retain their established traversal.
      const maxScore = algorithm === 'blockmax' && mode === 'or' && bounded
        ? new MaxScoreState(cursors, weighted31, stats) : undefined;
      const documentView = { bytes: undefined, number: -1 };
      let shortlist;
      if (shortlistLimit) {
        stats.shortlistPasses = 1; stats.shortlistFallbacks = 0; stats.shortlistCandidates = 0;
        stats.shortlistIdentityLookups = 0; stats.shortlistTieIdentityLookups = 0;
        shortlist = { path: [], resolve: async (item, tie) => {
          check();
          const pageNumber = Math.floor(item.ordinal * DOCUMENT_BYTES / PAGE_BYTES);
          if (pageNumber !== documentView.number) {
            documentView.bytes = await this.bytes.documentPage(pageNumber, stats); documentView.number = pageNumber; check();
          }
          stats.competitiveDocumentLookups++; stats.shortlistIdentityLookups++;
          if (tie) stats.shortlistTieIdentityLookups++;
          item.id = decodeIdentity(await this.bytes.documentIdentityBytes(
            documentView.bytes, item.ordinal * DOCUMENT_BYTES % PAGE_BYTES, stats));
          check();
        } };
      }
      const sourceProbe = mode === 'or' ? this.sourceProbe : undefined;
      const sourceMatches = row => {
        const selected = getFields ? getFields(row) : undefined;
        const firstField = selected ? selected[0] : row.title ?? '';
        const secondField = selected ? selected[1] : row.body ?? '';
        if (sourceProbe) {
          const title = fold(firstField), body = fold(secondField);
          return sourceProbe(title, groups) || sourceProbe(body, groups);
        }
        const fields = [this.analyze(firstField), this.analyze(secondField)];
        let present = 0;
        for (const group of groups) {
          let found = false;
          for (const field of fields) for (const value of field) if (group.length && value === group[0].term) { found = true; break; }
          if (found) present++;
        }
        if (mode === 'or' ? !present : present !== groups.length) return false;
        if (!orderedMode) return true;
        for (const field of fields) {
          const lists = [];
          for (const group of groups) {
            const positions = [];
            for (let i = 0; i < field.length; i++) if (field[i] === group[0].term) positions.push(i);
            lists.push(positions);
          }
          if (orderedWithin(lists, mode === 'phrase' ? 0 : slop)) return true;
        }
        return false;
      };
      const flush = async () => {
        if (!pending.length) return;
        pending.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const eligible = [], ids = [];
        for (const item of pending) if (heap.length < limit || better(item, heap[0])) { eligible.push(item); ids.push(item.id); }
        pending.length = 0;
        if (!ids.length) return;
        check(); stats.sourceCalls++; stats.sourceCandidates += ids.length; stats.sourcePeakBatch = Math.max(stats.sourcePeakBatch, ids.length);
        const rows = await fetchSources(ids); check();
        const current = new Map(); for (const row of rows) current.set(getId ? getId(row) : row.id, row);
        for (const item of eligible) {
          if (heap.length === limit && !better(item, heap[0])) continue;
          const row = current.get(item.id);
          if (row === undefined && !current.has(item.id)) continue;
          stats.verified++;
          if (sourceMatches(row)) {
            if (retainObjects) item.object = row;
            retain(heap, item, limit);
          }
        }
      };
      const upper = weighted31 ? (end, block) => {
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
      const traversal = {
        reader: this, stats, signal, cursors, ordered, heap, heapLimit, documentView,
        bounded, algorithm, maxScore, upper, average, denseLengths, weights, mode, slop,
        orderedMode, tokens, byTerm, shortlist, pending, sourcePolicy, sourceBatch, limit, flush,
        phase: 'step', cursor: 0, first: Infinity, target: Infinity,
        blockEnd: Infinity, blockBoundsStale: true, numbers: new Float64Array(3),
        pageNumber: 0, documentAt: 0, length: 0,
        matched: 0, admitted: false, inWindow: false, maxScoreActive: false, maxScoreIndex: -1,
        value: undefined, activeCursor: undefined, previousMeta: undefined,
      };
      try {
        for (;;) {
          const waiting = drainTraversal(traversal);
          if (!waiting) break;
          traversal.value = await waiting;
        }
      } finally {
        traversal.value = undefined; traversal.activeCursor = undefined;
        traversal.previousMeta = undefined; traversal.shortlist = undefined; traversal.maxScore = undefined;
      }
      if (shortlist) {
        const finalists = [];
        for (const item of heap) {
          if (item.id === undefined) await shortlist.resolve(item, false);
          finalists.push({ id: item.id, score: item.score });
        }
        finalists.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        stats.shortlistCandidates = finalists.length;
        heap.length = 0; cursors.length = 0; ordered.length = 0; byTerm.clear();
        documentView.bytes = undefined; shortlist = undefined;
        // Close first-pass resources before invoking any current-source callback.
        // A cleanup failure rejects; it cannot be mistaken for normal insufficiency.
        queryOpen = false; await this.finishQuery(query); check();
        for (let at = 0; at < finalists.length; at++) {
          pending.push(finalists[at]);
          if (pending.length >= sourceBatch || at + 1 === finalists.length) {
            await flush(); check();
            if (heap.length === limit) break;
          }
        }
        const fallback = finalists.length === shortlistLimit && heap.length < limit;
        finalists.length = 0; pending.length = 0;
        if (fallback) {
          // Source objects are owned by this completed pass, never carried into
          // the fresh original traversal or retained in a validation memo.
          heap.length = 0; return undefined;
        }
      } else if (sourcePolicy !== 'snapshot') await flush();
      check();
      heap.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return { results: heap, stats, complete: true, expansion };
    } finally {
      if (queryOpen) await this.finishQuery(query);
    }
  }
}
