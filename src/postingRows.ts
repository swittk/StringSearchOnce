import { foldPostingText, releasePostingPage, type PostingName } from './postingFormat';

/** Short row lists are scanned in memory and rewritten whole, so they stay small. */
export const maximumRows = 2048;
const maximumRowBytes = 1048576;
/** Whitespace other than single spaces. */
const unevenSpace = /\s\s|[^\S ]/u;

/** Starts one name of a kind in a row's folded text. */
export function postingKindMarker(kind: number): string {
  return '\n' + '\x01'.repeat(kind + 1) + ' ';
}

/** The same memory as a plain view. */
const view = (bytes: Buffer): Uint8Array => new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Rows are packed and folded here, then copied: their final size is not known before. */
let scratch = Buffer.alloc(0);
/** A scratch buffer of at least a size, which starts with the first `used` bytes of the previous one. */
function openScratch(size: number, used = 0): Buffer {
  if (scratch.length >= size) return scratch;
  const larger = Buffer.allocUnsafeSlow(Math.max(size, 2 * used));
  scratch.copy(view(larger), 0, 0, used);
  releasePostingPage(scratch);
  return scratch = larger;
}
/** Copy the used part of the scratch buffer, which is kept unless it is unusually large. */
function closeScratch(used: number): Buffer {
  const exact = Buffer.allocUnsafeSlow(used);
  scratch.copy(view(exact), 0, 0, used);
  if (scratch.length > maximumRowBytes) {
    releasePostingPage(scratch);
    scratch = Buffer.alloc(0);
  }
  return exact;
}

/** Row `n` occupies the bytes from `starts[n]` to `starts[n + 1]`. */
type RowBytes = { bytes: Buffer; starts: Uint32Array };

/**
 * An immutable list of complete rows in ascending ID order. Each update rewrites
 * a list, so rows stay packed: joining lists copies bytes, and only a few objects
 * exist per list. A row is its ID after a length byte, the number of its names,
 * and per name `kind * 2 + wide`, the byte length and Latin-1 or UTF-16 text.
 */
export class PostingRows {
  readonly length: number;
  private folded: RowBytes | undefined;
  private constructor(readonly bytes: Buffer, readonly starts: Uint32Array) {
    this.length = starts.length - 1;
  }

  static readonly none = PostingRows.pack([], new Map());
  /** Pack rows that are already in ID order. Without names a row is a deletion. */
  static pack(
    rows: readonly { id: string; names: readonly PostingName[] | null }[], kinds: ReadonlyMap<string, number>
  ): PostingRows {
    let most = 0;
    for (const { id, names } of rows) {
      most += id.length + 6;
      if (names) for (const { text } of names) most += 2 * text.length + 10;
    }
    const bytes = openScratch(most), starts = new Uint32Array(rows.length + 1);
    let at = 0;
    const put = (value: number) => {
      for (; value >= 128; value = Math.floor(value / 128)) bytes[at++] = (value & 127) | 128;
      bytes[at++] = value;
    };
    for (let number = 0; number < rows.length; number++) {
      const { id, names } = rows[number]!;
      bytes[at++] = id.length;
      at += bytes.write(id, at, 'latin1');
      put(names?.length ?? 0);
      if (names) for (const { kind: name, text } of names) {
        const kind = kinds.get(name);
        if (kind === undefined) throw new Error('POSTING_UNKNOWN_NAME_KIND');
        const wide = /[^\x00-\xff]/.test(text);
        put(kind * 2 + Number(wide));
        put(wide ? 2 * text.length : text.length);
        at += bytes.write(text, at, wide ? 'utf16le' : 'latin1');
      }
      starts[number + 1] = at;
    }
    return new PostingRows(closeScratch(at), starts);
  }

  /** Read the packed bytes of a list of `length` rows. */
  static read(bytes: Uint8Array, length: number): PostingRows {
    const starts = new Uint32Array(length + 1);
    const rows = new PostingRows(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), starts);
    for (let number = 0; number < length; number++) {
      for (let left = rows.openNames(number); left > 0; left--) {
        rows.take();
        const size = rows.take();
        rows.at += size;
      }
      starts[number + 1] = rows.at;
    }
    return rows;
  }

  /** Rows of both lists for a merge, which does not search them; a newer row replaces an older one. */
  static join(older: PostingRows, newer: PostingRows): PostingRows {
    if (!older.length) return newer;
    if (!newer.length) return older;
    const { bytes, starts } = copyRanges([older, newer], PostingRows.pick(older, newer));
    return new PostingRows(bytes, starts);
  }
  /** The same for a list that is searched, or undefined without copying anything if the result is not short. */
  static joinShort(older: PostingRows, newer: PostingRows): PostingRows | undefined {
    const picks = PostingRows.pick(older, newer), lists = [older, newer];
    if (picks.length > maximumRows) return undefined;
    let bytes = 0;
    for (let index = 0; index < picks.length; index++) {
      const { starts } = lists[picks[index]! & 1]!, row = picks[index]! >>> 1;
      bytes += starts[row + 1]! - starts[row]!;
    }
    return bytes > maximumRowBytes ? undefined : PostingRows.select(lists, picks);
  }
  private static pick(older: PostingRows, newer: PostingRows): Uint32Array {
    // Twice the row number, plus one for the newer list.
    const picks = new Uint32Array(older.length + newer.length);
    let count = 0;
    for (let left = 0, right = 0; left < older.length || right < newer.length;) {
      const order = left === older.length ? 1 : right === newer.length ? -1 : compareIds(older, left, newer, right);
      if (order < 0) picks[count++] = 2 * left++;
      else {
        picks[count++] = 2 * right++ + 1;
        if (!order) left++;
      }
    }
    return picks.subarray(0, count);
  }

  /** The same rows except those without names. */
  withoutEmpty(): PostingRows {
    const picks: number[] = [];
    for (let number = 0; number < this.length; number++) if (!this.isEmpty(number)) picks.push(2 * number);
    return picks.length === this.length ? this : PostingRows.select([this], picks);
  }

  private static select(lists: readonly PostingRows[], picks: ArrayLike<number>): PostingRows {
    const { bytes, starts } = copyRanges(lists, picks);
    const rows = new PostingRows(bytes, starts);
    // Names are folded once per change.
    if (lists.some((list) => list.folded)) rows.folded = copyRanges(lists.map((list) => list.foldedRows()), picks);
    return rows;
  }

  /** What `read` accepts. */
  get packed(): Uint8Array { return view(this.bytes); }
  get isShort(): boolean { return this.length <= maximumRows && this.bytes.byteLength <= maximumRowBytes; }

  id(number: number): string {
    const start = this.starts[number]!;
    return this.bytes.toString('latin1', start + 1, start + 1 + this.bytes[start]!);
  }
  /** Where the bytes of a row's ID start. Their number precedes them. */
  idStart(number: number): number { return this.starts[number]! + 1; }
  isEmpty(number: number): boolean {
    const start = this.starts[number]!;
    return !this.bytes[start + 1 + this.bytes[start]!];
  }
  /** The first row that does not sort before an ID. */
  lowerBound(id: string): number {
    let low = 0, high = this.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.compareId(middle, id) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  has(id: string): boolean {
    const number = this.lowerBound(id);
    return number < this.length && !this.compareId(number, id);
  }
  private compareId(number: number, id: string): number {
    const { bytes } = this, start = this.starts[number]!, length = bytes[start]!;
    for (let at = 0; at < length && at < id.length; at++) {
      const difference = bytes[start + 1 + at]! - id.charCodeAt(at);
      if (difference) return difference;
    }
    return length - id.length;
  }

  /** Where the next `take` reads. Names are read without interruption, one row at a time. */
  private at = 0;
  private take(): number {
    const { bytes } = this;
    let byte = bytes[this.at++]!, value = byte & 127;
    for (let scale = 128; byte & 128; scale *= 128) {
      byte = bytes[this.at++]!;
      value += (byte & 127) * scale;
    }
    return value;
  }
  /** Go to the first name of a row and return the number of names. */
  private openNames(number: number): number {
    const start = this.starts[number]!;
    this.at = start + 1 + this.bytes[start]!;
    return this.take();
  }
  /** Read the text after a name's `kind * 2 + wide`. */
  private takeText(code: number): string {
    const length = this.take(), start = this.at;
    this.at += length;
    return this.bytes.toString(code & 1 ? 'utf16le' : 'latin1', start, this.at);
  }
  names(number: number, kinds: readonly string[]): PostingName[] {
    const names = new Array<PostingName>(this.openNames(number));
    for (let index = 0; index < names.length; index++) {
      const code = this.take();
      names[index] = { kind: kinds[code >>> 1]!, text: this.takeText(code) };
    }
    return names;
  }

  /**
   * Folded names as UTF-16, each after its kind marker, with single spaces and a
   * final newline per row. Every word then follows a space, and a whole name ends
   * at a newline.
   */
  private foldedRows(): RowBytes {
    if (this.folded) return this.folded;
    const starts = new Uint32Array(this.length + 1);
    let bytes = openScratch(2 * this.bytes.byteLength + 64), at = 0;
    const markers: string[] = [];
    const write = (text: string) => {
      if (at + 2 * text.length > bytes.length) bytes = openScratch(at + 2 * text.length, at);
      at += bytes.write(text, at, 'utf16le');
    };
    for (let number = 0; number < this.length; number++) {
      for (let left = this.openNames(number); left > 0; left--) {
        const code = this.take(), folded = foldPostingText(this.takeText(code));
        write(markers[code >>> 1] ??= postingKindMarker(code >>> 1));
        write(unevenSpace.test(folded) ? folded.replace(/\s+/gu, ' ') : folded);
      }
      write('\n');
      starts[number + 1] = at;
    }
    return this.folded = { bytes: closeScratch(at), starts };
  }

  /** Returns a function that finds the first row from a number on whose folded text has every part, or -1. */
  finder(parts: readonly string[]): (from: number) => number {
    const { bytes, starts } = this.foldedRows();
    const needles = parts.map((part) => view(Buffer.from(part, 'utf16le')));
    // Each part's next match only moves forward, so all calls together scan the text once per part.
    const matches = new Float64Array(parts.length).fill(-1);
    return (number) => {
      for (let part = 0; part < needles.length;) {
        if (number >= this.length) return -1;
        if (matches[part]! < starts[number]!) {
          const at = bytes.indexOf(needles[part]!, starts[number]!, 'utf16le');
          matches[part] = at < 0 ? Infinity : at;
        }
        const at = matches[part]!;
        if (at === Infinity) return -1;
        if (at < starts[number + 1]!) {
          part++;
          continue;
        }
        let high = this.length;
        while (number + 1 < high) {
          const middle = (number + high) >>> 1;
          if (starts[middle]! <= at) number = middle;
          else high = middle;
        }
        part = 0;
      }
      return number;
    };
  }
}

function compareIds(left: PostingRows, leftRow: number, right: PostingRows, rightRow: number): number {
  const a = left.bytes, b = right.bytes;
  let at = left.starts[leftRow]!, other = right.starts[rightRow]!;
  const length = a[at]! - b[other]!;
  for (let left = Math.min(a[at]!, b[other]!); left > 0; left--) {
    const difference = a[++at]! - b[++other]!;
    if (difference) return difference;
  }
  return length;
}

/** Copy the picked rows, neighbors of one source together. */
function copyRanges(from: readonly RowBytes[], picks: ArrayLike<number>): RowBytes {
  const starts = new Uint32Array(picks.length + 1);
  for (let index = 0; index < picks.length; index++) {
    const pick = picks[index]!, source = from[pick & 1]!.starts;
    starts[index + 1] = starts[index]! + source[(pick >>> 1) + 1]! - source[pick >>> 1]!;
  }
  const bytes = Buffer.allocUnsafeSlow(starts[picks.length]!), target = view(bytes);
  for (let index = 0, end = 0; index < picks.length; index = end) {
    end = index + 1;
    while (end < picks.length && picks[end] === picks[end - 1]! + 2) end++;
    const { bytes: source, starts: offsets } = from[picks[index]! & 1]!;
    source.copy(target, starts[index]!, offsets[picks[index]! >>> 1]!, offsets[(picks[end - 1]! >>> 1) + 1]!);
  }
  return { bytes, starts };
}
