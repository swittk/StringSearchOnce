import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { postingNameKey } from '../../../dist/index.js';
import { nextRow } from './dictionary.mjs';

function rootsFor(kinds) { return ['w|', ...kinds.map(kind => postingNameKey(kind, ''))]; }

// Keep only adjacency arrays and terminal field bits after the build.
// Query-time term strings come from the traversed path; no word dictionary is retained.
export function buildPackedTrie(dictionary, kinds) {
  const roots = rootsFor(kinds), rootIds = new Map(roots.map((root, i) => [root, i]));
  // Sort by code-point sequence, including strings with isolated surrogate units.
  // UTF-16 order alone need not keep such code-point prefixes contiguous.
  const entries = dictionary.slice().sort((a, b) => {
    const length = Math.min(a.points.length, b.points.length);
    for (let i = 0; i < length; i++) {
      const order = a.points[i].codePointAt(0) - b.points[i].codePointAt(0);
      if (order) return order;
    }
    return a.points.length - b.points.length;
  });
  const commonPrefix = (a, b) => {
    let length = 0;
    while (length < a.length && length < b.length && a[length] === b[length]) length++;
    return length;
  };
  let count = 1, previous = [];
  for (const entry of entries) {
    count += entry.points.length - commonPrefix(previous, entry.points);
    previous = entry.points;
  }
  const maskWords = Math.ceil(roots.length / 32);
  const offsets = new Uint32Array(count + 1), points = new Uint32Array(count - 1);
  const targets = new Uint32Array(count - 1), masks = new Uint32Array(count * maskWords);
  const parents = new Uint32Array(count - 1), edgePoints = new Uint32Array(count - 1);
  const path = [0];
  let next = 1;
  previous = [];
  for (const entry of entries) {
    const common = commonPrefix(previous, entry.points);
    path.length = common + 1;
    for (let i = common; i < entry.points.length; i++) {
      const parent = path[path.length - 1], child = next++;
      parents[child - 1] = parent; edgePoints[child - 1] = entry.points[i].codePointAt(0);
      offsets[parent + 1]++; path.push(child);
    }
    const terminal = path[path.length - 1];
    for (const key of entry.keys) {
      const root = rootIds.get(key.slice(0, key.length - entry.text.length));
      masks[terminal * maskWords + (root >>> 5)] |= 1 << (root & 31);
    }
    previous = entry.points;
  }
  for (let i = 1; i <= count; i++) offsets[i] += offsets[i - 1];
  const cursor = offsets.slice(0, count);
  for (let child = 1; child < count; child++) {
    const edge = cursor[parents[child - 1]]++;
    points[edge] = edgePoints[child - 1]; targets[edge] = child;
  }
  return { roots, maskWords, offsets, points, targets, masks,
    byteLength: offsets.byteLength + points.byteLength + targets.byteLength + masks.byteLength };
}

export function packedTrieLookup(index, query, stats, limits) {
  const found = [], path = [], length = query.points.length;
  const enter = () => {
    if (stats.trieStates >= (limits.trieStates ?? Infinity)) { stats.caps.add('trieStates'); return false; }
    stats.trieStates++; return true;
  };
  const terminal = at => {
    for (let word = 0; word < index.maskWords; word++) if (index.masks[at * index.maskWords + word]) return true;
    return false;
  };
  const collect = at => {
    if (!enter()) return;
    if (terminal(at)) found.push({ text: path.join(''), node: at });
    for (let edge = index.offsets[at]; edge < index.offsets[at + 1]; edge++) {
      if (stats.caps.has('trieStates')) break;
      path.push(String.fromCodePoint(index.points[edge]));
      collect(index.targets[edge]); path.pop();
    }
  };
  const visit = (at, previous, older, previousPoint, best) => {
    if (!enter()) return;
    if (query.scope === 'prefix' && previous[length] <= query.radius) {
      if (terminal(at)) found.push({ text: path.join(''), node: at });
      for (let edge = index.offsets[at]; edge < index.offsets[at + 1]; edge++) {
        if (stats.caps.has('trieStates')) break;
        path.push(String.fromCodePoint(index.points[edge]));
        collect(index.targets[edge]); path.pop();
      }
      return;
    }
    if (terminal(at) && (query.scope === 'infix' ? best : previous[length]) <= query.radius)
      found.push({ text: path.join(''), node: at });
    for (let edge = index.offsets[at]; edge < index.offsets[at + 1]; edge++) {
      if (stats.caps.has('trieStates')) break;
      const point = String.fromCodePoint(index.points[edge]);
      const { row, minimum } = nextRow(query.points, point, path.length + 1, previous, older, previousPoint,
        query.transpose, query.scope === 'infix');
      if (query.scope === 'infix' || minimum <= query.radius) {
        path.push(point);
        visit(index.targets[edge], row, previous, point, Math.min(best, row[length]));
        path.pop();
      }
    }
  };
  const initial = Uint16Array.from({ length: length + 1 }, (_, i) => i);
  visit(0, initial, undefined, undefined, initial[length]);
  return found;
}

export function packedTermKeys(index, match) {
  const keys = [];
  for (let root = 0; root < index.roots.length; root++)
    if (index.masks[match.node * index.maskWords + (root >>> 5)] & (1 << (root & 31)))
      keys.push(index.roots[root] + match.text);
  return keys;
}

export function encodePackedTrie(index) {
  const count = index.offsets.length - 1;
  const bytes = new Uint8Array(8 + index.byteLength), view = new DataView(bytes.buffer);
  view.setUint32(0, count, true); view.setUint32(4, index.maskWords, true);
  let offset = 8;
  for (const array of [index.offsets, index.points, index.targets, index.masks]) {
    for (const value of array) { view.setUint32(offset, value, true); offset += 4; }
  }
  const pages = [];
  for (let offset = 0; offset < bytes.length; offset += 65536)
    pages.push(deflateRawSync(bytes.subarray(offset, offset + 65536)));
  return { pages, rawBytes: bytes.length, compressedBytes: pages.reduce((sum, page) => sum + page.byteLength, 0) };
}

export function decodePackedTrie(packed, kinds) {
  const bytes = Buffer.concat(packed.pages.map(page => inflateRawSync(page)));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(0, true), maskWords = view.getUint32(4, true);
  let offset = 8;
  const read = length => {
    const values = new Uint32Array(length);
    for (let at = 0; at < length; at++) { values[at] = view.getUint32(offset, true); offset += 4; }
    return values;
  };
  const offsets = read(count + 1), points = read(count - 1), targets = read(count - 1), masks = read(count * maskWords);
  return { roots: rootsFor(kinds), maskWords, offsets, points, targets, masks,
    byteLength: offsets.byteLength + points.byteLength + targets.byteLength + masks.byteLength };
}
