import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { buildFullTextIndexRuntime, upload } from './build-index.mjs';
import { fileByteStore, finishCleanup, writeAll } from './paged-storage.mjs';
import { DocumentWriter, PagedIndexWriter } from './paged-build.mjs';
import { ReorderingBudget, ReorderingInputs, ReorderingFiles } from './reordering-build-io.mjs';
import { NativeReorderingSource } from './reordering-native-build-source.mjs';
import { INPUT_FILES, inspectSource } from './repack-remapped-index.mjs';
import { writePackets, TermPlan } from './packet-build.mjs';
import { PacketModel, modelStream } from './packet-model.mjs';
import { PageCache, readBuffer } from './query-pages.mjs';
import { RunReader, RunLists, RunSource } from './delta.mjs';
import { ShortLists } from './packet.mjs';
import { newStats } from './paged-compact.mjs';
import {
  SLICE_STREAMS, SliceReader, ReadWindows, adjustment, sliceBytes, sliceModels, sliceStream,
  alignOrdinal, extentsEnd, readDead, EXTENT_GROUP,
} from './extents.mjs';
import { identityRows } from './compact-original-identities.mjs';
import { LengthPages, createExtent, mergeExtents, writeDead } from './extent-build.mjs';

const ROWS = 256, CACHE_BYTES = 2 * 1024 * 1024, MODELS = 8;
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

// ---- Slices ----

/** One slice being written: native lists in scratch, then packets. */
class SliceWriter {
  constructor(context, id) {
    this.context = context; this.id = id; this.directory = join(context.owned, 'slice-' + id);
    new DocumentWriter(this.directory).finish();
    this.writer = new PagedIndexWriter(this.directory, { positions: 'residues', analyzer: context.analyzer, compressPostings: false,
      documents: context.documents, totalTokens: context.totalTokens }, context.length);
    // The encoded rows of the current block, after room for their number.
    this.page = Buffer.allocUnsafeSlow(2 + 25 * ROWS); this.at = 2; this.rows = this.first = this.last = 0;
    this.total = this.positions = 0; this.raw = this.group = this.largest = 1; this.blocks = 0;
  }
  get bytes() { return this.writer.postingOffset; }
  row(term, doc, title, titleMask, body, bodyMask) {
    if (!this.rows) { this.first = doc; this.last = 0; }
    this.integer(doc - this.last); this.last = doc;
    this.integer(title); if (title) this.integer(titleMask);
    this.integer(body); if (body) this.integer(bodyMask);
    this.positions += title + body; this.total++;
    if (++this.rows === ROWS) this.flush(term);
  }
  integer(value) {
    while (value >= 128) { this.page[this.at++] = value % 128 | 128; value = Math.floor(value / 128); }
    this.page[this.at++] = value;
  }
  flush(term) {
    const { rows, page, writer } = this;
    if (!rows) return;
    let start = 1;
    if (rows < 128) page[1] = rows;
    else { page[0] = rows % 128 | 128; page[1] = rows >>> 7; start = 0; }
    const encoded = { page: Buffer.from(page.subarray(start, this.at)), rawBytes: this.at - start };
    this.raw = Math.max(this.raw, encoded.rawBytes);
    this.group += encoded.rawBytes; this.largest = Math.max(this.largest, this.group);
    if (++this.blocks % 128 === 0) this.group = 0;
    if (term !== writer.term) writer.startTerm(term);
    writer.addPage(this.first, this.last, rows, encoded);
    this.rows = 0; this.at = 2;
  }
  async finish() {
    const { context, directory, id } = this, { budget, check, generation, output, length } = context;
    const source = this.writer.finish();
    this.writer = undefined;
    const limits = { maximumInputRawBytes: this.raw, maximumInputGroupBytes: this.largest }, paths = {};
    for (const [name, file] of Object.entries(INPUT_FILES)) paths[name] = join(directory, file);
    const inputs = new ReorderingInputs(paths, Math.max(65536, limits.maximumInputGroupBytes)), final = join(directory, 'final');
    let reader, files, packed, pins, failed = false;
    try {
      const plan = new TermPlan(), { expected, proof } = await inspectSource(inputs, source, check, plan);
      expected.positions = this.positions;
      reader = new NativeReorderingSource(inputs, source, proof, expected, limits, check);
      files = new ReorderingFiles(final, Object.keys(SLICE_STREAMS), budget);
      packed = await writePackets({ reader, length, files, workspaceDirectory: directory, check, budget, plan, models: context.models });
      pins = files.pins(); files.finish();
    } catch (error) { failed = true; throw error; }
    finally { finishCleanup([() => files?.close(), () => reader?.close(), () => inputs.close()], failed); }
    await upload(final, Object.keys(SLICE_STREAMS), pins, generation, output, check, stream => sliceStream(id, SLICE_STREAMS[stream]));
    await rm(directory, { recursive: true });
    const { model } = packed;
    if (!model.stored) {
      const wire = model.wire();
      model.stored = { generation, id, bytes: wire.length };
      context.models.push(model);
      check();
      await output.write(generation, modelStream(id), 0, wire);
    }
    const slice = { generation, id, documents: source.documents, totalTokens: source.totalTokens,
      vocabulary: source.vocabulary, blocks: source.blocks, weight: source.files['postings.bin'], packet: packed.packet, model: model.stored };
    for (const [stream, part] of Object.entries(SLICE_STREAMS)) slice[part] = pins[stream];
    return { slice, rows: this.total };
  }
  close() { this.writer?.close(); }
}
/** Reads one list after another, in blocks of `count` rows which are overwritten.
 * The methods return a promise only if they have to read. */
class ListReader {
  constructor(source) { this.source = source; this.count = 0; }
  open(term) {
    if (term.blocks > 1) return this.start(term);
    const { reader, stats, signal } = this.source;
    const lists = this.lists ??= term.list ? new RunLists() : new ShortLists(reader, stats, signal);
    this.docs = lists.docs; this.counts = lists.counts; this.masks = lists.masks; this.count = term.df;
    return lists.read(term);
  }
  /** Continue with the next block, or with no rows after the last. */
  next() {
    this.count = 0;
    if (this.cursor) return this.advance();
  }
  async start(term) {
    const { reader, stats, signal } = this.source;
    this.query = reader.beginQuery(); this.cursor = reader.createCursor(term, stats, this.query, signal);
    try { await this.cursor.initialize(); await this.load(); }
    catch (error) { await this.close(); throw error; }
  }
  async advance() {
    const { cursor } = this;
    try {
      cursor.row = cursor.block.docs.length - 1;
      await cursor.next(); await this.load();
    } catch (error) { await this.close(); throw error; }
  }
  async load() {
    const { cursor } = this;
    if (cursor.doc === Infinity) return this.close();
    await cursor.load(); await cursor.loadPositions();
    this.docs = cursor.block.docs; this.counts = cursor.block.counts; this.masks = cursor.masks; this.count = this.docs.length;
  }
  async close() {
    const { query } = this;
    this.cursor = this.query = undefined; this.count = 0;
    await this.source.reader.finishQuery(query);
  }
}
/** Visits the terms of the slices of a base in order. `wanted` returns the least
 * term of interest; most others before it are skipped. */
class BaseTerms {
  constructor(sources, check, wanted) {
    this.sources = sources; this.check = check; this.wanted = wanted;
    this.slice = -1; this.group = []; this.at = 0; this.term = undefined;
  }
  /** Returns a promise only if another group is needed. */
  next() {
    if (++this.at < this.group.length) this.term = this.group[this.at];
    else return this.load();
  }
  async load() {
    for (;;) {
      const loaded = await this.groups?.next();
      if (loaded && !loaded.done) { this.group = loaded.value; this.at = 0; this.term = this.group[0]; return; }
      if (++this.slice >= this.sources.length) { this.term = undefined; return; }
      this.source = this.sources[this.slice]; this.list = new ListReader(this.source);
      this.groups = this.source.reader.metadata.termGroups(this.source.stats, this.check, this.wanted);
    }
  }
}
/** Merge consecutive slices, less their dead rows, with the newer rows of runs.
 * Every ordinal of a run follows those of the base, so its rows continue a list.
 * A new slice starts after `cut` bytes of lists, within a long one if need be. */
async function writeSlices(options, { parts, runs, until, dead, cut, count }) {
  const { check, stats, lengths, revision } = options, written = [], heads = [];
  const context = { ...options, length: ordinal => lengths.at(ordinal) };
  const base = new BaseTerms(parts.map(({ source }) => source), check);
  await base.next();
  const { first: from, ordinal: start } = parts[0];
  // Terms whose rows here are all gone can still correct the counts of other parts of their lists.
  const adjusted = parts.flatMap(({ adjust = [] }) => adjust.map(([term]) => term)).sort((a, b) => a < b ? -1 : Number(a > b));
  let writer = new SliceWriter(context, 0), head = { first: from, ordinal: start }, adjust = [], work = 0, tail = 0, nextAdjusted = 0;
  const end = async () => {
    const { slice, rows } = await writer.finish();
    written.push({ ...head, revision, rows, ...adjust.length ? { adjust } : {}, slice }); adjust = [];
  };
  try {
    for (const { reader, revision, stats, signal } of runs) {
      const terms = reader.metadata.terms(stats, check, from);
      heads.push({ revision, terms, list: new ListReader({ reader, stats, signal }), term: (await terms.next()).value });
    }
    for (;;) {
      let term = base.term?.term;
      for (const { term: next } of heads) if (next && (until === undefined || next.term < until) &&
        (term === undefined || next.term < term)) term = next.term;
      if (nextAdjusted < adjusted.length && (term === undefined || adjusted[nextAdjusted] < term)) term = adjusted[nextAdjusted];
      if (term === undefined) break;
      while (adjusted[nextAdjusted] === term) nextAdjusted++;
      check();
      // Without rows there is nothing to cut, only counts to correct.
      if (writer.bytes && writer.bytes >= cut && (written.length + 1 < count || writer.bytes >= 1.5 * cut)) {
        await end();
        writer = new SliceWriter(context, written.length); head = { first: term };
      }
      // The old slice which held the end of the list tells which runs it lacks.
      while (tail + 1 < parts.length && parts[tail + 1].first <= term) tail++;
      let before = 0, after = 0;
      const add = async list => {
        const { docs, counts, masks, count } = list;
        for (let i = 0; i < count; i++) {
          const doc = docs[i];
          if (dead.has(doc)) continue;
          if (!writer.rows && after && writer.bytes >= 1.5 * cut) {
            await end();
            writer = new SliceWriter(context, written.length); head = { first: term, ordinal: doc };
          }
          // The codecs take known lengths without waiting.
          const length = lengths.get(doc);
          if (length instanceof Promise) await length;
          writer.row(term, doc, counts[2 * i], masks[2 * i], counts[2 * i + 1], masks[2 * i + 1]); after++;
        }
      };
      const read = async (list, entry) => {
        let reading = list.open(entry);
        if (reading) await reading;
        while (list.count) {
          await add(list);
          reading = list.next();
          if (reading) await reading;
        }
        stats.inputPostingRows += entry.df;
      };
      while (base.term?.term === term) {
        before += base.term.df; await read(base.list, base.term);
        const pending = base.next();
        if (pending) await pending;
      }
      for (let i = tail; i >= 0 && (i === tail || parts[i + 1].first === term); i--) before += adjustment(parts[i], term);
      // The rows of a list which goes on in the next slice are added there.
      for (const head of heads) if (head.term?.term === term) {
        if (head.revision > parts[tail].revision && term !== until) {
          before += head.term.df - head.term.obsolete; await read(head.list, head.term);
        }
        head.term = (await head.terms.next()).value;
      }
      writer.flush(term);
      // Other parts of the list still count these rows, or lack them.
      if (before !== after) adjust.push([term, before - after]);
      stats.outputPostingRows += after;
      if ((++work & 255) === 0) await nextTurn();
    }
    await end();
    return written;
  } catch (error) { writer.close(); throw error; }
}

// ---- Steps ----

async function withScratch(options, output, run) {
  const check = () => options.signal?.throwIfAborted();
  check(); await mkdir(options.scratchDirectory, { recursive: true });
  const owned = await mkdtemp(join(options.scratchDirectory, 'fulltext-slices-'));
  let failed = false;
  try {
    return await run({ owned, check, output, generation: options.generation, signal: options.signal,
      budget: new ReorderingBudget(options.reorderingBytes),
      stats: { inputPostingRows: 0, outputPostingRows: 0, readCalls: 0, readBytes: 0 } });
  } catch (error) { failed = true; throw error; }
  finally {
    try { await rm(owned, { recursive: true, force: true }); } catch (error) { if (!failed) throw error; }
  }
}
/** Lengths as the readers of slices expect them. */
const lengthReader = lengths => ({
  denseLengths: lengths,
  metadata: { async document(ordinal) { return { length: await lengths.get(ordinal) }; } },
  bytes: { async documentPage(number) { await lengths.get(number * 512); return number * 512; },
    documentLength: (first, at) => lengths.at(first + at / 16), documentPageBackingBytes: () => 0 },
});

/** Build a base from source rows. The postings are first written as one index in scratch. */
export function createBaseRuntime(input, options, output) {
  return withScratch(options, output, async context => {
    const { owned, check, generation, stats } = context, directory = join(owned, 'whole');
    await mkdir(directory);
    const files = new Map();
    let whole, lengths, failed = false;
    try {
      whole = await buildFullTextIndexRuntime(input, { ...options, generation, scratchDirectory: owned, sortIds: true }, {
        async write(_, stream, offset, bytes) {
          if (!files.has(stream)) files.set(stream, openSync(join(directory, stream), 'w'));
          writeAll(files.get(stream), readBuffer(bytes), offset);
        },
      });
    } catch (error) { failed = true; throw error; }
    finally { finishCleanup(Array.from(files.values(), fd => () => closeSync(fd)), failed); }
    const local = fileByteStore(directory, [...files.keys()]);
    try {
      const store = { read: (_, stream, offset, length) => local.read(stream, offset, length) };
      const { source, layout } = whole, { analyzer, documents, totalTokens } = source;
      const extents = documents ? [(await createExtent(context, store, { generation, stored: layout.remappedDocuments })).extent] : [];
      lengths = new LengthPages([{ generation, first: 0, stored: layout.remappedDocuments }], store, owned, check);
      const stream = Object.fromEntries(Object.entries(SLICE_STREAMS).map(([name, part]) => [sliceStream(0, part), name]));
      const slice = { generation, id: 0, documents, totalTokens, vocabulary: source.vocabulary,
        blocks: source.blocks, packet: layout.packet, pages: layout.payload, directory: layout.directory,
        heads: layout.streams.heads, positions: layout.streams.positions };
      // This slice has its model in `postings.heads`. These reads return memory of their own, so it stays as it was read.
      const reader = new SliceReader(slice, { read: (_, name, offset, length) => local.read(stream[name], offset, length) },
        new PageCache(CACHE_BYTES), lengthReader(lengths), new ReadWindows());
      const weight = source.files['postings.bin'], count = Math.max(1, Math.round(sliceBytes(slice) / options.sliceBytes));
      const slices = await writeSlices({ ...context, documents, lengths, analyzer, totalTokens, models: [], revision: 0 },
        { parts: [{ first: '', revision: 0, source: { reader, stats: newStats() } }], runs: [], dead: new Set(), cut: weight / count, count });
      return { analyzer, documents, totalTokens, ordinals: alignOrdinal(documents), extents, slices, stats };
    } catch (error) { failed = true; throw error; }
    finally { finishCleanup([() => lengths?.close(), () => local.close()], failed); }
  });
}

/** The runs which a step moves into the base, and the ordinals dead by then. */
async function openSeal(root, reads) {
  const { base, segments, next } = root, sealed = segments.filter(({ revision }) => revision <= next.revision);
  return { sealed, dead: await readDead(reads, base.dead) };
}
/** Replace some slices by ones without their obsolete rows, with their rows of the sealed runs. */
async function sliceStep(context, root, store, options) {
  const { check, stats, signal } = context, { base, next } = root, { analyzer, slices } = base;
  const reads = counted(store, stats, check), { sealed, dead } = await openSeal(root, reads), cache = new PageCache(CACHE_BYTES);
  const lengths = new LengthPages(base.extents, reads, context.owned, check), runs = [];
  try {
    for (const { manifest, revision } of sealed) {
      const reader = await new RunReader(manifest, reads, cache).open(newStats());
      dead.addAll(reader.removed); lengths.addTail(manifest.first, reader.lengths);
      runs.push({ reader, revision, stats: newStats(), signal });
    }
    const known = lengthReader(lengths), windows = new ReadWindows(), end = next.slice + next.pending.length;
    let bytes = 0, weight = 0;
    const parts = slices.slice(next.slice, end).map(({ slice, ...part }, i) => {
      bytes += sliceBytes(slice) + 3 * next.pending[i]; weight += slice.weight + 6 * next.pending[i];
      return { ...part, source: { stats: newStats(), signal, reader: new SliceReader(slice, reads, cache, known, windows) } };
    });
    // Tables of the nearest slices suit most lists.
    const models = [], near = slices.map((entry, i) => ({ entry, away: Math.abs(i - next.slice) })).sort((a, b) => a.away - b.away);
    for (const ref of sliceModels(near.map(({ entry }) => entry)).slice(0, MODELS)) models.push(await PacketModel.read(reads, ref));
    const count = Math.max(1, Math.round(bytes / base.sliceBytes)), last = sealed[sealed.length - 1]?.manifest;
    const documents = last ? last.first + last.documents : root.ordinals;
    const written = await writeSlices({ ...context, documents, lengths, analyzer, models, revision: next.revision,
      totalTokens: Math.max(1, Math.round(root.documents ? root.totalTokens / root.documents * documents : documents)) },
      { parts, runs, until: slices[end]?.first, dead, cut: weight / count, count });
    return { slices: { at: next.slice, count: parts.length, written }, stats };
  } finally { lengths.close(); }
}
/** Move the documents of the sealed runs into an extent, except those of the last
 * incomplete group. Smaller extents join it, so that there are few. */
async function documentStep(context, root, store) {
  const { check, stats, generation, output } = context, { base, next } = root, { extents } = base;
  const reads = counted(store, stats, check), { sealed, dead } = await openSeal(root, reads);
  const from = extentsEnd(extents), sources = [];
  for (const { manifest, revision } of sealed) {
    const source = new RunSource(manifest, revision, reads, { readCalls: 0, readBytes: 0 });
    await source.open(); dead.addAll(source.removed); sources.push(source);
  }
  const last = sealed[sealed.length - 1]?.manifest, reached = last ? last.first + last.documents : from;
  const start = alignOrdinal(from), end = Math.max(from, Math.floor(reached / EXTENT_GROUP) * EXTENT_GROUP), grows = end > start;
  const fresh = [], added = grows ? new Uint32Array(end - start) : [];
  if (grows) for (const source of sources) await source.documents(start, (ordinal, length, id) => {
    if (ordinal >= end) return;
    added[ordinal - start] = length;
    if (!dead.has(ordinal)) fresh.push({ key: Buffer.from(id), length, ordinal });
  });
  let keep = extents.length;
  if (grows) for (let size = end - start; keep && extents[keep - 1].stored.documents < 4 * size;) size += extents[--keep].stored.documents;
  // An extent with many dead documents loses their identities.
  for (let i = 0; i < keep; i++) {
    const { first, stored } = extents[i], rows = identityRows(stored);
    const live = stored.documents - dead.count(first, first + stored.documents);
    if (rows > EXTENT_GROUP && rows - live >= rows / 4) keep = i;
  }
  const joined = extents.slice(keep), result = extents.slice(0, keep);
  if (grows || joined.length) {
    for (let i = keep; i < extents.length; i++) {
      const { first, stored } = extents[i], stop = extents[i + 1]?.first ?? (grows ? start : from);
      for (let ordinal = first + stored.documents; ordinal < stop; ordinal++) dead.add(ordinal);
    }
    fresh.sort((a, b) => Buffer.compare(a.key, b.key)); check();
    result.push(await mergeExtents(context, reads, { extents: joined, fresh, lengths: added, end: grows ? end : from, dead }));
  }
  check();
  return { documents: { revision: next.revision, extents: result, dead: await writeDead(dead, generation, output) }, stats };
}
/** Run the step which an index has scheduled. */
export const compactRuntime = (root, store, options, output) => withScratch(options, output, context =>
  root.next.slice === undefined ? documentStep(context, root, store) : sliceStep(context, root, store, options));
function counted(store, stats, check) {
  return { async read(generation, stream, offset, length, memory) {
    stats.readCalls++; stats.readBytes += length;
    const bytes = await store.read(generation, stream, offset, length, memory);
    check();
    return bytes;
  } };
}
