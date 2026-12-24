import { BAND_COUNT, BAND_SYMBOLS } from './packet-bands.mjs';
import { writeResidues } from './position-residues.mjs';
import { PacketModel, ABSENT } from './packet-model.mjs';
import {Top64, witness, writeBounds} from './packet-proof.mjs';
// Input blocks are borrowed, verified ReorderingTermRows.block views.
// Section writes must consume their argument synchronously. Abort the staged
// generation on any error. The caller selects a format before writing.
import {scoreFrequency, lengthNormalization} from './ranking.mjs';

function requireWidth(ok) {
  if (!ok) throw new RangeError('Block outside packet format or reserved workspace');
}
const log = x => x === 4294967296 ? 32 : 31 - Math.clz32(x);

const QUANTUM = 16384;
const turn = () => new Promise(resolve => setImmediate(resolve));

class Stack {
  constructor(capacity, check, prefixBytes = 0) {
    this.capacity = capacity; this.prefixBytes = prefixBytes;
    this.codes = new Uint32Array(Math.min(capacity, 16384));
    this.wire = Buffer.allocUnsafeSlow(2 * this.codes.length + 4 + prefixBytes);
    this.used = 0;
    this.check = check;
  }
  push(code) {
    if ((this.used & 4095) === 0) this.check();
    if (this.used === this.codes.length) this.grow();
    this.codes[this.used++] = code;
  }
  /** Few blocks come near the largest number of codes. */
  grow() {
    requireWidth(this.used < this.capacity);
    const codes = new Uint32Array(Math.min(this.capacity, 2 * this.used));
    codes.set(this.codes); this.codes = codes;
    this.wire = Buffer.allocUnsafeSlow(2 * codes.length + 4 + this.prefixBytes);
  }
  raw(x, n) {
    if (n > 12) {
      this.raw(x >>> 12, n - 12);
      x &= 4095;
      n = 12;
    }
    if (n) this.push((n << 24) | x);
  }
  residual(x, width) {
    if (width === 20) this.gamma(x - 1048575);
    else this.raw(x + 1 - 2 ** width, width);
  }
  gamma(x) {
    const n = log(x + 1);
    for (let i = 0; i < n; i++) this.raw(0, 1);
    this.raw(1, 1);
    this.raw(x + 1 - 2 ** n, n);
  }
  finish() {
    return this.drain(this.used, 8388608, this.wire.length);
  }
  async resume(i, state, end) {
    await turn();
    this.check();
    return this.drain(i, state, end);
  }
  drain(from, state, end) {
    const stop = Math.max(0, from - QUANTUM);
    for (let i = from - 1; i >= stop; i--) {
      if ((i & 4095) === 0) this.check();
      const code = this.codes[i], bits = code >>> 24, low = code & 4095;
      const freq = bits ? 1 << (12 - bits) : 1 + (code >>> 12);
      while (state >= freq * 524288) {
        this.wire[--end] = state;
        state >>>= 8;
      }
      state = bits ? state * 2 ** bits + low :
        Math.floor(state / freq) * 4096 + state % freq + low;
    }
    if (stop) return this.resume(stop, state, end);
    this.used = 0;
    this.wire.writeUInt32BE(state, end - 4);
    if (this.band !== undefined) {
      this.wire[end - 5] = this.band;
      return this.wire.subarray(end - 5);
    }
    return this.wire.subarray(end - 4);
  }
}

class Models {
  constructor(count, size) {
    this.size = size;
    this.freq = new Float64Array(count * size);
    this.symbols = new Uint32Array(count * size).fill(ABSENT);
  }
  emit(stack, model, token) {
    requireWidth(token < this.size && model * this.size < this.freq.length);
    const i = model * this.size + token;
    if (!stack) this.freq[i]++;
    else {
      requireWidth(this.symbols[i] !== ABSENT);
      stack.push(this.symbols[i]);
    }
  }
  number(stack, model, value) {
    const width = Math.min(20, log(value + 1));
    this.emit(stack, model, width);
    if (stack) stack.residual(value, width);
  }
  freeze(short, compact = false) {
    const size = this.size, step = short ? 2 * (size + 1) : compact ? size * 2 : 16384;
    const wire = Buffer.alloc(step * (this.freq.length / size));
    for (let start = 0, base = 0; start < this.freq.length; start += size, base += step) {
      let n = 0, used = 0;
      for (let j = 0; j < size; j++) {
        const f = this.freq[start + j];
        n += f;
        if (short || f) used++;
      }
      let total = 0, symbols = 0, low = 0;
      for (let j = 0; j < size; j++) {
        const f = this.freq[start + j];
        total += f;
        if (short || f) symbols++;
        const end = n ? symbols + Math.round((4096 - used) * total / n) :
          short && j + 1 === size ? 4096 : symbols;
        if (short) wire.writeUInt16LE(end, base + 2 * (j + 1));
        if (compact) wire.writeUInt16LE(end, base + 2 * j);
        if (end === low) continue;
        this.symbols[start + j] = ((end - low - 1) << 12) | low;
        if (!short && !compact) {
          const val = (j | ((end - low - 1) << 8) | (low << 20)) >>> 0;
          for (let k = low; k < end; k++) wire.writeUInt32LE(val, base + k * 4);
        }
        low = end;
      }
    }
    return wire;
  }
}

// Half-bit buckets for mean residual width, then two flags for a
// substantial fraction of repeats or title occurrences. Endpoints
// already live in the descriptor and contribute zero residual bits.
function blockBand(docs, counts) {
  const n = docs.length;
  let width = 0, repeated = 0, titles = 0;
  for (let i = 0; i < n; i++) {
    if (i && i + 1 < n) width += Math.min(20, log(docs[i] - docs[i - 1]));
    const a = counts[2 * i];
    if (a) titles++;
    if (a + counts[2 * i + 1] > 1) repeated++;
  }
  const group = Math.min(15, Math.round(2 * width / n));
  return group * 4 + (4 * repeated >= n ? 2 : 0) + (4 * titles >= n ? 1 : 0);
}

export class PacketEncoder {
  constructor({documents, totalTokens, length, write, check, offsetBytes = 4, trainBands = false, models, reserve = () => {}}) {
    requireWidth(documents >= 0 && documents <= 0xffffffff && (offsetBytes === 4 || offsetBytes === 8));
    this.documents = documents;
    this.average = totalTokens / (documents || 1);
    this.length = length;
    this.check = check;
    this.write = write;
    this.offset = Object.create(null);
    this.short = new Models(1081, 21);
    // The models which these lists could share. Without any list of them, the
    // lists have tables of their own, whose rows take their long lists as priors.
    this.models = models;
    this.inheritFrequencies = Boolean(models);
    this.long = models ? undefined : new Models(21, 252);
    this.bands = trainBands ? new Models(BAND_COUNT, BAND_SYMBOLS) : undefined;
    this.width = offsetBytes;
    this.top = new Top64(); this.termBlock = 0;
    this.key = Buffer.alloc(16 + 2 * offsetBytes);
    this.reserve = reserve;
    this.pending = 0;
    this.counts = [0, 0, 0, 0];
  }
  append(name, bytes) {
    const n = (this.offset[name] ?? 0) + bytes.length;
    requireWidth(Number.isSafeInteger(n) && (this.width === 8 || n <= 0xffffffff));
    this.write(name, bytes);
    this.offset[name] = n;
  }
  freeze(allowBands = false) {
    // Each row needs at most three 36-symbol escape sequences and
    // a long row at most one such sequence plus two gamma0 values.
    const small = 32 * (256 * 108 + 2), wide = 256 * 108;
    // Each posting has at most one position symbol per field.
    const smallPositions = 32 * 512, widePositions = 512;
    this.reserve(6 * (small + wide + smallPositions + widePositions) + 17);
    this.head = new Stack(small, this.check);
    this.wideHead = new Stack(wide, this.check, 1);
    this.smallPositions = new Stack(smallPositions, this.check);
    this.widePositions = new Stack(widePositions, this.check);
    this.expected = this.counts;
    this.counts = [0, 0, 0, 0];
    this.encoding = true;
    if (this.models) { this.chooseModel(); return; }
    const model = this.short.freeze(true), rows = [], slots = new Map();
    const directory = Buffer.allocUnsafeSlow(2 * 1081);
    for (let i = 0; i < 1081; i++) {
      const row = model.subarray(i * 44, (i + 1) * 44), key = row.toString('hex');
      let slot = slots.get(key);
      if (slot === undefined) { slot = rows.length; rows.push(row); slots.set(key, slot); }
      directory.writeUInt16LE(slot, i * 2);
    }
    this.modelMap = directory.length + rows.length * 44 < model.length;
    const wire = this.modelMap ? Buffer.concat([directory, ...rows]) : model;
    this.modelBytes = wire.length;
    this.append('model', wire);
    if (!allowBands) this.bands = undefined;
    if (this.bands) this.append('table', this.bands.freeze(false, true));
    else this.writeSpanTables();
  }
  /** Take a new model only if it saves more than its own size. */
  chooseModel() {
    const { short, bands } = this;
    let best = PacketModel.train(short.freq, bands.freq), cost = best.wire().length + best.cost(short.freq, bands.freq);
    for (const model of this.models) {
      const other = model.cost(short.freq, bands.freq);
      if (other <= cost) { best = model; cost = other; }
    }
    this.model = best; short.symbols = best.short; bands.symbols = best.bands;
    this.append('model', Buffer.alloc(0)); this.append('table', Buffer.alloc(0));
  }
  writeSpanTables() {
    const tables = this.long.freeze(false);
    this.tableSlots = new Array(21).fill(-1);
    let used = 0;
    for (let i = 0; i < 21; i++) {
      let count = 0;
      for (let j = 0; j < 252; j++) count += this.long.freq[i * 252 + j];
      if (!count) continue;
      this.tableSlots[i] = used++;
      this.append('table', tables.subarray(i * 16384, (i + 1) * 16384));
    }
    // Keep an empty section in the staged stream set when no long term exists.
    if (!used) this.append('table', Buffer.alloc(0));
  }
  block(df, block) {
    const {docs, counts, masks} = block;
    this.check();
    const n = docs.length, wide = df > 256, cat = log(df);
    const first = docs[0], last = docs[n - 1];
    const bin = Math.min(20, log(Math.floor((last - first + 1) / n)));
    const inline = n === 1 && counts[0] < 65536 && counts[1] < 65536;
    const head = this.encoding ? (wide ? this.wideHead : this.head) : undefined;
    const pos = wide ? this.widePositions : this.smallPositions;
    const band = wide && !inline && this.bands ? blockBand(docs, counts) : undefined;
    if (!wide && !this.inheritFrequencies) this.short.number(head, 1080, df - 1);
    let next = 0, prev = 21, positions = 0, maximum = 0, high = 0, unit = 0, weighted = 0;
    for (let i = 0; i < n; i++) {
      const doc = docs[i], a = counts[2 * i], b = counts[2 * i + 1];
      const length = this.length(doc), f = a + b;
      requireWidth(doc >= next && doc < this.documents && f && f <= length && length <= 0xffffffff);
      const gap = doc - next;
      next = doc + 1; positions += f;
      // The reference cumulative tables include the long rows as priors.
      if (!wide || (!head && !this.models && cat < 20)) {
        this.short.number(head, cat * 22 + prev, gap);
        this.short.number(head, 440 + cat * 16 + Math.min(15, log(length)), f - 1);
        this.short.number(head, 760 + cat * 16 + Math.min(15, log(f)), a);
        prev = Math.min(20, log(gap + 1));
      }
      if (wide && !inline) {
        const g = i && i + 1 < n ? gap : 0;
        const w = Math.min(20, log(g + 1));
        let tag = !a && b <= 7 ? b - 1 : a === 1 && b <= 3 ? 7 + b : 11;
        // A shared model has no interval for some of the frequencies.
        if (head && this.models && this.bands.symbols[band * 252 + w * 12 + tag] === ABSENT) tag = 11;
        if (!this.models && (!head || !this.bands)) this.long.emit(head, bin, w * 12 + tag);
        if (this.bands) this.bands.emit(head, band, w * 12 + tag);
        if (head) {
          head.residual(g, w);
          if (tag === 11) { head.gamma(a); head.gamma(b); }
        }
      }
      if (head) {
        const value = scoreFrequency(f, length, this.average, df, this.documents);
        if (value > maximum) { maximum = value; unit = witness(f, length); }
        if (wide) {
          const tf = 3 * a + b;
          const impact = tf / lengthNormalization(length, this.average);
          if (impact > high) { high = impact; weighted = witness(tf, length); }
        }
        if (a) writeResidues(pos, masks[2 * i], a, length);
        if (b) writeResidues(pos, masks[2 * i + 1], b, length);
      }
    }
    this.counts[wide ? 0 : 1]++;
    this.counts[2] += n;
    this.counts[3] += positions;
    if (!head) return;
    if (wide) {
      this.descriptor(first, inline ? counts[0] + counts[1] * 65536 : last, maximum, unit, weighted);
      if (!inline) {
        head.band = band;
        const bytes = head.finish();
        if (bytes instanceof Promise) return bytes.then(h => {
          this.append('long.h', h);
          return this.endFrame('long.p', pos, maximum);
        });
        this.append('long.h', bytes);
      }
      return this.endFrame('long.p', pos, maximum);
    }
    if (++this.pending === 32) return this.flush(maximum);
    return maximum;
  }
  pair(kind) {
    const h = this.offset[kind + '.h'] ?? 0, p = this.offset[kind + '.p'] ?? 0;
    if (this.width === 4) {
      this.key.writeUInt32LE(h, 0);
      this.key.writeUInt32LE(p, 4);
    } else {
      this.key.writeUInt32LE(h >>> 0, 0);
      this.key.writeUInt32LE(Math.floor(h / 4294967296), 4);
      this.key.writeUInt32LE(p >>> 0, 8);
      this.key.writeUInt32LE(Math.floor(p / 4294967296), 12);
    }
    return this.width * 2;
  }
  descriptor(first, last, max, unit, weighted) {
    const at = this.pair('long');
    this.key.writeUInt32LE(first, at);
    this.key.writeUInt32LE(last, at + 4);
    const j = this.termBlock++;
    const extra = j === 0 ? this.top.term : j === 1 ? this.top.words[0] : 0;
    writeBounds(this.key, at + 8, max, unit, weighted, extra);
    this.append('long.k', this.key);
  }
  shortKey() {
    this.append('short.k', this.key.subarray(0, this.pair('short')));
  }
  endFrame(name, stack, maximum) {
    const wire = stack.finish();
    if (wire instanceof Promise) return wire.then(b => { this.append(name, b); return maximum; });
    this.append(name, wire);
    return maximum;
  }
  flush(maximum) {
    this.shortKey();
    this.pending = 0;
    const written = this.endFrame('short.h', this.head, maximum);
    if (written instanceof Promise)
      return written.then(() => this.endFrame('short.p', this.smallPositions, maximum));
    return this.endFrame('short.p', this.smallPositions, maximum);
  }
  async finish() {
    requireWidth(this.encoding && this.expected.every((n, i) => this.counts[i] === n));
    if (this.pending) await this.flush();
    this.shortKey();
    this.append('long.k', this.key.subarray(0, this.pair('long')));
    return this.offset;
  }
}
