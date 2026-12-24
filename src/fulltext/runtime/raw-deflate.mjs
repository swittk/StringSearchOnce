import { deflateRawSync, inflateRawSync } from 'node:zlib';

// The default compressor state takes 256 KiB, which the many small pages of an
// update never use. Fit its window and tables to the input.
export function deflate(bytes, options) {
  const size = bytes.length + (options?.dictionary?.length ?? 0);
  const windowBits = Math.min(15, Math.max(10, 32 - Math.clz32(size)));
  return deflateRawSync(bytes, { ...options, windowBits, memLevel: Math.min(8, windowBits - 6),
    chunkSize: Math.min(16384, size + 64) });
}
// Start with an output buffer of a page's usual size, given its usual ratio.
// The output can still grow.
export function inflate(bytes, options, usual = 36864, ratio = 4) {
  return inflateRawSync(bytes, { ...options, chunkSize: Math.min(usual, ratio * bytes.length + 256) });
}
