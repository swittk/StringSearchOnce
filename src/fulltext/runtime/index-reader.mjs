import { CompactTextReader, BlockCursor, completedStats, newStats } from './paged-compact.mjs';
import { PageCache, DOCUMENT_BYTES, readBuffer } from './query-pages.mjs';
import { createPositionBudget } from './bounded-position-codec.mjs';
import { useCorpusStatistics, weighted31Constant } from './ranking.mjs';
import { RemappedDocumentTextReader } from './remapped-document-storage.mjs';
import {
  createPackedDocumentLengthOwner, PACKED_DOCUMENT_LENGTH_FILE, PACKED_DOCUMENT_LENGTH_ROWS,
} from './packed-document-lengths-codec.mjs';
import { openPackedDocumentLengths } from './resident-packed-document-lengths.mjs';
import {
  ExtentIdentities, extentsEnd, readDead, SliceReader, adjustment, extentManifest, sliceOf,
} from './extents.mjs';
import { RunReader } from './delta.mjs';

const LOAD_BYTES = 1024 * 1024;
/** Charged once for the lengths in memory, besides their files. */
const LENGTHS_RESERVE = 256;

/** One extent: its identities, and its lengths if there is room for them. */
class ExtentReader {
  constructor(extent, store, cache, analyzer, totalTokens) {
    const { generation, first, stored } = extent, { source, layout } = extentManifest(extent, analyzer, totalTokens);
    const sizes = { 'document-identities.offsets': stored.directory.bytes, 'document-identities.pages': stored.payload.bytes,
      'document-permutation.bin': stored.permutation.bytes, [PACKED_DOCUMENT_LENGTH_FILE]: stored.lengths.file.bytes,
      'metadata.pages': 0, 'metadata.offsets': 0, 'postings.heads': 0, 'postings.positions': 0, 'scores.bin': 0 };
    const bytes = { sizes, read: (stream, offset, length) => store.read(generation, stream, offset, length) };
    this.extent = extent; this.first = first; this.end = first + stored.documents;
    const documentLengths = createPackedDocumentLengthOwner({ store: bytes, pin: stored.lengths.file, documents: stored.documents, cache });
    this.bytes = new RemappedDocumentTextReader(source, bytes, { compactManifest: layout, cache, documentLengths }).bytes;
  }
  async load(store, signal) {
    const { generation, stored } = this.extent, size = stored.lengths.file.bytes, wire = Buffer.allocUnsafeSlow(size);
    for (let at = 0; at < size; at += LOAD_BYTES) {
      readBuffer(await store.read(generation, PACKED_DOCUMENT_LENGTH_FILE, at, Math.min(LOAD_BYTES, size - at))).copy(wire, at);
      signal?.throwIfAborted();
    }
    this.lengths = openPackedDocumentLengths(wire, stored.documents);
  }
}
/** The lengths of all ordinals in memory. */
class Lengths {
  constructor(extents, runs) { this.extents = extents; this.runs = runs; this.enabled = true; }
  readEncodedLength(ordinal) { return Math.min(this.readFullLength(ordinal), 65535); }
  readFullLength(ordinal) {
    const { extents } = this;
    for (let i = 0; i < extents.length; i++) if (ordinal < extents[i].end) return extents[i].lengths.readFullLength(ordinal - extents[i].first);
    return runLength(this.runs, ordinal);
  }
}
function runOf(runs, ordinal) {
  for (let i = runs.length - 1; i >= 0; i--) if (runs[i].run.first <= ordinal) return runs[i];
}
const runLength = (runs, ordinal) => { const run = runOf(runs, ordinal); return run.lengths[ordinal - run.run.first]; };

/** Documents by ordinal, as the shared traversal reads them. */
class IndexBytes {
  constructor(cache, extents, runs) {
    this.cache = cache; this.extents = extents; this.runs = runs; this.residues = true; this.manifest = { packet: true };
    this.mapRows = extents[0]?.bytes.mapRows;
  }
  clear() { this.cache.clear(); for (const { bytes } of this.extents) bytes.clear(); }
  extent(ordinal) {
    const { extents } = this;
    for (let i = 0; i < extents.length; i++) if (ordinal < extents[i].end) return extents[i];
  }
  // Extents begin at multiples of a page.
  documentPage(number, stats) {
    const first = number * PACKED_DOCUMENT_LENGTH_ROWS, extent = this.extent(first);
    if (!extent) return { first };
    const page = extent.bytes.documentPage(number - extent.first / PACKED_DOCUMENT_LENGTH_ROWS, stats);
    return page instanceof Promise ? page.then(page => ({ first, extent, page })) : { first, extent, page };
  }
  documentPageBackingBytes({ extent, page }) { return extent ? extent.bytes.documentPageBackingBytes(page) : 0; }
  documentLength({ first, extent, page }, at) {
    return extent ? extent.bytes.documentLength(page, at) : runLength(this.runs, first + at / DOCUMENT_BYTES);
  }
  documentIdentityBytes({ first, extent, page }, at, stats) {
    return extent ? extent.bytes.documentIdentityBytes(page, at, stats)
      : runOf(this.runs, first + at / DOCUMENT_BYTES).identity(first + at / DOCUMENT_BYTES, stats);
  }
  canReadIdentityOrdinal() { return true; }
  cachedIdentityJSON(ordinal, stats) {
    const extent = this.extent(ordinal);
    return extent?.bytes.cachedIdentityJSON(ordinal - extent.first, stats);
  }
  async identityJSON(ordinal, stats, next, justMissed, isolated) {
    const extent = this.extent(ordinal);
    if (!extent) return (await runOf(this.runs, ordinal).identity(ordinal, stats)).toString();
    const near = next !== undefined && next >= extent.first && next < extent.end ? next - extent.first : undefined;
    return extent.bytes.identityJSON(ordinal - extent.first, stats, near, justMissed, isolated);
  }
}

/** Reads a list in parts, one after another: those of the base, then those of the
 * runs. The ordinals of each part follow those of the part before it. */
class ChainCursor extends BlockCursor {
  constructor(reader, term, stats, signal, cursors) {
    super(reader, term, stats, undefined, signal, undefined, undefined);
    this.cursors = cursors; this.starts = []; this.current = undefined;
    let blocks = 0;
    for (const { term } of cursors) { this.starts.push(blocks); blocks += term.blocks; }
  }
  useCorpus(corpus, df, idf) {
    for (const cursor of this.cursors) {
      if (cursor.useCorpus) cursor.useCorpus(corpus, df, idf);
      else useCorpusStatistics(cursor, corpus, df);
    }
    this.idf = idf; this.unitNumerator = idf * 1 * 2.2;
  }
  /** Blocks are few enough parts to look through them. */
  part(block) {
    const { starts } = this;
    let i = starts.length - 1;
    while (starts[i] > block) i--;
    return i;
  }
  async initialize() {
    this.termMaximum = this.weightedTermMaximum = 0;
    let weighted = true;
    for (const cursor of this.cursors) {
      cursor.profile = this.profile;
      await cursor.initialize(); this.signal?.throwIfAborted();
      this.termMaximum = Math.max(this.termMaximum, cursor.termMaximum);
      this.weightedTermMaximum = Math.max(this.weightedTermMaximum, cursor.weightedTermMaximum);
      if (!cursor.useCorpus && cursor.weightedConstant === undefined) weighted = false;
    }
    if (weighted) this.weightedConstant = 1;
    this.setBlock(this.cursors[0].meta);
  }
  readMetadataBlock(block, found) {
    const i = this.part(block), cursor = this.cursors[i], at = block - this.starts[i];
    // Every part keeps the description of its first block until the chain enters it.
    return at ? cursor.readMetadataBlock(cursor.term.firstBlock + at, found) : cursor.meta;
  }
  setBlock(meta) {
    const i = this.part(this.at), cursor = this.current = this.cursors[i];
    cursor.at = this.at - this.starts[i]; cursor.block = undefined; cursor.row = 0;
    if (cursor.at) cursor.setBlock(meta);
    this.meta = meta; this.doc = meta.first; this.blockLast = meta.last;
    this.weightedBlockMaximum = cursor.weightedBlockMaximum; this.masks = undefined;
  }
  load() {
    if (this.block) return;
    const pending = this.current.load();
    if (pending) return pending.then(() => this.take());
    this.take();
  }
  take() {
    const { current } = this;
    this.block = current.block; this.row = 0; this.masks = current.masks; this.scratch = current.scratch;
  }
  loadPositions() {
    if (this.masks) return;
    const pending = this.current.loadPositions();
    if (pending) return pending.then(() => { this.masks = this.current.masks; });
    this.masks = this.current.masks;
  }
}

/** Whether the removed ordinals of the runs together include all the given ones. Each list is sorted. */
function containsOrdinals(runs, ordinals) {
  const at = new Uint32Array(runs.length);
  for (let i = 0; i < ordinals.length; i++) {
    let found = false;
    for (let r = 0; r < runs.length; r++) {
      const { removed } = runs[r];
      while (at[r] < removed.length && removed[at[r]] < ordinals[i]) at[r]++;
      found ||= removed[at[r]] === ordinals[i];
    }
    if (!found) return false;
  }
  return true;
}
/** Not a closure of the constructor below, which would keep the previous snapshot in memory. */
class IndexMetadata {
  constructor(reader) { this.reader = reader; }
  async document(ordinal, stats) { return { length: await this.reader.length(ordinal, stats) }; }
}
/** One snapshot of an index as a single text reader. */
export class IndexReader extends CompactTextReader {
  static async open(root, store, { pageCacheBytes, analyzer, analyze, signal }, previous) {
    const { base, segments } = root, average = root.documents ? root.totalTokens / root.documents : 1, stats = newStats();
    const known = new Map(previous?.bytes.extents.map(reader => [reader.extent.generation, reader]));
    const same = previous?.pageCacheBytes === pageCacheBytes && known.size === base.extents.length &&
      base.extents.every(({ generation }) => known.has(generation));
    let cache = previous?.bytes.cache, extents = previous?.bytes.extents;
    if (!same) {
      let size = base.extents.length ? LENGTHS_RESERVE : 0;
      for (const { stored } of base.extents) size += stored.lengths.file.bytes;
      const dense = size <= pageCacheBytes;
      cache = new PageCache(pageCacheBytes - (dense ? size : 0)); extents = [];
      for (const extent of base.extents) {
        const reader = new ExtentReader(extent, store, cache, analyzer, Math.max(1, Math.round(average * extent.stored.documents)));
        if (dense) {
          reader.lengths = known.get(extent.generation)?.lengths;
          if (!reader.lengths) { await reader.load(store, signal); signal?.throwIfAborted(); }
        }
        extents.push(reader);
      }
      signal?.throwIfAborted();
    }
    const held = new Map(same ? previous.runs.map(reader => [reader.run.generation, reader]) : []), runs = [];
    for (const { manifest } of segments) {
      runs.push(held.get(manifest.generation) ?? await new RunReader(manifest, store, cache).open(stats));
      signal?.throwIfAborted();
    }
    // An ordinal stays dead, so a later snapshot only adds those of its new runs. Another
    // successor of an earlier snapshot can lack some, and then needs a set of its own.
    const removals = runs.filter((run, i) => segments[i].revision > base.revision && run.removed.length), before = previous?.removals;
    const holds = (all, { run }) => all.some(other => other.run.generation === run.generation);
    let added = before ? removals.filter(run => !holds(before, run)) : removals, dead;
    if (before && previous.root.base.dead?.generation === base.dead?.generation &&
        before.every(run => holds(removals, run) || containsOrdinals(added, run.removed))) dead = previous.dead;
    else { dead = await readDead(store, base.dead); added = removals; }
    if (added.length) {
      if (dead === previous?.dead) dead = dead.fork();
      for (const run of added) dead.addAll(run.removed);
    }
    signal?.throwIfAborted();
    return new IndexReader({ root, store, cache, extents, runs, dead, analyzer, analyze, pageCacheBytes }, same ? previous : undefined);
  }
  constructor({ root, store, cache, extents, runs, dead, analyzer, analyze, pageCacheBytes }, previous) {
    super({ analyzer, documents: root.documents, totalTokens: root.totalTokens, positions: true,
      boundsProfile: { weights: [1, 1], k1: 1.2, b: 0.75 } }, store, { cache, analyze });
    this.root = root; this.store = store; this.pageCacheBytes = pageCacheBytes; this.dead = dead;
    // Runs of the previous snapshot would keep it in memory.
    this.runs = runs.map(run => run.within(this));
    this.bytes = new IndexBytes(cache, extents, this.runs);
    this.metadata = new IndexMetadata(this);
    if (extents.every(({ lengths }) => lengths)) this.denseLengths = new Lengths(extents, this.runs);
    // Unchanged slices keep their readers and cached pages.
    const known = new Map(previous?.slices.map(reader => [reader.slice.generation + '\0' + reader.slice.id, reader]));
    this.slices = root.base.slices.map(({ slice }) => known.get(slice.generation + '\0' + slice.id)?.within(this)
      ?? new SliceReader(slice, store, cache, this));
  }
  get cache() { return this.bytes.cache; }
  /** The runs whose removed ordinals the base does not have. */
  get removals() {
    const { segments, base } = this.root;
    return this.runs.filter((run, i) => segments[i].revision > base.revision && run.removed.length);
  }
  createBytes() {}
  createMetadata() {}
  get retained() {
    let size = this.bytes.cache.retained;
    if (this.denseLengths && this.bytes.extents.length) size += LENGTHS_RESERVE;
    if (this.denseLengths) for (const { extent } of this.bytes.extents) size += extent.stored.lengths.file.bytes;
    return size;
  }
  /** The length of an ordinal, or a promise of it. */
  length(ordinal, stats = newStats()) {
    if (this.denseLengths) return this.denseLengths.readFullLength(ordinal);
    if (ordinal >= extentsEnd(this.root.base.extents)) return runLength(this.runs, ordinal);
    const number = Math.floor(ordinal / PACKED_DOCUMENT_LENGTH_ROWS), at = ordinal % PACKED_DOCUMENT_LENGTH_ROWS * DOCUMENT_BYTES;
    const page = this.bytes.documentPage(number, stats);
    return page instanceof Promise ? page.then(page => this.bytes.documentLength(page, at)) : this.bytes.documentLength(page, at);
  }
  /** A search for the ordinal of a current document among the extents, or -1. */
  finder(store) {
    const { dead, cache } = this, extents = this.root.base.extents.map(extent => new ExtentIdentities(extent, store, cache)).reverse();
    return async identity => {
      for (const extent of extents) {
        const ordinal = await extent.find(identity, dead);
        if (ordinal >= 0) return ordinal;
      }
      return -1;
    };
  }
  /** The parts of a list, its rows in them, and how many documents have the term. */
  async term(name, stats, signal) {
    const { root: { base: { slices }, segments }, runs } = this, last = sliceOf(slices, name), parts = [];
    let first = last, live = 0, df = 0, blocks = 0;
    while (first && slices[first].first === name && slices[first].ordinal) first--;
    const add = (part, owner) => {
      if (!part?.df) return;
      part.owner = owner; parts.push(part); df += part.df; blocks += part.blocks;
    };
    for (let i = first; i <= last; i++) {
      const part = await this.slices[i].metadata.term(name, stats);
      signal?.throwIfAborted();
      add(part, this.slices[i]);
      live += adjustment(slices[i], name);
    }
    live += df;
    for (let i = 0; i < runs.length; i++) if (segments[i].revision > slices[last].revision) {
      const part = await runs[i].metadata.term(name, stats);
      signal?.throwIfAborted();
      if (part) live += part.df - part.obsolete;
      add(part, runs[i]);
    }
    return { term: name, df, live, blocks, firstBlock: 0, maxScore: Infinity, parts };
  }
  beginQuery() { return { positionBudget: createPositionBudget() }; }
  finishQuery() {}
  createCursor(term, stats, query, signal, weighted) {
    const cursors = term.parts.map(part => part.owner.createCursor(part, stats, query, signal,
      weighted === undefined ? undefined : weighted31Constant(part.owner.manifest.documents, part.df)));
    return cursors.length === 1 && !cursors[0].useCorpus ? cursors[0] : new ChainCursor(this, term, stats, signal, cursors);
  }
  async search(options) {
    const { documents, totalTokens } = this.manifest, stats = newStats(), tokens = this.analyze(options.text), terms = new Map(), frequencies = new Map();
    for (const token of tokens) if (documents && !terms.has(token)) {
      options.signal?.throwIfAborted();
      const term = await this.term(token, stats, options.signal);
      terms.set(token, term); frequencies.set(token, term.live);
    }
    const result = await super.search({ ...options, corpus: { documents, totalTokens, tokens, terms, frequencies, floor: -Infinity } });
    return { ...result, lookup: completedStats(stats) };
  }
}
