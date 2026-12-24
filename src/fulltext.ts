import { addStats, readPages } from './fulltextInternal';
import { compactFullTextSegments, type CompactFullTextOptions, type FullTextCompactionResult,
  type FullTextByteSink } from './fulltextBuilder';
import {
  DocumentGroupTextReader, RemappedDocumentTextReader, PageCache, analyzerProfile, prepareDocumentGroupLengths,
  createPackedDocumentLengthOwner, createReadStats, type PackedDocumentLengthOwner,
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
  version: 1 | 2;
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
  /** `residues` keeps positions modulo 12 per field; `true` keeps them exactly. */
  positions: boolean | 'residues';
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
  Readonly<{
    format: 'hybrid-remapped-packets-v2';
    documents: number;
    documentGroups?: undefined;
    remappedDocuments: FullTextRemappedDocuments;
    packet: Readonly<{ [field: string]: unknown; version: 4 | 8; offsetBytes: 4 | 8 }>;
  }> |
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
  /** Total charged budget, 8 MiB by default, including prepared lengths and decoder/dictionary reservations. */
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

/**
 * One immutable view of the live indexed corpus. Counts cover all live rows,
 * before caller permissions or filters. Every segment uses the same analyzer.
 * Lookup results correspond to input order; null marks a deleted document.
 * The current generation of each live ID is exactly one supplied segment.
 */
export type FullTextSearchSnapshot = Readonly<{
  generation: string;
  documents: number;
  totalTokens: number;
  documentFrequencies(terms: readonly string[]): Promise<readonly number[]>;
  documentGenerations(ids: readonly string[]): Promise<readonly (string | null)[]>;
}>;

export type FullTextCompositeSearchOptions<T> = FullTextSearchOptions<T> & {
  snapshot: FullTextSearchSnapshot;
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
    options: FullTextReaderOptions = {}
  ) {
    const { pageCacheBytes = 8 * 1024 * 1024 } = options;
    const generation = manifest.generation;
    this.generation = generation;
    this.cache = new PageCache(pageCacheBytes);
    this.totalCacheBytes = pageCacheBytes;
    this.storeAdapter = {
      sizes: streamSizes(manifest.layout),
      // Consumers already await each range. Preserve the store's promise
      // and bind the generation without a second asynchronous conversion.
      read(stream, offset, length) {
        return store.read(generation, stream, offset, length);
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
   * Prepare immutable document lengths inside the total cache budget. Retain a
   * smaller packed representation or prepare a uint16 plane from pinned storage.
   * When neither fits, return a paged reader without reading storage.
   */
  static async open(
    manifest: FullTextManifest, store: FullTextByteStore,
    { pageCacheBytes = 8 * 1024 * 1024, signal }: FullTextOpenOptions = {}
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
   * Merge live indexed versions without fetching source fields. Existing readers
   * share one analyzer; the caller supplies ownership from one pinned snapshot.
   * Only the returned immutable generation is written to the output sink.
   */
  static async compact<T = never>(
    readers: readonly [FullTextReader, ...FullTextReader[]],
    options: CompactFullTextOptions<T>, sink: FullTextByteSink,
  ): Promise<FullTextCompactionResult> {
    return readPages(readers.map(reader => reader.cache), () =>
      compactFullTextSegments(readers.map(({ generation, reader }) =>
        ({ generation, reader, stats: createReadStats() })), options, sink));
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

  /** Exact generation-local DF for analyzed terms, in request order. */
  documentFrequencies(terms: readonly string[]): Promise<{
    frequencies: number[]; stats: FullTextSearchStats;
  }> {
    return readPages([this.cache], () => this.reader.documentFrequencies(terms));
  }

  /**
   * Search immutable segments under one live corpus and version snapshot.
   * Scores use common N, DF and average length. Each traversal keeps any
   * eligible hit that could improve the current global top-k, including ties.
   */
  static async searchComposite<T>(
    readers: readonly [FullTextReader, ...FullTextReader[]],
    options: FullTextCompositeSearchOptions<T>
  ): Promise<FullTextSearchResult<T>> {
    const { snapshot, signal, limit = 10 } = options;
    const check = () => { if (signal?.aborted) throw signal.reason; };
    check();
    const tokens = readers[0].reader.analyze(options.text), terms = [...new Set(tokens)];
    const values = await snapshot.documentFrequencies(terms);
    check();
    const frequencies = new Map<string, number>();
    for (let i = 0; i < terms.length; i++) frequencies.set(terms[i]!, values[i]!);
    const corpus = { documents: snapshot.documents, totalTokens: snapshot.totalTokens, tokens, frequencies, floor: -Infinity };
    type Ranked = { id: string; score: number; object: T };
    let ranked: Ranked[] = [];
    const stats = {} as FullTextSearchStats;
    let versionCalls = 0, versionCandidates = 0, sourceCalls = 0, sourceCandidates = 0, sourcePeakBatch = 0;
    for (const reader of readers) {
      check();
      const result = await readPages([reader.cache], () => reader.reader.search({
        ...options, corpus, retainObjects: true,
        fetchSources: async ids => {
          check();
          versionCalls++; versionCandidates += ids.length;
          const current = await snapshot.documentGenerations(ids);
          check();
          const selected: string[] = [];
          for (let i = 0; i < ids.length; i++)
            if (current[i] === reader.generation) selected.push(ids[i]!);
          if (!selected.length) return [];
          sourceCalls++; sourceCandidates += selected.length;
          sourcePeakBatch = Math.max(sourcePeakBatch, selected.length);
          return options.fetchSources(selected);
        },
      }));
      // Both inputs are ordered by the same live score and ID. Keep only
      // the eligible winners, releasing earlier source objects as we go.
      if (result.results.length) {
        const merged: Ranked[] = [];
        let i = 0, j = 0;
        while (merged.length < limit && (i < ranked.length || j < result.results.length)) {
          const a = ranked[i], b = result.results[j];
          if (!b || a && (a.score > b.score || a.score === b.score && a.id <= b.id)) {
            merged.push(a!); i++;
          } else { merged.push(b); j++; }
        }
        ranked = merged;
        // Later segments may still win on equal scores by ID.
        if (ranked.length === limit) corpus.floor = ranked[limit - 1]!.score;
      }
      addStats(stats, result.stats);
    }
    check();
    const results: FullTextHit<T>[] = [];
    for (let i = 0; i < Math.min(limit, ranked.length); i++)
      results.push({ object: ranked[i]!.object, score: ranked[i]!.score });
    // Logical version rejection is internal; source counters describe the
    // actual caller callback after obsolete generations have been removed.
    stats.sourceCalls = sourceCalls; stats.sourceCandidates = sourceCandidates;
    stats.sourcePeakBatch = sourcePeakBatch;
    stats.versionCalls = versionCalls; stats.versionCandidates = versionCandidates;
    stats.statisticsReads = 1; stats.segments = readers.length;
    return { generation: snapshot.generation, results, complete: true, stats };
  }

  async search<T>(options: FullTextSearchOptions<T>): Promise<FullTextSearchResult<T>> {
    const result = await readPages([this.cache], () => this.reader.search({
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
    }));
    // The completed search owns this array exclusively. Replace each
    // internal rank with a fresh public hit, preserving caller identity.
    const results: FullTextHit<T>[] = result.results;
    let index = 0;
    for (const hit of result.results) results[index++] = { object: hit.object, score: hit.score };
    return { generation: this.generation, results, complete: result.complete, stats: result.stats };
  }
}

export { buildFullTextIndex, type BuildFullTextOptions, type FullTextByteSink } from './fulltextBuilder';

export {
  FullTextIndex, type FullTextIndexReference, type FullTextIndexManifest, type FullTextIndexSegment,
  type FullTextIndexRun, type FullTextIndexBase, type FullTextIndexExtent, type FullTextIndexSlice, type FullTextIndexSliceEntry,
  type FullTextIndexStep, type FullTextIndexStream,
  type FullTextIndexStore, type FullTextIndexChange, type CreateFullTextIndexOptions, type UpdateFullTextIndexOptions, type CompactFullTextIndexOptions,
  type FullTextIndexWriteStats, type FullTextIndexWriteResult, type FullTextIndexCompaction,
} from './fulltextIndex';

export type { CompactFullTextOptions, FullTextCompactionStats, FullTextCompactionResult } from './fulltextBuilder';
