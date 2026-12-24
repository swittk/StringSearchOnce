import { deflate, inflate } from './raw-deflate.mjs';

// Each version consists of a flags byte and eight revision bytes. The page
// starts with its directory size, followed by one key length per row.
const WIDTH = 9;

/** Encode rows of a value size, key and value each, given the start of every
 * row and the end of the last. */
export function encodeVersions(rows, starts, first, stop) {
  const n = stop - first, directory = 4 * (n + 1), from = starts[first];
  const packed = Buffer.allocUnsafeSlow(directory + starts[stop] - from - n), values = packed.length - WIDTH * n;
  packed.writeUInt32LE(directory, 0);
  let at = directory, previous = 0, width = 0;
  for (let i = 0; i < n; i++) {
    const key = starts[first + i] + 1, length = starts[first + i + 1] - key - WIDTH;
    if (rows[key - 1] !== WIDTH) throw Error('Unexpected version entry');
    packed.writeUInt32LE(length, 4 * (i + 1));
    const count = Math.min(width, length);
    for (let j = 0; j < count; j++) packed[at++] = rows[key + j] - rows[previous + j];
    at += rows.copy(packed, at, key + count, key + length);
    for (let j = 0; j < WIDTH; j++) packed[values + n * j + i] = rows[key + length + j];
    previous = key; width = length;
  }
  if (at !== values) throw Error('Version key extent differs');
  return deflate(packed, { level: 1 });
}

export function decodeVersions(bytes) {
  const packed = inflate(bytes, undefined, 20480, 16);
  const directory = packed.readUInt32LE(0), n = directory / 4 - 1;
  const values = packed.length - n * WIDTH;
  if (!Number.isInteger(n) || n < 1 || values < directory) throw Error('Invalid version directory');
  const raw = Buffer.allocUnsafeSlow(packed.length + n);
  let from = directory, to = directory, previous = 0, length = 0;
  for (let i = 0; i < n; i++) {
    const width = packed.readUInt32LE(4 * (i + 1));
    if (!width || from + width > values) throw Error('Invalid version key length');
    raw.writeUInt32LE(to, 4 * i);
    raw[to++] = WIDTH;
    const count = Math.min(length, width);
    for (let j = 0; j < count; j++) raw[to + j] = raw[previous + j] + packed[from + j];
    packed.copy(raw, to + count, from + count, from + width);
    previous = to;
    length = width;
    from += width;
    to += width;
    for (let j = 0; j < WIDTH; j++) raw[to++] = packed[values + n * j + i];
  }
  if (from !== values) throw Error('Version key extent differs');
  raw.writeUInt32LE(to, 4 * n);
  return raw;
}
