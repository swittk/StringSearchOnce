import { ByteWriter, compareTerms } from './run-bytes.mjs';

/** Zero-filled integers that grow on demand. */
export class Integers {
  constructor() { this.values = new Int32Array(128); }
  get(at) { return at < this.values.length ? this.values[at] : 0; }
  reserve(size) {
    if (size <= this.values.length) return;
    const values = new Int32Array(Math.max(size, 2 * this.values.length));
    values.set(this.values); this.values = values;
  }
  clear() { this.values.fill(0); }
  set(at, value) { this.reserve(at + 1); this.values[at] = value; }
  add(at, value) { this.reserve(at + 1); this.values[at] += value; }
}

/** Numbers the distinct terms of one update. It keeps their UTF-8 bytes in one
 * buffer, so that a batch holds no string or map entry per term. */
export class TermTable {
  constructor() {
    this.size = 0; this.names = new ByteWriter(1024); this.starts = new Integers(); this.hashes = new Integers();
    // Open addressing. A slot holds a number plus one, and at most half are used.
    this.slots = new Int32Array(512);
  }
  get bytes() { return this.names.at + 24 * this.size; }
  clear() {
    this.size = this.names.at = 0;
    this.starts.clear(); this.hashes.clear(); this.slots.fill(0);
  }
  id(term) {
    const { names, starts, hashes } = this, from = names.at;
    names.text(term);
    const { raw, at: to } = names;
    let hash = 0x811c9dc5;
    for (let i = from; i < to; i++) hash = Math.imul(hash ^ raw[i], 0x01000193);
    hash ^= hash >>> 15;
    const mask = this.slots.length - 1;
    let slot = hash & mask;
    for (let held; (held = this.slots[slot]); slot = (slot + 1) & mask) {
      if (hashes.values[held - 1] !== hash) continue;
      let at = starts.values[held - 1], i = from;
      if (starts.values[held] - at !== to - from) continue;
      while (i < to && raw[at] === raw[i]) { at++; i++; }
      if (i === to) { names.at = from; return held - 1; }
    }
    const id = this.size++;
    hashes.set(id, hash); starts.set(id + 1, to); this.slots[slot] = id + 1;
    if (2 * this.size > this.slots.length) this.grow();
    return id;
  }
  grow() {
    const slots = new Int32Array(4 * this.slots.length), mask = slots.length - 1;
    for (let id = 0; id < this.size; id++) {
      let slot = this.hashes.values[id] & mask;
      while (slots[slot]) slot = (slot + 1) & mask;
      slots[slot] = id + 1;
    }
    this.slots = slots;
  }
  /** All numbers in term order. */
  sorted() {
    const order = new Uint32Array(this.size), { raw } = this.names, starts = this.starts.values;
    for (let id = 0; id < order.length; id++) order[id] = id;
    return order.sort((a, b) => compareTerms(raw, starts[a], starts[a + 1], raw, starts[b], starts[b + 1]));
  }
}
