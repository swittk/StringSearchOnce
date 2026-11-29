import { createReadStream, openSync, closeSync, readSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { writeAll, readAt } from './paged-storage.mjs';

/** Corpus-adapter offsets are also disk-backed; source records are never preloaded. */
export async function buildSourceOffsets(input, output) {
  const fd = openSync(output, 'w'), hash = createHash('sha256'); let offset = 0, documents = 0;
  try {
    for await (const line of createInterface({ input: createReadStream(input), crlfDelay: Infinity })) {
      const length = Buffer.byteLength(line) + 1, row = Buffer.alloc(16);
      row.writeDoubleLE(offset, 0); row.writeUInt32LE(length, 8); writeAll(fd, row);
      offset += length; documents++; hash.update(line + '\n');
    }
  } finally { closeSync(fd); }
  const report = { documents, bytes: offset, sha256: hash.digest('hex') };
  writeFileSync(output + '.json', JSON.stringify(report) + '\n'); return report;
}
export function sourceFile(input, offsets) {
  const source = openSync(input, 'r'), table = openSync(offsets, 'r');
  const stats = { reads: 0, bytes: 0 };
  return {
    stats,
    async fetch(ids) {
      const result = [];
      for (const id of ids) {
        // This MIRACL adapter uses corpus-export ordinals; core readers preserve arbitrary IDs.
        const row = readAt(table, Number(id) * 16, 16), length = row.readUInt32LE(8), offset = row.readDoubleLE(0);
        const bytes = readAt(source, offset, length); stats.reads++; stats.bytes += length;
        result.push(JSON.parse(bytes));
      }
      return result;
    },
    close() { closeSync(source); closeSync(table); },
  };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  console.log(JSON.stringify(await buildSourceOffsets(...process.argv.slice(2))));
