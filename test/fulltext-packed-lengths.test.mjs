import test from 'node:test';
import assert from 'node:assert/strict';
import { encodePackedDocumentLengths, PackedDocumentLengthDecoder } from '../src/fulltext/runtime/packed-document-lengths-codec.mjs';

const cases = [
  new Uint32Array(0),
  Uint32Array.from([0, 1, 127, 254, 255, 256, 382, 383, 65534, 65535, 65536, 0xfffffffe, 0xffffffff]),
  Uint32Array.from({ length: 8193 }, (_, i) => i % 19 === 0 ? 0xffffffff : i % 13 === 0 ? 65535 + i : i % 3477)
];
test('packed lengths preserve uint32 counts across arbitrary read boundaries', () => {
  for (const values of cases) {
    const wire = encodePackedDocumentLengths(values);
    for (const width of [1, 2, 7, 31, 32, 8192, wire.length || 1]) {
      const plane = Buffer.allocUnsafeSlow(values.length * 2), overflows = new Map();
      const decoder = new PackedDocumentLengthDecoder(plane, values.length, (row, value) => overflows.set(row, value));
      for (let at = 0; at < wire.length; at += width) decoder.push(wire.subarray(at, Math.min(wire.length, at + width)));
      const result = decoder.finish();
      let sum = 0;
      for (let i = 0; i < values.length; i++) {
        assert.equal(plane.readUInt16LE(i * 2), Math.min(values[i], 65535));
        if (values[i] >= 65535) assert.equal(overflows.get(i), values[i]);
        sum += values[i];
      }
      assert.equal(result.sourceLengthSum, sum);
      assert.equal(result.storedBytes, wire.length);
    }
  }
});
test('packed length frames reject incomplete and inconsistent storage', () => {
  const values = Uint32Array.from([1, 255, 65535, 0xffffffff]), valid = encodePackedDocumentLengths(values);
  const fail = bytes => {
    const decoder = new PackedDocumentLengthDecoder(Buffer.alloc(values.length * 2), values.length);
    assert.throws(() => { decoder.push(bytes); decoder.finish(); });
  };
  for (const at of [0, 7, 31, 32, valid.length - 1]) fail(valid.subarray(0, at));
  fail(Buffer.concat([valid, Buffer.from([0])]));
  for (const [at, value] of [[0, 0], [4, 2], [8, 3], [12, 0], [16, 1], [20, 0], [24, valid.length + 1], [28, 1]]) {
    const bytes = Buffer.from(valid); bytes.writeUInt32LE(value, at); fail(bytes);
  }
  const overlong = Buffer.from(valid); overlong[40 + values.length] = 128; fail(overlong);
  const overflow = Buffer.from(valid); overflow.fill(255, overflow.length - 5); fail(overflow);
});

import { openPackedDocumentLengthOwner } from '../src/fulltext/runtime/packed-document-lengths-storage.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';

test('paged full-width lengths read an offset pair across the physical page boundary', async () => {
  const values = new Uint32Array(2040 * 512 + 1);
  for (let row = 0; row < values.length; row++) values[row] = row % 1001;
  values[2039 * 512] = 0xffffffff;
  values[2039 * 512 + 511] = 65535;
  values[2040 * 512] = 65536;
  const wire = encodePackedDocumentLengths(values), requests = [];
  const file = 'document-lengths.packed';
  const store = {
    sizes: { [file]: wire.length },
    async read(name, offset, length) {
      assert.equal(name, file);
      requests.push([offset, length]);
      return Buffer.from(wire.subarray(offset, offset + length));
    },
  };
  const owner = await openPackedDocumentLengthOwner({
    store, pin: { bytes: wire.length }, documents: values.length, cache: new PageCache(0),
    denseLengths: { enabled: true, preparation: { maximumLength: null },
      readEncodedLength() { throw new Error('Overflow sentinel must use full-width storage'); } },
  });
  for (const number of [2039, 2040, 2038]) {
    const page = await owner.readPage(number);
    assert.equal(page.firstOrdinal, number * 512);
    for (let row = page.firstOrdinal; row < Math.min(values.length, page.firstOrdinal + 512); row++)
      assert.equal(owner.readFullLength(page.lengths, row), values[row]);
  }
  assert(requests.some(([offset]) => offset === 8192), 'second directory page was required');
  assert.equal(owner.snapshot().directDense, false);
  assert.equal(owner.snapshot().extraDensePlaneBytes, 0);
  owner.close();
});
