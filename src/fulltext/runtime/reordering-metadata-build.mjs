import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { buildScoreDictionary, scoreDictionaryWorkspace } from './score-dictionary-build.mjs';
import { encodeHybridGroup, materializeHybridGroup } from './hybrid-descriptors.mjs';
import { encodeLeaf, leafView, readVarint, multi, consumed, sameScore } from './descriptor-codec.mjs';
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const hash = () => createHash('sha256');
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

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
