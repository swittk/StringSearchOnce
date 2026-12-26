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
  /** Estimated bytes besides those in the block. */
  objects?: number;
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
  /** Estimated bytes of the objects of its entries, which count to the limit as well. */
  objects: number;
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
  /** Size of the value which is cached next. */
  private taken = 0;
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
    // A value above the limit is never cached, so it must neither evict others nor stay in a block.
    if (bytes > this.limit) return new Uint8Array(bytes);
    this.taken = bytes;
    let block = this.filling;
    if (!block || this.filled + bytes > block.memory.byteLength) block = this.nextBlock(bytes);
    const start = this.filled;
    this.filled = start + Math.ceil(bytes / 8) * 8;
    return new Uint8Array(block.memory, start, bytes);
  }
  private nextBlock(bytes: number): CacheBlock {
    const size = Math.max(bytes, this.blockBytes);
    while (this.blocks.size && this.bytes + size > this.limit) this.retireOldest();
    const oldest = this.retired[0], [firstRunning = Infinity] = this.running;
    const memory = size === this.blockBytes && oldest && oldest.used < firstRunning
      ? this.retired.shift()!.memory : new ArrayBuffer(size);
    this.filling = { memory, entries: new Set(), reusable: size === this.blockBytes, used: ++this.time, objects: 0 };
    this.filled = 0;
    this.blocks.add(this.filling);
    this.bytes += size;
    return this.filling;
  }
  private retireOldest(): void {
    let oldest: CacheBlock | undefined;
    for (const block of this.blocks) if (!oldest || block.used < oldest.used) oldest = block;
    this.retire(oldest!);
  }
  private retire(block: CacheBlock): void {
    for (const entry of block.entries) entry.owner.evict(entry.key, entry.bytes);
    this.blocks.delete(block);
    this.bytes -= block.memory.byteLength + block.objects;
    block.objects = 0;
    if (block === this.filling) this.filling = undefined;
    const kept = this.bytes + (this.retired.length + 1) * this.blockBytes;
    if (!block.reusable || kept > this.limit + extraBlocks * this.blockBytes) return;
    block.entries.clear();
    block.used = ++this.time;
    this.retired.push(block);
  }

  add(entry: CacheLink): void {
    const block = entry.block = this.filling!, objects = entry.objects = entry.bytes - this.taken;
    block.entries.add(entry);
    block.objects += objects;
    this.bytes += objects;
    while (this.bytes > this.limit) this.retireOldest();
  }
  touch(entry: CacheLink): void { entry.block!.used = ++this.time; }
  remove(entry: CacheLink): void {
    const block = entry.block!;
    entry.owner.evict(entry.key, entry.bytes);
    block.entries.delete(entry);
    block.objects -= entry.objects!;
    this.bytes -= entry.objects!;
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

const single = 0xffffffff;

/** Reads the entries of dictionary pages one after another into the same buffers. */
export class PostingLexiconEntries {
  private json: Uint8Array = new Uint8Array(0);
  private at = 0;
  /** Code units of the current term. */
  codes = new Uint16Array(256);
  length = 0;
  /** The numbers of a `PostingTerm` after its term. */
  readonly numbers = new Uint32Array(5);
  count = 0;

  open(json: Uint8Array): void {
    this.json = json;
    this.at = 1;
  }
  next(): boolean {
    const { json, numbers } = this;
    let { at, codes } = this, unit = 0;
    if (json[at] !== 91) return false;
    at += 2;
    for (let code = 0; (code = json[at]!) !== 34; at++) {
      if (unit + 2 > codes.length) {
        codes = new Uint16Array(2 * codes.length);
        codes.set(this.codes);
        this.codes = codes;
      }
      if (code === 92) {
        code = json[++at]!;
        if (code === 117) {
          code = 0;
          for (const last = at + 4; at < last;) {
            const digit = json[++at]!;
            code = code * 16 + (digit < 58 ? digit - 48 : (digit | 32) - 87);
          }
        } else if (code === 98) code = 8;
        else if (code === 102) code = 12;
        else if (code === 110) code = 10;
        else if (code === 114) code = 13;
        else if (code === 116) code = 9;
      } else if (code >= 240) {
        code = ((code & 7) << 18 | (json[++at]! & 63) << 12 | (json[++at]! & 63) << 6 | json[++at]! & 63) - 0x10000;
        codes[unit++] = 0xd800 | code >>> 10;
        code = 0xdc00 | code & 0x3ff;
      } else if (code >= 224) code = (code & 15) << 12 | (json[++at]! & 63) << 6 | json[++at]! & 63;
      else if (code >= 192) code = (code & 31) << 6 | json[++at]! & 63;
      codes[unit++] = code;
    }
    this.length = unit;
    let value = 0, count = 0;
    for (at += 2; ; at++) {
      const code = json[at]!;
      if (code >= 48 && code <= 57) {
        value = value * 10 + code - 48;
        continue;
      }
      numbers[count++] = value;
      value = 0;
      if (code !== 44) break;
    }
    this.count = count;
    this.at = at + 2;
    return true;
  }
}

/**
 * One decoded dictionary page. Pages hold thousands of short entries, so their
 * characters and numbers use columns, which also stay outside the JavaScript heap.
 */
export class PostingLexiconPage {
  readonly length: number;
  /** UTF-16 code units of all terms, in bytes when every unit fits. */
  readonly terms: Uint8Array | Uint16Array;
  /** Entry `n` has the units from `starts[n]` to `starts[n + 1]`. */
  readonly starts: Uint32Array;
  /** The only ordinal of a term, or its number of postings. */
  readonly first: Uint32Array;
  /** Where the first descriptor, descriptor count, first and last ordinal of a longer list are, or `single`. */
  readonly lists: Uint32Array;
  readonly fields: Uint32Array;
  /** Retained size. */
  readonly bytes: number;

  /**
   * Read `[["term",ordinal],["term",count,...],...]` as the builder writes it.
   * Counting first gives every column its exact size in one buffer; strings or
   * growing arrays would leave much short-lived memory behind each cold page.
   */
  constructor(json: Uint8Array, memory?: CacheBlocks) {
    const end = json.byteLength;
    let length = 0, units = 0, lists = 0, wide = false;
    // Each entry starts two characters after the previous one ends.
    for (let at = 1; at < end && json[at] === 91; at += 2) {
      at += 2;
      for (let code = 0; at < end && (code = json[at]!) !== 34; at++) {
        if (code === 92) {
          if (json[++at] === 117) {
            wide ||= json[at + 1] !== 48 || json[at + 2] !== 48;
            at += 4;
          }
          units++;
        } else if (code < 128 || code >= 192) {
          units += code < 240 ? 1 : 2;
          wide ||= code >= 196;
        }
      }
      let numbers = 0;
      for (at++; at < end && json[at] !== 93; at++) if (json[at] === 44) numbers++;
      if (numbers > 1) lists++;
      length++;
    }
    const numbers = 3 * length + 1 + 4 * lists;
    const bytes = 4 * numbers + (wide ? 2 * units : units);
    const { buffer, byteOffset: at } = memory ? memory.take(bytes) : new Uint8Array(bytes);
    this.length = length;
    this.starts = new Uint32Array(buffer, at, length + 1);
    this.first = new Uint32Array(buffer, at + 4 * length + 4, length);
    this.lists = new Uint32Array(buffer, at + 8 * length + 4, length);
    this.fields = new Uint32Array(buffer, at + 12 * length + 4, 4 * lists);
    this.terms = wide ? new Uint16Array(buffer, at + 4 * numbers, units) : new Uint8Array(buffer, at + 4 * numbers, units);
    this.bytes = 640 + bytes;
    this.fill(json);
  }

  private fill(json: Uint8Array): void {
    const { length, starts, first, lists, fields, terms } = this, entries = new PostingLexiconEntries();
    entries.open(json);
    starts[0] = 0;
    for (let index = 0, unit = 0, field = 0; index < length; index++) {
      entries.next();
      for (let at = 0; at < entries.length; at++) terms[unit++] = entries.codes[at]!;
      starts[index + 1] = unit;
      first[index] = entries.numbers[0]!;
      lists[index] = entries.count === 1 ? single : field;
      for (let at = 1; at < entries.count; at++) fields[field++] = entries.numbers[at]!;
    }
  }

  term(index: number): string {
    const { terms } = this, end = this.starts[index + 1]!;
    let term = '';
    for (let at = this.starts[index]!; at < end; at++) term += String.fromCharCode(terms[at]!);
    return term;
  }
  /** The ordinal of a term with one posting, otherwise undefined. */
  ordinal(index: number): number | undefined {
    return this.lists[index] === single ? this.first[index] : undefined;
  }
  startsWith(index: number, prefix: string): boolean {
    const { terms } = this, start = this.starts[index]!;
    if (this.starts[index + 1]! - start < prefix.length) return false;
    for (let at = 0; at < prefix.length; at++) if (terms[start + at] !== prefix.charCodeAt(at)) return false;
    return true;
  }
  equals(index: number, term: string): boolean {
    return this.starts[index + 1]! - this.starts[index]! === term.length && this.startsWith(index, term);
  }
  /** The first entry that does not sort before `term`. */
  lowerBound(term: string): number {
    let low = 0, high = this.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.before(middle, term)) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  /** The end of the entries from `low` on that start with a prefix. */
  prefixEnd(low: number, prefix: string): number {
    let high = this.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.startsWith(middle, prefix)) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  private before(index: number, term: string): boolean {
    const { terms } = this, start = this.starts[index]!;
    const length = Math.min(this.starts[index + 1]! - start, term.length);
    for (let at = 0; at < length; at++) {
      const difference = terms[start + at]! - term.charCodeAt(at);
      if (difference) return difference < 0;
    }
    return length < term.length;
  }
}
