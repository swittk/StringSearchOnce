import { openSync, closeSync, readSync, writeSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const PAGE_BYTES = 8192;
export const DOCUMENT_BYTES = 16;
export const BLOCK_BYTES = 48;
export const LEAF_BYTES = 48;
export const BRANCH_BYTES = 16;
const HEADER_BYTES = 16;
let nextStore = 0;

/** Share one cache across readers. Charges include buffer, key and entry overhead. */
export class PageCache {
  constructor(maxBytes = 4 * 1024 * 1024) {
    this.maxBytes = maxBytes; this.retained = 0; this.entries = new Map();
  }
  get(key) {
    const item = this.entries.get(key);
    if (!item) return undefined;
    this.entries.delete(key); this.entries.set(key, item);
    return item.bytes;
  }
  set(key, bytes) {
    const previous = this.entries.get(key);
    if (previous) { this.entries.delete(key); this.retained -= previous.charge; }
    const charge = bytes.buffer.byteLength + key.length * 2 + 160;
    if (charge > this.maxBytes) return;
    while (this.retained + charge > this.maxBytes && this.entries.size) {
      const oldest = this.entries.keys().next().value;
      this.retained -= this.entries.get(oldest).charge; this.entries.delete(oldest);
    }
    this.entries.set(key, { bytes, charge }); this.retained += charge;
  }
  clear(scope) {
    if (scope === undefined) { this.entries.clear(); this.retained = 0; return; }
    for (const [key, item] of this.entries) if (key.startsWith(scope + ':')) {
      this.retained -= item.charge; this.entries.delete(key);
    }
  }
}
export const sharedPageCache = new PageCache();

/** The reader accepts any immutable byte-range adapter; this adapter uses files. */
export function fileByteStore(directory, names) {
  const files = new Map();
  for (const name of names) {
    const fd = openSync(join(directory, name), 'r');
    files.set(name, { fd, size: statSync(join(directory, name)).size });
  }
  return {
    sizes: Object.fromEntries([...files].map(([name, file]) => [name, file.size])),
    async read(name, position, length) {
      const bytes = Buffer.allocUnsafeSlow(length), { fd } = files.get(name);
      let received = 0;
      while (received < length) {
        const count = readSync(fd, bytes, received, length - received, position + received);
        if (!count) throw new Error('Unexpected end of immutable index file');
        received += count;
      }
      return bytes;
    },
    close() { for (const file of files.values()) closeSync(file.fd); files.clear(); },
  };
}
export class PagedBytes {
  constructor(store, cache = sharedPageCache) {
    this.store = store; this.cache = cache; this.scope = String(++nextStore);
  }
  async page(file, number, stats) {
    const key = this.scope + ':' + file + ':' + number;
    let bytes = this.cache.get(key);
    if (bytes) { if (stats) stats.cacheHits++; return bytes; }
    const position = number * PAGE_BYTES;
    bytes = await this.store.read(file, position, Math.min(PAGE_BYTES, this.store.sizes[file] - position));
    this.cache.set(key, bytes);
    if (stats) { stats.readCalls++; stats.bytes += bytes.length; stats.metadataPages += Number(file !== 'postings.bin'); }
    return bytes;
  }
  async range(file, position, length, stats) {
    const page = Math.floor(position / PAGE_BYTES), offset = position % PAGE_BYTES;
    if (offset + length <= PAGE_BYTES) return (await this.page(file, page, stats)).subarray(offset, offset + length);
    const result = Buffer.allocUnsafeSlow(length); let copied = 0;
    while (copied < length) {
      const at = position + copied, bytes = await this.page(file, Math.floor(at / PAGE_BYTES), stats);
      const start = at % PAGE_BYTES, count = Math.min(bytes.length - start, length - copied);
      bytes.copy(result, copied, start, start + count); copied += count;
    }
    return result;
  }
  clear() { this.cache.clear(this.scope); }
}
export function writeAll(fd, bytes, position = null) {
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset, position === null ? null : position + offset);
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
    this.directory = directory;
    this.lexicon = openSync(join(directory, 'lexicon.bin'), 'w');
    this.terms = openSync(join(directory, 'terms.bin'), 'w');
    this.summaries = openSync(join(directory, 'level-0.tmp'), 'w');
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
    this.flushLeaf(); closeSync(this.summaries); closeSync(this.terms);
    let count = this.summaryCount, level = 0, rootPage = count ? this.pages - 1 : null;
    while (count > 1) {
      const input = openSync(join(this.directory, 'level-' + level + '.tmp'), 'r');
      const output = openSync(join(this.directory, 'level-' + (level + 1) + '.tmp'), 'w');
      const capacity = Math.floor((PAGE_BYTES - HEADER_BYTES) / BRANCH_BYTES); let nextCount = 0;
      try {
        for (let start = 0; start < count; start += capacity) {
          const size = Math.min(capacity, count - start), rows = readAt(input, start * BRANCH_BYTES, size * BRANCH_BYTES);
          const node = Buffer.alloc(PAGE_BYTES); node.writeUInt32LE(1, 0); node.writeUInt32LE(size, 4); rows.copy(node, HEADER_BYTES); writeAll(this.lexicon, node);
          const summary = Buffer.from(rows.subarray((size - 1) * BRANCH_BYTES, size * BRANCH_BYTES));
          summary.writeUInt32LE(this.pages, 12); writeAll(output, summary); rootPage = this.pages++;
          nextCount++;
        }
      } finally { closeSync(input); closeSync(output); }
      count = nextCount; level++;
    }
    closeSync(this.lexicon);
    return { rootPage, levels: level + 1, vocabulary: this.termCount, lexiconPages: this.pages, termBytes: this.termBytes };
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
    return (await this.bytes.range('identities.bin', record.idOffset, record.idBytes, stats)).toString();
  }
  async block(ordinal, stats) {
    const row = await this.bytes.range('blocks.bin', ordinal * BLOCK_BYTES, BLOCK_BYTES, stats);
    return { first: row.readUInt32LE(0), last: row.readUInt32LE(4), offset: row.readDoubleLE(8),
      bytes: row.readUInt32LE(16), rows: row.readUInt32LE(20), maxTitle: row.readUInt32LE(24),
      maxBody: row.readUInt32LE(28), minLength: row.readUInt32LE(32), rawBytes: row.readUInt32LE(36), maxScore: row.readDoubleLE(40) };
  }
}
