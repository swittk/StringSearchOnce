import type { FullTextByteStore, FullTextManifest } from '../../fulltext';
import type { CompactFullTextIndexOptions, CreateFullTextIndexOptions, FullTextIndexManifest } from '../../fulltextIndex';
import type { BuildFullTextOptions, FullTextByteSink, CompactFullTextOptions, NewBase, CompactionStep, FullTextCompactionResult, FullTextCompactionInput } from '../../fulltextBuilder';
export function buildFullTextIndexRuntime<T>(
  input: AsyncIterable<T>, options: BuildFullTextOptions<T>, sink: FullTextByteSink
): Promise<FullTextManifest>;

export function compactFullTextIndexRuntime<T>(
  inputs: readonly FullTextCompactionInput[], options: CompactFullTextOptions<T>, sink: FullTextByteSink,
): Promise<FullTextCompactionResult>;

export function createBaseRuntime<T>(
  input: AsyncIterable<T>, options: CreateFullTextIndexOptions<T> & { sliceBytes: number }, sink: FullTextByteSink
): Promise<NewBase>;
type Step = (
  root: FullTextIndexManifest, store: FullTextByteStore, options: CompactFullTextIndexOptions, sink: FullTextByteSink
) => Promise<CompactionStep>;
export const compactInThread: Step;
