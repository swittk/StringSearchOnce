import { deflate, inflate } from './raw-deflate.mjs';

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
