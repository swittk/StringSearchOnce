import { Buffer } from 'node:buffer';
import {
  DocumentGroupTextReader, RemappedDocumentTextReader, PageCache, analyzerProfile, prepareDocumentGroupLengths,
  createPackedDocumentLengthOwner, type PackedDocumentLengthOwner,
  type DenseDocumentLengthOwner, type InternalByteStore,
} from './fulltext/runtime/public-reader.mjs';

/** Analyzer identity is part of an immutable generation, including ICU/Unicode. */
export type FullTextAnalyzer = Readonly<{
  kind: 'intl-word' | 'character-bigram';
  requestedLocale: string | null;
  resolvedLocale: string | null;
  normalization: 'NFC-lowercase-sigma-NFC';
  icu: string;
  unicode: string;
}>;

/** Pin a word or Unicode character-bigram analyzer for a new generation. */
export function createFullTextAnalyzer(
  kind: FullTextAnalyzer['kind'] = 'intl-word', requestedLocale = 'und'
): FullTextAnalyzer {
  return analyzerProfile(kind, requestedLocale);
}

export type FullTextFilePin = Readonly<{ bytes: number; sha256: string }>;

/** Optional builder-owned preparation stream. Keep its pin with the layout. */
export type FullTextDocumentLengths = Readonly<{
  encoding: 'uint16-le-65535-overflow';
  file: FullTextFilePin;
}>;

/** Original identities and a packed ordinal map for reordered postings. */
export type FullTextRemappedDocuments = Readonly<{
  [field: string]: unknown;
  version: 1;
  documents: number;
  identityBytes: number;
  groupRows: 512;
  restartRows: 16;
  headerBytes: 32;
  ordinalBits: number;
  directory: FullTextFilePin;
  payload: FullTextFilePin;
  permutation: FullTextFilePin;
  lengths: Readonly<{ encoding: 'byte-varint-255-blocks-v1'; file: FullTextFilePin }>;
}>;

/** Builder-owned scoring and lexicon metadata. Persist it without alteration. */
export type FullTextSourceManifest = Readonly<{
  [field: string]: unknown;
  version: 'paged-fts-1';
  identityEncoding: 'json-string-v1';
  positions: boolean;
  analyzer: FullTextAnalyzer;
  documents: number;
  totalTokens: number;
  vocabulary: number;
  blocks: number;
  rootPage: number | null;
  lexiconPages: number;
  boundsProfile: Readonly<{ weights: readonly [number, number]; k1: number; b: number }>;
  files: Readonly<Record<string, number>>;
}>;

type FullTextLayoutBase = Readonly<{
  [field: string]: unknown;
  identityEncoding: 'json-string-v1';
  sourceManifestSha256: string;
  payload: FullTextFilePin;
  directory: FullTextFilePin;
  streams: Readonly<{ heads: FullTextFilePin; positions: FullTextFilePin }>;
  scores: Readonly<{ [field: string]: unknown; file: FullTextFilePin }>;
  documentLengths?: FullTextDocumentLengths;
  remappedDocuments?: FullTextRemappedDocuments;
  /** Optional positional transport; streams.positions remains its physical pin. */
  positionPages?: Readonly<{
    encoding: 'raw-deflate-pages-v1';
    pageBytes: 8192;
    firstSlot: number;
    pageCount: number;
    logical: FullTextFilePin;
  }>;
}>;

type FullTextDocumentGroups = Readonly<{
  [field: string]: unknown;
  directory: FullTextFilePin;
  payload: FullTextFilePin;
  overflowDirectory: FullTextFilePin;
  overflowPayload: FullTextFilePin;
}>;

/** Exact existing binary layout. Extra codec metadata remains builder-owned. */
export type FullTextLayoutManifest = FullTextLayoutBase & (
  Readonly<{ format: 'private-hybrid-fts-postings-5'; remappedDocuments?: undefined }> |
  (Readonly<{
    format: 'hybrid-document-groups-v1' | 'hybrid-document-groups-bounded-positions-v1';
    documents: number;
  }> & (
    Readonly<{ documentGroups: FullTextDocumentGroups; remappedDocuments?: undefined }> |
    Readonly<{ documentGroups?: undefined; remappedDocuments: FullTextRemappedDocuments }>
  ))
);

/** Publish this envelope only after every generation write has settled. */
export type FullTextManifest = Readonly<{
  generation: string;
  source: FullTextSourceManifest;
  layout: FullTextLayoutManifest;
}>;

/**
 * Return the exact requested immutable range. The reader borrows its backing;
 * later reads, cache clears and store operations must not overwrite returned bytes.
 */
export interface FullTextByteStore {
  read(generation: string, stream: string, offset: number, length: number): Promise<Uint8Array>;
}

export type FullTextReaderOptions = Readonly<{
  /** Total charged budget, including prepared lengths and decoder/dictionary reservations. */
  pageCacheBytes?: number;
}>;

export type FullTextOpenOptions = FullTextReaderOptions & Readonly<{
  /** Cancels opening after any outstanding caller byte read settles. */
  signal?: AbortSignal;
}>;

export type FullTextMode = 'or' | 'and' | 'phrase' | 'near';

/**
 * The caller applies its permissions and filters when fetching current sources.
 * Fields are the two indexed text channels, in generation order. Field weights
 * affect scoring, not which fields may match. Source objects stay caller-owned.
 */
export type FullTextSearchOptions<T> = {
  text: string;
  fetchSources: (ids: readonly string[]) => Promise<readonly T[]>;
  getId: (object: T) => string;
  getFields: (object: T) => readonly [string, string];
  mode?: FullTextMode;
  /** Ordered proximity permits at most this many extra intervening positions. */
  slop?: number;
  limit?: number;
  weights?: readonly [number, number];
  sourceBatch?: number;
  signal?: AbortSignal;
};

export type FullTextHit<T> = { object: T; score: number };

/** Counters describe actual query work; cache bytes are not total process RSS. */
export type FullTextSearchStats = {
  [counter: string]: number;
  readCalls: number;
  bytes: number;
  pages: number;
  metadataPages: number;
  postingBytes: number;
  cacheHits: number;
  decodes: number;
  postings: number;
  nominated: number;
  positionalRejected: number;
  sourceCalls: number;
  sourceCandidates: number;
  verified: number;
  skippedPages: number;
  scoreEvaluations: number;
  steps: number;
  sourcePeakBatch: number;
  activeBlockBytes: number;
};

export type FullTextSearchResult<T> = {
  generation: string;
  results: FullTextHit<T>[];
  /** Exact top-k for the pinned generation and current-source eligibility. */
  complete: true;
  stats: FullTextSearchStats;
};

function streamSizes(layout: FullTextLayoutManifest): Record<string, number> {
  const sizes: Record<string, number> = {
    'metadata.pages': layout.payload.bytes,
    'metadata.offsets': layout.directory.bytes,
    'postings.heads': layout.streams.heads.bytes,
    'postings.positions': layout.streams.positions.bytes,
    'scores.bin': layout.scores.file.bytes,
  };
  if (layout.remappedDocuments) {
    const documents = layout.remappedDocuments;
    sizes['document-identities.offsets'] = documents.directory.bytes;
    sizes['document-identities.pages'] = documents.payload.bytes;
    sizes['document-permutation.bin'] = documents.permutation.bytes;
    sizes['document-lengths.packed'] = documents.lengths.file.bytes;
  } else if (layout.format === 'hybrid-document-groups-v1' ||
      layout.format === 'hybrid-document-groups-bounded-positions-v1') {
    const groups = layout.documentGroups;
    sizes['document-groups.offsets'] = groups.directory.bytes;
    sizes['document-groups.pages'] = groups.payload.bytes;
    sizes['identity-overflow.offsets'] = groups.overflowDirectory.bytes;
    sizes['identity-overflow.pages'] = groups.overflowPayload.bytes;
  }
  if (layout.documentLengths !== undefined)
    sizes['document-lengths.u16'] = layout.documentLengths.file.bytes;
  return sizes;
}

/**
 * Exact ranked full-text retrieval from one immutable generation. Queries keep
 * independent traversal state and may overlap. The caller owns the byte store.
 */
export class FullTextReader {
  readonly generation: string;
  private readonly storeAdapter: InternalByteStore;
  private readonly totalCacheBytes: number;
  private cache: PageCache;
  private reader: DocumentGroupTextReader;
  private lengths: DenseDocumentLengthOwner | undefined;
  private lengthPages: PackedDocumentLengthOwner | undefined;

  /** Construct a paged reader without performing storage reads. */
  constructor(
    manifest: FullTextManifest, store: FullTextByteStore,
    { pageCacheBytes = 4 * 1024 * 1024 }: FullTextReaderOptions = {}
  ) {
    const generation = manifest.generation;
    this.generation = generation;
    this.cache = new PageCache(pageCacheBytes);
    this.totalCacheBytes = this.cache.maxBytes;
    this.storeAdapter = {
      sizes: streamSizes(manifest.layout),
      async read(stream, offset, length) {
        const bytes = await store.read(generation, stream, offset, length);
        return Buffer.isBuffer(bytes) ? bytes :
          Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      },
    };
    const packed = manifest.layout.remappedDocuments?.lengths;
    if (packed) {
      this.lengthPages = createPackedDocumentLengthOwner({
        store: this.storeAdapter, pin: packed.file, documents: manifest.source.documents, cache: this.cache,
      });
      this.reader = new RemappedDocumentTextReader(manifest.source, this.storeAdapter, {
        compactManifest: manifest.layout, cache: this.cache, documentLengths: this.lengthPages,
      });
    } else {
      this.reader = new DocumentGroupTextReader(manifest.source, this.storeAdapter, {
        compactManifest: manifest.layout, cache: this.cache,
      });
    }
  }

  /**
   * Prepare immutable document lengths inside the total cache budget. Load the
   * optional pinned plane, or reconstruct it from the indexed document metadata.
   * When they do not fit, return a paged reader without reading storage.
   */
  static async open(
    manifest: FullTextManifest, store: FullTextByteStore,
    { pageCacheBytes = 4 * 1024 * 1024, signal }: FullTextOpenOptions = {}
  ): Promise<FullTextReader> {
    if (signal?.aborted) throw signal.reason;
    const result = new FullTextReader(manifest, store, { pageCacheBytes });
    let lengths: DenseDocumentLengthOwner | undefined;
    let lengthPages: PackedDocumentLengthOwner | undefined;
    try {
      lengths = await prepareDocumentGroupLengths({
        manifest: manifest.source, compactManifest: manifest.layout,
        store: result.storeAdapter, budgetBytes: result.totalCacheBytes, signal,
        generationIdentity: {
          generation: manifest.generation,
          sourceManifestSha256: manifest.layout.sourceManifestSha256,
        },
      });
      if (signal?.aborted) throw signal.reason;
      if (lengths.enabled) {
        const packed = manifest.layout.remappedDocuments?.lengths;
        let prepared: DocumentGroupTextReader;
        if (packed) {
          lengthPages = createPackedDocumentLengthOwner({
            store: result.storeAdapter, pin: packed.file, documents: manifest.source.documents,
            cache: lengths.cache, denseLengths: lengths,
          });
          await lengthPages.ensureHeader();
          if (signal?.aborted) throw signal.reason;
          prepared = new RemappedDocumentTextReader(manifest.source, result.storeAdapter, {
            compactManifest: manifest.layout, cache: lengths.cache, denseLengths: lengths,
            documentLengths: lengthPages,
          });
        } else {
          prepared = new DocumentGroupTextReader(manifest.source, result.storeAdapter, {
            compactManifest: manifest.layout, cache: lengths.cache, denseLengths: lengths,
          });
        }
        result.reader.clear();
        result.lengthPages?.close();
        result.cache = lengths.cache;
        result.reader = prepared;
        result.lengths = lengths;
        result.lengthPages = lengthPages;
      } else lengths.close();
      return result;
    } catch (error) {
      // Opening has not published the reader and no query can own this state.
      try { lengthPages?.close(); } catch {}
      try { lengths?.close(); } catch {}
      try { result.reader.clear(); } catch {}
      try { result.lengthPages?.close(); } catch {}
      throw error;
    }
  }

  /**
   * Retire page/dictionary state without canceling queries or closing the store.
   * Readers returned by open retain their immutable prepared length plane.
   */
  clear(): void {
    this.reader.clear();
  }

  /** Includes prepared lengths; pending cache owners remain charged until settlement. */
  cacheUsage(): { bytes: number; limit: number } {
    return { bytes: this.lengths?.retained ?? this.cache.retained, limit: this.totalCacheBytes };
  }

  async search<T>(options: FullTextSearchOptions<T>): Promise<FullTextSearchResult<T>> {
    const result = await this.reader.search({
      text: options.text,
      fetchSources: options.fetchSources,
      getId: options.getId,
      getFields: options.getFields,
      mode: options.mode,
      slop: options.slop,
      limit: options.limit,
      weights: options.weights,
      sourceBatch: options.sourceBatch,
      signal: options.signal,
      retainObjects: true,
    });
    const results: FullTextHit<T>[] = [];
    for (const hit of result.results) results.push({ object: hit.object, score: hit.score });
    return { generation: this.generation, results, complete: result.complete, stats: result.stats };
  }
}

export { buildFullTextIndex, type BuildFullTextOptions, type FullTextByteSink } from './fulltextBuilder';
