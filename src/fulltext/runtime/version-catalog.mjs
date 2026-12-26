import { deflate, inflate } from './raw-deflate.mjs';
import { ByteWriter } from './run-bytes.mjs';

// A copy-on-write tree from document IDs to their current versions, ordered by
// the bytes of the JSON identity. A leaf stores an offset directory, followed by
// length-tagged key and value pairs. Internal pages are deflated JSON rows with
// the least key, generation, ID and size of each child. A version is four times
// its revision plus its flags. A leaf row stores the flags in one byte, followed
// by the revision as a double.
const PAGE = 16384, FAN = 64;
export const catalogStream = id => 'catalog-' + id;
export const versionKey = id => Buffer.from(JSON.stringify(id));

function encodeBranch(rows) {
  return deflate(JSON.stringify(rows.map(({ key, child }) =>
    [key.toString(), child.generation, child.id, child.bytes])), { level: 1 });
}
export function decodeBranch(bytes, height) {
  return JSON.parse(inflate(bytes).toString()).map(([key, generation, id, size]) =>
    ({ key: Buffer.from(key), child: { generation, id, bytes: size, height: height - 1 } }));
}
const leafRows = page => page.readUInt32LE(0) / 4 - 1;
/** Merge changes into a leaf. Unchanged rows are copied as ranges of bytes.
 * Rows up to the revision `floor` are left out. */
function editLeaf(page, changes, begin, end, floor) {
  const count = page ? leafRows(page) : 0, rows = new ByteWriter((page?.length ?? 0) + 4096);
  const starts = new Uint32Array(count + end - begin + 1);
  let used = 0, next = 0;
  const copy = stop => {
    if (next === stop) return;
    const from = page.readUInt32LE(4 * next), at = rows.at;
    for (let i = next; i < stop; i++) starts[used++] = at + page.readUInt32LE(4 * i) - from;
    rows.copy(page, from, page.readUInt32LE(4 * stop)); next = stop;
  };
  const keep = stop => {
    for (let i = next; i < stop; i++) if (page.readDoubleLE(page.readUInt32LE(4 * i + 4) - 8) <= floor) {
      copy(i); next = i + 1;
    }
    copy(stop);
  };
  for (let i = begin; i < end; i++) {
    const { key, value } = changes[i], [at, found] = place(page, count, next, key);
    keep(at);
    if (found) next++;
    if (value === undefined) continue;
    starts[used++] = rows.at;
    rows.integer(9); rows.copy(key, 0, key.length); rows.reserve(9);
    rows.raw[rows.at++] = value % 4; rows.at = rows.raw.writeDoubleLE(Math.floor(value / 4), rows.at);
  }
  keep(count);
  starts[used] = rows.at;
  return { bytes: rows.used(), starts, count: used };
}
/** The first row from `low` whose key is not less, and whether it is equal. */
function place(page, high, low, key) {
  while (low < high) {
    const middle = (low + high) >>> 1, start = page.readUInt32LE(middle * 4), end = page.readUInt32LE(middle * 4 + 4);
    const order = page.compare(key, 0, key.length, start + 1, end - page[start]);
    if (order === 0) return [middle, true];
    if (order < 0) low = middle + 1; else high = middle;
  }
  return [low, false];
}
function lookup(page, key) {
  const [at, found] = place(page, leafRows(page), 0, key);
  if (!found) return;
  const end = page.readUInt32LE(at * 4 + 4);
  return 4 * page.readDoubleLE(end - 8) + page[end - 9];
}
/** The last child whose least key does not exceed the key. */
function childFor(rows, key) {
  let low = 0, high = rows.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (Buffer.compare(rows[middle].key, key) <= 0) low = middle + 1; else high = middle;
  }
  return rows[low - 1]?.child;
}

// Each operation supplies its own counting store. Parsed pages remain local to
// that request, except a root, which lasts as long as its snapshot. Only
// immutable raw leaves enter a reader's charged cache.
const requests = new WeakMap(), roots = new WeakMap(), refKey = ref => ref.generation + '\0' + ref.id;
export const cacheKey = ref => 'catalog:' + refKey(ref);
function load(store, ref, pages) {
  let cache = requests.get(store);
  if (!cache) requests.set(store, cache = new Map());
  const id = refKey(ref), page = cache.get(id);
  if (!page) return fetchPage(store, ref, pages, cache, id);
  // Internal pages in use outlast the leaves below them.
  if (ref.height) { cache.delete(id); cache.set(id, page); }
  return page;
}
async function fetchPage(store, ref, pages, cache, id) {
  const key = cacheKey(ref), epoch = pages?.epoch, read = () => store.read(ref.generation, catalogStream(ref.id), 0, ref.bytes);
  let page = pages?.get(key);
  if (!page) {
    page = await read();
    if (!ref.height) page = decodeVersions(page);
    if (pages && pages.epoch === epoch) page = pages.set(key, page);
  }
  if (ref.height) page = decodeBranch(page, ref.height);
  if (cache.size >= 16) cache.delete(cache.keys().next().value);
  cache.set(id, page);
  return page;
}
/** The version of every key, or undefined. Keys are visited in tree order, so
 * that one request reads each page once however its keys are ordered. */
export async function readVersions(store, root, keys, pages) {
  const values = new Array(keys.length), order = keys.map((_, i) => i);
  order.sort((a, b) => Buffer.compare(keys[a], keys[b]));
  for (const i of order) {
    const key = keys[i];
    let ref = root, page;
    if (root?.height) {
      page = roots.get(root);
      if (!page) roots.set(root, page = await load(store, root, pages));
      ref = childFor(page, key);
    }
    while (ref) {
      page = load(store, ref, pages);
      if (page instanceof Promise) page = await page;
      if (!ref.height) break;
      ref = childFor(page, key);
    }
    values[i] = ref ? lookup(page, key) : undefined;
  }
  return values;
}
/** Replace values, or remove rows without one, in new pages along their paths.
 * Those pages also lose their versions up to the revision `floor`. */
export async function changeVersions(store, sink, root, generation, changes, check = () => {}, floor = -1) {
  const written = [], retired = [], stats = { writeCalls: 0, writeBytes: 0, retiredBytes: 0 };
  async function write(bytes, height, key) {
    const child = { generation, id: written.length, bytes: bytes.length, height };
    check();
    await sink.write(generation, catalogStream(child.id), 0, bytes);
    check();
    written.push(child); stats.writeCalls++; stats.writeBytes += bytes.length;
    return { key, child };
  }
  // Split evenly into as few pages as fit their target.
  async function saveLeaf({ bytes, starts, count }) {
    const refs = [];
    for (let from = 0; from < count;) {
      const remaining = starts[count] - starts[from] + 4 * (count - from);
      const budget = remaining / Math.ceil(remaining / PAGE);
      let to = from + 1;
      while (to < count && starts[to] - starts[from] + 4 * (to - from) < budget) to++;
      const key = Buffer.from(bytes.subarray(starts[from] + 1, starts[from + 1] - bytes[starts[from]]));
      refs.push(await write(encodeVersions(bytes, starts, from, to), 0, key));
      from = to;
    }
    return refs;
  }
  async function saveBranch(rows, height) {
    const refs = [];
    for (let from = 0; from < rows.length;) {
      const remaining = rows.length - from, to = from + Math.ceil(remaining / Math.ceil(remaining / FAN));
      refs.push(await write(encodeBranch(rows.slice(from, to)), height, rows[from].key));
      from = to;
    }
    return refs;
  }
  async function edit(ref, begin, end) {
    check();
    const page = ref && await load(store, ref);
    if (ref) { retired.push(ref); stats.retiredBytes += ref.bytes; }
    if (!ref?.height) return saveLeaf(editLeaf(page, changes, begin, end, floor));
    const rows = [];
    for (let i = 0; i < page.length; i++) {
      let stop = begin;
      while (stop < end && (i + 1 === page.length || Buffer.compare(changes[stop].key, page[i + 1].key) < 0)) stop++;
      if (begin === stop) rows.push(page[i]);
      else rows.push(...await edit(page[i].child, begin, stop));
      begin = stop;
    }
    return saveBranch(rows, ref.height);
  }
  changes = changes.slice().sort((a, b) => Buffer.compare(a.key, b.key));
  let refs = await edit(root, 0, changes.length);
  while (refs.length > 1) refs = await saveBranch(refs, refs[0].child.height + 1);
  return { root: refs[0]?.child ?? null, written, retired, stats };
}
/** Every page of one immutable tree, for its retirement. */
export async function* versionReferences(store, root, check = () => {}) {
  if (!root) return;
  check();
  yield root;
  if (root.height) for (const { child } of await load(store, root)) yield* versionReferences(store, child, check);
}
/** Every document of a tree and its version, in key order. */
export async function* versionRows(store, root, check = () => {}) {
  if (!root) return;
  check();
  const page = await load(store, root);
  if (root.height) {
    for (const { child } of page) yield* versionRows(store, child, check);
    return;
  }
  for (let i = 0, count = leafRows(page); i < count; i++) {
    const start = page.readUInt32LE(4 * i), end = page.readUInt32LE(4 * i + 4);
    yield { key: page.subarray(start + 1, end - page[start]), value: 4 * page.readDoubleLE(end - 8) + page[end - 9] };
  }
}

// Each version consists of a flags byte and eight revision bytes. The page
// starts with its directory size, followed by one key length per row.
const WIDTH = 9;

/** Encode rows of a value size, key and value each, given the start of every
 * row and the end of the last. */
export function encodeVersions(rows, starts, first, stop) {
  const n = stop - first, directory = 4 * (n + 1), from = starts[first];
  const packed = Buffer.allocUnsafeSlow(directory + starts[stop] - from - n), values = packed.length - WIDTH * n;
  packed.writeUInt32LE(directory, 0);
  let at = directory, previous = 0, width = 0;
  for (let i = 0; i < n; i++) {
    const key = starts[first + i] + 1, length = starts[first + i + 1] - key - WIDTH;
    if (rows[key - 1] !== WIDTH) throw Error('Unexpected version entry');
    packed.writeUInt32LE(length, 4 * (i + 1));
    const count = Math.min(width, length);
    for (let j = 0; j < count; j++) packed[at++] = rows[key + j] - rows[previous + j];
    at += rows.copy(packed, at, key + count, key + length);
    for (let j = 0; j < WIDTH; j++) packed[values + n * j + i] = rows[key + length + j];
    previous = key; width = length;
  }
  if (at !== values) throw Error('Version key extent differs');
  return deflate(packed, { level: 1 });
}

export function decodeVersions(bytes) {
  const packed = inflate(bytes, undefined, 20480, 16);
  const directory = packed.readUInt32LE(0), n = directory / 4 - 1;
  const values = packed.length - n * WIDTH;
  if (!Number.isInteger(n) || n < 1 || values < directory) throw Error('Invalid version directory');
  const raw = Buffer.allocUnsafeSlow(packed.length + n);
  let from = directory, to = directory, previous = 0, length = 0;
  for (let i = 0; i < n; i++) {
    const width = packed.readUInt32LE(4 * (i + 1));
    if (!width || from + width > values) throw Error('Invalid version key length');
    raw.writeUInt32LE(to, 4 * i);
    raw[to++] = WIDTH;
    const count = Math.min(length, width);
    for (let j = 0; j < count; j++) raw[to + j] = raw[previous + j] + packed[from + j];
    packed.copy(raw, to + count, from + count, from + width);
    previous = to;
    length = width;
    from += width;
    to += width;
    for (let j = 0; j < WIDTH; j++) raw[to++] = packed[values + n * j + i];
  }
  if (from !== values) throw Error('Version key extent differs');
  raw.writeUInt32LE(to, 4 * n);
  return raw;
}
