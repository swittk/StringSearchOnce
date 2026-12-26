import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { lowercasePostingText, appendPostingGrams } from './postingText';

/**
 * Compatibility of stored posting pages and their persisted text/key semantics.
 * Change only when existing indexes need rebuilding, independently of package
 * releases and signed-cursor versions.
 */
export const POSTING_INDEX_COMPATIBILITY_VERSION = 1;

/** One selected source name. The index does not inspect arbitrary object fields. */
export type PostingName = { kind: string; text: string };
/** A source row supplied to the offline generation builder. */
export type PostingDocument = { id: string; names: readonly PostingName[] };
/** [page number, byte offset, byte length, ID count, first ordinal, last ordinal]. */
export type PostingChunk = readonly [number, number, number, number, number, number];
/** A singleton needs only its term and ordinal; larger lists use paged descriptors. */
export type PostingTerm = readonly [term: string, ordinal: number] | readonly [
  term: string, count: number, firstDescriptor: number, descriptorCount: number,
  firstOrdinal: number, lastOrdinal: number,
];
/** Inclusive upper term fence for a bounded lexicon page, in UTF-16 comparison order. */
export type PostingDirectoryEntry = readonly [lastTerm: string, lexiconPage: number];
/** Six unsigned 32-bit fields per chunk location, encoded in little-endian order. */
export const POSTING_DESCRIPTOR_BYTES = 6 * Uint32Array.BYTES_PER_ELEMENT;
/** A reader always binds to one immutable generation; it never mixes two builds. */
export type PostingManifest = {
  format: typeof POSTING_INDEX_COMPATIBILITY_VERSION;
  generation: string;
  documents: number;
  terms: number;
  kinds: readonly string[];
  directoryPages: number;
  lexiconPages: number;
  descriptorPages: number;
  postingPages: number;
  idPages: number;
  idsPerPage: number;
  descriptorsPerPage: number;
};
/** A compressed page is binary; the storage adapter owns any transport encoding. */
export type PostingBytes = Uint8Array;
export type PostingPageKind = 'directory' | 'lexicon' | 'descriptors' | 'postings' | 'ids';
/** Fetch only explicitly named pages from one private, immutable generation. */
export interface PostingPageStore {
  readPages(
    generation: string,
    kind: PostingPageKind,
    pages: readonly number[],
    /** Room for the stored bytes, used by segments of an incremental index. Other stores can ignore it. */
    memory?: PostingReadMemory
  ): Promise<ReadonlyMap<number, PostingBytes>>;
}
/** Persist one encoded page into an unpublished generation owned by the caller. */
export interface PostingPageSink {
  writePage(generation: string, kind: PostingPageKind, page: number, bytes: PostingBytes): Promise<void>;
}
/** Everything produced by a build, before publication. No source rows are stored here. */
export type BuiltPostingGeneration = {
  manifest: PostingManifest;
  pages: ReadonlyMap<PostingPageKind, readonly PostingBytes[]>;
};

/** Lowercase NFC text, normalize final sigma, and retain accents and combining marks. */
export function foldPostingText(text: string): string {
  return lowercasePostingText(text.normalize('NFC')).normalize('NFC').trim();
}
/** Bytewise ASCII object-ID order; never use language collation for posting ordinals. */
export function comparePostingIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
/** Escape a kind through JSON so arbitrary registered field priorities cannot collide. */
export function postingNameKey(kind: string, text: string): string {
  return 'n' + JSON.stringify(kind) + '|' + text;
}
/** Build all overlapping code-point grams, preserving surrogate pairs and combining marks. */
export function postingGrams(text: string, width: number): string[] {
  const values = new Set<string>();
  appendPostingGrams(values, Array.from(text), width);
  return [...values];
}
/** Encode a strictly increasing list as unsigned delta-varints. */
export function encodePostingIds(ids: ArrayLike<number>): Uint8Array {
  const bytes = new Uint8Array(ids.length * 5);
  return bytes.slice(0, writePostingIds(ids, bytes));
}
/** Encode a range of IDs into a buffer with room for five bytes each, and return the used length. */
export function writePostingIds(ids: ArrayLike<number>, bytes: Uint8Array, start = 0, end = ids.length): number {
  let previous = 0, used = 0;
  for (let i = start; i < end; i++) {
    const id = ids[i]!;
    if (!Number.isSafeInteger(id) || id < 0 || id > 0xffffffff || (i > start && id <= previous))
      throw new Error('POSTING_IDS_NOT_ORDERED');
    let delta = id - previous;
    while (delta >= 128) {
      bytes[used++] = (delta & 127) | 128;
      delta = Math.floor(delta / 128);
    }
    bytes[used++] = delta;
    previous = id;
  }
  return used;
}
/** Decode only one bounded chunk, rejecting truncated, oversized and unordered values. */
export function decodePostingIds(bytes: Uint8Array, count: number, documents: number): Uint32Array {
  if (!Number.isSafeInteger(count) || count < 1 || count > 4096)
    throw new Error('POSTING_CHUNK_COUNT');
  const result = new Uint32Array(count);
  readPostingIds(bytes, 0, bytes.length, count, documents, result, 0);
  return result;
}
/** Decode the chunk stored in `bytes` from `offset` to `end` into `target` from `at` on. */
export function readPostingIds(
  bytes: Uint8Array, offset: number, end: number, count: number, documents: number,
  target: Uint32Array, at: number
): void {
  let prior = 0;
  for (let i = 0; i < count; i++) {
    let delta = 0,
      shift = 0,
      last: number;
    do {
      if (offset >= end || shift > 28) throw new Error('POSTING_VARINT_INVALID');
      last = bytes[offset++]!;
      delta += (last & 127) * 2 ** shift;
      shift += 7;
    } while (last & 128);
    const id = prior + delta;
    if (id >= documents || (i > 0 && id <= prior)) throw new Error('POSTING_ID_INVALID');
    target[at + i] = id;
    prior = id;
  }
  if (offset !== end) throw new Error('POSTING_CHUNK_TRAILING_BYTES');
}
/** Compress a bounded page once at build time. */
export function packPostingPage(bytes: Uint8Array): PostingBytes {
  const packed = deflateRawSync(bytes, { chunkSize: Math.min(16384, bytes.byteLength) + 64 }), exact = Uint8Array.from(packed);
  releasePostingPage(packed);
  return exact;
}
/** The reader calls this on a page-cache miss, not once per query. */
export function unpackPostingPage(value: PostingBytes, maxBytes: number): Uint8Array {
  const raw = inflatePostingPage(value, maxBytes, 16384), exact = Uint8Array.from(raw);
  releasePostingPage(raw);
  return exact;
}
/** The same bytes in a larger buffer. A page of at most the usual size needs only that one. */
export function inflatePostingPage(value: PostingBytes, maxBytes: number, usualBytes: number): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength > Math.max(3, maxBytes * 2))
    throw new Error('POSTING_PAGE_INVALID');
  const raw = inflateRawSync(value, { maxOutputLength: maxBytes, chunkSize: Math.min(usualBytes, 8 * value.byteLength + 64) });
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}
/**
 * Free a page that nothing uses any more. Engines cannot see how much memory
 * a dropped page holds until they collect it, so a long merge would let them
 * pile up. Runtimes without `transfer` collect them later. Smaller pages can
 * share the pool of `Buffer`.
 */
export function releasePostingPage(bytes: ArrayBufferView): void {
  const { buffer } = bytes as { buffer: ArrayBufferLike & { transfer?: (size: number) => unknown } };
  if (buffer.byteLength > Buffer.poolSize) buffer.transfer?.(0);
}

/** Encode a bounded page of chunk locations separately from the term dictionary. */
export function encodePostingDescriptors(chunks: readonly PostingChunk[]): Uint8Array {
  const bytes = new Uint8Array(chunks.length * POSTING_DESCRIPTOR_BYTES);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < chunks.length; index++)
    for (let field = 0; field < 6; field++)
      view.setUint32(index * POSTING_DESCRIPTOR_BYTES + field * 4, chunks[index]![field]!, true);
  return bytes;
}
/** Read one chunk location without materializing the rest of a hot term's directory. */
export function postingDescriptorAt(bytes: Uint8Array, index: number): PostingChunk {
  const offset = index * POSTING_DESCRIPTOR_BYTES;
  return [
    uint32At(bytes, offset), uint32At(bytes, offset + 4), uint32At(bytes, offset + 8),
    uint32At(bytes, offset + 12), uint32At(bytes, offset + 16), uint32At(bytes, offset + 20),
  ];
}
/** A little-endian number, without a view object per page. */
export function uint32At(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | bytes[at + 1]! << 8 | bytes[at + 2]! << 16) + bytes[at + 3]! * 0x1000000;
}

/** Holds the stored bytes of one group of pages after another. */
export class PostingReadMemory {
  private bytes = new Uint8Array(0);
  private reads: Uint8Array[] = [];
  /** Room for the next group. The previous one is no longer used. */
  open(size: number): Uint8Array {
    // Adapters may still allocate, or return part of a larger buffer that a driver shares.
    for (const read of this.reads)
      if (read.buffer !== this.bytes.buffer && read.byteLength === read.buffer.byteLength) releasePostingPage(read);
    this.reads = [];
    if (this.bytes.length < size) this.bytes = new Uint8Array(size);
    return this.bytes;
  }
  add(read: Uint8Array): void { this.reads.push(read); }
}
