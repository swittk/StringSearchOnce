import { CompactTextReader, BlockCursor } from './paged-compact.mjs';
import { PAGE_BYTES } from './query-pages.mjs';
import { HybridBytes, HybridMetadata } from './hybrid-storage.mjs';
import { decodeHead, decodeSingleton, decodePositions } from './hybrid-codec.mjs';
import { prepareDenseDocumentLengths } from './dense-document-lengths.mjs';
import { BOUNDED_POSITION_FORMAT, BOUNDED_POSITION_TAG } from './bounded-position-codec.mjs';
import { createPositionBudget, indexedPositionLengths, decodeBoundedPositions } from './bounded-position-reader.mjs';
function add(stats, name, value = 1) { stats[name] = (stats[name] ?? 0) + value; }

export class HybridCursor extends BlockCursor {
  load() {
    if (this.block) return;
    if (this.meta.headBytes) {
      // Borrow a single immutable page only through this synchronous decode.
      // Split heads still use the ordinary contiguous range assembly.
      const { headOffset, headBytes } = this.meta;
      const source = this.reader.bytes, decoder = source.headDecoder, epoch = source.cacheEpoch;
      const cacheEpoch = decoder ? source.cache.epoch : undefined;
      const { listStart, listSize } = this.meta;
      if (listSize && source.listSpan && headOffset >= listStart &&
          headOffset + headBytes <= listStart + listSize) {
        const span = source.listSpan(listStart, listSize, this.stats);
        const within = headOffset - listStart;
        if (span instanceof Promise) return this.readHead(span, within, epoch, cacheEpoch);
        this.setHead(span, within, decoder); return;
      }
      const offset = headOffset % PAGE_BYTES, single = offset + headBytes <= PAGE_BYTES;
      // Estimate from this block, never from the query language or adapter.
      // Read ahead only when the remaining list could fill both pages.
      const span = offset + (this.term.blocks - this.at) * headBytes;
      const bytes = single
        ? span >= 2 * PAGE_BYTES && source.headPage
          ? source.headPage(Math.floor(headOffset / PAGE_BYTES), this.stats)
          : source.page('postings.heads', Math.floor(headOffset / PAGE_BYTES), this.stats)
        : this.reader.bytes.range('postings.heads', headOffset, headBytes, this.stats);
      if (bytes instanceof Promise) return this.readHead(bytes, single ? offset : 0, epoch, cacheEpoch);
      this.setHead(bytes, single ? offset : 0, decoder);
    } else {
      this.block = decodeSingleton(this.meta, this.scratch);
      add(this.stats, 'hybridInlineBlocks');
      this.finishLoad();
    }
  }
  async readHead(pending, offset, epoch, cacheEpoch) {
    const bytes = await pending, source = this.reader.bytes;
    // A pre-clear read must not create a new workspace after retirement.
    const current = source.headDecoder && source.cacheEpoch === epoch && source.cache.epoch === cacheEpoch;
    this.setHead(bytes, offset, current ? source.headDecoder : undefined);
  }
  setHead(bytes, offset, decoder) {
    if (this.signal?.aborted) throw this.signal.reason;
    this.block = decodeHead(bytes, this.meta.first, this.meta.last, this.scratch,
      offset, offset + this.meta.headBytes, decoder);
    this.finishLoad();
  }
  finishLoad() {
    // A reused full head can represent a different block on every load.
    // Never treat the wrapper identity as proof of position coverage.
    const view = this.positionBlock;
    if (view) view.docs = view.counts = view.points = view.offsets = undefined;
    this.row = 0;
    this.stats.pages++; this.stats.decodes++; this.stats.postings += this.block.docs.length;
    this.stats.postingBytes += this.meta.headBytes;
    add(this.stats, 'hybridHeadBlocks'); add(this.stats, 'hybridHeadEncodedBytes', this.meta.headBytes);
    add(this.stats, 'hybridDecodedIntegerBytes', this.block.docs.byteLength + this.block.counts.byteLength);
  }
  loadPositions() {
    if (!this.positionBlock?.points) return this.readPositions();
  }
  positions(field) {
    const at = this.row * 2 + field, { points, offsets } = this.positionBlock;
    return points.subarray(offsets[at], offsets[at + 1]);
  }
  async readPositions() {
    const bytes = await this.reader.bytes.range('postings.positions', this.meta.positionOffset, this.meta.positionBytes, this.stats);
    if (this.signal?.aborted) throw this.signal.reason;
    // The posting columns stay on the original head. Position readers
    // attach their output views to a separate query-owned record.
    const positioned = this.positionBlock ??
      { docs: undefined, counts: undefined, points: undefined, offsets: undefined };
    positioned.docs = this.block.docs; positioned.counts = this.block.counts;
    const counters = this.stats.positionCounters ?? this.stats;
    if (bytes[0] === BOUNDED_POSITION_TAG && this.reader.bytes.manifest.format === BOUNDED_POSITION_FORMAT) {
      const check = () => { if (this.signal?.aborted) throw this.signal.reason; };
      const lengths = indexedPositionLengths(this.reader, this.stats, check);
      try {
        await decodeBoundedPositions(bytes, positioned, this.scratch, {
          getLength: lengths.get, check, budget: this.positionBudget, stats: counters,
        });
      } finally { lengths.close(); }
    } else decodePositions(bytes, positioned, this.scratch);
    this.positionBlock = positioned;
    this.stats.postingBytes += this.meta.positionBytes;
    add(counters, 'hybridPositionBlocks'); add(counters, 'hybridPositionEncodedBytes', this.meta.positionBytes);
    add(this.stats, 'hybridDecodedIntegerBytes', positioned.points.byteLength + positioned.offsets.byteLength);
  }
}

/** Shares the scorer, traversal, ranking, source batching and cancellation loop.
 * Query scratch belongs to one cursor in one search; no native posting stream. */
export class HybridTextReader extends CompactTextReader {
  createBytes(store, manifest, cache) { return new HybridBytes(store, manifest, cache); }
  createMetadata(manifest, bytes) { return new HybridMetadata(manifest, bytes); }
  beginQuery() {
    if (this.bytes.manifest.format === BOUNDED_POSITION_FORMAT)
      return { positionBudget: createPositionBudget() };
  }
  createCursor(term, stats, query, signal, constant) {
    const cursor = new HybridCursor(this, term, stats, undefined, signal, undefined, constant);
    // Share only scalar term bounds among the three descriptor records.
    // A seek can keep an earlier record while inspecting another frame.
    const slots = cursor.metadataRecords;
    if (slots && !this.bytes?.preferHeadPages?.()) {
      slots.termStart = term.firstBlock;
      slots.termEnd = term.firstBlock + term.blocks;
      slots.sliceFirst = slots.sliceStop = slots.sliceBase = slots.sliceSize = 0;
      const cache = this.bytes?.cache;
      const room = cache ? cache.maxBytes - cache.reservedBytes : 0;
      slots.spanLimit = room >= 16 * PAGE_BYTES ? 4 * PAGE_BYTES :
        room >= 8 * PAGE_BYTES ? 2 * PAGE_BYTES : PAGE_BYTES;
    }
    if (query) cursor.positionBudget = query.positionBudget;
    return cursor;
  }
  finishQuery() {}
}

export function prepareHybridDocumentLengths(options) {
  return prepareDenseDocumentLengths({ ...options, Bytes: HybridBytes });
}
