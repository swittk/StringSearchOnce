import { identityGraph } from './identity-graph.mjs';
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import {
  REMAPPED_DOCUMENT_FILES, REMAPPED_GROUP_ROWS, REMAPPED_HEADER_BYTES, ordinalBits, remappedFileHeader,
  packOrdinals, unpackOrdinal, putUnsigned, identityPageHeader, readIdentityPageHeader,
  visitIdentityPage,
} from './compact-original-identities.mjs';

const assert = (ok, message) => { if (!ok) throw new Error('Remapped document builder: ' + message); };
const hash = () => createHash('sha256');
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

/** Copy the IDs in byte order, with the new place of each. Neighbors then share
 * long prefixes, whatever order the rows came in. Rows which are already in
 * order, or exceed the budget, keep their places. */
async function sortIdentities({ identities, offsets }, budget, check) {
  const rows = offsets.length - 1, bytes = 8 * rows + 8 * (rows + 1) + identities.length;
  const compare = (a, b) => identities.compare(identities, offsets[b], offsets[b + 1], offsets[a], offsets[a + 1]);
  let row = 1;
  while (row < rows && compare(row - 1, row) <= 0) if (!(row++ % 65536)) { await nextTurn(); check(); }
  if (row >= rows || bytes > budget.limit - budget.live) return;
  budget.claim('sorted-identities', bytes);
  let order = new Uint32Array(rows), merged = new Uint32Array(rows);
  for (let i = 0; i < rows; i++) order[i] = i;
  // Merge rows in place of one long native sort, to let other work run.
  for (let width = 1, work = 0; width < rows; width *= 2) {
    for (let from = 0; from < rows; from += 2 * width) {
      const middle = Math.min(rows, from + width), end = Math.min(rows, middle + width);
      for (let left = from, right = middle, at = from; at < end; at++) {
        merged[at] = right === end || left < middle && compare(order[left], order[right]) <= 0
          ? order[left++] : order[right++];
        if (!(++work % 16384)) { await nextTurn(); check(); }
      }
    }
    [order, merged] = [merged, order];
  }
  const sorted = Buffer.allocUnsafeSlow(identities.length), starts = new Float64Array(rows + 1), places = merged;
  for (let i = 0, at = 0; i < rows; i++) {
    places[order[i]] = i;
    starts[i + 1] = at += identities.copy(sorted, at, offsets[order[i]], offsets[order[i] + 1]);
    if (!((i + 1) % 65536)) { await nextTurn(); check(); }
  }
  return { identities: sorted, offsets: starts, places };
}

/** IDs remain compact independently of the posting permutation.
 * Without an inverse permutation, several ordinals can share an identity. The
 * mirror then reads its identities in byte order, and the permutation reads the
 * identity row of each ordinal, both in chunks of complete groups.
 * files.write consumes a borrowed immutable range synchronously, as the native
 * reordering sink does. The caller owns the existing mirror and permutation.
 * `sortIds` stores the identities in byte order even if a graph fits another. */
export async function writeRemappedDocuments({ mirror, permutation, files, budget, check, sortIds = false }) {
  const { newToOld, oldToNew, documents = newToOld.length } = permutation;
  const whole = ({ identities, offsets }) => ({ chunks: () => [{ first: 0, identities, offsets }], rows: offsets.length - 1, bytes: identities.length });
  let ids = oldToNew ? whole(mirror) : mirror;
  const { rows, bytes: identityBytes } = ids, bits = ordinalBits(rows);
  assert(documents <= 0xffffffff && (!oldToNew || oldToNew.length === documents &&
    mirror.lengths.length === documents && rows === documents &&
    mirror.offsets[0] === 0 && mirror.offsets[rows] === identityBytes),
    'source dimensions differ');
  let graph = sortIds ? undefined : await identityGraph(ids, budget, check);
  const sorted = graph || !oldToNew ? undefined : await sortIdentities(mirror, budget, check);
  if (sorted) ids = whole(sorted);
  if (sorted || sortIds) graph = await identityGraph(ids, budget, check);
  const version = graph ? 2 : 1;
  for (let kind = 0; kind < REMAPPED_DOCUMENT_FILES.length; kind++)
    files.write(REMAPPED_DOCUMENT_FILES[kind], remappedFileHeader(kind, documents, identityBytes, version, rows));
  if (graph) { files.write(REMAPPED_DOCUMENT_FILES[0], graph); graph = undefined; }
  const documentHash = hash(), identityHash = hash(), storedIdentityHash = hash(), permutationHash = hash();
  const records = Buffer.allocUnsafeSlow(REMAPPED_GROUP_ROWS * 16);
  const inventory = { documents, groups: Math.ceil(rows / REMAPPED_GROUP_ROWS),
    verifiedDocuments: 0, verifiedIdentityBytes: 0, maximumIdentityBytes: 0,
    maximumRawPageBytes: 0, maximumStoredPageBytes: 0, compressedPages: 0,
    mapBits: bits, mapPayloadBytes: 0 };
  let reorderedIdentityAt = 0, pageScratch = Buffer.alloc(0);
  for await (const chunk of ids.chunks()) for (let at = 0, size = chunk.offsets.length - 1; at < size; at += REMAPPED_GROUP_ROWS) {
    check(); const count = Math.min(REMAPPED_GROUP_ROWS, size - at);
    if (version === 1) writePage(chunk, at, count);
    else storedIdentityHash.update(chunk.identities.subarray(chunk.offsets[at], chunk.offsets[at + count]));
    if ((at & 16383) === 0) { await nextTurn(); check(); }
  }
  let mapped = 0;
  if (!oldToNew) for await (const places of permutation.chunks()) {
    for (let at = 0; at < places.length; at += REMAPPED_GROUP_ROWS) writePlaces(places.subarray(at, at + REMAPPED_GROUP_ROWS));
    await nextTurn(); check();
  } else for (let first = 0; first < documents; first += REMAPPED_GROUP_ROWS) {
    check(); const count = Math.min(REMAPPED_GROUP_ROWS, documents - first), group = new Uint32Array(count);
    for (let row = 0; row < count; row++) {
      const ordinal = first + row, old = newToOld[ordinal], into = row * 16;
      assert(old < documents && oldToNew[old] === ordinal, 'permutation or inverse differs');
      group[row] = sorted ? sorted.places[old] : old;
      const from = mirror.offsets[old], end = mirror.offsets[old + 1], id = mirror.identities.subarray(from, end);
      inventory.maximumIdentityBytes = Math.max(inventory.maximumIdentityBytes, id.length);
      records.writeUInt32LE(mirror.lengths[old], into); records.writeUInt32LE(id.length, into + 4);
      records.writeDoubleLE(reorderedIdentityAt, into + 8); reorderedIdentityAt += id.length;
      identityHash.update(id); inventory.verifiedDocuments++; inventory.verifiedIdentityBytes += id.length;
    }
    documentHash.update(records.subarray(0, count * 16));
    writePlaces(group);
    if ((first & 16383) === 0) { await nextTurn(); check(); }
  }
  assert(mapped === documents && (!oldToNew || reorderedIdentityAt === identityBytes && inventory.verifiedDocuments === documents) &&
    inventory.mapPayloadBytes === Math.ceil(documents * bits / 8), 'complete projection differs');
  if (sorted) budget.release('sorted-identities');
  const remappedDocuments = { version, documents, ...(rows === documents ? {} : { rows }), identityBytes, groupRows: REMAPPED_GROUP_ROWS,
    restartRows: 16, ordinalBits: bits, headerBytes: REMAPPED_HEADER_BYTES,
    directory: files.pin(REMAPPED_DOCUMENT_FILES[0]), payload: files.pin(REMAPPED_DOCUMENT_FILES[1]),
    permutation: files.pin(REMAPPED_DOCUMENT_FILES[2]) };
  return { remappedDocuments, inventory, projection: { rows: documents, identityBytes,
    documentSha256: documentHash.digest('hex'), identitySha256: identityHash.digest('hex'),
    storedIdentitySha256: storedIdentityHash.digest('hex'),
    packedPermutationSha256: permutationHash.digest('hex'), exactExternalIdentityBytes: true } };

  function writePlaces(group) {
    const packed = packOrdinals(group, bits);
    for (let row = 0; row < group.length; row++)
      assert(unpackOrdinal(packed, row, bits) === group[row], 'packed ordinal differs');
    permutationHash.update(packed);
    files.write(REMAPPED_DOCUMENT_FILES[2], packed);
    inventory.mapPayloadBytes += packed.length; mapped += group.length;
  }
  function writePage(chunk, start, count) {
    const { identities, offsets } = chunk, first = chunk.first + start;
    const pageIdentityBytes = offsets[start + count] - offsets[start];
    assert(Number.isSafeInteger(pageIdentityBytes) && pageIdentityBytes >= count * 2 &&
      pageIdentityBytes <= 0xffffffff, 'identity source page extent differs');
    const reservation = 7 * (pageIdentityBytes + count * 10) + 64 * 1024;
    budget.claim('identity-page-codec', reservation);
    try {
      if (pageScratch.length < pageIdentityBytes + count * 10)
        pageScratch = Buffer.allocUnsafeSlow(2 * (pageIdentityBytes + count * 10));
      const raw = pageScratch;
      let at = 0, maximumIdentityBytes = 0;
      for (let row = 0; row < count; row++) {
        const from = offsets[start + row], end = offsets[start + row + 1];
        assert(Number.isSafeInteger(from) && Number.isSafeInteger(end) && from >= 0 &&
          end >= from + 2 && end <= identities.length, 'identity source row extent differs');
        const bytes = identities.subarray(from, end);
        let prefix = 0;
        if (row % 16) {
          const previous = offsets[start + row - 1], previousLength = from - previous;
          while (prefix < bytes.length && prefix < previousLength &&
            bytes[prefix] === identities[previous + prefix]) prefix++;
        }
        at = putUnsigned(raw, at, prefix); at = putUnsigned(raw, at, bytes.length - prefix);
        bytes.copy(raw, at, prefix); at += bytes.length - prefix;
        maximumIdentityBytes = Math.max(maximumIdentityBytes, bytes.length);
        storedIdentityHash.update(bytes);
      }
      const body = raw.subarray(0, at), zipped = deflateRawSync(body, { level: 6, chunkSize: at + 64 });
      const codec = Number(zipped.length < body.length), storedBody = codec ? zipped : body;
      const header = identityPageHeader({ firstOrdinal: first, count, rawBytes: body.length,
        identityBytes: pageIdentityBytes, maximumIdentityBytes, codec });
      const stored = Buffer.allocUnsafeSlow(header.length + storedBody.length);
      header.copy(stored); storedBody.copy(stored, header.length);
      const slot = Buffer.alloc(16);
      slot.writeBigUInt64LE(BigInt(files.size(REMAPPED_DOCUMENT_FILES[1])), 0);
      slot.writeUInt32LE(stored.length, 8); slot.writeUInt32LE(body.length, 12);
      const parsed = readIdentityPageHeader(stored, first, count, body.length);
      const decoded = codec ? inflateRawSync(stored.subarray(header.length), { chunkSize: at + 64 }) : stored.subarray(header.length);
      let row = start;
      visitIdentityPage(decoded, parsed, (identity, length) => {
        const from = offsets[row], end = offsets[++row];
        assert(length === end - from && !identities.compare(identity, 0, length, from, end), 'decoded identity differs');
      });
      files.write(REMAPPED_DOCUMENT_FILES[0], slot); files.write(REMAPPED_DOCUMENT_FILES[1], stored);
      inventory.compressedPages += codec;
      inventory.maximumIdentityBytes = Math.max(inventory.maximumIdentityBytes, maximumIdentityBytes);
      inventory.maximumRawPageBytes = Math.max(inventory.maximumRawPageBytes, body.length);
      inventory.maximumStoredPageBytes = Math.max(inventory.maximumStoredPageBytes, stored.length);
    } finally { budget.release('identity-page-codec'); }
  }
}
