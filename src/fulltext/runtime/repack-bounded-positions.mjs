import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { decodeHead, decodeSingleton, decodePositions, putUint } from './hybrid-codec.mjs';
import { decodeHybridGroup, HYBRID_GROUP_ROWS, HYBRID_FRAME_HEADER,
  HYBRID_RECORD_BYTES } from './hybrid-descriptors.mjs';
import { DOCUMENT_GROUP_FORMAT, DOCUMENT_GROUP_FILES, DOCUMENT_FRAME_PREFIX_BYTES,
  MAXIMUM_DOCUMENT_FRAME_BYTES, validateDocumentManifest, assert, safe } from './document-groups-codec.mjs';
import { DocumentGroupBytes } from './document-groups-storage.mjs';
import { prepareDocumentGroupLengths } from './document-groups-reader.mjs';
import { DOCUMENT_LENGTH_FILE, hashFile } from './repack-document-groups.mjs';
import { SynchronousInflate, SYNC_INFLATE_WORKSPACE_BYTES,
  SYNC_INFLATE_CONSTANT_BYTES } from './synchronous-inflate.mjs';
import { METADATA_INFLATE_BACKING_BYTES,
  METADATA_INFLATE_BOOKKEEPING_BYTES } from './synchronous-metadata-inflater.mjs';
import { finishCleanup } from './owned-resources.mjs';
import { BOUNDED_POSITION_FORMAT, countPositionValues, createPositionWorkspace,
  POSITION_WORKSPACE_BYTES, MAX_POSITION_VALUES } from './bounded-position-codec.mjs';
import { createPositionBudget, positionWork, indexedPositionLengths,
  decodeBoundedPositions, POSITION_READER_BOOKKEEPING_BYTES } from './bounded-position-reader.mjs';
import { encodeBoundedPositions } from './bounded-position-writer.mjs';

const PAGE_BYTES = 8192, BOOKKEEPING_BYTES = 65536, COMPRESSION_OUTPUT_BYTES = 16384;
const hash = () => createHash('sha256');
const digest = bytes => hash().update(bytes).digest('hex');
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function pinnedJson(bytes, pin, label) {
  assert(bytes.length <= 65536 && pin?.bytes === bytes.length && pin.sha256 === digest(bytes),
    label + ' authority differs');
  return JSON.parse(bytes.toString());
}
function inputFilePins(manifest) {
  const m = manifest.documentGroups;
  return {
    'metadata.pages': manifest.payload, 'metadata.offsets': manifest.directory,
    'postings.heads': manifest.streams.heads, 'postings.positions': manifest.streams.positions,
    'scores.bin': manifest.scores.file,
    [DOCUMENT_GROUP_FILES[0]]: m.directory, [DOCUMENT_GROUP_FILES[1]]: m.payload,
    [DOCUMENT_GROUP_FILES[2]]: m.overflowDirectory, [DOCUMENT_GROUP_FILES[3]]: m.overflowPayload,
    ...(manifest.documentLengths ? { [DOCUMENT_LENGTH_FILE]: manifest.documentLengths.file } : {}),
  };
}
function taskBudget(limits, authorities) {
  for (const key of ['maximumDocuments', 'maximumInputFileBytes', 'maximumOutputFileBytes',
    'maximumBlockPositions', 'componentBytes'])
    assert(Number.isSafeInteger(limits?.[key]) && limits[key] >= 0, 'Explicit position conversion bounds required');
  assert(limits.maximumBlockPositions <= MAX_POSITION_VALUES, 'Position block bound exceeds uint32');
  const cacheBytes = limits.cacheBytes ?? 4 * 1024 * 1024;
  const inputBackingBytes = limits.maximumInputBackingBytes ?? limits.maximumInputFileBytes;
  assert(Number.isSafeInteger(cacheBytes) && cacheBytes >= 0 &&
    Number.isSafeInteger(inputBackingBytes) && inputBackingBytes >= 65536,
  'Invalid position conversion cache or backing bound');
  // Two independently decoded position projections coexist during verification.
  // All maxima are admitted before any store/sink callback or workspace allocation.
  const perProjection = 256 * 4 + 512 * 4 + 513 * 4 + limits.maximumBlockPositions * 4 +
    POSITION_WORKSPACE_BYTES;
  const fixedBackingBytes = 2 * perProjection + POSITION_WORKSPACE_BYTES + 256 * 4 + 128 * 4 +
    4 * PAGE_BYTES + 2 * (HYBRID_FRAME_HEADER + 128 * HYBRID_RECORD_BYTES + 128 * 4) +
    SYNC_INFLATE_WORKSPACE_BYTES + COMPRESSION_OUTPUT_BYTES + 16 + 24;
  // A cache reservation can decline. Its one synchronous metadata lease then
  // owns transient backing outside cacheBytes. A previous immutable document
  // frame can also outlive eviction until its replacement read settles.
  const transientLoaderBackingBytes = METADATA_INFLATE_BACKING_BYTES + DOCUMENT_FRAME_PREFIX_BYTES;
  const heldDocumentBackingAllowanceBytes = 2 * Math.max(256 * 1024, MAXIMUM_DOCUMENT_FRAME_BYTES);
  const immutableModuleBackingBytes = SYNC_INFLATE_CONSTANT_BYTES;
  const bookkeepingBytes = BOOKKEEPING_BYTES + 2 * POSITION_READER_BOOKKEEPING_BYTES +
    METADATA_INFLATE_BOOKKEEPING_BYTES;
  const authorityBackingBytes = authorities.reduce((n, bytes) => n + bytes.buffer.byteLength, 0);
  const reservationBytes = safe(fixedBackingBytes + transientLoaderBackingBytes +
    heldDocumentBackingAllowanceBytes + immutableModuleBackingBytes + cacheBytes + 2 * inputBackingBytes +
    authorityBackingBytes + bookkeepingBytes, 'Position conversion reservation exceeds safe integer');
  assert(reservationBytes <= limits.componentBytes, 'Position conversion component bound exceeded');
  return { cacheBytes, inputBackingBytes, fixedBackingBytes, authorityBackingBytes,
    transientLoaderBackingBytes, heldDocumentBackingAllowanceBytes, immutableModuleBackingBytes,
    bookkeepingBytes, reservationBytes, componentLimitBytes: limits.componentBytes,
    concurrentInputOrSelectedOutputBackingAllowanceBytes: 2 * inputBackingBytes,
    nativeCompressionWorkspaceAdditional: true, vmOverheadAdditional: true,
    sinkOwnedWorkspaceIncluded: false };
}
function projectionScratch(maximum) {
  return { docs: new Uint32Array(256), counts: new Uint32Array(512),
    offsets: new Uint32Array(513), points: new Uint32Array(maximum),
    positionWorkspace: createPositionWorkspace(),
    positionBookkeepingBytes: POSITION_READER_BOOKKEEPING_BYTES };
}
function descriptor(frame, row) {
  const at = HYBRID_FRAME_HEADER + row * HYBRID_RECORD_BYTES;
  return { first: frame.readUInt32LE(at), last: frame.readUInt32LE(at + 4),
    headOffset: frame.readDoubleLE(at + 8), headBytes: frame.readUInt32LE(at + 16),
    positionBytes: frame.readUInt32LE(at + 20), positionOffset: frame.readDoubleLE(at + 24),
    title: frame.readUInt32LE(at + 40), body: frame.readUInt32LE(at + 44) };
}
function stepCompare(state, budget) {
  let work = 0;
  while (state.at < state.length && work < budget) {
    const at = state.at++;
    const left = at < state.offsets ? state.left.offsets[at] : state.left.points[at - state.offsets];
    const right = at < state.offsets ? state.right.offsets[at] : state.right.points[at - state.offsets];
    assert(left === right, 'Rewritten position projection differs'); work++;
  }
  state.work = work;
  return state.at === state.length;
}
function rewriteGroup(raw, output, positionAt, lengths, count) {
  const start = raw.readUInt16LE(36), end = raw.readUInt16LE(38);
  raw.copy(output, 0, 0, start); output.writeBigUInt64LE(BigInt(positionAt), 24);
  let at = start;
  for (let row = 0; row < count; row++) at = putUint(output, at, lengths[row]);
  const delta = at - end;
  assert(delta <= 0, 'Rewritten position descriptor grew');
  raw.copy(output, at, end);
  for (let column = 3; column < 7; column++)
    output.writeUInt16LE(raw.readUInt16LE(32 + column * 2) + delta, 32 + column * 2);
  return output.subarray(0, raw.length + delta);
}
function verifyGroup(before, after, lengths, positionAt) {
  const count = before.frame.readUInt32LE(4);
  assert(after.frame.readUInt32LE(4) === count && Boolean(before.ids) === Boolean(after.ids),
    'Rewritten descriptor shape differs');
  for (let row = 0; row < count; row++) {
    const a = descriptor(before.frame, row), b = descriptor(after.frame, row);
    assert(a.first === b.first && a.last === b.last && a.headOffset === b.headOffset &&
      a.headBytes === b.headBytes && a.title === b.title && a.body === b.body &&
      b.positionOffset === positionAt && b.positionBytes === lengths[row],
    'Rewritten descriptor projection differs');
    const at = HYBRID_FRAME_HEADER + row * HYBRID_RECORD_BYTES + 32;
    assert(before.ids ? before.ids[row] === after.ids[row] :
      before.frame.subarray(at, at + 8).equals(after.frame.subarray(at, at + 8)),
    'Rewritten literal score or score ID differs');
    positionAt += lengths[row];
  }
}

/** Private streaming conversion of a completed immutable document-group generation.
 * sink.write(name, bytes) must consume the borrowed bytes synchronously; the sink
 * owns an entry for every input data file, including empty streams. The caller
 * owns incomplete-output cleanup and serializes/pins the returned authority files.
 * Its sink workspace, full writer source closure, authorities and package bytes are
 * separate costs; this helper does not qualify or change the public builder. */
export async function repackBoundedPositions({
  sourceManifestBytes, manifestBytes, inputPins, store, sink, limits, signal, check = () => {},
}) {
  const poll = () => { if (signal?.aborted) throw signal.reason; check(); };
  poll();
  const workspace = taskBudget(limits, [sourceManifestBytes, manifestBytes]);
  const source = pinnedJson(sourceManifestBytes, inputPins?.sourceManifest, 'Source manifest');
  const manifest = pinnedJson(manifestBytes, inputPins?.manifest, 'Grouped manifest');
  assert(manifest.format === DOCUMENT_GROUP_FORMAT && source.identityEncoding === 'json-string-v1' &&
    manifest.sourceManifestSha256 === inputPins.sourceManifest.sha256 &&
    Number.isSafeInteger(source.documents) && source.documents >= 0 &&
    source.documents <= limits.maximumDocuments && manifest.documents === source.documents &&
    source.blocks === manifest.blocks && source.vocabulary === manifest.vocabulary &&
    source.positions === manifest.positions, 'Position conversion generation differs');
  validateDocumentManifest(manifest, store.sizes);
  const pins = inputFilePins(manifest), names = Object.keys(pins);
  const io = { readCalls: 0, bytes: 0, maximumRequestBytes: 0, maximumBackingBytes: 0 };
  const input = { sizes: store.sizes, async read(name, offset, length) {
    poll();
    const bytes = await store.read(name, offset, length);
    poll();
    assert(bytes.length === length && bytes.buffer.byteLength <= workspace.inputBackingBytes,
      'Position conversion input extent or backing bound differs');
    io.readCalls++; io.bytes += length;
    io.maximumRequestBytes = Math.max(io.maximumRequestBytes, length);
    io.maximumBackingBytes = Math.max(io.maximumBackingBytes, bytes.buffer.byteLength);
    return bytes;
  } };
  for (const name of names)
    await hashFile(input, name, pins[name], limits.maximumInputFileBytes, poll);
  const reads = { readCalls: 0, bytes: 0, metadataPages: 0, cacheHits: 0 };
  const states = Object.fromEntries(names.map(name => [name, { bytes: 0, hash: hash() }]));
  const write = (name, bytes) => {
    poll(); const state = states[name];
    assert(state && Number.isSafeInteger(state.bytes + bytes.length) &&
      state.bytes + bytes.length <= limits.maximumOutputFileBytes,
    'Position conversion output file bound exceeded');
    state.hash.update(bytes); state.bytes += bytes.length; sink.write(name, bytes);
  };
  let lengthsOwner, bytes, lengths, result, failed = false;
  let scratch, verification, encoderWorkspace, rowLengths, positionLengths;
  let raw, rewritten, verifiedRaw, directory, slot, marker, inflater;
  const budget = createPositionBudget(), compareState = {};
  const inventory = { groups: 0, blocks: 0, validatedHeads: 0, selectedBlocks: 0, legacyBlocks: 0,
    postingRows: 0, positionValues: 0, selectedValues: 0, selectedBodyBits: 0, selectedPaddingBits: 0,
    originalLogicalPositionBytes: 0, outputPositionBytes: 0, fullPositionProjectionVerified: false };
  const headHash = hash(), positionHash = hash(), extentHash = hash();
  try {
    lengthsOwner = await prepareDocumentGroupLengths({ manifest: source, compactManifest: manifest,
      store: input, budgetBytes: workspace.cacheBytes, signal,
      generationIdentity: { sourceManifestSha256: inputPins.sourceManifest.sha256,
        compactManifestSha256: inputPins.manifest.sha256 } });
    poll();
    bytes = new DocumentGroupBytes(input, manifest, lengthsOwner.cache);
    lengths = indexedPositionLengths({ denseLengths: lengthsOwner, bytes }, reads, poll);
    scratch = projectionScratch(limits.maximumBlockPositions);
    verification = projectionScratch(limits.maximumBlockPositions);
    encoderWorkspace = createPositionWorkspace();
    rowLengths = new Uint32Array(256); positionLengths = new Uint32Array(HYBRID_GROUP_ROWS);
    raw = Buffer.allocUnsafeSlow(PAGE_BYTES); rewritten = Buffer.allocUnsafeSlow(PAGE_BYTES);
    verifiedRaw = Buffer.allocUnsafeSlow(PAGE_BYTES); directory = Buffer.allocUnsafeSlow(PAGE_BYTES);
    slot = Buffer.allocUnsafeSlow(16); marker = Buffer.allocUnsafeSlow(24);
    inflater = new SynchronousInflate();
    let directoryStart = -1, directoryLength = 0, inputSlotAt = 0, inputPayloadAt = 0;
    let headAt = 0, positionAt = 0;
    const metadata = [];
    for (const section of manifest.metadata) {
      if (section.virtual) continue;
      assert(section.firstSlot === inputSlotAt && Number.isSafeInteger(section.pageCount) &&
        section.pageCount >= 0, 'Metadata directory order differs');
      const record = { ...section, firstSlot: states['metadata.offsets'].bytes / 16,
        decodedBytes: 0, storedBytes: 0 };
      let inputRawBytes = 0, inputStoredBytes = 0;
      for (let number = 0; number < section.pageCount; number++, inputSlotAt++) {
        poll();
        const slotAt = inputSlotAt * 16, pageStart = Math.floor(slotAt / PAGE_BYTES) * PAGE_BYTES;
        if (pageStart !== directoryStart) {
          directoryLength = Math.min(PAGE_BYTES, pins['metadata.offsets'].bytes - pageStart);
          assert(directoryLength > 0 && directoryLength % 16 === 0, 'Truncated metadata directory');
          let borrowed = await input.read('metadata.offsets', pageStart, directoryLength);
          borrowed.copy(directory, 0); borrowed = undefined;
          directoryStart = pageStart;
        }
        const at = slotAt - directoryStart;
        assert(at >= 0 && at + 16 <= directoryLength, 'Metadata directory slot outside page');
        const offset = Number(directory.readBigUInt64LE(at));
        const stored = directory.readUInt32LE(at + 8), word = directory.readUInt32LE(at + 12);
        const rawBytes = word & 0x7fffffff, codec = word >>> 31;
        assert(Number.isSafeInteger(offset) && offset === inputPayloadAt && stored > 0 &&
          rawBytes > 0 && rawBytes <= PAGE_BYTES &&
          (codec === 0 ? stored === rawBytes : stored < rawBytes) &&
          offset + stored <= pins['metadata.pages'].bytes, 'Invalid metadata directory slot');
        inputPayloadAt += stored; inputRawBytes += rawBytes; inputStoredBytes += stored;
        let encoded = await input.read('metadata.pages', offset, stored);
        let outputRawBytes = rawBytes, outputCodec = codec;
        if (section.name === 'blocks.bin') {
          if (codec) inflater.decode(encoded, raw.subarray(0, rawBytes));
          else encoded.copy(raw, 0);
          encoded = undefined;
          const originalRaw = raw.subarray(0, rawBytes);
          const group = decodeHybridGroup(originalRaw, number, source.blocks, bytes.postingSizes,
            manifest.scores.entries);
          const count = group.frame.readUInt32LE(4), groupPositionAt = states['postings.positions'].bytes;
          for (let row = 0; row < count; row++) {
            poll();
            const meta = descriptor(group.frame, row), ordinal = number * HYBRID_GROUP_ROWS + row;
            assert(ordinal === inventory.blocks && meta.headOffset === headAt &&
              meta.positionOffset === positionAt && meta.headBytes <= PAGE_BYTES &&
              meta.last < source.documents && meta.positionBytes <= workspace.inputBackingBytes,
            'Posting descriptor order or task extent differs');
            let head, block;
            if (meta.headBytes) {
              head = await bytes.range('postings.heads', headAt, meta.headBytes, reads);
              assert(head.length === meta.headBytes && head.buffer.byteLength <= workspace.inputBackingBytes,
                'Posting head backing differs');
              headHash.update(head);
              block = decodeHead(head, meta.first, meta.last, scratch);
              head = undefined;
            } else block = decodeSingleton(meta, scratch);
            const values = source.positions ? countPositionValues(block.counts) : 0;
            assert(values <= limits.maximumBlockPositions, 'Position block exceeds admitted scratch');
            let outputLength = 0;
            if (source.positions) {
              assert(meta.positionBytes > 0, 'Missing positional payload');
              const original = await bytes.range('postings.positions', positionAt, meta.positionBytes, reads);
              assert(original.length === meta.positionBytes &&
                original.buffer.byteLength <= workspace.inputBackingBytes, 'Position input backing differs');
              positionHash.update(original); decodePositions(original, block, scratch);
              for (let posting = 0; posting < block.docs.length; posting++) {
                let length = lengths.get(block.docs[posting]);
                if (length instanceof Promise) length = await length;
                rowLengths[posting] = length;
              }
              const chosen = await encodeBoundedPositions(block, original,
                rowLengths.subarray(0, block.docs.length),
                { workspace: encoderWorkspace, budget, check: poll });
              const decoded = { docs: block.docs, counts: block.counts };
              if (chosen.selected) {
                let lengthRow = 0;
                await decodeBoundedPositions(chosen.bytes, decoded, verification, { budget, check: poll,
                  getLength(doc) {
                    assert(doc === block.docs[lengthRow], 'Position verifier document order differs');
                    return rowLengths[lengthRow++];
                  } });
                assert(lengthRow === block.docs.length, 'Position verifier length extent differs');
              } else decodePositions(chosen.bytes, decoded, verification);
              assert(decoded.offsets.length === block.offsets.length && decoded.points.length === values,
                'Rewritten position projection extent differs');
              Object.assign(compareState, { left: block, right: decoded, at: 0,
                offsets: block.offsets.length, length: block.offsets.length + values });
              const pending = positionWork(compareState, stepCompare, budget, poll);
              if (pending) await pending;
              compareState.left = undefined; compareState.right = undefined;
              write('postings.positions', chosen.bytes); outputLength = chosen.bytes.length;
              assert(outputLength <= meta.positionBytes, 'Position payload grew');
              inventory.selectedBlocks += Number(chosen.selected);
              inventory.legacyBlocks += Number(!chosen.selected);
              if (chosen.selected) {
                inventory.selectedValues += values; inventory.selectedBodyBits += chosen.bodyBits;
                inventory.selectedPaddingBits += chosen.paddingBits;
              }
              inventory.positionValues = safe(inventory.positionValues + values, 'Position inventory overflow');
            } else assert(meta.positionBytes === 0, 'Unexpected positional payload');
            positionLengths[row] = outputLength;
            headAt += meta.headBytes; positionAt += meta.positionBytes;
            marker.writeBigUInt64LE(BigInt(ordinal), 0); marker.writeUInt32LE(block.docs.length, 8);
            marker.writeUInt32LE(values, 12); marker.writeUInt32LE(meta.first, 16);
            marker.writeUInt32LE(meta.last, 20); extentHash.update(marker);
            inventory.blocks++; inventory.validatedHeads++; inventory.postingRows += block.docs.length;
          }
          const changed = rewriteGroup(originalRaw, rewritten, groupPositionAt, positionLengths, count);
          const projected = decodeHybridGroup(changed, number, source.blocks, bytes.postingSizes,
            manifest.scores.entries);
          verifyGroup(group, projected, positionLengths, groupPositionAt);
          const compressed = deflateRawSync(changed, { level: 6, chunkSize: COMPRESSION_OUTPUT_BYTES });
          assert(compressed.buffer.byteLength <= COMPRESSION_OUTPUT_BYTES,
            'Metadata compression output exceeds workspace bound');
          outputRawBytes = changed.length; outputCodec = Number(compressed.length < changed.length);
          encoded = outputCodec ? compressed : changed;
          if (outputCodec) {
            inflater.decode(encoded, verifiedRaw.subarray(0, outputRawBytes));
            assert(verifiedRaw.subarray(0, outputRawBytes).equals(changed),
              'Rewritten metadata transport differs');
          }
          inventory.groups++;
        }
        slot.writeBigUInt64LE(BigInt(states['metadata.pages'].bytes), 0);
        slot.writeUInt32LE(encoded.length, 8);
        slot.writeUInt32LE((outputRawBytes | (outputCodec ? 0x80000000 : 0)) >>> 0, 12);
        record.decodedBytes += outputRawBytes; record.storedBytes += encoded.length;
        write('metadata.pages', encoded); write('metadata.offsets', slot);
        encoded = undefined;
        if ((inputSlotAt & 127) === 127) { await nextTurn(); poll(); }
      }
      assert(inputRawBytes === section.decodedBytes && inputStoredBytes === section.storedBytes,
        'Metadata section accounting differs');
      metadata.push(record);
    }
    const oldDirectoryEnd = bytes.positionPages ? bytes.positionPages.firstSlot * 16 : pins['metadata.offsets'].bytes;
    assert(inputSlotAt * 16 === oldDirectoryEnd && inputPayloadAt === pins['metadata.pages'].bytes &&
      inventory.blocks === source.blocks && inventory.groups === Math.ceil(source.blocks / HYBRID_GROUP_ROWS),
    'Position conversion did not consume complete metadata');
    const logicalPositions = bytes.positionPages?.decodedBytes ?? pins['postings.positions'].bytes;
    const logicalPositionSha = manifest.positionPages?.logical.sha256 ?? pins['postings.positions'].sha256;
    assert(headAt === pins['postings.heads'].bytes && positionAt === logicalPositions &&
      headHash.digest('hex') === pins['postings.heads'].sha256 &&
      positionHash.digest('hex') === logicalPositionSha, 'Position conversion logical input differs');
    inventory.originalLogicalPositionBytes = positionAt;
    inventory.outputPositionBytes = states['postings.positions'].bytes;
    inventory.fullPositionProjectionVerified = true;
    assert(inventory.outputPositionBytes <= positionAt, 'Converted position stream grew');
    const unchanged = names.filter(name => name !== 'metadata.pages' &&
      name !== 'metadata.offsets' && name !== 'postings.positions');
    for (const name of unchanged)
      await hashFile(input, name, pins[name], limits.maximumInputFileBytes, poll, data => write(name, data));
    const files = Object.fromEntries(names.map(name =>
      [name, { bytes: states[name].bytes, sha256: states[name].hash.digest('hex') }]));
    for (const name of unchanged)
      assert(files[name].bytes === pins[name].bytes && files[name].sha256 === pins[name].sha256,
        'Unchanged position conversion file differs');
    for (const section of manifest.metadata) if (section.virtual)
      metadata.push({ ...section, firstSlot: files['metadata.offsets'].bytes / 16 });
    const layout = { ...manifest, format: BOUNDED_POSITION_FORMAT,
      payload: files['metadata.pages'], directory: files['metadata.offsets'], metadata,
      streams: { heads: files['postings.heads'], positions: files['postings.positions'] } };
    delete layout.positionPages;
    validateDocumentManifest(layout, Object.fromEntries(names.map(name => [name, files[name].bytes])));
    result = { manifest: layout, report: {
      format: 'bounded-position-repack-proof-1', inputPins, inputFiles: pins, files,
      unchangedFiles: Object.fromEntries(unchanged.map(name => [name, files[name]])),
      inventory, blockExtentProjectionSha256: extentHash.digest('hex'),
      blockExtentProjectionEncoding: 'ordinal-u64/rows-u32/values-u32/first-u32/last-u32-le',
      physicalOutputBytes: names.reduce((total, name) => total + files[name].bytes, 0),
      physicalOutputScope: 'data files only; serialized layout, proof, prior authorities, package and full writer closure are additional',
      lengthPreparation: lengthsOwner.preparation, conversionStats: reads, conversionIo: io,
      cooperativeWork: { units: budget.work, yields: budget.yields }, workspace, limits,
      accounting: { completeDependencyClosureAndAuthoritiesChargedByCaller: true,
        packageDeltaBytes: null, productionWriterPackageDeltaStatus: 'UNKNOWN',
        nativeCompressionWorkspaceAdditional: true, sinkWorkspaceAdditional: true },
      publicBuilderQualified: false, queryPerformanceQualified: false, retainedMemoryQualified: false,
      buildOwnerReleasedBeforeReturn: true, activeBuildBackingBytes: 0,
    } };
    return result;
  } catch (error) { failed = true; throw error; }
  finally {
    compareState.left = undefined; compareState.right = undefined;
    scratch = verification = encoderWorkspace = rowLengths = positionLengths = undefined;
    raw = rewritten = verifiedRaw = directory = slot = marker = inflater = undefined;
    finishCleanup([() => lengths?.close(), () => bytes?.clear(), () => lengthsOwner?.close()], failed);
    if (result) result.report.sourceCacheRetainedAfterClose = lengthsOwner.retained;
  }
}
