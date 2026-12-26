import {
  PostingLexiconPage, ByteCache, CacheBudget, completeReads, type CacheBlocks, type PostingIndexCache,
} from './postingCache';
import {
  compactPostingChunk, copyPostingChunkRange, countPostingChunkRange, postingChunkOrdinal,
  postingChunkOrdinals, seekPostingChunk, type PostingChunkValues,
} from './postingChunkValues';
import { decodePostingObjectIds, hasPostingObjectId, postingObjectIdAt, type PostingObjectIdPage } from './postingObjectIds';
import {
  cachePostingObjectId, cachedPostingObjectId, postingObjectIdBlockBytes, postingObjectIdBlockSize,
  type PostingObjectIdBlock,
} from './postingObjectIdCache';
import type { PostingBase } from './postingBase';
import { dropped } from './postingMerge';
import {
  PostingReadMemory, POSTING_DESCRIPTOR_BYTES, POSTING_INDEX_COMPATIBILITY_VERSION,
  postingDescriptorAt as descriptorAt, uint32At, comparePostingIds, foldPostingText, postingGrams,
  postingNameKey, readPostingIds, inflatePostingPage, releasePostingPage, type PostingBytes,
  type PostingManifest, type PostingPageKind, type PostingPageStore, type PostingTerm,
  type PostingDirectoryEntry as DirectoryEntry, type PostingChunk, type PostingName,
} from './postingFormat';
import { postingCursorDigest, readPostingCursor, writePostingCursor } from './postingCursor';
import { caseSensitivePostingPrefix, lowercasePostingText } from './postingText';
import { maxPostingPages } from './postingLimits';
import {
  checkPostingQueryLength, createPostingKindRanks, createPostingTiers, postingQueryLimits,
  postingTierRank, runPostingSearch, type PostingHit, type PostingRankBoundary,
  type PostingSearchOptions, type PostingSearchPosition, type PostingSearchResult,
  type PostingSearchSession, type PostingSearchSource, type PostingTier, type PreparedPostingQuery,
} from './postingSearch';

export {
  createPostingKindRanks, createPostingTiers, findBestPostingRank, postingTierRank,
  type PostingRankBoundary, type PostingSearchOptions, type PostingSearchResult, type PostingStage,
  type PostingTier,
} from './postingSearch';

function isDirectoryEntry(value: unknown): value is DirectoryEntry {
  return Array.isArray(value) && value.length === 2 &&
    typeof value[0] === 'string' && typeof value[1] === 'number';
}
/** Matched dictionary entries. Most have one posting, so those keep only its ordinal. */
/** Neighboring entries of immutable dictionary pages, so a broad prefix needs no copy of them. */
type PostingMatches = { ranges: { page: PostingLexiconPage; from: number; to: number }[]; count: number };
const listTermAt = (page: PostingLexiconPage, index: number): PostingTerm => {
  const { lists, fields } = page, count = page.first[index]!, at = lists[index]!;
  return page.ordinal(index) === undefined
    ? ['', count, fields[at]!, fields[at + 1]!, fields[at + 2]!, fields[at + 3]!] : ['', count];
};

/** The signed cursor binds the ordering, query and every caller-specific source filter. */
export type PostingPageOptions<T> = PostingSearchOptions<T> & {
  cursor?: string;
  /** Include the caller identity, collection and all source filters. */
  scopeKey: string;
  /** Server-only key, never returned to the client. */
  signingKey: string | Uint8Array;
};
export type PostingPageResult<T> = PostingSearchResult<T> & { nextCursor?: string };
export type PostingCompositePageOptions<T> = PostingPageOptions<T> & {
  /**
   * Return up to limit distinct results in rank/ID order, strictly after the
   * boundary. Apply the same current-record, ranking and eligibility policies
   * as the readers. A shorter prefix signals exhaustion.
   */
  readLive?: (
    after: PostingRankBoundary | undefined, limit: number
  ) => Promise<readonly PostingHit<T>[]>;
};
export type PostingCompositePageResult<T> = Omit<PostingPageResult<T>, 'generation'> & {
  /** Number of ranked rows returned by readLive, before merge. Other counters sum the readers. */
  liveRows: number;
};
type PostingRankedPrefix<T> = {
  results: readonly PostingHit<T>[];
  rankAt: (index: number) => number;
};
/** Cache budgets count retained buffers plus conservative string-array estimates, not total V8 RSS. */
export type PostingReaderOptions = {
  pageCacheBytes?: number;
  chunkCacheBytes?: number;
  idCacheBytes?: number;
  maxLexiconBytes?: number;
  maxMatchedTerms?: number;
};

function mergePostingPrefixes<T>(
  streams: readonly PostingRankedPrefix<T>[],
  getId: (object: T) => string,
  limit: number
): PostingHit<T>[] {
  const heads = streams.map(({ results, rankAt }) => ({ results, rankAt, index: -1, rank: Infinity, id: '' }));
  const advance = (head: (typeof heads)[number]) => {
    const hit = head.results[++head.index];
    head.rank = hit ? head.rankAt(head.index) : Infinity;
    head.id = hit ? getId(hit.object) : '';
  };
  for (const head of heads) advance(head);
  const results: PostingHit<T>[] = [];
  const emitted = new Set<string>();
  while (results.length < limit) {
    let first: (typeof heads)[number] | undefined;
    for (const head of heads) {
      if (head.rank === Infinity) continue;
      if (
        !first || head.rank < first.rank ||
        (head.rank === first.rank && comparePostingIds(head.id, first.id) < 0)
      )
        first = head;
    }
    if (!first) break;
    const { rank, id } = first;
    // A source edit between reads can put an already emitted ID in a later tier.
    if (!emitted.has(id)) {
      emitted.add(id);
      results.push(first.results[first.index]!);
    }
    for (const head of heads) {
      if (head.rank === rank && head.id === id) advance(head);
    }
  }
  return results;
}

/** Decoded pages of one kind, and those being read. */
class DecodedPages<T> {
  readonly pending = new Map<number, Promise<T>>();
  constructor(
    readonly kind: PostingPageKind, public cache: ByteCache<T>,
    readonly decode: (raw: Uint8Array, page: number) => T, readonly bytes: (page: T) => number
  ) {}
}
/** Lists up to this many IDs are read whole when a query needs several of them. */
const shortListIds = 64;
/** Short lists of one term group merged at once, so that a broad prefix needs few cursors. */
const mergedListIds = 65536;
/** Whether a list joins the ordinals of its term group after `ids` others. */
const isShortList = (page: PostingLexiconPage, index: number, ids: number): boolean => {
  const count = page.first[index]!;
  return count <= shortListIds && page.fields[page.lists[index]! + 1] === 1 && ids + count <= mergedListIds;
};
/** Whether decoded ordinals start or end elsewhere than their descriptor says, in the current numbers of a slice. */
const isOutsideBounds = (
  ordinals: Uint32Array, at: number, count: number, rows: { moved(ordinal: number): number } | undefined, first: number, last: number
): boolean => {
  const start = ordinals[at]!, end = ordinals[at + count - 1]!;
  return (rows ? rows.moved(start) : start) !== first || (rows ? rows.moved(end) : end) !== last;
};
/** Heap objects of one cached chunk besides its values. */
const chunkEntryBytes = 384;

/** A cursor yields ordinals in increasing order; Infinity means there are no more. */
interface Cursor {
  peek(): number;
  seek(target: number): number | Promise<number>;
  /** Whether the current ordinal can still turn out to be in no list. Seeking it checks that. */
  isUnchecked?(): boolean;
}
const emptyCursor = (): Cursor => ({ peek: () => Infinity, seek: () => Infinity });

function copyPage(raw: Uint8Array, memory: CacheBlocks | undefined): Uint8Array {
  const page = memory ? memory.take(raw.byteLength) : new Uint8Array(raw.byteLength);
  page.set(raw);
  return page;
}

/** Locate the first ordinal at or after target in a sorted decoded chunk. */
function postingOrdinalLowerBound(values: Uint32Array, target: number): number {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Chunk locations and values of one generation, shared by all of its list cursors. */
type PostingListSource = {
  descriptor: (index: number) => PostingChunk | Promise<PostingChunk>;
  chunk: (chunk: PostingChunk) => PostingChunkValues | Promise<PostingChunkValues>;
};

/** Sorted ordinals already in memory. */
class OrdinalCursor implements Cursor {
  private position = 0;
  constructor(private ordinals: Uint32Array, private tick: () => void) {}
  peek(): number { return this.position < this.ordinals.length ? this.ordinals[this.position]! : Infinity; }
  seek(target: number): number {
    if (this.peek() < target) {
      this.tick();
      this.position++;
      if (this.peek() < target) this.position = postingOrdinalLowerBound(this.ordinals, target);
    }
    return this.peek();
  }
}

/** Reads that ended leave their memory for the next ones. A failed read could still fill it. */
const keptReads = 8, spareReads: PostingReadMemory[] = [];
/** Holds the ordinals of one chunk until they are compacted. */
const decodedChunk = new Uint32Array(4096);

/** Sessions that ended leave this much memory for the next ones. */
const keptSessions = 4, keptOrdinals = 65536;
/** Ordinals of one search. A tier replaces those of the previous tier. */
class OrdinalMemory {
  private static readonly spare: OrdinalMemory[] = [];
  private values = new Uint32Array(8192);
  private used = 0;
  /** How many more candidates to nominate before looking for rows that chunks of older slices lost at their start or end. */
  unchecked = 0;
  static open(unchecked: number): OrdinalMemory {
    const memory = OrdinalMemory.spare.pop() ?? new OrdinalMemory();
    memory.used = 0; memory.unchecked = unchecked;
    return memory;
  }
  close(): void {
    if (OrdinalMemory.spare.length < keptSessions && this.values.length <= keptOrdinals) OrdinalMemory.spare.push(this);
  }
  clear(): void { this.used = 0; }
  take(count: number): Uint32Array {
    if (this.used + count > this.values.length) {
      this.values = new Uint32Array(Math.max(count, 2 * this.values.length));
      this.used = 0;
    }
    return this.values.subarray(this.used, this.used += count);
  }
}

type MembershipBuffer = { values?: Uint32Array };

/** Same ordinal-fence seek, with bounded descriptor pages instead of a materialized hot list. */
class ListCursor implements Cursor {
  private position = 0;
  private current: number;
  private currentHeader?: PostingChunk;
  private retainCurrent = false;
  private residentIds?: PostingChunkValues;
  private residentOffset = 0;
  private residentBitmap = false;
  private residentBase = 0;
  constructor(
    private term: PostingTerm,
    private source: PostingListSource,
    private tick: () => void
  ) {
    this.current = term.length === 2 ? term[1] : term[4];
  }
  private header(index: number): PostingChunk | Promise<PostingChunk> {
    return this.source.descriptor((this.term as Exclude<PostingTerm, readonly [string, number]>)[2] + index);
  }
  retainCurrentChunk(): void {
    this.retainCurrent = true;
  }
  clearCurrentChunk(): void {
    this.residentIds = undefined;
    this.residentOffset = 0;
  }
  private loadCurrentChunk(chunk: PostingChunk): PostingChunkValues | Promise<PostingChunkValues> {
    if (!this.retainCurrent || chunk !== this.currentHeader) return this.source.chunk(chunk);
    if (this.residentIds) return this.residentIds;
    const loaded = this.source.chunk(chunk);
    if (loaded instanceof Promise) return this.retainPendingChunk(chunk, loaded);
    this.setCurrentChunk(chunk, loaded);
    return loaded;
  }
  private async retainPendingChunk(chunk: PostingChunk, pending: Promise<PostingChunkValues>): Promise<PostingChunkValues> {
    const ids = await pending;
    if (this.currentHeader === chunk) this.setCurrentChunk(chunk, ids);
    return ids;
  }
  private setCurrentChunk(chunk: PostingChunk, ids: PostingChunkValues): void {
    this.residentIds = ids;
    this.residentBitmap = ids.length < chunk[3];
    this.residentBase = this.residentBitmap || ids instanceof Uint16Array ? chunk[4] : 0;
  }
  peek(): number { return this.current; }
  /** Whether a row of the list has the current ordinal, and not only a bound of its chunk. */
  isListed(): boolean | Promise<boolean> {
    if (this.term.length === 2) return true;
    const header = this.currentHeader ?? this.header(this.position);
    return header instanceof Promise ? header.then((chunk) => this.isInChunk(chunk)) : this.isInChunk(header);
  }
  /**
   * A row that was removed at the end of a chunk has the ordinal of the row after it, which can begin the next one.
   * After many removed rows, a long run of chunks can have a single ordinal.
   */
  private isInChunk(chunk: PostingChunk, values?: PostingChunkValues): boolean | Promise<boolean> {
    const { current } = this;
    for (;;) {
      const { 4: first, 5: last } = this.currentHeader = chunk;
      if (current !== first && current !== last) return true;
      const loaded = values ?? this.source.chunk(chunk);
      if (loaded instanceof Promise) return loaded.then((values) => this.isInChunk(chunk, values));
      const { fences = 0 } = loaded;
      if (current === first && !(fences & 1) || current === last && !(fences & 2)) return true;
      const next = this.position + 1;
      if (current !== last || next >= this.term[3]!) return false;
      const header = this.header(next);
      if (header instanceof Promise) return header.then((found) => this.enter(found) && this.isInChunk(found));
      if (!this.enter(header)) return false;
      chunk = header;
      values = undefined;
    }
  }
  /** Go on to the next chunk if it begins with the current ordinal. */
  private enter(next: PostingChunk): boolean {
    if (next[4] !== this.current) return false;
    this.tick();
    this.position++;
    this.clearCurrentChunk();
    return true;
  }
  /** Known chunk data can advance without creating another promise or cache lookup. */
  seekLocal(target: number): number | Promise<number> {
    if (this.current >= target) return this.current;
    const ids = this.residentIds;
    if (!ids || this.currentHeader![5] < target) return this.seek(target);
    this.tick();
    const chunk = this.currentHeader!;
    if (this.residentBitmap) {
      const offset = target - this.residentBase;
      if (ids[offset >>> 5]! & (1 << (offset & 31))) {
        this.residentOffset = offset;
        return (this.current = target);
      }
    } else {
      const next = this.residentOffset + 1;
      const ordinal = ids[next]! + this.residentBase;
      if (ordinal >= target) {
        this.residentOffset = next;
        return (this.current = ordinal);
      }
    }
    this.residentOffset = seekPostingChunk(ids, chunk, target, this.residentOffset + 1);
    return (this.current = postingChunkOrdinal(ids, chunk, this.residentOffset));
  }
  seek(target: number): number | Promise<number> {
    if (this.current >= target) return this.current;
    this.tick();
    if (this.term.length === 2 || target > this.term[5]) {
      if (this.retainCurrent) this.clearCurrentChunk();
      return (this.current = Infinity);
    }
    const chunk = this.currentHeader;
    if (chunk && chunk[5] >= target) return this.seekCurrentChunk(target, chunk);
    if (this.retainCurrent) this.clearCurrentChunk();
    const lo = this.position, hi = this.term[3];
    if (chunk && lo + 1 < hi) {
      const next = this.header(lo + 1);
      return next instanceof Promise
        ? this.seekPendingNextHeader(target, lo + 1, hi, next)
        : this.seekAfterNextHeader(target, lo + 1, hi, next);
    }
    return this.seekHeaders(target, chunk ? lo + 1 : lo, hi);
  }
  private async seekPendingNextHeader(target: number, index: number, end: number, pending: Promise<PostingChunk>): Promise<number> {
    return this.seekAfterNextHeader(target, index, end, await pending);
  }
  private seekAfterNextHeader(target: number, index: number, end: number, chunk: PostingChunk): number | Promise<number> {
    if (chunk[5] < target) return this.seekHeaders(target, index + 1, end);
    this.position = index;
    this.currentHeader = chunk;
    return this.seekCurrentChunk(target, chunk);
  }
  /** Stay synchronous while descriptors are resident; resume only an actual page read. */
  private seekHeaders(target: number, lo: number, hi: number, winning?: PostingChunk): number | Promise<number> {
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      const located = this.header(mid);
      if (located instanceof Promise) return this.seekPendingHeader(target, lo, hi, winning, located);
      if (located[5] < target) lo = mid + 1;
      else {
        hi = mid;
        winning = located;
      }
    }
    this.position = lo;
    if (lo >= this.term[3]!) return (this.current = Infinity);
    this.currentHeader = winning!;
    return this.seekCurrentChunk(target, winning!);
  }
  private async seekPendingHeader(
    target: number, lo: number, hi: number, winning: PostingChunk | undefined, pending: Promise<PostingChunk>
  ): Promise<number> {
    const header = await pending;
    const mid = lo + Math.floor((hi - lo) / 2);
    return header[5] < target
      ? this.seekHeaders(target, mid + 1, hi, winning)
      : this.seekHeaders(target, lo, mid, header);
  }
  private seekCurrentChunk(target: number, chunk: PostingChunk): number | Promise<number> {
    if (chunk[4] >= target) return (this.current = chunk[4]);
    const loaded = this.retainCurrent ? this.loadCurrentChunk(chunk) : this.source.chunk(chunk);
    return loaded instanceof Promise
      ? this.seekPendingChunk(target, chunk, loaded)
      : this.seekLoadedChunk(target, chunk, loaded);
  }
  private async seekPendingChunk(target: number, chunk: PostingChunk, pending: Promise<PostingChunkValues>): Promise<number> {
    return this.seekLoadedChunk(target, chunk, await pending);
  }
  private seekLoadedChunk(target: number, chunk: PostingChunk, ids: PostingChunkValues): number {
    const position = seekPostingChunk(ids, chunk, target, this.retainCurrent ? this.residentOffset : 0);
    if (this.retainCurrent) this.residentOffset = position;
    return (this.current = postingChunkOrdinal(ids, chunk, position));
  }
  async membershipWindow(target: number): Promise<{ values: Uint32Array; upper: number } | undefined> {
    const first = await this.seek(target);
    if (first === Infinity) return undefined;
    this.tick();
    if (this.term.length === 2) return { values: Uint32Array.of(first), upper: first };
    let chunk = this.currentHeader;
    if (!chunk) {
      const located = this.header(this.position);
      chunk = located instanceof Promise ? await located : located;
      this.currentHeader = chunk;
    }
    const loaded = this.loadCurrentChunk(chunk);
    const values = postingChunkOrdinals(loaded instanceof Promise ? await loaded : loaded, chunk, first);
    return { values, upper: chunk[5] };
  }
  /** Stop counting as soon as this list cannot improve the current local candidate set. */
  async smallerMembershipWindow(lower: number, upper: number, bestCount: number, scratch: MembershipBuffer): Promise<Uint32Array | undefined> {
    this.tick();
    const first = await this.seek(lower);
    if (first > upper) return new Uint32Array(0);
    if (bestCount <= 1) return undefined;
    if (this.term.length === 2) return Uint32Array.of(first);
    let count = 0, buffer: Uint32Array | undefined;
    for (let index = this.position; index < this.term[3]; index++) {
      this.tick();
      const located = index === this.position && this.currentHeader ? this.currentHeader : this.header(index);
      const header = located instanceof Promise ? await located : located;
      if (header[4] > upper) break;
      let values: PostingChunkValues | undefined, length = header[3];
      if (header[4] < lower || header[5] > upper) {
        const loaded = this.loadCurrentChunk(header);
        values = loaded instanceof Promise ? await loaded : loaded;
        length = countPostingChunkRange(values, header, lower, upper, bestCount - count);
      }
      if (count + length >= bestCount) return undefined;
      if (length) {
        if (!values) {
          const loaded = this.loadCurrentChunk(header);
          values = loaded instanceof Promise ? await loaded : loaded;
        }
        if (!buffer) {
          if (!scratch.values || scratch.values.length < bestCount - 1)
            scratch.values = new Uint32Array(bestCount - 1);
          buffer = scratch.values;
        }
        count = copyPostingChunkRange(values, header, lower, upper, buffer, count);
      }
      if (header[5] >= upper) break;
    }
    return buffer ? buffer.subarray(0, count) : new Uint32Array(0);
  }
}

/** A list of an older slice, without the bounds of chunks that lost their rows once a search has many candidates. */
class SliceListCursor implements Cursor {
  private checked = -1;
  constructor(private readonly list: ListCursor, private readonly memory: OrdinalMemory) {}
  peek(): number { return this.list.peek(); }
  isUnchecked(): boolean {
    const ordinal = this.list.peek();
    return this.memory.unchecked <= 0 && ordinal !== this.checked && ordinal !== Infinity;
  }
  seek(target: number): number | Promise<number> {
    for (;;) {
      const located = this.list.seek(target);
      if (located instanceof Promise) return located.then((ordinal) => this.seek(ordinal));
      if (!this.isUnchecked()) return located;
      const listed = this.list.isListed();
      if (listed instanceof Promise) return listed.then((isRow) => this.settle(located, isRow));
      if (listed) return (this.checked = located);
      target = located + 1;
    }
  }
  private settle(ordinal: number, isRow: boolean): number | Promise<number> {
    return isRow ? (this.checked = ordinal) : this.seek(ordinal + 1);
  }
}

class UnionCursor implements Cursor {
  private heap: Cursor[];
  constructor(cursors: Cursor[], private tick: () => void) {
    this.heap = cursors.filter((cursor) => cursor.peek() !== Infinity);
    for (let i = (this.heap.length >>> 1) - 1; i >= 0; i--) this.down(i);
  }
  peek(): number {
    return this.heap[0]?.peek() ?? Infinity;
  }
  private down(start: number): void {
    let i = start;
    for (;;) {
      let child = i * 2 + 1;
      if (child >= this.heap.length) break;
      if (child + 1 < this.heap.length && this.heap[child + 1]!.peek() < this.heap[child]!.peek())
        child++;
      if (this.heap[i]!.peek() <= this.heap[child]!.peek()) break;
      [this.heap[i], this.heap[child]] = [this.heap[child]!, this.heap[i]!];
      i = child;
    }
  }
  /** Without a promise until a cursor needs a read. */
  seek(target: number): number | Promise<number> {
    while (this.peek() < target || this.heap[0]?.isUnchecked?.()) {
      this.tick();
      const located = this.heap[0]!.seek(target);
      if (located instanceof Promise) return this.resume(target, located);
      this.settle();
    }
    return this.peek();
  }
  private async resume(target: number, pending: Promise<number>): Promise<number> {
    await pending;
    this.settle();
    return this.seek(target);
  }
  /** The first cursor has advanced. */
  private settle(): void {
    if (this.heap[0]!.peek() === Infinity) {
      const last = this.heap.pop()!;
      if (this.heap.length) this.heap[0] = last;
    }
    if (this.heap.length) this.down(0);
  }
}

/** Seek sorted intersections rather than creating a complete array of matching documents. */
class IntersectionCursor implements Cursor {
  private current = -1;
  constructor(private cursors: Cursor[], private tick: () => void) {}
  peek(): number {
    return this.current;
  }
  seek(target: number): number | Promise<number> {
    if (this.current >= target) return this.current;
    if (!this.cursors.length) return (this.current = Infinity);
    return this.agree(target, 0, false);
  }
  /** Seek every cursor in turn until none of them passes the candidate. */
  private agree(candidate: number, index: number, changed: boolean): number | Promise<number> {
    for (;; index = 0, changed = false) {
      for (; index < this.cursors.length; index++) {
        this.tick();
        const located = this.cursors[index]!.seek(candidate);
        if (located instanceof Promise) return this.resume(located, candidate, index, changed);
        if (located === Infinity) return (this.current = Infinity);
        if (located > candidate) {
          candidate = located;
          changed = true;
        }
      }
      if (!changed) return (this.current = candidate);
    }
  }
  private async resume(pending: Promise<number>, candidate: number, index: number, changed: boolean): Promise<number> {
    const located = await pending;
    if (located === Infinity) return (this.current = Infinity);
    return this.agree(Math.max(candidate, located), index + 1, changed || located > candidate);
  }
}

/** Intersect singleton term groups within one bounded anchor chunk at a time. */
class LocalMembershipIntersectionCursor implements Cursor {
  private current = -1;
  private values: Uint32Array = new Uint32Array(0);
  private position = 0;
  private upper = -1;
  private nextTarget = 0;
  private driver = 0;
  // Keep a winning view intact while the other buffer tests the next list.
  private readonly candidateBuffers: readonly [MembershipBuffer, MembershipBuffer] = [{}, {}];
  constructor(private cursors: ListCursor[], private tick: () => void) {
    for (const cursor of cursors) cursor.retainCurrentChunk();
  }
  private exhaust(): number {
    for (const cursor of this.cursors) cursor.clearCurrentChunk();
    return (this.current = Infinity);
  }
  peek(): number { return this.current; }
  seek(target: number): number | Promise<number> {
    const located = this.seekBuffered(target);
    return typeof located === 'number' ? located : this.resumeSeek(target, located);
  }
  private seekBuffered(target: number): number | Promise<number | undefined> {
    if (this.current >= target) return this.current;
    while (this.position < this.values.length) {
      const candidate = this.values[this.position++]!;
      if (candidate < target) continue;
      this.tick();
      const located = this.probeCandidate(candidate, 0);
      if (located !== undefined) return located;
    }
    return this.prepareWindow(target);
  }
  private async resumeSeek(target: number, pending: Promise<number | undefined>): Promise<number> {
    let value = await pending;
    while (value === undefined) {
      const located = this.seekBuffered(target);
      value = typeof located === 'number' ? located : await located;
    }
    return value;
  }
  /** Buffered candidates need no promise unless a probe actually reads another page. */
  private probeCandidate(candidate: number, from: number): number | undefined | Promise<number | undefined> {
    for (let index = from; index < this.cursors.length; index++) {
      if (index === this.driver) continue;
      this.tick();
      const located = this.cursors[index]!.seekLocal(candidate);
      if (located instanceof Promise) return this.resumeProbe(candidate, index + 1, located);
      if (located === Infinity) return this.exhaust();
      if (this.rejectCandidate(candidate, located)) return undefined;
    }
    return (this.current = candidate);
  }
  private resumeProbe(candidate: number, next: number, pending: Promise<number>): Promise<number | undefined> {
    return pending.then((value) => {
      if (value === Infinity) return this.exhaust();
      return this.rejectCandidate(candidate, value) ? undefined : this.probeCandidate(candidate, next);
    });
  }
  private rejectCandidate(candidate: number, value: number): boolean {
    if (value <= candidate) return false;
    if (value > this.upper) {
      this.position = this.values.length;
      this.nextTarget = Math.max(this.nextTarget, value);
    } else {
      while (this.position < this.values.length && this.values[this.position]! < value) {
        this.tick();
        this.position++;
      }
    }
    return true;
  }
  private async prepareWindow(target: number): Promise<number | undefined> {
    let lower = Math.max(target, this.nextTarget);
    for (;;) {
      this.values = new Uint32Array(0);
      this.position = 0;
      lower = Math.max(lower, target, this.nextTarget);
      this.tick();
      const known = this.cursors[0]!.peek();
      if (known >= lower) {
        let same = true;
        for (let index = 1; index < this.cursors.length; index++) {
          this.tick();
          if (this.cursors[index]!.peek() !== known) {
            same = false;
            break;
          }
        }
        if (same) {
          this.nextTarget = known + 1;
          return known === Infinity ? this.exhaust() : (this.current = known);
        }
      }
      // Each current peer position is a lower bound on any remaining match.
      for (let index = 1; index < this.cursors.length; index++) {
        const current = this.cursors[index]!.peek();
        if (current === Infinity) return this.exhaust();
        if (current > lower) lower = current;
      }
      let window = await this.cursors[0]!.membershipWindow(lower);
      if (!window) return this.exhaust();
      let values = window.values;
      this.upper = window.upper;
      this.nextTarget = this.upper + 1;
      window = undefined;
      lower = values[0]!;
      for (let index = 1; index < this.cursors.length; index++) {
        this.tick();
        const located = this.cursors[index]!.seekLocal(lower);
        const value = located instanceof Promise ? await located : located;
        if (value === Infinity) return this.exhaust();
        if (value > lower) lower = value;
      }
      if (lower > this.upper) continue;
      values = values.subarray(postingOrdinalLowerBound(values, lower));
      this.driver = 0;
      let bufferIndex = 0;
      for (let index = 1; index < this.cursors.length; index++) {
        const smaller = await this.cursors[index]!.smallerMembershipWindow(
          lower, this.upper, values.length, this.candidateBuffers[bufferIndex]!
        );
        if (smaller) {
          values = smaller;
          this.driver = index;
          bufferIndex = 1 - bufferIndex;
          if (!values.length) break;
        }
      }
      this.values = values;
      return undefined;
    }
  }
}

/** An intersection of lists of older slices, without the bounds of chunks that lost their rows once a search has many candidates. */
class SliceIntersectionCursor implements Cursor {
  private readonly inner: LocalMembershipIntersectionCursor;
  constructor(private readonly lists: ListCursor[], private readonly memory: OrdinalMemory, tick: () => void) {
    this.inner = new LocalMembershipIntersectionCursor(lists, tick);
  }
  peek(): number { return this.inner.peek(); }
  seek(target: number): number | Promise<number> {
    return this.memory.unchecked <= 0 ? this.seekListed(target) : this.inner.seek(target);
  }
  private async seekListed(target: number): Promise<number> {
    for (;;) {
      const located = await this.inner.seek(target);
      if (located === Infinity || await this.isListed(located)) return located;
      target = located + 1;
    }
  }
  private async isListed(ordinal: number): Promise<boolean> {
    // The list that supplied the candidates can still be before this one.
    for (const list of this.lists) if (await list.seek(ordinal) !== ordinal || !await list.isListed()) return false;
    return true;
  }
}

/**
 * Read one immutable generation. The lexicon contains terms and page offsets,
 * not source objects. Live write/delete capture is deliberately not claimed here.
 */
export class PostingReader {
  private directory: DirectoryEntry[] = [];
  private readonly source: PostingSearchSource<number>;
  private readonly lists: PostingListSource = {
    descriptor: (index) => this.readDescriptor(index),
    chunk: (chunk) => this.readChunk(chunk),
  };
  private opened?: Promise<void>;
  private readonly lexicon: DecodedPages<PostingLexiconPage>;
  private readonly descriptors: DecodedPages<Uint8Array>;
  private readonly postings: DecodedPages<Uint8Array>;
  private readonly idPages: DecodedPages<PostingObjectIdPage>;
  private chunkCache: ByteCache<PostingChunkValues>;
  private idCache: ByteCache<PostingObjectIdBlock>;
  private readonly cacheLimit: number;
  private decodedCacheBudget?: CacheBudget;
  /** Shared by the segments of an incremental index. */
  private indexCache: PostingIndexCache | undefined;
  /** Its slices number pages and ordinals by themselves; decoding a page translates them. */
  private base: PostingBase | undefined;
  private matchedTermLimitError: Error | undefined;
  readonly counters = {
    storeReads: 0,
    pagesRead: 0,
    pageDecodes: 0,
    chunkDecodes: 0,
    lexiconBytes: 0,
    lexiconEstimatedBytes: 0,
    directoryBytes: 0,
    directoryEstimatedBytes: 0,
    cursorSteps: 0,
  };
  constructor(
    readonly manifest: PostingManifest,
    private store: PostingPageStore,
    private options: PostingReaderOptions = {}
  ) {
    const m = manifest;
    const lexiconLimit = options.maxLexiconBytes ?? 32 * 1048576;
    const termLimit = options.maxMatchedTerms ?? 20000;
    if (
      !Number.isSafeInteger(lexiconLimit) ||
      lexiconLimit < 1024 ||
      !Number.isSafeInteger(termLimit) ||
      termLimit < 1
    )
      throw new Error('POSTING_READER_LIMIT_INVALID');
    if (
      m.format !== POSTING_INDEX_COMPATIBILITY_VERSION ||
      typeof m.generation !== 'string' || !m.generation
    )
      throw new Error('POSTING_MANIFEST_INVALID');
    if (!Array.isArray(m.kinds) || !m.kinds.length)
      throw new Error('POSTING_MANIFEST_INVALID');
    if (m.kinds.some((kind) => typeof kind !== 'string' || !kind) || new Set(m.kinds).size !== m.kinds.length)
      throw new Error('POSTING_MANIFEST_INVALID');
    for (const count of [m.documents, m.terms, m.directoryPages, m.lexiconPages, m.descriptorPages, m.postingPages, m.idPages, m.idsPerPage, m.descriptorsPerPage]) {
      if (!Number.isSafeInteger(count) || count < 0)
        throw new Error('POSTING_MANIFEST_INVALID');
    }
    if (m.documents > 0xffffffff)
      throw new Error('POSTING_MANIFEST_INVALID');
    if (m.postingPages > maxPostingPages || m.descriptorsPerPage < 1)
      throw new Error('POSTING_MANIFEST_INVALID');
    if (m.idsPerPage < 1 || m.idsPerPage > 4096)
      throw new Error('POSTING_MANIFEST_INVALID');
    if (m.idPages < Math.ceil(m.documents / m.idsPerPage))
      throw new Error('POSTING_MANIFEST_INVALID');
    const budgets = [
      options.pageCacheBytes ?? 4 * 1048576,
      options.chunkCacheBytes ?? 4 * 1048576,
      options.idCacheBytes ?? 2 * 1048576,
    ];
    if (budgets.some((value) => !Number.isSafeInteger(value) || value < 0))
      throw new Error('POSTING_CACHE_LIMIT_INVALID');
    this.cacheLimit = budgets[0]! + budgets[1]! + budgets[2]! + lexiconLimit;
    const shared = options.pageCacheBytes === undefined &&
      options.chunkCacheBytes === undefined && options.idCacheBytes === undefined &&
      options.maxLexiconBytes === undefined
      ? new CacheBudget(lexiconLimit + budgets[1]!) : undefined;
    this.decodedCacheBudget = shared;
    const pageBudget = new CacheBudget(budgets[0]!), byteLength = (page: Uint8Array) => page.byteLength;
    this.descriptors = new DecodedPages('descriptors', new ByteCache(budgets[0]!, pageBudget),
      (raw, page) => {
        this.base?.renumberDescriptors(raw, page);
        return copyPage(raw, this.indexCache?.values);
      }, byteLength);
    this.postings = new DecodedPages('postings', new ByteCache(budgets[0]!, pageBudget),
      (raw) => copyPage(raw, this.indexCache?.sources), byteLength);
    // The metadata of views, objects and the cache entry is calibrated.
    this.idPages = new DecodedPages('ids', new ByteCache(budgets[0]!, pageBudget),
      (raw, page) => this.decodeIdPage(raw, page), ({ bytes, offsets }) => bytes.byteLength + offsets.byteLength + 704);
    this.chunkCache = new ByteCache(shared?.limit ?? budgets[1]!, shared);
    this.idCache = new ByteCache(budgets[2]!);
    this.lexicon = new DecodedPages('lexicon', new ByteCache(shared?.limit ?? lexiconLimit, shared),
      (raw, page) => this.decodeLexiconPage(raw, page), (page) => page.bytes);
    this.source = {
      generation: m.generation,
      kinds: m.kinds,
      open: () => this.open(),
      openSession: (query, tick) => this.openSession(query, tick),
    };
  }
  /** Segments of an incremental index spend one byte budget, besides their small directories. */
  private shareCache(cache: PostingIndexCache, base?: PostingBase): void {
    this.indexCache = cache;
    this.base = base;
    this.descriptors.cache = new ByteCache(cache.values.limit, cache.values);
    this.postings.cache = new ByteCache(cache.sources.limit, cache.sources);
    this.idPages.cache = new ByteCache(cache.sources.limit, cache.sources);
    this.chunkCache = new ByteCache(cache.values.limit, cache.values);
    this.idCache = new ByteCache(cache.ids.limit, cache.ids);
    this.lexicon.cache = new ByteCache(cache.values.limit, cache.values);
  }
  /** A merged segment serves only earlier snapshots, which can read its pages again. */
  private releaseCache(): void {
    this.descriptors.cache.clear();
    this.postings.cache.clear();
    this.idPages.cache.clear();
    this.chunkCache.clear();
    this.idCache.clear();
    this.lexicon.cache.clear();
  }
  /** Counters make cold loads and repeated Base64 decoding visible in benchmarks. */
  cacheUsage(): { pages: number; chunks: number; ids: number; directory: number; lexicon: number; limit: number } {
    return {
      pages: this.descriptors.cache.bytes + this.postings.cache.bytes + this.idPages.cache.bytes,
      chunks: this.chunkCache.bytes,
      ids: this.idCache.bytes,
      directory: this.counters.directoryEstimatedBytes,
      lexicon: this.lexicon.cache.bytes,
      limit: this.cacheLimit,
    };
  }
  /** Load only the sparse block directory; terms and chunk descriptors remain paged. */
  async open(): Promise<void> {
    if (!this.opened)
      this.opened = this.loadDirectory().catch((error) => {
        this.opened = undefined;
        this.directory = [];
        throw error;
      });
    await this.opened;
  }
  private async loadDirectory(): Promise<void> {
    const entries: DirectoryEntry[] = [];
    const maximum = this.options.maxLexiconBytes ?? 32 * 1048576;
    let retained = 0, decodedBytes = 0, previous = '';
    for (let start = 0; start < this.manifest.directoryPages; start += 4) {
      const numbers = Array.from({ length: Math.min(4, this.manifest.directoryPages - start) }, (_, i) => start + i);
      this.counters.storeReads++;
      const pages = await this.store.readPages(this.manifest.generation, 'directory', numbers);
      this.counters.pagesRead += pages.size;
      for (const number of numbers) {
        const payload = pages.get(number);
        if (!payload) throw new Error('POSTING_DIRECTORY_PAGE_MISSING');
        const decoded = inflatePostingPage(payload, 262144, 66560);
        this.counters.pageDecodes++;
        decodedBytes += decoded.byteLength;
        const raw: unknown = JSON.parse(new TextDecoder().decode(decoded));
        if (!Array.isArray(raw)) throw new Error('POSTING_DIRECTORY_INVALID');
        const firstPage = this.base?.part('directory', number).lexicon ?? 0;
        for (const entry of raw) {
          if (!isDirectoryEntry(entry) ||
              entry[0] <= previous || entry[1] + firstPage !== entries.length)
            throw new Error('POSTING_DIRECTORY_INVALID');
          const value: DirectoryEntry = [entry[0], entries.length];
          entries.push(value);
          previous = value[0];
          retained += 56 + 2 * value[0].length;
          if (retained > maximum || decodedBytes > maximum)
            throw new Error('POSTING_LEXICON_BUDGET_EXCEEDED');
        }
      }
    }
    if (entries.length !== this.manifest.lexiconPages)
      throw new Error('POSTING_DIRECTORY_COUNT_MISMATCH');
    this.directory = entries;
    if (!this.indexCache) {
      const shared = this.decodedCacheBudget;
      if (shared)
        shared.resize(this.cacheLimit - this.idPages.cache.limit - this.idCache.limit - retained);
      this.lexicon.cache = new ByteCache(shared?.limit ?? maximum - retained, shared);
    }
    this.counters.directoryBytes = decodedBytes;
    this.counters.directoryEstimatedBytes = retained;
    this.counters.lexiconEstimatedBytes = retained;
  }
  private directoryLowerBound(term: string): number {
    let lo = 0, hi = this.directory.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.directory[mid]![0] < term) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  private exactPage(term: string): number | undefined {
    const entry = this.directory[this.directoryLowerBound(term)];
    return entry?.[1];
  }
  private decodeLexiconPage(raw: Uint8Array, number: number): PostingLexiconPage {
    const page = new PostingLexiconPage(raw, this.indexCache?.values), fence = this.directory[number];
    this.counters.lexiconBytes += raw.byteLength;
    if (!fence || !page.length || page.term(page.length - 1) !== fence[0] ||
        (number > 0 && page.term(0) <= this.directory[number - 1]![0]))
      throw new Error('POSTING_DIRECTORY_FENCE_MISMATCH');
    this.base?.renumberTerms(page, number);
    return page;
  }
  private readDescriptor(index: number): PostingChunk | Promise<PostingChunk> {
    const page = Math.floor(index / this.manifest.descriptorsPerPage);
    const position = index % this.manifest.descriptorsPerPage;
    const cached = this.descriptors.cache.get(page);
    if (cached) return descriptorAt(cached, position);
    return this.readDescriptorPage(page, position);
  }
  private async readDescriptorPage(page: number, position: number): Promise<PostingChunk> {
    return descriptorAt(await this.readPage(this.descriptors, page), position);
  }
  private readPage<T>(pages: DecodedPages<T>, number: number): T | Promise<T> {
    const cached = pages.cache.get(number);
    if (cached) return cached;
    if (!pages.pending.has(number)) this.startReads(pages, [number]);
    return pages.pending.get(number)!;
  }
  /** Read the pages that are neither cached nor being read, in one request. */
  private startReads<T>(pages: DecodedPages<T>, numbers: readonly number[]): void {
    const missing = numbers.filter((number) => !pages.cache.has(number) && !pages.pending.has(number));
    if (!missing.length) return;
    const read = this.fetchPages(pages.kind, missing);
    for (const number of missing) {
      const pending = read.then(({ pages: stored }) => {
        const raw = this.inflate(pages.kind, number, stored), page = pages.decode(raw, number);
        releasePostingPage(raw);
        pages.cache.put(number, page, pages.bytes(page));
        return page;
      }).finally(() => pages.pending.delete(number));
      pages.pending.set(number, pending);
    }
    this.closeReads(read);
  }
  private readPages<T>(pages: DecodedPages<T>, numbers: readonly number[]): Promise<T[]> {
    this.startReads(pages, numbers);
    return completeReads(numbers.map(async (number) => this.readPage(pages, number)));
  }
  /** Callbacks run in order, so by now every page of the read was decoded. */
  private closeReads(read: ReturnType<PostingReader['fetchPages']>): void {
    read.then(({ memory }) => { if (spareReads.length < keptReads) spareReads.push(memory); }, () => undefined);
  }
  private async fetchPages(kind: PostingPageKind, numbers: readonly number[]) {
    this.counters.storeReads++;
    const memory = spareReads.pop() ?? new PostingReadMemory();
    const pages = await this.store.readPages(this.manifest.generation, kind, numbers, memory);
    this.counters.pagesRead += pages.size;
    return { pages, memory };
  }
  private inflate(kind: PostingPageKind, page: number, pages: ReadonlyMap<number, PostingBytes>): Uint8Array {
    const value = pages.get(page);
    if (!value) throw new Error('POSTING_PAGE_MISSING:' + kind + ':' + page);
    this.counters.pageDecodes++;
    // Each printable ASCII ID has one length byte and at most 128 payload bytes.
    const maxBytes = kind === 'ids' ? this.manifest.idsPerPage * 129 : kind === 'lexicon' ? 262144 : 131072;
    return inflatePostingPage(value, maxBytes, kind === 'lexicon' ? 66560 : 33792);
  }
  private readChunk(chunk: PostingChunk): PostingChunkValues | Promise<PostingChunkValues> {
    // Native bounds: <1M pages, <128 KiB offset and at most 4096 five-byte IDs.
    // The complete page/offset/length identity fits exactly below 2^52.
    const key = (chunk[0] * 131072 + chunk[1]) * 32768 + chunk[2];
    const hit = this.chunkCache.get(key);
    if (hit) return hit;
    const page = this.postings.cache.get(chunk[0]);
    return page ? this.decodeChunk(page, chunk, key) : this.loadChunk(chunk, key);
  }
  private async loadChunk(chunk: PostingChunk, key: number): Promise<PostingChunkValues> {
    const page = await this.readPage(this.postings, chunk[0]);
    // Another search may have waited for the same page.
    return this.chunkCache.get(key) ?? this.decodeChunk(page, chunk, key);
  }
  private decodeChunk(page: Uint8Array, chunk: PostingChunk, key: number): PostingChunkValues {
    if (chunk[1] + chunk[2] > page.byteLength) throw new Error('POSTING_CHUNK_OUTSIDE_PAGE');
    const count = chunk[3];
    if (count < 1 || count > decodedChunk.length) throw new Error('POSTING_CHUNK_COUNT');
    const part = this.base?.part('postings', chunk[0]), rows = part?.rows;
    readPostingIds(page, chunk[1], chunk[1] + chunk[2], count, part?.documents ?? this.manifest.documents, decodedChunk, 0);
    if (isOutsideBounds(decodedChunk, 0, count, rows, chunk[4], chunk[5])) throw new Error('POSTING_CHUNK_BOUND_MISMATCH');
    let fences = 0;
    if (rows) {
      rows.apply(decodedChunk, 0, count);
      let start = 0, end = count - 1;
      while (start < end && decodedChunk[start] === dropped) start++;
      while (end > start && decodedChunk[end] === dropped) end--;
      fences = (decodedChunk[start] === chunk[4] ? 0 : 1) | (decodedChunk[end] === chunk[5] ? 0 : 2);
      // The descriptor keeps its count and bounds, so repeat other rows in place of dropped ones.
      decodedChunk[0] = chunk[4];
      for (let index = 1; index < count; index++) if (decodedChunk[index] === dropped) decodedChunk[index] = decodedChunk[index - 1]!;
      decodedChunk[count - 1] = chunk[5];
    }
    this.counters.chunkDecodes++;
    const values: PostingChunkValues = compactPostingChunk(decodedChunk, chunk, this.indexCache?.values);
    if (fences) values.fences = fences;
    this.chunkCache.put(key, values, values.byteLength + chunkEntryBytes);
    return values;
  }
  /** Add entries of a page after checking them against this generation's bounds. */
  private addMatches(matches: PostingMatches, page: PostingLexiconPage, from: number, to: number): void {
    const { documents, descriptorPages, descriptorsPerPage } = this.manifest, { first, lists, fields } = page;
    // A slice of a base can still have a removed last row, and lists of one row that was dropped.
    const end = this.base ? documents + 1 : documents;
    for (let index = from; index < to; index++) {
      const at = lists[index]!;
      if (page.ordinal(index) !== undefined ? first[index]! >= end && !(this.base && first[index] === dropped)
        : first[index]! < 2 || fields[at + 1]! < 1 || fields[at + 3]! < fields[at + 2]! || fields[at + 3]! >= end ||
          fields[at]! + fields[at + 1]! > descriptorPages * descriptorsPerPage)
        throw new Error('POSTING_TERM_INVALID');
    }
    matches.ranges.push({ page, from, to });
    matches.count += to - from;
  }
  /** Coalesce a multi-gram lookup into bounded reads of distinct lexicon blocks. */
  private async exactMany(terms: readonly string[], includeCaseSensitiveKeys = false): Promise<readonly PostingMatches[]> {
    const keys = terms.flatMap((term) => includeCaseSensitiveKeys ? [term, caseSensitivePostingPrefix + term] : [term]);
    const pages = [...new Set(keys.map((key) => this.exactPage(key)).filter((number): number is number => number !== undefined))];
    for (let offset = 0; offset < pages.length; offset += 4)
      await this.readPages(this.lexicon, pages.slice(offset, offset + 4));
    return completeReads(terms.map((term) => this.exact(term, includeCaseSensitiveKeys)));
  }
  private async exact(term: string, includeCaseSensitiveKeys = false): Promise<PostingMatches> {
    const matches: PostingMatches = { ranges: [], count: 0 };
    for (const key of includeCaseSensitiveKeys ? [term, caseSensitivePostingPrefix + term] : [term]) {
      const number = this.exactPage(key);
      if (number === undefined) continue;
      const page = await this.readPage(this.lexicon, number);
      const index = page.lowerBound(key);
      if (index < page.length && page.equals(index, key)) this.addMatches(matches, page, index, index + 1);
    }
    return matches;
  }
  private async prefixMany(words: readonly string[], includeCaseSensitiveKeys: boolean): Promise<PostingMatches[]> {
    const reads = words.map((word) => this.prefix('w|' + word, includeCaseSensitiveKeys));
    return Promise.all(reads).catch(async (error: unknown) => {
      const settled = await Promise.allSettled(reads);
      const complete: PostingMatches[] = [];
      for (const result of settled) {
        if (result.status === 'fulfilled') complete.push(result.value);
        else if (!this.matchedTermLimitError || result.reason !== this.matchedTermLimitError)
          throw result.reason;
      }
      // Every true match belongs to each complete group. Discard an overflowing
      // group entirely; the current-source ranker still verifies every word.
      // A complete empty group proves this tier empty and must be retained.
      if (complete.length) return complete;
      throw error;
    });
  }
  private async prefix(term: string, includeCaseSensitiveKeys = false): Promise<PostingMatches> {
    const matches: PostingMatches = { ranges: [], count: 0 };
    await this.appendMatchingTerms(matches, term);
    if (includeCaseSensitiveKeys) await this.appendMatchingTerms(matches, caseSensitivePostingPrefix + term);
    return matches;
  }
  private async appendMatchingTerms(matches: PostingMatches, term: string): Promise<void> {
    const limit = this.options.maxMatchedTerms ?? 20000;
    for (let index = this.directoryLowerBound(term); index < this.directory.length; index++) {
      const page = await this.readPage(this.lexicon, this.directory[index]![1]);
      const from = page.lowerBound(term), to = page.prefixEnd(from, term);
      if (matches.count + to - from > limit)
        throw (this.matchedTermLimitError ??= new Error('POSTING_MATCHED_TERM_LIMIT'));
      if (from < to) this.addMatches(matches, page, from, to);
      if (to < page.length) return;
    }
  }
  private async cursor(matches: PostingMatches, memory: OrdinalMemory, tick: () => void): Promise<Cursor> {
    const cursors: Cursor[] = [];
    let ids = 0, short = 0;
    for (const { page, from, to } of matches.ranges)
      for (let index = from; index < to; index++) if (page.ordinal(index) !== undefined) ids++;
    const singles = ids;
    for (const { page, from, to } of matches.ranges)
      for (let index = from; index < to; index++) {
        if (page.ordinal(index) !== undefined) continue;
        if (matches.count > 1 && isShortList(page, index, ids)) {
          ids += page.first[index]!;
          short++;
        } else {
          const list = new ListCursor(listTermAt(page, index), this.lists, tick);
          cursors.push(this.base?.hasOlderSlices ? new SliceListCursor(list, memory) : list);
        }
      }
    if (ids) {
      const ordinals = memory.take(ids);
      let at = 0;
      for (const { page, from, to } of matches.ranges)
        for (let index = from; index < to; index++)
          if (page.ordinal(index) !== undefined) ordinals[at++] = page.first[index]!;
      if (short) await this.readShortLists(matches, ordinals, singles, tick);
      cursors.push(new OrdinalCursor(ordinals.sort(), tick));
    }
    if (!cursors.length) return emptyCursor();
    return cursors.length === 1 ? cursors[0]! : new UnionCursor(cursors, tick);
  }
  /** Neighboring terms have neighboring chunks, so this reads few pages. */
  private async readShortLists(
    { ranges }: PostingMatches, ordinals: Uint32Array, at: number, tick: () => void
  ): Promise<void> {
    const { documents, descriptorsPerPage } = this.manifest;
    let number = -1, page!: Uint8Array, descriptorPage = -1, descriptors!: Uint8Array;
    for (const { page: { first, lists, fields }, page: lexicon, from, to } of ranges) {
      for (let index = from; index < to; index++) {
        if (lexicon.ordinal(index) !== undefined || !isShortList(lexicon, index, at)) continue;
        tick();
        const count = first[index]!, entry = lists[index]!, descriptor = fields[entry]!;
        const located = Math.floor(descriptor / descriptorsPerPage);
        if (located !== descriptorPage) descriptors = await this.readPage(this.descriptors, descriptorPage = located);
        // The page, offset and length of `PostingChunk`.
        const chunk = descriptor % descriptorsPerPage * POSTING_DESCRIPTOR_BYTES, stored = uint32At(descriptors, chunk);
        if (stored !== number) page = await this.readPage(this.postings, number = stored);
        const start = uint32At(descriptors, chunk + 4), end = start + uint32At(descriptors, chunk + 8);
        if (end > page.byteLength) throw new Error('POSTING_CHUNK_OUTSIDE_PAGE');
        const part = this.base?.part('postings', stored), rows = part?.rows;
        readPostingIds(page, start, end, count, part?.documents ?? documents, ordinals, at);
        if (isOutsideBounds(ordinals, at, count, rows, fields[entry + 2]!, fields[entry + 3]!))
          throw new Error('POSTING_CHUNK_BOUND_MISMATCH');
        rows?.apply(ordinals, at, at + count);
        at += count;
      }
    }
  }
  private async intersection(
    groups: readonly PostingMatches[], memory: OrdinalMemory, tick: () => void
  ): Promise<Cursor> {
    // Sort by the posting lengths once so the smallest group drives the intersection.
    const groupsBySize: { matches: PostingMatches; size: number }[] = [];
    for (const matches of groups) {
      let size = 0;
      for (const { page, from, to } of matches.ranges)
        for (let index = from; index < to; index++) size += page.ordinal(index) === undefined ? page.first[index]! : 1;
      if (!size) return emptyCursor();
      groupsBySize.push({ matches, size });
    }
    groupsBySize.sort((a, b) => a.size - b.size);
    if (groupsBySize.length > 1 && groupsBySize.every(({ matches }) => matches.count === 1)) {
      const cursors = groupsBySize.map(({ matches: { ranges: [range] } }) =>
        new ListCursor(listTermAt(range!.page, range!.from), this.lists, tick));
      return this.base?.hasOlderSlices ? new SliceIntersectionCursor(cursors, memory, tick)
        : new LocalMembershipIntersectionCursor(cursors, tick);
    }
    return new IntersectionCursor(
      await completeReads(groupsBySize.map(({ matches }) => this.cursor(matches, memory, tick))),
      tick
    );
  }
  private cachedObjectId(ordinal: number): string | undefined {
    const block = this.idCache.get(Math.floor(ordinal / postingObjectIdBlockSize));
    return block && cachedPostingObjectId(block, ordinal % postingObjectIdBlockSize);
  }

  /** Rows of a base whose current terms are in a newer segment only need that segment's candidates. */
  private isPending(): ((ordinal: number) => boolean) | undefined {
    const { base } = this;
    return base?.keptRevisions.length ? (ordinal) => base.isPending(ordinal) : undefined;
  }

  private rememberObjectId(ordinal: number, id: string): void {
    const key = Math.floor(ordinal / postingObjectIdBlockSize);
    const previous = this.idCache.get(key);
    const block = cachePostingObjectId(previous, ordinal % postingObjectIdBlockSize, id, this.idCache.limit);
    if (block && block !== previous) this.idCache.put(key, block, postingObjectIdBlockBytes(block));
  }

  private async objectIds(ordinals: ArrayLike<number>): Promise<string[]> {
    const result = new Array<string>(ordinals.length);
    let pages: Map<number, PostingObjectIdPage | undefined> | undefined;
    let blockNumber = -1;
    let block: PostingObjectIdBlock | undefined;
    for (let index = 0; index < ordinals.length; index++) {
      const ordinal = ordinals[index]!;
      const number = Math.floor(ordinal / postingObjectIdBlockSize);
      if (number !== blockNumber) {
        blockNumber = number;
        block = this.idCache.get(number);
      }
      const id = block && cachedPostingObjectId(block, ordinal % postingObjectIdBlockSize);
      if (id !== undefined) {
        result[index] = id;
        continue;
      }
      const { page: pageNumber } = this.idPageOf(ordinal);
      pages ??= new Map();
      pages.set(pageNumber, undefined);
    }
    if (!pages) return result;
    const missing = [...pages.keys()];
    // Four pages at a time bound the memory of a cold response.
    for (let start = 0; start < missing.length; start += 4) {
      const batch = missing.slice(start, start + 4), loaded = await this.readPages(this.idPages, batch);
      for (let at = 0; at < batch.length; at++) pages.set(batch[at]!, loaded[at]);
    }
    for (let index = 0; index < ordinals.length; index++) {
      if (result[index] !== undefined) continue;
      const ordinal = ordinals[index]!;
      const { page, first } = this.idPageOf(ordinal), id = postingObjectIdAt(pages.get(page)!, ordinal - first);
      result[index] = id;
      this.rememberObjectId(ordinal, id);
    }
    return result;
  }

  /** The page with the ID of a row, and the first row of that page. */
  private idPageOf(ordinal: number): { page: number; first: number } {
    if (this.base) return this.base.idPage(ordinal);
    const { idsPerPage } = this.manifest, page = Math.floor(ordinal / idsPerPage);
    return { page, first: page * idsPerPage };
  }
  private decodeIdPage(raw: Uint8Array, number: number): PostingObjectIdPage {
    const { idsPerPage, documents } = this.manifest;
    const count = this.base?.idCount(number) ?? Math.min(idsPerPage, documents - number * idsPerPage), table = 4 * (count + 1);
    const memory = this.indexCache?.sources, size = table + raw.byteLength;
    const { buffer, byteOffset } = memory ? memory.take(size) : new Uint8Array(size);
    const page = new Uint8Array(buffer, byteOffset + table, raw.byteLength);
    page.set(raw);
    return decodePostingObjectIds(page, count, new Uint32Array(buffer, byteOffset, count + 1));
  }
  /** Enumerate immutable, ascending IDs in batches using only ID pages. */
  async *idBatches(): AsyncGenerator<readonly string[]> {
    const readSize = 8;
    let previous = '';
    for (let start = 0; start < this.manifest.idPages; start += readSize) {
      const numbers: number[] = [];
      const end = Math.min(start + readSize, this.manifest.idPages);
      for (let page = start; page < end; page++) numbers.push(page);
      const batches = await this.readPages(this.idPages, numbers);
      for (const page of batches) {
        const ids: string[] = [];
        for (let index = 0; index + 1 < page.offsets.length; index++)
          ids.push(postingObjectIdAt(page, index));
        if (ids[0]! <= previous) throw new Error('POSTING_OBJECT_IDS_INVALID');
        previous = ids[ids.length - 1]!;
        yield ids;
      }
    }
  }

  /**
   * Return successive pages in tier/objectId order. A token is scoped to this immutable
   * generation, search text and caller's source query; it cannot be edited to skip rows.
   * Each request rechecks current rows. Live rank changes can move rows across the
   * cursor. Include a source revision in scopeKey to restart traversal when ranks
   * change. An index generation change also invalidates the token.
   */
  async searchPage<T>(options: PostingPageOptions<T>): Promise<PostingPageResult<T>> {
    checkPostingQueryLength(options.text);
    const { signingKey, scopeKey, cursor, ...request } = options;
    const limit = request.limit ?? 10;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('POSTING_PAGE_OPTIONS_INVALID');
    if (typeof scopeKey !== 'string' || !scopeKey)
      throw new Error('POSTING_PAGE_OPTIONS_INVALID');
    if (typeof signingKey !== 'string' && !(signingKey instanceof Uint8Array))
      throw new Error('POSTING_PAGE_OPTIONS_INVALID');
    if (signingKey.length < 16)
      throw new Error('POSTING_PAGE_OPTIONS_INVALID');
    const digest = postingCursorDigest([
      this.manifest.generation, this.manifest.kinds, request.text.normalize('NFC'),
      Boolean(request.caseSensitive), scopeKey,
    ]);
    let after: PostingSearchPosition<number> | undefined;
    if (cursor) {
      const [tier, ordinal] = readPostingCursor(cursor, signingKey, digest, this.manifest.kinds.length * 2 + 2);
      if (
        typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) ||
        ordinal < 0 || ordinal >= this.manifest.documents
      )
        throw new Error('POSTING_CURSOR_INVALID');
      after = { tier, key: ordinal };
    }
    // One extra accepted row proves there really is another page. Never count a
    // denied row or a stale-name false positive as proof that more results exist.
    const { result, positions } = await this.searchRun(request, after, true);
    if (result.results.length <= limit) return result;
    const last = positions[limit - 1]!;
    const nextCursor = writePostingCursor(signingKey, digest, last.tier, last.key);
    return { ...result, results: result.results.slice(0, limit), nextCursor };
  }

  /** Return a signed page across readers with the same ordered name kinds. */
  static async searchCompositePage<T>(
    readers: readonly [PostingReader, ...PostingReader[]],
    options: PostingCompositePageOptions<T>
  ): Promise<PostingCompositePageResult<T>> {
    checkPostingQueryLength(options.text);
    const { signingKey, scopeKey, cursor, limit = 10, readLive } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !scopeKey || signingKey.length < 16)
      throw new Error('POSTING_PAGE_OPTIONS_INVALID');
    const limits = postingQueryLimits(options);
    const { kinds } = readers[0].manifest;
    const generations: string[] = [];
    for (const { manifest } of readers) {
      if (manifest.kinds.length !== kinds.length || manifest.kinds.some((kind, index) => kind !== kinds[index]))
        throw new Error('POSTING_COMPOSITE_KINDS_MISMATCH');
      generations.push(manifest.generation);
    }
    const digest = postingCursorDigest([
      generations, kinds, options.text.normalize('NFC'), Boolean(options.caseSensitive), scopeKey, Boolean(readLive),
    ]);
    const kindRanks = createPostingKindRanks(kinds);
    let after: PostingRankBoundary | undefined;
    let afterTier = 0;
    if (cursor) {
      const [tier, id] = readPostingCursor(cursor, signingKey, digest, kinds.length * 2 + 2);
      if (typeof id !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(id))
        throw new Error('POSTING_CURSOR_INVALID');
      const { stage, kind } = createPostingTiers(kinds)[tier]!;
      after = { stage, kind, id };
      afterTier = tier;
    }
    const nonblank = Boolean(options.text.trim());
    const snapshotReads = readers.map(async (reader) => {
      const position = after && nonblank ? await reader.rankPosition(afterTier, after.id) : undefined;
      return reader.searchRun(options, position, true, limits);
    });
    const liveRead = nonblank && readLive ? Promise.resolve().then(() => readLive(after, limit + 1)) : [];
    const [snapshots, live] = await Promise.all([Promise.all(snapshotReads), liveRead]).catch(async (error: unknown) => {
      // The request owns its callbacks until settlement, including when a stream fails.
      await Promise.allSettled([...snapshotReads, liveRead]);
      throw error;
    });
    const page: PostingCompositePageResult<T> = {
      results: [],
      coverage: snapshots[0]!.result.coverage,
      sourceReads: 0,
      sourceCandidates: 0,
      sourceRows: 0,
      cursorSteps: 0,
      liveRows: live.length,
    };
    const streams: PostingRankedPrefix<T>[] = [];
    for (const { result, positions } of snapshots) {
      page.sourceReads += result.sourceReads;
      page.sourceCandidates += result.sourceCandidates;
      page.sourceRows += result.sourceRows;
      page.cursorSteps += result.cursorSteps;
      streams.push({ results: result.results, rankAt: (index) => positions[index]!.tier });
    }
    if (live.length)
      streams.push({ results: live, rankAt: (index) => postingTierRank(live[index]!, kindRanks)! });
    // A full stream prefix alone contains limit+1 distinct IDs. No omitted row
    // can precede the merged lookahead, even when every stream overlaps.
    page.results = mergePostingPrefixes(streams, options.getId, limit + 1);
    if (page.results.length > limit) {
      page.results.pop();
      const last = page.results[limit - 1]!;
      page.nextCursor = writePostingCursor(
        signingKey, digest, postingTierRank(last, kindRanks)!, options.getId(last.object)
      );
    }
    return page;
  }

  /** Search starts at the beginning when no paging cursor was provided. */
  async search<T>(options: PostingSearchOptions<T>): Promise<PostingSearchResult<T>> {
    checkPostingQueryLength(options.text);
    return (await this.searchRun(options)).result;
  }
  /**
   * Continue from a global rank/ID pair. The ID may belong to a newer live
   * overlay and therefore not exist in this snapshot.
   * Use searchCompositePage to sign and merge pages from several streams.
   */
  async searchAfterRank<T>(
    options: PostingSearchOptions<T>,
    last?: PostingRankBoundary
  ): Promise<PostingSearchResult<T>> {
    if (!last) return this.search(options);
    checkPostingQueryLength(options.text);
    const tier = postingTierRank(last, createPostingKindRanks(this.manifest.kinds));
    if (tier === undefined || !/^[\x21-\x7e]{1,128}$/.test(last.id))
      throw new Error('POSTING_RANK_CURSOR_INVALID');
    if (!options.text.trim()) return (await this.searchRun(options)).result;
    return (await this.searchRun(options, await this.rankPosition(tier, last.id))).result;
  }
  private async rankPosition(tier: number, lastId: string): Promise<PostingSearchPosition<number>> {
    await this.open();
    // The boundary may not exist in this generation. Cache only examined midpoint IDs.
    let loadedPage = -1;
    let ids: PostingObjectIdPage | undefined;
    let low = 0,
      high = this.manifest.documents;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const key = mid;
      let id = this.cachedObjectId(key);
      if (id === undefined) {
        const { page, first } = this.idPageOf(mid);
        if (page !== loadedPage) {
          ids = await this.readPage(this.idPages, page);
          loadedPage = page;
        }
        id = postingObjectIdAt(ids!, mid - first);
        this.rememberObjectId(key, id);
      }
      if (id <= lastId) low = mid + 1;
      else high = mid;
    }
    return { tier, key: low - 1 };
  }
  /** Whether this segment has each of the ascending IDs that are asked for. */
  private idMembership(): (id: string) => boolean | Promise<boolean> {
    const { idPages } = this.manifest;
    // Every page before `number` ends below the last ID that was asked for.
    let number = -1, last = '';
    let page: PostingObjectIdPage | undefined;
    const use = (next: number, loaded: PostingObjectIdPage | undefined): void => {
      number = next;
      page = loaded;
      if (loaded) last = postingObjectIdAt(loaded, loaded.offsets.length - 2);
    };
    const seek = async (id: string): Promise<boolean> => {
      let low = number + 1, high = idPages, found: PostingObjectIdPage | undefined;
      // The next ID is usually near, so the distance doubles until a page ends past it.
      for (let step = 1; low < high; step *= 2) {
        const at = found ? Math.floor((low + high) / 2) : Math.min(low + step, high) - 1;
        const loaded = await this.readPage(this.idPages, at);
        if (postingObjectIdAt(loaded, loaded.offsets.length - 2) < id) low = at + 1;
        else {
          high = at;
          found = loaded;
        }
      }
      use(high, found);
      return found !== undefined && hasPostingObjectId(found, id);
    };
    return (id) => {
      if (number === idPages) return false;
      return page && id <= last ? hasPostingObjectId(page, id) : seek(id);
    };
  }
  /** Find the ranked prefix of authorized matches in this generation. */
  private searchRun<T>(
    options: PostingSearchOptions<T>,
    after?: PostingSearchPosition<number>,
    includeLookahead = false,
    limits = postingQueryLimits(options)
  ) {
    return runPostingSearch<T, number>(this.source, options, after, includeLookahead, limits);
  }
  /** Rank tiers of this generation, also merged with newer segments by an incremental index. */
  private openSession(query: PreparedPostingQuery, tick: () => void): PostingSearchSession<number> {
    const { phrase, grams } = query;
    const includeCaseSensitiveKeys = query.caseSensitive &&
      this.directory.at(-1)?.[0].startsWith(caseSensitivePostingPrefix);
    const memory = OrdinalMemory.open(query.uncheckedRows), endReads = this.indexCache?.begin();
    let wordGroups: PostingMatches[] | undefined;
    const openWords = async () => {
      wordGroups ??= await this.prefixMany([...new Set(query.words)], Boolean(includeCaseSensitiveKeys));
      return this.intersection(wordGroups, memory, tick);
    };
    const openCursor = async ({ stage, kind }: PostingTier): Promise<Cursor> => {
      if (stage === 'exact')
        return this.cursor(await this.exact(postingNameKey(kind, phrase), includeCaseSensitiveKeys), memory, tick);
      if (stage === 'prefix') {
        try {
          return this.cursor(await this.prefix(postingNameKey(kind, phrase), includeCaseSensitiveKeys), memory, tick);
        } catch (error) {
          if (!this.matchedTermLimitError || error !== this.matchedTermLimitError) throw error;
          // Name-prefix matches also satisfy the query's word prefixes. Keep
          // the original kind/tier check when this complete superset nominates.
          return openWords();
        }
      }
      if (stage === 'word-prefix') return openWords();
      return this.intersection(await this.exactMany(grams, includeCaseSensitiveKeys), memory, tick);
    };
    return {
      openTier: async (tier, _rank, after) => {
        memory.clear();
        const cursor = await openCursor(tier);
        let nextOrdinal = after === undefined ? 0 : after + 1;
        const advance = (ordinal: number): number | undefined => {
          if (ordinal >= this.manifest.documents) return undefined;
          nextOrdinal = ordinal + 1;
          memory.unchecked--;
          return ordinal;
        };
        return {
          next: () => {
            const located = cursor.seek(nextOrdinal);
            return located instanceof Promise ? located.then(advance) : advance(located);
          },
        };
      },
      objectIds: (ordinals) => this.objectIds(ordinals),
      close: (completed) => {
        if (completed) memory.close();
        endReads?.(completed);
      },
    };
  }
}
