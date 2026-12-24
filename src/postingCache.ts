// A failed shared read must not release a request while its other callbacks run.
export function completeReads<T>(reads: readonly Promise<T>[]): Promise<T[]> {
  if (reads.length === 1) return reads[0]!.then((value) => [value]);
  return Promise.all(reads).catch(async (error: unknown) => {
    await Promise.allSettled(reads);
    throw error;
  });
}

/** Each value belongs to one typed cache and one shared recency budget. */
interface CacheLink {
  key: string | number;
  bytes: number;
  owner: { evict(key: string | number, bytes: number): void };
  older: CacheLink | undefined;
  newer: CacheLink | undefined;
  block?: CacheBlock;
}
interface CacheEntry<T> extends CacheLink {
  value: T;
}

/** What a `ByteCache` spends its bytes from. */
interface CacheSpace {
  readonly limit: number;
  touch(entry: CacheLink): void;
  remove(entry: CacheLink): void;
  add(entry: CacheLink): void;
}

/** One byte limit and recency order, optionally shared by several cache kinds. */
export class CacheBudget implements CacheSpace {
  private oldest: CacheLink | undefined;
  private newest: CacheLink | undefined;
  bytes = 0;
  constructor(public limit: number) {}
  private unlink(entry: CacheLink): void {
    if (entry.older) entry.older.newer = entry.newer;
    else this.oldest = entry.newer;
    if (entry.newer) entry.newer.older = entry.older;
    else this.newest = entry.older;
  }
  private append(entry: CacheLink): void {
    entry.older = this.newest;
    entry.newer = undefined;
    if (this.newest) this.newest.newer = entry;
    else this.oldest = entry;
    this.newest = entry;
  }
  resize(limit: number): void {
    this.limit = limit;
    while (this.bytes > limit) this.remove(this.oldest!);
  }
  touch(entry: CacheLink): void {
    if (entry !== this.newest) {
      this.unlink(entry);
      this.append(entry);
    }
  }
  remove(entry: CacheLink): void {
    this.unlink(entry);
    this.bytes -= entry.bytes;
    entry.owner.evict(entry.key, entry.bytes);
  }
  add(entry: CacheLink): void {
    while (this.bytes + entry.bytes > this.limit) this.remove(this.oldest!);
    this.append(entry);
    this.bytes += entry.bytes;
  }
}

/** Byte-bounded generation data; cache hits update links without reinserting Map keys. */
export class ByteCache<T> {
  private entries = new Map<string | number, CacheEntry<T>>();
  bytes = 0;
  constructor(readonly limit: number, private budget: CacheSpace = new CacheBudget(limit)) {}
  has(key: string | number): boolean {
    return this.entries.has(key);
  }
  get(key: string | number): T | undefined {
    const found = this.entries.get(key);
    if (!found) return undefined;
    this.budget.touch(found);
    return found.value;
  }
  evict(key: string | number, bytes: number): void {
    this.entries.delete(key);
    this.bytes -= bytes;
  }
  clear(): void {
    for (const entry of this.entries.values()) this.budget.remove(entry);
  }
  put(key: string | number, value: T, bytes: number): void {
    if (bytes > this.limit || bytes > this.budget.limit) return;
    const previous = this.entries.get(key);
    if (previous) this.budget.remove(previous);
    const entry: CacheEntry<T> = { key, value, bytes, owner: this, older: undefined, newer: undefined };
    this.entries.set(key, entry);
    this.bytes += bytes;
    this.budget.add(entry);
  }
}

type CacheBlock = {
  memory: ArrayBuffer; entries: Set<CacheLink>; reusable: boolean;
  /** When it was last read, or evicted. */
  used: number;
};
/** Evicted blocks wait for the next values. They can exceed the limit by this many while searches still read them. */
const extraBlocks = 8;

/**
 * Cached values in blocks of memory that are used again. Separate buffers would
 * leave their memory to the garbage collector, which frees it long after eviction.
 *
 * The least recently used block is evicted as a whole. A search can still read
 * values from it, so its memory waits until every search that was running ends.
 */
export class CacheBlocks implements CacheSpace {
  private readonly blocks = new Set<CacheBlock>();
  private filling: CacheBlock | undefined;
  private filled = 0;
  private retired: CacheBlock[] = [];
  /** Start times of running searches, in order. */
  private readonly running = new Set<number>();
  private time = 0;
  bytes = 0;
  private readonly blockBytes: number;
  constructor(readonly limit: number) {
    this.blockBytes = Math.min(131072, Math.floor(limit / 64) * 8);
  }

  /** Room for one value, which must be cached before the next call. Its old contents remain. */
  take(bytes: number): Uint8Array {
    let block = this.filling;
    if (!block || this.filled + bytes > block.memory.byteLength) block = this.nextBlock(bytes);
    const start = this.filled;
    this.filled = start + Math.ceil(bytes / 8) * 8;
    return new Uint8Array(block.memory, start, bytes);
  }
  private nextBlock(bytes: number): CacheBlock {
    const size = Math.max(bytes, this.blockBytes);
    while (this.blocks.size && this.bytes + size > this.limit) {
      let oldest: CacheBlock | undefined;
      for (const block of this.blocks) if (!oldest || block.used < oldest.used) oldest = block;
      this.retire(oldest!);
    }
    const oldest = this.retired[0], [firstRunning = Infinity] = this.running;
    const memory = size === this.blockBytes && oldest && oldest.used < firstRunning
      ? this.retired.shift()!.memory : new ArrayBuffer(size);
    this.filling = { memory, entries: new Set(), reusable: size === this.blockBytes, used: ++this.time };
    this.filled = 0;
    this.blocks.add(this.filling);
    this.bytes += size;
    return this.filling;
  }
  private retire(block: CacheBlock): void {
    for (const entry of block.entries) entry.owner.evict(entry.key, entry.bytes);
    this.blocks.delete(block);
    this.bytes -= block.memory.byteLength;
    if (block === this.filling) this.filling = undefined;
    const kept = this.bytes + (this.retired.length + 1) * this.blockBytes;
    if (!block.reusable || kept > this.limit + extraBlocks * this.blockBytes) return;
    block.entries.clear();
    block.used = ++this.time;
    this.retired.push(block);
  }

  add(entry: CacheLink): void {
    entry.block = this.filling!;
    entry.block.entries.add(entry);
  }
  touch(entry: CacheLink): void { entry.block!.used = ++this.time; }
  remove(entry: CacheLink): void {
    const block = entry.block!;
    entry.owner.evict(entry.key, entry.bytes);
    block.entries.delete(entry);
    if (!block.entries.size && block !== this.filling) this.retire(block);
  }

  /** Call before a search reads values, and `end` with the result once it does not anymore. */
  begin(): number {
    this.running.add(++this.time);
    return this.time;
  }
  /** Parts of a failed search could still be running, so what it could read is not used again. */
  end(search: number, completed: boolean): void {
    this.running.delete(search);
    if (!completed) {
      for (const block of this.blocks) block.reusable = false;
      this.retired = [];
    }
  }
}

/** The caches of all segments of an index. */
export class PostingIndexCache {
  /** Decoded values and the pages that are searched directly. */
  readonly values: CacheBlocks;
  /** Pages whose lists and IDs are also cached by themselves. Neighboring queries still read them again. */
  readonly sources: CacheBlocks;
  readonly ids: CacheBudget;
  constructor(readonly limit: number) {
    const sources = Math.floor(limit / 4), ids = Math.floor(limit / 24);
    this.values = new CacheBlocks(limit - sources - ids);
    this.sources = new CacheBlocks(sources);
    this.ids = new CacheBudget(ids);
  }
  get bytes(): number { return this.values.bytes + this.sources.bytes + this.ids.bytes; }
  /** Call before a search reads values, and the result once it does not anymore. */
  begin(): (completed: boolean) => void {
    const values = this.values.begin(), sources = this.sources.begin();
    return (completed) => {
      this.values.end(values, completed);
      this.sources.end(sources, completed);
    };
  }
}
