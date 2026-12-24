import {
  openSync, readSync, writeSync, fstatSync, mkdtempSync, rmSync, unlinkSync, closeSync, mkdirSync,
  readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { PAGE_BYTES, LEAF_BYTES, BRANCH_BYTES, HEADER_BYTES } from './query-pages.mjs';

export { PAGE_BYTES, IDENTITY_ENCODING, decodeIdentity, DOCUMENT_BYTES, BLOCK_BYTES, LEAF_BYTES,
  BRANCH_BYTES, PageCache, sharedPageCache, PagedBytes, DiskMetadata } from './query-pages.mjs';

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

export function writeAll(fd, bytes, position = null) {
  let offset = 0;
  while (offset < bytes.length) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset, position === null ? null : position + offset);
    if (count === 0) throw new Error('Index write made no progress');
    offset += count;
  }
}
const WRITE_BYTES = 65536;
/** Appends to a file in larger writes. Flush before reading or closing it. */
export class BufferedWriter {
  constructor(fd) {
    this.fd = fd;
    this.bytes = Buffer.allocUnsafeSlow(WRITE_BYTES);
    this.header = Buffer.allocUnsafe(8);
    this.used = 0;
  }
  write(bytes) {
    let offset = 0;
    while (offset < bytes.length) {
      if (!this.used && bytes.length - offset >= this.bytes.length) {
        writeAll(this.fd, bytes.subarray(offset));
        return;
      }
      const count = Math.min(bytes.length - offset, this.bytes.length - this.used);
      bytes.copy(this.bytes, this.used, offset, offset + count);
      this.used += count; offset += count;
      if (this.used === this.bytes.length) this.flush();
    }
  }
  flush() {
    if (this.used) writeAll(this.fd, this.bytes.subarray(0, this.used));
    this.used = 0;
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
    this.keys = new BufferedWriter(this.terms);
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
    this.keys.write(key);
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
      this.flushLeaf(); this.keys.flush(); closeOwned(this, 'summaries'); closeOwned(this, 'terms');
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

/** Drop fd ownership before close: an I/O error can follow release of the fd. */
export function closeOwned(owner, key) {
  const fd = owner[key]; owner[key] = undefined;
  if (fd !== undefined) closeSync(fd);
}

/** Attempt every owned cleanup and report the first cleanup error. */
export function cleanupAll(actions) {
  let failed = false, first;
  for (const action of actions) {
    try { action(); } catch (error) { if (!failed) { failed = true; first = error; } }
  }
  if (failed) throw first;
}

/** A primary operation error remains authoritative over secondary cleanup errors. */
export function finishCleanup(actions, operationFailed) {
  if (!operationFailed) return cleanupAll(actions);
  try { cleanupAll(actions); } catch {}
}

/** Research CLIs publish only into a fresh/empty output, never over a generation. */
export function emptyOutput(directory) {
  try {
    if (readdirSync(directory).length) throw new Error('Output directory must be empty');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    mkdirSync(directory, { recursive: true });
  }
}
