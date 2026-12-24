import { join } from 'node:path';
import { RunBatch, writeRun } from './delta.mjs';

/** Scratch runs of an update which exceeds its memory budget. */
export class RunParts {
  constructor(scratchDirectory, basis, fanIn, check) {
    this.scratchDirectory = scratchDirectory; this.basis = basis; this.fanIn = fanIn; this.check = check;
    this.runs = []; this.levels = []; this.used = 0; this.directory = undefined; this.fs = undefined;
    const file = generation => join(this.directory, generation);
    this.store = {
      read: async (generation, stream, offset, length) => {
        const handle = await this.fs.open(file(generation));
        try {
          const bytes = Buffer.allocUnsafeSlow(length);
          for (let at = 0; at < length;) {
            const { bytesRead } = await handle.read(bytes, at, length - at, offset + at);
            if (!bytesRead) throw new Error('Truncated scratch run');
            at += bytesRead;
          }
          return bytes;
        } finally { await handle.close(); }
      },
      write: (generation, stream, offset, bytes) => this.fs.appendFile(file(generation), bytes),
    };
  }
  async add(batch) {
    if (!this.directory) {
      this.fs = await import('node:fs/promises');
      await this.fs.mkdir(this.scratchDirectory, { recursive: true });
      this.directory = await this.fs.mkdtemp(join(this.scratchDirectory, 'fulltext-update-'));
    }
    await this.write([], batch, 0);
    // Merge equal levels, so the final merge keeps a bounded number of inputs.
    for (let level = 0; this.levels.filter(value => value === level).length === this.fanIn; level++) {
      const parts = this.runs.splice(-this.fanIn);
      this.levels.length -= this.fanIn;
      await this.write(parts, new RunBatch(0), level + 1);
      for (const { generation } of parts) await this.fs.rm(join(this.directory, generation));
    }
  }
  async write(parts, batch, level) {
    const { manifest } = await writeRun({ parts, partStore: this.store, batch, basis: this.basis,
      generation: 'part-' + this.used++, sink: this.store, check: this.check });
    this.runs.push(manifest); this.levels.push(level);
  }
  async close() { if (this.directory) await this.fs.rm(this.directory, { recursive: true, force: true }); }
}
