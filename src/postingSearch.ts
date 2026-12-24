import { foldPostingText, postingGrams, type PostingName } from './postingFormat';
import { lowercasePostingText } from './postingText';

export const ordinaryPostingCharacter = /^[^\p{S}]$/u;

export function checkPostingQueryLength(text: string): void {
  if (text.length > 512) throw new Error('POSTING_QUERY_TOO_LONG');
}

/** The index supplies rank tiers; no source-object relevance sort runs during search. */
export type PostingStage = 'exact' | 'prefix' | 'word-prefix' | 'substring';
export type PostingTier = { stage: PostingStage; kind: string | 'all' };
export type PostingRankBoundary = PostingTier & { id: string };
/** Kind order is used by the frozen reader, live overlay and final merge. */
export function createPostingKindRanks(kinds: readonly string[]): Map<string, number> {
  const ranks = new Map<string, number>();
  for (const [rank, kind] of kinds.entries()) ranks.set(kind, rank);
  return ranks;
}

/** A single ordinary character only has exact and whole-name prefix tiers. */
export function createPostingTiers(kinds: readonly string[], prefixOnly = false): PostingTier[] {
  const tiers: PostingTier[] = [];
  for (const kind of kinds) tiers.push({ stage: 'exact', kind });
  for (const kind of kinds) tiers.push({ stage: 'prefix', kind });
  if (!prefixOnly) tiers.push({ stage: 'word-prefix', kind: 'all' }, { stage: 'substring', kind: 'all' });
  return tiers;
}

/** Convert a saved stage and kind into the same position used by the index cursors. */
export function postingTierRank(tier: PostingTier, kindRanks: ReadonlyMap<string, number>): number | undefined {
  if (tier.kind === 'all' && tier.stage === 'word-prefix') return kindRanks.size * 2;
  if (tier.kind === 'all' && tier.stage === 'substring') return kindRanks.size * 2 + 1;
  const rank = kindRanks.get(tier.kind);
  if (rank === undefined) return;
  if (tier.stage === 'exact') return rank;
  if (tier.stage === 'prefix') return kindRanks.size + rank;
}

/** The query's prepared text and kind order used to check actual source names. */
export type PostingRankQuery = {
  /** Whole phrase used by the exact and name-prefix tiers. */
  phrase: string;
  /** Every word must match for word-prefix and substring tiers. */
  words: readonly string[];
  /** Whether source checks keep the caller's original capitalization. */
  caseSensitive?: boolean;
  /** Skip word-prefix and substring for ordinary one-character searches. */
  prefixOnly: boolean;
  /** Positions of the caller's allowed exact and prefix name kinds. */
  kindRanks: ReadonlyMap<string, number>;
};

/** Rank one source row once so a later tier cannot repeat a result from an earlier page. */
export function findBestPostingRank(names: readonly PostingName[], query: PostingRankQuery): number {
  const { phrase, words, caseSensitive, prefixOnly, kindRanks } = query;
  const nameTexts: string[] = [];
  let bestRank = Infinity;
  for (const name of names) {
    const text = caseSensitive ? name.text.normalize('NFC').trim() : foldPostingText(name.text);
    const kindRank = kindRanks.get(name.kind);
    if (kindRank !== undefined) {
      if (text === phrase) {
        if (kindRank === 0) return 0;
        bestRank = Math.min(bestRank, kindRank);
      } else if (text.startsWith(phrase)) {
        bestRank = Math.min(bestRank, kindRanks.size + kindRank);
      }
    }
    if (!prefixOnly && bestRank === Infinity) nameTexts.push(text);
  }
  if (prefixOnly || bestRank !== Infinity) return bestRank;

  // A query word can match any of the row's names. Split each name once.
  const tokens: string[] = [];
  for (const text of nameTexts) {
    for (const token of text.split(/\s+/u)) tokens.push(token);
  }
  let everyWordStartsAToken = true;
  for (const word of words) {
    if (tokens.some((token) => token.startsWith(word))) continue;
    everyWordStartsAToken = false;
    if (!nameTexts.some((text) => text.includes(word))) return Infinity;
  }
  return kindRanks.size * 2 + (everyWordStartsAToken ? 0 : 1);
}

/** The caller fetches current source rows under its own permissions and filters. */
export type PostingSearchOptions<T> = {
  text: string;
  fetchSources: (ids: readonly string[]) => Promise<readonly T[]>;
  getId: (object: T) => string;
  getNames: (object: T) => readonly PostingName[];
  filterCandidates?: (objects: readonly T[]) => Promise<readonly T[]>;
  caseSensitive?: boolean;
  limit?: number;
  /** Source-fetch ceiling; batches adapt to remaining demand and observed acceptance. */
  batchSize?: number;
  maxSourceCandidates?: number;
  maxCursorSteps?: number;
};

export function postingQueryLimits({
  limit = 10,
  batchSize = 20,
  maxSourceCandidates = 10000,
  maxCursorSteps = 1000000,
}: Pick<PostingSearchOptions<unknown>, 'limit' | 'batchSize' | 'maxSourceCandidates' | 'maxCursorSteps'>) {
  const limits = [limit, batchSize, maxSourceCandidates, maxCursorSteps] as const;
  if (
    !limits.every((n) => Number.isSafeInteger(n) && n > 0) ||
    batchSize > 100 ||
    limit > maxSourceCandidates
  )
    throw new Error('POSTING_QUERY_LIMITS');
  return limits;
}

export type PostingHit<T> = { object: T; stage: PostingStage; kind: string };
export type PostingSearchResult<T> = {
  generation: string;
  coverage: 'substring' | 'prefix-only';
  results: PostingHit<T>[];
  sourceReads: number;
  sourceCandidates: number;
  sourceRows: number;
  cursorSteps: number;
};

/** A normalized query, ready for one or several posting generations. */
export type PreparedPostingQuery = {
  /** Lowercase whole phrase used as an exact or name-prefix key. */
  phrase: string;
  /** Lowercase query words. */
  words: readonly string[];
  /** Grams every substring match contains. */
  grams: readonly string[];
  caseSensitive: boolean;
  rankQuery: PostingRankQuery;
};
/** Candidate keys of one tier in ascending result order, without repetition. */
export interface PostingTierCursor<K> {
  /** `wanted` is how many more candidates the search is about to take. */
  next(wanted: number): K | undefined | Promise<K | undefined>;
}
/** Candidate state of one search. Keys are ordinals in a generation or IDs across an index. */
export interface PostingSearchSession<K> {
  /** Nominate every possible match of this tier, strictly after the given key. */
  openTier(tier: PostingTier, rank: number, after: K | undefined): Promise<PostingTierCursor<K>>;
  objectIds(keys: readonly K[]): readonly string[] | Promise<readonly string[]>;
  /** The search will not use the session again. Parts of a failed one could still be running. */
  close(completed: boolean): void;
}
export interface PostingSearchSource<K> {
  readonly generation: string;
  readonly kinds: readonly string[];
  open(): Promise<void>;
  openSession(
    query: PreparedPostingQuery, tick: () => void
  ): PostingSearchSession<K> | Promise<PostingSearchSession<K>>;
}
export type PostingSearchPosition<K> = { tier: number; key: K };

/** Find the ranked prefix of authorized matches, without fetching/sorting the entire candidate set. */
export async function runPostingSearch<T, K extends number | string>(
  source: PostingSearchSource<K>,
  options: PostingSearchOptions<T>,
  after?: PostingSearchPosition<K>,
  includeLookahead = false,
  limits = postingQueryLimits(options)
): Promise<{ result: PostingSearchResult<T>; positions: PostingSearchPosition<K>[] }> {
  const [limit, batchSize, maxSourceCandidates, maxCursorSteps] = limits;
  const resultLimit = includeLookahead ? limit + 1 : limit;
  const matchingPhrase = options.caseSensitive
    ? options.text.normalize('NFC').trim()
    : foldPostingText(options.text);
  const lookupPhrase = options.caseSensitive ? lowercasePostingText(matchingPhrase) : matchingPhrase;
  const words = lookupPhrase.split(/\s+/u).filter(Boolean);
  const ordinarySingleCharacter = ordinaryPostingCharacter.test(matchingPhrase);
  const result: PostingSearchResult<T> = {
    generation: source.generation,
    coverage: ordinarySingleCharacter ? 'prefix-only' : 'substring',
    results: [],
    sourceReads: 0,
    sourceCandidates: 0,
    sourceRows: 0,
    cursorSteps: 0,
  };
  const positions: PostingSearchPosition<K>[] = [];
  if (!words.length) return { result, positions };
  if (words.length > 32) throw new Error('POSTING_QUERY_TOO_LONG');
  await source.open();
  const matchingWords = options.caseSensitive ? matchingPhrase.split(/\s+/u) : words;
  let cursorLimitError: Error | undefined;
  const tick = () => {
    if (result.cursorSteps >= maxCursorSteps)
      throw (cursorLimitError ??= new Error('POSTING_CURSOR_LIMIT'));
    result.cursorSteps++;
  };
  // Retain source snapshots only for this search; rank each row when consumed.
  const sourceRows = new Map<K, { object: T; rank?: number } | null>();
  const accepted = new Set<K>();
  const gramTerms = new Set<string>();
  let shortInMatchingMode = Boolean(options.caseSensitive && words.length > 1);
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (shortInMatchingMode && !ordinaryPostingCharacter.test(matchingWords[index]!))
      shortInMatchingMode = false;
    const count = Array.from(word).length;
    if (count >= 2) {
      for (const gram of postingGrams(word, Math.min(3, count))) gramTerms.add(gram);
    } else if (/^\p{S}$/u.test(word)) gramTerms.add('g1|' + word);
  }
  if (words.length > 1 && (!gramTerms.size || shortInMatchingMode))
    throw new Error('POSTING_QUERY_TOO_SHORT');
  const tiers = createPostingTiers(source.kinds, ordinarySingleCharacter);
  const rankQuery: PostingRankQuery = {
    phrase: matchingPhrase,
    words: matchingWords,
    caseSensitive: options.caseSensitive,
    prefixOnly: ordinarySingleCharacter,
    kindRanks: createPostingKindRanks(source.kinds),
  };
  const session = await source.openSession({
    phrase: lookupPhrase, words, grams: Array.from(gramTerms), rankQuery,
    caseSensitive: Boolean(options.caseSensitive),
  }, tick);
  let completed = false;
  try {
    for (const [tierNumber, tier] of tiers.entries()) {
      if (result.results.length >= resultLimit) break;
      if (after && tierNumber < after.tier) continue;
      const cursor = await session.openTier(tier, tierNumber,
        after && tierNumber === after.tier ? after.key : undefined);
      let examinedInTier = 0, acceptedInTier = 0;
      // A monotone cursor cannot revisit a denied row in the final tier.
      const retainRejected = tierNumber + 1 < tiers.length;
      while (result.results.length < resultLimit) {
        const candidates: K[] = [];
        const missing: K[] = [];
        const remainingResults = resultLimit - result.results.length;
        const expectedCandidates = acceptedInTier
          ? Math.ceil(remainingResults * examinedInTier / acceptedInTier)
          : examinedInTier ? batchSize : remainingResults;
        const size = Math.min(
          batchSize, expectedCandidates,
          Math.max(1, maxSourceCandidates - result.sourceCandidates)
        );
        let deferredCursorLimit: Error | undefined;
        try {
          while (candidates.length < size) {
            const located = cursor.next(size - candidates.length);
            const key = located instanceof Promise ? await located : located;
            if (key === undefined) break;
            tick();
            const row = sourceRows.get(key);
            if (row === null || (row !== undefined && accepted.has(key))) continue;
            candidates.push(key);
            if (row === undefined) missing.push(key);
          }
        } catch (error) {
          if (!cursorLimitError || error !== cursorLimitError || !candidates.length) throw error;
          // A buffered prefix can satisfy demand without the speculative tail.
          deferredCursorLimit = cursorLimitError;
        }
        if (!candidates.length) break;
        if (missing.length) {
          result.sourceCandidates += missing.length;
          if (result.sourceCandidates > maxSourceCandidates)
            throw new Error('POSTING_SOURCE_CANDIDATE_LIMIT');
          const ids = await session.objectIds(missing);
          result.sourceReads++;
          const fetched = await options.fetchSources(ids);
          result.sourceRows += fetched.length;
          if (!fetched.length) {
            // Sparse eligibility often rejects a whole batch. Preserve the filter
            // callback while avoiding maps and sets for rows that do not exist.
            if (options.filterCandidates) await options.filterCandidates(fetched);
            if (retainRejected) for (const key of missing) sourceRows.set(key, null);
            if (missing.length === candidates.length) {
              examinedInTier += candidates.length;
              if (deferredCursorLimit) throw deferredCursorLimit;
              continue;
            }
          } else {
            const allowedIds = new Set(ids);
            // Check requested IDs before calling the caller's extra eligibility filter.
            const fetchedById = new Map<string, T>();
            for (const object of fetched) {
              const id = options.getId(object);
              if (!allowedIds.has(id)) throw new Error('POSTING_SOURCE_OUTSIDE_REQUEST');
              fetchedById.set(id, object);
            }
            const allowed = options.filterCandidates
              ? new Set((await options.filterCandidates(fetched)).map((object) => options.getId(object)))
              : allowedIds;
            for (let index = 0; index < missing.length; index++) {
              const id = ids[index]!, key = missing[index]!;
              const object = fetchedById.get(id);
              if ((object !== undefined || fetchedById.has(id)) && allowed.has(id)) {
                sourceRows.set(key, { object: object as T });
              } else if (retainRejected) {
                sourceRows.set(key, null);
              }
            }
          }
        }
        for (const key of candidates) {
          examinedInTier++;
          const row = sourceRows.get(key);
          if (!row) continue;
          if (row.rank === undefined)
            row.rank = findBestPostingRank(options.getNames(row.object), rankQuery);
          if (row.rank !== tierNumber) continue;
          acceptedInTier++;
          accepted.add(key);
          result.results.push({ object: row.object, stage: tier.stage, kind: tier.kind });
          positions.push({ tier: tierNumber, key });
          if (result.results.length >= resultLimit) break;
        }
        if (deferredCursorLimit && result.results.length < resultLimit) throw deferredCursorLimit;
      }
    }
    completed = true;
  } finally { session.close(completed); }
  return { result, positions };
}
