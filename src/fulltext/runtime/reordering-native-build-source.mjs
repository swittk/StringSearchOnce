import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
const hash = () => createHash('sha256');

/** Current native posting input. The graph and encoder consume each borrowed
 * descriptor/block before the next read of that owner. Term callbacks may await;
 * visitNativeTerms retains their lexicon page until the returned Promise settles. */
export class NativeReorderingSource {
  constructor(inputs, source, proof, expected, limits, check) {
    this.inputs = inputs; this.source = source; this.proof = proof;
    this.expected = expected; this.limits = limits; this.check = check;
    assert(source.identityEncoding === 'json-string-v1' && source.positions &&
      source.documents === expected.documents && source.vocabulary === expected.vocabulary &&
      source.blocks === expected.blocks && inputs.sizes.nativeLexicon === source.lexiconPages * 8192 &&
      inputs.sizes.nativeBlocks === source.blocks * 48 &&
      inputs.sizes.nativePostings === proof.sourceFiles['postings.bin'].bytes &&
      inputs.sizes.nativeTerms === source.termBytes &&
      inputs.sizes.nativeIdentities === expected.identityBytes,
      'Native reordering source topology differs');
    assert(limits.maximumInputRawBytes > 0 &&
      limits.maximumInputGroupBytes <= inputs.maximumReadBytes,
      'Native decoding bounds exceed admitted reads');
    this.residues = source.positions === 'residues';
    this.headScratch = { docs: new Uint32Array(256), counts: new Uint32Array(512),
      ...(this.residues ? { masks: new Uint32Array(512) } : {}), offsets: new Uint32Array(513),
      points: new Uint32Array(this.residues ? 0 : Math.min(256 * expected.maximumDocumentLength, limits.maximumInputRawBytes)) };
    this.passes = [];
    this.reset();
  }
  reset() {
    this.descriptors = 0; this.postingEnd = 0; this.descriptorRows = 0;
    this.decodedBlocks = 0; this.decodedRows = 0; this.decodedPositions = 0;
    this.decodedEnd = 0; this.maximumRawBytes = 0; this.maximumCompressedBytes = 0;
    this.descriptorHash = hash(); this.postingHash = hash(); this.literalHash = hash();
    this.completed = false;
  }
  visitTerms(visit) { return visitNativeTerms(this, visit); }
  descriptor(ordinal) {
    assert(ordinal === this.descriptors, 'Native descriptor traversal differs');
    if (ordinal % 128 === 0) this.check();
    const row = this.inputs.read('nativeBlocks', ordinal * 48, 48);
    const offset = row.readDoubleLE(8), bytes = row.readUInt32LE(16);
    const count = row.readUInt32LE(20), rawBytes = row.readUInt32LE(36), maximum = row.readDoubleLE(40);
    assert(offset === this.postingEnd && bytes > 0 && bytes <= this.limits.maximumInputGroupBytes &&
      offset + bytes <= this.inputs.sizes.nativePostings &&
      rawBytes > 0 && rawBytes <= this.limits.maximumInputRawBytes &&
      count > 0 && count <= 256 && row.readUInt32LE(0) <= row.readUInt32LE(4) &&
      row.readUInt32LE(4) < this.source.documents && Number.isFinite(maximum) && maximum >= 0,
      'Native descriptor extent differs');
    this.descriptorHash.update(row); this.literalHash.update(row.subarray(40, 48));
    this.postingEnd += bytes; this.descriptorRows += count; this.descriptors++;
    return row;
  }
  block(descriptor, positions) {
    this.check();
    const offset = descriptor.readDoubleLE(8), bytes = descriptor.readUInt32LE(16);
    const rawBytes = descriptor.readUInt32LE(36);
    const stored = this.inputs.read('nativePostings', offset, bytes);
    if (this.postingHash) {
      if (offset === this.decodedEnd) {
        this.postingHash.update(stored); this.decodedEnd += bytes;
      } else this.postingHash = undefined;
    }
    let raw = stored;
    if (this.source.postingsCompressed !== false) {
      const inflated = inflateRawSync(stored, { info: true, maxOutputLength: rawBytes,
        chunkSize: Math.max(64, rawBytes + 1) });
      assert(inflated.engine.bytesWritten === bytes, 'Native posting inflation extent differs');
      raw = inflated.buffer;
    }
    assert(raw.length === rawBytes, 'Native posting raw extent differs');
    this.check();
    const scratch = this.headScratch;
    let at = 0;
    const integer = () => {
      let value = 0, scale = 1;
      for (let word = 0; word < 5; word++) {
        assert(at < raw.length, 'Truncated native posting integer');
        const byte = raw[at++];
        assert(word < 4 || byte <= 15, 'Native posting integer exceeds uint32');
        value += (byte & 127) * scale;
        if (!(byte & 128)) return value;
        scale *= 128;
      }
      throw new Error('Unterminated native posting integer');
    };
    const count = integer();
    assert(count > 0 && count <= 256 && count === descriptor.readUInt32LE(20),
      'Native posting row count differs');
    let document = 0, points = 0;
    for (let row = 0; row < count; row++) {
      const gap = integer();
      assert(!row || gap > 0, 'Native posting documents do not increase');
      document += gap;
      assert(document < this.source.documents, 'Native posting document outside generation');
      scratch.docs[row] = document;
      for (let field = 0; field < 2; field++) {
        const index = row * 2 + field, frequency = integer();
        scratch.counts[index] = frequency;
        if (this.residues) {
          const mask = frequency ? integer() : 0;
          assert(frequency ? mask > 0 && mask < 4096 : !mask, 'Invalid native position residues');
          scratch.masks[index] = mask; points += frequency; continue;
        }
        scratch.offsets[index] = points;
        assert(frequency <= raw.length - at && points + frequency <= scratch.points.length,
          'Native posting positions exceed bounded scratch');
        let point = 0;
        // Native positions are interleaved with counts even in graph-only mode.
        for (let i = 0; i < frequency; i++) {
          const delta = integer();
          assert(!i || delta > 0, 'Native posting positions do not increase');
          point += delta;
          assert(point <= 0xffffffff, 'Native posting position exceeds uint32');
          if (positions) scratch.points[points] = point;
          points++;
        }
      }
      assert(scratch.counts[row * 2] || scratch.counts[row * 2 + 1], 'Empty native posting');
    }
    assert(at === raw.length && scratch.docs[0] === descriptor.readUInt32LE(0) &&
      document === descriptor.readUInt32LE(4), 'Native posting decoded extent differs');
    scratch.offsets[count * 2] = points;
    this.decodedBlocks++; this.decodedRows += count; this.decodedPositions += points;
    this.maximumRawBytes = Math.max(this.maximumRawBytes, rawBytes);
    this.maximumCompressedBytes = Math.max(this.maximumCompressedBytes, bytes);
    this.check();
    if (this.residues) return { docs: scratch.docs.subarray(0, count),
      counts: scratch.counts.subarray(0, count * 2), masks: scratch.masks.subarray(0, count * 2) };
    return { docs: scratch.docs.subarray(0, count), counts: scratch.counts.subarray(0, count * 2),
      offsets: positions ? scratch.offsets.subarray(0, count * 2 + 1) : undefined,
      points: positions ? scratch.points.subarray(0, points) : undefined };
  }
  complete() {
    assert(this.descriptors === this.source.blocks && this.descriptorRows === this.expected.postingRows &&
      this.postingEnd === this.inputs.sizes.nativePostings,
      'Native descriptor coverage has unreferenced rows or bytes');
    const descriptorSha256 = this.descriptorHash.digest('hex');
    assert(descriptorSha256 === this.proof.sourceFiles['blocks.bin'].sha256,
      'Native descriptor literal projection differs');
    const full = this.decodedBlocks === this.source.blocks;
    let postingSha256;
    if (full) {
      assert(this.postingHash && this.decodedEnd === this.inputs.sizes.nativePostings &&
        this.decodedRows === this.expected.postingRows && this.decodedPositions === this.expected.positions,
        'Native full decoded projection differs');
      postingSha256 = this.postingHash.digest('hex');
      assert(postingSha256 === this.proof.sourceFiles['postings.bin'].sha256,
        'Native posting literal projection differs');
    }
    this.passes.push({ descriptors: this.descriptors, descriptorRows: this.descriptorRows,
      compressedExtentBytes: this.postingEnd, descriptorSha256,
      literalBlockScoresSha256: this.literalHash.digest('hex'), fullDecodedProjection: full,
      decodedBlocks: this.decodedBlocks, decodedRows: this.decodedRows, decodedPositions: this.decodedPositions,
      ...(full ? { postingSha256 } : {}),
      maximumRawBytes: this.maximumRawBytes, maximumCompressedBytes: this.maximumCompressedBytes });
    this.descriptorHash = this.postingHash = this.literalHash = undefined;
    this.completed = true;
  }
  snapshot() {
    return { format: this.source.postingsCompressed === false
      ? 'native-varint-posting-48-v1' : 'native-deflate-posting-48-v1', passes: this.passes,
      current: { descriptors: this.descriptors, compressedExtentBytes: this.postingEnd,
        decodedBlocks: this.decodedBlocks, decodedRows: this.decodedRows,
        decodedPositions: this.decodedPositions, complete: this.completed },
      positionScratchBytes: this.headScratch?.points.byteLength ?? 0 };
  }
  close() {
    this.headScratch = this.descriptorHash = this.postingHash = this.literalHash = undefined;
  }
}

const nextTurn = () => new Promise(resolve => setImmediate(resolve));

// A callback owns its borrowed term views until its returned native Promise
// settles. Synchronous graph callbacks keep a synchronous return and errors.
export function visitNativeTerms(owner, visit) {
  const { inputs, source, proof } = owner, h = hash();
  let ordinal = 0, first = 0, rows = 0, number = 0, row = 0, count = 0, page;
  const leaves = Math.ceil(source.vocabulary / 170);
  const drain = () => {
    for (; number < source.lexiconPages; number++, page = undefined) {
      if (!page) {
        owner.check();
        page = inputs.read('nativeLexicon', number * 8192, 8192); h.update(page);
        if (number >= leaves) {
          assert(page.readUInt32LE(0) === 1, 'Native branch order differs'); continue;
        }
        count = Math.min(170, source.vocabulary - ordinal); row = 0;
        assert(page.readUInt32LE(0) === 0 && page.readUInt32LE(4) === count, 'Native leaf order differs');
      }
      while (row < count) {
        const at = 16 + row * 48, df = page.readUInt32LE(at + 12);
        const blockAt = page.readUInt32LE(at + 16), blocks = page.readUInt32LE(at + 20);
        assert(df > 0 && df <= source.documents && blockAt === first &&
          blocks === Math.ceil(df / 256), 'Native term coverage differs');
        const pending = visit(ordinal, df, blockAt, blocks, page.readDoubleLE(at + 24));
        row++; ordinal++; first += blocks; rows += df;
        if (pending instanceof Promise) return pending;
      }
    }
    assert(ordinal === source.vocabulary && first === source.blocks && rows === owner.expected.postingRows &&
      h.digest('hex') === proof.sourceFiles['lexicon.bin'].sha256, 'Native lexicon projection differs');
    return { terms: ordinal, blocks: first, postingRows: rows };
  };
  const pending = drain();
  if (!(pending instanceof Promise)) return pending;
  return (async () => {
    let next = pending;
    do { await next; next = drain(); } while (next instanceof Promise);
    return next;
  })();
}

export async function loadDocumentMirror(inputs, source, proof, expected, budget, check) {
  const claims = [], allocate = (name, count, bytes = false) => {
    const result = bytes ? budget.bytes(name, count) : budget.u32(name, count);
    claims.push(name); return result;
  };
  let lengths, offsets, identities;
  const close = () => {
    lengths = offsets = identities = undefined;
    for (const name of claims.splice(0)) budget.release(name);
  };
  try {
    lengths = allocate('document-lengths', source.documents);
    if (expected.identityBytes <= 0xffffffff) offsets = allocate('identity-offsets', source.documents + 1);
    else { offsets = budget.f64('identity-offsets', source.documents + 1); claims.push('identity-offsets'); }
    identities = allocate('identity-bytes', expected.identityBytes, true);
    const rowsHash = hash(), idsHash = hash();
    let identityAt = 0, tokens = 0, maximumLength = 0, maximumIdentity = 0;
    for (let start = 0; start < source.documents; start += 512) {
      check(); const count = Math.min(512, source.documents - start);
      const rows = inputs.read('nativeDocuments', start * 16, count * 16); rowsHash.update(rows);
      for (let row = 0; row < count; row++) {
        const at = row * 16, length = rows.readUInt32LE(at), idBytes = rows.readUInt32LE(at + 4);
        assert(rows.readDoubleLE(at + 8) === identityAt && idBytes >= 2 &&
          identityAt + idBytes <= identities.length, 'Original identity coverage differs');
        lengths[start + row] = length; offsets[start + row] = identityAt;
        identityAt += idBytes; tokens += length;
        maximumLength = Math.max(maximumLength, length); maximumIdentity = Math.max(maximumIdentity, idBytes);
      }
      if ((start & 65535) === 0) { await nextTurn(); check(); }
    }
    offsets[source.documents] = identityAt;
    for (let at = 0; at < identities.length; at += 65536) {
      check(); const bytes = inputs.read('nativeIdentities', at, Math.min(65536, identities.length - at));
      bytes.copy(identities, at); idsHash.update(bytes);
      if ((at & 1048575) === 0) { await nextTurn(); check(); }
    }
    assert(identityAt === identities.length && tokens === source.totalTokens &&
      maximumLength === expected.maximumDocumentLength && maximumIdentity === expected.maximumIdentityBytes &&
      rowsHash.digest('hex') === proof.sourceFiles['documents.bin'].sha256 &&
      idsHash.digest('hex') === proof.sourceFiles['identities.bin'].sha256,
      'Document mirror literal projection differs');
    return { lengths, offsets, identities, maximumLength, maximumIdentity, tokens,
      close() { this.lengths = this.offsets = this.identities = undefined; close(); } };
  } catch (error) { close(); throw error; }
}
