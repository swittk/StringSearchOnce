import {
  encodeRoot, decodeRoot, deflate, inflate, RunBatch, runScope, writeRun, RunParts, compileBatchAnalyzer,
  baseStreams, sliceBytes, alignOrdinal, extentsEnd, EXTENT_GROUP, IndexReader, versionKey, cacheKey,
  readVersions, changeVersions, versionReferences, type CatalogRef, type CatalogRoot, type VersionChange,
} from './fulltext/runtime/public-reader.mjs';
import { addStats, readPages } from './fulltextInternal';
import { createHash } from 'node:crypto';
import type {
  FullTextAnalyzer, FullTextByteStore, FullTextFilePin, FullTextRemappedDocuments, FullTextOpenOptions,
  FullTextSearchOptions, FullTextSearchResult,
} from './fulltext';
import {
  createSlicedBase, compactBase, type BuildFullTextOptions, type FullTextByteSink,
} from './fulltextBuilder';

const ROOT_STREAM = 'index-manifest.json', FORMAT = 'fulltext-index-v6';
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const checkSignal = (signal?: AbortSignal) => { if (signal?.aborted) throw signal.reason; };

// Every version of a document has an ordinal of its own, in the order of the
// updates. Newer rows of a list therefore follow the older ones, wherever these
// are stored, and rows of replaced or deleted versions are known by their ordinals.
export type FullTextIndexReference = Readonly<{ generation: string; manifest: FullTextFilePin }>;
/** The changes of consecutive updates, as one stream of its generation. */
export type FullTextIndexRun = Readonly<{
  generation: string;
  /** The ordinal of its first new document. */
  first: number;
  documents: number;
  /** How many documents it replaced or deleted. */
  removed: number;
  /** New rows and obsolete ones in older lists. */
  rows: number;
  /** The statistics which the bounds of its longer lists were computed with. */
  basis: Readonly<{ documents: number; totalTokens: number }>;
  /** The digest covers the trailer. */
  delta: Readonly<{ bytes: number; trailer: number; sha256: string }>;
}>;
export type FullTextIndexSegment = Readonly<{
  /** The last update in the run. */
  revision: number;
  manifest: FullTextIndexRun;
}>;
/** The lists of a range of terms, as streams of its generation. */
export type FullTextIndexSlice = Readonly<{
  generation: string; id: number;
  documents: number; totalTokens: number; vocabulary: number; blocks: number;
  /** Size of its lists before compression. */
  weight: number;
  packet: Readonly<{ [field: string]: unknown }>;
  /** The probability tables of its lists, which several slices can share. */
  model: Readonly<{ generation: string; id: number; bytes: number }>;
  pages: FullTextFilePin; directory: FullTextFilePin; heads: FullTextFilePin; positions: FullTextFilePin;
}>;
/** A slice covers the terms from its first one to the next slice. */
export type FullTextIndexSliceEntry = Readonly<{
  first: string;
  /** Set if the slice continues the list of its first term, from this ordinal. */
  ordinal?: number;
  /** It includes the runs up to this revision. */
  revision: number;
  rows: number;
  /** Rows by which the count of a term differs from the rows here. Only lists in several slices have any. */
  adjust?: readonly (readonly [string, number])[];
  slice: FullTextIndexSlice;
}>;
/** The documents of consecutive ordinals. */
export type FullTextIndexExtent = Readonly<{
  generation: string; first: number;
  stored: FullTextRemappedDocuments;
  /** The group of ordinals of each identity. */
  inverse: Readonly<{ bits: number; bytes: number }>;
  /** The first identities of pages. */
  fences: Readonly<{ bytes: number; directory: number }>;
}>;
type TableRef = CatalogRef & FullTextFilePin & Readonly<{ count: number }>;
/** What compaction steps have written. */
export type FullTextIndexBase = Readonly<{
  /** The last published step. */
  generation: string;
  analyzer: FullTextAnalyzer;
  /** Approximate size of a slice. */
  sliceBytes: number;
  /** Extents and `dead` include the changes up to this revision. */
  revision: number;
  extents: readonly FullTextIndexExtent[];
  /** The ordinals without a current document. */
  dead: Readonly<{ generation: string; bytes: number; count: number }> | null;
  /** The slices in order, stored in tables of consecutive ones. */
  slices: readonly FullTextIndexSliceEntry[];
  tables: readonly TableRef[];
}>;
/** The scheduled compaction step. It moves changes up to a revision into the base. */
export type FullTextIndexStep = Readonly<{
  revision: number;
  /** The first slice to replace, or nothing to move documents. */
  slice?: number;
  /** The pending rows of each slice to replace when the step was scheduled. */
  pending?: readonly number[];
}>;
export type FullTextIndexManifest = Readonly<{
  format: typeof FORMAT;
  anchor: CatalogRef & FullTextFilePin;
  generation: string;
  revision: number;
  documents: number;
  totalTokens: number;
  /** The next ordinal. */
  ordinals: number;
  base: FullTextIndexBase;
  segments: readonly FullTextIndexSegment[];
  /** How many rows of the runs each slice lacks, or still holds although they are obsolete. */
  pending: readonly number[];
  next?: FullTextIndexStep;
  /** The ordinals of documents in the runs. */
  catalog: CatalogRoot | null;
  catalogBytes: number;
}>;

/** Immutable blob writes finish before one atomic head comparison/publication.
 * Generations are unique and reserved by the caller, as for the bulk builder.
 * False means the expected head did not match and nothing was published. */
export interface FullTextIndexStore extends FullTextByteStore, FullTextByteSink {
  compareExchange(expected: FullTextIndexReference | null, next: FullTextIndexReference): Promise<boolean>;
}
export type FullTextIndexChange = Readonly<{
  id: string;
  /** Exact indexed fields from the pinned snapshot, or null for an insertion. */
  before: readonly [string, string] | null;
  /** New indexed fields, or null for a deletion. */
  after: readonly [string, string] | null;
}>;
export type UpdateFullTextIndexOptions = Pick<
  BuildFullTextOptions<FullTextIndexChange>, 'generation' | 'scratchDirectory' | 'runBytes' | 'mergeFanIn' | 'signal'
>;
export type CreateFullTextIndexOptions<T> = Omit<
  BuildFullTextOptions<T>, 'persistDocumentLengths' | 'compressPositions' | 'scoreDictionaryBytes'
> & Readonly<{
  /** Approximate size of the slices of the base, default 1 MiB. A compaction step rewrites one. */
  sliceBytes?: number;
}>;
export type CompactFullTextIndexOptions = Pick<
  BuildFullTextOptions<FullTextIndexChange>, 'generation' | 'scratchDirectory' | 'reorderingBytes' | 'signal'
>;
/** One compaction step, not yet part of an index. */
export type FullTextIndexCompaction = Readonly<{
  /** The base it changes. */
  replaces: string;
  /** What was scheduled, unless this only schedules a step. */
  seal?: string;
  /** Schedules a step of a caller who does not wait until one is due. */
  next?: FullTextIndexStep;
  slices?: Readonly<{ at: number; count: number; written: readonly FullTextIndexSliceEntry[] }>;
  documents?: Pick<FullTextIndexBase, 'revision' | 'extents' | 'dead'>;
  written: readonly FullTextIndexStream[];
  stats: FullTextIndexWriteStats;
}>;
export type FullTextIndexStream = Readonly<{ generation: string; stream: string }>;
export type FullTextIndexWriteStats = {
  changedDocuments: number; analyzedTokens: number;
  segmentWriteCalls: number; segmentWriteBytes: number;
  catalogReadCalls: number; catalogReadBytes: number;
  catalogWriteCalls: number; catalogWriteBytes: number; retiredCatalogBytes: number;
  rootWriteCalls: number; rootWriteBytes: number; publicationReferenceBytes: number;
  /** Work of merging runs. */
  compaction?: { inputDocuments: number; outputDocuments: number;
    inputPostingRows: number; outputPostingRows: number; readCalls: number; readBytes: number };
  /** Work of a compaction step. */
  fold?: { inputPostingRows: number; outputPostingRows: number; readCalls: number; readBytes: number };
};
export type FullTextIndexWriteResult = {
  /** `superseded`: this compaction step or another one was published first. */
  status: 'published' | 'conflict' | 'unchanged' | 'superseded';
  reference: FullTextIndexReference;
  manifest: FullTextIndexManifest;
  writtenCatalog: readonly CatalogRef[];
  /**
   * Delete only after every search, update and compaction on earlier snapshots has
   * finished. When a compaction step is superseded, these are its streams that this
   * snapshot does not use.
   */
  retiredCatalog: readonly CatalogRef[];
  retiredStreams: readonly FullTextIndexStream[];
  stats: FullTextIndexWriteStats;
};
function writeStats(): FullTextIndexWriteStats {
  return { changedDocuments: 0, analyzedTokens: 0,
    segmentWriteCalls: 0, segmentWriteBytes: 0, catalogReadCalls: 0, catalogReadBytes: 0,
    catalogWriteCalls: 0, catalogWriteBytes: 0, retiredCatalogBytes: 0,
    rootWriteCalls: 0, rootWriteBytes: 0, publicationReferenceBytes: 0 };
}
const sameAnalyzer = (a: FullTextAnalyzer, b: FullTextAnalyzer) =>
  (Object.keys(b) as (keyof FullTextAnalyzer)[]).every(key => a[key] === b[key]);
/** The scheduled step and the runs which it moves into the base. Updates leave both as they are. */
function sealOf({ next, segments }: FullTextIndexManifest): string | undefined {
  return next && JSON.stringify([next.revision, next.slice, next.pending,
    segments.filter(({ revision }) => revision <= next.revision).map(({ manifest }) => manifest.generation)]);
}
/** The streams that a base does not use. */
function unusedStreams(streams: readonly FullTextIndexStream[], base: FullTextIndexBase): FullTextIndexStream[] {
  const name = ({ generation, stream }: FullTextIndexStream) => generation + '\0' + stream, used = new Set(baseStreams(base).map(name));
  return streams.filter(stream => !used.has(name(stream)));
}
function segmentSink(store: FullTextByteSink, stats: FullTextIndexWriteStats, written?: FullTextIndexStream[]): FullTextByteSink {
  return { async write(generation, stream, offset, bytes) {
    await store.write(generation, stream, offset, bytes);
    stats.segmentWriteCalls++; stats.segmentWriteBytes += bytes.length;
    if (!offset) written?.push({ generation, stream });
  } };
}
// A snapshot refers to the descriptor of its base, and that to tables of slices,
// so that a compaction step writes one table. Runs are stored as rows of values.
type WireSegment = [number, string, number, number, number, number, number, number, number, number, string];
type WireRoot = Omit<FullTextIndexManifest, 'segments' | 'base'> & { segments: WireSegment[] };
type WireBase = Omit<FullTextIndexBase, 'slices'>;
function wire({ base, segments, ...root }: FullTextIndexManifest): WireRoot {
  return { ...root, segments: segments.map<WireSegment>(({ revision, manifest: m }) =>
    [revision, m.generation, m.first, m.documents, m.removed, m.rows, m.basis.documents, m.basis.totalTokens,
      m.delta.bytes, m.delta.trailer, m.delta.sha256]) };
}
async function readPinned(store: FullTextByteStore, pin: CatalogRef & FullTextFilePin, signal?: AbortSignal): Promise<Buffer> {
  const bytes = await store.read(pin.generation, 'catalog-' + pin.id, 0, pin.bytes);
  checkSignal(signal);
  if (hash(bytes) !== pin.sha256) throw new Error('Base manifest pin differs');
  return inflate(Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength));
}
async function resolveWire(
  state: WireRoot, store: FullTextByteStore, previous?: FullTextIndex, signal?: AbortSignal,
): Promise<FullTextIndexManifest> {
  const known = previous?.manifest;
  let base: FullTextIndexBase;
  if (known?.anchor.sha256 === state.anchor.sha256) base = known.base;
  else {
    const stored: WireBase = JSON.parse((await readPinned(store, state.anchor, signal)).toString());
    const slices: FullTextIndexSliceEntry[] = [];
    for (const table of stored.tables) {
      let at = 0;
      const held = known?.base.tables.find(({ sha256, count }) => sha256 === table.sha256 || (at += count, false));
      slices.push(...held ? known!.base.slices.slice(at, at + table.count)
        : JSON.parse((await readPinned(store, table, signal)).toString()) as FullTextIndexSliceEntry[]);
    }
    base = { ...stored, slices };
  }
  const segments = state.segments.map(([revision, generation, first, documents, removed, rows, count, totalTokens, bytes, trailer, sha256]) =>
    ({ revision, manifest: { generation, first, documents, removed, rows, basis: { documents: count, totalTokens }, delta: { bytes, trailer, sha256 } } }));
  return { ...state, base, segments };
}
const TABLE_SLICES = 32;
/** Writes the descriptor of a base and its new tables. */
class BaseWriter {
  readonly written: (CatalogRef & FullTextFilePin)[] = [];
  constructor(private readonly generation: string, private readonly store: FullTextByteSink,
    private readonly stats: FullTextIndexWriteStats, private readonly signal?: AbortSignal) {}
  private async write(value: unknown): Promise<CatalogRef & FullTextFilePin> {
    const { generation, signal, stats } = this, id = this.written.length, bytes = deflate(Buffer.from(JSON.stringify(value)));
    checkSignal(signal);
    await this.store.write(generation, 'catalog-' + id, 0, bytes);
    checkSignal(signal);
    stats.catalogWriteCalls++; stats.catalogWriteBytes += bytes.length;
    const ref = { generation, id, bytes: bytes.length, sha256: hash(bytes) };
    this.written.push(ref);
    return ref;
  }
  async tables(slices: readonly FullTextIndexSliceEntry[]): Promise<TableRef[]> {
    const tables: TableRef[] = [], count = Math.max(1, Math.round(slices.length / TABLE_SLICES));
    for (let i = 0, from = 0; i < count; i++) {
      const to = Math.round((i + 1) * slices.length / count);
      tables.push({ ...await this.write(slices.slice(from, to)), count: to - from }); from = to;
    }
    return tables;
  }
  async base({ slices, ...base }: FullTextIndexBase): Promise<CatalogRef & FullTextFilePin> { return this.write(base); }
}
async function publish(
  manifest: FullTextIndexManifest, expected: FullTextIndexReference | null,
  store: FullTextIndexStore, stats: FullTextIndexWriteStats, signal?: AbortSignal
): Promise<{ reference: FullTextIndexReference; status: 'published' | 'conflict' }> {
  checkSignal(signal);
  const bytes = encodeRoot(new TextEncoder().encode(JSON.stringify(wire(manifest))));
  const reference = { generation: manifest.generation, manifest: { bytes: bytes.length, sha256: hash(bytes) } };
  await store.write(manifest.generation, ROOT_STREAM, 0, bytes);
  stats.rootWriteCalls++; stats.rootWriteBytes += bytes.length;
  stats.publicationReferenceBytes = Buffer.byteLength(JSON.stringify(reference));
  checkSignal(signal);
  // Once publication starts, report its settled decision even if cancellation
  // arrives. Throwing an abort after a confirmed commit would misreport state.
  const published = await store.compareExchange(expected, reference);
  return { reference, status: published ? 'published' : 'conflict' };
}
// A run stays apart from the base until a slice lacks enough of its rows. That
// is a share of the slice, so the work follows the changes, not the size of the index.
const DUE_ROWS = 4096, DUE_SHARE = 48, MOST_RUNS = 12;
/** Whether the base has the documents of a run and its removed ordinals. */
const hasMoved = ({ revision, manifest: { first, documents } }: FullTextIndexSegment, base: FullTextIndexBase) =>
  revision <= base.revision && (!documents || first + documents <= extentsEnd(base.extents));
/** The step which has the most to do, if it is due or a caller asks for one. */
function schedule(root: FullTextIndexManifest, due: boolean): FullTextIndexStep | undefined {
  const { base, segments, revision, documents, pending } = root;
  const grown = Math.floor(root.ordinals / EXTENT_GROUP) * EXTENT_GROUP - alignOrdinal(extentsEnd(base.extents));
  let removed = 0;
  for (const segment of segments) if (segment.revision > base.revision) removed += segment.manifest.removed;
  if (due ? grown >= Math.max(EXTENT_GROUP, Math.min(65536, documents / 64)) || removed >= Math.max(EXTENT_GROUP, documents / 16)
    : grown > 0 || removed) return { revision };
  let slice = -1, most = due ? 1 : 0;
  for (let i = 0; i < pending.length; i++) {
    const share = pending[i]! / Math.max(DUE_ROWS, base.slices[i]!.rows / DUE_SHARE);
    if (share > most || due && share === most) { slice = i; most = share; }
  }
  if (slice < 0 && !due) {
    // Slices which begin within a list can still lack counts of its obsolete rows.
    const newest = Math.max(-1, ...segments.filter(segment => hasMoved(segment, base)).map(({ revision }) => revision));
    slice = base.slices.findIndex(({ ordinal, revision }) => ordinal !== undefined && revision < newest);
  }
  if (slice < 0) return;
  // Small slices take the next ones with them.
  let end = slice, bytes = 0;
  do bytes += sliceBytes(base.slices[end]!.slice) + 3 * pending[end++]!;
  while (end < pending.length && bytes < base.sliceBytes / 2);
  return { revision, slice, pending: pending.slice(slice, end) };
}
/** Runs of which nothing is left to move into the base. */
function finishedRuns({ base, segments, pending }: FullTextIndexManifest): FullTextIndexSegment[] {
  let least = base.revision;
  // Slices without pending rows lack nothing, unless their first list goes on
  // from another slice. Its counts of obsolete rows belong to the last one.
  base.slices.forEach(({ revision, ordinal }, i) => { if (pending[i] || ordinal !== undefined) least = Math.min(least, revision); });
  return segments.filter(segment => segment.revision <= least && hasMoved(segment, base));
}
/** Which runs an update merges, given the size of its changes. Each older run which
 * remains has twice the size of all newer ones. Rows already in the base do not count. */
function firstAbsorbed({ segments, pending, next }: FullTextIndexManifest, size: number): number {
  let all = 0, left = 0;
  for (const { manifest } of segments) all += manifest.rows;
  for (const rows of pending) left += rows;
  const share = all ? Math.min(1, left / all) : 1, sealed = next?.revision ?? -1;
  let first = segments.length;
  for (let i = first - 1; i >= 0 && segments[i]!.revision > sealed; i--) {
    const { rows, documents } = segments[i]!.manifest, weight = share * rows + documents;
    if (weight < 2 * size) first = i;
    size += weight;
  }
  return first;
}

/** The changes of one update: its postings, ordinals and new totals. */
interface CollectedChanges {
  batch: RunBatch;
  catalogChanges: VersionChange[];
  /** The ordinals of replaced and deleted documents. */
  removed: Uint32Array;
  pending: number[];
  documents: number;
  totalTokens: number;
  rows: number;
}
async function collectChanges(
  root: FullTextIndexManifest, changes: readonly FullTextIndexChange[], versionKeys: readonly Buffer[],
  oldVersions: readonly (number | undefined)[], find: (key: Buffer) => Promise<number>, keys: readonly Buffer[],
  budget: number, parts: RunParts, stats: FullTextIndexWriteStats, check: () => void,
): Promise<CollectedChanges> {
  const { slices, analyzer } = root.base, analyze = compileBatchAnalyzer(analyzer), catalogChanges: VersionChange[] = [];
  const removed: number[] = [], pending = root.pending.slice(), batch = new RunBatch(root.ordinals);
  let { documents, totalTokens } = root, rows = 0, analyzed: string[][] = [], prepared = 0, field = 0;
  // Lists in several slices, with the first ordinal of each part.
  const split = new Map<string, number>();
  slices.forEach(({ first, ordinal }, i) => { if (ordinal !== undefined) split.set(first, i); });
  const addPending = () => batch.eachTerm(keys, (slice, added, obsolete) => {
    rows += added + obsolete;
    pending[slice]! += added + obsolete;
  });
  for (let i = 0; i < changes.length; i++) {
    check();
    if (i === prepared) {
      // Analyze about 4 Ki characters at once.
      const texts: string[] = [];
      for (let size = 0; prepared < changes.length && size < 4096; prepared++) {
        const { before, after } = changes[prepared]!;
        for (const text of [...before ?? [], ...after ?? []]) { texts.push(text); size += text.length; }
      }
      analyzed = analyze(texts); field = 0;
    }
    const { id, before, after } = changes[i]!, oldVersion = oldVersions[i];
    if (before) {
      const ordinal = oldVersion === undefined ? await find(versionKeys[i]!) : oldVersion / 4;
      if (ordinal < 0) throw new Error('The index has no document with the ID ' + JSON.stringify(id));
      const title = analyzed[field++]!, body = analyzed[field++]!, tokens = title.length + body.length;
      documents--; totalTokens -= tokens; stats.analyzedTokens += tokens;
      removed.push(ordinal); batch.remove(title, body);
      // The slice which holds the obsolete row of a long list has it to remove, not the last one.
      if (split.size) for (const token of new Set([...title, ...body])) {
        const last = split.get(token);
        if (last === undefined) continue;
        let part = last;
        while (slices[part]!.first === token && (slices[part]!.ordinal ?? 0) > ordinal) part--;
        pending[last]!--; pending[part]!++;
      }
    }
    if (after) {
      const title = analyzed[field++]!, body = analyzed[field++]!, tokens = title.length + body.length;
      catalogChanges.push({ key: versionKeys[i]!, value: 4 * (batch.first + batch.documents.length) });
      documents++; totalTokens += tokens; stats.analyzedTokens += tokens;
      batch.add(title, 0); batch.add(body, 1); batch.finish(id);
    } else if (oldVersion !== undefined) catalogChanges.push({ key: versionKeys[i]!, value: undefined });
    if (batch.bytes > budget) { addPending(); await parts.add(batch); batch.clear(); }
  }
  addPending();
  return { batch, catalogChanges, removed: Uint32Array.from(removed).sort(), pending, documents, totalTokens, rows };
}
const runStream = ({ generation }: FullTextIndexRun): FullTextIndexStream => ({ generation, stream: 'postings.heads' });

/** One pinned live index snapshot; publishing an update leaves this reader unchanged. */
export class FullTextIndex {
  private constructor(
    readonly reference: FullTextIndexReference,
    readonly manifest: FullTextIndexManifest,
    private readonly store: FullTextByteStore,
    private readonly reader: IndexReader,
    private readonly pageCacheBytes: number,
  ) {}

  static async create<T>(
    input: AsyncIterable<T>, options: CreateFullTextIndexOptions<T>, store: FullTextIndexStore
  ): Promise<FullTextIndexWriteResult> {
    const stats = writeStats(), { generation, sliceBytes = 1024 * 1024 } = options;
    const { analyzer, documents, totalTokens, ordinals, extents, slices, stats: fold } =
      await createSlicedBase(input, { ...options, sliceBytes }, segmentSink(store, stats));
    stats.changedDocuments = documents; stats.analyzedTokens = totalTokens; stats.fold = fold;
    const writer = new BaseWriter(generation, store, stats, options.signal);
    const base: FullTextIndexBase = { generation, analyzer, sliceBytes, revision: 0, extents, dead: null, slices, tables: await writer.tables(slices) };
    const anchor = await writer.base(base);
    const manifest: FullTextIndexManifest = {
      format: FORMAT, anchor, generation, revision: 0, documents, totalTokens, ordinals,
      base, segments: [], pending: slices.map(() => 0), catalog: null, catalogBytes: stats.catalogWriteBytes,
    };
    const published = await publish(manifest, null, store, stats, options.signal);
    return { ...published, manifest, writtenCatalog: writer.written, retiredCatalog: [], retiredStreams: [], stats };
  }

  static open(
    reference: FullTextIndexReference, store: FullTextByteStore, options: FullTextOpenOptions = {}
  ): Promise<FullTextIndex> {
    return FullTextIndex.openSnapshot(reference, store, options);
  }

  /** Open a later snapshot while reusing its unchanged readers and their cache.
   * Pending searches and this snapshot retain their original live corpus.
   */
  reopen(
    reference: FullTextIndexReference, options: FullTextOpenOptions = {}
  ): Promise<FullTextIndex> {
    return FullTextIndex.openSnapshot(reference, this.store,
      { pageCacheBytes: this.pageCacheBytes, ...options }, this);
  }

  private static async openSnapshot(
    reference: FullTextIndexReference, store: FullTextByteStore,
    { pageCacheBytes = 8 * 1024 * 1024, signal }: FullTextOpenOptions,
    previous?: FullTextIndex
  ): Promise<FullTextIndex> {
    checkSignal(signal);
    const bytes = await store.read(reference.generation, ROOT_STREAM, 0, reference.manifest.bytes);
    checkSignal(signal);
    if (hash(bytes) !== reference.manifest.sha256) throw new Error('Full-text snapshot pin differs');
    const state: WireRoot = JSON.parse(decodeRoot(bytes).toString());
    if (state.generation !== reference.generation || state.format !== FORMAT)
      throw new Error('Full-text snapshot identity differs');
    const root = await resolveWire(state, store, previous, signal);
    // One corpus has one compiled tokenizer, including after reopening. Another index can have a different one.
    const known = previous?.manifest.base.analyzer, analyzer = known && sameAnalyzer(known, root.base.analyzer) ? known : root.base.analyzer;
    const reader = await IndexReader.open(root, store, { pageCacheBytes, analyzer, signal }, previous?.reader);
    return new FullTextIndex(reference, root, store, reader, pageCacheBytes);
  }

  /** Every stream of the snapshot. It reads only the inner pages of the version tree. */
  async streams(signal?: AbortSignal): Promise<FullTextIndexStream[]> {
    const { anchor, base, segments, catalog } = this.manifest, objects: CatalogRef[] = [anchor, ...base.tables];
    for await (const ref of versionReferences(this.catalogStore(writeStats(), signal), catalog, () => checkSignal(signal))) objects.push(ref);
    return [{ generation: this.reference.generation, stream: ROOT_STREAM },
      ...objects.map(({ generation, id }) => ({ generation, stream: 'catalog-' + id })),
      ...segments.map(({ manifest }) => runStream(manifest)), ...baseStreams(base)];
  }

  clear(): void { this.reader.clear(); }
  cacheUsage(): { bytes: number; limit: number } { return { bytes: this.reader.retained, limit: this.pageCacheBytes }; }

  async search<T>(options: FullTextSearchOptions<T>): Promise<FullTextSearchResult<T>> {
    const { results, stats, lookup } = await readPages([this.reader.cache], () => this.reader.search({ ...options, retainObjects: true }));
    addStats(stats, lookup);
    return { generation: this.reference.generation, results: results.map(({ object, score }) => ({ object, score })), complete: true, stats };
  }

  /**
   * Apply at most one change per ID against this pinned snapshot. The old
   * fields describe its indexed version. Publish with a unique generation;
   * this reader and all of its pending searches keep the old snapshot.
   */
  async update(
    changes: readonly FullTextIndexChange[], options: UpdateFullTextIndexOptions, store: FullTextIndexStore
  ): Promise<FullTextIndexWriteResult> {
    const root = this.manifest, { base, segments } = root, stats = writeStats(), effective: FullTextIndexChange[] = [];
    const check = () => checkSignal(options.signal); check();
    for (const change of changes) {
      const { before, after } = change;
      if (!before && !after || before && after && before[0] === after[0] && before[1] === after[1]) continue;
      effective.push(change);
    }
    if (!effective.length) return {
      status: 'unchanged', reference: this.reference, manifest: root,
      writtenCatalog: [], retiredCatalog: [], retiredStreams: [], stats,
    };
    if (root.ordinals + effective.filter(({ after }) => after).length > 0xffffffff)
      throw new Error('No ordinals are left for new documents. Create the index again');
    const { generation } = options, catalogStore = this.catalogStore(stats, options.signal);
    const versionKeys = effective.map(change => versionKey(change.id));
    const oldVersions = await readVersions(catalogStore, root.catalog, versionKeys); check();
    const keys = base.slices.map(({ first }) => Buffer.from(first));
    const average = root.documents ? root.totalTokens / root.documents : 1;
    const basisOf = (documents: number, average: number) => ({ documents, totalTokens: Math.max(1, Math.round(documents * average)) });
    const parts = new RunParts(options.scratchDirectory, basisOf(root.ordinals + effective.length, average), options.mergeFanIn ?? 32, check);
    const revision = root.revision + 1;
    const { cache } = this.reader, find = this.reader.finder(catalogStore);
    let collected: CollectedChanges, run: Awaited<ReturnType<typeof writeRun>>, first: number;
    try {
      collected = await collectChanges(root, effective, versionKeys, oldVersions, key => readPages([cache], () => find(key)), keys,
        options.runBytes ?? 524288, parts, stats, check);
      const { batch, removed } = collected, ordinals = batch.first + batch.documents.length;
      stats.changedDocuments = effective.length;
      first = firstAbsorbed(root, collected.rows + effective.length);
      const lengths = this.reader.denseLengths;
      run = await writeRun({ inputs: segments.slice(first), store: this.store, parts: parts.runs, partStore: parts.store, batch, removed,
        dead: this.reader.dead.fork().addAll(removed), from: extentsEnd(base.extents), settled: base.revision,
        slices: base.slices.map(({ revision }, i) => ({ key: keys[i]!, revision })),
        length: ordinal => lengths?.readFullLength(ordinal),
        basis: basisOf(ordinals, collected.documents ? collected.totalTokens / collected.documents : 1),
        generation, sink: segmentSink(store, stats), check });
    } catch (error) {
      // A failure to remove scratch files must not replace the first error.
      await parts.close().catch(() => {});
      throw error;
    }
    await parts.close();
    const retired = segments.slice(first).map(({ manifest }) => manifest), { batch, catalogChanges, pending, documents, totalTokens } = collected;
    if (retired.length) stats.compaction = run.stats;
    check();
    const catalog = await changeVersions(catalogStore, store, root.catalog, generation, catalogChanges, check, extentsEnd(base.extents) - 1);
    stats.catalogWriteCalls = catalog.stats.writeCalls; stats.catalogWriteBytes = catalog.stats.writeBytes;
    stats.retiredCatalogBytes = catalog.stats.retiredBytes;
    let manifest: FullTextIndexManifest = {
      ...root, generation, revision, documents, totalTokens, ordinals: batch.first + batch.documents.length, pending,
      segments: [...segments.slice(0, first), { revision, manifest: run.manifest }], catalog: catalog.root,
      catalogBytes: root.catalogBytes + catalog.stats.writeBytes - catalog.stats.retiredBytes,
    };
    if (!manifest.next) manifest = { ...manifest, next: schedule(manifest, true) };
    const published = await publish(manifest, this.reference, store, stats, options.signal);
    const replaced = published.status === 'published';
    if (replaced) {
      // The new snapshot no longer reads these pages. An older one can again.
      const pages = this.reader.cache;
      for (const ref of catalog.retired) pages.remove(cacheKey(ref));
      for (const run of retired) pages.clear(runScope(run));
    } else stats.retiredCatalogBytes = 0;
    return {
      ...published, manifest, writtenCatalog: catalog.written, stats,
      retiredCatalog: replaced ? catalog.retired : [], retiredStreams: replaced ? retired.map(runStream) : [],
    };
  }

  /** Whether a compaction step is scheduled, because a part of the base lacks enough changes. */
  get compactionDue(): boolean { return this.manifest.next !== undefined; }

  /**
   * Prepare the scheduled step: replace a slice of the base by one with its rows
   * of the runs and without its obsolete ones, or move documents. Other parts of
   * the base stay as they are. Updates may continue meanwhile. Publish the step
   * with `publishCompaction` on the current snapshot. If none is due, this
   * schedules the one with the most to do, or returns nothing if there is none.
   * The step runs in a thread of its own, which reads and writes through the
   * given storage.
   */
  async compact(
    options: CompactFullTextIndexOptions, sink: FullTextByteSink,
  ): Promise<FullTextIndexCompaction | undefined> {
    const root = this.manifest, stats = writeStats(), replaces = root.base.generation;
    checkSignal(options.signal);
    if (!root.next) {
      const next = schedule(root, false);
      return next && { replaces, next, written: [], stats };
    }
    const written: FullTextIndexStream[] = [];
    const { stats: fold, ...step } = await compactBase(root, this.store, options, segmentSink(sink, stats, written));
    stats.fold = fold;
    return { replaces, seal: sealOf(root), ...step, written, stats };
  }

  /** Make a compaction step part of the index, together with the updates since. */
  async publishCompaction(
    step: FullTextIndexCompaction, options: Readonly<{ generation: string; signal?: AbortSignal }>,
    store: FullTextIndexStore,
  ): Promise<FullTextIndexWriteResult> {
    const root = this.manifest, { generation } = options, stats = writeStats();
    if (root.base.generation !== step.replaces || (step.next ? root.next : step.seal !== sealOf(root))) return {
      status: 'superseded', reference: this.reference, manifest: root,
      writtenCatalog: [], retiredCatalog: [], retiredStreams: unusedStreams(step.written, root.base), stats,
    };
    const writer = new BaseWriter(generation, store, stats, options.signal), retiredCatalog: CatalogRef[] = [];
    let manifest: FullTextIndexManifest;
    if (step.next) manifest = { ...root, generation, next: step.next.slice === undefined ? { revision: root.revision }
      : { ...step.next, revision: root.revision, pending: step.next.pending!.map((_, i) => root.pending[step.next!.slice! + i]!) } };
    else {
      const { slices } = root.base, pending = root.pending.slice();
      let base: FullTextIndexBase = { ...root.base, ...step.documents, generation };
      if (step.slices) {
        const { at, count, written } = step.slices;
        // Rows of updates since the step was scheduled remain.
        let rest = 0;
        for (let i = 0; i < count; i++) rest += pending[at + i]! - root.next!.pending![i]!;
        pending.splice(at, count, ...written.map(() => Math.ceil(rest / written.length)));
        base = { ...base, slices: [...slices.slice(0, at), ...written, ...slices.slice(at + count)] };
        // Only the tables which list the replaced slices change.
        const tables: TableRef[] = [], after: TableRef[] = [];
        let from = 0, first = 0, end = 0;
        for (const table of root.base.tables) {
          const to = from + table.count;
          if (to <= at) { tables.push(table); first = end = to; } else if (from >= at + count) after.push(table);
          else { retiredCatalog.push(table); end = to; }
          from = to;
        }
        tables.push(...await writer.tables(base.slices.slice(first, end + written.length - count)), ...after);
        base = { ...base, tables };
      }
      const anchor = await writer.base(base);
      retiredCatalog.push(root.anchor);
      const { next: _, ...rest } = root;
      manifest = { ...rest, generation, base, anchor, pending };
    }
    const finished = step.next ? [] : finishedRuns(manifest), retired = new Set(finished);
    stats.retiredCatalogBytes = retiredCatalog.reduce((sum, { bytes }) => sum + bytes, 0);
    manifest = { ...manifest, segments: root.segments.filter(segment => !retired.has(segment)),
      catalogBytes: root.catalogBytes + stats.catalogWriteBytes - stats.retiredCatalogBytes };
    // Runs since the last seal merge only with one another. Let an update merge them all at times.
    if (!manifest.next && manifest.segments.length < MOST_RUNS) manifest = { ...manifest, next: schedule(manifest, true) };
    const published = await publish(manifest, this.reference, store, stats, options.signal);
    if (published.status !== 'published') {
      stats.retiredCatalogBytes = 0;
      return { ...published, manifest, writtenCatalog: writer.written, stats, retiredCatalog: [], retiredStreams: [] };
    }
    return { ...published, manifest, writtenCatalog: writer.written, stats, retiredCatalog,
      retiredStreams: [...unusedStreams(baseStreams(root.base), manifest.base), ...finished.map(segment => runStream(segment.manifest))] };
  }

  private catalogStore(stats: FullTextIndexWriteStats, signal?: AbortSignal): FullTextByteStore {
    return { read: async (generation, stream, offset, length) => {
      checkSignal(signal);
      stats.catalogReadCalls++; stats.catalogReadBytes += length;
      return this.store.read(generation, stream, offset, length);
    } };
  }
}
