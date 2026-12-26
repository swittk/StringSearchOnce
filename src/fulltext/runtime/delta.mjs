import { createHash } from 'node:crypto';
import { deflate, inflate } from './raw-deflate.mjs';
import { readBuffer, PAGE_BYTES } from './query-pages.mjs';
import { BlockCursor } from './paged-compact.mjs';
import {
  ByteReader, ByteWriter, compareTerms, readFields, skipFields, writeFields, Integers, TermTable,
} from './run-bytes.mjs';
import { RESIDUES } from './bounded-position-codec.mjs';
import { lengthNormalization } from './ranking.mjs';
import { join } from 'node:path';
import { validateSpillOptions } from './spill.mjs';

// A run holds the changes of some consecutive updates. Its rows use the ordinals
// of the index, which follow those of all earlier updates, so its lists continue
// those of the base. It is one stream of independently deflated pages:
//   document pages  the JSON identities of 512 new documents
//   term pages      terms in order, each with its posting list and its count of
//                   obsolete rows in older lists
//   block pages     blocks of 256 postings from longer lists
//   trailer         the lengths of the new documents, the ordinals of removed ones,
//                   and a directory with the size of every page and the first term
//                   of each term page
// The manifest pins the trailer. Merging streams pages from every input, so
// its memory depends on the number of inputs rather than on their size.
const TARGET = 2048, SPAN = 131072, DOCUMENTS = 512, ROWS = 256;
const RUN_STREAM = 'postings.heads';

/** The decoded directory: page counts, page offsets, the pages of blocks, the
 * pages of terms with the end of each first term, then those terms. */
class Directory {
  constructor(raw) {
    this.raw = raw;
    this.pages = raw.readUInt32LE(0); this.blocks = raw.readUInt32LE(4); this.terms = raw.readUInt32LE(8);
    this.termTable = 16 + 4 * (this.pages + this.blocks); this.names = this.termTable + 8 * this.terms;
  }
  static decode(bytes, documentPages) {
    const input = new ByteReader(bytes), offsets = [0], blocks = [], terms = [], names = [];
    let named = 0;
    while (input.at < bytes.length) {
      const page = offsets.length - 1;
      offsets.push(offsets[page] + input.integer());
      const size = input.integer();
      if (size) {
        names.push(bytes.subarray(input.at, input.at += size - 1));
        terms.push(page, named += size - 1);
      } else if (page >= documentPages) blocks.push(page);
    }
    const words = [offsets.length - 1, blocks.length, terms.length / 2].concat(offsets, blocks, terms);
    const raw = Buffer.allocUnsafeSlow(4 * words.length + named);
    let at = 0;
    for (const word of words) at = raw.writeUInt32LE(word, at);
    for (const name of names) at += name.copy(raw, at);
    return raw;
  }
  offset(page) { return this.raw.readUInt32LE(12 + 4 * page); }
  size(page) { return this.offset(page + 1) - this.offset(page); }
  blockPage(i) { return this.raw.readUInt32LE(16 + 4 * (this.pages + i)); }
  termPage(i) { return this.raw.readUInt32LE(this.termTable + 8 * i); }
  /** The only page which can hold the term, or -1. */
  find(term) {
    let low = 0, high = this.terms;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const from = middle ? this.raw.readUInt32LE(this.termTable + 8 * middle - 4) : 0;
      const to = this.raw.readUInt32LE(this.termTable + 8 * middle + 4);
      if (compareTerms(this.raw, this.names + from, this.names + to, term, 0, term.length) <= 0) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  }
}
const documentRows = (documents, page) => Math.min(DOCUMENTS, documents - page * DOCUMENTS);
const documentPages = documents => Math.ceil(documents / DOCUMENTS);
/** The start of every identity and the end of the last, before all of them. */
function decodeDocuments(bytes, count) {
  const input = new ByteReader(bytes), raw = Buffer.allocUnsafeSlow(4 * (count + 1) + bytes.length);
  let at = 4 * (count + 1);
  for (let i = 0; i < count; i++) {
    raw.writeUInt32LE(at, 4 * i);
    const size = input.integer();
    at += bytes.copy(raw, at, input.at, input.at += size);
  }
  raw.writeUInt32LE(at, 4 * count);
  return raw.subarray(0, at);
}
const identityAt = (page, row) => page.subarray(page.readUInt32LE(4 * row), page.readUInt32LE(4 * row + 4));
function decodePage(bytes, page, documents) {
  const raw = inflate(bytes, undefined, PAGE_BYTES, 3);
  return page < documentPages(documents) ? decodeDocuments(raw, documentRows(documents, page)) : raw;
}
function readIntegers(bytes, count, sum) {
  const input = new ByteReader(inflate(bytes)), values = new Uint32Array(count);
  for (let i = 0, last = 0; i < count; i++) { last = input.integer() + (sum ? last : 0); values[i] = last; }
  return values;
}
/** The lengths, removed ordinals and directory of a run. */
function decodeTrailer(bytes, { documents, removed, delta }) {
  if (createHash('sha256').update(bytes).digest('hex') !== delta.sha256) throw new Error('Full-text run pin differs');
  const first = 8 + bytes.readUInt32LE(0), second = first + bytes.readUInt32LE(4);
  return { lengths: readIntegers(bytes.subarray(8, first), documents, false),
    removed: readIntegers(bytes.subarray(first, second), removed, true),
    directory: Directory.decode(inflate(bytes.subarray(second)), documentPages(documents)) };
}

export const runScope = ({ generation, delta }) => 'run:' + delta.sha256 + ':' + generation;
/** Cached pages of one run. */
class RunBytes {
  constructor(manifest, store, cache) {
    this.run = manifest; this.store = store; this.cache = cache;
    this.key = runScope(manifest) + ':'; this.directory = this.epoch = undefined;
    // One read serves every page of a small run.
    this.whole = manifest.delta.bytes <= SPAN && 8 * manifest.delta.bytes <= cache.maxBytes;
  }
  async read(from, size, stats) {
    stats.readCalls++; stats.bytes += size;
    return readBuffer(await this.store.read(this.run.generation, RUN_STREAM, from, size));
  }
  admit(key, raw, epoch) { return epoch === this.cache.epoch ? this.cache.set(this.key + key, raw) ?? raw : raw; }
  /** Read the trailer, whose directory is kept. */
  async open(stats) {
    const { whole, run } = this, { epoch } = this.cache, { bytes, trailer } = run.delta, from = whole ? 0 : bytes - trailer;
    const wire = await this.read(from, bytes - from, stats);
    const { directory, ...opened } = decodeTrailer(wire.subarray(bytes - trailer - from), run);
    this.directory = new Directory(directory);
    if (whole) this.admitPages(wire, epoch);
    return opened;
  }
  /** Cache every page of a small run, and return one of them. */
  admitPages(wire, epoch, wanted) {
    const { directory, run } = this;
    let result;
    for (let page = 0; page < directory.pages; page++) {
      const raw = this.admit(page, decodePage(wire.subarray(directory.offset(page), directory.offset(page + 1)), page, run.documents), epoch);
      if (page === wanted) result = raw;
    }
    this.epoch = epoch;
    return result;
  }
  page(page, stats, keep = true) {
    const raw = this.cache.get(this.key + page);
    if (!raw) return this.readPage(page, stats, keep);
    stats.cacheHits++;
    return raw;
  }
  async readPage(page, stats, keep) {
    const { directory } = this, { epoch } = this.cache;
    // The cache has been cleared since it received the pages of a small run.
    if (this.whole && epoch !== this.epoch)
      return this.admitPages(await this.read(0, directory.offset(directory.pages), stats), epoch, page);
    const bytes = await this.read(directory.offset(page), directory.size(page), stats);
    stats.pages++;
    const raw = decodePage(bytes, page, this.run.documents);
    return keep ? this.admit(page, raw, epoch) : raw;
  }
  blockPage(i, stats) { return this.page(this.directory.blockPage(i), stats); }
}

const NONE = Buffer.alloc(0);
/** Terms share a prefix with their predecessor in the page. */
function findTerm(raw, term) {
  const input = new ByteReader(raw);
  let same = 0;
  while (input.at < raw.length) {
    const shared = input.integer(), size = input.integer(), bytes = input.integer(), { at } = input;
    // The previous term precedes the requested one and agrees with it on
    // `same` bytes. A shorter shared prefix therefore passes it.
    if (shared < same) return;
    if (shared === same) {
      let i = 0;
      while (i < size && same < term.length && raw[at + i] === term[same]) { i++; same++; }
      if (i === size && same === term.length) return raw.subarray(at + size, at + size + bytes);
      if (compareTerms(raw, at + i, at + size, term, same, term.length) > 0) return;
    }
    input.at = at + size + bytes;
  }
}
// A list starts with twice its row count, plus one if a count of obsolete rows
// follows. An entry can have such a count alone.
function termRecord(term, list) {
  const input = new ByteReader(list), first = input.integer(), df = Math.floor(first / 2);
  const obsolete = first % 2 ? input.integer() : 0;
  return { term, firstBlock: 0, blocks: Math.ceil(df / ROWS), df, obsolete, maxScore: Infinity,
    list, at: input.at, table: undefined };
}
// The block page, start, size, first and last document of every block, and the
// words of its bounds.
const BLOCK_WORDS = 7;
function blockTable(list, at, blocks) {
  const input = new ByteReader(list, at), table = new Uint32Array(BLOCK_WORDS * blocks);
  for (let i = 0; i < table.length;) {
    for (let j = 0; j < 4; j++) table[i++] = input.integer();
    table[i] = table[i - 1] + input.integer(); i++;
    table[i++] = list.readUInt32LE(input.at); table[i++] = list.readUInt32LE(input.at + 4); input.at += 8;
  }
  return table;
}

class RunMetadata {
  constructor(bytes) { this.bytes = bytes; }
  /** The entry of a term, which has at least one new or obsolete row. */
  async term(name, stats) {
    // The pages of a small run are cached together. A page of a
    // larger run holds many terms, so keep only the requested list. An empty
    // one records an absent term.
    const { bytes } = this, { cache } = bytes, key = 'term:' + name, { epoch } = cache;
    let list = cache.get(bytes.key + key);
    if (list) stats.cacheHits++;
    else {
      const term = Buffer.from(name), { directory } = bytes, page = directory.find(term);
      const raw = page < 0 ? undefined : await bytes.page(directory.termPage(page), stats, bytes.whole);
      list = raw && findTerm(raw, term) || NONE;
      if (raw && !bytes.whole) list = bytes.admit(key, list, epoch);
    }
    return list.length ? termRecord(name, list) : undefined;
  }
  /** Terms in order, beginning at `from`. */
  async *terms(stats, check, from = '') {
    const { directory } = this.bytes, term = new ByteWriter(256);
    for (let i = Math.max(0, directory.find(Buffer.from(from))); i < directory.terms; i++) {
      check();
      const raw = await this.bytes.page(directory.termPage(i), stats, false), input = new ByteReader(raw);
      while (input.at < raw.length) {
        term.at = input.integer();
        const size = input.integer(), bytes = input.integer(), at = input.at += size;
        term.copy(raw, at - size, at); input.at += bytes;
        const entry = termRecord(term.used().toString(), raw.subarray(at, at + bytes));
        if (entry.term >= from) yield entry;
      }
    }
  }
}

// Blocks of longer lists store the greatest ratio of the frequency to its
// normalization at the average length of the run, for equal field weights and for
// 3 to 1. Two words hold both as rounded-up floats. A shorter list derives them.
const MARGIN = 1 + 2 ** -40, words = new Float32Array(2), bounds = new Uint32Array(words.buffer);
function roundUp(value) {
  const rounded = Math.fround(value);
  return rounded >= value ? rounded : Math.fround(value * (1 + 2 ** -22));
}
class RunCursor extends BlockCursor {
  /** Score with the statistics of the index. Other bounds need no such change. */
  useCorpus(corpus, df, idf) {
    this.idf = idf; this.unitNumerator = idf * 1 * 2.2;
    const own = this.reader.manifest, average = corpus.totalTokens / corpus.documents;
    this.average = average; this.stretch = Math.max(1, average / (own.totalTokens / own.documents)) * MARGIN;
  }
  bound(ratio) { return ratio === Infinity ? Infinity : this.idf * 2.2 * ratio / (ratio + 1) * MARGIN; }
  setBounds(meta, unit, weighted) {
    const { profile } = this, weight = profile ? Math.max(profile[0] / 3, profile[1]) : Infinity;
    meta.maxScore = this.bound(unit);
    meta.tightBlock = weight ? this.bound(weighted * weight) : 0;
    return meta;
  }
  initialize() {
    const { term } = this;
    if (term.df <= ROWS) return this.initializeShort();
    const table = term.table = blockTable(term.list, term.at, term.blocks);
    let unit = 0, weighted = 0;
    for (let at = 0; at < table.length; at += BLOCK_WORDS) {
      bounds[0] = table[at + 5]; bounds[1] = table[at + 6];
      unit = Math.max(unit, words[0]); weighted = Math.max(weighted, words[1]);
    }
    const whole = this.setBounds({}, unit * this.stretch, weighted * this.stretch);
    this.meta = this.readMetadataBlock(0);
    this.finishStart(whole.maxScore, whole.tightBlock);
  }
  async initializeShort() {
    const { term, reader, average, profile } = this, { docs, counts } = this.decode(term.list, term.at, term.df);
    const meta = { first: docs[0], last: docs[term.df - 1], maxScore: 0, tightBlock: 0 };
    let unit = 0, weighted = 0;
    if (average !== undefined) for (let i = 0; i < term.df; i++) {
      let length = reader.documents.length(docs[i], this.stats);
      if (length instanceof Promise) { length = await length; this.signal?.throwIfAborted(); }
      const title = counts[2 * i], body = counts[2 * i + 1], scale = lengthNormalization(length, average);
      unit = Math.max(unit, (title + body) / scale); weighted = Math.max(weighted, (3 * title + body) / scale);
    }
    this.meta = this.setBounds(meta, unit * MARGIN, weighted * MARGIN);
    this.finishStart(meta.maxScore, meta.tightBlock);
  }
  finishStart(maximum, weighted) {
    this.doc = this.meta.first; this.blockLast = this.meta.last;
    this.termMaximum = maximum; this.weightedTermMaximum = weighted; this.weightedBlockMaximum = this.meta.tightBlock;
  }
  readMetadataBlock(i) {
    const at = BLOCK_WORDS * i, { table } = this.term;
    if (!table) return this.meta;
    bounds[0] = table[at + 5]; bounds[1] = table[at + 6];
    return this.setBounds({ page: table[at], start: table[at + 1], bytes: table[at + 2],
      first: table[at + 3], last: table[at + 4] }, words[0] * this.stretch, words[1] * this.stretch);
  }
  load() {
    if (this.block) return;
    const { term, stats, meta } = this;
    if (term.df <= ROWS) { this.install(this.decoded, term.list.length - term.at); return; }
    const page = this.reader.bytes.blockPage(meta.page, stats);
    if (page instanceof Promise) return page.then(raw => this.loadBlock(raw));
    this.loadBlock(page);
  }
  loadBlock(raw) {
    const rows = Math.min(ROWS, this.term.df - ROWS * this.at);
    this.install(this.decode(raw, this.meta.start, rows), this.meta.bytes);
  }
  install(block, bytes) {
    const { stats } = this;
    this.block = block; this.row = 0;
    stats.decodes++; stats.postings += block.docs.length;
    stats.rawBytes += bytes; stats.maxRawBytes = Math.max(stats.maxRawBytes, bytes);
  }
  decode(raw, at, rows) {
    const { scratch } = this, size = this.term.df > ROWS ? ROWS : rows;
    if (!scratch.docs) {
      scratch.docs = new Uint32Array(size); scratch.counts = new Uint32Array(2 * size);
      scratch.masks = this.masks = new Uint16Array(2 * size);
      scratch.charge = 16 * size + 256;
    }
    const { docs, counts } = scratch;
    decodeRows(new ByteReader(raw, at), rows, scratch);
    return this.decoded = { docs: docs.subarray(0, rows), counts: counts.subarray(0, 2 * rows) };
  }
}

/** Decodes lists of up to 256 rows into the same arrays. */
export class RunLists {
  constructor() { this.docs = new Uint32Array(ROWS); this.counts = new Uint32Array(2 * ROWS); this.masks = new Uint16Array(2 * ROWS); }
  read({ list, at, df }) { decodeRows(new ByteReader(list, at), df, this); }
}
function decodeRows(input, rows, { docs, counts, masks }) {
  for (let i = 0, doc = 0; i < rows; i++) {
    docs[i] = doc += input.integer();
    readFields(input, counts, masks, 2 * i);
  }
}

/** The lists of one run. */
export class RunReader {
  constructor(manifest, store, cache) {
    this.run = manifest; this.manifest = manifest.basis; this.documents = undefined;
    this.bytes = new RunBytes(manifest, store, cache); this.metadata = new RunMetadata(this.bytes);
  }
  /** Read the lengths of the new documents, the removed ordinals and the directory, which are kept. */
  async open(stats) {
    const { lengths, removed } = await this.bytes.open(stats);
    this.lengths = lengths; this.removed = removed;
    return this;
  }
  /** The same run in a snapshot, which supplies the lengths of all ordinals. */
  within(documents) {
    const run = Object.assign(Object.create(RunReader.prototype), this);
    run.documents = documents;
    return run;
  }
  /** The JSON identity of a new document, which is empty if it was removed since. */
  async identity(ordinal, stats) {
    const row = ordinal - this.run.first;
    return identityAt(await this.bytes.page(Math.floor(row / DOCUMENTS), stats), row % DOCUMENTS);
  }
  beginQuery() { return {}; }
  createCursor(term, stats, query, signal, constant) {
    return new RunCursor(this, term, stats, undefined, signal, undefined, constant);
  }
  finishQuery() {}
}

/** The changes of one update: postings of new documents, whose ordinals begin at
 * `first`, chained per term from the newest to the oldest, and the obsolete rows
 * of each term. */
export class RunBatch {
  constructor(first) {
    this.first = first;
    this.table = new TermTable(); this.postings = new ByteWriter(1024); this.postings.at = 4;
    this.heads = new Integers(); this.frequencies = new Integers();
    this.obsolete = new Integers(); this.seen = new Integers(); this.removed = 0;
    this.documents = []; this.rows = 0; this.length = 0;
    // The terms of the current document, and where each has its counts.
    this.row = new Integers(); this.places = new Integers(); this.fields = new Integers(); this.used = 0;
  }
  /** Start over with the same buffers. */
  clear() {
    this.first += this.documents.length;
    this.table.clear(); this.postings.at = 4;
    for (const values of [this.heads, this.frequencies, this.obsolete, this.seen, this.places]) values.clear();
    this.documents = []; this.rows = this.removed = 0;
  }
  /** Retained postings and terms. */
  get bytes() { return this.postings.at + this.table.bytes; }
  /** Add the tokens of the current document's title (field 0) or body (1). */
  add(tokens, field) {
    const { row, places, fields } = this;
    for (let i = 0; i < tokens.length; i++) {
      const id = this.table.id(tokens[i]);
      let place = places.get(id);
      if (!place) {
        place = ++this.used;
        places.set(id, place); row.set(place, id);
        for (let j = 0; j < 4; j++) fields.set(4 * place + j, 0);
      }
      const at = 4 * place + 2 * field;
      fields.values[at]++; fields.values[at + 1] |= 1 << i % RESIDUES;
    }
    this.length += tokens.length;
  }
  /** Count the obsolete rows of a replaced or deleted document. */
  remove(title, body) {
    this.removed++;
    let rows = 0;
    for (const tokens of [title, body]) for (const token of tokens) {
      const id = this.table.id(token);
      if (this.seen.get(id) === this.removed) continue;
      this.seen.set(id, this.removed); this.obsolete.add(id, 1); rows++;
    }
    return rows;
  }
  /** Visit the slice of the base which holds the end of each list, with the new
   * and obsolete rows of the list. `keys` are the first terms of the slices. */
  eachTerm(keys, visit) {
    const { table, frequencies, obsolete } = this;
    let slice = 0;
    for (const id of table.sorted()) {
      while (slice + 1 < keys.length && compareTerms(keys[slice + 1], 0, keys[slice + 1].length,
        table.names.raw, table.starts.get(id), table.starts.get(id + 1)) <= 0) slice++;
      visit(slice, frequencies.get(id), obsolete.get(id));
    }
  }
  /** Finish the current document. */
  finish(id) {
    const { postings, heads, row, places, fields } = this, doc = this.documents.length;
    for (let place = 1; place <= this.used; place++) {
      const term = row.get(place), at = 4 * place, { values } = fields;
      places.set(term, 0);
      postings.reserve(4);
      const start = postings.at;
      postings.at = postings.raw.writeUInt32LE(heads.get(term), start);
      postings.integer(doc);
      writeFields(postings, values[at], values[at + 1], values[at + 2], values[at + 3]);
      heads.set(term, start); this.frequencies.add(term, 1);
    }
    this.rows += this.used; this.used = 0;
    this.documents.push({ id, length: this.length }); this.length = 0;
  }
}
/** The batch as the last input of a merge. */
class BatchSource {
  constructor(batch) {
    this.batch = batch; this.key = new ByteWriter(256); this.ended = false; this.used = 0; this.revision = Infinity;
    this.order = batch.table.sorted();
  }
  next() {
    this.ended = this.used === this.order.length;
    if (this.ended) return;
    const { table } = this.batch, id = this.id = this.order[this.used++];
    this.key.at = 0; this.key.copy(table.names.raw, table.starts.get(id), table.starts.get(id + 1));
    this.obsolete = this.batch.obsolete.get(id); this.df = this.batch.frequencies.get(id);
  }
  copy(writer) {
    const { batch, id, df } = this, { raw } = batch.postings;
    if (!this.starts || this.starts.length < df) this.starts = new Uint32Array(2 * df);
    for (let i = df, at = batch.heads.get(id); at; at = raw.readUInt32LE(at)) this.starts[--i] = at;
    if (df > ROWS) return this.copyBlocks(writer);
    this.rows(writer.list, 0, df);
    return 0;
  }
  async copyBlocks(writer) {
    for (let from = 0; from < this.df; from += ROWS) {
      this.rows(writer.list, from, Math.min(this.df, from + ROWS));
      if (writer.list.page.at >= TARGET) await writer.endBlocks();
    }
    return 0;
  }
  rows(list, from, end) {
    const { batch } = this, { raw } = batch.postings, input = new ByteReader(raw);
    for (let i = from; i < end; i++) {
      input.at = this.starts[i] + 4;
      const doc = input.integer(), start = input.at;
      skipFields(input);
      list.add(batch.first + doc, raw, start, input.at);
    }
  }
}
/** Reads one input's pages in file order through a single buffered range. */
class Range {
  constructor(source) { this.source = source; this.from = 0; this.bytes = Buffer.alloc(0); }
  async page(page) {
    const { source } = this, { directory } = source, at = directory.offset(page), size = directory.size(page);
    if (at < this.from || at + size > this.from + this.bytes.length) {
      const end = directory.offset(directory.pages);
      this.bytes = await source.read(at, Math.max(size, Math.min(SPAN, end - at))); this.from = at;
    }
    return decodePage(this.bytes.subarray(at - this.from, at - this.from + size), page, source.manifest.documents);
  }
}
/** A stored run as an input of a merge. Rows of `dead` ordinals are left out. */
export class RunSource {
  constructor(manifest, revision, store, stats, dead) {
    this.manifest = manifest; this.revision = revision; this.store = store; this.stats = stats; this.dead = dead;
    this.key = new ByteWriter(256); this.ended = false;
    this.termPage = 0; this.input = new ByteReader(Buffer.alloc(0)); this.end = 0;
    this.blockNumber = -1; this.block = undefined;
  }
  async read(from, size) {
    this.stats.readCalls++; this.stats.readBytes += size;
    return readBuffer(await this.store.read(this.manifest.generation, RUN_STREAM, from, size));
  }
  /** Begin with the page which can hold the term `from`. */
  async open(from) {
    const { bytes, trailer } = this.manifest.delta, start = bytes <= SPAN ? 0 : bytes - trailer;
    const wire = await this.read(start, bytes - start);
    Object.assign(this, decodeTrailer(wire.subarray(bytes - trailer - start), this.manifest));
    this.directory = new Directory(this.directory);
    this.pages = new Range(this); this.blocks = new Range(this);
    if (!start) { this.pages.bytes = this.blocks.bytes = wire; }
    if (from) this.termPage = Math.max(0, this.directory.find(Buffer.from(from)));
  }
  /** Visit the lengths and JSON identities of the new documents from an ordinal. */
  async documents(from, visit) {
    const { first, documents } = this.manifest;
    for (let row = Math.max(0, from - first); row < documents;) {
      const page = Math.floor(row / DOCUMENTS), raw = await this.pages.page(page), end = Math.min(documents, (page + 1) * DOCUMENTS);
      for (; row < end; row++) {
        const pending = visit(first + row, this.lengths[row], identityAt(raw, row % DOCUMENTS));
        if (pending) await pending;
      }
    }
  }
  next() {
    if (this.end) { this.input.at = this.end; this.end = 0; }
    if (this.input.at === this.input.raw.length) return this.nextPage();
    this.enter();
  }
  async nextPage() {
    this.ended = this.termPage === this.directory.terms;
    if (this.ended) return;
    this.input = new ByteReader(await this.pages.page(this.directory.termPage(this.termPage++)));
    this.enter();
  }
  enter() {
    const { input, key } = this;
    key.at = input.integer();
    const size = input.integer(), bytes = input.integer();
    key.copy(input.raw, input.at, input.at + size); input.at += size;
    this.end = input.at + bytes;
    const first = input.integer();
    this.df = Math.floor(first / 2); this.obsolete = first % 2 ? input.integer() : 0;
  }
  /** Add the kept rows to the list of the writer and return the number of dropped ones. */
  copy(writer) {
    if (this.df > ROWS) return this.copyBlocks(writer);
    return this.rows(writer.list, this.input, this.df);
  }
  async copyBlocks(writer) {
    const blocks = Math.ceil(this.df / ROWS), table = blockTable(this.input.raw, this.input.at, blocks);
    const { basis } = this.manifest, average = basis.totalTokens / basis.documents, bound = { unit: 0, weighted: 0, average };
    let dropped = 0;
    for (let i = 0; i < blocks; i++) {
      const at = BLOCK_WORDS * i, page = table[at];
      if (page !== this.blockNumber) {
        this.block = await this.blocks.page(this.directory.blockPage(page)); this.blockNumber = page;
      }
      bounds[0] = table[at + 5]; bounds[1] = table[at + 6]; bound.unit = words[0]; bound.weighted = words[1];
      dropped += this.rows(writer.list, new ByteReader(this.block, table[at + 1]), Math.min(ROWS, this.df - ROWS * i), bound);
      if (writer.list.page.at >= TARGET) await writer.endBlocks();
    }
    return dropped;
  }
  rows(list, input, rows, bound) {
    const { dead } = this;
    let doc = 0, dropped = 0;
    for (let i = 0; i < rows; i++) {
      doc += input.integer();
      const from = input.at;
      skipFields(input);
      if (dead?.has(doc)) dropped++; else list.add(doc, input.raw, from, input.at, bound);
    }
    return dropped;
  }
}

/** Builds pages and appends them to the stream in large writes. */
class RunWriter {
  constructor(sink, generation, check, first) {
    this.sink = sink; this.generation = generation; this.check = check;
    this.at = 0; this.pending = []; this.pendingBytes = 0;
    this.directory = new ByteWriter(); this.first = first; this.lengths = [];
    this.tokens = 0; this.terms = 0; this.postings = 0; this.obsolete = 0;
    this.page = new ByteWriter();
    this.previous = new ByteWriter(256); this.firstTerm = new ByteWriter(256);
  }
  async write(bytes) {
    this.pending.push(bytes); this.pendingBytes += bytes.length;
    if (this.pendingBytes >= SPAN) await this.flush();
  }
  async flush() {
    const bytes = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending);
    this.check();
    await this.sink.write(this.generation, RUN_STREAM, this.at, bytes);
    this.check();
    this.at += bytes.length; this.pending = []; this.pendingBytes = 0;
  }
  async endPage(page, term) {
    const bytes = deflate(page.used());
    page.at = 0;
    this.directory.integer(bytes.length); this.directory.integer(term ? term.at + 1 : 0);
    if (term) this.directory.copy(term.raw, 0, term.at);
    await this.write(bytes);
  }
  /** Add the next document. Returns a promise only to write a page. */
  document(length, id, size) {
    const { page, lengths } = this;
    page.integer(size); page.copy(id, 0, size);
    this.tokens += length; lengths.push(length);
    if (lengths.length % DOCUMENTS === 0) return this.endPage(page);
  }
  endDocuments() { if (this.lengths.length % DOCUMENTS) return this.endPage(this.page); }
  /** Store the collected list and the count of obsolete rows, if any. */
  term(key, obsolete) {
    const { page, previous, list } = this;
    if (!list.df && !obsolete) return;
    const table = list.end(obsolete);
    let shared = 0;
    if (page.at) while (shared < key.at && shared < previous.at && key.raw[shared] === previous.raw[shared]) shared++;
    else { this.firstTerm.at = 0; this.firstTerm.copy(key.raw, 0, key.at); }
    page.integer(shared); page.integer(key.at - shared); page.integer(table.at);
    page.copy(key.raw, shared, key.at); page.copy(table.raw, 0, table.at);
    previous.at = 0; previous.copy(key.raw, 0, key.at);
    this.terms++; this.postings += list.df; this.obsolete += obsolete; list.clear();
    if (page.at >= TARGET) return this.endPage(page, this.firstTerm);
  }
  async endBlocks() { await this.endPage(this.list.page); this.list.pages++; }
  async finish(removed) {
    if (this.list.page.at) await this.endBlocks();
    if (this.page.at) await this.endPage(this.page, this.firstTerm);
    const lengths = new ByteWriter(), ordinals = new ByteWriter();
    for (const length of this.lengths) lengths.integer(length);
    for (let i = 0; i < removed.length; i++) ordinals.integer(removed[i] - (i ? removed[i - 1] : 0));
    const parts = [deflate(lengths.used()), deflate(ordinals.used()), deflate(this.directory.used())], sizes = Buffer.alloc(8);
    sizes.writeUInt32LE(parts[0].length, 0); sizes.writeUInt32LE(parts[1].length, 4);
    const trailer = Buffer.concat([sizes, ...parts]);
    // The directory holds page offsets as 32-bit numbers in memory.
    if (this.at + this.pendingBytes > 0xffffffff) throw new Error('A run exceeds 4 GiB. Apply the changes in smaller updates');
    this.pending.push(trailer);
    await this.flush();
    return { bytes: this.at, trailer: trailer.length, sha256: createHash('sha256').update(trailer).digest('hex') };
  }
}
/** The posting list being written. Lists above 256 rows move to block pages.
 * `length` returns the length of an ordinal, or nothing if it is not at hand. */
class PostingList {
  constructor(average, length) {
    this.average = average; this.length = length; this.fields = { counts: new Uint32Array(2), masks: new Uint16Array(2) };
    this.input = new ByteReader(Buffer.alloc(0));
    this.page = new ByteWriter(); this.pages = 0; this.wide = false;
    this.rows = new ByteWriter(); this.table = new ByteWriter(); this.record = new ByteWriter(); this.clear();
  }
  clear() { this.df = 0; this.last = 0; this.rows.at = this.table.at = 0; this.unit = this.weighted = 0; }
  add(doc, raw, from, to, bound) {
    if (this.df && this.df % ROWS === 0) this.endBlock();
    if (this.df % ROWS === 0) { this.first = doc; this.last = 0; }
    this.rows.integer(doc - this.last); this.rows.copy(raw, from, to);
    this.last = doc; this.df++;
    if (this.wide) this.bound(doc, raw, from, bound);
  }
  /** Raise the bounds of the block to the row, or to those of its former block. */
  bound(doc, raw, from, former) {
    const length = this.length(doc);
    if (length === undefined) {
      const stretch = former ? Math.max(1, this.average / former.average) * MARGIN : Infinity;
      this.unit = Math.max(this.unit, former ? former.unit * stretch : Infinity);
      this.weighted = Math.max(this.weighted, former ? former.weighted * stretch : Infinity);
      return;
    }
    const { input, fields } = this;
    input.raw = raw; input.at = from;
    readFields(input, fields.counts, fields.masks, 0);
    const [title, body] = fields.counts, scale = lengthNormalization(length, this.average);
    this.unit = Math.max(this.unit, (title + body) / scale); this.weighted = Math.max(this.weighted, (3 * title + body) / scale);
  }
  endBlock() {
    const { rows, page, table } = this;
    table.integer(this.pages); table.integer(page.at); table.integer(rows.at);
    table.integer(this.first); table.integer(this.last - this.first);
    words[0] = roundUp(this.unit); words[1] = roundUp(this.weighted); this.unit = this.weighted = 0;
    table.reserve(8); table.raw.writeUInt32LE(bounds[0], table.at); table.raw.writeUInt32LE(bounds[1], table.at + 4); table.at += 8;
    page.copy(rows.raw, 0, rows.at); rows.at = 0;
  }
  end(obsolete) {
    const { record } = this;
    record.at = 0; record.integer(2 * this.df + Number(obsolete > 0));
    if (obsolete) record.integer(obsolete);
    if (this.df > ROWS) this.endBlock();
    const from = this.df > ROWS ? this.table : this.rows;
    record.copy(from.raw, 0, from.at);
    return record;
  }
}
const compareKeys = (a, b) => compareTerms(a.raw, 0, a.at, b.raw, 0, b.at);
/** Write every term of the sources in order, with its rows and the count of
 * obsolete ones that older lists still hold. A slice of the base has absorbed the
 * runs up to its revision, so its terms leave these out. */
async function mergeTerms(sources, slices, writer, stats) {
  const { list } = writer, key = new ByteWriter(256);
  let slice = 0;
  for (;;) {
    let least;
    for (const source of sources) if (!source.ended && (!least || compareKeys(source.key, least.key) < 0)) least = source;
    if (!least) break;
    key.at = 0; key.copy(least.key.raw, 0, least.key.at);
    while (slice + 1 < slices.length && compareTerms(slices[slice + 1].key, 0, slices[slice + 1].key.length, key.raw, 0, key.at) <= 0) slice++;
    const absorbed = slices.length ? slices[slice].revision : 0;
    let lost = 0, obsolete = 0, rows = 0;
    for (const source of sources) if (!source.ended && source.revision > absorbed && !compareKeys(source.key, key)) rows += source.df;
    list.wide = rows > ROWS;
    for (const source of sources) {
      if (source.ended || compareKeys(source.key, key)) continue;
      stats.inputPostingRows += source.df;
      if (source.revision > absorbed) {
        obsolete += source.obsolete;
        const count = source.copy(writer);
        lost += typeof count === 'number' ? count : await count;
        if (list.page.at >= TARGET) await writer.endBlocks();
      }
      const pending = source.next();
      if (pending) await pending;
    }
    const pending = writer.term(key, obsolete - lost);
    if (pending) await pending;
  }
}

/** The distinct ordinals of sorted lists, in order. */
export function mergeOrdinals(lists) {
  const all = new Uint32Array(lists.reduce((sum, list) => sum + list.length, 0));
  let at = 0;
  for (const list of lists) { all.set(list, at); at += list.length; }
  return all.sort();
}

/**
 * Merge runs and then a batch into one new run. Parts are runs of the same
 * update. Every merge covers the newest runs of the snapshot, so the obsolete
 * rows it drops are counted in its inputs.
 * `inputs` have a `revision` and a `manifest`, `slices` a `revision` and the `key` of their first term, and `dead` tells which of their rows are obsolete.
 * Documents before the ordinal `from`, and removals up to the revision `settled`, are already in the base.
 */
export async function writeRun({ inputs = [], store, parts = [], partStore, batch, removed = [], dead, from = 0, settled = 0,
  slices = [], length = () => undefined, basis, generation, sink, check }) {
  const stats = { inputDocuments: batch.documents.length, outputDocuments: 0, inputPostingRows: 0, outputPostingRows: 0,
    readCalls: 0, readBytes: 0 };
  const sources = [], checked = store => ({ async read(...range) {
    const bytes = await store.read(...range);
    check();
    return bytes;
  } });
  for (const { manifest, revision } of inputs) sources.push(new RunSource(manifest, revision, checked(store), stats, dead));
  for (const manifest of parts) sources.push(new RunSource(manifest, Infinity, checked(partStore), stats));
  for (const source of sources) { check(); await source.open(); }
  const first = Math.max(from, sources[0]?.manifest.first ?? batch.first), writer = new RunWriter(sink, generation, check, first);
  for (const source of sources) {
    check(); stats.inputDocuments += source.manifest.documents;
    await source.documents(first, (ordinal, size, id) =>
      writer.document(size, id, source.dead?.has(ordinal) ? 0 : id.length));
  }
  for (const { id, length: size } of batch.documents) {
    const bytes = Buffer.from(JSON.stringify(id)), pending = writer.document(size, bytes, bytes.length);
    if (pending) await pending;
  }
  await writer.endDocuments();
  writer.list = new PostingList(basis.totalTokens / basis.documents,
    ordinal => ordinal >= first ? writer.lengths[ordinal - first] : length(ordinal));
  sources.push(new BatchSource(batch));
  for (const source of sources) await source.next();
  await mergeTerms(sources, slices, writer, stats);
  const all = mergeOrdinals([...sources.filter(source => source.revision > settled && source.removed).map(source => source.removed), removed]);
  const delta = await writer.finish(all);
  stats.outputDocuments = writer.lengths.length; stats.outputPostingRows = writer.postings;
  return { manifest: { generation, first, documents: stats.outputDocuments, removed: all.length,
    rows: writer.postings + writer.obsolete, basis, delta }, stats };
}

/** Scratch runs of an update which exceeds its memory budget. */
export class RunParts {
  constructor(scratchDirectory, basis, fanIn, check) {
    validateSpillOptions({ fanIn });
    this.scratchDirectory = scratchDirectory; this.basis = basis; this.fanIn = fanIn; this.check = check;
    this.runs = []; this.levels = []; this.used = 0; this.directory = undefined; this.fs = undefined;
    const file = generation => join(this.directory, generation);
    this.store = {
      read: async (generation, stream, offset, length) => {
        const handle = await this.fs.open(file(generation));
        try {
          const bytes = Buffer.allocUnsafeSlow(length);
          for (let at = 0; at < length;) {
            const { bytesRead } = await handle.read(bytes, at, length - at, offset + at);
            if (!bytesRead) throw new Error('Truncated scratch run');
            at += bytesRead;
          }
          return bytes;
        } finally { await handle.close(); }
      },
      write: (generation, stream, offset, bytes) => this.fs.appendFile(file(generation), bytes),
    };
  }
  async add(batch) {
    if (!this.directory) {
      this.fs = await import('node:fs/promises');
      await this.fs.mkdir(this.scratchDirectory, { recursive: true });
      this.directory = await this.fs.mkdtemp(join(this.scratchDirectory, 'fulltext-update-'));
    }
    await this.write([], batch, 0);
    // Merge equal levels, so the final merge keeps a bounded number of inputs.
    for (let level = 0; this.levels.filter(value => value === level).length === this.fanIn; level++) {
      const parts = this.runs.splice(-this.fanIn);
      this.levels.length -= this.fanIn;
      await this.write(parts, new RunBatch(0), level + 1);
      for (const { generation } of parts) await this.fs.rm(join(this.directory, generation));
    }
  }
  async write(parts, batch, level) {
    const { manifest } = await writeRun({ parts, partStore: this.store, batch, basis: this.basis,
      generation: 'part-' + this.used++, sink: this.store, check: this.check });
    this.runs.push(manifest); this.levels.push(level);
  }
  async close() { if (this.directory) await this.fs.rm(this.directory, { recursive: true, force: true }); }
}
