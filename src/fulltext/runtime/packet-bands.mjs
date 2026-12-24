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
