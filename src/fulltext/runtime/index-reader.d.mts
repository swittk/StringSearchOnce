import type { Buffer } from 'node:buffer';
import type { FullTextAnalyzer, FullTextByteStore, FullTextSearchOptions, FullTextSearchStats } from '../../fulltext';
import type { FullTextIndexManifest } from '../../fulltextIndex';
import type { OrdinalSet } from './extents.mjs';
import type { PageCache } from './public-reader.mjs';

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
