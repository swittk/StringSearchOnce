import { CompactBytes, CompactMetadata } from './compact-storage.mjs';
import { positionPageRecord, POSITION_FILE } from './position-pages.mjs';
import { SynchronousMetadataInflater } from './synchronous-metadata-inflater.mjs';
import { HYBRID_FORMAT, HYBRID_GROUP_ROWS, HYBRID_FRAME_HEADER, HYBRID_RECORD_BYTES,
  decodeHybridGroup } from './hybrid-descriptors.mjs';
import { SCORE_FILE, validateScoreManifest, validateScoreHeader, resolveScoreFrame } from './score-dictionary.mjs';
const assert = (ok, message) => { if (!ok) throw new Error(message); };

/** The shared immutable metadata container/cache retains its ownership rules.
 * Heads stay direct; optional positional pages use the same owned decode path. */
export class HybridBytes extends CompactBytes {
  constructor(store, manifest, cache) {
    super(store, manifest, cache);
    assert(manifest.integerBlock === 128 && manifest.postingRows === 256 &&
      manifest.blockGroupRows === HYBRID_GROUP_ROWS &&
      store.sizes['postings.heads'] === manifest.streams.heads.bytes &&
      store.sizes['postings.positions'] === manifest.streams.positions.bytes,
    'Hybrid stream contract differs');
    this.positionPages = positionPageRecord(manifest);
    this.postingSizes = store.sizes;
    if (this.positionPages) {
      this.files.set(POSITION_FILE, this.positionPages);
      this.postingSizes = { 'postings.heads': store.sizes['postings.heads'],
        'postings.positions': this.positionPages.decodedBytes };
      // Document-group readers create their shared prefixed workspace themselves.
      if (manifest.format === HYBRID_FORMAT)
        this.metadataInflater = new SynchronousMetadataInflater(this.cache, this.scope);
    }
    validateScoreManifest(manifest.scores, manifest.blocks, store.sizes);
    this.dictionaryTransport = { headersValidated: 0, pageRequests: 0, rowsResolved: 0,
      idFrames: 0, idBackingBytes: 0, maximumIdBackingBytes: 0, activeFrames: 0, peakActiveFrames: 0 };
    this.scoreHeaderValidated = false; this.scoreHeaderPending = undefined;
  }
  get format() { return HYBRID_FORMAT; }
  directFile(file) {
    return file === 'metadata.offsets' || file === 'postings.heads' ||
      (file === POSITION_FILE && !this.positionPages) || file === SCORE_FILE;
  }
  postingFile(file) { return file === 'postings.heads' || file === 'postings.positions'; }
  materializeBlocks(decoded, number) {
    return decodeHybridGroup(decoded, number, this.manifest.blocks, this.postingSizes, this.manifest.scores.entries);
  }
  completeBlocks(view, stats, epoch, cacheEpoch) {
    if (view.ids) {
      const backing = view.ids.buffer.byteLength;
      this.dictionaryTransport.idFrames++; this.dictionaryTransport.idBackingBytes += backing;
      this.dictionaryTransport.maximumIdBackingBytes = Math.max(this.dictionaryTransport.maximumIdBackingBytes, backing);
      if (stats) {
        stats.hybridScoreIdFrames = (stats.hybridScoreIdFrames ?? 0) + 1;
        stats.hybridScoreIdBackingBytes = (stats.hybridScoreIdBackingBytes ?? 0) + backing;
        stats.hybridMaximumScoreIdBackingBytes = Math.max(stats.hybridMaximumScoreIdBackingBytes ?? 0, backing);
      }
    }
    return this.resolveScores(view.frame, view.ids, stats, epoch, cacheEpoch);
  }
  resolveScores(frame, ids, stats, epoch, cacheEpoch) {
    return resolveScoreFrame(this, frame, ids, stats, epoch, cacheEpoch);
  }
  async ensureScoreHeader(stats, epoch, cacheEpoch) {
    if (this.scoreHeaderValidated) return;
    let pending = this.scoreHeaderPending;
    if (!pending) {
      // Publish the owner before any adapter callback can synchronously reenter.
      pending = Promise.resolve().then(async () => {
        const page = await this.page(SCORE_FILE, 0, stats, epoch, cacheEpoch);
        validateScoreHeader(page, this.manifest.scores);
        this.scoreHeaderValidated = true; this.dictionaryTransport.headersValidated++;
        if (stats) stats.hybridScoreHeadersValidated = (stats.hybridScoreHeadersValidated ?? 0) + 1;
      });
      this.scoreHeaderPending = pending;
    }
    try { await pending; }
    finally { if (this.scoreHeaderPending === pending) this.scoreHeaderPending = undefined; }
  }
}

export class HybridMetadata extends CompactMetadata {
  constructor(manifest, bytes) {
    super(manifest, bytes);
    assert(manifest.positions === bytes.manifest.positions, 'Hybrid positional profile differs');
  }
  block(ordinal, stats) { return this.blockInto(ordinal, {}, stats); }
  blockInto(ordinal, output, stats) {
    const group = Math.floor(ordinal / HYBRID_GROUP_ROWS), node = this.bytes.page('blocks.bin', group, stats);
    if (node instanceof Promise) return this.readBlock(node, group, ordinal, output, stats);
    return blockDescriptor(node, group, ordinal, output, stats);
  }
  async readBlock(pending, group, ordinal, output, stats) {
    return blockDescriptor(await pending, group, ordinal, output, stats);
  }
}

function blockDescriptor(node, group, ordinal, output, stats) {
  const count = node.readUInt32LE(4), firstOrdinal = Number(node.readBigUInt64LE(8));
  assert(node.readUInt32LE(0) === 3 && count > 0 && count <= HYBRID_GROUP_ROWS &&
    node.length === HYBRID_FRAME_HEADER + count * HYBRID_RECORD_BYTES &&
    firstOrdinal === group * HYBRID_GROUP_ROWS && ordinal >= firstOrdinal && ordinal < firstOrdinal + count,
  'Materialized hybrid block ordinal differs');
  const at = HYBRID_FRAME_HEADER + (ordinal - firstOrdinal) * HYBRID_RECORD_BYTES;
  if (stats) stats.compactBlockLookups = (stats.compactBlockLookups ?? 0) + 1;
  output.first = node.readUInt32LE(at); output.last = node.readUInt32LE(at + 4);
  output.headOffset = node.readDoubleLE(at + 8); output.headBytes = node.readUInt32LE(at + 16);
  output.positionBytes = node.readUInt32LE(at + 20); output.positionOffset = node.readDoubleLE(at + 24);
  output.maxScore = node.readDoubleLE(at + 32);
  output.title = node.readUInt32LE(at + 40); output.body = node.readUInt32LE(at + 44);
  return output;
}
