import { Buffer } from 'node:buffer';

// Preserve exactly the caller's immutable subrange without copying its
// backing or exposing surrounding bytes through the returned view.
export function readBuffer(bytes) {
  return Buffer.isBuffer(bytes) ? bytes :
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
