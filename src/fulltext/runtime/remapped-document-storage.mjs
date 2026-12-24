import { selectIdentity } from './identity-graph.mjs';
import { HybridCursor } from './hybrid-reader.mjs';
import { packetStart, wideBlock, fusedLoad } from './packet.mjs';
import { packetResidues } from './packet-position-reader.mjs';
import { shardTerm, shardTerms } from './term-shards.mjs';
import { createPositionBudget } from './bounded-position-reader.mjs';
import { PACKET_FORMAT } from './packet-format.mjs';
import { readBuffer } from './byte-view.mjs';
import { nodeInflate } from './node-inflate.mjs';
import { FullHeadDecoder } from './full-head-decoder.mjs';
import { PagedBytes, PAGE_BYTES } from './query-pages.mjs';
import { ResidentHybridBytes } from './resident-score-dictionary.mjs';
import { HybridMetadata } from './hybrid-storage.mjs';
import { DocumentGroupTextReader } from './document-groups-reader.mjs';
import { isDocumentGroupFormat } from './document-groups-codec.mjs';
import { SynchronousMetadataInflater } from './synchronous-metadata-inflater.mjs';
import { REMAPPED_DOCUMENT_FILES, REMAPPED_GROUP_ROWS, REMAPPED_HEADER_BYTES,
  IDENTITY_PAGE_HEADER_BYTES, ordinalBits, identityRows, validateRemappedHeader,
  unpackOrdinal, readIdentityPageHeader, materializeIdentityPage, identityFromFrame, identityFromPage } from './compact-original-identities.mjs';

// Fixed-width permutation values can be paged independently of the 512-row
// identity records. Every complete span ends on a byte boundary at any width.
const MAP_ROWS = 256;
function permutationRows(documents, cache) {
  const bytes = documents.permutation.bytes;
  // Avoid repeatedly fetching the same storage pages for small generations.
  // Leave room for other readers, active reservations and ordinary entries.
  if (bytes <= 4 * PAGE_BYTES && cache.maxBytes >= 16 * Math.max(PAGE_BYTES, bytes))
    return Math.max(MAP_ROWS, Math.ceil(documents.documents / MAP_ROWS) * MAP_ROWS);
  // Keep each full span within 512 bytes even with 32-bit ordinals.
  // Adjoining misses still fit a single KiB and retain separate keys.
  return documents.ordinalBits > 16 ? MAP_ROWS / 2 : MAP_ROWS;
}
const assert = (ok, message) => { if (!ok) throw new Error('Remapped document storage: ' + message); };
function add(stats, name, amount = 1) { if (stats) stats[name] = (stats[name] ?? 0) + amount; }
const pin = value => value && Number.isSafeInteger(value.bytes) && value.bytes >= REMAPPED_HEADER_BYTES &&
  /^[a-f0-9]{64}$/.test(value.sha256);

function validateProfile(manifest, sizes) {
  const m = manifest.remappedDocuments;
  assert((m?.version === 1 || m?.version === 2) && m.groupRows === REMAPPED_GROUP_ROWS && m.restartRows === 16 &&
    m.headerBytes === REMAPPED_HEADER_BYTES && Number.isInteger(m.documents) && m.documents >= 0 &&
    m.documents <= 0xffffffff && manifest.documents === m.documents &&
    Number.isSafeInteger(m.identityBytes) && m.identityBytes >= identityRows(m) * 2 &&
    m.ordinalBits === ordinalBits(identityRows(m)), 'profile differs');
  const pins = [m.directory, m.payload, m.permutation];
  for (let i = 0; i < pins.length; i++)
    assert(pin(pins[i]) && sizes[REMAPPED_DOCUMENT_FILES[i]] === pins[i].bytes, 'file pin differs');
  const directory = m.version === 1
    ? m.directory.bytes === REMAPPED_HEADER_BYTES + Math.ceil(identityRows(m) / REMAPPED_GROUP_ROWS) * 16
    : m.directory.bytes > REMAPPED_HEADER_BYTES && m.directory.bytes <= PAGE_BYTES &&
      m.payload.bytes === REMAPPED_HEADER_BYTES;
  assert(directory &&
    m.permutation.bytes === REMAPPED_HEADER_BYTES + Math.ceil(m.documents * m.ordinalBits / 8),
    'directory or map extent differs');
  for (const [name, bytes] of [['documents.bin', m.documents * 16], ['identities.bin', m.identityBytes]]) {
    const section = manifest.metadata.find(row => row.name === name);
    assert(section?.virtual === true && section.pageCount === 0 && section.storedBytes === 0 &&
      section.decodedBytes === bytes, 'virtual section differs');
  }
  return m;
}

// Exact short byte strings scoped to an immutable generation. The
// shared owner reserves and releases backing. Only the concrete tables
// interpret their records. Never retain query text or caller objects.
const BUCKET_BYTES = 128, MAX_BYTES = 27;
class ShortByteMemo {
  constructor(bytes, capacity, suffix) {
    this.bytes = bytes; this.capacity = capacity; this.prefix = bytes.scope + suffix;
    this.table = undefined; this.token = undefined;
  }
  retire() {
    this.table = undefined;
    this.bytes.cache.releaseReservation(this.token);
    this.token = undefined;
  }
  ensureTable() {
    if (!this.table) {
      const bytes = this.bytes, cache = bytes.cache, charge = this.capacity + 512;
      const workspace = bytes.metadataInflater.current?.token ? 0 : bytes.metadataInflater.workspaceChargeBytes;
      if (cache.maxBytes - cache.reservedBytes - bytes.directoryScoreReservationBytes - workspace < 4 * charge) return;
      const token = cache.reserve(bytes.scope, charge, this, this.prefix);
      if (!token) return;
      try { this.table = Buffer.alloc(this.capacity); this.token = token; }
      catch (error) { cache.releaseReservation(token); throw error; }
    }
    return this.table;
  }
}

// One short identity takes a single 16-byte cell, larger ones take two.
// The newest length uses five bits. Its high three bits count live
// cells. Mask old counts whenever the record moves away from the front.
const CELL = 16, ID_BUCKET = 4 * CELL, ID_BUCKETS = 512;
function identityAddress(hash) {
  return (hash >>> 23) * ID_BUCKET;
}
class IdentityMemo extends ShortByteMemo {
  constructor(bytes) {
    super(bytes, ID_BUCKETS * ID_BUCKET, ':identity-memo:');
  }
  start(key) { return identityAddress(Math.imul(key, 0x9e3779b1)); }
  alternate(key, first) {
    const other = identityAddress(Math.imul(key ^ (key >>> 16), 0x85ebca6b));
    return first === other ? first ^ ID_BUCKET : other;
  }
  used(first) { return (this.table[first + 4] >>> 5) * CELL; }
  probe(first, key) {
    const table = this.table, end = first + this.used(first);
    for (let at = first; at < end; at += (table[at + 4] & 31) <= CELL - 5 ? CELL : 2 * CELL) {
      if (table.readUInt32LE(at) === key) return at;
    }
    return -1;
  }
  find(key) {
    if (!this.table) return -1;
    const first = this.start(key), hit = this.probe(first, key);
    // Mixed record sizes can leave an empty cell before a spill.
    return hit >= 0 ? hit : this.probe(this.alternate(key, first), key);
  }
  remember(key, value) {
    if (!value.length || value.length > MAX_BYTES || key !== (key >>> 0) ||
        !this.ensureTable() || this.find(key) >= 0) return;
    const table = this.table, first = this.start(key);
    const size = value.length <= CELL - 5 ? CELL : 2 * CELL, room = ID_BUCKET - size;
    let at = first, keep = this.used(at);
    if (keep >= room) {
      const other = this.alternate(key, first), spare = this.used(other);
      // Avoid filling a primary bucket when the second choice is
      // less occupied. A later two-cell record may need the remaining space.
      if (keep === room ? spare < keep : spare <= room) { at = other; keep = spare; }
      else if (keep > room) {
        keep = 0;
        while (keep < room) {
          const next = keep + ((table[at + keep + 4] & 31) <= CELL - 5 ? CELL : 2 * CELL);
          if (next > room) break;
          keep = next;
        }
      }
    }
    table.copyWithin(at + size, at, at + keep);
    table.writeUInt32LE(key, at); table[at + 4] = value.length;
    table.set(value, at + 5);
    table[at + 4] |= ((keep + size) / CELL) << 5;
  }
  read(ordinal) {
    const at = this.find(ordinal);
    if (at >= 0) return this.copy(at, this.table[at + 4] & 31);
  }
  copy(at, length) {
    const result = Buffer.allocUnsafeSlow(length);
    this.table.copy(result, 0, at + 5, at + 5 + length);
    return result;
  }
}

// A term bucket starts with a one-byte used count. The newest exact
// (offset, length, bytes) records come first; discard only whole records.
// Keep the previous key admission limit. Xor-fold and multiplication by
// an odd number are both reversible over uint32. Each pair identifies
// one consecutive range of that permutation, even when a record spills.
// A pair covers at most 2^25 offsets. Seven bits hold the complete length.
const TERM_BUCKETS = 384;
const BUCKET_SPAN = Math.ceil(0x100000000 / TERM_BUCKETS), PAIR_SPAN = 2 * BUCKET_SPAN;
const MAX_KEY_BYTES = BUCKET_BYTES - 6;
class TermKeyMemo extends ShortByteMemo {
  constructor(bytes) {
    super(bytes, TERM_BUCKETS * BUCKET_BYTES, ':term-keys:');
  }
  find(key, length) {
    const table = this.table;
    if (!table || key !== (key >>> 0) || length !== (length >>> 0) || length > MAX_KEY_BYTES) return -1;
    const hash = Math.imul(key ^ (key >>> 16), 0x9e3779b1) >>> 0;
    const first = Math.floor(hash / BUCKET_SPAN) * BUCKET_BYTES;
    const tag = ((hash % PAIR_SPAN) * 128 + length) >>> 0;
    const hit = this.probe(table, first, tag, length);
    return hit >= 0 ? hit : this.probe(table, first ^ BUCKET_BYTES, tag, length);
  }
  probe(table, first, tag, length) {
    const end = first + 1 + table[first];
    for (let at = first + 1; at < end; at += 4 + (table[at] & 127)) {
      if ((table[at] & 127) === length && table.readUInt32LE(at) === tag) return at;
    }
    return -1;
  }
  remember(key, value, length, text) {
    // 0xff is never a UTF-8 lead byte. Still decode a malformed
    // leading byte for the caller, but bypass this private cache.
    if (value[0] === 255) return;
    if (!length || length > MAX_KEY_BYTES || key !== (key >>> 0) || length !== value.length) return;
    const table = this.ensureTable();
    if (!table || this.find(key, length) >= 0) return;
    const hash = Math.imul(key ^ (key >>> 16), 0x9e3779b1) >>> 0;
    const size = length + 4;
    let first = Math.floor(hash / BUCKET_SPAN) * BUCKET_BYTES;
    // Only spill into unused bytes of the paired bucket. A full pair
    // keeps ordinary FIFO replacement local to the primary bucket.
    if (table[first] + size >= BUCKET_BYTES && table[first ^ BUCKET_BYTES] + size < BUCKET_BYTES)
      first ^= BUCKET_BYTES;
    const at = first + 1, end = at + table[first], limit = first + BUCKET_BYTES - size;
    let keep = at;
    while (keep < end) {
      const next = keep + 4 + (table[keep] & 127);
      if (next > limit) break;
      keep = next;
    }
    table.copyWithin(at + size, at, keep);
    table.writeUInt32LE(((hash % PAIR_SPAN) * 128 + length) >>> 0, at);
    // Keep the exact original key, bucket occupancy and replacement
    // order. When the decoded UTF-16 units fit in the same space,
    // a resident comparison can use them without creating a string.
    if (2 + text.length * 2 <= length) {
      table[at + 4] = 255; table[at + 5] = text.length;
      table.write(text, at + 6, text.length * 2, 'utf16le');
    } else table.set(value, at + 4);
    table[first] = keep - at + size;
  }
  key(offset, length, stats, against) {
    const at = length > 0 && length <= MAX_KEY_BYTES ? this.find(offset, length) : -1;
    if (at < 0) return this.load(offset, length, stats);
    add(stats, 'cacheHits');
    const table = this.table;
    if (table[at + 4] === 255) {
      const units = table[at + 5], start = at + 6;
      if (typeof against !== 'string') return table.toString('utf16le', start, start + units * 2);
      const common = Math.min(units, against.length);
      for (let i = 0; i < common; i++) {
        const pos = start + 2 * i;
        const diff = (table[pos] | table[pos + 1] << 8) - against.charCodeAt(i);
        if (diff) return diff;
      }
      return units === against.length ? against : units - against.length;
    }
    // A completed ASCII prefix is already in UTF-16 ordering.
    // At any non-ASCII byte use the original full UTF-8 decoder.
    if (typeof against === 'string') {
      for (let i = 0; i < length; i++) {
        const unit = table[at + 4 + i];
        if (unit >= 128) return table.toString('utf8', at + 4, at + 4 + length);
        if (i === against.length) return 1;
        const diff = unit - against.charCodeAt(i);
        if (diff) return diff;
      }
      return length === against.length ? against : length - against.length;
    }
    return table.toString('utf8', at + 4, at + 4 + length);
  }
  async load(offset, length, stats) {
    const bytes = this.bytes, epoch = bytes.cacheEpoch, cacheEpoch = bytes.cache.epoch;
    const raw = await bytes.range('terms.bin', offset, length, stats);
    const text = raw.toString();
    if (raw.length === length && bytes.current(epoch, cacheEpoch)) this.remember(offset, raw, length, text);
    return text;
  }
}

// Retain small routing pages and compact block columns separately from
// the streaming posting cache. Own the exact bytes, never inflate scratch.
const COLUMN_STEP = 4 * PAGE_BYTES;
class DecodedPages {
  constructor(bytes, file) {
    this.file = file;
    this.bytes = bytes; this.token = undefined; this.pages = new Map(); this.used = 0;
    this.checkedFrames = false;
  }
  retire() {
    this.checkedFrames = false;
    this.pages.clear(); this.used = 0;
    this.bytes.cache.releaseReservation(this.token); this.token = undefined;
  }
  get(number) {
    // Once whole frames are reused or scores compact, prioritize
    // the completed frames. Avoid retaining both forms indefinitely.
    if (this.file === 'blocks.bin' && this.bytes.residentScores.drainingColumns) {
      // Use each already verified column once before giving its
      // capacity to evictable pages. The caller owns the returned view.
      const value = this.pages.get(number);
      if (value) {
        this.pages.delete(number);
        this.used -= value.byteLength + 256;
      }
      // No new columns enter a draining owner. On its first visit,
      // release the other groups already represented by complete frames.
      // A membership check leaves cache recency and credit unchanged.
      if (!this.checkedFrames && this.token && this.bytes.cache.entries) {
        const prefix = this.bytes.scope + ':compact:blocks.bin:';
        for (const [group, page] of this.pages) {
          if (!this.bytes.cache.entries.has(prefix + group)) continue;
          this.pages.delete(group);
          this.used -= page.byteLength + 256;
        }
        this.checkedFrames = true;
      }
      if (!this.pages.size && this.token) this.retire();
      else if (this.token) this.bytes.cache.shrinkReservation?.(this.token, this.used + 512);
      return value;
    }
    const hit = this.pages.get(number);
    if (!hit) return;
    this.pages.delete(number); this.pages.set(number, hit);
    return hit;
  }
  store(number, decoded) {
    if (this.file === 'blocks.bin' && this.bytes.residentScores.drainingColumns) {
      return;
    }
    if (!this.token) {
      const bytes = this.bytes, cache = bytes.cache;
      const workspace = bytes.metadataInflater.current?.token ? 0 : bytes.metadataInflater.workspaceChargeBytes;
      const available = cache.maxBytes - cache.reservedBytes - bytes.directoryScoreReservationBytes - workspace;
      if (available < 512 * 1024) return;
      const blocks = this.file === 'blocks.bin';
      // Leave room for the initial identity memo, decoder and ordinary pages.
      const floor = bytes.identityMemo.token ? 320 * 1024 : 4 * (bytes.identityMemo.capacity + 512) + 80 * 1024;
      const budget = blocks ? Math.min(384 * 1024, available - floor)
        : Math.min(256 * 1024, Math.floor(available / 4));
      const limit = Math.min(budget, bytes.files.get(this.file).pageCount * (PAGE_BYTES + 256) + 512);
      if (limit < decoded.byteLength + 768) return;
      const prefix = blocks ? ':block-columns:' : ':compact:lexicon.bin:';
      // Delay competing with pages until enough verified columns arrive.
      const initial = blocks ? Math.min(limit,
        Math.ceil((decoded.byteLength + 768) / COLUMN_STEP) * COLUMN_STEP) : limit;
      this.token = cache.reserve(bytes.scope, initial, this, bytes.scope + prefix);
      if (!this.token) return;
      this.limit = limit;
    }
    const hit = this.get(number);
    if (hit) return hit;
    const charge = decoded.byteLength + 256;
    const need = this.used + charge + 512;
    if (this.file === 'blocks.bin' && need > this.token.charge && this.token.charge < this.limit) {
      // Other readers, dictionaries and workspaces can arrive between
      // steps. Keep their capacity intact, even on a refused increase.
      const bytes = this.bytes, cache = bytes.cache;
      const workspace = bytes.metadataInflater.current?.token ? 0 : bytes.metadataInflater.workspaceChargeBytes;
      const floor = bytes.identityMemo.token ? 320 * 1024 : 4 * (bytes.identityMemo.capacity + 512) + 80 * 1024;
      const room = cache.maxBytes - cache.reservedBytes - bytes.directoryScoreReservationBytes - workspace - floor;
      const target = Math.min(this.limit, Math.ceil(need / COLUMN_STEP) * COLUMN_STEP);
      if (target - this.token.charge <= room) cache.growReservation?.(this.token, target);
    }
    if (charge + 512 > this.token.charge) return;
    while (this.used + charge + 512 > this.token.charge) {
      const oldest = this.pages.keys().next().value;
      this.used -= this.pages.get(oldest).byteLength + 256; this.pages.delete(oldest);
    }
    const owned = Buffer.allocUnsafeSlow(decoded.byteLength);
    owned.set(decoded);
    this.pages.set(number, owned); this.used += charge;
    return owned;
  }
}

/** Only identity addressing changes. Existing postings, score bounds, cache,
 * query traversal and source callbacks remain the same reusable runtime. */
export class RemappedDocumentBytes extends ResidentHybridBytes {
  constructor(store, manifest, cache) {
    super(store, manifest, cache);
    this.documents = validateProfile(manifest, store.sizes);
    this.mapRows = permutationRows(this.documents, this.cache);
    this.identityMemo = new IdentityMemo(this);
    this.termKeys = new TermKeyMemo(this); this.bandKeys = [];
    this.lexiconPages = new DecodedPages(this, 'lexicon.bin');
    this.blockColumns = new DecodedPages(this, 'blocks.bin');
    this.headDecoder = new FullHeadDecoder(this);
    this.metadataInflater = new SynchronousMetadataInflater(this.cache, this.scope);
    this.headerEpoch = this.headerCacheEpoch = -1;
    this.documentTransport = { headerReads: 0, headerBytes: 0, mapReads: 0, mapBytes: 0,
      identityPageReads: 0, identityStoredBytes: 0, identityDecodedBytes: 0,
      identityFrameAllocations: 0, identityFrameBytes: 0, identityLookups: 0,
      identityOutputBytes: 0, maximumIdentityFrameBytes: 0 };
  }
  acceptsFormat(format) { return isDocumentGroupFormat(format) || format === PACKET_FORMAT; }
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
      identityMemoBytes: this.identityMemo.table?.byteLength ?? 0,
      synchronousMetadata: this.metadataInflater.snapshot() };
  }
  async headers(stats, epoch, cacheEpoch) {
    if (this.headerEpoch === epoch && this.headerCacheEpoch === cacheEpoch) return;
    // When the complete routing directory is small, one bounded read
    // can also supply the header. Overlapping reads remain independent.
    const cache = this.cache, size = this.documents.directory.bytes;
    const fits = !this.readingDirectory && cache.admitDirectory && this.current(epoch, cacheEpoch) &&
      size <= 4 * PAGE_BYTES && cache.maxBytes - cache.reservedBytes >= 16 * Math.max(PAGE_BYTES, size);
    const ahead = fits ? size : REMAPPED_HEADER_BYTES;
    if (fits) this.readingDirectory = true;
    try {
      let directory;
      for (let kind = 0; kind < REMAPPED_DOCUMENT_FILES.length; kind++) {
        const length = kind ? REMAPPED_HEADER_BYTES : ahead;
        const bytes = readBuffer(await this.store.read(REMAPPED_DOCUMENT_FILES[kind], 0, length));
        assert(bytes.length === length, 'incomplete identity header range');
        validateRemappedHeader(length > REMAPPED_HEADER_BYTES ? bytes.subarray(0, REMAPPED_HEADER_BYTES) : bytes,
          kind, this.documents);
        if (length > REMAPPED_HEADER_BYTES) directory = bytes;
        this.documentTransport.headerReads++; this.documentTransport.headerBytes += length;
        add(stats, 'readCalls'); add(stats, 'bytes', length); add(stats, 'metadataPages');
        add(stats, 'remappedHeaderReads'); add(stats, 'remappedHeaderBytes', length);
      }
      // Validate all three headers before publishing even the first page.
      if (this.current(epoch, cacheEpoch)) {
        if (directory) {
          // Preserve independent eviction and exact backing for every
          // page. A concurrent miss may already have supplied a page.
          for (let at = 0; at < size; at += PAGE_BYTES) {
            const key = this.scope + ':identity-directory:' + at / PAGE_BYTES;
            if (!cache.entries.has(key)) cache.admitDirectory(key,
              size <= PAGE_BYTES ? directory : directory.subarray(at, at + PAGE_BYTES));
          }
        }
        this.headerEpoch = epoch; this.headerCacheEpoch = cacheEpoch;
      }
    } finally { if (fits) this.readingDirectory = false; }
  }
  rows(number, total = identityRows(this.documents)) {
    assert(Number.isInteger(number) && number >= 0 &&
      number < Math.ceil(total / REMAPPED_GROUP_ROWS), 'document group outside generation');
    return Math.min(REMAPPED_GROUP_ROWS, total - number * REMAPPED_GROUP_ROWS);
  }
  documentPage(number, stats) {
    const count = this.rows(number, this.documents.documents), firstOrdinal = number * REMAPPED_GROUP_ROWS;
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
  canReadIdentityOrdinal() { return this.documentLengths.canOmitLengthPage?.() === true; }
  identityJSON(ordinal, stats, nextOrdinal, justMissed = false, isolated = false) {
    return this.identityValue(ordinal, stats, this.cacheEpoch, this.cache.epoch, true, nextOrdinal, justMissed, isolated);
  }
  mapPage(number, stats, epoch, cacheEpoch, nextOrdinal, single) {
    // P identifies a permutation span and I an identity group.
    const key = this.scope + ':P' + number, cached = this.cache.get(key);
    if (cached) { add(stats, 'cacheHits'); return cached; }
    return this.readMapPage(number, key, stats, epoch, cacheEpoch, nextOrdinal, single);
  }
  async readMapPage(number, key, stats, epoch, cacheEpoch, nextOrdinal, single) {
    const first = number * this.mapRows, bits = this.documents.ordinalBits;
    assert(Number.isInteger(number) && number >= 0 && first < this.documents.documents,
      'permutation page outside generation');
    const rows = Math.min(this.mapRows, this.documents.documents - first);
    await this.headers(stats, epoch, cacheEpoch);
    let length = Math.ceil(rows * bits / 8), position = REMAPPED_HEADER_BYTES + first * bits / 8;
    // The final partial page still needs its full padding check. After
    // a cache miss, read only the group for a single isolated request.
    const narrow = single !== undefined && nextOrdinal === undefined && bits > 0 &&
      this.mapRows <= MAP_ROWS && rows === this.mapRows;
    let group;
    if (narrow) {
      group = bits % 2 ? 8 : bits % 4 ? 4 : bits % 8 ? 2 : 1;
      length = group * bits / 8;
      position = REMAPPED_HEADER_BYTES + Math.floor(single / group) * length;
    }
    // Two already required ordinals may occupy adjacent complete spans.
    // Read them together only on two misses. Keep each admission separate
    // and never widen a read into a partial span with padding to verify.
    let peerKey, reverse = false;
    if (Number.isInteger(nextOrdinal) && nextOrdinal >= 0 && nextOrdinal < this.documents.documents &&
        rows === this.mapRows && length > 0 && length * 2 <= PAGE_BYTES &&
        this.current(epoch, cacheEpoch) && this.cache.maxBytes - this.cache.reservedBytes >= 4 * (length + 256)) {
      const peer = Math.floor(nextOrdinal / this.mapRows);
      if (Math.abs(number - peer) === 1 && (peer + 1) * this.mapRows <= this.documents.documents &&
          this.identityMemo.find(nextOrdinal) < 0) {
        const other = this.scope + ':P' + peer;
        if (!this.cache.entries?.has(other)) { peerKey = other; reverse = peer < number; }
      }
    }
    const size = peerKey ? 2 * length : length;
    const raw = size ? await this.store.read(REMAPPED_DOCUMENT_FILES[2], reverse ? position - length : position, size)
      : Buffer.alloc(0);
    assert(raw.length === size, 'incomplete permutation page');
    const returned = !peerKey ? raw : reverse ? raw.subarray(length) : raw.subarray(0, length);
    if (length && rows * bits % 8)
      assert(returned[length - 1] < 2 ** (rows * bits % 8), 'permutation padding differs');
    this.documentTransport.mapReads++; this.documentTransport.mapBytes += size;
    add(stats, 'readCalls', Number(size > 0)); add(stats, 'bytes', size); add(stats, 'metadataPages');
    add(stats, 'remappedMapReads'); add(stats, 'remappedMapBytes', size);
    // A scalar cannot escape as a partial cache entry or pin the transport.
    if (narrow) return unpackOrdinal(returned, single % group, bits);
    const current = this.current(epoch, cacheEpoch);
    if (current && peerKey && !this.cache.entries?.has(peerKey))
      this.cache.set(peerKey, reverse ? raw.subarray(0, length) : raw.subarray(length));
    const retained = current ? this.cache.set(key, returned) : undefined;
    if (retained && retained !== returned) return retained;
    const owned = Buffer.allocUnsafeSlow(returned.length); owned.set(returned); return owned;
  }
  residentIdentity(cached, number, row, key, stats, epoch, cacheEpoch) {
    add(stats, 'cacheHits');
    // A decoded frame starts with its row count. A validated compressed
    // page starts with the format magic, outside the row count range.
    if (cached.readUInt32LE(0) <= REMAPPED_GROUP_ROWS) return identityFromFrame(cached, row);
    return this.decodeIdentityPage(cached, number, this.rows(number), cached.readUInt32LE(12),
      row, key, stats, epoch, cacheEpoch, true);
  }
  identityDirectory(page, stats, epoch, cacheEpoch) {
    const key = this.scope + ':identity-directory:' + page;
    const hit = this.cache.get(key);
    if (hit) { add(stats, 'cacheHits'); return hit; }
    return this.readIdentityDirectory(page, key, stats, epoch, cacheEpoch);
  }
  async readIdentityDirectory(page, key, stats, epoch, cacheEpoch) {
    const position = page * PAGE_BYTES;
    const length = Math.min(PAGE_BYTES, this.documents.directory.bytes - position);
    const bytes = readBuffer(await this.store.read(REMAPPED_DOCUMENT_FILES[0], position, length));
    assert(bytes.length === length, 'truncated identity directory');
    add(stats, 'readCalls'); add(stats, 'bytes', length); add(stats, 'metadataPages');
    if (!this.current(epoch, cacheEpoch)) return bytes;
    return this.cache.admitDirectory?.(key, bytes) ?? this.cache.set(key, bytes) ?? bytes;
  }
  decodeIdentityPage(stored, number, count, rawBytes, row, key, stats, epoch, cacheEpoch, resident) {
    const header = readIdentityPageHeader(stored, number * REMAPPED_GROUP_ROWS, count, rawBytes);
    let lease, frame, result;
    try {
      let raw = stored.subarray(IDENTITY_PAGE_HEADER_BYTES);
      if (header.codec) {
        if (rawBytes <= PAGE_BYTES) {
          lease = this.metadataInflater.acquire(epoch, this.cacheEpoch, cacheEpoch);
          raw = lease.decode(raw, rawBytes, stats);
        } else {
          const inflated = nodeInflate().inflateRawSync(raw, { info: true, maxOutputLength: rawBytes,
            chunkSize: Math.max(64, rawBytes + 1) });
          assert(inflated.buffer.length === rawBytes && inflated.engine.bytesWritten === raw.length,
            'identity inflate extent differs');
          raw = inflated.buffer;
        }
      }
      const cache = this.current(epoch, cacheEpoch) ? this.cache : undefined;
      // Validate every row before admitting compressed data. Keep only
      // one representation and never cache a view of the inflate scratch.
      // Delay promotion when fixed owners hold most of the budget.
      // A current compressed hit is already admitted and linked.
      // Decode the requested ID without replacing those owned bytes.
      const constrained = resident && cache && cache.reservedBytes * 2 >= cache.maxBytes;
      if ((!resident || constrained) && cache && header.codec &&
          rawBytes <= PAGE_BYTES && stored.length * 2 <= rawBytes) {
        result = identityFromPage(raw, header, row);
        // Only the verified immutable compressed transport may be
        // admitted directly. Pooled slices still enter an owned slab.
        if (!resident && !cache.admitIdentity?.(key, stored)) cache.set(key, stored);
      } else frame = materializeIdentityPage(raw, header, cache, key);
    } finally { lease?.release(); }
    this.documentTransport.identityDecodedBytes += rawBytes;
    add(stats, 'remappedIdentityDecodedBytes', rawBytes);
    if (!frame) return result;
    this.documentTransport.identityFrameAllocations++; this.documentTransport.identityFrameBytes += frame.length;
    this.documentTransport.maximumIdentityFrameBytes = Math.max(this.documentTransport.maximumIdentityFrameBytes, frame.length);
    add(stats, 'remappedIdentityFrameBytes', frame.length);
    return identityFromFrame(frame, row);
  }
  identityBytes(ordinal, stats, epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch) {
    return this.identityValue(ordinal, stats, epoch, cacheEpoch, false);
  }
  cachedIdentity(ordinal, stats, epoch, cacheEpoch, text) {
    assert(Number.isInteger(ordinal) && ordinal >= 0 && ordinal < this.documents.documents, 'ordinal outside generation');
    const memo = this.identityMemo;
    const at = this.current(epoch, cacheEpoch) ? memo.find(ordinal) : -1;
    if (at >= 0) {
      // Materialize before yielding. No reference to a mutable bucket escapes.
      const length = memo.table[at + 4] & 31;
      const value = text ? memo.table.toString('utf8', at + 5, at + 5 + length) : memo.copy(at, length);
      this.documentTransport.identityLookups++; this.documentTransport.identityOutputBytes += length;
      add(stats, 'cacheHits'); add(stats, 'remappedIdentityLookups'); add(stats, 'remappedIdentityOutputBytes', length);
      return value;
    }
  }
  cachedIdentityJSON(ordinal, stats) {
    return this.cachedIdentity(ordinal, stats, this.cacheEpoch, this.cache.epoch, true);
  }
  async identityValue(ordinal, stats, epoch, cacheEpoch, text, nextOrdinal, justMissed = false, isolated = false) {
    if (justMissed) {
      assert(Number.isInteger(ordinal) && ordinal >= 0 && ordinal < this.documents.documents, 'ordinal outside generation');
    } else {
      const cached = this.cachedIdentity(ordinal, stats, epoch, cacheEpoch, text);
      if (cached !== undefined) return cached;
    }
    // Cache hits are immutable bytes. Resolve their ordinal and consume
    // any resident frame in this turn, preserving the async caller API.
    let mapping = this.mapPage(Math.floor(ordinal / this.mapRows), stats, epoch, cacheEpoch,
      nextOrdinal, isolated ? ordinal : undefined);
    if (!Buffer.isBuffer(mapping)) mapping = await mapping;
    const original = typeof mapping === 'number' ? mapping :
      unpackOrdinal(mapping, ordinal % this.mapRows, this.documents.ordinalBits);
    assert(original < identityRows(this.documents), 'permutation ordinal outside generation');
    mapping = undefined;
    const number = Math.floor(original / REMAPPED_GROUP_ROWS), row = original % REMAPPED_GROUP_ROWS;
    // A single tag followed by a decimal group needs no second
    // separator. Ordinary file pages always have one before the number.
    const key = this.scope + ':I' + number, resident = this.cache.get(key);
    let result;
    if (this.documents.version === 2) {
      let directory = this.identityDirectory(0, stats, epoch, cacheEpoch);
      if (!Buffer.isBuffer(directory)) directory = await directory;
      result = selectIdentity(directory.subarray(REMAPPED_HEADER_BYTES), original);
    } else if (resident) result = this.residentIdentity(resident, number, row, key, stats, epoch, cacheEpoch);
    else {
      // The request already owns the asynchronous continuation. Keep
      // only scalar directory coordinates while awaiting the payload.
      const count = this.rows(number);
      // Reading the permutation also verifies the three headers.
      // After a clear the old operation still verifies its own ranges.
      if (this.headerEpoch !== epoch || this.headerCacheEpoch !== cacheEpoch)
        await this.headers(stats, epoch, cacheEpoch);
      const at = REMAPPED_HEADER_BYTES + number * 16;
      let directory = this.identityDirectory(Math.floor(at / PAGE_BYTES), stats, epoch, cacheEpoch);
      if (!Buffer.isBuffer(directory)) directory = await directory;
      const within = at % PAGE_BYTES;
      assert(within + 16 <= directory.length, 'truncated identity directory');
      const offset = Number(directory.readBigUInt64LE(within));
      const size = directory.readUInt32LE(within + 8), rawBytes = directory.readUInt32LE(within + 12);
      assert(Number.isSafeInteger(offset) && offset >= REMAPPED_HEADER_BYTES &&
        size > IDENTITY_PAGE_HEADER_BYTES && offset + size <= this.documents.payload.bytes,
        'identity payload extent differs');
      directory = undefined;
      const stored = readBuffer(await this.store.read(REMAPPED_DOCUMENT_FILES[1], offset, size));
      assert(stored.length === size, 'incomplete identity page');
      result = this.decodeIdentityPage(stored, number, count, rawBytes, row, key, stats, epoch, cacheEpoch, false);
      this.documentTransport.identityPageReads++; this.documentTransport.identityStoredBytes += size;
      add(stats, 'readCalls'); add(stats, 'bytes', size); add(stats, 'metadataPages');
      add(stats, 'remappedIdentityPageReads'); add(stats, 'remappedIdentityStoredBytes', size);
    }
    if (this.current(epoch, cacheEpoch)) this.identityMemo.remember(ordinal, result);
    this.documentTransport.identityLookups++; this.documentTransport.identityOutputBytes += result.length;
    add(stats, 'remappedIdentityLookups'); add(stats, 'remappedIdentityOutputBytes', result.length);
    return text ? result.toString() : result;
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

// Only full, private integer columns from completed traversals are eligible.
// Active queries never share a writable view. No cursor, positions, source
// object, options or query key is retained. Never evict a page to save space.
const COLUMN_CHARGE = 256 * 12 + 512;
export class CompletedHeads {
  constructor(bytes) {
    this.bytes = bytes; this.slots = []; this.token = undefined;
  }
  retire() {
    this.slots.length = 0;
    this.bytes.cache.releaseReservation(this.token);
    this.token = undefined;
  }
  take(scratch) {
    const slot = this.slots.pop();
    if (!slot) return;
    if (!this.slots.length) this.retire();
    else this.bytes.cache.shrinkReservation(this.token, this.slots.length * COLUMN_CHARGE + 256);
    scratch.docs = slot.docs; scratch.counts = slot.counts;
    scratch.headColumns = slot.headColumns;
  }
  save(query) {
    const { cache, scope } = this.bytes;
    if (this.token || !cache.reserve || !this.bytes.current(query.epoch, query.cacheEpoch)) return;
    // Keep the existing single transfer under pressure. Additional
    // completed buffers must still leave room for one payload page.
    const room = cache.maxBytes - cache.retained - 256;
    if (room < COLUMN_CHARGE) return;
    const limit = cache.shrinkReservation
      ? Math.max(1, Math.min(2, Math.floor((room - PAGE_BYTES) / COLUMN_CHARGE))) : 1;
    next: for (const scratch of query.columns) {
      const { docs, counts, headColumns } = scratch;
      if (docs?.length !== 256 || counts?.length !== 512) continue;
      const size = docs.buffer.byteLength + (docs.buffer === counts.buffer ? 0 : counts.buffer.byteLength);
      if (size !== 3072 || headColumns && headColumns.buffer !== docs.buffer) continue;
      // Do not transfer two writable views of the same storage.
      for (let i = 0; i < this.slots.length; i++) {
        const prior = this.slots[i];
        if (prior.docs.buffer === docs.buffer || prior.counts.buffer === docs.buffer ||
            prior.docs.buffer === counts.buffer || prior.counts.buffer === counts.buffer) continue next;
      }
      this.slots.push({ docs, counts, headColumns });
      if (this.slots.length === limit) break;
    }
    if (!this.slots.length) return;
    this.token = cache.reserve(scope, this.slots.length * COLUMN_CHARGE + 256, this, scope + ':completed-heads:');
    if (!this.token) this.slots.length = 0;
  }
}

export class PacketCursor extends HybridCursor {
  load() {
    if (this.block) return;
    if (this.meta.short) { this.block = this.meta.short; this.finishLoad(); return; }
    if (this.meta.headBytes) return fusedLoad(this);
    return super.load();
  }
  finishLoad() { this.masks = undefined; super.finishLoad(); }
  loadPositions() { if (!this.masks) return packetResidues(this); }
}
class PacketMetadata extends RemappedDocumentMetadata {
  terms(stats, check) { return shardTerms(this.bytes, stats, check); }
  term(term, stats) { return shardTerm(this.bytes, term, stats); }
  blockInto(ordinal, output, stats, firstCursor, slots = firstCursor) {
    return firstCursor ? packetStart(this.bytes, ordinal, output, stats, firstCursor, slots)
      : wideBlock(this.bytes, ordinal, output, stats, slots);
  }
}

export class RemappedDocumentTextReader extends DocumentGroupTextReader {
  beginQuery() {
    if (this.bytes.manifest.packet) return { positionBudget: createPositionBudget() };
    const query = super.beginQuery() ?? {};
    query.epoch = this.bytes.cacheEpoch; query.cacheEpoch = this.bytes.cache.epoch;
    query.columns = [];
    return query;
  }
  createCursor(term, stats, query, signal, constant) {
    if (this.bytes.manifest.packet) {
      const cursor = new PacketCursor(this, term, stats, undefined, signal, undefined, constant);
      cursor.positionBudget = query.positionBudget;
      return cursor;
    }
    const cursor = super.createCursor(term, stats, query, signal, constant);
    if (query?.columns && query.columns.length < 8 && term.df >= 256) {
      cursor.scratch.completed = this.completed;
      query.columns.push(cursor.scratch);
    }
    return cursor;
  }
  finishQuery(query) {
    if (query?.columns) { this.completed.save(query); query.columns.length = 0; }
    return super.finishQuery(query);
  }
  constructor(manifest, store, options) {
    super(manifest, store, options);
    this.bytes.bindLengths(options.documentLengths ?? options.denseLengths);
    this.completed = new CompletedHeads(this.bytes);
  }
  createBytes(store, manifest, cache) { return new RemappedDocumentBytes(store, manifest, cache); }
  createMetadata(manifest, bytes) {
    return bytes.manifest.packet ? new PacketMetadata(manifest, bytes)
      : new RemappedDocumentMetadata(manifest, bytes);
  }
}
