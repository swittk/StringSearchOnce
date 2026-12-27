import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { openSync, closeSync, fstatSync } from 'node:fs';
import { join } from 'node:path';
import { DocumentWriter, PagedIndexWriter, lengthFile } from './paged-build.mjs';
import { readAt, writeAll } from './paged-storage.mjs';
import { encodePostingEntries } from './index.mjs';
import { HYBRID_GROUP_ROWS } from './hybrid-descriptors.mjs';
import { POSTING_ROWS } from './hybrid-codec.mjs';
import { spillPostingRunsAsync, sortedChunks } from './spill.mjs';
import { finishFullTextIndex } from './build-index.mjs';
import { ShortLists } from './packet.mjs';
import { foldPositions } from './bounded-position-codec.mjs';
import { Worker, workerData, parentPort } from 'node:worker_threads';
import { compactRuntime } from './slice-build.mjs';

const MAP_PAGE_BYTES = 4096, MAP_ROWS = MAP_PAGE_BYTES / 4;

/** Scratch-only ordinal projection with a fixed scalar cache; zero means dead. */
class OrdinalMap {
  constructor(path) {
    this.fd = openSync(path, 'wx+'); this.buffer = Buffer.allocUnsafeSlow(MAP_PAGE_BYTES);
    this.count = 0; this.pending = 0; this.readCalls = 0; this.readBytes = 0;
  }
  add(value) {
    this.buffer.writeUInt32LE(value, this.pending * 4); this.pending++; this.count++;
    if (this.pending === MAP_ROWS) this.flush();
  }
  flush() {
    if (this.pending) writeAll(this.fd, this.buffer.subarray(0, this.pending * 4));
    this.pending = 0;
  }
  prepare() {
    this.flush(); this.buffer = undefined;
    this.size = fstatSync(this.fd).size;
    this.slots = Math.min(Math.ceil(this.count / MAP_ROWS), Math.floor(4 * 1024 * 1024 / (MAP_PAGE_BYTES + 4)));
    this.plane = new Uint32Array(this.slots * (MAP_ROWS + 1));
  }
  get(index) {
    const page = Math.floor(index / MAP_ROWS), within = index % MAP_ROWS, slot = page % this.slots;
    const first = this.slots + slot * MAP_ROWS;
    if (this.plane[slot] !== page + 1) {
      const offset = page * MAP_PAGE_BYTES, raw = readAt(this.fd, offset, Math.min(MAP_PAGE_BYTES, this.size - offset));
      for (let row = 0; row < raw.length / 4; row++) this.plane[first + row] = raw.readUInt32LE(row * 4);
      this.plane[slot] = page + 1; this.readCalls++; this.readBytes += raw.length;
    }
    return this.plane[first + within];
  }
  close() {
    if (this.fd !== undefined) { const fd = this.fd; this.fd = undefined; closeSync(fd); }
    this.buffer = this.plane = undefined;
  }
}

/** Merge indexed positions through the same cursors and final builder codec. */
export async function compactFullTextIndexRuntime(inputs, options, output) {
  const check = () => options.signal?.throwIfAborted();
  const stats = { inputDocuments: 0, outputDocuments: 0, inputPostingRows: 0,
    outputPostingRows: 0, outputPositions: 0, readCalls: 0, readBytes: 0,
    mappingBytes: 0, mappingReadCalls: 0, mappingReadBytes: 0,
    additionalSpillWriteBytes: 0, additionalSpillReadBytes: 0,
    temporarySegmentWriteCalls: 0, temporarySegmentWriteBytes: 0,
    temporarySegmentReadCalls: 0, temporarySegmentReadBytes: 0, analyzedTokens: 0 };
  if (options.compressPositions && inputs.some(input => input.reader.bytes.residues || input.reader.bytes.manifest?.packet))
    throw new TypeError('Position residues cannot restore the exact positions this profile stores');
  check(); await mkdir(options.scratchDirectory, { recursive: true }); check();
  const owned = await mkdtemp(join(options.scratchDirectory, 'fulltext-compact-'));
  const positions = options.compressPositions ? true : 'residues';
  const directory = join(owned, 'paged'), sources = inputs.slice();
  let generated, chunks, documents, mapping, lengths, writer, failed = false, result;
  try {
    const analyzer = inputs[0].reader.manifest.analyzer;
    documents = new DocumentWriter(directory);
    mapping = new OrdinalMap(join(owned, 'ordinals.bin'));
    for (const source of sources) {
      check(); source.mappingStart = mapping.count;
      const { reader } = source, count = reader.manifest.documents;
      stats.inputDocuments += count;
      for (let start = 0; start < count; start += POSTING_ROWS) {
        check();
        const ids = [], rows = [], stop = Math.min(count, start + POSTING_ROWS);
        for (let ordinal = start; ordinal < stop; ordinal++) {
          const row = await reader.metadata.document(ordinal, source.stats); check();
          ids.push(await reader.metadata.id(row, source.stats)); rows.push(row); check();
        }
        const owners = await options.documentGenerations(ids);
        check();
        for (let i = 0; i < ids.length; i++) {
          if (owners[i] === source.generation) {
            documents.add(ids[i], rows[i].length); mapping.add(documents.count);
          } else mapping.add(0);
        }
      }
    }
    const extraStart = documents.count;
    if (options.additionalDocuments) {
      const extra = options.additionalDocuments;
      async function* rows() {
        for await (const object of extra.input) {
          check();
          const pair = extra.getFields(object);
          yield { id: extra.getId(object), title: pair[0], body: pair[1] };
        }
      }
      generated = await spillPostingRunsAsync(rows(), {
        directory: owned, positions, analyzer, chunkRows: POSTING_ROWS,
        pendingByteBudget: options.runBytes ?? 8 * 1024 * 1024, fanIn: options.mergeFanIn ?? 32, compressRuns: false,
      }, (id, length) => documents.add(id, length), check);
      stats.inputDocuments += generated.documents;
      stats.analyzedTokens = generated.totalTokens;
      chunks = sortedChunks(generated.runs, positions, POSTING_ROWS, generated.stats);
    }
    documents.finish(); mapping.prepare(); stats.mappingBytes = mapping.count * 4;
    stats.outputDocuments = documents.count;
    lengths = lengthFile(directory);
    writer = new PagedIndexWriter(directory, { positions, analyzer, compressPostings: false,
      documents: documents.count, totalTokens: documents.totalTokens },
    ordinal => lengths.read(ordinal));
    const iterators = [], heads = [];
    for (const source of sources) {
      const iterator = source.reader.metadata.terms(source.stats, check)[Symbol.asyncIterator]();
      iterators.push(iterator); heads.push(await iterator.next());
    }
    let maximumInputRawBytes = 1, maximumInputGroupBytes = 1, groupBytes = 0, blockCount = 0;
    let entries = [];
    function flush(term) {
      if (!entries.length) return;
      const encoded = encodePostingEntries(entries, 0, entries.length, positions, false);
      maximumInputRawBytes = Math.max(maximumInputRawBytes, encoded.rawBytes);
      groupBytes += encoded.page.length;
      maximumInputGroupBytes = Math.max(maximumInputGroupBytes, groupBytes);
      writer.add(term, entries, encoded);
      if (++blockCount % HYBRID_GROUP_ROWS === 0) groupBytes = 0;
      entries = [];
    }
    // The positions of a row as they were read, or folded for the new base.
    const residues = (cursor, positioned, at, count) => count && count * 4096 + (cursor.masks ? cursor.masks[at] :
      foldPositions(positioned.points, positioned.offsets[at], positioned.offsets[at + 1]));
    let extra = chunks?.next().value, used = 0;
    const remapped = new Uint32Array(POSTING_ROWS);
    for (;;) {
      check();
      let term = extra?.term;
      for (const head of heads) if (!head.done && (term === undefined || head.value.term < term)) term = head.value.term;
      if (term === undefined) break;
      // Source order is also the output ordinal order.
      for (let i = 0; i < sources.length; i++) {
        if (heads[i].done || heads[i].value.term !== term) continue;
        const source = sources[i], reader = source.reader, item = heads[i].value;
        if (reader.bytes.manifest?.packet && item.blocks === 1) {
          const lists = source.lists ??= new ShortLists(reader, source.stats, options.signal);
          await lists.read(item); check();
          const { docs, counts, masks } = lists;
          stats.inputPostingRows += item.df;
          for (let row = 0; row < item.df; row++) {
            const value = mapping.get(source.mappingStart + docs[row]);
            if (!value) continue;
            const at = row * 2, title = counts[at], body = counts[at + 1];
            stats.outputPostingRows++; stats.outputPositions += title + body;
            entries.push({ doc: value - 1, fields: [title && title * 4096 + masks[at], body && body * 4096 + masks[at + 1]] });
            if (entries.length === POSTING_ROWS) flush(term);
          }
          heads[i] = await iterators[i].next();
          continue;
        }
        const query = reader.beginQuery();
        try {
          const cursor = reader.createCursor(heads[i].value, source.stats, query, options.signal);
          await cursor.initialize();
          while (cursor.doc !== Infinity) {
            check(); await cursor.load(); check();
            const block = cursor.block, count = block.docs.length;
            stats.inputPostingRows += count;
            let live = 0;
            for (let row = 0; row < count; row++) {
              const value = mapping.get(source.mappingStart + block.docs[row]);
              remapped[row] = value; if (value) live++;
            }
            if (live) {
              await cursor.loadPositions(); check();
              const positioned = cursor.positionBlock ?? block;
              for (let row = 0; row < count; row++) {
                if (!remapped[row]) continue;
                const at = row * 2, counts = block.counts;
                stats.outputPostingRows++; stats.outputPositions += counts[at] + counts[at + 1];
                const doc = remapped[row] - 1;
                if (positions === 'residues') {
                  entries.push({ doc, fields: [residues(cursor, positioned, at, counts[at]),
                    residues(cursor, positioned, at + 1, counts[at + 1])] });
                  if (entries.length === POSTING_ROWS) flush(term);
                  continue;
                }
                const title = positioned.points.slice(positioned.offsets[at], positioned.offsets[at + 1]);
                const body = positioned.points.slice(positioned.offsets[at + 1], positioned.offsets[at + 2]);
                entries.push({ doc, fields: [title, body] });
                if (entries.length === POSTING_ROWS) flush(term);
              }
            }
            cursor.row = count - 1;
            const pending = cursor.next(); if (pending) await pending;
          }
        } finally { await reader.finishQuery(query); }
        heads[i] = await iterators[i].next();
      }
      // New input ordinals are consecutive after all surviving existing rows.
      while (extra?.term === term) {
        check();
        for (const row of extra.chunk) {
          entries.push({ doc:extraStart + row.doc, fields:row.fields });
          stats.inputPostingRows++; stats.outputPostingRows++;
          for (const field of row.fields)
            stats.outputPositions += positions === 'residues' ? Math.floor(field / 4096) : field.length;
          if (entries.length === POSTING_ROWS) flush(term);
        }
        if ((++used & 63) === 0) { await new Promise(resolve => setImmediate(resolve)); check(); }
        extra = chunks.next().value;
      }
      flush(term);
    }
    if (generated) {
      stats.additionalSpillWriteBytes = generated.stats.spillBytesWritten;
      stats.additionalSpillReadBytes = generated.stats.spillBytesRead;
      generated.cleanup(); generated = undefined;
    }
    check();
    const manifest = writer.finish(() => lengths.close());
    result = await finishFullTextIndex({ manifest, maximumInputRawBytes, maximumInputGroupBytes },
      options, output, owned, check);
    for (const source of sources) {
      stats.readCalls += source.stats.readCalls; stats.readBytes += source.stats.bytes;
    }
    stats.mappingReadCalls = mapping.readCalls; stats.mappingReadBytes = mapping.readBytes;
  } catch (error) { failed = true; throw error; }
  finally {
    let cleanupError;
    for (const close of [() => documents?.close(), () => lengths?.close(),
      () => writer?.close(), () => mapping?.close(), () => chunks?.return(),
      () => generated?.cleanup(), () => rm(owned, { recursive: true, force: true })]) {
      try { await close(); } catch (error) { cleanupError ??= error; }
    }
    if (!failed && cleanupError) throw cleanupError;
  }
  check(); return { manifest: result, stats };
}

const SHARED_BYTES = 131072;

/** Run a compaction step in a thread of its own. The caller's event loop stays
 * free for searches, and the memory of the step is returned when the thread ends.
 * The caller's storage serves its reads and writes. */
export function compactInThread(root, store, { signal, ...options }, sink) {
  return new Promise((resolve, reject) => {
    // Import from a script, so that an inherited --input-type stays valid.
    const worker = new Worker(`import(${JSON.stringify(import.meta.url)}).then(runtime => runtime.serveCompaction())`,
      { eval: true, workerData: { root, options } });
    const abort = () => worker.postMessage({ abort: true });
    let result, failure;
    const fail = error => { failure ??= { error: signal?.aborted ? signal.reason : error }; };
    worker.on('message', async message => {
      if (message.result) { result = message.result; return; }
      if (message.error) { fail(message.error); return; }
      const { id, generation, stream, offset, length, bytes, into } = message;
      try {
        if (bytes) { await sink.write(generation, stream, offset, bytes); worker.postMessage({ id }); return; }
        // The storage may keep its bytes, so copy them to memory which the thread uses again.
        const read = await store.read(generation, stream, offset, length);
        new Uint8Array(into).set(read);
        worker.postMessage({ id, size: read.byteLength });
      } catch (error) { failure ??= { error }; worker.postMessage({ id, failed: true }); }
    });
    worker.on('error', fail);
    worker.on('exit', code => {
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure.error);
      else if (signal?.aborted) reject(signal.reason);
      else if (result) resolve(result);
      else reject(new Error('The compaction thread ended with code ' + code));
    });
    signal?.addEventListener('abort', abort);
    if (signal?.aborted) abort();
  });
}

/** The other side of `compactInThread`. */
export async function serveCompaction() {
  const { root, options } = workerData, calls = new Map(), controller = new AbortController();
  const spare = [];
  let last = 0;
  parentPort.on('message', ({ abort, id, size, failed }) => {
    if (abort) { controller.abort(new Error('The compaction step was cancelled')); return; }
    const { resolve, reject } = calls.get(id);
    calls.delete(id);
    if (failed) reject(new Error('A storage call failed')); else resolve(size);
  });
  const call = (message, transfer) => new Promise((resolve, reject) => {
    calls.set(++last, { resolve, reject });
    parentPort.postMessage({ id: last, ...message }, transfer);
  });
  const store = { async read(generation, stream, offset, length, memory = Buffer.allocUnsafeSlow(length)) {
    const at = spare.findIndex(buffer => buffer.byteLength >= length);
    // A larger buffer replaces one which is too small, so there are never more than concurrent reads.
    if (at < 0) spare.shift();
    const into = at < 0 ? new SharedArrayBuffer(Math.max(length, SHARED_BYTES)) : spare.splice(at, 1)[0];
    const size = await call({ generation, stream, offset, length, into });
    memory.set(new Uint8Array(into, 0, size)); spare.push(into);
    return size === memory.length ? memory : memory.subarray(0, size);
  } };
  const sink = { write(generation, stream, offset, bytes) {
    const copy = new Uint8Array(bytes);
    return call({ generation, stream, offset, bytes: copy }, [copy.buffer]);
  } };
  try { parentPort.postMessage({ result: await compactRuntime(root, store, { ...options, signal: controller.signal }, sink) }); }
  catch (error) { parentPort.postMessage({ error }); }
  parentPort.close();
}
