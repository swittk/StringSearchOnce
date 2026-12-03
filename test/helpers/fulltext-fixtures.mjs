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
    documents.close();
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
