import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { PageCache, PAGE_BYTES } from './paged-storage.mjs';
import {
  PACKED_DOCUMENT_LENGTH_ENCODING, PACKED_DOCUMENT_LENGTH_FILE, PACKED_DOCUMENT_LENGTH_ROWS,
  readPackedDocumentLengthHeader, decodePackedDocumentLengthPage
} from './packed-document-lengths-codec.mjs';

const BOOKKEEPING_BYTES = 256, OVERFLOW_SENTINEL = 65535;
const require = (condition, message) => {
  if (!condition) throw new Error('Resident packed document lengths: ' + message);
};

/** Retain exactly the validated immutable wire representation when it is smaller
 * than a uint16 plane. A single page scratch validates every canonical varint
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
  const cache = new PageCache(budgetBytes - retainedBytes - BOOKKEEPING_BYTES);
  const begin = performance.now(), cpu = process.cpuUsage();
  const stats = { readCalls: 0, bytes: 0, metadataPages: 0, cacheHits: 0 };
  let wire = Buffer.allocUnsafeSlow(retainedBytes), preparedRows = 0, maximumBorrowedLengthRangeBackingBytes = 0;
  let overflowRows = 0, maximumLength = 0, sourceLengthSum = 0, exceptionRows = 0;
  let storedPlaneSha256, planeSha256, shape;
  try {
    const storedHash = createHash('sha256');
    for (let offset = 0; offset < retainedBytes; offset += PAGE_BYTES) {
      if (offset > 0 && offset % 32768 === 0)
        await new Promise(resolve => setImmediate(resolve));
      check();
      const length = Math.min(PAGE_BYTES, retainedBytes - offset);
      const bytes = await store.read(file, offset, length);
      check();
      require(bytes.byteLength === length, 'inexact read');
      wire.set(bytes, offset); storedHash.update(bytes);
      stats.readCalls++; stats.bytes += bytes.byteLength;
      maximumBorrowedLengthRangeBackingBytes = Math.max(
        maximumBorrowedLengthRangeBackingBytes, bytes.buffer.byteLength);
    }
    storedPlaneSha256 = storedHash.digest('hex');
    require(storedPlaneSha256 === pin.sha256, 'SHA-256 mismatch');
    shape = readPackedDocumentLengthHeader(wire.subarray(0, 32), documents, retainedBytes);
    require(wire.readUInt32LE(32) === shape.payloadOffset &&
      wire.readUInt32LE(32 + 4 * shape.pages) === retainedBytes, 'directory endpoints');
    const scratch = Buffer.allocUnsafeSlow(Math.min(documents, PACKED_DOCUMENT_LENGTH_ROWS) * 2);
    const planeHash = createHash('sha256');
    for (let page = 0; page < shape.pages; page++) {
      if (page > 0 && page % 64 === 0)
        await new Promise(resolve => setImmediate(resolve));
      check();
      const first = page * PACKED_DOCUMENT_LENGTH_ROWS;
      const rows = Math.min(PACKED_DOCUMENT_LENGTH_ROWS, documents - first);
      const start = wire.readUInt32LE(32 + 4 * page), end = wire.readUInt32LE(36 + 4 * page);
      require(start >= shape.payloadOffset && end <= retainedBytes &&
        end - start >= rows && end - start <= rows * 6, 'page directory extent');
      const decoded = decodePackedDocumentLengthPage(wire.subarray(start, end), rows, scratch,
        { elementBytes: 2, firstOrdinal: first });
      exceptionRows += decoded.exceptionRows; overflowRows += decoded.overflowRows;
      maximumLength = Math.max(maximumLength, decoded.maximumLength);
      if (sourceLengthSum !== null) {
        const sum = sourceLengthSum + decoded.sourceLengthSum;
        sourceLengthSum = Number.isSafeInteger(sum) ? sum : null;
      }
      planeHash.update(scratch.subarray(0, rows * 2)); preparedRows += rows;
    }
    planeSha256 = planeHash.digest('hex');
    check();
  } catch (reason) {
    wire = undefined; cache.clear(); throw reason;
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
    validationScratchBytes: Math.min(documents, PACKED_DOCUMENT_LENGTH_ROWS) * 2,
    stats: Object.freeze(stats), transport: null,
  });
  let closed = false;
  function readFullLength(ordinal) {
    require(!closed && Number.isInteger(ordinal) && ordinal >= 0 && ordinal < documents, 'ordinal or closed owner');
    const page = Math.floor(ordinal / PACKED_DOCUMENT_LENGTH_ROWS);
    const row = ordinal % PACKED_DOCUMENT_LENGTH_ROWS;
    const start = wire.readUInt32LE(32 + page * 4);
    const primary = wire[start + row];
    if (primary !== 255) return primary;
    const rows = Math.min(PACKED_DOCUMENT_LENGTH_ROWS, documents - page * PACKED_DOCUMENT_LENGTH_ROWS);
    let at = start + rows;
    for (let previous = 0; previous < row; previous++) {
      if (wire[start + previous] !== 255) continue;
      while (wire[at++] & 128) {}
    }
    let value = 255, factor = 1, byte;
    do { byte = wire[at++]; value += (byte & 127) * factor; factor *= 128; } while (byte & 128);
    return value;
  }
  return {
    cache, identity, preparation,
    get enabled() { return wire !== undefined; },
    get retained() { return (wire ? wire.buffer.byteLength + BOOKKEEPING_BYTES : 0) + cache.retained; },
    assertGeneration(source, compact, bytes) {
      if (closed || source !== manifest || compact !== compactManifest || bytes !== store)
        throw new Error('Dense length owner belongs to another generation or is closed');
    },
    readEncodedLength(ordinal) { return Math.min(readFullLength(ordinal), OVERFLOW_SENTINEL); },
    readFullLength,
    snapshot() {
      const planeBackingBytes = wire?.buffer.byteLength ?? 0;
      const bookkeepingBytes = wire ? BOOKKEEPING_BYTES : 0;
      return {
        state: closed ? 'closed' : 'resident-packed-ready', closed, documents,
        totalBudgetBytes: budgetBytes, planeElementBytes: null,
        representation: PACKED_DOCUMENT_LENGTH_ENCODING, overflowSentinel: OVERFLOW_SENTINEL,
        planeBackingBytes, bookkeepingBytes, reservationBytes: planeBackingBytes + bookkeepingBytes,
        pageCacheBudgetBytes: cache.maxBytes, pageCacheRetainedBytes: cache.retained,
        totalRetainedBytes: planeBackingBytes + bookkeepingBytes + cache.retained,
      };
    },
    close() { cache.clear(); wire = undefined; closed = true; }
  };
}
