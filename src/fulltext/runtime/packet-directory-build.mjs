import { deflateRawSync } from 'node:zlib';
import { DIRECTORY_ROWS, DESCRIPTOR_BYTES, directoryBytes } from './packet-directory.mjs';

function word(out, i, n, value) {
  out[i] = value;
  out[i + n] = value >>> 8;
  out[i + 2 * n] = value >>> 16;
  out[i + 3 * n] = value >>> 24;
}

export class PacketDirectory {
  constructor(rows, write) {
    this.write = write;
    this.index = Buffer.alloc(directoryBytes(rows));
    this.raw = Buffer.allocUnsafeSlow(DESCRIPTOR_BYTES * (DIRECTORY_ROWS + 1));
    this.columns = Buffer.allocUnsafeSlow(28 * DIRECTORY_ROWS + DESCRIPTOR_BYTES);
    this.rows = this.page = this.bytes = 0;
  }
  append(record) {
    const end = record.length === 8;
    const at = this.rows * DESCRIPTOR_BYTES;
    record.copy(this.raw, at);
    if (end) this.raw.fill(0, at + 8, at + DESCRIPTOR_BYTES);
    if (end || this.rows === DIRECTORY_ROWS) {
      if (this.rows) this.flush();
      if (end) {
        if ((this.page + 1) * 4 !== this.index.length) throw Error('Packet directory coverage differs');
        this.write(this.index);
        return;
      }
      record.copy(this.raw, 0);
      this.rows = 0;
    }
    this.rows++;
  }
  flush() {
    const n = this.rows, out = this.columns, raw = this.raw;
    let head = 0, position = 0, last = -1;
    for (let i = 0; i < n; i++) {
      const at = i * DESCRIPTOR_BYTES;
      const x = raw.readUInt32LE(at), y = raw.readUInt32LE(at + 4);
      const first = raw.readUInt32LE(at + 8), tail = raw.readUInt32LE(at + 12);
      const low = raw.readUInt32LE(at + 16), high = raw.readUInt32LE(at + 20);
      word(out, i, n, x - head);
      word(out, i + 4 * n, n, y - position);
      // Modulo 2^32 also covers resets at term boundaries and inline rows.
      word(out, i + 8 * n, n, first - last - 1);
      word(out, i + 12 * n, n, tail - first);
      // Split 21+21+22 bits even for the literal double fallback.
      word(out, i + 16 * n, n, low & 2097151);
      word(out, i + 20 * n, n, low >>> 21 | (high & 1023) << 11);
      word(out, i + 24 * n, n, high >>> 10);
      head = x; position = y; last = tail;
    }
    const size = (n + 1) * DESCRIPTOR_BYTES;
    raw.copy(out, 28 * n, n * DESCRIPTOR_BYTES, size);
    const compressed = deflateRawSync(out.subarray(0, 28 * n + DESCRIPTOR_BYTES));
    const page = compressed.length < size ? compressed : raw.subarray(0, size);
    this.write(page);
    this.bytes += page.length;
    this.index.writeUInt32LE(this.bytes, 4 * ++this.page);
  }
}
