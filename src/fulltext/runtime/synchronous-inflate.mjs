// Bounded raw-DEFLATE decoder following RFC 1951, sections 3.2.2–3.2.7.
// No compressor, stream, dictionary, global mutable workspace, or native handle.
// Exact-size synchronous calls reuse tables and caller output, then release both views.
const LENGTH_BASE = new Uint16Array([3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258]);
const LENGTH_EXTRA = new Uint8Array([0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0]);
const DISTANCE_BASE = new Uint16Array([1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577]);
const DISTANCE_EXTRA = new Uint8Array([0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13]);
const LENGTH_ORDER = new Uint8Array([16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15]);

function invalid(message) {
  const error = new Error(message); error.code = 'ERR_PAGED_DEFLATE'; return error;
}
// Direct entries fit in 13 bits. A marked cell points to a suffix row.
// Each suffix row stores its offset in eleven bits and its width
// in the next four. Both dynamic alphabets fit below 2048 slots.
const ROW = 0x8000, OFFSET = 0x7ff;
const LITERAL_ROOT = 10, DISTANCE_ROOT = 9;
function tableSlots(rootBits, symbols) {
  // In canonical order, leaf depths never decrease. For each suffix
  // width w, only the first row reaching w can include shorter codes.
  // A uniform row costs one slot per leaf. Charge mixed rows another
  // 2^w slots apiece for w = 2..15-rootBits (width one is uniform).
  return (1 << rootBits) + symbols + (1 << (16 - rootBits)) - 4;
}
const LITERAL_SLOTS = tableSlots(LITERAL_ROOT, 286);
const DISTANCE_SLOTS = tableSlots(DISTANCE_ROOT, 32);
function reverseCode(code, bits) {
  code = ((code & 0x5555) << 1) | ((code >>> 1) & 0x5555);
  code = ((code & 0x3333) << 2) | ((code >>> 2) & 0x3333);
  code = ((code & 0x0f0f) << 4) | ((code >>> 4) & 0x0f0f);
  return (((code & 255) << 8) | (code >>> 8)) >>> (16 - bits);
}
function table(lengths, start, count, target, counts, next, kind, rootBits = 15) {
  counts.fill(0);
  let maximum = 0;
  for (let i = start; i < start + count; i++) {
    const bits = lengths[i];
    if (bits > 15) throw invalid('Invalid Huffman code length');
    if (bits) { counts[bits]++; if (bits > maximum) maximum = bits; }
  }
  if (!maximum) {
    if (kind !== 'distance') throw invalid('Missing Huffman alphabet');
    target[0] = 0; return 0;
  }
  let remaining = 1, code = 0;
  for (let bits = 1; bits <= maximum; bits++) {
    remaining = remaining * 2 - counts[bits];
    if (remaining < 0) throw invalid('Oversubscribed Huffman alphabet');
    code = (code + counts[bits - 1]) * 2; next[bits] = code;
  }
  if (remaining && (kind === 'lengths' || maximum !== 1)) throw invalid('Incomplete Huffman alphabet');
  const width = Math.min(maximum, rootBits), size = 1 << width;
  let free = size;
  // Every used width has a fresh next code above. A complete tree
  // overwrites every slot. The only permitted incomplete tree has
  // one symbol of width one, leaving its other branch invalid.
  if (maximum > width) {
    target.fill(0, 0, size);
    // Codes of each width occupy one consecutive interval. Allocate
    // each root prefix at the longest width it will need, exactly once.
    for (let bits = maximum; bits > width; bits--) {
      if (!counts[bits]) continue;
      const extra = bits - width, last = (next[bits] + counts[bits] - 1) >>> extra;
      for (let prefix = next[bits] >>> extra; prefix <= last; prefix++) {
        const key = reverseCode(prefix, width);
        if (target[key]) continue;
        if (free > OFFSET || free + (1 << extra) > target.length) throw invalid('Huffman table extent');
        target[key] = ROW | (extra << 11) | free;
        free += 1 << extra;
      }
    }
  } else if (remaining) target[1] = 0;
  for (let symbol = 0; symbol < count; symbol++) {
    const bits = lengths[start + symbol];
    if (!bits) continue;
    const reversed = reverseCode(next[bits]++, bits);
    const entry = (symbol << 4) | bits, step = 1 << bits;
    if (bits <= width) {
      for (let i = reversed; i < size; i += step) target[i] = entry;
      continue;
    }
    const row = target[reversed & (size - 1)];
    const base = row & OFFSET, span = 1 << ((row >>> 11) & 15);
    for (let i = reversed >>> width; i < span; i += step >>> width) target[base + i] = entry;
  }
  return maximum;
}
const FIXED_LITERAL = new Uint16Array(512), FIXED_DISTANCE = new Uint16Array(32);
{
  const lengths = new Uint8Array(288), counts = new Uint16Array(16), next = new Uint16Array(16);
  lengths.fill(8, 0, 144); lengths.fill(9, 144, 256); lengths.fill(7, 256, 280); lengths.fill(8, 280);
  table(lengths, 0, 288, FIXED_LITERAL, counts, next, 'literal');
  lengths.fill(5, 0, 32); table(lengths, 0, 32, FIXED_DISTANCE, counts, next, 'distance');
}
// All mutable typed-array backing owned by one decoder. Constants above are
// immutable module-private tables; their exact backing is separately exported.
export const SYNC_INFLATE_CONSTANT_BYTES = LENGTH_BASE.byteLength + LENGTH_EXTRA.byteLength + DISTANCE_BASE.byteLength + DISTANCE_EXTRA.byteLength + LENGTH_ORDER.byteLength + FIXED_LITERAL.byteLength + FIXED_DISTANCE.byteLength;
export const SYNC_INFLATE_WORKSPACE_BYTES = (LITERAL_SLOTS + DISTANCE_SLOTS) * 2 + 128 * 2 + 320 + 19 + 2 * 16 * 2;
export class SynchronousInflate {
  constructor() {
    // All seven tables have the decoder lifetime. Place the word
    // tables first so both byte arrays can use the exact odd tail.
    const data = new ArrayBuffer(SYNC_INFLATE_WORKSPACE_BYTES);
    const codes = (LITERAL_SLOTS + DISTANCE_SLOTS) * 2;
    const counts = codes + 128 * 2, lengths = counts + 2 * 16 * 2;
    this.literal = new Uint16Array(data, 0, LITERAL_SLOTS);
    this.distance = new Uint16Array(data, LITERAL_SLOTS * 2, DISTANCE_SLOTS);
    this.codeTable = new Uint16Array(data, codes, 128);
    this.lengths = new Uint8Array(data, lengths, 320);
    this.codeLengths = new Uint8Array(data, lengths + 320, 19);
    this.counts = new Uint16Array(data, counts, 16);
    this.next = new Uint16Array(data, counts + 16 * 2, 16);
    this.input = undefined; this.output = undefined; this.written = 0;
    this.bitAt = 0; this.bitLimit = 0;
    this.literalBits = 0; this.distanceBits = 0; this.active = false;
  }
  bits(count) {
    const at = this.bitAt;
    if (at + count > this.bitLimit) throw invalid('Truncated DEFLATE input');
    const offset = Math.floor(at / 8), bytes = this.input;
    const value = (bytes[offset] | bytes[offset + 1] << 8 | bytes[offset + 2] << 16) >>> (at % 8);
    this.bitAt = at + count;
    return value & ((1 << count) - 1);
  }
  symbol(codes, maximum) {
    const at = this.bitAt, offset = Math.floor(at / 8), bytes = this.input;
    const window = (bytes[offset] | bytes[offset + 1] << 8 | bytes[offset + 2] << 16) >>> (at % 8);
    const entry = codes[window & ((1 << maximum) - 1)], width = entry & 15;
    if (!width) throw invalid('Invalid DEFLATE Huffman symbol');
    if (at + width > this.bitLimit) throw invalid('Truncated DEFLATE Huffman symbol');
    this.bitAt = at + width;
    return entry >>> 4;
  }
  dynamic() {
    const literals = this.bits(5) + 257, distances = this.bits(5) + 1, codes = this.bits(4) + 4;
    if (literals > 286) throw invalid('Reserved literal/length alphabet size');
    this.codeLengths.fill(0);
    for (let i = 0; i < codes; i++) this.codeLengths[LENGTH_ORDER[i]] = this.bits(3);
    const codeBits = table(this.codeLengths, 0, 19, this.codeTable, this.counts, this.next, 'lengths');
    let at = 0;
    const total = literals + distances;
    while (at < total) {
      const symbol = this.symbol(this.codeTable, codeBits);
      if (symbol < 16) { this.lengths[at++] = symbol; continue; }
      let value = 0, count;
      if (symbol === 16) {
        if (!at) throw invalid('Code-length repeat has no predecessor');
        value = this.lengths[at - 1]; count = this.bits(2) + 3;
      } else if (symbol === 17) count = this.bits(3) + 3;
      else if (symbol === 18) count = this.bits(7) + 11;
      else throw invalid('Reserved code-length symbol');
      if (at + count > total) throw invalid('Code-length repeat exceeds alphabet');
      this.lengths.fill(value, at, at + count); at += count;
    }
    if (!this.lengths[256]) throw invalid('Missing end-of-block symbol');
    this.literalBits = table(this.lengths, 0, literals, this.literal, this.counts, this.next, 'literal', LITERAL_ROOT);
    this.distanceBits = table(this.lengths, literals, distances, this.distance, this.counts, this.next, 'distance', DISTANCE_ROOT);
  }
  // Exact-size, uninterrupted decode. Dynamic headers reuse the strict shared
  // builders; hot literal/match loops keep their cursor and output position local.
  decode(bytes, output) {
    if (this.decodeWithin(bytes, output) !== output.length) throw invalid('Decoded page differs from declared length');
    return output;
  }
  // Decode a page of unknown size into the start of the output and return its size.
  decodeWithin(bytes, output) {
    if (this.active) throw invalid('Decoder already has an active page');
    if (!(bytes instanceof Uint8Array) || !(output instanceof Uint8Array)) throw new TypeError('Decoder requires byte views');
    if (!bytes.length) throw invalid('Empty compressed page');
    if (bytes.buffer === output.buffer && bytes.byteOffset < output.byteOffset + output.byteLength &&
        output.byteOffset < bytes.byteOffset + bytes.byteLength) throw invalid('Input and output overlap');
    this.active = true; this.input = bytes; this.output = output;
    this.bitAt = 0; this.bitLimit = bytes.length * 8; this.written = 0;
    let at = 0, written = 0, final = 0;
    const limit = this.bitLimit;
    try {
      do {
        this.bitAt = at;
        final = this.bits(1);
        const kind = this.bits(2);
        at = this.bitAt;
        if (kind === 0) {
          this.bitAt = Math.ceil(at / 8) * 8;
          const length = this.bits(16), complement = this.bits(16);
          at = this.bitAt;
          if ((length ^ 0xffff) !== complement) throw invalid('Stored block length complement differs');
          if (at + length * 8 > limit) throw invalid('Truncated stored block');
          if (written + length > output.length) throw invalid('Decoded page exceeds declared length');
          const start = at / 8;
          for (let i = 0; i < length; i++) output[written++] = bytes[start + i];
          at += length * 8;
          continue;
        }
        if (kind === 3) throw invalid('Reserved DEFLATE block kind');
        let literal = FIXED_LITERAL, distance = FIXED_DISTANCE;
        let literalBits = 9, distanceBits = 5;
        if (kind === 2) {
          this.dynamic();
          at = this.bitAt; literal = this.literal; distance = this.distance;
          literalBits = this.literalBits; distanceBits = this.distanceBits;
        }
        const literalMask = (1 << literalBits) - 1, distanceMask = (1 << distanceBits) - 1;
        // A code needs at most 15 bits, so refilling one byte at a time holds
        // at most 22 bits. Read-ahead stays local and never advances consumption.
        let inputAt = Math.floor(at / 8), hold = 0, available = 0;
        if (inputAt < bytes.length) {
          const used = at % 8;
          hold = bytes[inputAt++] >>> used; available = 8 - used;
        }
        for (;;) {
          while (available < literalBits && inputAt < bytes.length) {
            hold |= bytes[inputAt++] << available; available += 8;
          }
          const literalKey = hold & literalMask;
          let entry = literal[literalKey & ((1 << LITERAL_ROOT) - 1)];
          if (entry & ROW) {
            const mask = (1 << ((entry >>> 11) & 15)) - 1;
            entry = literal[(entry & OFFSET) + ((literalKey >>> LITERAL_ROOT) & mask)];
          }
          const width = entry & 15;
          if (!width) throw invalid('Invalid DEFLATE Huffman symbol');
          if (width > available) throw invalid('Truncated DEFLATE Huffman symbol');
          hold >>>= width; available -= width;
          const symbol = entry >>> 4;
          if (symbol < 256) {
            if (written >= output.length) throw invalid('Decoded page exceeds declared length');
            output[written++] = symbol;
            continue;
          }
          if (symbol === 256) break;
          if (symbol > 285) throw invalid('Reserved DEFLATE length symbol');
          const code = symbol - 257, extra = LENGTH_EXTRA[code];
          while (available < extra && inputAt < bytes.length) {
            hold |= bytes[inputAt++] << available; available += 8;
          }
          if (extra > available) throw invalid('Truncated DEFLATE input');
          const length = LENGTH_BASE[code] + (hold & ((1 << extra) - 1));
          hold >>>= extra; available -= extra;
          while (available < distanceBits && inputAt < bytes.length) {
            hold |= bytes[inputAt++] << available; available += 8;
          }
          const distanceKey = hold & distanceMask;
          let distanceEntry = distance[distanceKey & ((1 << DISTANCE_ROOT) - 1)];
          if (distanceEntry & ROW) {
            const mask = (1 << ((distanceEntry >>> 11) & 15)) - 1;
            distanceEntry = distance[(distanceEntry & OFFSET) + ((distanceKey >>> DISTANCE_ROOT) & mask)];
          }
          const distanceWidth = distanceEntry & 15;
          if (!distanceWidth) throw invalid('Invalid DEFLATE Huffman symbol');
          if (distanceWidth > available) throw invalid('Truncated DEFLATE Huffman symbol');
          hold >>>= distanceWidth; available -= distanceWidth;
          const distanceCode = distanceEntry >>> 4;
          if (distanceCode > 29) throw invalid('Reserved DEFLATE distance symbol');
          const distanceExtra = DISTANCE_EXTRA[distanceCode];
          while (available < distanceExtra && inputAt < bytes.length) {
            hold |= bytes[inputAt++] << available; available += 8;
          }
          if (distanceExtra > available) throw invalid('Truncated DEFLATE input');
          const back = DISTANCE_BASE[distanceCode] + (hold & ((1 << distanceExtra) - 1));
          hold >>>= distanceExtra; available -= distanceExtra;
          if (back > written) throw invalid('DEFLATE distance precedes page output');
          const end = written + length;
          if (end > output.length) throw invalid('Decoded page exceeds declared length');
          // Forward copy preserves matches whose length exceeds their distance.
          while (written < end) { output[written] = output[written - back]; written++; }
        }
        at = inputAt * 8 - available;
      } while (!final);
      if (Math.ceil(at / 8) !== bytes.length) throw invalid('Compressed page has trailing bytes');
      return written;
    } finally {
      this.written = written;
      this.input = undefined; this.output = undefined;
      this.bitAt = 0; this.bitLimit = 0; this.active = false;
    }
  }
}
