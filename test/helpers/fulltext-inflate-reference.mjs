// Bounded raw-DEFLATE decoder following RFC 1951, sections 3.2.2–3.2.7.
// No compressor, stream, dictionary, global mutable workspace, or native handle.
// Tables and caller output are reused; decode() does not retain input/output.
const LENGTH_BASE = new Uint16Array([3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258]);
const LENGTH_EXTRA = new Uint8Array([0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0]);
const DISTANCE_BASE = new Uint16Array([1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577]);
const DISTANCE_EXTRA = new Uint8Array([0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13]);
const LENGTH_ORDER = new Uint8Array([16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15]);

function invalid(message) {
  const error = new Error(message); error.code = 'ERR_PAGED_DEFLATE'; return error;
}
function table(lengths, start, count, target, counts, next, kind) {
  counts.fill(0); next.fill(0);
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
  const size = 1 << maximum;
  target.fill(0, 0, size);
  for (let symbol = 0; symbol < count; symbol++) {
    const bits = lengths[start + symbol];
    if (!bits) continue;
    let forward = next[bits]++, reversed = 0;
    for (let i = 0; i < bits; i++) { reversed = (reversed << 1) | (forward & 1); forward >>>= 1; }
    const entry = (symbol << 4) | bits, step = 1 << bits;
    for (let i = reversed; i < size; i += step) target[i] = entry;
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
export const INFLATE_CONSTANT_BYTES = LENGTH_BASE.byteLength + LENGTH_EXTRA.byteLength + DISTANCE_BASE.byteLength + DISTANCE_EXTRA.byteLength + LENGTH_ORDER.byteLength + FIXED_LITERAL.byteLength + FIXED_DISTANCE.byteLength;
export const INFLATE_WORKSPACE_BYTES = 2 * 32768 * 2 + 128 * 2 + 320 + 19 + 2 * 16 * 2;
export class BoundedInflate {
  constructor() {
    this.literal = new Uint16Array(32768); this.distance = new Uint16Array(32768);
    this.codeTable = new Uint16Array(128); this.lengths = new Uint8Array(320);
    this.codeLengths = new Uint8Array(19); this.counts = new Uint16Array(16); this.next = new Uint16Array(16);
    this.input = undefined; this.bitAt = 0; this.bitLimit = 0;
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
    this.literalBits = table(this.lengths, 0, literals, this.literal, this.counts, this.next, 'literal');
    this.distanceBits = table(this.lengths, literals, distances, this.distance, this.counts, this.next, 'distance');
  }
  start(bytes, output) {
    if (this.active) throw invalid('Decoder already has an active page');
    if (!(bytes instanceof Uint8Array) || !(output instanceof Uint8Array)) throw new TypeError('Decoder requires byte views');
    if (!bytes.length) throw invalid('Empty compressed page');
    if (bytes.buffer === output.buffer && bytes.byteOffset < output.byteOffset + output.byteLength &&
        output.byteOffset < bytes.byteOffset + bytes.byteLength) throw invalid('Input and output overlap');
    this.active = true; this.input = bytes; this.output = output;
    this.bitAt = 0; this.bitLimit = bytes.length * 8; this.written = 0;
    this.final = 0; this.state = 0; this.remaining = 0; this.copyDistance = 0;
    this.currentLiteral = FIXED_LITERAL; this.currentDistance = FIXED_DISTANCE;
    this.currentLiteralBits = 9; this.currentDistanceBits = 5; this.workDone = 0;
  }
  // Each work unit is one output byte or one bounded header/symbol operation.
  // Pausing never changes the source or destination ownership. A caller must
  // release() on failure/cancellation, and never invoke start() while active.
  advance(maxWork) {
    if (!this.active) throw invalid('No active compressed page');
    if (!Number.isSafeInteger(maxWork) || maxWork < 1) throw new RangeError('Decode work bound must be positive');
    const bytes = this.input, output = this.output;
    let work = 0;
    while (this.state !== 4 && work < maxWork) {
      if (this.state === 0) {
        this.final = this.bits(1);
        const kind = this.bits(2); work++;
        if (kind === 0) {
          this.bitAt = Math.ceil(this.bitAt / 8) * 8;
          const length = this.bits(16), complement = this.bits(16);
          if ((length ^ 0xffff) !== complement) throw invalid('Stored block length complement differs');
          if (this.bitAt + length * 8 > this.bitLimit) throw invalid('Truncated stored block');
          if (this.written + length > output.length) throw invalid('Decoded page exceeds declared length');
          this.remaining = length; this.state = 1;
        } else {
          if (kind === 3) throw invalid('Reserved DEFLATE block kind');
          this.currentLiteral = FIXED_LITERAL; this.currentDistance = FIXED_DISTANCE;
          this.currentLiteralBits = 9; this.currentDistanceBits = 5;
          if (kind === 2) {
            this.dynamic(); this.currentLiteral = this.literal; this.currentDistance = this.distance;
            this.currentLiteralBits = this.literalBits; this.currentDistanceBits = this.distanceBits;
            work += (1 << this.literalBits) + (1 << this.distanceBits) + 320;
          }
          this.state = 2;
        }
      } else if (this.state === 1) {
        const count = Math.min(this.remaining, maxWork - work), start = this.bitAt / 8;
        for (let i = 0; i < count; i++) output[this.written++] = bytes[start + i];
        this.bitAt += count * 8; this.remaining -= count; work += count;
        if (!this.remaining) this.state = this.final ? 4 : 0;
      } else if (this.state === 2) {
        const symbol = this.symbol(this.currentLiteral, this.currentLiteralBits); work++;
        if (symbol < 256) {
          if (this.written >= output.length) throw invalid('Decoded page exceeds declared length');
          output[this.written++] = symbol;
        } else if (symbol === 256) this.state = this.final ? 4 : 0;
        else {
          if (symbol > 285) throw invalid('Reserved DEFLATE length symbol');
          const code = symbol - 257, length = LENGTH_BASE[code] + this.bits(LENGTH_EXTRA[code]);
          const distanceCode = this.symbol(this.currentDistance, this.currentDistanceBits);
          if (distanceCode > 29) throw invalid('Reserved DEFLATE distance symbol');
          const distance = DISTANCE_BASE[distanceCode] + this.bits(DISTANCE_EXTRA[distanceCode]);
          if (distance > this.written) throw invalid('DEFLATE distance precedes page output');
          if (this.written + length > output.length) throw invalid('Decoded page exceeds declared length');
          this.remaining = length; this.copyDistance = distance; this.state = 3;
        }
      } else {
        const count = Math.min(this.remaining, maxWork - work), end = this.written + count;
        // Forward copy is required: length may exceed distance (overlap).
        while (this.written < end) {
          output[this.written] = output[this.written - this.copyDistance]; this.written++;
        }
        this.remaining -= count; work += count;
        if (!this.remaining) this.state = 2;
      }
    }
    this.workDone = work;
    if (this.state !== 4) return false;
    if (this.written !== output.length) throw invalid('Decoded page differs from declared length');
    if (Math.ceil(this.bitAt / 8) !== bytes.length) throw invalid('Compressed page has trailing bytes');
    return true;
  }
  release() {
    this.input = undefined; this.output = undefined; this.bitAt = 0;
    this.bitLimit = 0; this.active = false;
  }
  decode(bytes, output) {
    this.start(bytes, output);
    try {
      while (!this.advance(65536)) { /* Synchronous metadata caller. */ }
      return output;
    } finally { this.release(); }
  }
}
