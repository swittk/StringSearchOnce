import { createRequire } from 'node:module';

// Most small metadata pages use the bounded decoder. Resolve the built-in
// only on a fallback or a stream open, preserving synchronous error timing.
let codec;
export function nodeInflate() {
  return codec ??= createRequire(import.meta.url)('node:zlib');
}
