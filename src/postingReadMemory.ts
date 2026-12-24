import { releasePostingPage } from './postingFormat';

/** Holds the stored bytes of one group of pages after another. */
export class PostingReadMemory {
  private bytes = new Uint8Array(0);
  private reads: Uint8Array[] = [];
  /** Room for the next group. The previous one is no longer used. */
  open(size: number): Uint8Array {
    // Adapters may still allocate, or return part of a larger buffer that a driver shares.
    for (const read of this.reads)
      if (read.buffer !== this.bytes.buffer && read.byteLength === read.buffer.byteLength) releasePostingPage(read);
    this.reads = [];
    if (this.bytes.length < size) this.bytes = new Uint8Array(size);
    return this.bytes;
  }
  add(read: Uint8Array): void { this.reads.push(read); }
}
