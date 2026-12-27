import { SynchronousInflate } from './fulltext/runtime/synchronous-inflate.mjs';
import { visitPostingTerms } from './postingBuildTerms';
import { PostingPageBuilder } from './postingBuildPages';
import {
  POSTING_DESCRIPTOR_BYTES, postingNameKey, uint32At, unpackPostingPage, type PostingDirectoryEntry,
  type PostingPageKind, PostingReadMemory,
} from './postingFormat';
import { PostingRowTerms, PostingTermRun, PostingRows } from './postingRows';
import { PostingLexiconEntries, completeReads } from './postingCache';
import { decodePostingObjectIds } from './postingObjectIds';
import {
  PostingPageSegment, PostingSegmentWriter, PostingWriteMemory, postingSegmentPageSizes,
  writePostingRows, type PostingByteSink, type PostingByteStore, type PostingSegmentEntry,
} from './postingSegment';

/** Stored bytes fetched together while a merge walks one page kind. */
const readAheadBytes = 131072, leastAheadBytes = 16384;
/** More inputs than this read less ahead each. */
const sharedInputs = 4;
export const dropped = 0xffffffff;
/** A merge returns to the event loop after working this long. */
const sliceMs = 2;
/** Rows whose terms are sorted together, without a pause. */
const rowGroup = 128;
/** Default pages stay below this size unless one entry is longer. */
const usualPageBytes = 65536;
/** Longer lists are merged in parts, each with the rows of this many ordinals. */
const listRows = 65536;
/** Page walks whose memory the next merge uses again: those of two inputs. */
const keptWalks = 8;

/** The stored pages of a walk and its current page. */
class WalkMemory {
  readonly stored = new PostingReadMemory();
  output = new Uint8Array(0);
}
/**
 * The buffers of one merge at a time. Reusing them leaves no memory behind
 * per page or merge, which an engine would only free at a later collection.
 */
export class PostingMergeMemory {
  readonly inflater = new SynchronousInflate();
  readonly terms = new PostingRowTerms();
  readonly ordinals = new OrdinalList();
  readonly writes = new PostingWriteMemory();
  private readonly walks: WalkMemory[] = [];
  private used = 0;
  nextWalk(): WalkMemory {
    return this.walks[this.used++] ??= new WalkMemory();
  }
  get walked(): number { return this.used; }
  /** The walks since then have ended. */
  rewind(walked: number): void { this.used = walked; }
  /** Prepare for the next merge. */
  reset(): void {
    this.walks.length = Math.min(this.walks.length, keptWalks);
    this.used = 0;
  }
}

/** Pages of one kind in ascending order, independent of the search cache. */
class PageWalk {
  private ready = new Map<number, Uint8Array>();
  private current = -1;
  private raw!: Uint8Array;
  private readonly memory: WalkMemory;
  private readonly inflater: SynchronousInflate;
  constructor(
    private readonly segment: PostingPageSegment, private readonly kind: PostingPageKind,
    private readonly count: number, private readonly maximum: number, memory: PostingMergeMemory,
    private readonly aheadBytes: number
  ) {
    this.memory = memory.nextWalk();
    this.inflater = memory.inflater;
  }
  at(page: number): Uint8Array | Promise<Uint8Array> {
    if (page === this.current) return this.raw;
    const stored = this.ready.get(page);
    return stored ? this.decode(page, stored) : this.fetch(page);
  }
  private decode(page: number, stored: Uint8Array): Uint8Array {
    this.ready.delete(page);
    this.current = page;
    const { memory } = this, usual = Math.min(usualPageBytes, this.maximum);
    if (memory.output.length < usual) memory.output = new Uint8Array(usual);
    let size: number;
    try {
      size = this.inflater.decodeWithin(stored, memory.output);
    } catch (error) {
      if (memory.output.length >= this.maximum) throw error;
      // Only a few long entries make a page exceed the usual size.
      memory.output = new Uint8Array(this.maximum);
      size = this.inflater.decodeWithin(stored, memory.output);
    }
    return this.raw = memory.output.subarray(0, size);
  }
  private async fetch(page: number): Promise<Uint8Array> {
    const pages = [page];
    let bytes = this.segment.pageBytes(this.kind, page);
    for (let next = page + 1; next < this.count; next++) {
      bytes += this.segment.pageBytes(this.kind, next);
      if (bytes > this.aheadBytes) break;
      pages.push(next);
    }
    // The pages of the previous reads were all used.
    this.ready = await this.segment.readPages(this.segment.entry.generation, this.kind, pages, this.memory.stored);
    return this.decode(page, this.ready.get(page)!);
  }
}

/** One merge input. `remap` turns its ordinals into output ordinals, or drops them. */
export interface MergeInput {
  readonly documents: number;
  remap: Uint32Array;
  /** Whether no row is left. Otherwise its ID is in `idBytes` from `idStart` to `idEnd`. */
  idsEnded: boolean;
  idBytes: ArrayLike<number>;
  idStart: number;
  idEnd: number;
  /** Whether the current row has no terms. */
  empty: boolean;
  advanceId(): void | Promise<void>;
  /** Whether no term is left. Otherwise the current term is the first `length` units of `codes`. */
  ended: boolean;
  codes: Uint16Array;
  length: number;
  advanceTerm(): void | Promise<void>;
  /** At least the number of postings of the current term. */
  readonly postings: number;
  /** Append the next surviving output ordinals of the current term, those below `before`. Long lists rest on the way. */
  collect(output: OrdinalList, before: number, pace: Pace): void | Promise<void>;
  /** Whether the current term has no further ones. */
  collected: boolean;
}

/** Compare the current term of an input by code units. */
export function compareTerm(input: Pick<MergeInput, 'codes' | 'length'>, codes: Uint16Array, length: number): number {
  const { codes: own } = input, common = Math.min(input.length, length);
  for (let at = 0; at < common; at++) {
    const difference = own[at]! - codes[at]!;
    if (difference) return difference;
  }
  return input.length - length;
}

export const postingCodes = (term: string): Uint16Array => Uint16Array.from({ length: term.length }, (_, at) => term.charCodeAt(at));

/** Compare the current IDs of two inputs. */
export function compareId(left: MergeInput, right: MergeInput): number {
  const { idBytes: a, idEnd: end } = left, { idBytes: b, idEnd: stop } = right;
  let at = left.idStart, other = right.idStart;
  for (; at < end && other < stop; at++, other++) {
    const difference = a[at]! - b[other]!;
    if (difference) return difference;
  }
  return (end - at) - (stop - other);
}

/** Ascending output ordinals of one term, merged run by run in reusable memory. */
class OrdinalList {
  values = new Uint32Array(1024);
  length = 0;
  get last(): number | undefined { return this.length ? this.values[this.length - 1] : undefined; }
  private start = 0;
  private run = new Uint32Array(0);
  add(ordinal: number): void {
    if (this.length === this.values.length) {
      const grown = new Uint32Array(this.length * 2);
      grown.set(this.values);
      this.values = grown;
    }
    this.values[this.length++] = ordinal;
  }
  /** Join the values added since the previous call with everything before them. */
  join(): void {
    const { values, start, length } = this;
    this.start = length;
    if (!start || start === length || values[start - 1]! < values[start]!) return;
    const count = length - start;
    if (this.run.length < count) this.run = new Uint32Array(count);
    const { run } = this;
    for (let at = 0; at < count; at++) run[at] = values[start + at]!;
    for (let left = start - 1, right = count - 1, at = length - 1; right >= 0; at--)
      values[at] = left >= 0 && values[left]! > run[right]! ? values[left--]! : run[right--]!;
  }
  /** Remove the first values. */
  remove(count: number): void {
    this.values.copyWithin(0, count, this.length);
    this.start = this.length -= count;
  }
}

class RowInput implements MergeInput {
  readonly documents: number;
  remap = new Uint32Array(0);
  idsEnded = false;
  idBytes: ArrayLike<number>;
  idStart = 0;
  idEnd = 0;
  empty = false;
  ended = false;
  collected = false;
  codes = new Uint16Array(0);
  length = 0;
  private row = -1;
  private run: PostingTermRun | undefined;
  constructor(
    private readonly rows: PostingRows, private readonly firstRow: number, private readonly kinds: readonly string[],
    private readonly terms: PostingRowTerms
  ) {
    this.documents = Math.min(rowGroup, rows.length - firstRow);
    this.idBytes = rows.bytes;
  }
  advanceId(): void {
    const row = this.firstRow + ++this.row;
    this.idsEnded = this.row === this.documents;
    if (this.idsEnded) return;
    this.idStart = this.rows.idStart(row);
    this.idEnd = this.idStart + this.idBytes[this.idStart - 1]!;
    this.empty = this.rows.isEmpty(row);
  }
  advanceTerm(): void {
    const run = this.run ??= this.collectTerms();
    this.ended = !run.next();
    this.collected = false;
    this.codes = run.codes;
    this.length = run.length;
  }
  private collectTerms(): PostingTermRun {
    const nameKeys = new Map(this.kinds.map((kind) => [kind, postingNameKey(kind, '')]));
    for (let number = 0; number < this.documents; number++) {
      if (this.remap[number] === dropped) continue;
      visitPostingTerms(this.rows.names(this.firstRow + number, this.kinds), number, nameKeys, this.terms);
    }
    return new PostingTermRun(this.terms.finish());
  }
  get postings(): number { return this.documents; }
  collect(output: OrdinalList, before: number): void {
    this.collected = this.run!.collect(this.remap, output, before);
  }
}

export class PageInput implements MergeInput {
  readonly documents: number;
  remap: Uint32Array = new Uint32Array(0);
  idsEnded = false;
  idBytes: ArrayLike<number> = [];
  idStart = 0;
  idEnd = 0;
  empty = false;
  ended = false;
  collected = false;
  codes = new Uint16Array(0);
  length = 0;
  private ordinal = -1;
  private nextEmpty = 0;
  private readonly walks: Record<'ids' | 'lexicon' | 'descriptors' | 'postings', PageWalk>;
  private idOffsets!: Uint32Array;
  private readonly lexicon = new PostingLexiconEntries();
  private lexiconPage = 0;
  /** The next chunk of the current term, and where to go on in it if some of its postings are left. */
  private chunk = 0;
  private chunkAt = 0;
  private chunkRow = 0;
  private chunkLeft = 0;
  constructor(
    private readonly segment: PostingPageSegment, memory: PostingMergeMemory,
    /** All page inputs of the merge share the memory for reading ahead. */
    inputs = 1,
    /** Used instead of `remap`, which has an entry per row. */
    private readonly rows?: { at(ordinal: number): number }
  ) {
    const { manifest } = segment, ahead = Math.max(leastAheadBytes, Math.floor(readAheadBytes * sharedInputs / Math.max(sharedInputs, inputs)));
    this.documents = manifest.documents;
    this.walks = {
      ids: new PageWalk(segment, 'ids', manifest.idPages, manifest.idsPerPage * 129, memory, ahead),
      lexicon: new PageWalk(segment, 'lexicon', manifest.lexiconPages, 262144, memory, ahead),
      descriptors: new PageWalk(segment, 'descriptors', manifest.descriptorPages, 131072, memory, ahead),
      postings: new PageWalk(segment, 'postings', manifest.postingPages, 131072, memory, ahead),
    };
  }
  advanceId(): void | Promise<void> {
    const ordinal = ++this.ordinal;
    if (ordinal === this.documents) {
      this.idsEnded = true;
      return;
    }
    if (ordinal % this.segment.manifest.idsPerPage === 0) return this.loadIds();
    this.setId();
  }
  private setId(): void {
    const row = this.ordinal % this.segment.manifest.idsPerPage;
    this.idStart = this.idOffsets[row]!;
    this.idEnd = this.idOffsets[row + 1]!;
    this.empty = this.segment.empty[this.nextEmpty] === this.ordinal;
    if (this.empty) this.nextEmpty++;
  }
  private async loadIds(): Promise<void> {
    const { idsPerPage } = this.segment.manifest;
    const raw = await this.walks.ids.at(this.ordinal / idsPerPage);
    const { bytes, offsets } = decodePostingObjectIds(raw, Math.min(idsPerPage, this.documents - this.ordinal));
    this.idBytes = bytes;
    this.idOffsets = offsets;
    this.setId();
  }
  /** Compare the current ID with another one. */
  compareIdTo(id: string): number {
    const { idBytes, idStart, idEnd } = this;
    for (let at = 0; at < id.length && idStart + at < idEnd; at++) {
      const difference = idBytes[idStart + at]! - id.charCodeAt(at);
      if (difference) return difference;
    }
    return idEnd - idStart - id.length;
  }
  /** The number of postings of the current term. */
  get postings(): number { return this.lexicon.count > 1 ? this.lexicon.numbers[0]! : 1; }
  advanceTerm(): void | Promise<void> {
    const { lexicon } = this;
    if (!lexicon.next()) {
      if (this.lexiconPage < this.segment.manifest.lexiconPages) return this.loadTerms();
      this.ended = true;
      return;
    }
    this.codes = lexicon.codes;
    this.length = lexicon.length;
    this.collected = false;
    this.chunk = lexicon.numbers[1]!;
    this.chunkLeft = 0;
  }
  /** Advance to the first term at or after `from`. */
  async seekTerm(from: string, pace: Pace): Promise<void> {
    const { generation, directoryPages } = this.segment.manifest;
    if (from) for (let number = 0, passed = true; passed && number < directoryPages; number++) {
      const stored = await this.segment.readPages(generation, 'directory', [number]);
      const entries = JSON.parse(new TextDecoder().decode(unpackPostingPage(stored.get(number)!, 262144))) as PostingDirectoryEntry[];
      for (const [last, page] of entries) if ((passed = last < from)) this.lexiconPage = page + 1; else break;
      if (pace.isOver(true)) await pace.rest();
    }
    const codes = postingCodes(from);
    do {
      if (pace.isOver()) await pace.rest();
      await this.advanceTerm();
    } while (!this.ended && compareTerm(this, codes, codes.length) < 0);
  }
  private async loadTerms(): Promise<void> {
    this.lexicon.open(await this.walks.lexicon.at(this.lexiconPage++));
    await this.advanceTerm();
  }
  collect(output: OrdinalList, before: number, pace: Pace): void | Promise<void> {
    const { numbers, count } = this.lexicon;
    if (count > 1) return this.collectChunks(output, before, pace);
    const ordinal = this.rows ? this.rows.at(numbers[0]!) : this.remap[numbers[0]!]!;
    this.collected = ordinal === dropped || ordinal < before;
    if (ordinal < before && ordinal !== dropped) output.add(ordinal);
  }
  /** Go on after a rest, or after the read of a page, which then is current. */
  private async resumeChunks(pending: Promise<unknown>, output: OrdinalList, before: number, pace: Pace): Promise<void> {
    await pending;
    await this.collectChunks(output, before, pace);
  }
  private collectChunks(output: OrdinalList, before: number, pace: Pace): void | Promise<void> {
    const { remap, rows } = this, { numbers } = this.lexicon, end = numbers[1]! + numbers[2]!;
    const perPage = this.segment.manifest.descriptorsPerPage;
    while (this.chunk < end) {
      const descriptors = this.walks.descriptors.at(Math.floor(this.chunk / perPage));
      if (descriptors instanceof Promise) return this.resumeChunks(descriptors, output, before, pace);
      // The page, offset and count of `PostingChunk`.
      const chunk = this.chunk % perPage * POSTING_DESCRIPTOR_BYTES;
      const postings = this.walks.postings.at(uint32At(descriptors, chunk));
      if (postings instanceof Promise) return this.resumeChunks(postings, output, before, pace);
      let at = this.chunkAt, source = this.chunkRow, left = this.chunkLeft;
      if (!left) {
        at = uint32At(descriptors, chunk + 4);
        source = 0;
        left = uint32At(descriptors, chunk + 12);
      }
      for (; left > 0; left--) {
        const start = at, previous = source;
        let byte = postings[at++]!, scale = 128;
        source += byte & 127;
        for (; byte & 128; scale *= 128) {
          byte = postings[at++]!;
          source += (byte & 127) * scale;
        }
        const ordinal = rows ? rows.at(source) : remap[source]!;
        if (ordinal === dropped) continue;
        if (ordinal >= before) {
          this.chunkAt = start;
          this.chunkRow = previous;
          this.chunkLeft = left;
          return;
        }
        // A list can still have the row before this one, although it was removed.
        if (ordinal !== output.last) output.add(ordinal);
      }
      this.chunkLeft = 0;
      this.chunk++;
      // Without surviving rows nothing else ends the walk through a long list.
      if (pace.isOver()) return this.resumeChunks(pace.rest(), output, before, pace);
    }
    this.collected = true;
  }
}

export type PostingMergeStore = PostingByteStore & PostingByteSink;
export type PostingMergeOptions = {
  generation: string; kinds: readonly string[]; first: number; revision: number;
  /** Nothing is older, so rows without terms no longer hide anything. */
  dropEmpty: boolean;
  /** Write posting pages even for a few rows. */
  pages?: boolean;
  /** Called after a few milliseconds of work; let other requests run. */
  pause: () => Promise<void>;
};

/**
 * Join inputs, oldest first, into one posting segment. Only IDs and postings
 * are read; the newest version of an ID supplies all of its terms.
 */
async function mergePostings(
  sources: readonly (PostingPageSegment | PostingRows)[], options: PostingMergeOptions,
  store: PostingMergeStore, memory: PostingMergeMemory
): Promise<PostingSegmentEntry | undefined> {
  const { generation, kinds, first, revision, dropEmpty } = options;
  const writer = new PostingSegmentWriter(generation, store, memory.writes);
  const builder = new PostingPageBuilder({ ...postingSegmentPageSizes, generation, kinds }, (kind, _page, bytes) => writer.add(kind, bytes));
  const inputs: MergeInput[] = [], { terms } = memory, pace = new Pace(options.pause);
  // The input with the next ID of each source, and the end of its inputs. Those of a long row list follow one another.
  const next: number[] = [], ends: number[] = [];
  for (const source of sources) {
    next.push(inputs.length);
    if (source instanceof PostingPageSegment) inputs.push(new PageInput(source, memory));
    else for (let start = 0; start < source.length; start += rowGroup)
      inputs.push(new RowInput(source, start, kinds, terms));
    ends.push(inputs.length);
  }
  const empty: number[] = [];
  const positions = new Float64Array(inputs.length);
  // The inputs whose current row has the least ID.
  const equal = new Uint32Array(sources.length);
  for (const input of inputs) input.remap = new Uint32Array(input.documents).fill(dropped);
  await completeReads(inputs.map(async (input) => input.advanceId()));
  for (;;) {
    let count = 0;
    for (let source = 0; source < sources.length; source++) {
      if (inputs[next[source]!]!.idsEnded && next[source]! + 1 < ends[source]!) next[source]!++;
      const index = next[source]!, input = inputs[index]!;
      if (input.idsEnded) continue;
      const order = count ? compareId(input, inputs[equal[0]!]!) : 0;
      if (order > 0) continue;
      if (order < 0) count = 0;
      equal[count++] = index;
    }
    if (!count) break;
    const newestIndex = equal[count - 1]!, newest = inputs[newestIndex]!;
    if (!newest.empty || !dropEmpty) {
      const ordinal = builder.manifest.documents;
      builder.addIdBytes(newest.idBytes, newest.idStart, newest.idEnd);
      if (newest.empty) empty.push(ordinal);
      newest.remap[positions[newestIndex]!] = ordinal;
    }
    for (let same = 0; same < count; same++) {
      const index = equal[same]!;
      positions[index]!++;
      const pending = inputs[index]!.advanceId();
      if (pending) await pending;
    }
    if (writer.isWaiting) await writer.flush();
    if (pace.isOver()) await pace.rest();
  }
  if (!builder.manifest.documents) return undefined;

  for (const input of inputs) {
    const pending = input.advanceTerm();
    if (pending) await pending;
    if (pace.isOver(true)) await pace.rest();
  }
  await mergeTerms(inputs, undefined, builder, memory, pace, writer);
  builder.finish();
  return (await writer.finish(builder.manifest, first, revision, empty, store)).entry;
}

/** Limits how long a merge works without a pause. */
export class Pace {
  private resumed = performance.now();
  private steps = 0;
  constructor(private readonly pause: () => Promise<void>) {}
  isOver(always = false): boolean {
    return (always || ++this.steps % 32 === 0) && performance.now() - this.resumed > sliceMs;
  }
  async rest(): Promise<void> {
    await this.pause();
    this.resumed = performance.now();
  }
}

/** The places of the inputs that have not ended, with the least one first. There can be hundreds. */
export abstract class InputQueue<T> {
  /** No input sorts before the one at half its place. */
  private readonly heap: number[] = [];
  constructor(protected readonly inputs: readonly T[]) {
    for (let place = 0; place < inputs.length; place++) this.add(place);
  }
  protected abstract isEnded(place: number): boolean;
  protected abstract isBefore(left: number, right: number): boolean;
  get least(): number | undefined { return this.heap[0]; }
  add(place: number): void {
    if (this.isEnded(place)) return;
    const { heap } = this;
    let at = heap.length;
    for (; at; at = (at - 1) >>> 1) {
      const parent = heap[(at - 1) >>> 1]!;
      if (this.isBefore(parent, place)) break;
      heap[at] = parent;
    }
    heap[at] = place;
  }
  /** Remove the least one. */
  take(): void {
    const { heap } = this, last = heap.pop()!, { length } = heap;
    if (!length) return;
    let at = 0;
    for (let child = 1; child < length; child = 2 * at + 1) {
      if (child + 1 < length && this.isBefore(heap[child + 1]!, heap[child]!)) child++;
      if (this.isBefore(last, heap[child]!)) break;
      heap[at] = heap[child]!;
      at = child;
    }
    heap[at] = last;
  }
}

/** Inputs by term. Those with the same one keep their order, so the ordinals of a long row list arrive ascending. */
class TermQueue extends InputQueue<MergeInput> {
  protected isEnded(place: number): boolean { return this.inputs[place]!.ended; }
  protected isBefore(left: number, right: number): boolean {
    const { codes, length } = this.inputs[right]!, order = compareTerm(this.inputs[left]!, codes, length);
    return order < 0 || !order && left < right;
  }
}

/** Inputs by ID. The newest one with an ID comes first, as it decides about the row. */
export class IdQueue extends InputQueue<MergeInput> {
  protected isEnded(place: number): boolean { return this.inputs[place]!.idsEnded; }
  protected isBefore(left: number, right: number): boolean {
    const order = compareId(this.inputs[left]!, this.inputs[right]!);
    return order < 0 || !order && left > right;
  }
}

/** The text of a term. Terms can be longer than an argument list. */
export function postingText(codes: Uint16Array, length: number): string {
  let text = '';
  for (let at = 0; at < length; at += 4096) text += String.fromCharCode(...codes.subarray(at, Math.min(length, at + 4096)));
  return text;
}

/** Write the lists from the current terms of the inputs up to `until`, joined by term. */
export async function mergeTerms(
  inputs: readonly MergeInput[], until: string | undefined, builder: PostingPageBuilder, memory: PostingMergeMemory,
  pace: Pace, writer: Pick<PostingSegmentWriter, 'isWaiting' | 'flush'>,
  afterTerm?: (codes: Uint16Array, length: number) => void | Promise<void>
): Promise<void> {
  const { ordinals } = memory, { chunkIds } = builder, limit = until === undefined ? undefined : postingCodes(until);
  // The inputs that have the current term.
  const equal: number[] = [], queue = new TermQueue(inputs);
  let term = new Uint16Array(256);
  for (;;) {
    const least = queue.least === undefined ? undefined : inputs[queue.least]!;
    if (!least || limit && compareTerm(least, limit, limit.length) >= 0) break;
    // Inputs reuse their buffers when they advance.
    const { length } = least;
    if (length > term.length) term = new Uint16Array(2 * length);
    for (let at = 0; at < length; at++) term[at] = least.codes[at]!;
    let postings = 0, count = 0, written = 0;
    for (let place = queue.least; place !== undefined && !compareTerm(inputs[place]!, term, length); place = queue.least) {
      equal[count++] = place;
      postings += inputs[place]!.postings;
      queue.take();
    }
    const rows = postings > listRows ? listRows : Infinity;
    for (let before = rows, more = true; more; before += rows) {
      more = false;
      for (let index = 0; index < count; index++) {
        const input = inputs[equal[index]!]!;
        if (input.collected) continue;
        const collecting = input.collect(ordinals, before, pace);
        if (collecting) await collecting;
        ordinals.join();
        if (!input.collected) more = true;
      }
      const ready = more ? ordinals.length - ordinals.length % chunkIds : ordinals.length;
      if (ready && !written) builder.beginTermCodes(term, length, ready);
      for (let start = 0; start < ready; start += chunkIds)
        builder.addChunk(ordinals.values, start, Math.min(ready, start + chunkIds));
      written += ready;
      ordinals.remove(ready);
      if (!more) break;
      if (writer.isWaiting) await writer.flush();
      if (pace.isOver(true)) await pace.rest();
    }
    for (let index = 0; index < count; index++) {
      const place = equal[index]!, pending = inputs[place]!.advanceTerm();
      if (pending) await pending;
      queue.add(place);
    }
    if (written) {
      builder.endTerm(written);
      const pending = afterTerm?.(term, length);
      if (pending) await pending;
      if (writer.isWaiting) await writer.flush();
    }
    if (pace.isOver()) await pace.rest();
  }
}

/** Join segments and newer rows, as a row list while the result stays short. */
export async function mergePostingSegments(
  segments: readonly (PostingRows | PostingPageSegment)[], rows: PostingRows,
  options: PostingMergeOptions, store: PostingMergeStore, memory: PostingMergeMemory
): Promise<PostingSegmentEntry | undefined> {
  const inputs: (PostingPageSegment | PostingRows)[] = [];
  let pending: PostingRows | undefined;
  for (const segment of [...segments, rows]) {
    if (segment instanceof PostingRows) pending = pending ? PostingRows.join(pending, segment) : segment;
    else {
      if (pending) inputs.push(pending);
      pending = undefined;
      inputs.push(segment);
    }
  }
  if (pending?.length) inputs.push(pending);
  if (inputs.length === 1 && pending) {
    if (options.dropEmpty) pending = pending.withoutEmpty();
    if (!pending.length) return undefined;
    if (pending.isShort && !options.pages) return writePostingRows(pending, options, store);
  }
  return mergePostings(inputs, options, store, memory);
}
