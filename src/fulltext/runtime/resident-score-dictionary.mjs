import { createHash } from 'node:crypto';
import { constants as bufferConstants } from 'node:buffer';
import { HybridBytes } from './hybrid-storage.mjs';
import { PAGE_BYTES } from './paged-storage.mjs';
import { HYBRID_FRAME_HEADER, HYBRID_RECORD_BYTES } from './hybrid-descriptors.mjs';
import { SCORE_FILE, SCORE_HEADER_BYTES, SCORE_ENTRY_BYTES,
  validateScoreHeader, resolveScoreFrame } from './score-dictionary.mjs';

export const RESIDENT_SCORE_BOOKKEEPING_BYTES = 256;
const RESOLVED = 0xffffffff;
const assert = (ok, message) => { if (!ok) throw new Error(message); };
function add(stats, key, value = 1) { if (stats) stats[key] = (stats[key] ?? 0) + value; }
function enter(bytes) {
  bytes.dictionaryTransport.activeFrames++;
  bytes.dictionaryTransport.peakActiveFrames = Math.max(bytes.dictionaryTransport.peakActiveFrames,
    bytes.dictionaryTransport.activeFrames);
}

/** One immutable value table. Cache reservations cover pending and ready backing.
 * The reservation excludes ordinary score-page admission, including late reads.
 * Busy callers use paged resolution; no query joins the initiating adapter read. */
class ResidentScores {
  #values;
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
      this.#values = undefined; this.backingBytes = 0; this.state = 'absent';
      this.bytes.cache.releaseReservation(this.token); this.token = undefined;
    }
  }
  snapshot() {
    return {
      state: this.state, backingBytes: this.backingBytes, reservationBytes: this.token?.charge ?? 0,
      activeLoads: Number(this.state === 'loading' || this.state === 'retired-loading'),
      retiredLoadsActive: Number(this.state === 'retired-loading'),
      loadsStarted: this.loadsStarted, loadsCompleted: this.loadsCompleted, loadFailures: this.loadFailures,
      loadReadCalls: this.loadReadCalls, loadReadBytes: this.loadReadBytes, retiredLoads: this.retiredLoads,
      directFrames: this.directFrames, directRows: this.directRows,
      busyFallbacks: this.busyFallbacks, budgetFallbacks: this.budgetFallbacks, staleFallbacks: this.staleFallbacks,
      peakBackingBytes: this.peakBackingBytes, peakReservationBytes: this.peakReservationBytes,
    };
  }
  copy(frame, ids, stats) {
    // No await, returned view, float conversion or per-row temporary byte view.
    const values = this.#values;
    let copied = 0;
    for (let row = 0; row < ids.length; row++) {
      const id = ids[row];
      if (id === RESOLVED) continue;
      const at = SCORE_HEADER_BYTES + id * SCORE_ENTRY_BYTES;
      values.copy(frame, HYBRID_FRAME_HEADER + row * HYBRID_RECORD_BYTES + 32, at, at + SCORE_ENTRY_BYTES);
      ids[row] = RESOLVED; copied++;
    }
    this.directFrames++; this.directRows += copied;
    this.bytes.dictionaryTransport.rowsResolved += copied; add(stats, 'hybridScoreRowsResolved', copied);
    return frame;
  }
  resolve(frame, ids, stats, epoch, cacheEpoch) {
    if (!ids) return frame;
    if (!this.current(epoch, cacheEpoch)) {
      this.staleFallbacks++;
      return resolveScoreFrame(this.bytes, frame, ids, stats, epoch, cacheEpoch);
    }
    if (this.state === 'ready') {
      enter(this.bytes);
      try { return this.copy(frame, ids, stats); }
      finally { this.bytes.dictionaryTransport.activeFrames--; }
    }
    if (this.state !== 'absent') {
      this.busyFallbacks++;
      return resolveScoreFrame(this.bytes, frame, ids, stats, epoch, cacheEpoch);
    }
    const size = this.bytes.manifest.scores.file.bytes;
    const charge = size + RESIDENT_SCORE_BOOKKEEPING_BYTES;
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
      target = Buffer.allocUnsafeSlow(size); this.backingBytes = target.buffer.byteLength;
      this.peakBackingBytes = Math.max(this.peakBackingBytes, this.backingBytes);
      fullHash = createHash('sha256'); valuesHash = createHash('sha256');
      for (let position = 0; position < size; position += PAGE_BYTES) {
        const length = Math.min(PAGE_BYTES, size - position);
        const page = await this.bytes.store.read(SCORE_FILE, position, length);
        assert(page.length === length, 'Incomplete resident score dictionary read');
        this.loadReadCalls++; this.loadReadBytes += length;
        if (stats) { stats.readCalls++; stats.bytes += length; stats.metadataPages++; }
        // A clear may have run synchronously inside read or while it was pending.
        // Do not retain this transport view or issue another read for a retired load.
        if (this.state !== 'loading' || !this.current(epoch, cacheEpoch)) break;
        if (position === 0) validateScoreHeader(page, scores);
        target.set(page, position); fullHash.update(page);
        valuesHash.update(position === 0 ? page.subarray(SCORE_HEADER_BYTES) : page);
      }
      if (this.state === 'loading' && this.current(epoch, cacheEpoch)) {
        assert(fullHash.digest('hex') === scores.file.sha256 &&
          valuesHash.digest('hex') === scores.valuesSha256, 'Resident score dictionary digest differs');
        this.#values = target; target = undefined; this.state = 'ready'; this.loadsCompleted++;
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
      this.manifest.scores.file.bytes + RESIDENT_SCORE_BOOKKEEPING_BYTES;
  }
  residentSnapshot() { return this.residentScores.snapshot(); }
}
