import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { REMAPPED_DOCUMENT_FILES, REMAPPED_GROUP_ROWS, REMAPPED_HEADER_BYTES,
  ordinalBits, remappedFileHeader, packOrdinals, unpackOrdinal, putUnsigned,
  identityPageHeader, readIdentityPageHeader, materializeIdentityPage, identityFromFrame } from './compact-original-identities.mjs';

const assert = (ok, message) => { if (!ok) throw new Error('Remapped document builder: ' + message); };
const hash = () => createHash('sha256');
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

/** Original-order IDs remain compact independently of the posting permutation.
 * files.write consumes a borrowed immutable range synchronously, as the native
 * reordering sink does. The caller owns the existing mirror and permutation. */
export async function writeRemappedDocuments({ mirror, permutation, files, budget, check }) {
  const { newToOld, oldToNew } = permutation, documents = newToOld.length;
  assert(documents <= 0xffffffff && oldToNew.length === documents &&
    mirror.lengths.length === documents && mirror.offsets.length === documents + 1 &&
    mirror.offsets[0] === 0 && mirror.offsets[documents] === mirror.identities.length,
    'source dimensions differ');
  const identityBytes = mirror.identities.length, bits = ordinalBits(documents);
  for (let kind = 0; kind < REMAPPED_DOCUMENT_FILES.length; kind++)
    files.write(REMAPPED_DOCUMENT_FILES[kind], remappedFileHeader(kind, documents, identityBytes));
  const documentHash = hash(), identityHash = hash(), originalIdentityHash = hash(), permutationHash = hash();
  const records = Buffer.allocUnsafeSlow(REMAPPED_GROUP_ROWS * 16);
  const inventory = { documents, groups: Math.ceil(documents / REMAPPED_GROUP_ROWS),
    verifiedDocuments: 0, verifiedIdentityBytes: 0, maximumIdentityBytes: 0,
    maximumRawPageBytes: 0, maximumStoredPageBytes: 0, compressedPages: 0,
    mapBits: bits, mapPayloadBytes: 0 };
  let reorderedIdentityAt = 0;
  for (let first = 0; first < documents; first += REMAPPED_GROUP_ROWS) {
    check(); const count = Math.min(REMAPPED_GROUP_ROWS, documents - first);
    const pageIdentityBytes = mirror.offsets[first + count] - mirror.offsets[first];
    assert(Number.isSafeInteger(pageIdentityBytes) && pageIdentityBytes >= count * 2 &&
      pageIdentityBytes <= 0xffffffff, 'identity source page extent differs');
    const reservation = 6 * (pageIdentityBytes + count * 10) + 64 * 1024;
    budget.claim('identity-page-codec', reservation);
    try {
    const raw = Buffer.allocUnsafeSlow(pageIdentityBytes + count * 10);
    let at = 0, maximumIdentityBytes = 0;
    for (let row = 0; row < count; row++) {
      const ordinal = first + row, from = mirror.offsets[ordinal], end = mirror.offsets[ordinal + 1];
      assert(Number.isSafeInteger(from) && Number.isSafeInteger(end) && from >= 0 &&
        end >= from + 2 && end <= mirror.identities.length, 'identity source row extent differs');
      const bytes = mirror.identities.subarray(from, end);
      let prefix = 0;
      if (row % 16) {
        const previous = mirror.offsets[ordinal - 1], previousLength = from - previous;
        while (prefix < bytes.length && prefix < previousLength &&
          bytes[prefix] === mirror.identities[previous + prefix]) prefix++;
      }
      at = putUnsigned(raw, at, prefix); at = putUnsigned(raw, at, bytes.length - prefix);
      bytes.copy(raw, at, prefix); at += bytes.length - prefix;
      maximumIdentityBytes = Math.max(maximumIdentityBytes, bytes.length);
      originalIdentityHash.update(bytes);
    }
    const body = raw.subarray(0, at), zipped = deflateRawSync(body, { level: 6 });
    const codec = Number(zipped.length < body.length), storedBody = codec ? zipped : body;
    const header = identityPageHeader({ firstOrdinal: first, count, rawBytes: body.length,
      identityBytes: pageIdentityBytes, maximumIdentityBytes, codec });
    const stored = Buffer.allocUnsafeSlow(header.length + storedBody.length);
    header.copy(stored); storedBody.copy(stored, header.length);
    const slot = Buffer.alloc(16);
    slot.writeBigUInt64LE(BigInt(files.size(REMAPPED_DOCUMENT_FILES[1])), 0);
    slot.writeUInt32LE(stored.length, 8); slot.writeUInt32LE(body.length, 12);
    const parsed = readIdentityPageHeader(stored, first, count, body.length);
    const decoded = codec ? inflateRawSync(stored.subarray(header.length)) : stored.subarray(header.length);
    const frame = materializeIdentityPage(decoded, parsed);
    for (let row = 0; row < count; row++)
      assert(identityFromFrame(frame, row).equals(mirror.identities.subarray(mirror.offsets[first + row],
        mirror.offsets[first + row + 1])), 'decoded original identity differs');
    files.write(REMAPPED_DOCUMENT_FILES[0], slot); files.write(REMAPPED_DOCUMENT_FILES[1], stored);
    const packed = packOrdinals(newToOld.subarray(first, first + count), bits);
    for (let row = 0; row < count; row++) {
      const ordinal = first + row, old = newToOld[ordinal], into = row * 16;
      assert(old < documents && oldToNew[old] === ordinal && unpackOrdinal(packed, row, bits) === old,
        'permutation or inverse differs');
      const from = mirror.offsets[old], end = mirror.offsets[old + 1], id = mirror.identities.subarray(from, end);
      records.writeUInt32LE(mirror.lengths[old], into); records.writeUInt32LE(id.length, into + 4);
      records.writeDoubleLE(reorderedIdentityAt, into + 8); reorderedIdentityAt += id.length;
      identityHash.update(id); inventory.verifiedDocuments++; inventory.verifiedIdentityBytes += id.length;
    }
    documentHash.update(records.subarray(0, count * 16)); permutationHash.update(packed);
    files.write(REMAPPED_DOCUMENT_FILES[2], packed);
    inventory.mapPayloadBytes += packed.length; inventory.compressedPages += codec;
    inventory.maximumIdentityBytes = Math.max(inventory.maximumIdentityBytes, maximumIdentityBytes);
    inventory.maximumRawPageBytes = Math.max(inventory.maximumRawPageBytes, body.length);
    inventory.maximumStoredPageBytes = Math.max(inventory.maximumStoredPageBytes, stored.length);
    } finally { budget.release('identity-page-codec'); }
    if ((first & 16383) === 0) { await nextTurn(); check(); }
  }
  assert(reorderedIdentityAt === identityBytes && inventory.verifiedDocuments === documents &&
    inventory.mapPayloadBytes === Math.ceil(documents * bits / 8), 'complete projection differs');
  const remappedDocuments = { version: 1, documents, identityBytes, groupRows: REMAPPED_GROUP_ROWS,
    restartRows: 16, ordinalBits: bits, headerBytes: REMAPPED_HEADER_BYTES,
    directory: files.pin(REMAPPED_DOCUMENT_FILES[0]), payload: files.pin(REMAPPED_DOCUMENT_FILES[1]),
    permutation: files.pin(REMAPPED_DOCUMENT_FILES[2]) };
  return { remappedDocuments, inventory, projection: { rows: documents, identityBytes,
    documentSha256: documentHash.digest('hex'), identitySha256: identityHash.digest('hex'),
    originalIdentitySha256: originalIdentityHash.digest('hex'),
    packedPermutationSha256: permutationHash.digest('hex'), exactExternalIdentityBytes: true } };
}
