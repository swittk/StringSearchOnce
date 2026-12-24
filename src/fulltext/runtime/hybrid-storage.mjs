import { validatePacketManifest } from './packet-format.mjs';
import { readBuffer, PAGE_BYTES } from './query-pages.mjs';
import { CompactBytes, CompactMetadata } from './compact-storage.mjs';
import {
  HYBRID_GROUP_ROWS, HYBRID_FRAME_HEADER, HYBRID_RECORD_BYTES, SHORT_FRAME_TAG, SHORT_RECORD_BYTES,
  decodeHybridGroup, hybridAnchor,
} from './hybrid-descriptors.mjs';
import { SCORE_FILE, validateScoreManifest, validateScoreHeader, resolveScoreFrame } from './score-dictionary.mjs';
import { CompactTextReader, BlockCursor } from './paged-compact.mjs';
import { decodeHead, decodeSingleton, decodePositions } from './hybrid-codec.mjs';
import {
  BOUNDED_POSITION_FORMAT, BOUNDED_POSITION_TAG, createPositionBudget, indexedPositionLengths,
  decodeBoundedPositions,
} from './bounded-position-codec.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };

/** The shared immutable metadata container/cache retains its ownership rules.
 * Heads stay direct; optional positional pages use the same owned decode path. */
export class HybridBytes extends CompactBytes {
  constructor(store, manifest, cache) {
    super(store, manifest, cache);
    assert(manifest.integerBlock === 128 && manifest.postingRows === 256 &&
      manifest.blockGroupRows === HYBRID_GROUP_ROWS &&
      store.sizes['postings.heads'] === manifest.streams.heads.bytes &&
      store.sizes['postings.positions'] === manifest.streams.positions.bytes,
    'Hybrid stream contract differs');
    this.positionPages = positionPageRecord(manifest);
    this.postingSizes = store.sizes;
    if (this.positionPages) {
      this.files.set(POSITION_FILE, this.positionPages);
      this.postingSizes = { 'postings.heads': store.sizes['postings.heads'],
        'postings.positions': this.positionPages.decodedBytes };
    }
    validateScoreManifest(manifest.scores, manifest.blocks, store.sizes);
    validatePacketManifest(manifest);
    this.dictionaryTransport = { headersValidated: 0, pageRequests: 0, rowsResolved: 0,
      idFrames: 0, idBackingBytes: 0, maximumIdBackingBytes: 0, activeFrames: 0, peakActiveFrames: 0 };
    this.scoreHeaderValidated = false; this.scoreHeaderPending = undefined;
  }
  directFile(file) {
    return file === 'metadata.offsets' || file === 'postings.heads' ||
      (file === POSITION_FILE && !this.positionPages) || file === SCORE_FILE;
  }
  // Prefer page reuse when even a full scan of heads could fit in
  // half the page budget. Allow for cache keys and entry ownership.
  // This estimate never changes admission charges or reservations.
  preferHeadPages() {
    const pages = Math.ceil(this.store.sizes['postings.heads'] / PAGE_BYTES);
    return pages * (PAGE_BYTES + 512) <= this.cache.maxBytes / 2;
  }
  // Subsequent blocks of a short list normally reuse the same range.
  // Try that entry before constructing another key for the full page.
  listSpan(start, size, stats) {
    // Nonempty verified ranges have a safe last offset. Give them
    // negative addresses, separate from all ordinary page numbers.
    const recent = this.cache.recentSpan?.(this.scope, start, size);
    if (recent) { if (stats) stats.cacheHits++; return recent; }
    const key = this.scope + ':list-span:' + start + ':' + size;
    const hit = this.cache.get(key);
    if (hit) { if (stats) stats.cacheHits++; return hit; }
    const within = start % PAGE_BYTES;
    if (within + size <= PAGE_BYTES) {
      const full = this.cache.get(this.scope + ':postings.heads:' + Math.floor(start / PAGE_BYTES));
      if (full) {
        if (stats) stats.cacheHits++;
        assert(within + size <= full.length, 'Incomplete hybrid head range');
        return full.subarray(within, within + size);
      }
    }
    return this.readListSpan(key, start, size, stats, this.cacheEpoch, this.cache.epoch);
  }
  async readListSpan(key, start, size, stats, epoch, cacheEpoch) {
    const bytes = readBuffer(await this.store.read('postings.heads', start, size));
    assert(bytes.length === size, 'Incomplete hybrid head range');
    if (stats) { stats.readCalls++; stats.bytes += size; }
    if (epoch !== this.cacheEpoch || cacheEpoch !== this.cache.epoch) return bytes;
    const admitted = this.cache.admitSpan?.(key, bytes, this.scope, start);
    return admitted ?? this.cache.set(key, bytes, this.scope, -1 - start) ?? bytes;
  }
  headPage(number, stats) {
    const recent = this.cache.recentHead?.(this.scope, number);
    if (recent) { if (stats) stats.cacheHits++; return recent; }
    const prefix = this.scope + ':postings.heads:', key = prefix + number;
    const hit = this.cache.get(key);
    if (hit) { if (stats) stats.cacheHits++; return hit; }
    const next = prefix + (number + 1), start = number * PAGE_BYTES;
    const size = this.store.sizes['postings.heads'];
    const { cache } = this;
    if (start + PAGE_BYTES >= size || cache.maxBytes - cache.reservedBytes < 8 * PAGE_BYTES ||
        cache.get(next))
      return this.readDirectPage('postings.heads', number, stats, this.cacheEpoch, cache.epoch, key);
    return this.readHeadPair(start, Math.min(2 * PAGE_BYTES, size - start), key, next,
      stats, this.cacheEpoch, cache.epoch);
  }
  async readHeadPair(start, length, key, next, stats, epoch, cacheEpoch) {
    const bytes = readBuffer(await this.store.read('postings.heads', start, length));
    assert(bytes.length === length, 'Incomplete hybrid head range');
    if (stats) { stats.readCalls++; stats.bytes += bytes.length; }
    if (epoch !== this.cacheEpoch || cacheEpoch !== this.cache.epoch) return bytes.subarray(0, PAGE_BYTES);
    const number = start / PAGE_BYTES;
    const admitted = this.cache.admitHead?.(key, bytes, this.scope, number, next);
    if (admitted) return admitted;
    const first = bytes.subarray(0, PAGE_BYTES);
    this.cache.set(next, bytes.subarray(PAGE_BYTES), this.scope, number + 1);
    return this.cache.set(key, first, this.scope, number) ?? first;
  }
  postingFile(file) { return file === 'postings.heads' || file === 'postings.positions'; }
  materializeBlocks(decoded, number) {
    return decodeHybridGroup(decoded, number, this.manifest.blocks, this.postingSizes, this.manifest.scores.entries,
      !!this.manifest.remappedDocuments);
  }
  completeBlocks(view, stats, epoch, cacheEpoch) {
    if (view.ids) {
      const backing = view.ids.buffer.byteLength;
      this.dictionaryTransport.idFrames++; this.dictionaryTransport.idBackingBytes += backing;
      this.dictionaryTransport.maximumIdBackingBytes = Math.max(this.dictionaryTransport.maximumIdBackingBytes, backing);
      if (stats) {
        stats.hybridScoreIdFrames = (stats.hybridScoreIdFrames ?? 0) + 1;
        stats.hybridScoreIdBackingBytes = (stats.hybridScoreIdBackingBytes ?? 0) + backing;
        stats.hybridMaximumScoreIdBackingBytes = Math.max(stats.hybridMaximumScoreIdBackingBytes ?? 0, backing);
      }
    }
    return this.resolveScores(view.frame, view.ids, stats, epoch, cacheEpoch);
  }
  resolveScores(frame, ids, stats, epoch, cacheEpoch) {
    return resolveScoreFrame(this, frame, ids, stats, epoch, cacheEpoch);
  }
  async ensureScoreHeader(stats, epoch, cacheEpoch) {
    if (this.scoreHeaderValidated) return;
    let pending = this.scoreHeaderPending;
    if (!pending) {
      // Publish the owner before any adapter callback can synchronously reenter.
      pending = Promise.resolve().then(async () => {
        const page = await this.page(SCORE_FILE, 0, stats, epoch, cacheEpoch);
        validateScoreHeader(page, this.manifest.scores);
        this.scoreHeaderValidated = true; this.dictionaryTransport.headersValidated++;
        if (stats) stats.hybridScoreHeadersValidated = (stats.hybridScoreHeadersValidated ?? 0) + 1;
      });
      this.scoreHeaderPending = pending;
    }
    try { await pending; }
    finally { if (this.scoreHeaderPending === pending) this.scoreHeaderPending = undefined; }
  }
}

export class HybridMetadata extends CompactMetadata {
  constructor(manifest, bytes) {
    super(manifest, bytes);
    assert(manifest.positions === bytes.manifest.positions, 'Hybrid positional profile differs');
  }
  block(ordinal, stats) { return this.blockInto(ordinal, {}, stats); }
  blockInto(ordinal, output, stats, firstCursor, cursor = firstCursor) {
    const group = Math.floor(ordinal / HYBRID_GROUP_ROWS), bytes = this.bytes;
    const hit = cursor && bytes.cache?.frameHit?.(cursor, bytes.scope, group);
    if (hit) {
      // A live hint bypasses page(), but the completed frame also
      // supersedes any retained block columns once draining begins.
      if (bytes.blockColumns?.token && bytes.residentScores.drainingColumns)
        bytes.blockColumns.get(group);
      if (stats) stats.cacheHits++;
      return blockDescriptor(hit, group, ordinal, output, stats, cursor);
    }
    const node = bytes.page('blocks.bin', group, stats);
    if (node instanceof Promise) return this.readBlock(node, group, ordinal, output, stats, cursor);
    if (cursor) bytes.cache?.hintFrame?.(cursor, bytes.scope, group, node);
    return blockDescriptor(node, group, ordinal, output, stats, cursor);
  }
  async readBlock(pending, group, ordinal, output, stats, cursor) {
    const frame = await pending;
    if (cursor) this.bytes.cache?.hintFrame?.(cursor, this.bytes.scope, group, frame);
    return blockDescriptor(frame, group, ordinal, output, stats, cursor);
  }
}

function blockDescriptor(node, group, ordinal, output, stats, slots) {
  const count = node.readUInt32LE(4), firstOrdinal = hybridAnchor(node, 8);
  const tag = node.readUInt32LE(0), compact = tag === SHORT_FRAME_TAG;
  const stride = compact ? SHORT_RECORD_BYTES : HYBRID_RECORD_BYTES;
  assert((compact || tag === 3) && count > 0 && count <= HYBRID_GROUP_ROWS &&
    node.length === HYBRID_FRAME_HEADER + count * stride &&
    firstOrdinal === group * HYBRID_GROUP_ROWS && ordinal >= firstOrdinal && ordinal < firstOrdinal + count,
  'Materialized hybrid block ordinal differs');
  const at = HYBRID_FRAME_HEADER + (ordinal - firstOrdinal) * stride;
  if (stats) stats.compactBlockLookups = (stats.compactBlockLookups ?? 0) + 1;
  if (slots?.spanLimit) {
    assert(ordinal >= slots.termStart && ordinal < slots.termEnd, 'Posting outside term interval');
    if (ordinal < slots.sliceFirst || ordinal >= slots.sliceStop)
      selectHeadInterval(node, compact, stride, firstOrdinal, count, ordinal, slots);
    output.listStart = slots.sliceBase;
    output.listSize = slots.sliceSize;
  } else output.listStart = output.listSize = 0;
  output.first = node.readUInt32LE(at);
  if (compact) {
    output.headOffset = node.readUInt32LE(at + 8); output.positionOffset = node.readUInt32LE(at + 12);
    output.headBytes = node.readUInt16LE(at + 16); output.positionBytes = node.readUInt16LE(at + 18);
    output.last = output.headBytes ? node.readUInt32LE(at + 4) : output.first;
    output.title = output.headBytes ? 0 : node.readUInt16LE(at + 4);
    output.body = output.headBytes ? 0 : node.readUInt16LE(at + 6);
    output.maxScore = node.readDoubleLE(at + 20);
    return output;
  }
  output.last = node.readUInt32LE(at + 4);
  output.headOffset = node.readDoubleLE(at + 8); output.headBytes = node.readUInt32LE(at + 16);
  output.positionBytes = node.readUInt32LE(at + 20); output.positionOffset = node.readDoubleLE(at + 24);
  output.maxScore = node.readDoubleLE(at + 32);
  output.title = node.readUInt32LE(at + 40); output.body = node.readUInt32LE(at + 44);
  return output;
}

function intervalEnd(node, compact, tail) {
  return compact ? node.readUInt32LE(tail + 8) + node.readUInt16LE(tail + 16) :
    node.readDoubleLE(tail + 8) + node.readUInt32LE(tail + 16);
}

// Usually the remaining portion of this term in the verified frame
// fits as one interval. Only search intermediate endpoints on a miss.
// Store scalar bounds so a backward probe never needs to pin a frame.
function selectHeadInterval(node, compact, stride, firstOrdinal, count, ordinal, slots) {
  let begin = Math.max(slots.termStart, firstOrdinal);
  const stop = Math.min(slots.termEnd, firstOrdinal + count);
  if (slots.sliceStop > begin && slots.sliceStop <= ordinal) begin = slots.sliceStop;
  const last = intervalEnd(node, compact, HYBRID_FRAME_HEADER + (stop - 1 - firstOrdinal) * stride);
  for (;;) {
    const front = HYBRID_FRAME_HEADER + (begin - firstOrdinal) * stride;
    const start = compact ? node.readUInt32LE(front + 8) : node.readDoubleLE(front + 8);
    let low = stop, end = last;
    if (last - start > slots.spanLimit) {
      low = begin; end = start;
      let high = stop - 1;
      while (low < high) {
        const mid = low + Math.floor((high - low) / 2);
        const limit = intervalEnd(node, compact, HYBRID_FRAME_HEADER + (mid - firstOrdinal) * stride);
        if (limit - start <= slots.spanLimit) { low = mid + 1; end = limit; }
        else high = mid;
      }
      // Leave an oversized single head to the ordinary paged path.
      if (low === begin) low++;
    }
    if (ordinal < low) {
      slots.sliceFirst = begin; slots.sliceStop = low;
      slots.sliceBase = end > start ? start : 0;
      slots.sliceSize = end - start;
      return;
    }
    begin = low;
  }
}

export const POSITION_PAGE_ENCODING = 'raw-deflate-pages-v1';
export const POSITION_FILE = 'postings.positions';


/** Physical file pins remain physical. Only descriptor/range addressing uses
 * the explicitly pinned logical stream behind this optional transport. */
export function positionPageRecord(manifest) {
  const profile = manifest.positionPages;
  if (profile === undefined) return;
  assert(profile.encoding === POSITION_PAGE_ENCODING && profile.pageBytes === PAGE_BYTES &&
    Number.isSafeInteger(profile.logical.bytes) && profile.logical.bytes >= 0 &&
    typeof profile.logical.sha256 === 'string' && /^[a-f0-9]{64}$/.test(profile.logical.sha256) &&
    Number.isSafeInteger(profile.firstSlot) && profile.firstSlot >= 0 &&
    profile.pageCount === Math.ceil(profile.logical.bytes / PAGE_BYTES),
  'Unexpected position page profile');
  let metadataSlots = 0;
  for (const section of manifest.metadata) if (section.pageCount)
    metadataSlots = Math.max(metadataSlots, section.firstSlot + section.pageCount);
  const end = (profile.firstSlot + profile.pageCount) * 16;
  assert(profile.firstSlot === metadataSlots && Number.isSafeInteger(end) &&
    end === manifest.directory.bytes &&
    manifest.streams.positions.bytes <= profile.logical.bytes &&
    (profile.pageCount ? manifest.streams.positions.bytes >= profile.pageCount : manifest.streams.positions.bytes === 0),
  'Position page directory or physical extent differs');
  return { name: POSITION_FILE, firstSlot: profile.firstSlot, pageCount: profile.pageCount,
    decodedBytes: profile.logical.bytes, storedBytes: manifest.streams.positions.bytes,
    payloadFile: POSITION_FILE, fixedPages: true };
}

function add(stats, name, value = 1) { stats[name] = (stats[name] ?? 0) + value; }

export class HybridCursor extends BlockCursor {
  load() {
    if (this.block) return;
    if (this.meta.headBytes) {
      // Borrow a single immutable page only through this synchronous decode.
      // Split heads still use the ordinary contiguous range assembly.
      const { headOffset, headBytes } = this.meta;
      const source = this.reader.bytes, decoder = source.headDecoder, epoch = source.cacheEpoch;
      const cacheEpoch = decoder ? source.cache.epoch : undefined;
      const { listStart, listSize } = this.meta;
      if (listSize && source.listSpan && headOffset >= listStart &&
          headOffset + headBytes <= listStart + listSize) {
        const span = source.listSpan(listStart, listSize, this.stats);
        const within = headOffset - listStart;
        if (span instanceof Promise) return this.readHead(span, within, epoch, cacheEpoch);
        this.setHead(span, within, decoder); return;
      }
      const offset = headOffset % PAGE_BYTES, single = offset + headBytes <= PAGE_BYTES;
      // Estimate from this block, never from the query language or adapter.
      // Read ahead only when the remaining list could fill both pages.
      const span = offset + (this.term.blocks - this.at) * headBytes;
      const bytes = single
        ? span >= 2 * PAGE_BYTES && source.headPage
          ? source.headPage(Math.floor(headOffset / PAGE_BYTES), this.stats)
          : source.page('postings.heads', Math.floor(headOffset / PAGE_BYTES), this.stats)
        : this.reader.bytes.range('postings.heads', headOffset, headBytes, this.stats);
      if (bytes instanceof Promise) return this.readHead(bytes, single ? offset : 0, epoch, cacheEpoch);
      this.setHead(bytes, single ? offset : 0, decoder);
    } else {
      this.block = decodeSingleton(this.meta, this.scratch);
      add(this.stats, 'hybridInlineBlocks');
      this.finishLoad();
    }
  }
  async readHead(pending, offset, epoch, cacheEpoch) {
    const bytes = await pending, source = this.reader.bytes;
    // A pre-clear read must not create a new workspace after retirement.
    const current = source.headDecoder && source.cacheEpoch === epoch && source.cache.epoch === cacheEpoch;
    this.setHead(bytes, offset, current ? source.headDecoder : undefined);
  }
  setHead(bytes, offset, decoder) {
    if (this.signal?.aborted) throw this.signal.reason;
    this.block = decodeHead(bytes, this.meta.first, this.meta.last, this.scratch,
      offset, offset + this.meta.headBytes, decoder);
    this.finishLoad();
  }
  finishLoad() {
    // A reused full head can represent a different block on every load.
    // Never treat the wrapper identity as proof of position coverage.
    const view = this.positionBlock;
    if (view) view.docs = view.counts = view.points = view.offsets = undefined;
    this.row = 0;
    this.stats.pages++; this.stats.decodes++; this.stats.postings += this.block.docs.length;
    this.stats.postingBytes += this.meta.headBytes;
    add(this.stats, 'hybridHeadBlocks'); add(this.stats, 'hybridHeadEncodedBytes', this.meta.headBytes);
    add(this.stats, 'hybridDecodedIntegerBytes', this.block.docs.byteLength + this.block.counts.byteLength);
  }
  loadPositions() {
    if (!this.positionBlock?.points) return this.readPositions();
  }
  positions(field) {
    const at = this.row * 2 + field, { points, offsets } = this.positionBlock;
    return points.subarray(offsets[at], offsets[at + 1]);
  }
  async readPositions() {
    const bytes = await this.reader.bytes.range('postings.positions', this.meta.positionOffset, this.meta.positionBytes, this.stats);
    if (this.signal?.aborted) throw this.signal.reason;
    // The posting columns stay on the original head. Position readers
    // attach their output views to a separate query-owned record.
    const positioned = this.positionBlock ??
      { docs: undefined, counts: undefined, points: undefined, offsets: undefined };
    positioned.docs = this.block.docs; positioned.counts = this.block.counts;
    const counters = this.stats.positionCounters ?? this.stats;
    if (bytes[0] === BOUNDED_POSITION_TAG && this.reader.bytes.manifest.format === BOUNDED_POSITION_FORMAT) {
      const check = () => { if (this.signal?.aborted) throw this.signal.reason; };
      const lengths = indexedPositionLengths(this.reader, this.stats, check);
      try {
        await decodeBoundedPositions(bytes, positioned, this.scratch, {
          getLength: lengths.get, check, budget: this.positionBudget, stats: counters,
        });
      } finally { lengths.close(); }
    } else decodePositions(bytes, positioned, this.scratch);
    this.positionBlock = positioned;
    this.stats.postingBytes += this.meta.positionBytes;
    add(counters, 'hybridPositionBlocks'); add(counters, 'hybridPositionEncodedBytes', this.meta.positionBytes);
    add(this.stats, 'hybridDecodedIntegerBytes', positioned.points.byteLength + positioned.offsets.byteLength);
  }
}

/** Shares the scorer, traversal, ranking, source batching and cancellation loop.
 * Query scratch belongs to one cursor in one search; no native posting stream. */
export class HybridTextReader extends CompactTextReader {
  beginQuery() {
    if (this.bytes.manifest.format === BOUNDED_POSITION_FORMAT)
      return { positionBudget: createPositionBudget() };
  }
  createCursor(term, stats, query, signal, constant) {
    const cursor = new HybridCursor(this, term, stats, undefined, signal, undefined, constant);
    // Share only scalar term bounds among the three descriptor records.
    // A seek can keep an earlier record while inspecting another frame.
    const slots = cursor.metadataRecords;
    if (slots && !this.bytes?.preferHeadPages?.()) {
      slots.termStart = term.firstBlock;
      slots.termEnd = term.firstBlock + term.blocks;
      slots.sliceFirst = slots.sliceStop = slots.sliceBase = slots.sliceSize = 0;
      const cache = this.bytes?.cache;
      const room = cache ? cache.maxBytes - cache.reservedBytes : 0;
      slots.spanLimit = room >= 16 * PAGE_BYTES ? 4 * PAGE_BYTES :
        room >= 8 * PAGE_BYTES ? 2 * PAGE_BYTES : PAGE_BYTES;
    }
    if (query) cursor.positionBudget = query.positionBudget;
    return cursor;
  }
  finishQuery() {}
}
