import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { postingNameKey } from '../../../dist/index.js';
import { fold, distance } from './model.mjs';

export function dictionaryFrom(rows, kinds) {
  const byText = new Map();
  const add = (text, key) => {
    let keys = byText.get(text);
    if (!keys) { keys = new Set(); byText.set(text, keys); }
    keys.add(key);
  };
  for (const row of rows) for (const name of row.names) {
    if (!kinds.includes(name.kind)) continue;
    const text = fold(name.text);
    if (!text) continue;
    add(text, postingNameKey(name.kind, text));
    for (const token of text.split(/\s+/u)) if (token) add(token, 'w|' + token);
  }
  const entries = [];
  for (const [text, keys] of byText) entries.push({ text, points: Array.from(text), keys: [...keys].sort() });
  entries.sort((a, b) => a.text < b.text ? -1 : Number(a.text > b.text));
  return entries;
}

export function deletionKeys(text, radius, prefixLength = Infinity) {
  const points = Array.from(text).slice(0, prefixLength);
  const found = new Set([points.join('')]);
  let frontier = [points];
  for (let edit = 0; edit < radius; edit++) {
    const next = [];
    for (const value of frontier) for (let index = 0; index < value.length; index++) {
      const candidate = value.slice(0, index).concat(value.slice(index + 1));
      const key = candidate.join('');
      if (!found.has(key)) { found.add(key); next.push(candidate); }
    }
    frontier = next;
  }
  return found;
}

export function buildDeletes(entries, radius = 2, prefixLength = 7) {
  const buckets = new Map();
  let references = 0;
  for (let id = 0; id < entries.length; id++) {
    for (const key of deletionKeys(entries[id].text, radius, prefixLength)) {
      let ids = buckets.get(key);
      if (!ids) { ids = []; buckets.set(key, ids); }
      ids.push(id); references++;
    }
  }
  return { buckets, radius, prefixLength, references };
}

export function deleteLookup(entries, index, query, stats, limits, plannerCandidateLimit = Infinity) {
  const candidates = new Set();
  for (const key of deletionKeys(query.text, query.radius, index.prefixLength)) {
    if (stats.deleteKeys >= (limits.deleteKeys ?? Infinity)) { stats.caps.add('deleteKeys'); break; }
    stats.deleteKeys++;
    for (const id of index.buckets.get(key) ?? []) {
      if (stats.deleteReferences >= (limits.deleteReferences ?? Infinity)) { stats.caps.add('deleteReferences'); break; }
      stats.deleteReferences++; candidates.add(id);
      if (candidates.size > plannerCandidateLimit) return;
    }
  }
  const found = [];
  for (const id of candidates) {
    if (stats.termTests >= (limits.termTests ?? Infinity)) { stats.caps.add('termTests'); break; }
    stats.termTests++;
    if (distance(query.points, entries[id].points, query.radius, 'whole', query.transpose) <= query.radius)
      found.push(id);
  }
  return found;
}

export function buildTrie(entries) {
  const nodes = [{ children: new Map(), term: undefined }];
  for (let id = 0; id < entries.length; id++) {
    let at = 0;
    for (const point of entries[id].points) {
      let next = nodes[at].children.get(point);
      if (next === undefined) {
        next = nodes.length; nodes.push({ children: new Map(), term: undefined });
        nodes[at].children.set(point, next);
      }
      at = next;
    }
    nodes[at].term = id;
  }
  return nodes;
}

export function nextRow(points, point, depth, previous, older, previousPoint, transpose, infix = false) {
  const row = new Uint16Array(points.length + 1);
  row[0] = infix ? 0 : depth;
  let minimum = row[0];
  for (let j = 1; j <= points.length; j++) {
    let value = Math.min(previous[j] + 1, row[j - 1] + 1,
      previous[j - 1] + Number(point !== points[j - 1]));
    if (transpose && older && j > 1 && point === points[j - 2] && previousPoint === points[j - 1])
      value = Math.min(value, older[j - 2] + 1);
    row[j] = value; minimum = Math.min(minimum, value);
  }
  return { row, minimum };
}

export function trieLookup(nodes, query, stats, limits) {
  const found = [];
  const visitAll = (at) => {
    if (stats.trieStates >= (limits.trieStates ?? Infinity)) { stats.caps.add('trieStates'); return; }
    stats.trieStates++;
    const node = nodes[at];
    if (node.term !== undefined) found.push(node.term);
    for (const child of node.children.values()) {
      if (stats.caps.has('trieStates')) break;
      visitAll(child);
    }
  };
  const visit = (at, depth, previous, older, previousPoint, best) => {
    if (stats.trieStates >= (limits.trieStates ?? Infinity)) { stats.caps.add('trieStates'); return; }
    stats.trieStates++;
    const node = nodes[at];
    if (query.scope === 'prefix' && previous[query.points.length] <= query.radius) {
      if (node.term !== undefined) found.push(node.term);
      for (const child of node.children.values()) visitAll(child);
      return;
    }
    if (node.term !== undefined && (query.scope === 'infix' ? best : previous[query.points.length]) <= query.radius)
      found.push(node.term);
    for (const [point, child] of node.children) {
      if (stats.caps.has('trieStates')) break;
      const { row, minimum } = nextRow(query.points, point, depth + 1, previous, older, previousPoint,
        query.transpose, query.scope === 'infix');
      if (query.scope === 'infix' || minimum <= query.radius) {
        visit(child, depth + 1, row, previous, point, Math.min(best, row[query.points.length]));
      }
    }
  };
  const initial = Uint16Array.from({ length: query.points.length + 1 }, (_, i) => i);
  visit(0, 0, initial, undefined, undefined, initial[query.points.length]);
  return found;
}

// A concrete binary sidecar representation, compressed in 64 KiB blocks.
// Query experiments currently expand it into resident maps; it is not a paged reader.
function writeVarint(bytes, value) {
  while (value >= 128) { bytes.push((value & 127) | 128); value = Math.floor(value / 128); }
  bytes.push(value);
}
function writeText(bytes, value) {
  const encoded = Buffer.from(value);
  writeVarint(bytes, encoded.length);
  for (const byte of encoded) bytes.push(byte);
}
function pack(bytes) {
  const source = Uint8Array.from(bytes), pages = [];
  for (let offset = 0; offset < source.length; offset += 65536)
    pages.push(deflateRawSync(source.subarray(offset, offset + 65536)));
  return { pages, rawBytes: source.length, compressedBytes: pages.reduce((sum, page) => sum + page.length, 0) };
}
function unpack(packed) {
  const bytes = Buffer.concat(packed.pages.map(page => inflateRawSync(page)));
  let at = 0;
  const integer = () => {
    let value = 0, shift = 0, byte;
    do { byte = bytes[at++]; value += (byte & 127) * 2 ** shift; shift += 7; } while (byte & 128);
    return value;
  };
  const text = () => { const size = integer(); const value = bytes.toString('utf8', at, at + size); at += size; return value; };
  return { integer, text };
}
export function packDictionary(entries) {
  const bytes = [];
  writeVarint(bytes, entries.length);
  for (const entry of entries) {
    writeText(bytes, entry.text); writeVarint(bytes, entry.keys.length);
    for (const key of entry.keys) writeText(bytes, key);
  }
  return pack(bytes);
}
export function unpackDictionary(packed) {
  const reader = unpack(packed), count = reader.integer(), entries = [];
  for (let i = 0; i < count; i++) {
    const text = reader.text(), keys = [], size = reader.integer();
    for (let j = 0; j < size; j++) keys.push(reader.text());
    entries.push({ text, points: Array.from(text), keys });
  }
  return entries;
}
export function packDeletes(index) {
  const bytes = [];
  writeVarint(bytes, index.radius); writeVarint(bytes, index.prefixLength); writeVarint(bytes, index.buckets.size);
  for (const key of [...index.buckets.keys()].sort()) {
    const ids = index.buckets.get(key);
    writeText(bytes, key); writeVarint(bytes, ids.length);
    let previous = 0;
    for (const id of ids) { writeVarint(bytes, id - previous); previous = id; }
  }
  return pack(bytes);
}
export function unpackDeletes(packed) {
  const reader = unpack(packed), radius = reader.integer(), prefixLength = reader.integer();
  const buckets = new Map(), count = reader.integer();
  let references = 0;
  for (let i = 0; i < count; i++) {
    const key = reader.text(), size = reader.integer(), ids = [];
    let previous = 0;
    for (let j = 0; j < size; j++) { previous += reader.integer(); ids.push(previous); }
    buckets.set(key, ids); references += size;
  }
  return { buckets, radius, prefixLength, references };
}
