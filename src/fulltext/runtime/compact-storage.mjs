import { readBuffer } from './byte-view.mjs';
import { nodeInflate } from './node-inflate.mjs';
import { constants as bufferConstants } from 'node:buffer';
import { PagedBytes, DiskMetadata, PAGE_BYTES, sharedPageCache } from './query-pages.mjs';
import { leafView, blockView, readVarint, multi, consumed, BLOCK_ROWS, HEADER_BYTES } from './descriptor-codec.mjs';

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
 * the qualified container. Optional positional pages share its slot/decode path.
 * Every retained directory/decoded page shares the existing charged PageCache.
 */
export class CompactBytes extends PagedBytes {
  constructor(store, manifest, cache = sharedPageCache) {
    super(store, cache);
    assert(this.acceptsFormat(manifest.format) && manifest.identityEncoding === 'json-string-v1' &&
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
      directoryLoads: 0, directoryReadCalls: 0, directoryReadBytes: 0,
      directoryAllocations: 0, directoryAllocatedBytes: 0, directoryRetainedBytes: 0,
      directoryBudgetDeclines: 0, directoryBusyFallbacks: 0, directoryStaleFallbacks: 0,
    };
    this.directory = new CompactDirectory(this);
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
  acceptsFormat(format) { return format === this.format; }
  directFile(file) { return file === 'postings.bin' || file === 'metadata.offsets'; }
  materializeBlocks(decoded, number) {
    return materializeBlockPage(decoded, number, this.manifest.blocks, this.store.sizes['postings.bin']);
  }
  page(file, number, stats, epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch) {
    if (this.directFile(file)) return super.page(file, number, stats, epoch, cacheEpoch);
    const record = this.files.get(file);
    assert(record && Number.isInteger(number) && number >= 0 && number < record.pageCount,
      'Compact logical page outside its section');
    // A resident lexicon page is already keyed by its numeric ordinal.
    // Compose a shared-cache key only if the private lookup missed.
    if (file === 'lexicon.bin') {
      const node = this.lexiconPages?.get(number);
      if (node) { if (stats) stats.cacheHits++; return node; }
    }
    const key = this.scope + ':compact:' + file + ':' + number;
    const decoded = this.cache.get(key);
    if (decoded) {
      // A completed frame already covers this group. While draining,
      // retire its duplicate columns even when no decoding is necessary.
      if (file === 'blocks.bin' && this.blockColumns && this.residentScores.drainingColumns &&
          epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch)
        this.blockColumns.get(number);
      if (stats) stats.cacheHits++;
      return decoded;
    }
    if (file === 'blocks.bin' && this.blockColumns &&
        epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch) {
      const columns = this.blockColumns.get(number);
      if (columns) {
        if (stats) stats.cacheHits++;
        return this.resolveBlockPage(this.materializeBlocks(columns, number), key, stats, epoch, cacheEpoch);
      }
    }
    return this.readPage(file, number, stats, epoch, cacheEpoch, record, key);
  }
  range(file, position, length, stats) {
    if (file !== 'terms.bin' || !this.metadataInflater || !this.cache.admitRange)
      return super.range(file, position, length, stats);
    const number = Math.floor(position / PAGE_BYTES), at = position % PAGE_BYTES;
    if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(length) ||
        length <= 0 || at + length > PAGE_BYTES)
      return super.range(file, position, length, stats);
    const record = this.files.get(file);
    assert(record && number < record.pageCount, 'Compact logical page outside its section');
    const key = this.scope + ':compact:terms.bin:' + number;
    const page = this.cache.get(key);
    if (page) {
      if (stats) stats.cacheHits++;
      return page.subarray(at, at + length);
    }
    return this.readPage(file, number, stats, this.cacheEpoch, this.cache.epoch, record, key, at, at + length);
  }
  async readPage(file, number, stats, epoch, cacheEpoch, record, key, termStart, termEnd) {
    let decoded;
    const slotAt = (record.firstSlot + number) * 16;
    const needNext = record.fixedPages && number + 1 < record.pageCount;
    let directory = this.directory.read(stats, epoch, cacheEpoch, slotAt + (needNext ? 32 : 16));
    if (directory instanceof Promise) {
      await directory; directory = this.directory.ready(epoch, cacheEpoch);
    }
    const packed = directory !== undefined;
    // While the fixed owner is loading its reservation excludes raw
    // directory pages. Read just the uncacheable slots independently.
    const slotBytes = needNext ? 32 : 16;
    const direct = !packed && this.directory.state === 'loading' &&
      this.directory.current(epoch, cacheEpoch) && Number.isSafeInteger(slotAt) &&
      slotAt >= 0 && slotAt + slotBytes <= this.store.sizes['metadata.offsets'];
    if (direct) {
      directory = readBuffer(await this.store.read('metadata.offsets', slotAt, slotBytes));
      assert(directory.length === slotBytes, 'Incomplete compact directory interval');
      if (stats) { stats.readCalls++; stats.bytes += slotBytes; stats.metadataPages++; }
    } else if (!packed) {
      directory = await super.page('metadata.offsets', Math.floor(slotAt / PAGE_BYTES), stats, epoch, cacheEpoch);
    }
    const within = packed ? slotAt / 8 : direct ? 0 : slotAt % PAGE_BYTES;
    const limit = packed ? this.directory.lengthBytes : directory.length;
    assert(within + (packed ? 2 : 16) <= limit, 'Truncated compact directory slot');
    const offset = packed ? this.directory.offset(directory, within) : Number(directory.readBigUInt64LE(within));
    const word = packed ? directory.readUInt16LE(within) : directory.readUInt32LE(within + 12);
    const length = packed ? (word & 0x1fff) + 1 : directory.readUInt32LE(within + 8);
    const codec = packed ? (word >>> 14) & 1 : word >>> 31;
    const rawLength = packed ? this.directory.rawLength(directory, within, word) : word & 0x7fffffff;
    const payloadFile = record.payloadFile ?? 'metadata.pages', payloadBytes = this.store.sizes[payloadFile];
    assert(Number.isSafeInteger(offset) && offset >= 0 && rawLength > 0 && rawLength <= PAGE_BYTES &&
      length > 0 && offset + length <= payloadBytes &&
      (codec ? length < rawLength : length === rawLength), 'Invalid compact page extent');
    if (record.fixedPages) {
      assert(rawLength === Math.min(PAGE_BYTES, record.decodedBytes - number * PAGE_BYTES) &&
        (number !== 0 || offset === 0) &&
        (number + 1 !== record.pageCount || offset + length === payloadBytes),
      'Position logical page or terminal physical extent differs');
      if (number + 1 < record.pageCount) {
        const nextAt = slotAt + 16, nextWithin = packed ? within + 2 : direct ? 16 : nextAt % PAGE_BYTES;
        const nextDirectory = packed || within + 32 <= directory.length ? directory :
          await super.page('metadata.offsets', Math.floor(nextAt / PAGE_BYTES), stats, epoch, cacheEpoch);
        assert(nextWithin + (packed ? 2 : 16) <= (packed ? limit : nextDirectory.length), 'Truncated position directory slot');
        const nextOffset = packed ? this.directory.offset(nextDirectory, nextWithin) : Number(nextDirectory.readBigUInt64LE(nextWithin));
        assert(Number.isSafeInteger(nextOffset) && offset + length === nextOffset,
          'Position physical pages are not contiguous');
      }
    }
    // Numeric slot fields own no view of the retained directory across I/O.
    directory = undefined;
    // A compressed term entry is usable only after the ordinary
    // directory validation in this scope. On reuse promote it once.
    const wireKey = file === 'terms.bin' && this.metadataInflater && codec && length * 4 <= rawLength * 3 &&
      this.cache.admitRange && epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch
      ? key + ':deflate' : undefined;
    const hit = wireKey && this.cache.get(wireKey);
    const stored = hit || readBuffer(await this.store.read(payloadFile, offset, length));
    assert(stored.length === length, 'Incomplete compact payload read');
    if (hit) {
      this.cache.remove(wireKey);
      if (stats) stats.cacheHits++;
    } else {
      this.transport.payloadReads++; this.transport.storedBytes += stored.length;
      if (stats) {
        stats.readCalls++; stats.bytes += stored.length;
        stats.metadataPages += Number(!record.fixedPages);
      }
      add(stats, 'compactPayloadReads'); add(stats, 'compactStoredBytes', stored.length);
    }
    this.transport.decodedBytes += rawLength;
    if (record.fixedPages) {
      const positions = stats?.positionCounters ?? stats;
      add(positions, 'positionPageReads'); add(positions, 'positionPageStoredBytes', stored.length);
      add(positions, 'positionPageDecodedBytes', rawLength); add(positions, 'positionPageInflates', codec);
    }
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
          const inflated = nodeInflate().inflateRawSync(stored, { info: true, maxOutputLength: rawLength,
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
        const view = this.materializeBlocks(decoded, number);
        // Only structurally verified columns are reusable. The materialized
        // frame has a distinct charge in the ordinary evictable slab cache.
        if (epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch)
          this.blockColumns?.store(number, decoded);
        lease?.release(); lease = undefined;
        return this.resolveBlockPage(view, key, stats, epoch, cacheEpoch);
      }
      const current = epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch;
      if (current && file === 'lexicon.bin' && this.lexiconPages) {
        const page = this.lexiconPages.store(number, decoded);
        if (page) return page;
      }
      if (file === 'terms.bin' && this.metadataInflater && this.cache.admitRange) {
        const fits = current && this.cache.maxBytes - this.cache.reservedBytes >= decoded.length;
        // A miss can keep the immutable compressed page. A single-key
        // lookup then owns only its requested bytes across the await.
        const compressed = fits && wireKey && !hit && !this.cache.entries.has(key) &&
          !this.cache.entries.has(wireKey) && this.cache.admitRange(wireKey, stored);
        if (termStart !== undefined && (compressed || !fits)) {
          const range = decoded.subarray(termStart, termEnd);
          const result = Buffer.allocUnsafeSlow(range.length);
          result.set(range);
          return result;
        }
        if (fits) {
          // Never keep two representations after overlapping misses.
          const owned = Buffer.allocUnsafeSlow(decoded.length);
          owned.set(decoded);
          if (compressed) return owned;
          if (wireKey && !hit) this.cache.remove(wireKey);
          const page = this.cache.admitRange(key, owned) ?? this.cache.set(key, owned) ?? owned;
          return termStart === undefined ? page : page.subarray(termStart, termEnd);
        }
      }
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
  resolveBlockPage(view, key, stats, epoch, cacheEpoch) {
    const frame = this.completeBlocks ? this.completeBlocks(view, stats, epoch, cacheEpoch) : view;
    if (frame instanceof Promise) return this.awaitBlockPage(frame, key, stats, epoch, cacheEpoch);
    return this.retainBlockPage(frame, key, stats, epoch, cacheEpoch);
  }
  async awaitBlockPage(pending, key, stats, epoch, cacheEpoch) {
    return this.retainBlockPage(await pending, key, stats, epoch, cacheEpoch);
  }
  retainBlockPage(decoded, key, stats, epoch, cacheEpoch) {
    const rows = decoded.readUInt32LE(4), backing = decoded.buffer.byteLength;
    this.transport.blockMaterializations++; this.transport.blockMaterializedRows += rows;
    this.transport.blockMaterializedBackingBytes += backing;
    this.transport.maxBlockMaterializedBackingBytes = Math.max(this.transport.maxBlockMaterializedBackingBytes, backing);
    add(stats, 'compactBlockMaterializations'); add(stats, 'compactBlockRowsMaterialized', rows);
    add(stats, 'compactBlockRowsScanned', rows); add(stats, 'compactBlockMaterializedBackingBytes', backing);
    peak(stats, 'compactMaxBlockMaterializedBackingBytes', backing);
    // Both block materializers produce an independently owned, exact frame.
    if (epoch !== this.cacheEpoch || cacheEpoch !== this.cache.epoch) return decoded;
    return this.cache.set(key, decoded) ?? decoded;
  }
}

const DIRECTORY_BOOKKEEPING_BYTES = 512;
// One anchor per group. Each stored length minus one uses 13 bits,
// leaving a restart, codec and the top bit of the decoded length minus
// one. The other 12 bits stay in a second plane, two per three bytes.
// The final unpaired entry owns both bytes including its unused nibble.
// An interior restart begins another payload at zero. Arbitrary
// noncontiguous layouts remain readable using ordinary directory pages.
const DIRECTORY_GROUP = 16;
// All nonterminal reads are whole groups. No wire view or slot state
// is needed across the next asynchronous directory request.
function packDirectoryRange(page, position, values, lengthBytes, offsetBase) {
  assert(position % (16 * DIRECTORY_GROUP) === 0, 'Unaligned compact directory range');
  let expected = 0;
  for (let at = 0; at < page.length; at += 16) {
    const stored = page.readUInt32LE(at + 8), word = page.readUInt32LE(at + 12);
    const raw = word & 0x7fffffff, target = (position + at) / 8;
    assert(page.readUInt32LE(at + 4) === 0 && stored > 0 && stored <= PAGE_BYTES &&
      raw > 0 && raw <= PAGE_BYTES, 'Invalid packed compact directory slot');
    const offset = page.readUInt32LE(at);
    if (target % (2 * DIRECTORY_GROUP) === 0)
      values.writeUInt32LE(offset, offsetBase + 2 * target / DIRECTORY_GROUP);
    else if (offset !== expected && offset !== 0) {
      return false;
    }
    const decoded = raw - 1, side = lengthBytes + Math.floor(target * 3 / 4);
    values.writeUInt16LE((stored - 1) | ((decoded & 0x1000) << 1) |
      ((word >>> 31) << 14) | (offset === 0 ? 0x8000 : 0), target);
    const low = decoded & 0xfff;
    if (target & 2) values.writeUInt16LE(values[side] | (low << 4), side);
    else values.writeUInt16LE(low, side);
    expected = offset + stored;
  }
  return true;
}
class CompactDirectory {
  constructor(bytes) {
    this.bytes = bytes; this.state = 'absent'; this.values = undefined;
    this.token = undefined; this.eligible = undefined;
    this.packedThrough = 0; this.partial = undefined;
    this.lengthBytes = bytes.store.sizes['metadata.offsets'] / 8;
    this.offsetBase = this.lengthBytes + Math.ceil(this.lengthBytes * 3 / 4);
  }
  rawLength(values, within, word) {
    const pair = values.readUInt16LE(this.lengthBytes + Math.floor(within * 3 / 4));
    return 1 + ((word & 0x2000) >>> 1) + ((pair >>> ((within & 2) * 2)) & 0xfff);
  }
  offset(values, within) {
    const group = Math.floor(within / (2 * DIRECTORY_GROUP));
    let offset = values.readUInt32LE(this.offsetBase + 4 * group);
    for (let at = group * 2 * DIRECTORY_GROUP; at < within; at += 2) {
      if (values[at + 3] & 128) offset = 0;
      else offset += (values.readUInt16LE(at) & 0x1fff) + 1;
    }
    return offset;
  }
  current(epoch, cacheEpoch) { return epoch === this.bytes.cacheEpoch && cacheEpoch === this.bytes.cache.epoch; }
  ready(epoch, cacheEpoch) {
    return this.state === 'ready' && this.current(epoch, cacheEpoch) ? this.values : undefined;
  }
  retire() {
    if (this.state === 'loading') {
      this.partial = undefined; this.packedThrough = 0;
      this.state = 'retired-loading';
    }
    else if (this.state === 'ready') {
      this.values = undefined; this.state = 'absent';
      this.bytes.cache.releaseReservation(this.token); this.token = undefined;
      this.bytes.transport.directoryRetainedBytes = 0;
    }
  }
  read(stats, epoch, cacheEpoch, end) {
    if (!this.current(epoch, cacheEpoch)) {
      this.bytes.transport.directoryStaleFallbacks++; return undefined;
    }
    if (this.state === 'ready') { if (stats) stats.cacheHits++; return this.values; }
    // Each completed span is immutable. An offset depends only on its
    // preceding slots, plus one checked successor for a position extent.
    // The caller consumes these fields synchronously before its next read.
    if (this.state === 'loading' && end > 0 && end <= this.packedThrough) {
      if (stats) stats.cacheHits++;
      return this.partial;
    }
    // Do not join an adapter read: a reentrant or concurrent query can progress
    // independently through ordinary immutable directory pages.
    if (this.state !== 'absent') { this.bytes.transport.directoryBusyFallbacks++; return undefined; }
    const wireBytes = this.bytes.store.sizes['metadata.offsets'];
    const size = this.offsetBase + Math.ceil(wireBytes / (16 * DIRECTORY_GROUP)) * 4;
    if (this.eligible === undefined) {
      this.eligible = size <= bufferConstants.MAX_LENGTH;
      for (const record of this.bytes.files.values())
        if (this.bytes.store.sizes[record.payloadFile ?? 'metadata.pages'] > 0xffffffff) this.eligible = false;
    }
    if (!this.eligible || wireBytes === 0) return undefined;
    assert(wireBytes % 16 === 0, 'Truncated compact directory');
    const charge = size + DIRECTORY_BOOKKEEPING_BYTES;
    const available = this.bytes.cache.maxBytes - this.bytes.cache.reservedBytes;
    const inflater = this.bytes.metadataInflater;
    let priority = inflater && !inflater.current?.token ? inflater.workspaceChargeBytes : 0;
    if (priority > available) priority = 0;
    const scores = this.bytes.directoryScoreReservationBytes ?? 0;
    if (scores <= available - priority) priority += scores;
    // Directory admission must not displace a workspace or score owner which
    // fits the existing budget. Those owners can be acquired after this lookup.
    if (charge > available - priority) { this.bytes.transport.directoryBudgetDeclines++; return undefined; }
    const token = this.bytes.cache.reserve(this.bytes.scope, charge, this, this.bytes.scope + ':metadata.offsets:');
    if (!token) { this.bytes.transport.directoryBudgetDeclines++; return undefined; }
    this.token = token; this.state = 'loading'; this.bytes.transport.directoryRetainedBytes = charge;
    return this.load(wireBytes, size, stats, epoch, cacheEpoch, token);
  }
  async load(wireBytes, size, stats, epoch, cacheEpoch, token) {
    let values;
    try {
      values = Buffer.allocUnsafeSlow(size);
      this.bytes.transport.directoryAllocations++; this.bytes.transport.directoryAllocatedBytes += size;
      // The admitted directory is consumed in order. Keep a single bounded
      // range outstanding and observe retirement after each adapter call.
      const span = 4 * PAGE_BYTES;
      // After one verified span on large directories, divide the
      // remainder into the fewest reads under the existing cap. Round
      // upward to whole pages except at the end of the file.
      const baseline = this.bytes.transport.directoryBusyFallbacks;
      const limit = 32 * PAGE_BYTES;
      for (let position = 0; position < wireBytes;) {
        let range = limit;
        if (this.bytes.transport.directoryBusyFallbacks === baseline) {
          if (wireBytes > 2 * limit && position >= span) {
            const remaining = wireBytes - position;
            const requests = Math.ceil(remaining / limit);
            range = PAGE_BYTES * Math.ceil(remaining / (requests * PAGE_BYTES));
          } else range = Math.max(span, Math.min(position, limit));
        }
        const length = Math.min(range, wireBytes - position);
        const page = readBuffer(await this.bytes.store.read('metadata.offsets', position, length));
        assert(page.length === length, 'Incomplete compact directory read');
        this.bytes.transport.directoryReadCalls++; this.bytes.transport.directoryReadBytes += length;
        if (stats) { stats.readCalls++; stats.bytes += length; stats.metadataPages++; }
        if (this.state !== 'loading' || !this.current(epoch, cacheEpoch)) return;
        if (!packDirectoryRange(page, position, values, this.lengthBytes, this.offsetBase)) {
          this.eligible = false;
          return;
        }
        position += length;
        this.partial = values; this.packedThrough = position;
      }
      this.values = values; values = undefined; this.state = 'ready';
      this.bytes.transport.directoryLoads++;
    } finally {
      values = this.partial = undefined; this.packedThrough = 0;
      if (this.state !== 'ready') {
        this.state = 'absent'; this.token = undefined;
        this.bytes.cache.releaseReservation(token); this.bytes.transport.directoryRetainedBytes = 0;
      }
    }
    // The completion carries no retained buffer. A clear before the initiating
    // query resumes therefore cannot expose a retired owner's backing.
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
  // A memoized comparison can return a nonzero ordering difference.
  // Equality always returns the exact query string. Reuse a difference
  // only inside this lookup and only for the identical byte range.
  termKey(offset, length, stats, term) {
    if (this.bytes.termKeys) return this.bytes.termKeys.key(offset, length, stats, term);
    return this.readTermKey(offset, length, stats);
  }
  async readTermKey(offset, length, stats) {
    return (await this.bytes.range('terms.bin', offset, length, stats)).toString();
  }
  async *terms(stats, check) {
    let emitted = 0;
    // Native construction writes every leaf before its branch levels.
    for (let page = 0; emitted < this.manifest.vocabulary; page++) {
      check();
      const node = await this.bytes.page('lexicon.bin', page, stats), view = leafView(node);
      let keyAt = view.keyAt, blockAt = view.blockAt, scoreAt = view.scoreAt;
      for (let row = 0; row < view.count; row++) {
        const length = readVarint(node, view.keys), df = readVarint(node, view.dfs);
        const multiple = multi(node, row), extra = multiple ? readVarint(node, view.extras) : 0;
        assert(!multiple || extra > 0, 'Invalid compact multi-block count');
        const term = await this.readTermKey(keyAt, length, stats);
        const blocks = extra + 1;
        if (multiple) assert(scoreAt + 8 <= view.scoreEnd, 'Truncated compact term score');
        yield { term, df, blocks, firstBlock: blockAt,
          maxScore: multiple ? node.readDoubleLE(scoreAt) : undefined };
        emitted++; keyAt += length; blockAt += blocks; if (multiple) scoreAt += 8;
      }
    }
  }
  async term(term, stats) {
    let pageNumber = this.manifest.rootPage;
    if (pageNumber === null) return undefined;
    // A child can repeat the parent's high key. Both range coordinates
    // must belong to the exact bytes compared on the preceding page.
    let highAt = -1, highLength = -1, highKey;
    for (;;) {
      const node = await this.bytes.page('lexicon.bin', pageNumber, stats);
      if (node.readUInt32LE(0) === 1) {
        const count = node.readUInt32LE(4);
        assert(node.length === PAGE_BYTES && count > 0 && count <= 511, 'Invalid original branch page');
        let low = 0, high = count, lastPage = -1, edge = -1;
        while (low < high) {
          let middle = Math.floor((low + high) / 2);
          // Within a short interval, test the unexamined separator on
          // the previous key page before fetching a different page.
          // The comparison is still a lower bound on complete strings.
          if (edge >= low && edge < high && edge !== middle && high - low <= 15 &&
              Math.floor(node.readDoubleLE(16 + middle * 16) / PAGE_BYTES) !== lastPage) {
            const next = 16 + edge * 16, pos = node.readDoubleLE(next);
            if (Math.floor(pos / PAGE_BYTES) === lastPage &&
                pos + node.readUInt32LE(next + 8) <= (lastPage + 1) * PAGE_BYTES) {
              const step = edge < middle ? 1 : -1;
              let probe = edge;
              for (let i = 0; i < 2 && probe + step !== middle; i++) {
                const row = 16 + (probe + step) * 16, start = node.readDoubleLE(row);
                if (Math.floor(start / PAGE_BYTES) !== lastPage ||
                    start + node.readUInt32LE(row + 8) > (lastPage + 1) * PAGE_BYTES) break;
                probe += step;
              }
              middle = probe;
            }
          }
          const at = 16 + middle * 16;
          const offset = node.readDoubleLE(at), length = node.readUInt32LE(at + 8);
          const value = offset === highAt && length === highLength ? highKey : this.termKey(offset, length, stats, term);
          const key = value instanceof Promise ? await value : value;
          lastPage = Math.floor(offset / PAGE_BYTES);
          if (typeof key === 'number' ? key < 0 : key < term) { low = middle + 1; edge = low; }
          else { high = middle; edge = high - 1; highAt = offset; highLength = length; highKey = key; }
        }
        if (low === count) return undefined;
        pageNumber = node.readUInt32LE(16 + low * 16 + 12);
        continue;
      }
      const view = leafView(node);
      // This cursor belongs to the lookup. Each probe still scans the
      // same prefix from the column start, including after a suspension.
      const keys = view.keys, start = keys.at;
      // Every in-range lower bound was compared when high moved there.
      // Keep that immutable key only until this lookup finishes.
      let low = 0, high = view.count, upperKey;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        keys.at = start;
        let keyAt = view.keyAt, keyLength;
        for (let row = 0; row <= middle; row++) {
          keyLength = readVarint(node, keys);
          if (row < middle) keyAt += keyLength;
        }
        add(stats, 'compactLeafKeyRowsScanned', middle + 1);
        const value = keyAt === highAt && keyLength === highLength ? highKey : this.termKey(keyAt, keyLength, stats, term);
        const key = value instanceof Promise ? await value : value;
        if (typeof key === 'number' ? key < 0 : key < term) low = middle + 1;
        else { high = middle; upperKey = key; }
      }
      if (low === view.count) return undefined;
      keys.at = start;
      let blockAt = view.blockAt, scoreAt = view.scoreAt;
      const dfs = view.dfs;
      for (let row = 0; row <= low; row++) {
        // A zero bitmap byte means eight consecutive one-block terms.
        // Read only complete column words strictly before the selected row.
        if (!(row & 7) && row + 8 <= low && !node[HEADER_BYTES + (row >>> 3)] &&
            keys.at + 8 <= keys.end && dfs.at + 8 <= dfs.end &&
            !((node.readUInt32LE(keys.at) | node.readUInt32LE(keys.at + 4) |
               node.readUInt32LE(dfs.at) | node.readUInt32LE(dfs.at + 4)) & 0x80808080)) {
          keys.at += 8; dfs.at += 8; blockAt += 8; row += 7;
          continue;
        }
        readVarint(node, keys);
        const df = readVarint(node, dfs);
        const multiple = multi(node, row), extra = multiple ? readVarint(node, view.extras) : 0;
        const blocks = extra + 1;
        assert(!multiple || extra > 0, 'Invalid compact multi-block count');
        if (row === low) {
          add(stats, 'compactLeafFieldRowsScanned', row + 1);
          if (upperKey !== term) return undefined;
          if (multiple) assert(scoreAt + 8 <= view.scoreEnd, 'Truncated compact term score');
          return { term, df, firstBlock: blockAt, blocks,
            maxScore: multiple ? node.readDoubleLE(scoreAt) : undefined };
        }
        blockAt += blocks; if (multiple) scoreAt += 8;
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
