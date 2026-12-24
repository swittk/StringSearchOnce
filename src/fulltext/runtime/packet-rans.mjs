const LOWER = 8388608;
const SCALE = 4096;
const VALUE_WIDTHS = 21;
const MODEL_BYTES = 44;
const ESCAPE_BASE = 1048575;
const assert = (ok, message) => { if (!ok) throw new Error(message); };

/** Immutable packet bytes. A frame owns an exact range inside a borrowed span. */
export class PacketRansReader {
  constructor(bytes, model, { start = 0, end = bytes.length, escapes = false, modelMap = false } = {}) {
    this.reset(bytes, model, start, end, escapes, modelMap);
  }
  reset(bytes, model, start = 0, end = bytes.length, escapes = false, modelMap = false) {
    assert(Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
      start >= 0 && end <= bytes.length && end - start >= 4, 'Invalid packet frame extent');
    this.bytes = bytes; this.model = model; this.end = end; this.at = start + 4;
    this.value = bytes.readUInt32BE(start); this.escapes = escapes; this.modelMap = modelMap;
    assert(this.value >= LOWER && this.value < LOWER * 256, 'Invalid packet initial state');
    this.values = 0; this.expectedValues = 0;
  }
  refill() {
    while (this.value < LOWER) {
      assert(this.at < this.end, 'Truncated packet state');
      this.value = (this.value << 8) | this.bytes[this.at++];
    }
  }
  raw(width) {
    assert(Number.isInteger(width) && width >= 0 && width <= 32, 'Invalid packet bit width');
    let high = 0;
    if (width > 12) { high = this.raw(width - 12) * 4096; width = 12; }
    // Each state is below 2^31 and each chunk is at most 12 bits.
    // Keep the wider returned prefix in Number arithmetic, above.
    const value = this.value & ((1 << width) - 1);
    this.value >>>= width; this.refill();
    return high + value;
  }
  gamma() {
    let width = 0;
    while (!this.raw(1)) {
      width++;
      assert(width <= 32, 'Packet integer exceeds uint32');
    }
    const value = 2 ** width - 1 + this.raw(width);
    assert(value <= 0xffffffff, 'Packet integer exceeds uint32');
    return value;
  }
  widthValue(width) {
    if (width === 20 && this.escapes) {
      const value = ESCAPE_BASE + this.gamma();
      assert(value <= 0xffffffff, 'Packet integer exceeds uint32');
      return value;
    }
    return (1 << width) - 1 + this.raw(width);
  }
  get(number) {
    const table = this.model;
    assert(Number.isInteger(number) && number >= 0 && number < 1081 && table,
      'Packet model extent differs');
    let offset = number * MODEL_BYTES;
    if (this.modelMap) {
      assert(table.length >= 2162, 'Packet model directory extent differs');
      offset = 2162 + table.readUInt16LE(number * 2) * MODEL_BYTES;
    }
    assert(offset + MODEL_BYTES <= table.length, 'Packet model extent differs');
    const value = this.value & (SCALE - 1);
    let width = 0;
    while (width < VALUE_WIDTHS && value >= table.readUInt16LE(offset + width * 2 + 2)) width++;
    assert(width < VALUE_WIDTHS, 'Invalid packet probability model');
    const start = table.readUInt16LE(offset + width * 2);
    const end = table.readUInt16LE(offset + width * 2 + 2);
    assert(start <= value && end > start && end <= SCALE, 'Invalid packet probability interval');
    this.value = (this.value >>> 12) * (end - start) + value - start;
    this.refill();
    return this.widthValue(width);
  }
  finish() {
    assert(this.value === LOWER && this.at === this.end, 'Packet frame extent differs');
  }
}
