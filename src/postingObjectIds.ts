export type PostingObjectIdPage = { bytes: Buffer; offsets: Uint32Array };

/** Collects one page: a length byte per ID, followed by their printable ASCII bytes. */
export class PostingObjectIdWriter {
  private readonly lengths: Uint8Array;
  private bytes: Uint8Array;
  private page = new Uint8Array(0);
  private used = 0;
  count = 0;
  constructor(idsPerPage: number) {
    this.lengths = new Uint8Array(idsPerPage);
    this.bytes = new Uint8Array(16 * idsPerPage);
  }
  /** Take room for the next ID and return where it starts. */
  private next(length: number): number {
    const start = this.used, end = this.used += length;
    if (end > this.bytes.length) {
      const larger = new Uint8Array(2 * end);
      larger.set(this.bytes);
      this.bytes = larger;
    }
    this.lengths[this.count++] = length;
    return start;
  }
  add(id: string): void {
    const start = this.next(id.length);
    for (let at = 0; at < id.length; at++) this.bytes[start + at] = id.charCodeAt(at);
  }
  addBytes(from: ArrayLike<number>, first: number, end: number): void {
    const start = this.next(end - first);
    for (let at = first; at < end; at++) this.bytes[start + at - first] = from[at]!;
  }
  /** Return the page, which is valid until the next call, and start the next one. */
  take(): Uint8Array {
    const size = this.count + this.used;
    if (this.page.length < size) this.page = new Uint8Array(this.lengths.length + this.bytes.length);
    const page = this.page.subarray(0, size);
    page.set(this.lengths.subarray(0, this.count));
    page.set(this.bytes.subarray(0, this.used), this.count);
    this.count = this.used = 0;
    return page;
  }
}

/** Read length offsets; builders already validate ASCII IDs and their strict order. */
export function decodePostingObjectIds(
  raw: Uint8Array, count: number, offsets: Uint32Array = new Uint32Array(count + 1)
): PostingObjectIdPage {
  if (raw.byteLength < count) throw new Error('POSTING_OBJECT_IDS_INVALID');
  let offset = count;
  offsets[0] = offset;
  for (let index = 0; index < count; index++) {
    const length = raw[index]!;
    if (length < 1 || length > 128 || offset + length > raw.byteLength)
      throw new Error('POSTING_OBJECT_IDS_INVALID');
    offset += length;
    offsets[index + 1] = offset;
  }
  if (offset !== raw.byteLength) throw new Error('POSTING_OBJECT_IDS_INVALID');
  return { bytes: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength), offsets };
}

export function postingObjectIdAt(page: PostingObjectIdPage, index: number): string {
  return page.bytes.toString('latin1', page.offsets[index]!, page.offsets[index + 1]!);
}
export function hasPostingObjectId(page: PostingObjectIdPage, id: string): boolean {
  let low = 0, high = page.offsets.length - 1;
  while (low < high) {
    const middle = (low + high) >>> 1, found = postingObjectIdAt(page, middle);
    if (found === id) return true;
    if (found < id) low = middle + 1; else high = middle;
  }
  return false;
}
