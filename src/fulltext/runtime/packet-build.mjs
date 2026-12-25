import { DIRECTORY_ROWS, directoryBytes, BAND_COUNT, BAND_SYMBOLS, DESCRIPTOR_BYTES } from './packet-format.mjs';
import { lengthNormalization } from './ranking.mjs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { ReorderingFiles } from './reordering-build-io.mjs';
import { PacketEncoder } from './packet-encode.mjs';
import { SCORE_FORMAT, SCORE_ORDER, EMPTY_SCORE_SHA256 } from './score-dictionary.mjs';
import { deflateRawSync } from 'node:zlib';

const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const staged = ['short.h', 'long.k', 'short.k', 'model', 'table', 'long.p'];

/** Without `termRows` the input is in its final order. Its blocks then pass
 * through one at a time, however long the list is. With `models`, returns the one
 * which the packets use, perhaps a new one, and does not write it. */
export async function writePackets({reader, termRows, permutation, mirror, length, files, workspaceDirectory,
  check, budget, plan, models}) {
  const {source, inputs, proof, expected} = reader;
  const directory = join(workspaceDirectory, 'packet-parts');
  // Each head row has at most 3 x 76 bits plus a per-block terminal
  // and descriptor. Positions take at most 12 bits per posting field.
  const maximumHeads = 32 * expected.postingRows + 48 * source.blocks + 409600;
  const maximumPositions = 3 * expected.postingRows + 4 * source.blocks;
  const maximumMetadata = 3 * source.termBytes + 64 * source.vocabulary + 1024;
  const offsetBytes = !models && Math.max(maximumHeads, maximumPositions, maximumMetadata) > 0xffffffff ? 8 : 4;
  const packet = {version: 4, offsetBytes, 'long.h': 0, 'short.p': 0};
  // Encoder backings 6 bytes/symbol plus 4 per state. Reserve tables,
  // scratch columns, raw and compressed shard and streaming I/O buffers.
  const trainBands = Boolean(models) || offsetBytes === 4 && source.blocks >= DIRECTORY_ROWS;
  const bandBytes = trainBands ? BAND_COUNT * BAND_SYMBOLS * 14 : 0;
  const reservation = bandBytes + 64 * 12 + 2 ** 21 + 12 * (plan.maximum + 16 * 31) + plan.fenceBytes +
    12 * (plan.pages + 1);
  budget.claim('packet-workspace', reservation);
  let packedDirectory, stage, reserved = false, spooling = false;
  try {
    budget.claim('packet-spool', 0);
    spooling = true;
    stage = new ReorderingFiles(directory, staged, {
      claim(name, size) { budget.claim('packet-' + name, size); },
      release(name) { budget.release('packet-' + name); },
    });
    function spool(name, bytes) {
      budget.grow('packet-spool', bytes.length);
      stage.write(name, bytes);
    }
    const encoder = new PacketEncoder({
      ...source, check, offsetBytes, trainBands, models,
      reserve(size) {
        budget.claim('packet-symbols', size);
        reserved = true;
      },
      length,
      write(name, bytes) {
        if (name === 'long.h') files.write('postings.heads', bytes);
        else if (name === 'short.p') files.write('postings.positions', bytes);
        else if (name === 'long.k' && packedDirectory) packedDirectory.append(bytes);
        else spool(name, bytes);
      },
    });
    // The score witnesses of each long list, found while its frequencies are counted.
    const witnesses = [];
    let long = 0;
    function rank(block) {
      const {docs, counts} = block;
      for (let j = 0; j < docs.length; j++) {
        const n = length(docs[j]), f = 3 * counts[2 * j] + counts[2 * j + 1];
        encoder.top.put(f / lengthNormalization(n, encoder.average), f, n);
      }
    }
    for (let pass = 0; pass < 2; pass++) {
      reader.reset();
      await reader.visitTerms(async (ordinal, df, first, blocks, originalMaximum) => {
        check();
        if (termRows) {
          await termRows.load(reader, df, first, blocks, mirror);
          await termRows.sort(permutation.oldToNew);
        }
        encoder.termBlock = 0;
        if (df > 256 && !termRows) {
          encoder.top.reset();
          if (pass) { encoder.top.term = witnesses[long++]; encoder.top.words[0] = witnesses[long++]; }
        }
        if (pass && df > 256 && termRows) {
          encoder.top.reset();
          for (let j = 0; j < df; j++) {
            const row = termRows.order[j], length = mirror.lengths[termRows.docs[row]];
            const f = 3 * termRows.counts[2 * row] + termRows.counts[2 * row + 1];
            const value = f / lengthNormalization(length, encoder.average);
            encoder.top.put(value, f, length);
            if ((j & 8191) === 8191) { await nextTurn(); check(); }
          }
        }
        let maximum = 0;
        for (let i = 0; i < blocks; i++) {
          const start = i * 256;
          const block = termRows ? termRows.block(start, Math.min(256, df - start), permutation.oldToNew)
            : reader.block(reader.descriptor(first + i), false);
          if (!pass && !termRows && df > 256) rank(block);
          let value = encoder.block(df, block);
          if (value instanceof Promise) value = await value;
          if (pass) maximum = Math.max(maximum, value);
          if ((i & 31) === 31) { await nextTurn(); check(); }
        }
        if (!pass && !termRows && df > 256) {
          budget.grow('packet-workspace', 16);
          witnesses.push(encoder.top.term, encoder.top.words[0]);
        }
        if (pass && !Object.is(maximum, originalMaximum)) throw Error('Mapped term maximum differs');
        if ((ordinal & 255) === 255) { await nextTurn(); check(); }
      });
      reader.complete();
      if (!pass) {
        const wide = encoder.counts[0];
        encoder.freeze(wide >= DIRECTORY_ROWS);
        if (models || offsetBytes === 4 && wide >= DIRECTORY_ROWS) {
          budget.claim('packet-directory', directoryBytes(wide) + 52 * DIRECTORY_ROWS + 48 + 16384);
          packedDirectory = new PacketDirectory(wide, bytes => spool('long.k', bytes));
          packet.version = 8;
          encoder.inheritFrequencies = true;
          packet.longRows = wide;
        }
        packet.modelMap = models ? true : encoder.modelMap;
        packet.modelBytes = models ? 0 : encoder.modelBytes;
        if (models) packet.shared = true;
        if (encoder.tableSlots) packet.tableSlots = encoder.tableSlots;
      }
    }
    await encoder.finish();
    const [wide, small, rows, points] = encoder.counts;
    if (wide + small !== source.blocks || rows !== expected.postingRows || points !== expected.positions)
      throw Error('Packet projection coverage differs');
    const pins = stage.pins();
    stage.finish();
    stage = undefined;
    for (const name of staged) {
      const target = name === 'long.p' ? 'postings.positions' : 'postings.heads';
      packet[name] = files.size(target);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(join(directory, name))) {
        check();
        hash.update(chunk);
        files.write(target, chunk);
      }
      if (hash.digest('hex') !== pins[name].sha256 ||
          files.size(target) !== packet[name] + pins[name].bytes) throw Error('Staged packet differs');
    }
    for (const name of staged) await unlink(join(directory, name));
    budget.release('packet-spool');
    spooling = false;
    packet.rank = packet.model;
    packet.shards = await writePacketTerms({inheritFrequencies: packet.version === 8, inputs, source, proof, check, plan, offsetBytes,
      write: (name, bytes) => files.write(name, bytes)});
    const scoreManifest = {format: SCORE_FORMAT, mode:'literal', order:SCORE_ORDER, entries:0,
      rows:source.blocks, headerBytes:0, entryBytes:8, valuesSha256:EMPTY_SCORE_SHA256};
    const metadata = ['blocks.bin', 'lexicon.bin', 'terms.bin'].map(name => ({
      name, firstSlot:0, pageCount:0, decodedBytes:0, storedBytes:0, virtual:true,
    }));
    return {packet, model: encoder.model, scoreManifest, metadata};
  } finally {
    try { stage?.close(); } finally {
      if (packedDirectory) budget.release('packet-directory');
      if (spooling) budget.release('packet-spool');
      if (reserved) budget.release('packet-symbols');
      budget.release('packet-workspace');
    }
  }
}

function word(out, i, n, value) {
  out[i] = value;
  out[i + n] = value >>> 8;
  out[i + 2 * n] = value >>> 16;
  out[i + 3 * n] = value >>> 24;
}

export class PacketDirectory {
  constructor(rows, write) {
    this.write = write;
    this.index = Buffer.alloc(directoryBytes(rows));
    this.raw = Buffer.allocUnsafeSlow(DESCRIPTOR_BYTES * (DIRECTORY_ROWS + 1));
    this.columns = Buffer.allocUnsafeSlow(28 * DIRECTORY_ROWS + DESCRIPTOR_BYTES);
    this.rows = this.page = this.bytes = 0;
  }
  append(record) {
    const end = record.length === 8;
    const at = this.rows * DESCRIPTOR_BYTES;
    record.copy(this.raw, at);
    if (end) this.raw.fill(0, at + 8, at + DESCRIPTOR_BYTES);
    if (end || this.rows === DIRECTORY_ROWS) {
      if (this.rows) this.flush();
      if (end) {
        if ((this.page + 1) * 4 !== this.index.length) throw Error('Packet directory coverage differs');
        this.write(this.index);
        return;
      }
      record.copy(this.raw, 0);
      this.rows = 0;
    }
    this.rows++;
  }
  flush() {
    const n = this.rows, out = this.columns, raw = this.raw;
    let head = 0, position = 0, last = -1;
    for (let i = 0; i < n; i++) {
      const at = i * DESCRIPTOR_BYTES;
      const x = raw.readUInt32LE(at), y = raw.readUInt32LE(at + 4);
      const first = raw.readUInt32LE(at + 8), tail = raw.readUInt32LE(at + 12);
      const low = raw.readUInt32LE(at + 16), high = raw.readUInt32LE(at + 20);
      word(out, i, n, x - head);
      word(out, i + 4 * n, n, y - position);
      // Modulo 2^32 also covers resets at term boundaries and inline rows.
      word(out, i + 8 * n, n, first - last - 1);
      word(out, i + 12 * n, n, tail - first);
      // Split 21+21+22 bits even for the literal double fallback.
      word(out, i + 16 * n, n, low & 2097151);
      word(out, i + 20 * n, n, low >>> 21 | (high & 1023) << 11);
      word(out, i + 24 * n, n, high >>> 10);
      head = x; position = y; last = tail;
    }
    const size = (n + 1) * DESCRIPTOR_BYTES;
    raw.copy(out, 28 * n, n * DESCRIPTOR_BYTES, size);
    const compressed = deflateRawSync(out.subarray(0, 28 * n + DESCRIPTOR_BYTES));
    const page = compressed.length < size ? compressed : raw.subarray(0, size);
    this.write(page);
    this.bytes += page.length;
    this.index.writeUInt32LE(this.bytes, 4 * ++this.page);
  }
}

const LIMIT = 0xffffffff;
function verify(ok) {
  if (!ok) throw new RangeError('Packet term coverage or workspace bound exceeded');
}
class Column {
  constructor(size) {
    this.data = Buffer.allocUnsafeSlow(size);
    this.at = 0;
  }
  bytes(b, start = 0) {
    verify(this.at + b.length - start <= this.data.length);
    this.at += b.copy(this.data, this.at, start);
  }
  word(x) { this.at = this.data.writeUInt32LE(x, this.at); }
  offset(x, width) {
    if (width === 4) this.word(x);
    else { this.word(x >>> 0); this.word(Math.floor(x / 4294967296)); }
  }
  integer(x) {
    do {
      this.at = this.data.writeUInt8((x & 127) | (x >= 128 ? 128 : 0), this.at);
      x >>>= 7;
    } while (x);
  }
  view() { return this.data.subarray(0, this.at); }
}

// Read native keys separately so no callback can invalidate a borrowed lexicon page.
export async function writePacketTerms({inheritFrequencies, inputs, source, proof, check, write, plan, offsetBytes = 4}) {
  // At most 16 groups per page. Each starts with the part of the current
  // 32-term short frame preceding this group, even across page boundaries.
  const prefix = inheritFrequencies ? Buffer.alloc(32) : undefined;
  const extra = prefix ? 16 * 31 : 0;
  const pageBytes = plan.maximum + extra, fenceBytes = plan.fenceBytes;
  verify(pageBytes <= LIMIT && fenceBytes <= LIMIT);
  const measured = new TermPlan();
  const index = new Column((4 + offsetBytes) * (plan.pages + 1));
  const keys = new Column(fenceBytes), marks = new Column(4 + 17 * 24);
  const fences = new Column(pageBytes), widths = new Column(40960);
  const tails = new Column(pageBytes), frequencies = new Column(4096 * 13 + extra);
  const termHash = createHash('sha256'), lexHash = createHash('sha256');
  let prior = Buffer.alloc(0), previous, ordinal = 0, size = 0, next = 0, blocks = 0, shorts = 0;
  let maximum = 0, pages = 0, rows = 0;
  function mark() {
    marks.word(fences.at); marks.word(widths.at); marks.word(tails.at);
    marks.word(frequencies.at); marks.word(blocks); marks.word(shorts);
  }
  function flush() {
    mark();
    marks.data.writeUInt32LE(rows, 0);
    const sections = [marks.view(), fences.view(), widths.view(), tails.view(), frequencies.view()];
    const length = sections.reduce((n, b) => n + b.length, 0);
    verify(length <= pageBytes);
    const compressed = deflateRawSync(Buffer.concat(sections, length), {level: 9});
    maximum = Math.max(maximum, length);
    size += compressed.length;
    verify(Number.isSafeInteger(size) && (offsetBytes === 8 || size <= LIMIT));
    write('metadata.pages', compressed);
    pages++; rows = marks.at = fences.at = widths.at = tails.at = frequencies.at = 0;
  }
  for (let i = 0; i < source.lexiconPages; i++) {
    check();
    const leaf = inputs.read('nativeLexicon', i * 8192, 8192);
    lexHash.update(leaf);
    if (ordinal === source.vocabulary) { verify(leaf.readUInt32LE(0) === 1); continue; }
    const count = leaf.readUInt32LE(4);
    verify(!leaf.readUInt32LE(0) && count === Math.min(170, source.vocabulary - ordinal));
    for (let j = 0; j < count; j++, ordinal++) {
      const at = 16 + j * 48, n = leaf.readUInt32LE(at + 8), df = leaf.readUInt32LE(at + 12);
      const nb = Math.ceil(df / 256);
      verify(n && n <= pageBytes && next === leaf.readDoubleLE(at) && df && df <= source.documents &&
        blocks === leaf.readUInt32LE(at + 16) && nb === leaf.readUInt32LE(at + 20));
      if (measured.add(n, df) && rows) flush();
      const key = Buffer.allocUnsafeSlow(n);
      for (let j = 0; j < n; j += inputs.maximumReadBytes) {
        check();
        inputs.read('nativeTerms', next + j, Math.min(inputs.maximumReadBytes, n - j)).copy(key, j);
      }
      termHash.update(key);
      next += n;
      const token = key.toString('utf8');
      verify((previous === undefined || token > previous) && Buffer.from(token).equals(key));
      previous = token;
      if (!rows) {
        index.word(keys.at); index.offset(size, offsetBytes); keys.bytes(key);
        marks.word(0);
      }
      let common = 0;
      if (rows % 256 === 0) {
        mark(); fences.bytes(key);
        if (prefix) frequencies.bytes(prefix.subarray(0, shorts % 32));
      } else while (common < prior.length && common < n && prior[common] === key[common]) common++;
      widths.integer(common); widths.integer(n - common); tails.bytes(key, common);
      frequencies.integer(df - 1);
      if (nb > 1) frequencies.bytes(leaf.subarray(at + 24, at + 32));
      else {
        if (prefix) prefix[shorts % 32] = df - 1;
        shorts++;
      }
      blocks += nb;
      prior = key;
      rows++;
    }
    if ((i & 15) === 15) await new Promise(resolve => setImmediate(resolve));
  }
  check();
  verify(next === source.termBytes && blocks === source.blocks && ordinal === source.vocabulary &&
    lexHash.digest('hex') === proof.sourceFiles['lexicon.bin'].sha256 &&
    termHash.digest('hex') === proof.sourceFiles['terms.bin'].sha256);
  if (rows) flush();
  verify(pages === plan.pages && keys.at === fenceBytes);
  index.word(keys.at); index.offset(size, offsetBytes);
  write('metadata.offsets', index.view());
  write('metadata.offsets', keys.view());
  return {pages, maximum, stride: 256};
}

// Run on the lexicon pages already hashed by inspectSource. The term
// shards need no restart keys on disk other than the two fence levels.
export class TermPlan {
  constructor() {
    this.pages = 0;
    this.fenceBytes = 0;
    this.maximum = 0;
    this.rows = 0;
    this.bound = 0;
  }
  add(length, df) {
    const integers = 2 * Math.ceil((32 - Math.clz32(length)) / 7) +
      Math.ceil((32 - Math.clz32(df)) / 7);
    const cost = length + integers + (df > 256 ? 8 : 0);
    const mark = this.rows % 256 === 0 ? length + 24 : 0;
    if (this.rows === 4096 || this.bound + mark + cost > 65536) this.rows = 0;
    if (this.rows === 0) {
      this.bound = 4 + 24;
      this.pages++;
      this.fenceBytes += length;
    }
    if (this.rows % 256 === 0) this.bound += length + 24;
    this.bound += cost;
    this.maximum = Math.max(this.maximum, this.bound);
    return ++this.rows === 1;
  }
  observe(slab) {
    for (let p = 0; p < slab.length; p += 8192) {
      if (slab.readUInt32LE(p) !== 0) continue;
      const count = slab.readUInt32LE(p + 4);
      if (count > 170) throw Error('Invalid native leaf');
      for (let i = 0; i < count; i++) {
        const at = p + 16 + i * 48;
        this.add(slab.readUInt32LE(at + 8), slab.readUInt32LE(at + 12));
      }
    }
  }
}
