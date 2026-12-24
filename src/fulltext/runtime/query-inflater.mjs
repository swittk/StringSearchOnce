import { constants as bufferConstants } from 'node:buffer';
import { addAbortListener } from 'node:events';
import { createRequire } from 'node:module';

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function positiveLimit(value, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > bufferConstants.MAX_LENGTH) {
    throw new RangeError(`${label} must be a positive bounded integer`);
  }
  return value;
}

/**
 * One serial owner per active query. Uses public Node stream/zlib APIs only.
 * The caller sets hard input/output limits and provides each page's exact size.
 * A malformed page or cancellation terminates this instance; it is never reset
 * after a stream failure. decode() output remains immutable across calls.
 * decodeInto() writes an exact caller-owned view; the caller controls its reuse.
 */
export class QueryInflater {
  constructor({ maxRawBytes, maxCompressedBytes, chunkSize = 8192 }) {
    this.maxRawBytes = positiveLimit(maxRawBytes, 'maxRawBytes');
    this.maxCompressedBytes = positiveLimit(maxCompressedBytes, 'maxCompressedBytes');
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 64 || chunkSize > 1024 * 1024) {
      throw new RangeError('chunkSize must be an integer from 64 through 1048576');
    }
    this.chunkSize = chunkSize;
    this.closed = false;
    this.failed = false;
    this.pending = undefined;
  }

  open() {
    if (this.stream) return this.stream;
    const { createInflateRaw, constants } = nodeInflate();
    const stream = createInflateRaw({ chunkSize: this.chunkSize, flush: constants.Z_FINISH });
    this.stream = stream;
    this.closePromise = new Promise(resolve => { this.resolveClosed = resolve; });
    stream.on('data', bytes => {
      const pending = this.pending;
      if (!pending) return;
      if (bytes.length > pending.output.length - pending.written) {
        this.fail(failure('ERR_PAGED_INFLATE_LENGTH', 'Decoded page exceeds its declared length'));
        return;
      }
      bytes.copy(pending.output, pending.written);
      pending.written += bytes.length;
    });
    stream.on('error', error => { this.fail(error); });
    stream.on('close', () => {
      if (this.pending) {
        this.fail(failure('ERR_PAGED_INFLATE_CLOSED', 'Inflater closed while decoding a page'));
      }
      this.resolveClosed();
    });
    return stream;
  }

  release(pending) {
    pending.abortSubscription?.[Symbol.dispose]();
    if (this.pending === pending) this.pending = undefined;
  }

  fail(error) {
    if (!this.failed) { this.failed = true; this.failure = error; }
    const pending = this.pending;
    if (pending) {
      this.release(pending);
      pending.reject(error);
    }
    this.stream?.destroy();
  }

  async decode(bytes, expectedRawBytes, { signal } = {}) {
    return this.#decode(bytes, expectedRawBytes, undefined, signal);
  }

  async decodeInto(bytes, output, { signal } = {}) {
    if (!(output instanceof Uint8Array)) throw new TypeError('Page output must be bytes');
    return this.#decode(bytes, output.byteLength, output, signal);
  }

  #decode(bytes, expectedRawBytes, output, signal) {
    if (this.closed) throw failure('ERR_PAGED_INFLATE_CLOSED', 'Inflater is closed');
    if (this.failed) throw this.failure;
    if (this.pending) throw failure('ERR_PAGED_INFLATE_BUSY', 'Inflater already has an active page');
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Page input must be bytes');
    if (bytes.byteLength < 1 || bytes.byteLength > this.maxCompressedBytes) {
      throw new RangeError('Compressed page exceeds its input bound');
    }
    if (!Number.isSafeInteger(expectedRawBytes) || expectedRawBytes < 0 || expectedRawBytes > this.maxRawBytes) {
      throw new RangeError('Decoded page exceeds its output bound');
    }
    if (signal?.aborted) {
      this.fail(signal.reason);
      throw this.failure;
    }
    const stream = this.open();
    stream.reset();
    const before = stream.bytesWritten;
    output ??= Buffer.allocUnsafeSlow(expectedRawBytes);
    return new Promise((resolve, reject) => {
      const pending = { output, written: 0, resolve, reject, signal };
      this.pending = pending;
      try {
        if (signal) {
          pending.abortSubscription = addAbortListener(signal, () => this.fail(signal.reason));
        }
        stream.write(bytes, error => {
          if (this.pending !== pending) return;
          if (error) { this.fail(error); return; }
          if (stream.bytesWritten - before !== bytes.byteLength) {
            this.fail(failure('ERR_PAGED_INFLATE_TRAILING', 'Compressed page has unconsumed trailing bytes'));
            return;
          }
          if (pending.written !== output.length) {
            this.fail(failure('ERR_PAGED_INFLATE_LENGTH', 'Decoded page differs from its declared length'));
            return;
          }
          this.release(pending);
          resolve(output);
        });
      } catch (error) { this.fail(error); }
    });
  }

  close() {
    if (!this.closed) {
      this.closed = true;
      const pending = this.pending;
      if (pending) {
        this.release(pending);
        pending.reject(failure('ERR_PAGED_INFLATE_CLOSED', 'Inflater closed while decoding a page'));
      }
      this.stream?.destroy();
    }
    return this.closePromise ?? Promise.resolve();
  }
}

// Most small metadata pages use the bounded decoder. Resolve the built-in
// only on a fallback or a stream open, preserving synchronous error timing.
let codec;
export function nodeInflate() {
  return codec ??= createRequire(import.meta.url)('node:zlib');
}

function number(bytes, state) {
  let value = 0, factor = 1, next;
  do { next = bytes[state.at++]; value += (next & 127) * factor; factor *= 128; } while (next & 128);
  return value;
}
export function decodePackedRaw(raw, positions, scratch = {}) {
  const state = { at: 0 }, count = number(raw, state);
  if (!scratch.docs || scratch.docs.length < count) {
    scratch.docs = new Uint32Array(count); scratch.counts = new Uint32Array(count * 2);
    scratch.offsets = new Uint32Array(positions ? count * 2 + 1 : 0);
  }
  scratch.points ??= new Uint32Array(0);
  let doc = 0, used = 0;
  for (let i = 0; i < count; i++) {
    doc += number(raw, state); scratch.docs[i] = doc;
    for (let field = 0; field < 2; field++) {
      const frequency = number(raw, state), at = i * 2 + field;
      scratch.counts[at] = frequency;
      if (positions) {
        scratch.offsets[at] = used;
        if (used + frequency > scratch.points.length) {
          let capacity = Math.max(16, scratch.points.length);
          while (capacity < used + frequency) capacity *= 2;
          const grown = new Uint32Array(capacity); grown.set(scratch.points); scratch.points = grown;
        }
        let position = 0;
        for (let j = 0; j < frequency; j++) { position += number(raw, state); scratch.points[used++] = position; }
      }
    }
  }
  if (positions) scratch.offsets[count * 2] = used;
  scratch.charge = scratch.docs.byteLength + scratch.counts.byteLength + scratch.offsets.byteLength + scratch.points.byteLength + 256;
  return { docs: scratch.docs.subarray(0, count), counts: scratch.counts.subarray(0, count * 2),
    offsets: scratch.offsets.subarray(0, positions ? count * 2 + 1 : 0), points: scratch.points.subarray(0, used), charge: scratch.charge };
}
