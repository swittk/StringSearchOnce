import { readBuffer } from './query-pages.mjs';
import { inflateRawSync } from 'node:zlib';

export const PACKET_FORMAT = 'hybrid-remapped-packets-v2';
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const safe = value => Number.isSafeInteger(value) && value >= 0;

/** Validate the persisted section map before any query can request a range. */
export function validatePacketManifest(manifest) {
  const packet = manifest.packet;
  if (manifest.format !== PACKET_FORMAT) {
    assert(packet === undefined, 'Packet metadata requires its own format');
    return;
  }
  // The postings of these documents are in separate slices.
  if (packet?.sliced) return;
  assert(packet && (packet.version === 4 || packet.version === 8) && (packet.offsetBytes === 4 || packet.offsetBytes === 8) &&
    manifest.remappedDocuments && !manifest.positionPages && manifest.positions,
    'Unsupported packet format');
  const names = ['long.h', 'short.h', 'long.k', 'short.k', 'rank', 'model', 'table', 'short.p', 'long.p'];
  for (const name of names) assert(safe(packet[name]), 'Invalid packet section offset');
  const width = packet.offsetBytes, stride = 2 * width + 16;
  const paged = packet.version === 8, modelBytes = packet.modelBytes;
  // A slice names the stream of its tables, and has pages of descriptors of any number of rows.
  assert(typeof packet.modelMap === 'boolean' && safe(modelBytes) &&
    (packet.shared ? paged && packet.modelMap && modelBytes === 0 : packet.modelMap ? modelBytes >= 2206 && modelBytes < 47564 && (modelBytes - 2162) % 44 === 0
      : modelBytes === 47564), 'Packet probability model extent differs');
  let tables = 0;
  if (!paged) {
    assert(Array.isArray(packet.tableSlots) && packet.tableSlots.length === 21,
      'Packet probability table directory differs');
    for (const slot of packet.tableSlots) {
      assert(slot === -1 || slot === tables, 'Packet probability table slot differs');
      if (slot !== -1) tables++;
    }
  }
  assert(packet['long.h'] === 0 && packet['short.p'] === 0 &&
    packet['short.h'] <= packet['long.k'] && packet['long.k'] <= packet['short.k'] &&
    packet['short.k'] <= packet.model && packet.rank === packet.model &&
    packet.model + modelBytes === packet.table &&
    packet.table + (packet.shared ? 0 : paged ? BAND_BYTES : tables * 16384) === manifest.streams.heads.bytes &&
    packet['long.p'] <= manifest.streams.positions.bytes &&
    manifest.scores.entries === 0 && manifest.scores.file.bytes === 0,
    'Packet section extents differ');
  const longKeys = packet['short.k'] - packet['long.k'];
  const shortKeys = packet.model - packet['short.k'];
  assert(longKeys >= width && (paged || (longKeys - 2 * width) % stride === 0) &&
    shortKeys >= 2 * width && shortKeys % (2 * width) === 0, 'Packet directory extent differs');
  const longBlocks = paged ? packet.longRows : (longKeys - 2 * width) / stride;
  if (paged) {
    assert(width === 4 && safe(longBlocks) && (packet.shared || longBlocks >= DIRECTORY_ROWS) &&
      longKeys >= directoryBytes(longBlocks), 'Packet directory size differs');
  }
  const shortTerms = manifest.blocks - longBlocks;
  assert(safe(shortTerms) && shortTerms <= manifest.vocabulary &&
    shortKeys === (Math.ceil(shortTerms / 32) + 1) * 2 * width,
    'Packet block coverage differs');
  const shards = packet.shards;
  assert(shards && shards.stride === 256 && safe(shards.pages) &&
    shards.pages <= manifest.vocabulary && safe(shards.maximum) &&
    (manifest.vocabulary === 0 ? shards.pages === 0 && shards.maximum === 0 && manifest.payload.bytes === 0
      : shards.pages > 0 && shards.maximum >= 52) &&
    manifest.directory.bytes >= (shards.pages + 1) * (4 + width),
    'Packet vocabulary extent differs');
}

// Each page has an independent predictor and one following descriptor.
// This keeps both end offsets and the second score witness local.
export const DIRECTORY_ROWS = 128;
export const DESCRIPTOR_BYTES = 24;
export const directoryBytes = rows => 4 * (1 + Math.ceil(rows / DIRECTORY_ROWS));

function word(bytes, i, n) {
  return (bytes[i] | bytes[i + n] << 8 | bytes[i + 2 * n] << 16 | bytes[i + 3 * n] << 24) >>> 0;
}

export function restoreDirectory(bytes, n) {
  const size = (n + 1) * DESCRIPTOR_BYTES;
  if (bytes.length === size) return bytes;
  const length = 28 * n + DESCRIPTOR_BYTES;
  const { buffer, engine } = inflateRawSync(bytes, { info: true, maxOutputLength: length, chunkSize: length + 32 });
  if (buffer.length !== length || engine.bytesWritten !== bytes.length)
    throw Error('Packet directory page extent differs');
  const out = Buffer.allocUnsafeSlow(size);
  let head = 0, position = 0, last = -1;
  for (let i = 0; i < n; i++) {
    const at = i * DESCRIPTOR_BYTES;
    head += word(buffer, i, n);
    position += word(buffer, i + 4 * n, n);
    const first = (last + 1 + word(buffer, i + 8 * n, n)) >>> 0;
    last = (first + word(buffer, i + 12 * n, n)) >>> 0;
    const unit = word(buffer, i + 16 * n, n);
    const weighted = word(buffer, i + 20 * n, n);
    const extra = word(buffer, i + 24 * n, n);
    out.writeUInt32LE(head, at);
    out.writeUInt32LE(position, at + 4);
    out.writeUInt32LE(first, at + 8);
    out.writeUInt32LE(last, at + 12);
    out.writeUInt32LE((unit | weighted << 21) >>> 0, at + 16);
    out.writeUInt32LE((weighted >>> 11 | extra << 10) >>> 0, at + 20);
  }
  buffer.copy(out, n * DESCRIPTOR_BYTES, 28 * n);
  return out;
}

export async function fetchDirectoryPage(bytes, page, key, stats) {
  const cfg = bytes.manifest.packet, epoch = bytes.cacheEpoch, serial = bytes.cache.epoch;
  const size = directoryBytes(cfg.longRows), base = cfg['long.k'], stop = cfg['short.k'] - size;
  // Read 2048 adjacent offset pairs with one overlapping endpoint.
  // Bound a cold lookup independently of the total number of blocks.
  const chunk = Math.floor(page / 2048) * 8192;
  const directory = await bytes.listSpan(stop + chunk, Math.min(8196, size - chunk), stats);
  const start = base + directory.readUInt32LE(page * 4 - chunk);
  const end = base + directory.readUInt32LE(page * 4 + 4 - chunk);
  const n = Math.min(DIRECTORY_ROWS, cfg.longRows - page * DIRECTORY_ROWS);
  if (start >= end || end > stop || end - start > (n + 1) * DESCRIPTOR_BYTES)
    throw Error('Packet directory offsets differ');
  const input = await bytes.store.read('postings.heads', start, end - start);
  if (input.length !== end - start) throw Error('Incomplete packet directory page');
  stats.readCalls++; stats.bytes += input.length;
  const raw = restoreDirectory(readBuffer(input), n);
  if (epoch === bytes.cacheEpoch && serial === bytes.cache.epoch)
    return bytes.cache.admitDirectory?.(key, raw) ?? bytes.cache.set(key, raw) ?? raw;
  return raw;
}

// 21 gap widths x 12 field patterns. Each stored row consists of the
// cumulative upper endpoints of the 252 rANS intervals.
export const BAND_COUNT = 64;
export const BAND_SYMBOLS = 252;
export const BAND_BYTES = BAND_COUNT * BAND_SYMBOLS * 2;
/** Bytes before the words of a decoding table. */
export const BAND_INDEX = 1024;

export function expandBand(source, band) {
  // Words for the symbols in use, each with its symbol, frequency and first
  // state. The first bytes give the word of every fourth state; those between
  // them follow.
  let low = 0, used = 0;
  for (let i = 0; i < BAND_SYMBOLS; i++) {
    const high = source.readUInt16LE(2 * (band * BAND_SYMBOLS + i));
    if (high > low) used++;
    low = high;
  }
  const table = Buffer.allocUnsafeSlow(BAND_INDEX + 4 * used);
  low = used = 0;
  for (let i = 0; i < BAND_SYMBOLS; i++) {
    const high = source.readUInt16LE(2 * (band * BAND_SYMBOLS + i));
    if (high < low || high > 4096) throw Error('Invalid packet model interval');
    if (high === low) continue;
    table.writeUInt32LE((i | ((high - low - 1) << 8) | (low << 20)) >>> 0, BAND_INDEX + 4 * used);
    table.fill(used++, Math.ceil(low / 4), Math.ceil(high / 4));
    low = high;
  }
  if (low !== 4096) throw Error('Incomplete packet model');
  return table;
}

export function bandTable(bytes, band, stats) {
  if (!(band < BAND_COUNT)) throw Error('Invalid packet model number');
  if (bytes.model) return bytes.model.band(band, stats);
  // Every block looks its table up, so keep the keys.
  const key = (bytes.bandKeys ??= [])[band] ??= bytes.scope + ':band:' + band, { cache } = bytes;
  const hit = cache.get(key);
  if (hit) { stats.cacheHits++; return hit; }
  return readBand(bytes, band, key, stats, bytes.cacheEpoch, cache.epoch);
}
async function readBand(bytes, band, key, stats, epoch, serial) {
  const { cache } = bytes;
  const table = expandBand(await bytes.listSpan(bytes.manifest.packet.table, BAND_BYTES, stats), band);
  if (epoch !== bytes.cacheEpoch || serial !== cache.epoch) return table;
  return cache.admitDirectory?.(key, table) ?? cache.set(key, table) ?? table;
}
