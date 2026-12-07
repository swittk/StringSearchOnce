import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { openSync, closeSync, readSync, writeSync } from 'node:fs';
export { fold, tokenize } from './analyzer.mjs';
import { tokenize, defaultAnalyzer, compileAnalyzer } from './analyzer.mjs';
export const fields = ['title', 'body'];
function put(out, value) {
  while (value >= 128) { out.push((value % 128) | 128); value = Math.floor(value / 128); }
  out.push(value);
}
function get(bytes, state) {
  let value = 0, factor = 1, next;
  do { next = bytes[state.at++]; value += (next & 127) * factor; factor *= 128; } while (next & 128);
  return value;
}
export function encodePostingEntries(entries, start, end, positions, compressed = true) {
  const out = []; put(out, end - start); let previousDoc = 0;
  for (let i = start; i < end; i++) {
    const entry = entries[i]; put(out, entry.doc - previousDoc); previousDoc = entry.doc;
    for (const list of entry.fields) {
      put(out, positions ? list.length : list);
      if (positions) {
        let previousPosition = 0;
        for (const position of list) { put(out, position - previousPosition); previousPosition = position; }
      }
    }
  }
  const raw = Buffer.from(out);
  return { page: compressed ? deflateRawSync(raw) : raw, rawBytes: raw.length };
}
export function buildIndex(rows, { positions = true, analyzer = defaultAnalyzer, chunkRows = 256 } = {}) {
  compileAnalyzer(analyzer);
  const terms = new Map(), lengths = new Uint32Array(rows.length), ids = [], pages = [], lexicon = new Map();
  let totalTokens = 0, occurrences = 0, rawPostingBytes = 0;
  for (let doc = 0; doc < rows.length; doc++) {
    const row = rows[doc], perDoc = new Map(); ids.push(row.id);
    for (let field = 0; field < fields.length; field++) {
      const tokens = tokenize(row[fields[field]] ?? '', analyzer);
      lengths[doc] += tokens.length; totalTokens += tokens.length;
      for (let position = 0; position < tokens.length; position++) {
        const term = tokens[position];
        let entry = perDoc.get(term);
        if (!entry) { entry = { doc, fields: positions ? [[], []] : [0, 0] }; perDoc.set(term, entry); }
        if (positions) entry.fields[field].push(position); else entry.fields[field]++;
        occurrences++;
      }
    }
    for (const [term, entry] of perDoc) {
      let list = terms.get(term); if (!list) { list = []; terms.set(term, list); }
      list.push(entry);
    }
  }
  for (const term of [...terms.keys()].sort()) {
    const entries = terms.get(term), chunks = [];
    for (let start = 0; start < entries.length; start += chunkRows) {
      const encoded = encodePostingEntries(entries, start, Math.min(entries.length, start + chunkRows), positions);
      rawPostingBytes += encoded.rawBytes;
      chunks.push(pages.length); pages.push(encoded.page);
    }
    lexicon.set(term, { df: entries.length, chunks });
  }
  return finishIndex({ positions, analyzer, chunkRows, ids, lengths, totalTokens, lexicon, pages, occurrences, rawPostingBytes });
}
export function finishIndex({ positions, analyzer, chunkRows, ids, lengths, totalTokens, lexicon, pages, occurrences, rawPostingBytes }) {
  const metadata = { version: 1, positions, analyzer, analyzerRuntime: { unicode: process.versions.unicode, icu: process.versions.icu }, chunkRows, ids, lengths: [...lengths], totalTokens,
    terms: [...lexicon], pageSizes: pages.map(page => page.length) };
  const metadataBytes = deflateRawSync(Buffer.from(JSON.stringify(metadata)));
  let postingBytes = 0; for (const page of pages) postingBytes += page.length;
  return { positions, analyzer, ids, lengths, totalTokens, lexicon, pages, metadataBytes,
    stats: { documents: ids.length, vocabulary: lexicon.size, occurrences, pages: pages.length,
      postingBytes, metadataBytes: metadataBytes.length, totalBytes: postingBytes + metadataBytes.length, rawPostingBytes } };
}

export function memoryStore(pages) {
  return { async readPages(numbers) { return numbers.map(number => pages[number]); } };
}
export function fileStore(filename, pages) {
  const sizes = [], writeFd = openSync(filename, 'w');
  let offset = 0;
  try {
    for (const page of pages) {
      sizes.push(page.length);
      let written = 0;
      while (written < page.length) written += writeSync(writeFd, page, written, page.length - written, offset + written);
      offset += page.length;
    }
  } finally { closeSync(writeFd); }
  return openPageFile(filename, sizes);
}
export function openPageFile(filename, sizes) {
  const offsets = []; let offset = 0;
  for (const size of sizes) { offsets.push(offset); offset += size; }
  const fd = openSync(filename, 'r');
  return { async readPages(numbers) {
    const found = [];
    for (const number of numbers) {
      const bytes = Buffer.allocUnsafe(sizes[number]); let received = 0;
      while (received < bytes.length) received += readSync(fd, bytes, received, bytes.length - received, offsets[number] + received);
      found.push(bytes);
    }
    return found;
  }, close() { closeSync(fd); } };
}
export function decodePage(bytes, positions, compressed = true) {
  const raw = compressed ? inflateRawSync(bytes) : bytes, state = { at: 0 }, count = get(raw, state), entries = [];
  let doc = 0;
  for (let i = 0; i < count; i++) {
    doc += get(raw, state); const lists = [], counts = [];
    for (let field = 0; field < fields.length; field++) {
      const count = get(raw, state); counts.push(count);
      if (positions) {
        const list = []; let position = 0;
        for (let j = 0; j < count; j++) { position += get(raw, state); list.push(position); }
        lists.push(list);
      }
    }
    entries.push({ doc, counts, positions: lists });
  }
  return { entries, rawBytes: raw.length };
}
export function distance(a, b) {
  const x = Array.from(a), y = Array.from(b);
  let older, previous = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const current = [i];
    for (let j = 1; j <= y.length; j++) {
      let cost = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + Number(x[i - 1] !== y[j - 1]));
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1]) cost = Math.min(cost, older[j - 2] + 1);
      current[j] = cost;
    }
    older = previous; previous = current;
  }
  return previous[y.length];
}
export function orderedWithin(lists, slop = 0) {
  if (!lists.length || lists.some(list => !list.length)) return false;
  for (const start of lists[0]) {
    let previous = start, found = true;
    for (let i = 1; i < lists.length; i++) {
      const list = lists[i]; let low = 0, high = list.length;
      while (low < high) { const middle = (low + high) >>> 1; if (list[middle] <= previous) low = middle + 1; else high = middle; }
      if (low === list.length) { found = false; break; }
      previous = list[low];
    }
    if (found && previous - start - (lists.length - 1) <= slop) return true;
  }
  return false;
}
export function scoreTerm(counts, weights, length, average, df, total) {
  let tf = 0;
  for (let field = 0; field < counts.length; field++) tf += counts[field] * weights[field];
  return scoreFrequency(tf, length, average, df, total);
}
export function inverseDocumentFrequency(df, total) {
  return Math.log1p((total - df + 0.5) / (df + 0.5));
}
export function lengthNormalization(length, average) {
  return 1.2 * (0.25 + 0.75 * length / (average || 1));
}
export function scorePreparedFrequency(tf, idf, normalization) {
  // Keep the two numerator multiplications in their original order.
  return idf * tf * 2.2 / (tf + normalization);
}
export function scoreFrequency(tf, length, average, df, total) {
  return scorePreparedFrequency(tf, inverseDocumentFrequency(df, total), lengthNormalization(length, average));
}
export class TextReader {
  constructor(index, store = memoryStore(index.pages), { cacheBytes = 4 * 1024 * 1024 } = {}) {
    this.index = index; this.store = store; this.cache = new Map(); this.cacheBytes = cacheBytes; this.retained = 0;
  }
  clear() { this.cache.clear(); this.retained = 0; }
  async load(term, stats) {
    const descriptor = this.index.lexicon.get(term);
    if (!descriptor) return [];
    const missing = [], available = new Map();
    for (const number of descriptor.chunks) {
      const value = this.cache.get(number);
      if (value) available.set(number, value); else missing.push(number);
    }
    if (missing.length) {
      const pages = await this.store.readPages(missing); stats.readCalls++; stats.pages += pages.length;
      for (let i = 0; i < missing.length; i++) {
        stats.bytes += pages[i].length;
        const decoded = decodePage(pages[i], this.index.positions), number = missing[i];
        stats.decodes++; available.set(number, decoded);
        // Retained estimate for arrays and objects; active queries and process RSS are separate.
        const charge = decoded.rawBytes * 10 + decoded.entries.length * 160;
        if (charge <= this.cacheBytes) {
          const previous = this.cache.get(number);
          if (previous) { this.retained -= previous.charge; this.cache.delete(number); }
          while (this.retained + charge > this.cacheBytes && this.cache.size) {
            const oldest = this.cache.keys().next().value; this.retained -= this.cache.get(oldest).charge; this.cache.delete(oldest);
          }
          this.cache.set(number, { ...decoded, charge }); this.retained += charge;
        }
      }
    }
    const entries = [];
    for (const number of descriptor.chunks)
      for (const entry of available.get(number).entries) entries.push(entry);
    stats.postings += entries.length;
    return entries;
  }
  expand(text, { maxEdits = 0, maxExpansions = Infinity } = {}) {
    const tokens = tokenize(text, this.index.analyzer), groups = [], truncated = [];
    for (const token of tokens) {
      const choices = [];
      if (maxEdits) {
        for (const [term, descriptor] of this.index.lexicon) {
          if (Math.abs(Array.from(term).length - Array.from(token).length) > maxEdits) continue;
          const edits = distance(token, term);
          if (edits <= maxEdits) choices.push({ term, edits, df: descriptor.df });
        }
      } else if (this.index.lexicon.has(token)) choices.push({ term: token, edits: 0, df: this.index.lexicon.get(token).df });
      choices.sort((a, b) => a.edits - b.edits || a.df - b.df || (a.term < b.term ? -1 : 1));
      if (choices.length > maxExpansions) truncated.push(token);
      groups.push(choices.slice(0, maxExpansions));
    }
    return { tokens, groups, truncated };
  }
  async search({ text, mode = 'and', slop = 0, limit = 10, weights = [3, 1], maxEdits = 0,
    maxExpansions = Infinity, fetchSources, sourceBatch = 64, maxCandidates = Infinity, earlyPositions = false, rankHeap = false } = {}) {
    const stats = { readCalls: 0, pages: 0, bytes: 0, decodes: 0, postings: 0,
      nominated: 0, positionalRejected: 0, earlyCandidates: 0, earlyRejected: 0, sourceCalls: 0, sourceCandidates: 0, verified: 0 };
    const expansion = this.expand(text, { maxEdits, maxExpansions }), { tokens, groups } = expansion;
    if (!tokens.length || (mode !== 'or' && groups.some(group => !group.length)))
      return { results: [], stats, complete: !expansion.truncated.length, expansion };
    const byTerm = new Map(), candidates = new Map(), average = this.index.totalTokens / this.index.ids.length;
    // Repeated words count once in ranking, but retain separate positions in phrases.
    const scoringGroups = [], seenQueryTokens = new Set();
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      if (seenQueryTokens.has(tokens[groupIndex])) continue;
      seenQueryTokens.add(tokens[groupIndex]); scoringGroups.push(groups[groupIndex]);
    }
    const ordered = mode === 'phrase' || mode === 'near';
    let allowedDocs;
    if (earlyPositions && ordered && this.index.positions) {
      const maps = new Map();
      for (const group of groups) for (const choice of group) {
        if (byTerm.has(choice.term)) continue;
        const entries = await this.load(choice.term, stats); byTerm.set(choice.term, entries);
        maps.set(choice.term, new Map(entries.map(entry => [entry.doc, entry])));
      }
      let anchor = groups[0], smallest = Infinity;
      for (const group of groups) {
        let count = 0; for (const choice of group) count += choice.df;
        if (count < smallest) { anchor = group; smallest = count; }
      }
      const seeds = new Set();
      for (const choice of anchor) for (const entry of byTerm.get(choice.term)) seeds.add(entry.doc);
      stats.earlyCandidates = seeds.size; allowedDocs = new Set();
      for (const doc of seeds) {
        let matches = false;
        for (let field = 0; field < fields.length && !matches; field++) {
          const lists = groups.map(group => {
            const points = [];
            for (const choice of group) {
              const entry = maps.get(choice.term)?.get(doc);
              if (entry) for (const point of entry.positions[field]) points.push(point);
            }
            return [...new Set(points)].sort((a, b) => a - b);
          });
          matches = orderedWithin(lists, mode === 'phrase' ? 0 : slop);
        }
        if (matches) allowedDocs.add(doc); else stats.earlyRejected++;
      }
    }
    for (let groupIndex = 0; groupIndex < scoringGroups.length; groupIndex++) {
      const scores = new Map();
      for (const choice of scoringGroups[groupIndex]) {
        let entries = byTerm.get(choice.term);
        if (!entries) { entries = await this.load(choice.term, stats); byTerm.set(choice.term, entries); }
        for (const entry of entries) {
          if (allowedDocs && !allowedDocs.has(entry.doc)) continue;
          const contribution = scoreTerm(entry.counts, weights, this.index.lengths[entry.doc], average,
            choice.df, this.index.ids.length) / (choice.edits + 1);
          const previous = scores.get(entry.doc);
          if (previous === undefined || contribution > previous) scores.set(entry.doc, contribution);
        }
      }
      for (const [doc, score] of scores) {
        let candidate = candidates.get(doc);
        if (!candidate) { candidate = { doc, score: 0, groups: 0 }; candidates.set(doc, candidate); }
        candidate.score += score; candidate.groups++;
      }
    }
    const positionalMaps = new Map();
    if (ordered && this.index.positions && !allowedDocs)
      for (const [term, entries] of byTerm) positionalMaps.set(term, new Map(entries.map(entry => [entry.doc, entry])));
    const ranked = [];
    for (const candidate of candidates.values()) {
      if (mode !== 'or' && candidate.groups !== scoringGroups.length) continue;
      stats.nominated++;
      if (ordered && this.index.positions && !allowedDocs) {
        let matches = false;
        for (let field = 0; field < fields.length && !matches; field++) {
          const lists = groups.map(group => {
            const list = [];
            for (const choice of group) {
              const entry = positionalMaps.get(choice.term)?.get(candidate.doc);
              if (entry) for (const value of entry.positions[field]) list.push(value);
            }
            return [...new Set(list)].sort((a, b) => a - b);
          });
          matches = orderedWithin(lists, mode === 'phrase' ? 0 : slop);
        }
        if (!matches) { stats.positionalRejected++; continue; }
      }
      ranked.push(candidate);
    }
    return finishTextSearch(this.index, ranked, expansion, { mode, slop, limit, fetchSources, sourceBatch, maxCandidates, rankHeap }, stats);
  }
}
export async function finishTextSearch(index, ranked, expansion,
  { mode, slop, limit, fetchSources, sourceBatch, maxCandidates, rankHeap, rankScores, sourcePolicy = 'current' }, stats) {
  if (sourcePolicy === 'snapshot' && fetchSources) throw new TypeError('Snapshot mode cannot carry a source filter');
  const groups = expansion.groups, ordered = mode === 'phrase' || mode === 'near';
  if (sourcePolicy === 'snapshot' && ordered && !index.positions) throw new TypeError('Snapshot phrase/proximity needs stored positions');
    const complete = expansion.truncated.length === 0 && ranked.length <= maxCandidates;
    const budget = Math.min(ranked.length, maxCandidates), results = [];
    const compare = rankScores
      ? (a, b) => rankScores[b] - rankScores[a] || (index.ids[a] < index.ids[b] ? -1 : 1)
      : (a, b) => b.score - a.score || (index.ids[a.doc] < index.ids[b.doc] ? -1 : 1);
    const itemFor = value => rankScores ? { doc: value, score: rankScores[value] } : value;
    function sift(indexAt) {
      const item = ranked[indexAt];
      for (;;) {
        let child = indexAt * 2 + 1;
        if (child >= ranked.length) break;
        if (child + 1 < ranked.length && compare(ranked[child + 1], ranked[child]) < 0) child++;
        if (compare(item, ranked[child]) <= 0) break;
        ranked[indexAt] = ranked[child]; indexAt = child;
      }
      ranked[indexAt] = item;
    }
    if (rankHeap) for (let i = (ranked.length >>> 1) - 1; i >= 0; i--) sift(i);
    else ranked.sort(compare);
    let consumed = 0;
    function next() {
      if (!rankHeap) return itemFor(ranked[consumed++]);
      const item = ranked[0], last = ranked.pop();
      if (ranked.length) { ranked[0] = last; sift(0); }
      consumed++; return itemFor(item);
    }
    if (sourcePolicy === 'snapshot') {
      while (consumed < budget && results.length < limit) { const candidate = next(); results.push({ id: index.ids[candidate.doc], score: candidate.score }); }
      return { results, stats, complete, expansion };
    }
    while (consumed < budget && results.length < limit) {
      const batch = [], size = Math.min(sourceBatch, budget - consumed);
      for (let i = 0; i < size; i++) batch.push(next());
      const ids = batch.map(candidate => index.ids[candidate.doc]);
      stats.sourceCalls++; stats.sourceCandidates += ids.length;
      const current = new Map((await fetchSources(ids)).map(row => [row.id, row]));
      for (const candidate of batch) {
        const id = index.ids[candidate.doc], row = current.get(id);
        if (!row) continue;
        const sourceTokens = fields.map(field => tokenize(row[field] ?? '', index.analyzer));
        stats.verified++;
        const present = groups.map(group => sourceTokens.some(values => values.some(value => group.some(choice => choice.term === value))));
        if ((mode === 'or' && !present.some(Boolean)) || (mode !== 'or' && !present.every(Boolean))) continue;
        if (ordered) {
          let matches = false;
          for (const values of sourceTokens) {
            const lists = groups.map(group => {
              const points = [];
              for (let i = 0; i < values.length; i++) if (group.some(choice => choice.term === values[i])) points.push(i);
              return points;
            });
            if (orderedWithin(lists, mode === 'phrase' ? 0 : slop)) { matches = true; break; }
          }
          if (!matches) continue;
        }
        results.push({ id, score: candidate.score });
        if (results.length === limit) break;
      }
    }
    return { results, stats, complete, expansion };
}

export function restoreIndex(metadataBytes) {
  const value = JSON.parse(inflateRawSync(metadataBytes));
  return { positions: value.positions, chunkRows: value.chunkRows, analyzer: value.analyzer, analyzerRuntime: value.analyzerRuntime,
    ids: value.ids, lengths: Uint32Array.from(value.lengths), totalTokens: value.totalTokens,
    lexicon: new Map(value.terms), pageSizes: value.pageSizes };
}
