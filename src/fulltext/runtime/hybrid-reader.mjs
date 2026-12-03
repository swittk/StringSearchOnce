import { CompactTextReader, BlockCursor } from './paged-compact.mjs';
import { HybridBytes, HybridMetadata } from './hybrid-storage.mjs';
import { decodeHead, decodeSingleton, decodePositions } from './hybrid-codec.mjs';
import { prepareDenseDocumentLengths } from './dense-document-lengths.mjs';
function add(stats, name, value = 1) { stats[name] = (stats[name] ?? 0) + value; }

class HybridCursor extends BlockCursor {
  async load() {
    if (this.block) return;
    if (this.meta.headBytes) {
      const bytes = await this.reader.bytes.range('postings.heads', this.meta.headOffset, this.meta.headBytes, this.stats);
      if (this.signal?.aborted) throw this.signal.reason;
      this.block = decodeHead(bytes, this.meta.first, this.meta.last, this.scratch);
    } else {
      this.block = decodeSingleton(this.meta, this.scratch);
      add(this.stats, 'hybridInlineBlocks');
    }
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
    decodePositions(bytes, this.block, this.scratch);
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
  beginQuery() {}
  createCursor(term, stats, query, signal, constant) {
    return new HybridCursor(this, term, stats, undefined, signal, undefined, constant);
  }
  finishQuery() {}
}

export function prepareHybridDocumentLengths(options) {
  return prepareDenseDocumentLengths({ ...options, Bytes: HybridBytes });
}
