import { deflatePage } from './postingDeflate';
import { PostingObjectIdWriter } from './postingObjectIds';
import {
  POSTING_DESCRIPTOR_BYTES, POSTING_INDEX_COMPATIBILITY_VERSION, writePostingIds,
  type PostingBytes, type PostingDirectoryEntry,
  type PostingManifest, type PostingPageKind,
} from './postingFormat';
import { maxPostingPages } from './postingLimits';

const hexDigits = '0123456789abcdef';
/** The letter that JSON escapes a control character with, by its code. */
const shortEscapes: Record<number, number> = { 8: 98, 9: 116, 10: 110, 12: 102, 13: 114 };

/** Write code units exactly like `JSON.stringify` in UTF-8, with room for six bytes each. */
function writeJsonString(codes: Uint16Array, length: number, bytes: Uint8Array, at: number): number {
  bytes[at++] = 34;
  for (let index = 0; index < length; index++) {
    const code = codes[index]!;
    if (code === 34 || code === 92) {
      bytes[at++] = 92;
      bytes[at++] = code;
    } else if (code >= 32 && code < 128) bytes[at++] = code;
    else if (code >= 128 && code < 0x800) {
      bytes[at++] = 0xc0 | code >>> 6;
      bytes[at++] = 0x80 | code & 63;
    } else if (code >= 0xd800 && code < 0xdc00 && index + 1 < length && codes[index + 1]! >>> 10 === 0x37) {
      const point = 0x10000 + ((code & 0x3ff) << 10) + (codes[++index]! & 0x3ff);
      bytes[at++] = 0xf0 | point >>> 18;
      bytes[at++] = 0x80 | point >>> 12 & 63;
      bytes[at++] = 0x80 | point >>> 6 & 63;
      bytes[at++] = 0x80 | point & 63;
    } else if (code >= 0x800 && code >>> 11 !== 0x1b) {
      bytes[at++] = 0xe0 | code >>> 12;
      bytes[at++] = 0x80 | code >>> 6 & 63;
      bytes[at++] = 0x80 | code & 63;
    } else {
      const escape = shortEscapes[code];
      bytes[at++] = 92;
      bytes[at++] = escape ?? 117;
      if (!escape) for (let shift = 12; shift >= 0; shift -= 4) bytes[at++] = hexDigits.charCodeAt(code >>> shift & 15);
    }
  }
  bytes[at++] = 34;
  return at;
}
/** Write a comma and a whole number. */
function writeField(value: number, bytes: Uint8Array, at: number): number {
  bytes[at++] = 44;
  let end = at + 1;
  for (let rest = value; rest >= 10; rest = Math.floor(rest / 10)) end++;
  for (let index = end; index > at; value = Math.floor(value / 10)) bytes[--index] = 48 + value % 10;
  return end;
}

/** Offline build inputs. Nothing here reads or changes a live collection. */
export type BuildPostingOptions = {
  generation: string;
  kinds: readonly string[];
  chunkIds?: number;
  pageBytes?: number;
  idsPerPage?: number;
  /** Decoded dictionary/fence page target; a long key can occupy its own page. */
  metadataPageBytes?: number;
};

/** Both builders use this bounded encoder; the caller owns where completed pages go. */
export class PostingPageBuilder {
  readonly manifest: PostingManifest;
  readonly chunkIds: number;
  readonly pageBytes: number;
  readonly metadataPageBytes: number;
  // Pages are assembled in reusable buffers; objects kept until a page is full
  // would survive collections and grow the heap of a process that merges often.
  private readonly postingBytes: Uint8Array;
  private postingUsed = 0;
  private readonly encoded: Uint8Array;
  private readonly descriptors: Uint8Array;
  private readonly descriptorView: DataView;
  private descriptorCount = 0;
  private lexicon: Uint8Array;
  /** Used bytes; every entry is preceded by `[` or `,`. */
  private lexiconUsed = 0;
  /** Where the last entry has its term. */
  private lastTermStart = 0;
  private lastTermEnd = 0;
  private directory: PostingDirectoryEntry[] = [];
  private directoryBytes = 2;
  private readonly ids: PostingObjectIdWriter;
  private codes = new Uint16Array(256);
  private codeCount = 0;
  /** The encoded entry of the current term. */
  private entry = new Uint8Array(2048);
  private termCount = 0;
  private firstDescriptor = 0;
  private firstOrdinal = -1;
  /** Postings of all terms so far. */
  postings = 0;
  private lastOrdinal = -1;

  constructor(
    options: BuildPostingOptions,
    /** The bytes are valid until the next call. */
    private emit: (kind: PostingPageKind, page: number, bytes: PostingBytes) => void
  ) {
    const {
      generation, kinds, chunkIds = 512, pageBytes = 32768,
      idsPerPage = 1024, metadataPageBytes = 65536,
    } = options;
    if (!generation || generation.length > 160)
      throw new Error('POSTING_BUILD_OPTIONS');
    const uniqueKinds = new Set(kinds);
    if (!kinds.length || uniqueKinds.size !== kinds.length || uniqueKinds.has(''))
      throw new Error('POSTING_BUILD_OPTIONS');
    if (!Number.isSafeInteger(chunkIds) || chunkIds < 1 || chunkIds > 4096)
      throw new Error('POSTING_BUILD_LIMITS');
    if (!Number.isSafeInteger(pageBytes) || pageBytes < chunkIds * 5 || pageBytes > 131072)
      throw new Error('POSTING_BUILD_LIMITS');
    if (!Number.isSafeInteger(idsPerPage) || idsPerPage < 1 || idsPerPage > 4096)
      throw new Error('POSTING_BUILD_LIMITS');
    if (!Number.isSafeInteger(metadataPageBytes) || metadataPageBytes < 8 || metadataPageBytes > 262144)
      throw new Error('POSTING_BUILD_LIMITS');
    const descriptorsPerPage = Math.floor(pageBytes / POSTING_DESCRIPTOR_BYTES);
    if (!descriptorsPerPage) throw new Error('POSTING_BUILD_LIMITS');
    this.chunkIds = chunkIds;
    this.pageBytes = pageBytes;
    this.metadataPageBytes = metadataPageBytes;
    this.postingBytes = new Uint8Array(pageBytes);
    this.encoded = new Uint8Array(chunkIds * 5);
    this.descriptors = new Uint8Array(descriptorsPerPage * POSTING_DESCRIPTOR_BYTES);
    this.descriptorView = new DataView(this.descriptors.buffer);
    this.lexicon = new Uint8Array(metadataPageBytes);
    this.ids = new PostingObjectIdWriter(idsPerPage);
    this.manifest = {
      format: POSTING_INDEX_COMPATIBILITY_VERSION, generation, documents: 0, terms: 0, kinds,
      directoryPages: 0, lexiconPages: 0, descriptorPages: 0, postingPages: 0, idPages: 0,
      idsPerPage, descriptorsPerPage,
    };
  }

  /** IDs arrive in the same ascending order used to assign posting ordinals. */
  addId(id: string): void {
    this.ids.add(id);
    this.endId();
  }
  /** The same for an ID's bytes. */
  addIdBytes(bytes: ArrayLike<number>, start: number, end: number): void {
    this.ids.addBytes(bytes, start, end);
    this.endId();
  }
  private endId(): void {
    if (this.manifest.documents >= 0xffffffff) throw new Error('POSTING_BUILD_LIMITS');
    this.manifest.documents++;
    if (this.ids.count === this.manifest.idsPerPage) this.flushIds();
  }

  /** Terms arrive in ascending UTF-16 order, each with its known total count. */
  beginTerm(term: string, count: number): void {
    if (term.length > this.codes.length) this.codes = new Uint16Array(2 * term.length);
    for (let at = 0; at < term.length; at++) this.codes[at] = term.charCodeAt(at);
    this.startTerm(term.length, count);
  }
  /** The same for a term that is already in a buffer of code units. */
  beginTermCodes(codes: Uint16Array, length: number, count: number): void {
    if (length > this.codes.length) this.codes = new Uint16Array(2 * length);
    for (let at = 0; at < length; at++) this.codes[at] = codes[at]!;
    this.startTerm(length, count);
  }
  private startTerm(length: number, count: number): void {
    this.codeCount = length;
    this.termCount = count;
    this.firstDescriptor = this.descriptorCount;
    this.firstOrdinal = -1;
    this.lastOrdinal = -1;
  }

  /** A term's chunks contain strictly increasing ordinals, including between chunks. */
  addChunk(ids: ArrayLike<number>, start = 0, end = ids.length): void {
    if (this.termCount === 1) {
      this.firstOrdinal = this.lastOrdinal = ids[start]!;
      return;
    }
    const length = writePostingIds(ids, this.encoded, start, end);
    if (this.postingUsed + length > this.pageBytes) this.flushPosting();
    if (this.firstOrdinal < 0) this.firstOrdinal = ids[start]!;
    this.lastOrdinal = ids[end - 1]!;
    const { descriptorsPerPage } = this.manifest;
    const at = this.descriptorCount % descriptorsPerPage * POSTING_DESCRIPTOR_BYTES, view = this.descriptorView;
    view.setUint32(at, this.manifest.postingPages, true);
    view.setUint32(at + 4, this.postingUsed, true);
    view.setUint32(at + 8, length, true);
    view.setUint32(at + 12, end - start, true);
    view.setUint32(at + 16, ids[start]!, true);
    view.setUint32(at + 20, this.lastOrdinal, true);
    if (++this.descriptorCount % descriptorsPerPage === 0) this.flushDescriptors(descriptorsPerPage);
    for (let index = 0; index < length; index++) this.postingBytes[this.postingUsed++] = this.encoded[index]!;
  }

  /** `count` is needed if the term began with fewer postings than it has. */
  endTerm(count = this.termCount): void {
    this.termCount = count;
    this.postings += count;
    // The UTF-8 JSON of a `PostingTerm`.
    if (this.entry.length < 6 * this.codeCount + 64) this.entry = new Uint8Array(12 * this.codeCount + 64);
    const { entry } = this;
    entry[0] = 91;
    const termEnd = writeJsonString(this.codes, this.codeCount, entry, 1);
    let used = termEnd;
    if (this.termCount > 1) {
      used = writeField(this.termCount, entry, used);
      used = writeField(this.firstDescriptor, entry, used);
      used = writeField(this.descriptorCount - this.firstDescriptor, entry, used);
    }
    used = writeField(this.firstOrdinal, entry, used);
    if (this.termCount > 1) used = writeField(this.lastOrdinal, entry, used);
    entry[used++] = 93;
    const bytes = used + 1;
    if (bytes + 1 > 262144) throw new Error('POSTING_LEXICON_ENTRY_TOO_LARGE');
    if (this.lexiconUsed && this.lexiconUsed + bytes + 2 > this.metadataPageBytes) this.flushLexicon();
    if (bytes + 1 > this.lexicon.byteLength) this.lexicon = new Uint8Array(bytes + 1);
    this.lexicon[this.lexiconUsed] = this.lexiconUsed ? 44 : 91; // , or [
    for (let at = 0; at < used; at++) this.lexicon[this.lexiconUsed + 1 + at] = entry[at]!;
    this.lastTermStart = this.lexiconUsed + 2;
    this.lastTermEnd = this.lexiconUsed + 1 + termEnd;
    this.lexiconUsed += bytes;
    this.manifest.terms++;
  }

  /** Emit the final partial pages before the caller publishes the manifest. */
  finish(): void {
    this.flushIds();
    this.flushTerms();
  }
  private flushTerms(): void {
    this.flushPosting();
    this.flushDescriptors(this.descriptorCount % this.manifest.descriptorsPerPage);
    this.flushLexicon();
    this.flushDirectory();
  }
  /** Emit the partial pages of the terms so far and number those of later terms from 0 again. */
  takeTerms(): PostingManifest {
    this.flushTerms();
    const taken = { ...this.manifest, idPages: 0 };
    this.descriptorCount = 0;
    Object.assign(this.manifest, { terms: 0, directoryPages: 0, lexiconPages: 0, descriptorPages: 0, postingPages: 0 });
    return taken;
  }

  /** Emit the partial page of the IDs so far and count those of later rows from 0 again. */
  takeIds(): PostingManifest {
    this.flushIds();
    const taken = { ...this.manifest };
    this.manifest.documents = this.manifest.idPages = 0;
    return taken;
  }

  private pack(kind: PostingPageKind, page: number, bytes: Uint8Array): void {
    this.emit(kind, page, deflatePage(bytes));
  }
  private flushIds(): void {
    if (this.ids.count) this.pack('ids', this.manifest.idPages++, this.ids.take());
  }
  private flushPosting(): void {
    if (!this.postingUsed) return;
    if (this.manifest.postingPages >= maxPostingPages) throw new Error('POSTING_BUILD_LIMITS');
    this.pack('postings', this.manifest.postingPages++, this.postingBytes.subarray(0, this.postingUsed));
    this.postingUsed = 0;
  }
  private flushDescriptors(count: number): void {
    if (!count) return;
    this.pack('descriptors', this.manifest.descriptorPages++, this.descriptors.subarray(0, count * POSTING_DESCRIPTOR_BYTES));
  }
  private flushDirectory(): void {
    if (!this.directory.length) return;
    this.pack('directory', this.manifest.directoryPages++, new TextEncoder().encode(JSON.stringify(this.directory)));
    this.directory = [];
    this.directoryBytes = 2;
  }
  private flushLexicon(): void {
    if (!this.lexiconUsed) return;
    const page = this.manifest.lexiconPages++;
    this.lexicon[this.lexiconUsed] = 93; // ]
    this.pack('lexicon', page, this.lexicon.subarray(0, this.lexiconUsed + 1));
    const lastTerm = Buffer.from(this.lexicon.buffer, this.lastTermStart, this.lastTermEnd - this.lastTermStart);
    const fence: PostingDirectoryEntry = [JSON.parse(lastTerm.toString()), page];
    const bytes = Buffer.byteLength(JSON.stringify(fence)) + 1;
    if (bytes + 1 > 262144) throw new Error('POSTING_DIRECTORY_ENTRY_TOO_LARGE');
    if (this.directory.length && this.directoryBytes + bytes > this.metadataPageBytes)
      this.flushDirectory();
    this.directory.push(fence);
    this.directoryBytes += bytes;
    this.lexiconUsed = 0;
  }
}
