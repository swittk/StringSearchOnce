import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import type { BuildOrderedPostingOptions } from './buildPostingGenerationFromOrderedDocuments';
import {
  PostingBase, createPostingBase, nextPostingSlice, numberPostingSegments, postingBaseBytes,
  postingBaseStreams, readPostingBase, rewritePostingSlice, writePostingBase, type PostingBaseEntry,
  type PostingBaseReference,
} from './postingBase';
import { PostingReader, type PostingPageOptions, type PostingPageResult } from './PostingReader';
import { PostingIndexCache, completeReads } from './postingCache';
import { postingCursorDigest, readPostingCursor, writePostingCursor } from './postingCursor';
import { packPostingPage, type PostingDocument, type PostingName } from './postingFormat';
import { PostingMergeMemory, mergePostingSegments } from './postingMerge';
import { PostingRows, maximumRows } from './postingRows';
import {
  checkPostingQueryLength, runPostingSearch, type PostingSearchOptions, type PostingSearchPosition,
  type PostingSearchResult, type PostingSearchSource, openPostingSegmentSession,
} from './postingSearch';
import {
  PostingPageSegment, openPostingSegment, postingSegmentPageSizes, writePostingRows,
  type PostingByteSink, type PostingByteStore, type PostingSegmentEntry,
} from './postingSegment';

export type { PostingSegmentEntry } from './postingSegment';
export type { PostingBaseEntry, PostingIdSliceEntry, PostingSliceEntry } from './postingBase';

const idPattern = /^[\x21-\x7e]{1,128}$/;
/** Without background compaction, an update merges this backlog itself. */
const maximumPendingRows = 8192;
const maximumSegments = 16;
/** Segments of pages get ordinals in the base once they exceed this size and share of it. */
const movedBytes = 1048576, movedShare = 1 / 16;

export type PostingIndexReference = Readonly<{
  generation: string;
  manifest: Readonly<{ bytes: number; sha256: string }>;
}>;
/**
 * Immutable byte streams plus one atomically replaced reference. A new
 * generation is durable before `compareExchange` can make it current.
 */
export interface PostingIndexStore extends PostingByteStore, PostingByteSink {
  compareExchange(expected: PostingIndexReference | null, next: PostingIndexReference): Promise<boolean>;
}
/** The complete new names of one row, or null after its deletion. */
export type PostingIndexChange = Readonly<{ id: string; names: readonly PostingName[] | null }>;
export type PostingIndexOptions = {
  /** Decoded bytes retained by all segments together, besides row lists and directories. */
  cacheBytes?: number;
  /** Merges of recent segments stop at this many rows. A longer row list is converted to pages alone. */
  maxMergeDocuments?: number;
  maxMatchedTerms?: number;
};
export type PostingIndexWriteOptions = { generation: string; signal?: AbortSignal };
export type CreatePostingIndexOptions = PostingIndexWriteOptions & {
  kinds: readonly string[];
  /** Existing rows in ascending ID order, built once through bounded scratch files. */
  initial?: Pick<BuildOrderedPostingOptions, 'scratchDirectory' | 'runBytes' | 'mergeFanIn'> & {
    documents: AsyncIterable<PostingDocument>;
  };
  /** Size of the parts in which old rows are rewritten. Default 4 MiB. */
  sliceBytes?: number;
};
export type CompactPostingIndexOptions = PostingIndexWriteOptions & {
  /** As for creating an index. */
  sliceBytes?: number;
};
export type PostingIndexStream = Readonly<{ generation: string; stream: string }>;
export type PostingIndexWriteStats = {
  readCalls: number; readBytes: number; writeCalls: number; writeBytes: number;
  /** Rows of earlier segments merged into a new one, including replaced versions. Steps which write the base count none. */
  mergedDocuments: number;
};
export type PostingIndexWriteResult = {
  /**
   * Retry a conflict against the reference that won. A compaction is superseded
   * when it was already published, or its segments were merged or moved otherwise.
   */
  status: 'published' | 'conflict' | 'superseded' | 'unchanged';
  /** The new snapshot, or this unchanged one. */
  index: PostingIndex;
  /**
   * Streams this call wrote, unreferenced after a conflict: a compaction can still
   * be published again. When it is superseded, its streams that this snapshot does
   * not use. As they may have been published, delete those like `retired` ones.
   */
  written: readonly PostingIndexStream[];
  /** Streams to delete once every search, update and compaction on earlier snapshots has finished. */
  retired: readonly PostingIndexStream[];
  stats: PostingIndexWriteStats;
};
/** A finished compaction step that is not referenced by any snapshot yet. */
export type PostingIndexCompaction = {
  /** Consecutive segments as one, whose weight can be 0. */
  readonly entry?: PostingSegmentEntry;
  /** The older rows. */
  readonly base?: PostingBaseEntry;
  readonly stored?: PostingBaseReference;
  /** Generation of the base the step was prepared with. */
  readonly replaces?: string;
  readonly written: readonly PostingIndexStream[];
  readonly stats: PostingIndexWriteStats;
};

type Segment = {
  entry: PostingSegmentEntry; rows?: PostingRows; pages?: PostingPageSegment; reader?: PostingReader;
  /** The deleted rows of `pages`, once a search with older segments needs them. */
  deletions?: PostingRows;
};
/**
 * State of all snapshots of one opened index. Merges take turns, so only one
 * holds its terms, and pause while a short update is being written.
 */
type Shared = {
  readonly cache: PostingIndexCache; merging: Promise<unknown>; writing: Promise<unknown> | undefined;
  /** Left by the previous merge, unless it failed: reads could still arrive in it. */
  memory: PostingMergeMemory | undefined;
};
type Base = { stored: PostingBaseReference; pages: PostingBase; reader: PostingReader };
type Root = {
  format: 3; revision: number; kinds: readonly string[]; base?: PostingBaseReference; segments: readonly PostingSegmentEntry[];
};
/** Segments of which nothing is left. */
const emptyEntry = (generation: string, first: number, revision: number): PostingSegmentEntry =>
  ({ generation, stream: 'segment', first, revision, weight: 0, bytes: 0 });
const streamName = ({ generation, stream }: PostingIndexStream) => generation + '\n' + stream;
/** The streams that neither the base nor the segments of a snapshot use. */
function unusedStreams(
  streams: readonly PostingIndexStream[], base: PostingBaseEntry | undefined, segments: readonly PostingSegmentEntry[]
): PostingIndexStream[] {
  const used = new Set(snapshotStreams(base, segments).map(streamName));
  return streams.filter((stream) => !used.has(streamName(stream)));
}
/** Every stream of a snapshot except its root. */
const snapshotStreams = (base: PostingBaseEntry | undefined, segments: readonly PostingSegmentEntry[]): PostingIndexStream[] =>
  [...base ? postingBaseStreams(base) : [], ...segments.map(({ generation, stream }) => ({ generation, stream }))];

/** Count one operation's traffic and stop it between store calls. */
class OperationStore implements PostingByteStore, PostingByteSink {
  readonly stats: PostingIndexWriteStats = {
    readCalls: 0, readBytes: 0, writeCalls: 0, writeBytes: 0, mergedDocuments: 0,
  };
  readonly written: PostingIndexStream[] = [];
  constructor(private readonly store: PostingIndexStore, private readonly signal: AbortSignal | undefined) {}
  read(generation: string, stream: string, offset: number, length: number, target?: Uint8Array): Promise<Uint8Array> {
    this.signal?.throwIfAborted();
    this.stats.readCalls++;
    this.stats.readBytes += length;
    return this.store.read(generation, stream, offset, length, target);
  }
  write(generation: string, stream: string, offset: number, bytes: Uint8Array): Promise<void> {
    this.signal?.throwIfAborted();
    this.stats.writeCalls++;
    this.stats.writeBytes += bytes.byteLength;
    if (!offset) this.written.push({ generation, stream });
    return this.store.write(generation, stream, offset, bytes);
  }
}

/**
 * One pinned snapshot of an incrementally updated substring index. Updates add
 * a segment and join only short row lists. Steps of `compact` merge the larger
 * ones and move them into the base, one part of it at a time, while updates
 * continue. Every published result carries the next snapshot.
 */
export class PostingIndex {
  private readonly source: PostingSearchSource<string>;
  private constructor(
    readonly reference: PostingIndexReference,
    private readonly root: Root,
    private readonly base: Base | undefined,
    private readonly segments: readonly Segment[],
    private readonly store: PostingIndexStore,
    private readonly options: PostingIndexOptions,
    private readonly shared: Shared
  ) {
    this.source = {
      generation: reference.generation,
      kinds: root.kinds,
      open: async () => {
        await completeReads([base?.reader.open(), ...segments.map((segment, index) => openForSearch(segment, !base && !index, shared.cache))].map(async (opened) => opened));
      },
      openSession: (query, tick) => openPostingSegmentSession(
        base ? [base, ...segments] : segments, this.numbered.length, root.kinds, query, tick
      ),
    };
  }

  /** Build the first generation from ID-ordered rows, or start empty. */
  static async create(
    create: CreatePostingIndexOptions, store: PostingIndexStore, options: PostingIndexOptions = {}
  ): Promise<PostingIndexWriteResult> {
    const { generation, kinds, initial, sliceBytes, signal } = create;
    // Compaction needs what the builder checks, also if the index starts empty.
    if (!kinds.length || new Set(kinds).size !== kinds.length || kinds.includes('')) throw new Error('POSTING_BUILD_OPTIONS');
    const operation = new OperationStore(store, signal), shared = shareState(options);
    const entry = initial && await createPostingBase(
      initial.documents, { ...postingSegmentPageSizes, ...initial, generation, kinds, sliceBytes }, operation
    );
    const stored = entry && await writePostingBase(entry, operation);
    const root: Root = { format: 3, revision: 0, kinds, base: stored, segments: [] };
    const base = stored && await openBase(entry!, stored, kinds, store, options, shared.cache, undefined, operation);
    const reference = await writeRoot(root, generation, operation);
    signal?.throwIfAborted();
    const written = [...snapshotStreams(entry, []), { generation, stream: 'root' }];
    // No snapshot uses the streams of the call that came too late.
    if (!await store.compareExchange(null, reference)) throw Object.assign(new Error('POSTING_INDEX_EXISTS'), { written });
    return {
      status: 'published', index: new PostingIndex(reference, root, base, [], store, options, shared),
      written, retired: [], stats: operation.stats,
    };
  }

  static async open(
    reference: PostingIndexReference, store: PostingIndexStore, options: PostingIndexOptions = {}
  ): Promise<PostingIndex> {
    return PostingIndex.load(reference, store, options, shareState(options));
  }

  /** Open another reference, keeping every segment both snapshots share. */
  async reopen(reference: PostingIndexReference): Promise<PostingIndex> {
    return PostingIndex.load(reference, this.store, this.options, this.shared, this);
  }

  private static async load(
    reference: PostingIndexReference, store: PostingIndexStore, options: PostingIndexOptions,
    shared: Shared, known?: PostingIndex
  ): Promise<PostingIndex> {
    const { generation, manifest: { bytes, sha256 } } = reference;
    const stored = await store.read(generation, 'root', 0, bytes);
    if (createHash('sha256').update(stored).digest('hex') !== sha256) throw new Error('POSTING_INDEX_ROOT_INVALID');
    const root = JSON.parse(inflateRawSync(stored).toString('utf8')) as Root;
    const older = root.base && loadBase(root.base, root.kinds, store, options, shared.cache, known?.base);
    const newer = root.segments.map(async (entry) =>
      known?.segments.find((segment) => segment.entry.generation === entry.generation) ??
        openSegment(entry, root.kinds, store, options, shared.cache));
    await completeReads<unknown>([...older ? [older] : [], ...newer]);
    const base = await older, segments = await Promise.all(newer);
    return new PostingIndex(reference, root, base, segments, store, options, shared);
  }

  get kinds(): readonly string[] { return this.root.kinds; }
  /** Stored sizes of the segments above the base, oldest first. */
  get segmentEntries(): readonly PostingSegmentEntry[] { return this.root.segments; }
  /** Stored sizes of the older rows. */
  get baseEntry(): PostingBaseEntry | undefined { return this.base?.pages.entry; }

  /** Every stream of the snapshot. */
  get streams(): readonly PostingIndexStream[] {
    return [{ generation: this.reference.generation, stream: 'root' }, ...snapshotStreams(this.baseEntry, this.root.segments)];
  }

  /** All bytes of the snapshot. */
  get storedBytes(): number {
    const { baseEntry, root: { base, segments } } = this;
    const bytes = baseEntry ? base!.bytes + postingBaseBytes(baseEntry) : 0;
    return segments.reduce((sum, { bytes }) => sum + bytes, this.reference.manifest.bytes + bytes);
  }

  /** Whether a step of `compact` is worthwhile. */
  get compactionDue(): boolean {
    return this.dueStart(0) < this.segments.length || this.dueSlice !== undefined || this.isNumberingDue;
  }
  /** Bytes of the next segments with pages, or of those with ordinals, that are worth a compaction. */
  private get movedBytes(): number {
    const { baseEntry } = this;
    return Math.max(movedBytes, baseEntry ? movedShare * postingBaseBytes(baseEntry) : 0);
  }
  private get isNumberingDue(): boolean {
    return segmentBytes(this.movable) > this.movedBytes;
  }
  /** The slice which has to take in rows next. Slices that change little also do so while too much waits for them. */
  private get dueSlice(): number | undefined {
    const pages = this.base?.pages;
    return pages && nextPostingSlice(pages.entry, pages.numbers, segmentBytes(this.numbered) > 2 * this.movedBytes);
  }
  /** The oldest segments without ordinals, as far as they have pages. */
  private get movable(): PostingPageSegment[] {
    const movable: PostingPageSegment[] = [];
    for (const { pages } of this.segments.slice(this.numbered.length)) if (pages) movable.push(pages); else break;
    return movable;
  }
  /** The segments with ordinals in the base that some slice still lacks. */
  private get numbered(): PostingPageSegment[] {
    const { revision } = this.baseEntry ?? { revision: 0 };
    return this.segments.filter(({ entry }) => entry.revision <= revision).map(({ pages }) => pages!);
  }

  cacheUsage(): { cache: number; directories: number; rows: number; limit: number } {
    let directories = this.base?.reader.counters.directoryEstimatedBytes ?? 0, rows = 0;
    for (const segment of this.segments) {
      directories += segment.reader?.counters.directoryEstimatedBytes ?? 0;
      rows += segment.rows?.length ?? 0;
    }
    return { cache: this.shared.cache.bytes, directories, rows, limit: this.shared.cache.limit };
  }

  async search<T>(options: PostingSearchOptions<T>): Promise<PostingSearchResult<T>> {
    checkPostingQueryLength(options.text);
    // A compacted index is one complete generation, with nothing to merge.
    const { base, segments } = this, reader = base ? !segments.length && base.reader : segments.length === 1 && segments[0]!.reader;
    if (reader) return { ...await reader.search(options), generation: this.reference.generation };
    return (await runPostingSearch<T, string>(this.source, options)).result;
  }

  /** Cursors hold a rank and an ID, so paging continues on later snapshots. */
  async searchPage<T>(options: PostingPageOptions<T>): Promise<PostingPageResult<T>> {
    checkPostingQueryLength(options.text);
    const { signingKey, scopeKey, cursor, ...request } = options;
    const limit = request.limit ?? 10;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !scopeKey || signingKey.length < 16)
      throw new Error('POSTING_PAGE_OPTIONS_INVALID');
    const { kinds } = this.root;
    const digest = postingCursorDigest([
      'index', kinds, request.text.normalize('NFC'), Boolean(request.caseSensitive), scopeKey,
    ]);
    let after: PostingSearchPosition<string> | undefined;
    if (cursor) {
      const [tier, id] = readPostingCursor(cursor, signingKey, digest, kinds.length * 2 + 2);
      if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('POSTING_CURSOR_INVALID');
      after = { tier, key: id };
    }
    const { result, positions } = await runPostingSearch<T, string>(this.source, request, after, true);
    if (result.results.length <= limit) return result;
    const last = positions[limit - 1]!;
    return {
      ...result, results: result.results.slice(0, limit),
      nextCursor: writePostingCursor(signingKey, digest, last.tier, last.key),
    };
  }

  /** Index complete replacement rows. One call holds the terms of its own changes in memory. */
  async update(
    changes: readonly PostingIndexChange[], { generation, signal }: PostingIndexWriteOptions
  ): Promise<PostingIndexWriteResult> {
    const { kinds, revision: previousRevision } = this.root;
    const operation = new OperationStore(this.store, signal);
    if (!changes.length)
      return { status: 'unchanged', index: this, written: [], retired: [], stats: operation.stats };
    const changed = [...changes].sort((a, b) => a.id < b.id ? -1 : 1);
    for (let index = 0; index < changed.length; index++)
      if (!idPattern.test(changed[index]!.id) || (index && changed[index]!.id === changed[index - 1]!.id))
        throw new Error('POSTING_SOURCE_ID_INVALID');

    const revision = previousRevision + 1;
    let start = this.segments.length, rows = PostingRows.pack(changed, new Map(kinds.map((kind, number) => [kind, number])));
    // Join the trailing lists that still fit in one short list with the new rows.
    while (start && rows.isShort) {
      const { rows: previous, entry } = this.segments[start - 1]!;
      if (!previous || entry.weight >= 2 * rows.length) break;
      const joined = PostingRows.joinShort(previous, rows);
      if (!joined) break;
      rows = joined;
      operation.stats.mergedDocuments += entry.weight;
      start--;
    }
    let pending = rows.length;
    for (const { entry, rows: list } of this.segments) if (list) pending += entry.weight;
    const backlog = start === this.segments.length && (pending > maximumPendingRows || start >= maximumSegments);
    if (backlog) start = this.dueStart(rows.length);
    // The merge limit can be too low for the newest list and these rows. Turn both into pages, or lists would pile up.
    const last = this.segments.at(-1);
    const isBlocked = backlog && start === this.segments.length && last?.rows !== undefined && last.entry.weight + rows.length > this.mergeLimit;
    if (isBlocked) start--;
    const first = this.segments[start]?.entry.first ?? revision;
    const segments = this.segments.slice(0, start);
    if (backlog || !rows.isShort) {
      const merged = await this.merge(this.segments.slice(start), rows, generation, revision, operation, isBlocked);
      if (merged) segments.push(merged);
    } else {
      const written = start || this.base ? rows : rows.withoutEmpty(), { shared } = this;
      const writing = (async () => {
        if (written.length)
          segments.push({ rows: written, entry: await writePostingRows(written, { generation, first, revision }, operation) });
        return this.publish(this.base, segments, revision, generation, operation, signal);
      })();
      shared.writing = writing;
      try {
        return await writing;
      } finally {
        if (shared.writing === writing) shared.writing = undefined;
      }
    }
    return this.publish(this.base, segments, revision, generation, operation, signal);
  }

  /**
   * Prepare the next compaction step while updates continue: merge recent
   * segments, give the rows of merged ones ordinals in the base, or rewrite a
   * slice of the base with them. Publish it with `publishCompaction` on the
   * current snapshot, and take the next step from the result. Without a due
   * step it continues until there is only a base, and then returns nothing.
   */
  async compact(
    { generation, sliceBytes, signal }: CompactPostingIndexOptions
  ): Promise<PostingIndexCompaction | undefined> {
    const operation = new OperationStore(this.store, signal), { kinds } = this.root, { movable, numbered } = this;
    const due = this.dueStart(0), pages = this.base?.pages, { dueSlice } = this;
    if (due === this.segments.length && (movable.length || numbered.length || dueSlice !== undefined)) {
      const slice = dueSlice ?? (movable.length ? undefined : nextPostingSlice(pages!.entry, pages!.numbers, true));
      const replaces = pages?.entry.generation;
      const base = await this.takeTurn((memory, pause) => {
        const options = { generation, kinds, sliceBytes, pause }, counted = (segment: PostingPageSegment) => segment.through(operation);
        return slice === undefined ? numberPostingSegments(pages?.through(operation), movable.map(counted), options, operation, memory)
          : rewritePostingSlice(pages!.through(operation), slice, numbered.map(counted), options, operation, memory);
      });
      if (!base) {
        // No row is left, so that nothing replaces the base and all segments up to these.
        return { entry: emptyEntry(generation, 0, movable.at(-1)!.entry.revision), replaces, written: operation.written, stats: operation.stats };
      }
      return {
        base, stored: await writePostingBase(base, operation), replaces,
        written: operation.written, stats: operation.stats,
      };
    }
    if (!this.segments.length) return undefined;
    // Without a due merge the oldest segments are row lists, which can move into the base only as pages.
    const isDue = due < this.segments.length, segments = isDue ? this.segments.slice(due) : this.leadingRows;
    const { first } = segments[0]!.entry, { revision } = segments.at(-1)!.entry;
    const merged = await this.merge(segments, PostingRows.none, generation, revision, operation, !isDue);
    return {
      entry: merged?.entry ?? emptyEntry(generation, first, revision),
      replaces: pages?.entry.generation, written: operation.written, stats: operation.stats,
    };
  }

  /** Replace what a compaction step has read, keeping every update published since. */
  async publishCompaction(
    { entry, base: prepared, stored, replaces, written }: PostingIndexCompaction, { generation, signal }: PostingIndexWriteOptions
  ): Promise<PostingIndexWriteResult> {
    const operation = new OperationStore(this.store, signal), { kinds, revision: current } = this.root;
    const { baseEntry: previous } = this, supersede = (): PostingIndexWriteResult => ({
      status: 'superseded', index: this, written: unusedStreams(written, previous, this.segmentEntries), retired: [], stats: operation.stats,
    });
    // Another base may already have rows of the step, or be the step itself.
    if (previous?.generation !== replaces) return supersede();
    if (prepared) {
      const { complete, revision } = prepared, has = (revision: number) => this.segments.some(({ entry }) => entry.revision === revision);
      if (revision !== previous?.revision && !has(revision)) return supersede();
      const base = await openBase(prepared, stored!, kinds, this.store, this.options, this.shared.cache, this.base, operation);
      // The base numbers the rows of each segment, unless a merge took them.
      if (!base.pages.keptRevisions.every(has)) return supersede();
      return this.publish(base, this.segments.filter(({ entry }) => entry.revision > complete), current, generation, operation, signal);
    }
    const segments: Segment[] = [];
    let at = 0;
    for (const segment of this.segments) {
      const { first, revision } = segment.entry;
      if (segment.entry.generation === entry!.generation) return supersede();
      if (first >= entry!.first && revision <= entry!.revision) continue;
      if (first <= entry!.first && revision > entry!.revision) return supersede();
      // A newer merge may repeat part of the compacted range; its rows still win.
      segments.push(segment);
      if (first < entry!.first) at = segments.length;
    }
    if (segments.length === this.segments.length) return supersede();
    if (entry!.weight) segments.splice(at, 0, await openSegment(entry!, kinds, this.store, this.options, this.shared.cache, operation));
    return this.publish(entry!.first ? this.base : undefined, segments, current, generation, operation, signal);
  }

  private get mergeLimit(): number { return this.options.maxMergeDocuments ?? 16384; }
  /** The oldest segment without ordinals smaller than twice everything after it, once that exceeds a row list. */
  private dueStart(rows: number): number {
    const limit = this.mergeLimit;
    const { length: numbered } = this.numbered;
    let start = this.segments.length, newer = rows;
    for (let index = start - 1; index >= numbered; index--) {
      const { weight } = this.segments[index]!.entry;
      if (weight + newer > limit) break;
      if (weight < 2 * newer && weight + newer > maximumRows) start = index;
      newer += weight;
    }
    return start;
  }

  /** The oldest segments as far as they are row lists, up to the rows of one merge, but at least one. */
  private get leadingRows(): Segment[] {
    const leading: Segment[] = [];
    let left = this.mergeLimit;
    for (const segment of this.segments) {
      if (!segment.rows || leading.length && segment.entry.weight > left) break;
      leading.push(segment);
      left -= segment.entry.weight;
    }
    return leading;
  }

  /** Join `rows` with consecutive older segments, in short slices. */
  private async merge(
    segments: readonly Segment[], rows: PostingRows, generation: string, revision: number, operation: OperationStore, pages = false
  ): Promise<Segment | undefined> {
    const { kinds } = this.root;
    for (const { entry } of segments) operation.stats.mergedDocuments += entry.weight;
    const merged = segments.map(({ rows, pages }) => rows ?? pages!.through(operation));
    // Nothing is older than the first segment without a base, so deletions there have no use.
    const dropEmpty = !this.base && segments[0] === this.segments[0];
    const options = { generation, kinds, first: segments[0]?.entry.first ?? revision, revision, dropEmpty, pages };
    const entry = await this.takeTurn((memory, pause) =>
      mergePostingSegments(merged, rows, { ...options, pause }, operation, memory));
    return entry && openSegment(entry, kinds, this.store, this.options, this.shared.cache, operation);
  }

  /** Run one merge at a time, with the memory of the previous one. */
  private takeTurn<T>(run: (memory: PostingMergeMemory, pause: () => Promise<void>) => Promise<T>): Promise<T> {
    const { shared } = this;
    const pause = async () => {
      await new Promise(setImmediate);
      while (shared.writing) await shared.writing.catch(() => undefined);
    };
    const merging = shared.merging.then(async () => {
      const memory = shared.memory ?? new PostingMergeMemory();
      shared.memory = undefined;
      const result = await run(memory, pause);
      memory.reset();
      shared.memory = memory;
      return result;
    });
    shared.merging = merging.catch(() => undefined);
    return merging;
  }

  /** Make the base and segments current. After the exchange its outcome is always reported. */
  private async publish(
    base: Base | undefined, segments: readonly Segment[], revision: number, generation: string,
    operation: OperationStore, signal: AbortSignal | undefined
  ): Promise<PostingIndexWriteResult> {
    const root: Root = { ...this.root, revision, base: base?.stored, segments: segments.map(({ entry }) => entry) };
    const reference = await writeRoot(root, generation, operation);
    signal?.throwIfAborted();
    const published = await this.store.compareExchange(this.reference, reference);
    const { written } = operation;
    if (!published) return { status: 'conflict', index: this, written, retired: [], stats: operation.stats };
    const retired = unusedStreams(this.streams, base?.pages.entry, root.segments);
    for (const segment of this.segments) if (!segments.includes(segment)) segment.reader?.['releaseCache']();
    if (base !== this.base) this.base?.reader['releaseCache']();
    return {
      status: 'published',
      index: new PostingIndex(reference, root, base, segments, this.store, this.options, this.shared),
      written, retired, stats: operation.stats,
    };
  }
}

function shareState(options: PostingIndexOptions): Shared {
  return { cache: new PostingIndexCache(options.cacheBytes ?? 12 * 1048576), merging: Promise.resolve(), writing: undefined, memory: undefined };
}

async function writeRoot(root: Root, generation: string, sink: PostingByteSink): Promise<PostingIndexReference> {
  const stored = packPostingPage(new TextEncoder().encode(JSON.stringify(root)));
  await sink.write(generation, 'root', 0, stored);
  return {
    generation,
    manifest: { bytes: stored.byteLength, sha256: createHash('sha256').update(stored).digest('hex') },
  };
}

function pageSegment(pages: PostingPageSegment, options: PostingIndexOptions, cache: PostingIndexCache): Segment {
  const reader = new PostingReader(pages.manifest, pages, { maxMatchedTerms: options.maxMatchedTerms });
  reader['shareCache'](cache);
  return { entry: pages.entry, pages, reader };
}

async function openSegment(
  entry: PostingSegmentEntry, kinds: readonly string[], store: PostingByteStore,
  options: PostingIndexOptions, cache: PostingIndexCache, opening = store
): Promise<Segment> {
  const segment = await openPostingSegment(entry, kinds, opening);
  return segment instanceof PostingRows ? { entry, rows: segment } : pageSegment(segment.through(store), options, cache);
}

async function openForSearch(segment: Segment, isOldest: boolean, cache: PostingIndexCache): Promise<void> {
  const { reader, pages } = segment;
  await reader?.open();
  if (isOldest || !pages?.empty.length || segment.deletions) return;
  // The IDs can be in more pages than the cache holds. Keep evicted ones until all were used.
  const endReads = cache.begin();
  let completed = false;
  try {
    const ids = await reader!['objectIds'](pages.empty);
    segment.deletions = PostingRows.pack(ids.map((id) => ({ id, names: null })), new Map());
    completed = true;
  } finally {
    endReads(completed);
  }
}

const segmentBytes = (segments: readonly PostingPageSegment[]): number => segments.reduce((sum, { entry }) => sum + entry.bytes, 0);

async function loadBase(
  stored: PostingBaseReference, kinds: readonly string[], store: PostingByteStore,
  options: PostingIndexOptions, cache: PostingIndexCache, known?: Base
): Promise<Base> {
  if (known?.stored.generation === stored.generation) return known;
  return openBase(await readPostingBase(stored, store), stored, kinds, store, options, cache, known);
}
async function openBase(
  entry: PostingBaseEntry, stored: PostingBaseReference, kinds: readonly string[], store: PostingByteStore,
  options: PostingIndexOptions, cache: PostingIndexCache, known?: Base, opening = store
): Promise<Base> {
  const pages = await PostingBase.open(entry, kinds, store, known?.pages, opening);
  const reader = new PostingReader(pages.manifest, pages, { maxMatchedTerms: options.maxMatchedTerms });
  reader['shareCache'](cache, pages);
  return { stored, pages, reader };
}
