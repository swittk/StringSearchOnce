import { readBuffer } from './byte-view.mjs';
import { PagedBytes, PAGE_BYTES } from './query-pages.mjs';
import {
  PACKED_DOCUMENT_LENGTH_FILE, PACKED_DOCUMENT_LENGTH_ROWS,
  readPackedDocumentLengthHeader, decodePackedDocumentLengthPage
} from './packed-document-lengths-codec.mjs';

const require = (condition, message) => { if (!condition) throw new Error('Packed length owner: ' + message); };

/** Construct without I/O. Immutable headers are validated on first use; each
 * concurrent reader may load its own header so an adapter can reenter safely.
 */
export function createPackedDocumentLengthOwner({
  store, pin, documents, cache, denseLengths, check = () => {}, file = PACKED_DOCUMENT_LENGTH_FILE
}) {
  check();
  require(store.sizes[file] === pin.bytes, 'immutable file extent');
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
  const verify = () => { require(!closed, 'closed owner'); check(); };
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
      require(Number.isInteger(pageNumber) && pageNumber >= 0 &&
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
        require(start >= shape.payloadOffset && length >= rows && length <= 6 * rows &&
          end <= shape.bytes && (pageNumber !== 0 || start === shape.payloadOffset) &&
          (pageNumber + 1 !== shape.pages || end === shape.bytes), 'page extent');
        const stored = await store.read(file, start, length);
        verify(); require(stored.length === length, 'short page');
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
      require(activeReads === 0 && activeHeaderReads === 0, 'closing active reads');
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
