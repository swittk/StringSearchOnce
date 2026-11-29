import { PostingReader, createPostingKindRanks, findBestPostingRank,
  type PostingReaderOptions, type PostingSearchOptions, type PostingRankBoundary, type PostingStage } from './PostingReader';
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

// The immutable sidecar cache fill belongs to the reader. Aborting one waiter
// must not cancel another request's shared load.
function abortable<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    pending.then((value) => { signal.removeEventListener('abort', abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', abort); reject(error); });
    // The store may have aborted synchronously while starting this shared load.
    // Observe its settlement before rejecting an already-aborted waiter.
    if (signal.aborted) { signal.removeEventListener('abort', abort); abort(); }
  });
}

/** Optional fuzzy retrieval with independent native caches and current-source admission. */
export class FuzzyReader {
  private readonly posting: PostingReader;
  private readonly kinds: ReadonlyMap<string, number>;
  private loaded?: Promise<FuzzyTrie>;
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
    if (manifest.bytes > (options.maxIndexBytes ?? 256 * 1024 * 1024)) throw new Error('FUZZY_INDEX_LIMIT');
    this.posting = new PostingReader(postingManifest, {
      readPages: async (generation, kind, pages) => {
        try { return await postingStore.readPages(generation, kind, pages); }
        catch (error) { throw new CallbackFailure(error); }
      },
    }, options.posting);
    this.store = {
      readPages: async (generation, pages) => {
        try { return await store.readPages(generation, pages); }
        catch (error) { throw new CallbackFailure(error); }
      },
    };
    this.kinds = createPostingKindRanks(manifest.kinds);
  }
  /** Warm the optional resident index; ordinary-only searches do not call it. */
  async open(): Promise<void> {
    try { await this.trie(); } catch (error) { throw error instanceof CallbackFailure ? error.error : error; }
  }
  private trie(): Promise<FuzzyTrie> {
    return this.loaded ??= loadFuzzyTrie(this.manifest, this.store).catch((error: unknown) => {
      this.loaded = undefined; throw error;
    });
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
      q.text, q.scope, q.radius, q.transpose, q.caseSensitive, q.lastWordPrefix, activation, page.scopeKey]) : '';
    let phase = 0, ordinaryAfter: PostingRankBoundary | undefined, fuzzyAfter: Boundary | undefined;
    if (page?.cursor) {
      const saved = readPostingCursor(page.cursor, page.signingKey, digest, 2); phase = saved[0];
      if (typeof saved[1] !== 'string') throw new Error('POSTING_CURSOR_INVALID');
      const boundary = JSON.parse(saved[1]) as unknown[];
      if (phase === 0) ordinaryAfter = { stage: boundary[0] as PostingStage, kind: boundary[1] as string, id: boundary[2] as string };
      else if (boundary.length) fuzzyAfter = boundary as unknown as Boundary;
    }
    if (!q.text) return finish();
    const ordinaryPossible = q.words.length <= 1 || q.words.some((word) => !ordinaryCharacter.test(word));
    const ordinaryIds = new Set<string>();
    if (phase === 0 && (ordinaryPossible || activation === 'off')) {
      const demand = page ? Math.min(limit + 1, maxSources) : limit;
      try {
        const ordinary = await this.posting.searchAfterRank({
          text: options.text, getId, getNames, fetchSources, filterCandidates,
          caseSensitive: options.caseSensitive, batchSize, limit: demand,
          maxSourceCandidates: maxSources, maxCursorSteps: maxCursors,
        }, ordinaryAfter);
        work.check(); result.cursorSteps += ordinary.cursorSteps;
        for (const hit of ordinary.results.slice(0, limit)) {
          result.results.push(hit); ordinaryIds.add(getId(hit.object));
        }
        if (ordinary.results.length > limit) {
          if (page) {
            const last = result.results[limit - 1]!;
            result.nextCursor = writePostingCursor(page.signingKey, digest, 0,
              JSON.stringify([last.stage, last.kind, getId(last.object)]));
          }
          return finish();
        }
        if (!page && (activation === 'off' || activation === 'underfilled' && result.results.length === limit)) return finish();
        if (page && ordinary.results.length === demand && demand <= limit) {
          incomplete('sourceCandidates'); return finish();
        }
      } catch (error) {
        if (!(error instanceof Error) || options.signal?.aborted && error === options.signal.reason) throw error;
        if (error.message === 'POSTING_SOURCE_CANDIDATE_LIMIT') incomplete('sourceCandidates');
        else if (error.message === 'POSTING_CURSOR_LIMIT') { result.cursorSteps = maxCursors; incomplete('cursorSteps'); }
        else if (error.message === 'POSTING_MATCHED_TERM_LIMIT') incomplete('ordinaryTerms');
        else throw error;
        return finish();
      }
    }
    // Native substring coverage contains every zero-edit fuzzy match except its
    // single-character prefix-only mode and unsupported all-single-word input.
    if (activation === 'off' || q.radius === 0 && ordinaryPossible && !ordinaryCharacter.test(q.text)) return finish();
    const ranked: Ranked<T>[] = [];
    let iterator: ReturnType<PostingReader['termIdBatches']> | undefined;
    const ordinaryCursorSteps = result.cursorSteps;
    try {
      let plan = gramPlan(q);
      if (plan) {
        for (const group of plan.groups) {
          if (work.termKeys + group.length > work.maxTermKeys) throw new FuzzyLimit('termKeys');
          work.termKeys += group.length;
        }
      } else {
        work.check(); const trie = await abortable(this.trie(), options.signal); work.check();
        const groups: string[][] = [];
        if (q.scope === 'multiword') {
          for (let i = 0; i < q.words.length; i++) {
            const word = q.words[i]!;
            groups.push(await fuzzyKeys(trie, this.manifest, { ...q, text: word, points: Array.from(word),
              scope: q.lastWordPrefix && i === q.words.length - 1 ? 'prefix' : 'whole' }, work, true));
          }
        } else groups.push(await fuzzyKeys(trie, this.manifest, q, work));
        plan = { groups, minimum: groups.length };
      }
      iterator = this.posting.termIdBatches(plan.groups, { batchSize, minimumGroups: plan.minimum,
        maxCursorSteps: Math.max(0, maxCursors - ordinaryCursorSteps), signal: options.signal,
        onProgress: (steps) => { result.cursorSteps = ordinaryCursorSteps + steps; } });
      for (;;) {
        work.check();
        const item = await iterator.next();
        if (item.done) {
          result.cursorSteps = ordinaryCursorSteps + item.value.cursorSteps;
          if (!item.value.complete) incomplete('cursorSteps');
          break;
        }
        const ids: string[] = [];
        for (const id of item.value) if (!ordinaryIds.has(id)) ids.push(id);
        if (!ids.length) continue;
        const available = maxSources - result.sourceCandidates;
        if (available <= 0) throw new FuzzyLimit('sourceCandidates');
        const request = ids.length > available ? ids.slice(0, available) : ids;
        let rows = await fetchSources(request);
        if (filterCandidates) rows = await filterCandidates(rows);
        for (const row of rows) {
          work.check();
          const names = getNames(row);
          if (ordinaryPossible && findBestPostingRank(names, {
            phrase: q.text, words: q.words, caseSensitive: q.caseSensitive,
            prefixOnly: ordinaryCharacter.test(q.text), kindRanks: this.kinds,
          }) !== Infinity) continue;
          const score = await scoreFuzzy(names, q, this.kinds, work);
          if (!score) continue;
          const id = getId(row);
          if (fuzzyAfter && compareScore(score, id, fuzzyAfter, fuzzyAfter[3]) <= 0) continue;
          ranked.push({ id, score, hit: { object: row, stage: 'fuzzy', kind: this.manifest.kinds[score[2]]!,
            distance: score[0], scope: q.scope } });
        }
        await work.yield();
        if (ids.length > available) throw new FuzzyLimit('sourceCandidates');
      }
    } catch (error) {
      if (!(error instanceof FuzzyLimit)) throw error;
      incomplete(error.reason);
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
