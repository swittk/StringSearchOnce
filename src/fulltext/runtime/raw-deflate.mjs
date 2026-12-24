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

// The exact UTF-8 bytes are part of the 0xfe format. Only the invariant
// schema is shared. Each snapshot still opens without any preceding root.
const dictionary = Buffer.from(
  '{"format":"fulltext-index-v6","anchor":{"generation":"","id":0,"bytes":0,"sha256":""},"generation":"","revision":0,' +
  '"documents":0,"totalTokens":0,"ordinals":0,"pending":[0,0,0,0],"catalog":{"generation":"","id":0,"bytes":0,"height":0},' +
  '"catalogBytes":0,"next":{"revision":0,"slice":0,"pending":[0]},"segments":[['
);
export function encodeRoot(json) {
  return Buffer.concat([Buffer.from([254]), deflate(json, { level: 1, dictionary })]);
}
export function decodeRoot(bytes) {
  if (bytes[0] === 254) return inflate(bytes.subarray(1), { dictionary });
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
