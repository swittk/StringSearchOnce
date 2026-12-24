import { readBuffer } from './byte-view.mjs';
import { inflateRawSync } from 'node:zlib';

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
