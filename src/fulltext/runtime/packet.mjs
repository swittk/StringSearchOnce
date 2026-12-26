import { BAND_INDEX, bandTable, DIRECTORY_ROWS, fetchDirectoryPage } from './packet-format.mjs';
import { readBounds, scoreFrequency } from './ranking.mjs';
import { PacketRansReader } from './packet-model.mjs';
import { chargeHybridScratch } from './hybrid-codec.mjs';
import {
  createPositionBudget, POSITION_WORK_QUANTUM, readResidues, indexedPositionLengths,
} from './bounded-position-codec.mjs';

const HEADS = 'postings.heads';
const TABLE_BYTES = 16384;
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
export function checkPacket(cursor) { if (cursor.signal?.aborted) throw cursor.signal.reason; }
export function packetLength(reader, ordinal, stats) {
  assert(Number.isInteger(ordinal) && ordinal >= 0 && ordinal < reader.manifest.documents,
    'Packet document ordinal exceeds generation');
  if (reader.denseLengths?.enabled) {
    const length = reader.denseLengths.readEncodedLength(ordinal);
    if (length !== 65535) return length;
  }
  return reader.metadata.document(ordinal, stats).then(row => row.length);
}
function offsetAt(bytes, at, width) {
  if (width === 4) return bytes.readUInt32LE(at);
  const value = bytes.readUInt32LE(at) + bytes.readUInt32LE(at + 4) * 4294967296;
  assert(Number.isSafeInteger(value), 'Packet offset exceeds safe integer');
  return value;
}
export async function shortFrame(cursor, meta) {
  const bytes = cursor.reader.bytes;
  const input = await bytes.listSpan(meta.headOffset, meta.headBytes, cursor.stats);
  checkPacket(cursor);
  const cfg = bytes.manifest.packet;
  const model = await (bytes.model ? bytes.model.short(cursor.stats) : bytes.listSpan(cfg.model, cfg.modelBytes, cursor.stats));
  checkPacket(cursor);
  return new PacketRansReader(input, model, { escapes: true, modelMap: cfg.modelMap });
}
/** Locate the frame of a single-block list. Returns the number of such lists. */
export async function shortExtent(cursor, id, output) {
  const { bytes } = cursor.reader, cfg = bytes.manifest.packet, width = cfg.offsetBytes;
  const longBlocks = cfg.version === 8 ? cfg.longRows : (cfg['short.k'] - cfg['long.k'] - 2 * width) / (2 * width + 16);
  const shortTerms = bytes.manifest.blocks - longBlocks;
  assert(id < shortTerms, 'Packet short ordinal exceeds directory');
  const group = Math.floor(id / 32), keyAt = cfg['short.k'] + group * 2 * width;
  assert(keyAt + 4 * width <= cfg.rank, 'Packet short directory extent differs');
  const key = await bytes.listSpan(keyAt, 4 * width, cursor.stats);
  checkPacket(cursor);
  const start = offsetAt(key, 0, width), end = offsetAt(key, 2 * width, width);
  const position = offsetAt(key, width, width), positionEnd = offsetAt(key, 3 * width, width);
  assert(start <= end && cfg['short.h'] + end <= cfg['long.k'] &&
    position <= positionEnd && cfg['short.p'] + positionEnd <= cfg['long.p'],
    'Packet short payload extent differs');
  output.headOffset = cfg['short.h'] + start; output.headBytes = end - start;
  output.positionOffset = cfg['short.p'] + position; output.positionBytes = positionEnd - position;
  output.shortWithin = id % 32; output.shortLast = output.shortWithin === 31 || id + 1 === shortTerms;
  return shortTerms;
}
function documentLength(value) {
  assert(Number.isInteger(value) && value > 0 && value <= 0xffffffff, 'Invalid packet document length');
  return value;
}

/** A short term needs its prefix entropy states, but never prefix position arrays.
 * Position consumers replay those states only when they request positions. */
export async function packetStart(bytes, ordinal, output, stats, first, slots) {
  checkPacket(first);
  const cfg = bytes.manifest.packet, term = first.term, id = term.short;
  assert(Number.isSafeInteger(id) && id >= 0 && id <= ordinal, 'Invalid packet short ordinal');
  stats.compactBlockLookups = (stats.compactBlockLookups ?? 0) + 1;
  const width = cfg.offsetBytes, stride = 2 * width + 16;
  if (term.blocks > 1) {
    slots.profile = first.profile;
    slots.df = term.df;
    slots.documents = bytes.manifest.documents;
    slots.average = first.reader.manifest.totalTokens / slots.documents;
    slots.bias = cfg['long.k'] - stride * id;
    slots.firstBlock = ordinal; slots.limit = ordinal + term.blocks;
    return wideBlock(bytes, ordinal, output, stats, slots);
  }
  assert(term.df > 0 && term.df <= 256, 'Invalid single-block term frequency');
  await shortExtent(first, id, output);
  const within = id % 32;
  const rd = await shortFrame(first, output), manifest = first.reader.manifest;
  const average = manifest.totalTokens / manifest.documents;
  const docs = new Uint32Array(term.df), counts = new Uint32Array(term.df * 2);
  const budget = first.positionBudget ??= createPositionBudget();
  let maximum = 0, tight = 0;
  for (let i = 0; i <= within; i++) {
    const df = term.prefix ? term.prefix[i] + 1 : rd.get(1080) + 1;
    assert(df <= 256 && (i !== within || df === term.df), 'Packet term frequency differs');
    const context = 31 - Math.clz32(df);
    let next = 0, previousWidth = 21;
    for (let row = 0; row < df; row++) {
      const gap = rd.get(context * 22 + previousWidth), doc = next + gap;
      let length = packetLength(first.reader, doc, stats);
      if (length instanceof Promise) { length = await length; checkPacket(first); }
      documentLength(length);
      next = doc + 1; previousWidth = Math.min(20, 31 - Math.clz32(gap + 1));
      const frequency = rd.get(440 + context * 16 + Math.min(15, 31 - Math.clz32(length))) + 1;
      const title = rd.get(760 + context * 16 + Math.min(15, 31 - Math.clz32(frequency)));
      assert(title <= frequency && frequency <= length, 'Packet frequencies exceed document length');
      if (i === within) {
        docs[row] = doc; counts[row * 2] = title; counts[row * 2 + 1] = frequency - title;
        if (first.profile) {
          const w = first.profile;
          const f = title * w[0] + (frequency - title) * w[1];
          tight = Math.max(tight, scoreFrequency(f, length, average, df, manifest.documents));
        }
        maximum = Math.max(maximum, scoreFrequency(frequency, length, average, df, manifest.documents));
      }
      budget.work++; budget.remaining--;
      if (!budget.remaining) {
        checkPacket(first); await nextTurn(); checkPacket(first);
        budget.remaining = POSITION_WORK_QUANTUM; budget.yields++;
      }
    }
  }
  if (output.shortLast) rd.finish();
  checkPacket(first);
  first.scratch.docs = docs; first.scratch.counts = counts; chargeHybridScratch(first.scratch);
  output.short = { docs, counts }; output.first = docs[0]; output.last = docs[docs.length - 1];
  output.maxScore = maximum;
  if (first.profile) output.tightBlock = tight;
  return output;
}
// Keep asynchronous state off the synchronous descriptor path. Only
// the key is local to the cursor, so eviction and clear remain effective.
async function pendingWide(bytes, data, output, at, count, width, slots, first, from) {
  return wideRead(bytes, await data, output, at, count, width, slots, first, from);
}
export function wideBlock(bytes, ordinal, output, stats, slots) {
  const cfg = bytes.manifest.packet, width = cfg.offsetBytes, stride = 2 * width + 16;
  assert(slots && ordinal >= slots.firstBlock && ordinal < slots.limit, 'Packet block ordinal differs');
  if (ordinal !== slots.firstBlock) stats.compactBlockLookups = (stats.compactBlockLookups ?? 0) + 1;
  if (cfg.version === 8) {
    const skipped = (cfg['long.k'] - slots.bias) / stride;
    const row = ordinal - skipped;
    assert(row >= 0 && row < cfg.longRows, 'Packet directory ordinal differs');
    const page = Math.floor(row / DIRECTORY_ROWS), base = page * DIRECTORY_ROWS;
    const group = Math.floor(row / 64) * 64;
    const start = Math.max(group, slots.firstBlock - skipped) - base;
    const end = Math.min(group + 64, slots.limit - skipped) - base;
    const at = (row - base) * stride, first = ordinal === slots.firstBlock;
    if (slots.directoryPage !== page) {
      slots.directoryPage = page;
      slots.directoryKey = bytes.scope + ':directory:' + page;
    }
    const id = slots.directoryKey, hit = bytes.cache.get(id);
    if (!hit) return pendingWide(bytes, fetchDirectoryPage(bytes, page, id, stats),
      output, at, end, width, slots, first, start);
    stats.cacheHits++;
    return wideRead(bytes, hit, output, at, end, width, slots, first, start);
  }
  const first = slots.firstBlock + Math.floor((ordinal - slots.firstBlock) / 64) * 64;
  const count = Math.min(64, slots.limit - first), at = slots.bias + stride * first;
  assert(at >= cfg['long.k'] && at + stride * count + 2 * width <= cfg['short.k'],
    'Packet long directory extent differs');
  const key = bytes.listSpan(at, stride * count + 2 * width, stats);
  const offset = stride * (ordinal - first);
  if (key instanceof Promise) return pendingWide(bytes, key, output, offset, count, width, slots, ordinal === slots.firstBlock);
  return wideRead(bytes, key, output, offset, count, width, slots, ordinal === slots.firstBlock);
}
function wideRead(bytes, data, output, at, count, width, slots, first, from = 0) {
  const cfg = bytes.manifest.packet, stride = 2 * width + 16;
  const start = offsetAt(data, from * stride, width), stop = offsetAt(data, count * stride, width);
  const head = offsetAt(data, at, width), headEnd = offsetAt(data, at + stride, width);
  const position = offsetAt(data, at + width, width), positionEnd = offsetAt(data, at + stride + width, width);
  assert(start <= head && head <= headEnd && headEnd <= stop && stop <= cfg['short.h'] &&
    position <= positionEnd && cfg['long.p'] + positionEnd <= bytes.manifest.streams.positions.bytes,
    'Packet long payload extent differs');
  const size = stop - start;
  output.listStart = size <= 32768 ? start : 0; output.listSize = size <= 32768 ? size : 0;
  output.headOffset = head; output.headBytes = headEnd - head;
  output.positionOffset = cfg['long.p'] + position; output.positionBytes = positionEnd - position;
  output.first = data.readUInt32LE(at + 2 * width);
  output.last = output.headBytes ? data.readUInt32LE(at + 2 * width + 4) : output.first;
  if (!output.headBytes) {
    output.title = data.readUInt16LE(at + 2 * width + 4);
    output.body = data.readUInt16LE(at + 2 * width + 6);
  }
  readBounds(data, at + 2 * width + 8, output, slots, first, stride);
  assert(output.first <= output.last && output.last < bytes.manifest.documents &&
    Number.isFinite(output.maxScore) && output.maxScore >= 0, 'Invalid packet block bound');
  return output;
}
export function fusedLoad(cursor) {
  checkPacket(cursor);
  const { meta } = cursor, count = Math.min(256, cursor.term.df - cursor.at * 256);
  assert(count > 0 && meta.last - meta.first + 1 >= count &&
    (count !== 1 || meta.first === meta.last), 'Packet block frequency differs');
  if (cursor.reader.bytes.manifest.packet.version === 8) return loadSpan(cursor, undefined, count);
  const bin = Math.min(20, 31 - Math.clz32(Math.floor((meta.last - meta.first + 1) / count)));
  const bytes = cursor.reader.bytes;
  const cfg = bytes.manifest.packet, slot = cfg.tableSlots[bin];
  assert(Number.isInteger(slot) && slot >= 0, 'Packet probability table is absent');
  const table = bytes.listSpan(cfg.table + slot * TABLE_BYTES, TABLE_BYTES, cursor.stats);
  if (table instanceof Promise) return pendingTable(cursor, table, count);
  return loadSpan(cursor, table, count);
}
// Waits are rare here, so the functions that decode every block do not prepare
// callbacks for them.
async function pendingTable(cursor, table, count) { return loadSpan(cursor, await table, count); }
async function pendingBand(cursor, table, count, input) { return unpack(cursor, await table, count, input); }
function loadSpan(cursor, table, count) {
  checkPacket(cursor);
  const { meta, reader, stats } = cursor, bytes = reader.bytes;
  const span = meta.listSize ? bytes.listSpan(meta.listStart, meta.listSize, stats)
    : bytes.range(HEADS, meta.headOffset, meta.headBytes, stats, cursor.signal);
  if (span instanceof Promise) return pendingSpan(cursor, table, count, span);
  return unpack(cursor, table, count, span);
}
async function pendingSpan(cursor, table, count, span) {
  return unpack(cursor, table, count, await span);
}
function unpack(cursor, table, count, input) {
  checkPacket(cursor);
  const { meta, scratch, reader } = cursor;
  const begin = meta.listSize ? meta.headOffset - meta.listStart : 0;
  if (!table) {
    table = bandTable(reader.bytes, input[begin], cursor.stats);
    if (table instanceof Promise) return pendingBand(cursor, table, count, input);
  }
  if (!scratch.fused) {
    scratch.fused = new Uint32Array(768);
    scratch.docs = scratch.fused.subarray(0, 256); scratch.counts = scratch.fused.subarray(256);
    scratch.fullHead = { docs: scratch.docs, counts: scratch.counts };
  }
  const compact = reader.bytes.manifest.packet.version === 8;
  const buffer = scratch.fused, start = compact ? begin + 1 : begin;
  let rd = scratch.packetReader;
  try {
    if (!rd) rd = scratch.packetReader = new PacketRansReader(input, undefined,
      { start, end: begin + meta.headBytes, escapes: true });
    else rd.reset(input, undefined, start, begin + meta.headBytes, true);
    let next = meta.first;
    for (let i = 0; i < count; i++) {
      const value = rd.value & 4095;
      let at = compact ? BAND_INDEX + 4 * table[value >>> 2] : value * 4, entry = table.readUInt32LE(at);
      if (compact) while (value > (entry >>> 20) + ((entry >>> 8) & 4095)) entry = table.readUInt32LE(at += 4);
      const index = entry & 255;
      const width = Math.floor(index / 12), pattern = index - width * 12;
      const frequency = 1 + ((entry >>> 8) & 4095), base = entry >>> 20;
      assert(width <= 20 && base <= value && value < base + frequency && base + frequency <= 4096,
        'Invalid fused packet probability interval');
      rd.value = (rd.value >>> 12) * frequency + value - base; rd.refill();
      const gap = rd.widthValue(width);
      assert((i !== 0 && i !== count - 1) || gap === 0, 'Packet endpoint gap differs');
      const doc = i === count - 1 ? meta.last : next + gap;
      assert(doc >= next && doc <= meta.last, 'Packet document order differs');
      buffer[i] = doc; next = doc + 1;
      if (pattern < 7) { buffer[256 + i * 2] = 0; buffer[257 + i * 2] = pattern + 1; }
      else if (pattern < 11) { buffer[256 + i * 2] = 1; buffer[257 + i * 2] = pattern - 7; }
      else {
        const title = rd.gamma(), body = rd.gamma();
        assert(title + body > 0 && title + body <= 0xffffffff, 'Invalid packet frequencies');
        buffer[256 + i * 2] = title; buffer[257 + i * 2] = body;
      }
    }
    rd.finish(); checkPacket(cursor);
    chargeHybridScratch(scratch);
    cursor.block = count === 256 ? scratch.fullHead :
      { docs: scratch.docs.subarray(0, count), counts: scratch.counts.subarray(0, count * 2) };
    cursor.finishLoad();
  } finally {
    // Immutable input belongs to the byte store, never to reusable query state.
    if (rd) rd.bytes = rd.model = undefined;
  }
}

const add = (stats, name, count) => { stats[name] = (stats[name] ?? 0) + count; };

/** Attach one residue mask per field of the current block. A short list also
 * replays the lists before it in the same frame. */
export async function packetResidues(cursor) {
  const { reader, meta, block, stats, scratch } = cursor, { docs, counts } = block;
  checkPacket(cursor);
  const data = await reader.bytes.range('postings.positions', meta.positionOffset, meta.positionBytes, stats, cursor.signal);
  checkPacket(cursor);
  const rd = new PacketRansReader(data), check = () => checkPacket(cursor);
  const lengths = indexedPositionLengths(reader, stats, check);
  const masks = scratch.masks ??= new Uint16Array(512);
  try {
    if (meta.shortWithin) {
      const head = await shortFrame(cursor, meta);
      for (let term = 0; term < meta.shortWithin; term++) {
        const df = cursor.term.prefix ? cursor.term.prefix[term] + 1 : head.get(1080) + 1;
        assert(df <= 256, 'Invalid packet prefix frequency');
        const context = 31 - Math.clz32(df);
        let next = 0, previousWidth = 21;
        for (let row = 0; row < df; row++) {
          const gap = head.get(context * 22 + previousWidth), doc = next + gap;
          assert(doc < reader.manifest.documents, 'Packet prefix document exceeds generation');
          let length = lengths.get(doc);
          if (length instanceof Promise) { length = await length; check(); }
          next = doc + 1; previousWidth = Math.min(20, 31 - Math.clz32(gap + 1));
          const frequency = head.get(440 + context * 16 + Math.min(15, 31 - Math.clz32(length))) + 1;
          const title = head.get(760 + context * 16 + Math.min(15, 31 - Math.clz32(frequency)));
          assert(title <= frequency && frequency <= length, 'Packet frequencies exceed document length');
          if (title) readResidues(rd, title, length);
          if (frequency > title) readResidues(rd, frequency - title, length);
        }
      }
    }
    for (let row = 0; row < docs.length; row++) {
      let length = lengths.get(docs[row]);
      if (length instanceof Promise) { length = await length; check(); }
      const title = counts[row * 2], body = counts[row * 2 + 1];
      assert(title + body <= length, 'Packet frequencies exceed document length');
      masks[row * 2] = title ? readResidues(rd, title, length) : 0;
      masks[row * 2 + 1] = body ? readResidues(rd, body, length) : 0;
    }
    // Long frames contain exactly one block. A short frame can contain later
    // unrequested lists, whose symbols stay unread.
    if (!meta.short || meta.shortLast) rd.finish();
    cursor.masks = masks;
    stats.postingBytes += meta.positionBytes;
    const counters = stats.positionCounters ?? stats;
    add(counters, 'hybridPositionBlocks', 1); add(counters, 'hybridPositionEncodedBytes', meta.positionBytes);
  } finally { lengths.close(); }
}

/** Lists of up to 256 rows, visited in term order. Up to 32 of them share a
 * frame whose symbols depend on all earlier ones, so each frame is read once.
 * Skipped lists cost their decoding only within the frame of a requested one. */
export class ShortLists {
  constructor(reader, stats, signal) {
    this.reader = reader; this.stats = stats; this.signal = signal; this.group = -1;
    this.docs = new Uint32Array(256); this.counts = new Uint32Array(512); this.masks = new Uint16Array(512);
    this.extent = {}; this.frames = [Buffer.alloc(0), Buffer.alloc(0)];
  }
  /** Decode a list into `docs`, `counts` and `masks`. Returns a promise only to
   * read a frame, or a length which the reader does not hold. */
  read(term) {
    const group = Math.floor(term.short / 32);
    return group === this.group ? this.decode(term) : this.load(term, group);
  }
  async load(term, group) {
    const { reader, stats, extent } = this;
    this.group = group; this.next = 0;
    await shortExtent(this, term.short, extent);
    this.heads = await shortFrame(this, extent);
    this.positions = new PacketRansReader(
      await reader.bytes.range('postings.positions', extent.positionOffset, extent.positionBytes, stats, this.signal));
    checkPacket(this);
    this.own(this.heads, 0); this.own(this.positions, 1);
    stats.postingBytes += extent.headBytes + extent.positionBytes;
    return this.decode(term);
  }
  /** Other lists are read before the last one of a frame, and can replace what the reader returned. */
  own(input, index) {
    const { bytes } = input;
    if (this.frames[index].length < bytes.length) this.frames[index] = Buffer.allocUnsafeSlow(2 * bytes.length);
    this.frames[index].set(bytes); input.bytes = this.frames[index];
  }
  decode(term) {
    const within = term.short % 32;
    assert(this.next <= within + 1, 'Packet lists are not in term order');
    while (this.next <= within) {
      const df = term.prefix ? term.prefix[this.next] + 1 : this.heads.get(1080) + 1;
      assert(df <= 256 && (this.next !== within || df === term.df), 'Packet term frequency differs');
      const pending = this.list(df);
      this.next++;
      if (pending) return pending.then(() => this.decode(term));
    }
    if (within === 31) { this.heads.finish(); this.positions.finish(); }
  }
  list(df, row = 0, doc = -1, previousWidth = 21, length) {
    const { reader, stats, heads, positions, docs, counts, masks } = this, context = 31 - Math.clz32(df);
    for (; row < df; row++) {
      if (length === undefined) {
        const gap = heads.get(context * 22 + previousWidth);
        doc += gap + 1; previousWidth = Math.min(20, 31 - Math.clz32(gap + 1));
        length = packetLength(reader, doc, stats);
        if (length instanceof Promise) return length.then(value => {
          checkPacket(this);
          return this.list(df, row, doc, previousWidth, value);
        });
      }
      const frequency = heads.get(440 + context * 16 + Math.min(15, 31 - Math.clz32(length))) + 1;
      const title = heads.get(760 + context * 16 + Math.min(15, 31 - Math.clz32(frequency)));
      assert(title <= frequency && frequency <= length, 'Packet frequencies exceed document length');
      docs[row] = doc; counts[2 * row] = title; counts[2 * row + 1] = frequency - title;
      masks[2 * row] = title ? readResidues(positions, title, length) : 0;
      masks[2 * row + 1] = frequency > title ? readResidues(positions, frequency - title, length) : 0;
      length = undefined;
    }
  }
}
