import { linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { FileSink, verifyPersisted } from './fulltext-file-output.mjs';
import { PageCache, fileByteStore } from '../../src/fulltext/runtime/paged-storage.mjs';
import { HybridBytes } from '../../src/fulltext/runtime/hybrid-storage.mjs';
import { createDocumentGroupBytes } from '../../src/fulltext/runtime/document-groups-reader.mjs';
import { DOCUMENT_GROUP_FORMAT, DOCUMENT_GROUP_FILES, assert } from '../../src/fulltext/runtime/document-groups-codec.mjs';
import { BASE_GROUP_FILES, GROUP_INDEX_FILES, prepareDocumentRepack, repackDocumentGroups } from '../../src/fulltext/runtime/repack-document-groups.mjs';
import { finishCleanup } from '../../src/fulltext/runtime/owned-resources.mjs';

const hash = () => createHash('sha256');
const stats = () => ({ readCalls: 0, bytes: 0, metadataPages: 0, cacheHits: 0 });
export function documentIndexFiles(manifest) {
  return manifest.format === DOCUMENT_GROUP_FORMAT ? GROUP_INDEX_FILES : BASE_GROUP_FILES;
}
/** Persisted validation uses the actual runtime owner after conversion has
 * returned. Input and output stores have independent fixed cache budgets. */
export async function verifyDocumentProjection(directory, result, plan, inputStore, check = () => {}) {
  assert(result.report.buildOwnerReleasedBeforeReturn === true &&
    result.report.activeBuildBackingBytes === 0, 'Document conversion owner survived');
  const cache = new PageCache(4 * 1024 * 1024), inputCache = new PageCache(4 * 1024 * 1024);
  let store, original, bytes, proof, failed = false;
  const reads = stats(), originalReads = stats();
  const documents = hash(), directIds = hash(), logicalIds = hash(), common = hash(), scores = hash();
  let rows = 0, groups = 0, identities = 0, commonPages = 0, descriptorRows = 0;
  let peakCacheBytes = 0, peakInputCacheBytes = 0;
  const observe = () => {
    peakCacheBytes = Math.max(peakCacheBytes, cache.retained);
    peakInputCacheBytes = Math.max(peakInputCacheBytes, inputCache.retained);
    assert(cache.retained <= cache.maxBytes && inputCache.retained <= inputCache.maxBytes,
      'Document projection cache budget differs');
  };
  try {
    store = fileByteStore(directory, documentIndexFiles(result.manifest));
    original = new HybridBytes(inputStore, plan.manifest, inputCache);
    bytes = createDocumentGroupBytes(store, result.manifest, cache);
    if (result.manifest.format === DOCUMENT_GROUP_FORMAT)
      await bytes.readHeaders(reads, bytes.cacheEpoch, cache.epoch);
    for (let number = 0; number < Math.ceil(plan.source.documents / 512); number++) {
      check();
      const direct = await bytes.documentPage(number, reads);
      const legacy = await bytes.page('documents.bin', number, reads);
      const expected = await original.page('documents.bin', number, originalReads);
      const count = Math.min(512, plan.source.documents - number * 512);
      bytes.assertDocumentRows(direct, count);
      assert(legacy.equals(expected), 'Persisted original document bytes differ');
      documents.update(legacy);
      for (let row = 0; row < count; row++) {
        assert(bytes.documentLength(direct, row * 16) === expected.readUInt32LE(row * 16),
          'Persisted direct document length differs');
        const pending = bytes.documentIdentityBytes(direct, row * 16, reads);
        const id = Buffer.isBuffer(pending) ? pending : await pending;
        assert(id.length === expected.readUInt32LE(row * 16 + 4), 'Persisted direct identity extent differs');
        directIds.update(id); rows++;
      }
      groups++; observe();
      if ((number & 31) === 31) { await new Promise(resolve => setImmediate(resolve)); check(); }
    }
    for (let at = 0; at < plan.identityBytes; at += 8192) {
      check();
      const page = await bytes.page('identities.bin', at / 8192, reads);
      const expected = await original.page('identities.bin', at / 8192, originalReads);
      assert(page.length === Math.min(8192, plan.identityBytes - at) && page.equals(expected),
        'Persisted original identity bytes differ');
      logicalIds.update(page); identities += page.length; observe();
    }
    const descriptorHash = hash();
    for (const section of plan.manifest.metadata) {
      if (section.name === 'documents.bin' || section.name === 'identities.bin') continue;
      for (let number = 0; number < section.pageCount; number++) {
        check();
        const actual = await bytes.page(section.name, number, reads);
        const expected = await original.page(section.name, number, originalReads);
        assert(actual.equals(expected), 'Persisted unchanged metadata projection differs');
        common.update(actual); commonPages++;
        if (section.name === 'blocks.bin') {
          const count = actual.readUInt32LE(4);
          assert(actual.length === 16 + count * 48, 'Persisted descriptor frame extent differs');
          descriptorHash.update(actual.subarray(16));
          for (let row = 0; row < count; row++) scores.update(actual.subarray(16 + row * 48 + 32, 16 + row * 48 + 40));
          descriptorRows += count;
        }
        observe();
        if ((number & 127) === 127) { await new Promise(resolve => setImmediate(resolve)); check(); }
      }
    }
    let positionProjection;
    if (result.manifest.positionPages) {
      const profile = result.manifest.positionPages, positions = hash();
      let logicalBytes = 0;
      for (let number = 0; number < profile.pageCount; number++) {
        check();
        const actual = await bytes.page('postings.positions', number, reads);
        const expected = await original.page('postings.positions', number, originalReads);
        assert(actual.equals(expected), 'Persisted logical position page differs');
        positions.update(actual); logicalBytes += actual.length; observe();
        if ((number & 127) === 127) { await new Promise(resolve => setImmediate(resolve)); check(); }
      }
      const sha256 = positions.digest('hex');
      assert(logicalBytes === plan.pins['postings.positions'].bytes &&
        logicalBytes === profile.logical.bytes && sha256 === profile.logical.sha256 &&
        sha256 === plan.pins['postings.positions'].sha256,
      'Persisted logical position projection differs');
      positionProjection = { pages: profile.pageCount, logicalBytes, sha256,
        physicalPositionBytes: store.sizes['postings.positions'], addedDirectoryBytes: profile.pageCount * 16 };
    }
    const documentSha256 = documents.digest('hex'), identitySha256 = logicalIds.digest('hex');
    const directIdentitySha256 = directIds.digest('hex'), literalScoreSha256 = scores.digest('hex');
    const descriptorProjectionSha256 = descriptorHash.digest('hex');
    assert(rows === plan.source.documents && identities === plan.identityBytes &&
      documentSha256 === plan.proof.sourceFiles['documents.bin'].sha256 &&
      identitySha256 === plan.proof.sourceFiles['identities.bin'].sha256 &&
      (plan.mode === 'legacy' || directIdentitySha256 === identitySha256),
    'Persisted document projection hash differs');
    assert(descriptorRows === plan.source.blocks &&
      literalScoreSha256 === plan.proof.literalScores.original &&
      descriptorProjectionSha256 === plan.proof.descriptorProjection.sha256,
    'Persisted score or descriptor projection differs');
    proof = { verified: true, mode: plan.mode, rows, groups, identities, documentSha256, identitySha256,
      directIdentitySha256, directIdentityHashMatchesPhysicalStream: directIdentitySha256 === identitySha256,
      commonPages, commonMetadataProjectionSha256: common.digest('hex'),
      descriptorRows, literalScoreSha256, descriptorProjectionSha256,
      ...(positionProjection ? { positionProjection } : {}),
      queryOwner: result.manifest.format === DOCUMENT_GROUP_FORMAT ? 'DocumentGroupBytes' : 'ResidentHybridBytes',
      cacheBudgetBytes: cache.maxBytes, inputCacheBudgetBytes: inputCache.maxBytes,
      peakCacheBytes, peakInputCacheBytes, peakScope: 'After each completed group or page',
      stats: reads, inputStats: originalReads, transport: { ...bytes.transport },
      documentTransport: bytes.documentSnapshot?.() ?? null,
      dictionaryTransport: { ...bytes.dictionaryTransport }, residentBeforeClear: bytes.residentSnapshot(),
      buildOwnerReleasedBeforeOpen: true, inputStoreRemainsCallerOwned: true };
    return proof;
  } catch (error) { failed = true; throw error; }
  finally {
    finishCleanup([() => bytes?.clear(), () => original?.clear(), () => store?.close()], failed);
    if (proof) {
      proof.cacheRetainedAfterClear = cache.retained; proof.inputCacheRetainedAfterClear = inputCache.retained;
      proof.residentAfterClear = bytes.residentSnapshot();
      proof.activeStoreSlabBytesAfterClose = store.allocationStats.activeSlabBytes;
      assert(cache.retained === 0 && inputCache.retained === 0 &&
        cache.reservedBytes === 0 && bytes.dictionaryTransport.activeFrames === 0 &&
        proof.residentAfterClear.activeLoads === 0 && proof.residentAfterClear.backingBytes === 0,
      'Document projection owner survived cleanup');
    }
  }
}
/** One deployable representation, atomic no-replace publication and exact
 * primary-error identity. The original immutable stores remain caller-owned. */
export async function repackDocumentGroupFiles(options) {
  const { directory, sourceManifestBytes, baseManifestBytes, baseProofBytes, store, limits,
    compressPositions = false, check = () => {} } = options;
  const plan = await prepareDocumentRepack(options);
  const names = plan.mode === 'groups' ? GROUP_INDEX_FILES : BASE_GROUP_FILES;
  const smallNames = ['manifest.json', 'source-manifest.json', 'base-manifest.json', 'base-proof.json', 'repack-proof.json'];
  const sink = new FileSink(directory, names, smallNames);
  let failed = false, published = false;
  try {
    const result = await repackDocumentGroups({ plan, store, sink, limits, compressPositions, check });
    sink.finishStreams();
    result.report.persisted = verifyPersisted(directory, result.report.files, check);
    result.report.persistedProjection = await verifyDocumentProjection(directory, result, plan, store, check);
    result.report.outputWorkspaceBytes = names.length * 65536;
    result.report.accounting = 'Finite generated fixture with persisted stream hashes, complete logical projections and owned cleanup.';
    sink.writeSmall('source-manifest.json', sourceManifestBytes);
    sink.writeSmall('base-manifest.json', baseManifestBytes);
    sink.writeSmall('base-proof.json', baseProofBytes);
    sink.writeSmall('repack-proof.json', Buffer.from(JSON.stringify(result.report) + '\n'));
    check();
    const temporary = sink.writeSmall('manifest-' + randomUUID() + '.tmp', Buffer.from(JSON.stringify(result.manifest) + '\n'));
    const destination = join(directory, 'manifest.json');
    linkSync(temporary, destination); sink.created.push(destination);
    unlinkSync(temporary); sink.created.splice(sink.created.indexOf(temporary), 1);
    published = true; return result;
  } catch (error) { failed = true; throw error; }
  finally {
    finishCleanup([() => sink.close(), () => { if (!published) sink.removeCreated(); }], failed);
  }
}
