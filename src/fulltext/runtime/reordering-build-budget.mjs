const assert = (ok, message) => { if (!ok) throw new Error(message); };
export const DEFAULT_REORDERING_BYTES = 512 * 1024 * 1024;

/** Builder backing arrays, codec reservations and descriptor scratch files.
 * This explicit workspace budget is not a process or native zlib RSS limit. */
export class ReorderingBudget {
  constructor(limit = DEFAULT_REORDERING_BYTES) {
    assert(Number.isSafeInteger(limit) && limit > 0,
      'reorderingBytes must be a positive safe integer');
    this.limit = limit; this.live = 0; this.peak = 0; this.total = 0; this.owners = new Map();
  }
  claim(name, bytes) {
    assert(!this.owners.has(name) && Number.isSafeInteger(bytes) && bytes >= 0 &&
      bytes <= this.limit - this.live, 'Reordering component budget exceeded: ' + name);
    this.owners.set(name, bytes); this.live += bytes; this.total += bytes;
    this.peak = Math.max(this.peak, this.live);
  }
  grow(name, extra) {
    assert(this.owners.has(name) && Number.isSafeInteger(extra) && extra >= 0 &&
      extra <= this.limit - this.live, 'Reordering component budget exceeded: ' + name);
    this.owners.set(name, this.owners.get(name) + extra);
    this.live += extra; this.total += extra;
    this.peak = Math.max(this.peak, this.live);
  }
  release(name) {
    assert(this.owners.has(name), 'Unknown reordering owner: ' + name);
    this.live -= this.owners.get(name); this.owners.delete(name);
  }
  u32(name, count) {
    this.claim(name, count * 4);
    try { return new Uint32Array(count); }
    catch (error) { this.release(name); throw error; }
  }
  f64(name, count) {
    this.claim(name, count * 8);
    try { return new Float64Array(count); }
    catch (error) { this.release(name); throw error; }
  }
  bytes(name, count) {
    this.claim(name, count);
    try { return Buffer.allocUnsafeSlow(count); }
    catch (error) { this.release(name); throw error; }
  }
  snapshot() {
    return { limitBytes: this.limit, activeBytes: this.live, peakBytes: this.peak,
      cumulativeClaimedBytes: this.total, activeOwners: this.owners.size };
  }
}
