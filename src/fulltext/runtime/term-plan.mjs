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
