import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ReorderingBudget } from './reordering-build-budget.mjs';
import { ReorderingInputs, ReorderingFiles, DescriptorSpool } from './reordering-build-io.mjs';
import { loadDocumentMirror } from './reordering-build-source.mjs';
import { NativeReorderingSource } from './reordering-native-build-source.mjs';
import { BPPermutation } from './bp-permutation-build.mjs';
import { ReorderingTermRows, writeReorderedPostings } from './reordering-postings-build.mjs';
import { writeReorderedMetadata } from './reordering-metadata-build.mjs';
import { ReorderingBoundedPositions, BOUNDED_POSITION_FORMAT } from './reordering-position-build.mjs';
import { writeRemappedDocuments } from './remapped-document-build.mjs';
import { REMAPPED_DOCUMENT_FILES } from './compact-original-identities.mjs';
import { encodePackedDocumentLengths, readPackedDocumentLengthHeader, decodePackedDocumentLengthPage,
  PACKED_DOCUMENT_LENGTH_FILE, PACKED_DOCUMENT_LENGTH_ENCODING,
  PACKED_DOCUMENT_LENGTH_ROWS } from './packed-document-lengths-codec.mjs';
import { DOCUMENT_LENGTH_FILE, createDocumentLengthWriter } from './repack-document-groups.mjs';
import { repackPositionPages, positionPageLayout } from './repack-position-pages.mjs';
import { fileByteStore } from './paged-storage.mjs';
import { cleanupAll } from './owned-resources.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const INPUT_FILES = Object.freeze({
  nativeLexicon: 'lexicon.bin', nativeTerms: 'terms.bin', nativeBlocks: 'blocks.bin',
  nativePostings: 'postings.bin', nativeDocuments: 'documents.bin', nativeIdentities: 'identities.bin',
});
export const REMAPPED_INDEX_FILES = Object.freeze([
  'metadata.pages', 'metadata.offsets', 'postings.heads', 'postings.positions', 'scores.bin',
  ...REMAPPED_DOCUMENT_FILES, PACKED_DOCUMENT_LENGTH_FILE,
]);

/** Source pins and scalar bounds come from this build's closed spill output.
 * The posting writer already hashed its complete stream while producing it. */
async function inspectSource(inputs, source, check) {
  const expected = { documents: source.documents, vocabulary: source.vocabulary, blocks: source.blocks,
    postingRows: 0, positions: source.totalTokens, identityBytes: inputs.sizes.nativeIdentities,
    maximumDocumentLength: 0, maximumIdentityBytes: 0, maximumBlockPositions: 0 };
  const sourceFiles = {};
  let maximumInputBlockBytes = 0;
  for (const [name, file] of Object.entries(INPUT_FILES)) {
    const bytes = inputs.sizes[name];
    assert(bytes === source.files[file], 'Closed spill source extent differs');
    if (name === 'nativePostings') {
      sourceFiles[file] = { bytes, sha256: source.postingsSha256 }; continue;
    }
    const stride = name === 'nativeBlocks' ? 48 : name === 'nativeDocuments' ? 16 : 1;
    const chunk = Math.floor(65536 / stride) * stride, digest = createHash('sha256');
    for (let at = 0; at < bytes; at += chunk) {
      check(); const view = inputs.read(name, at, Math.min(chunk, bytes - at)); digest.update(view);
      if (name === 'nativeBlocks') for (let row = 0; row < view.length; row += 48) {
        expected.postingRows += view.readUInt32LE(row + 20);
        maximumInputBlockBytes = Math.max(maximumInputBlockBytes, view.readUInt32LE(row + 16));
      }
      if (name === 'nativeDocuments') for (let row = 0; row < view.length; row += 16) {
        expected.maximumDocumentLength = Math.max(expected.maximumDocumentLength, view.readUInt32LE(row));
        expected.maximumIdentityBytes = Math.max(expected.maximumIdentityBytes, view.readUInt32LE(row + 4));
      }
      if (at % (chunk * 16) === 0) { await nextTurn(); check(); }
    }
    sourceFiles[file] = { bytes, sha256: digest.digest('hex') };
  }
  expected.maximumBlockPositions = Math.min(expected.positions, 256 * expected.maximumDocumentLength);
  return { expected, proof: { sourceFiles }, maximumInputBlockBytes };
}

async function writeLengths({ mirror, permutation, files, budget, persistDocumentLengths, check }) {
  const documents = permutation.newToOld.length;
  budget.claim('packed-length-wire', 32 + 4 * (Math.ceil(documents / 512) + 1) + 6 * documents);
  let lengths, packed, raw;
  try {
    lengths = budget.u32('packed-length-order', documents);
    if (persistDocumentLengths)
      raw = createDocumentLengthWriter({ documents, write: bytes => files.write(DOCUMENT_LENGTH_FILE, bytes), check });
    for (let ordinal = 0; ordinal < documents; ordinal++) {
      const length = mirror.lengths[permutation.newToOld[ordinal]];
      lengths[ordinal] = length; raw?.append(length);
      if ((ordinal & 65535) === 65535) { await nextTurn(); check(); }
    }
    check(); packed = encodePackedDocumentLengths(lengths);
    const shape = readPackedDocumentLengthHeader(packed.subarray(0, 32), documents, packed.length);
    const decoded = Buffer.allocUnsafeSlow(PACKED_DOCUMENT_LENGTH_ROWS * 4);
    for (let page = 0; page < shape.pages; page++) {
      check(); const first = page * PACKED_DOCUMENT_LENGTH_ROWS;
      const rows = Math.min(PACKED_DOCUMENT_LENGTH_ROWS, documents - first);
      const start = packed.readUInt32LE(32 + page * 4), end = packed.readUInt32LE(36 + page * 4);
      decodePackedDocumentLengthPage(packed.subarray(start, end), rows, decoded);
      for (let row = 0; row < rows; row++)
        assert(decoded.readUInt32LE(row * 4) === lengths[first + row], 'Packed length projection differs');
      if ((page & 127) === 127) { await nextTurn(); check(); }
    }
    files.write(PACKED_DOCUMENT_LENGTH_FILE, packed);
    return raw?.finish();
  } finally {
    raw?.close(); lengths = packed = undefined;
    if (budget.owners.has('packed-length-order')) budget.release('packed-length-order');
    budget.release('packed-length-wire');
  }
}

/** Convert one owned spill generation directly to the current remapped format.
 * All source and final files stay inside the public builder's private scratch
 * child; the public asynchronous sink is reached only after this owner closes. */
export async function repackRemappedIndex({ source, sourceManifestSha256, inputDirectory,
  outputDirectory, workspaceDirectory, limits, reorderingBytes, persistDocumentLengths,
  compressPositions, check }) {
  const budget = new ReorderingBudget(reorderingBytes);
  let inputs, sourceReader, mirror, ordering, termRows, positionWriter, spool, files, positionStore;
  let failed = false, result;
  try {
    budget.claim('input-slabs', Object.keys(INPUT_FILES).length * 65536);
    const paths = {};
    for (const [name, file] of Object.entries(INPUT_FILES)) paths[name] = join(inputDirectory, file);
    inputs = new ReorderingInputs(paths, Math.max(65536, limits.maximumInputGroupBytes));
    const { expected, proof, maximumInputBlockBytes } = await inspectSource(inputs, source, check);
    // Two reordered block projections, the original position payload, source
    // inflation/decoding, and fixed bounded I/O/codec scratch. Native zlib memory
    // and process GC are explicitly outside this backing-workspace budget.
    budget.claim('codec-workspace', 2 * 1024 * 1024 + 12 * expected.maximumBlockPositions +
      6 * limits.maximumInputRawBytes + 2 * maximumInputBlockBytes);
    sourceReader = new NativeReorderingSource(inputs, source, proof, expected, limits, check);
    mirror = await loadDocumentMirror(inputs, source, proof, expected, budget, check);
    ordering = new BPPermutation(source.documents, expected.postingRows, budget, check);
    await ordering.build(sourceReader);
    const permutation = await ordering.finish();
    const names = persistDocumentLengths ? [...REMAPPED_INDEX_FILES, DOCUMENT_LENGTH_FILE] : REMAPPED_INDEX_FILES;
    files = new ReorderingFiles(outputDirectory, names, budget);
    spool = new DescriptorSpool(join(workspaceDirectory, 'descriptors.tmp'), source.blocks, budget);
    termRows = new ReorderingTermRows(expected, budget, check);
    positionWriter = new ReorderingBoundedPositions(budget, expected.maximumBlockPositions, check);
    const postings = await writeReorderedPostings({
      source: sourceReader, termRows, permutation, mirror, files, spool, check, positionWriter,
    });
    termRows.close(); termRows = undefined;
    positionWriter.close(); positionWriter = undefined;
    sourceReader.close(); sourceReader = undefined;
    const template = { identityEncoding: 'json-string-v1', positions: true, integerBlock: 128,
      postingRows: 256, blockGroupRows: 128, pages: { maximumDecodedBytes: 8192, directorySlotBytes: 16 },
      vocabulary: source.vocabulary, blocks: source.blocks, rootPage: source.rootPage,
      lexiconPages: source.lexiconPages, sourceManifestSha256 };
    const metadata = await writeReorderedMetadata({ inputs, original: template, spool, files,
      postings, limits, budget, check, nativeMetadata: { source, proof } });
    spool.close(); spool = undefined;
    const documents = await writeRemappedDocuments({ mirror, permutation, files, budget, check });
    const documentLengths = await writeLengths({ mirror, permutation, files, budget, persistDocumentLengths, check });
    const logicalPositions = files.pin('postings.positions');
    let conversion;
    if (compressPositions) {
      const logicalDirectory = join(workspaceDirectory, 'logical-positions');
      files.moveStream('postings.positions', logicalDirectory);
      positionStore = fileByteStore(logicalDirectory, ['postings.positions']);
      conversion = await repackPositionPages({ store: positionStore, pin: logicalPositions,
        firstSlot: files.size('metadata.offsets') / 16, write: (name, bytes) => files.write(name, bytes),
        maximumInputBytes: logicalPositions.bytes, check });
      positionStore.close(); positionStore = undefined;
    }
    const pins = files.pins(); files.finish(); files = undefined;
    if (documentLengths)
      assert(documentLengths.file.bytes === pins[DOCUMENT_LENGTH_FILE].bytes &&
        documentLengths.file.sha256 === pins[DOCUMENT_LENGTH_FILE].sha256, 'Raw length preparation pin differs');
    const firstSlot = conversion?.profile.firstSlot ?? pins['metadata.offsets'].bytes / 16;
    for (const [name, decodedBytes] of [['documents.bin', source.documents * 16], ['identities.bin', expected.identityBytes]])
      metadata.metadata.push({ name, virtual: true, firstSlot, pageCount: 0, decodedBytes, storedBytes: 0 });
    const layout = { ...template, format: BOUNDED_POSITION_FORMAT, documents: source.documents,
      payload: pins['metadata.pages'], directory: pins['metadata.offsets'], metadata: metadata.metadata,
      streams: { heads: pins['postings.heads'], positions: logicalPositions },
      scores: { ...metadata.scoreManifest, file: pins['scores.bin'] },
      remappedDocuments: { ...documents.remappedDocuments,
        lengths: { encoding: PACKED_DOCUMENT_LENGTH_ENCODING, file: pins[PACKED_DOCUMENT_LENGTH_FILE] } },
      ...(documentLengths ? { documentLengths } : {}) };
    result = { manifest: conversion ? positionPageLayout(layout, conversion, pins) : layout, files: pins, names };
  } catch (error) { failed = true; throw error; }
  finally {
    let cleanupError;
    try { cleanupAll([() => positionStore?.close(), () => files?.close(), () => termRows?.close(),
      () => positionWriter?.close(), () => spool?.close(), () => ordering?.close(), () => mirror?.close(),
      () => sourceReader?.close(), () => inputs?.close()]); }
    catch (error) { cleanupError = error; }
    for (const name of ['codec-workspace', 'input-slabs']) if (budget.owners.has(name)) budget.release(name);
    if (!failed && cleanupError) throw cleanupError;
  }
  check(); return result;
}
