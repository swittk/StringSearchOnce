/** In-memory store that rejects anything but ordered appends to new streams. */
export class MemoryPostingStore {
  streams = new Map();
  current = null;
  reads = 0;
  key = (generation, stream) => generation + '/' + stream;
  async read(generation, stream, offset, length) {
    this.reads++;
    const parts = this.streams.get(this.key(generation, stream));
    if (!parts) throw new Error('missing stream ' + this.key(generation, stream));
    const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
    if (parts.length > 1) this.streams.set(this.key(generation, stream), [bytes]);
    if (offset + length > bytes.byteLength) throw new Error('read past end');
    return Uint8Array.prototype.slice.call(bytes, offset, offset + length);
  }
  async write(generation, stream, offset, bytes) {
    const key = this.key(generation, stream), parts = this.streams.get(key) ?? [];
    if (parts.reduce((sum, part) => sum + part.byteLength, 0) !== offset) throw new Error('write out of order');
    parts.push(Buffer.from(bytes));
    this.streams.set(key, parts);
  }
  async compareExchange(expected, next) {
    if (this.current?.generation !== expected?.generation) return false;
    this.current = next;
    return true;
  }
  remove(streams) {
    for (const { generation, stream } of streams) this.streams.delete(this.key(generation, stream));
  }
  get bytes() {
    let bytes = 0;
    for (const parts of this.streams.values()) for (const part of parts) bytes += part.byteLength;
    return bytes;
  }
}
