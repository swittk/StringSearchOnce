import { readBuffer } from './byte-view.mjs';
import { createHash } from 'node:crypto';
import { prepareResidentPackedDocumentLengths } from './resident-packed-document-lengths.mjs';
import { performance } from 'node:perf_hooks';
import { CompactBytes } from './compact-storage.mjs';
import { PackedDocumentLengthDecoder, PACKED_DOCUMENT_LENGTH_ENCODING, PACKED_DOCUMENT_LENGTH_FILE } from './packed-document-lengths-codec.mjs';
import { PageCache, PAGE_BYTES, DOCUMENT_BYTES } from './query-pages.mjs';

// A disclosed accounting reserve, not a claim about exact V8 object size.
export const OWNER_BOOKKEEPING_BYTES = 256;
export const OVERFLOW_SENTINEL = 65535;
const PLANE_ELEMENT_BYTES = 2;
const PLANE_ENCODING = 'uint16-le-65535-overflow';
const PERSISTED_LENGTHS_FILE = 'document-lengths.u16';
// Match the reconstruction path's 64 pages, or 32,768 document rows.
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
  manifest, compactManifest, store, budgetBytes, generationIdentity = {}, signal, Bytes = CompactBytes,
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
  let plane, temporary, preparedRows = 0, logicalDocumentPages = 0;
  let maximumBorrowedPageBackingBytes = 0, planeSha256 = null;
  let planeSource, storedPlaneSha256, maximumBorrowedLengthRangeBackingBytes = 0;
  let overflowRows = 0, maximumLength = 0, sourceLengthSum = 0;
  try {
    if (fits) {
      const persisted = compactManifest.documentLengths ?? compactManifest.remappedDocuments?.lengths;
      const packed = persisted?.encoding === PACKED_DOCUMENT_LENGTH_ENCODING;
      if (persisted !== undefined) {
        if (persisted.encoding !== PLANE_ENCODING && !packed)
          throw new Error('Unsupported persisted document-length encoding');
        const file = packed ? PACKED_DOCUMENT_LENGTH_FILE : PERSISTED_LENGTHS_FILE;
        if ((!packed && persisted.file.bytes !== requestedPlaneBytes) ||
            store.sizes[file] !== persisted.file.bytes)
          throw new Error('Persisted document-length extent does not match the generation');
        planeSource = 'persisted';
      }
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
      } else if (persisted !== undefined) {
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
      } else {
        temporary = new Bytes(store, compactManifest, cache);
        const pageCount = Math.ceil(documents * DOCUMENT_BYTES / PAGE_BYTES);
        for (let number = 0; number < pageCount; number++) {
          // An in-memory store may settle every read in the microtask queue.
          // Let external cancellation run before the next bounded page batch.
          if (number > 0 && number % 64 === 0)
            await new Promise(resolve => setImmediate(resolve));
          check();
          const page = await temporary.documentPage(number, stats);
          check();
          const rows = Math.min(PAGE_BYTES / DOCUMENT_BYTES, documents - preparedRows);
          temporary.assertDocumentRows(page, rows);
          maximumBorrowedPageBackingBytes = Math.max(maximumBorrowedPageBackingBytes, temporary.documentPageBackingBytes(page));
          const writtenFrom = preparedRows * PLANE_ELEMENT_BYTES;
          for (let row = 0; row < rows; row++) {
            const length = temporary.documentLength(page, row * DOCUMENT_BYTES);
            plane.writeUInt16LE(Math.min(length, OVERFLOW_SENTINEL), (preparedRows + row) * PLANE_ELEMENT_BYTES);
            if (length >= OVERFLOW_SENTINEL) overflowRows++;
            maximumLength = Math.max(maximumLength, length);
            if (sourceLengthSum !== null) {
              const sum = sourceLengthSum + length;
              sourceLengthSum = Number.isSafeInteger(sum) ? sum : null;
            }
          }
          preparedRows += rows; logicalDocumentPages++;
          // Hash the newly written slice in this source-page pass. No sizing or
          // source reread, alternate plane, or retained exception collection.
          planeHash.update(plane.subarray(writtenFrom, preparedRows * PLANE_ELEMENT_BYTES));
        }
      }
      planeSha256 = planeHash.digest('hex');
      if (persisted !== undefined && !packed && planeSha256 !== persisted.file.sha256)
        throw new Error('Persisted document-length SHA-256 mismatch');
    }
    // Do not retain preparation pages or warm the later query cache.
    temporary?.clear();
  } catch (error) {
    // The awaited storage read has settled; no owner escapes a failed opening.
    plane = undefined;
    try { temporary?.clear(); } catch {}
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
    transport: temporary ? Object.freeze({ ...temporary.transport,
      ...(temporary.metadataInflater ? { synchronousMetadata: temporary.metadataInflater.snapshot() } : {}),
    }) : null,
  });
  temporary = undefined;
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
