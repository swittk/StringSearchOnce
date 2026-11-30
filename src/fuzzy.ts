import { optionalSearchCache } from './optionalSearchCache';
import { addAbortListener } from 'node:events';
import { PostingReader, createPostingKindRanks, findBestPostingRank,
  type PostingReaderOptions, type PostingSearchOptions, type PostingPageResult, type PostingStage } from './PostingReader';
import { comparePostingIds, type PostingManifest, type PostingPageStore } from './postingFormat';
import { postingCursorDigest, readPostingCursor, writePostingCursor } from './postingCursor';
import { FUZZY_INDEX_FORMAT, loadFuzzyTrie, type FuzzyManifest, type FuzzyPageStore, type FuzzyTrie } from './fuzzyFormat';
import { FuzzyLimit, FuzzyWork, prepareFuzzy, fuzzyKeys, gramPlan, scoreFuzzy,
  type FuzzyPolicy, type FuzzyReason, type FuzzyScope, type FuzzyScore } from './fuzzyMatch';
export { FUZZY_INDEX_FORMAT, buildFuzzyIndex } from './fuzzyFormat';
export type { BuiltFuzzyIndex, FuzzyManifest, FuzzyPageStore } from './fuzzyFormat';
export type { FuzzyScope, FuzzyMetric, FuzzyPolicy, FuzzyReason } from './fuzzyMatch';

export type FuzzySearchOptions<T> = PostingSearchOptions<T> & FuzzyPolicy & {
  activation?: 'underfilled' | 'always' | 'off';
  maxStates?: number; maxTermKeys?: number; maxEditCells?: number; signal?: AbortSignal;
};
export type FuzzyPageOptions<T> = FuzzySearchOptions<T> & {
  scopeKey: string; signingKey: string | Uint8Array; cursor?: string;
};
export type FuzzyHit<T> = { object: T; stage: PostingStage | 'fuzzy'; kind: string;
  distance?: number; scope?: FuzzyScope };
export type FuzzyResult<T> = {
  generation: string; results: FuzzyHit<T>[]; complete: boolean; reasons: FuzzyReason[];
  sourceReads: number; sourceCandidates: number; sourceRows: number; cursorSteps: number;
  states: number; editCells: number; termKeys: number;
};
export type FuzzyPageResult<T> = FuzzyResult<T> & { nextCursor?: string };
export type FuzzyReaderOptions = { maxIndexBytes?: number; posting?: PostingReaderOptions };
type Ranked<T> = { hit: FuzzyHit<T>; score: FuzzyScore; id: string };
type Boundary = readonly [number, number, number, string];
// Distinguish caller-owned failures from this request's native work ceilings.
class CallbackFailure {
  constructor(readonly error: unknown) {}
}
const ordinaryCharacter = /^[^\p{S}]$/u;
function compareScore(a: FuzzyScore | Boundary, aId: string, b: FuzzyScore | Boundary, bId: string): number {
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]! || comparePostingIds(aId, bId);
}

/** Only the best page and one lookahead retain fetched source objects. */
function keepBest<T>(heap: Ranked<T>[], value: Ranked<T>, capacity: number): void {
  const compare = (a: Ranked<T>, b: Ranked<T>) => compareScore(a.score, a.id, b.score, b.id);
  if (heap.length < capacity) {
    let at = heap.length;
    heap.push(value);
    while (at > 0) {
      const parent = (at - 1) >>> 1;
      if (compare(heap[parent]!, value) >= 0) break;
      heap[at] = heap[parent]!;
      at = parent;
    }
    heap[at] = value;
    return;
  }
  if (compare(value, heap[0]!) >= 0) return;
  let at = 0;
  for (;;) {
    let child = at * 2 + 1;
    if (child >= heap.length) break;
    if (child + 1 < heap.length && compare(heap[child + 1]!, heap[child]!) > 0) child++;
    if (compare(value, heap[child]!) >= 0) break;
    heap[at] = heap[child]!;
    at = child;
  }
  heap[at] = value;
}

type TrieWaiter = {
  subscription: Disposable;
  resolve: (trie: FuzzyTrie) => void; reject: (error: unknown) => void;
};
type TrieLoad = { promise: Promise<FuzzyTrie>; value?: FuzzyTrie; waiters?: Set<TrieWaiter>;
  clearBeforeReady?: boolean };

// The immutable cache fill belongs to the reader. Cancelled requests detach
// without retaining their signals or cancelling another request's shared load.
function waitForTrie(load: TrieLoad, signal?: AbortSignal): Promise<FuzzyTrie> {
  const waiters = load.waiters;
  if (!signal || !waiters) return load.promise;
  return new Promise<FuzzyTrie>((resolve, reject) => {
    const waiter: TrieWaiter = { resolve, reject, subscription: addAbortListener(signal, () => {
      waiters.delete(waiter);
      waiter.subscription[Symbol.dispose]();
      reject(signal.reason);
    }) };
    waiters.add(waiter);
  });
}

/** Optional fuzzy retrieval with independent native caches and current-source admission. */
export class FuzzyReader {
  private readonly posting: PostingReader;
  private readonly kinds: ReadonlyMap<string, number>;
  private loaded?: TrieLoad;
  constructor(
    postingManifest: PostingManifest, postingStore: PostingPageStore,
    readonly manifest: FuzzyManifest, private store: FuzzyPageStore,
    options: FuzzyReaderOptions = {}
  ) {
    if (manifest.format !== FUZZY_INDEX_FORMAT || manifest.postingFormat !== postingManifest.format ||
      manifest.generation !== postingManifest.generation || manifest.documents !== postingManifest.documents ||
      manifest.kinds.length !== postingManifest.kinds.length ||
      manifest.kinds.some((kind, i) => kind !== postingManifest.kinds[i]))
      throw new Error('FUZZY_GENERATION_MISMATCH');
    if (options.maxIndexBytes !== undefined && (!Number.isSafeInteger(options.maxIndexBytes) ||
      options.maxIndexBytes < 0 || manifest.bytes > options.maxIndexBytes)) throw new Error('FUZZY_INDEX_LIMIT');
    this.posting = new PostingReader(postingManifest, {
      readPages: async (generation, kind, pages) => {
        try { return await postingStore.readPages(generation, kind, pages); }
        catch (error) { throw new CallbackFailure(error); }
      },
    }, options.posting, optionalSearchCache);
    this.store = {
      readPages: async (generation, pages) => {
        try { return await store.readPages(generation, pages); }
        catch (error) { throw new CallbackFailure(error); }
      },
    };
    this.kinds = createPostingKindRanks(manifest.kinds);
  }
  /** Shared byte accounting covers this JavaScript realm; workers have separate budgets. */
  cacheUsage() {
    return { trie: this.loaded?.value?.cacheBytes() ?? 0, posting: this.posting.cacheUsage(),
      sharedBytes: optionalSearchCache.bytes, sharedLimit: optionalSearchCache.limit };
  }
  /** Evict this reader's cache entries after active work has settled. */
  clearCache(): void {
    const load = this.loaded;
    if (load?.value) load.value.clearCache();
    else if (load) load.clearBeforeReady = true;
    this.posting.clearCache();
  }
  /** Warm the optional root page; ordinary-only searches do not call it. */
  async open(): Promise<void> {
    try { await this.trie().promise; } catch (error) { throw error instanceof CallbackFailure ? error.error : error; }
  }
  private trie(): TrieLoad {
    if (this.loaded) return this.loaded;
    // Publish the shared state before storage can synchronously call back into
    // this reader. One observer settles only the still-active waiters.
    const load: TrieLoad = {
      promise: Promise.resolve().then(() => loadFuzzyTrie(this.manifest, this.store)),
      waiters: new Set(),
    };
    this.loaded = load;
    void load.promise.then((trie) => {
      if (load.clearBeforeReady) { trie.clearCache(); load.clearBeforeReady = false; }
      load.value = trie;
      const waiters = load.waiters!;
      load.waiters = undefined;
      for (const waiter of waiters) {
        waiter.subscription[Symbol.dispose]();
        waiter.resolve(trie);
      }
      waiters.clear();
    }, (error: unknown) => {
      if (this.loaded === load) this.loaded = undefined;
      const waiters = load.waiters!;
      load.waiters = undefined;
      for (const waiter of waiters) {
        waiter.subscription[Symbol.dispose]();
        waiter.reject(error);
      }
      waiters.clear();
      // Observe failure even when every waiter has already cancelled.
    });
    return load;
  }
  async search<T>(options: FuzzySearchOptions<T>): Promise<FuzzyResult<T>> {
    try { return await this.run(options); } catch (error) { throw error instanceof CallbackFailure ? error.error : error; }
  }
  async searchPage<T>(options: FuzzyPageOptions<T>): Promise<FuzzyPageResult<T>> {
    try { return await this.run(options, options); } catch (error) { throw error instanceof CallbackFailure ? error.error : error; }
  }
  private async run<T>(options: FuzzySearchOptions<T>, page?: FuzzyPageOptions<T>): Promise<FuzzyPageResult<T>> {
    const q = prepareFuzzy(options.text, options), activation = options.activation ?? 'underfilled';
    const limit = options.limit ?? 10, batchSize = options.batchSize ?? 64;
    const maxSources = options.maxSourceCandidates ?? 10000, maxCursors = options.maxCursorSteps ?? 1000000;
    const work = new FuzzyWork(options.maxStates ?? 1000000, options.maxEditCells ?? 20000000,
      options.maxTermKeys ?? 30000, options.signal);
    if (![limit, batchSize, maxSources, maxCursors, work.maxStates, work.maxEditCells, work.maxTermKeys]
      .every((n) => Number.isSafeInteger(n) && n > 0) || batchSize > 100 || limit > maxSources ||
      page && (limit > 100 || !page.scopeKey || page.signingKey.length < 16))
      throw new Error('FUZZY_QUERY_LIMITS');
    work.check();
    const result: FuzzyPageResult<T> = { generation: this.manifest.generation, results: [],
      complete: true, reasons: [], sourceReads: 0, sourceCandidates: 0, sourceRows: 0,
      cursorSteps: 0, states: 0, editCells: 0, termKeys: 0 };
    const finish = () => {
      result.states = work.states; result.editCells = work.editCells; result.termKeys = work.termKeys;
      return result;
    };
    const incomplete = (reason: FuzzyReason) => {
      result.complete = false;
      if (!result.reasons.includes(reason)) result.reasons.push(reason);
      delete result.nextCursor;
    };
    const getId = (object: T) => {
      try { return options.getId(object); } catch (error) { throw new CallbackFailure(error); }
    };
    const getNames = (object: T) => {
      try { return options.getNames(object); } catch (error) { throw new CallbackFailure(error); }
    };
    const fetchSources = async (ids: readonly string[]) => {
      work.check(); result.sourceReads++; result.sourceCandidates += ids.length;
      let rows: readonly T[];
      try { rows = await options.fetchSources(ids); } catch (error) { throw new CallbackFailure(error); }
      work.check(); result.sourceRows += rows.length; return rows;
    };
    const filterCandidates = options.filterCandidates ? async (rows: readonly T[]) => {
      work.check(); let filtered: readonly T[];
      try { filtered = await options.filterCandidates!(rows); } catch (error) { throw new CallbackFailure(error); }
      work.check(); return filtered;
    } : undefined;
    const digest = page ? postingCursorDigest(['fuzzy-1', this.manifest.generation, this.manifest.kinds,
      this.posting.matchedTermLimit, options.text.normalize('NFC'), q.scope, q.radius, q.transpose, q.caseSensitive, q.lastWordPrefix, activation, page.scopeKey]) : '';
    let phase = 0, ordinaryCursor: string | undefined, fuzzyAfter: Boundary | undefined;
    if (page?.cursor) {
      const saved = readPostingCursor(page.cursor, page.signingKey, digest, 2); phase = saved[0];
      if (typeof saved[1] !== 'string') throw new Error('POSTING_CURSOR_INVALID');
      if (phase === 0) ordinaryCursor = saved[1];
      else {
        const boundary = JSON.parse(saved[1]) as unknown[];
        if (boundary.length) fuzzyAfter = boundary as unknown as Boundary;
      }
    }
    if (!q.text) return finish();
    const ordinaryPossible = q.words.length <= 1 || q.words.some((word) => !ordinaryCharacter.test(word));
    const ordinaryIds = new Set<string>();
    if (phase === 0 && (ordinaryPossible || activation === 'off')) {
      try {
        const request = {
          text: options.text, getId, getNames, fetchSources, filterCandidates,
          caseSensitive: options.caseSensitive, batchSize, limit,
          maxSourceCandidates: maxSources, maxCursorSteps: maxCursors,
        };
        // Native paging probes exhaustion without granting another source read,
        // and its numeric tier/ordinal cursor does not embed arbitrary kind text.
        const ordinary: PostingPageResult<T> = page
          ? await this.posting.searchPage({ ...request, scopeKey: page.scopeKey,
            signingKey: page.signingKey, cursor: ordinaryCursor })
          : await this.posting.search(request);
        work.check(); result.cursorSteps += ordinary.cursorSteps;
        for (const hit of ordinary.results) {
          result.results.push(hit); ordinaryIds.add(getId(hit.object));
        }
        work.check();
        if (page && ordinary.nextCursor) {
          result.nextCursor = writePostingCursor(page.signingKey, digest, 0, ordinary.nextCursor);
          return finish();
        }
        if (!page && (activation === 'off' || activation === 'underfilled' && result.results.length === limit)) return finish();
      } catch (error) {
        if (!(error instanceof Error) ||
          error.message !== 'POSTING_SOURCE_CANDIDATE_LIMIT' && error.message !== 'POSTING_CURSOR_LIMIT' &&
          error.message !== 'POSTING_MATCHED_TERM_LIMIT') throw error;
        work.check();
        if (error.message === 'POSTING_SOURCE_CANDIDATE_LIMIT') incomplete('sourceCandidates');
        else if (error.message === 'POSTING_CURSOR_LIMIT') { result.cursorSteps = maxCursors; incomplete('cursorSteps'); }
        else incomplete('ordinaryTerms');
        return finish();
      }
    }
    if (activation === 'off') return finish();
    const ranked: Ranked<T>[] = [];
    let iterator: ReturnType<PostingReader['termIdBatches']> | undefined;
    const ordinaryCursorSteps = result.cursorSteps;
    let nominationSteps = 0, coverageSteps = 0;
    let coveredAtRank: Awaited<ReturnType<PostingReader['rankCoverage']>> | undefined;
    const progress = (nomination: number, coverage: number) => {
      const total = ordinaryCursorSteps + nomination + coverage;
      if (total > maxCursors) throw new FuzzyLimit('cursorSteps');
      nominationSteps = nomination; coverageSteps = coverage; result.cursorSteps = total;
    };
    try {
      let plan = gramPlan(q);
      if (plan) {
        for (const group of plan.groups) {
          if (work.termKeys + group.length > work.maxTermKeys) throw new FuzzyLimit('termKeys');
          work.termKeys += group.length;
        }
      } else {
        work.check(); const trie = await waitForTrie(this.trie(), options.signal); work.check();
        const groups: string[][] = [];
        if (q.scope === 'multiword') {
          for (let i = 0; i < q.words.length; i++) {
            const word = q.words[i]!;
            const keys = await fuzzyKeys(trie, this.manifest, { ...q, text: word, points: Array.from(word),
              scope: q.lastWordPrefix && i === q.words.length - 1 ? 'prefix' : 'whole' }, work, true);
            if (!keys.length) { work.check(); return finish(); }
            groups.push(keys);
          }
        } else {
          const keys = await fuzzyKeys(trie, this.manifest, q, work);
          if (!keys.length) { work.check(); return finish(); }
          groups.push(keys);
        }
        plan = { groups, minimum: groups.length };
      }
      iterator = this.posting.termIdBatches(plan.groups, { batchSize, minimumGroups: plan.minimum,
        maxCursorSteps: Math.max(0, maxCursors - ordinaryCursorSteps), signal: options.signal,
        onProgress: (steps) => progress(steps, coverageSteps) });
      for (;;) {
        work.check();
        const item = await iterator.next();
        if (item.done) {
          progress(item.value.cursorSteps, coverageSteps);
          if (!item.value.complete) incomplete('cursorSteps');
          break;
        }
        const ids: string[] = [];
        for (const id of item.value) if (!ordinaryIds.has(id)) ids.push(id);
        if (!ids.length) continue;
        const available = maxSources - result.sourceCandidates;
        if (available <= 0) throw new FuzzyLimit('sourceCandidates');
        const request = ids.length > available ? ids.slice(0, available) : ids;
        const rows = await fetchSources(request);
        const allowed = filterCandidates ? new Set((await filterCandidates(rows)).map(getId)) : undefined;
        const sources = new Map<string, T>();
        for (const row of rows) {
          work.check();
          const id = getId(row);
          if (!allowed || allowed.has(id)) sources.set(id, row);
        }
        // Keep coverage cursors advancing in posting order regardless of source order.
        for (const id of request) {
          work.check();
          if (!sources.has(id)) continue;
          const row = sources.get(id)!;
          const names = getNames(row);
          const ordinaryRank = ordinaryPossible ? findBestPostingRank(names, {
            phrase: q.text, words: q.words, caseSensitive: q.caseSensitive,
            prefixOnly: ordinaryCharacter.test(q.text), kindRanks: this.kinds,
          }) : Infinity;
          if (ordinaryRank !== Infinity) {
            coveredAtRank ??= await this.posting.rankCoverage({ text: options.text,
              caseSensitive: options.caseSensitive, signal: options.signal, maxCursorSteps: maxCursors,
              onProgress: (steps) => progress(nominationSteps, steps) });
            if (await coveredAtRank(id, ordinaryRank)) continue;
          }
          const score = await scoreFuzzy(names, q, this.kinds, work);
          if (!score) continue;
          if (fuzzyAfter && compareScore(score, id, fuzzyAfter, fuzzyAfter[3]) <= 0) continue;
          keepBest(ranked, { id, score, hit: { object: row, stage: 'fuzzy', kind: this.manifest.kinds[score[2]]!,
            distance: score[0], scope: q.scope } }, limit - result.results.length + 1);
        }
        await work.yield();
        if (ids.length > available) throw new FuzzyLimit('sourceCandidates');
      }
    } catch (error) {
      if (options.signal?.aborted && error === options.signal.reason) throw error;
      const reason = error instanceof FuzzyLimit ? error.reason :
        error instanceof Error && error.message === 'POSTING_CURSOR_LIMIT' ? 'cursorSteps' :
        error instanceof Error && error.message === 'POSTING_MATCHED_TERM_LIMIT' ? 'ordinaryTerms' : undefined;
      if (reason === undefined) throw error;
      work.check();
      incomplete(reason);
    } finally {
      if (iterator) await iterator.return({ cursorSteps: 0, complete: false });
    }
    ranked.sort((a, b) => compareScore(a.score, a.id, b.score, b.id));
    const available = limit - result.results.length;
    for (let i = 0; i < Math.min(available, ranked.length); i++) result.results.push(ranked[i]!.hit);
    if (page && result.complete && ranked.length > available) {
      const last = available > 0 ? ranked[available - 1]! : undefined;
      result.nextCursor = writePostingCursor(page.signingKey, digest, 1,
        JSON.stringify(last ? [...last.score, last.id] : []));
    }
    return finish();
  }
}
