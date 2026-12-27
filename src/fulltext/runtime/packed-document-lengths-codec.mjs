import { readBuffer, PagedBytes, PAGE_BYTES } from './query-pages.mjs';

export const PACKED_DOCUMENT_LENGTH_ENCODING = 'byte-varint-255-blocks-v1';
export const PACKED_DOCUMENT_LENGTH_FILE = 'document-lengths.packed';
export const PACKED_DOCUMENT_LENGTH_ROWS = 512;
const HEADER_BYTES = 32, MAGIC = 0x314c4250, UINT16_OVERFLOW = 65535;
const require = (condition, message) => { if (!condition) throw new Error('Packed document lengths: ' + message); };

/** Each independently decodable page contains up to 512 primary bytes followed
 * by unsigned varints for lengths at least 255. Varints store length minus 255.
 * A small offset directory permits paged reads when the dense owner cannot fit.
 */
export function encodePackedDocumentLengths(lengths) {
  const pages = [];
  for (let first = 0; first < lengths.length; first += PACKED_DOCUMENT_LENGTH_ROWS) {
    const rows = Math.min(PACKED_DOCUMENT_LENGTH_ROWS, lengths.length - first), page = Buffer.allocUnsafe(6 * rows);
    pages.push(page.subarray(0, encodePackedDocumentLengthPage(page, first, rows, ordinal => lengths[ordinal])));
  }
  return Buffer.concat([packedDocumentLengthDirectory(lengths.length, pages.map(page => page.length)), ...pages]);
}
/** Write one page of at most six bytes per row. Returns its size. */
export function encodePackedDocumentLengthPage(out, first, rows, lengthOf) {
  let at = rows;
  for (let row = 0; row < rows; row++) {
    const length = lengthOf(first + row);
    out[row] = Math.min(length, 255);
    if (length < 255) continue;
    let value = length - 255;
    do {
      const byte = value % 128;
      value = Math.floor(value / 128);
      out[at++] = byte + (value ? 128 : 0);
    } while (value);
  }
  return at;
}
/** Everything before the pages. */
export function packedDocumentLengthDirectory(documents, pageBytes) {
  const pages = pageBytes.length, directoryBytes = 4 * (pages + 1);
  const out = Buffer.alloc(HEADER_BYTES + directoryBytes);
  let size = out.length;
  for (let page = 0; page < pages; page++) {
    out.writeUInt32LE(size, HEADER_BYTES + 4 * page);
    size += pageBytes[page];
    require(size <= 0xffffffff, 'encoded extent');
  }
  out.writeUInt32LE(size, HEADER_BYTES + 4 * pages);
  const words = [MAGIC, 1, documents, pages, directoryBytes, PACKED_DOCUMENT_LENGTH_ROWS, size, 0];
  for (let i = 0; i < words.length; i++) out.writeUInt32LE(words[i], 4 * i);
  return out;
}

export function readPackedDocumentLengthHeader(header, documents, storedBytes) {
  require(header.length === HEADER_BYTES && header.readUInt32LE(0) === MAGIC &&
    header.readUInt32LE(4) === 1 && header.readUInt32LE(8) === documents &&
    header.readUInt32LE(20) === PACKED_DOCUMENT_LENGTH_ROWS && header.readUInt32LE(28) === 0, 'header');
  const pages = Math.ceil(documents / PACKED_DOCUMENT_LENGTH_ROWS), directoryBytes = 4 * (pages + 1);
  const bytes = header.readUInt32LE(24);
  require(header.readUInt32LE(12) === pages && header.readUInt32LE(16) === directoryBytes &&
    bytes >= HEADER_BYTES + directoryBytes + documents &&
    bytes <= HEADER_BYTES + directoryBytes + 6 * documents &&
    (storedBytes === undefined || bytes === storedBytes), 'header counts');
  return { documents, pages, directoryBytes, bytes, payloadOffset: HEADER_BYTES + directoryBytes };
}

/** Decode one complete page into caller-owned little-endian uint16 or uint32
 * storage. The uint16 path preserves 65535 as the existing full-width fallback.
 * Borrowed wire bytes are consumed synchronously and never retained.
 */
export function decodePackedDocumentLengthPage(bytes, rows, target, {
  elementBytes = 4, targetOffset = 0, firstOrdinal = 0, onOverflow
} = {}) {
  require(Number.isInteger(rows) && rows >= 0 && rows <= PACKED_DOCUMENT_LENGTH_ROWS &&
    bytes.length >= rows && bytes.length <= rows * 6 &&
    (elementBytes === 2 || elementBytes === 4) &&
    targetOffset >= 0 && targetOffset + rows * elementBytes <= target.length, 'page extent');
  let at = rows, exceptionRows = 0, overflowRows = 0, maximumLength = 0, sourceLengthSum = 0;
  for (let row = 0; row < rows; row++) {
    let length = bytes[row];
    if (length === 255) {
      let value = 0, factor = 1, digits = 0, digit, byte;
      do {
        require(at < bytes.length && digits < 5, 'incomplete exception');
        byte = bytes[at++]; digit = byte & 127; digits++;
        value += digit * factor;
        require(value <= 0xffffffff - 255, 'uint32 exception');
        factor *= 128;
      } while (byte & 128);
      require(digits === 1 || digit !== 0, 'noncanonical exception');
      length += value; exceptionRows++;
    }
    if (elementBytes === 2) {
      // The extent was checked once for this page. Keep the logical digest
      // little-endian on every host, including the saturated overflow marker.
      const value = Math.min(length, UINT16_OVERFLOW), pos = targetOffset + row * 2;
      target[pos] = value & 255;
      target[pos + 1] = value >>> 8;
    } else target.writeUInt32LE(length, targetOffset + row * 4);
    if (length >= UINT16_OVERFLOW) { overflowRows++; onOverflow?.(firstOrdinal + row, length); }
    maximumLength = Math.max(maximumLength, length); sourceLengthSum += length;
  }
  require(at === bytes.length, 'trailing page bytes');
  return { exceptionRows, overflowRows, maximumLength, sourceLengthSum };
}

/** Incremental opening uses one bounded page scratch area plus the small offset
 * directory, and writes directly into the caller's existing 2*N-byte owner.
 * Arbitrary input chunk boundaries, including inside a varint, are supported.
 */
export class PackedDocumentLengthDecoder {
  constructor(plane, documents, onOverflow) {
    require(Number.isSafeInteger(documents) && documents >= 0 && plane.length === documents * 2, 'decoded extent');
    this.plane = plane; this.documents = documents; this.onOverflow = onOverflow;
    this.header = Buffer.allocUnsafeSlow(HEADER_BYTES); this.headerBytes = 0;
    this.directory = undefined; this.directoryBytes = 0;
    this.scratch = Buffer.allocUnsafeSlow(Math.min(documents, PACKED_DOCUMENT_LENGTH_ROWS) * 6);
    this.page = 0; this.pageBytes = 0; this.received = 0;
    this.exceptionRows = 0; this.largeRows = 0; this.maximumLength = 0; this.sourceLengthSum = 0;
    this.finished = false;
  }
  _directoryReady() {
    const d = this.directory, h = this.shape;
    require(d.readUInt32LE(0) === h.payloadOffset &&
      d.readUInt32LE(4 * h.pages) === h.bytes, 'directory endpoints');
    for (let page = 0; page < h.pages; page++) {
      const length = d.readUInt32LE(4 * (page + 1)) - d.readUInt32LE(4 * page);
      const rows = Math.min(PACKED_DOCUMENT_LENGTH_ROWS, this.documents - page * PACKED_DOCUMENT_LENGTH_ROWS);
      require(length >= rows && length <= 6 * rows, 'page directory extent');
    }
  }
  push(bytes) {
    require(!this.finished, 'decoder is finished');
    let at = 0;
    if (this.headerBytes < HEADER_BYTES) {
      const count = Math.min(HEADER_BYTES - this.headerBytes, bytes.length);
      this.header.set(bytes.subarray(0, count), this.headerBytes); this.headerBytes += count; at += count;
      if (this.headerBytes === HEADER_BYTES) {
        this.shape = readPackedDocumentLengthHeader(this.header, this.documents);
        this.directory = Buffer.allocUnsafeSlow(this.shape.directoryBytes);
      }
    }
    if (this.shape) require(bytes.length <= this.shape.bytes - this.received, 'trailing bytes');
    this.received += bytes.length;
    if (!this.shape) return;
    if (this.directoryBytes < this.directory.length) {
      const count = Math.min(this.directory.length - this.directoryBytes, bytes.length - at);
      this.directory.set(bytes.subarray(at, at + count), this.directoryBytes);
      this.directoryBytes += count; at += count;
      if (this.directoryBytes === this.directory.length) this._directoryReady();
    }
    while (at < bytes.length) {
      require(this.page < this.shape.pages, 'extra page');
      const length = this.directory.readUInt32LE(4 * (this.page + 1)) - this.directory.readUInt32LE(4 * this.page);
      const count = Math.min(length - this.pageBytes, bytes.length - at);
      this.scratch.set(bytes.subarray(at, at + count), this.pageBytes); this.pageBytes += count; at += count;
      if (this.pageBytes !== length) continue;
      const first = this.page * PACKED_DOCUMENT_LENGTH_ROWS;
      const rows = Math.min(PACKED_DOCUMENT_LENGTH_ROWS, this.documents - first);
      const result = decodePackedDocumentLengthPage(this.scratch.subarray(0, length), rows, this.plane, {
        elementBytes: 2, targetOffset: 2 * first, firstOrdinal: first, onOverflow: this.onOverflow
      });
      this.exceptionRows += result.exceptionRows; this.largeRows += result.overflowRows;
      this.maximumLength = Math.max(this.maximumLength, result.maximumLength);
      this.sourceLengthSum += result.sourceLengthSum;
      this.page++; this.pageBytes = 0;
    }
  }
  finish() {
    require(!this.finished && this.shape && this.received === this.shape.bytes &&
      this.directoryBytes === this.directory.length && this.page === this.shape.pages &&
      this.pageBytes === 0, 'incomplete stream');
    this.finished = true;
    this.header = this.directory = this.scratch = undefined;
    return { documents: this.documents, storedBytes: this.received, decodedBytes: this.plane.length,
      exceptionRows: this.exceptionRows, overflowRows: this.largeRows, maximumLength: this.maximumLength,
      sourceLengthSum: Number.isSafeInteger(this.sourceLengthSum) ? this.sourceLengthSum : null };
  }
}

const requireOwner = (condition, message) => { if (!condition) throw new Error('Packed length owner: ' + message); };

/** Construct without I/O. Immutable headers are validated on first use; each
 * concurrent reader may load its own header so an adapter can reenter safely.
 */
export function createPackedDocumentLengthOwner({
  store, pin, documents, cache, denseLengths, check = () => {}, file = PACKED_DOCUMENT_LENGTH_FILE
}) {
  check();
  requireOwner(store.sizes[file] === pin.bytes, 'immutable file extent');
  const bytes = new PagedBytes(store, cache);
  let shape = denseLengths?.preparedShape?.(store, file, pin, documents);
  let closed = false, activeReads = 0, activeHeaderReads = 0;
  // A resident wire preserves all uint32 exceptions. Its exact binding
  // is independent of whether this opening still owes a header check.
  const exactWire = denseLengths?.ownsPackedLengths?.(store, file, pin, documents);
  const directDense = exactWire ?? (denseLengths?.enabled && denseLengths.preparation.maximumLength !== null &&
    denseLengths.preparation.maximumLength < 65535);
  const stats = { headerReads: 0, headerBytes: 0, pageRequests: 0,
    payloadReads: 0, payloadBytes: 0, decodedPages: 0, decodedBytes: 0, cacheHits: 0 };
  const verify = () => { requireOwner(!closed, 'closed owner'); check(); };
  const ensureHeader = async queryStats => {
    verify();
    if (shape) return;
    activeHeaderReads++;
    try {
      const header = readBuffer(await store.read(file, 0, 32));
      verify();
      const loaded = readPackedDocumentLengthHeader(header, documents, pin.bytes);
      stats.headerReads++; stats.headerBytes += header.length;
      if (queryStats) {
        queryStats.readCalls = (queryStats.readCalls ?? 0) + 1;
        queryStats.bytes = (queryStats.bytes ?? 0) + header.length;
        queryStats.metadataPages = (queryStats.metadataPages ?? 0) + 1;
      }
      shape = loaded;
    } finally { activeHeaderReads--; }
  };
  return {
    ensureHeader,
    // When lengths are complete, this owner would only return a page
    // number. A prepared identity lookup already has the exact ordinal.
    canOmitLengthPage() { verify(); return Boolean(shape && directDense); },
    async readPage(pageNumber, queryStats) {
      verify();
      requireOwner(Number.isInteger(pageNumber) && pageNumber >= 0 &&
        pageNumber < Math.ceil(documents / PACKED_DOCUMENT_LENGTH_ROWS), 'page number');
      const firstOrdinal = pageNumber * PACKED_DOCUMENT_LENGTH_ROWS;
      const epoch = bytes.cacheEpoch, cacheEpoch = cache.epoch;
      stats.pageRequests++;
      activeReads++;
      try {
        if (!shape) await ensureHeader(queryStats);
        verify();
        if (directDense) return { firstOrdinal, lengths: null };
        const key = bytes.scope + ':packed-lengths:' + pageNumber;
        const hit = cache.get(key);
        if (hit) { stats.cacheHits++; return { firstOrdinal, lengths: hit }; }
        const position = 32 + 4 * pageNumber, page = Math.floor(position / PAGE_BYTES), within = position % PAGE_BYTES;
        const first = await bytes.page(file, page, queryStats, epoch, cacheEpoch);
        verify();
        const start = first.readUInt32LE(within);
        let end;
        if (within + 8 <= first.length) end = first.readUInt32LE(within + 4);
        else {
          const next = await bytes.page(file, page + 1, queryStats, epoch, cacheEpoch);
          verify(); end = next.readUInt32LE(0);
        }
        const rows = Math.min(PACKED_DOCUMENT_LENGTH_ROWS, documents - firstOrdinal), length = end - start;
        requireOwner(start >= shape.payloadOffset && length >= rows && length <= 6 * rows &&
          end <= shape.bytes && (pageNumber !== 0 || start === shape.payloadOffset) &&
          (pageNumber + 1 !== shape.pages || end === shape.bytes), 'page extent');
        const stored = await store.read(file, start, length);
        verify(); requireOwner(stored.length === length, 'short page');
        stats.payloadReads++; stats.payloadBytes += length;
        if (queryStats) {
          queryStats.readCalls = (queryStats.readCalls ?? 0) + 1;
          queryStats.bytes = (queryStats.bytes ?? 0) + length;
          queryStats.metadataPages = (queryStats.metadataPages ?? 0) + 1;
        }
        const decoded = Buffer.allocUnsafeSlow(rows * 4);
        decodePackedDocumentLengthPage(stored, rows, decoded);
        stats.decodedPages++; stats.decodedBytes += decoded.length;
        const retained = epoch === bytes.cacheEpoch && cacheEpoch === cache.epoch ? cache.set(key, decoded) : decoded;
        return { firstOrdinal, lengths: retained };
      } finally { activeReads--; }
    },
    readFullLength(lengths, ordinal) {
      if (lengths !== null) return lengths.readUInt32LE((ordinal % PACKED_DOCUMENT_LENGTH_ROWS) * 4);
      return exactWire ? denseLengths.readFullLength(ordinal) : denseLengths.readEncodedLength(ordinal);
    },
    clear() { verify(); bytes.clear(); },
    snapshot: () => ({ ...stats, activeReads, activeHeaderReads, closed, directDense: Boolean(directDense), extraDensePlaneBytes: 0 }),
    close() {
      requireOwner(activeReads === 0 && activeHeaderReads === 0, 'closing active reads');
      if (closed) return;
      closed = true; bytes.clear();
    }
  };
}

/** Explicit opening validates the header before publishing an owner. */
export async function openPackedDocumentLengthOwner(options) {
  const owner = createPackedDocumentLengthOwner(options);
  try { await owner.ensureHeader(); return owner; }
  catch (reason) { try { owner.close(); } catch {} throw reason; }
}
