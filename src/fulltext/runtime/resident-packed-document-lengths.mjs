import { readBuffer, PageCache, PAGE_BYTES, DOCUMENT_BYTES } from './query-pages.mjs';
import { createHash } from 'node:crypto';
import { FullHeadDecoder } from './full-head-decoder.mjs';
import { performance } from 'node:perf_hooks';
import {
  PACKED_DOCUMENT_LENGTH_ENCODING, PACKED_DOCUMENT_LENGTH_FILE, PACKED_DOCUMENT_LENGTH_ROWS,
  readPackedDocumentLengthHeader, decodePackedDocumentLengthPage, PackedDocumentLengthDecoder,
} from './packed-document-lengths-codec.mjs';

// Keep small cancellation intervals when the plane cannot be loaded
// in a single bounded request. Never require an adapter-specific API.
const LOAD_BYTES = 4 * PAGE_BYTES;
const VALIDATION_PAGES = 32, VALIDATION_INPUT_BYTES = 18432;
const PAGE_SHIFT = Math.log2(PACKED_DOCUMENT_LENGTH_ROWS);
const BOOKKEEPING_BYTES = 256;
const require = (condition, message) => {
  if (!condition) throw new Error('Resident packed document lengths: ' + message);
};

/** Retain exactly the validated immutable wire representation when it is smaller
 * than a uint16 plane. Bounded scratch validates every canonical varint
 * and computes the same logical uint16 hash without allocating another plane.
 * Lengths below 255 are direct byte lookups; only exception rows scan the
 * independently bounded page. Cache clear retains this explicit owner.
 */
export async function prepareResidentPackedDocumentLengths({
  manifest, compactManifest, store, budgetBytes, generationIdentity = {}, signal, persisted
}) {
  const check = () => { if (signal?.aborted) throw signal.reason; };
  check();
  const documents = manifest.documents, file = PACKED_DOCUMENT_LENGTH_FILE;
  const pin = persisted.file, retainedBytes = pin.bytes;
  require(persisted.encoding === PACKED_DOCUMENT_LENGTH_ENCODING &&
    Number.isSafeInteger(retainedBytes) && retainedBytes >= 36 &&
    retainedBytes + BOOKKEEPING_BYTES <= budgetBytes &&
    store.sizes[file] === retainedBytes, 'immutable extent or budget');
  // Larger single requests must fit both the absolute limit and a
  // quarter of this reader's budget. Validation still yields by row count.
  const span = retainedBytes <= Math.min(budgetBytes / 4, 128 * PAGE_BYTES) ? retainedBytes : LOAD_BYTES;
  const cache = new PageCache(budgetBytes - retainedBytes - BOOKKEEPING_BYTES);
  const begin = performance.now(), cpu = process.cpuUsage();
  const stats = { readCalls: 0, bytes: 0, metadataPages: 0, cacheHits: 0 };
  let wire, preparedRows = 0, maximumBorrowedLengthRangeBackingBytes = 0;
  let overflowRows = 0, maximumLength = 0, sourceLengthSum = 0, exceptionRows = 0;
  let storedPlaneSha256, planeSha256, shape;
  let validationScratchBytes = Math.min(documents, PACKED_DOCUMENT_LENGTH_ROWS) * 2;
  let openingCodec, validationReservationBytes = 0;
  try {
    // Do the packed page owner's header read first. This lets an abort
    // scheduled by an immediate store stop the large request entirely.
    if (span > LOAD_BYTES) {
      const header = readBuffer(await store.read(file, 0, 32));
      check();
      require(header.byteLength === 32, 'inexact read');
      readPackedDocumentLengthHeader(header, documents, retainedBytes);
      stats.readCalls++; stats.bytes += header.byteLength;
      maximumBorrowedLengthRangeBackingBytes = header.buffer.byteLength;
      await new Promise(resolve => setImmediate(resolve));
      check();
    }
    const storedHash = createHash('sha256');
    for (let offset = 0; offset < retainedBytes; offset += span) {
      if (offset > 0)
        await new Promise(resolve => setImmediate(resolve));
      check();
      const length = Math.min(span, retainedBytes - offset);
      // Hash and byte copies accept the immutable Uint8Array directly.
      const bytes = await store.read(file, offset, length);
      check();
      require(bytes.byteLength === length, 'inexact read');
      if (length > LOAD_BYTES) {
        await new Promise(resolve => setImmediate(resolve));
        check();
      }
      // The public byte store promises immutable ranges. A fixed exact
      // ArrayBuffer cannot pin any surrounding bytes through this view.
      if (length === retainedBytes && bytes.buffer instanceof ArrayBuffer &&
          !bytes.buffer.resizable && !bytes.byteOffset && bytes.buffer.byteLength === retainedBytes) {
        wire = Buffer.from(bytes.buffer, 0, retainedBytes);
      } else {
        wire ??= Buffer.allocUnsafeSlow(retainedBytes);
        wire.set(bytes, offset);
      }
      storedHash.update(bytes);
      stats.readCalls++; stats.bytes += bytes.byteLength;
      maximumBorrowedLengthRangeBackingBytes = Math.max(
        maximumBorrowedLengthRangeBackingBytes, bytes.buffer.byteLength);
    }
    storedPlaneSha256 = storedHash.digest('hex');
    require(storedPlaneSha256 === pin.sha256, 'SHA-256 mismatch');
    shape = readPackedDocumentLengthHeader(wire.subarray(0, 32), documents, retainedBytes);
    require(wire.readUInt32LE(32) === shape.payloadOffset &&
      wire.readUInt32LE(32 + 4 * shape.pages) === retainedBytes, 'directory endpoints');
    // Amortize compilation only across at least one full validation interval.
    // The private opening cache already excludes the resident wire charge.
    if (documents >= 64 * PACKED_DOCUMENT_LENGTH_ROWS) {
      const codec = new FullHeadDecoder({ cache, scope: 'length-preparation', directoryScoreReservationBytes: 0 });
      if (codec.prepare()) {
        openingCodec = codec;
        validationReservationBytes = codec.token.charge;
        validationScratchBytes = codec.api.memory.buffer.byteLength;
      }
    }
    // Opening owns this decoder exclusively until release. The same fixed
    // memory provides input, little-endian output and a temporary directory.
    // The decoder replaces the directory with totals only after validation.
    const scratch = openingCodec
      ? Buffer.from(openingCodec.docs.buffer, openingCodec.docs.byteOffset,
        VALIDATION_PAGES * PACKED_DOCUMENT_LENGTH_ROWS * 2)
      : Buffer.allocUnsafeSlow(validationScratchBytes);
    const input = openingCodec && new Uint8Array(openingCodec.input.buffer,
      openingCodec.input.byteOffset, VALIDATION_INPUT_BYTES);
    const directory = openingCodec && new Uint8Array(openingCodec.counts.buffer,
      openingCodec.counts.byteOffset, (VALIDATION_PAGES + 1) * 4);
    const planeHash = createHash('sha256');
    const options = { elementBytes: 2 };
    for (let page = 0; page < shape.pages;) {
      if (page > 0 && page % 64 === 0)
        await new Promise(resolve => setImmediate(resolve));
      check();
      const first = page * PACKED_DOCUMENT_LENGTH_ROWS, at = 32 + page * 4;
      const start = wire.readUInt32LE(at);
      let pages = openingCodec ? Math.min(VALIDATION_PAGES, shape.pages - page, 64 - page % 64) : 1;
      let end = wire.readUInt32LE(at + pages * 4);
      // Dense exception streams can exceed the input window. A single page
      // always fits. Never cross a cooperative cancellation interval.
      while (pages > 1 && end - start > VALIDATION_INPUT_BYTES) {
        pages >>>= 1;
        end = wire.readUInt32LE(at + pages * 4);
      }
      let rows = Math.min(pages * PACKED_DOCUMENT_LENGTH_ROWS, documents - first);
      let decodedGroup = false, pageSum;
      if (openingCodec && start >= shape.payloadOffset && end <= retainedBytes &&
          end - start >= rows && end - start <= rows * 6) {
        wire.copy(input, 0, start, end);
        if (pages > 1) wire.copy(directory, 0, at, at + (pages + 1) * 4);
        decodedGroup = openingCodec.api.decode_lengths(end - start, rows);
      }
      if (decodedGroup) {
        const totals = openingCodec.counts;
        exceptionRows += totals[0]; overflowRows += totals[1];
        maximumLength = Math.max(maximumLength, totals[2]);
        pageSum = totals[3] + totals[4] * 0x100000000;
      } else {
        // On a rejected group advance only through its first valid page.
        // The portable decoder still reports the original first error.
        pages = 1; rows = Math.min(PACKED_DOCUMENT_LENGTH_ROWS, documents - first);
        end = wire.readUInt32LE(at + 4);
        require(start >= shape.payloadOffset && end <= retainedBytes &&
          end - start >= rows && end - start <= rows * 6, 'page directory extent');
        const decoded = decodePackedDocumentLengthPage(wire.subarray(start, end), rows, scratch, options);
        exceptionRows += decoded.exceptionRows; overflowRows += decoded.overflowRows;
        maximumLength = Math.max(maximumLength, decoded.maximumLength);
        pageSum = decoded.sourceLengthSum;
      }
      if (sourceLengthSum !== null) {
        const sum = sourceLengthSum + pageSum;
        sourceLengthSum = Number.isSafeInteger(sum) ? sum : null;
      }
      planeHash.update(rows * 2 === scratch.length ? scratch : scratch.subarray(0, rows * 2));
      preparedRows += rows; page += pages;
    }
    planeSha256 = planeHash.digest('hex');
    check();
  } catch (reason) {
    wire = undefined; cache.clear(); throw reason;
  } finally {
    openingCodec?.retire();
    openingCodec = undefined;
  }
  const identity = Object.freeze({
    generation: generationIdentity.generation,
    sourceManifestSha256: generationIdentity.sourceManifestSha256,
    compactManifestSha256: generationIdentity.compactManifestSha256,
    documents, planeEncoding: PACKED_DOCUMENT_LENGTH_ENCODING, planeElementBytes: null,
    logicalPlaneEncoding: 'uint16-le-65535-overflow', overflowSentinel: OVERFLOW_SENTINEL,
    metadataPayloadBytes: compactManifest.payload.bytes,
    metadataPayloadSha256: compactManifest.payload.sha256,
    metadataDirectoryBytes: compactManifest.directory.bytes,
    metadataDirectorySha256: compactManifest.directory.sha256,
    lengthFileBytes: retainedBytes, lengthFileSha256: storedPlaneSha256,
  });
  const preparation = Object.freeze({
    mode: 'resident-packed', generationIdentity: identity,
    elapsedMs: performance.now() - begin, cpu: process.cpuUsage(cpu),
    preparedRows, logicalDocumentPages: 0, planeSha256, storedPlaneSha256,
    planeElementBytes: null, logicalPlaneElementBytes: 2, overflowSentinel: OVERFLOW_SENTINEL,
    overflowRows, exceptionRows, maximumLength, sourceLengthSum,
    sourceLengthSumExact: sourceLengthSum !== null,
    lengthSumMatchesManifest: sourceLengthSum !== null && sourceLengthSum === manifest.totalTokens,
    planeAllocations: 1, planeBackingBytes: wire.buffer.byteLength,
    maximumBorrowedPageBackingBytes: 0, maximumBorrowedLengthRangeBackingBytes,
    planeSource: 'persisted', representation: PACKED_DOCUMENT_LENGTH_ENCODING,
    validationScratchBytes, validationReservationBytes,
    stats: Object.freeze(stats), transport: null,
  });
  return new ResidentPackedRows(wire, cache, identity, preparation, {
    manifest, compactManifest, store, budgetBytes, pin, shape, allowShape: span > LOAD_BYTES,
  });
}

/** The lengths of a complete stored file. */
export function openPackedDocumentLengths(wire, documents) {
  readPackedDocumentLengthHeader(wire.subarray(0, 32), documents, wire.length);
  return new ResidentPackedRows(wire, undefined, { documents }, undefined, {});
}

// Readers share the scalar access code. Each owner has its own validated
// wire, page hints and generation references, retired independently.
class ResidentPackedRows {
  #wire; #documents; #binding; #budgetBytes; #cache;
  // The hint points to the first byte for its row. A scan in either
  // direction can resume there on the same page. Interleaved searches
  // can displace the hint but cannot change a result.
  #hintPage = -1; #hintRow = 0; #hintAt = 0;
  // One scalar address for the current page, independent of exception scans.
  // Only the validated immutable wire is retained, regardless of corpus size.
  #primaryPage = -1; #primaryStart = 0;
  constructor(wire, cache, identity, preparation, binding) {
    this.#wire = wire; this.#documents = identity.documents; this.#binding = binding;
    this.#budgetBytes = binding.budgetBytes;
    this.#cache = cache; this.identity = identity; this.preparation = preparation;
  }
  ownsPackedLengths(bytes, name, expected, count) {
    const binding = this.#binding;
    return !!binding && bytes === binding.store && name === PACKED_DOCUMENT_LENGTH_FILE &&
      expected === binding.pin && count === this.#documents;
  }
  preparedShape(bytes, name, expected, count) {
    if (this.#binding?.allowShape && this.ownsPackedLengths(bytes, name, expected, count))
      return { ...this.#binding.shape };
  }
  get cache() { return this.#cache; }
  get enabled() { return this.#wire !== undefined; }
  get retained() {
    return (this.#wire ? this.#wire.buffer.byteLength + BOOKKEEPING_BYTES : 0) + this.cache.retained;
  }
  assertGeneration(source, compact, bytes) {
    const binding = this.#binding;
    if (!binding || source !== binding.manifest || compact !== binding.compactManifest || bytes !== binding.store)
      throw new Error('Dense length owner belongs to another generation or is closed');
  }
  // Only the encoded view saturates. A single lookup always
  // decodes the complete ordinal value, including an exception.
  readEncodedLength(ordinal) { return Math.min(this.readFullLength(ordinal), OVERFLOW_SENTINEL); }
  readFullLength(ordinal) {
    const wire = this.#wire, documents = this.#documents;
    require(wire && Number.isInteger(ordinal) && ordinal >= 0 && ordinal < documents, 'ordinal or closed owner');
    // The header validates uint32 document count and 512 rows per page.
    // Range checking must precede conversion to an unsigned ordinal.
    const page = ordinal >>> PAGE_SHIFT;
    const row = ordinal & (PACKED_DOCUMENT_LENGTH_ROWS - 1);
    if (page !== this.#primaryPage) {
      this.#primaryStart = wire.readUInt32LE(32 + page * 4);
      this.#primaryPage = page;
    }
    const start = this.#primaryStart, primary = wire[start + row];
    if (primary !== 255) return primary;
    return this.#readException(wire, page, row, start);
  }
  // Keep varint scanning off the ordinary byte lookup path.
  #readException(wire, page, row, start) {
    const rows = Math.min(PACKED_DOCUMENT_LENGTH_ROWS, this.#documents - page * PACKED_DOCUMENT_LENGTH_ROWS);
    let at = start + rows, previous = 0;
    if (page === this.#hintPage && Math.abs(row - this.#hintRow) <= row) {
      at = this.#hintAt; previous = this.#hintRow;
    }
    // A checked page ends just past its last complete varint. When the
    // end is nearer, walk back over one varint per marker, including the
    // requested row. Stop before the primary bytes even if their top bit is set.
    if (rows - row < Math.abs(row - previous)) {
      at = wire.readUInt32LE(36 + page * 4);
      previous = rows;
    }
    while (previous > row) {
      previous--;
      if (wire[start + previous] !== 255) continue;
      at--;
      while (at > start + rows && (wire[at - 1] & 128)) at--;
    }
    for (; previous + 4 <= row; previous += 4) {
      // The high bit of each sum is set exactly for a low seven-bit
      // value of 127. No byte addition can carry into its neighbor.
      const word = wire.readUInt32LE(start + previous);
      const marks = ((word & 0x7f7f7f7f) + 0x01010101) & word & 0x80808080;
      if (!marks) continue;
      for (let i = 0; i < 4; i++) {
        if (wire[start + previous + i] !== 255) continue;
        while (wire[at++] & 128) {}
      }
    }
    for (; previous < row; previous++) {
      if (wire[start + previous] !== 255) continue;
      while (wire[at++] & 128) {}
    }
    this.#hintPage = page; this.#hintRow = row; this.#hintAt = at;
    let value = 255, factor = 1, byte;
    do { byte = wire[at++]; value += (byte & 127) * factor; factor *= 128; } while (byte & 128);
    return value;
  }
  snapshot() {
    const wire = this.#wire, cache = this.cache, closed = !wire;
    const planeBackingBytes = wire?.buffer.byteLength ?? 0;
    const bookkeepingBytes = wire ? BOOKKEEPING_BYTES : 0;
    return {
      state: closed ? 'closed' : 'resident-packed-ready', closed, documents: this.#documents,
      totalBudgetBytes: this.#budgetBytes, planeElementBytes: null,
      representation: PACKED_DOCUMENT_LENGTH_ENCODING, overflowSentinel: OVERFLOW_SENTINEL,
      planeBackingBytes, bookkeepingBytes, reservationBytes: planeBackingBytes + bookkeepingBytes,
      pageCacheBudgetBytes: cache.maxBytes, pageCacheRetainedBytes: cache.retained,
      totalRetainedBytes: planeBackingBytes + bookkeepingBytes + cache.retained,
    };
  }
  close() {
    this.cache.clear();
    this.#wire = this.#binding = undefined;
  }
}

// A disclosed accounting reserve, not a claim about exact V8 object size.
export const OWNER_BOOKKEEPING_BYTES = 256;
export const OVERFLOW_SENTINEL = 65535;
const PLANE_ELEMENT_BYTES = 2;
const PLANE_ENCODING = 'uint16-le-65535-overflow';
const PERSISTED_LENGTHS_FILE = 'document-lengths.u16';
// Yield after 32,768 document rows.
const PERSISTED_YIELD_BYTES = 64 * (PAGE_BYTES / DOCUMENT_BYTES) * PLANE_ELEMENT_BYTES;
// Packed rows use at least one byte; this bounds work to the same row count.
const PACKED_YIELD_BYTES = PERSISTED_YIELD_BYTES / PLANE_ELEMENT_BYTES;

/**
 * Private uint16 length owner; 65535 means read the original uint32 record.
 * Preparation loads the optional pinned plane, or visits each source page once.
 * The owner binds the same immutable source, layout and store objects.
 * Optional generation/hash fields describe provenance without reserializing them.
 * Readers share this explicit owner; there is no global registry. Close only
 * after their searches settle. Page-cache clear deliberately retains the plane.
 */
export async function prepareDenseDocumentLengths({
  manifest, compactManifest, store, budgetBytes, generationIdentity = {}, signal,
}) {
  const check = () => { if (signal?.aborted) throw signal.reason; };
  check();
  const documents = manifest.documents, requestedPlaneBytes = documents * PLANE_ELEMENT_BYTES;
  const packedResident = compactManifest.documentLengths ?? compactManifest.remappedDocuments?.lengths;
  if (packedResident?.encoding === PACKED_DOCUMENT_LENGTH_ENCODING &&
      Number.isSafeInteger(packedResident.file.bytes) && packedResident.file.bytes < requestedPlaneBytes &&
      packedResident.file.bytes + OWNER_BOOKKEEPING_BYTES <= budgetBytes) {
    return prepareResidentPackedDocumentLengths({ manifest, compactManifest, store, budgetBytes,
      generationIdentity, signal, persisted: packedResident });
  }
  const fits = Number.isSafeInteger(requestedPlaneBytes) &&
    requestedPlaneBytes + OWNER_BOOKKEEPING_BYTES <= budgetBytes;
  const reserved = fits ? requestedPlaneBytes + OWNER_BOOKKEEPING_BYTES : 0;
  const cache = new PageCache(budgetBytes - reserved);
  const identity = Object.freeze({
    generation: generationIdentity.generation,
    sourceManifestSha256: generationIdentity.sourceManifestSha256,
    compactManifestSha256: generationIdentity.compactManifestSha256,
    documents, planeEncoding: PLANE_ENCODING,
    planeElementBytes: PLANE_ELEMENT_BYTES, overflowSentinel: OVERFLOW_SENTINEL,
    metadataPayloadBytes: compactManifest.payload.bytes,
    metadataPayloadSha256: compactManifest.payload.sha256,
    metadataDirectoryBytes: compactManifest.directory.bytes,
    metadataDirectorySha256: compactManifest.directory.sha256,
  });
  const stats = { readCalls: 0, bytes: 0, metadataPages: 0, cacheHits: 0 };
  const begin = performance.now(), cpu = process.cpuUsage();
  let plane, preparedRows = 0, logicalDocumentPages = 0;
  let maximumBorrowedPageBackingBytes = 0, planeSha256 = null;
  let planeSource, storedPlaneSha256, maximumBorrowedLengthRangeBackingBytes = 0;
  let overflowRows = 0, maximumLength = 0, sourceLengthSum = 0;
  try {
    if (fits) {
      const persisted = compactManifest.documentLengths ?? compactManifest.remappedDocuments?.lengths;
      const packed = persisted?.encoding === PACKED_DOCUMENT_LENGTH_ENCODING;
      if (!persisted) throw new Error('Missing document lengths');
      if (persisted.encoding !== PLANE_ENCODING && !packed)
        throw new Error('Unsupported persisted document-length encoding');
      const file = packed ? PACKED_DOCUMENT_LENGTH_FILE : PERSISTED_LENGTHS_FILE;
      if ((!packed && persisted.file.bytes !== requestedPlaneBytes) ||
          store.sizes[file] !== persisted.file.bytes)
        throw new Error('Persisted document-length extent does not match the generation');
      planeSource = 'persisted';
      plane = Buffer.allocUnsafeSlow(requestedPlaneBytes);
      const planeHash = createHash('sha256');
      if (packed) {
        const decoder = new PackedDocumentLengthDecoder(plane, documents);
        const storedHash = createHash('sha256');
        for (let offset = 0; offset < persisted.file.bytes; offset += PAGE_BYTES) {
          if (offset > 0 && offset % PACKED_YIELD_BYTES === 0)
            await new Promise(resolve => setImmediate(resolve));
          check();
          const length = Math.min(PAGE_BYTES, persisted.file.bytes - offset);
          const bytes = readBuffer(await store.read(PACKED_DOCUMENT_LENGTH_FILE, offset, length));
          check();
          if (bytes.byteLength !== length) throw new Error('Packed document-length read returned an inexact range');
          stats.readCalls++; stats.bytes += bytes.byteLength;
          maximumBorrowedLengthRangeBackingBytes = Math.max(maximumBorrowedLengthRangeBackingBytes, bytes.buffer.byteLength);
          storedHash.update(bytes); decoder.push(bytes);
        }
        const decoded = decoder.finish();
        preparedRows = decoded.documents; overflowRows = decoded.overflowRows;
        maximumLength = decoded.maximumLength; sourceLengthSum = decoded.sourceLengthSum;
        storedPlaneSha256 = storedHash.digest('hex');
        if (storedPlaneSha256 !== persisted.file.sha256)
          throw new Error('Persisted document-length SHA-256 mismatch');
        planeHash.update(plane);
      } else {
        for (let offset = 0; offset < requestedPlaneBytes; offset += PAGE_BYTES) {
          // Immediate-resolving stores must still let external cancellation run
          // after the same row count as the metadata reconstruction path.
          if (offset > 0 && offset % PERSISTED_YIELD_BYTES === 0)
            await new Promise(resolve => setImmediate(resolve));
          check();
          const length = Math.min(PAGE_BYTES, requestedPlaneBytes - offset);
          const bytes = await store.read(PERSISTED_LENGTHS_FILE, offset, length);
          check();
          if (bytes.byteLength !== length)
            throw new Error('Persisted document-length read returned an inexact range');
          stats.readCalls++; stats.bytes += bytes.byteLength;
          maximumBorrowedLengthRangeBackingBytes = Math.max(
            maximumBorrowedLengthRangeBackingBytes, bytes.buffer.byteLength);
          // Own precisely 2*N bytes even when the immutable caller view borrows
          // a wider backing. No borrowed range becomes part of the owner.
          plane.set(bytes, offset);
          const end = offset + length;
          planeHash.update(plane.subarray(offset, end));
          for (let at = offset; at < end; at += PLANE_ELEMENT_BYTES) {
            const length = plane.readUInt16LE(at);
            if (length === OVERFLOW_SENTINEL) {
              overflowRows++;
              // The original uint32 values are unavailable without metadata I/O.
              maximumLength = null; sourceLengthSum = null;
            } else {
              if (maximumLength !== null) maximumLength = Math.max(maximumLength, length);
              if (sourceLengthSum !== null) {
                const sum = sourceLengthSum + length;
                sourceLengthSum = Number.isSafeInteger(sum) ? sum : null;
              }
            }
          }
          preparedRows += length / PLANE_ELEMENT_BYTES;
        }
      }
      planeSha256 = planeHash.digest('hex');
      if (!packed && planeSha256 !== persisted.file.sha256)
        throw new Error('Persisted document-length SHA-256 mismatch');
    }
  } catch (error) {
    // The awaited storage read has settled; no owner escapes a failed opening.
    plane = undefined;
    try { cache.clear(); } catch {}
    throw error;
  }
  const preparation = Object.freeze({
    mode: fits ? 'dense' : 'paged', generationIdentity: identity,
    elapsedMs: performance.now() - begin, cpu: process.cpuUsage(cpu),
    preparedRows, logicalDocumentPages, planeSha256,
    ...(storedPlaneSha256 === undefined ? {} : { storedPlaneSha256 }),
    planeElementBytes: PLANE_ELEMENT_BYTES, overflowSentinel: OVERFLOW_SENTINEL,
    overflowRows, maximumLength,
    sourceLengthSum: fits ? sourceLengthSum : null,
    sourceLengthSumExact: fits && sourceLengthSum !== null,
    lengthSumMatchesManifest: planeSource === 'persisted' && sourceLengthSum === null ? null :
      fits && sourceLengthSum !== null && sourceLengthSum === manifest.totalTokens,
    planeAllocations: fits ? 1 : 0, planeBackingBytes: plane?.buffer.byteLength ?? 0,
    maximumBorrowedPageBackingBytes,
    ...(planeSource === 'persisted' ? { planeSource, maximumBorrowedLengthRangeBackingBytes } : {}),
    stats: Object.freeze(stats),
    transport: null,
  });
  let closed = false;
  return {
    cache, preparation, identity,
    get enabled() { return plane !== undefined; },
    get retained() { return (plane ? plane.buffer.byteLength + OWNER_BOOKKEEPING_BYTES : 0) + cache.retained; },
    assertGeneration(source, compact, bytes) {
      if (closed || source !== manifest || compact !== compactManifest || bytes !== store)
        throw new Error('Dense length owner belongs to another generation or is closed');
    },
    readEncodedLength(ordinal) { return plane.readUInt16LE(ordinal * PLANE_ELEMENT_BYTES); },
    snapshot() {
      const planeBackingBytes = plane?.buffer.byteLength ?? 0;
      const bookkeepingBytes = plane ? OWNER_BOOKKEEPING_BYTES : 0;
      return {
        state: closed ? 'closed' : fits ? 'dense-ready' : 'paged-ready', closed,
        documents, totalBudgetBytes: budgetBytes, planeElementBytes: PLANE_ELEMENT_BYTES,
        overflowSentinel: OVERFLOW_SENTINEL, planeBackingBytes, bookkeepingBytes,
        reservationBytes: planeBackingBytes + bookkeepingBytes,
        pageCacheBudgetBytes: cache.maxBytes, pageCacheRetainedBytes: cache.retained,
        totalRetainedBytes: planeBackingBytes + bookkeepingBytes + cache.retained,
      };
    },
    close() {
      cache.clear(); plane = undefined; closed = true;
    },
  };
}
