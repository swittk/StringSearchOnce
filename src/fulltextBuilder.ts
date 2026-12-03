import type { FullTextAnalyzer, FullTextManifest } from './fulltext';
import { buildFullTextIndexRuntime } from './fulltext/runtime/build-index.mjs';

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
  /** Exact-score dictionary workspace budget, default 64 MiB. If its table
   * cannot fit, existing exact literal score encoding is used. Zero disables
   * dictionary construction. Fixed conversion/read buffers remain. */
  readonly scoreDictionaryBytes?: number;
  /** Persist a compact length stream for prepared reader opening, default false.
   * Adds two bytes per document plus manifest metadata when grouped conversion
   * succeeds. Legacy conversion may omit this optional optimization. */
  readonly persistDocumentLengths?: boolean;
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
export function buildFullTextIndex<T>(
  input: AsyncIterable<T>, options: BuildFullTextOptions<T>, sink: FullTextByteSink
): Promise<FullTextManifest> {
  return buildFullTextIndexRuntime(input, options, sink);
}
