import type { FullTextManifest } from '../../fulltext';
import type { BuildFullTextOptions, FullTextByteSink } from '../../fulltextBuilder';
export function buildFullTextIndexRuntime<T>(
  input: AsyncIterable<T>, options: BuildFullTextOptions<T>, sink: FullTextByteSink
): Promise<FullTextManifest>;
