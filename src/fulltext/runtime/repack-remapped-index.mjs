import { writePackets } from './packet-build.mjs';
import { PACKET_FORMAT } from './packet-format.mjs';
import { TermPlan } from './term-plan.mjs';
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
import { encodePackedDocumentLengthPage, packedDocumentLengthDirectory, decodePackedDocumentLengthPage,
  PACKED_DOCUMENT_LENGTH_FILE, PACKED_DOCUMENT_LENGTH_ENCODING,
  PACKED_DOCUMENT_LENGTH_ROWS } from './packed-document-lengths-codec.mjs';
import { repackPositionPages, positionPageLayout } from './repack-position-pages.mjs';
import { fileByteStore } from './paged-storage.mjs';
import { cleanupAll } from './owned-resources.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
export const INPUT_FILES = Object.freeze({
  nativeLexicon: 'lexicon.bin', nativeTerms: 'terms.bin', nativeBlocks: 'blocks.bin',
  nativePostings: 'postings.bin', nativeDocuments: 'documents.bin', nativeIdentities: 'identities.bin',
});
export const REMAPPED_INDEX_FILES = Object.freeze([
  'metadata.pages', 'metadata.offsets', 'postings.heads', 'postings.positions', 'scores.bin',
  ...REMAPPED_DOCUMENT_FILES, PACKED_DOCUMENT_LENGTH_FILE,
]);

/** Source pins and scalar bounds come from this build's closed spill output.
 * The posting writer already hashed its complete stream while producing it. */
export async function inspectSource(inputs, source, check, plan) {
  const expected = { documents: source.documents, vocabulary: source.vocabulary, blocks: source.blocks,
    postingRows: 0, positions: source.totalTokens, identityBytes: inputs.sizes.nativeIdentities,
    maximumDocumentLength: 0, maximumIdentityBytes: 0, maximumBlockPositions: 0 };
  const sourceFiles = {};
  let maximumInputBlockBytes = 0;
  let previous = -1, runRows = 0, runPoints = 0, maximumRows = 0, maximumPoints = 0;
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
      if (plan && name === 'nativeLexicon') plan.observe(view);
      if (name === 'nativeBlocks') for (let row = 0; row < view.length; row += 48) {
        const count = view.readUInt32LE(row + 20);
        expected.postingRows += count;
        // A nonfinal block is full, and documents strictly increase across
        // blocks of one term. A run may contain consecutive complete terms,
        // but it never cuts one. Every varint consumes at least one byte.
        if (view.readUInt32LE(row) <= previous) runRows = runPoints = 0;
        previous = count === 256 ? view.readUInt32LE(row + 4) : source.documents;
        const points = view.readUInt32LE(row + 36) - 1 - 3 * count;
        assert(count > 0 && count <= 256 && points >= count, 'Invalid native block capacity');
        runRows += count;
        runPoints += points;
        maximumRows = Math.max(maximumRows, runRows);
        maximumPoints = Math.max(maximumPoints, runPoints);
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
  expected.termCapacity = {
    documents: Math.min(expected.documents, maximumRows),
    positions: Math.min(expected.positions, maximumPoints),
  };
  expected.maximumBlockPositions = source.positions === 'residues' ? 0
    : Math.min(expected.positions, 256 * expected.maximumDocumentLength);
  return { expected, proof: { sourceFiles }, maximumInputBlockBytes };
}

const DOCUMENT_LENGTH_FILE = 'document-lengths.u16';
const DOCUMENT_LENGTH_ENCODING = 'uint16-le-65535-overflow';
const DOCUMENT_LENGTH_CHUNK_BYTES = 65536;

/** Private bounded writer shared by conversion and guarded preparation.
 * write consumes each borrowed view synchronously. The caller owns output
 * cleanup and must close this writer if an append or its sink fails. */
export function createDocumentLengthWriter({ documents, write, check = () => {} }) {
  assert(Number.isSafeInteger(documents) && documents >= 0 &&
    Number.isSafeInteger(documents * 2) && typeof write === 'function' && typeof check === 'function',
  'Invalid document length stream writer');
  check();
  const bytes = documents * 2;
  let buffer = Buffer.allocUnsafeSlow(DOCUMENT_LENGTH_CHUNK_BYTES), digest = createHash('sha256'), at = 0, rows = 0;
  const close = () => { buffer = undefined; digest = undefined; at = 0; };
  const flush = () => {
    check();
    if (at) {
      const view = buffer.subarray(0, at);
      digest.update(view); write(view); at = 0;
    }
  };
  return {
    append(length) {
      assert(buffer && rows < documents && Number.isInteger(length) && length >= 0 && length <= 0xffffffff,
        'Invalid document length stream row');
      buffer.writeUInt16LE(Math.min(length, 65535), at); at += 2; rows++;
      if (at === buffer.length) flush();
    },
    finish() {
      try {
        assert(buffer && rows === documents, 'Document length stream row count differs');
        flush();
        return { encoding: DOCUMENT_LENGTH_ENCODING, file: { bytes, sha256: digest.digest('hex') } };
      } finally { close(); }
    },
    close,
  };
}

export async function writeLengths({ documents, length: lengthOf, files, budget, persistDocumentLengths, check }) {
  const rows = PACKED_DOCUMENT_LENGTH_ROWS, pages = Math.ceil(documents / rows), sizes = [];
  budget.claim('packed-length-wire', 32 + 12 * (pages + 1) + 10 * rows);
  let raw;
  try {
    if (persistDocumentLengths)
      raw = createDocumentLengthWriter({ documents, write: bytes => files.write(DOCUMENT_LENGTH_FILE, bytes), check });
    const encoded = Buffer.allocUnsafeSlow(6 * rows), decoded = Buffer.allocUnsafeSlow(4 * rows);
    // The directory comes first, so the first pass only measures the pages.
    for (let pass = 0; pass < 2; pass++) {
      for (let page = 0; page < pages; page++) {
        const first = page * rows, count = Math.min(rows, documents - first);
        const bytes = encodePackedDocumentLengthPage(encoded, first, count, lengthOf);
        if (!pass) sizes.push(bytes);
        else {
          decodePackedDocumentLengthPage(encoded.subarray(0, bytes), count, decoded);
          for (let row = 0; row < count; row++) {
            const length = lengthOf(first + row);
            assert(decoded.readUInt32LE(row * 4) === length, 'Packed length projection differs');
            raw?.append(length);
          }
          files.write(PACKED_DOCUMENT_LENGTH_FILE, encoded.subarray(0, bytes));
        }
        if ((page & 127) === 127) { await nextTurn(); check(); }
      }
      check();
      if (!pass) files.write(PACKED_DOCUMENT_LENGTH_FILE, packedDocumentLengthDirectory(documents, sizes));
    }
    return raw?.finish();
  } finally { raw?.close(); budget.release('packed-length-wire'); }
}

/** Convert one owned spill generation directly to the current remapped format.
 * All source and final files stay inside the public builder's private scratch
 * child; the public asynchronous sink is reached only after this owner closes. */
export async function repackRemappedIndex({ source, sourceManifestSha256, inputDirectory,
  outputDirectory, workspaceDirectory, limits, reorderingBytes, persistDocumentLengths,
  compressPositions, check, packetMode = false }) {
  const budget = new ReorderingBudget(reorderingBytes);
  let inputs, sourceReader, mirror, ordering, termRows, positionWriter, spool, files, positionStore;
  let failed = false, result;
  try {
    budget.claim('input-slabs', Object.keys(INPUT_FILES).length * 65536);
    const paths = {};
    for (const [name, file] of Object.entries(INPUT_FILES)) paths[name] = join(inputDirectory, file);
    inputs = new ReorderingInputs(paths, Math.max(65536, limits.maximumInputGroupBytes));
    const plan = packetMode && !compressPositions ? new TermPlan() : undefined;
    const { expected, proof, maximumInputBlockBytes } = await inspectSource(inputs, source, check, plan);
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
    const template = { identityEncoding: 'json-string-v1', positions: source.positions, integerBlock: 128,
      postingRows: 256, blockGroupRows: 128, pages: { maximumDecodedBytes: 8192, directorySlotBytes: 16 },
      vocabulary: source.vocabulary, blocks: source.blocks, rootPage: source.rootPage,
      lexiconPages: source.lexiconPages, sourceManifestSha256 };
    termRows = new ReorderingTermRows({ ...expected, ...expected.termCapacity }, budget, check, Boolean(plan));
    let metadata;
    if (plan) {
      metadata = await writePackets({ reader: sourceReader, termRows, permutation, mirror,
        length: doc => mirror.lengths[permutation.newToOld[doc]], files, workspaceDirectory, check, budget, plan });
      termRows.close(); termRows = undefined;
      sourceReader.close(); sourceReader = undefined;
    } else {
      spool = new DescriptorSpool(join(workspaceDirectory, 'descriptors.tmp'), source.blocks, budget);
      positionWriter = new ReorderingBoundedPositions(budget, expected.maximumBlockPositions, check);
      const postings = await writeReorderedPostings({
        source: sourceReader, termRows, permutation, mirror, files, spool, check, positionWriter,
      });
      termRows.close(); termRows = undefined;
      positionWriter.close(); positionWriter = undefined;
      sourceReader.close(); sourceReader = undefined;
      metadata = await writeReorderedMetadata({ inputs, original: template, spool, files,
        postings, limits, budget, check, nativeMetadata: { source, proof } });
      spool.close(); spool = undefined;
    }
    const documents = await writeRemappedDocuments({ mirror, permutation, files, budget, check });
    const documentLengths = await writeLengths({ documents: source.documents,
      length: ordinal => mirror.lengths[permutation.newToOld[ordinal]], files, budget, persistDocumentLengths, check });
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
    const firstSlot = plan ? 0 : conversion?.profile.firstSlot ?? pins['metadata.offsets'].bytes / 16;
    for (const [name, decodedBytes] of [['documents.bin', source.documents * 16], ['identities.bin', expected.identityBytes]])
      metadata.metadata.push({ name, virtual: true, firstSlot, pageCount: 0, decodedBytes, storedBytes: 0 });
    const layout = { ...template, documents: source.documents,
      ...(plan ? { format: PACKET_FORMAT, packet: metadata.packet } :
        { format: BOUNDED_POSITION_FORMAT }),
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
