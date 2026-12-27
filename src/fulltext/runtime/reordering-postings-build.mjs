import { createHash } from 'node:crypto';
import { encodeHead, decodeHead, decodeSingleton, encodePositions } from './hybrid-codec.mjs';
import { scoreFrequency } from './index.mjs';
import { deflateRawSync } from 'node:zlib';
import {
  encodeHybridGroup, materializeHybridGroup, encodeLeaf, leafView, readVarint, multi, consumed,
  sameScore,
} from './hybrid-descriptors.mjs';
import {
  SCORE_FILE, SCORE_FORMAT, SCORE_ORDER, SCORE_HEADER_BYTES, SCORE_ENTRY_BYTES, EMPTY_SCORE_SHA256,
  encodeScoreHeader,
} from './score-dictionary.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
const view = values => Buffer.from(values.buffer, values.byteOffset, values.byteLength);
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

/** One reusable worst-case term owner; no per-corpus posting objects or graph. */
export class ReorderingTermRows {
  constructor(expected, budget, check, residues = false) {
    this.budget = budget; this.check = check; this.claims = [];
    const allocate = (field, count) => {
      const result = budget.u32('term-' + field, count); this.claims.push(field); return result;
    };
    try {
      const n = expected.documents;
      this.docs = allocate('docs', n); this.counts = allocate('counts', 2 * n);
      if (residues) this.masks = allocate('masks', 2 * n);
      else { this.offsets = allocate('offsets', 2 * n + 1); this.points = allocate('points', expected.positions); }
      this.order = allocate('order', n); this.sortScratch = allocate('sortScratch', n);
      this.buckets = allocate('buckets', 256);
      // These small block owners are charged by the phase codec reservation.
      this.gather = { docs: new Uint32Array(256), counts: new Uint32Array(512),
        ...(residues ? { masks: new Uint16Array(512) } : {}),
        offsets: new Uint32Array(513), points: new Uint32Array(expected.maximumBlockPositions) };
      this.verify = { docs: new Uint32Array(256), counts: new Uint32Array(512),
        offsets: new Uint32Array(513), points: new Uint32Array(expected.maximumBlockPositions) };
    } catch (error) { this.close(); throw error; }
  }
  async load(source, df, first, blocks, mirror) {
    assert(df <= this.docs.length, 'Term row owner bound exceeded');
    let rows = 0, points = 0, previous = -1;
    for (let b = 0; b < blocks; b++) {
      const block = source.block(source.descriptor(first + b), true);
      assert(block.docs.length === Math.min(256, df - rows), 'Term block partition differs');
      for (let row = 0; row < block.docs.length; row++) {
        const doc = block.docs[row], length = mirror.lengths[doc];
        assert(doc > previous && block.counts[row * 2] + block.counts[row * 2 + 1] <= length,
          'Term input document order or frequency differs');
        this.docs[rows + row] = doc; previous = doc;
      }
      this.counts.set(block.counts, rows * 2);
      if (this.masks) {
        this.masks.set(block.masks, rows * 2); rows += block.docs.length;
        if ((b & 127) === 127) { await nextTurn(); this.check(); }
        continue;
      }
      assert(points + block.points.length <= this.points.length, 'Term position owner bound exceeded');
      for (let field = 0; field < block.counts.length; field++) {
        this.offsets[rows * 2 + field] = points + block.offsets[field];
        if (block.counts[field]) assert(block.points[block.offsets[field + 1] - 1] <
          mirror.lengths[block.docs[field >>> 1]], 'Term position exceeds document length bound');
      }
      this.points.set(block.points, points); rows += block.docs.length; points += block.points.length;
      if ((b & 127) === 127) { await nextTurn(); this.check(); }
    }
    if (this.offsets) this.offsets[rows * 2] = points;
    assert(rows === df, 'Term input row coverage differs');
    this.rows = rows; this.pointCount = points;
  }
  async sort(oldToNew) {
    const n = this.rows;
    for (let row = 0; row < n; row++) {
      this.order[row] = row;
      if ((row & 65535) === 65535) { await nextTurn(); this.check(); }
    }
    if (n <= 32) {
      for (let row = 1; row < n; row++) {
        const value = this.order[row], key = oldToNew[this.docs[value]]; let at = row;
        while (at && oldToNew[this.docs[this.order[at - 1]]] > key) {
          this.order[at] = this.order[at - 1]; at--;
        }
        this.order[at] = value;
      }
    } else {
      let input = this.order, output = this.sortScratch;
      for (let shift = 0; shift < 32; shift += 8) {
        this.check(); this.buckets.fill(0);
        for (let row = 0; row < n; row++) {
          this.buckets[(oldToNew[this.docs[input[row]]] >>> shift) & 255]++;
          if ((row & 65535) === 65535) { await nextTurn(); this.check(); }
        }
        let total = 0;
        for (let bucket = 0; bucket < 256; bucket++) {
          const count = this.buckets[bucket]; this.buckets[bucket] = total; total += count;
        }
        assert(total === n, 'Term radix coverage differs');
        for (let row = 0; row < n; row++) {
          const value = input[row], key = (oldToNew[this.docs[value]] >>> shift) & 255;
          output[this.buckets[key]++] = value;
          if ((row & 65535) === 65535) { await nextTurn(); this.check(); }
        }
        const swap = input; input = output; output = swap;
      }
      assert(input === this.order, 'Term radix owner differs');
    }
    for (let row = 1; row < n; row++) {
      if ((row & 65535) === 65535) { await nextTurn(); this.check(); }
      assert(oldToNew[this.docs[this.order[row - 1]]] < oldToNew[this.docs[this.order[row]]],
        'Mapped term order is not a row permutation');
    }
  }
  block(start, count, oldToNew) {
    const target = this.gather; let at = 0;
    for (let row = 0; row < count; row++) {
      const original = this.order[start + row];
      target.docs[row] = oldToNew[this.docs[original]];
      if (this.masks) {
        for (let field = 0; field < 2; field++) {
          target.counts[row * 2 + field] = this.counts[original * 2 + field];
          target.masks[row * 2 + field] = this.masks[original * 2 + field];
        }
        continue;
      }
      for (let field = 0; field < 2; field++) {
        const f = original * 2 + field, begin = this.offsets[f], end = this.offsets[f + 1];
        target.counts[row * 2 + field] = this.counts[f]; target.offsets[row * 2 + field] = at;
        assert(at + end - begin <= target.points.length, 'Mapped block position bound exceeded');
        target.points.set(this.points.subarray(begin, end), at); at += end - begin;
      }
    }
    if (this.masks) return { docs: target.docs.subarray(0, count),
      counts: target.counts.subarray(0, count * 2), masks: target.masks.subarray(0, count * 2) };
    target.offsets[count * 2] = at;
    return { docs: target.docs.subarray(0, count), counts: target.counts.subarray(0, count * 2),
      offsets: target.offsets.subarray(0, count * 2 + 1), points: target.points.subarray(0, at) };
  }
  verifyBlock(decoded, start, permutation, mirror, df, average, documents) {
    let maximum = 0;
    for (let row = 0; row < decoded.docs.length; row++) {
      const original = this.order[start + row], old = this.docs[original], doc = decoded.docs[row];
      assert(doc === permutation.oldToNew[old] && permutation.newToOld[doc] === old,
        'Decoded posting identity projection differs');
      let frequency = 0;
      for (let field = 0; field < 2; field++) {
        const from = original * 2 + field, to = row * 2 + field;
        const first = this.offsets[from], end = this.offsets[from + 1];
        assert(decoded.counts[to] === this.counts[from] &&
          decoded.offsets[to + 1] - decoded.offsets[to] === end - first,
          'Decoded posting frequency projection differs');
        for (let at = first; at < end; at++)
          assert(decoded.points[decoded.offsets[to] + at - first] === this.points[at],
            'Decoded position projection differs');
        frequency += decoded.counts[to];
      }
      const value = scoreFrequency(frequency, mirror.lengths[old], average, df, documents);
      assert(Number.isFinite(value) && value >= 0, 'Mapped literal score is not finite');
      maximum = Math.max(maximum, value);
    }
    return maximum;
  }
  close() {
    for (const field of this.claims ?? []) {
      this[field] = undefined; this.budget.release('term-' + field);
    }
    this.claims = []; this.gather = this.verify = undefined;
  }
}

export async function writeReorderedPostings({ source, termRows, permutation, mirror, files, spool, check, positionWriter }) {
  const projection = createHash('sha256'), scores = createHash('sha256');
  const marker = Buffer.allocUnsafeSlow(8), descriptor = Buffer.allocUnsafeSlow(48);
  const inventory = { terms: 0, blocks: 0, postingRows: 0, positions: 0,
    verifiedHeads: 0, verifiedPostingRows: 0, verifiedPositions: 0, verifiedTermMaxima: 0,
    singletonBlocks: 0, multipleBlocks: 0, maximumTermRows: 0, maximumTermPositions: 0,
    maximumHeadBytes: 0, maximumPositionBytes: 0,
    headColumns: { rowCounts: 0, documentGaps: 0, titleCounts: 0, bodyCounts: 0 },
    documentCoding: { blocks: 0, legacyBytes: 0, chosenBytes: 0, interpolativeBlocks: 0, interpolativeBits: 0 } };
  const prepareBlock = (start, df) => {
    check(); const count = Math.min(256, df - start), block = termRows.block(start, count, permutation.oldToNew);
    const meta = { first: block.docs[0], last: block.docs[count - 1],
      title: count === 1 ? block.counts[0] : 0, body: count === 1 ? block.counts[1] : 0 };
    const head = count === 1 ? Buffer.alloc(0) : encodeHead(block, inventory.headColumns, inventory.documentCoding);
    const positions = encodePositions(block);
    const decoded = count === 1 ? decodeSingleton(meta, termRows.verify) :
      decodeHead(head, meta.first, meta.last, termRows.verify);
    return { count, block, meta, head, positions, decoded };
  };
  const writeBlock = (start, df, prepared, positions, decoded) => {
    const { count, meta, head } = prepared;
    const maxScore = termRows.verifyBlock(decoded, start, permutation, mirror, df,
      source.source.totalTokens / source.source.documents, source.source.documents);
    descriptor.writeUInt32LE(meta.first, 0); descriptor.writeUInt32LE(meta.last, 4);
    descriptor.writeDoubleLE(files.size('postings.heads'), 8); descriptor.writeUInt32LE(head.length, 16);
    descriptor.writeUInt32LE(positions.length, 20); descriptor.writeDoubleLE(files.size('postings.positions'), 24);
    descriptor.writeUInt32LE(meta.title, 32); descriptor.writeUInt32LE(meta.body, 36);
    descriptor.writeDoubleLE(maxScore, 40); spool.append(descriptor); scores.update(descriptor.subarray(40, 48));
    files.write('postings.heads', head); files.write('postings.positions', positions);
    projection.update(view(decoded.docs)); projection.update(view(decoded.counts));
    projection.update(view(decoded.offsets)); projection.update(view(decoded.points));
    inventory.blocks++; inventory.postingRows += count; inventory.positions += decoded.points.length;
    inventory.verifiedHeads++; inventory.verifiedPostingRows += count; inventory.verifiedPositions += decoded.points.length;
    inventory[count === 1 ? 'singletonBlocks' : 'multipleBlocks']++;
    inventory.maximumHeadBytes = Math.max(inventory.maximumHeadBytes, head.length);
    inventory.maximumPositionBytes = Math.max(inventory.maximumPositionBytes, positions.length);
    return maxScore;
  };
  const finishTerm = (maximum, originalMaximum) => {
    assert(Object.is(maximum, originalMaximum), 'Literal term maximum changed under permutation');
    inventory.terms++; inventory.verifiedTermMaxima++;
  };
  const boundedTerm = async (df, originalMaximum) => {
    let maximum = 0;
    for (let start = 0; start < df; start += 256) {
      const prepared = prepareBlock(start, df);
      const chosen = await positionWriter.transform(prepared.block, prepared.positions, prepared.decoded,
        termRows.verify, mirror, permutation);
      maximum = Math.max(maximum, writeBlock(start, df, prepared, chosen.bytes, chosen.decoded));
    }
    finishTerm(maximum, originalMaximum);
  };
  source.reset();
  await source.visitTerms(async (ordinal, df, first, blocks, originalMaximum) => {
    check(); await termRows.load(source, df, first, blocks, mirror);
    await termRows.sort(permutation.oldToNew);
    inventory.maximumTermRows = Math.max(inventory.maximumTermRows, df);
    inventory.maximumTermPositions = Math.max(inventory.maximumTermPositions, termRows.pointCount);
    marker.writeUInt32LE(ordinal, 0); marker.writeUInt32LE(df, 4); projection.update(marker);
    await boundedTerm(df, originalMaximum);
    if ((ordinal & 1023) === 1023) { await nextTurn(); check(); }
  });
  const finish = () => {
    source.complete(); spool.seal();
    assert(inventory.postingRows === source.expected.postingRows && inventory.positions === source.expected.positions &&
      inventory.blocks === source.expected.blocks, 'Full posting projection coverage differs');
    if (positionWriter) {
      const coding = positionWriter.snapshot();
      assert(coding.blocks === inventory.blocks && coding.verifiedValues === inventory.positions &&
        coding.indexedLengthRows === inventory.postingRows && coding.selectedBlocks + coding.legacyBlocks === coding.blocks &&
        coding.originalBytes - coding.chosenBytes === coding.savedBytes &&
        coding.chosenBytes === files.size('postings.positions'), 'Bounded BP position accounting differs');
    }
    return { ...inventory, projectionSha256: projection.digest('hex'), literalScoreSha256: scores.digest('hex') };
  };
  return finish();
}

const hash = () => createHash('sha256');


export async function writeReorderedMetadata({ inputs, original, spool, files, postings, limits, budget, check, nativeMetadata }) {
  const dictionaryBytes = scoreDictionaryWorkspace(original.blocks).bytes;
  // The score budget already chooses literal fallback when the table cannot fit.
  // Charge the table it will actually allocate; fixed fallback scratch is covered
  // by the enclosing codec workspace.
  budget.claim('score-dictionary',
    dictionaryBytes <= limits.scoreDictionary.maximumWorkspaceBytes ? dictionaryBytes : 0);
  const chargedComponentBytes = budget.snapshot().activeBytes;
  let dictionary;
  try {
    dictionary = await buildScoreDictionary({ store: spool, blocks: original.blocks, limits, check });
    assert(dictionary.sourceBlocksSha256 === spool.sha256 &&
      dictionary.originalScoreSha256 === postings.literalScoreSha256, 'Spool score preparation differs');
    const scoreManifest = dictionary.write((name, bytes) => files.write(name, bytes));
    const metadata = [], wire = Buffer.allocUnsafeSlow(8192), ids = new Uint32Array(128);
    const descriptorHash = hash(), literalHash = hash(), unchangedHash = hash();
    const scoreColumns = { groups: 0, literalBytes: 0, encodedIdBytes: 0, chosenBytes: 0, idGroups: 0, literalGroups: 0 };
    let verified = 0, headAt = 0, positionAt = 0, maximumDescriptorBytes = 0;
    const section = name => {
      const record = { name, firstSlot: files.size('metadata.offsets') / 16,
        pageCount: 0, decodedBytes: 0, storedBytes: 0 };
      metadata.push(record); return record;
    };
    const page = (record, raw) => {
      assert(raw.length > 0 && raw.length <= 8192, 'Metadata page exceeds wire cap');
      const zipped = deflateRawSync(raw, { level: 6 }), compressed = zipped.length < raw.length;
      const stored = compressed ? zipped : raw, slot = Buffer.allocUnsafeSlow(16);
      slot.writeBigUInt64LE(BigInt(files.size('metadata.pages')), 0); slot.writeUInt32LE(stored.length, 8);
      slot.writeUInt32LE((raw.length | (compressed ? 0x80000000 : 0)) >>> 0, 12);
      files.write('metadata.pages', stored); files.write('metadata.offsets', slot);
      record.pageCount++; record.decodedBytes += raw.length; record.storedBytes += stored.length;
      return stored;
    };
    const blocks = section('blocks.bin');
    for (let first = 0; first < original.blocks; first += 128) {
      check(); const count = Math.min(128, original.blocks - first);
      const rows = spool.read('blocks.bin', first * 48, count * 48), records = [];
      for (let row = 0; row < count; row++) {
        const at = row * 48;
        const record = { first: rows.readUInt32LE(at), last: rows.readUInt32LE(at + 4),
          headBytes: rows.readUInt32LE(at + 16), positionBytes: rows.readUInt32LE(at + 20),
          title: rows.readUInt32LE(at + 32), body: rows.readUInt32LE(at + 36),
          scoreBits: rows.subarray(at + 40, at + 48) };
        records.push(record); if (dictionary.enabled) ids[row] = dictionary.idFor(record.scoreBits);
      }
      const encoded = encodeHybridGroup(records, first, headAt, positionAt, wire,
        dictionary.enabled ? ids.subarray(0, count) : undefined, scoreColumns);
      const frame = materializeHybridGroup(encoded, first / 128, original.blocks, {
        'postings.heads': files.size('postings.heads'), 'postings.positions': files.size('postings.positions'),
      }, dictionary);
      for (let row = 0; row < count; row++) {
        const at = 16 + row * 48, from = row * 48, record = records[row];
        assert(rows.readDoubleLE(from + 8) === headAt && rows.readDoubleLE(from + 24) === positionAt &&
          frame.readUInt32LE(at) === record.first && frame.readUInt32LE(at + 4) === record.last &&
          frame.readDoubleLE(at + 8) === headAt && frame.readUInt32LE(at + 16) === record.headBytes &&
          frame.readUInt32LE(at + 20) === record.positionBytes && frame.readDoubleLE(at + 24) === positionAt &&
          frame.subarray(at + 32, at + 40).equals(record.scoreBits) &&
          frame.readUInt32LE(at + 40) === record.title && frame.readUInt32LE(at + 44) === record.body,
          'Reordered descriptor literal projection differs');
        literalHash.update(frame.subarray(at + 32, at + 40)); verified++;
        headAt += record.headBytes; positionAt += record.positionBytes;
      }
      descriptorHash.update(frame.subarray(16));
      maximumDescriptorBytes = Math.max(maximumDescriptorBytes, encoded.length); page(blocks, encoded);
      if ((first & 16383) === 0) { await nextTurn(); check(); }
    }
    assert(headAt === files.size('postings.heads') && positionAt === files.size('postings.positions') &&
      literalHash.digest('hex') === postings.literalScoreSha256, 'Reordered descriptor stream endpoint differs');
    // All global term maxima, df and first-block anchors were checked. The
    // existing encoded lexicon and term bytes therefore stay exact.
    const generated = await writeNativeMetadata({ inputs, source: nativeMetadata.source,
      proof: nativeMetadata.proof, section, page, unchangedHash, check });
    const copied = generated.sections, nativeProjection = generated.projection;
    const scoreReport = dictionary.report(); dictionary.close();
    scoreReport.activeOwnedBackingBytes = 0; scoreReport.releasedBeforeReturn = true;
    return { metadata, scoreManifest, chargedComponentBytes, scoreDictionary: scoreReport, scoreColumns,
      ...(nativeProjection ? { nativeMetadataProjection: nativeProjection } : {}),
      descriptorProjection: { rows: verified, bytes: verified * 48, sha256: descriptorHash.digest('hex'),
        literalScoreSha256: postings.literalScoreSha256, verifiedLiteralScoreRows: verified },
      unchangedMetadata: { sections: copied.map(x => x.name),
        storedBytes: copied.reduce((n, x) => n + x.storedBytes, 0), sha256: unchangedHash.digest('hex'),
        allTermMaximaVerified: postings.verifiedTermMaxima }, maximumDescriptorBytes };
  } finally { dictionary?.close(); budget.release('score-dictionary'); }
}

/** Only unchanged lexicon/term pages are generated here. No posting or original
 * descriptor output is rebuilt. Each encoded leaf is projected against native
 * DF, key/block anchors and literal scores before its borrowed page is released. */
export async function writeNativeMetadata({ inputs, source, proof, section, page, unchangedHash, check }) {
  const sections = [], wire = Buffer.allocUnsafeSlow(8192);
  const projection = { terms: 0, leafPages: 0, branchPages: 0,
    multiBlockScores: 0, singleBlockAliases: 0, termBytes: 0, nativeInputHashesVerified: true };
  let nextBlock = 0, nextKey = 0;
  for (const [name, inputName] of [['lexicon.bin', 'nativeLexicon'], ['terms.bin', 'nativeTerms']]) {
    const record = section(name), inputHash = hash(), size = inputs.sizes[inputName];
    sections.push(record);
    for (let at = 0; at < size; at += 8192) {
      check();
      const original = inputs.read(inputName, at, Math.min(8192, size - at));
      inputHash.update(original);
      let encoded = original;
      if (name === 'lexicon.bin') {
        assert(original.length === 8192, 'Native lexicon page extent differs');
        if (original.readUInt32LE(0) === 0) {
          encoded = encodeLeaf(original, wire);
          const view = leafView(encoded);
          assert(view.count === original.readUInt32LE(4), 'Native leaf partition differs');
          let keyAt = view.keyAt, blockAt = view.blockAt, scoreAt = view.scoreAt;
          for (let row = 0; row < view.count; row++) {
            const from = 16 + row * 48, keyBytes = readVarint(encoded, view.keys);
            const df = readVarint(encoded, view.dfs), multiple = multi(encoded, row);
            const extra = multiple ? readVarint(encoded, view.extras) : 0, blocks = extra + 1;
            assert((!multiple || extra > 0) && df > 0 && df <= source.documents &&
              blocks === Math.ceil(df / 256) && keyAt === nextKey && blockAt === nextBlock &&
              keyAt === original.readDoubleLE(from) && keyBytes === original.readUInt32LE(from + 8) &&
              df === original.readUInt32LE(from + 12) && blockAt === original.readUInt32LE(from + 16) &&
              blocks === original.readUInt32LE(from + 20), 'Native term projection differs');
            if (multiple) {
              assert(scoreAt + 8 <= view.scoreEnd && sameScore(original, from + 24, encoded, scoreAt),
                'Native multi-block literal maximum differs');
              scoreAt += 8; projection.multiBlockScores++;
            } else {
              const descriptor = inputs.read('nativeBlocks', blockAt * 48, 48);
              assert(sameScore(original, from + 24, descriptor, 40),
                'Native single-block literal maximum alias differs');
              projection.singleBlockAliases++;
            }
            keyAt += keyBytes; blockAt += blocks; nextKey += keyBytes; nextBlock += blocks;
            projection.terms++;
          }
          consumed(view.keys, view.dfs, view.extras);
          assert(scoreAt === view.scoreEnd, 'Native literal score column has trailing bytes');
          projection.leafPages++;
        } else {
          assert(original.readUInt32LE(0) === 1, 'Native branch page kind differs');
          projection.branchPages++;
        }
      } else projection.termBytes += original.length;
      const stored = page(record, encoded);
      unchangedHash.update(stored);
      if ((at & 1048575) === 0) { await nextTurn(); check(); }
    }
    assert(size === proof.sourceFiles[name].bytes &&
      inputHash.digest('hex') === proof.sourceFiles[name].sha256, 'Native metadata input pin differs');
  }
  assert(projection.terms === source.vocabulary && nextBlock === source.blocks &&
    nextKey === source.termBytes && projection.termBytes === source.termBytes &&
    projection.leafPages + projection.branchPages === source.lexiconPages &&
    projection.multiBlockScores + projection.singleBlockAliases === source.vocabulary,
    'Native metadata projection coverage differs');
  return { sections, projection };
}

const RECORD_BYTES = 48, SCORE_AT = 40, READ_ROWS = 8192, OUTPUT_BYTES = 8192;

function hashPair(low, high) {
  let value = (Math.imul(low, 0x9e3779b1) ^ Math.imul(high, 0x85ebca6b)) >>> 0;
  value ^= value >>> 16; value = Math.imul(value, 0x7feb352d) >>> 0;
  value ^= value >>> 15; return value >>> 0;
}

/** Account the existing dictionary allocation before creating its arrays. */
export function scoreDictionaryWorkspace(rows) {
  let slots = rows ? 1 : 0;
  while (slots && slots * 3 < rows * 4) slots *= 2;
  const readBytes = Math.min(rows, READ_ROWS) * RECORD_BYTES;
  const scoreScratchBytes = Math.min(rows, READ_ROWS) * SCORE_ENTRY_BYTES;
  return { slots, readBytes, scoreScratchBytes,
    bytes: slots * 12 + rows * 4 + scoreScratchBytes + readBytes + (rows ? SCORE_HEADER_BYTES : 0) };
}

/** Budget fallback uses the already-supported literal wire representation.
 * It preserves both source hashes without retaining a dictionary or vocabulary. */
async function literalScoreDictionary({ store, blocks, limits, check }) {
  const sourceHash = createHash('sha256'), scoreHash = createHash('sha256');
  const readRows = 1024; let scratch = Buffer.allocUnsafeSlow(Math.min(blocks, readRows) * SCORE_ENTRY_BYTES);
  let readCalls = 0, readBytes = 0, maximumReadBackingBytes = 0;
  for (let first = 0; first < blocks; first += readRows) {
    check(); const count = Math.min(readRows, blocks - first), length = count * RECORD_BYTES;
    const bytes = await store.read('blocks.bin', first * RECORD_BYTES, length);
    assert(bytes.length === length, 'Incomplete literal score read');
    sourceHash.update(bytes); readCalls++; readBytes += length;
    maximumReadBackingBytes = Math.max(maximumReadBackingBytes, bytes.buffer.byteLength);
    for (let row = 0; row < count; row++) bytes.copy(scratch, row * SCORE_ENTRY_BYTES,
      row * RECORD_BYTES + SCORE_AT, row * RECORD_BYTES + SCORE_AT + SCORE_ENTRY_BYTES);
    scoreHash.update(scratch.subarray(0, count * SCORE_ENTRY_BYTES));
    if ((first / readRows & 31) === 31) { await new Promise(resolve => setImmediate(resolve)); check(); }
  }
  const sourceBlocksSha256 = sourceHash.digest('hex'), originalScoreSha256 = scoreHash.digest('hex');
  const peakOwnedWorkingBytes = scratch.byteLength + maximumReadBackingBytes;
  scratch = undefined;
  return {
    enabled: false, sourceBlocksSha256, originalScoreSha256,
    write() { return { format: SCORE_FORMAT, mode: 'literal', order: SCORE_ORDER,
      entries: 0, rows: blocks, headerBytes: 0, entryBytes: SCORE_ENTRY_BYTES, valuesSha256: EMPTY_SCORE_SHA256 }; },
    report() { return { rows: blocks, enabled: false,
      selection: 'Exact literal scores because dictionary workspace exceeds the configured builder budget',
      sourceBlocksSha256, originalScoreSha256, literalScoreBytes: blocks * SCORE_ENTRY_BYTES,
      completeDictionaryBytesIfEnabled: 0, hashBackingBytes: 0, sortIdBackingBytes: 0,
      peakOwnedArrayBytes: 0, maximumOwnedWorkingBytes: peakOwnedWorkingBytes,
      readCalls, readBytes, maximumInputReadBackingBytes: maximumReadBackingBytes,
      activeOwnedBackingBytes: 0, limits: { ...limits.scoreDictionary }, runtimeBuildTableBytes: 0 }; },
    close() {},
  };
}

/** Bounded offline owner only. No table, order array or function escapes in the
 * manifest/report. Runtime resolves literal values through ordinary pages. */
class ScoreTable {
  constructor(rows, limits) {
    const bound = limits.scoreDictionary;
    assert(bound && Number.isInteger(bound.maximumRows) && bound.maximumRows >= rows &&
      bound.maximumRows <= 0xffffffff && Number.isInteger(rows) && rows >= 0 &&
      Number.isInteger(bound.maximumHashSlots) && bound.maximumHashSlots > 0 &&
      Number.isSafeInteger(bound.maximumWorkspaceBytes) && bound.maximumWorkspaceBytes >= 0 &&
      Number.isInteger(bound.maximumProbe) && bound.maximumProbe > 0 &&
      Number.isSafeInteger(bound.maximumProbes) && bound.maximumProbes >= rows &&
      Number.isSafeInteger(bound.maximumSortComparisons) && bound.maximumSortComparisons >= 0,
    'Explicit score dictionary task bounds required');
    this.rows = rows; this.bound = bound; this.entries = 0; this.probes = 0;
    this.maximumProbe = 0; this.collisions = 0; this.sortComparisons = 0;
    this.readCalls = 0; this.readBytes = 0; this.maximumReadBackingBytes = 0;
    const { slots, scoreScratchBytes, bytes: maximumOwnedBytes } = scoreDictionaryWorkspace(rows);
    assert(slots <= bound.maximumHashSlots && slots <= 0x40000000,
      'Score hash slot task bound exceeded');
    assert(maximumOwnedBytes <= bound.maximumWorkspaceBytes, 'Score dictionary workspace task bound exceeded');
    this.slots = slots; this.maximumOwnedBytes = maximumOwnedBytes; this.scoreScratchBytes = scoreScratchBytes;
    this.ownedArrayBytes = slots * 12; this.peakOwnedArrayBytes = this.ownedArrayBytes;
    try {
      this.low = new Uint32Array(slots); this.high = new Uint32Array(slots);
      this.counts = new Uint32Array(slots); this.scratch = Buffer.allocUnsafeSlow(scoreScratchBytes);
    } catch (error) { this.close(); throw error; }
  }
  find(low, high, insert) {
    assert(this.slots > 0, 'Empty score table lookup');
    let slot = hashPair(low, high) % this.slots;
    for (let probe = 1; probe <= this.bound.maximumProbe; probe++) {
      this.probes++;
      assert(this.probes <= this.bound.maximumProbes, 'Score hash total probe task bound exceeded');
      this.maximumProbe = Math.max(this.maximumProbe, probe);
      if (!this.counts[slot]) {
        assert(insert, 'Score value missing from preparatory pass');
        this.low[slot] = low; this.high[slot] = high; this.counts[slot] = 1; this.entries++;
        return slot;
      }
      if (this.low[slot] === low && this.high[slot] === high) {
        if (insert) {
          assert(this.counts[slot] < 0xffffffff, 'Score frequency exceeds task counter');
          this.counts[slot]++;
        }
        return slot;
      }
      this.collisions++; slot++; if (slot === this.slots) slot = 0;
    }
    throw new Error('Score hash individual probe task bound exceeded');
  }
  compare(a, b) {
    this.sortComparisons++;
    assert(this.sortComparisons <= this.bound.maximumSortComparisons,
      'Score sort comparison task bound exceeded');
    return this.counts[b] - this.counts[a] || this.high[a] - this.high[b] || this.low[a] - this.low[b];
  }
  rank() {
    this.order = new Uint32Array(this.entries);
    this.ownedArrayBytes += this.order.byteLength; this.peakOwnedArrayBytes = this.ownedArrayBytes;
    let at = 0, total = 0, maximum = 0;
    for (let slot = 0; slot < this.slots; slot++) {
      const frequency = this.counts[slot];
      if (!frequency) continue;
      assert(this.find(this.low[slot], this.high[slot], false) === slot, 'Score hash reachability differs');
      this.order[at++] = slot; total += frequency; maximum = Math.max(maximum, frequency);
    }
    assert(at === this.entries && total === this.rows, 'Score frequency/cardinality conservation differs');
    this.maximumFrequency = maximum;
    const sift = (start, length) => {
      let root = start; const value = this.order[root];
      for (let child = root * 2 + 1; child < length; child = root * 2 + 1) {
        if (child + 1 < length && this.compare(this.order[child], this.order[child + 1]) < 0) child++;
        if (this.compare(value, this.order[child]) >= 0) break;
        this.order[root] = this.order[child]; root = child;
      }
      this.order[root] = value;
    };
    for (let root = Math.floor(this.entries / 2) - 1; root >= 0; root--) sift(root, this.entries);
    for (let end = this.entries - 1; end > 0; end--) {
      const first = this.order[0]; this.order[0] = this.order[end]; this.order[end] = first; sift(0, end);
    }
    for (let i = 1; i < this.entries; i++)
      assert(this.compare(this.order[i - 1], this.order[i]) < 0, 'Score dictionary order is not strict');
    // The same occupied cells now map raw pairs to IDs. Occupancy remains nonzero.
    for (let id = 0; id < this.entries; id++) this.counts[this.order[id]] = id + 1;
    const width = this.entries > 1 ? 32 - Math.clz32(this.entries - 1) : 0;
    const groups = Math.floor(this.rows / 128), tail = this.rows % 128;
    const bound = count => !count ? 0 : width ? 1 + Math.ceil(count * width / 8) : 2;
    this.idColumnUpperBound = groups * bound(128) + bound(tail);
    this.literalBytes = this.rows * SCORE_ENTRY_BYTES;
    this.tableBytes = this.entries ? SCORE_HEADER_BYTES + this.entries * SCORE_ENTRY_BYTES : 0;
    this.enabled = this.entries > 0 && this.tableBytes + this.idColumnUpperBound < this.literalBytes;
  }
  idFor(bytes, at = 0) {
    return this.counts[this.find(bytes.readUInt32LE(at), bytes.readUInt32LE(at + 4), false)] - 1;
  }
  copyScore(id, target, at) {
    assert(Number.isInteger(id) && id >= 0 && id < this.entries, 'Invalid build score dictionary ID');
    const slot = this.order[id];
    target.writeUInt32LE(this.low[slot], at); target.writeUInt32LE(this.high[slot], at + 4);
  }
  write(write) {
    if (!this.enabled) {
      this.valuesSha256 = EMPTY_SCORE_SHA256;
      return { format: SCORE_FORMAT, mode: 'literal', order: SCORE_ORDER, entries: 0, rows: this.rows,
        headerBytes: 0, entryBytes: SCORE_ENTRY_BYTES, valuesSha256: this.valuesSha256 };
    }
    const buffer = this.scratch.subarray(0, Math.min(OUTPUT_BYTES, this.scratch.length)), hash = createHash('sha256');
    const visit = consume => {
      for (let first = 0; first < this.entries; first += buffer.length / SCORE_ENTRY_BYTES) {
        const count = Math.min(buffer.length / SCORE_ENTRY_BYTES, this.entries - first);
        for (let row = 0; row < count; row++) this.copyScore(first + row, buffer, row * SCORE_ENTRY_BYTES);
        consume(buffer.subarray(0, count * SCORE_ENTRY_BYTES));
      }
    };
    visit(bytes => hash.update(bytes)); this.valuesSha256 = hash.digest('hex');
    write(SCORE_FILE, encodeScoreHeader(this.entries, this.rows, this.valuesSha256));
    visit(bytes => write(SCORE_FILE, bytes));
    return { format: SCORE_FORMAT, mode: 'global', order: SCORE_ORDER, entries: this.entries, rows: this.rows,
      headerBytes: SCORE_HEADER_BYTES, entryBytes: SCORE_ENTRY_BYTES, valuesSha256: this.valuesSha256 };
  }
  report() {
    return { rows: this.rows, distinctBitPatterns: this.entries, order: SCORE_ORDER,
      sourceBlocksSha256: this.sourceBlocksSha256, originalScoreSha256: this.originalScoreSha256,
      enabled: this.enabled, selection: 'Strict raw score representation upper bound, including dictionary header and all values; not a compressed complete-index saving.',
      literalScoreBytes: this.literalBytes, encodedIdColumnUpperBoundBytes: this.idColumnUpperBound,
      completeDictionaryBytesIfEnabled: this.tableBytes, maximumFrequency: this.maximumFrequency,
      hashSlots: this.slots, hashBackingBytes: this.slots * 12, sortIdBackingBytes: this.entries * 4,
      peakOwnedArrayBytes: this.peakOwnedArrayBytes, maximumOwnedWorkingBytes: this.maximumOwnedBytes,
      hashProbes: this.probes, hashCollisions: this.collisions, maximumProbe: this.maximumProbe,
      sortComparisons: this.sortComparisons, readCalls: this.readCalls, readBytes: this.readBytes,
      maximumInputReadBytes: Math.min(this.rows, READ_ROWS) * RECORD_BYTES,
      maximumInputReadBackingBytes: this.maximumReadBackingBytes,
      scoreScratchBackingBytes: this.scoreScratchBytes, outputScratchBytes: Math.min(OUTPUT_BYTES, this.scoreScratchBytes),
      activeOwnedBackingBytes: this.ownedArrayBytes + (this.scratch?.byteLength ?? 0),
      outputScratchReusesScoreScratch: true, headerBackingBytes: this.enabled ? SCORE_HEADER_BYTES : 0,
      limits: { ...this.bound }, runtimeBuildTableBytes: 0,
      runtimeValueStorage: 'Paged through the existing charged cache; no resident build table' };
  }
  close() {
    this.low = undefined; this.high = undefined; this.counts = undefined; this.order = undefined; this.scratch = undefined;
    this.ownedArrayBytes = 0;
  }
}

export async function buildScoreDictionary({ store, blocks, limits, check = () => {} }) {
  assert(store.sizes['blocks.bin'] === blocks * RECORD_BYTES, 'Score input descriptor extent differs');
  if (limits.scoreDictionary?.allowLiteralFallback === true &&
    scoreDictionaryWorkspace(blocks).bytes > limits.scoreDictionary.maximumWorkspaceBytes)
    return literalScoreDictionary({ store, blocks, limits, check });
  const table = new ScoreTable(blocks, limits), sourceHash = createHash('sha256'), scoreHash = createHash('sha256');
  let failed = true;
  try {
    for (let first = 0; first < blocks; first += READ_ROWS) {
      check();
      const count = Math.min(READ_ROWS, blocks - first), length = count * RECORD_BYTES;
      const bytes = await store.read('blocks.bin', first * RECORD_BYTES, length);
      assert(bytes.length === length, 'Incomplete preparatory score read');
      table.readCalls++; table.readBytes += length;
      table.maximumReadBackingBytes = Math.max(table.maximumReadBackingBytes, bytes.buffer.byteLength);
      sourceHash.update(bytes);
      for (let row = 0; row < count; row++) {
        const at = row * RECORD_BYTES + SCORE_AT;
        const low = bytes.readUInt32LE(at), high = bytes.readUInt32LE(at + 4);
        table.find(low, high, true);
        table.scratch.writeUInt32LE(low, row * SCORE_ENTRY_BYTES);
        table.scratch.writeUInt32LE(high, row * SCORE_ENTRY_BYTES + 4);
      }
      scoreHash.update(table.scratch.subarray(0, count * SCORE_ENTRY_BYTES));
      if ((first / READ_ROWS & 31) === 31) { await new Promise(resolve => setImmediate(resolve)); check(); }
    }
    table.sourceBlocksSha256 = sourceHash.digest('hex'); table.originalScoreSha256 = scoreHash.digest('hex');
    check(); table.rank(); check(); failed = false; return table;
  } finally { if (failed) table.close(); }
}
