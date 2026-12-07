import { inflateRawSync } from 'node:zlib';
import { PagedBytes, PAGE_BYTES } from './paged-storage.mjs';
import { ResidentHybridBytes } from './resident-score-dictionary.mjs';
import { HybridMetadata } from './hybrid-storage.mjs';
import { DocumentGroupTextReader } from './document-groups-reader.mjs';
import { isDocumentGroupFormat } from './document-groups-codec.mjs';
import { SynchronousMetadataInflater } from './synchronous-metadata-inflater.mjs';
import { REMAPPED_DOCUMENT_FILES, REMAPPED_GROUP_ROWS, REMAPPED_HEADER_BYTES,
  IDENTITY_PAGE_HEADER_BYTES, ordinalBits, validateRemappedHeader,
  unpackOrdinal, readIdentityPageHeader, materializeIdentityPage, identityFromFrame } from './compact-original-identities.mjs';

const assert = (ok, message) => { if (!ok) throw new Error('Remapped document storage: ' + message); };
function add(stats, name, amount = 1) { if (stats) stats[name] = (stats[name] ?? 0) + amount; }
const pin = value => value && Number.isSafeInteger(value.bytes) && value.bytes >= REMAPPED_HEADER_BYTES &&
  /^[a-f0-9]{64}$/.test(value.sha256);

function validateProfile(manifest, sizes) {
  const m = manifest.remappedDocuments;
  assert(m?.version === 1 && m.groupRows === REMAPPED_GROUP_ROWS && m.restartRows === 16 &&
    m.headerBytes === REMAPPED_HEADER_BYTES && Number.isInteger(m.documents) && m.documents >= 0 &&
    m.documents <= 0xffffffff && manifest.documents === m.documents &&
    Number.isSafeInteger(m.identityBytes) && m.identityBytes >= m.documents * 2 &&
    m.ordinalBits === ordinalBits(m.documents), 'profile differs');
  const pins = [m.directory, m.payload, m.permutation];
  for (let i = 0; i < pins.length; i++)
    assert(pin(pins[i]) && sizes[REMAPPED_DOCUMENT_FILES[i]] === pins[i].bytes, 'file pin differs');
  assert(m.directory.bytes === REMAPPED_HEADER_BYTES + Math.ceil(m.documents / REMAPPED_GROUP_ROWS) * 16 &&
    m.permutation.bytes === REMAPPED_HEADER_BYTES + Math.ceil(m.documents * m.ordinalBits / 8),
    'directory or map extent differs');
  for (const [name, bytes] of [['documents.bin', m.documents * 16], ['identities.bin', m.identityBytes]]) {
    const section = manifest.metadata.find(row => row.name === name);
    assert(section?.virtual === true && section.pageCount === 0 && section.storedBytes === 0 &&
      section.decodedBytes === bytes, 'virtual section differs');
  }
  return m;
}

/** Only identity addressing changes. Existing postings, score bounds, cache,
 * query traversal and source callbacks remain the same reusable runtime. */
export class RemappedDocumentBytes extends ResidentHybridBytes {
  constructor(store, manifest, cache) {
    super(store, manifest, cache);
    this.documents = validateProfile(manifest, store.sizes);
    this.metadataInflater = new SynchronousMetadataInflater(this.cache, this.scope);
    this.headerEpoch = this.headerCacheEpoch = -1;
    this.documentTransport = { headerReads: 0, headerBytes: 0, mapReads: 0, mapBytes: 0,
      identityPageReads: 0, identityStoredBytes: 0, identityDecodedBytes: 0,
      identityFrameAllocations: 0, identityFrameBytes: 0, identityLookups: 0,
      identityOutputBytes: 0, maximumIdentityFrameBytes: 0 };
  }
  acceptsFormat(format) { return isDocumentGroupFormat(format); }
  bindLengths(owner) {
    assert(owner && typeof owner.readPage === 'function' && typeof owner.readFullLength === 'function',
      'exact paged length owner is required');
    this.documentLengths = owner;
  }
  clear() {
    super.clear(); this.documentLengths?.clear(); this.headerEpoch = this.headerCacheEpoch = -1;
  }
  current(epoch, cacheEpoch) { return epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch; }
  documentSnapshot() {
    return { ...this.documentTransport, retainedSideBufferBytes: 0,
      synchronousMetadata: this.metadataInflater.snapshot() };
  }
  async headers(stats, epoch, cacheEpoch) {
    if (this.headerEpoch === epoch && this.headerCacheEpoch === cacheEpoch) return;
    for (let kind = 0; kind < REMAPPED_DOCUMENT_FILES.length; kind++) {
      const bytes = await this.store.read(REMAPPED_DOCUMENT_FILES[kind], 0, REMAPPED_HEADER_BYTES);
      validateRemappedHeader(bytes, kind, this.documents);
      this.documentTransport.headerReads++; this.documentTransport.headerBytes += bytes.length;
      add(stats, 'readCalls'); add(stats, 'bytes', bytes.length); add(stats, 'metadataPages');
      add(stats, 'remappedHeaderReads'); add(stats, 'remappedHeaderBytes', bytes.length);
    }
    if (this.current(epoch, cacheEpoch)) { this.headerEpoch = epoch; this.headerCacheEpoch = cacheEpoch; }
  }
  rows(number) {
    assert(Number.isInteger(number) && number >= 0 &&
      number < Math.ceil(this.documents.documents / REMAPPED_GROUP_ROWS), 'document group outside generation');
    return Math.min(REMAPPED_GROUP_ROWS, this.documents.documents - number * REMAPPED_GROUP_ROWS);
  }
  documentPage(number, stats) {
    const count = this.rows(number), firstOrdinal = number * REMAPPED_GROUP_ROWS;
    const epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch;
    const value = this.documentLengths.readPage(number, stats);
    const page = value => {
      assert(value.firstOrdinal === firstOrdinal, 'length page ordinal differs');
      return { firstOrdinal, count, lengths: value.lengths, epoch, cacheEpoch };
    };
    return value instanceof Promise ? value.then(page) : page(value);
  }
  assertDocumentRows(page, rows) { assert(page.count === rows, 'document page count differs'); }
  documentPageBackingBytes(page) {
    return page.lengths?.buffer?.byteLength ?? 0;
  }
  documentLength(page, byteAt) {
    return this.documentLengths.readFullLength(page.lengths, page.firstOrdinal + byteAt / 16);
  }
  documentIdentityBytes(page, byteAt, stats) {
    return this.identityBytes(page.firstOrdinal + byteAt / 16, stats, page.epoch, page.cacheEpoch);
  }
  mapPage(number, stats, epoch, cacheEpoch) {
    const key = this.scope + ':document-permutation:' + number, cached = this.cache.get(key);
    if (cached) { add(stats, 'cacheHits'); return cached; }
    return this.readMapPage(number, key, stats, epoch, cacheEpoch);
  }
  async readMapPage(number, key, stats, epoch, cacheEpoch) {
    const rows = this.rows(number), bits = this.documents.ordinalBits;
    await this.headers(stats, epoch, cacheEpoch);
    const length = Math.ceil(rows * bits / 8), position = REMAPPED_HEADER_BYTES + number * REMAPPED_GROUP_ROWS * bits / 8;
    const returned = length ? await this.store.read(REMAPPED_DOCUMENT_FILES[2], position, length) : Buffer.alloc(0);
    assert(returned.length === length, 'incomplete permutation page');
    if (length && rows * bits % 8)
      assert(returned[length - 1] < 2 ** (rows * bits % 8), 'permutation padding differs');
    this.documentTransport.mapReads++; this.documentTransport.mapBytes += length;
    add(stats, 'readCalls', Number(length > 0)); add(stats, 'bytes', length); add(stats, 'metadataPages');
    add(stats, 'remappedMapReads'); add(stats, 'remappedMapBytes', length);
    const retained = this.current(epoch, cacheEpoch) ? this.cache.set(key, returned) : undefined;
    if (retained && retained !== returned) return retained;
    const owned = Buffer.allocUnsafeSlow(returned.length); returned.copy(owned); return owned;
  }
  identityPage(number, stats, epoch, cacheEpoch) {
    const key = this.scope + ':original-identities:' + number, cached = this.cache.get(key);
    if (cached) { add(stats, 'cacheHits'); return cached; }
    return this.readIdentityPage(number, key, stats, epoch, cacheEpoch);
  }
  async readIdentityPage(number, key, stats, epoch, cacheEpoch) {
    const count = this.rows(number);
    await this.headers(stats, epoch, cacheEpoch);
    const at = REMAPPED_HEADER_BYTES + number * 16;
    const directory = await PagedBytes.prototype.page.call(this, REMAPPED_DOCUMENT_FILES[0],
      Math.floor(at / PAGE_BYTES), stats, epoch, cacheEpoch);
    const within = at % PAGE_BYTES;
    assert(within + 16 <= directory.length, 'truncated identity directory');
    const offset = Number(directory.readBigUInt64LE(within));
    const size = directory.readUInt32LE(within + 8), rawBytes = directory.readUInt32LE(within + 12);
    assert(Number.isSafeInteger(offset) && offset >= REMAPPED_HEADER_BYTES &&
      size > IDENTITY_PAGE_HEADER_BYTES && offset + size <= this.documents.payload.bytes,
      'identity payload extent differs');
    const stored = await this.store.read(REMAPPED_DOCUMENT_FILES[1], offset, size);
    assert(stored.length === size, 'incomplete identity page');
    const header = readIdentityPageHeader(stored, number * REMAPPED_GROUP_ROWS, count, rawBytes);
    let lease, frame;
    try {
      let raw = stored.subarray(IDENTITY_PAGE_HEADER_BYTES);
      if (header.codec) {
        if (rawBytes <= PAGE_BYTES) {
          lease = this.metadataInflater.acquire(epoch, this.cacheEpoch, cacheEpoch);
          raw = lease.decode(raw, rawBytes, stats);
        } else {
          const inflated = inflateRawSync(raw, { info: true, maxOutputLength: rawBytes,
            chunkSize: Math.max(64, rawBytes + 1) });
          assert(inflated.buffer.length === rawBytes && inflated.engine.bytesWritten === raw.length,
            'identity inflate extent differs');
          raw = inflated.buffer;
        }
      }
      frame = materializeIdentityPage(raw, header);
    } finally { lease?.release(); }
    this.documentTransport.identityPageReads++; this.documentTransport.identityStoredBytes += size;
    this.documentTransport.identityDecodedBytes += rawBytes;
    this.documentTransport.identityFrameAllocations++; this.documentTransport.identityFrameBytes += frame.length;
    this.documentTransport.maximumIdentityFrameBytes = Math.max(this.documentTransport.maximumIdentityFrameBytes, frame.length);
    add(stats, 'readCalls'); add(stats, 'bytes', size); add(stats, 'metadataPages');
    add(stats, 'remappedIdentityPageReads'); add(stats, 'remappedIdentityStoredBytes', size);
    add(stats, 'remappedIdentityDecodedBytes', rawBytes); add(stats, 'remappedIdentityFrameBytes', frame.length);
    return this.current(epoch, cacheEpoch) ? this.cache.set(key, frame) ?? frame : frame;
  }
  async identityBytes(ordinal, stats, epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch) {
    assert(Number.isInteger(ordinal) && ordinal >= 0 && ordinal < this.documents.documents, 'ordinal outside generation');
    const mapping = await this.mapPage(Math.floor(ordinal / REMAPPED_GROUP_ROWS), stats, epoch, cacheEpoch);
    const original = unpackOrdinal(mapping, ordinal % REMAPPED_GROUP_ROWS, this.documents.ordinalBits);
    assert(original < this.documents.documents, 'permutation ordinal outside generation');
    const frame = await this.identityPage(Math.floor(original / REMAPPED_GROUP_ROWS), stats, epoch, cacheEpoch);
    const result = identityFromFrame(frame, original % REMAPPED_GROUP_ROWS);
    this.documentTransport.identityLookups++; this.documentTransport.identityOutputBytes += result.length;
    add(stats, 'remappedIdentityLookups'); add(stats, 'remappedIdentityOutputBytes', result.length); return result;
  }
}

export class RemappedDocumentMetadata extends HybridMetadata {
  constructor(manifest, bytes) {
    super(manifest, bytes);
    assert(manifest.documents === bytes.documents.documents &&
      manifest.files['identities.bin'] === bytes.documents.identityBytes, 'source identity extent differs');
  }
  async document(ordinal, stats) {
    assert(Number.isInteger(ordinal) && ordinal >= 0 && ordinal < this.bytes.documents.documents,
      'metadata ordinal outside generation');
    const page = await this.bytes.documentPage(Math.floor(ordinal / REMAPPED_GROUP_ROWS), stats);
    return { ordinal, length: this.bytes.documentLength(page, (ordinal % REMAPPED_GROUP_ROWS) * 16) };
  }
  async id(record, stats) { return JSON.parse((await this.bytes.identityBytes(record.ordinal, stats)).toString()); }
}

export class RemappedDocumentTextReader extends DocumentGroupTextReader {
  constructor(manifest, store, options) {
    super(manifest, store, options);
    this.bytes.bindLengths(options.documentLengths ?? options.denseLengths);
  }
  createBytes(store, manifest, cache) { return new RemappedDocumentBytes(store, manifest, cache); }
  createMetadata(manifest, bytes) { return new RemappedDocumentMetadata(manifest, bytes); }
}
