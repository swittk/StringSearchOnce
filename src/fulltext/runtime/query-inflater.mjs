import { constants as bufferConstants } from 'node:buffer';
import { addAbortListener } from 'node:events';
import { nodeInflate } from './node-inflate.mjs';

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
