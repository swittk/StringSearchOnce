import { HybridBytes } from './hybrid-storage.mjs';
import { readBuffer } from './byte-view.mjs';
import { packetStart, wideBlock } from './packet.mjs';
import { PACKET_FORMAT } from './packet-format.mjs';
import { SharedModel, modelStream } from './packet-model.mjs';
import { shardTerm, shardTermGroups } from './term-shards.mjs';
import { SCORE_FORMAT, SCORE_ORDER, EMPTY_SCORE_SHA256 } from './score-dictionary.mjs';
import { PacketCursor } from './remapped-document-storage.mjs';
import { EXTENT_STREAMS, deadStream } from './extents.mjs';
import { createPositionBudget } from './bounded-position-reader.mjs';

// The base of an index stores its postings in slices of consecutive lists. A slice
// begins at a term, or at an ordinal within the list of one, so a long list can
// span several. Each is replaced on its own, once its share of the changes in the
// runs is large enough. Its revision tells which runs it has absorbed.
export const SLICE_STREAMS = { 'metadata.pages': 'pages', 'metadata.offsets': 'directory',
  'postings.heads': 'heads', 'postings.positions': 'positions' };
export const sliceStream = (id, part) => 'slice-' + id + '.' + part;
export const sliceBytes = ({ pages, directory, heads, positions }) => pages.bytes + directory.bytes + heads.bytes + positions.bytes;
/** Every stream of a base. */
export function baseStreams({ extents, dead, slices }) {
  const streams = [];
  for (const { generation } of extents) for (const stream of EXTENT_STREAMS) streams.push({ generation, stream });
  if (dead) streams.push(deadStream(dead));
  for (const { slice } of slices) for (const part of Object.values(SLICE_STREAMS))
    streams.push({ generation: slice.generation, stream: sliceStream(slice.id, part) });
  for (const { generation, id } of sliceModels(slices)) streams.push({ generation, stream: modelStream(id) });
  return streams;
}
/** The models of the slices, each once. */
export function sliceModels(slices) {
  const models = new Map();
  for (const { slice: { model } } of slices) if (model) models.set(model.generation + '\0' + model.id, model);
  return [...models.values()];
}

const EMPTY = { bytes: 0, sha256: EMPTY_SCORE_SHA256 };
function layout({ documents, vocabulary, blocks, packet, remappedDocuments, pages, directory, heads, positions }) {
  return { format: PACKET_FORMAT, identityEncoding: 'json-string-v1', positions: 'residues',
    integerBlock: 128, postingRows: 256, blockGroupRows: 128,
    pages: { maximumDecodedBytes: 8192, directorySlotBytes: 16 },
    documents, vocabulary, blocks, rootPage: null, lexiconPages: 0, packet, remappedDocuments,
    payload: pages, directory, streams: { heads, positions },
    scores: { format: SCORE_FORMAT, mode: 'literal', order: SCORE_ORDER, entries: 0, rows: blocks,
      headerBytes: 0, entryBytes: 8, valuesSha256: EMPTY_SCORE_SHA256, file: EMPTY },
    metadata: ['blocks.bin', 'lexicon.bin', 'terms.bin', 'documents.bin', 'identities.bin'].map(name =>
      ({ name, virtual: true, firstSlot: 0, pageCount: 0, storedBytes: 0,
        decodedBytes: name === 'documents.bin' ? 16 * documents
          : name === 'identities.bin' ? remappedDocuments.identityBytes : 0 })) };
}
/** The documents of an extent as an index whose postings are elsewhere. */
export function extentManifest({ generation, stored }, analyzer, totalTokens) {
  const { documents, identityBytes } = stored;
  return { generation,
    source: { version: 'paged-fts-1', identityEncoding: 'json-string-v1', positions: 'residues', analyzer,
      documents, totalTokens, vocabulary: 0, blocks: 0, rootPage: null, lexiconPages: 0,
      boundsProfile: { weights: [1, 1], k1: 1.2, b: 0.75 },
      files: { 'documents.bin': 16 * documents, 'identities.bin': identityBytes } },
    layout: { ...layout({ documents, vocabulary: 0, blocks: 0, packet: { sliced: true }, remappedDocuments: stored,
      pages: EMPTY, directory: EMPTY, heads: EMPTY, positions: EMPTY }), sourceManifestSha256: stored.permutation.sha256 } };
}

class SliceBytes extends HybridBytes {
  constructor(store, slice, cache) { super(store, layout({ ...slice, remappedDocuments: { identityBytes: 0 } }), cache); }
  acceptsFormat(format) { return format === PACKET_FORMAT; }
}
const WINDOW_BYTES = 32768, WINDOWS = 6;
/** The last windows read from slices which are visited in order. They serve most
 * ranges, with fewer reads and without an entry in the cache for each list. */
export class ReadWindows {
  // Lists read one after another still use the windows before the current ones,
  // so as many wait until their memory is filled again.
  windows = []; waiting = [];
  find(bytes, file, start, size) {
    const { windows } = this;
    for (let i = 0; i < windows.length; i++) {
      const found = windows[i], at = start - found.start;
      if (found.owner !== bytes || found.file !== file || at < 0 || at + size > found.bytes.length) continue;
      for (; i; i--) windows[i] = windows[i - 1];
      windows[0] = found;
      return found.bytes.subarray(at, at + size);
    }
  }
  async read(owner, file, start, size) {
    const length = Math.min(Math.max(size, WINDOW_BYTES), owner.store.sizes[file] - start);
    const memory = length > WINDOW_BYTES ? undefined :
      this.waiting.length > WINDOWS ? this.waiting.shift() : Buffer.allocUnsafeSlow(WINDOW_BYTES);
    const bytes = readBuffer(await owner.store.read(file, start, length, memory));
    if (bytes.length !== length) throw new Error('Incomplete slice range');
    // Other stores return memory of their own.
    const filled = memory && bytes.buffer === memory.buffer;
    if (memory && !filled) this.waiting.unshift(memory);
    this.windows.unshift({ owner, file, start, bytes, memory: filled ? memory : undefined });
    if (this.windows.length > WINDOWS) {
      const last = this.windows.pop();
      if (last.memory) this.waiting.push(last.memory);
    }
    return bytes.subarray(0, size);
  }
}
class SequentialSliceBytes extends SliceBytes {
  listSpan(start, size, stats) { return this.window('postings.heads', start, size, stats); }
  range(file, start, size, stats) {
    return file === 'postings.positions' ? this.window(file, start, size, stats) : super.range(file, start, size, stats);
  }
  window(file, start, size, stats) {
    const found = this.windows.find(this, file, start, size);
    if (found) { stats.cacheHits++; return found; }
    stats.readCalls++; stats.bytes += Math.max(size, WINDOW_BYTES);
    return this.windows.read(this, file, start, size);
  }
}
class SliceMetadata {
  constructor(bytes, documents) { this.bytes = bytes; this.documents = documents; }
  term(term, stats) { return shardTerm(this.bytes, term, stats); }
  termGroups(stats, check, wanted) { return shardTermGroups(this.bytes, stats, check, wanted); }
  document(ordinal, stats) { return this.documents.metadata.document(ordinal, stats); }
  blockInto(ordinal, output, stats, firstCursor, slots = firstCursor) {
    return firstCursor ? packetStart(this.bytes, ordinal, output, stats, firstCursor, slots)
      : wideBlock(this.bytes, ordinal, output, stats, slots);
  }
}
/** The lists of one slice. `documents` supplies the lengths which they depend on.
 * With `windows`, the slice is read in order. */
export class SliceReader {
  constructor(slice, store, cache, documents, windows) {
    const sizes = { 'scores.bin': 0 };
    for (const [stream, part] of Object.entries(SLICE_STREAMS)) sizes[stream] = slice[part].bytes;
    this.slice = slice; this.manifest = { documents: slice.documents, totalTokens: slice.totalTokens, positions: 'residues' };
    this.bytes = new (windows ? SequentialSliceBytes : SliceBytes)({ sizes, read: (stream, offset, length, memory) =>
      store.read(slice.generation, sliceStream(slice.id, SLICE_STREAMS[stream]), offset, length, memory) }, slice, cache);
    if (windows) this.bytes.windows = windows;
    if (slice.model) this.bytes.model = new SharedModel(store, cache, slice.model);
    this.useDocuments(documents);
  }
  useDocuments(documents) {
    this.documents = documents; this.denseLengths = documents.denseLengths; this.metadata = new SliceMetadata(this.bytes, documents);
    return this;
  }
  /** The same slice in another snapshot. */
  within(documents) { return Object.assign(Object.create(SliceReader.prototype), this).useDocuments(documents); }
  beginQuery() { return { positionBudget: createPositionBudget() }; }
  createCursor(term, stats, query, signal, constant) {
    const cursor = new PacketCursor(this, term, stats, undefined, signal, undefined, constant);
    cursor.positionBudget = query.positionBudget;
    return cursor;
  }
  finishQuery() {}
}
/** The last slice which begins at or before a term, and so holds the end of its list. */
export function sliceOf(slices, term) {
  let low = 1, high = slices.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (slices[middle].first <= term) low = middle + 1; else high = middle;
  }
  return low - 1;
}
/** What a slice adds to the frequency of a term besides its rows. Parts of one
 * list share its counts of obsolete rows, so that only their sum is exact. */
export function adjustment({ adjust }, term) {
  if (adjust) for (const [name, rows] of adjust) if (name === term) return rows;
  return 0;
}
