import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FullTextReader, createFullTextAnalyzer, buildFullTextIndex } from '../dist/fulltext.js';
import { buildIndex, TextReader } from '../src/fulltext/runtime/index.mjs';
import { PageCache } from '../src/fulltext/runtime/paged-storage.mjs';
import { decodeSingleton, encodePositions } from '../src/fulltext/runtime/hybrid-codec.mjs';
import {
  decodeBoundedPositions, BOUNDED_POSITION_TAG, BOUNDED_POSITION_FORMAT, POSITION_WORKSPACE_BYTES,
  MAX_POSITION_VALUES, createPositionWorkspace, assertRowCounts, countPositionValues, countSequenceBits,
  positionLossBitLimit, planPositionBytes, choosePositionPayload, createPositionWriter,
  writePositionSequence, finishPositionWriter, createPositionReader, readPositionSequence,
  finishPositionReader, preparePositionScratch, startPositionEncode, stepPositionEncode,
  finishPositionEncode, startPositionDecode, stepPositionDecode, finishPositionDecode,
  createPositionBudget, foldPositions, mayMatchOrdered, readResidues, writeResidues,
} from '../src/fulltext/runtime/bounded-position-codec.mjs';
import { deferred, buildFixtureIndex } from './helpers/fulltext-fixtures.mjs';
import { encodeBoundedPositions } from '../src/fulltext/runtime/reordering-position-build.mjs';
import { PacketRansReader } from '../src/fulltext/runtime/packet-model.mjs';
import { orderedWithin } from '../src/fulltext/runtime/ranking.mjs';
import { mkdtemp, rm } from 'node:fs/promises';

const getId = row => row.key, getFields = row => row.lines;
const scratchDirectory = mkdtempSync(join(tmpdir(), 'fulltext-bounded-positions-'));
after(() => rmSync(scratchDirectory, { recursive: true, force: true }));
function publicStore(data, before) {
  const calls = [];
  return { calls, async read(generation, name, offset, length) {
    assert.equal(generation, data.manifest.generation);
    calls.push({ name, offset, length });
    if (before) await before(name, offset, length);
    const bytes = data.files.get(name);
    assert(bytes && offset >= 0 && offset + length <= bytes.length);
    return new Uint8Array(bytes.buffer, bytes.byteOffset + offset, length);
  } };
}
function query(f, calls = []) {
  return { getId, getFields, async fetchSources(ids) {
    calls.push([...ids]);
    return ids.flatMap(id => f.current.has(id) ? [f.current.get(id)] : []);
  } };
}
function compare(actual, expected, current) {
  assert.deepEqual(actual.results.map(hit => hit.object.key), expected.results.map(hit => hit.id));
  for (let i = 0; i < actual.results.length; i++) {
    assert(Object.is(actual.results[i].score, expected.results[i].score));
    assert.strictEqual(actual.results[i].object, current.get(actual.results[i].object.key));
  }
  assert(actual.complete);
}
async function within(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Finite positional operation did not settle')), 10000);
    })]);
  } finally { clearTimeout(timer); }
}
async function phase(t, label, operation) {
  const started = process.hrtime.bigint();
  try { return await operation(); }
  finally {
    t.diagnostic(label + ': ' + (Number(process.hrtime.bigint() - started) / 1e6).toFixed(3) + ' ms');
  }
}
async function buildFixture(rows, analyzer, generation, t) {
  const options = { generation, analyzer, getId, getFields };
  const direct = await buildFixtureIndex(rows, scratchDirectory, options);
  const bounded = await buildFixtureIndex(rows, scratchDirectory, { ...options, persistDocumentLengths: true });
  const current = new Map(rows.map(row => [row.key, { ...row, marker: {} }]));
  const originals = rows.map(row => ({ id: row.key, title: row.lines[0], body: row.lines[1] }));
  const oracle = await phase(t, generation + ' exhaustive oracle build', () => new TextReader(buildIndex(originals,
    { positions: true, chunkRows: 256, analyzer })));
  after(() => oracle.clear());
  const oracleSources = async ids => ids.flatMap(id => {
    const row = current.get(id);
    return row ? [{ id, title: row.lines[0], body: row.lines[1] }] : [];
  });
  return { direct, bounded, rows, current, oracle, oracleSources };
}
let fixturePromise;
function fixture(t) {
  fixturePromise ??= (async () => {
    const rows = [];
    for (let i = 0; i < 520; i++) rows.push({ key: 'd' + String(i).padStart(4, '0'),
      lines: i < 300 ? ['', Array(128).fill('alpha').join(' ')] :
        [i % 7 ? '' : 'alpha beta', i % 3 ? 'alpha beta gamma delta' : 'alpha red beta gamma'] });
    rows.push({ key: 'split-fields', lines: ['alpha', 'beta'] });
    rows.push({ key: 'tie', lines: ['', 'unique'] });
    const result = await buildFixture(rows, createFullTextAnalyzer(), 'position-original', t);
    result.current.delete('d0001');
    result.current.set('d0302', { key: 'd0302', lines: ['', 'unrelated replacement'], marker: {} });
    return result;
  })();
  return fixturePromise;
}
let longFixturePromise;
function longFixture(t) {
  longFixturePromise ??= (async () => {
    const longKey = 'z-reference-' + 'x'.repeat(10000);
    // Keep the real u16 sentinel and referenced identity while avoiding a giant
    // word-segmentation fixture in every ordinary query. This is 70,002 bigrams.
    const rows = [{ key: longKey, lines: ['', 'o'.repeat(70003)] }];
    const result = await buildFixture(rows, createFullTextAnalyzer('character-bigram'), 'position-long-bigram', t);
    return { ...result, longKey };
  })();
  return longFixturePromise;
}

test('bounded position readers keep exact scores source schedules and T identity with lazy OR AND and ordered modes', async t => {
  const f = await fixture(t), store = publicStore(f.bounded);
  const reader = await FullTextReader.open(f.bounded.manifest, store, { pageCacheBytes: 1024 * 1024 });
  const control = await FullTextReader.open(f.direct.manifest, publicStore(f.direct),
    { pageCacheBytes: 1024 * 1024 });
  let boundedBlocks = 0;
  try {
    for (const request of [
      { text: 'alpha beta', mode: 'or' }, { text: 'alpha beta', mode: 'and' },
      { text: 'alpha alpha', mode: 'phrase' }, { text: 'alpha beta', mode: 'phrase' },
      { text: 'alpha beta gamma', mode: 'near', slop: 1 }, { text: 'beta gamma', mode: 'phrase' },
    ]) {
      const candidateCalls = [], controlCalls = [], before = store.calls.length;
      const expected = await f.oracle.search({ ...request, limit: 17, fetchSources: f.oracleSources });
      const actual = await reader.search({ ...query(f, candidateCalls), ...request, limit: 17 });
      const original = await control.search({ ...query(f, controlCalls), ...request, limit: 17 });
      compare(actual, expected, f.current);
      assert.deepEqual(actual.results, original.results); assert.deepEqual(candidateCalls, controlCalls);
      assert(actual.results.length > 0);
      boundedBlocks += actual.stats.boundedPositionBlocks ?? 0;
      if (request.mode === 'or' || request.mode === 'and') {
        assert.equal(store.calls.slice(before).filter(row => row.name === 'postings.positions').length, 0);
        assert.equal(actual.stats.boundedPositionLengthReads ?? 0, 0);
      }
      assert(reader.cacheUsage().bytes <= reader.cacheUsage().limit);
    }
    assert(boundedBlocks > 0);
  } finally { reader.clear(); control.clear(); }
});

test('bounded positions resolve exact sentinel and referenced-document lengths with dense and paged owners', async t => {
  const f = await longFixture(t), ordinal = f.rows.length - 1;
  assert.equal(f.bounded.files.get('document-lengths.u16').readUInt16LE(ordinal * 2), 65535);
  const noPlane = f.direct;
  const dense = await FullTextReader.open(f.bounded.manifest, publicStore(f.bounded));
  const pagedReader = new FullTextReader(noPlane.manifest, publicStore(noPlane), { pageCacheBytes: 0 });
  const control = await FullTextReader.open(f.direct.manifest, publicStore(f.direct));
  const request = { text: 'ooo', mode: 'phrase', limit: 10 };
  try {
    const expected = await phase(t, 'long bigram exact oracle query', () =>
      f.oracle.search({ ...request, fetchSources: f.oracleSources }));
    const controlCalls = [];
    const original = await control.search({ ...query(f, controlCalls), ...request });
    compare(original, expected, f.current);
    for (const reader of [dense, pagedReader]) {
      const calls = [], actual = await reader.search({ ...query(f, calls), ...request });
      compare(actual, expected, f.current);
      assert.deepEqual(actual.results, original.results); assert.deepEqual(calls, controlCalls);
      assert.equal(actual.results.length, 1); assert.equal(actual.results[0].object.key, f.longKey);
      assert(actual.stats.boundedPositionLengthReads > 0);

      assert(actual.stats.boundedPositionMaximumLengthBackingBytes > 0);
      assert(actual.stats.boundedPositionValues >= 70002);
      assert(actual.stats.boundedPositionWorkUnits >= 70002); assert(actual.stats.boundedPositionYields > 0);
      if (reader === dense) assert(actual.stats.boundedPositionOverflowLengthReads > 0);
      else assert.equal(actual.stats.boundedPositionDenseLengthReads ?? 0, 0);
    }
  } finally { dense.clear(); pagedReader.clear(); control.clear(); }
});

test('bounded positional reads preserve held views through clear concurrent queries and adapter reentry', async t => {
  const f = await fixture(t), entered = deferred(), release = deferred();
  let reader, blocked = false, nested;
  const store = publicStore(f.bounded, async name => {
    if (name !== 'postings.positions' || blocked) return;
    blocked = true;
    nested = await reader.search({ ...query(f), text: 'unique', mode: 'or', limit: 1 });
    entered.resolve(); await release.promise;
  });
  reader = new FullTextReader(f.bounded.manifest, store, { pageCacheBytes: 300000 });
  const firstRequest = { text: 'alpha alpha', mode: 'phrase', limit: 11 };
  const pending = reader.search({ ...query(f), ...firstRequest });
  try {
    await within(entered.promise); assert.equal(nested.results[0].object.key, 'tie');
    reader.clear();
    const secondRequest = { text: 'beta gamma', mode: 'phrase', limit: 10 };
    const second = await within(reader.search({ ...query(f), ...secondRequest }));
    compare(second, await f.oracle.search({ ...secondRequest, fetchSources: f.oracleSources }), f.current);
    reader.clear(); release.resolve();
    compare(await within(pending),
      await f.oracle.search({ ...firstRequest, fetchSources: f.oracleSources }), f.current);
  } finally { release.resolve(); await pending.catch(() => {}); reader.clear(); }
  const cache = new PageCache(16384), ready = deferred(), length = deferred(), scratch = {};
  cache.set('position', Buffer.from([39]));
  const held = cache.get('position'), before = Buffer.from(held);
  const block = decodeSingleton({ first: 0, last: 0, title: 0, body: 8192 }, scratch);
  const decoding = decodeBoundedPositions(held, block, scratch, {
    getLength() { ready.resolve(); return length.promise; },
  });
  await ready.promise; cache.clear(); cache.set('replacement', Buffer.alloc(4096, 0xa5));
  length.resolve(8192); await decoding;
  assert.deepEqual(held, before); assert.equal(block.points[8191], 8191);
  cache.clear(); assert.equal(cache.retained, 0);
});

test('bounded position transport preserves weighted MaxScore ties during concurrent ordered reads', async t => {
  // Limit one retains a thirteen-entry source shortlist before verification.
  // Sixteen early strong rows fill it before the later lexical tie winner.
  const rows = Array.from({ length: 128 }, (_, at) => ({
    key: String(2000 - at).padStart(4, '0'),
    lines: ['common', (at < 16 || at === 96 ? 'rare rare rare '
      : at === 24 || at === 48 || at === 72 ? 'rare ' + 'padding '.repeat(128) : '') +
      'common '.repeat(128)],
  }));
  const f = await buildFixture(rows, createFullTextAnalyzer(), 'bp-maxscore-integration', t);

  const reader = await FullTextReader.open(f.bounded.manifest, publicStore(f.bounded),
    { pageCacheBytes: 300000 });
  const control = await FullTextReader.open(f.direct.manifest, publicStore(f.direct),
    { pageCacheBytes: 300000 });
  const ranked = { text: 'common rare', mode: 'or', weights: [3, 1], limit: 1 };
  const ordered = { text: 'common common', mode: 'phrase', weights: [3, 1], limit: 5 };
  const rankedCalls = [], orderedCalls = [], controlRankedCalls = [], controlOrderedCalls = [];
  try {
    const outcomes = await Promise.allSettled([
      reader.search({ ...query(f, rankedCalls), ...ranked }),
      reader.search({ ...query(f, orderedCalls), ...ordered }),
    ]);
    for (const outcome of outcomes) assert.equal(outcome.status, 'fulfilled');
    const actual = outcomes[0].value, positions = outcomes[1].value;
    const original = await control.search({ ...query(f, controlRankedCalls), ...ranked });
    const originalPositions = await control.search({ ...query(f, controlOrderedCalls), ...ordered });
    compare(actual, await f.oracle.search({ ...ranked, fetchSources: f.oracleSources }), f.current);
    compare(positions, await f.oracle.search({ ...ordered, fetchSources: f.oracleSources }), f.current);
    assert.deepEqual(actual.results, original.results);
    assert.deepEqual(positions.results, originalPositions.results);
    assert.deepEqual(rankedCalls, controlRankedCalls);
    assert.deepEqual(orderedCalls, controlOrderedCalls);
    assert.equal(actual.results[0].object.key, rows[96].key);
    assert(actual.stats.maxScoreActivations > 0);
    assert(actual.stats.maxScoreNonEssentialTerms > 0);
    assert(actual.stats.maxScorePartialRejections > 0);
    assert.equal(actual.stats.boundedPositionValues ?? 0, 0);
    assert(positions.stats.boundedPositionValues > 0);
  } finally { reader.clear(); control.clear(); }
});

// Independent finite oracle: recursive BigInt ranges and textual bits, with no
// dense shortcut, clz32, byte-packing helper, or candidate traversal reuse.
function referenceSequence(points, length) {
  function visit(start, count, low, high) {
    if (!count) return '';
    const middle = Math.floor(count / 2), at = start + middle;
    const range = high - low - BigInt(count) + 2n;
    const value = BigInt(points[at]) - low - BigInt(middle);
    assert.ok(range > 0n && value >= 0n && value < range);
    let power = 1n, width = 0;
    while (power * 2n <= range) { power *= 2n; width++; }
    const threshold = power * 2n - range;
    const used = width + (value < threshold ? 0 : 1);
    const code = value < threshold ? value : value + threshold;
    const prefix = used ? code.toString(2).padStart(used, '0') : '';
    const pivot = BigInt(points[at]);
    return prefix + visit(start, middle, low, pivot - 1n) +
      visit(at + 1, count - middle - 1, pivot + 1n, high);
  }
  return visit(0, points.length, 0n, BigInt(length) - 1n);
}
function referenceWire(sequences) {
  const bits = sequences.map(s => referenceSequence(s.points, s.length)).join('');
  const bytes = [39];
  for (let at = 0; at < bits.length; at += 8)
    bytes.push(Number.parseInt(bits.slice(at, at + 8).padEnd(8, '0'), 2));
  return { bits: bits.length, bytes: Buffer.from(bytes) };
}
function forceWire(sequences) {
  const workspace = createPositionWorkspace();
  let bits = 0, values = 0;
  for (const { points, length } of sequences) {
    bits += countSequenceBits(points, 0, points.length, length, workspace);
    values += points.length;
  }
  const writer = createPositionWriter(bits, values);
  for (const { points, length } of sequences)
    writePositionSequence(writer, points, 0, points.length, length, workspace);
  return { bits, values, bytes: finishPositionWriter(writer) };
}
function readWire(bytes, sequences, values = sequences.reduce((n, s) => n + s.points.length, 0)) {
  const reader = createPositionReader(bytes, values);
  const output = new Uint32Array(values), workspace = createPositionWorkspace();
  let at = 0;
  for (const { points, length } of sequences) {
    readPositionSequence(reader, output, at, points.length, length, workspace);
    at += points.length;
  }
  return { points: Array.from(output), bits: finishPositionReader(reader) };
}
function exercise(sequences) {
  const reference = referenceWire(sequences), actual = forceWire(sequences);
  assert.equal(actual.bits, reference.bits);
  assert.deepEqual(actual.bytes, reference.bytes);
  assert.equal(actual.bytes.length, 1 + Math.ceil(reference.bits / 8));
  assert.deepEqual(readWire(actual.bytes, sequences),
    { points: sequences.flatMap(s => s.points), bits: reference.bits });
  return actual;
}
function originalWire(fields) {
  const counts = new Uint32Array(fields.map(points => points.length));
  const offsets = new Uint32Array(fields.length + 1), points = [];
  for (let i = 0; i < fields.length; i++) {
    offsets[i] = points.length; points.push(...fields[i]);
  }
  offsets[fields.length] = points.length;
  return encodePositions({ counts, offsets, points: new Uint32Array(points) });
}

test('independent MSB goldens include dense zero-bit output and exact legacy ties', () => {
  assert.equal(BOUNDED_POSITION_TAG, 39);
  assert.equal(BOUNDED_POSITION_FORMAT, 'hybrid-document-groups-bounded-positions-v1');
  assert.equal(MAX_POSITION_VALUES, 0xffffffff);
  assert.equal(POSITION_WORKSPACE_BYTES, 512);
  assert.equal(createPositionWorkspace().byteLength, 512);
  const dense = Array.from({ length: 129 }, (_, i) => i);
  const examples = [
    { sequences: [{ points: dense, length: 129 }, { points: [], length: 129 }],
      hex: '27', bits: 0, old: '02fe' + 'ff'.repeat(15) + '0001', selected: true },
    { sequences: [{ points: [0xfffffffe], length: 0xffffffff }, { points: [], length: 0xffffffff }],
      hex: '27ffffffff', bits: 32, old: '21feffffff', selected: false },
    { sequences: [{ points: [0, 4], length: 5 }, { points: [], length: 5 }],
      hex: '27c0', bits: 4, old: '0420', selected: false },
    // Loose-bound wire witness, not a builder-produced total-length witness.
    { sequences: [{ points: [0], length: 5 }, { points: [4], length: 5 },
      { points: [1], length: 3 }, { points: [2], length: 3 }],
      hex: '273d80', bits: 9, old: '046004', selected: false },
  ];
  for (const example of examples) {
    const actual = exercise(example.sequences);
    assert.equal(actual.bytes.toString('hex'), example.hex);
    assert.equal(actual.bits, example.bits);
    const old = originalWire(example.sequences.map(s => s.points)), before = Buffer.from(old);
    assert.equal(old.toString('hex'), example.old);
    const plan = planPositionBytes(old.length, actual.bits);
    assert.equal(plan.selected, example.selected);
    assert.equal(plan.chosenBytes, example.selected ? actual.bytes.length : old.length);
    assert.strictEqual(choosePositionPayload(old, actual.bytes), example.selected ? actual.bytes : old);
    assert.deepEqual(old, before);
  }
  assert.ok(dense.length > Buffer.from('27', 'hex').length * 128);
});

test('all subsets of finite small universes match independent bits and round trips', () => {
  const workspace = createPositionWorkspace();
  let cases = 0;
  for (let length = 0; length <= 8; length++) {
    for (let mask = 0; mask < 2 ** length; mask++) {
      const points = [];
      for (let point = 0; point < length; point++)
        if (Math.floor(mask / 2 ** point) % 2) points.push(point);
      const actual = exercise([{ points, length }]);
      for (let cap = 0; cap <= Math.min(actual.bits + 1, 6); cap++)
        assert.equal(countSequenceBits(points, 0, points.length, length, workspace, cap),
          Math.min(actual.bits, cap));
      cases++;
    }
  }
  assert.equal(cases, 511);
});

test('uint32 and power-of-two range boundaries never use signed full-value shifts', () => {
  const lengths = [1, 2, 3, 4, 7, 8, 9, 15, 16, 17, 255, 256, 257,
    65534, 65535, 65536, 65537, 2 ** 31 - 1, 2 ** 31, 2 ** 31 + 1, 0xfffffffe, 0xffffffff];
  for (const length of lengths) {
    for (const point of new Set([0, Math.floor((length - 1) / 2), length - 1]))
      exercise([{ points: [point], length }]);
    if (length >= 3) exercise([{ points: [0, Math.floor(length / 2), length - 1], length }]);
  }
  // L is an already resolved exact scalar, never the dense owner's sentinel.
  assert.equal(exercise([{ points: [65535], length: 65536 }]).bits, 16);
  assert.throws(() => forceWire([{ points: [65535], length: 65535 }]), /within document length/);
});

test('row-major sequences share one final padding region with uint32 offsets', () => {
  const sequences = [
    { points: [0], length: 4 }, { points: [0, 2], length: 4 },
    { points: [1, 3], length: 5 }, { points: [0], length: 5 },
    { points: [], length: 129 }, { points: Array.from({ length: 129 }, (_, i) => i), length: 129 },
  ];
  const counts = new Uint32Array(sequences.map(s => s.points.length));
  for (let i = 0; i < counts.length; i += 2)
    assertRowCounts(counts[i], counts[i + 1], sequences[i].length);
  const actual = exercise(sequences), scratch = {};
  assert.equal(preparePositionScratch(scratch, counts), actual.values);
  assert.deepEqual(Array.from(scratch.offsets), [0, 1, 3, 5, 6, 6, 135]);
  const separateBytes = sequences.reduce((sum, s) => sum + forceWire([s]).bytes.length, 0);
  assert.ok(actual.bytes.length < separateBytes);
});

test('original point checks survive dense shortcuts and fully censored losers', () => {
  const workspace = createPositionWorkspace();
  const invalid = [
    [[0, 1, 3], 3, 3], [[0, 2, 5], 3, 5], [[0, 0], 2, 3], [[2, 1], 2, 3],
    [[-1], 1, 3], [[0.5], 1, 3], [[0xffffffff], 1, 0xffffffff],
    [[0], 2, 3], [[0, 1], 2, 1], [[0], 1, 0], [[0], 1, 2 ** 32],
  ];
  for (const [points, count, length] of invalid)
    for (const cap of [0, 1, Infinity])
      assert.throws(() => countSequenceBits(points, 0, count, length, workspace, cap));
  assert.throws(() => assertRowCounts(2, 2, 3), /exceed total/);
  for (const counts of [[], [1], [0, 0], [-1, 1], [0.5, 1], [0xffffffff, 1]])
    assert.throws(() => countPositionValues(counts));
  assert.equal(countPositionValues([0xffffffff, 0]), 0xffffffff);
  for (const bad of [new Uint32Array(127), new Uint32Array(129),
    new Uint32Array(new ArrayBuffer(516), 4, 128), []])
    assert.throws(() => countSequenceBits([0], 0, 1, 2, bad), /workspace/);
  for (const cap of [-1, 0.5, NaN, -Infinity])
    assert.throws(() => countSequenceBits([0], 0, 1, 2, workspace, cap), /limit/);
});

test('complete-payload strict selection and censored lower bounds include tag and shared padding', () => {
  for (let oldBytes = 0; oldBytes <= 8; oldBytes++) {
    const limit = positionLossBitLimit(oldBytes);
    for (let bits = 0; bits <= 65; bits++) {
      const forced = 1 + Math.ceil(bits / 8), plan = planPositionBytes(oldBytes, bits);
      assert.equal(plan.forcedNewBytes, forced);
      assert.equal(plan.selected, forced < oldBytes);
      assert.equal(plan.chosenBytes, Math.min(oldBytes, forced));
      assert.equal(bits >= limit, forced >= oldBytes);
    }
  }
  assert.equal(planPositionBytes(2, 0).selected, true);
  assert.equal(planPositionBytes(2, 1).selected, false);
  assert.equal(planPositionBytes(3, 8).selected, true);
  assert.equal(planPositionBytes(3, 9).selected, false);
  const workspace = createPositionWorkspace(), limit = positionLossBitLimit(4);
  assert.equal(limit, 17);
  let censored = 0, exact = 0;
  for (const point of [0, 65535, 32768]) {
    censored += countSequenceBits([point], 0, 1, 65536, workspace, limit - censored);
    exact += countSequenceBits([point], 0, 1, 65536, workspace);
  }
  assert.equal(exact, 48); assert.equal(censored, 17);
  assert.deepEqual(planPositionBytes(4, censored, false), {
    selected: false, chosenBytes: 4, complete: false,
    forcedNewBytes: null, forcedNewBytesLowerBound: 4,
    bodyBits: null, bodyBitsLowerBound: 17,
  });
  assert.throws(() => countSequenceBits([65536], 0, 1, 65536, workspace, 0));
  assert.throws(() => planPositionBytes(4, 8, false), /not proved a loss/);
});

test('malformed tags, counts, bit plans, truncation, trailing bytes and nonzero padding fail', () => {
  for (const bytes of [Buffer.alloc(0), ...[0, 36, 37, 38, 255].map(tag => Buffer.from([tag]))])
    assert.throws(() => createPositionReader(bytes, 1), /payload/);
  const two = [{ points: [0, 4], length: 5 }];
  const fields = [{ points: [0], length: 5 }, { points: [4], length: 5 },
    { points: [1], length: 3 }, { points: [2], length: 3 }];
  assert.throws(() => readWire(Buffer.from('27', 'hex'), two), /Truncated/);
  assert.throws(() => readWire(Buffer.from('27c1', 'hex'), two), /padding/);
  assert.throws(() => readWire(Buffer.from('27c000', 'hex'), two), /Trailing/);
  assert.throws(() => readWire(Buffer.from('273d', 'hex'), fields), /Truncated/);
  assert.throws(() => readWire(Buffer.from('273d81', 'hex'), fields), /padding/);
  assert.throws(() => readWire(Buffer.from('27ffffffff00', 'hex'),
    [{ points: [0xfffffffe], length: 0xffffffff }]), /Trailing/);
  assert.throws(() => readWire(Buffer.from('27c0', 'hex'), two, 3), /inherited counts/);
  assert.throws(() => readWire(Buffer.from('27c0', 'hex'), two, 1));
  assert.throws(() => readWire(Buffer.from('2700', 'hex'),
    [{ points: Array.from({ length: 129 }, (_, i) => i), length: 129 }]), /Trailing/);
  const workspace = createPositionWorkspace();
  assert.throws(() => readPositionSequence(createPositionReader(Buffer.from([39]), 2),
    new Uint32Array(2), 0, 2, 1, workspace), /frequency/);
  assert.throws(() => writePositionSequence(createPositionWriter(3, 2), [0, 4], 0, 2, 5, workspace), /extent/);
  const tooLong = createPositionWriter(5, 2);
  writePositionSequence(tooLong, [0, 4], 0, 2, 5, workspace);
  assert.throws(() => finishPositionWriter(tooLong), /consume its plan/);
  assert.throws(() => createPositionWriter(33, 1), /plan/);
});

test('scratch growth preserves uint32 accounting and injected allocation failures stay finite', () => {
  const scratch = {};
  assert.equal(preparePositionScratch(scratch, [3, 3]), 6);
  const points = scratch.points, offsets = scratch.offsets;
  assert.equal(preparePositionScratch(scratch, [2, 1]), 3);
  assert.strictEqual(scratch.points, points);
  assert.strictEqual(scratch.offsets, offsets);
  assert.deepEqual(Array.from(scratch.offsets), [0, 2, 3]);
  const failed = {}, nativeFailure = new RangeError('injected native allocation failure'), requests = [];
  // Record and reject the uint32-sized request by injection; no giant allocation occurs.
  assert.throws(() => preparePositionScratch(failed, [0xffffffff, 0], size => {
    requests.push(size); throw nativeFailure;
  }), error => error === nativeFailure);
  assert.deepEqual(requests, [0xffffffff]); assert.deepEqual(failed, {});
  let calls = 0;
  assert.throws(() => preparePositionScratch({}, [0xffffffff, 1], () => {
    calls++; return new Uint32Array(1);
  }), /uint32/);
  assert.equal(calls, 0);
  const old = { points: new Uint32Array(1), offsets: new Uint32Array(1) };
  const oldPoints = old.points, oldOffsets = old.offsets;
  let step = 0;
  assert.throws(() => preparePositionScratch(old, [2, 0], size => {
    if (++step === 2) throw nativeFailure;
    assert.equal(size, 2); return new Uint32Array(size);
  }), error => error === nativeFailure);
  assert.strictEqual(old.points, oldPoints); assert.strictEqual(old.offsets, oldOffsets);
  assert.throws(() => createPositionWriter(4, 2, size => {
    assert.equal(size, 2); throw nativeFailure;
  }), error => error === nativeFailure);
});

test('private sequence decoding holds the immutable input view across scalar handoffs', async () => {
  const backing = Buffer.alloc(64), view = backing.subarray(7, 10);
  Buffer.from('273d80', 'hex').copy(view);
  const reader = createPositionReader(view, 4), output = new Uint32Array(4);
  const sequences = [{ points: [0], length: 5 }, { points: [4], length: 5 },
    { points: [1], length: 3 }, { points: [2], length: 3 }];
  const workspace = createPositionWorkspace();
  assert.strictEqual(reader.bytes, view);
  assert.strictEqual(reader.bytes.buffer, backing.buffer);
  let at = 0;
  for (const sequence of sequences) {
    const length = await Promise.resolve(sequence.length);
    assert.deepEqual(readWire(Buffer.from('27c0', 'hex'), [{ points: [0, 4], length: 5 }]),
      { points: [0, 4], bits: 4 });
    readPositionSequence(reader, output, at++, 1, length, workspace);
    assert.strictEqual(reader.bytes, view);
  }
  assert.equal(finishPositionReader(reader), 9);
  assert.deepEqual(Array.from(output), [0, 4, 1, 2]);
  assert.equal(view.toString('hex'), '273d80');
});

test('resumable bounded-position walks preserve independent goldens at every finite work boundary', () => {
  for (const sequence of [
    { points: [0, 1, 3], length: 4 },
    { points: [0, 1, 2], length: 3 },
    { points: [0, 1, 3, 7, 11, 18, 20, 23, 30, 31], length: 32 },
  ]) {
    const points = Uint32Array.from(sequence.points);
    const expected = referenceWire([{ points, length: sequence.length }]);
    for (const quantum of [1, 2, 3, 7, 32]) {
      const workspace = createPositionWorkspace(), writer = createPositionWriter(expected.bits, points.length);
      const state = startPositionEncode({}, points, 0, points.length, sequence.length, workspace, Infinity, writer);
      let work = 0;
      for (;;) {
        const done = stepPositionEncode(state, quantum);
        assert(state.work >= 0 && state.work <= quantum); work += state.work;
        if (done) break;
      }
      assert(work >= points.length);
      assert.equal(finishPositionEncode(state), expected.bits);
      assert.deepEqual(finishPositionWriter(writer), expected.bytes);
      const output = new Uint32Array(points.length), reader = createPositionReader(expected.bytes, points.length);
      startPositionDecode(state, reader, output, 0, output.length, sequence.length, workspace);
      work = 0;
      for (;;) {
        const done = stepPositionDecode(state, quantum);
        assert(state.work >= 0 && state.work <= quantum); work += state.work;
        if (done) break;
      }
      assert(work >= points.length);
      finishPositionDecode(state);
      assert.equal(finishPositionReader(reader), expected.bits); assert.deepEqual(output, points);
    }
  }
});

test('dense zero-bit position planning and decoding yield with exact ownership and complete work accounting', async () => {
  const count = 16384, points = Uint32Array.from({ length: count }, (_, i) => i);
  const source = { docs: Uint32Array.of(0), counts: Uint32Array.of(0, count),
    offsets: Uint32Array.of(0, 0, count), points };
  const budget = createPositionBudget(), original = encodePositions(source);
  const chosen = await encodeBoundedPositions(source, original, Uint32Array.of(count),
    { workspace: createPositionWorkspace(), budget });
  assert(chosen.selected); assert.deepEqual(chosen.bytes, Buffer.from([39]));
  assert(budget.yields > 0); assert(budget.work >= 2 * count);
  const scratch = {}, block = decodeSingleton({ first: 0, last: 0, title: 0, body: count }, scratch);
  const decodeBudget = createPositionBudget(), stats = {};
  await decodeBoundedPositions(chosen.bytes, block, scratch,
    { getLength: () => count, budget: decodeBudget, stats });
  assert.deepEqual(block.points, points); assert.deepEqual(block.offsets, source.offsets);
  assert(decodeBudget.yields > 0); assert(decodeBudget.work >= count);
  assert.equal(stats.boundedPositionValues, count);
  assert.equal(scratch.positionWorkspace.buffer.byteLength, 512);
  assert.equal(scratch.points.buffer.byteLength, count * 4);
});

test('bounded position cancellation and falsy length failures never publish partial points', async () => {
  const count = 16384, scratch = {};
  const block = decodeSingleton({ first: 0, last: 0, title: 0, body: count }, scratch);
  const reason = {}, signal = { aborted: false, reason };
  setImmediate(() => { signal.aborted = true; });
  await assert.rejects(decodeBoundedPositions(Buffer.from([39]), block, scratch, {
    getLength: () => count, check() { if (signal.aborted) throw signal.reason; },
  }), error => error === reason);
  assert.equal(block.points, undefined); assert.equal(block.offsets, undefined);
  let rejected = false;
  try {
    await decodeBoundedPositions(Buffer.from([39]), block, scratch,
      { getLength() { throw undefined; } });
  } catch (error) { rejected = true; assert.equal(error, undefined); }
  assert(rejected); assert.equal(block.points, undefined);
  await decodeBoundedPositions(Buffer.from([39]), block, scratch, { getLength: () => count });
  assert.equal(block.points.length, count); assert.equal(block.points[count - 1], count - 1);
});

async function orderedFixture(t, rows) {
  const directory = await mkdtemp(join(tmpdir(), 'fulltext-ordered-demand-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const parts = new Map(), reads = [];
  async function* documents() { yield* rows; }
  const manifest = await buildFullTextIndex(documents(), {
    generation: 'ordered-demand', scratchDirectory: directory,
    getId: row => row.id, getFields: row => [row.title, row.body],
    analyzer: createFullTextAnalyzer(), runBytes: 65536, mergeFanIn: 4,
  }, {
    async write(_generation, name, offset, bytes) {
      let stream = parts.get(name);
      if (!stream) { stream = { size: 0, parts: [] }; parts.set(name, stream); }
      assert.equal(offset, stream.size); stream.parts.push(Buffer.from(bytes)); stream.size += bytes.length;
    },
  });
  const files = new Map();
  for (const [name, stream] of parts) files.set(name, Buffer.concat(stream.parts));
  const reader = new FullTextReader(manifest, {
    async read(_generation, name, offset, length) {
      reads.push(name);
      const bytes = files.get(name);
      assert(offset >= 0 && offset + length <= bytes.length);
      return bytes.subarray(offset, offset + length);
    },
  });
  const reference = new TextReader(buildIndex(rows, { positions: true, chunkRows: 128 }));
  t.after(() => { reader.clear(); reference.clear(); });
  return { reader, reference, reads };
}

test('field counts reject impossible ordered matches without reading positions', async t => {
  const rows = [
    { id: 'one', title: 'alpha', body: 'beta' },
    { id: 'two', title: 'beta', body: 'alpha' },
    { id: 'three', title: 'alpha', body: 'alpha' },
  ];
  const { reader, reference, reads } = await orderedFixture(t, rows), byId = new Map(rows.map(row => [row.id, row]));
  for (const text of ['alpha beta', 'alpha alpha', Array(17).fill('alpha').join(' ')]) {
    for (const mode of ['phrase', 'near']) {
      const request = { text, mode, slop: 20, limit: 10, fetchSources: async ids => ids.map(id => byId.get(id)) };
      const expected = await reference.search(request); reads.length = 0;
      const actual = await reader.search(request);
      assert.deepEqual(actual.results, expected.results);
      assert.equal(actual.results.length, 0);
      assert.equal(actual.stats.positionalRejected, actual.stats.nominated);
      assert.equal(actual.stats.sourceCalls, 0);
      assert.equal(actual.stats.hybridPositionBlocks ?? 0, 0);
      assert.equal(reads.includes('postings.positions'), false);
    }
  }
});

test('ordered demand preserves exact score ties and current-source filtering', async t => {
  const rows = [];
  for (let i = 0; i < 96; i++) rows.push({
    id: 'row-' + String(96 - i).padStart(3, '0'),
    title: i % 3 ? 'alpha beta' : 'beta alpha',
    body: (i % 4 ? 'alpha alpha beta' : 'alpha beta alpha') + ' filler'.repeat(i % 13),
  });
  const { reader, reference } = await orderedFixture(t, rows), byId = new Map(rows.map(row => [row.id, row]));
  const fetchSources = async ids => ids.filter(id => Number(id.slice(4)) % 4).map(id => byId.get(id)).reverse();
  for (const weights of [[0, 0], [3, 1], [1.5, 0.5]]) for (const mode of ['phrase', 'near']) {
    for (const text of ['alpha beta', 'alpha alpha']) {
      const request = { text, mode, slop: 2, limit: 7, sourceBatch: 3, weights, fetchSources };
      const expected = await reference.search(request), actual = await reader.search(request);
      assert.deepEqual(actual.results.map(hit => ({ id: hit.object.id, score: hit.score })), expected.results);
      for (const hit of actual.results) assert.strictEqual(hit.object, byId.get(hit.object.id));
    }
  }
});

test('required tokens align across posting blocks before length or score access', async t => {
  const rows = Array.from({ length: 1057 }, (_, i) => ({
    id: String(i).padStart(4, '0'),
    title: i % 2 ? 'alpha' : 'beta',
    body: i === 512 || i === 1001 ? 'alpha beta alpha' : 'gamma',
  }));
  const { reader, reference } = await orderedFixture(t, rows);
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const text of ['alpha beta alpha', 'beta alpha', 'gamma alpha beta']) {
    for (const mode of ['and', 'near', 'phrase']) {
      const request = { text, mode, slop: 2, limit: 20, weights: [2, 4],
        fetchSources: async ids => ids.map(id => byId.get(id)).reverse() };
      const actual = await reader.search(request), expected = await reference.search(request);
      assert.deepEqual(actual.results.map(hit => ({ id: hit.object.id, score: hit.score })), expected.results);
      const candidates = text.includes('gamma') ? 0 : 2;
      assert.equal(actual.stats.documentLengthReads, candidates);
      assert.equal(actual.stats.scoreEvaluations, candidates * 2);
      for (const hit of actual.results) assert.strictEqual(hit.object, byId.get(hit.object.id));
    }
  }
});

// Reverse the writer's symbols into one frame, independently of its stack.
function frame(codes) {
  let state = 8388608;
  const tail = [];
  for (const code of [...codes].reverse()) {
    const low = code & 4095, width = 1 + (code >>> 12);
    while (state >= width * 524288) { tail.push(state % 256); state = Math.floor(state / 256); }
    state = Math.floor(state / width) * 4096 + state % width + low;
  }
  const head = Buffer.alloc(4); head.writeUInt32BE(state);
  return Buffer.concat([head, Buffer.from(tail.reverse())]);
}
const population = mask => mask.toString(2).replaceAll('0', '').length;

test('every admissible residue mask survives one packet symbol', () => {
  for (const length of [1, 2, 3, 7, 11, 12, 13, 24, 70000]) for (const count of [1, 2, 3, 4, 5, 6, 7, 11, 12, 13, 500]) {
    if (count > length) continue;
    const masks = [], codes = [];
    for (let mask = 1; mask < 4096; mask++) {
      const size = population(mask);
      if (length <= 12 ? size === count && mask < 2 ** length : size <= count) masks.push(mask);
    }
    for (const mask of masks) writeResidues({ push: code => codes.push(code) }, mask, count, length);
    assert(codes.length === (masks.length === 1 ? 0 : masks.length));
    const reader = new PacketRansReader(frame(codes));
    for (const mask of masks) assert.equal(readResidues(reader, count, length), mask);
    reader.finish();
  }
});

test('residues never reject an ordered match', () => {
  let seed = 1;
  const random = limit => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % limit;
  let rejected = 0;
  for (let sample = 0; sample < 20000; sample++) {
    const length = 2 + random(sample % 2 ? 11 : 60), vocabulary = 2 + random(6);
    const tokens = Array.from({ length }, () => random(vocabulary));
    const query = Array.from({ length: 1 + random(4) }, () => random(vocabulary)), slop = random(4) * random(9);
    const lists = query.map(term => tokens.flatMap((token, at) => token === term ? [at] : []));
    const exact = orderedWithin(lists, slop);
    const sequence = lists.map(list => ({ row: 0, masks: [0, foldPositions(list, 0, list.length)] }));
    const possible = mayMatchOrdered(sequence, slop);
    assert(possible || !exact);
    if (!possible) rejected++;
  }
  assert(rejected > 2000);
});
