import { PacketRansReader } from './packet-rans.mjs';
import { checkPacket, shortFrame } from './packet.mjs';
import { readResidues } from './position-residues.mjs';
import { indexedPositionLengths } from './bounded-position-reader.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
const add = (stats, name, count) => { stats[name] = (stats[name] ?? 0) + count; };

/** Attach one residue mask per field of the current block. A short list also
 * replays the lists before it in the same frame. */
export async function packetResidues(cursor) {
  const { reader, meta, block, stats, scratch } = cursor, { docs, counts } = block;
  checkPacket(cursor);
  const data = await reader.bytes.range('postings.positions', meta.positionOffset, meta.positionBytes, stats);
  checkPacket(cursor);
  const rd = new PacketRansReader(data), check = () => checkPacket(cursor);
  const lengths = indexedPositionLengths(reader, stats, check);
  const masks = scratch.masks ??= new Uint16Array(512);
  try {
    if (meta.shortWithin) {
      const head = await shortFrame(cursor, meta);
      for (let term = 0; term < meta.shortWithin; term++) {
        const df = cursor.term.prefix ? cursor.term.prefix[term] + 1 : head.get(1080) + 1;
        assert(df <= 256, 'Invalid packet prefix frequency');
        const context = 31 - Math.clz32(df);
        let next = 0, previousWidth = 21;
        for (let row = 0; row < df; row++) {
          const gap = head.get(context * 22 + previousWidth), doc = next + gap;
          assert(doc < reader.manifest.documents, 'Packet prefix document exceeds generation');
          let length = lengths.get(doc);
          if (length instanceof Promise) { length = await length; check(); }
          next = doc + 1; previousWidth = Math.min(20, 31 - Math.clz32(gap + 1));
          const frequency = head.get(440 + context * 16 + Math.min(15, 31 - Math.clz32(length))) + 1;
          const title = head.get(760 + context * 16 + Math.min(15, 31 - Math.clz32(frequency)));
          assert(title <= frequency && frequency <= length, 'Packet frequencies exceed document length');
          if (title) readResidues(rd, title, length);
          if (frequency > title) readResidues(rd, frequency - title, length);
        }
      }
    }
    for (let row = 0; row < docs.length; row++) {
      let length = lengths.get(docs[row]);
      if (length instanceof Promise) { length = await length; check(); }
      const title = counts[row * 2], body = counts[row * 2 + 1];
      assert(title + body <= length, 'Packet frequencies exceed document length');
      masks[row * 2] = title ? readResidues(rd, title, length) : 0;
      masks[row * 2 + 1] = body ? readResidues(rd, body, length) : 0;
    }
    // Long frames contain exactly one block. A short frame can contain later
    // unrequested lists, whose symbols stay unread.
    if (!meta.short || meta.shortLast) rd.finish();
    cursor.masks = masks;
    stats.postingBytes += meta.positionBytes;
    const counters = stats.positionCounters ?? stats;
    add(counters, 'hybridPositionBlocks', 1); add(counters, 'hybridPositionEncodedBytes', meta.positionBytes);
  } finally { lengths.close(); }
}
