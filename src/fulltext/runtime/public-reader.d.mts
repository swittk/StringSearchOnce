import type { Buffer } from 'node:buffer';
import type {
  FullTextAnalyzer, FullTextLayoutManifest, FullTextSearchOptions,
  FullTextSearchStats, FullTextSourceManifest,
} from '../../fulltext';

export function analyzerProfile(
  kind?: FullTextAnalyzer['kind'], requestedLocale?: string
): FullTextAnalyzer;

export class PageCache {
  constructor(maxBytes?: number);
  readonly maxBytes: number;
  readonly retained: number;
}

type InternalByteStore = {
  sizes: Readonly<Record<string, number>>;
  read(stream: string, offset: number, length: number): Promise<Buffer>;
};

export class DocumentGroupTextReader {
  constructor(
    source: FullTextSourceManifest, store: InternalByteStore,
    options: { compactManifest: FullTextLayoutManifest; cache: PageCache }
  );
  clear(): void;
  search<T>(options: FullTextSearchOptions<T> & { retainObjects: true }): Promise<{
    results: Array<{ id: string; score: number; object: T }>;
    complete: true;
    stats: FullTextSearchStats;
  }>;
}
