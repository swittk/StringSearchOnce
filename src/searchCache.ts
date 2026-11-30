/** Each value belongs to one typed cache and one shared recency budget. */
interface CacheLink {
  key: string | number;
  bytes: number;
  owner: { evict(key: string | number, bytes: number): void };
  older: CacheLink | undefined;
  newer: CacheLink | undefined;
}
interface CacheEntry<T> extends CacheLink {
  value: T;
}

/** One byte limit and recency order, optionally shared by several cache kinds. */
export class CacheBudget {
  private oldest: CacheLink | undefined;
  private newest: CacheLink | undefined;
  bytes = 0;
  constructor(public limit: number, readonly entryOverhead = 0) {}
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

/** Byte-bounded generation data with local and shared recency orders. */
export class ByteCache<T> {
  private entries = new Map<string | number, CacheEntry<T>>();
  bytes = 0;
  constructor(readonly limit: number, private budget = new CacheBudget(limit)) {}
  has(key: string | number): boolean {
    return this.entries.has(key);
  }
  get(key: string | number): T | undefined {
    const found = this.entries.get(key);
    if (!found) return undefined;
    this.entries.delete(key);
    this.entries.set(key, found);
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
    // Optional readers charge map/link/view/key overhead as well as payloads.
    if (this.budget.entryOverhead)
      bytes += this.budget.entryOverhead + (typeof key === 'string' ? key.length * 2 : 0);
    if (bytes > this.limit || bytes > this.budget.limit) return;
    const previous = this.entries.get(key);
    if (previous) this.budget.remove(previous);
    if (this.limit < this.budget.limit) {
      while (this.bytes + bytes > this.limit)
        this.budget.remove(this.entries.values().next().value!);
    }
    const entry: CacheEntry<T> = { key, value, bytes, owner: this, older: undefined, newer: undefined };
    this.entries.set(key, entry);
    this.bytes += bytes;
    this.budget.add(entry);
  }
}

