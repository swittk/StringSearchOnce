import { readBuffer } from './byte-view.mjs';
import { PageCache, PagedBytes, PAGE_BYTES } from './query-pages.mjs';
import { SynchronousMetadataInflater } from './synchronous-metadata-inflater.mjs';
import { ResidentHybridBytes } from './resident-score-dictionary.mjs';
import { HybridMetadata } from './hybrid-storage.mjs';
import { DOCUMENT_GROUP_FORMAT, DOCUMENT_GROUP_FILES, DOCUMENT_FRAME_PREFIX_BYTES, validateDocumentManifest, isDocumentGroupFormat,
  validateDocumentHeader, readDocumentSlot, inflateDocumentPage, materializeDocumentGroup,
  groupRows, documentLength, identityStart, identityLength, inlineIdentity, assert, safe } from './document-groups-codec.mjs';

function add(stats, name, value = 1) { if (stats) stats[name] = (stats[name] ?? 0) + value; }
function peak(stats, name, value) { if (stats) stats[name] = Math.max(stats[name] ?? 0, value); }

// Prove that the existing cache insertion copies before any callback, eviction,
// or slab allocation. A failed predicate keeps the ordinary owned-frame path.
function canReuseDocumentPrefix(bytes, lease, key, length, epoch, cacheEpoch) {
  const cache = bytes.cache;
  if (!lease?.active || lease !== bytes.metadataInflater.current || !lease.token || lease.retired ||
      lease.controller.outputPrefixBytes !== DOCUMENT_FRAME_PREFIX_BYTES ||
      epoch !== bytes.cacheEpoch || cacheEpoch !== cache.epoch ||
      cache.set !== PageCache.prototype.set || cache.remove !== PageCache.prototype.remove ||
      cache.entries.has(key)) return false;
  if (cache.reservations) for (const token of cache.reservations)
    if (key.startsWith(token.excludedPrefix)) return false;
  const charge = key.length * 2 + 160, available = cache.maxBytes - cache.reservedBytes;
  const slab = cache.active;
  return length + charge <= available && slab !== undefined &&
    slab.at + length <= slab.bytes.length && slab.bytes.byteLength + charge <= available &&
    cache.retained + charge <= cache.maxBytes;
}

/** All persistent bytes belong to the same existing cache. Only scalar header
 * epochs and cumulative counters live outside it. A cached frame includes its
 * 32-byte prefix in the charged backing; decoded wire output stays <=8192. */
export class DocumentGroupBytes extends ResidentHybridBytes {
  constructor(store, manifest, cache) {
    super(store, manifest, cache);
    this.documents = validateDocumentManifest(manifest, store.sizes);
    this.metadataInflater = new SynchronousMetadataInflater(this.cache, this.scope, DOCUMENT_FRAME_PREFIX_BYTES);
    this.headerEpoch = -1; this.headerCacheEpoch = -1;
    this.documentTransport = {
      headerReads: 0, headerBytes: 0, headersValidated: 0,
      groupRequests: 0, groupFrames: 0, groupRows: 0,
      frameBackingBytes: 0, maximumFrameBackingBytes: 0,
      ownedFrameAllocations: 0, ownedFrameAllocatedBytes: 0, prefixFrameUses: 0, prefixFrameBytes: 0,
      inlineLookups: 0, referencedLookups: 0, overflowPages: 0,
      compatibilityDocumentPages: 0, compatibilityIdentityRanges: 0,
      compatibilityAllocations: 0, compatibilityBackingBytes: 0,
    };
  }
  get format() { return this.manifest?.format ?? DOCUMENT_GROUP_FORMAT; }
  acceptsFormat(format) { return isDocumentGroupFormat(format); }
  directFile(file) { return DOCUMENT_GROUP_FILES.includes(file) || super.directFile(file); }
  clear() {
    super.clear(); this.headerEpoch = -1; this.headerCacheEpoch = -1;
  }
  documentSnapshot() {
    return { ...this.documentTransport, wireLimitBytes: 8192, framePrefixBytes: 32,
      materializedFrameLimitBytes: 8224, retainedSideBufferBytes: 0,
      synchronousMetadata: this.metadataInflater.snapshot() };
  }
  headers(stats, epoch, cacheEpoch) {
    if (this.headerEpoch === epoch && this.headerCacheEpoch === cacheEpoch) return;
    return this.readHeaders(stats, epoch, cacheEpoch);
  }
  async readHeaders(stats, epoch, cacheEpoch) {
    // No pending join: a reentrant adapter can make independent progress.
    for (let kind = 0; kind < DOCUMENT_GROUP_FILES.length; kind++) {
      const bytes = readBuffer(await this.store.read(DOCUMENT_GROUP_FILES[kind], 0, 64));
      validateDocumentHeader(bytes, kind, this.documents);
      this.documentTransport.headerReads++; this.documentTransport.headerBytes += bytes.length;
      add(stats, 'readCalls'); add(stats, 'bytes', bytes.length); add(stats, 'metadataPages');
      add(stats, 'documentHeaderReads'); add(stats, 'documentHeaderBytes', bytes.length);
    }
    this.documentTransport.headersValidated++;
    if (epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch) {
      this.headerEpoch = epoch; this.headerCacheEpoch = cacheEpoch;
    }
  }
  async physicalPage(file, number, stats, epoch, cacheEpoch) {
    const size = this.store.sizes[file], position = number * PAGE_BYTES;
    assert(Number.isSafeInteger(number) && number >= 0 && position < size,
      'Document physical page outside file');
    const bytes = await PagedBytes.prototype.page.call(this, file, number, stats, epoch, cacheEpoch);
    assert(bytes.length === Math.min(PAGE_BYTES, size - position), 'Truncated document directory page');
    return bytes;
  }
  async slot(number, stats, epoch, cacheEpoch) {
    const at = 64 + number * 32;
    const page = await this.physicalPage(DOCUMENT_GROUP_FILES[0], Math.floor(at / PAGE_BYTES),
      stats, epoch, cacheEpoch);
    // Scalar fields are copied before a subsequent directory/payload await.
    return readDocumentSlot(page, at % PAGE_BYTES, this.documents, number);
  }
  observePayload(stored, rawLength, decoded, codec, stats, identity) {
    this.transport.payloadReads++; this.transport.storedBytes += stored.length;
    this.transport.decodedBytes += rawLength;
    add(stats, 'readCalls'); add(stats, 'bytes', stored.length); add(stats, 'metadataPages');
    add(stats, 'compactPayloadReads'); add(stats, 'compactStoredBytes', stored.length);
    add(stats, 'compactDecodedBytes', rawLength);
    add(stats, identity ? 'compactIdentityPages' : 'compactDocumentPages');
    if (codec) {
      const backing = decoded.buffer.byteLength;
      this.transport.inflates++; this.transport.inflateChunkBackingBytes += backing;
      this.transport.maxInflateChunkBackingBytes = Math.max(this.transport.maxInflateChunkBackingBytes, backing);
      add(stats, 'compactInflates'); add(stats, 'compactInflateChunkBackingBytes', backing);
      peak(stats, 'compactMaxInflateChunkBackingBytes', backing);
    }
  }
  async group(number, stats, epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch) {
    groupRows(this.documents, number);
    this.documentTransport.groupRequests++; add(stats, 'documentGroupRequests');
    const key = this.scope + ':document-group:' + number;
    const hit = this.cache.get(key);
    if (hit) { add(stats, 'cacheHits'); return hit; }
    const pending = this.headers(stats, epoch, cacheEpoch); if (pending) await pending;
    const slot = await this.slot(number, stats, epoch, cacheEpoch);
    const next = number + 1 < Math.ceil(this.documents.documents / 512) ?
      (await this.slot(number + 1, stats, epoch, cacheEpoch)).firstIdentity : this.documents.identityBytes;
    const stored = readBuffer(await this.store.read(DOCUMENT_GROUP_FILES[1], slot.offset, slot.stored));
    assert(stored.length === slot.stored, 'Incomplete document group payload read');
    let lease;
    try {
      let decoded;
      if (slot.codec) {
        lease = this.metadataInflater.acquire(epoch, this.cacheEpoch, cacheEpoch);
        decoded = lease.decode(stored, slot.raw, stats);
      } else decoded = inflateDocumentPage(stored, slot.codec, slot.raw);
      this.observePayload(stored, slot.raw, decoded, slot.codec, stats, false);
      const reusePrefix = slot.codec !== 0 && canReuseDocumentPrefix(this, lease, key,
        DOCUMENT_FRAME_PREFIX_BYTES + decoded.length, epoch, cacheEpoch);
      const frame = materializeDocumentGroup(decoded, slot, next, this.documents, reusePrefix);
      lease?.release(); lease = undefined;
      if (reusePrefix) {
        this.documentTransport.prefixFrameUses++; this.documentTransport.prefixFrameBytes += frame.length;
        add(stats, 'documentGroupPrefixFrameUses'); add(stats, 'documentGroupPrefixFrameBytes', frame.length);
      } else {
        this.documentTransport.ownedFrameAllocations++; this.documentTransport.ownedFrameAllocatedBytes += frame.length;
        add(stats, 'documentGroupOwnedFrameAllocations'); add(stats, 'documentGroupOwnedFrameAllocatedBytes', frame.length);
      }
      this.documentTransport.groupFrames++; this.documentTransport.groupRows += slot.count;
      // Observed backing can be the reused output; allocations are counted above.
      this.documentTransport.frameBackingBytes += frame.buffer.byteLength;
      this.documentTransport.maximumFrameBackingBytes =
        Math.max(this.documentTransport.maximumFrameBackingBytes, frame.buffer.byteLength);
      add(stats, 'documentGroupFrames'); add(stats, 'documentGroupRows', slot.count);
      add(stats, 'documentGroupFrameBackingBytes', frame.buffer.byteLength);
      peak(stats, 'documentGroupMaximumFrameBackingBytes', frame.buffer.byteLength);
      // The proven branch returns only the immutable slab copy, never scratch.
      if (reusePrefix) return this.cache.set(key, frame);
      return epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch ?
        this.cache.set(key, frame) ?? frame : frame;
    } finally { lease?.release(); }
  }
  async documentPage(number, stats) {
    const epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch;
    const bytes = await this.group(number, stats, epoch, cacheEpoch);
    // One group view, never one object per document. It preserves the initiating
    // epochs through the later referenced-identity read after scoring awaits.
    return { bytes, epoch, cacheEpoch };
  }
  assertDocumentRows(page, rows) {
    assert(page.bytes.readUInt32LE(4) === rows && page.bytes.length <= 8224,
      'Document group row count differs');
  }
  documentPageBackingBytes(page) { return page.bytes.buffer.byteLength; }
  documentLength(page, byteAt) { return documentLength(page.bytes, byteAt / 16); }
  documentIdentityBytes(page, byteAt, stats) {
    const frame = page.bytes, row = byteAt / 16;
    if (frame.readUInt32LE(24)) {
      this.documentTransport.inlineLookups++; add(stats, 'documentInlineLookups');
      return inlineIdentity(frame, row);
    }
    this.documentTransport.referencedLookups++; add(stats, 'documentReferencedLookups');
    const position = frame.readDoubleLE(16) + (identityStart(frame, row) - frame.readDoubleLE(8));
    return this.overflowRange(position, identityLength(frame, row), stats, page.epoch, page.cacheEpoch);
  }
  async overflowPage(number, stats, epoch, cacheEpoch) {
    const position = number * PAGE_BYTES;
    assert(Number.isSafeInteger(number) && number >= 0 && position < this.documents.overflowBytes,
      'Identity overflow page outside file');
    const key = this.scope + ':identity-overflow:' + number;
    const hit = this.cache.get(key);
    if (hit) { add(stats, 'cacheHits'); return hit; }
    const pending = this.headers(stats, epoch, cacheEpoch); if (pending) await pending;
    const at = 64 + number * 16;
    const directory = await this.physicalPage(DOCUMENT_GROUP_FILES[2], Math.floor(at / PAGE_BYTES),
      stats, epoch, cacheEpoch);
    const within = at % PAGE_BYTES;
    assert(within + 16 <= directory.length, 'Truncated overflow directory slot');
    const offset = safe(Number(directory.readBigUInt64LE(within)), 'Overflow offset exceeds safe integer');
    const length = directory.readUInt32LE(within + 8), word = directory.readUInt32LE(within + 12);
    const codec = word >>> 31, rawLength = word & 0x7fffffff;
    assert(offset >= 64 && length > 0 && offset + length <= this.documents.overflowPayload.bytes &&
      rawLength === Math.min(8192, this.documents.overflowBytes - position) &&
      (codec ? length < rawLength : length === rawLength), 'Invalid identity overflow extent');
    const stored = readBuffer(await this.store.read(DOCUMENT_GROUP_FILES[3], offset, length));
    assert(stored.length === length, 'Incomplete identity overflow payload read');
    let lease;
    try {
      let raw;
      if (codec) {
        lease = this.metadataInflater.acquire(epoch, this.cacheEpoch, cacheEpoch);
        raw = lease.decode(stored, rawLength, stats);
      } else raw = inflateDocumentPage(stored, codec, rawLength);
      this.observePayload(stored, rawLength, raw, codec, stats, true);
      this.documentTransport.overflowPages++; add(stats, 'documentOverflowPages');
      const retained = epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch ?
        this.cache.set(key, raw) : undefined;
      if (retained && retained !== raw) return retained;
      // This also copies an exact 8192-byte raw transport view on cache decline.
      const owned = Buffer.allocUnsafeSlow(raw.length); raw.copy(owned);
      this.transport.uncachedExactCopies++; this.transport.uncachedExactCopyBytes += owned.length;
      add(stats, 'compactUncachedExactCopies'); add(stats, 'compactUncachedExactCopyBytes', owned.length);
      return owned;
    } finally { lease?.release(); }
  }
  async overflowRange(position, length, stats, epoch, cacheEpoch) {
    this.bounds(position, length, this.documents.overflowBytes);
    if (!length) return Buffer.alloc(0);
    const first = Math.floor(position / PAGE_BYTES), within = position % PAGE_BYTES;
    if (within + length <= PAGE_BYTES)
      return (await this.overflowPage(first, stats, epoch, cacheEpoch)).subarray(within, within + length);
    const result = Buffer.allocUnsafeSlow(length);
    await this.copyOverflow(result, 0, position, length, stats, epoch, cacheEpoch);
    return result;
  }
  async copyOverflow(result, into, position, length, stats, epoch, cacheEpoch) {
    let copied = 0;
    while (copied < length) {
      const at = position + copied;
      const page = await this.overflowPage(Math.floor(at / PAGE_BYTES), stats, epoch, cacheEpoch);
      const start = at % PAGE_BYTES, count = Math.min(page.length - start, length - copied);
      assert(count > 0, 'Identity overflow read made no progress');
      page.copy(result, into + copied, start, start + count); copied += count;
    }
  }
  bounds(position, length, size) {
    assert(Number.isSafeInteger(position) && position >= 0 && Number.isSafeInteger(length) &&
      length >= 0 && Number.isSafeInteger(position + length) && position + length <= size,
    'Virtual document range outside file');
  }
  allocation(length, stats) {
    this.documentTransport.compatibilityAllocations++;
    this.documentTransport.compatibilityBackingBytes += length;
    add(stats, 'documentCompatibilityAllocations'); add(stats, 'documentCompatibilityBackingBytes', length);
    return Buffer.allocUnsafeSlow(length);
  }
  async documentCompatibilityPage(number, stats, epoch, cacheEpoch) {
    const frame = await this.group(number, stats, epoch, cacheEpoch), count = frame.readUInt32LE(4);
    this.documentTransport.compatibilityDocumentPages++; add(stats, 'documentCompatibilityPages');
    if (!frame.readUInt32LE(24)) return frame.subarray(32);
    const result = this.allocation(count * 16, stats);
    for (let row = 0; row < count; row++) {
      result.writeUInt32LE(documentLength(frame, row), row * 16);
      result.writeUInt32LE(identityLength(frame, row), row * 16 + 4);
      result.writeDoubleLE(identityStart(frame, row), row * 16 + 8);
    }
    return result;
  }
  async findIdentityGroup(position, stats, epoch, cacheEpoch) {
    let low = 0, high = Math.ceil(this.documents.documents / 512);
    const pending = this.headers(stats, epoch, cacheEpoch); if (pending) await pending;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const slot = await this.slot(middle, stats, epoch, cacheEpoch);
      if (slot.firstIdentity <= position) low = middle + 1; else high = middle;
    }
    assert(low > 0, 'Identity byte has no document group'); return low - 1;
  }
  async identityCompatibilityRange(position, length, stats, epoch, cacheEpoch) {
    this.bounds(position, length, this.documents.identityBytes);
    this.documentTransport.compatibilityIdentityRanges++; add(stats, 'documentCompatibilityIdentityRanges');
    if (!length) return Buffer.alloc(0);
    const result = this.allocation(length, stats);
    let number = await this.findIdentityGroup(position, stats, epoch, cacheEpoch), copied = 0;
    while (copied < length) {
      const frame = await this.group(number, stats, epoch, cacheEpoch);
      const count = frame.readUInt32LE(4), first = frame.readDoubleLE(8);
      const end = identityStart(frame, count - 1) + identityLength(frame, count - 1);
      const offset = position + copied - first, size = Math.min(end - position - copied, length - copied);
      assert(offset >= 0 && size > 0, 'Identity compatibility read made no progress');
      if (frame.readUInt32LE(24)) {
        const ids = 32 + count * frame.readUInt32LE(24) + 2 * (count + 1);
        frame.copy(result, copied, ids + offset, ids + offset + size);
      } else {
        const overflow = frame.readDoubleLE(16) + offset;
        await this.copyOverflow(result, copied, overflow, size, stats, epoch, cacheEpoch);
      }
      copied += size; number++;
    }
    return result;
  }
  page(file, number, stats, epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch) {
    if (file === 'documents.bin') return this.documentCompatibilityPage(number, stats, epoch, cacheEpoch);
    if (file === 'identities.bin') {
      const position = number * PAGE_BYTES;
      assert(Number.isSafeInteger(number) && number >= 0 && position < this.documents.identityBytes,
        'Virtual identity page outside file');
      return this.identityCompatibilityRange(position, Math.min(PAGE_BYTES, this.documents.identityBytes - position),
        stats, epoch, cacheEpoch);
    }
    return super.page(file, number, stats, epoch, cacheEpoch);
  }
  range(file, position, length, stats, epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch) {
    if (file === 'identities.bin')
      return this.identityCompatibilityRange(position, length, stats, epoch, cacheEpoch);
    if (file === 'documents.bin')
      return this.documentCompatibilityRange(position, length, stats, epoch, cacheEpoch);
    return super.range(file, position, length, stats);
  }
  async documentCompatibilityRange(position, length, stats, epoch, cacheEpoch) {
    this.bounds(position, length, this.documents.documents * 16);
    if (!length) return Buffer.alloc(0);
    const first = Math.floor(position / PAGE_BYTES), within = position % PAGE_BYTES;
    if (within + length <= PAGE_BYTES)
      return (await this.documentCompatibilityPage(first, stats, epoch, cacheEpoch)).subarray(within, within + length);
    const result = this.allocation(length, stats); let copied = 0;
    while (copied < length) {
      const at = position + copied;
      const page = await this.documentCompatibilityPage(Math.floor(at / PAGE_BYTES), stats, epoch, cacheEpoch);
      const start = at % PAGE_BYTES, count = Math.min(page.length - start, length - copied);
      assert(count > 0, 'Document compatibility read made no progress');
      page.copy(result, copied, start, start + count); copied += count;
    }
    return result;
  }
}
export class DocumentGroupMetadata extends HybridMetadata {
  constructor(manifest, bytes) {
    super(manifest, bytes);
    assert(manifest.documents === bytes.documents.documents &&
      manifest.files['identities.bin'] === bytes.documents.identityBytes,
    'Document group and original source extents differ');
  }
  async document(ordinal, stats) {
    assert(Number.isSafeInteger(ordinal) && ordinal >= 0 && ordinal < this.bytes.documents.documents,
      'Document ordinal outside generation');
    const page = await this.bytes.documentPage(Math.floor(ordinal / 512), stats), row = ordinal % 512;
    return { length: documentLength(page.bytes, row), idBytes: identityLength(page.bytes, row),
      idOffset: identityStart(page.bytes, row) };
  }
  // Inherited id(record) uses the exact original logical identity-byte range.
}
