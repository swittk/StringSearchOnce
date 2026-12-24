import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { encodeLeaf, encodeBlockGroup, BLOCK_ROWS } from '../../src/fulltext/runtime/descriptor-codec.mjs';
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
export { BASE_GROUP_FILES as hybridFiles } from '../../src/fulltext/runtime/repack-document-groups.mjs';

export function compactFixture(files, manifest) {
  const chunks = [], slots = [], metadata = [], scratch = Buffer.allocUnsafeSlow(8192);
  let position = 0, pageCount = 0;
  for (const name of ['lexicon.bin', 'blocks.bin', 'terms.bin', 'documents.bin', 'identities.bin']) {
    const original = files.get(name), stride = name === 'blocks.bin' ? BLOCK_ROWS * 48 : 8192;
    const record = { name, firstSlot: pageCount, pageCount: 0 };
    for (let at = 0; at < original.length; at += stride) {
      const source = original.subarray(at, Math.min(at + stride, original.length));
      let raw = source;
      if (name === 'lexicon.bin' && source.readUInt32LE(0) === 0) raw = encodeLeaf(source, scratch);
      else if (name === 'blocks.bin') raw = encodeBlockGroup(source, at / 48, scratch);
      const zipped = deflateRawSync(raw, { level: 6 }), compressed = zipped.length < raw.length;
      const stored = Buffer.from(compressed ? zipped : raw), slot = Buffer.alloc(16);
      slot.writeBigUInt64LE(BigInt(position)); slot.writeUInt32LE(stored.length, 8);
      slot.writeUInt32LE((raw.length | (compressed ? 0x80000000 : 0)) >>> 0, 12);
      chunks.push(stored); slots.push(slot); position += stored.length; pageCount++; record.pageCount++;
    }
    metadata.push(record);
  }
  const payload = Buffer.concat(chunks), directory = Buffer.concat(slots);
  return {
    files: new Map([['metadata.pages', payload], ['metadata.offsets', directory], ['postings.bin', files.get('postings.bin')]]),
    manifest: {
      format: 'private-compact-fts-descriptors-1', identityEncoding: 'json-string-v1',
      pages: { maximumDecodedBytes: 8192, directorySlotBytes: 16 }, metadata,
      payload: { bytes: payload.length, sha256: sha256(payload) },
      directory: { bytes: directory.length, sha256: sha256(directory) },
      vocabulary: manifest.vocabulary, blocks: manifest.blocks,
      rootPage: manifest.rootPage, lexiconPages: manifest.lexiconPages,
    },
  };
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
