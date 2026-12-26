/** Raw DEFLATE into memory of the caller, with one reusable workspace. */
export class SynchronousInflate {
  /** Fill the output exactly. */
  decode(bytes: Uint8Array, output: Uint8Array): Uint8Array;
  /** Fill the start of the output and return the size. */
  decodeWithin(bytes: Uint8Array, output: Uint8Array): number;
}
