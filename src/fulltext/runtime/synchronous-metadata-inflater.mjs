import { PAGE_BYTES } from './paged-storage.mjs';
import { SynchronousInflate, SYNC_INFLATE_WORKSPACE_BYTES,
  SYNC_INFLATE_CONSTANT_BYTES } from './synchronous-inflate.mjs';

export const METADATA_INFLATE_BACKING_BYTES = SYNC_INFLATE_WORKSPACE_BYTES + PAGE_BYTES;
// A bookkeeping policy reserve, not an estimate of exact V8 heap or process RSS.
export const METADATA_INFLATE_BOOKKEEPING_BYTES = 2048;
export const METADATA_INFLATE_CHARGE_BYTES =
  METADATA_INFLATE_BACKING_BYTES + METADATA_INFLATE_BOOKKEEPING_BYTES;
function add(stats, name, amount = 1) { if (stats) stats[name] = (stats[name] ?? 0) + amount; }

/** One lazy workspace per immutable reader scope, charged to its PageCache.
 * Leases are synchronous. Returned views must own backing before reuse or await. */
export class SynchronousMetadataInflater {
  constructor(cache, scope, outputPrefixBytes = 0) {
    this.cache = cache; this.scope = scope; this.current = undefined;
    this.outputPrefixBytes = outputPrefixBytes;
    this.workspaceBackingBytes = METADATA_INFLATE_BACKING_BYTES + outputPrefixBytes;
    this.workspaceChargeBytes = METADATA_INFLATE_CHARGE_BYTES + outputPrefixBytes;
    this.stats = {
      workspaceAllocations: 0, retainedWorkspaceAllocations: 0, transientWorkspaceAllocations: 0,
      failedAcquisitions: 0, reusedLeases: 0, busyFallbacks: 0, staleFallbacks: 0, reservationDeclines: 0,
      liveOwners: 0, liveBackingBytes: 0, retainedOwners: 0, retainedChargeBytes: 0,
      transientOwners: 0, transientBackingBytes: 0, activeLeases: 0, retiredActiveOwners: 0,
      maximumLiveOwners: 0, maximumLiveBackingBytes: 0, maximumActiveLeases: 0,
      successfulDecodes: 0, failedDecodes: 0, compressedBytes: 0, decodedBytes: 0,
      retiredOwners: 0, releasedLeases: 0,
    };
  }
  acquire(epoch, currentEpoch, cacheEpoch) {
    const current = epoch === currentEpoch && cacheEpoch === this.cache.epoch;
    let owner = current ? this.current : undefined;
    if (!current) this.stats.staleFallbacks++;
    if (owner?.active) { this.stats.busyFallbacks++; owner = undefined; }
    if (owner) this.stats.reusedLeases++;
    else {
      owner = new MetadataWorkspace(this);
      try {
        if (current && this.current === undefined) {
          // No supported file, compact, group, overflow or score key uses this prefix.
          owner.token = this.cache.reserve(this.scope, this.workspaceChargeBytes,
            owner, this.scope + ':synchronous-inflate-workspace:');
          if (owner.token) {
            this.stats.retainedOwners++;
            this.stats.retainedChargeBytes += this.workspaceChargeBytes;
          } else this.stats.reservationDeclines++;
        }
        owner.allocate();
      } catch (error) {
        this.stats.failedAcquisitions++;
        owner.dispose();
        throw error;
      }
      if (owner.token) this.current = owner;
    }
    owner.active = true;
    this.stats.activeLeases++;
    this.stats.maximumActiveLeases = Math.max(this.stats.maximumActiveLeases, this.stats.activeLeases);
    return owner;
  }
  snapshot() {
    return {
      ...this.stats,
      currentWorkspace: this.current !== undefined,
      activeBackingBytes: this.stats.activeLeases * this.workspaceBackingBytes,
      retiredActiveBackingBytes: this.stats.retiredActiveOwners * this.workspaceBackingBytes,
      retainedBackingBytes: this.stats.retainedOwners * this.workspaceBackingBytes,
      mutableTableBytes: SYNC_INFLATE_WORKSPACE_BYTES, outputBytes: PAGE_BYTES,
      outputPrefixBytes: this.outputPrefixBytes, outputBackingBytes: PAGE_BYTES + this.outputPrefixBytes,
      workspaceBackingBytes: this.workspaceBackingBytes,
      bookkeepingBytes: METADATA_INFLATE_BOOKKEEPING_BYTES,
      workspaceChargeBytes: this.workspaceChargeBytes,
      immutableModuleBytes: SYNC_INFLATE_CONSTANT_BYTES,
      byteAccountingIsNotRss: true,
    };
  }
}

class MetadataWorkspace {
  constructor(controller) {
    this.controller = controller; this.decoder = undefined; this.output = undefined;
    this.active = false; this.retired = false; this.retiredActive = false;
    this.token = undefined; this.allocated = false;
  }
  allocate() {
    this.decoder = new SynchronousInflate();
    const controller = this.controller;
    this.output = Buffer.allocUnsafeSlow(PAGE_BYTES + controller.outputPrefixBytes);
    if (controller.outputPrefixBytes) this.output = this.output.subarray(controller.outputPrefixBytes);
    this.allocated = true;
    const counters = controller.stats;
    counters.workspaceAllocations++; counters.liveOwners++;
    counters.liveBackingBytes += controller.workspaceBackingBytes;
    if (this.token) counters.retainedWorkspaceAllocations++;
    else {
      counters.transientWorkspaceAllocations++; counters.transientOwners++;
      counters.transientBackingBytes += controller.workspaceBackingBytes;
    }
    counters.maximumLiveOwners = Math.max(counters.maximumLiveOwners, counters.liveOwners);
    counters.maximumLiveBackingBytes = Math.max(counters.maximumLiveBackingBytes, counters.liveBackingBytes);
  }
  decode(bytes, rawLength, stats) {
    const counters = this.controller.stats;
    let result;
    try { result = this.decoder.decode(bytes, this.output.subarray(0, rawLength)); }
    catch (error) { counters.failedDecodes++; throw error; }
    counters.successfulDecodes++; counters.compressedBytes += bytes.length; counters.decodedBytes += rawLength;
    add(stats, 'synchronousMetadataInflates');
    add(stats, 'synchronousMetadataCompressedBytes', bytes.length);
    add(stats, 'synchronousMetadataDecodedBytes', rawLength);
    return result;
  }
  release() {
    if (!this.active) return;
    this.active = false;
    const counters = this.controller.stats;
    counters.activeLeases--; counters.releasedLeases++;
    if (this.retired || !this.token) this.dispose();
  }
  retire() {
    if (this.retired || !this.controller) return;
    this.retired = true;
    const controller = this.controller;
    controller.stats.retiredOwners++;
    if (controller.current === this) controller.current = undefined;
    if (this.active) {
      this.retiredActive = true; controller.stats.retiredActiveOwners++;
    } else this.dispose();
  }
  dispose() {
    const controller = this.controller;
    if (!controller || this.active) return;
    const counters = controller.stats, retained = this.token !== undefined;
    if (controller.current === this) controller.current = undefined;
    if (this.retiredActive) { counters.retiredActiveOwners--; this.retiredActive = false; }
    if (retained) {
      controller.cache.releaseReservation(this.token);
      counters.retainedOwners--; counters.retainedChargeBytes -= controller.workspaceChargeBytes;
      this.token = undefined;
    }
    if (this.allocated) {
      counters.liveOwners--; counters.liveBackingBytes -= controller.workspaceBackingBytes;
      if (!retained) {
        counters.transientOwners--; counters.transientBackingBytes -= controller.workspaceBackingBytes;
      }
      this.allocated = false;
    }
    this.decoder = undefined; this.output = undefined; this.controller = undefined;
  }
}
