import { mkdir, mkdtemp, open, rm, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  comparePostingIds, type PostingBytes, type PostingDocument,
  type PostingManifest, type PostingPageKind, type PostingPageSink,
} from './postingFormat';
import { PostingPageBuilder, type BuildPostingOptions } from './postingBuildPages';
import { collectPostingTerms } from './postingBuildTerms';

type Run = { path: string; firstOrdinal: number };

const spillFrameIds = 4096;
function varintBytes(value: number): number {
  return value < 0x80 ? 1 : value < 0x4000 ? 2 : value < 0x200000 ? 3 : value < 0x10000000 ? 4 : 5;
}

/** Private spill records retain independently encoded ordinal frames through every merge. */
class RunWriter {
  private readonly buffer: Buffer;
  private readonly io: Uint8Array;
  private readonly header = Buffer.allocUnsafe(8);
  private used = 0;
  private closed = false;
  constructor(private handle: FileHandle, size: number) {
    this.buffer = Buffer.allocUnsafe(size);
    this.io = new Uint8Array(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength);
  }
  private async flush(): Promise<void> {
    let at = 0;
    while (at < this.used) {
      const { bytesWritten } = await this.handle.write(this.io, at, this.used - at);
      if (!bytesWritten) throw new Error('POSTING_RUN_SHORT_WRITE');
      at += bytesWritten;
    }
    this.used = 0;
  }
  async write(bytes: Buffer): Promise<void> {
    let at = 0;
    while (at < bytes.byteLength) {
      if (this.used === this.buffer.length) await this.flush();
      const count = Math.min(bytes.byteLength - at, this.buffer.length - this.used);
      this.buffer.set(bytes.subarray(at, at + count), this.used);
      at += count; this.used += count;
    }
  }
  async startTerm(term: string, count: number): Promise<void> {
    const keyBytes = term.length * 2;
    if (this.buffer.length - this.used >= 8 + keyBytes) {
      this.buffer.writeUInt32LE(keyBytes, this.used);
      this.buffer.writeUInt32LE(count, this.used + 4);
      this.buffer.write(term, this.used + 8, keyBytes, 'utf16le');
      this.used += 8 + keyBytes;
      return;
    }
    const key = Buffer.from(term, 'utf16le');
    this.header.writeUInt32LE(key.byteLength, 0);
    this.header.writeUInt32LE(count, 4);
    await this.write(this.header);
    await this.write(key);
  }
  private putVarint(value: number): void {
    while (value >= 0x80) {
      this.buffer[this.used++] = (value & 0x7f) | 0x80;
      value >>>= 7;
    }
    this.buffer[this.used++] = value;
  }
  /** Only compressed frames need a stored body length; raw length follows from count. */
  startFrame(count: number, bytes: number, compressed: boolean): void | Promise<void> {
    const header = count * 2 + Number(compressed);
    const size = varintBytes(header) + (compressed ? varintBytes(bytes) : 0);
    if (this.buffer.length - this.used < size) return this.startPendingFrame(count, bytes, compressed);
    this.putVarint(header);
    if (compressed) this.putVarint(bytes);
  }
  private async startPendingFrame(count: number, bytes: number, compressed: boolean): Promise<void> {
    await this.flush();
    await this.startFrame(count, bytes, compressed);
  }
  async writeIds(ids: readonly number[]): Promise<void> {
    for (let first = 0; first < ids.length; first += spillFrameIds) {
      const end = Math.min(first + spillFrameIds, ids.length), count = end - first;
      let bytes = 0, previous = 0;
      for (let index = first; index < end; index++) {
        bytes += varintBytes(ids[index]! - previous);
        previous = ids[index]!;
      }
      const compressed = bytes + varintBytes(bytes) < count * 4;
      const header = this.startFrame(count, bytes, compressed);
      if (header) await header;
      if (compressed) {
        previous = 0;
        for (let index = first; index < end; index++) {
          let value = ids[index]! - previous;
          previous = ids[index]!;
          do {
            if (this.used === this.buffer.length) await this.flush();
            this.buffer[this.used++] = (value & 0x7f) | (value >= 0x80 ? 0x80 : 0);
            value >>>= 7;
          } while (value);
        }
      } else {
        let at = first;
        while (at < end) {
          if (this.buffer.length - this.used < 4) await this.flush();
          const take = Math.min(end - at, (this.buffer.length - this.used) >>> 2);
          for (let index = 0; index < take; index++)
            this.buffer.writeUInt32LE(ids[at + index]!, this.used + index * 4);
          at += take; this.used += take * 4;
        }
      }
    }
  }
  async finish(): Promise<void> {
    try { await this.flush(); } finally { await this.close(); }
  }
  async close(): Promise<void> {
    if (!this.closed) { this.closed = true; await this.handle.close(); }
  }
}

class RunReader {
  private readonly buffer: Buffer;
  private readonly io: Uint8Array;
  private start = 0;
  private end = 0;
  private eof = false;
  private frameRemaining = 0;
  private frameBytes = 0;
  private compressed = false;
  private previous = 0;
  term: string | undefined;
  count = 0;
  remaining = 0;
  constructor(private handle: FileHandle, size: number) {
    this.buffer = Buffer.allocUnsafe(size);
    this.io = new Uint8Array(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength);
  }
  private async ensure(count: number): Promise<boolean> {
    while (this.end - this.start < count && !this.eof) {
      if (this.start) this.buffer.copyWithin(0, this.start, this.end);
      this.end -= this.start; this.start = 0;
      const { bytesRead } = await this.handle.read(
        this.io, this.end, this.buffer.length - this.end
      );
      this.end += bytesRead;
      if (!bytesRead) this.eof = true;
    }
    return this.end - this.start >= count;
  }
  private async readInto(target: Buffer): Promise<void> {
    let at = 0;
    while (at < target.byteLength) {
      if (this.end === this.start && !await this.ensure(1)) throw new Error('POSTING_RUN_TRUNCATED');
      const count = Math.min(target.byteLength - at, this.end - this.start);
      target.set(this.buffer.subarray(this.start, this.start + count), at);
      at += count; this.start += count;
    }
  }
  async nextTerm(): Promise<boolean> {
    if (this.end - this.start < 8 && !await this.ensure(8)) {
      if (this.start !== this.end) throw new Error('POSTING_RUN_TRUNCATED');
      this.term = undefined;
      return false;
    }
    const keyBytes = this.buffer.readUInt32LE(this.start);
    this.count = this.buffer.readUInt32LE(this.start + 4);
    this.remaining = this.count;
    this.start += 8;
    if (this.end - this.start >= keyBytes) {
      this.term = this.buffer.toString('utf16le', this.start, this.start + keyBytes);
      this.start += keyBytes;
    } else {
      const key = Buffer.allocUnsafe(keyBytes);
      await this.readInto(key);
      this.term = key.toString('utf16le');
    }
    return true;
  }
  private headerValue(): number {
    if (this.start === this.end) throw new Error('POSTING_RUN_TRUNCATED');
    const first = this.buffer[this.start++]!;
    if (first < 0x80) return first;
    if (this.start === this.end) throw new Error('POSTING_RUN_TRUNCATED');
    return (first & 0x7f) | this.buffer[this.start++]! << 7;
  }
  private nextFrame(): void | Promise<void> {
    // A frame header has at most two count bytes and two compressed-length bytes.
    if (this.end - this.start < 4 && !this.eof) return this.readPendingFrame();
    const header = this.headerValue();
    this.frameRemaining = header >>> 1;
    this.compressed = Boolean(header & 1);
    this.frameBytes = this.compressed ? this.headerValue() : this.frameRemaining * 4;
    this.previous = 0;
  }
  private async readPendingFrame(): Promise<void> {
    await this.ensure(4);
    await this.nextFrame();
  }
  async copyIds(writer: RunWriter): Promise<void> {
    while (this.remaining) {
      // Keep complete resident frames together, including their original headers.
      // Split frames use the bounded copy path below.
      let end = this.start, remaining = this.remaining;
      while (remaining && this.end - end >= 4) {
        let at = end;
        const first = this.buffer[at++]!;
        const header = first < 0x80 ? first : (first & 0x7f) | this.buffer[at++]! << 7;
        const count = header >>> 1;
        let bytes = count * 4;
        if (header & 1) {
          const length = this.buffer[at++]!;
          bytes = length < 0x80 ? length : (length & 0x7f) | this.buffer[at++]! << 7;
        }
        if (this.end - at < bytes) break;
        end = at + bytes;
        remaining -= count;
      }
      if (end !== this.start) {
        await writer.write(this.buffer.subarray(this.start, end));
        this.start = end; this.remaining = remaining;
        continue;
      }
      const pending = this.nextFrame();
      if (pending) await pending;
      const header = writer.startFrame(this.frameRemaining, this.frameBytes, this.compressed);
      if (header) await header;
      while (this.frameBytes) {
        if (this.end === this.start && !await this.ensure(1)) throw new Error('POSTING_RUN_TRUNCATED');
        const bytes = Math.min(this.frameBytes, this.end - this.start);
        await writer.write(this.buffer.subarray(this.start, this.start + bytes));
        this.start += bytes; this.frameBytes -= bytes;
      }
      this.remaining -= this.frameRemaining;
      this.frameRemaining = 0;
    }
  }
  async appendIds(target: number[], count: number): Promise<void> {
    while (count) {
      if (!this.frameRemaining) {
        const pending = this.nextFrame();
        if (pending) await pending;
      }
      let take = Math.min(count, this.frameRemaining);
      if (this.compressed) {
        let at = this.start, previous = this.previous, bytes = this.frameBytes;
        for (let index = 0; index < take; index++) {
          const needed = Math.min(5, bytes);
          if (this.end - at < needed) {
            this.start = at;
            if (!await this.ensure(needed)) throw new Error('POSTING_RUN_TRUNCATED');
            at = this.start;
          }
          let value = 0, shift = 0, byte: number;
          do {
            byte = this.buffer[at++]!;
            value |= (byte & 0x7f) << shift;
            shift += 7; bytes--;
          } while (byte & 0x80);
          previous += value >>> 0;
          target.push(previous);
        }
        this.start = at; this.previous = previous; this.frameBytes = bytes;
      } else {
        if (this.end - this.start < 4 && !await this.ensure(4)) throw new Error('POSTING_RUN_TRUNCATED');
        take = Math.min(take, (this.end - this.start) >>> 2);
        for (let index = 0; index < take; index++)
          target.push(this.buffer.readUInt32LE(this.start + index * 4));
        this.start += take * 4; this.frameBytes -= take * 4;
      }
      count -= take; this.remaining -= take; this.frameRemaining -= take;
    }
  }
  close(): Promise<void> { return this.handle.close(); }
}

type Head = { reader: RunReader; firstOrdinal: number };
function before(a: Head, b: Head): boolean {
  const order = comparePostingIds(a.reader.term!, b.reader.term!);
  return order < 0 || (!order && a.firstOrdinal < b.firstOrdinal);
}

/** Only one current term per open run is retained. */
class RunHeap {
  private items: Head[] = [];
  peek(): Head | undefined { return this.items[0]; }
  push(head: Head): void {
    let at = this.items.length;
    this.items.push(head);
    while (at) {
      const parent = (at - 1) >>> 1;
      if (!before(head, this.items[parent]!)) break;
      this.items[at] = this.items[parent]!; at = parent;
    }
    this.items[at] = head;
  }
  pop(): Head {
    const first = this.items[0]!, last = this.items.pop()!;
    if (this.items.length) {
      let at = 0;
      for (;;) {
        let child = at * 2 + 1;
        if (child >= this.items.length) break;
        if (child + 1 < this.items.length && before(this.items[child + 1]!, this.items[child]!))
          child++;
        if (!before(this.items[child]!, last)) break;
        this.items[at] = this.items[child]!; at = child;
      }
      this.items[at] = last;
    }
    return first;
  }
}


/** Resource policy for a bounded build from globally ordered documents. */
export type BuildOrderedPostingOptions = BuildPostingOptions & {
  /** Caller-owned directory; the builder creates and removes its own child. */
  scratchDirectory: string;
  /** Accounted bytes retained for one sorted run; one document is indivisible. */
  runBytes: number;
  /** Maximum simultaneous merge inputs and their file buffers. */
  mergeFanIn: number;
};

/**
 * Build an unpublished generation without retaining all documents, terms or pages.
 * IDs must be strictly increasing valid ASCII IDs. The caller publishes the
 * returned manifest only after success and removes unpublished sink output on
 * failure. This function removes only its own temporary spill directory.
 */
export function buildPostingGenerationFromOrderedDocuments(
  input: AsyncIterable<PostingDocument>,
  options: BuildOrderedPostingOptions,
  sink: PostingPageSink
): Promise<PostingManifest> {
  return buildOrderedPostings(input, options, sink);
}
/** The same. `afterTerm` can end the pages of the terms so far. */
export async function buildOrderedPostings(
  input: AsyncIterable<PostingDocument>,
  options: BuildOrderedPostingOptions,
  sink: PostingPageSink,
  afterTerm?: (builder: PostingPageBuilder, term: string, drain: () => Promise<void>) => void | Promise<void>
): Promise<PostingManifest> {
  const { generation, scratchDirectory, runBytes, mergeFanIn } = options;
  if (runBytes <= 0 || !Number.isSafeInteger(mergeFanIn) || mergeFanIn < 2)
    throw new Error('POSTING_BUILD_BUDGET');
  const pending: { kind: PostingPageKind; page: number; bytes: PostingBytes }[] = [];
  const builder = new PostingPageBuilder(options, (kind, page, bytes) => {
    pending.push({ kind, page, bytes: Uint8Array.from(bytes) });
  });
  const drain = async () => {
    for (const { kind, page, bytes } of pending)
      await sink.writePage(generation, kind, page, bytes);
    pending.length = 0;
  };
  const ioBytes = Math.max(builder.pageBytes, builder.metadataPageBytes);
  await mkdir(scratchDirectory, { recursive: true });
  const owned = await mkdtemp(join(scratchDirectory, 'posting-build-'));
  let nextRun = 0;
  const levels: Run[][] = [];
  const removeRuns = async (runs: readonly Run[]) => {
    for (const run of runs) await unlink(run.path);
  };
  const createWriter = async () => {
    const path = join(owned, 'run-' + nextRun++ + '.bin');
    const writer = new RunWriter(await open(path, 'wx'), ioBytes);
    return { path, writer };
  };
  const visitMerged = async (
    runs: readonly Run[],
    consume: (term: string, count: number, heads: readonly Head[]) => Promise<void>
  ) => {
    const readers: RunReader[] = [], heap = new RunHeap();
    try {
      for (const run of runs) {
        const reader = new RunReader(await open(run.path, 'r'), ioBytes);
        readers.push(reader);
        if (await reader.nextTerm()) heap.push({ reader, firstOrdinal: run.firstOrdinal });
      }
      while (heap.peek()) {
        const term = heap.peek()!.reader.term!, heads: Head[] = [];
        let count = 0;
        while (heap.peek()?.reader.term === term) {
          const head = heap.pop();
          heads.push(head); count += head.reader.count;
        }
        await consume(term, count, heads);
        for (const head of heads) if (await head.reader.nextTerm()) heap.push(head);
      }
    } finally {
      for (const reader of readers) await reader.close();
    }
  };
  const mergeRuns = async (runs: readonly Run[]): Promise<Run> => {
    const { path, writer } = await createWriter();
    try {
      await visitMerged(runs, async (term, count, heads) => {
        await writer.startTerm(term, count);
        for (const head of heads) await head.reader.copyIds(writer);
      });
      await writer.finish();
    } finally { await writer.close(); }
    const result = { path, firstOrdinal: runs[0]!.firstOrdinal };
    await removeRuns(runs);
    return result;
  };
  // Contiguous ordinal ranges let each same-term body merge by concatenation.
  // Levels retain fewer than fan-in runs each, instead of an unbounded run list.
  const retainRun = async (initial: Run) => {
    let run = initial, level = 0;
    for (;;) {
      const buffered = levels[level] ??= [];
      buffered.push(run);
      if (buffered.length < mergeFanIn) return;
      run = await mergeRuns(buffered);
      levels[level] = []; level++;
    }
  };
  try {
    const indexedKinds = new Set(options.kinds), postings = new Map<string, number[]>();
    let accounted = 0, firstBufferedOrdinal = 0, previousId = '';
    const flushRun = async () => {
      if (!postings.size) return;
      const { path, writer } = await createWriter();
      try {
        const terms = [...postings.keys()].sort(comparePostingIds);
        for (const term of terms) {
          const ids = postings.get(term)!;
          await writer.startTerm(term, ids.length);
          await writer.writeIds(ids);
        }
        await writer.finish();
      } finally { await writer.close(); }
      const run = { path, firstOrdinal: firstBufferedOrdinal };
      postings.clear(); accounted = 0;
      await retainRun(run);
    };
    for await (const source of input) {
      const ordinal = builder.manifest.documents;
      if (!/^[\x21-\x7e]{1,128}$/.test(source.id))
        throw new Error('POSTING_SOURCE_ID_INVALID');
      if (ordinal && source.id <= previousId)
        throw new Error('POSTING_SOURCE_ID_NOT_ORDERED');
      previousId = source.id;
      const terms = collectPostingTerms(source.names, indexedKinds);
      if (!postings.size) firstBufferedOrdinal = ordinal;
      for (const term of terms) {
        let ids = postings.get(term);
        if (!ids) {
          ids = []; postings.set(term, ids);
          // String, Map/list overhead and sort references, plus each ordinal below.
          accounted += 128 + term.length * 2;
        }
        ids.push(ordinal); accounted += 8;
      }
      builder.addId(source.id);
      if (pending.length) await drain();
      // A document's terms are the indivisible unit and can exceed the run target.
      if (accounted >= runBytes) await flushRun();
    }
    if (!nextRun) {
      // The complete posting map fits the existing run budget: emit it directly.
      // Both paths use the same page encoder and assign the same global ordinals.
      const terms = [...postings.keys()].sort(comparePostingIds);
      for (const term of terms) {
        const ids = postings.get(term)!;
        builder.beginTerm(term, ids.length);
        for (let at = 0; at < ids.length; at += builder.chunkIds) {
          builder.addChunk(ids.slice(at, at + builder.chunkIds));
          if (pending.length) await drain();
        }
        builder.endTerm();
        if (pending.length) await drain();
        await afterTerm?.(builder, term, drain);
      }
      builder.finish();
      if (pending.length) await drain();
      return builder.manifest;
    }
    await flushRun();
    let runs: Run[] = [];
    for (const level of levels) runs.push(...level);
    runs.sort((a, b) => a.firstOrdinal - b.firstOrdinal);
    while (runs.length > mergeFanIn) {
      const next: Run[] = [];
      for (let at = 0; at < runs.length; at += mergeFanIn) {
        const group = runs.slice(at, at + mergeFanIn);
        next.push(group.length === 1 ? group[0]! : await mergeRuns(group));
      }
      runs = next;
    }
    await visitMerged(runs, async (term, count, heads) => {
      builder.beginTerm(term, count);
      const block: number[] = [];
      for (const head of heads) {
        while (head.reader.remaining) {
          await head.reader.appendIds(block, Math.min(builder.chunkIds - block.length, head.reader.remaining));
          if (block.length === builder.chunkIds) {
            builder.addChunk(block);
            if (pending.length) await drain();
            block.length = 0;
          }
        }
      }
      if (block.length) builder.addChunk(block);
      builder.endTerm();
      if (pending.length) await drain();
      await afterTerm?.(builder, term, drain);
    });
    builder.finish();
    if (pending.length) await drain();
    await removeRuns(runs);
    return builder.manifest;
  } finally {
    await rm(owned, { recursive: true, force: true });
  }
}
