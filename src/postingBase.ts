import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import {
  buildOrderedPostings, type BuildOrderedPostingOptions,
} from './buildPostingGenerationFromOrderedDocuments';
import { PostingPageBuilder } from './postingBuildPages';
import {
  POSTING_DESCRIPTOR_BYTES, packPostingPage, uint32At, type PostingDocument, type PostingManifest,
  type PostingPageKind, type PostingPageStore,
} from './postingFormat';
import { completeReads, type PostingLexiconPage } from './postingCache';
import {
  IdQueue, InputQueue, Pace, PageInput, compareId, compareTerm, dropped, mergeTerms, postingCodes, postingText, type PostingMergeMemory,
  type PostingMergeStore,
} from './postingMerge';
import type { PostingReadMemory } from './postingFormat';
import {
  PostingPageSegment, PostingSegmentWriter, PostingWriteMemory, postingExtentBytes,
  postingSegmentPageSizes, type PostingByteSink, type PostingByteStore, type PostingSegmentEntry,
} from './postingSegment';

/** The IDs from `first` up to the next slice. */
export type PostingIdSliceEntry = Readonly<{ first: string; entry: PostingSegmentEntry }>;
/** The complete posting lists of the terms from `first` up to the next slice. */
export type PostingSliceEntry = Readonly<{
  first: string; entry: PostingSegmentEntry;
  /** The numbered segments up to this revision were taken in. */
  revision: number;
  /** The numbering its ordinals were written in. */
  numbering: number;
  postings: number;
  /** Postings of the later numbered segments among its terms. */
  pending: number;
}>;
/**
 * The oldest rows of an index: their IDs in slices, and the lists of their terms
 * in others. Segments are numbered first, which rewrites the slices of IDs that
 * gain or lose rows. Each slice of lists takes them in when that is worthwhile
 * for itself; until then a map translates its ordinals.
 */
export type PostingBaseEntry = Readonly<{
  /** Of the step which wrote this entry. */
  generation: string;
  /** Rows of the segments up to `revision` have ordinals. */
  revision: number;
  /** Segments up to this revision are not needed any more: no slice lacks postings of them. */
  complete: number;
  /** The revision which last changed ordinals of earlier rows. */
  numbering: number;
  ids: readonly PostingIdSliceEntry[];
  slices: readonly PostingSliceEntry[];
  /** How earlier numberings and the rows of segments that some slice did not take in are numbered now. */
  numbers?: Readonly<{ generation: string; bytes: number }>;
}>;
export type PostingBaseReference = Readonly<{ generation: string; bytes: number; sha256: string }>;
export type PostingBaseStream = Readonly<{ generation: string; stream: string }>;

/** Every stream of a base. */
export function postingBaseStreams({ generation, ids, numbers, slices }: PostingBaseEntry): PostingBaseStream[] {
  const streams: PostingBaseStream[] = [{ generation, stream: 'base' }];
  for (const { entry: { generation, stream } } of [...ids, ...slices]) streams.push({ generation, stream });
  if (numbers) streams.push({ generation: numbers.generation, stream: 'numbers' });
  return streams;
}
export function postingBaseBytes({ ids, numbers, slices }: PostingBaseEntry): number {
  return [...ids, ...slices].reduce((sum, { entry }) => sum + entry.bytes, numbers?.bytes ?? 0);
}
/** An update refers to this entry, so its own writes do not grow with the number of slices. */
export async function writePostingBase(entry: PostingBaseEntry, sink: PostingByteSink): Promise<PostingBaseReference> {
  const { generation } = entry, stored = packPostingPage(new TextEncoder().encode(JSON.stringify(entry)));
  await sink.write(generation, 'base', 0, stored);
  return { generation, bytes: stored.byteLength, sha256: createHash('sha256').update(stored).digest('hex') };
}
export async function readPostingBase({ generation, bytes, sha256 }: PostingBaseReference, store: PostingByteStore): Promise<PostingBaseEntry> {
  const stored = await store.read(generation, 'base', 0, bytes);
  if (createHash('sha256').update(stored).digest('hex') !== sha256) throw new Error('POSTING_INDEX_ROOT_INVALID');
  return JSON.parse(inflateRawSync(stored).toString('utf8')) as PostingBaseEntry;
}

const defaultSliceBytes = 4194304;
/** Rows of one slice of IDs. */
const idSliceRows = 65536;
/** Up to which revision segments can go once a slice was written or others were numbered. */
function completeRevision({ slices, revision, complete }: Pick<PostingBaseEntry, 'slices' | 'revision' | 'complete'>): number {
  if (!slices.length) return complete;
  let least = revision;
  for (const slice of slices) if (slice.pending) least = Math.min(least, slice.revision);
  return Math.max(complete, least);
}
/** A slice takes in pending postings from this share of its own on. */
const dueShare = 1 / 64;
/** An old slice without pending postings needs a map entry per inserted or deleted row, up to this share of all rows. */
const mapShare = 1 / 16;
/** It can also have postings of rows that were replaced since. */
const replacedShare = 1 / 8;
const pageKinds = ['directory', 'lexicon', 'descriptors', 'postings'] as const;

type Numbers = {
  /** From each earlier numbering in use to the current one. */
  maps: ReadonlyMap<number, OrdinalMap>;
  /** The ordinals of the rows of each segment, by its revision, or `dropped`. */
  moved: ReadonlyMap<number, Uint32Array>;
};
async function writeNumbers({ maps, moved }: Numbers, generation: string, store: PostingMergeStore) {
  const parts: Uint32Array[] = [Uint32Array.from(maps.keys()), Uint32Array.from(moved.keys())];
  for (const { starts, shifts } of maps.values()) parts.push(starts, new Uint32Array(shifts.buffer, shifts.byteOffset, shifts.length));
  parts.push(...moved.values());
  let at = 1 + parts.length;
  const raw = new Uint8Array(4 * parts.reduce((sum, { length }) => sum + length, at)), view = new DataView(raw.buffer);
  view.setUint32(0, parts.length, true);
  for (const [index, part] of parts.entries()) {
    view.setUint32(4 + 4 * index, part.length, true);
    for (let index = 0; index < part.length; index++) view.setUint32(4 * at++, part[index]!, true);
  }
  const bytes = packPostingPage(raw);
  await store.write(generation, 'numbers', 0, bytes);
  return { generation, bytes: bytes.byteLength };
}
async function readNumbers({ generation, bytes }: { generation: string; bytes: number }, store: PostingByteStore): Promise<Numbers> {
  const raw = inflateRawSync(await store.read(generation, 'numbers', 0, bytes)), count = raw.readUInt32LE(0), parts: Uint32Array[] = [];
  let at = 1 + count;
  for (let index = 1; index <= count; index++) {
    const part = new Uint32Array(raw.readUInt32LE(4 * index));
    for (let index = 0; index < part.length; index++) part[index] = raw.readUInt32LE(4 * at++);
    parts.push(part);
  }
  const [numberings, revisions, ...values] = parts, maps = new Map<number, OrdinalMap>(), moved = new Map<number, Uint32Array>();
  for (const numbering of numberings!) maps.set(numbering, new OrdinalMap(values.shift()!, Int32Array.from(values.shift()!)));
  for (const revision of revisions!) moved.set(revision, values.shift()!);
  return { maps, moved };
}

/** One slice within the numbers of the whole base. */
type Part = Record<typeof pageKinds[number], number> & {
  pages: PostingPageSegment;
  /** Rows when it was written. */
  documents: number;
  /** Unless the slice has the current rows. */
  rows: SliceRows | undefined;
};
type IdPart = { pages: PostingPageSegment; row: number; page: number };

/** The last of the parts, in ascending order, that starts at or before a number. */
function partAt<T>(parts: readonly T[], start: (part: T) => number, number: number): T {
  let low = 0, high = parts.length;
  while (high - low > 1) {
    const middle = (low + high) >>> 1;
    if (start(parts[middle]!) <= number) low = middle;
    else high = middle;
  }
  return parts[low]!;
}

/** The pages of a base as one generation. */
export class PostingBase implements PostingPageStore {
  readonly manifest: PostingManifest;
  private readonly idParts: readonly IdPart[];
  private constructor(
    readonly entry: PostingBaseEntry, kinds: readonly string[], readonly ids: readonly PostingPageSegment[],
    readonly parts: readonly Part[], readonly numbers: Numbers
  ) {
    let row = 0, page = 0;
    this.idParts = ids.map((pages) => {
      const part = { pages, row, page };
      row += pages.manifest.documents;
      page += pages.manifest.idPages;
      return part;
    });
    const sum = (count: (manifest: PostingManifest) => number) => parts.reduce((total, { pages }) => total + count(pages.manifest), 0);
    const { format, idsPerPage, descriptorsPerPage } = (ids[0] ?? parts[0]!.pages).manifest;
    this.manifest = {
      format, kinds, idsPerPage, descriptorsPerPage, generation: entry.generation, documents: row, idPages: page,
      terms: sum(({ terms }) => terms), directoryPages: sum(({ directoryPages }) => directoryPages),
      lexiconPages: sum(({ lexiconPages }) => lexiconPages), descriptorPages: sum(({ descriptorPages }) => descriptorPages),
      postingPages: sum(({ postingPages }) => postingPages),
    };
  }

  /** Open a base with the segments which it shares with `known`. */
  static async open(
    entry: PostingBaseEntry, kinds: readonly string[], store: PostingByteStore, known?: PostingBase,
    /** Reads what opening needs. */
    opening = store
  ): Promise<PostingBase> {
    const name = ({ generation, stream }: PostingBaseStream) => generation + '\n' + stream;
    const opened = new Map((known ? [...known.ids, ...known.parts.map(({ pages }) => pages)] : []).map((pages) => [name(pages.entry), pages]));
    const open = async (segment: PostingSegmentEntry) => opened.get(name(segment)) ?? (await PostingPageSegment.open(segment, kinds, opening)).through(store);
    const { numbers: stored, slices, numbering } = entry, shared = known?.entry.numbers;
    let numbers: Numbers = !stored ? { maps: new Map(), moved: new Map() }
      : shared?.generation === stored.generation ? known!.numbers : await readNumbers(stored, opening);
    // Later steps leave the rows and maps in the stream that no slice needs any more.
    const oldest = slices.reduce((least, { revision }) => Math.min(least, revision), Infinity), used = new Set(slices.map(({ numbering }) => numbering));
    numbers = {
      maps: new Map([...numbers.maps].filter(([from]) => used.has(from) && from !== numbering)),
      moved: new Map([...numbers.moved].filter(([revision]) => !slices.length || revision > oldest)),
    };
    const pages = await completeReads([...entry.ids, ...slices].map(({ entry }) => open(entry))), ids = pages.splice(0, entry.ids.length);
    const parts: Part[] = [], next = { directory: 0, lexicon: 0, descriptors: 0, postings: 0 };
    const replaced = new Map<number, () => OrdinalLookup>();
    for (const [index, slice] of pages.entries()) {
      const { manifest } = slice, { numbering, revision } = slices[index]!, map = numbers.maps.get(numbering);
      if (!replaced.has(revision)) {
        // Only searches need them, and only for slices they read.
        let rows: OrdinalLookup | undefined;
        replaced.set(revision, () => rows ??= replacedRows(numbers, revision));
      }
      const isOld = map || [...numbers.moved.keys()].some((moved) => moved > revision);
      parts.push({ ...next, pages: slice, documents: manifest.documents, rows: isOld ? new SliceRows(map, replaced.get(revision)!) : undefined });
      next.directory += manifest.directoryPages;
      next.lexicon += manifest.lexiconPages;
      next.descriptors += manifest.descriptorPages;
      next.postings += manifest.postingPages;
    }
    return new PostingBase(entry, kinds, ids, parts, numbers);
  }

  /** The same base read through another store. */
  through(store: PostingByteStore): PostingBase {
    const { entry, manifest: { kinds }, ids, parts, numbers } = this;
    return new PostingBase(entry, kinds, ids.map((pages) => pages.through(store)),
      parts.map((part) => ({ ...part, pages: part.pages.through(store) })), numbers);
  }

  /** Whether some slices have rows that were replaced or removed since. */
  get hasOlderSlices(): boolean { return this.parts.some(({ rows }) => rows); }
  /** The slice of a page. */
  part(kind: typeof pageKinds[number], page: number): Part {
    return partAt(this.parts, (part) => part[kind], page);
  }
  /** The page with the ID of a row, and the first row of that page. */
  idPage(ordinal: number): { page: number; first: number } {
    const { row, page } = partAt(this.idParts, ({ row }) => row, ordinal), { idsPerPage } = this.manifest;
    const pages = Math.floor((ordinal - row) / idsPerPage);
    return { page: page + pages, first: row + pages * idsPerPage };
  }
  /** The number of IDs of a page. */
  idCount(number: number): number {
    const { pages: { manifest: { documents, idsPerPage } }, page } = partAt(this.idParts, ({ page }) => page, number);
    return Math.min(idsPerPage, documents - (number - page) * idsPerPage);
  }
  /** The numbered segments that are still needed. */
  get keptRevisions(): number[] {
    return [...this.numbers.moved.keys()].filter((revision) => revision > this.entry.complete);
  }
  /** Whether a kept segment has the current terms of a row. */
  isPending(ordinal: number): boolean {
    for (const rows of this.pendingRows) if (rows.has(ordinal)) return true;
    return false;
  }
  private kept: OrdinalLookup[] | undefined;
  private get pendingRows(): readonly OrdinalLookup[] {
    return this.kept ??= this.keptRevisions.map((revision) => this.numbers.moved.get(revision)!).map((ordinals) => new OrdinalLookup(ordinals.filter((ordinal) => ordinal !== dropped)));
  }
  async readPages(
    generation: string, kind: PostingPageKind, pages: readonly number[], memory?: PostingReadMemory
  ): Promise<ReadonlyMap<number, Uint8Array>> {
    const groups = new Map<PostingPageSegment, { first: number; numbers: number[] }>(), result = new Map<number, Uint8Array>();
    for (const page of pages) {
      let segment: PostingPageSegment, first: number;
      if (kind === 'ids') ({ pages: segment, page: first } = partAt(this.idParts, ({ page }) => page, page));
      else ({ pages: segment, [kind]: first } = this.part(kind, page));
      const group = groups.get(segment);
      if (group) group.numbers.push(page - first);
      else groups.set(segment, { first, numbers: [page - first] });
    }
    // One group of pages can use the memory.
    await completeReads([...groups].map(async ([segment, { first, numbers }], index) => {
      for (const [page, bytes] of await segment.readPages(generation, kind, numbers, index ? undefined : memory))
        result.set(page + first, bytes);
    }));
    return result;
  }
  renumberDescriptors(raw: Uint8Array, page: number): void {
    const { postings, rows } = this.part('descriptors', page), view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    if (!postings && !rows) return;
    for (let at = 0; at < raw.byteLength; at += POSTING_DESCRIPTOR_BYTES) {
      view.setUint32(at, uint32At(raw, at) + postings, true);
      if (rows) for (const field of [at + 16, at + 20]) view.setUint32(field, rows.moved(uint32At(raw, field)), true);
    }
  }
  renumberTerms(page: PostingLexiconPage, number: number): void {
    const { descriptors, rows } = this.part('lexicon', number), { first, fields } = page;
    const firstDescriptor = descriptors * this.manifest.descriptorsPerPage;
    for (let at = 0; at < fields.length; at += 4) {
      fields[at]! += firstDescriptor;
      if (rows) for (const field of [at + 2, at + 3]) fields[field] = rows.moved(fields[field]!);
    }
    if (rows) for (let index = 0; index < page.length; index++)
      if (page.ordinal(index) !== undefined) first[index] = rows.at(first[index]!);
  }
}

/** Writes slices of about one size, beginning at any term. */
class SliceWriter {
  readonly slices: PostingSliceEntry[] = [];
  private writer: PostingSegmentWriter;
  constructor(
    private readonly generation: string, private readonly store: PostingMergeStore,
    /** Start another slice at this size, up to `count`. */
    private readonly bytes: number, private first: string, private readonly current: Pick<PostingBaseEntry, 'revision' | 'numbering'>,
    private readonly count = Infinity, private readonly memory?: PostingMergeMemory
  ) { this.writer = this.next(); }
  private next(): PostingSegmentWriter {
    return new PostingSegmentWriter(this.generation, this.store, this.memory?.writes, 'slice-' + this.slices.length);
  }
  add(kind: PostingPageKind, bytes: Uint8Array): void { this.writer.add(kind, bytes); }
  get isFull(): boolean { return this.writer.bytes >= this.bytes && this.slices.length + 1 < this.count; }
  get isWaiting(): boolean { return this.writer.isWaiting; }
  flush(): Promise<void> { return this.writer.flush(); }
  /** `last` is the last term so far. */
  async end(manifest: PostingManifest, postings: number, last = ''): Promise<void> {
    const { entry } = await this.writer.finish(manifest, 0, 0, [], this.store), { revision, numbering } = this.current;
    this.slices.push({ first: this.first, entry, revision, numbering, postings, pending: 0 });
    this.first = last + '\0';
    this.writer = this.next();
  }
}

/** Writes IDs in ascending order as slices. */
class IdSliceWriter {
  readonly slices: PostingIdSliceEntry[] = [];
  private readonly builder: PostingPageBuilder;
  private writer: PostingSegmentWriter;
  /** Where the current slice begins. */
  first = '';
  constructor(
    private readonly generation: string, kinds: readonly string[], private readonly store: PostingMergeStore, private readonly memory: PostingWriteMemory
  ) {
    this.writer = new PostingSegmentWriter(generation, store, memory, 'ids-0');
    this.builder = new PostingPageBuilder({ ...postingSegmentPageSizes, generation, kinds }, (kind, _page, bytes) => this.writer.add(kind, bytes));
  }
  get rows(): number { return this.builder.manifest.documents; }
  addId(id: string): void { this.builder.addId(id); }
  addIdBytes(bytes: ArrayLike<number>, start: number, end: number): void { this.builder.addIdBytes(bytes, start, end); }
  get isWaiting(): boolean { return this.writer.isWaiting; }
  flush(): Promise<void> { return this.writer.flush(); }
  /** End a slice that has rows. The next one can begin at `first`. */
  async end(first: string): Promise<void> {
    if (this.rows) {
      const { entry } = await this.writer.finish(this.builder.takeIds(), 0, 0, [], this.store);
      this.slices.push({ first: this.first, entry });
      this.writer = new PostingSegmentWriter(this.generation, this.store, this.memory, 'ids-' + this.slices.length);
    }
    this.first = first;
  }
}

/** Build a base from rows in ID order. */
export async function createPostingBase(
  documents: AsyncIterable<PostingDocument>, options: BuildOrderedPostingOptions & { sliceBytes?: number }, store: PostingMergeStore
): Promise<PostingBaseEntry | undefined> {
  const { generation, kinds, sliceBytes = defaultSliceBytes } = options;
  const ids = new IdSliceWriter(generation, kinds, store, new PostingWriteMemory());
  const terms = new SliceWriter(generation, store, sliceBytes, '', { revision: 0, numbering: 0 });
  let postings = 0, total = 0;
  const rows = async function* () {
    for await (const document of documents) {
      // The builder has checked the ID once it asks for the next one.
      yield document;
      if (ids.rows === idSliceRows) await ids.end(document.id);
      ids.addId(document.id);
      if (ids.isWaiting) await ids.flush();
    }
  };
  const manifest = await buildOrderedPostings(rows(), options, {
    async writePage(_generation, kind, _page, bytes) {
      if (kind === 'ids') return;
      terms.add(kind, bytes);
      if (terms.isWaiting) await terms.flush();
    },
  }, async (builder, term, drain) => {
    if (terms.isFull) {
      const taken = builder.takeTerms();
      await drain();
      await terms.end(taken, builder.postings - postings, term);
      ({ postings } = builder);
    }
    total = builder.postings;
  });
  if (!manifest.documents) return undefined;
  await terms.end({ ...manifest, idPages: 0 }, total - postings);
  await ids.end('');
  return { generation, revision: 0, complete: 0, numbering: 0, ids: ids.slices, slices: terms.slices };
}

export type PostingFoldOptions = {
  generation: string; kinds: readonly string[]; sliceBytes?: number;
  /** Called after a few milliseconds of work; let other requests run. */
  pause: () => Promise<void>;
};

/** The IDs of inserted rows in ascending order, each with the row of its slice which it precedes. A large update adds many. */
class InsertedRows {
  length = 0;
  rows = new Uint32Array(1024);
  /** Where each ID ends in `bytes`. */
  ends = new Uint32Array(1024);
  bytes = new Uint8Array(16384);
  start(index: number): number { return index ? this.ends[index - 1]! : 0; }
  add(row: number, bytes: ArrayLike<number>, from: number, to: number): void {
    const { length } = this;
    let at = this.start(length);
    if (length === this.rows.length) {
      const { rows, ends } = this;
      (this.rows = new Uint32Array(2 * length)).set(rows);
      (this.ends = new Uint32Array(2 * length)).set(ends);
    }
    if (at + to - from > this.bytes.length) {
      const { bytes } = this;
      (this.bytes = new Uint8Array(2 * bytes.length)).set(bytes);
    }
    while (from < to) this.bytes[at++] = bytes[from++]!;
    this.rows[length] = row;
    this.ends[this.length++] = at;
  }
}

/**
 * Give the rows of the next `segments` ordinals in the base. Only the slices of
 * IDs that gain or lose rows are rewritten. There is nothing to return when no
 * row is left.
 */
export async function numberPostingSegments(
  base: PostingBase | undefined, segments: readonly PostingPageSegment[],
  { generation, kinds, pause }: PostingFoldOptions, store: PostingMergeStore, memory: PostingMergeMemory
): Promise<PostingBaseEntry | undefined> {
  const pace = new Pace(pause), writer = new IdSliceWriter(generation, kinds, store, memory.writes);
  const inputs = segments.map((segment) => new PageInput(segment, memory, segments.length)), positions = new Uint32Array(inputs.length);
  const ordinals = inputs.map(({ documents }) => new Uint32Array(documents).fill(dropped));
  const previous = base?.entry, total = base?.manifest.documents ?? 0, map = new OrdinalMapWriter(), kept = memory.walked;
  const ids: PostingIdSliceEntry[] = [];
  await completeReads(inputs.map(async (input) => input.advanceId()));
  // The inputs that have the current ID, the newest one first.
  const queue = new IdQueue(inputs), equal = new Uint32Array(inputs.length);
  let start = 0, shift = 0;
  for (let slice = 0; slice < Math.max(1, previous?.ids.length ?? 0); slice++) {
    const entry = previous?.ids[slice], until = previous?.ids[slice + 1]?.first, documents = entry?.entry.weight ?? 0;
    const isHere = () => queue.least !== undefined && (until === undefined || inputs[queue.least]!.compareIdTo(until) < 0);
    if (isHere()) {
      memory.rewind(kept);
      let old = entry && new PageInput(base!.ids[slice]!, memory), row = 0;
      const removed: number[] = [], inserted = new InsertedRows();
      if (old) await old.advanceId();
      while (isHere()) {
        const change = queue.least!, input = inputs[change]!;
        let order = -1;
        while (old && !old.idsEnded && (order = compareId(input, old)) > 0) {
          const pending = old.advanceId();
          if (pending) await pending;
          row++;
          order = -1;
          if (pace.isOver()) await pace.rest();
        }
        const ordinal = start + row;
        if (!order) {
          if (input.empty) {
            removed.push(row);
            map.add(ordinal + 1, --shift);
          } else ordinals[change]![positions[change]!] = ordinal + shift;
        } else if (!input.empty) {
          inserted.add(row, input.idBytes, input.idStart, input.idEnd);
          ordinals[change]![positions[change]!] = ordinal + shift++;
          // Rows after the last one change no ordinal.
          if (ordinal < total) map.add(ordinal, shift);
        }
        let count = 0;
        do {
          equal[count++] = queue.least!;
          queue.take();
        } while (queue.least !== undefined && !compareId(inputs[queue.least]!, input));
        for (let index = 0; index < count; index++) {
          const place = equal[index]!;
          positions[place]!++;
          const pending = inputs[place]!.advanceId();
          if (pending) await pending;
          queue.add(place);
        }
        if (pace.isOver()) await pace.rest();
      }
      const count = documents + inserted.length - removed.length;
      if (removed.length || inserted.length) {
        memory.rewind(kept);
        old = entry && new PageInput(base!.ids[slice]!, memory);
        const slices = Math.max(1, Math.round(count / idSliceRows)), written = writer.slices.length;
        let left = count, room = Math.ceil(count / slices);
        const add = async (bytes: ArrayLike<number>, from: number, end: number) => {
          if (writer.rows === room && left) await writer.end(String.fromCharCode(...Array.from({ length: end - from }, (_, at) => bytes[from + at]!)));
          writer.addIdBytes(bytes, from, end);
          left--;
          if (writer.isWaiting) await writer.flush();
          if (pace.isOver()) await pace.rest();
        };
        await writer.end(entry?.first ?? '');
        let nextInserted = 0, nextRemoved = 0;
        for (let row = 0; row <= documents; row++) {
          for (; nextInserted < inserted.length && inserted.rows[nextInserted] === row; nextInserted++)
            await add(inserted.bytes, inserted.start(nextInserted), inserted.ends[nextInserted]!);
          if (row === documents) break;
          const pending = old!.advanceId();
          if (pending) await pending;
          if (removed[nextRemoved] === row) nextRemoved++;
          else await add(old!.idBytes, old!.idStart, old!.idEnd);
        }
        await writer.end('');
        ids.push(...writer.slices.slice(written));
      } else if (entry) ids.push(entry);
    } else if (entry) ids.push(entry);
    start += documents;
  }
  if (!ids.length) return undefined;
  if (ids[0]?.first) ids[0] = { ...ids[0], first: '' };
  const { revision } = segments.at(-1)!.entry, step = map.finish(), renumbered = step.starts.length > 0;
  const maps = new Map<number, OrdinalMap>(), moved = new Map<number, Uint32Array>();
  for (const { numbering } of previous?.slices ?? []) {
    if (maps.has(numbering)) continue;
    const earlier = base!.numbers.maps.get(numbering), current = renumbered ? earlier?.then(step) ?? step : earlier;
    if (current) maps.set(numbering, current);
  }
  for (const [revision, rows] of base?.numbers.moved ?? [])
    moved.set(revision, renumbered ? rows.map((ordinal) => ordinal === dropped || step.at(ordinal) === step.at(ordinal + 1) ? dropped : step.at(ordinal)) : rows);
  for (const [index, segment] of segments.entries()) moved.set(segment.entry.revision, ordinals[index]!);
  const slices = await countPending(previous?.slices ?? [], segments, memory, pace);
  return {
    generation, revision, complete: completeRevision({ slices, revision, complete: previous?.complete ?? 0 }), numbering: renumbered ? revision : previous?.numbering ?? 0, ids, slices,
    numbers: await writeNumbers({ maps, moved }, generation, store),
  };
}

/** Add the postings of new segments to what each slice lacks. */
async function countPending(
  slices: readonly PostingSliceEntry[], segments: readonly PostingPageSegment[], memory: PostingMergeMemory, pace: Pace
): Promise<PostingSliceEntry[]> {
  const pending = slices.map((slice) => slice.pending), fences = slices.map(({ first }) => postingCodes(first)), { walked } = memory;
  if (slices.length) for (const segment of segments) {
    const input = new PageInput(segment, memory);
    let slice = 0;
    for (;;) {
      const loading = input.advanceTerm();
      if (loading) await loading;
      if (input.ended) break;
      while (slice + 1 < slices.length && compareTerm(input, fences[slice + 1]!, fences[slice + 1]!.length) >= 0) slice++;
      pending[slice]! += input.postings;
      if (pace.isOver()) await pace.rest();
    }
    memory.rewind(walked);
  }
  return slices.map((slice, index) => ({ ...slice, pending: pending[index]! }));
}

/** The slice which gains most from taking in its pending postings, if one is due or `all` that have some count. */
export function nextPostingSlice({ revision, slices, ids }: PostingBaseEntry, numbers: Numbers, all: boolean): number | undefined {
  if (!slices.length) return revision ? 0 : undefined;
  const rows = ids.reduce((sum, { entry }) => sum + entry.weight, 0);
  let best: number | undefined, most = all ? 0 : dueShare;
  for (const [index, { pending, postings, numbering, revision }] of slices.entries()) {
    const translated = numbers.maps.get(numbering)?.starts.length ?? 0;
    let replaced = 0;
    for (const [segment, { length }] of numbers.moved) if (segment > revision) replaced += length;
    const share = translated > mapShare * rows || !pending && replaced > replacedShare * rows ? Infinity : pending / Math.max(1, postings);
    if (share > most) {
      best = index;
      most = share;
    }
  }
  return best;
}

/** Rows of an earlier slice in the current numbers. */
class SliceRows {
  private starts: OrdinalLookup | undefined;
  /** `replaced` has the rows with newer terms, which are in newer slices or segments. */
  constructor(private readonly map: OrdinalMap | undefined, private readonly replaced: () => OrdinalLookup) {}
  /** The current ordinal, unless the row was removed or replaced. */
  at(ordinal: number): number {
    if (this.map) {
      this.starts ??= new OrdinalLookup(this.map.starts);
      const { starts, shifts } = this.map, found = this.starts.upperBound(ordinal), shift = found ? shifts[found - 1]! : 0;
      if (starts[found] === ordinal + 1 && shifts[found] === shift - 1) return dropped;
      ordinal += shift;
    }
    return this.replaced().has(ordinal) ? dropped : ordinal;
  }
  /** The current ordinal of a row, or of the one after it if it was removed. */
  moved(ordinal: number): number { return this.map ? this.map.at(ordinal) : ordinal; }
  /** Replace ascending ordinals from `at` to `end` like `at` does. */
  apply(values: Uint32Array, at: number, end: number): void {
    const replaced = this.replaced();
    this.map?.apply(values, at, end);
    for (; at < end; at++) if (replaced.has(values[at]!)) values[at] = dropped;
  }
}

/** The rows that segments after a revision have. */
function replacedRows({ moved }: Numbers, after: number): OrdinalLookup {
  const newest = new NewestRows([...moved].filter(([revision]) => revision > after).map(([, ordinals]) => ordinals));
  newest.merge(Infinity);
  return newest.replaced;
}

/** Rewrite the lists from slice `begin` on with the rows of the kept segments and without those they replaced. */
export async function rewritePostingSlice(
  base: PostingBase, begin: number, segments: readonly PostingPageSegment[],
  { generation, kinds, sliceBytes = defaultSliceBytes, pause }: PostingFoldOptions, store: PostingMergeStore, memory: PostingMergeMemory
): Promise<PostingBaseEntry> {
  const { entry, numbers } = base, { slices } = entry, first = slices[begin]?.first ?? '';
  let end = begin, bytes = slices.length ? 0 : segments.reduce((sum, { entry: { bytes } }) => sum + bytes, 0), known = Infinity;
  // Include the following slices while they are small.
  while (end < slices.length && bytes < sliceBytes / 2) {
    const { entry: { bytes: size }, postings, pending, revision } = slices[end++]!;
    bytes += size + size * pending / Math.max(1, postings);
    known = Math.min(known, revision);
  }
  const until = slices[end]?.first, added = slices.length ? segments.filter(({ entry }) => entry.revision > known) : segments;
  const inputs: PageInput[] = [], sources = end - begin + added.length;
  const taken = new Set(added.map(({ entry }) => entry.revision)), pace = new Pace(pause);
  const newestRows = async (lists: readonly Uint32Array[], copies?: readonly Uint32Array[]) => {
    const newest = new NewestRows(lists, copies);
    while (newest.merge(4096)) if (pace.isOver(true)) await pace.rest();
    return newest;
  };
  for (let index = begin; index < end; index++) {
    // Segments that are not kept had no terms here, but replaced rows.
    const lists = [...numbers.moved].filter(([revision]) => revision > slices[index]!.revision || taken.has(revision));
    const { replaced } = await newestRows(lists.map(([, ordinals]) => ordinals)), { pages } = base.parts[index]!;
    inputs.push(new PageInput(pages, memory, sources, new SliceRows(numbers.maps.get(slices[index]!.numbering), () => replaced)));
  }
  const moved = added.map(({ entry }) => numbers.moved.get(entry.revision)!), remaps = moved.map((list) => list.slice());
  await newestRows(moved, remaps);
  for (const [index, segment] of added.entries()) {
    const input = new PageInput(segment, memory, sources);
    input.remap = remaps[index]!;
    inputs.push(input);
  }
  const count = Math.max(1, Math.round(bytes / sliceBytes));
  const writer = new SliceWriter(generation, store, bytes / count, first, entry, count, memory);
  const builder = new PostingPageBuilder({ ...postingSegmentPageSizes, generation, kinds }, (kind, _page, bytes) => writer.add(kind, bytes));
  for (const input of inputs) await input.seekTerm(first, pace);
  const { documents } = base.manifest;
  let postings = 0;
  const endSlice = async (last?: string) => {
    await writer.end({ ...builder.takeTerms(), documents }, builder.postings - postings, last);
    ({ postings } = builder);
  };
  await mergeTerms(inputs, until, builder, memory, pace, writer, (codes, length) =>
    writer.isFull ? endSlice(postingText(codes, length)) : undefined);
  await endSlice();
  const rewritten = { ...entry, generation, slices: [...slices.slice(0, begin), ...writer.slices, ...slices.slice(end)] };
  rewritten.complete = completeRevision(rewritten);
  const isCurrent = rewritten.slices.every(({ revision, numbering }) => revision === entry.revision && numbering === entry.numbering);
  return isCurrent ? { ...rewritten, numbers: undefined } : rewritten;
}

/** The place in a list of ascending ordinals, which has `dropped` for rows without one. */
type ListPlace = { readonly list: Uint32Array; at: number };
/** Lists by their next ordinal, the newest one first. One at a row without an ordinal has to go on before it is added. */
class ListQueue extends InputQueue<ListPlace> {
  protected isEnded(place: number): boolean {
    const { list, at } = this.inputs[place]!;
    return at === list.length || list[at] === dropped;
  }
  protected isBefore(left: number, right: number): boolean {
    const { list, at } = this.inputs[left]!, { list: other, at: place } = this.inputs[right]!, order = list[at]! - other[place]!;
    return order < 0 || !order && left > right;
  }
}

/** Joins the ordinals of lists. Copies of the lists, if given, keep each one in the newest list only. */
class NewestRows {
  private readonly places: ListPlace[];
  private readonly queue: ListQueue;
  /** The lists at rows without an ordinal. */
  private readonly waiting: number[] = [];
  private readonly all: Uint32Array;
  private count = 0;
  constructor(lists: readonly Uint32Array[], private readonly copies?: readonly Uint32Array[]) {
    this.places = lists.map((list) => ({ list, at: 0 }));
    this.queue = new ListQueue(this.places);
    for (let place = 0; place < lists.length; place++) if (lists[place]![0] === dropped) this.waiting.push(place);
    this.all = new Uint32Array(lists.reduce((sum, { length }) => sum + length, 0));
  }
  /** Go on for some entries of the lists. Returns whether more are left. */
  merge(entries: number): boolean {
    const { places, queue, waiting, all } = this;
    let { count } = this, last = count ? all[count - 1]! : dropped;
    while (entries > 0) {
      const next = waiting.at(-1);
      if (next !== undefined) {
        const input = places[next]!, { list } = input;
        let { at } = input;
        for (; entries > 0 && list[at] === dropped; entries--) at++;
        input.at = at;
        if (list[at] === dropped) break;
        waiting.pop();
        queue.add(next);
        continue;
      }
      const place = queue.least;
      if (place === undefined) break;
      queue.take();
      const input = places[place]!, { list } = input, copy = this.copies?.[place];
      const other = queue.least === undefined ? undefined : places[queue.least]!, until = other ? other.list[other.at]! : dropped;
      let { at } = input;
      // Take what comes before the next ordinal of the other lists.
      do {
        const ordinal = list[at]!;
        // The newest list with an ordinal came first.
        if (ordinal !== last) all[count++] = last = ordinal;
        else if (copy) copy[at] = dropped;
        at++;
        entries--;
      } while (entries > 0 && at < list.length && list[at]! < until);
      input.at = at;
      if (list[at] === dropped) waiting.push(place);
      else queue.add(place);
    }
    this.count = count;
    return waiting.length > 0 || queue.least !== undefined;
  }
  /** The ordinals of all lists. */
  get replaced(): OrdinalLookup { return new OrdinalLookup(this.all.slice(0, this.count)); }
}

/**
 * New ordinals of rows after others were inserted or removed. A shift holds from
 * its start to the next one. A removed row gets the ordinal of the row after it.
 */
export class OrdinalMap {
  constructor(readonly starts: Uint32Array, readonly shifts: Int32Array) {}
  /** The number of shifts that start at or before an ordinal. */
  private find(ordinal: number): number {
    let low = 0, high = this.starts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.starts[middle]! <= ordinal) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  at(ordinal: number): number {
    const found = this.find(ordinal);
    return found ? ordinal + this.shifts[found - 1]! : ordinal;
  }
  /** Replace ascending ordinals from `at` to `end`, those of removed rows by `dropped`. */
  apply(values: Uint32Array, at: number, end: number): void {
    const { starts, shifts } = this;
    let next = this.find(values[at]!), shift = next ? shifts[next - 1]! : 0;
    for (; at < end; at++) {
      const value = values[at]!;
      while (next < starts.length && starts[next]! <= value) shift = shifts[next++]!;
      values[at] = starts[next] === value + 1 && shifts[next] === shift - 1 ? dropped : value + shift;
    }
  }
  /** This map followed by another one. */
  then(later: OrdinalMap): OrdinalMap {
    const writer = new OrdinalMapWriter(), { starts, shifts } = this;
    for (let index = -1, next = 0; index < starts.length; index++) {
      const start = index < 0 ? 0 : starts[index]!, shift = index < 0 ? 0 : shifts[index]!;
      const end = index + 1 < starts.length ? starts[index + 1]! : Infinity;
      // A removed row makes neighboring ranges overlap by one ordinal.
      while (next && later.starts[next - 1]! > start + shift) next--;
      while (next < later.starts.length && later.starts[next]! <= start + shift) next++;
      writer.add(start, shift + (next ? later.shifts[next - 1]! : 0));
      for (; next < later.starts.length && later.starts[next]! - shift < end; next++)
        writer.add(later.starts[next]! - shift, shift + later.shifts[next]!);
    }
    return writer.finish();
  }
}

/** Collects the shifts of a map in ascending order. */
export class OrdinalMapWriter {
  private readonly starts: number[] = [];
  private readonly shifts: number[] = [];
  /** The shift of every ordinal from here on. */
  shift = 0;
  add(start: number, shift: number): void {
    const { starts, shifts } = this;
    if (starts.at(-1) === start) {
      starts.pop();
      shifts.pop();
    }
    if (shift !== (shifts.at(-1) ?? 0)) {
      starts.push(start);
      shifts.push(shift);
    }
    this.shift = shift;
  }
  finish(): OrdinalMap {
    return new OrdinalMap(Uint32Array.from(this.starts), Int32Array.from(this.shifts));
  }
}

/** Finds ordinals in an ascending list, first by their upper bits. */
export class OrdinalLookup {
  private readonly bits: number;
  private readonly buckets: Uint32Array;
  constructor(private readonly values: Uint32Array) {
    const last = values.at(-1) ?? 0;
    // About four values share a bucket. A shift by 32 would do nothing.
    this.bits = Math.min(31, Math.max(0, 32 - Math.clz32(last) - Math.min(16, Math.max(0, 30 - Math.clz32(values.length)))));
    this.buckets = new Uint32Array((last >>> this.bits) + 2);
    for (let index = 0, bucket = 0; bucket < this.buckets.length; bucket++) {
      while (index < values.length && values[index]! >>> this.bits < bucket) index++;
      this.buckets[bucket] = index;
    }
  }
  /** The number of values at or before an ordinal. */
  upperBound(ordinal: number): number {
    const { values, buckets } = this, bucket = ordinal >>> this.bits;
    if (bucket + 1 >= buckets.length) return values.length;
    let low = buckets[bucket]!, high = buckets[bucket + 1]!;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (values[middle]! <= ordinal) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  has(ordinal: number): boolean {
    const found = this.upperBound(ordinal);
    return found > 0 && this.values[found - 1] === ordinal;
  }
}
