import { inflateRawSync } from 'node:zlib';
import { TextReader, finishTextSearch, orderedWithin } from './index.mjs';

function number(bytes, state) {
  let value = 0, factor = 1, next;
  do { next = bytes[state.at++]; value += (next & 127) * factor; factor *= 128; } while (next & 128);
  return value;
}
export function decodePackedPage(bytes, positions, inflateOptions, scratch = {}) {
  return decodePackedRaw(inflateRawSync(bytes, inflateOptions), positions, scratch);
}
export function decodePackedRaw(raw, positions, scratch = {}) {
  const state = { at: 0 }, count = number(raw, state);
  if (!scratch.docs || scratch.docs.length < count) {
    scratch.docs = new Uint32Array(count); scratch.counts = new Uint32Array(count * 2);
    scratch.offsets = new Uint32Array(positions ? count * 2 + 1 : 0);
  }
  scratch.points ??= new Uint32Array(0);
  let doc = 0, used = 0;
  for (let i = 0; i < count; i++) {
    doc += number(raw, state); scratch.docs[i] = doc;
    for (let field = 0; field < 2; field++) {
      const frequency = number(raw, state), at = i * 2 + field;
      scratch.counts[at] = frequency;
      if (positions) {
        scratch.offsets[at] = used;
        if (used + frequency > scratch.points.length) {
          let capacity = Math.max(16, scratch.points.length);
          while (capacity < used + frequency) capacity *= 2;
          const grown = new Uint32Array(capacity); grown.set(scratch.points); scratch.points = grown;
        }
        let position = 0;
        for (let j = 0; j < frequency; j++) { position += number(raw, state); scratch.points[used++] = position; }
      }
    }
  }
  if (positions) scratch.offsets[count * 2] = used;
  scratch.charge = scratch.docs.byteLength + scratch.counts.byteLength + scratch.offsets.byteLength + scratch.points.byteLength + 256;
  return { docs: scratch.docs.subarray(0, count), counts: scratch.counts.subarray(0, count * 2),
    offsets: scratch.offsets.subarray(0, positions ? count * 2 + 1 : 0), points: scratch.points.subarray(0, used), charge: scratch.charge };
}

function locate(blocks, doc, reference) {
  let low = 0, high = blocks.length;
  while (low < high) {
    const middle = (low + high) >>> 1, block = blocks[middle];
    if (block.docs[block.docs.length - 1] < doc) low = middle + 1; else high = middle;
  }
  if (low === blocks.length) return false;
  const block = blocks[low]; low = 0; high = block.docs.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (block.docs[middle] < doc) low = middle + 1; else high = middle;
  }
  if (block.docs[low] !== doc) return false;
  reference.block = block; reference.row = low;
  return true;
}
function sequence(references, field, slop) {
  const first = references[0], startOffset = first.row * 2 + field;
  for (let at = first.block.offsets[startOffset]; at < first.block.offsets[startOffset + 1]; at++) {
    const start = first.block.points[at]; let previous = start, found = true;
    for (let i = 1; i < references.length; i++) {
      const reference = references[i], offset = reference.row * 2 + field, points = reference.block.points;
      let low = reference.block.offsets[offset], high = reference.block.offsets[offset + 1];
      const end = high;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (points[middle] <= previous) low = middle + 1; else high = middle;
      }
      if (low === end) { found = false; break; }
      previous = points[low];
    }
    if (found && previous - start - references.length + 1 <= slop) return true;
  }
  return false;
}

export class PackedTextReader extends TextReader {
  async loadPacked(term, stats) {
    const descriptor = this.index.lexicon.get(term), available = new Map(), missing = [];
    if (!descriptor) return [];
    for (const number of descriptor.chunks) {
      const block = this.cache.get(number);
      if (block) available.set(number, block); else missing.push(number);
    }
    if (missing.length) {
      const pages = await this.store.readPages(missing); stats.readCalls++; stats.pages += pages.length;
      for (let i = 0; i < pages.length; i++) {
        const block = decodePackedPage(pages[i], this.index.positions), number = missing[i];
        stats.bytes += pages[i].length; stats.decodes++; available.set(number, block);
        if (block.charge <= this.cacheBytes) {
          const previous = this.cache.get(number);
          if (previous) { this.retained -= previous.charge; this.cache.delete(number); }
          while (this.retained + block.charge > this.cacheBytes && this.cache.size) {
            const oldest = this.cache.keys().next().value; this.retained -= this.cache.get(oldest).charge; this.cache.delete(oldest);
          }
          this.cache.set(number, block); this.retained += block.charge;
        }
      }
    }
    const blocks = [];
    for (const number of descriptor.chunks) { const block = available.get(number); blocks.push(block); stats.postings += block.docs.length; }
    return blocks;
  }
  async search({ text, mode = 'and', slop = 0, limit = 10, weights = [3, 1], maxEdits = 0,
    maxExpansions = Infinity, fetchSources, sourceBatch = 64, maxCandidates = Infinity, rankHeap = false, sourcePolicy = 'current' } = {}) {
    const stats = { readCalls: 0, pages: 0, bytes: 0, decodes: 0, postings: 0, nominated: 0,
      positionalRejected: 0, earlyCandidates: 0, earlyRejected: 0, sourceCalls: 0, sourceCandidates: 0, verified: 0 };
    const expansion = this.expand(text, { maxEdits, maxExpansions }), { tokens, groups } = expansion;
    if (!tokens.length || (mode !== 'or' && groups.some(group => !group.length)))
      return { results: [], stats, complete: !expansion.truncated.length, expansion };
    const total = this.index.ids.length, average = this.index.totalTokens / total;
    const scores = new Float64Array(total), matched = new Uint32Array(total), candidates = [];
    const scoringGroups = [], seen = new Set(), termData = new Map();
    for (let i = 0; i < tokens.length; i++) {
      if (seen.has(tokens[i])) continue;
      seen.add(tokens[i]); scoringGroups.push(groups[i]);
    }
    const groupScores = new Float64Array(total), groupSeen = new Uint8Array(total);
    for (const group of scoringGroups) {
      const touched = [];
      for (const choice of group) {
        let blocks = termData.get(choice.term);
        if (!blocks) { blocks = await this.loadPacked(choice.term, stats); termData.set(choice.term, blocks); }
        const idf = Math.log1p((total - choice.df + 0.5) / (choice.df + 0.5));
        for (const block of blocks) for (let row = 0; row < block.docs.length; row++) {
          const doc = block.docs[row], frequency = block.counts[row * 2] * weights[0] + block.counts[row * 2 + 1] * weights[1];
          const contribution = idf * frequency * 2.2 /
            (frequency + 1.2 * (0.25 + 0.75 * this.index.lengths[doc] / (average || 1))) / (choice.edits + 1);
          if (!groupSeen[doc]) { groupSeen[doc] = 1; groupScores[doc] = contribution; touched.push(doc); }
          else if (contribution > groupScores[doc]) groupScores[doc] = contribution;
        }
      }
      for (const doc of touched) {
        if (!matched[doc]) candidates.push(doc);
        matched[doc]++; scores[doc] += groupScores[doc]; groupSeen[doc] = 0;
      }
    }
    const ordered = mode === 'phrase' || mode === 'near', ranked = [];
    const singleTerms = groups.every(group => group.length === 1), references = groups.map(() => ({ block: undefined, row: 0 }));
    for (const doc of candidates) {
      if (mode !== 'or' && matched[doc] !== scoringGroups.length) continue;
      stats.nominated++;
      if (ordered && this.index.positions) {
        let matches = false;
        if (singleTerms) {
          let present = true;
          for (let i = 0; i < groups.length; i++) if (!locate(termData.get(groups[i][0].term), doc, references[i])) { present = false; break; }
          if (present) matches = sequence(references, 0, mode === 'phrase' ? 0 : slop) || sequence(references, 1, mode === 'phrase' ? 0 : slop);
        } else {
          const reference = { block: undefined, row: 0 };
          for (let field = 0; field < 2 && !matches; field++) {
            const lists = [];
            for (const group of groups) {
              const points = [];
              for (const choice of group) {
                if (!locate(termData.get(choice.term), doc, reference)) continue;
                const at = reference.row * 2 + field, block = reference.block;
                for (let i = block.offsets[at]; i < block.offsets[at + 1]; i++) points.push(block.points[i]);
              }
              lists.push([...new Set(points)].sort((a, b) => a - b));
            }
            matches = orderedWithin(lists, mode === 'phrase' ? 0 : slop);
          }
        }
        if (!matches) { stats.positionalRejected++; continue; }
      }
      ranked.push({ doc, score: scores[doc] });
    }
    return finishTextSearch(this.index, ranked, expansion, { mode, slop, limit, fetchSources, sourceBatch, maxCandidates, rankHeap, sourcePolicy }, stats);
  }
}
