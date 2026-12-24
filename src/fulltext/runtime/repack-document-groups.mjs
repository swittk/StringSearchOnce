import { createHash } from 'node:crypto';
import { repackPositionPages, positionPageLayout } from './repack-position-pages.mjs';
import { deflateRawSync } from 'node:zlib';
import { HybridBytes } from './hybrid-storage.mjs';
import { HYBRID_FORMAT } from './hybrid-descriptors.mjs';
import { PageCache } from './paged-storage.mjs';
import { finishCleanup } from './owned-resources.mjs';
import { DOCUMENT_GROUP_FORMAT, DOCUMENT_GROUP_FILES, documentHeader,
  groupLayout, writeDocumentSlot, assert, safe } from './document-groups-codec.mjs';

export const BASE_GROUP_FILES = ['metadata.pages', 'metadata.offsets', 'postings.heads', 'postings.positions', 'scores.bin'];
export const GROUP_INDEX_FILES = [...BASE_GROUP_FILES, ...DOCUMENT_GROUP_FILES];
const hash = () => createHash('sha256');
const digest = bytes => hash().update(bytes).digest('hex');
const stats = () => ({ readCalls: 0, bytes: 0, metadataPages: 0, cacheHits: 0 });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

export const DOCUMENT_LENGTH_FILE = 'document-lengths.u16';
export const DOCUMENT_LENGTH_ENCODING = 'uint16-le-65535-overflow';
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
  let buffer = Buffer.allocUnsafeSlow(DOCUMENT_LENGTH_CHUNK_BYTES), digest = hash(), at = 0, rows = 0;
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
function boundLimits(limits) {
  for (const key of ['maximumDocuments', 'maximumInputFileBytes', 'maximumOutputFileBytes'])
    assert(Number.isSafeInteger(limits?.[key]) && limits[key] >= 64, 'Explicit document conversion task bounds required');
}
function pinnedJson(bytes, pin, label) {
  assert(bytes.length <= 65536 && pin?.bytes === bytes.length && pin.sha256 === digest(bytes),
    label + ' authority differs');
  return JSON.parse(bytes.toString());
}
function basePins(manifest) {
  return { 'metadata.pages': manifest.payload, 'metadata.offsets': manifest.directory,
    'postings.heads': manifest.streams.heads, 'postings.positions': manifest.streams.positions,
    'scores.bin': manifest.scores.file };
}
export async function hashFile(store, name, pin, maximumBytes, check, consume) {
  assert(pin && Number.isSafeInteger(pin.bytes) && pin.bytes >= 0 && pin.bytes <= maximumBytes &&
    /^[a-f0-9]{64}$/.test(pin.sha256) && store.sizes[name] === pin.bytes,
  'Document conversion input file authority differs');
  const h = hash(); let chunks = 0;
  for (let at = 0; at < pin.bytes; at += 65536) {
    check();
    const bytes = await store.read(name, at, Math.min(65536, pin.bytes - at));
    assert(bytes.length === Math.min(65536, pin.bytes - at), 'Incomplete document conversion input');
    h.update(bytes); if (consume) consume(bytes);
    if (++chunks % 128 === 0) { await nextTurn(); check(); }
  }
  assert(h.digest('hex') === pin.sha256, 'Document conversion input hash differs');
}
/** Preparation owns only a bounded cache and scalar inventory. All input file
 * and manifest authorities are checked before output construction begins. */
export async function prepareDocumentRepack({
  sourceManifestBytes, baseManifestBytes, baseProofBytes, inputPins, store, limits, check = () => {},
}) {
  boundLimits(limits);
  const source = pinnedJson(sourceManifestBytes, inputPins?.sourceManifest, 'Source manifest');
  const manifest = pinnedJson(baseManifestBytes, inputPins?.baseManifest, 'Base manifest');
  const proof = pinnedJson(baseProofBytes, inputPins?.baseProof, 'Base proof');
  assert(manifest.format === HYBRID_FORMAT && manifest.positionPages === undefined &&
    source.identityEncoding === 'json-string-v1' &&
    manifest.sourceManifestSha256 === inputPins.sourceManifest.sha256 &&
    proof.sourceManifestSha256 === inputPins.sourceManifest.sha256 &&
    source.documents <= limits.maximumDocuments &&
    Number.isSafeInteger(source.documents) && source.documents >= 0 &&
    source.blocks === manifest.blocks && source.positions === manifest.positions,
  'Document conversion generation differs');
  const documents = safe(source.documents * 16, 'Document source extent exceeds safe integer');
  const identityBytes = safe(source.files['identities.bin'], 'Identity source extent exceeds safe integer');
  const pins = basePins(manifest);
  for (const name of BASE_GROUP_FILES) {
    assert(proof.files?.[name]?.bytes === pins[name].bytes &&
      proof.files[name].sha256 === pins[name].sha256, 'Base proof file authority differs');
    await hashFile(store, name, pins[name], limits.maximumInputFileBytes, check);
  }
  assert(proof.sourceFiles?.['documents.bin']?.bytes === documents &&
    proof.sourceFiles?.['identities.bin']?.bytes === identityBytes &&
    source.files['documents.bin'] === documents, 'Original document proof extent differs');
  const cache = new PageCache(256 * 1024), reader = new HybridBytes(store, manifest, cache), reads = stats();
  const rowHash = hash();
  const inventory = { documents: source.documents, groups: Math.ceil(source.documents / 512),
    inlineGroups: 0, referencedGroups: 0, inlineRows: 0, referencedRows: 0,
    inlineIdentityBytes: 0, overflowBytes: 0, width2Groups: 0, width4Groups: 0,
    maximumLength: 0, maximumInlineBytes: 0, maximumIdentityBytes: 0,
    maximumBorrowedBackingBytes: 0, sourceCachePeakBytes: 0 };
  let canonical = true, expected = 0, failed = false;
  try {
    for (let number = 0; number < inventory.groups; number++) {
      check();
      const rows = await reader.page('documents.bin', number, reads);
      const count = Math.min(512, source.documents - number * 512);
      assert(rows.length === count * 16, 'Original document page extent differs');
      rowHash.update(rows);
      inventory.maximumBorrowedBackingBytes = Math.max(inventory.maximumBorrowedBackingBytes, rows.buffer.byteLength);
      for (let row = 0; row < count; row++) {
        const at = row * 16, idBytes = rows.readUInt32LE(at + 4), offset = rows.readDoubleLE(at + 8);
        assert(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(offset + idBytes) &&
          offset + idBytes <= identityBytes, 'Original identity range outside source');
        if (offset !== expected || idBytes < 2) canonical = false;
        expected = safe(expected + idBytes, 'Original cumulative identity extent exceeds safe integer');
        inventory.maximumLength = Math.max(inventory.maximumLength, rows.readUInt32LE(at));
        inventory.maximumIdentityBytes = Math.max(inventory.maximumIdentityBytes, idBytes);
      }
      const layout = groupLayout(rows);
      if (layout.inline) {
        inventory.inlineGroups++; inventory.inlineRows += count;
        inventory.inlineIdentityBytes += layout.ids;
        inventory[layout.width === 2 ? 'width2Groups' : 'width4Groups']++;
        inventory.maximumInlineBytes = Math.max(inventory.maximumInlineBytes, layout.bytes);
      } else {
        inventory.referencedGroups++; inventory.referencedRows += count; inventory.overflowBytes += layout.ids;
      }
      inventory.sourceCachePeakBytes = Math.max(inventory.sourceCachePeakBytes, cache.retained);
      if ((number & 31) === 31) { await nextTurn(); check(); }
    }
    if (expected !== identityBytes) canonical = false;
    assert(rowHash.digest('hex') === proof.sourceFiles['documents.bin'].sha256,
      'Original logical document hash differs');
  } catch (error) { failed = true; throw error; }
  finally { finishCleanup([() => reader.clear()], failed); }
  return { source, manifest, proof, inputPins, pins, inventory, identityBytes,
    mode: canonical ? 'groups' : 'legacy',
    reason: canonical ? 'complete canonical identity coverage' : 'noncanonical identity coverage; preserve complete legacy generation',
    preparation: { stats: reads, transport: { ...reader.transport },
      cacheBudgetBytes: cache.maxBytes, cacheRetainedAfterClear: cache.retained,
      additionalRetainedBufferBytes: 0 } };
}
/** The sink consumes each view synchronously. No output is published here.
 * Task limits bound conversion only; runtime long-ID support is unchanged. */
export async function repackDocumentGroups({ plan, store, sink, limits,
  persistDocumentLengths = false, compressPositions = false, check = () => {} }) {
  boundLimits(limits);
  assert(typeof persistDocumentLengths === 'boolean', 'Invalid document length stream option');
  const names = plan.mode === 'groups'
    ? (persistDocumentLengths ? [...GROUP_INDEX_FILES, DOCUMENT_LENGTH_FILE] : GROUP_INDEX_FILES) : BASE_GROUP_FILES;
  if (plan.mode === 'groups' && persistDocumentLengths)
    assert(safe(plan.source.documents * 2, 'Document length stream extent exceeds safe integer') <= limits.maximumOutputFileBytes,
      'Document length stream exceeds task file bound');
  const states = Object.fromEntries(names.map(name => [name, { bytes: 0, hash: hash() }]));
  const write = (name, bytes) => {
    const out = states[name];
    assert(out && out.bytes + bytes.length <= limits.maximumOutputFileBytes,
      'Document conversion output exceeds task file bound');
    out.hash.update(bytes); out.bytes += bytes.length; sink.write(name, bytes);
  };
  let positionPages;
  const copyFile = async name => {
    if (name === 'postings.positions' && compressPositions) {
      positionPages = await repackPositionPages({ store, pin: plan.pins[name],
        firstSlot: states['metadata.offsets'].bytes / 16, write,
        maximumInputBytes: limits.maximumInputFileBytes, check });
    } else {
      await hashFile(store, name, plan.pins[name], limits.maximumInputFileBytes, check, bytes => write(name, bytes));
    }
  };
  const positionProof = files => positionPages ? {
    positionPages: positionPages.inventory,
    physicalOutputBytes: Object.values(files).reduce((sum, file) => sum + file.bytes, 0),
  } : {};
  if (plan.mode === 'legacy') {
    for (const name of names) await copyFile(name);
    const files = Object.fromEntries(names.map(name => [name, { bytes: states[name].bytes, sha256: states[name].hash.digest('hex') }]));
    const unchangedFiles = positionPages ? Object.fromEntries(names
      .filter(name => name !== 'postings.positions' && name !== 'metadata.offsets').map(name => [name, files[name]])) : files;
    return { manifest: positionPages ? positionPageLayout(plan.manifest, positionPages, files) : plan.manifest,
      report: { format: 'document-group-repack-proof-1', mode: 'legacy',
      reason: plan.reason, inputPins: plan.inputPins, sourceFiles: plan.proof.sourceFiles, files,
      ...positionProof(files),
      originalDocumentSha256: plan.proof.sourceFiles['documents.bin'].sha256,
      originalIdentitySha256: plan.proof.sourceFiles['identities.bin'].sha256,
      unchangedFiles, preparation: plan.preparation, limits,
      buildOwnerReleasedBeforeReturn: true, activeBuildBackingBytes: 0 } };
  }
  const groupManifest = { version: 1, groupRows: 512, maximumWireBytes: 8192,
    maximumFrameBytes: 8224, documents: plan.source.documents,
    identityBytes: plan.identityBytes, overflowBytes: plan.inventory.overflowBytes };
  for (let kind = 0; kind < DOCUMENT_GROUP_FILES.length; kind++)
    write(DOCUMENT_GROUP_FILES[kind], documentHeader(kind, groupManifest));
  const cache = new PageCache(256 * 1024), reader = new HybridBytes(store, plan.manifest, cache), reads = stats();
  const metadata = [], commonHash = hash(), overflow = Buffer.allocUnsafeSlow(8192);
  let overflowAt = 0, overflowWritten = 0, failed = false, result, lengthWriter;
  const encodedPage = (raw, payload, directory) => {
    const zipped = deflateRawSync(raw, { level: 6 }), compressed = zipped.length < raw.length;
    const stored = compressed ? zipped : raw, at = states[payload].bytes;
    write(payload, stored);
    const slot = Buffer.allocUnsafeSlow(16);
    slot.writeBigUInt64LE(BigInt(at)); slot.writeUInt32LE(stored.length, 8);
    slot.writeUInt32LE((raw.length | (compressed ? 0x80000000 : 0)) >>> 0, 12);
    write(directory, slot);
  };
  const flushOverflow = () => {
    if (overflowAt) {
      encodedPage(overflow.subarray(0, overflowAt), DOCUMENT_GROUP_FILES[3], DOCUMENT_GROUP_FILES[2]);
      overflowAt = 0;
    }
  };
  const copyIdentity = async (position, length, consume) => {
    let copied = 0;
    while (copied < length) {
      check();
      const at = position + copied, page = await reader.page('identities.bin', Math.floor(at / 8192), reads);
      const start = at % 8192, count = Math.min(page.length - start, length - copied);
      assert(count > 0, 'Original identity read made no progress');
      consume(page.subarray(start, start + count)); copied += count;
    }
  };
  try {
    if (persistDocumentLengths)
      lengthWriter = createDocumentLengthWriter({ documents: plan.source.documents,
        write: bytes => write(DOCUMENT_LENGTH_FILE, bytes), check });
    // Retain the exact encoded bytes of all non-document metadata. Only their
    // physical payload offsets change; no block/lexicon codec is reimplemented.
    for (const section of plan.manifest.metadata) {
      if (section.name === 'documents.bin' || section.name === 'identities.bin') continue;
      const record = { ...section, firstSlot: states['metadata.offsets'].bytes / 16 };
      let storedBytes = 0, decodedBytes = 0;
      for (let number = 0; number < section.pageCount; number++) {
        check();
        const at = (section.firstSlot + number) * 16;
        const page = await reader.page('metadata.offsets', Math.floor(at / 8192), reads), within = at % 8192;
        assert(within + 16 <= page.length, 'Truncated base metadata slot');
        const position = safe(Number(page.readBigUInt64LE(within)), 'Base metadata offset exceeds safe integer');
        const length = page.readUInt32LE(within + 8), word = page.readUInt32LE(within + 12);
        const raw = word & 0x7fffffff, codec = word >>> 31;
        assert(raw > 0 && raw <= 8192 && length > 0 &&
          position + length <= plan.pins['metadata.pages'].bytes &&
          (codec ? length < raw : length === raw), 'Invalid base metadata extent');
        const bytes = await store.read('metadata.pages', position, length);
        assert(bytes.length === length, 'Incomplete base metadata payload');
        const slot = Buffer.allocUnsafeSlow(16);
        slot.writeBigUInt64LE(BigInt(states['metadata.pages'].bytes));
        slot.writeUInt32LE(length, 8); slot.writeUInt32LE(word, 12);
        write('metadata.pages', bytes); write('metadata.offsets', slot); commonHash.update(bytes);
        storedBytes += length; decodedBytes += raw;
        if ((number & 127) === 127) { await nextTurn(); check(); }
      }
      assert(storedBytes === section.storedBytes && decodedBytes === section.decodedBytes,
        'Base metadata section inventory differs');
      metadata.push(record);
    }
    const documentHash = hash(), identityHash = hash();
    for (let number = 0; number < plan.inventory.groups; number++) {
      check();
      const records = await reader.page('documents.bin', number, reads), layout = groupLayout(records);
      const firstIdentity = records.readDoubleLE(8), overflowBase = overflowWritten;
      documentHash.update(records);
      if (lengthWriter)
        for (let row = 0; row < layout.count; row++) lengthWriter.append(records.readUInt32LE(row * 16));
      let raw, mode;
      if (layout.inline) {
        raw = Buffer.allocUnsafeSlow(layout.bytes); mode = layout.width;
        const endpoints = layout.count * mode, idsAt = endpoints + 2 * (layout.count + 1);
        let endpoint = 0;
        raw.writeUInt16LE(0, endpoints);
        for (let row = 0; row < layout.count; row++) {
          const value = records.readUInt32LE(row * 16);
          if (mode === 2) raw.writeUInt16LE(value, row * 2); else raw.writeUInt32LE(value, row * 4);
          endpoint += records.readUInt32LE(row * 16 + 4);
          raw.writeUInt16LE(endpoint, endpoints + (row + 1) * 2);
        }
        let copied = 0;
        await copyIdentity(firstIdentity, layout.ids, bytes => {
          bytes.copy(raw, idsAt + copied); identityHash.update(bytes); copied += bytes.length;
        });
        assert(copied === layout.ids, 'Inline identity copy differs');
      } else {
        // Copy before awaited identity reads can evict its source cache slab.
        raw = Buffer.allocUnsafeSlow(records.length); records.copy(raw); mode = 0;
        await copyIdentity(firstIdentity, layout.ids, bytes => {
          identityHash.update(bytes);
          let at = 0;
          while (at < bytes.length) {
            const count = Math.min(bytes.length - at, 8192 - overflowAt);
            bytes.copy(overflow, overflowAt, at, at + count); at += count;
            overflowAt += count; overflowWritten += count;
            if (overflowAt === 8192) flushOverflow();
          }
        });
      }
      const zipped = deflateRawSync(raw, { level: 6 }), compressed = zipped.length < raw.length;
      const stored = compressed ? zipped : raw;
      write(DOCUMENT_GROUP_FILES[0], writeDocumentSlot({ offset: states[DOCUMENT_GROUP_FILES[1]].bytes,
        stored: stored.length, raw: raw.length, codec: Number(compressed), mode, firstIdentity,
        overflow: mode ? 0 : overflowBase }));
      write(DOCUMENT_GROUP_FILES[1], stored);
      if ((number & 31) === 31) { await nextTurn(); check(); }
    }
    const documentLengths = lengthWriter?.finish();
    flushOverflow();
    assert(overflowWritten === plan.inventory.overflowBytes, 'Overflow inventory differs');
    assert(documentHash.digest('hex') === plan.proof.sourceFiles['documents.bin'].sha256 &&
      identityHash.digest('hex') === plan.proof.sourceFiles['identities.bin'].sha256,
    'Document conversion logical input hashes differ');
    for (const name of ['postings.heads', 'postings.positions', 'scores.bin']) await copyFile(name);
    const files = Object.fromEntries(names.map(name => [name, { bytes: states[name].bytes, sha256: states[name].hash.digest('hex') }]));
    if (documentLengths)
      assert(files[DOCUMENT_LENGTH_FILE].bytes === documentLengths.file.bytes &&
        files[DOCUMENT_LENGTH_FILE].sha256 === documentLengths.file.sha256, 'Document length stream output differs');
    for (const [name, decodedBytes] of [['documents.bin', plan.source.documents * 16], ['identities.bin', plan.identityBytes]])
      metadata.push({ name, virtual: true,
        firstSlot: positionPages?.profile.firstSlot ?? files['metadata.offsets'].bytes / 16,
        pageCount: 0, decodedBytes, storedBytes: 0 });
    Object.assign(groupManifest, { directory: files[DOCUMENT_GROUP_FILES[0]], payload: files[DOCUMENT_GROUP_FILES[1]],
      overflowDirectory: files[DOCUMENT_GROUP_FILES[2]], overflowPayload: files[DOCUMENT_GROUP_FILES[3]] });
    const layout = { ...plan.manifest, format: DOCUMENT_GROUP_FORMAT, documents: plan.source.documents,
      payload: files['metadata.pages'], directory: files['metadata.offsets'], metadata, documentGroups: groupManifest,
      ...(documentLengths ? { documentLengths } : {}) };
    result = { manifest: positionPages ? positionPageLayout(layout, positionPages, files) : layout,
      report: { format: 'document-group-repack-proof-1', mode: 'groups', reason: plan.reason,
        inputPins: plan.inputPins, sourceFiles: plan.proof.sourceFiles, baseFiles: plan.pins, files,
        ...positionProof(files),
        ...(documentLengths ? { documentLengths: { ...documentLengths, documents: plan.source.documents,
          sourceManifestSha256: plan.inputPins.sourceManifest.sha256,
          originalDocumentSha256: plan.proof.sourceFiles['documents.bin'].sha256 } } : {}),
        inventory: plan.inventory, originalDocumentSha256: plan.proof.sourceFiles['documents.bin'].sha256,
        originalIdentitySha256: plan.proof.sourceFiles['identities.bin'].sha256,
        unchangedFiles: Object.fromEntries((positionPages ? ['postings.heads', 'scores.bin'] :
          ['postings.heads', 'postings.positions', 'scores.bin']).map(name => [name, files[name]])),
        unchangedEncodedMetadataSha256: commonHash.digest('hex'),
        unchangedEncodedMetadataOrder: metadata.filter(x => !x.virtual).map(x => x.name),
        literalScores: plan.proof.literalScores, descriptorProjection: plan.proof.descriptorProjection,
        preparation: plan.preparation, conversionStats: reads, conversionTransport: { ...reader.transport },
        workspace: { sourceCacheBudgetBytes: cache.maxBytes, overflowScratchBytes: 8192,
          ...(documentLengths ? { documentLengthScratchBytes: DOCUMENT_LENGTH_CHUNK_BYTES } : {}),
          maximumWirePageBytes: 8192, maximumInputRequestBytes: 65536,
          maximumRecordStagingBytes: 8192, maximumInlineStagingBytes: 8192,
          compressionBackend: 'unchanged synchronous native DEFLATE; native workspace is not a measured RSS bound' },
        limits, buildOwnerReleasedBeforeReturn: true, activeBuildBackingBytes: 0 } };
    return result;
  } catch (error) { failed = true; throw error; }
  finally {
    finishCleanup([() => lengthWriter?.close(), () => reader.clear()], failed);
    if (result) result.report.sourceCacheRetainedAfterClear = cache.retained;
  }
}
