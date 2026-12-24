import { completeReads } from './postingCache';
import {
  findBestPostingRank,
  type PostingSearchSession, type PostingTier, type PostingTierCursor, type PreparedPostingQuery,
} from './postingSearch';
import { PostingRows, postingKindMarker } from './postingRows';
import type { PostingReader } from './PostingReader';

/** With several segments, finding ordinals ahead can cost many needless seeks. */
const firstBatch = 6;
const largestBatch = 128;

/** One segment's candidates for one tier, in ID order. */
interface Candidates {
  head: string | undefined;
  /** `wanted` is how many more candidates the search will take from this stream, or 0 if that is unknown. */
  advance(wanted: number): void | Promise<void>;
}

/** The first row from `number` on that can rank in a tier, or -1. */
type RowFinder = (number: number) => number;

/** Rows of one list, unless a newer list replaces them. */
class RowCandidates implements Candidates {
  head: string | undefined;
  private at: number;
  constructor(
    private readonly rows: PostingRows, private readonly newer: readonly PostingRows[],
    private readonly find: RowFinder, after: string | undefined
  ) {
    this.at = after === undefined ? 0 : rows.lowerBound(after);
    if (after !== undefined && rows.has(after)) this.at++;
  }
  advance(): void {
    this.head = undefined;
    while (this.at >= 0 && this.head === undefined) {
      const number = this.find(this.at);
      if (number < 0) {
        this.at = -1;
        return;
      }
      this.at = number + 1;
      const id = this.rows.id(number);
      if (!this.newer.some((rows) => rows.has(id))) this.head = id;
    }
  }
}

/** Posting ordinals resolved to IDs in growing batches. */
class PageCandidates implements Candidates {
  head: string | undefined;
  private ids: readonly string[] = [];
  private at = 0;
  private size = 0;
  private found = 0;
  private ended = false;
  private failure: unknown;
  constructor(
    private readonly cursor: PostingTierCursor<number>, private readonly session: PostingSearchSession<number>,
    /** Newer rows replace whatever this segment says about their IDs. */
    private readonly newer: readonly PostingRows[],
    /** Whether a kept segment nominates a row itself. */
    private readonly isPending?: (ordinal: number) => boolean
  ) {}
  advance(wanted: number): void | Promise<void> {
    while (this.at < this.ids.length) {
      const id = this.ids[this.at++]!;
      if (!this.newer.some((rows) => rows.has(id))) {
        this.head = id;
        return;
      }
    }
    if (!this.ended) {
      this.size = wanted || Math.min(largestBatch, Math.max(firstBatch, this.found >>> 1));
      return this.fill();
    }
    this.head = undefined;
  }
  /** Collect the next batch, without a promise until the cursor needs a read. */
  private fill(): void | Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    const ordinals: number[] = [];
    try {
      while (ordinals.length < this.size) {
        const located = this.cursor.next(this.size - ordinals.length);
        if (located instanceof Promise) return this.resume(located, ordinals);
        if (located === undefined) {
          this.ended = true;
          break;
        }
        ordinals.push(located);
      }
    } catch (error) {
      // Candidates found before a limit may already satisfy the search.
      if (!ordinals.length) return Promise.reject(error);
      this.failure = error;
    }
    if (ordinals.length) return this.resolve(ordinals);
    this.head = undefined;
  }
  private async resume(pending: Promise<number | undefined>, ordinals: number[]): Promise<void> {
    try {
      let located = await pending;
      while (located !== undefined) {
        ordinals.push(located);
        if (ordinals.length === this.size) break;
        const next = this.cursor.next(this.size - ordinals.length);
        located = next instanceof Promise ? await next : next;
      }
      this.ended = located === undefined;
    } catch (error) {
      if (!ordinals.length) throw error;
      this.failure = error;
    }
    if (ordinals.length) await this.resolve(ordinals);
    else this.head = undefined;
  }
  private async resolve(ordinals: number[]): Promise<void> {
    this.found += ordinals.length;
    this.at = 0;
    this.ids = await this.session.objectIds(this.isPending ? ordinals.filter((ordinal) => !this.isPending!(ordinal)) : ordinals);
    await this.advance(0);
  }
}

class MergedCandidates implements PostingTierCursor<string> {
  /** Streams whose head was already returned; they advance only when another ID is wanted. */
  private consumed: Candidates[];
  constructor(private readonly streams: readonly Candidates[]) {
    this.consumed = [...streams];
  }
  next(wanted: number): string | undefined | Promise<string | undefined> {
    let loading: Promise<void>[] | undefined;
    for (const stream of this.consumed) {
      const pending = stream.advance(this.streams.length === 1 ? wanted : 0);
      if (pending) (loading ??= []).push(pending);
    }
    return loading ? completeReads(loading).then(() => this.take()) : this.take();
  }
  private take(): string | undefined {
    let id: string | undefined;
    for (const { head } of this.streams)
      if (head !== undefined && (id === undefined || head < id)) id = head;
    this.consumed = id === undefined ? [] : this.streams.filter(({ head }) => head === id);
    return id;
  }
}

/** Common words cost a text search here, not a ranking of every row that has them. */
function foldedParts({ stage, kind }: PostingTier, kinds: readonly string[], query: PreparedPostingQuery): readonly string[] {
  if (stage === 'substring') return query.words;
  if (stage === 'word-prefix') return query.words.map((word) => ' ' + word);
  const name = postingKindMarker(kinds.indexOf(kind)) + query.phrase.replace(/\s+/gu, ' ');
  return [stage === 'exact' ? name + '\n' : name];
}

/** Folding can compose a letter with its mark, so case-sensitive queries rank the names themselves. */
function rankedRowFinder(rows: PostingRows, kinds: readonly string[], query: PreparedPostingQuery): (tier: number) => RowFinder {
  const ranks = new Float64Array(rows.length).fill(-1);
  return (tier) => (number) => {
    for (; number < rows.length; number++) {
      if (ranks[number]! < 0) ranks[number] = findBestPostingRank(rows.names(number, kinds), query.rankQuery);
      if (ranks[number]! <= tier) return number;
    }
    return -1;
  };
}

/** Search every segment, oldest first, as one ID-ordered candidate stream per tier. */
export function openPostingSegmentSession(
  segments: readonly (PostingRows | PostingReader)[], kinds: readonly string[],
  query: PreparedPostingQuery, tick: () => void
): PostingSearchSession<string> {
  const newer: PostingRows[] = [];
  const lists: { rows: PostingRows; newer: readonly PostingRows[]; ranked?: (tier: number) => RowFinder }[] = [];
  const pages: { reader: PostingReader; session: PostingSearchSession<number>; newer: readonly PostingRows[] }[] = [];
  for (let index = segments.length - 1; index >= 0; index--) {
    const segment = segments[index]!;
    if (segment instanceof PostingRows) {
      if (query.caseSensitive)
        lists.push({ rows: segment, newer: newer.slice(), ranked: rankedRowFinder(segment, kinds, query) });
      else if (segment.finder(query.words)(0) >= 0) lists.push({ rows: segment, newer: newer.slice() });
      newer.push(segment);
    } else pages.push({ reader: segment, session: segment['openSession'](query, tick), newer: newer.slice() });
  }
  return {
    openTier: async (tier, rank, after) => {
      const parts = foldedParts(tier, kinds, query);
      const streams: Candidates[] = lists.map(({ rows, newer, ranked }) =>
        new RowCandidates(rows, newer, ranked ? ranked(rank) : rows.finder(parts), after));
      const cursors = await completeReads(pages.map(({ reader, session }) => after === undefined
        ? session.openTier(tier, rank, undefined)
        : reader['rankPosition'](rank, after).then((position) => session.openTier(tier, rank, position.key))));
      for (let index = 0; index < pages.length; index++) {
        const { reader, session, newer } = pages[index]!;
        streams.push(new PageCandidates(cursors[index]!, session, newer, reader['isPending']()));
      }
      return new MergedCandidates(streams);
    },
    objectIds: (ids) => ids,
    close: (completed) => {
      for (const { session } of pages) session.close(completed);
    },
  };
}
