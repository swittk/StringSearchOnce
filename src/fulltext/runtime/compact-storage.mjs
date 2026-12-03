import { inflateRawSync } from 'node:zlib';
import { PagedBytes, DiskMetadata, PAGE_BYTES, sharedPageCache } from './paged-storage.mjs';
import { leafView, blockView, readVarint, multi, consumed, BLOCK_ROWS } from './descriptor-codec.mjs';

const FORMAT = 'private-compact-fts-descriptors-1';
const BLOCK_HEADER_BYTES = 16, BLOCK_RECORD_BYTES = 32;
// Cache representation only: the exact six exposed fields, with literal score
// bytes. No materialized bytes are written to the on-disk compact container.
function materializeBlockPage(bytes, group, blocks, postingBytes) {
  const view = blockView(bytes), firstOrdinal = group * BLOCK_ROWS;
  assert(view.firstOrdinal === firstOrdinal && view.count === Math.min(BLOCK_ROWS, blocks - firstOrdinal),
    'Compact block ordinal/count differs');
  const result = Buffer.allocUnsafeSlow(BLOCK_HEADER_BYTES + view.count * BLOCK_RECORD_BYTES);
  bytes.copy(result, 0, 0, BLOCK_HEADER_BYTES);
  let offset = view.postingAt;
  for (let row = 0; row < view.count; row++) {
    const at = BLOCK_HEADER_BYTES + row * BLOCK_RECORD_BYTES;
    const first = readVarint(bytes, view.first), last = readVarint(bytes, view.last);
    const length = readVarint(bytes, view.lengths), rawBytes = readVarint(bytes, view.rawLengths);
    result.writeUInt32LE(first, at); result.writeUInt32LE(last, at + 4);
    result.writeDoubleLE(offset, at + 8); result.writeUInt32LE(length, at + 16);
    result.writeUInt32LE(rawBytes, at + 20);
    bytes.copy(result, at + 24, view.scoreAt + row * 8, view.scoreAt + (row + 1) * 8);
    offset += length;
  }
  consumed(view.first, view.last, view.lengths, view.rawLengths);
  assert(Number.isSafeInteger(offset) && offset <= postingBytes, 'Materialized posting extent differs');
  return result;
}
const assert = (ok, message) => { if (!ok) throw new Error(message); };
function add(stats, key, value = 1) { if (stats) stats[key] = (stats[key] ?? 0) + value; }
function peak(stats, key, value) { if (stats) stats[key] = Math.max(stats[key] ?? 0, value); }

/**
 * Private current-contract probe: all five canonical metadata sections use
 * the qualified container; only postings remain a direct immutable file.
 * Every retained directory/decoded page shares the existing charged PageCache.
 */
export class CompactBytes extends PagedBytes {
  constructor(store, manifest, cache = sharedPageCache) {
    super(store, cache);
    assert(manifest.format === this.format && manifest.identityEncoding === 'json-string-v1' &&
      manifest.pages.maximumDecodedBytes === PAGE_BYTES &&
      manifest.pages.directorySlotBytes === 16, 'Unexpected compact container contract');
    assert(store.sizes['metadata.pages'] === manifest.payload.bytes &&
      store.sizes['metadata.offsets'] === manifest.directory.bytes, 'Compact container size differs');
    this.manifest = manifest;
    this.files = new Map(manifest.metadata.map(file => [file.name, file]));
    assert(this.files.size === 5, 'Unexpected compact metadata set');
    this.transport = {
      payloadReads: 0, storedBytes: 0, decodedBytes: 0, inflates: 0,
      inflateChunkBackingBytes: 0, maxInflateChunkBackingBytes: 0,
      uncachedExactCopies: 0, uncachedExactCopyBytes: 0,
      blockMaterializations: 0, blockMaterializedRows: 0,
      blockMaterializedBackingBytes: 0, maxBlockMaterializedBackingBytes: 0,
    };
  }
  documentPage(number, stats) { return this.page('documents.bin', number, stats); }
  assertDocumentRows(page, rows) {
    assert(page.length === rows * 16, 'Dense length source extent differs');
  }
  documentPageBackingBytes(page) { return page.buffer.byteLength; }
  documentLength(page, byteAt) { return page.readUInt32LE(byteAt); }
  documentIdentityBytes(page, byteAt, stats) {
    return this.range('identities.bin', page.readDoubleLE(byteAt + 8), page.readUInt32LE(byteAt + 4), stats);
  }
  get format() { return FORMAT; }
  directFile(file) { return file === 'postings.bin' || file === 'metadata.offsets'; }
  materializeBlocks(decoded, number) {
    return materializeBlockPage(decoded, number, this.manifest.blocks, this.store.sizes['postings.bin']);
  }
  async page(file, number, stats, epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch) {
    if (this.directFile(file)) return super.page(file, number, stats, epoch, cacheEpoch);
    const record = this.files.get(file);
    assert(record && Number.isInteger(number) && number >= 0 && number < record.pageCount,
      'Compact logical page outside its section');
    const key = this.scope + ':compact:' + file + ':' + number;
    let decoded = this.cache.get(key);
    if (decoded) { if (stats) stats.cacheHits++; return decoded; }
    const slotAt = (record.firstSlot + number) * 16;
    const directory = await super.page('metadata.offsets', Math.floor(slotAt / PAGE_BYTES), stats, epoch, cacheEpoch);
    const within = slotAt % PAGE_BYTES;
    assert(within + 16 <= directory.length, 'Truncated compact directory slot');
    const offset = Number(directory.readBigUInt64LE(within));
    const length = directory.readUInt32LE(within + 8), word = directory.readUInt32LE(within + 12);
    const codec = word >>> 31, rawLength = word & 0x7fffffff;
    assert(Number.isSafeInteger(offset) && offset >= 0 && rawLength > 0 && rawLength <= PAGE_BYTES &&
      length > 0 && offset + length <= this.manifest.payload.bytes &&
      (codec ? length < rawLength : length === rawLength), 'Invalid compact page extent');
    const stored = await this.store.read('metadata.pages', offset, length);
    assert(stored.length === length, 'Incomplete compact payload read');
    this.transport.payloadReads++; this.transport.storedBytes += stored.length;
    this.transport.decodedBytes += rawLength;
    if (stats) { stats.readCalls++; stats.bytes += stored.length; stats.metadataPages++; }
    add(stats, 'compactPayloadReads'); add(stats, 'compactStoredBytes', stored.length);
    add(stats, 'compactDecodedBytes', rawLength);
    if (file === 'blocks.bin') add(stats, 'compactBlockPages');
    if (file === 'documents.bin') add(stats, 'compactDocumentPages');
    if (file === 'identities.bin') add(stats, 'compactIdentityPages');
    let lease;
    try {
      decoded = stored;
      if (codec) {
        if (this.metadataInflater) {
          lease = this.metadataInflater.acquire(epoch, this.cacheEpoch, cacheEpoch);
          decoded = lease.decode(stored, rawLength, stats);
        } else {
          const inflated = inflateRawSync(stored, { info: true, maxOutputLength: rawLength,
            chunkSize: Math.max(64, rawLength + 1) });
          assert(inflated.buffer.length === rawLength && inflated.engine.bytesWritten === length,
            'Incomplete, oversized or trailing compact compressed page');
          decoded = inflated.buffer;
        }
        const backing = decoded.buffer.byteLength;
        this.transport.inflates++; this.transport.inflateChunkBackingBytes += backing;
        this.transport.maxInflateChunkBackingBytes = Math.max(this.transport.maxInflateChunkBackingBytes, backing);
        add(stats, 'compactInflates'); add(stats, 'compactInflateChunkBackingBytes', backing);
        peak(stats, 'compactMaxInflateChunkBackingBytes', backing);
      }
      if (file === 'blocks.bin') {
        decoded = this.materializeBlocks(decoded, number);
        // The descriptor frame and score IDs own their backing before this await.
        lease?.release(); lease = undefined;
        if (this.completeBlocks) decoded = await this.completeBlocks(decoded, stats, epoch, cacheEpoch);
        const rows = decoded.readUInt32LE(4), backing = decoded.buffer.byteLength;
        this.transport.blockMaterializations++; this.transport.blockMaterializedRows += rows;
        this.transport.blockMaterializedBackingBytes += backing;
        this.transport.maxBlockMaterializedBackingBytes = Math.max(this.transport.maxBlockMaterializedBackingBytes, backing);
        add(stats, 'compactBlockMaterializations'); add(stats, 'compactBlockRowsMaterialized', rows);
        add(stats, 'compactBlockRowsScanned', rows); add(stats, 'compactBlockMaterializedBackingBytes', backing);
        peak(stats, 'compactMaxBlockMaterializedBackingBytes', backing);
      }
      // Blocks replace their compact decoded entry with one fixed-stride frame;
      // both representations are never retained together in this cache.
      const current = epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch;
      const retained = current ? this.cache.set(key, decoded) ?? decoded : decoded;
      // The standard PageCache copies into append-only slabs and charges the full
      // slab backing plus key/entry overhead. If it declines retention, remove
      // inflation chunk slack from the caller-owned view rather than retain it.
      // Reusable exact-size scratch also needs an owned copy on decline or staleness.
      if (retained === decoded && (lease || decoded.byteOffset !== 0 || decoded.buffer.byteLength !== decoded.byteLength)) {
        const exact = Buffer.allocUnsafeSlow(decoded.length); exact.set(decoded);
        this.transport.uncachedExactCopies++; this.transport.uncachedExactCopyBytes += exact.length;
        add(stats, 'compactUncachedExactCopies'); add(stats, 'compactUncachedExactCopyBytes', exact.length);
        return exact;
      }
      return retained;
    } finally { lease?.release(); }
  }
}

export class CompactMetadata extends DiskMetadata {
  constructor(sourceManifest, bytes) {
    super(sourceManifest, bytes);
    assert(sourceManifest.identityEncoding === 'json-string-v1', 'Canonical JSON-ID manifest required');
    assert(sourceManifest.vocabulary === bytes.manifest.vocabulary && sourceManifest.blocks === bytes.manifest.blocks &&
      sourceManifest.rootPage === bytes.manifest.rootPage && sourceManifest.lexiconPages === bytes.manifest.lexiconPages,
    'Compact/source topology differs');
  }
  async term(term, stats) {
    let pageNumber = this.manifest.rootPage;
    if (pageNumber === null) return undefined;
    for (;;) {
      const node = await this.bytes.page('lexicon.bin', pageNumber, stats);
      if (node.readUInt32LE(0) === 1) {
        const count = node.readUInt32LE(4);
        assert(node.length === PAGE_BYTES && count > 0 && count <= 511, 'Invalid original branch page');
        let low = 0, high = count;
        while (low < high) {
          const middle = Math.floor((low + high) / 2), at = 16 + middle * 16;
          const key = (await this.bytes.range('terms.bin', node.readDoubleLE(at), node.readUInt32LE(at + 8), stats)).toString();
          if (key < term) low = middle + 1; else high = middle;
        }
        if (low === count) return undefined;
        pageNumber = node.readUInt32LE(16 + low * 16 + 12);
        continue;
      }
      const view = leafView(node);
      let low = 0, high = view.count;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        const keys = { at: view.keys.at, end: view.keys.end };
        let keyAt = view.keyAt, keyLength;
        for (let row = 0; row <= middle; row++) {
          keyLength = readVarint(node, keys);
          if (row < middle) keyAt += keyLength;
        }
        add(stats, 'compactLeafKeyRowsScanned', middle + 1);
        const key = (await this.bytes.range('terms.bin', keyAt, keyLength, stats)).toString();
        if (key < term) low = middle + 1; else high = middle;
      }
      if (low === view.count) return undefined;
      let keyAt = view.keyAt, blockAt = view.blockAt, scoreAt = view.scoreAt;
      for (let row = 0; row <= low; row++) {
        const keyLength = readVarint(node, view.keys), df = readVarint(node, view.dfs);
        const multiple = multi(node, row), extra = multiple ? readVarint(node, view.extras) : 0;
        const blocks = extra + 1;
        assert(!multiple || extra > 0, 'Invalid compact multi-block count');
        if (row === low) {
          add(stats, 'compactLeafFieldRowsScanned', row + 1);
          const key = (await this.bytes.range('terms.bin', keyAt, keyLength, stats)).toString();
          if (key !== term) return undefined;
          if (multiple) assert(scoreAt + 8 <= view.scoreEnd, 'Truncated compact term score');
          return { term, df, firstBlock: blockAt, blocks,
            maxScore: multiple ? node.readDoubleLE(scoreAt) : undefined };
        }
        keyAt += keyLength; blockAt += blocks; if (multiple) scoreAt += 8;
      }
    }
  }
  async block(ordinal, stats) {
    const group = Math.floor(ordinal / BLOCK_ROWS);
    const node = await this.bytes.page('blocks.bin', group, stats);
    const count = node.readUInt32LE(4), firstOrdinal = Number(node.readBigUInt64LE(8));
    assert(node.readUInt32LE(0) === 2 && count > 0 && count <= BLOCK_ROWS &&
      node.length === BLOCK_HEADER_BYTES + count * BLOCK_RECORD_BYTES &&
      firstOrdinal === group * BLOCK_ROWS && ordinal >= firstOrdinal && ordinal < firstOrdinal + count,
    'Materialized block ordinal differs');
    const at = BLOCK_HEADER_BYTES + (ordinal - firstOrdinal) * BLOCK_RECORD_BYTES;
    add(stats, 'compactBlockLookups');
    return { first: node.readUInt32LE(at), last: node.readUInt32LE(at + 4),
      offset: node.readDoubleLE(at + 8), bytes: node.readUInt32LE(at + 16),
      rawBytes: node.readUInt32LE(at + 20), maxScore: node.readDoubleLE(at + 24) };
  }
}
