import { Buffer } from 'node:buffer';

// The public reader requires only an immutable byte store.
export const PAGE_BYTES = 8192;
// Keep the header span small and use whole pages through the last
// complete request. The caller clips the final extent to the file.
export function serialReadSpan(position, first) {
  return position === 0 ? first : 32 * PAGE_BYTES;
}
export const IDENTITY_ENCODING = 'json-string-v1';
export function decodeIdentity(bytes) {
  return JSON.parse(bytes.toString());
}
export const DOCUMENT_BYTES = 16;
export const BLOCK_BYTES = 48;
export const LEAF_BYTES = 48;
export const BRANCH_BYTES = 16;
export const HEADER_BYTES = 16;
let nextStore = 0;

/** Evicted slabs kept for the next pages, beyond the limit of the cache. */
const SPARE_SLABS = 4;
/** Share one cache across readers. Charges include buffer, key and entry overhead.
 * Evicted slabs are filled again, because the garbage collector would free their
 * memory much later. An operation can still read a page after its eviction, so
 * a slab waits until every operation running at that time has ended. */
export class PageCache {
  constructor(maxBytes = 4 * 1024 * 1024) {
    this.maxBytes = maxBytes; this.retained = 0; this.entries = new Map(); this.epoch = 0;
    this.reservedBytes = 0; this.reservations = undefined;
    this.oldest = this.newest = undefined;
    this.headSerial = 0;
    this.slabBytes = Math.min(256 * 1024, Math.floor(maxBytes / 4));
    // Start times of running operations, in order, and the last failure.
    this.running = new Set(); this.clock = 0; this.failed = 0; this.spare = [];
  }
  /** Every operation that reads cached pages runs between begin and end. */
  begin() { this.running.add(++this.clock); return this.clock; }
  end(start, completed) {
    this.running.delete(start);
    // Decoding can go on after a failure, so leave that memory to the collector.
    if (!completed) { this.failed = ++this.clock; this.spare.length = 0; }
  }
  retireSlab(slab) {
    this.retained -= slab.bytes.byteLength;
    if (!(slab.filled > this.failed)) return;
    slab.retired = ++this.clock; this.spare.push(slab);
    if (this.spare.length > SPARE_SLABS) this.spare.shift();
  }
  newSlab(size) {
    const [first] = this.running;
    const at = this.spare.findIndex(slab => slab.retired < first && slab.bytes.length === size);
    const bytes = at < 0 ? Buffer.allocUnsafeSlow(size) : this.spare.splice(at, 1)[0].bytes;
    this.retained += size;
    return { bytes, at: 0, refs: 0, filled: ++this.clock, retired: 0 };
  }
  get(key) {
    const item = this.entries.get(key);
    if (!item) return undefined;
    this.creditRange(item);
    if (item !== this.newest) { this.unlink(item); this.append(item); }
    return item.bytes;
  }
  // A cursor has one descriptor hint. It never owns an extra page.
  // Removal clears the entry's references, including on global clear.
  frameHit(cursor, scope, group) {
    const item = cursor.frameHint;
    if (!item?.bytes || cursor.frameCache !== this ||
        cursor.frameScope !== scope || cursor.frameGroup !== group) return;
    if (item !== this.newest) { this.unlink(item); this.append(item); }
    return item.bytes;
  }
  hintFrame(cursor, scope, group, frame) {
    const key = scope + ':compact:blocks.bin:' + group;
    const item = this.newest?.key === key ? this.newest : this.entries.get(key);
    if (!item || item.bytes !== frame) return;
    this.hasFrameHints = true;
    cursor.frameHint = item; cursor.frameCache = this;
    cursor.frameScope = scope; cursor.frameGroup = group;
  }
  // No auxiliary owner: only live linked entries can satisfy this probe.
  recentSpan(scope, start, size) {
    let item = this.newest;
    for (let n = 0; n < 4 && item; n++, item = item.older) {
      if (item.headScope !== scope || item.headNumber !== -1 - start ||
          item.bytes.length !== size) continue;
      if (n) {
        this.creditRange(item);
        this.unlink(item); this.append(item);
      }
      return item.bytes;
    }
  }
  recentHead(scope, number) {
    let item = this.newest;
    for (let n = 0; n < 4 && item; n++, item = item.older) {
      if (item.headScope !== scope || item.headNumber !== number) continue;
      if (n) { this.unlink(item); this.append(item); }
      return item.bytes;
    }
  }
  // Keep lookup stable on hits. Only links change, so a streaming workload
  // need not reinsert map keys or allocate iterators for each eviction.
  unlink(item) {
    const { older, newer } = item;
    if (older) older.newer = newer; else this.oldest = newer;
    if (newer) newer.older = older; else this.newest = older;
    item.newer = item.older = undefined;
  }
  append(item) {
    if (this.newest) this.newest.newer = item; else this.oldest = item;
    item.older = this.newest; this.newest = item;
  }
  remove(key) {
    const item = this.entries.get(key);
    if (!item) return;
    this.unlink(item); this.entries.delete(key); this.retained -= item.charge; item.slab.refs--;
    if (!item.slab.refs && item.slab !== this.active) this.retireSlab(item.slab);
    if (this.hasFrameHints) item.bytes = item.slab = undefined;
  }
  creditRange(item) {
    const owner = item.slab;
    if (owner.turns === undefined) return;
    if (owner.hitSerial === undefined) { owner.turns = 1; return; }
    // Spaced hits in the same set can earn three turns. Require a
    // new head admission for the fourth turn. A fully credited list
    // earns one more only after four intervening head admissions.
    // Alternating hits alone still earn one.
    if (!owner.turns || (owner.turns < 4 &&
        (this.headSerial > owner.hitSerial || (owner.turns < 3 && item.newer?.newer))) ||
        (owner.turns === 4 && this.headSerial - owner.hitSerial >= 4)) owner.turns++;
    owner.hitSerial = this.headSerial;
  }
  evictOldest() {
    // Each rotation consumes one turn. A fully credited ring remains bounded.
    while (this.oldest.slab.turns && this.oldest !== this.newest) {
      const item = this.oldest;
      item.slab.turns--;
      this.unlink(item); this.append(item);
    }
    this.remove(this.oldest.key);
  }
  // New and growing owners follow the same eviction order. Never evict
  // anything if the non-evictable owners rule out this much space.
  makeRoom(charge) {
    if (charge > this.maxBytes - this.reservedBytes) return false;
    while (this.retained + charge > this.maxBytes) {
      // Last-reference eviction can strand an empty append-only slab.
      // Drop its cache ownership before removing another live entry.
      if (this.active && !this.active.refs) {
        this.retireSlab(this.active); this.active = undefined;
      } else if (this.entries.size) this.evictOldest();
      else return false;
    }
    return true;
  }
  growReservation(token, charge) {
    if (!this.reservations?.has(token) || !Number.isSafeInteger(charge) ||
        charge <= token.charge) return;
    const extra = charge - token.charge;
    if (!this.makeRoom(extra)) return;
    token.charge = charge; this.reservedBytes += extra; this.retained += extra;
  }
  /** Fixed immutable owners share the existing limit with evictable pages.
   * A pending owner may retire on clear but keeps its charge until settlement. */
  reserve(scope, charge, owner, excludedPrefix) {
    if (charge > this.maxBytes - this.reservedBytes) return undefined;
    // The reservation can fit even if every evictable record must go.
    // Remove entries it supersedes before displacing unrelated ranges.
    // Unlinking clears both links. Save the successor before deleting.
    for (let item = this.oldest; item;) {
      const next = item.newer;
      if (item.key.startsWith(excludedPrefix)) this.remove(item.key);
      item = next;
    }
    if (!this.makeRoom(charge)) return undefined;
    const token = { scope, charge, owner, excludedPrefix };
    if (!this.reservations) this.reservations = new Set();
    this.reservations.add(token); this.reservedBytes += charge; this.retained += charge;
    return token;
  }
  shrinkReservation(token, charge) {
    if (!this.reservations?.has(token) || !Number.isSafeInteger(charge) ||
        charge < 1 || charge >= token.charge) return;
    const freed = token.charge - charge;
    token.charge = charge; this.reservedBytes -= freed; this.retained -= freed;
  }
  releaseReservation(token) {
    if (!this.reservations?.delete(token)) return;
    this.reservedBytes -= token.charge; this.retained -= token.charge;
    if (this.reservations.size === 0) this.reservations = undefined;
  }
  set(key, bytes, headScope, headNumber) {
    return this.setParts(key, bytes, headScope, headNumber);
  }
  // An optional, validated prefix and body share the same append-only
  // admission. Declining returns the original body without publishing it.
  setParts(key, bytes, headScope, headNumber, prefix) {
    const length = bytes.byteLength + (prefix?.byteLength ?? 0);
    this.remove(key);
    if (this.reservations) for (const token of this.reservations)
      if (key.startsWith(token.excludedPrefix)) return bytes;
    const charge = key.length * 2 + (headScope === undefined ? 184 : 208), available = this.maxBytes - this.reservedBytes;
    if (length + charge > available) return bytes;
    if (!this.active || this.active.at + length > this.active.bytes.length ||
        this.active.bytes.byteLength + charge > available) {
      if (this.active && !this.active.refs) this.retireSlab(this.active);
      this.active = undefined;
      // Reservations can shrink the page budget after cache construction.
      // Reserving the entire remaining budget as payload slabs leaves
      // no room for their entries. Round constrained slabs to whole pages
      // with an estimated entry allowance. Admission still charges each
      // actual key and the entire immutable backing, including unused tails.
      // Limit eviction granularity when the resident owners occupy most of
      // the cache. A page larger than the target still gets its exact extent.
      const pages = Math.floor(available / (8 * (PAGE_BYTES + 256)));
      // Above one MiB retain at least 15 pages per slab. Grow by
      // one page at a time until the configured ceiling is reached.
      const growth = available < 128 * PAGE_BYTES ? pages :
        Math.max(15, Math.floor(available / (12 * (PAGE_BYTES + 256))));
      const slabBytes = !this.reservedBytes ? this.slabBytes :
        growth ? Math.min(this.slabBytes, growth * PAGE_BYTES) : Math.floor(available / 8);
      const size = Math.max(length, Math.min(slabBytes, available - charge));
      while (this.retained + size + charge > this.maxBytes && this.entries.size) this.evictOldest();
      this.active = this.newSlab(size);
    }
    while (this.retained + charge > this.maxBytes && this.entries.size) this.evictOldest();
    const slab = this.active, stored = slab.bytes.subarray(slab.at, slab.at + length);
    if (prefix) { stored.set(prefix); stored.set(bytes, prefix.byteLength); }
    else stored.set(bytes);
    slab.at += length; slab.refs++;
    return this.insert(key, stored, charge, slab, headScope, headNumber);
  }
  // The adapter promises immutable returned ranges. Retain only exact,
  // fixed backing stores, so a small view cannot pin an oversized arena.
  // Mutable decoder output and ordinary cache.set callers still copy.
  admitHead(key, bytes, scope, number, next) {
    return this.admitRange(key, bytes, scope, number, next);
  }
  // A frequently reused directory page can keep an almost empty payload
  // slab alive. Make it individually evictable with no fixed reservation.
  admitDirectory(key, bytes) {
    if (!bytes.length || bytes.length > PAGE_BYTES) return;
    const backing = bytes.buffer;
    if (!(backing instanceof ArrayBuffer) || backing.resizable || bytes.byteOffset !== 0 ||
        bytes.byteLength !== backing.byteLength) {
      const owned = Buffer.allocUnsafeSlow(bytes.length);
      owned.set(bytes); bytes = owned;
    }
    return this.retainRange(key, bytes, undefined, undefined, undefined, true);
  }
  // Only fully validated identity groups with an exact immutable
  // backing qualify. A cache hit can earn one turn like a directory.
  admitIdentity(key, bytes) {
    if (!bytes.length || bytes.length > PAGE_BYTES) return;
    return this.retainRange(key, bytes, undefined, undefined, undefined, true);
  }
  admitRange(key, bytes, scope, number, next) {
    if (bytes.length > 2 * PAGE_BYTES || (bytes.length > PAGE_BYTES) !== (next !== undefined)) return;
    return this.retainRange(key, bytes, scope, number, next);
  }
  // One verified list may span several pages. Keep its negative address,
  // charge and eviction lifetime together, without also publishing pages.
  admitSpan(key, bytes, scope, start) {
    // Hold exact short ranges independently of larger payload slabs.
    // Only the smallest get an initial turn. Longer ones must earn it.
    const short = this.reservedBytes > 0 && bytes.length > 0 && bytes.length <= PAGE_BYTES / 8;
    if ((!short && bytes.length <= PAGE_BYTES) || bytes.length > 4 * PAGE_BYTES) return;
    return this.retainRange(key, bytes, scope, -1 - start, undefined, short, short && bytes.length <= PAGE_BYTES / 16);
  }
  retainRange(key, bytes, scope, number, next, reusable = false, small = false) {
    const backing = bytes.buffer;
    if (!(backing instanceof ArrayBuffer) || backing.resizable || bytes.byteOffset !== 0 ||
        bytes.byteLength !== backing.byteLength) return;
    if (this.reservations) for (const token of this.reservations)
      if (key.startsWith(token.excludedPrefix) || next?.startsWith(token.excludedPrefix)) return;
    // Allow for the independent slab owner as well as this entry.
    // A reused directory or identity page can earn a single turn
    // without joining the serial accounting for wide lists.
    const track = this.reservedBytes > 0 && next === undefined &&
      (reusable || small || (number < 0 && bytes.length > PAGE_BYTES));
    const wide = track && number < 0 && bytes.length > 2 * PAGE_BYTES;
    const charge = key.length * 2 + 208 + 64 + (track ? 8 : 0) + (wide ? 8 : 0);
    const nextCharge = next === undefined ? 0 : next.length * 2 + 208 + 64;
    const total = backing.byteLength + charge + nextCharge;
    if (total > this.maxBytes - this.reservedBytes) return;
    this.remove(key);
    if (next !== undefined) this.remove(next);
    if (!this.makeRoom(total)) return;
    // Two adjacent pages share one backing charge until the last eviction.
    // Preserve the ordinary read-ahead order with the requested page newest.
    const first = Buffer.from(backing, 0, next === undefined ? bytes.length : PAGE_BYTES);
    const second = next === undefined ? undefined : Buffer.from(backing, PAGE_BYTES);
    const slab = wide ? { bytes: backing, refs: 1, turns: 0, hitSerial: this.headSerial } :
      // An exact small list can cost less than its entry overhead.
      // Give it one turn without tying up an unrelated payload slab.
      track ? { bytes: backing, refs: 1, turns: small ? 1 : 0 } :
      { bytes: backing, refs: second ? 2 : 1 };
    this.retained += backing.byteLength;
    if (second) this.insert(next, second, nextCharge, slab, scope, number + 1);
    return this.insert(key, first, charge, slab, scope, number);
  }
  insert(key, stored, charge, slab, headScope, headNumber) {
    // Identity of the actual admission, independent of generation and key.
    // Never recycle it across evictions or clears. If exhausted, skip reuse.
    const serial = headScope !== undefined && this.headSerial < Number.MAX_SAFE_INTEGER
      ? ++this.headSerial : undefined;
    const item = headScope === undefined
      ? { key, bytes: stored, charge, slab, newer: undefined, older: undefined }
      : { key, bytes: stored, charge, slab, newer: undefined, older: undefined, headScope, headNumber, serial };
    this.entries.set(key, item); this.append(item); this.retained += charge;
    // Append-only slabs: a query keeps its pages after eviction.
    return stored;
  }
  clear(scope) {
    this.epoch++;
    if (scope === undefined) {
      if (this.hasFrameHints) {
        for (const item of this.entries.values()) {
          item.bytes = item.slab = item.older = item.newer = undefined;
        }
        this.hasFrameHints = false;
      }
      this.entries.clear(); this.oldest = this.newest = undefined; this.active = undefined; this.retained = this.reservedBytes;
    } else {
      for (const key of this.entries.keys()) if (key.startsWith(scope + ':')) this.remove(key);
      if (this.active && !this.active.refs) { this.retireSlab(this.active); this.active = undefined; }
    }
    if (this.reservations) for (const token of this.reservations)
      if (scope === undefined || token.scope === scope) token.owner.retire();
  }
}
export const sharedPageCache = new PageCache();

export class PagedBytes {
  constructor(store, cache = sharedPageCache) {
    this.store = store; this.cache = cache; this.scope = String(++nextStore); this.cacheEpoch = 0;
  }
  postingFile(file) { return file === 'postings.bin'; }
  page(file, number, stats, epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch) {
    if (file === 'postings.heads') {
      const hit = this.cache.recentHead?.(this.scope, number);
      if (hit) { if (stats) stats.cacheHits++; return hit; }
    }
    const key = this.scope + ':' + file + ':' + number, bytes = this.cache.get(key);
    if (bytes) { if (stats) stats.cacheHits++; return bytes; }
    return this.readDirectPage(file, number, stats, epoch, cacheEpoch, key);
  }
  async readDirectPage(file, number, stats, epoch, cacheEpoch, key) {
    const position = number * PAGE_BYTES;
    let bytes = readBuffer(await this.store.read(file, position, Math.min(PAGE_BYTES, this.store.sizes[file] - position)));
    if (epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch) {
      const owner = file === 'postings.heads' ? this.scope : undefined;
      const admitted = owner === undefined ? undefined : this.cache.admitHead?.(key, bytes, owner, number);
      bytes = admitted ?? this.cache.set(key, bytes, owner, number) ?? bytes;
    }
    if (stats) { stats.readCalls++; stats.bytes += bytes.length; stats.metadataPages += Number(!this.postingFile(file)); }
    return bytes;
  }
  /** `signal` stops the read of a range between its pages. */
  range(file, position, length, stats, signal) {
    const page = Math.floor(position / PAGE_BYTES), offset = position % PAGE_BYTES;
    if (offset + length <= PAGE_BYTES) {
      const bytes = this.page(file, page, stats);
      if (bytes instanceof Promise) return this.readRangePage(bytes, offset, length);
      return bytes.subarray(offset, offset + length);
    }
    return this.readMultiPageRange(file, position, length, stats, signal);
  }
  async readRangePage(pending, offset, length) {
    return (await pending).subarray(offset, offset + length);
  }
  async readMultiPageRange(file, position, length, stats, signal) {
    const result = Buffer.allocUnsafeSlow(length); let copied = 0;
    while (copied < length) {
      if (signal?.aborted) throw signal.reason;
      const at = position + copied, bytes = await this.page(file, Math.floor(at / PAGE_BYTES), stats);
      const start = at % PAGE_BYTES, count = Math.min(bytes.length - start, length - copied);
      bytes.copy(result, copied, start, start + count); copied += count;
    }
    return result;
  }
  clear() { this.cacheEpoch++; this.cache.clear(this.scope); }
}

export class DiskMetadata {
  constructor(manifest, bytes) { this.manifest = manifest; this.bytes = bytes; }
  async term(term, stats) {
    let page = this.manifest.rootPage;
    if (page === null) return undefined;
    for (;;) {
      const node = await this.bytes.page('lexicon.bin', page, stats);
      const branch = node.readUInt32LE(0) === 1, count = node.readUInt32LE(4), stride = branch ? BRANCH_BYTES : LEAF_BYTES;
      let low = 0, high = count, key;
      while (low < high) {
        const middle = Math.floor((low + high) / 2), at = HEADER_BYTES + middle * stride;
        key = (await this.bytes.range('terms.bin', node.readDoubleLE(at), node.readUInt32LE(at + 8), stats)).toString();
        if (key < term) low = middle + 1; else high = middle;
      }
      if (low === count) return undefined;
      const at = HEADER_BYTES + low * stride;
      if (branch) { page = node.readUInt32LE(at + 12); continue; }
      key = (await this.bytes.range('terms.bin', node.readDoubleLE(at), node.readUInt32LE(at + 8), stats)).toString();
      if (key !== term) return undefined;
      return { term, df: node.readUInt32LE(at + 12), firstBlock: node.readUInt32LE(at + 16),
        blocks: node.readUInt32LE(at + 20), maxScore: node.readDoubleLE(at + 24),
        maxTitle: node.readUInt32LE(at + 32), maxBody: node.readUInt32LE(at + 36), minLength: node.readUInt32LE(at + 40) };
    }
  }
  async document(ordinal, stats) {
    const row = await this.bytes.range('documents.bin', ordinal * DOCUMENT_BYTES, DOCUMENT_BYTES, stats);
    return { length: row.readUInt32LE(0), idBytes: row.readUInt32LE(4), idOffset: row.readDoubleLE(8) };
  }
  async id(record, stats) {
    return decodeIdentity(await this.bytes.range('identities.bin', record.idOffset, record.idBytes, stats));
  }
  async block(ordinal, stats) {
    const row = await this.bytes.range('blocks.bin', ordinal * BLOCK_BYTES, BLOCK_BYTES, stats);
    return { first: row.readUInt32LE(0), last: row.readUInt32LE(4), offset: row.readDoubleLE(8),
      bytes: row.readUInt32LE(16), rows: row.readUInt32LE(20), maxTitle: row.readUInt32LE(24),
      maxBody: row.readUInt32LE(28), minLength: row.readUInt32LE(32), rawBytes: row.readUInt32LE(36), maxScore: row.readDoubleLE(40) };
  }
}

// Preserve exactly the caller's immutable subrange without copying its
// backing or exposing surrounding bytes through the returned view.
export function readBuffer(bytes) {
  return Buffer.isBuffer(bytes) ? bytes :
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
