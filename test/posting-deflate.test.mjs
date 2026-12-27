import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { packPostingPage, unpackPostingPage } from '../dist/index.js';

// Index pages use a compressor of their own, which the package does not export.
const { code } = transformSync(readFileSync(new URL('../src/postingDeflate.ts', import.meta.url), 'utf8'), { loader: 'ts', format: 'esm' });
const { deflatePage } = await import('data:text/javascript,' + encodeURIComponent(code));

let state = 1;
function random(limit) {
  state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
  return ((state ^ (state >>> 13)) >>> 0) % limit;
}
/** Both the platform's decoder and the one readers use must return the page. */
function roundTrip(raw, label) {
  let size;
  for (const pack of [packPostingPage, deflatePage]) {
    const packed = pack(raw);
    assert.ok(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).equals(inflateRawSync(packed)), label + ': platform');
    assert.ok(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).equals(unpackPostingPage(packed, Math.max(1, raw.length))), label + ': reader');
    size = packed.length;
  }
  return size;
}
/** Bytes of a small alphabet with copies from up to `reach` bytes earlier. */
function generated(length, alphabet, copies, reach) {
  const raw = new Uint8Array(length);
  for (let at = 0; at < length;) {
    if (at && random(copies) === 0) {
      const back = 1 + random(Math.min(at, reach));
      for (let left = 3 + random(random(4) ? 20 : 400); left > 0 && at < length; left--, at++) raw[at] = raw[at - back];
    } else raw[at++] = random(alphabet);
  }
  return raw;
}

test('compressed pages decode to the same bytes', () => {
  for (let length = 0; length < 40; length++) {
    roundTrip(new Uint8Array(length).fill(5), 'equal ' + length);
    roundTrip(generated(length, 256, 1000, 1), 'random ' + length);
  }
  for (let number = 0; number < 300; number++)
    roundTrip(generated(random(20000), 1 + random(256), 2 + random(30), random(2) ? 50 : 20000), 'generated ' + number);
});

test('compressed pages cover several blocks and distances beyond the window', () => {
  const half = generated(40000, 256, 1000, 1), raw = new Uint8Array(200000);
  for (let at = 0; at < raw.length; at += half.length) raw.set(half, at);
  roundTrip(raw, 'repeated after 40,000 bytes');
  roundTrip(generated(300000, 7, 12, 40000), 'long');
  // Copies at the largest distances that a match can have.
  for (const distance of [32766, 32767, 32768, 32769]) {
    const far = generated(distance + 200, 256, 1000, 1);
    far.copyWithin(distance, 0, 200);
    roundTrip(far, 'distance ' + distance);
  }
});

test('bytes that do not compress are stored with little overhead', () => {
  const raw = generated(150000, 256, 1e9, 1);
  assert.ok(roundTrip(raw, 'incompressible') <= raw.length + 64);
});

test('very uneven byte counts keep codes within their limit', () => {
  const values = [];
  for (let value = 0, count = 1, next = 1; value < 20; value++, [count, next] = [next, count + next])
    for (let left = count; left > 0; left--) values.push(value * 11);
  for (let at = values.length - 1; at > 0; at--) {
    const other = random(at + 1);
    [values[at], values[other]] = [values[other], values[at]];
  }
  roundTrip(Uint8Array.from(values).subarray(0, 16000), 'one block');
  roundTrip(Uint8Array.from(values), 'several blocks');
});

test('pages compress about as well as with the platform compressor', () => {
  const words = Array.from({ length: 800 }, () => Buffer.from(generated(3 + random(8), 26, 1000, 1).map((letter) => 97 + letter)).toString());
  const text = Buffer.from(JSON.stringify(Array.from({ length: 6000 }, () => [words[random(words.length)], random(50000)])));
  assert.ok(roundTrip(text, 'entries') < deflateRawSync(text).length * 1.05);
});
