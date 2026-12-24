import { openSync, readSync, writeSync, fstatSync, unlinkSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { cleanupAll, closeOwned } from './paged-storage.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
const SLAB_BYTES = 65536, SPOOL_BUFFER_BYTES = 8192 * 48;
const hash = () => createHash('sha256');
export const digest = bytes => hash().update(bytes).digest('hex');

function readFully(fd, buffer, offset) {
  let done = 0;
  while (done < buffer.length) {
    const n = readSync(fd, buffer, done, buffer.length - done, offset === null ? null : offset + done);
    assert(n > 0, 'Incomplete reordering input'); done += n;
  }
  return buffer;
}
function writeFully(fd, buffer, offset) {
  let done = 0;
  while (done < buffer.length) {
    const n = writeSync(fd, buffer, done, buffer.length - done, offset === null ? null : offset + done);
    assert(n > 0, 'Incomplete descriptor spool write'); done += n;
  }
}

/** Borrowed views are consumed synchronously before another read of that file.
 * Per-file 64 KiB slabs and transient reads are covered by the codec reservation. */
export class ReorderingInputs {
  constructor(paths, maximumReadBytes) {
    this.files = new Map(); this.sizes = {}; this.maximumReadBytes = maximumReadBytes;
    this.readCalls = 0; this.readBytes = 0; this.maximumDirectBytes = 0;
    try {
      for (const [name, path] of Object.entries(paths)) {
        const owner = { path, fd: openSync(path, 'r'), start: -1, end: -1 };
        this.files.set(name, owner);
        const stat = fstatSync(owner.fd);
        assert(stat.isFile() && Number.isSafeInteger(stat.size), 'Invalid reordering input file');
        owner.size = stat.size; owner.slab = Buffer.allocUnsafeSlow(SLAB_BYTES);
        this.sizes[name] = stat.size;
      }
    } catch (error) { try { this.close(); } catch {} throw error; }
  }
  read(name, offset, length) {
    const owner = this.files.get(name);
    assert(owner && Number.isSafeInteger(offset) && Number.isSafeInteger(length) &&
      offset >= 0 && length >= 0 && length <= this.maximumReadBytes &&
      offset + length <= owner.size, 'Reordering read outside admitted extent');
    if (!length) return owner.slab.subarray(0, 0);
    if (offset >= owner.start && offset + length <= owner.end)
      return owner.slab.subarray(offset - owner.start, offset - owner.start + length);
    this.readCalls++;
    if (length > SLAB_BYTES) {
      this.readBytes += length; this.maximumDirectBytes = Math.max(this.maximumDirectBytes, length);
      return readFully(owner.fd, Buffer.allocUnsafeSlow(length), offset);
    }
    const n = Math.min(SLAB_BYTES, owner.size - offset);
    readFully(owner.fd, owner.slab.subarray(0, n), offset); this.readBytes += n;
    owner.start = offset; owner.end = offset + n;
    return owner.slab.subarray(0, length);
  }
  report() {
    return { readCalls: this.readCalls, readBytes: this.readBytes,
      maximumDirectBytes: this.maximumDirectBytes,
      retainedSlabBytes: [...this.files.values()].reduce((n, x) => n + (x.slab?.length ?? 0), 0),
      openFiles: [...this.files.values()].filter(x => x.fd !== undefined).length };
  }
  close() {
    cleanupAll([...this.files.values()].map(owner => () => {
      try { closeOwned(owner, 'fd'); } finally { owner.slab = undefined; }
    }));
  }
}

/** Full descriptor scratch extent is charged before creation. It holds scalar
 * rows; source and final payload streams remain in the enclosing scratch scope. */
export class DescriptorSpool {
  constructor(path, blocks, budget) {
    this.path = path; this.budget = budget; this.maximumBytes = blocks * 48;
    this.bytes = 0; this.bufferAt = 0; this.written = 0; this.sealed = false;
    budget.claim('descriptor-spool', this.maximumBytes); this.claimed = true;
    try {
      this.fd = openSync(path, 'wx+'); this.created = true;
      this.buffer = Buffer.allocUnsafeSlow(SPOOL_BUFFER_BYTES);
      this.hash = hash();
    } catch (error) { try { this.close(); } catch {} throw error; }
  }
  append(row) {
    assert(!this.sealed && row.length === 48 && this.bytes + 48 <= this.maximumBytes,
      'Descriptor spool extent differs');
    if (this.bufferAt + 48 > this.buffer.length) this.flush();
    row.copy(this.buffer, this.bufferAt); this.bufferAt += 48; this.bytes += 48; this.hash.update(row);
  }
  flush() {
    if (!this.bufferAt) return;
    writeFully(this.fd, this.buffer.subarray(0, this.bufferAt), this.written);
    this.written += this.bufferAt; this.bufferAt = 0;
  }
  seal() {
    this.flush(); assert(this.bytes === this.maximumBytes && fstatSync(this.fd).size === this.bytes,
      'Descriptor spool coverage differs');
    this.sealed = true; this.sha256 = this.hash.digest('hex'); this.hash = undefined;
    this.sizes = { 'blocks.bin': this.bytes };
  }
  read(name, offset, length) {
    assert(this.sealed && name === 'blocks.bin' && offset >= 0 && length >= 0 &&
      Number.isSafeInteger(offset) && Number.isSafeInteger(length) &&
      length <= SPOOL_BUFFER_BYTES && offset + length <= this.bytes, 'Descriptor spool read outside bound');
    return readFully(this.fd, Buffer.allocUnsafeSlow(length), offset);
  }
  close() {
    cleanupAll([
      () => closeOwned(this, 'fd'),
      () => { if (this.created) { unlinkSync(this.path); this.created = false; } },
      () => { this.buffer = undefined; this.hash = undefined;
        if (this.claimed) { this.budget.release('descriptor-spool'); this.claimed = false; } },
    ]);
  }
}

/** Synchronous borrowed output is coalesced into bounded per-file buffers.
 * Only finish() exposes closed complete streams to the asynchronous public sink. */
export class ReorderingFiles {
  constructor(directory, names, budget) {
    this.directory = directory; this.budget = budget; this.files = new Map();
    budget.claim('output-file-buffers', names.length * SLAB_BYTES); this.claimed = true;
    try {
      mkdirSync(directory, { recursive: true });
      for (const name of names) {
        const file = { path: join(directory, name), fd: undefined, buffer: undefined,
          at: 0, bytes: 0, hash: hash(), sha256: undefined };
        this.files.set(name, file); file.fd = openSync(file.path, 'wx');
        file.buffer = Buffer.allocUnsafeSlow(SLAB_BYTES);
      }
    } catch (error) { try { this.close(); } catch {} throw error; }
  }
  write(name, bytes) {
    const file = this.files.get(name);
    assert(file?.hash && file.fd !== undefined, 'Writing a closed generation stream');
    file.hash.update(bytes); file.bytes += bytes.length;
    let at = 0;
    while (at < bytes.length) {
      if (!file.at && bytes.length - at >= SLAB_BYTES) {
        writeFully(file.fd, bytes.subarray(at), null); return;
      }
      const count = Math.min(bytes.length - at, SLAB_BYTES - file.at);
      bytes.copy(file.buffer, file.at, at, at + count); file.at += count; at += count;
      if (file.at === SLAB_BYTES) this.flush(file);
    }
  }
  flush(file) {
    if (file.at) { writeFully(file.fd, file.buffer.subarray(0, file.at), null); file.at = 0; }
  }
  size(name) { return this.files.get(name).bytes; }
  pin(name) {
    const file = this.files.get(name);
    if (file.hash) { file.sha256 = file.hash.digest('hex'); file.hash = undefined; }
    return { bytes: file.bytes, sha256: file.sha256 };
  }
  pins() {
    const result = {};
    for (const name of this.files.keys()) result[name] = this.pin(name);
    return result;
  }
  /** Keep logical position bytes in owned scratch while replacing only their
   * physical transport. The other output streams remain open for directory slots. */
  moveStream(name, directory) {
    const file = this.files.get(name);
    this.flush(file); closeOwned(file, 'fd'); mkdirSync(directory, { recursive: true });
    renameSync(file.path, join(directory, name));
    file.fd = openSync(file.path, 'wx'); file.bytes = 0; file.at = 0;
    file.hash = hash(); file.sha256 = undefined;
  }
  finish() {
    let failed = false;
    try { for (const file of this.files.values()) this.flush(file); }
    catch (error) { failed = true; throw error; }
    finally { try { this.close(); } catch (error) { if (!failed) throw error; } }
  }
  close() {
    try { cleanupAll([...this.files.values()].map(file => () => closeOwned(file, 'fd'))); }
    finally {
      for (const file of this.files.values()) file.buffer = undefined;
      if (this.claimed) { this.claimed = false; this.budget.release('output-file-buffers'); }
    }
  }
}

export const DEFAULT_REORDERING_BYTES = 512 * 1024 * 1024;

/** Builder backing arrays, codec reservations and descriptor scratch files.
 * This explicit workspace budget is not a process or native zlib RSS limit. */
export class ReorderingBudget {
  constructor(limit = DEFAULT_REORDERING_BYTES) {
    assert(Number.isSafeInteger(limit) && limit > 0,
      'reorderingBytes must be a positive safe integer');
    this.limit = limit; this.live = 0; this.peak = 0; this.total = 0; this.owners = new Map();
  }
  claim(name, bytes) {
    assert(!this.owners.has(name) && Number.isSafeInteger(bytes) && bytes >= 0 &&
      bytes <= this.limit - this.live, 'Reordering component budget exceeded: ' + name);
    this.owners.set(name, bytes); this.live += bytes; this.total += bytes;
    this.peak = Math.max(this.peak, this.live);
  }
  grow(name, extra) {
    assert(this.owners.has(name) && Number.isSafeInteger(extra) && extra >= 0 &&
      extra <= this.limit - this.live, 'Reordering component budget exceeded: ' + name);
    this.owners.set(name, this.owners.get(name) + extra);
    this.live += extra; this.total += extra;
    this.peak = Math.max(this.peak, this.live);
  }
  release(name) {
    assert(this.owners.has(name), 'Unknown reordering owner: ' + name);
    this.live -= this.owners.get(name); this.owners.delete(name);
  }
  u32(name, count) {
    this.claim(name, count * 4);
    try { return new Uint32Array(count); }
    catch (error) { this.release(name); throw error; }
  }
  f64(name, count) {
    this.claim(name, count * 8);
    try { return new Float64Array(count); }
    catch (error) { this.release(name); throw error; }
  }
  bytes(name, count) {
    this.claim(name, count);
    try { return Buffer.allocUnsafeSlow(count); }
    catch (error) { this.release(name); throw error; }
  }
  snapshot() {
    return { limitBytes: this.limit, activeBytes: this.live, peakBytes: this.peak,
      cumulativeClaimedBytes: this.total, activeOwners: this.owners.size };
  }
}
