import type { FullTextAnalyzer, FullTextManifest } from './fulltext';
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
  /** Exact-score dictionary workspace budget, default 64 MiB. If its table
   * cannot fit, existing exact literal score encoding is used. Zero disables
   * dictionary construction. Fixed conversion/read buffers remain. */
  readonly scoreDictionaryBytes?: number;
  /** Add a uint16 preparation stream for reader opening, default false.
   * Adds two bytes per document plus its manifest pin. The required packed
   * full-width length metadata is retained for overflow and paged access. */
  readonly persistDocumentLengths?: boolean;
  /** Store positions in independent raw-or-DEFLATE 8 KiB pages, default false.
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
