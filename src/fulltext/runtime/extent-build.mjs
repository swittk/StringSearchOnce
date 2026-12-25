import { join } from 'node:path';
import { openSync, closeSync } from 'node:fs';
import { deflate } from './raw-deflate.mjs';
import { readBuffer } from './query-pages.mjs';
import { ByteReader, ByteWriter } from './run-bytes.mjs';
import { IdentityWalk } from './identity-graph.mjs';
import { writeRemappedDocuments } from './remapped-document-build.mjs';
import { ReorderingFiles } from './reordering-build-io.mjs';
import { BufferedWriter, readAt, writeAll } from './paged-storage.mjs';
import { upload } from './build-index.mjs';
import {
  REMAPPED_DOCUMENT_FILES, REMAPPED_GROUP_ROWS, REMAPPED_HEADER_BYTES, identityRows, ordinalBits,
  packOrdinals, unpackOrdinal,
} from './compact-original-identities.mjs';
import {
  PACKED_DOCUMENT_LENGTH_FILE, PACKED_DOCUMENT_LENGTH_ENCODING, PACKED_DOCUMENT_LENGTH_ROWS,
  encodePackedDocumentLengthPage, packedDocumentLengthDirectory, decodePackedDocumentLengthPage,
} from './packed-document-lengths-codec.mjs';
import {
  EXTENT_GROUP, EXTENT_STREAMS, INVERSE, FENCES, DEAD, FENCE_BLOCK, alignOrdinal, compareBytes,
  visitPage,
} from './extents.mjs';

const SPAN = 131072, CHUNK_ROWS = 32 * REMAPPED_GROUP_ROWS;
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

export async function writeDead(set, generation, output) {
  if (!set.size) return null;
  const out = new ByteWriter();
  let last = 0;
  for (const ordinal of set) { out.integer(ordinal - last); last = ordinal; }
  const bytes = deflate(out.used());
  await output.write(generation, DEAD, 0, bytes);
  return { generation, bytes: bytes.length, count: set.size };
}

// ---- Reading ----

async function readStream(store, generation, stream, bytes, check) {
  const all = Buffer.allocUnsafeSlow(bytes);
  for (let at = 0; at < bytes; at += SPAN) {
    check();
    readBuffer(await store.read(generation, stream, at, Math.min(SPAN, bytes - at))).copy(all, at);
  }
  check();
  return all;
}

/** Lengths for a compaction step, read in pages when they are needed. At most
 * `limit` bytes stay in memory; scratch keeps the others. `get` returns a promise
 * for the first length of a page, and `at` serves every page read before. */
export class LengthPages {
  constructor(extents, store, directory, check, limit = 16 * 1024 * 1024) {
    this.extents = extents; this.store = store; this.check = check; this.path = join(directory, 'lengths.bin');
    this.limit = limit; this.pages = new Map(); this.kept = new Map(); this.bytes = 0; this.size = 0;
    this.directories = new Map(); this.tails = []; this.enabled = true;
  }
  /** Lengths of the ordinals after the extents. */
  addTail(first, lengths) { this.tails.push({ first, lengths }); }
  readEncodedLength(ordinal) { return this.get(ordinal); }
  get(ordinal) {
    const page = this.pages.get(Math.floor(ordinal / 4096));
    if (page) return page[ordinal % 4096];
    return this.at(ordinal) ?? this.load(ordinal);
  }
  at(ordinal) {
    const number = Math.floor(ordinal / 4096), page = this.pages.get(number);
    if (page) return page[ordinal % 4096];
    const kept = this.kept.get(number);
    if (!kept) return;
    const bytes = readAt(this.file, kept.at, 4 * kept.rows);
    return this.keep(number, kept.rows, row => bytes.readUInt32LE(4 * row))[ordinal % 4096];
  }
  /** Use one, two or four bytes per length. */
  keep(number, rows, value) {
    let largest = 0;
    for (let row = 0; row < rows; row++) largest = Math.max(largest, value(row));
    const page = largest < 256 ? new Uint8Array(rows) : largest < 65536 ? new Uint16Array(rows) : new Uint32Array(rows);
    for (let row = 0; row < rows; row++) page[row] = value(row);
    this.pages.set(number, page); this.bytes += page.byteLength;
    while (this.bytes > this.limit) {
      const [oldest, old] = this.pages.entries().next().value;
      this.pages.delete(oldest); this.bytes -= old.byteLength;
      if (!this.kept.has(oldest)) {
        this.file ??= openSync(this.path, 'w+');
        const out = Buffer.allocUnsafe(4 * old.length);
        for (let row = 0; row < old.length; row++) out.writeUInt32LE(old[row], 4 * row);
        writeAll(this.file, out, this.size);
        this.kept.set(oldest, { at: this.size, rows: old.length }); this.size += out.length;
      }
    }
    return page;
  }
  async load(ordinal) {
    this.check();
    const number = Math.floor(ordinal / 4096), first = 4096 * number, values = new Uint32Array(4096);
    for (const extent of this.extents) {
      const { stored } = extent, from = Math.max(first, extent.first), end = Math.min(first + 4096, extent.first + stored.documents);
      if (from >= end) continue;
      await this.readPages(extent, (from - extent.first) / PACKED_DOCUMENT_LENGTH_ROWS, Math.ceil((end - extent.first) / PACKED_DOCUMENT_LENGTH_ROWS),
        (row, length) => { values[extent.first + row - first] = length; });
    }
    for (const { first: start, lengths } of this.tails)
      for (let i = Math.max(start, first), end = Math.min(start + lengths.length, first + 4096); i < end; i++) values[i - first] = lengths[i - start];
    if (!this.pages.has(number)) this.keep(number, 4096, row => values[row]);
    return this.at(ordinal);
  }
  async readPages(extent, from, end, visit) {
    const { generation, stored } = extent;
    let directory = this.directories.get(extent);
    if (!directory) {
      const pages = Math.ceil(stored.documents / PACKED_DOCUMENT_LENGTH_ROWS);
      directory = readStream({ read: (g, stream, at, size) => this.store.read(g, stream, 32 + at, size) },
        generation, PACKED_DOCUMENT_LENGTH_FILE, 4 * (pages + 1), this.check);
      this.directories.set(extent, directory);
    }
    directory = await directory; this.check();
    const start = directory.readUInt32LE(4 * from), size = directory.readUInt32LE(4 * end) - start;
    const bytes = readBuffer(await this.store.read(generation, PACKED_DOCUMENT_LENGTH_FILE, start, size)), out = Buffer.allocUnsafe(4 * PACKED_DOCUMENT_LENGTH_ROWS);
    this.check();
    for (let page = from; page < end; page++) {
      const rows = Math.min(PACKED_DOCUMENT_LENGTH_ROWS, stored.documents - page * PACKED_DOCUMENT_LENGTH_ROWS);
      decodePackedDocumentLengthPage(bytes.subarray(directory.readUInt32LE(4 * page) - start, directory.readUInt32LE(4 * page + 4) - start), rows, out);
      for (let row = 0; row < rows; row++) visit(page * PACKED_DOCUMENT_LENGTH_ROWS + row, out.readUInt32LE(4 * row));
    }
  }
  close() { if (this.file !== undefined) closeSync(this.file); }
}

/** Visit the identity rows of the ordinals of an extent, in chunks which are overwritten. */
async function* readPlaces(store, { generation, stored }, check) {
  const { documents, ordinalBits: bits } = stored, chunk = new Uint32Array(Math.min(documents, CHUNK_ROWS));
  for (let first = 0; first < documents; first += CHUNK_ROWS) {
    check();
    const places = chunk.subarray(0, Math.min(CHUNK_ROWS, documents - first));
    places.fill(0);
    if (bits) {
      const bytes = readBuffer(await store.read(generation, REMAPPED_DOCUMENT_FILES[2],
        REMAPPED_HEADER_BYTES + first / 8 * bits, Math.ceil(places.length * bits / 8)));
      for (let i = 0; i < places.length; i++) places[i] = unpackOrdinal(bytes, i, bits);
    }
    yield { first, places };
  }
}
/** Identities one after another. Those taken stay valid until the next is added. */
class IdentityBlock {
  constructor(rows) { this.offsets = new Uint32Array(rows + 1); this.writer = new ByteWriter(16 * rows); this.first = this.rows = 0; }
  add(bytes, from, end) { this.writer.copy(bytes, from, end); this.offsets[++this.rows] = this.writer.at; }
  get full() { return this.rows === this.offsets.length - 1; }
  take() {
    const { first, rows, offsets, writer } = this, identities = writer.used();
    this.first += rows; this.rows = writer.at = 0;
    return { first, identities, offsets: offsets.subarray(0, rows + 1) };
  }
}
/** Read the stored JSON identities in order, in blocks which are overwritten. */
async function* readIdentities(store, { generation, stored }, check) {
  const rows = identityRows(stored), block = new IdentityBlock(REMAPPED_GROUP_ROWS);
  if (stored.version === 2) {
    const directory = await readStream(store, generation, REMAPPED_DOCUMENT_FILES[0], stored.directory.bytes, check);
    const walk = new IdentityWalk(directory.subarray(REMAPPED_HEADER_BYTES));
    for (let row = 0; row < rows; row++) {
      walk.next(); block.add(walk.path, 0, walk.level);
      if (block.full || row === rows - 1) { check(); yield block.take(); }
    }
    return;
  }
  // Pages follow one another, so each range begins where the last one ended.
  let slots = Buffer.alloc(0), slot = 0, from = 0, bytes = Buffer.alloc(0);
  for (let first = 0; first < rows; first += REMAPPED_GROUP_ROWS, slot += 16) {
    check();
    if (slot === slots.length) {
      const at = REMAPPED_HEADER_BYTES + first / REMAPPED_GROUP_ROWS * 16;
      slots = readBuffer(await store.read(generation, REMAPPED_DOCUMENT_FILES[0], at, Math.min(65536, stored.directory.bytes - at))); slot = 0;
      check();
    }
    const offset = Number(slots.readBigUInt64LE(slot)), size = slots.readUInt32LE(slot + 8), raw = slots.readUInt32LE(slot + 12);
    if (offset < from || offset + size > from + bytes.length) {
      from = offset;
      bytes = readBuffer(await store.read(generation, REMAPPED_DOCUMENT_FILES[1], from,
        Math.max(size, Math.min(SPAN, stored.payload.bytes - from))));
      check();
    }
    visitPage(bytes.subarray(offset - from, offset - from + size), first, Math.min(REMAPPED_GROUP_ROWS, rows - first), raw,
      (identity, length) => block.add(identity, 0, length));
    yield block.take();
  }
}
/** Read the groups of the identity rows in order. */
class InverseReader {
  constructor(store, { generation, stored, inverse }) {
    this.store = store; this.generation = generation; this.bits = inverse.bits; this.rows = identityRows(stored); this.row = 0; this.first = 0; this.count = 0;
  }
  next() {
    const { bits, row } = this;
    if (!bits) { this.row++; return 0; }
    if (row === this.first + this.count) return this.load();
    this.row++;
    return unpackOrdinal(this.bytes, row - this.first, bits);
  }
  async load() {
    this.first += this.count; this.count = Math.min(CHUNK_ROWS, this.rows - this.first);
    this.bytes = readBuffer(await this.store.read(this.generation, INVERSE, this.first / 8 * this.bits, Math.ceil(this.count * this.bits / 8)));
    return this.next();
  }
}

// ---- Writing ----

/** The identities of an extent in byte order, in scratch, with the group of each. */
class IdentityFile {
  constructor(directory) {
    this.fd = openSync(join(directory, 'identities.tmp'), 'w+'); this.out = new BufferedWriter(this.fd);
    this.rows = this.bytes = this.size = 0; this.entry = new ByteWriter(256);
  }
  add(identity, from, end, group) {
    const { entry } = this;
    entry.at = 0; entry.integer(end - from); entry.integer(group); entry.copy(identity, from, end);
    this.out.write(entry.used());
    this.size += entry.at; this.bytes += end - from; this.rows++;
  }
  *chunks() {
    this.out.flush();
    const block = new IdentityBlock(CHUNK_ROWS), groups = new Uint32Array(CHUNK_ROWS);
    const { fd, size } = this;
    let from = 0, input = new ByteReader(Buffer.alloc(0));
    for (let row = 0; row < this.rows; row++) {
      if (input.raw.length - input.at < 16 && from + input.at < this.size) refill(16);
      const start = input.at, length = input.integer();
      groups[block.rows] = input.integer();
      if (input.at + length > input.raw.length) { input.at = start; refill(length + 16); input.integer(); input.integer(); }
      block.add(input.raw, input.at, input.at += length);
      if (block.full) yield { ...block.take(), groups };
    }
    if (block.rows) yield { ...block.take(), groups };
    function refill(least) {
      from += input.at;
      input = new ByteReader(readAt(fd, from, Math.min(size - from, Math.max(least, SPAN))));
    }
  }
  close() { closeSync(this.fd); }
}
/** Write an extent. `identities` is an IdentityFile, `places` yields the identity
 * row of each ordinal in chunks, and `lengths` yields its pages of lengths. */
export async function writeExtent(context, { first, documents, identities, places, lengths }) {
  const { generation, budget, output, check } = context, directory = join(context.owned, 'extent');
  const files = new ReorderingFiles(directory, EXTENT_STREAMS, budget), { rows, bytes } = identities;
  const bits = ordinalBits(Math.ceil(documents / EXTENT_GROUP));
  let written, pins, fences;
  try {
    written = await writeRemappedDocuments({ mirror: { rows, bytes, chunks: () => identities.chunks() },
      permutation: { documents, chunks: places }, files, budget, check });
    for (const { offsets, groups } of identities.chunks())
      files.write(INVERSE, packOrdinals(groups.subarray(0, offsets.length - 1), bits));
    fences = writeFences(identities, written.remappedDocuments.version, files);
    const pages = [], sizes = [];
    for await (const page of lengths()) { pages.push(page); sizes.push(page.length); }
    files.write(PACKED_DOCUMENT_LENGTH_FILE, packedDocumentLengthDirectory(documents, sizes));
    for (const page of pages) files.write(PACKED_DOCUMENT_LENGTH_FILE, page);
    pins = files.pins(); files.finish();
  } finally { files.close(); }
  await upload(directory, EXTENT_STREAMS, pins, generation, output, check);
  return { generation, first, stored: { ...written.remappedDocuments,
    lengths: { encoding: PACKED_DOCUMENT_LENGTH_ENCODING, file: pins[PACKED_DOCUMENT_LENGTH_FILE] } },
    inverse: { bits, bytes: pins[INVERSE].bytes }, fences };
}
/** The first identity of every page, in blocks, then the size and first identity of each block. */
function writeFences(identities, version, files) {
  const directory = new ByteWriter(), block = new ByteWriter(), first = new ByteWriter(256);
  let bytes = 0, count = 0;
  const end = () => {
    directory.integer(block.at); directory.integer(first.at); directory.copy(first.raw, 0, first.at);
    files.write(FENCES, Buffer.from(block.used())); bytes += block.at; block.at = 0;
  };
  // A graph finds its rows by itself.
  if (version === 1) for (const { identities: values, offsets } of identities.chunks())
    for (let row = 0; row + 1 < offsets.length; row += REMAPPED_GROUP_ROWS) {
      const from = offsets[row], to = offsets[row + 1];
      if (count++ % FENCE_BLOCK === 0) { if (block.at) end(); first.at = 0; first.copy(values, from, to); }
      block.integer(to - from); block.copy(values, from, to);
    }
  if (block.at) end();
  files.write(FENCES, Buffer.from(directory.used()));
  return { bytes: bytes + directory.at, directory: directory.at };
}
function* encodeLengths(lengths) {
  const rows = PACKED_DOCUMENT_LENGTH_ROWS, page = Buffer.allocUnsafe(6 * rows);
  for (let first = 0; first < lengths.length; first += rows) {
    const count = Math.min(rows, lengths.length - first);
    // The caller keeps all pages, so give it only the bytes they use.
    yield Buffer.from(page.subarray(0, encodePackedDocumentLengthPage(page, first, count, row => lengths[row])));
  }
}

/** The documents of a new index, from the files of a bulk build. */
export async function createExtent(context, store, { generation, stored }) {
  const { check, owned } = context, { documents } = stored, rows = identityRows(stored);
  const groups = new Uint32Array(rows), extent = { generation, stored }, identities = new IdentityFile(owned);
  try {
    for await (const { first, places } of readPlaces(store, extent, check))
      for (let i = 0; i < places.length; i++) groups[places[i]] = Math.floor((first + i) / EXTENT_GROUP);
    let row = 0;
    const last = new ByteWriter(256);
    for await (const { identities: values, offsets } of readIdentities(store, extent, check))
      for (let i = 1; i < offsets.length; i++) {
        const from = offsets[i - 1], end = offsets[i];
        if (row && compareBytes(last.used(), values, from, end) >= 0)
          throw new RangeError('reorderingBytes is too small to sort the identities, or two documents have the same');
        last.at = 0; last.copy(values, from, end);
        identities.add(values, from, end, groups[row++]);
      }
    const lengths = new LengthPages([], store, owned, check), pages = Math.ceil(documents / PACKED_DOCUMENT_LENGTH_ROWS);
    let totalTokens = 0;
    return { extent: await writeExtent(context, { first: 0, documents, identities,
      async *places() { for await (const chunk of readPlaces(store, extent, check)) yield chunk.places; },
      async *lengths() {
        for (let page = 0; page < pages; page += 8) {
          const values = [];
          await lengths.readPages(extent, page, Math.min(pages, page + 8), (_, length) => { values.push(length); totalTokens += length; });
          yield* encodeLengths(values);
        }
      } }), totalTokens };
  } finally { identities.close(); }
}

/** Merge consecutive extents with new documents, sorted by identity, which have
 * the ordinals before `end`. `lengths` are those of all new ordinals, from the
 * end of the extents. Dead ordinals lose their identities. */
export async function mergeExtents(context, store, { extents, fresh, lengths, end, dead }) {
  const { check, owned } = context, first = extents[0]?.first ?? alignOrdinal(end - lengths.length), from = end - lengths.length;
  const identities = new IdentityFile(owned), sources = [];
  try {
    for (const extent of extents) {
      // Mark the rows of live ordinals. New rows follow from the few which
      // are left out or come in between, unless the extent is a small one.
      const live = new Uint8Array(Math.ceil(identityRows(extent.stored) / 8));
      for await (const { first: start, places } of readPlaces(store, extent, check))
        for (let i = 0; i < places.length; i++) if (!dead.has(extent.first + start + i)) live[places[i] >>> 3] |= 1 << (places[i] & 7);
      const source = { extent, live, shift: (extent.first - first) / EXTENT_GROUP, row: -1, stream: readIdentities(store, extent, check),
        inverse: new InverseReader(store, extent), moves: [], steps: [], moved: 0 };
      await advance(source); sources.push(source);
    }
    let next = 0, work = 0;
    for (;;) {
      let least;
      for (const source of sources) if (source.block && (!least || compareBytes(least.block.identities.subarray(least.from, least.end),
        source.block.identities, source.from, source.end) > 0)) least = source;
      if (next < fresh.length && (!least || compareBytes(fresh[next].key, least.block.identities, least.from, least.end) <= 0)) {
        const document = fresh[next++];
        document.row = identities.rows;
        identities.add(document.key, 0, document.key.length, Math.floor((document.ordinal - first) / EXTENT_GROUP));
      } else {
        if (!least) break;
        // Remember where the distance to the new row changes.
        const move = identities.rows - least.row;
        if (move !== least.moved || !least.moves.length) { least.moves.push(least.row); least.steps.push(move); least.moved = move; }
        identities.add(least.block.identities, least.from, least.end, least.group + least.shift);
        const pending = advance(least);
        if (pending) await pending;
      }
      if ((++work & 16383) === 0) { await nextTurn(); check(); }
    }
    // An index without documents has one unused identity.
    if (!identities.rows) identities.add(Buffer.from('""'), 0, 2, 0);
    const order = fresh.slice().sort((a, b) => a.ordinal - b.ordinal), documents = end - first;
    return await writeExtent(context, { first, documents, identities,
      async *places() {
        // Chunks hold complete groups, except the last.
        let chunk = new Uint32Array(CHUNK_ROWS), at = 0, ordinal = first, taken = 0;
        const put = function* (row) {
          chunk[at++] = row; ordinal++;
          if (at === CHUNK_ROWS) { yield chunk; chunk = new Uint32Array(CHUNK_ROWS); at = 0; }
        };
        for (const { extent, moves, steps } of sources) {
          while (ordinal < extent.first) yield* put(0);
          for await (const { places } of readPlaces(store, extent, check)) for (let i = 0; i < places.length; i++) {
            const row = places[i];
            yield* put(dead.has(ordinal) ? 0 : row + steps[lastBefore(moves, row)]);
          }
        }
        while (ordinal < end) yield* put(taken < order.length && order[taken].ordinal === ordinal ? order[taken++].row : 0);
        if (at) yield chunk.subarray(0, at);
      },
      async *lengths() {
        const reader = new LengthPages([], store, owned, check);
        let values = [], ordinal = first;
        const flush = function* (all) {
          const whole = all ? values.length : values.length - values.length % PACKED_DOCUMENT_LENGTH_ROWS;
          yield* encodeLengths(values.slice(0, whole)); values = values.slice(whole);
        };
        for (const { extent } of sources) {
          for (; ordinal < extent.first; ordinal++) values.push(1);
          const pages = Math.ceil(extent.stored.documents / PACKED_DOCUMENT_LENGTH_ROWS);
          for (let page = 0; page < pages; page += 8) {
            await reader.readPages(extent, page, Math.min(pages, page + 8), (_, length) => { values.push(length); ordinal++; });
            yield* flush(false);
          }
        }
        for (; ordinal < from; ordinal++) values.push(1);
        for (const length of lengths) values.push(length);
        yield* flush(true);
      } });
  } finally { identities.close(); }
}
function lastBefore(values, value) {
  let low = 0, high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] <= value) low = middle + 1; else high = middle;
  }
  return low - 1;
}
/** Go to the next live identity. Returns a promise only to read. */
function advance(source) {
  for (;;) {
    if (!source.block || ++source.at >= source.block.offsets.length) return load(source);
    const group = source.inverse.next();
    if (typeof group !== 'number') return finish(source, group);
    if (take(source, group)) return;
  }
}
function take(source, group) {
  const row = ++source.row;
  if (!(source.live[row >>> 3] & 1 << (row & 7))) return false;
  source.group = group; source.from = source.block.offsets[source.at - 1]; source.end = source.block.offsets[source.at];
  return true;
}
async function finish(source, group) { if (!take(source, await group)) await advance(source); }
async function load(source) {
  source.block = (await source.stream.next()).value; source.at = 0;
  if (source.block) await advance(source);
}
