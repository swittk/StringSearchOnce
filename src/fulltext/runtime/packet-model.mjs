import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { BAND_COUNT, BAND_SYMBOLS, BAND_BYTES, expandBand } from './packet-format.mjs';
import { readBuffer } from './query-pages.mjs';

// The probabilities of one or more slices: 1,081 rows of 21 values for short
// lists, stored once each after a map, and the bands of long blocks. Every value
// of a short list has a probability. A band has one for each gap width with
// literal frequencies, so it can encode every row.
export const SHORT_ROWS = 1081, SHORT_VALUES = 21, ABSENT = 0xffffffff;
const SCALE = 4096, LITERAL = 11, PATTERNS = 12, ROW_BYTES = 2 * (SHORT_VALUES + 1);
export const modelStream = id => 'model-' + id + '.tables';

/** Write the upper ends of the intervals of a row, given counts and the values
 * which need an interval in any case. */
function writeEnds(counts, from, size, needed, wire, at) {
  let sum = 0, used = 0;
  for (let i = 0; i < size; i++) {
    sum += counts[from + i];
    if (counts[from + i] || needed(i)) used++;
  }
  let total = 0, values = 0;
  for (let i = 0; i < size; i++) {
    total += counts[from + i];
    if (counts[from + i] || needed(i)) values++;
    const end = sum ? values + Math.round((SCALE - used) * total / sum) :
      Math.floor(SCALE * values / used);
    wire.writeUInt16LE(end, at + 2 * i);
  }
}
const always = () => true, literal = i => i % PATTERNS === LITERAL;

/** The stored form of a model for these counts. */
function train(short, bands) {
  const map = Buffer.alloc(2 * SHORT_ROWS), rows = [], known = new Map();
  for (let i = 0; i < SHORT_ROWS; i++) {
    const row = Buffer.alloc(ROW_BYTES);
    writeEnds(short, i * SHORT_VALUES, SHORT_VALUES, always, row, 2);
    const key = row.toString('latin1');
    if (!known.has(key)) known.set(key, rows.push(row) - 1);
    map.writeUInt16LE(known.get(key), 2 * i);
  }
  const wire = Buffer.alloc(BAND_BYTES), all = new Float64Array(BAND_SYMBOLS);
  for (let i = 0; i < bands.length; i++) all[i % BAND_SYMBOLS] += bands[i];
  for (let band = 0; band < BAND_COUNT; band++) {
    const from = band * BAND_SYMBOLS;
    let used = false;
    for (let i = 0; i < BAND_SYMBOLS; i++) if (bands[from + i]) used = true;
    writeEnds(used ? bands : all, used ? from : 0, BAND_SYMBOLS, literal, wire, 2 * from);
  }
  return Buffer.concat([map, ...rows, wire]);
}
const gammaBits = value => 2 * (31 - Math.clz32(value + 1)) + 1;

/** A model as codes for the encoder: one less than the size of the interval of
 * each value, and its start. `stored` names its stream, once it has one. */
export class PacketModel {
  constructor(raw, stored) {
    this.raw = raw; this.stored = stored;
    this.short = new Uint32Array(SHORT_ROWS * SHORT_VALUES).fill(ABSENT);
    this.bands = new Uint32Array(BAND_COUNT * BAND_SYMBOLS).fill(ABSENT);
    for (let i = 0; i < SHORT_ROWS; i++) {
      const at = 2 * SHORT_ROWS + ROW_BYTES * raw.readUInt16LE(2 * i);
      this.read(this.short, i * SHORT_VALUES, SHORT_VALUES, at + 2);
    }
    for (let i = 0; i < BAND_COUNT; i++)
      this.read(this.bands, i * BAND_SYMBOLS, BAND_SYMBOLS, raw.length - BAND_BYTES + 2 * i * BAND_SYMBOLS);
  }
  static train(short, bands) { return new PacketModel(train(short, bands)); }
  static async read(store, ref) {
    return new PacketModel(await readTables(store, ref), ref);
  }
  read(codes, into, size, at) {
    for (let i = 0, low = 0; i < size; i++) {
      const end = this.raw.readUInt16LE(at + 2 * i);
      if (end > low) codes[into + i] = (end - low - 1) << 12 | low;
      low = end;
    }
  }
  wire() { return deflateRawSync(this.raw, { level: 9 }); }
  /** The bytes which lists with these counts take. */
  cost(short, bands) {
    let bits = 0;
    for (let i = 0; i < short.length; i++) if (short[i]) bits += short[i] * (12 - Math.log2((this.short[i] >>> 12) + 1));
    for (let i = 0; i < bands.length; i++) if (bands[i]) {
      let code = this.bands[i], extra = 0;
      if (code === ABSENT) {
        const pattern = i % PATTERNS;
        code = this.bands[i - pattern + LITERAL];
        extra = pattern < 7 ? gammaBits(0) + gammaBits(pattern + 1) : gammaBits(1) + gammaBits(pattern - 7);
      }
      bits += bands[i] * (12 - Math.log2((code >>> 12) + 1) + extra);
    }
    return bits / 8;
  }
}
async function readTables(store, { generation, id, bytes }) {
  return inflateRawSync(readBuffer(await store.read(generation, modelStream(id), 0, bytes)));
}

/** The model of a slice for its readers. Slices with the same one share its cached tables. */
export class SharedModel {
  constructor(store, cache, ref) {
    this.store = store; this.cache = cache; this.ref = ref;
    this.scope = 'model:' + ref.generation + ':' + ref.id; this.bandKeys = [];
  }
  short(stats) {
    const hit = this.cache.get(this.scope + ':short');
    if (hit) { stats.cacheHits++; return hit; }
    return this.load(stats).then(raw => raw.subarray(0, raw.length - BAND_BYTES));
  }
  band(number, stats) {
    const { cache } = this, key = this.bandKeys[number] ??= this.scope + ':band:' + number;
    const hit = cache.get(key);
    if (hit) { stats.cacheHits++; return hit; }
    const bands = cache.get(this.scope + ':bands');
    if (bands) { stats.cacheHits++; return this.keep(key, expandBand(bands, number)); }
    const { epoch } = cache;
    return this.load(stats).then(raw => {
      const table = expandBand(raw.subarray(raw.length - BAND_BYTES), number);
      return epoch === cache.epoch ? this.keep(key, table) : table;
    });
  }
  keep(key, table) { return this.cache.admitDirectory(key, table) ?? table; }
  async load(stats) {
    const { cache } = this, { epoch } = cache, raw = await readTables(this.store, this.ref);
    stats.readCalls++; stats.bytes += this.ref.bytes;
    if (epoch === cache.epoch) {
      cache.set(this.scope + ':short', raw.subarray(0, raw.length - BAND_BYTES));
      cache.set(this.scope + ':bands', raw.subarray(raw.length - BAND_BYTES));
    }
    return raw;
  }
}

const LOWER = 8388608;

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
