import type { Buffer } from 'node:buffer';
import type {
  FullTextAnalyzer, FullTextFilePin, FullTextLayoutManifest, FullTextSearchOptions, FullTextSearchStats,
  FullTextSourceManifest, FullTextByteStore,
} from '../../fulltext';
import type {
  FullTextIndexExtent, FullTextIndexBase, FullTextIndexSlice, FullTextIndexStream, FullTextIndexRun,
  FullTextIndexSegment, FullTextIndexWriteStats, FullTextIndexManifest,
} from '../../fulltextIndex';
import type { FullTextByteSink } from '../../fulltextBuilder';

export function analyzerProfile(
  kind?: FullTextAnalyzer['kind'], requestedLocale?: string
): FullTextAnalyzer;

export class PageCache {
  constructor(maxBytes?: number);
  clear(scope?: string): void;
  remove(key: string): void;
  begin(): number;
  end(start: number, completed: boolean): void;
  readonly maxBytes: number;
  readonly retained: number;
}

export type InternalByteStore = {
  sizes: Readonly<Record<string, number>>;
  read(stream: string, offset: number, length: number): Promise<Uint8Array>;
};

export type DenseDocumentLengthOwner = {
  readonly cache: PageCache;
  readonly enabled: boolean;
  readonly retained: number;
  close(): void;
};

export function prepareDenseDocumentLengths(options: {
  manifest: FullTextSourceManifest;
  compactManifest: FullTextLayoutManifest;
  store: InternalByteStore;
  budgetBytes: number;
  signal?: AbortSignal;
  generationIdentity?: {
    generation?: string;
    sourceManifestSha256?: string;
    compactManifestSha256?: string;
  };
}): Promise<DenseDocumentLengthOwner>;

export function createReadStats(): FullTextSearchStats;

export class RemappedDocumentTextReader {
  readonly manifest: Pick<FullTextSourceManifest, 'analyzer' | 'documents' | 'totalTokens' | 'positions' | 'vocabulary'>;
  constructor(
    source: FullTextSourceManifest, store: InternalByteStore,
    options: {
      compactManifest: FullTextLayoutManifest;
      cache: PageCache;
      denseLengths?: DenseDocumentLengthOwner;
      documentLengths: PackedDocumentLengthOwner;
    }
  );
  clear(): void;
  analyze(text: string): string[];
  documentFrequencies(terms: readonly string[]): Promise<{
    frequencies: number[]; stats: FullTextSearchStats;
  }>;
  search<T>(options: FullTextSearchOptions<T> & {
    retainObjects: true;
    corpus?: { documents: number; totalTokens: number; tokens?: readonly string[]; frequencies: ReadonlyMap<string, number> };
  }): Promise<{
    results: Array<{ id: string; score: number; object: T }>;
    complete: true;
    stats: FullTextSearchStats;
  }>;
}

export type PackedDocumentLengthOwner = {
  ensureHeader(stats?: Record<string, number>): Promise<void>;
  readPage(pageNumber: number, stats?: FullTextSearchStats): Promise<{
    firstOrdinal: number;
    lengths: Buffer | null;
  }>;
  readFullLength(lengths: Buffer | null, ordinal: number): number;
  clear(): void;
  close(): void;
};

export type PackedDocumentLengthOptions = {
  store: InternalByteStore;
  pin: FullTextFilePin;
  documents: number;
  cache: PageCache;
  denseLengths?: DenseDocumentLengthOwner;
  check?: () => void;
  file?: string;
};

export function createPackedDocumentLengthOwner(
  options: PackedDocumentLengthOptions
): PackedDocumentLengthOwner;

export function openPackedDocumentLengthOwner(
  options: PackedDocumentLengthOptions
): Promise<PackedDocumentLengthOwner>;

export function compileAnalyzer(profile: FullTextAnalyzer): (text: string) => string[];
export function compileBatchAnalyzer(profile: FullTextAnalyzer): (texts: readonly string[]) => string[][];

export function deflate(bytes: Buffer): Uint8Array;
export function inflate(bytes: Buffer): Buffer;

export function encodeRoot(json: Uint8Array): Uint8Array;
export function decodeRoot(bytes: Uint8Array): Buffer;

export const EXTENT_GROUP: 2048;
export function alignOrdinal(ordinal: number): number;
export function extentsEnd(extents: readonly FullTextIndexExtent[]): number;
export class OrdinalSet {
  readonly size: number;
  addAll(ordinals: Uint32Array): this;
  fork(): OrdinalSet;
}

export function baseStreams(base: Pick<FullTextIndexBase, 'extents' | 'dead' | 'slices'>): FullTextIndexStream[];
export function sliceBytes(slice: FullTextIndexSlice): number;

/** The prefix of a run's keys in the shared cache. */
export function runScope(manifest: FullTextIndexRun): string;

export class RunBatch {
  constructor(first: number);
  readonly first: number;
  readonly documents: readonly { id: string; length: number }[];
  readonly bytes: number;
  add(tokens: readonly string[], field: 0 | 1): void;
  finish(id: string): void;
  clear(): void;
  remove(title: readonly string[], body: readonly string[]): void;
  eachTerm(keys: readonly Buffer[], visit: (slice: number, added: number, obsolete: number) => void): void;
}

export function writeRun(options: {
  inputs?: readonly FullTextIndexSegment[]; store?: FullTextByteStore;
  parts?: readonly FullTextIndexRun[]; partStore?: FullTextByteStore;
  batch: RunBatch; removed?: Uint32Array; dead?: OrdinalSet; from?: number; settled?: number;
  slices?: readonly { key: Buffer; revision: number }[];
  length?: (ordinal: number) => number | undefined;
  basis: FullTextIndexRun['basis']; generation: string; sink: FullTextByteSink; check: () => void;
}): Promise<{ manifest: FullTextIndexRun; stats: NonNullable<FullTextIndexWriteStats['compaction']> }>;

export class RunParts {
  constructor(scratchDirectory: string, basis: FullTextIndexRun['basis'], fanIn: number, check: () => void);
  readonly runs: readonly FullTextIndexRun[];
  readonly store: FullTextByteStore;
  add(batch: RunBatch): Promise<void>;
  close(): Promise<void>;
}

export class IndexReader {
  static open(
    root: FullTextIndexManifest, store: FullTextByteStore,
    options: { pageCacheBytes: number; analyzer: FullTextAnalyzer; signal?: AbortSignal }, previous?: IndexReader
  ): Promise<IndexReader>;
  readonly cache: PageCache;
  /** Bytes of cached pages and prepared lengths. */
  readonly retained: number;
  readonly dead: OrdinalSet;
  readonly denseLengths?: { readFullLength(ordinal: number): number };
  clear(): void;
  finder(store: FullTextByteStore): (identity: Buffer) => Promise<number>;
  search<T>(options: FullTextSearchOptions<T> & { retainObjects: true }): Promise<{
    results: Array<{ id: string; score: number; object: T }>; stats: FullTextSearchStats; lookup: FullTextSearchStats;
  }>;
}

export type CatalogRef = Readonly<{ generation: string; id: number; bytes: number }>;
export type CatalogRoot = CatalogRef & Readonly<{ height: number }>;
export type VersionChange = { key: Buffer; value: number | undefined };
export function versionKey(id: string): Buffer;
/** The key of a page in the shared cache. */
export function cacheKey(ref: CatalogRef): string;
export function readVersions(
  store: FullTextByteStore, root: CatalogRoot | null, keys: readonly Buffer[], pages?: PageCache
): Promise<Array<number | undefined>>;
export function changeVersions(
  store: FullTextByteStore, sink: FullTextByteSink, root: CatalogRoot | null,
  generation: string, changes: readonly VersionChange[], check?: () => void, floor?: number
): Promise<{ root: CatalogRoot | null; written: CatalogRef[]; retired: CatalogRef[];
  stats: { writeCalls: number; writeBytes: number; retiredBytes: number } }>;
export function versionReferences(
  store: FullTextByteStore, root: CatalogRoot | null, check?: () => void
): AsyncIterable<CatalogRef>;
export function versionRows(
  store: FullTextByteStore, root: CatalogRoot | null, check?: () => void
): AsyncIterable<{ key: Buffer; value: number }>;
