import type { RemappedDocumentTextReader } from './fulltext/runtime/public-reader.mjs';
import type { FullTextAnalyzer, FullTextByteStore, FullTextManifest, FullTextSearchStats } from './fulltext';
import type { CompactFullTextIndexOptions, CreateFullTextIndexOptions, FullTextIndexCompaction, FullTextIndexExtent,
  FullTextIndexManifest, FullTextIndexSliceEntry, FullTextIndexWriteStats } from './fulltextIndex';
// The package build supplies a format-matched, independently emitted entry.
// This declaration introduces no runtime import or initialization.
declare const __SSO_FULLTEXT_BUILDER_ENTRY__: string;

/** A write settles only after consuming the borrowed bytes. Their backing may
 * be reused afterward. Empty streams receive one empty write. The caller
 * reserves the unpublished generation and owns its cleanup after failure. */
export type FullTextByteSink = {
  write(generation: string, stream: string, offset: number, bytes: Uint8Array): Promise<void>;
};

export type BuildFullTextOptions<T> = {
  readonly generation: string;
  /** Caller-owned parent; only a unique builder-created child is removed. */
  readonly scratchDirectory: string;
  /** IDs are unique within the immutable source. Input order is unrestricted. */
  readonly getId: (object: T) => string;
  readonly getFields: (object: T) => readonly [string, string];
  readonly analyzer?: FullTextAnalyzer;
  /** Estimated pending spill-entry budget, default 8 MiB. One source document
   * remains indivisible. This is not a process RSS limit. */
  readonly runBytes?: number;
  /** Maximum simultaneous spill inputs, default 32. */
  readonly mergeFanIn?: number;
  /** Temporary graph and codec workspace budget for document reordering,
   * default 512 MiB. This is separate from the spill budget and process RSS. */
  readonly reorderingBytes?: number;
  /** Score-dictionary workspace for the page-compressed profile, default 64 MiB.
   * Zero or an insufficient table budget selects exact literal scores there.
   * The default packet profile derives scores and does not build a dictionary. */
  readonly scoreDictionaryBytes?: number;
  /** Add a uint16 preparation stream for reader opening, default false.
   * Adds two bytes per document plus its manifest pin. The required packed
   * full-width length metadata is retained for overflow and paged access. */
  readonly persistDocumentLengths?: boolean;
  /** Select independent raw-or-DEFLATE 8 KiB position pages, default false.
   * Positions remain lazy for ordinary OR/AND scoring. The complete layout
   * records the physical file and the original logical position extent. */
  readonly compressPositions?: boolean;
  readonly signal?: AbortSignal;
};

/**
 * Build an unpublished positional generation from an asynchronous source.
 * The manifest is returned after every output write and owned cleanup settles.
 * Publication and cleanup of incomplete destination generations are caller-owned.
 * Scratch holds one source representation and one successor during conversion;
 * its size is proportional to the index, not a bounded-disk or RSS guarantee.
 * Cancellation is cooperative at source, merge, conversion and upload boundaries.
 */
export async function buildFullTextIndex<T>(
  input: AsyncIterable<T>, options: BuildFullTextOptions<T>, sink: FullTextByteSink
): Promise<FullTextManifest> {
  const runtime: typeof import('./fulltext/runtime/build-index.mjs') =
    await import(__SSO_FULLTEXT_BUILDER_ENTRY__);
  return runtime.buildFullTextIndexRuntime(input, options, sink);
}


export type CompactFullTextOptions<T = never> = Omit<
  BuildFullTextOptions<T>, 'getId' | 'getFields' | 'analyzer'
> & {
  /** Owner of each existing indexed ID in the resulting snapshot, or null.
   * Exclude old versions of any additional documents below. */
  readonly documentGenerations: (ids: readonly string[]) => Promise<readonly (string | null)[]>;
  readonly additionalDocuments?: Readonly<{
    input: AsyncIterable<T>;
    getId: (object: T) => string;
    getFields: (object: T) => readonly [string, string];
  }>;
};
export type FullTextCompactionStats = {
  inputDocuments: number; outputDocuments: number;
  inputPostingRows: number; outputPostingRows: number; outputPositions: number;
  readCalls: number; readBytes: number; mappingBytes: number;
  mappingReadCalls: number; mappingReadBytes: number;
  additionalSpillWriteBytes: number; additionalSpillReadBytes: number;
  temporarySegmentWriteCalls: number; temporarySegmentWriteBytes: number;
  temporarySegmentReadCalls: number; temporarySegmentReadBytes: number; analyzedTokens: number;
};
export type FullTextCompactionResult = { manifest: FullTextManifest; stats: FullTextCompactionStats };

/** Internal handoff to the deferred builder; readers and counters belong to one call. */
export type FullTextCompactionInput = {
  generation: string; reader: RemappedDocumentTextReader; stats: FullTextSearchStats;
};
export async function compactFullTextSegments<T>(
  inputs: readonly FullTextCompactionInput[], options: CompactFullTextOptions<T>, sink: FullTextByteSink,
): Promise<FullTextCompactionResult> {
  const runtime: typeof import('./fulltext/runtime/build-index.mjs') =
    await import(__SSO_FULLTEXT_BUILDER_ENTRY__);
  return runtime.compactFullTextIndexRuntime(inputs, options, sink);
}

export type FoldStats = NonNullable<FullTextIndexWriteStats['fold']>;
export type NewBase = { analyzer: FullTextAnalyzer; documents: number; totalTokens: number; ordinals: number;
  extents: readonly FullTextIndexExtent[]; slices: readonly FullTextIndexSliceEntry[]; stats: FoldStats };
export type CompactionStep = Pick<FullTextIndexCompaction, 'slices' | 'documents'> & { stats: FoldStats };
/** Steps of the incremental index, loaded with the builder. */
export async function createSlicedBase<T>(
  input: AsyncIterable<T>, options: CreateFullTextIndexOptions<T> & { sliceBytes: number }, sink: FullTextByteSink,
): Promise<NewBase> {
  const runtime: typeof import('./fulltext/runtime/build-index.mjs') =
    await import(__SSO_FULLTEXT_BUILDER_ENTRY__);
  return runtime.createBaseRuntime(input, options, sink);
}
export async function compactBase(
  root: FullTextIndexManifest, store: FullTextByteStore, options: CompactFullTextIndexOptions, sink: FullTextByteSink,
): Promise<CompactionStep> {
  const runtime: typeof import('./fulltext/runtime/build-index.mjs') =
    await import(__SSO_FULLTEXT_BUILDER_ENTRY__);
  return runtime.compactInThread(root, store, options, sink);
}
