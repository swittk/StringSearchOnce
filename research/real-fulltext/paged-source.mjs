import { openSync, readSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { writeAll, readAt } from './paged-storage.mjs';
import { closeOwned, cleanupAll, finishCleanup } from './owned-resources.mjs';

/** Corpus-adapter offsets are also disk-backed; source records are never preloaded. */
export async function buildSourceOffsets(input, output) {
  const owned = {}, receipt = output + '.json', hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024), row = Buffer.alloc(16);
  let offset = 0, lineStart = 0, documents = 0, failed = false, complete = false;
  let tableCreated = false, receiptCreated = false;
  const close = () => cleanupAll([() => closeOwned(owned, 'table'), () => closeOwned(owned, 'receipt'), () => closeOwned(owned, 'source')]);
  const append = end => {
    row.writeDoubleLE(lineStart, 0); row.writeUInt32LE(end - lineStart, 8); writeAll(owned.table, row);
    lineStart = end; documents++;
  };
  try {
    owned.source = openSync(input, 'r');
    owned.table = openSync(output, 'wx'); tableCreated = true;
    owned.receipt = openSync(receipt, 'wx'); receiptCreated = true;
    for (;;) {
      const count = readSync(owned.source, buffer, 0, buffer.length, null);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
      for (let at = 0; at < count; at++) if (buffer[at] === 10) append(offset + at + 1);
      offset += count;
    }
    if (lineStart < offset) append(offset);
    const report = { documents, bytes: offset, sha256: hash.digest('hex') };
    writeAll(owned.receipt, Buffer.from(JSON.stringify(report) + '\n'));
    close(); complete = true; return report;
  } catch (error) { failed = true; throw error; }
  finally {
    finishCleanup([close,
      () => { if (!complete && tableCreated) rmSync(output, { force: true }); },
      () => { if (!complete && receiptCreated) rmSync(receipt, { force: true }); }], failed);
  }
}
export function sourceFile(input, offsets) {
  const owned = {};
  const close = () => cleanupAll([() => closeOwned(owned, 'source'), () => closeOwned(owned, 'table')]);
  try { owned.source = openSync(input, 'r'); owned.table = openSync(offsets, 'r'); }
  catch (error) { finishCleanup([close], true); throw error; }
  const stats = { reads: 0, bytes: 0 };
  return {
    stats,
    async fetch(ids) {
      const result = [];
      for (const id of ids) {
        // This MIRACL adapter uses corpus-export ordinals; core readers preserve arbitrary IDs.
        const row = readAt(owned.table, Number(id) * 16, 16), length = row.readUInt32LE(8), offset = row.readDoubleLE(0);
        const bytes = readAt(owned.source, offset, length); stats.reads++; stats.bytes += length;
        result.push(JSON.parse(bytes));
      }
      return result;
    },
    close,
  };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  console.log(JSON.stringify(await buildSourceOffsets(...process.argv.slice(2))));
