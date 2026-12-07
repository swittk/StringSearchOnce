import { mkdirSync, mkdtempSync, rmSync, unlinkSync, openSync, closeSync, readSync, writeSync, writeFileSync, fstatSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { fields, encodePostingEntries, decodePage } from './index.mjs';
import { defaultAnalyzer, compileAnalyzer } from './analyzer.mjs';
import { closeOwned, finishCleanup } from './owned-resources.mjs';

export function validateSpillOptions({ chunkRows = 256, fanIn = 32, pendingByteBudget = Infinity } = {}) {
  if (!Number.isSafeInteger(chunkRows) || chunkRows < 1) throw new RangeError('chunkRows must be a positive integer');
  if (!Number.isSafeInteger(fanIn) || fanIn < 2) throw new RangeError('fanIn must be an integer of at least two');
  if (pendingByteBudget !== Infinity && (!Number.isSafeInteger(pendingByteBudget) || pendingByteBudget < 1))
    throw new RangeError('pendingByteBudget must be a positive safe integer or Infinity');
}
function writeAll(fd, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!written) throw new Error('Spill write made no progress');
    offset += written;
  }
}
function readAt(fd, length, position) {
  const bytes = Buffer.allocUnsafe(length); let got = 0;
  while (got < length) {
    const received = readSync(fd, bytes, got, length - got, position + got);
    if (!received) throw new Error('Unexpected end of spill run');
    got += received;
  }
  return bytes;
}
function writeFrame(fd, term, entries, positions, stats) {
  const key = Buffer.from(term), encoded = encodePostingEntries(entries, 0, entries.length, positions, stats.compressRuns), header = Buffer.allocUnsafe(8);
  header.writeUInt32LE(key.length, 0); header.writeUInt32LE(encoded.page.length, 4);
  writeAll(fd, header); writeAll(fd, key); writeAll(fd, encoded.page);
  stats.spillBytesWritten += 8 + key.length + encoded.page.length;
}
class Run {
  constructor(path, order, positions, stats) {
    this.fd = openSync(path, 'r');
    try {
      this.size = fstatSync(this.fd).size; this.offset = 0; this.order = order; this.positions = positions; this.stats = stats;
      this.advance();
    } catch (error) { finishCleanup([() => this.close()], true); throw error; }
  }
  advance() {
    if (this.offset === this.size) { this.term = null; return; }
    const header = readAt(this.fd, 8, this.offset), keyBytes = header.readUInt32LE(0); this.payloadBytes = header.readUInt32LE(4);
    this.term = readAt(this.fd, keyBytes, this.offset + 8).toString(); this.payloadOffset = this.offset + 8 + keyBytes;
    this.offset = this.payloadOffset + this.payloadBytes; this.stats.spillBytesRead += 8 + keyBytes;
  }
  entries() {
    const bytes = readAt(this.fd, this.payloadBytes, this.payloadOffset); this.stats.spillBytesRead += bytes.length;
    return decodePage(bytes, this.positions, this.stats.compressRuns).entries;
  }
  close() { closeOwned(this, 'fd'); }
}
function before(a, b) { return a.term < b.term || a.term === b.term && a.order < b.order; }
function push(heap, value) {
  let at = heap.length; heap.push(value);
  while (at) { const parent = (at - 1) >>> 1; if (!before(value, heap[parent])) break; heap[at] = heap[parent]; at = parent; }
  heap[at] = value;
}
function pop(heap) {
  const result = heap[0], last = heap.pop(); if (!heap.length) return result;
  let at = 0;
  while (true) { let child = at * 2 + 1; if (child >= heap.length) break;
    if (child + 1 < heap.length && before(heap[child + 1], heap[child])) child++;
    if (!before(heap[child], last)) break; heap[at] = heap[child]; at = child;
  }
  heap[at] = last; return result;
}
export function mergeRuns(paths, positions, chunkRows, emit, stats) {
  validateSpillOptions({ chunkRows });
  const runs = [], heap = []; let failed = false;
  try {
    for (let order = 0; order < paths.length; order++) {
      const run = new Run(paths[order], order, positions, stats); runs.push(run);
      if (run.term !== null) push(heap, run);
    }
    stats.maxOpenRuns = Math.max(stats.maxOpenRuns, runs.length);
    while (heap.length) {
      const term = heap[0].term; let chunk = [];
      while (heap.length && heap[0].term === term) {
        const run = pop(heap);
        for (const entry of run.entries()) {
          chunk.push({ doc: entry.doc, fields: positions ? entry.positions : entry.counts });
          if (chunk.length === chunkRows) { emit(term, chunk); chunk = []; }
        }
        run.advance(); if (run.term !== null) push(heap, run);
      }
      if (chunk.length) emit(term, chunk);
    }
  } catch (error) { failed = true; throw error; }
  finally { finishCleanup(runs.map(run => () => run.close()), failed); }
}

export async function mergeRunsAsync(paths, positions, chunkRows, emit, stats, check = () => {}) {
  validateSpillOptions({ chunkRows });
  const runs = [], heap = []; let failed = false, chunks = 0;
  try {
    for (let order = 0; order < paths.length; order++) {
      const run = new Run(paths[order], order, positions, stats); runs.push(run);
      if (run.term !== null) push(heap, run);
    }
    stats.maxOpenRuns = Math.max(stats.maxOpenRuns, runs.length);
    while (heap.length) {
      check();
      const term = heap[0].term; let chunk = [];
      while (heap.length && heap[0].term === term) {
        const run = pop(heap);
        for (const entry of run.entries()) {
          chunk.push({ doc: entry.doc, fields: positions ? entry.positions : entry.counts });
          if (chunk.length === chunkRows) {
            emit(term, chunk); chunk = [];
            if ((++chunks & 63) === 0) { await new Promise(resolve => setImmediate(resolve)); check(); }
          }
        }
        run.advance(); if (run.term !== null) push(heap, run);
      }
      if (chunk.length) {
        emit(term, chunk);
        if ((++chunks & 63) === 0) { await new Promise(resolve => setImmediate(resolve)); check(); }
      }
    }
  } catch (error) { failed = true; throw error; }
  finally { finishCleanup(runs.map(run => () => run.close()), failed); }
}

/** Bounded run generation shared by the legacy control and the paged metadata builder. */
function createSpillState({ directory, positions = true, analyzer = defaultAnalyzer, preAnalyzed = false,
  chunkRows = 256, pendingRowBudget = 250000, pendingPositionBudget = 2000000,
  pendingByteBudget = Infinity, fanIn = 32, compressRuns = true, onProgress = () => {} } = {}, onDocument = () => {}) {
  validateSpillOptions({ chunkRows, fanIn, pendingByteBudget });
  const analyze = compileAnalyzer(analyzer); mkdirSync(directory, { recursive: true });
  const work = mkdtempSync(join(directory, 'spill-runs-'));
  const cleanup = () => rmSync(work, { recursive: true, force: true });
  const terms = new Map(); let documents = 0, totalTokens = 0, pendingRows = 0, pendingPositions = 0, pendingBytes = 0;
  let runCount = 0, runPrefix = 'initial-';
  const stats = { builder: 'spill-merge', compressRuns, pendingRowBudget, pendingPositionBudget, pendingByteBudget,
    maxPendingRows: 0, maxPendingPositions: 0, maxPendingEstimatedBytes: 0,
    maxSingleEntryPositions: 0, maxDocumentTokens: 0, maxDocumentTerms: 0, initialRuns: 0, mergePasses: 0,
    maxOpenRuns: 0, spillBytesWritten: 0, spillBytesRead: 0 };
  function flush() {
    if (!pendingRows) return;
    const path = join(work, 'initial-' + stats.initialRuns++ + '.bin'), fd = openSync(path, 'wx');
    let writeFailed = false;
    try {
      for (const term of [...terms.keys()].sort()) {
        const entries = terms.get(term);
        for (let start = 0; start < entries.length; start += chunkRows) writeFrame(fd, term, entries.slice(start, start + chunkRows), positions, stats);
      }
    } catch (error) { writeFailed = true; throw error; }
    finally { finishCleanup([() => closeSync(fd)], writeFailed); }
    runCount++; terms.clear(); pendingRows = 0; pendingPositions = 0; pendingBytes = 0;
    onProgress({ stage: 'spill', runs: runCount, documents });
  }
  function* mergePass() {
    let nextCount = 0; stats.mergePasses++;
    const nextPrefix = 'merge-' + stats.mergePasses + '-';
    for (let start = 0; start < runCount; start += fanIn) {
      const paths = [];
      for (let i = start; i < Math.min(runCount, start + fanIn); i++) paths.push(join(work, runPrefix + i + '.bin'));
      yield { paths, path: join(work, nextPrefix + nextCount++ + '.bin') };
      for (const input of paths) unlinkSync(input);
    }
    runCount = nextCount; runPrefix = nextPrefix;
    onProgress({ stage: 'merge', pass: stats.mergePasses, runs: runCount });
  }
  return {
    positions, chunkRows, stats, fanIn, cleanup, flush, mergePass,
    get runCount() { return runCount; },
    add(row) {
      const doc = documents, perDoc = new Map(); let length = 0;
      for (let field = 0; field < fields.length; field++) {
        const tokens = preAnalyzed ? row[fields[field]] : analyze(row[fields[field]] ?? ''); length += tokens.length;
        for (let position = 0; position < tokens.length; position++) {
          const term = tokens[position]; let entry = perDoc.get(term);
          if (!entry) { entry = { doc, fields: positions ? [[], []] : [0, 0] }; perDoc.set(term, entry); }
          if (positions) entry.fields[field].push(position); else entry.fields[field]++;
        }
      }
      onDocument(row.id, length, doc); documents++; totalTokens += length;
      stats.maxDocumentTokens = Math.max(stats.maxDocumentTokens, length); stats.maxDocumentTerms = Math.max(stats.maxDocumentTerms, perDoc.size);
      for (const [term, entry] of perDoc) {
        let entries = terms.get(term);
        if (!entries) {
          entries = []; terms.set(term, entries); pendingBytes += Math.max(term.length * 2, Buffer.byteLength(term)) + 160;
        }
        entries.push(entry); pendingRows++;
        const count = positions ? entry.fields[0].length + entry.fields[1].length : 0;
        pendingPositions += count; pendingBytes += 112 + count * 16;
        stats.maxSingleEntryPositions = Math.max(stats.maxSingleEntryPositions, count);
        stats.maxPendingRows = Math.max(stats.maxPendingRows, pendingRows); stats.maxPendingPositions = Math.max(stats.maxPendingPositions, pendingPositions);
        stats.maxPendingEstimatedBytes = Math.max(stats.maxPendingEstimatedBytes, pendingBytes);
        if (pendingRows >= pendingRowBudget || pendingPositions >= pendingPositionBudget || pendingBytes >= pendingByteBudget) flush();
      }
    },
    result() {
      const runs = [];
      for (let i = 0; i < runCount; i++) runs.push(join(work, runPrefix + i + '.bin'));
      return { runs, stats, documents, totalTokens, cleanup };
    },
  };
}

export function spillPostingRuns(rows, options = {}, onDocument = () => {}) {
  const state = createSpillState(options, onDocument);
  let complete = false, failed = false;
  try {
    for (const row of rows) state.add(row);
    state.flush();
    while (state.runCount > state.fanIn) {
      for (const { paths, path } of state.mergePass()) {
        const fd = openSync(path, 'wx'); let writeFailed = false;
        try { mergeRuns(paths, state.positions, state.chunkRows,
          (term, entries) => writeFrame(fd, term, entries, state.positions, state.stats), state.stats); }
        catch (error) { writeFailed = true; throw error; }
        finally { finishCleanup([() => closeSync(fd)], writeFailed); }
      }
    }
    complete = true; return state.result();
  } catch (error) { failed = true; throw error; }
  finally { if (!complete) finishCleanup([state.cleanup], failed); }
}

/** Async source ownership uses the same pending run, codec and merge ordering. */
export async function spillPostingRunsAsync(rows, options = {}, onDocument = () => {}, check = () => {}) {
  const state = createSpillState(options, onDocument);
  let complete = false, failed = false, documents = 0;
  try {
    for await (const row of rows) {
      check(); state.add(row);
      if ((++documents & 127) === 0) { await new Promise(resolve => setImmediate(resolve)); check(); }
    }
    check(); state.flush();
    while (state.runCount > state.fanIn) {
      for (const { paths, path } of state.mergePass()) {
        check(); const fd = openSync(path, 'wx'); let writeFailed = false;
        try { await mergeRunsAsync(paths, state.positions, state.chunkRows,
          (term, entries) => writeFrame(fd, term, entries, state.positions, state.stats), state.stats, check); }
        catch (error) { writeFailed = true; throw error; }
        finally { finishCleanup([() => closeSync(fd)], writeFailed); }
      }
    }
    check(); complete = true; return state.result();
  } catch (error) { failed = true; throw error; }
  finally { if (!complete) finishCleanup([state.cleanup], failed); }
}

export function buildSpillIndex(rows, options = {}) {
  const { directory, positions = true, analyzer = defaultAnalyzer, chunkRows = 256 } = options;
  const ids = [], lengths = [];
  const generated = spillPostingRuns(rows, options, (id, length) => { ids.push(id); lengths.push(length); });
  const { runs, stats, totalTokens } = generated;
  let failed = false;
  try {
    const lexicon = new Map(), pageSizes = []; let postingBytes = 0, rawPostingBytes = 0;
    const postingsPath = join(directory, 'postings.bin'), fd = openSync(postingsPath, 'w');
    let writeFailed = false;
    try {
      mergeRuns(runs, positions, chunkRows, (term, entries) => {
        let info = lexicon.get(term); if (!info) { info = { df: 0, chunks: [] }; lexicon.set(term, info); }
        const encoded = encodePostingEntries(entries, 0, entries.length, positions); info.df += entries.length; info.chunks.push(pageSizes.length);
        pageSizes.push(encoded.page.length); postingBytes += encoded.page.length; rawPostingBytes += encoded.rawBytes; writeAll(fd, encoded.page);
      }, stats);
    } catch (error) { writeFailed = true; throw error; }
    finally { finishCleanup([() => closeSync(fd)], writeFailed); }
    stats.mergePasses++;
    const metadata = { version: 1, positions, analyzer, analyzerRuntime: { unicode: process.versions.unicode, icu: process.versions.icu },
      chunkRows, ids, lengths, totalTokens, terms: [...lexicon], pageSizes };
    const metadataBytes = deflateRawSync(Buffer.from(JSON.stringify(metadata))); writeFileSync(join(directory, 'metadata.bin'), metadataBytes);
    return { positions, analyzer, ids, lengths: Uint32Array.from(lengths), totalTokens, lexicon, pageSizes, metadataBytes, postingsPath,
      stats: { ...stats, documents: ids.length, vocabulary: lexicon.size, occurrences: totalTokens, pages: pageSizes.length,
        postingBytes, metadataBytes: metadataBytes.length, totalBytes: postingBytes + metadataBytes.length, rawPostingBytes } };
  } catch (error) { failed = true; throw error; }
  finally { finishCleanup([() => generated.cleanup()], failed); }
}
