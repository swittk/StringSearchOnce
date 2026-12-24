import { BAND_BYTES } from './packet-bands.mjs';
import { DIRECTORY_ROWS, directoryBytes } from './packet-directory.mjs';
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
