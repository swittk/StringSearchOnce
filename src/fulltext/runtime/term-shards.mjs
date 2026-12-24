import { inflateRawSync } from 'node:zlib';
import { readBuffer } from './query-pages.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
function offsetAt(bytes, at, width) {
  if (width === 4) return bytes.readUInt32LE(at);
  const value = bytes.readUInt32LE(at) + bytes.readUInt32LE(at + 4) * 4294967296;
  assert(Number.isSafeInteger(value), 'Packet metadata offset exceeds safe integer');
  return value;
}
function locate(bytes, start, count, step, offset, term) {
  let low = 0, high = count;
  while (low < high) {
    const middle = Math.floor((low + high) / 2), at = start + middle * step;
    const left = bytes.readUInt32LE(at), right = bytes.readUInt32LE(at + step);
    assert(left <= right && offset + right <= bytes.length, 'Packet fence extent differs');
    // The producer orders JavaScript strings. UTF-8 byte order differs for
    // supplementary characters relative to some BMP characters.
    const fence = bytes.toString('utf8', offset + left, offset + right);
    if (fence <= term) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}
function variable(bytes, cursor) {
  let value = 0, scale = 1;
  for (let word = 0; word < 5; word++) {
    assert(cursor.at < cursor.end, 'Truncated packet term integer');
    const byte = bytes[cursor.at++];
    assert(word < 4 || byte <= 15, 'Packet term integer exceeds uint32');
    value += (byte & 127) * scale;
    if (!(byte & 128)) {
      assert(word === 0 || byte !== 0, 'Noncanonical packet term integer');
      return value;
    }
    scale *= 128;
  }
  throw new Error('Invalid packet term integer');
}
function shardBounds(bytes, stride) {
  assert(bytes.length >= 52, 'Truncated packet term shard');
  const rows = bytes.readUInt32LE(0), groups = Math.ceil(rows / stride);
  assert(rows > 0 && rows <= 4096, 'Packet shard row count differs');
  const last = 4 + groups * 24, fences = last + 24;
  assert(fences <= bytes.length, 'Packet shard directory extent differs');
  let end = fences;
  for (let column = 0; column < 16; column += 4) end += bytes.readUInt32LE(last + column);
  assert(end === bytes.length, 'Packet shard columns differ');
  return { rows, groups, last, fences };
}
function validateShard(bytes, stride, manifest) {
  const { groups, last } = shardBounds(bytes, stride);
  for (let column = 0; column < 16; column += 4) {
    assert(bytes.readUInt32LE(4 + column) === 0, 'Packet shard column origin differs');
    let previous = 0;
    for (let group = 1; group <= groups; group++) {
      const value = bytes.readUInt32LE(4 + group * 24 + column);
      assert(value >= previous && value <= bytes.readUInt32LE(last + column),
        'Packet shard column order differs');
      previous = value;
    }
  }
  for (let group = 0; group <= groups; group++) {
    const at = 4 + group * 24;
    const block = bytes.readUInt32LE(at + 16), short = bytes.readUInt32LE(at + 20);
    assert(block <= manifest.blocks && short <= block, 'Packet shard block ordinal differs');
  }
}
function validateDirectory(bytes, manifest) {
  const cfg = manifest.packet.shards, width = manifest.packet.offsetBytes;
  const step = 4 + width, fences = (cfg.pages + 1) * step;
  assert(bytes.length >= fences && bytes.readUInt32LE(0) === 0 &&
    offsetAt(bytes, 4, width) === 0, 'Packet shard directory origin differs');
  let key = 0, position = 0, previous;
  for (let i = 0; i < cfg.pages; i++) {
    const nextKey = bytes.readUInt32LE((i + 1) * step);
    const nextPosition = offsetAt(bytes, (i + 1) * step + 4, width);
    assert(nextKey > key && fences + nextKey <= bytes.length && nextPosition > position,
      'Packet shard directory order differs');
    const raw = bytes.subarray(fences + key, fences + nextKey), term = raw.toString('utf8');
    assert(Buffer.from(term).equals(raw) && (previous === undefined || term > previous),
      'Packet shard fence order differs');
    key = nextKey; position = nextPosition; previous = term;
  }
  assert(fences + key === bytes.length && position === manifest.payload.bytes,
    'Packet shard directory extent differs');
}
async function read(bytes, key, file, start, size, stats) {
  const cache = bytes.cache, epoch = bytes.cacheEpoch, cacheEpoch = cache.epoch;
  assert(Number.isSafeInteger(start) && Number.isSafeInteger(size) && start >= 0 && size >= 0 &&
    start + size <= bytes.store.sizes[file], 'Packet metadata range differs');
  const raw = readBuffer(await bytes.store.read(file, start, size));
  assert(raw.length === size, 'Incomplete packet metadata range');
  stats.readCalls++; stats.bytes += size; stats.metadataPages++;
  let value = raw;
  if (file === 'metadata.pages') {
    const { maximum } = bytes.manifest.packet.shards;
    const inflated = inflateRawSync(raw, { maxOutputLength: maximum, chunkSize: maximum + 64, info: true });
    assert(inflated.engine.bytesWritten === raw.length, 'Trailing packet shard bytes');
    value = inflated.buffer;
    validateShard(value, bytes.manifest.packet.shards.stride, bytes.manifest);
  } else validateDirectory(value, bytes.manifest);
  return key && epoch === bytes.cacheEpoch && cacheEpoch === cache.epoch
    ? cache.set(key, value) ?? value : value;
}
function framePrefix(bytes, fp, short, manifest) {
  if (manifest.packet.version !== 8) return;
  const count = short % 32;
  assert(fp.at + count <= fp.end, 'Truncated packet frequency prefix');
  const prefix = new Uint8Array(32);
  prefix.set(bytes.subarray(fp.at, fp.at + count));
  fp.at += count;
  return prefix;
}

export function lookup(bytes, term, stride, stats, manifest) {
  const { rows, groups, last, fences } = shardBounds(bytes, stride);
  const group = locate(bytes, 4, groups, 24, fences, term);
  if (group < 0) return;
  const base = 4 + group * 24;
  const widths = fences + bytes.readUInt32LE(last);
  const tail = widths + bytes.readUInt32LE(last + 4), dfs = tail + bytes.readUInt32LE(last + 8);
  const wp = { at: widths + bytes.readUInt32LE(base + 4), end: widths + bytes.readUInt32LE(base + 28) };
  const fp = { at: dfs + bytes.readUInt32LE(base + 12), end: dfs + bytes.readUInt32LE(base + 36) };
  let at = tail + bytes.readUInt32LE(base + 8), block = bytes.readUInt32LE(base + 16);
  let short = bytes.readUInt32LE(base + 20), match = 0, previousLength = 0;
  const prefix = framePrefix(bytes, fp, short, manifest);
  const tailEnd = tail + bytes.readUInt32LE(base + 32), wanted = Buffer.from(term);
  const count = Math.min(rows - group * stride, stride);
  for (let row = 0; row < count; row++) {
    const common = variable(bytes, wp), suffix = variable(bytes, wp), df = variable(bytes, fp) + 1;
    const blocks = Math.ceil(df / 256);
    assert(common <= previousLength && suffix > 0 && at + suffix <= tailEnd &&
      df <= manifest.documents && block + blocks <= manifest.blocks, 'Packet term extent differs');
    const maximum = blocks > 1 ? bytes.readDoubleLE(fp.at) : undefined;
    if (blocks > 1) {
      assert(fp.at + 8 <= fp.end && Number.isFinite(maximum) && maximum >= 0,
        'Invalid packet term score bound');
    }
    if (prefix && blocks === 1) prefix[short % 32] = df - 1;
    previousLength = common + suffix;
    if (common <= match) {
      match = common;
      while (match < wanted.length && match < previousLength && bytes[at + match - common] === wanted[match]) match++;
      if (match === wanted.length && match === previousLength) {
        stats.compactLeafKeyRowsScanned = (stats.compactLeafKeyRowsScanned ?? 0) + row + 1;
        stats.compactLeafFieldRowsScanned = (stats.compactLeafFieldRowsScanned ?? 0) + row + 1;
        const result = { term, df, blocks, firstBlock: block, short, maxScore: maximum };
        if (prefix && blocks === 1) result.prefix = prefix.subarray(0, short % 32 + 1);
        return result;
      }
    }
    block += blocks;
    if (blocks === 1) short++;
    else fp.at += 8;
    at += suffix;
  }
}
export async function shardTerm(bytes, term, stats) {
  const { manifest, cache, scope } = bytes, cfg = manifest.packet.shards;
  if (!cfg.pages) return;
  const directoryKey = scope + ':shards', width = manifest.packet.offsetBytes, step = 4 + width;
  let directory = cache.get(directoryKey);
  if (directory) stats.cacheHits++;
  else directory = await read(bytes, directoryKey, 'metadata.offsets', 0, manifest.directory.bytes, stats);
  const page = locate(directory, 0, cfg.pages, step, (cfg.pages + 1) * step, term);
  if (page < 0) return;
  const start = offsetAt(directory, page * step + 4, width);
  const size = offsetAt(directory, (page + 1) * step + 4, width) - start, key = scope + ':shard:' + page;
  const index = cache.get(key);
  if (index) {
    stats.cacheHits++;
    const count = index.readUInt32LE(0);
    const group = locate(index, 4, count, 24, 4 + (count + 1) * 24, term);
    if (group < 0) return;
    const hit = cache.get(key + ':' + group);
    if (hit) { stats.cacheHits++; return lookup(hit, term, cfg.stride, stats, manifest); }
  }
  const epoch = bytes.cacheEpoch, cacheEpoch = cache.epoch;
  const decoded = await read(bytes, null, 'metadata.pages', start, size, stats);
  if (epoch !== bytes.cacheEpoch || cacheEpoch !== cache.epoch)
    return lookup(decoded, term, cfg.stride, stats, manifest);
  const { rows, groups, last, fences } = shardBounds(decoded, cfg.stride);
  const high = fences + decoded.readUInt32LE(last), token = Buffer.allocUnsafeSlow(high);
  decoded.copy(token, 0, 0, high); token.writeUInt32LE(groups, 0); cache.set(key, token);
  const group = locate(decoded, 4, groups, 24, fences, term);
  if (group < 0) return;
  const base = 4 + group * 24;
  let length = 52;
  for (let column = 0; column < 16; column += 4)
    length += decoded.readUInt32LE(base + column + 24) - decoded.readUInt32LE(base + column);
  const slab = Buffer.allocUnsafeSlow(length);
  slab.writeUInt32LE(Math.min(rows - group * cfg.stride, cfg.stride), 0);
  decoded.copy(slab, 4, base, base + 48);
  let from = fences, to = 52;
  for (let column = 0; column < 16; column += 4) {
    const left = decoded.readUInt32LE(base + column), right = decoded.readUInt32LE(base + column + 24);
    slab.writeUInt32LE(0, 4 + column); slab.writeUInt32LE(right - left, 28 + column);
    decoded.copy(slab, to, from + left, from + right);
    from += decoded.readUInt32LE(last + column); to += right - left;
  }
  cache.set(key + ':' + group, slab);
  return lookup(slab, term, cfg.stride, stats, manifest);
}

/** Sequential immutable term metadata for segment compaction. */
export async function* shardTerms(bytes, stats, check) {
  for await (const group of shardTermGroups(bytes, stats, check)) yield* group;
}
/** The same terms in arrays. Those which end before the term `wanted` returns are skipped. */
export async function* shardTermGroups(bytes, stats, check, wanted = () => '') {
  const manifest = bytes.manifest, cfg = manifest.packet.shards;
  if (!cfg.pages) return;
  const width = manifest.packet.offsetBytes, step = 4 + width;
  const directory = await read(bytes, null, 'metadata.offsets', 0, manifest.directory.bytes, stats);
  const directoryFences = (cfg.pages + 1) * step;
  for (let page = 0; page < cfg.pages; page++) {
    check();
    if (page + 1 < cfg.pages && directory.toString('utf8', directoryFences + directory.readUInt32LE((page + 1) * step),
      directoryFences + directory.readUInt32LE((page + 2) * step)) <= wanted()) continue;
    const start = offsetAt(directory, page * step + 4, width);
    const size = offsetAt(directory, (page + 1) * step + 4, width) - start;
    const raw = await read(bytes, null, 'metadata.pages', start, size, stats);
    const { rows, groups, last, fences } = shardBounds(raw, cfg.stride);
    const widths = fences + raw.readUInt32LE(last);
    const tail = widths + raw.readUInt32LE(last + 4), dfs = tail + raw.readUInt32LE(last + 8);
    let key = Buffer.allocUnsafeSlow(64);
    for (let group = 0; group < groups; group++) {
      check();
      const base = 4 + group * 24, found = [];
      if (group + 1 < groups && raw.toString('utf8', fences + raw.readUInt32LE(base + 24),
        fences + raw.readUInt32LE(base + 48)) <= wanted()) continue;
      const wp = { at: widths + raw.readUInt32LE(base + 4), end: widths + raw.readUInt32LE(base + 28) };
      const fp = { at: dfs + raw.readUInt32LE(base + 12), end: dfs + raw.readUInt32LE(base + 36) };
      let at = tail + raw.readUInt32LE(base + 8), block = raw.readUInt32LE(base + 16);
      let short = raw.readUInt32LE(base + 20), previousLength = 0;
      // The lists of one frame share this, since each needs only the part before it.
      let prefix = framePrefix(raw, fp, short, manifest);
      const tailEnd = tail + raw.readUInt32LE(base + 32);
      for (let row = 0; row < Math.min(rows - group * cfg.stride, cfg.stride); row++) {
        const common = variable(raw, wp), suffix = variable(raw, wp), df = variable(raw, fp) + 1;
        const blocks = Math.ceil(df / 256), length = common + suffix;
        assert(common <= previousLength && suffix > 0 && at + suffix <= tailEnd &&
          df <= manifest.documents && block + blocks <= manifest.blocks, 'Packet term extent differs');
        if (length > key.length) {
          const next = Buffer.allocUnsafeSlow(Math.max(length, key.length * 2));
          key.copy(next, 0, 0, common); key = next;
        }
        raw.copy(key, common, at, at + suffix);
        const term = key.toString('utf8', 0, length);
        let maximum;
        if (blocks > 1) {
          assert(fp.at + 8 <= fp.end, 'Truncated packet term score bound');
          maximum = raw.readDoubleLE(fp.at); fp.at += 8;
          assert(Number.isFinite(maximum) && maximum >= 0, 'Invalid packet term score bound');
        }
        const result = { term, df, blocks, firstBlock: block, short, maxScore: maximum };
        if (prefix && blocks === 1) {
          if (short % 32 === 0) prefix = new Uint8Array(32);
          prefix[short % 32] = df - 1;
          result.prefix = prefix;
        }
        found.push(result);
        block += blocks; if (blocks === 1) short++;
        previousLength = length; at += suffix;
      }
      assert(wp.at === wp.end && fp.at === fp.end && at === tailEnd, 'Packet term column extent differs');
      yield found;
    }
  }
}
