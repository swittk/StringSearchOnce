import type { CacheBlocks } from './postingCache';

const single = 0xffffffff;

/** Reads the entries of dictionary pages one after another into the same buffers. */
export class PostingLexiconEntries {
  private json: Uint8Array = new Uint8Array(0);
  private at = 0;
  /** Code units of the current term. */
  codes = new Uint16Array(256);
  length = 0;
  /** The numbers of a `PostingTerm` after its term. */
  readonly numbers = new Uint32Array(5);
  count = 0;

  open(json: Uint8Array): void {
    this.json = json;
    this.at = 1;
  }
  next(): boolean {
    const { json, numbers } = this;
    let { at, codes } = this, unit = 0;
    if (json[at] !== 91) return false;
    at += 2;
    for (let code = 0; (code = json[at]!) !== 34; at++) {
      if (unit + 2 > codes.length) {
        codes = new Uint16Array(2 * codes.length);
        codes.set(this.codes);
        this.codes = codes;
      }
      if (code === 92) {
        code = json[++at]!;
        if (code === 117) {
          code = 0;
          for (const last = at + 4; at < last;) {
            const digit = json[++at]!;
            code = code * 16 + (digit < 58 ? digit - 48 : (digit | 32) - 87);
          }
        } else if (code === 98) code = 8;
        else if (code === 102) code = 12;
        else if (code === 110) code = 10;
        else if (code === 114) code = 13;
        else if (code === 116) code = 9;
      } else if (code >= 240) {
        code = ((code & 7) << 18 | (json[++at]! & 63) << 12 | (json[++at]! & 63) << 6 | json[++at]! & 63) - 0x10000;
        codes[unit++] = 0xd800 | code >>> 10;
        code = 0xdc00 | code & 0x3ff;
      } else if (code >= 224) code = (code & 15) << 12 | (json[++at]! & 63) << 6 | json[++at]! & 63;
      else if (code >= 192) code = (code & 31) << 6 | json[++at]! & 63;
      codes[unit++] = code;
    }
    this.length = unit;
    let value = 0, count = 0;
    for (at += 2; ; at++) {
      const code = json[at]!;
      if (code >= 48 && code <= 57) {
        value = value * 10 + code - 48;
        continue;
      }
      numbers[count++] = value;
      value = 0;
      if (code !== 44) break;
    }
    this.count = count;
    this.at = at + 2;
    return true;
  }
}

/**
 * One decoded dictionary page. Pages hold thousands of short entries, so their
 * characters and numbers use columns, which also stay outside the JavaScript heap.
 */
export class PostingLexiconPage {
  readonly length: number;
  /** UTF-16 code units of all terms, in bytes when every unit fits. */
  readonly terms: Uint8Array | Uint16Array;
  /** Entry `n` has the units from `starts[n]` to `starts[n + 1]`. */
  readonly starts: Uint32Array;
  /** The only ordinal of a term, or its number of postings. */
  readonly first: Uint32Array;
  /** Where the first descriptor, descriptor count, first and last ordinal of a longer list are, or `single`. */
  readonly lists: Uint32Array;
  readonly fields: Uint32Array;
  /** Retained size. */
  readonly bytes: number;

  /**
   * Read `[["term",ordinal],["term",count,...],...]` as the builder writes it.
   * Counting first gives every column its exact size in one buffer; strings or
   * growing arrays would leave much short-lived memory behind each cold page.
   */
  constructor(json: Uint8Array, memory?: CacheBlocks) {
    const end = json.byteLength;
    let length = 0, units = 0, lists = 0, wide = false;
    // Each entry starts two characters after the previous one ends.
    for (let at = 1; at < end && json[at] === 91; at += 2) {
      at += 2;
      for (let code = 0; at < end && (code = json[at]!) !== 34; at++) {
        if (code === 92) {
          if (json[++at] === 117) {
            wide ||= json[at + 1] !== 48 || json[at + 2] !== 48;
            at += 4;
          }
          units++;
        } else if (code < 128 || code >= 192) {
          units += code < 240 ? 1 : 2;
          wide ||= code >= 196;
        }
      }
      let numbers = 0;
      for (at++; at < end && json[at] !== 93; at++) if (json[at] === 44) numbers++;
      if (numbers > 1) lists++;
      length++;
    }
    const numbers = 3 * length + 1 + 4 * lists;
    const bytes = 4 * numbers + (wide ? 2 * units : units);
    const { buffer, byteOffset: at } = memory ? memory.take(bytes) : new Uint8Array(bytes);
    this.length = length;
    this.starts = new Uint32Array(buffer, at, length + 1);
    this.first = new Uint32Array(buffer, at + 4 * length + 4, length);
    this.lists = new Uint32Array(buffer, at + 8 * length + 4, length);
    this.fields = new Uint32Array(buffer, at + 12 * length + 4, 4 * lists);
    this.terms = wide ? new Uint16Array(buffer, at + 4 * numbers, units) : new Uint8Array(buffer, at + 4 * numbers, units);
    this.bytes = 640 + bytes;
    this.fill(json);
  }

  private fill(json: Uint8Array): void {
    const { length, starts, first, lists, fields, terms } = this, entries = new PostingLexiconEntries();
    entries.open(json);
    starts[0] = 0;
    for (let index = 0, unit = 0, field = 0; index < length; index++) {
      entries.next();
      for (let at = 0; at < entries.length; at++) terms[unit++] = entries.codes[at]!;
      starts[index + 1] = unit;
      first[index] = entries.numbers[0]!;
      lists[index] = entries.count === 1 ? single : field;
      for (let at = 1; at < entries.count; at++) fields[field++] = entries.numbers[at]!;
    }
  }

  term(index: number): string {
    const { terms } = this, end = this.starts[index + 1]!;
    let term = '';
    for (let at = this.starts[index]!; at < end; at++) term += String.fromCharCode(terms[at]!);
    return term;
  }
  /** The ordinal of a term with one posting, otherwise undefined. */
  ordinal(index: number): number | undefined {
    return this.lists[index] === single ? this.first[index] : undefined;
  }
  startsWith(index: number, prefix: string): boolean {
    const { terms } = this, start = this.starts[index]!;
    if (this.starts[index + 1]! - start < prefix.length) return false;
    for (let at = 0; at < prefix.length; at++) if (terms[start + at] !== prefix.charCodeAt(at)) return false;
    return true;
  }
  equals(index: number, term: string): boolean {
    return this.starts[index + 1]! - this.starts[index]! === term.length && this.startsWith(index, term);
  }
  /** The first entry that does not sort before `term`. */
  lowerBound(term: string): number {
    let low = 0, high = this.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.before(middle, term)) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  /** The end of the entries from `low` on that start with a prefix. */
  prefixEnd(low: number, prefix: string): number {
    let high = this.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.startsWith(middle, prefix)) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  private before(index: number, term: string): boolean {
    const { terms } = this, start = this.starts[index]!;
    const length = Math.min(this.starts[index + 1]! - start, term.length);
    for (let at = 0; at < length; at++) {
      const difference = terms[start + at]! - term.charCodeAt(at);
      if (difference) return difference < 0;
    }
    return length < term.length;
  }
}
