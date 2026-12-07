import { CompactTextReader, BlockCursor } from './paged-compact.mjs';
import { HybridBytes, HybridMetadata } from './hybrid-storage.mjs';
import { decodeHead, decodeSingleton, decodePositions } from './hybrid-codec.mjs';
import { prepareDenseDocumentLengths } from './dense-document-lengths.mjs';
import { BOUNDED_POSITION_FORMAT, BOUNDED_POSITION_TAG } from './bounded-position-codec.mjs';
import { createPositionBudget, indexedPositionLengths, decodeBoundedPositions } from './bounded-position-reader.mjs';
function add(stats, name, value = 1) { stats[name] = (stats[name] ?? 0) + value; }

class HybridCursor extends BlockCursor {
  load() {
    if (this.block) return;
    if (this.meta.headBytes) {
      const bytes = this.reader.bytes.range('postings.heads', this.meta.headOffset, this.meta.headBytes, this.stats);
      if (bytes instanceof Promise) return this.readHead(bytes);
      this.setHead(bytes);
    } else {
      this.block = decodeSingleton(this.meta, this.scratch);
      add(this.stats, 'hybridInlineBlocks');
      this.finishLoad();
    }
  }
  async readHead(pending) { this.setHead(await pending); }
  setHead(bytes) {
    if (this.signal?.aborted) throw this.signal.reason;
    this.block = decodeHead(bytes, this.meta.first, this.meta.last, this.scratch);
    this.finishLoad();
  }
  finishLoad() {
    this.row = 0;
    this.stats.pages++; this.stats.decodes++; this.stats.postings += this.block.docs.length;
    this.stats.postingBytes += this.meta.headBytes;
    add(this.stats, 'hybridHeadBlocks'); add(this.stats, 'hybridHeadEncodedBytes', this.meta.headBytes);
    add(this.stats, 'hybridDecodedIntegerBytes', this.block.docs.byteLength + this.block.counts.byteLength);
  }
  loadPositions() {
    if (!this.block.points) return this.readPositions();
  }
  async readPositions() {
    const bytes = await this.reader.bytes.range('postings.positions', this.meta.positionOffset, this.meta.positionBytes, this.stats);
    if (this.signal?.aborted) throw this.signal.reason;
    if (bytes[0] === BOUNDED_POSITION_TAG && this.reader.bytes.manifest.format === BOUNDED_POSITION_FORMAT) {
      const check = () => { if (this.signal?.aborted) throw this.signal.reason; };
      const lengths = indexedPositionLengths(this.reader, this.stats, check);
      try {
        await decodeBoundedPositions(bytes, this.block, this.scratch, {
          getLength: lengths.get, check, budget: this.positionBudget, stats: this.stats,
        });
      } finally { lengths.close(); }
    } else decodePositions(bytes, this.block, this.scratch);
    this.stats.postingBytes += this.meta.positionBytes;
    add(this.stats, 'hybridPositionBlocks'); add(this.stats, 'hybridPositionEncodedBytes', this.meta.positionBytes);
    add(this.stats, 'hybridDecodedIntegerBytes', this.block.points.byteLength + this.block.offsets.byteLength);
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
    if (query) cursor.positionBudget = query.positionBudget;
    return cursor;
  }
  finishQuery() {}
}

export function prepareHybridDocumentLengths(options) {
  return prepareDenseDocumentLengths({ ...options, Bytes: HybridBytes });
}
