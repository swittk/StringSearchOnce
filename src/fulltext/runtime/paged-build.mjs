import { openSync, mkdirSync, statSync, lstatSync, fstatSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { encodePostingEntries, visitPage, scoreFrequency } from './index.mjs';
import {
  LexiconWriter, PAGE_BYTES, DOCUMENT_BYTES, BLOCK_BYTES, writeAll, readAt, BufferedWriter,
  IDENTITY_ENCODING, closeOwned, cleanupAll, finishCleanup,
} from './paged-storage.mjs';
import {
  spillPostingRuns, spillPostingRunsAsync, mergeRuns, mergeRunsAsync, validateSpillOptions,
} from './spill.mjs';
import { HYBRID_GROUP_ROWS } from './hybrid-descriptors.mjs';
import { POSTING_ROWS } from './hybrid-codec.mjs';
import { defaultAnalyzer } from './analyzer.mjs';

export const pagedFiles = ['lexicon.bin', 'terms.bin', 'documents.bin', 'identities.bin', 'blocks.bin', 'postings.bin'];

/** A build owns new paged files; unrelated files may share its destination. */
export function assertUnpublishedOutput(directory) {
  for (const name of [...pagedFiles, 'manifest.json']) {
    try { lstatSync(join(directory, name)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    throw new Error('Output already contains paged index file: ' + name);
  }
}
export class DocumentWriter {
  constructor(directory) {
    mkdirSync(directory, { recursive: true });
    try {
      this.documents = openSync(join(directory, 'documents.bin'), 'w');
      this.identities = openSync(join(directory, 'identities.bin'), 'w');
    } catch (error) { finishCleanup([() => this.close()], true); throw error; }
    this.rows = new BufferedWriter(this.documents); this.names = new BufferedWriter(this.identities);
    this.idBytes = 0; this.count = 0; this.totalTokens = 0;
  }
  add(id, length) {
    const bytes = Buffer.from(JSON.stringify(id)), row = Buffer.alloc(DOCUMENT_BYTES);
    row.writeUInt32LE(length, 0); row.writeUInt32LE(bytes.length, 4); row.writeDoubleLE(this.idBytes, 8);
    this.rows.write(row); this.names.write(bytes); this.idBytes += bytes.length;
    this.count++; this.totalTokens += length;
  }
  finish() { this.rows.flush(); this.names.flush(); this.close(); }
  close() {
    cleanupAll([() => closeOwned(this, 'documents'), () => closeOwned(this, 'identities')]);
  }
}
export function lengthFile(directory, cacheBytes = 4 * 1024 * 1024) {
  const owned = { fd: openSync(join(directory, 'documents.bin'), 'r') };
  const rowsPerPage = PAGE_BYTES / DOCUMENT_BYTES;
  let size, slots, plane;
  try {
    size = fstatSync(owned.fd).size;
    // The builder borrows no page views, so fixed slots can replace their
    // contents directly. One tag and the uint32 length column per slot.
    slots = Math.min(Math.ceil(size / PAGE_BYTES),
      Math.max(0, Math.floor((cacheBytes - 256) / (rowsPerPage * 4 + 4))));
    plane = new Uint32Array(slots * (rowsPerPage + 1));
  } catch (error) { finishCleanup([() => closeOwned(owned, 'fd')], true); throw error; }
  return {
    read(ordinal) {
      const page = Math.floor(ordinal / rowsPerPage), within = ordinal % rowsPerPage;
      const slot = slots ? page % slots : 0, first = slots + slot * rowsPerPage;
      if (slots && plane[slot] === page + 1) return plane[first + within];
      const offset = page * PAGE_BYTES;
      const raw = readAt(owned.fd, offset, Math.min(PAGE_BYTES, size - offset));
      if (!slots) return raw.readUInt32LE(within * DOCUMENT_BYTES);
      for (let row = 0; row < raw.length / DOCUMENT_BYTES; row++)
        plane[first + row] = raw.readUInt32LE(row * DOCUMENT_BYTES);
      plane[slot] = page + 1;
      return plane[first + within];
    },
    close() { plane = undefined; closeOwned(owned, 'fd'); },
  };
}

/** Stream sorted term chunks. A term's bounds are finalized with one bounded reread. */
export class PagedIndexWriter {
  constructor(directory, { positions, analyzer, documents, totalTokens, provenance = {}, compressPostings = true }, readLength, onProgress = () => {}) {
    this.directory = directory; this.profile = { positions, analyzer, documents, totalTokens, provenance };
    this.compressPostings = compressPostings;
    if (!compressPostings) this.profile.postingsCompressed = false;
    this.readLength = readLength; this.onProgress = onProgress;
    try {
      this.postings = openSync(join(directory, 'postings.bin'), 'w+');
      this.blocks = openSync(join(directory, 'blocks.bin'), 'w+');
      this.lexicon = new LexiconWriter(directory);
    } catch (error) { finishCleanup([() => this.close()], true); throw error; }
    this.pages = new BufferedWriter(this.postings); this.rows = new BufferedWriter(this.blocks);
    this.hash = createHash('sha256');
    this.postingOffset = 0; this.blockCount = 0; this.terms = 0;
  }
  startTerm(term) {
    this.finishTerm(); this.term = term; this.info = { df: 0, firstBlock: this.blockCount, blocks: 0 };
  }
  add(term, entries, encoded) {
    if (term !== this.term) this.startTerm(term);
    encoded ??= encodePostingEntries(entries, 0, entries.length, this.profile.positions, this.compressPostings);
    this.addPage(entries[0].doc, entries[entries.length - 1].doc, entries.length, encoded);
  }
  /** Add an encoded block of rows to the current term. */
  addPage(first, last, rows, encoded) {
    const row = Buffer.alloc(BLOCK_BYTES);
    row.writeUInt32LE(first, 0); row.writeUInt32LE(last, 4);
    row.writeDoubleLE(this.postingOffset, 8); row.writeUInt32LE(encoded.page.length, 16); row.writeUInt32LE(rows, 20);
    row.writeUInt32LE(encoded.rawBytes, 36);
    // A term usually has one block, whose bounds are then known before it is written.
    if (this.held) this.rows.write(this.held.row);
    this.held = this.info.blocks ? undefined : { row, page: encoded.page };
    if (!this.held) this.rows.write(row);
    this.pages.write(encoded.page); this.hash.update(encoded.page);
    this.blockCount++; this.postingOffset += encoded.page.length; this.info.df += rows; this.info.blocks++;
  }
  finishTerm() {
    if (this.term === undefined) return;
    const info = this.info, { documents, totalTokens, positions } = this.profile, average = totalTokens / documents;
    info.maxScore = 0; info.maxTitle = 0; info.maxBody = 0; info.minLength = 0xffffffff;
    const { held } = this; this.held = undefined;
    if (!held) { this.rows.flush(); this.pages.flush(); }
    for (let ordinal = info.firstBlock; ordinal < info.firstBlock + info.blocks; ordinal++) {
      const row = held?.row ?? readAt(this.blocks, ordinal * BLOCK_BYTES, BLOCK_BYTES);
      const page = held?.page ?? readAt(this.postings, row.readDoubleLE(8), row.readUInt32LE(16));
      let maxScore = 0, maxTitle = 0, maxBody = 0, minLength = 0xffffffff;
      visitPage(this.compressPostings ? inflateRawSync(page) : page, positions, (doc, title, body) => {
        const length = this.readLength(doc);
        maxTitle = Math.max(maxTitle, title); maxBody = Math.max(maxBody, body); minLength = Math.min(minLength, length);
        maxScore = Math.max(maxScore, scoreFrequency(title + body, length, average, info.df, documents));
      });
      row.writeUInt32LE(maxTitle, 24); row.writeUInt32LE(maxBody, 28); row.writeUInt32LE(minLength, 32); row.writeDoubleLE(maxScore, 40);
      if (held) this.rows.write(row); else writeAll(this.blocks, row, ordinal * BLOCK_BYTES);
      info.maxScore = Math.max(info.maxScore, maxScore); info.maxTitle = Math.max(info.maxTitle, maxTitle);
      info.maxBody = Math.max(info.maxBody, maxBody); info.minLength = Math.min(info.minLength, minLength);
    }
    this.lexicon.add(this.term, info);
    if (++this.terms % 100000 === 0) this.onProgress({ terms: this.terms, blocks: this.blockCount, postingBytes: this.postingOffset });
  }
  finish(beforePublish = () => {}) {
    const publication = {}; let failed = false;
    try {
      this.finishTerm(); this.term = undefined; this.pages.flush(); this.rows.flush();
      closeOwned(this, 'postings'); closeOwned(this, 'blocks');
      const tree = this.lexicon.finish();
      const manifest = { version: 'paged-fts-1', identityEncoding: IDENTITY_ENCODING, ...this.profile, blocks: this.blockCount, ...tree,
        boundsProfile: { weights: [1, 1], k1: 1.2, b: 0.75 }, postingsSha256: this.hash.digest('hex'), files: {} };
      for (const name of pagedFiles) manifest.files[name] = statSync(join(this.directory, name)).size;
      beforePublish();
      publication.path = join(this.directory, 'manifest-' + randomUUID() + '.tmp');
      publication.fd = openSync(publication.path, 'wx'); publication.created = true;
      writeAll(publication.fd, Buffer.from(JSON.stringify(manifest) + '\n'));
      closeOwned(publication, 'fd');
      renameSync(publication.path, join(this.directory, 'manifest.json')); publication.created = false;
      return manifest;
    } catch (error) { failed = true; throw error; }
    finally {
      finishCleanup([() => closeOwned(publication, 'fd'),
        () => { if (publication.created) unlinkSync(publication.path); }, () => this.close()], failed);
    }
  }
  close() {
    cleanupAll([() => closeOwned(this, 'postings'), () => closeOwned(this, 'blocks'), () => this.lexicon?.close()]);
  }
}

/** One document, a byte-budgeted pending run, bounded merge fan-in and paged metadata. */
export function buildPagedSpillIndex(rows, options = {}) {
  const { directory, positions = true, analyzer = defaultAnalyzer, chunkRows = 256,
    pendingByteBudget = 8 * 1024 * 1024, provenance = {}, onProgress = () => {}, compressPostings = true } = options;
  validateSpillOptions(options);
  assertUnpublishedOutput(directory);
  const documents = new DocumentWriter(directory);
  let generated, lengths, cleanupRuns, writer, failed = false;
  function closeInputs() {
    cleanupAll([
      () => { const owned = lengths; lengths = undefined; owned?.close(); },
      () => { if (cleanupRuns) { cleanupRuns(); cleanupRuns = undefined; } },
    ]);
  }
  try {
    generated = spillPostingRuns(rows, { ...options, pendingByteBudget }, (id, length) => documents.add(id, length));
    cleanupRuns = generated.cleanup;
    documents.finish();
    lengths = lengthFile(directory);
    writer = new PagedIndexWriter(directory, { positions, analyzer, documents: generated.documents,
      totalTokens: generated.totalTokens, provenance, compressPostings }, ordinal => lengths.read(ordinal), onProgress);
    mergeRuns(generated.runs, positions, chunkRows, (term, entries) => writer.add(term, entries), generated.stats);
    generated.stats.mergePasses++;
    return { manifest: writer.finish(closeInputs), stats: generated.stats };
  } catch (error) { failed = true; throw error; }
  finally {
    finishCleanup([() => documents.close(), () => writer?.close(), closeInputs], failed);
  }
}

/** The asynchronous source path shares the exact writer and sorted-run format. */
export async function buildPagedSpillIndexAsync(rows, options = {}, check = () => {}) {
  const { directory, positions = true, analyzer = defaultAnalyzer, chunkRows = POSTING_ROWS,
    pendingByteBudget = 8 * 1024 * 1024, provenance = {}, onProgress = () => {}, compressPostings = true } = options;
  validateSpillOptions(options); check();
  assertUnpublishedOutput(directory);
  const documents = new DocumentWriter(directory);
  let generated, lengths, cleanupRuns, writer, failed = false;
  function closeInputs() {
    cleanupAll([
      () => { const owned = lengths; lengths = undefined; owned?.close(); },
      () => { if (cleanupRuns) { cleanupRuns(); cleanupRuns = undefined; } },
    ]);
  }
  try {
    generated = await spillPostingRunsAsync(rows, { ...options, pendingByteBudget, chunkRows },
      (id, length) => documents.add(id, length), check);
    cleanupRuns = generated.cleanup; documents.finish(); check();
    lengths = lengthFile(directory);
    writer = new PagedIndexWriter(directory, { positions, analyzer, documents: generated.documents,
      totalTokens: generated.totalTokens, provenance, compressPostings }, ordinal => lengths.read(ordinal), onProgress);
    let blockCount = 0, groupBytes = 0, maximumInputGroupBytes = 0, maximumInputRawBytes = 0;
    await mergeRunsAsync(generated.runs, positions, chunkRows, (term, entries) => {
      const encoded = encodePostingEntries(entries, 0, entries.length, positions, compressPostings);
      maximumInputRawBytes = Math.max(maximumInputRawBytes, encoded.rawBytes);
      groupBytes += encoded.page.length;
      maximumInputGroupBytes = Math.max(maximumInputGroupBytes, groupBytes);
      writer.add(term, entries, encoded);
      if (++blockCount % HYBRID_GROUP_ROWS === 0) groupBytes = 0;
    }, generated.stats, check);
    generated.stats.mergePasses++; check();
    const manifest = writer.finish(closeInputs);
    check();
    return { manifest, stats: generated.stats,
      maximumInputRawBytes: Math.max(1, maximumInputRawBytes),
      maximumInputGroupBytes: Math.max(1, maximumInputGroupBytes) };
  } catch (error) { failed = true; throw error; }
  finally { finishCleanup([() => documents.close(), () => writer?.close(), closeInputs], failed); }
}
