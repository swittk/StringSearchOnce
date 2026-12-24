import { readBuffer } from './byte-view.mjs';
import { createHash } from 'node:crypto';
import { constants as bufferConstants } from 'node:buffer';
import { HybridBytes } from './hybrid-storage.mjs';
import { PAGE_BYTES, serialReadSpan } from './query-pages.mjs';
import { HYBRID_FRAME_HEADER, HYBRID_RECORD_BYTES, SHORT_FRAME_TAG, SHORT_RECORD_BYTES } from './hybrid-descriptors.mjs';
import { SCORE_FILE, SCORE_HEADER_BYTES, SCORE_ENTRY_BYTES,
  validateScoreHeader, resolveScoreFrame } from './score-dictionary.mjs';

export const RESIDENT_SCORE_BOOKKEEPING_BYTES = 256;
const RESOLVED = 0xffffffff;
const COLUMN_CHARGE = 2048;
const SCORE_GROUP = 128, TILE_OWNERS = 8192;

// A group has up to one output word per row. Leaving a group of
// slack at the end of each slab guarantees at most sixteen slabs, even
// when every high word needs 32 bits. Charge directory, input scratch,
// rounding and all wrappers before the first read.
function tileOverhead(entries) {
  return 9 * Math.ceil(entries / SCORE_GROUP) + 4 * SCORE_GROUP +
    16 * 4 * (SCORE_GROUP + 1) + TILE_OWNERS;
}
// Eight bitmap words share one absolute row number. Seven full
// words add at most 224 rows, so every gap still fits in one byte.
// Keep native word pairs aligned. The final short group is padded.
function rankLength(words) { return 3 * Math.ceil(words / 8); }
function writeRank(data, i, row) {
  const at = (i >>> 3) * 3;
  if (!(i & 7)) {
    data[at] = row; data[at + 1] = data[at + 2] = 0;
  } else data[at + 1 + ((i & 4) >>> 2)] |= (row - data[at]) << ((i & 3) * 8);
}
function readRank(data, i) {
  const at = (i >>> 3) * 3;
  return data[at] + ((data[at + 1 + ((i & 4) >>> 2)] >>> ((i & 3) * 8)) & 255);
}
class ScoreTiles {
  constructor(entries) {
    this.low = new Uint32Array(entries);
    const groups = Math.ceil(entries / SCORE_GROUP);
    this.base = new Uint32Array(groups);
    this.locations = new Uint32Array(groups);
    this.width = new Uint8Array(groups);
    this.input = new Uint32Array(SCORE_GROUP);
    this.capacity = Math.ceil(entries / 16) + SCORE_GROUP;
    this.slabs = [];
    this.used = this.capacity;
  }
  get backing() {
    return this.low.byteLength + this.width.length * 9 +
      (this.input?.byteLength ?? 0) + this.slabs.length * this.capacity * 4;
  }
  append(page, position) {
    const start = position ? 0 : SCORE_HEADER_BYTES;
    const words = page.byteOffset % 4 ? undefined :
      new Uint32Array(page.buffer, page.byteOffset, page.length / 4);
    let id = (position + start - SCORE_HEADER_BYTES) / SCORE_ENTRY_BYTES;
    for (let at = start; at < page.length;) {
      // Consume an aligned group from this read in one pass. At either
      // edge keep scratch between calls and finish via the scalar path.
      if (words && id % SCORE_GROUP === 0 && at + 8 * SCORE_GROUP <= page.length) {
        const high = this.input, low = this.low;
        let lo = 0xffffffff, hi = 0;
        // Only a complete aligned group reaches this loop. Split
        // boundaries still use the ordinary word-at-a-time path.
        for (let i = 0, j = at / 4; i < SCORE_GROUP; i += 2, j += 4) {
          low[id + i] = words[j]; low[id + i + 1] = words[j + 2];
          const a = words[j + 1], b = words[j + 3];
          high[i] = a; high[i + 1] = b;
          lo = Math.min(lo, a, b); hi = Math.max(hi, a, b);
        }
        this.encode(id / SCORE_GROUP, SCORE_GROUP, lo, hi);
        id += SCORE_GROUP; at += 8 * SCORE_GROUP;
        continue;
      }
      this.low[id] = words ? words[at / 4] : page.readUInt32LE(at);
      const row = id % SCORE_GROUP;
      this.input[row] = words ? words[at / 4 + 1] : page.readUInt32LE(at + 4);
      if (row + 1 === SCORE_GROUP || id + 1 === this.low.length)
        this.encode(Math.floor(id / SCORE_GROUP), row + 1);
      id++; at += 8;
    }
  }
  encode(group, rows, lo, hi) {
    const high = this.input;
    if (lo === undefined) {
      lo = hi = high[0];
      for (let i = 1; i < rows; i++) {
        lo = Math.min(lo, high[i]); hi = Math.max(hi, high[i]);
      }
    }
    const widthBeforeFit = 32 - Math.clz32(hi - lo);
    let width = widthBeforeFit, step = 0, intercept = lo;
    this.base[group] = lo;
    // A full tile can trade one payload word for a smaller residual
    // width. Keep random access and the original worst-case slab bound.
    if (rows === SCORE_GROUP && width > 1 && width <= 23) {
      const slope = Math.round((high[rows - 1] - high[0]) / (rows - 1));
      if (slope) {
        let min = high[0], max = min;
        for (let i = 1; i < rows; i++) {
          const value = high[i] - i * slope;
          min = Math.min(min, value); max = Math.max(max, value);
        }
        const bits = 32 - Math.clz32(max - min);
        if (bits < width) {
          // The fitted intercept may be negative. Only the reconstructed
          // word is observable, so store the intercept modulo 2^32.
          intercept = min; width = bits; step = slope;
        }
      }
    }
    let length = Math.ceil(rows * width / 32) + (step ? 1 : 0);
    // For ordered groups only, split each delta into its low bits and a
    // quotient in [0, 127]. The quotient plus its ordinal is strictly
    // increasing and fits eight bitmap words. The low bits stay in row order.
    const lowBits = Math.max(0, widthBeforeFit - 7), words = 8 + 4 * lowBits;
    const reverse = high[0] > high[rows - 1];
    let ordered = rows === SCORE_GROUP && words < length;
    if (ordered) {
      for (let i = 1; i < rows; i++) {
        if (reverse ? high[i] > high[i - 1] : high[i] < high[i - 1]) {
          ordered = false; break;
        }
      }
    }
    if (ordered) {
      this.width[group] = 128 | (reverse ? 64 : 0) | lowBits;
      length = words; width = lowBits;
    } else {
      if (step) {
        this.base[group] = intercept;
        for (let i = 0; i < rows; i++) high[i] = high[i] - i * step - intercept;
        lo = 0;
      }
      this.width[group] = width | (step ? 64 : 0);
    }
    if (!length) return;
    if (this.used + length > this.capacity) {
      assert(this.slabs.length < 16, 'Score tile capacity exceeded');
      this.slabs.push(new Uint32Array(this.capacity)); this.used = 0;
    }
    const index = this.slabs.length - 1, out = this.slabs[index];
    let start = this.used;
    this.locations[group] = (index << 28) | start;
    this.used += length;
    if (ordered) {
      const mask = (1 << width) - 1;
      for (let i = 0; i < rows; i++) {
        const gap = high[i] - lo, rank = reverse ? 127 - i : i;
        const bit = rank + (gap >>> width);
        out[start + (bit >>> 5)] |= 1 << (bit & 31);
        high[i] = gap & mask;
      }
      lo = 0; start += 8;
    } else if (step) out[start++] = step;
    if (!width) return;
    // Two residuals can share a single shift and crossing test when
    // their total width fits one word. Keep an odd tail scalar.
    let i = 0;
    if (width <= 16) {
      for (; i + 1 < rows; i += 2) {
        const pair = (high[i] - lo) | ((high[i + 1] - lo) << width);
        const bit = i * width, at = start + (bit >>> 5), shift = bit & 31;
        out[at] |= pair << shift;
        if (shift + 2 * width > 32) out[at + 1] |= pair >>> (32 - shift);
      }
    }
    for (; i < rows; i++) {
      const value = high[i] - lo, bit = i * width, at = start + (bit >>> 5), shift = bit & 31;
      out[at] |= value << shift;
      if (shift + width > 32) out[at + 1] |= value >>> (32 - shift);
    }
  }
  seal() { this.input = undefined; }
  highWord(id) {
    const group = Math.floor(id / SCORE_GROUP), code = this.width[group];
    let value = this.base[group];
    if (code) {
      const address = this.locations[group], data = this.slabs[address >>> 28];
      const row = id % SCORE_GROUP, width = code & 63;
      let start = address & 0x0fffffff;
      if (code & 128) {
        const rank = code & 64 ? 127 - row : row;
        let left = rank, place = -1;
        for (let j = 0; j < 8; j++) {
          let word = data[start + j];
          const count = bitCount(word);
          if (left < count) {
            while (left > 0) { word &= word - 1; left--; }
            place = j * 32 + 31 - Math.clz32(word & -word);
            break;
          }
          left -= count;
        }
        assert(place >= rank, 'Score quotient outside bitmap');
        value += (place - rank) * (1 << width);
        if (!width) return value >>> 0;
        start += 8;
      } else if (code & 64) {
        value += row * (data[start++] | 0);
        if (!width) return value >>> 0;
      }
      const bit = row * width, shift = bit & 31;
      const word = start + (bit >>> 5);
      let delta = data[word] >>> shift;
      if (shift + width > 32) delta |= data[word + 1] << (32 - shift);
      value += (delta & (0xffffffff >>> (32 - width))) >>> 0;
    }
    return value >>> 0;
  }
  copy(id, output, at) {
    output[at] = this.low[id]; output[at + 1] = this.highWord(id);
  }
  // Gather the selected low words against the right edge. The j-th
  // largest selected ID is at most length - j, so the backward pass
  // never overwrites an unread word. Expand from the other end. Each
  // pair ends before the next input whenever the full result fits.
  packRanks(bits, distinct, words) {
    const data = this.low;
    let end = data.length;
    for (let i = bits.length - 1; i >= 0; i--) {
      let word = bits[i];
      while (word) {
        const bit = 31 - Math.clz32(word);
        data[--end] = data[i * 32 + bit];
        word ^= 1 << bit;
      }
    }
    assert(data.length - end === distinct, 'Score rank count differs');
    let row = 0;
    for (let i = 0; i < bits.length; i++) {
      writeRank(data, i, row);
      let word = bits[i];
      while (word) {
        const id = i * 32 + 31 - Math.clz32(word & -word);
        const at = words + 2 * row++;
        data[at] = data[end++]; data[at + 1] = this.highWord(id);
        word &= word - 1;
      }
    }
    return data.subarray(0, words + 2 * row);
  }
}
const LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;

// Retain the low seven bytes of every literal. If each penultimate
// byte always has the same final byte, the latter needs only a table.
// A collision starts a literal suffix. The preceding bytes remain
// valid under their original keys. No interpretation as floating point.
class ScoreColumns {
  constructor(entries) {
    // All three columns have the same lifetime. The two word views
    // are aligned even when the dictionary has an odd number of rows.
    const data = new ArrayBuffer(7 * entries);
    this.low = new Uint32Array(data, 0, entries);
    this.middle = new Uint16Array(data, 4 * entries, entries);
    this.keys = new Uint8Array(data, 6 * entries, entries);
    this.last = new Uint8Array(256);
    this.seen = new Uint8Array(256);
    this.start = entries; this.tail = undefined;
  }
  append(page, position) {
    const start = position ? 0 : SCORE_HEADER_BYTES;
    // Aligned native words can be read directly in little-endian mode.
    // An unaligned transport view uses the same checked byte decoder.
    const words = page.byteOffset % 4 ? undefined :
      new Uint32Array(page.buffer, page.byteOffset, page.length / 4);
    let id = (position + start - SCORE_HEADER_BYTES) / SCORE_ENTRY_BYTES;
    for (let at = start; at < page.length; at += 8, id++) {
      const low = words ? words[at / 4] : page.readUInt32LE(at);
      const high = words ? words[at / 4 + 1] : page.readUInt32LE(at + 4);
      const key = high >>> 16 & 255, last = high >>> 24;
      this.low[id] = low; this.middle[id] = high; this.keys[id] = key;
      if (this.tail) { this.tail[id - this.start] = last; continue; }
      if (!this.seen[key]) {
        this.seen[key] = 1; this.last[key] = last;
      } else if (this.last[key] !== last) {
        this.start = id;
        this.tail = new Uint8Array(this.low.length - id);
        this.tail[0] = last;
      }
    }
  }
  get backing() {
    return this.low.buffer.byteLength + this.last.length +
      (this.seen?.length ?? 0) + (this.tail?.length ?? 0);
  }
  seal() {
    this.seen = undefined;
  }
  copy(id, output, at) {
    const key = this.keys[id], last = id < this.start ? this.last[key] : this.tail[id - this.start];
    output[at] = this.low[id];
    output[at + 1] = this.middle[id] | key << 16 | last << 24;
  }
}
const assert = (ok, message) => { if (!ok) throw new Error(message); };
function add(stats, key, value = 1) { if (stats) stats[key] = (stats[key] ?? 0) + value; }
// Rank the set bits preceding one ID within its 32-bit occupancy word.
function bitCount(word) {
  word -= (word >>> 1) & 0x55555555;
  word = (word & 0x33333333) + ((word >>> 2) & 0x33333333);
  return Math.imul((word + (word >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}
// Predict the same reservation for earlier cache owners and for the
// dictionary itself. In particular, the sample bitmap must leave room
// for the identity and decoder reservations that can arrive later.
function scoreCharge(bytes) {
  const { entries, file } = bytes.manifest.scores;
  const available = bytes.cache.maxBytes - bytes.cache.reservedBytes;
  const mask = Math.ceil(entries / 32) * 4;
  const tracking = bytes.manifest.remappedDocuments && entries >= 32768 &&
    available - file.bytes >= 32 * PAGE_BYTES + mask;
  // Hold room for literal fallback, lookup tables and all column
  // wrappers until both hashes have passed and unused space can return.
  const columns = tracking && LITTLE_ENDIAN && entries >= 65536 &&
    available - file.bytes >= 32 * PAGE_BYTES + mask + COLUMN_CHARGE;
  const tiles = columns && entries >= 131072 && entries <= 0x3fffffff &&
    available - file.bytes >= 32 * PAGE_BYTES + mask + tileOverhead(entries);
  return file.bytes + RESIDENT_SCORE_BOOKKEEPING_BYTES + (tracking ? mask + 256 : 0) +
    (tiles ? tileOverhead(entries) : columns ? COLUMN_CHARGE : 0);
}

function enter(bytes) {
  bytes.dictionaryTransport.activeFrames++;
  bytes.dictionaryTransport.peakActiveFrames = Math.max(bytes.dictionaryTransport.peakActiveFrames,
    bytes.dictionaryTransport.activeFrames);
}

/** One immutable value table. Cache reservations cover pending and ready backing.
 * The reservation excludes ordinary score-page admission, including late reads.
 * Busy callers use paged resolution; no query joins the initiating adapter read. */
export class ResidentScores {
  #values;
  #columns;
  #usage;
  #rankWords;
  constructor(bytes) {
    this.bytes = bytes; this.state = 'absent'; this.token = undefined; this.backingBytes = 0;
    this.loadsStarted = 0; this.loadsCompleted = 0; this.loadFailures = 0;
    this.loadReadCalls = 0; this.loadReadBytes = 0; this.retiredLoads = 0;
    this.directFrames = 0; this.directRows = 0;
    this.busyFallbacks = 0; this.budgetFallbacks = 0; this.staleFallbacks = 0;
    this.peakBackingBytes = 0; this.peakReservationBytes = 0;
  }
  current(epoch, cacheEpoch) {
    return epoch === this.bytes.cacheEpoch && cacheEpoch === this.bytes.cache.epoch;
  }
  retire() {
    if (this.state === 'loading') {
      this.state = 'retired-loading'; this.retiredLoads++;
    } else if (this.state === 'ready') {
      this.#values = this.#columns = this.#usage = this.#rankWords = undefined;
      this.backingBytes = 0; this.state = 'absent';
      this.bytes.cache.releaseReservation(this.token); this.token = undefined;
    }
  }
  get compacted() { return !!this.#rankWords; }
  get drainingColumns() {
    // Repeated complete frames allow the reader to release secondary
    // descriptor storage while it is still learning score literals.
    return this.compacted || (!!this.#usage &&
      this.#usage.revisited >= this.bytes.manifest.scores.entries / 16);
  }
  snapshot() {
    return {
      state: this.state, backingBytes: this.backingBytes, reservationBytes: this.token?.charge ?? 0,
      compact: !!this.#rankWords, sampledWords: this.#usage?.distinct ?? 0,
      activeLoads: Number(this.state === 'loading' || this.state === 'retired-loading'),
      retiredLoadsActive: Number(this.state === 'retired-loading'),
      loadsStarted: this.loadsStarted, loadsCompleted: this.loadsCompleted, loadFailures: this.loadFailures,
      loadReadCalls: this.loadReadCalls, loadReadBytes: this.loadReadBytes, retiredLoads: this.retiredLoads,
      directFrames: this.directFrames, directRows: this.directRows,
      busyFallbacks: this.busyFallbacks, budgetFallbacks: this.budgetFallbacks, staleFallbacks: this.staleFallbacks,
      peakBackingBytes: this.peakBackingBytes, peakReservationBytes: this.peakReservationBytes,
    };
  }
  // The original dictionary is immutable and both hashes have passed.
  // A bitmap records touched words, without retaining frame or query IDs.
  // Reuse the tiled owner's charge when all three layouts fit at
  // their respective peaks. Otherwise reserve both tables together.
  compact(usage) {
    usage.done = true;
    const { cache, scope } = this.bytes;
    const { bits, distinct } = usage;
    const words = rankLength(bits.length);
    const backing = distinct * 8 + bits.byteLength + words * 4;
    if (!distinct || backing > this.backingBytes / 3) return;
    if (this.#columns instanceof ScoreTiles &&
        words + 2 * distinct <= this.#columns.low.length &&
        this.#columns.low.byteLength + backing + TILE_OWNERS <= this.token.charge) {
      // Publish the ranks in the old low column first, releasing all
      // high slabs before allocating the exact copy. No await or caller
      // callback can observe the transition. Permit ordinary late pages.
      this.#values = this.#columns.packRanks(bits, distinct, words);
      this.#columns = undefined; this.#rankWords = words;
      this.token.excludedPrefix = scope + ':score-rank:';
      this.backingBytes = this.#values.buffer.byteLength + bits.byteLength;
      this.peakBackingBytes = Math.max(this.peakBackingBytes, this.backingBytes + this.#values.byteLength);
      this.#values = this.#values.slice();
      this.backingBytes = backing;
      cache.shrinkReservation(this.token, backing + 768);
      return;
    }
    const next = cache.reserve(scope, backing + 768, this, scope + ':score-rank:');
    if (!next) return;
    try {
      // Grouped bitmap ranks followed by the literal native word
      // pairs. Store rank in rows, independent of the array's byte size.
      const packed = new Uint32Array(words + 2 * distinct);
      const source = this.#values;
      let row = 0;
      for (let i = 0; i < bits.length; i++) {
        writeRank(packed, i, row);
        let word = bits[i];
        while (word) {
          const id = i * 32 + 31 - Math.clz32(word & -word);
          const from = (SCORE_HEADER_BYTES + id * SCORE_ENTRY_BYTES) / 4;
          const to = words + 2 * row++;
          if (this.#columns) this.#columns.copy(id, packed, to);
          else { packed[to] = source[from]; packed[to + 1] = source[from + 1]; }
          word &= word - 1;
        }
      }
      assert(row === distinct, 'Score rank count differs');
      this.#rankWords = words; this.#values = packed; this.#columns = undefined;
      this.peakBackingBytes = Math.max(this.peakBackingBytes, this.backingBytes + backing - bits.byteLength);
      this.peakReservationBytes = Math.max(this.peakReservationBytes, this.token.charge + next.charge);
      this.backingBytes = backing;
      const prior = this.token; this.token = next;
      cache.releaseReservation(prior);
    } finally {
      if (this.token !== next) cache.releaseReservation(next);
    }
  }
  // Only a late paged lookup needs room for insertions. Give each
  // 512-ID region sixteen spare literals. Ranks inside a region can
  // then change without moving any words belonging to other regions.
  #extend(usage) {
    usage.late = null;
    const { cache, scope } = this.bytes;
    // Expand the prefix to individually mutable ranks only when a
    // late literal arrives. Charge both representations before copying.
    const n = usage.bits.length, prefix = this.#rankWords;
    const extra = Math.ceil(n / 16) * 16, growth = n - prefix + 2 * extra;
    const backing = this.backingBytes + 4 * growth;
    if (backing > this.bytes.manifest.scores.file.bytes / 3) return;
    const next = cache.reserve(scope, backing + 768, this, scope + ':score-rank:');
    if (!next) return;
    try {
      const prior = this.#values, packed = new Uint32Array(prior.length + growth);
      for (let i = 0; i < n; i++) packed[i] = readRank(prior, i) + (i & ~15);
      for (let start = 0; start < n; start += 16) {
        const at = prefix + 2 * readRank(prior, start);
        const end = start + 16 < n ? prefix + 2 * readRank(prior, start + 16) : prior.length;
        packed.set(prior.subarray(at, end), n + 2 * packed[start]);
      }
      usage.late = Buffer.from(packed.buffer);
      this.#rankWords = n; this.#values = packed;
      this.peakBackingBytes = Math.max(this.peakBackingBytes, this.backingBytes + packed.byteLength);
      this.peakReservationBytes = Math.max(this.peakReservationBytes, this.token.charge + next.charge);
      this.backingBytes = backing;
      const old = this.token; this.token = next;
      cache.releaseReservation(old);
    } finally {
      if (this.token !== next) cache.releaseReservation(next);
    }
  }
  // The paged caller already checked the extent and copied the literal
  // for this frame. Never retain the borrowed transport view or join a
  // pending load. Recheck the epoch and membership after every await.
  rememberLiteral(id, bytes, within, epoch, cacheEpoch) {
    if (!this.#rankWords || !this.current(epoch, cacheEpoch)) return;
    const usage = this.#usage, index = id >>> 5, bit = 1 << (id & 31);
    const bits = usage.bits, word = bits[index];
    if (word & bit) return;
    if (usage.late === undefined) this.#extend(usage);
    if (!usage.late) return;
    const packed = this.#values, n = this.#rankWords, stop = Math.min(n, (index | 15) + 1);
    const used = packed[stop - 1] + bitCount(bits[stop - 1]);
    const limit = stop < n ? packed[stop] : (packed.length - n) / 2;
    if (used >= limit) return;
    const at = n + 2 * (packed[index] + bitCount(word & (bit - 1)));
    packed.copyWithin(at + 2, at, n + 2 * used);
    bytes.copy(usage.late, at * 4, within, within + SCORE_ENTRY_BYTES);
    for (let i = index + 1; i < stop; i++) packed[i]++;
    bits[index] |= bit;
  }
  copy(frame, ids, stats) {
    // No await, returned view, float conversion or per-row temporary byte view.
    // Both owned buffers and both score layouts are word aligned. Use the
    // same native word order at each end, preserving every literal score bit.
    const source = this.#values;
    const output = new Uint32Array(frame.buffer, frame.byteOffset, frame.length / 4);
    const compact = frame.readUInt32LE(0) === SHORT_FRAME_TAG;
    const stride = compact ? SHORT_RECORD_BYTES : HYBRID_RECORD_BYTES, scoreAt = compact ? 20 : 32;
    let copied = 0, missing = false;
    const usage = this.#usage, rankWords = this.#rankWords;
    const before = usage?.distinct;
    for (let row = 0; row < ids.length; row++) {
      const id = ids[row];
      if (id === RESOLVED) continue;
      let from = (SCORE_HEADER_BYTES + id * SCORE_ENTRY_BYTES) / 4;
      if (rankWords) {
        const index = id >>> 5, bit = 1 << (id & 31), word = usage.bits[index];
        if (!(word & bit)) { missing = true; continue; }
        const rank = usage.late ? source[index] : readRank(source, index);
        from = rankWords + 2 * (rank + bitCount(word & (bit - 1)));
      } else if (usage && !usage.done) {
        const index = id >>> 5, bit = 1 << (id & 31);
        if (!(usage.bits[index] & bit)) { usage.bits[index] |= bit; usage.distinct++; }
      }
      const to = (HYBRID_FRAME_HEADER + row * stride + scoreAt) / 4;
      if (this.#columns) this.#columns.copy(id, output, to);
      else { output[to] = source[from]; output[to + 1] = source[from + 1]; }
      ids[row] = RESOLVED; copied++;
    }
    this.directFrames++; this.directRows += copied;
    this.bytes.dictionaryTransport.rowsResolved += copied; add(stats, 'hybridScoreRowsResolved', copied);
    if (usage && !usage.done) {
      usage.rows += copied;
      // A first visit teaches us a new literal. Only repeated uses
      // support an early conversion. Keep the ordinary upper limit and
      // the same size and peak reservation checks in compact().
      const entries = this.bytes.manifest.scores.entries;
      const repeated = usage.rows - usage.distinct;
      // A complete frame with no new literal demonstrates reuse across
      // resolutions, not just repeated IDs inside a newly seen frame.
      // Credit that reuse even if a later frame brings in new words.
      if (before === usage.distinct) usage.revisited += copied;
      // Under pressure, count a run of entirely familiar frames more
      // strongly. Reset on the first new literal or incomplete frame.
      if (copied === ids.length && before === usage.distinct) usage.run += copied;
      else usage.run = 0;
      const cache = this.bytes.cache;
      const stable = usage.run >= entries / 128 && cache.retained >= cache.maxBytes * 7 / 8;
      const credit = usage.revisited * (stable ? 5 / 8 : 1 / 2);
      // When space is tight, a continuous run of familiar frames
      // can justify releasing the full table sooner. Scale the run
      // by the observed vocabulary. A new literal restarts the run.
      // Leave ordinary conversion available if a peer owns the space.
      // After sampling 3/32 of the table, let complete earlier
      // repeats cover part of the vocabulary. A new literal still
      // breaks the current run and the pressure check remains in force.
      const familiar = usage.rows * 32 >= entries * 3 && usage.revisited * 2 >= usage.distinct &&
        this.#columns instanceof ScoreTiles;
      const covered = stable && usage.rows >= entries / 16 &&
        usage.run * (familiar ? 8 : 6) >= usage.distinct * 3 &&
        usage.distinct * 8 + 2 * usage.bits.byteLength + 768 <= cache.maxBytes - cache.reservedBytes;
      if (covered || usage.rows >= entries / 4 || repeated + credit >= entries / 8)
        this.compact(usage);
    }
    return missing ? undefined : frame;
  }
  resolve(frame, ids, stats, epoch, cacheEpoch) {
    if (!ids) return frame;
    if (!this.current(epoch, cacheEpoch)) {
      this.staleFallbacks++;
      return resolveScoreFrame(this.bytes, frame, ids, stats, epoch, cacheEpoch);
    }
    if (this.state === 'ready') {
      enter(this.bytes);
      let resolved;
      try { resolved = this.copy(frame, ids, stats); }
      finally { this.bytes.dictionaryTransport.activeFrames--; }
      // Late IDs use normal page lookup, including its epoch and clear rules.
      return resolved ?? resolveScoreFrame(this.bytes, frame, ids, stats, epoch, cacheEpoch);
    }
    if (this.state !== 'absent') {
      this.busyFallbacks++;
      return resolveScoreFrame(this.bytes, frame, ids, stats, epoch, cacheEpoch);
    }
    const size = this.bytes.manifest.scores.file.bytes;
    const charge = scoreCharge(this.bytes);
    // A valid larger paged dictionary remains supported even if a single
    // platform Buffer cannot represent it. There is no new wire-size ceiling.
    const token = size <= bufferConstants.MAX_LENGTH
      ? this.bytes.cache.reserve(this.bytes.scope, charge, this, this.bytes.scope + ':' + SCORE_FILE + ':')
      : undefined;
    if (!token) {
      this.budgetFallbacks++;
      return resolveScoreFrame(this.bytes, frame, ids, stats, epoch, cacheEpoch);
    }
    this.token = token; this.state = 'loading'; this.loadsStarted++;
    this.peakReservationBytes = Math.max(this.peakReservationBytes, charge);
    // State and complete reservation are published before allocation or callback.
    return this.loadAndResolve(frame, ids, stats, epoch, cacheEpoch, token);
  }
  async loadAndResolve(frame, ids, stats, epoch, cacheEpoch, token) {
    enter(this.bytes);
    let target, fullHash, valuesHash;
    try {
      const scores = this.bytes.manifest.scores, size = scores.file.bytes;
      const bitmapBytes = Math.ceil(scores.entries / 32) * 4;
      const extra = token.charge - size - RESIDENT_SCORE_BOOKKEEPING_BYTES - bitmapBytes - 256;
      const tiled = extra === tileOverhead(scores.entries);
      const columnMode = tiled || extra === COLUMN_CHARGE;
      target = tiled ? new ScoreTiles(scores.entries) :
        columnMode ? new ScoreColumns(scores.entries) : Buffer.allocUnsafeSlow(size);
      this.backingBytes = columnMode ? target.backing : target.buffer.byteLength;
      this.peakBackingBytes = Math.max(this.peakBackingBytes, this.backingBytes);
      fullHash = createHash('sha256'); valuesHash = createHash('sha256');
      // The whole dictionary is already reserved. Only its sequential
      // loading owner coalesces reads; concurrent paged lookups stay independent.
      // Bound the transient transport range independently of table size.
      // An overlapping caller can always resolve its own small intervals.
      const span = 8 * PAGE_BYTES;
      // Once another frame needs independent reads, finish this load
      // in larger bounded intervals. Never share a pending read or its
      // unverified values. Earlier loads do not influence a new owner.
      const baseline = this.busyFallbacks;
      for (let position = 0; position < size;) {
        // Keep small dictionaries on the original eight-page path.
        // Large reserved tables can widen after a verified header.
        const serial = size > 16 * span ? serialReadSpan(position, span) : span;
        const range = this.busyFallbacks === baseline ? serial : 64 * PAGE_BYTES;
        const length = Math.min(range, size - position);
        const page = await this.bytes.store.read(SCORE_FILE, position, length);
        assert(page.length === length, 'Incomplete resident score dictionary read');
        this.loadReadCalls++; this.loadReadBytes += length;
        if (stats) { stats.readCalls++; stats.bytes += length; stats.metadataPages++; }
        // A clear may have run synchronously inside read or while it was pending.
        // Do not retain this transport view or issue another read for a retired load.
        if (this.state !== 'loading' || !this.current(epoch, cacheEpoch)) break;
        if (position === 0) validateScoreHeader(readBuffer(page.subarray(0, PAGE_BYTES)), scores);
        if (columnMode) {
          target.append(readBuffer(page), position);
          this.backingBytes = target.backing;
          this.peakBackingBytes = Math.max(this.peakBackingBytes, this.backingBytes);
        } else target.set(page, position);
        fullHash.update(page);
        valuesHash.update(position === 0 ? page.subarray(SCORE_HEADER_BYTES) : page);
        position += length;
      }
      if (this.state === 'loading' && this.current(epoch, cacheEpoch)) {
        assert(fullHash.digest('hex') === scores.file.sha256 &&
          valuesHash.digest('hex') === scores.valuesSha256, 'Resident score dictionary digest differs');
        if (token.charge > size + RESIDENT_SCORE_BOOKKEEPING_BYTES) {
          const bits = new Uint32Array(Math.ceil(scores.entries / 32));
          this.#usage = { bits, distinct: 0, rows: 0, revisited: 0, run: 0, done: false };
          this.backingBytes += bits.byteLength;
          this.peakBackingBytes = Math.max(this.peakBackingBytes, this.backingBytes);
        }
        // Publish only after both digests match. The sparse owner
        // still materializes native word pairs on later conversion.
        if (columnMode) {
          target.seal();
          this.backingBytes = target.backing + bitmapBytes;
          this.bytes.cache.shrinkReservation(token, this.backingBytes + (tiled ? TILE_OWNERS : COLUMN_CHARGE));
          this.#columns = target;
        } else this.#values = new Uint32Array(target.buffer, target.byteOffset, target.length / 4);
        target = undefined; this.state = 'ready'; this.loadsCompleted++;
        if (!this.bytes.scoreHeaderValidated) {
          this.bytes.scoreHeaderValidated = true; this.bytes.dictionaryTransport.headersValidated++;
          add(stats, 'hybridScoreHeadersValidated');
        }
        return this.copy(frame, ids, stats);
      }
      this.staleFallbacks++;
    } catch (error) {
      // Do not use the thrown value as a failure flag: undefined is a valid reason.
      this.loadFailures++; throw error;
    } finally {
      target = undefined; fullHash = undefined; valuesHash = undefined;
      if (this.state !== 'ready') {
        this.backingBytes = 0; this.state = 'absent'; this.token = undefined;
        this.bytes.cache.releaseReservation(token);
      }
      this.bytes.dictionaryTransport.activeFrames--;
    }
    // The retired initiating frame still completes against its captured epochs.
    // Cache page/frame admission therefore remains suppressed after clear.
    return resolveScoreFrame(this.bytes, frame, ids, stats, epoch, cacheEpoch);
  }
}

/** Explicit mode over the same format, metadata materializer and owned frames. */
export class ResidentHybridBytes extends HybridBytes {
  constructor(store, manifest, cache) {
    super(store, manifest, cache);
    this.residentScores = new ResidentScores(this);
  }
  resolveScores(frame, ids, stats, epoch, cacheEpoch) {
    return this.residentScores.resolve(frame, ids, stats, epoch, cacheEpoch);
  }
  get directoryScoreReservationBytes() {
    return this.residentScores.token || this.manifest.scores.mode !== 'global' ? 0 :
      scoreCharge(this);
  }
  residentSnapshot() { return this.residentScores.snapshot(); }
}
