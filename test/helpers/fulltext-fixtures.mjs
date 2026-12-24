import { PagedBytes, DiskMetadata } from '../../src/fulltext/runtime/query-pages.mjs';
import { CompactTextReader } from '../../src/fulltext/runtime/paged-compact.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decodePage } from '../../src/fulltext/runtime/index.mjs';
import { DocumentWriter, PagedIndexWriter, assertUnpublishedOutput } from '../../src/fulltext/runtime/paged-build.mjs';
import { finishCleanup } from '../../src/fulltext/runtime/owned-resources.mjs';

// Helpers for finite, generated test indexes. No corpus files or command entry point.
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function memoryStore(files) {
  const reads = [];
  return {
    reads, sizes: Object.fromEntries([...files].map(([name, bytes]) => [name, bytes.length])),
    async read(name, position, length) {
      const source = files.get(name);
      assert(source && position >= 0 && length >= 0 && position + length <= source.length);
      const result = Buffer.allocUnsafeSlow(length); result.set(source.subarray(position, position + length));
      reads.push(name); return result;
    },
    close() {},
  };
}

export function writePagedIndex(index, readPage, directory, provenance = {}, onProgress = () => {}) {
  assertUnpublishedOutput(directory);
  const documents = new DocumentWriter(directory);
  let writer, failed = false;
  try {
    for (let doc = 0; doc < index.ids.length; doc++) documents.add(index.ids[doc], index.lengths[doc]);
    documents.finish();
    writer = new PagedIndexWriter(directory, { positions: index.positions, analyzer: index.analyzer,
      documents: index.ids.length, totalTokens: index.totalTokens, provenance }, doc => index.lengths[doc], onProgress);
    for (const [term, descriptor] of index.lexicon) for (const number of descriptor.chunks) {
      const page = readPage(number), decoded = decodePage(page, index.positions), entries = [];
      for (const entry of decoded.entries) entries.push({ doc: entry.doc, fields: index.positions ? entry.positions : entry.counts });
      writer.add(term, entries, { page, rawBytes: decoded.rawBytes });
    }
    return writer.finish();
  } catch (error) { failed = true; throw error; }
  finally { finishCleanup([() => documents.close(), () => writer?.close()], failed); }
}

export { pagedFiles } from '../../src/fulltext/runtime/paged-build.mjs';
/** Produce a real immutable generation through the packaged builder. */
export async function buildFixtureIndex(rows, scratchDirectory, options = {}) {
  const { buildFullTextIndex } = await import('../../dist/fulltext.js');
  const chunks = new Map();
  const manifest = await buildFullTextIndex(rows, {
    generation: 'fixture', scratchDirectory, getId: row => row.id,
    getFields: row => [row.title, row.body], compressPositions: true, ...options,
  }, { async write(_, name, offset, bytes) {
    if (!offset) chunks.set(name, []);
    chunks.get(name).push(Buffer.from(bytes));
  } });
  return { manifest, files: new Map([...chunks].map(([name, parts]) => [name, Buffer.concat(parts)])) };
}

// Use the builder's native pages to force tiny blocks for traversal stress.
class NativeBytes extends PagedBytes {
  documentPage(number, stats) { return this.page('documents.bin', number, stats); }
  documentLength(page, byteAt) { return page.readUInt32LE(byteAt); }
  documentIdentityBytes(page, byteAt, stats) {
    return this.range('identities.bin', page.readDoubleLE(byteAt + 8), page.readUInt32LE(byteAt + 4), stats);
  }
}
export class NativeFixtureReader extends CompactTextReader {
  createBytes(store, _, cache) { return new NativeBytes(store, cache); }
  createMetadata(manifest, bytes) { return new DiskMetadata(manifest, bytes); }
}




export function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}
export async function within(promise, label) {
  let timer;
  try {
    await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), 2000);
    })]);
  } finally { clearTimeout(timer); }
}
