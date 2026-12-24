import { PacketRansReader } from './packet-rans.mjs';
import { checkPacket, packetLength, shortFrame, shortExtent } from './packet.mjs';
import { readResidues } from './position-residues.mjs';

const assert = (ok, message) => { if (!ok) throw new Error(message); };

/** Lists of up to 256 rows, visited in term order. Up to 32 of them share a
 * frame whose symbols depend on all earlier ones, so each frame is read once.
 * Skipped lists cost their decoding only within the frame of a requested one. */
export class ShortLists {
  constructor(reader, stats, signal) {
    this.reader = reader; this.stats = stats; this.signal = signal; this.group = -1;
    this.docs = new Uint32Array(256); this.counts = new Uint32Array(512); this.masks = new Uint16Array(512);
    this.extent = {}; this.frames = [Buffer.alloc(0), Buffer.alloc(0)];
  }
  /** Decode a list into `docs`, `counts` and `masks`. Returns a promise only to
   * read a frame, or a length which the reader does not hold. */
  read(term) {
    const group = Math.floor(term.short / 32);
    return group === this.group ? this.decode(term) : this.load(term, group);
  }
  async load(term, group) {
    const { reader, stats, extent } = this;
    this.group = group; this.next = 0;
    await shortExtent(this, term.short, extent);
    this.heads = await shortFrame(this, extent);
    this.positions = new PacketRansReader(
      await reader.bytes.range('postings.positions', extent.positionOffset, extent.positionBytes, stats));
    checkPacket(this);
    this.own(this.heads, 0); this.own(this.positions, 1);
    stats.postingBytes += extent.headBytes + extent.positionBytes;
    return this.decode(term);
  }
  /** Other lists are read before the last one of a frame, and can replace what the reader returned. */
  own(input, index) {
    const { bytes } = input;
    if (this.frames[index].length < bytes.length) this.frames[index] = Buffer.allocUnsafeSlow(2 * bytes.length);
    this.frames[index].set(bytes); input.bytes = this.frames[index];
  }
  decode(term) {
    const within = term.short % 32;
    assert(this.next <= within + 1, 'Packet lists are not in term order');
    while (this.next <= within) {
      const df = term.prefix ? term.prefix[this.next] + 1 : this.heads.get(1080) + 1;
      assert(df <= 256 && (this.next !== within || df === term.df), 'Packet term frequency differs');
      const pending = this.list(df);
      this.next++;
      if (pending) return pending.then(() => this.decode(term));
    }
    if (within === 31) { this.heads.finish(); this.positions.finish(); }
  }
  list(df, row = 0, doc = -1, previousWidth = 21, length) {
    const { reader, stats, heads, positions, docs, counts, masks } = this, context = 31 - Math.clz32(df);
    for (; row < df; row++) {
      if (length === undefined) {
        const gap = heads.get(context * 22 + previousWidth);
        doc += gap + 1; previousWidth = Math.min(20, 31 - Math.clz32(gap + 1));
        length = packetLength(reader, doc, stats);
        if (length instanceof Promise) return length.then(value => this.list(df, row, doc, previousWidth, value));
      }
      const frequency = heads.get(440 + context * 16 + Math.min(15, 31 - Math.clz32(length))) + 1;
      const title = heads.get(760 + context * 16 + Math.min(15, 31 - Math.clz32(frequency)));
      assert(title <= frequency && frequency <= length, 'Packet frequencies exceed document length');
      docs[row] = doc; counts[2 * row] = title; counts[2 * row + 1] = frequency - title;
      masks[2 * row] = title ? readResidues(positions, title, length) : 0;
      masks[2 * row + 1] = frequency > title ? readResidues(positions, frequency - title, length) : 0;
      length = undefined;
    }
  }
}
