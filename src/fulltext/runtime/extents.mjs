import { inflate } from './raw-deflate.mjs';
import { readBuffer } from './query-pages.mjs';
import { ByteReader } from './run-bytes.mjs';
import { selectIdentity } from './identity-graph.mjs';
import {
  REMAPPED_DOCUMENT_FILES, REMAPPED_GROUP_ROWS, REMAPPED_HEADER_BYTES, IDENTITY_PAGE_HEADER_BYTES,
  identityRows, unpackOrdinal, readIdentityPageHeader, visitIdentityPage,
} from './compact-original-identities.mjs';
import { PACKED_DOCUMENT_LENGTH_FILE } from './packed-document-lengths-codec.mjs';
import { HybridBytes } from './hybrid-storage.mjs';
import { packetStart, wideBlock } from './packet.mjs';
import { PACKET_FORMAT } from './packet-format.mjs';
import { SharedModel, modelStream } from './packet-model.mjs';
import { shardTerm, shardTermGroups } from './term-shards.mjs';
import { SCORE_FORMAT, SCORE_ORDER, EMPTY_SCORE_SHA256 } from './score-dictionary.mjs';
import { PacketCursor } from './remapped-document-storage.mjs';
import { createPositionBudget } from './bounded-position-codec.mjs';

// The base keeps its documents in extents of consecutive ordinals. Each has the
// lengths of its ordinals, the identities in byte order, the identity row of each
// ordinal, and for each row the group of 2048 ordinals which holds its own. The
// first identity of every page leads to the row of an identity.
//
// New documents become a small extent. Extents of similar size are merged, so a
// document is rewritten a few times, whatever the size of the index. A merge
// leaves out the identities of dead ordinals, but keeps every length: postings
// which are not yet purged need them.
export const EXTENT_GROUP = 2048;
export const INVERSE = 'document-inverse.bin', FENCES = 'document-fences.bin', DEAD = 'document-dead.bin', FENCE_BLOCK = 128;
export const EXTENT_STREAMS = [...REMAPPED_DOCUMENT_FILES, PACKED_DOCUMENT_LENGTH_FILE, INVERSE, FENCES];
/** The ordinal after the last which any extent holds. */
export const extentsEnd = extents => extents.length ? extents[extents.length - 1].first + extents[extents.length - 1].stored.documents : 0;
/** The next one at which an extent can begin. */
export const alignOrdinal = ordinal => Math.ceil(ordinal / EXTENT_GROUP) * EXTENT_GROUP;
/** The extent of an ordinal, or -1. */
export function extentAt(extents, ordinal) {
  for (let i = extents.length - 1; i >= 0; i--) if (extents[i].first <= ordinal)
    return ordinal < extents[i].first + extents[i].stored.documents ? i : -1;
  return -1;
}

export function compareBytes(a, b, from, end) {
  const length = Math.min(a.length, end - from);
  for (let i = 0; i < length; i++) if (a[i] !== b[from + i]) return a[i] - b[from + i];
  return a.length - (end - from);
}

/** Ordinals as bits, in chunks which exist only where there are any. */
export class OrdinalSet {
  constructor(chunks = new Map()) { this.chunks = chunks; this.owned = new Set(); this.size = 0; }
  has(ordinal) {
    const chunk = this.chunks.get(ordinal >>> 15);
    return chunk !== undefined && (chunk[(ordinal & 32767) >>> 3] & 1 << (ordinal & 7)) !== 0;
  }
  add(ordinal) {
    const key = ordinal >>> 15;
    let chunk = this.chunks.get(key);
    if (!this.owned.has(key)) {
      this.chunks.set(key, chunk = chunk ? chunk.slice() : new Uint8Array(4096)); this.owned.add(key);
    }
    const at = (ordinal & 32767) >>> 3, bit = 1 << (ordinal & 7);
    if (!(chunk[at] & bit)) { chunk[at] |= bit; this.size++; }
  }
  addAll(ordinals) { for (let i = 0; i < ordinals.length; i++) this.add(ordinals[i]); return this; }
  /** Another set which shares the chunks until it changes them. */
  fork() { const set = new OrdinalSet(new Map(this.chunks)); set.size = this.size; return set; }
  /** How many there are from a multiple of 2048 up to `end`. */
  count(from, end) {
    let count = 0;
    for (const [key, chunk] of this.chunks) {
      const start = key * 32768, stop = Math.min(32768, end - start);
      for (let bit = Math.max(0, from - start); bit < stop; bit += 8) {
        let bits = chunk[bit >>> 3];
        if (stop - bit < 8) bits &= (1 << stop - bit) - 1;
        for (; bits; bits &= bits - 1) count++;
      }
    }
    return count;
  }
  *[Symbol.iterator]() {
    for (const key of [...this.chunks.keys()].sort((a, b) => a - b)) {
      const chunk = this.chunks.get(key);
      for (let at = 0; at < 4096; at++) for (let bits = chunk[at], bit = 0; bits; bits >>>= 1, bit++)
        if (bits & 1) yield key * 32768 + 8 * at + bit;
    }
  }
}
export async function readDead(store, dead) {
  const set = new OrdinalSet();
  if (!dead) return set;
  const input = new ByteReader(inflate(readBuffer(await store.read(dead.generation, DEAD, 0, dead.bytes))));
  for (let i = 0, ordinal = 0; i < dead.count; i++) set.add(ordinal += input.integer());
  return set;
}
export const deadStream = dead => ({ generation: dead.generation, stream: DEAD });

/** Finds the ordinal of an identity in one extent. */
export class ExtentIdentities {
  constructor(extent, store, cache) {
    this.extent = extent; this.store = store; this.cache = cache;
    this.key = 'extent:' + extent.generation + ':';
  }
  async read(name, stream, from, size) {
    const key = this.key + name, hit = name !== undefined && this.cache.get(key);
    if (hit) return hit;
    const bytes = readBuffer(await this.store.read(this.extent.generation, stream, from, size));
    return name === undefined ? bytes : this.cache.set(key, bytes) ?? bytes;
  }
  /** The ordinal which `dead` does not hold, or -1. */
  async find(identity, dead) {
    const { extent: { first, stored, inverse } } = this, row = await this.row(identity);
    if (row < 0) return -1;
    const bits = inverse.bits, at = row * bits;
    const from = Math.floor(at / 8), bytes = bits ? await this.read(undefined, INVERSE, from, Math.ceil((at + bits) / 8) - from) : undefined;
    let group = 0;
    if (bits) {
      let value = 0;
      for (let i = bytes.length - 1; i >= 0; i--) value = value * 256 + bytes[i];
      group = Math.floor(value / 2 ** (at % 8)) % 2 ** bits;
    }
    const start = group * EXTENT_GROUP, count = Math.min(EXTENT_GROUP, stored.documents - start);
    const places = stored.ordinalBits ? await this.read(undefined, REMAPPED_DOCUMENT_FILES[2],
      REMAPPED_HEADER_BYTES + start / 8 * stored.ordinalBits, Math.ceil(count * stored.ordinalBits / 8)) : undefined;
    for (let i = 0; i < count; i++)
      if ((places ? unpackOrdinal(places, i, stored.ordinalBits) : 0) === row && !dead.has(first + start + i)) return first + start + i;
    return -1;
  }
  async row(identity) {
    const { extent: { stored, fences } } = this, rows = identityRows(stored);
    if (stored.version === 2) {
      const graph = await this.read('graph', REMAPPED_DOCUMENT_FILES[0], REMAPPED_HEADER_BYTES, stored.directory.bytes - REMAPPED_HEADER_BYTES);
      const scratch = Buffer.allocUnsafe(graph.readUInt16LE(2));
      for (let low = 0, high = rows; low < high;) {
        const middle = Math.floor((low + high) / 2), value = selectIdentity(graph, middle, scratch);
        const order = compareBytes(identity, value, 0, value.length);
        if (!order) return middle;
        if (order < 0) high = middle; else low = middle + 1;
      }
      return -1;
    }
    // The last block, and in it the last page, which begins no later than the identity.
    const directory = new ByteReader(await this.read('fences', FENCES, fences.bytes - fences.directory, fences.directory));
    let from = 0, size = 0, page = -1;
    for (let at = 0, block = 0; directory.at < directory.raw.length; block++) {
      const bytes = directory.integer(), length = directory.integer();
      if (compareBytes(identity, directory.raw, directory.at, directory.at += length) < 0) break;
      from = at; size = bytes; page = block * FENCE_BLOCK - 1; at += bytes;
    }
    if (!size) return -1;
    const block = new ByteReader(await this.read('fences' + from, FENCES, from, size));
    while (block.at < block.raw.length) {
      const length = block.integer();
      if (compareBytes(identity, block.raw, block.at, block.at += length) < 0) break;
      page++;
    }
    const slot = await this.read(undefined, REMAPPED_DOCUMENT_FILES[0], REMAPPED_HEADER_BYTES + 16 * page, 16);
    const first = page * REMAPPED_GROUP_ROWS, raw = slot.readUInt32LE(12);
    const wire = await this.read(undefined, REMAPPED_DOCUMENT_FILES[1], Number(slot.readBigUInt64LE(0)), slot.readUInt32LE(8));
    let row = first, found = -1;
    visitPage(wire, first, Math.min(REMAPPED_GROUP_ROWS, rows - first), raw, (value, length) => {
      if (length === identity.length && !identity.compare(value, 0, length)) found = row;
      row++;
    });
    return found;
  }
}
/** Visit the JSON identities of one stored page. */
export function visitPage(page, first, count, raw, visit) {
  const header = readIdentityPageHeader(page, first, count, raw), body = page.subarray(IDENTITY_PAGE_HEADER_BYTES);
  visitIdentityPage(header.codec ? inflate(body, undefined, raw + 64, Infinity) : body, header, visit);
}

// The base of an index stores its postings in slices of consecutive lists. A slice
// begins at a term, or at an ordinal within the list of one, so a long list can
// span several. Each is replaced on its own, once its share of the changes in the
// runs is large enough. Its revision tells which runs it has absorbed.
export const SLICE_STREAMS = { 'metadata.pages': 'pages', 'metadata.offsets': 'directory',
  'postings.heads': 'heads', 'postings.positions': 'positions' };
export const sliceStream = (id, part) => 'slice-' + id + '.' + part;
export const sliceBytes = ({ pages, directory, heads, positions }) => pages.bytes + directory.bytes + heads.bytes + positions.bytes;
/** Every stream of a base. */
export function baseStreams({ extents, dead, slices }) {
  const streams = [];
  for (const { generation } of extents) for (const stream of EXTENT_STREAMS) streams.push({ generation, stream });
  if (dead) streams.push(deadStream(dead));
  for (const { slice } of slices) for (const part of Object.values(SLICE_STREAMS))
    streams.push({ generation: slice.generation, stream: sliceStream(slice.id, part) });
  for (const { generation, id } of sliceModels(slices)) streams.push({ generation, stream: modelStream(id) });
  return streams;
}
/** The models of the slices, each once. */
export function sliceModels(slices) {
  const models = new Map();
  for (const { slice: { model } } of slices) if (model) models.set(model.generation + '\0' + model.id, model);
  return [...models.values()];
}

const EMPTY = { bytes: 0, sha256: EMPTY_SCORE_SHA256 };
function layout({ documents, vocabulary, blocks, packet, remappedDocuments, pages, directory, heads, positions }) {
  return { format: PACKET_FORMAT, identityEncoding: 'json-string-v1', positions: 'residues',
    integerBlock: 128, postingRows: 256, blockGroupRows: 128,
    pages: { maximumDecodedBytes: 8192, directorySlotBytes: 16 },
    documents, vocabulary, blocks, rootPage: null, lexiconPages: 0, packet, remappedDocuments,
    payload: pages, directory, streams: { heads, positions },
    scores: { format: SCORE_FORMAT, mode: 'literal', order: SCORE_ORDER, entries: 0, rows: blocks,
      headerBytes: 0, entryBytes: 8, valuesSha256: EMPTY_SCORE_SHA256, file: EMPTY },
    metadata: ['blocks.bin', 'lexicon.bin', 'terms.bin', 'documents.bin', 'identities.bin'].map(name =>
      ({ name, virtual: true, firstSlot: 0, pageCount: 0, storedBytes: 0,
        decodedBytes: name === 'documents.bin' ? 16 * documents
          : name === 'identities.bin' ? remappedDocuments.identityBytes : 0 })) };
}
/** The documents of an extent as an index whose postings are elsewhere. */
export function extentManifest({ generation, stored }, analyzer, totalTokens) {
  const { documents, identityBytes } = stored;
  return { generation,
    source: { version: 'paged-fts-1', identityEncoding: 'json-string-v1', positions: 'residues', analyzer,
      documents, totalTokens, vocabulary: 0, blocks: 0, rootPage: null, lexiconPages: 0,
      boundsProfile: { weights: [1, 1], k1: 1.2, b: 0.75 },
      files: { 'documents.bin': 16 * documents, 'identities.bin': identityBytes } },
    layout: { ...layout({ documents, vocabulary: 0, blocks: 0, packet: { sliced: true }, remappedDocuments: stored,
      pages: EMPTY, directory: EMPTY, heads: EMPTY, positions: EMPTY }), sourceManifestSha256: stored.permutation.sha256 } };
}

class SliceBytes extends HybridBytes {
  constructor(store, slice, cache) { super(store, layout({ ...slice, remappedDocuments: { identityBytes: 0 } }), cache); }
  acceptsFormat(format) { return format === PACKET_FORMAT; }
}
const WINDOW_BYTES = 32768, WINDOWS = 6;
/** The last windows read from slices which are visited in order. They serve most
 * ranges, with fewer reads and without an entry in the cache for each list. */
export class ReadWindows {
  // Lists read one after another still use the windows before the current ones,
  // so as many wait until their memory is filled again.
  windows = []; waiting = [];
  find(bytes, file, start, size) {
    const { windows } = this;
    for (let i = 0; i < windows.length; i++) {
      const found = windows[i], at = start - found.start;
      if (found.owner !== bytes || found.file !== file || at < 0 || at + size > found.bytes.length) continue;
      for (; i; i--) windows[i] = windows[i - 1];
      windows[0] = found;
      return found.bytes.subarray(at, at + size);
    }
  }
  async read(owner, file, start, size) {
    const length = Math.min(Math.max(size, WINDOW_BYTES), owner.store.sizes[file] - start);
    const memory = length > WINDOW_BYTES ? undefined :
      this.waiting.length > WINDOWS ? this.waiting.shift() : Buffer.allocUnsafeSlow(WINDOW_BYTES);
    const bytes = readBuffer(await owner.store.read(file, start, length, memory));
    if (bytes.length !== length) throw new Error('Incomplete slice range');
    // Other stores return memory of their own.
    const filled = memory && bytes.buffer === memory.buffer;
    if (memory && !filled) this.waiting.unshift(memory);
    this.windows.unshift({ owner, file, start, bytes, memory: filled ? memory : undefined });
    if (this.windows.length > WINDOWS) {
      const last = this.windows.pop();
      if (last.memory) this.waiting.push(last.memory);
    }
    return bytes.subarray(0, size);
  }
}
class SequentialSliceBytes extends SliceBytes {
  listSpan(start, size, stats) { return this.window('postings.heads', start, size, stats); }
  range(file, start, size, stats, signal) {
    return file === 'postings.positions' ? this.window(file, start, size, stats) : super.range(file, start, size, stats, signal);
  }
  window(file, start, size, stats) {
    const found = this.windows.find(this, file, start, size);
    if (found) { stats.cacheHits++; return found; }
    stats.readCalls++; stats.bytes += Math.max(size, WINDOW_BYTES);
    return this.windows.read(this, file, start, size);
  }
}
class SliceMetadata {
  constructor(bytes, documents) { this.bytes = bytes; this.documents = documents; }
  term(term, stats) { return shardTerm(this.bytes, term, stats); }
  termGroups(stats, check, wanted) { return shardTermGroups(this.bytes, stats, check, wanted); }
  document(ordinal, stats) { return this.documents.metadata.document(ordinal, stats); }
  blockInto(ordinal, output, stats, firstCursor, slots = firstCursor) {
    return firstCursor ? packetStart(this.bytes, ordinal, output, stats, firstCursor, slots)
      : wideBlock(this.bytes, ordinal, output, stats, slots);
  }
}
/** The lists of one slice. `documents` supplies the lengths which they depend on.
 * With `windows`, the slice is read in order. */
export class SliceReader {
  constructor(slice, store, cache, documents, windows) {
    const sizes = { 'scores.bin': 0 };
    for (const [stream, part] of Object.entries(SLICE_STREAMS)) sizes[stream] = slice[part].bytes;
    this.slice = slice; this.manifest = { documents: slice.documents, totalTokens: slice.totalTokens, positions: 'residues' };
    this.bytes = new (windows ? SequentialSliceBytes : SliceBytes)({ sizes, read: (stream, offset, length, memory) =>
      store.read(slice.generation, sliceStream(slice.id, SLICE_STREAMS[stream]), offset, length, memory) }, slice, cache);
    if (windows) this.bytes.windows = windows;
    if (slice.model) this.bytes.model = new SharedModel(store, cache, slice.model);
    this.useDocuments(documents);
  }
  useDocuments(documents) {
    this.documents = documents; this.denseLengths = documents.denseLengths; this.metadata = new SliceMetadata(this.bytes, documents);
    return this;
  }
  /** The same slice in another snapshot. */
  within(documents) { return Object.assign(Object.create(SliceReader.prototype), this).useDocuments(documents); }
  beginQuery() { return { positionBudget: createPositionBudget() }; }
  createCursor(term, stats, query, signal, constant) {
    const cursor = new PacketCursor(this, term, stats, undefined, signal, undefined, constant);
    cursor.positionBudget = query.positionBudget;
    return cursor;
  }
  finishQuery() {}
}
/** The last slice which begins at or before a term, and so holds the end of its list. */
export function sliceOf(slices, term) {
  let low = 1, high = slices.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (slices[middle].first <= term) low = middle + 1; else high = middle;
  }
  return low - 1;
}
/** What a slice adds to the frequency of a term besides its rows. Parts of one
 * list share its counts of obsolete rows, so that only their sum is exact. */
export function adjustment({ adjust }, term) {
  if (adjust) for (const [name, rows] of adjust) if (name === term) return rows;
  return 0;
}
