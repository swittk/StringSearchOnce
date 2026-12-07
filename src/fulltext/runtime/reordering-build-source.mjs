import { createHash } from 'node:crypto';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
const hash = () => createHash('sha256');
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

// A callback owns its borrowed term views until its returned native Promise
// settles. Synchronous graph callbacks keep a synchronous return and errors.
export function visitNativeTerms(owner, visit) {
  const { inputs, source, proof } = owner, h = hash();
  let ordinal = 0, first = 0, rows = 0, number = 0, row = 0, count = 0, page;
  const leaves = Math.ceil(source.vocabulary / 170);
  const drain = () => {
    for (; number < source.lexiconPages; number++, page = undefined) {
      if (!page) {
        owner.check();
        page = inputs.read('nativeLexicon', number * 8192, 8192); h.update(page);
        if (number >= leaves) {
          assert(page.readUInt32LE(0) === 1, 'Native branch order differs'); continue;
        }
        count = Math.min(170, source.vocabulary - ordinal); row = 0;
        assert(page.readUInt32LE(0) === 0 && page.readUInt32LE(4) === count, 'Native leaf order differs');
      }
      while (row < count) {
        const at = 16 + row * 48, df = page.readUInt32LE(at + 12);
        const blockAt = page.readUInt32LE(at + 16), blocks = page.readUInt32LE(at + 20);
        assert(df > 0 && df <= source.documents && blockAt === first &&
          blocks === Math.ceil(df / 256), 'Native term coverage differs');
        const pending = visit(ordinal, df, blockAt, blocks, page.readDoubleLE(at + 24));
        row++; ordinal++; first += blocks; rows += df;
        if (pending instanceof Promise) return pending;
      }
    }
    assert(ordinal === source.vocabulary && first === source.blocks && rows === owner.expected.postingRows &&
      h.digest('hex') === proof.sourceFiles['lexicon.bin'].sha256, 'Native lexicon projection differs');
    return { terms: ordinal, blocks: first, postingRows: rows };
  };
  const pending = drain();
  if (!(pending instanceof Promise)) return pending;
  return (async () => {
    let next = pending;
    do { await next; next = drain(); } while (next instanceof Promise);
    return next;
  })();
}

export async function loadDocumentMirror(inputs, source, proof, expected, budget, check) {
  const claims = [], allocate = (name, count, bytes = false) => {
    const result = bytes ? budget.bytes(name, count) : budget.u32(name, count);
    claims.push(name); return result;
  };
  let lengths, offsets, identities;
  const close = () => {
    lengths = offsets = identities = undefined;
    for (const name of claims.splice(0)) budget.release(name);
  };
  try {
    lengths = allocate('document-lengths', source.documents);
    if (expected.identityBytes <= 0xffffffff) offsets = allocate('identity-offsets', source.documents + 1);
    else { offsets = budget.f64('identity-offsets', source.documents + 1); claims.push('identity-offsets'); }
    identities = allocate('identity-bytes', expected.identityBytes, true);
    const rowsHash = hash(), idsHash = hash();
    let identityAt = 0, tokens = 0, maximumLength = 0, maximumIdentity = 0;
    for (let start = 0; start < source.documents; start += 512) {
      check(); const count = Math.min(512, source.documents - start);
      const rows = inputs.read('nativeDocuments', start * 16, count * 16); rowsHash.update(rows);
      for (let row = 0; row < count; row++) {
        const at = row * 16, length = rows.readUInt32LE(at), idBytes = rows.readUInt32LE(at + 4);
        assert(rows.readDoubleLE(at + 8) === identityAt && idBytes >= 2 &&
          identityAt + idBytes <= identities.length, 'Original identity coverage differs');
        lengths[start + row] = length; offsets[start + row] = identityAt;
        identityAt += idBytes; tokens += length;
        maximumLength = Math.max(maximumLength, length); maximumIdentity = Math.max(maximumIdentity, idBytes);
      }
      if ((start & 65535) === 0) { await nextTurn(); check(); }
    }
    offsets[source.documents] = identityAt;
    for (let at = 0; at < identities.length; at += 65536) {
      check(); const bytes = inputs.read('nativeIdentities', at, Math.min(65536, identities.length - at));
      bytes.copy(identities, at); idsHash.update(bytes);
      if ((at & 1048575) === 0) { await nextTurn(); check(); }
    }
    assert(identityAt === identities.length && tokens === source.totalTokens &&
      maximumLength === expected.maximumDocumentLength && maximumIdentity === expected.maximumIdentityBytes &&
      rowsHash.digest('hex') === proof.sourceFiles['documents.bin'].sha256 &&
      idsHash.digest('hex') === proof.sourceFiles['identities.bin'].sha256,
      'Document mirror literal projection differs');
    return { lengths, offsets, identities, maximumLength, maximumIdentity, tokens,
      close() { this.lengths = this.offsets = this.identities = undefined; close(); } };
  } catch (error) { close(); throw error; }
}
