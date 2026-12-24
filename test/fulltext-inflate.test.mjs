import assert from 'node:assert/strict';
import test from 'node:test';
import { createDeflateRaw, deflateRawSync, inflateRawSync, constants } from 'node:zlib';
import { SynchronousInflate, SYNC_INFLATE_CONSTANT_BYTES, SYNC_INFLATE_WORKSPACE_BYTES } from '../src/fulltext/runtime/synchronous-inflate.mjs';
import { PageCache, PAGE_BYTES } from '../src/fulltext/runtime/paged-storage.mjs';
import { QueryInflater } from '../src/fulltext/runtime/query-inflater.mjs';
import { inflateDocumentPage } from '../src/fulltext/runtime/document-groups-codec.mjs';
import { SynchronousMetadataInflater } from '../src/fulltext/runtime/synchronous-metadata-inflater.mjs';
import { BoundedInflate as FrozenBoundedInflate } from './helpers/fulltext-inflate-reference.mjs';

// Test-only RFC 1951 writer. Native zlib independently checks every valid vector.
// Its small hand-written blocks exercise cases a compressor normally avoids.
class Bits {
  constructor() { this.bytes = []; this.length = 0; }
  put(value, width) {
    for (let bit = 0; bit < width; bit++, this.length++) {
      const at = this.length >>> 3;
      this.bytes[at] = (this.bytes[at] ?? 0) | (((value >>> bit) & 1) << (this.length & 7));
    }
  }
  code(value, width) {
    for (let bit = width - 1; bit >= 0; bit--) this.put((value >>> bit) & 1, 1);
  }
  align(padding = 0) { while (this.length & 7) this.put(padding, 1); }
  buffer(padding = 0) {
    const bytes = Buffer.from(this.bytes);
    if (this.length & 7) bytes[bytes.length - 1] |= (padding << (this.length & 7)) & 255;
    return bytes;
  }
}
function codebook(lengths) {
  const counts = new Uint16Array(16), next = new Uint16Array(16), result = [];
  for (const width of lengths) if (width) counts[width]++;
  let code = 0;
  for (let width = 1; width <= 15; width++) {
    code = (code + counts[width - 1]) * 2; next[width] = code;
  }
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const width = lengths[symbol];
    if (width) result[symbol] = { value: next[width]++, width };
  }
  return result;
}
function emit(writer, book, symbol) {
  assert.ok(book[symbol], 'fixture has a code for symbol ' + symbol);
  writer.code(book[symbol].value, book[symbol].width);
}
const FIXED_LENGTHS = new Uint8Array(288);
FIXED_LENGTHS.fill(8, 0, 144); FIXED_LENGTHS.fill(9, 144, 256);
FIXED_LENGTHS.fill(7, 256, 280); FIXED_LENGTHS.fill(8, 280);
const FIXED = codebook(FIXED_LENGTHS), FIXED_DIST = codebook(new Uint8Array(32).fill(5));
const ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
const DIRECT_LENGTHS = new Uint8Array(19);
DIRECT_LENGTHS.fill(4, 0, 16);
const REPEAT_LENGTHS = new Uint8Array(19);
REPEAT_LENGTHS.fill(4, 0, 13); REPEAT_LENGTHS.fill(5, 13);
function fixedStart(writer, final = true) { writer.put(Number(final), 1); writer.put(1, 2); }
function stored(writer, bytes, final = true, padding = 0) {
  assert.ok(bytes.length <= 65535);
  writer.put(Number(final), 1); writer.put(0, 2); writer.align(padding);
  writer.put(bytes.length, 16); writer.put(bytes.length ^ 65535, 16);
  for (const byte of bytes) writer.put(byte, 8);
}
function dynamicPrefix(writer, literalCount, distanceCount, lengths, final = true) {
  writer.put(Number(final), 1); writer.put(2, 2);
  writer.put(literalCount - 257, 5); writer.put(distanceCount - 1, 5);
  let count = 4;
  for (let i = 0; i < ORDER.length; i++) if (lengths[ORDER[i]]) count = Math.max(count, i + 1);
  writer.put(count - 4, 4);
  for (let i = 0; i < count; i++) writer.put(lengths[ORDER[i]], 3);
  return codebook(lengths);
}
function dynamicHeader(writer, literals, distances, { tokens, codeLengths = DIRECT_LENGTHS, final = true } = {}) {
  const book = dynamicPrefix(writer, literals.length, distances.length, codeLengths, final);
  const sequence = tokens ?? [...literals, ...distances];
  for (const token of sequence) {
    const symbol = typeof token === 'number' ? token : token[0];
    emit(writer, book, symbol);
    if (symbol >= 16) writer.put(token[1], symbol === 16 ? 2 : symbol === 17 ? 3 : 7);
  }
  return { literal: codebook(literals), distance: codebook(distances) };
}
function randomBytes(length, seed = 0x38e50719) {
  const bytes = Buffer.alloc(length);
  let value = seed >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    value ^= value << 13; value ^= value >>> 17; value ^= value << 5;
    bytes[i] = value & 255;
  }
  return bytes;
}
function sameBytes(actual, expected, label) {
  assert.deepEqual(Buffer.from(actual), Buffer.from(expected), label);
}
function assertReleased(decoder) {
  assert.equal(decoder.active, false);
  assert.equal(decoder.input, undefined);
  assert.equal(decoder.output, undefined);
}
function checkVector(decoder, compressed, expected, label) {
  sameBytes(inflateRawSync(compressed), expected, label + ': native oracle');
  const inputBacking = Buffer.alloc(compressed.length + 18, 0x6b);
  inputBacking.set(compressed, 9);
  const input = inputBacking.subarray(9, 9 + compressed.length);
  const backing = Buffer.alloc(expected.length + 22, 0xa5);
  const output = backing.subarray(11, 11 + expected.length);
  assert.equal(decoder.decode(input, output), output);
  const reference = new FrozenBoundedInflate(), referenceOutput = Buffer.alloc(expected.length, 0xa5);
  assert.equal(reference.decode(input, referenceOutput), referenceOutput);
  sameBytes(output, referenceOutput, label + ': frozen strict decoder');
  assert.equal(decoder.written, reference.written);
  assertReleased(reference);
  sameBytes(output, expected, label);
  sameBytes(input, compressed, label + ': immutable compressed input');
  sameBytes(backing.subarray(0, 11), Buffer.alloc(11, 0xa5), label + ': prefix');
  sameBytes(backing.subarray(11 + expected.length), Buffer.alloc(11, 0xa5), label + ': suffix');
  assertReleased(decoder);
  return output;
}
function compareFailure(decoder, compressed, output, label) {
  const reference = new FrozenBoundedInflate(), expected = Buffer.from(output);
  let failure;
  try { reference.decode(compressed, expected); } catch (error) { failure = error; }
  assert.equal(failure?.code, 'ERR_PAGED_DEFLATE', label + ': strict reference rejects');
  assert.throws(() => decoder.decode(compressed, output),
    error => error.code === failure.code && error.message === failure.message, label);
  sameBytes(output, expected, label + ': same partial output and error priority');
  if (compressed.length) assert.equal(decoder.written, reference.written, label + ': written before failure');
  assertReleased(reference); assertReleased(decoder);
}
function rareVectors() {
  const vectors = [];
  {
    const writer = new Bits(), literal = new Uint8Array(257); literal[256] = 1;
    const book = dynamicHeader(writer, literal, new Uint8Array([0]));
    emit(writer, book.literal, 256);
    vectors.push({ name: 'single end-of-block and empty distance alphabet', compressed: writer.buffer(), raw: Buffer.alloc(0) });
  }
  {
    const writer = new Bits(), literal = new Uint8Array(257); literal[65] = literal[256] = 1;
    const book = dynamicHeader(writer, literal, new Uint8Array([0]));
    for (let i = 0; i < 3; i++) emit(writer, book.literal, 65);
    emit(writer, book.literal, 256);
    vectors.push({ name: 'literal-only empty distance alphabet', compressed: writer.buffer(), raw: Buffer.from('AAA') });
  }
  {
    const writer = new Bits(), literal = new Uint8Array(258);
    literal[65] = 1; literal[256] = literal[257] = 2;
    const book = dynamicHeader(writer, literal, new Uint8Array([1]));
    emit(writer, book.literal, 65); emit(writer, book.literal, 257);
    emit(writer, book.distance, 0); emit(writer, book.literal, 256);
    vectors.push({ name: 'single one-bit distance with overlap', compressed: writer.buffer(), raw: Buffer.from('AAAA') });
  }
  {
    const writer = new Bits(), literal = new Uint8Array(258), distance = new Uint8Array(30);
    for (let i = 0; i < 14; i++) { literal[65 + i] = i + 1; distance[i] = i + 1; }
    literal[256] = literal[257] = 15; distance[14] = distance[29] = 15;
    const prefix = randomBytes(32768);
    stored(writer, prefix, false, 1);
    const book = dynamicHeader(writer, literal, distance);
    emit(writer, book.literal, 257); emit(writer, book.distance, 29); writer.put(8191, 13);
    emit(writer, book.literal, 256);
    vectors.push({ name: '15-bit tables and 32768-byte cross-block distance', compressed: writer.buffer(),
      raw: Buffer.concat([prefix, prefix.subarray(0, 3)]) });
  }
  {
    const writer = new Bits(), literal = new Uint8Array(258);
    literal[256] = literal[257] = 1;
    const book = dynamicHeader(writer, literal, new Uint8Array([1, 1]), {
      codeLengths: REPEAT_LENGTHS, tokens: [[18,127], [18,107], 1, [16,0]],
    });
    emit(writer, book.literal, 256);
    vectors.push({ name: 'repeat 16 crosses literal and distance alphabets', compressed: writer.buffer(), raw: Buffer.alloc(0) });
  }
  {
    const writer = new Bits(), literal = new Uint8Array(257); literal[65] = literal[256] = 1;
    const book = dynamicHeader(writer, literal, new Uint8Array([0]), {
      codeLengths: REPEAT_LENGTHS, tokens: [[18,44], [17,7], 1, [18,127], [18,41], 1, 0],
    });
    emit(writer, book.literal, 65); emit(writer, book.literal, 256);
    vectors.push({ name: 'repeat 17 and 18 zero runs', compressed: writer.buffer(), raw: Buffer.from('A') });
  }
  {
    const writer = new Bits();
    stored(writer, Buffer.from('XY'), false, 1); fixedStart(writer);
    emit(writer, FIXED, 259); emit(writer, FIXED_DIST, 1); emit(writer, FIXED, 256);
    vectors.push({ name: 'overlap crosses stored and fixed block boundary', compressed: writer.buffer(), raw: Buffer.from('XYXYXYX') });
  }
  {
    const writer = new Bits(); fixedStart(writer);
    emit(writer, FIXED, 65); emit(writer, FIXED, 285); emit(writer, FIXED_DIST, 0); emit(writer, FIXED, 256);
    vectors.push({ name: 'maximum match length with one-byte distance', compressed: writer.buffer(), raw: Buffer.alloc(259, 65) });
  }
  {
    const writer = new Bits(); fixedStart(writer, false);
    emit(writer, FIXED, 65); emit(writer, FIXED, 256); stored(writer, Buffer.from('BC'), true, 1);
    vectors.push({ name: 'stored block alignment after non-byte-aligned fixed block', compressed: writer.buffer(), raw: Buffer.from('ABC') });
  }
  return vectors;
}
function nativeBlocks(parts, options) {
  return new Promise((resolve, reject) => {
    const stream = createDeflateRaw(options), chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    let index = 0;
    const next = () => {
      const bytes = parts[index++];
      if (index === parts.length) { stream.end(bytes); return; }
      stream.write(bytes, error => {
        if (error) { stream.destroy(); reject(error); return; }
        stream.flush(constants.Z_SYNC_FLUSH, error => {
          if (error) { stream.destroy(); reject(error); return; }
          next();
        });
      });
    };
    next();
  });
}

test('synchronous exact decoder matches native stored, fixed and dynamic pages', { timeout: 15000 }, (t) => {
  const decoder = new SynchronousInflate();
  const samples = [Buffer.alloc(0), Buffer.from([0]), Buffer.from('Unicode: ไทย e\u0301 \u{1f642}'),
    Buffer.alloc(8192, 65), randomBytes(8192), randomBytes(65536),
    Buffer.from('alpha beta gamma delta one two three '.repeat(2048))];
  const options = [{ level: 0 }, { level: 6, strategy: constants.Z_FIXED },
    { level: 6 }, { level: 6, strategy: constants.Z_HUFFMAN_ONLY }];
  const kinds = new Set();
  for (let sample = 0; sample < samples.length; sample++) {
    for (let mode = 0; mode < options.length; mode++) {
      const compressed = deflateRawSync(samples[sample], options[mode]);
      kinds.add((compressed[0] >>> 1) & 3);
      checkVector(decoder, compressed, samples[sample], 'sample ' + sample + ', mode ' + mode);
    }
  }
  assert.ok(kinds.has(0) && kinds.has(1) && kinds.has(2), 'native fixture covers all three block types');
  t.diagnostic(JSON.stringify({ syncCoreNative: true, vectors: samples.length * options.length, blockKinds: kinds.size }));
});

test('synchronous exact decoder accepts native streams with multiple block boundaries', { timeout: 15000 }, async (t) => {
  const parts = [Buffer.from('abc '.repeat(2048)), randomBytes(6000), Buffer.from('abc '.repeat(2048))];
  const expected = Buffer.concat(parts), decoder = new SynchronousInflate();
  for (const options of [{ level: 0 }, { level: 6, strategy: constants.Z_FIXED }, { level: 6 }]) {
    const compressed = await nativeBlocks(parts, options);
    checkVector(decoder, compressed, expected, 'native flush boundaries');
  }
  t.diagnostic(JSON.stringify({ syncCoreMultiblock: true, streams: 3, partsPerStream: parts.length }));
});

test('synchronous exact decoder handles rare valid trees, maximum distance and padding', { timeout: 15000 }, (t) => {
  const decoder = new SynchronousInflate();
  const vectors = rareVectors(); assert.equal(vectors.length, 9);
  for (const vector of vectors) checkVector(decoder, vector.compressed, vector.raw, vector.name);
  const writer = new Bits(); fixedStart(writer); emit(writer, FIXED, 256);
  assert.equal(writer.length & 7, 2);
  for (let padding = 0; padding < 64; padding++) {
    checkVector(decoder, writer.buffer(padding), Buffer.alloc(0), 'final padding ' + padding);
  }
  t.diagnostic(JSON.stringify({ syncCoreRare: true, rareVectors: vectors.length, finalPaddingValues: 64 }));
});

test('reused Huffman tables reject stale single-symbol branches', () => {
  const decoder = new SynchronousInflate();
  function poison() {
    decoder.next.fill(0xffff);
    decoder.literal.fill((65 << 4) | 1);
    decoder.distance.fill(1);
    decoder.codeTable.fill(1);
  }
  for (const vector of rareVectors()) {
    poison();
    checkVector(decoder, vector.compressed, vector.raw, vector.name);
  }
  const empty = new Bits(), single = new Uint8Array(257);
  single[256] = 1;
  dynamicHeader(empty, single, new Uint8Array([0]));
  empty.put(1, 1);
  poison();
  compareFailure(decoder, empty.buffer(), Buffer.alloc(0), 'unused one-bit literal branch');

  const repeated = new Bits(), lengths = new Uint8Array(258);
  lengths[65] = 1; lengths[256] = lengths[257] = 2;
  const book = dynamicHeader(repeated, lengths, new Uint8Array([1]));
  emit(repeated, book.literal, 65); emit(repeated, book.literal, 257);
  repeated.put(1, 1);
  emit(repeated, book.literal, 256);
  poison();
  compareFailure(decoder, repeated.buffer(), Buffer.alloc(4, 0xa5), 'unused one-bit distance branch');
});

test('synchronous exact decoder rejects malformed trees, symbols and truncated input', { timeout: 15000 }, (t) => {
  const decoder = new SynchronousInflate(), cases = [];
  const add = (name, writer, length = 0) => cases.push({ name, compressed: writer instanceof Bits ? writer.buffer() : writer, length });
  add('empty compressed input', Buffer.alloc(0));
  add('reserved block kind', Buffer.from([7]));
  add('truncated stored header', Buffer.from([1]));
  {
    const writer = new Bits(); stored(writer, Buffer.from('abc'));
    const bytes = writer.buffer(); bytes[3] ^= 1; add('stored complement', bytes, 3);
    add('truncated stored bytes', writer.buffer().subarray(0, -1), 3);
  }
  for (const symbol of [286, 287]) {
    const writer = new Bits(); fixedStart(writer); emit(writer, FIXED, symbol); emit(writer, FIXED, 256);
    add('reserved length ' + symbol, writer, 3);
  }
  for (const symbol of [30, 31]) {
    const writer = new Bits(); fixedStart(writer);
    emit(writer, FIXED, 65); emit(writer, FIXED, 257); emit(writer, FIXED_DIST, symbol); emit(writer, FIXED, 256);
    add('reserved distance ' + symbol, writer, 4);
  }
  {
    const writer = new Bits(); fixedStart(writer);
    emit(writer, FIXED, 257); emit(writer, FIXED_DIST, 0); emit(writer, FIXED, 256);
    add('distance before output', writer, 3);
  }
  for (const [name, lengths] of [
    ['missing code-length alphabet', new Uint8Array(19)],
    ['incomplete code-length alphabet', Uint8Array.from({ length: 19 }, (_, i) => i === 0 ? 1 : 0)],
    ['oversubscribed code-length alphabet', Uint8Array.from({ length: 19 }, (_, i) => i < 3 ? 1 : 0)],
  ]) {
    const writer = new Bits(); dynamicPrefix(writer, 257, 1, lengths); add(name, writer);
  }
  for (const [name, tokens] of [
    ['repeat 16 without predecessor', [[16, 0]]],
    ['repeat 18 overflow', [[18, 127], [18, 127]]],
    ['repeat 17 overflow', [[18, 127], [18, 101], [17, 7]]],
    ['repeat 16 overflow', [[18, 127], [18, 107], 1, [16, 0]]],
  ]) {
    const writer = new Bits();
    dynamicHeader(writer, new Uint8Array(257), new Uint8Array([0]), { tokens, codeLengths: REPEAT_LENGTHS });
    add(name, writer);
  }
  for (const [name, widths] of [
    ['missing end of block', [[65, 1]]],
    ['oversubscribed literal alphabet', [[65, 1], [66, 1], [256, 1]]],
    ['incomplete literal alphabet', [[65, 2], [256, 2]]],
  ]) {
    const writer = new Bits(), literal = new Uint8Array(257);
    for (const [symbol, width] of widths) literal[symbol] = width;
    dynamicHeader(writer, literal, new Uint8Array([0])); add(name, writer);
  }
  for (const [name, distances] of [
    ['oversubscribed distance alphabet', new Uint8Array([1, 1, 1])],
    ['incomplete distance alphabet', new Uint8Array([2, 2])],
  ]) {
    const writer = new Bits(), literal = new Uint8Array(258);
    literal[65] = 1; literal[256] = literal[257] = 2;
    dynamicHeader(writer, literal, distances); add(name, writer);
  }
  for (const literalCount of [287, 288]) {
    const writer = new Bits(); dynamicPrefix(writer, literalCount, 1, DIRECT_LENGTHS);
    add('reserved literal alphabet size ' + literalCount, writer);
  }
  for (const empty of [true, false]) {
    const writer = new Bits(), literal = new Uint8Array(258);
    literal[65] = 1; literal[256] = literal[257] = 2;
    const book = dynamicHeader(writer, literal, new Uint8Array([empty ? 0 : 1]));
    emit(writer, book.literal, 65); emit(writer, book.literal, 257);
    if (!empty) writer.put(1, 1);
    emit(writer, book.literal, 256);
    add(empty ? 'match with empty distance alphabet' : 'unused half of one-bit distance alphabet', writer, 4);
  }
  assert.equal(cases.length, 26);
  for (const item of cases) {
    assert.throws(() => inflateRawSync(item.compressed), undefined, item.name + ': native rejects');
    compareFailure(decoder, item.compressed, Buffer.alloc(item.length), item.name);
    assertReleased(decoder);
  }
  const short = rareVectors()[1]; assert.equal(short.compressed.length, 139);
  for (let end = 1; end < short.compressed.length; end++) {
    const truncated = short.compressed.subarray(0, end);
    assert.throws(() => inflateRawSync(truncated), undefined, 'native truncated prefix ' + end);
    compareFailure(decoder, truncated, Buffer.alloc(short.raw.length), 'truncated prefix ' + end);
    assertReleased(decoder);
  }
  checkVector(decoder, short.compressed, short.raw, 'valid page after malformed pages');
  t.diagnostic(JSON.stringify({ syncCoreMalformed: true, malformedCases: cases.length, truncatedPrefixes: short.compressed.length - 1, recoveryCases: 1 }));
});

test('synchronous exact decoder enforces exact page extents without touching neighboring bytes', (t) => {
  const decoder = new SynchronousInflate(), raw = Buffer.from('page '.repeat(100));
  const compressed = deflateRawSync(raw);
  for (const length of [raw.length - 1, raw.length + 1]) {
    const backing = Buffer.alloc(length + 8, 0xd3), output = backing.subarray(4, 4 + length);
    compareFailure(decoder, compressed, output, 'declared extent ' + length);
    sameBytes(backing.subarray(0, 4), Buffer.alloc(4, 0xd3));
    sameBytes(backing.subarray(4 + length), Buffer.alloc(4, 0xd3));
    assertReleased(decoder);
  }
  for (const suffix of [Buffer.from([0]), Buffer.from([255]), deflateRawSync(Buffer.from('another stream'))]) {
    // Native inflate accepts trailing input; the immutable page envelope requires exact consumption.
    const trailing = Buffer.concat([compressed, suffix]);
    sameBytes(inflateRawSync(trailing), raw);
    compareFailure(decoder, trailing, Buffer.alloc(raw.length), 'trailing compressed bytes');
    assertReleased(decoder);
  }
  t.diagnostic(JSON.stringify({ syncCoreExtents: true, wrongOutputLengths: 2, trailingSuffixes: 3 }));
});


test('metadata workspace charges exact backing through overlap and cache retirement', () => {
  const prefix = 16, backing = SYNC_INFLATE_WORKSPACE_BYTES + PAGE_BYTES + prefix;
  const charge = backing + 2048;
  for (const capacity of [charge - 1, charge]) {
    const cache = new PageCache(capacity);
    const controller = new SynchronousMetadataInflater(cache, 'test', prefix);
    const expected = capacity === charge ? charge : 0;
    const first = controller.acquire(0, 0, cache.epoch);
    const second = controller.acquire(0, 0, cache.epoch);
    assert.equal(cache.reservedBytes, expected);
    assert.equal(cache.retained, expected);
    assert.equal(controller.snapshot().liveBackingBytes, 2 * backing);
    assert.equal(controller.snapshot().transientBackingBytes, expected ? backing : 2 * backing);
    second.release();
    cache.clear();
    assert.equal(cache.reservedBytes, expected);
    assert.equal(controller.snapshot().liveBackingBytes, backing);
    const raw = Buffer.from('keep active workspace alive');
    sameBytes(first.decode(deflateRawSync(raw), raw.length), raw);
    first.release();
    assert.equal(cache.reservedBytes, 0);
    assert.equal(cache.retained, 0);
    assert.equal(controller.snapshot().liveBackingBytes, 0);
  }
});

test('multiple distance prefixes share a bounded table across changing suffix widths', () => {
  const decoder = new SynchronousInflate();
  assert.equal(decoder.distance.length, 668);
  for (const depth of [15, 10, 11, 14, 12, 13, 15]) {
    const writer = new Bits(), lengths = new Uint8Array(258);
    lengths[65] = 1; lengths[256] = lengths[257] = 2;
    // Keep one branch at depth 6, then split it into 16 leaves.
    // Extend the last leaf to depth 15 at most, using every symbol.
    const distance = [1, 2, 3, 4, 5, 6, ...Array(15).fill(10)];
    for (let i = 11; i <= depth; i++) distance.push(i);
    distance.push(depth);
    const raw = Buffer.alloc(32768 + 3 * distance.length);
    raw.set(randomBytes(32768));
    stored(writer, raw.subarray(0, 32768), false);
    const book = dynamicHeader(writer, lengths, distance);
    for (let i = 0; i < distance.length; i++) {
      emit(writer, book.literal, 257); emit(writer, book.distance, i);
      const extra = (i >>> 1) - 1;
      if (extra > 0) writer.put(0, extra);
      const back = i < 4 ? i + 1 : 1 + ((2 + (i & 1)) << extra);
      const start = 32768 + 3 * i;
      for (let j = start; j < start + 3; j++) raw[j] = raw[j - back];
    }
    emit(writer, book.literal, 256);
    decoder.distance.fill(0xffff);
    checkVector(decoder, writer.buffer(), raw, 'distance width ' + depth);
    compareFailure(decoder, writer.buffer().subarray(0, -2), Buffer.alloc(raw.length), 'short distance tail');
  }
});

test('literal table resolves mixed direct and long codes after repeated reuse', () => {
  const decoder = new SynchronousInflate();
  assert.equal(decoder.literal.length, 1370);
  for (const depth of [15, 12, 14, 13, 15]) {
    const writer = new Bits();
    // The remaining depth-four branch holds 256 leaves at depth 12.
    // Give the final two longest codes to a byte and the end marker.
    const lengths = [1, 2, 3, 4, ...Array(255).fill(12)];
    for (let i = 13; i <= depth; i++) lengths.push(i);
    lengths.push(depth);
    for (const i of [255, 256]) {
      const j = lengths.length - 257 + i;
      [lengths[i], lengths[j]] = [lengths[j], lengths[i]];
    }
    const book = dynamicHeader(writer, lengths, [0]);
    const raw = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    for (const value of raw) emit(writer, book.literal, value);
    emit(writer, book.literal, 256);
    decoder.literal.fill(0xffff);
    checkVector(decoder, writer.buffer(), raw, 'literal width ' + depth);
    for (let i = 1; i <= 4; i++) {
      compareFailure(decoder, writer.buffer().subarray(0, -i), Buffer.alloc(256), 'short literal tail');
    }
  }
});

test('synchronous exact decoder reuses tables and preserves independent output', { timeout: 15000 }, (t) => {
  const decoder = new SynchronousInflate();
  const workspace = Object.entries(decoder).filter(([, value]) => ArrayBuffer.isView(value));
  assert.equal(workspace.length, 7);
  const backing = decoder.literal.buffer;
  assert.equal(backing.byteLength, SYNC_INFLATE_WORKSPACE_BYTES);
  let end = 0;
  for (const [, view] of workspace.slice().sort((a, b) => a[1].byteOffset - b[1].byteOffset)) {
    assert.equal(view.buffer, backing);
    assert.equal(view.byteOffset, end);
    end += view.byteLength;
  }
  assert.equal(end, backing.byteLength);
  assert.notEqual(new SynchronousInflate().literal.buffer, backing);
  assert.equal(workspace.reduce((sum, [, value]) => sum + value.byteLength, 0), SYNC_INFLATE_WORKSPACE_BYTES);
  assert.equal(SYNC_INFLATE_WORKSPACE_BYTES, 4735);
  assert.equal(SYNC_INFLATE_CONSTANT_BYTES, 1284);
  const vectors = rareVectors();
  const held = checkVector(decoder, vectors[3].compressed, vectors[3].raw, 'held output');
  const before = Buffer.from(held);
  for (const vector of vectors) checkVector(decoder, vector.compressed, vector.raw, vector.name);
  sameBytes(held, before, 'later calls leave the earlier caller-owned output unchanged');
  for (const [key, value] of workspace) assert.equal(decoder[key], value, 'same table owner');
  const raw = Buffer.from('disjoint views of one backing '.repeat(64)), compressed = deflateRawSync(raw);
  const both = Buffer.alloc(compressed.length + raw.length + 12, 0x8a);
  const input = both.subarray(3, 3 + compressed.length);
  const output = both.subarray(compressed.length + 9, compressed.length + 9 + raw.length);
  input.set(compressed);
  assert.equal(decoder.decode(input, output), output);
  sameBytes(output, raw); sameBytes(input, compressed);
  sameBytes(both.subarray(0, 3), Buffer.alloc(3, 0x8a));
  sameBytes(both.subarray(3 + compressed.length, 9 + compressed.length), Buffer.alloc(6, 0x8a));
  sameBytes(both.subarray(9 + compressed.length + raw.length), Buffer.alloc(3, 0x8a));
  assertReleased(decoder);
  const empty = new Bits();
  for (let i = 0; i < 2048; i++) { fixedStart(empty, i === 2047); emit(empty, FIXED, 256); }
  checkVector(decoder, empty.buffer(), Buffer.alloc(0), 'many zero-output blocks');
  for (const [key, value] of workspace) assert.equal(decoder[key], value, 'same tables after empty blocks');
  t.diagnostic(JSON.stringify({ syncCoreOwnership: true, tableArrays: 7, mutableBytes: 4735,
    constantBytes: 1284, heldOutputCases: 1, disjointSharedBackingCases: 1, emptyBlocks: 2048 }));
});


test('synchronous decoder reservoir preserves every tail alignment and following block kind', () => {
  const decoder = new SynchronousInflate(), alignments = new Set();
  for (let count = 0; count < 8; count++) {
    const raw = Buffer.alloc(count, 200), tail = new Bits(); fixedStart(tail);
    for (let i = 0; i < count; i++) emit(tail, FIXED, 200); // A nine-bit literal.
    emit(tail, FIXED, 256); alignments.add(tail.length & 7);
    for (const padding of [0, 255])
      checkVector(decoder, tail.buffer(padding), raw, 'tail alignment ' + count + ', padding ' + padding);

    for (const next of ['stored', 'fixed', 'dynamic']) {
      const writer = new Bits(); fixedStart(writer, false);
      for (let i = 0; i < count; i++) emit(writer, FIXED, 200);
      emit(writer, FIXED, 256);
      let suffix;
      if (next === 'stored') {
        suffix = Buffer.from([0, 1, 255]); stored(writer, suffix, true, 1);
      } else if (next === 'fixed') {
        fixedStart(writer);
        emit(writer, FIXED, 65); emit(writer, FIXED, 285);
        emit(writer, FIXED_DIST, 0); emit(writer, FIXED, 256);
        suffix = Buffer.alloc(259, 65);
      } else {
        const literals = new Uint8Array(257); literals[65] = literals[256] = 1;
        const book = dynamicHeader(writer, literals, new Uint8Array([0]));
        for (let i = 0; i < 3; i++) emit(writer, book.literal, 65);
        emit(writer, book.literal, 256); suffix = Buffer.from('AAA');
      }
      checkVector(decoder, writer.buffer(), Buffer.concat([raw, suffix]), next + ' after alignment ' + count);
    }
  }
  assert.equal(alignments.size, 8);
});

test('synchronous decoder reservoir read-ahead preserves truncation and exact consumption', () => {
  const decoder = new SynchronousInflate();
  for (let count = 0; count < 8; count++) {
    const writer = new Bits(); fixedStart(writer);
    for (let i = 0; i < count; i++) emit(writer, FIXED, 200);
    emit(writer, FIXED, 256);
    const compressed = writer.buffer();
    for (let removed = 1; removed <= Math.min(3, compressed.length); removed++)
      compareFailure(decoder, compressed.subarray(0, compressed.length - removed),
        Buffer.alloc(count, 0xa5), 'reservoir truncated tail ' + count + '/' + removed);
    for (const byte of [0, 255])
      compareFailure(decoder, Buffer.concat([compressed, Buffer.from([byte])]),
        Buffer.alloc(count, 0xa5), 'reservoir trailing byte ' + count + '/' + byte);
    checkVector(decoder, compressed, Buffer.alloc(count, 200), 'reservoir recovery ' + count);
  }
});

test('document fallback checks exact raw and compressed page extents', () => {
  const page = Buffer.alloc(8192, 0x51);
  const wire = deflateRawSync(page);
  assert.strictEqual(inflateDocumentPage(page, 0, page.length), page);
  assert.deepEqual(inflateDocumentPage(wire, 1, page.length), page);
  assert.throws(() => inflateDocumentPage(page, 0, page.length - 1));
  assert.throws(() => inflateDocumentPage(wire, 1, page.length - 1));
  assert.throws(() => inflateDocumentPage(Buffer.concat([wire, Buffer.of(0)]), 1, page.length));
});

test('stream decoder opens after bounds checks and reuses the stream for exact pages', async () => {
  const decoder = new QueryInflater({ maxRawBytes: 8192, maxCompressedBytes: 8192 });
  try {
    const a = Buffer.alloc(8192, 42), b = Buffer.alloc(337, 12);
    const bytes = deflateRawSync(a);
    await assert.rejects(decoder.decode(bytes, 8193), RangeError);
    assert.equal(decoder.stream, undefined);
    const value = await decoder.decode(bytes, a.length);
    const owner = decoder.stream, target = Buffer.alloc(b.length);
    assert(owner);
    assert.strictEqual(await decoder.decodeInto(deflateRawSync(b), target), target);
    assert.strictEqual(decoder.stream, owner);
    assert.deepEqual(value, a);
    assert.deepEqual(target, b);
  } finally { await decoder.close(); }
});

test('canonical trees with the largest suffix tables fit after poisoned reuse', () => {
  const decoder = new SynchronousInflate();
  // Counts by depth 1..15. Maximize total row width by counting
  // unfinished canonical prefixes after each depth. Include all 32
  // distance symbols in the tree, using only 0..29 for valid matches.
  const expand = counts => counts.flatMap((n, i) => Array(n).fill(i + 1));
  const literals = [
    [0,3,0,0,0,0,0,0,0,233,45,1,1,1,2],
    [0,3,1,0,0,0,0,0,0,0,233,45,1,1,2],
  ];
  const distances = [
    [0,3,1,1,1,0,0,0,11,9,1,1,1,1,2],
    [0,3,1,1,1,1,0,0,0,11,9,1,1,1,2],
  ];
  for (const a of literals) for (const b of distances) {
    const lit = expand(a), dist = expand(b);
    assert.equal(lit.length, 286); assert.equal(dist.length, 32);
    [lit[256], lit[285]] = [lit[285], lit[256]];
    [dist[29], dist[31]] = [dist[31], dist[29]];
    const raw = Buffer.alloc(32768 + 256 + 3 * 30), writer = new Bits();
    raw.set(randomBytes(32768)); stored(writer, raw.subarray(0, 32768), false);
    const book = dynamicHeader(writer, lit, dist);
    for (let i = 0; i < 256; i++) {
      emit(writer, book.literal, i); raw[32768 + i] = i;
    }
    for (let i = 0; i < 30; i++) {
      emit(writer, book.literal, 257); emit(writer, book.distance, i);
      const extra = (i >>> 1) - 1;
      if (extra > 0) writer.put(0, extra);
      const back = i < 4 ? i + 1 : 1 + ((2 + (i & 1)) << extra);
      const start = 32768 + 256 + 3 * i;
      for (let j = start; j < start + 3; j++) raw[j] = raw[j - back];
    }
    emit(writer, book.literal, 256);
    const bytes = writer.buffer();
    decoder.literal.fill(0xffff); decoder.distance.fill(0xffff);
    const reference = new FrozenBoundedInflate();
    sameBytes(reference.decode(bytes, Buffer.alloc(raw.length)), raw, 'full alphabet reference');
    sameBytes(decoder.decode(bytes, Buffer.alloc(raw.length)), raw, 'full alphabet bounds');
    for (let cut = 1; cut <= 4; cut++)
      compareFailure(decoder, bytes.subarray(0, -cut), Buffer.alloc(raw.length), 'cut full alphabet');
    for (const invalid of [30, 31]) {
      const bad = new Bits(), codes = dynamicHeader(bad, lit, dist);
      emit(bad, codes.literal, 257); emit(bad, codes.distance, invalid);
      compareFailure(decoder, bad.buffer(), Buffer.alloc(3), 'reserved distance');
    }
  }
});
