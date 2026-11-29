import { openSync, closeSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
export function* jsonLines(filename, digest) {
  const fd = openSync(filename, 'r'), buffer = Buffer.allocUnsafe(1024 * 1024), decoder = new StringDecoder('utf8'); let pending = '';
  try {
    while (true) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      digest?.update(buffer.subarray(0, count));
      pending += decoder.write(buffer.subarray(0, count)); let start = 0, end;
      while ((end = pending.indexOf('\n', start)) !== -1) { if (end > start) yield JSON.parse(pending.slice(start, end)); start = end + 1; }
      pending = pending.slice(start);
    }
    pending += decoder.end(); if (pending) yield JSON.parse(pending);
  } finally { closeSync(fd); }
}
