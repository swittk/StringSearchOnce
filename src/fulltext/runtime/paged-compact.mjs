import { CompactBytes, CompactMetadata } from './compact-storage.mjs';
import { sharedPageCache, PAGE_BYTES, DOCUMENT_BYTES, decodeIdentity } from './paged-storage.mjs';
import { compileAnalyzer, compileSourceProbe, fold } from './analyzer.mjs';
import { scoreFrequency, orderedWithin } from './index.mjs';
import { decodePackedRaw } from './packed.mjs';
import { QueryInflater } from './query-inflater.mjs';
import { canUseWeighted31, weighted31Constant, weighted31Upper } from './weighted-bound.mjs';

export class BlockCursor {
  constructor(reader, term, stats, inflater, signal, rawScratch, weightedConstant) {
    this.weightedConstant = weightedConstant;
    this.inflater = inflater; this.signal = signal; this.rawScratch = rawScratch;
    this.reader = reader; this.term = term; this.stats = stats; this.at = 0; this.row = 0; this.doc = Infinity; this.scratch = {};
  }
  async initialize() {
    if (!this.term.blocks) return;
    this.meta = await this.reader.metadata.block(this.term.firstBlock, this.stats); this.doc = this.meta.first;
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
        this.stats.rawScratchPeakBytes = this.meta.rawBytes;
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
    return this.reader.metadata.block(this.term.firstBlock + this.at, this.stats).then(meta => {
      this.meta = meta; this.doc = meta.first;
      if (this.weightedConstant !== undefined) this.weightedBlockMaximum = weighted31Upper(meta.maxScore, this.weightedConstant);
    });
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
  async seekPage(target) {
    if (this.doc >= target) return;
    if (this.meta.last < target) {
      let low = this.at + 1, high = this.term.blocks, step = 1, found;
      // Most crossings need the next descriptor. Grow only the unknown range.
      while (low < high) {
        const probe = Math.min(this.at + step, high - 1);
        const meta = await this.reader.metadata.block(this.term.firstBlock + probe, this.stats);
        if (meta.last >= target) { high = probe; found = meta; break; }
        low = probe + 1; step *= 2;
      }
      // high is a known qualifying descriptor, or the exhausted-list sentinel.
      while (low < high) {
        const middle = Math.floor((low + high) / 2), meta = await this.reader.metadata.block(this.term.firstBlock + middle, this.stats);
        if (meta.last < target) low = middle + 1;
        else { high = middle; found = meta; }
      }
      this.stats.skippedPages += low - this.at - Number(Boolean(this.block));
      this.at = low; this.block = undefined; this.row = 0;
      if (low === this.term.blocks) { this.doc = Infinity; return; }
      this.meta = found; this.doc = found.first;
      if (this.weightedConstant !== undefined) this.weightedBlockMaximum = weighted31Upper(this.meta.maxScore, this.weightedConstant);
    }
    if (this.doc >= target) return;
    await this.load();
    let low = this.row, high = this.block.docs.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.block.docs[middle] < target) low = middle + 1; else high = middle;
    }
    this.row = low; this.doc = this.block.docs[low];
  }
  loadPositions() {}
  positions(field) {
    const at = this.row * 2 + field;
    return this.block.points.subarray(this.block.offsets[at], this.block.offsets[at + 1]);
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
function newStats() {
  return { readCalls: 0, pages: 0, metadataPages: 0, bytes: 0, postingBytes: 0, cacheHits: 0, decodes: 0,
    postings: 0, nominated: 0, positionalRejected: 0, sourceCalls: 0, sourceCandidates: 0,
    verified: 0, skippedPages: 0, scoreEvaluations: 0, steps: 0, sourcePeakBatch: 0, activeBlockBytes: 0,
    rawBytes: 0, maxRawBytes: 0, rawScratchAllocations: 0, rawScratchAllocatedBytes: 0, rawScratchPeakBytes: 0,
    documentLengthReads: 0, denseLengthReads: 0, denseLengthOverflowReads: 0, competitiveDocumentLookups: 0 };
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
  async search({ text, mode = 'and', slop = 0, limit = 10, weights = [3, 1],
    fetchSources, getId, getFields, retainObjects = false,
    sourceBatch = 64, sourcePolicy = 'current', algorithm = 'blockmax',
    maxEdits = 0, maxCandidates = Infinity, signal } = {}) {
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
    try {
      const stats = newStats(), tokens = this.analyze(text), groups = [], byTerm = new Map(), cursors = [];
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
      if (weighted31 && algorithm !== 'exhaustive') stats.weightedBoundQueries = 1;
      const heap = [], pending = [], ordered = [...cursors];
      let documentPage, documentPageNumber = -1;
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
      for (;;) {
        check(); stats.steps++;
        if (stats.steps % 4096 === 0) { await new Promise(resolve => setImmediate(resolve)); check(); }
        let first = Infinity;
        for (let i = 0; i < cursors.length; i++) {
          const cursor = cursors[i];
          if (cursor.doc < first) first = cursor.doc;
        }
        if (first === Infinity) break;
        const threshold = heap.length === limit ? heap[0].score : -Infinity;
        if (bounded && threshold !== -Infinity && algorithm !== 'exhaustive') {
          if (algorithm === 'blockmax') {
            let end = Infinity;
            for (let i = 0; i < cursors.length; i++) {
              const cursor = cursors[i];
              if (cursor.doc !== Infinity) end = Math.min(end, cursor.meta.last);
            }
            if (upper(end, true) < threshold) {
              for (let i = 0; i < cursors.length; i++) {
                const cursor = cursors[i];
                if (cursor.doc <= end) { const pending = cursor.seek(end + 1); if (pending) await pending; }
              }
              continue;
            }
          }
          // Retain the previous order of equal ordinals, including exhausted cursors.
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
            if (cursor.doc !== Infinity && upper(cursor.doc, false) >= threshold) { pivot = cursor.doc; break; }
          }
          if (pivot === Infinity) break;
          if (pivot > first) {
            for (let i = 0; i < ordered.length; i++) {
              const cursor = ordered[i];
              if (cursor.doc < pivot) { const pending = cursor.seek(pivot); if (pending) await pending; }
            }
            continue;
          }
        }
        const pageNumber = Math.floor(first * DOCUMENT_BYTES / PAGE_BYTES), documentAt = first * DOCUMENT_BYTES % PAGE_BYTES;
        let length; stats.documentLengthReads++;
        if (denseLengths) {
          length = denseLengths.readEncodedLength(first); stats.denseLengthReads++;
          if (length === 65535) {
            if (pageNumber !== documentPageNumber) {
              documentPage = await this.bytes.documentPage(pageNumber, stats); documentPageNumber = pageNumber; check();
            }
            length = this.bytes.documentLength(documentPage, documentAt); stats.denseLengthOverflowReads++;
          }
        } else {
          if (pageNumber !== documentPageNumber) {
            documentPage = await this.bytes.documentPage(pageNumber, stats); documentPageNumber = pageNumber; check();
          }
          length = this.bytes.documentLength(documentPage, documentAt);
        }
        let score = 0, matched = 0;
        for (let i = 0; i < cursors.length; i++) {
          const cursor = cursors[i];
          if (cursor.doc === first) {
            if (!cursor.block) await cursor.load(); check();
            const at = cursor.row * 2;
            const frequency = cursor.block.counts[at] * weights[0] + cursor.block.counts[at + 1] * weights[1];
            score += scoreFrequency(frequency, length, average, cursor.term.df, total);
            matched++; stats.scoreEvaluations++;
          }
        }
        let admitted = mode === 'or' || matched === cursors.length;
        if (admitted) stats.nominated++;
        if (admitted && orderedMode && this.manifest.positions) {
          for (let i = 0; i < cursors.length; i++) {
            const pending = cursors[i].loadPositions(); if (pending) await pending; check();
          }
          admitted = false;
          for (let field = 0; field < 2 && !admitted; field++) {
            const lists = [];
            for (const token of tokens) lists.push(byTerm.get(token).positions(field));
            admitted = orderedWithin(lists, mode === 'phrase' ? 0 : slop);
          }
          if (!admitted) stats.positionalRejected++;
        }
        let active = 0;
        for (let i = 0; i < cursors.length; i++) {
          const cursor = cursors[i];
          if (cursor.scratch.charge) active += cursor.scratch.charge;
        }
        stats.activeBlockBytes = Math.max(stats.activeBlockBytes, active);
        if (admitted && (heap.length < limit || score >= heap[0].score)) {
          if (denseLengths && pageNumber !== documentPageNumber) {
            documentPage = await this.bytes.documentPage(pageNumber, stats); documentPageNumber = pageNumber; check();
          }
          stats.competitiveDocumentLookups++;
          const id = decodeIdentity(await this.bytes.documentIdentityBytes(documentPage, documentAt, stats));
          const item = { id, score };
          if (sourcePolicy === 'snapshot') retain(heap, item, limit);
          else { pending.push(item); if (pending.length >= sourceBatch) await flush(); }
        }
        for (let i = 0; i < cursors.length; i++) {
          const cursor = cursors[i];
          if (cursor.doc === first) { const pending = cursor.next(); if (pending) await pending; }
        }
      }
      if (sourcePolicy !== 'snapshot') await flush(); check();
      heap.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return { results: heap, stats, complete: true, expansion };
    } finally {
      await this.finishQuery(query);
    }
  }
}
