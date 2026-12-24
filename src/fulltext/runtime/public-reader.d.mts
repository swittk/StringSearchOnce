import type { Buffer } from 'node:buffer';
import type {
  FullTextAnalyzer, FullTextFilePin, FullTextLayoutManifest, FullTextSearchOptions,
  FullTextSearchStats, FullTextSourceManifest,
} from '../../fulltext';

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

export function prepareDocumentGroupLengths(options: {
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

export class DocumentGroupTextReader {
  readonly manifest: Pick<FullTextSourceManifest, 'analyzer' | 'documents' | 'totalTokens' | 'positions' | 'vocabulary'>;
  constructor(
    source: FullTextSourceManifest, store: InternalByteStore,
    options: {
      compactManifest: FullTextLayoutManifest;
      cache: PageCache;
      denseLengths?: DenseDocumentLengthOwner;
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

export class RemappedDocumentTextReader extends DocumentGroupTextReader {
  constructor(
    source: FullTextSourceManifest, store: InternalByteStore,
    options: {
      compactManifest: FullTextLayoutManifest;
      cache: PageCache;
      denseLengths?: DenseDocumentLengthOwner;
      documentLengths: PackedDocumentLengthOwner;
    }
  );
}
