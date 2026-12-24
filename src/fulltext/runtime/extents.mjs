import { inflate } from './raw-deflate.mjs';
import { readBuffer } from './byte-view.mjs';
import { ByteReader } from './run-bytes.mjs';
import { selectIdentity } from './identity-graph.mjs';
import { REMAPPED_DOCUMENT_FILES, REMAPPED_GROUP_ROWS, REMAPPED_HEADER_BYTES, IDENTITY_PAGE_HEADER_BYTES,
  identityRows, unpackOrdinal, readIdentityPageHeader, visitIdentityPage,
} from './compact-original-identities.mjs';
import { PACKED_DOCUMENT_LENGTH_FILE } from './packed-document-lengths-codec.mjs';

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
