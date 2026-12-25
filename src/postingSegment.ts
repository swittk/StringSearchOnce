import { inflateRawSync } from 'node:zlib';
import {
  POSTING_INDEX_COMPATIBILITY_VERSION, packPostingPage, releasePostingPage, type PostingBytes,
  type PostingManifest, type PostingPageKind, type PostingPageStore, PostingReadMemory,
} from './postingFormat';
import { completeReads } from './postingCache';
import { deflatePage } from './postingDeflate';
import { PostingRows } from './postingRows';

const pageKinds: readonly PostingPageKind[] = ['directory', 'lexicon', 'descriptors', 'postings', 'ids'];
/** Completed pages are appended in extents of about this size. */
export const postingExtentBytes = 262144;
/** A search inflates and keeps whole pages, so those of an index are smaller than the builder's defaults. */
export const postingSegmentPageSizes = { pageBytes: 16384, metadataPageBytes: 16384 };
/** Nearby pages share one read when the skipped bytes cost less than another request. */
const readGapBytes = 4096;

export interface PostingByteStore {
  /**
   * The result belongs to the caller; an adapter must not keep or reuse its buffer.
   * `target` has `length` bytes: an adapter can fill and return it instead of allocating memory for every read.
   */
  read(generation: string, stream: string, offset: number, length: number, target?: Uint8Array): Promise<Uint8Array>;
}
export interface PostingByteSink {
  /** Offsets of one stream arrive in order, without gaps. The bytes are only valid until the promise settles. */
  write(generation: string, stream: string, offset: number, bytes: Uint8Array): Promise<void>;
}

type PostingPageCounts = readonly [
  documents: number, terms: number, directory: number, lexicon: number, descriptors: number,
  postings: number, ids: number, idsPerPage: number, descriptorsPerPage: number,
];
/**
 * One immutable part of an incremental index, covering updates `first` through
 * `revision`. Its stream holds either a short row list or posting pages
 * followed by a table of their lengths.
 */
export type PostingSegmentEntry = Readonly<{
  generation: string; stream: string; first: number; revision: number;
  /** Distinct IDs, including rows without terms. */
  weight: number;
  /** Stored bytes of the whole stream. */
  bytes: number;
  posting?: Readonly<{ tableOffset: number; counts: PostingPageCounts }>;
}>;

type PageRun = { offsets: Float64Array; lengths: Uint32Array };

/** Posting pages addressed inside one stream; also the page store of its reader. */
export class PostingPageSegment implements PostingPageStore {
  readonly manifest: PostingManifest;
  constructor(
    readonly entry: PostingSegmentEntry, kinds: readonly string[],
    private readonly store: PostingByteStore,
    private readonly pages: ReadonlyMap<PostingPageKind, PageRun>,
    /** Ascending ordinals of rows without terms. */
    readonly empty: Uint32Array
  ) {
    const counts = entry.posting!.counts;
    this.manifest = {
      format: POSTING_INDEX_COMPATIBILITY_VERSION, generation: entry.generation, kinds,
      documents: counts[0], terms: counts[1], directoryPages: counts[2], lexiconPages: counts[3],
      descriptorPages: counts[4], postingPages: counts[5], idPages: counts[6],
      idsPerPage: counts[7], descriptorsPerPage: counts[8],
    };
  }

  static async open(
    entry: PostingSegmentEntry, kinds: readonly string[], store: PostingByteStore
  ): Promise<PostingPageSegment> {
    const { tableOffset } = entry.posting!;
    const stored = await store.read(entry.generation, entry.stream, tableOffset, entry.bytes - tableOffset);
    const raw = inflateRawSync(stored);
    const table = new Uint32Array(raw.byteLength / 4);
    for (let index = 0; index < table.length; index++) table[index] = raw.readUInt32LE(index * 4);
    const extents = table[0]!, emptyCount = table[1]!;
    const counts = entry.posting!.counts;
    const pages = new Map<PostingPageKind, PageRun>();
    let at = 2 + extents * pageKinds.length;
    for (let kind = 0; kind < pageKinds.length; kind++) {
      const lengths = table.subarray(at, at += counts[2 + kind]!);
      pages.set(pageKinds[kind]!, { lengths, offsets: new Float64Array(lengths.length) });
    }
    const next = new Uint32Array(pageKinds.length);
    let offset = 0;
    for (let extent = 0; extent < extents; extent++)
      for (let kind = 0; kind < pageKinds.length; kind++) {
        const run = pages.get(pageKinds[kind]!)!;
        const end = next[kind]! + table[2 + extent * pageKinds.length + kind]!;
        for (let page = next[kind]!; page < end; page++) {
          run.offsets[page] = offset;
          offset += run.lengths[page]!;
        }
        next[kind] = end;
      }
    return new PostingPageSegment(entry, kinds, store, pages, table.slice(at, at + emptyCount));
  }

  /** The same segment read through another store, which can count the traffic of one operation. */
  through(store: PostingByteStore): PostingPageSegment {
    return new PostingPageSegment(this.entry, this.manifest.kinds, store, this.pages, this.empty);
  }
  pageBytes(kind: PostingPageKind, page: number): number {
    return this.pages.get(kind)!.lengths[page]!;
  }

  /** With `memory` the pages are valid until it is used again. */
  async readPages(
    _generation: string, kind: PostingPageKind, pages: readonly number[], memory?: PostingReadMemory
  ): Promise<Map<number, Uint8Array>> {
    const { offsets, lengths } = this.pages.get(kind)!;
    const sorted = [...pages].sort((a, b) => a - b);
    const ranges: { from: number; to: number; offset: number; length: number }[] = [];
    let total = 0;
    for (let from = 0, to = 0; from < sorted.length; from = to) {
      const offset = offsets[sorted[from]!]!;
      let limit = offset;
      do {
        limit = offsets[sorted[to]!]! + lengths[sorted[to]!]!;
        to++;
      } while (to < sorted.length && offsets[sorted[to]!]! - limit <= readGapBytes);
      ranges.push({ from, to, offset, length: limit - offset });
      total += limit - offset;
    }
    const room = memory?.open(total), result = new Map<number, Uint8Array>();
    let used = 0;
    await completeReads(ranges.map(async ({ from, to, offset, length }) => {
      const target = room?.subarray(used, used += length);
      const bytes = await this.store.read(this.entry.generation, this.entry.stream, offset, length, target);
      memory?.add(bytes);
      for (let index = from; index < to; index++) {
        const page = sorted[index]!, at = offsets[page]! - offset;
        result.set(page, bytes.subarray(at, at + lengths[page]!));
      }
    }));
    return result;
  }
}

/** The pending pages of each kind and the extent they are joined in. */
export class PostingWriteMemory {
  readonly pending = pageKinds.map(() => ({ bytes: new Uint8Array(4096), used: 0, pages: 0 }));
  extent = new Uint8Array(0);
}

/** Append builder pages to one stream while holding at most about one extent. */
export class PostingSegmentWriter {
  private readonly pending: PostingWriteMemory['pending'];
  private readonly lengths = pageKinds.map(() => [] as number[]);
  private readonly offsets = pageKinds.map(() => [] as number[]);
  private readonly extents: number[] = [];
  private offset = 0;
  private buffered = 0;
  get bytes(): number { return this.offset + this.buffered; }
  get isWaiting(): boolean { return this.buffered >= postingExtentBytes; }
  constructor(
    private readonly generation: string, private readonly sink: PostingByteSink,
    private readonly memory = new PostingWriteMemory(), private readonly stream = 'segment'
  ) {
    this.pending = memory.pending;
  }

  add(kind: PostingPageKind, bytes: PostingBytes): void {
    const number = pageKinds.indexOf(kind), pending = this.pending[number]!;
    const end = pending.used + bytes.byteLength;
    if (end > pending.bytes.byteLength) {
      const larger = new Uint8Array(2 * end);
      larger.set(pending.bytes.subarray(0, pending.used));
      releasePostingPage(pending.bytes);
      pending.bytes = larger;
    }
    pending.bytes.set(bytes, pending.used);
    pending.used = end;
    pending.pages++;
    this.lengths[number]!.push(bytes.byteLength);
    this.buffered += bytes.byteLength;
  }

  /** Join the pending pages, those of one kind together, with the bytes that follow them. */
  private takeExtent(last = 0): Uint8Array {
    const size = this.buffered + last, { memory } = this;
    if (size > memory.extent.byteLength) {
      releasePostingPage(memory.extent);
      memory.extent = new Uint8Array(Math.max(size, postingExtentBytes * 1.25));
    }
    let at = 0;
    for (let kind = 0; kind < pageKinds.length; kind++) {
      const pending = this.pending[kind]!, lengths = this.lengths[kind]!, offsets = this.offsets[kind]!;
      memory.extent.set(pending.bytes.subarray(0, pending.used), at);
      this.extents.push(pending.pages);
      while (offsets.length < lengths.length) {
        offsets.push(this.offset + at);
        at += lengths[offsets.length - 1]!;
      }
      pending.used = pending.pages = 0;
    }
    this.buffered = 0;
    return memory.extent.subarray(0, size);
  }

  async flush(): Promise<void> {
    const bytes = this.takeExtent();
    const offset = this.offset;
    this.offset += bytes.byteLength;
    await this.sink.write(this.generation, this.stream, offset, bytes);
  }

  /** Write the remaining pages and the length table together. */
  async finish(
    manifest: PostingManifest, first: number, revision: number, empty: readonly number[], store: PostingByteStore
  ): Promise<PostingPageSegment> {
    const tableOffset = this.offset + this.buffered;
    const table: number[] = [this.extents.length / pageKinds.length + 1, empty.length];
    for (const count of this.extents) table.push(count);
    for (const { pages } of this.pending) table.push(pages);
    for (const lengths of this.lengths) for (const length of lengths) table.push(length);
    for (const ordinal of empty) table.push(ordinal);
    const raw = new Uint8Array(table.length * 4);
    const view = new DataView(raw.buffer);
    for (let index = 0; index < table.length; index++) view.setUint32(index * 4, table[index]!, true);
    const packed = deflatePage(raw), bytes = this.takeExtent(packed.byteLength);
    bytes.set(packed, bytes.byteLength - packed.byteLength);
    const size = this.offset + bytes.byteLength;
    await this.sink.write(this.generation, this.stream, this.offset, bytes);
    const entry: PostingSegmentEntry = {
      generation: this.generation, stream: this.stream, first, revision, weight: manifest.documents,
      bytes: size,
      posting: {
        tableOffset,
        counts: [
          manifest.documents, manifest.terms, manifest.directoryPages, manifest.lexiconPages,
          manifest.descriptorPages, manifest.postingPages, manifest.idPages,
          manifest.idsPerPage, manifest.descriptorsPerPage,
        ],
      },
    };
    const pages = new Map<PostingPageKind, PageRun>();
    for (let kind = 0; kind < pageKinds.length; kind++)
      pages.set(pageKinds[kind]!, {
        lengths: Uint32Array.from(this.lengths[kind]!), offsets: Float64Array.from(this.offsets[kind]!),
      });
    return new PostingPageSegment(entry, manifest.kinds, store, pages, Uint32Array.from(empty));
  }
}

/** Write a row list as a whole segment. */
export async function writePostingRows(
  rows: PostingRows, { generation, first, revision }: Pick<PostingSegmentEntry, 'generation' | 'first' | 'revision'>,
  sink: PostingByteSink
): Promise<PostingSegmentEntry> {
  const stored = packPostingPage(rows.packed), bytes = stored.byteLength;
  await sink.write(generation, 'segment', 0, stored);
  return { generation, stream: 'segment', first, revision, weight: rows.length, bytes };
}
export async function openPostingSegment(
  entry: PostingSegmentEntry, kinds: readonly string[], store: PostingByteStore
): Promise<PostingRows | PostingPageSegment> {
  if (entry.posting) return PostingPageSegment.open(entry, kinds, store);
  const raw = inflateRawSync(await store.read(entry.generation, entry.stream, 0, entry.bytes));
  return PostingRows.read(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), entry.weight);
}
