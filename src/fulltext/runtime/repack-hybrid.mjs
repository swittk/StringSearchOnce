import { createHash } from 'node:crypto';
import { inflateRawSync, deflateRawSync } from 'node:zlib';
import { encodeLeaf } from './descriptor-codec.mjs';
import { buildScoreDictionary } from './score-dictionary-build.mjs';
import { encodeHead, decodeHead, decodeSingleton, encodePositions, decodePositions, POSTING_ROWS, uintBytes } from './hybrid-codec.mjs';
import { HYBRID_FORMAT, HYBRID_GROUP_ROWS, encodeHybridGroup, materializeHybridGroup,
  HYBRID_FRAME_HEADER, HYBRID_RECORD_BYTES } from './hybrid-descriptors.mjs';
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const sha = () => createHash('sha256');
const EMPTY = Buffer.alloc(0);

/** One-time input-format parser, independent of the new integer decoder.
 * The conversion boundary consumes each original DEFLATE block exactly once. */
function sourceBlock(raw, descriptor, positions, scratch) {
  let at = 0;
  const integer = () => {
    let value = 0, scale = 1;
    for (let n = 0; n < 5; n++) {
      assert(at < raw.length, 'Truncated original posting');
      const byte = raw[at++];
      assert(n < 4 || byte <= 15, 'Original posting integer exceeds uint32');
      value += (byte & 127) * scale;
      if (!(byte & 128)) return value;
      scale *= 128;
    }
    throw new Error('Unterminated original posting integer');
  };
  const count = integer();
  assert(count > 0 && count <= POSTING_ROWS && count === descriptor.readUInt32LE(20),
    'Original block row count differs');
  if (!scratch.docs) {
    scratch.docs = new Uint32Array(POSTING_ROWS); scratch.counts = new Uint32Array(POSTING_ROWS * 2);
    scratch.offsets = new Uint32Array(POSTING_ROWS * 2 + 1);
  }
  if (positions && (!scratch.points || scratch.points.length < raw.length)) scratch.points = new Uint32Array(raw.length);
  let document = 0, points = 0;
  for (let row = 0; row < count; row++) {
    const gap = integer();
    assert(!row || gap > 0, 'Original documents do not increase');
    document += gap; assert(document <= 0xffffffff, 'Original document exceeds uint32');
    scratch.docs[row] = document;
    for (let field = 0; field < 2; field++) {
      const index = row * 2 + field, frequency = integer(); scratch.counts[index] = frequency;
      if (positions) {
        scratch.offsets[index] = points;
        assert(frequency <= raw.length - at, 'Original frequency exceeds position bytes');
        let point = 0;
        for (let i = 0; i < frequency; i++) {
          const delta = integer(); assert(!i || delta > 0, 'Original positions do not increase');
          point += delta; assert(point <= 0xffffffff, 'Original position exceeds uint32');
          scratch.points[points++] = point;
        }
      }
    }
    assert(scratch.counts[row * 2] || scratch.counts[row * 2 + 1], 'Empty original posting');
  }
  assert(at === raw.length && scratch.docs[0] === descriptor.readUInt32LE(0) &&
    document === descriptor.readUInt32LE(4), 'Original block extent differs');
  scratch.offsets[count * 2] = points;
  return { docs: scratch.docs.subarray(0, count), counts: scratch.counts.subarray(0, count * 2),
    offsets: positions ? scratch.offsets.subarray(0, count * 2 + 1) : undefined,
    points: positions ? scratch.points.subarray(0, points) : undefined };
}
function equalValues(a, b, label) {
  assert(a.length === b.length, label + ' length differs');
  for (let i = 0; i < a.length; i++) assert(a[i] === b[i], label + ' value differs');
}

/** A sink consumes/copies each buffer synchronously before write() returns.
 * All input stores remain caller-owned. Limits bound this conversion task,
 * not the runtime format; they must be declared by the guarded caller. */
export async function repackHybrid({ manifest, store, sink, sourceManifestSha256, limits, check = () => {} }) {
  assert(limits && Number.isSafeInteger(limits.maximumInputGroupBytes) && limits.maximumInputGroupBytes > 0 &&
    Number.isSafeInteger(limits.maximumInputRawBytes) && limits.maximumInputRawBytes > 0, 'Explicit repack bounds required');
  assert(manifest.identityEncoding === 'json-string-v1' && store.sizes['blocks.bin'] === manifest.blocks * 48 &&
    store.sizes['lexicon.bin'] === manifest.lexiconPages * 8192, 'Original topology differs');
  const dictionary = await buildScoreDictionary({ store, blocks: manifest.blocks, limits, check });
  try {
  const names = ['metadata.pages', 'metadata.offsets', 'postings.heads', 'postings.positions', 'scores.bin'];
  const outputs = Object.fromEntries(names.map(name => [name, { bytes: 0, hash: sha() }]));
  const sourceFiles = {}, metadata = [], scratch = Buffer.allocUnsafeSlow(8192);
  const inputScratch = {}, verificationScratch = {}, scoreIds = new Uint32Array(HYBRID_GROUP_ROWS);
  const inventory = {
    blocks: 0, rows: 0, positions: 0, originalRawBytes: 0, originalCompressedBytes: 0,
    verifiedHeads: 0, verifiedPositions: 0, verifiedDescriptors: 0,
    singleton: { blocks: 0, rows: 0, originalBytes: 0, headBytes: 0, positionBytes: 0, descriptorBytes: 0 },
    multiple: { blocks: 0, rows: 0, originalBytes: 0, headBytes: 0, positionBytes: 0, descriptorBytes: 0 },
    maximumInputGroupBytes: 0, maximumInputRawBytes: 0, maximumHeadBytes: 0, maximumPositionBytes: 0,
    maximumDescriptorBytes: 0,
    headColumns: { rowCounts: 0, documentGaps: 0, titleCounts: 0, bodyCounts: 0 },
    documentCoding: { blocks: 0, legacyBytes: 0, chosenBytes: 0, interpolativeBlocks: 0, interpolativeBits: 0 },
    scoreColumns: { groups: 0, literalBytes: 0, encodedIdBytes: 0, chosenBytes: 0, idGroups: 0, literalGroups: 0 },
  };
  const write = (name, bytes) => {
    const state = outputs[name];
    state.hash.update(bytes); state.bytes += bytes.length;
    assert(Number.isSafeInteger(state.bytes), 'Hybrid output exceeds safe integer offset');
    sink.write(name, bytes);
  };
  const scores = dictionary.write(write);
  const addPage = (record, raw) => {
    assert(raw.length > 0 && raw.length <= 8192, 'Hybrid metadata page outside bound');
    const zipped = deflateRawSync(raw, { level: 6 }), compressed = zipped.length < raw.length;
    const stored = compressed ? zipped : raw, slot = Buffer.allocUnsafeSlow(16);
    slot.writeBigUInt64LE(BigInt(outputs['metadata.pages'].bytes));
    slot.writeUInt32LE(stored.length, 8);
    slot.writeUInt32LE((raw.length | (compressed ? 0x80000000 : 0)) >>> 0, 12);
    write('metadata.pages', stored); write('metadata.offsets', slot);
    record.pageCount++; record.decodedBytes += raw.length; record.storedBytes += stored.length;
  };
  const section = name => {
    const record = { name, firstSlot: outputs['metadata.offsets'].bytes / 16, pageCount: 0, decodedBytes: 0, storedBytes: 0 };
    metadata.push(record); return record;
  };
  const blockSection = section('blocks.bin'), blockHash = sha(), postingHash = sha(), scoreHash = sha(), verifiedScoreHash = sha();
  const descriptorProjection = sha();
  let originalAt = 0;
  for (let ordinal = 0, group = 0; ordinal < manifest.blocks; ordinal += HYBRID_GROUP_ROWS, group++) {
    check();
    const count = Math.min(HYBRID_GROUP_ROWS, manifest.blocks - ordinal);
    const source = await store.read('blocks.bin', ordinal * 48, count * 48);
    assert(source.length === count * 48, 'Incomplete original descriptor read'); blockHash.update(source);
    let groupBytes = 0;
    for (let row = 0; row < count; row++) {
      const at = row * 48, length = source.readUInt32LE(at + 16), rawLength = source.readUInt32LE(at + 36);
      assert(source.readDoubleLE(at + 8) === originalAt + groupBytes && length > 0 &&
        rawLength > 0 && rawLength <= limits.maximumInputRawBytes, 'Original posting extent outside repack bounds');
      groupBytes += length;
    }
    assert(groupBytes <= limits.maximumInputGroupBytes && originalAt + groupBytes <= store.sizes['postings.bin'],
      'Original posting group outside repack bounds');
    const compressed = await store.read('postings.bin', originalAt, groupBytes);
    assert(compressed.length === groupBytes, 'Incomplete original posting read'); postingHash.update(compressed);
    inventory.maximumInputGroupBytes = Math.max(inventory.maximumInputGroupBytes, groupBytes);
    const headAt = outputs['postings.heads'].bytes, positionAt = outputs['postings.positions'].bytes, records = [];
    let within = 0;
    for (let row = 0; row < count; row++) {
      const descriptor = source.subarray(row * 48, (row + 1) * 48);
      const bytes = descriptor.readUInt32LE(16), rawBytes = descriptor.readUInt32LE(36);
      const input = compressed.subarray(within, within + bytes); within += bytes;
      const inflated = inflateRawSync(input, { info: true, maxOutputLength: rawBytes, chunkSize: Math.max(64, rawBytes + 1) });
      assert(inflated.buffer.length === rawBytes && inflated.engine.bytesWritten === bytes,
        'Incomplete, oversized or trailing original compressed posting');
      const block = sourceBlock(inflated.buffer, descriptor, manifest.positions, inputScratch);
      const singleton = block.docs.length === 1, head = singleton ? EMPTY : encodeHead(block, inventory.headColumns, inventory.documentCoding);
      const positions = manifest.positions ? encodePositions(block) : EMPTY;
      const record = { first: block.docs[0], last: block.docs[block.docs.length - 1],
        headBytes: head.length, positionBytes: positions.length,
        title: singleton ? block.counts[0] : 0, body: singleton ? block.counts[1] : 0,
        scoreBits: descriptor.subarray(40, 48) };
      assert(head.length <= 0xffffffff && positions.length <= 0xffffffff, 'Hybrid block exceeds uint32 byte length');
      const decoded = singleton ? decodeSingleton(record, verificationScratch)
        : decodeHead(head, record.first, record.last, verificationScratch);
      equalValues(block.docs, decoded.docs, 'Document roundtrip');
      equalValues(block.counts, decoded.counts, 'Frequency roundtrip'); inventory.verifiedHeads++;
      if (manifest.positions) {
        decodePositions(positions, decoded, verificationScratch);
        equalValues(block.offsets, decoded.offsets, 'Position offset roundtrip');
        equalValues(block.points, decoded.points, 'Position roundtrip'); inventory.verifiedPositions++;
      }
      const category = singleton ? inventory.singleton : inventory.multiple;
      category.blocks++; category.rows += block.docs.length; category.originalBytes += bytes;
      category.headBytes += head.length; category.positionBytes += positions.length;
      category.descriptorBytes += uintBytes(record.first) + uintBytes(record.last - record.first) +
        uintBytes(head.length) + uintBytes(positions.length) + 8 +
        (singleton ? uintBytes(record.title) + uintBytes(record.body) : 0);
      inventory.blocks++; inventory.rows += block.docs.length; inventory.positions += block.points?.length ?? 0;
      inventory.originalRawBytes += rawBytes; inventory.originalCompressedBytes += bytes;
      inventory.maximumInputRawBytes = Math.max(inventory.maximumInputRawBytes, rawBytes);
      inventory.maximumHeadBytes = Math.max(inventory.maximumHeadBytes, head.length);
      inventory.maximumPositionBytes = Math.max(inventory.maximumPositionBytes, positions.length);
      scoreHash.update(record.scoreBits); records.push(record);
      if (dictionary.enabled) scoreIds[row] = dictionary.idFor(record.scoreBits);
      write('postings.heads', head); write('postings.positions', positions);
    }
    const encoded = encodeHybridGroup(records, ordinal, headAt, positionAt, scratch,
      dictionary.enabled ? scoreIds.subarray(0, count) : undefined, inventory.scoreColumns);
    const frame = materializeHybridGroup(encoded, group, manifest.blocks, {
      'postings.heads': outputs['postings.heads'].bytes, 'postings.positions': outputs['postings.positions'].bytes,
    }, dictionary);
    let expectedHeadAt = headAt, expectedPositionAt = positionAt;
    for (let row = 0; row < count; row++) {
      const at = HYBRID_FRAME_HEADER + row * HYBRID_RECORD_BYTES, record = records[row];
      assert(frame.readUInt32LE(at) === record.first && frame.readUInt32LE(at + 4) === record.last &&
        frame.readDoubleLE(at + 8) === expectedHeadAt && frame.readUInt32LE(at + 16) === record.headBytes &&
        frame.readUInt32LE(at + 20) === record.positionBytes && frame.readDoubleLE(at + 24) === expectedPositionAt &&
        frame.readUInt32LE(at + 40) === record.title && frame.readUInt32LE(at + 44) === record.body &&
        frame.subarray(at + 32, at + 40).equals(record.scoreBits), 'Hybrid descriptor roundtrip differs');
      verifiedScoreHash.update(frame.subarray(at + 32, at + 40)); inventory.verifiedDescriptors++;
      expectedHeadAt += record.headBytes; expectedPositionAt += record.positionBytes;
    }
    descriptorProjection.update(frame.subarray(HYBRID_FRAME_HEADER));
    inventory.maximumDescriptorBytes = Math.max(inventory.maximumDescriptorBytes, encoded.length);
    addPage(blockSection, encoded); originalAt += groupBytes;
    if ((group & 31) === 31) { await new Promise(resolve => setImmediate(resolve)); check(); }
  }
  assert(originalAt === store.sizes['postings.bin'], 'Unreferenced original posting bytes');
  const originalPostingSha256 = postingHash.digest('hex');
  assert(!manifest.postingsSha256 || manifest.postingsSha256 === originalPostingSha256, 'Original posting hash differs');
  sourceFiles['blocks.bin'] = { bytes: store.sizes['blocks.bin'], sha256: blockHash.digest('hex') };
  assert(sourceFiles['blocks.bin'].sha256 === dictionary.sourceBlocksSha256,
    'Original descriptors changed after score preparation');
  sourceFiles['postings.bin'] = { bytes: originalAt, sha256: originalPostingSha256 };
  for (const name of ['lexicon.bin', 'terms.bin', 'documents.bin', 'identities.bin']) {
    const record = section(name), hash = sha(), size = store.sizes[name];
    for (let at = 0; at < size; at += 8192) {
      check();
      const source = await store.read(name, at, Math.min(8192, size - at));
      assert(source.length === Math.min(8192, size - at), 'Incomplete original metadata read'); hash.update(source);
      const raw = name === 'lexicon.bin' && source.readUInt32LE(0) === 0 ? encodeLeaf(source, scratch) : source;
      addPage(record, raw);
    }
    sourceFiles[name] = { bytes: size, sha256: hash.digest('hex') };
  }
  const files = {};
  for (const name of names) files[name] = { bytes: outputs[name].bytes, sha256: outputs[name].hash.digest('hex') };
  const literalScores = { original: scoreHash.digest('hex'), roundtrip: verifiedScoreHash.digest('hex') };
  assert(literalScores.original === literalScores.roundtrip &&
    literalScores.original === dictionary.originalScoreSha256, 'Hybrid literal score hash differs');
  check();
  const compactManifest = {
    format: HYBRID_FORMAT, identityEncoding: 'json-string-v1', positions: manifest.positions,
    integerBlock: 128, postingRows: POSTING_ROWS, blockGroupRows: HYBRID_GROUP_ROWS,
    pages: { maximumDecodedBytes: 8192, directorySlotBytes: 16 },
    vocabulary: manifest.vocabulary, blocks: manifest.blocks, rootPage: manifest.rootPage, lexiconPages: manifest.lexiconPages,
    payload: files['metadata.pages'], directory: files['metadata.offsets'], metadata,
    streams: { heads: files['postings.heads'], positions: files['postings.positions'] },
    scores: { ...scores, file: files['scores.bin'] },
    sourceManifestSha256,
  };
  const scoreDictionary = dictionary.report(); dictionary.close();
  scoreDictionary.activeOwnedBackingBytes = 0; scoreDictionary.releasedBeforeReturn = true;
  return { manifest: compactManifest, report: { format: 'hybrid-repack-proof-2', sourceManifestSha256,
    sourceFiles, files, literalScores, inventory, limits,
    descriptorByteInventory: 'Singleton/multiple descriptorBytes retain the literal-score baseline. Actual scoreColumns.chosenBytes and metadata decoded/stored bytes account for the selected representation.',
    descriptorProjection: { bytes: manifest.blocks * HYBRID_RECORD_BYTES, sha256: descriptorProjection.digest('hex') },
    scoreDictionary, buildScoreOwnerReleasedBeforeReturn: true,
    positionStreamBytesExcludedFromAndOrReads: files['postings.positions'].bytes,
    accounting: 'All five output files, including the empty fallback score table, are counted. Caller also counts both manifests, proof, source lookup and its receipt; raw score-column bounds are not complete-index savings.',
    runtimeQualified: false } };
  } finally { dictionary.close(); }
}
