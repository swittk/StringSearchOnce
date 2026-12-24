import { createHash } from 'node:crypto';
import { encodeHead, decodeHead, decodeSingleton, encodePositions } from './hybrid-codec.mjs';
import { scoreFrequency } from './index.mjs';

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
