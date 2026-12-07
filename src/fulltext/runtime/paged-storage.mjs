import { openSync, readSync, writeSync, fstatSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { closeOwned, cleanupAll, finishCleanup } from './owned-resources.mjs';

export const PAGE_BYTES = 8192;
export const IDENTITY_ENCODING = 'json-string-v1';
export function decodeIdentity(bytes) {
  return JSON.parse(bytes.toString());
}
export const DOCUMENT_BYTES = 16;
export const BLOCK_BYTES = 48;
export const LEAF_BYTES = 48;
export const BRANCH_BYTES = 16;
const HEADER_BYTES = 16;
let nextStore = 0;

/** Share one cache across readers. Charges include buffer, key and entry overhead. */
export class PageCache {
  constructor(maxBytes = 4 * 1024 * 1024) {
    this.maxBytes = maxBytes; this.retained = 0; this.entries = new Map(); this.epoch = 0;
    this.reservedBytes = 0; this.reservations = undefined;
    this.slabBytes = Math.min(256 * 1024, Math.floor(maxBytes / 4));
  }
  get(key) {
    const item = this.entries.get(key);
    if (!item) return undefined;
    this.entries.delete(key); this.entries.set(key, item);
    return item.bytes;
  }
  remove(key) {
    const item = this.entries.get(key);
    if (!item) return;
    this.entries.delete(key); this.retained -= item.charge; item.slab.refs--;
    if (!item.slab.refs && item.slab !== this.active) this.retained -= item.slab.bytes.byteLength;
  }
  /** Fixed immutable owners share the existing limit with evictable pages.
   * A pending owner may retire on clear but keeps its charge until settlement. */
  reserve(scope, charge, owner, excludedPrefix) {
    if (charge > this.maxBytes - this.reservedBytes) return undefined;
    while (this.retained + charge > this.maxBytes && this.entries.size)
      this.remove(this.entries.keys().next().value);
    if (this.retained + charge > this.maxBytes && this.active && !this.active.refs) {
      this.retained -= this.active.bytes.byteLength; this.active = undefined;
    }
    if (this.retained + charge > this.maxBytes) return undefined;
    const token = { scope, charge, owner, excludedPrefix };
    if (!this.reservations) this.reservations = new Set();
    this.reservations.add(token); this.reservedBytes += charge; this.retained += charge;
    // An admitted immutable owner replaces its ordinary page entries. Removing
    // entries never overwrites views already held by another query.
    for (const key of this.entries.keys()) if (key.startsWith(excludedPrefix)) this.remove(key);
    return token;
  }
  releaseReservation(token) {
    if (!this.reservations?.delete(token)) return;
    this.reservedBytes -= token.charge; this.retained -= token.charge;
    if (this.reservations.size === 0) this.reservations = undefined;
  }
  set(key, bytes) {
    this.remove(key);
    if (this.reservations) for (const token of this.reservations)
      if (key.startsWith(token.excludedPrefix)) return bytes;
    const charge = key.length * 2 + 160, available = this.maxBytes - this.reservedBytes;
    if (bytes.byteLength + charge > available) return bytes;
    if (!this.active || this.active.at + bytes.byteLength > this.active.bytes.length ||
        this.active.bytes.byteLength + charge > available) {
      if (this.active && !this.active.refs) this.retained -= this.active.bytes.byteLength;
      this.active = undefined;
      // Reservations can shrink the page budget after cache construction.
      const slabBytes = Math.min(this.slabBytes, Math.floor(available / 4));
      const size = Math.max(bytes.byteLength, Math.min(slabBytes, available - charge));
      while (this.retained + size + charge > this.maxBytes && this.entries.size) this.remove(this.entries.keys().next().value);
      this.active = { bytes: Buffer.allocUnsafeSlow(size), at: 0, refs: 0 }; this.retained += size;
    }
    while (this.retained + charge > this.maxBytes && this.entries.size) this.remove(this.entries.keys().next().value);
    const slab = this.active, stored = slab.bytes.subarray(slab.at, slab.at + bytes.byteLength);
    stored.set(bytes); slab.at += bytes.byteLength; slab.refs++;
    this.entries.set(key, { bytes: stored, charge, slab }); this.retained += charge;
    // Append-only slabs: eviction never mutates bytes held by an active query.
    return stored;
  }
  clear(scope) {
    this.epoch++;
    if (scope === undefined) {
      this.entries.clear(); this.active = undefined; this.retained = this.reservedBytes;
    } else {
      for (const key of this.entries.keys()) if (key.startsWith(scope + ':')) this.remove(key);
      if (this.active && !this.active.refs) { this.retained -= this.active.bytes.byteLength; this.active = undefined; }
    }
    if (this.reservations) for (const token of this.reservations)
      if (scope === undefined || token.scope === scope) token.owner.retire();
  }
}
export const sharedPageCache = new PageCache();

/** The reader accepts any immutable byte-range adapter; this adapter uses files. */
export function fileByteStore(directory, names, { readSlabBytes = 0 } = {}) {
  const files = new Map();
  let slab, slabAt = 0;
  // Cumulative backing requests plus this store's active slab; returned views can outlive close.
  const allocationStats = { readCalls: 0, readBytes: 0, backingAllocations: 0, backingBytes: 0,
    slabAllocations: 0, directAllocations: 0, activeSlabBytes: 0 };
  const close = () => {
    const owned = [...files.values()]; files.clear();
    slab = undefined; slabAt = 0; allocationStats.activeSlabBytes = 0;
    cleanupAll(owned.map(file => () => closeOwned(file, 'fd')));
  };
  try {
    for (const name of names) {
      if (files.has(name)) continue;
      const file = { fd: openSync(join(directory, name), 'r'), size: 0 };
      files.set(name, file); file.size = fstatSync(file.fd).size;
    }
  } catch (error) { finishCleanup([close], true); throw error; }
  const allocate = length => {
    if (!readSlabBytes || !length || length > readSlabBytes) {
      const bytes = Buffer.allocUnsafeSlow(length);
      allocationStats.backingAllocations++; allocationStats.directAllocations++;
      allocationStats.backingBytes += length;
      return bytes;
    }
    if (!slab || slabAt + length > slab.byteLength) {
      slab = Buffer.allocUnsafeSlow(readSlabBytes); slabAt = 0;
      allocationStats.backingAllocations++; allocationStats.slabAllocations++;
      allocationStats.backingBytes += slab.byteLength; allocationStats.activeSlabBytes = slab.byteLength;
    }
    // Append-only extents: replacing the current slab never changes earlier views.
    const bytes = slab.subarray(slabAt, slabAt + length); slabAt += length;
    return bytes;
  };
  return {
    sizes: Object.fromEntries([...files].map(([name, file]) => [name, file.size])),
    allocationStats,
    async read(name, position, length) {
      const bytes = allocate(length), { fd } = files.get(name);
      let received = 0;
      while (received < length) {
        const count = readSync(fd, bytes, received, length - received, position + received);
        if (!count) throw new Error('Unexpected end of immutable index file');
        received += count;
      }
      allocationStats.readCalls++; allocationStats.readBytes += received;
      return bytes;
    },
    close,
  };
}

export class PagedBytes {
  constructor(store, cache = sharedPageCache) {
    this.store = store; this.cache = cache; this.scope = String(++nextStore); this.cacheEpoch = 0;
  }
  postingFile(file) { return file === 'postings.bin'; }
  page(file, number, stats, epoch = this.cacheEpoch, cacheEpoch = this.cache.epoch) {
    const key = this.scope + ':' + file + ':' + number, bytes = this.cache.get(key);
    if (bytes) { if (stats) stats.cacheHits++; return bytes; }
    return this.readDirectPage(file, number, stats, epoch, cacheEpoch, key);
  }
  async readDirectPage(file, number, stats, epoch, cacheEpoch, key) {
    const position = number * PAGE_BYTES;
    let bytes = await this.store.read(file, position, Math.min(PAGE_BYTES, this.store.sizes[file] - position));
    if (epoch === this.cacheEpoch && cacheEpoch === this.cache.epoch) bytes = this.cache.set(key, bytes) ?? bytes;
    if (stats) { stats.readCalls++; stats.bytes += bytes.length; stats.metadataPages += Number(!this.postingFile(file)); }
    return bytes;
  }
  range(file, position, length, stats) {
    const page = Math.floor(position / PAGE_BYTES), offset = position % PAGE_BYTES;
    if (offset + length <= PAGE_BYTES) {
      const bytes = this.page(file, page, stats);
      if (bytes instanceof Promise) return this.readRangePage(bytes, offset, length);
      return bytes.subarray(offset, offset + length);
    }
    return this.readMultiPageRange(file, position, length, stats);
  }
  async readRangePage(pending, offset, length) {
    return (await pending).subarray(offset, offset + length);
  }
  async readMultiPageRange(file, position, length, stats) {
    const result = Buffer.allocUnsafeSlow(length); let copied = 0;
    while (copied < length) {
      const at = position + copied, bytes = await this.page(file, Math.floor(at / PAGE_BYTES), stats);
      const start = at % PAGE_BYTES, count = Math.min(bytes.length - start, length - copied);
      bytes.copy(result, copied, start, start + count); copied += count;
    }
    return result;
  }
  clear() { this.cacheEpoch++; this.cache.clear(this.scope); }
}
export function writeAll(fd, bytes, position = null) {
  let offset = 0;
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset, position === null ? null : position + offset);
    if (count === 0) throw new Error('Index write made no progress');
    offset += count;
  }
}
export function readAt(fd, position, length) {
  const bytes = Buffer.allocUnsafeSlow(length); let received = 0;
  while (received < length) {
    const count = readSync(fd, bytes, received, length - received, position + received);
    if (!count) throw new Error('Unexpected end of immutable index file');
    received += count;
  }
  return bytes;
}

/** One tree node is resident; level summaries stay in sequential temporary files. */
export class LexiconWriter {
  constructor(directory) {
    this.directory = directory; this.work = mkdtempSync(join(directory, 'lexicon-levels-'));
    try {
      this.lexicon = openSync(join(directory, 'lexicon.bin'), 'w');
      this.terms = openSync(join(directory, 'terms.bin'), 'w');
      this.summaries = openSync(join(this.work, 'level-0.tmp'), 'w');
    } catch (error) { finishCleanup([() => this.close()], true); throw error; }
    this.node = Buffer.alloc(PAGE_BYTES); this.count = 0; this.pages = 0; this.termBytes = 0; this.termCount = 0; this.summaryCount = 0;
  }
  add(term, descriptor) {
    if (this.count === Math.floor((PAGE_BYTES - HEADER_BYTES) / LEAF_BYTES)) this.flushLeaf();
    const key = Buffer.from(term), offset = HEADER_BYTES + this.count * LEAF_BYTES;
    this.node.writeDoubleLE(this.termBytes, offset); this.node.writeUInt32LE(key.length, offset + 8);
    this.node.writeUInt32LE(descriptor.df, offset + 12);
    this.node.writeUInt32LE(descriptor.firstBlock, offset + 16); this.node.writeUInt32LE(descriptor.blocks, offset + 20);
    this.node.writeDoubleLE(descriptor.maxScore, offset + 24);
    this.node.writeUInt32LE(descriptor.maxTitle, offset + 32); this.node.writeUInt32LE(descriptor.maxBody, offset + 36);
    this.node.writeUInt32LE(descriptor.minLength, offset + 40);
    writeAll(this.terms, key);
    this.lastKey = { position: this.termBytes, length: key.length };
    this.termBytes += key.length; this.count++; this.termCount++;
  }
  flushLeaf() {
    if (!this.count) return;
    this.node.writeUInt32LE(0, 0); this.node.writeUInt32LE(this.count, 4); writeAll(this.lexicon, this.node);
    const summary = Buffer.alloc(BRANCH_BYTES);
    summary.writeDoubleLE(this.lastKey.position, 0); summary.writeUInt32LE(this.lastKey.length, 8); summary.writeUInt32LE(this.pages, 12);
    writeAll(this.summaries, summary); this.summaryCount++; this.pages++;
    this.node = Buffer.alloc(PAGE_BYTES); this.count = 0;
  }
  finish() {
    let failed = false;
    try {
      this.flushLeaf(); closeOwned(this, 'summaries'); closeOwned(this, 'terms');
      let count = this.summaryCount, level = 0, rootPage = count ? this.pages - 1 : null;
      while (count > 1) {
        const capacity = Math.floor((PAGE_BYTES - HEADER_BYTES) / BRANCH_BYTES); let nextCount = 0;
        const files = { input: openSync(join(this.work, 'level-' + level + '.tmp'), 'r') };
        let levelFailed = false;
        try {
          files.output = openSync(join(this.work, 'level-' + (level + 1) + '.tmp'), 'w');
          for (let start = 0; start < count; start += capacity) {
            const size = Math.min(capacity, count - start), rows = readAt(files.input, start * BRANCH_BYTES, size * BRANCH_BYTES);
            const node = Buffer.alloc(PAGE_BYTES); node.writeUInt32LE(1, 0); node.writeUInt32LE(size, 4); rows.copy(node, HEADER_BYTES); writeAll(this.lexicon, node);
            const summary = Buffer.from(rows.subarray((size - 1) * BRANCH_BYTES, size * BRANCH_BYTES));
            summary.writeUInt32LE(this.pages, 12); writeAll(files.output, summary); rootPage = this.pages++;
            nextCount++;
          }
        } catch (error) { levelFailed = true; throw error; }
        finally { finishCleanup([() => closeOwned(files, 'output'), () => closeOwned(files, 'input')], levelFailed); }
        unlinkSync(join(this.work, 'level-' + level + '.tmp'));
        count = nextCount; level++;
      }
      closeOwned(this, 'lexicon');
      return { rootPage, levels: level + 1, vocabulary: this.termCount, lexiconPages: this.pages, termBytes: this.termBytes };
    } catch (error) { failed = true; throw error; }
    finally { finishCleanup([() => this.close()], failed); }
  }
  close() {
    cleanupAll([() => closeOwned(this, 'lexicon'), () => closeOwned(this, 'terms'), () => closeOwned(this, 'summaries'),
      () => { if (this.work) { rmSync(this.work, { recursive: true, force: true }); this.work = undefined; } }]);
  }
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
