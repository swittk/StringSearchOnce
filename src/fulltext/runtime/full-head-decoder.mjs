// Reproduce the embedded payload with clang/wasm-ld 14, then base64 head.wasm:
// clang --target=wasm32-unknown-unknown -O3 -std=c11 -ffreestanding -fno-builtin -c full-head.c -o head.o
// wasm-ld --no-entry --gc-sections --strip-all --initial-memory=65536 --max-memory=65536 -z stack-size=8192
//   --export=head_input --export=head_docs --export=head_counts --export=decode_head --export=decode_lengths head.o -o head.wasm
// SHA256 779944e098eb6101f2cccb27ea3847ee0db9c01723171788d445f6b77a406f92
// Generated payload from full-head.c. One fixed, private Wasm page; no imports.
// Only caller-provided byte buffers and query-owned integer arrays cross this boundary.
const payload = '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';
const CHARGE = 65536 + 4096;
// Wasm memory is little-endian, but typed arrays use the byte order of the host.
const LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
let compiled;
export class FullHeadDecoder {
  constructor(bytes) { this.bytes = bytes; this.token = undefined; this.unavailable = false; }
  retire() {
    this.cachedSerial = this.secondSerial = undefined;
    this.extra = this.thirdSerial = undefined;
    this.nextSlot = 0;
    this.api = this.input = this.docs = this.counts = this.columns = undefined;
    this.bytes.cache.releaseReservation(this.token);
    this.token = undefined;
  }
  prepare() {
    if (!LITTLE_ENDIAN || this.unavailable || typeof WebAssembly !== 'object') return false;
    const { cache, scope } = this.bytes;
    if (cache.maxBytes - cache.reservedBytes - this.bytes.directoryScoreReservationBytes < 4 * CHARGE)
      return false;
    this.token = cache.reserve(scope, CHARGE, this, scope + ':head-workspace:');
    if (!this.token) return false;
    try {
      compiled ??= new WebAssembly.Module(Buffer.from(payload, 'base64'));
      const api = new WebAssembly.Instance(compiled).exports;
      const memory = api.memory.buffer;
      this.api = api;
      this.input = new Uint8Array(memory, api.head_input(), 18432);
      this.docs = new Uint32Array(memory, api.head_docs(), 256);
      this.counts = new Uint32Array(memory, api.head_counts(), 512);
      this.columns = new Uint32Array(memory, api.head_counts(), 768);
      // Search instances use the first 256 ordinals. Opening runs in
      // a different instance and never installs posting admission IDs.
      this.extra = new Uint8Array(memory, api.head_docs() + 1024, 8192);
      this.thirdOffset = this.extra.byteOffset - this.input.byteOffset;
      this.cachedBase = this.secondBase = this.thirdBase = 0;
      this.nextSlot = 0;
      return true;
    } catch (error) {
      this.retire();
      if (!(error instanceof WebAssembly.CompileError || error instanceof WebAssembly.LinkError ||
        error instanceof RangeError)) throw error;
      this.unavailable = true; return false;
    }
  }
  decode(bytes, at, end, first, last, block, columns) {
    if (end - at > 8192 || !Buffer.isBuffer(bytes) || !Number.isInteger(at) ||
        !Number.isInteger(end) || at < 0 || end <= at || end > bytes.length ||
        first !== (first >>> 0) || last !== (last >>> 0)) return false;
    if (!this.api && !this.prepare()) return false;
    // No storage call or asynchronous suspension until both copies finish.
    const newest = this.bytes.cache.newest;
    // Only immutable live admissions qualify. Each existing input can
    // hold a different window of the same admission, so the serial and
    // the covered offsets must agree. No extra page is retained.
    let base = 0;
    const serial = newest?.bytes === bytes && newest.headScope === this.bytes.scope &&
      bytes.length <= 32768 ? newest.serial : undefined;
    let offset, slot = -1;
    if (serial !== undefined) {
      if (serial === this.cachedSerial && at >= this.cachedBase && end <= this.cachedBase + 8192) {
        slot = 0; base = this.cachedBase;
      } else if (serial === this.secondSerial && at >= this.secondBase && end <= this.secondBase + 8192) {
        slot = 1; base = this.secondBase;
      } else if (serial === this.thirdSerial && at >= this.thirdBase && end <= this.thirdBase + 8192) {
        slot = 2; base = this.thirdBase;
      } else if (bytes.length > 8192 || at < 6144) {
        // At a wide miss start at the requested head, sliding back
        // only at the tail. An unaligned head fits in a single slot.
        if (bytes.length > 8192) base = Math.min(at, bytes.length - 8192);
        slot = this.nextSlot;
        const dest = slot === 2 ? this.extra : this.input, into = slot === 1 ? 8192 : 0;
        if (bytes.length <= 8192) dest.set(bytes, into);
        else bytes.copy(dest, into, base, base + 8192);
        if (slot === 0) { this.cachedSerial = serial; this.cachedBase = base; }
        else if (slot === 1) { this.secondSerial = serial; this.secondBase = base; }
        else { this.thirdSerial = serial; this.thirdBase = base; }
      }
    }
    if (slot >= 0) {
      // Rotate on admission or when the oldest input is reused.
      // Touching either other input leaves the oldest choice intact.
      if (slot === this.nextSlot) this.nextSlot = slot === 2 ? 0 : slot + 1;
      offset = at - base + (slot === 2 ? this.thirdOffset : slot * 8192);
    } else {
      // Small split heads fit after both slots. For larger spans invalidate
      // the second slot before copying into its portion of the workspace.
      offset = 16384;
      if (end - at > 2048) {
        offset = 8192;
        this.secondSerial = undefined; this.nextSlot = 1;
      }
      bytes.copy(this.input, offset, at, end);
    }
    if (!this.api.decode_head(end - at, first, last, offset)) return false;
    // Only the complete private head layout supplies a joint destination.
    // Other users can keep independent document and frequency arrays.
    if (columns) columns.set(this.columns);
    else {
      block.docs.set(this.docs);
      block.counts.set(this.counts);
    }
    return true;
  }
}
