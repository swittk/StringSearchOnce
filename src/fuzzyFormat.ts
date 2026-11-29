import { addAbortListener } from 'node:events';
import { ByteCache } from './searchCache';
import { optionalSearchCache } from './optionalSearchCache';
import { endianness } from 'node:os';
import {
  foldPostingText, packPostingPage, unpackPostingPage,
  type PostingDocument, type PostingManifest,
} from './postingFormat';

export const FUZZY_INDEX_FORMAT = 1;
const blockBytes = 65536;

/** Two terminal profiles share code-point edges; roots are words, then ordered kinds. */
export type FuzzyManifest = {
  format: typeof FUZZY_INDEX_FORMAT;
  generation: string;
  postingFormat: number;
  documents: number;
  kinds: readonly string[];
  nodes: number;
  maskWords: number;
  bytes: number;
  pages: number;
};
export type BuiltFuzzyIndex = { manifest: FuzzyManifest; pages: readonly Uint8Array[] };
export interface FuzzyPageStore {
  readPages(generation: string, pages: readonly number[]): Promise<ReadonlyMap<number, Uint8Array>>;
}
type Entry = { points: readonly string[]; roots: Set<number> };

export function fuzzyText(text: string, caseSensitive: boolean): string {
  return caseSensitive ? text.normalize('NFC').trim() : foldPostingText(text);
}

/** Build from the same rows as the native generation; publish both atomically. */
export function buildFuzzyIndex(input: readonly PostingDocument[], posting: PostingManifest): BuiltFuzzyIndex {
  const kindRanks = new Map(posting.kinds.map((kind, index) => [kind, index + 1]));
  const rootCount = posting.kinds.length + 1, byText = new Map<string, Entry>();
  const add = (text: string, root: number) => {
    if (!text) return;
    let entry = byText.get(text);
    if (!entry) { entry = { points: Array.from(text), roots: new Set() }; byText.set(text, entry); }
    entry.roots.add(root);
  };
  for (const row of input) for (const name of row.names) {
    const kind = kindRanks.get(name.kind)!;
    for (let profile = 0; profile < 2; profile++) {
      const text = fuzzyText(name.text, profile === 1), bank = profile * rootCount;
      add(text, bank + kind);
      for (const token of text.split(/\s+/u)) add(token, bank);
    }
  }
  const entries = [...byText.values()];
  entries.sort((a, b) => {
    const length = Math.min(a.points.length, b.points.length);
    for (let i = 0; i < length; i++) {
      const order = a.points[i]!.codePointAt(0)! - b.points[i]!.codePointAt(0)!;
      if (order) return order;
    }
    return a.points.length - b.points.length;
  });
  const common = (a: readonly string[], b: readonly string[]) => {
    let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n;
  };
  let nodes = 1, previous: readonly string[] = [];
  for (const entry of entries) { nodes += entry.points.length - common(previous, entry.points); previous = entry.points; }
  const maskWords = Math.ceil(rootCount * 2 / 32);
  const bytes = new Uint8Array((nodes + 1 + 2 * (nodes - 1) + nodes * maskWords) * 4);
  const littleEndian = endianness() === 'LE';
  let layoutAt = 0;
  const layoutArray = (length: number) => {
    const result = littleEndian ? new Uint32Array(bytes.buffer, layoutAt, length) : new Uint32Array(length);
    layoutAt += length * 4; return result;
  };
  const offsets = layoutArray(nodes + 1), points = layoutArray(nodes - 1);
  const targets = layoutArray(nodes - 1), masks = layoutArray(nodes * maskWords);
  const parents = new Uint32Array(nodes - 1), edgePoints = new Uint32Array(nodes - 1);
  const path = [0]; let next = 1; previous = [];
  for (const entry of entries) {
    const prefix = common(previous, entry.points); path.length = prefix + 1;
    for (let i = prefix; i < entry.points.length; i++) {
      const parent = path[path.length - 1]!, child = next++;
      parents[child - 1] = parent; edgePoints[child - 1] = entry.points[i]!.codePointAt(0)!;
      offsets[parent + 1]!++; path.push(child);
    }
    const terminal = path[path.length - 1]!;
    for (const root of entry.roots) masks[terminal * maskWords + (root >>> 5)]! |= 1 << (root & 31);
    previous = entry.points;
  }
  for (let i = 1; i <= nodes; i++) offsets[i]! += offsets[i - 1]!;
  const cursor = offsets.slice(0, nodes);
  for (let child = 1; child < nodes; child++) {
    const edge = cursor[parents[child - 1]!]!++;
    points[edge] = edgePoints[child - 1]!; targets[edge] = child;
  }
  if (!littleEndian) {
    const view = new DataView(bytes.buffer); let at = 0;
    for (const array of [offsets, points, targets, masks])
      for (const value of array) { view.setUint32(at, value, true); at += 4; }
  }
  const pages: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += blockBytes) pages.push(packPostingPage(bytes.subarray(at, at + blockBytes)));
  return { manifest: { format: FUZZY_INDEX_FORMAT, generation: posting.generation,
    postingFormat: posting.format, documents: posting.documents, kinds: posting.kinds,
    nodes, maskWords, bytes: bytes.length, pages: pages.length }, pages };
}

type PageWaiter = {
  subscription: Disposable;
  resolve: (page: DataView) => void; reject: (error: unknown) => void;
};
type PageLoad = { promise: Promise<DataView>; waiters?: Set<PageWaiter> };

/** The packed format is unchanged; only visited 64 KiB pages become resident. */
export class FuzzyTrie {
  private readonly cache = new ByteCache<DataView>(optionalSearchCache.limit, optionalSearchCache);
  private readonly pending = new Map<number, PageLoad>();
  readonly counters = { storeReads: 0, pagesRead: 0, pageDecodes: 0 };
  constructor(private manifest: FuzzyManifest, private store: FuzzyPageStore) {}
  cacheBytes(): number { return this.cache.bytes; }
  clearCache(): void { this.cache.clear(); }
  /** All words are little-endian uint32 values, including on big-endian hosts. */
  word(index: number, signal?: AbortSignal): number | Promise<number> {
    signal?.throwIfAborted();
    const byte = index * 4, number = Math.floor(byte / blockBytes), offset = byte % blockBytes;
    const cached = this.cache.get(number);
    if (cached) return cached.getUint32(offset, true);
    const load = this.loadPage(number);
    if (!signal || !load.waiters) return load.promise.then(page => page.getUint32(offset, true));
    const waiters = load.waiters;
    return new Promise<DataView>((resolve, reject) => {
      const waiter: PageWaiter = { resolve, reject, subscription: addAbortListener(signal, () => {
        waiters.delete(waiter);
        waiter.subscription[Symbol.dispose]();
        reject(signal.reason);
      }) };
      waiters.add(waiter);
    }).then(page => page.getUint32(offset, true));
  }
  private loadPage(number: number): PageLoad {
    const pending = this.pending.get(number);
    if (pending) return pending;
    // Publish ownership before invoking an adapter which may synchronously reenter.
    const load: PageLoad = {
      promise: Promise.resolve().then(async () => {
        this.counters.storeReads++;
        const pages = await this.store.readPages(this.manifest.generation, [number]);
        this.counters.pagesRead += pages.size;
        const bytes = unpackPostingPage(pages.get(number)!, blockBytes);
        this.counters.pageDecodes++;
        const page = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        this.cache.put(number, page, bytes.buffer.byteLength);
        return page;
      }),
      waiters: new Set(),
    };
    this.pending.set(number, load);
    void load.promise.then(page => this.settle(number, load, page),
      error => this.settle(number, load, undefined, error));
    return load;
  }
  private settle(number: number, load: PageLoad, page?: DataView, error?: unknown): void {
    this.pending.delete(number);
    const waiters = load.waiters!;
    load.waiters = undefined;
    for (const waiter of waiters) {
      waiter.subscription[Symbol.dispose]();
      if (page) waiter.resolve(page);
      else waiter.reject(error);
    }
    waiters.clear();
  }
}

/** Warm only the root page; remaining trie pages are fetched on demand. */
export async function loadFuzzyTrie(manifest: FuzzyManifest, store: FuzzyPageStore): Promise<FuzzyTrie> {
  const trie = new FuzzyTrie(manifest, store);
  await trie.word(0);
  return trie;
}
