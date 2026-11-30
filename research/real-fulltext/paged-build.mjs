import { openSync, mkdirSync, statSync, lstatSync, fstatSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { encodePostingEntries, decodePage, scoreTerm } from './index.mjs';
import { LexiconWriter, PAGE_BYTES, DOCUMENT_BYTES, BLOCK_BYTES, writeAll, readAt, PageCache, IDENTITY_ENCODING } from './paged-storage.mjs';
import { closeOwned, cleanupAll, finishCleanup } from './owned-resources.mjs';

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
    this.idBytes = 0; this.count = 0; this.totalTokens = 0;
  }
  add(id, length) {
    const bytes = Buffer.from(JSON.stringify(id)), row = Buffer.alloc(DOCUMENT_BYTES);
    row.writeUInt32LE(length, 0); row.writeUInt32LE(bytes.length, 4); row.writeDoubleLE(this.idBytes, 8);
    writeAll(this.documents, row); writeAll(this.identities, bytes); this.idBytes += bytes.length;
    this.count++; this.totalTokens += length;
  }
  close() {
    cleanupAll([() => closeOwned(this, 'documents'), () => closeOwned(this, 'identities')]);
  }
}
export function lengthFile(directory, cacheBytes = 256 * 1024) {
  const cache = new PageCache(cacheBytes), owned = { fd: openSync(join(directory, 'documents.bin'), 'r') };
  let size;
  try { size = fstatSync(owned.fd).size; }
  catch (error) { finishCleanup([() => closeOwned(owned, 'fd')], true); throw error; }
  return {
    read(ordinal) {
      const offset = ordinal * DOCUMENT_BYTES, page = Math.floor(offset / PAGE_BYTES), key = String(page);
      let bytes = cache.get(key);
      if (!bytes) { bytes = readAt(owned.fd, page * PAGE_BYTES, Math.min(PAGE_BYTES, size - page * PAGE_BYTES)); cache.set(key, bytes); }
      return bytes.readUInt32LE(offset % PAGE_BYTES);
    },
    close() { cleanupAll([() => cache.clear(), () => closeOwned(owned, 'fd')]); },
  };
}

/** Stream sorted term chunks. A term's bounds are finalized with one bounded reread. */
export class PagedIndexWriter {
  constructor(directory, { positions, analyzer, documents, totalTokens, provenance = {} }, readLength, onProgress = () => {}) {
    this.directory = directory; this.profile = { positions, analyzer, documents, totalTokens, provenance };
    this.readLength = readLength; this.onProgress = onProgress;
    try {
      this.postings = openSync(join(directory, 'postings.bin'), 'w+');
      this.blocks = openSync(join(directory, 'blocks.bin'), 'w+');
      this.lexicon = new LexiconWriter(directory);
    } catch (error) { finishCleanup([() => this.close()], true); throw error; }
    this.hash = createHash('sha256');
    this.postingOffset = 0; this.blockCount = 0; this.terms = 0;
  }
  add(term, entries, encoded) {
    if (term !== this.term) { this.finishTerm(); this.term = term; this.info = { df: 0, firstBlock: this.blockCount, blocks: 0 }; }
    encoded ??= encodePostingEntries(entries, 0, entries.length, this.profile.positions);
    const row = Buffer.alloc(BLOCK_BYTES);
    row.writeUInt32LE(entries[0].doc, 0); row.writeUInt32LE(entries[entries.length - 1].doc, 4);
    row.writeDoubleLE(this.postingOffset, 8); row.writeUInt32LE(encoded.page.length, 16); row.writeUInt32LE(entries.length, 20);
    row.writeUInt32LE(encoded.rawBytes, 36);
    writeAll(this.blocks, row); writeAll(this.postings, encoded.page); this.hash.update(encoded.page);
    this.blockCount++; this.postingOffset += encoded.page.length; this.info.df += entries.length; this.info.blocks++;
  }
  finishTerm() {
    if (this.term === undefined) return;
    const info = this.info, { documents, totalTokens, positions } = this.profile, average = totalTokens / documents;
    info.maxScore = 0; info.maxTitle = 0; info.maxBody = 0; info.minLength = 0xffffffff;
    for (let ordinal = info.firstBlock; ordinal < info.firstBlock + info.blocks; ordinal++) {
      const row = readAt(this.blocks, ordinal * BLOCK_BYTES, BLOCK_BYTES);
      const decoded = decodePage(readAt(this.postings, row.readDoubleLE(8), row.readUInt32LE(16)), positions);
      let maxScore = 0, maxTitle = 0, maxBody = 0, minLength = 0xffffffff;
      for (const entry of decoded.entries) {
        const length = this.readLength(entry.doc);
        maxTitle = Math.max(maxTitle, entry.counts[0]); maxBody = Math.max(maxBody, entry.counts[1]); minLength = Math.min(minLength, length);
        maxScore = Math.max(maxScore, scoreTerm(entry.counts, [1, 1], length, average, info.df, documents));
      }
      row.writeUInt32LE(maxTitle, 24); row.writeUInt32LE(maxBody, 28); row.writeUInt32LE(minLength, 32); row.writeDoubleLE(maxScore, 40);
      writeAll(this.blocks, row, ordinal * BLOCK_BYTES);
      info.maxScore = Math.max(info.maxScore, maxScore); info.maxTitle = Math.max(info.maxTitle, maxTitle);
      info.maxBody = Math.max(info.maxBody, maxBody); info.minLength = Math.min(info.minLength, minLength);
    }
    this.lexicon.add(this.term, info);
    if (++this.terms % 100000 === 0) this.onProgress({ terms: this.terms, blocks: this.blockCount, postingBytes: this.postingOffset });
  }
  finish(beforePublish = () => {}) {
    const publication = {}; let failed = false;
    try {
      this.finishTerm(); this.term = undefined;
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
