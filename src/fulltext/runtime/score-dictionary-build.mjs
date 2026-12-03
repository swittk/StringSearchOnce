import { createHash } from 'node:crypto';
import { SCORE_FILE, SCORE_FORMAT, SCORE_ORDER, SCORE_HEADER_BYTES, SCORE_ENTRY_BYTES,
  EMPTY_SCORE_SHA256, encodeScoreHeader } from './score-dictionary.mjs';

const RECORD_BYTES = 48, SCORE_AT = 40, READ_ROWS = 8192, OUTPUT_BYTES = 8192;
const assert = (ok, message) => { if (!ok) throw new Error(message); };
function hashPair(low, high) {
  let value = (Math.imul(low, 0x9e3779b1) ^ Math.imul(high, 0x85ebca6b)) >>> 0;
  value ^= value >>> 16; value = Math.imul(value, 0x7feb352d) >>> 0;
  value ^= value >>> 15; return value >>> 0;
}

/** Account the existing dictionary allocation before creating its arrays. */
export function scoreDictionaryWorkspace(rows) {
  let slots = rows ? 1 : 0;
  while (slots && slots * 3 < rows * 4) slots *= 2;
  const readBytes = Math.min(rows, READ_ROWS) * RECORD_BYTES;
  const scoreScratchBytes = Math.min(rows, READ_ROWS) * SCORE_ENTRY_BYTES;
  return { slots, readBytes, scoreScratchBytes,
    bytes: slots * 12 + rows * 4 + scoreScratchBytes + readBytes + (rows ? SCORE_HEADER_BYTES : 0) };
}

/** Budget fallback uses the already-supported literal wire representation.
 * It preserves both source hashes without retaining a dictionary or vocabulary. */
async function literalScoreDictionary({ store, blocks, limits, check }) {
  const sourceHash = createHash('sha256'), scoreHash = createHash('sha256');
  const readRows = 1024; let scratch = Buffer.allocUnsafeSlow(Math.min(blocks, readRows) * SCORE_ENTRY_BYTES);
  let readCalls = 0, readBytes = 0, maximumReadBackingBytes = 0;
  for (let first = 0; first < blocks; first += readRows) {
    check(); const count = Math.min(readRows, blocks - first), length = count * RECORD_BYTES;
    const bytes = await store.read('blocks.bin', first * RECORD_BYTES, length);
    assert(bytes.length === length, 'Incomplete literal score read');
    sourceHash.update(bytes); readCalls++; readBytes += length;
    maximumReadBackingBytes = Math.max(maximumReadBackingBytes, bytes.buffer.byteLength);
    for (let row = 0; row < count; row++) bytes.copy(scratch, row * SCORE_ENTRY_BYTES,
      row * RECORD_BYTES + SCORE_AT, row * RECORD_BYTES + SCORE_AT + SCORE_ENTRY_BYTES);
    scoreHash.update(scratch.subarray(0, count * SCORE_ENTRY_BYTES));
    if ((first / readRows & 31) === 31) { await new Promise(resolve => setImmediate(resolve)); check(); }
  }
  const sourceBlocksSha256 = sourceHash.digest('hex'), originalScoreSha256 = scoreHash.digest('hex');
  const peakOwnedWorkingBytes = scratch.byteLength + maximumReadBackingBytes;
  scratch = undefined;
  return {
    enabled: false, sourceBlocksSha256, originalScoreSha256,
    write() { return { format: SCORE_FORMAT, mode: 'literal', order: SCORE_ORDER,
      entries: 0, rows: blocks, headerBytes: 0, entryBytes: SCORE_ENTRY_BYTES, valuesSha256: EMPTY_SCORE_SHA256 }; },
    report() { return { rows: blocks, enabled: false,
      selection: 'Exact literal scores because dictionary workspace exceeds the configured builder budget',
      sourceBlocksSha256, originalScoreSha256, literalScoreBytes: blocks * SCORE_ENTRY_BYTES,
      completeDictionaryBytesIfEnabled: 0, hashBackingBytes: 0, sortIdBackingBytes: 0,
      peakOwnedArrayBytes: 0, maximumOwnedWorkingBytes: peakOwnedWorkingBytes,
      readCalls, readBytes, maximumInputReadBackingBytes: maximumReadBackingBytes,
      activeOwnedBackingBytes: 0, limits: { ...limits.scoreDictionary }, runtimeBuildTableBytes: 0 }; },
    close() {},
  };
}

/** Bounded offline owner only. No table, order array or function escapes in the
 * manifest/report. Runtime resolves literal values through ordinary pages. */
class ScoreTable {
  constructor(rows, limits) {
    const bound = limits.scoreDictionary;
    assert(bound && Number.isInteger(bound.maximumRows) && bound.maximumRows >= rows &&
      bound.maximumRows <= 0xffffffff && Number.isInteger(rows) && rows >= 0 &&
      Number.isInteger(bound.maximumHashSlots) && bound.maximumHashSlots > 0 &&
      Number.isSafeInteger(bound.maximumWorkspaceBytes) && bound.maximumWorkspaceBytes >= 0 &&
      Number.isInteger(bound.maximumProbe) && bound.maximumProbe > 0 &&
      Number.isSafeInteger(bound.maximumProbes) && bound.maximumProbes >= rows &&
      Number.isSafeInteger(bound.maximumSortComparisons) && bound.maximumSortComparisons >= 0,
    'Explicit score dictionary task bounds required');
    this.rows = rows; this.bound = bound; this.entries = 0; this.probes = 0;
    this.maximumProbe = 0; this.collisions = 0; this.sortComparisons = 0;
    this.readCalls = 0; this.readBytes = 0; this.maximumReadBackingBytes = 0;
    const { slots, scoreScratchBytes, bytes: maximumOwnedBytes } = scoreDictionaryWorkspace(rows);
    assert(slots <= bound.maximumHashSlots && slots <= 0x40000000,
      'Score hash slot task bound exceeded');
    assert(maximumOwnedBytes <= bound.maximumWorkspaceBytes, 'Score dictionary workspace task bound exceeded');
    this.slots = slots; this.maximumOwnedBytes = maximumOwnedBytes; this.scoreScratchBytes = scoreScratchBytes;
    this.ownedArrayBytes = slots * 12; this.peakOwnedArrayBytes = this.ownedArrayBytes;
    try {
      this.low = new Uint32Array(slots); this.high = new Uint32Array(slots);
      this.counts = new Uint32Array(slots); this.scratch = Buffer.allocUnsafeSlow(scoreScratchBytes);
    } catch (error) { this.close(); throw error; }
  }
  find(low, high, insert) {
    assert(this.slots > 0, 'Empty score table lookup');
    let slot = hashPair(low, high) % this.slots;
    for (let probe = 1; probe <= this.bound.maximumProbe; probe++) {
      this.probes++;
      assert(this.probes <= this.bound.maximumProbes, 'Score hash total probe task bound exceeded');
      this.maximumProbe = Math.max(this.maximumProbe, probe);
      if (!this.counts[slot]) {
        assert(insert, 'Score value missing from preparatory pass');
        this.low[slot] = low; this.high[slot] = high; this.counts[slot] = 1; this.entries++;
        return slot;
      }
      if (this.low[slot] === low && this.high[slot] === high) {
        if (insert) {
          assert(this.counts[slot] < 0xffffffff, 'Score frequency exceeds task counter');
          this.counts[slot]++;
        }
        return slot;
      }
      this.collisions++; slot++; if (slot === this.slots) slot = 0;
    }
    throw new Error('Score hash individual probe task bound exceeded');
  }
  compare(a, b) {
    this.sortComparisons++;
    assert(this.sortComparisons <= this.bound.maximumSortComparisons,
      'Score sort comparison task bound exceeded');
    return this.counts[b] - this.counts[a] || this.high[a] - this.high[b] || this.low[a] - this.low[b];
  }
  rank() {
    this.order = new Uint32Array(this.entries);
    this.ownedArrayBytes += this.order.byteLength; this.peakOwnedArrayBytes = this.ownedArrayBytes;
    let at = 0, total = 0, maximum = 0;
    for (let slot = 0; slot < this.slots; slot++) {
      const frequency = this.counts[slot];
      if (!frequency) continue;
      assert(this.find(this.low[slot], this.high[slot], false) === slot, 'Score hash reachability differs');
      this.order[at++] = slot; total += frequency; maximum = Math.max(maximum, frequency);
    }
    assert(at === this.entries && total === this.rows, 'Score frequency/cardinality conservation differs');
    this.maximumFrequency = maximum;
    const sift = (start, length) => {
      let root = start; const value = this.order[root];
      for (let child = root * 2 + 1; child < length; child = root * 2 + 1) {
        if (child + 1 < length && this.compare(this.order[child], this.order[child + 1]) < 0) child++;
        if (this.compare(value, this.order[child]) >= 0) break;
        this.order[root] = this.order[child]; root = child;
      }
      this.order[root] = value;
    };
    for (let root = Math.floor(this.entries / 2) - 1; root >= 0; root--) sift(root, this.entries);
    for (let end = this.entries - 1; end > 0; end--) {
      const first = this.order[0]; this.order[0] = this.order[end]; this.order[end] = first; sift(0, end);
    }
    for (let i = 1; i < this.entries; i++)
      assert(this.compare(this.order[i - 1], this.order[i]) < 0, 'Score dictionary order is not strict');
    // The same occupied cells now map raw pairs to IDs. Occupancy remains nonzero.
    for (let id = 0; id < this.entries; id++) this.counts[this.order[id]] = id + 1;
    const width = this.entries > 1 ? 32 - Math.clz32(this.entries - 1) : 0;
    const groups = Math.floor(this.rows / 128), tail = this.rows % 128;
    const bound = count => !count ? 0 : width ? 1 + Math.ceil(count * width / 8) : 2;
    this.idColumnUpperBound = groups * bound(128) + bound(tail);
    this.literalBytes = this.rows * SCORE_ENTRY_BYTES;
    this.tableBytes = this.entries ? SCORE_HEADER_BYTES + this.entries * SCORE_ENTRY_BYTES : 0;
    this.enabled = this.entries > 0 && this.tableBytes + this.idColumnUpperBound < this.literalBytes;
  }
  idFor(bytes, at = 0) {
    return this.counts[this.find(bytes.readUInt32LE(at), bytes.readUInt32LE(at + 4), false)] - 1;
  }
  copyScore(id, target, at) {
    assert(Number.isInteger(id) && id >= 0 && id < this.entries, 'Invalid build score dictionary ID');
    const slot = this.order[id];
    target.writeUInt32LE(this.low[slot], at); target.writeUInt32LE(this.high[slot], at + 4);
  }
  write(write) {
    if (!this.enabled) {
      this.valuesSha256 = EMPTY_SCORE_SHA256;
      return { format: SCORE_FORMAT, mode: 'literal', order: SCORE_ORDER, entries: 0, rows: this.rows,
        headerBytes: 0, entryBytes: SCORE_ENTRY_BYTES, valuesSha256: this.valuesSha256 };
    }
    const buffer = this.scratch.subarray(0, Math.min(OUTPUT_BYTES, this.scratch.length)), hash = createHash('sha256');
    const visit = consume => {
      for (let first = 0; first < this.entries; first += buffer.length / SCORE_ENTRY_BYTES) {
        const count = Math.min(buffer.length / SCORE_ENTRY_BYTES, this.entries - first);
        for (let row = 0; row < count; row++) this.copyScore(first + row, buffer, row * SCORE_ENTRY_BYTES);
        consume(buffer.subarray(0, count * SCORE_ENTRY_BYTES));
      }
    };
    visit(bytes => hash.update(bytes)); this.valuesSha256 = hash.digest('hex');
    write(SCORE_FILE, encodeScoreHeader(this.entries, this.rows, this.valuesSha256));
    visit(bytes => write(SCORE_FILE, bytes));
    return { format: SCORE_FORMAT, mode: 'global', order: SCORE_ORDER, entries: this.entries, rows: this.rows,
      headerBytes: SCORE_HEADER_BYTES, entryBytes: SCORE_ENTRY_BYTES, valuesSha256: this.valuesSha256 };
  }
  report() {
    return { rows: this.rows, distinctBitPatterns: this.entries, order: SCORE_ORDER,
      sourceBlocksSha256: this.sourceBlocksSha256, originalScoreSha256: this.originalScoreSha256,
      enabled: this.enabled, selection: 'Strict raw score representation upper bound, including dictionary header and all values; not a compressed complete-index saving.',
      literalScoreBytes: this.literalBytes, encodedIdColumnUpperBoundBytes: this.idColumnUpperBound,
      completeDictionaryBytesIfEnabled: this.tableBytes, maximumFrequency: this.maximumFrequency,
      hashSlots: this.slots, hashBackingBytes: this.slots * 12, sortIdBackingBytes: this.entries * 4,
      peakOwnedArrayBytes: this.peakOwnedArrayBytes, maximumOwnedWorkingBytes: this.maximumOwnedBytes,
      hashProbes: this.probes, hashCollisions: this.collisions, maximumProbe: this.maximumProbe,
      sortComparisons: this.sortComparisons, readCalls: this.readCalls, readBytes: this.readBytes,
      maximumInputReadBytes: Math.min(this.rows, READ_ROWS) * RECORD_BYTES,
      maximumInputReadBackingBytes: this.maximumReadBackingBytes,
      scoreScratchBackingBytes: this.scoreScratchBytes, outputScratchBytes: Math.min(OUTPUT_BYTES, this.scoreScratchBytes),
      activeOwnedBackingBytes: this.ownedArrayBytes + (this.scratch?.byteLength ?? 0),
      outputScratchReusesScoreScratch: true, headerBackingBytes: this.enabled ? SCORE_HEADER_BYTES : 0,
      limits: { ...this.bound }, runtimeBuildTableBytes: 0,
      runtimeValueStorage: 'Paged through the existing charged cache; no resident build table' };
  }
  close() {
    this.low = undefined; this.high = undefined; this.counts = undefined; this.order = undefined; this.scratch = undefined;
    this.ownedArrayBytes = 0;
  }
}

export async function buildScoreDictionary({ store, blocks, limits, check = () => {} }) {
  assert(store.sizes['blocks.bin'] === blocks * RECORD_BYTES, 'Score input descriptor extent differs');
  if (limits.scoreDictionary?.allowLiteralFallback === true &&
    scoreDictionaryWorkspace(blocks).bytes > limits.scoreDictionary.maximumWorkspaceBytes)
    return literalScoreDictionary({ store, blocks, limits, check });
  const table = new ScoreTable(blocks, limits), sourceHash = createHash('sha256'), scoreHash = createHash('sha256');
  let failed = true;
  try {
    for (let first = 0; first < blocks; first += READ_ROWS) {
      check();
      const count = Math.min(READ_ROWS, blocks - first), length = count * RECORD_BYTES;
      const bytes = await store.read('blocks.bin', first * RECORD_BYTES, length);
      assert(bytes.length === length, 'Incomplete preparatory score read');
      table.readCalls++; table.readBytes += length;
      table.maximumReadBackingBytes = Math.max(table.maximumReadBackingBytes, bytes.buffer.byteLength);
      sourceHash.update(bytes);
      for (let row = 0; row < count; row++) {
        const at = row * RECORD_BYTES + SCORE_AT;
        const low = bytes.readUInt32LE(at), high = bytes.readUInt32LE(at + 4);
        table.find(low, high, true);
        table.scratch.writeUInt32LE(low, row * SCORE_ENTRY_BYTES);
        table.scratch.writeUInt32LE(high, row * SCORE_ENTRY_BYTES + 4);
      }
      scoreHash.update(table.scratch.subarray(0, count * SCORE_ENTRY_BYTES));
      if ((first / READ_ROWS & 31) === 31) { await new Promise(resolve => setImmediate(resolve)); check(); }
    }
    table.sourceBlocksSha256 = sourceHash.digest('hex'); table.originalScoreSha256 = scoreHash.digest('hex');
    check(); table.rank(); check(); failed = false; return table;
  } finally { if (failed) table.close(); }
}
