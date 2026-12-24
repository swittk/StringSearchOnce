import assert from 'node:assert/strict';
import test from 'node:test';
import {
  versionKey, catalogStream, changeVersions, readVersions, versionReferences, decodeBranch,
} from '../src/fulltext/runtime/version-catalog.mjs';

const refKey = ref => ref.generation + '/' + catalogStream(ref.id);
const hex = key => key.toString('hex');
function memory() {
  const files = new Map(), calls = [];
  return { files, calls,
    async read(generation, stream, offset, length) {
      calls.push(['read', generation, stream, length]);
      await Promise.resolve();
      const bytes = files.get(generation + '/' + stream);
      assert(bytes); assert(offset >= 0 && offset + length <= bytes.length);
      return bytes.subarray(offset, offset + length);
    },
    async write(generation, stream, offset, bytes) {
      calls.push(['write', generation, stream, bytes.length]);
      await Promise.resolve();
      assert.equal(offset, 0);
      const key = generation + '/' + stream; assert(!files.has(key));
      files.set(key, Buffer.from(bytes));
    } };
}
const number = revision => 4 * revision;
function reachable(store, root) {
  const nodes = new Map(), pending = root ? [root] : [];
  while (pending.length) {
    const ref = pending.pop(), key = refKey(ref);
    assert(!nodes.has(key), 'one tree must not repeat a node');
    const bytes = store.files.get(key); assert(bytes); assert.equal(bytes.length, ref.bytes);
    nodes.set(key, ref.bytes);
    if (ref.height) for (const { child } of decodeBranch(bytes, ref.height)) pending.push(child);
  }
  return nodes;
}
const sum = values => [...values].reduce((total, value) => total + value, 0);
async function equalsOracle(store, root, keys, oracle) {
  const values = await readVersions(store, root, keys);
  assert.equal(values.length, keys.length);
  for (let i = 0; i < keys.length; i++) assert.deepEqual(values[i], oracle.get(hex(keys[i])), hex(keys[i]));
}

test('catalog mutations preserve old snapshots and exact reachable-byte accounting', async () => {
  const store = memory(), keys = [];
  for (let i = 0; i < 1400; i++) keys.push(versionKey('entry-' + String(i * 37 % 1400).padStart(4, '0')));
  for (const text of ['', 'é', 'e\u0301', 'ภาษาไทย', '日本語', '\ud800', '\ud801', '\ufffd', 'ก'.repeat(24000)])
    keys.push(versionKey(text));
  for (let i = 1; i <= 140; i++) keys.push(versionKey('a'.repeat(i)));
  assert.equal(new Set(keys.map(hex)).size, keys.length);
  let oracle = new Map(), root = null, bytes = 0, seed = 9234;
  const history = [];
  const random = maximum => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % maximum; };
  for (let epoch = 0; epoch < 12; epoch++) {
    const changes = [];
    if (!epoch) for (let i = 0; i < keys.length; i++) changes.push({ key: keys[i], value: number(i) });
    else for (const index of new Set(Array.from({ length: 90 }, () => random(keys.length)))) {
      const i = changes.length;
      changes.push({ key: keys[index], value: i % 3 ? number(epoch * 100000 + index) : undefined });
    }
    const before = reachable(store, root), next = new Map(oracle);
    for (const change of changes) {
      if (change.value === undefined) next.delete(hex(change.key)); else next.set(hex(change.key), change.value);
    }
    const built = await changeVersions(store, store, root, 'generation-' + epoch, changes);
    const after = reachable(store, built.root);
    const retired = new Set(built.retired.map(refKey)), added = new Set(built.written.map(refKey));
    assert.deepEqual(retired, new Set([...before.keys()].filter(key => !after.has(key))));
    assert.deepEqual(added, new Set([...after.keys()].filter(key => !before.has(key))));
    bytes += built.stats.writeBytes - built.stats.retiredBytes;
    assert.equal(bytes, sum(after.values()));
    assert.equal(built.stats.writeCalls, added.size);
    root = built.root; oracle = next;
    await equalsOracle(store, root, keys, oracle);
    history.push({ root, oracle });
  }
  for (const snapshot of [history[0], history[5], history[10]])
    await equalsOracle(store, snapshot.root, keys, snapshot.oracle);
  const deleted = await changeVersions(store, store, root, 'deleted', keys.map(key => ({ key, value: undefined })));
  assert.equal(deleted.root, null);
  assert.equal(bytes + deleted.stats.writeBytes - deleted.stats.retiredBytes, 0);
  assert.equal(deleted.stats.writeCalls, 0);
  await equalsOracle(store, history[0].root, keys, history[0].oracle);
});

test('catalog write failure cannot alter the preceding immutable root', async () => {
  const store = memory(), keys = [];
  for (let i = 0; i < 8192; i++) keys.push(versionKey('term-' + i));
  const changes = keys.map((key, i) => ({ key, value: number(i) }));
  const old = await changeVersions(store, store, null, 'base', changes);
  const before = reachable(store, old.root), error = new Error('storage write failed');
  let writes = 0;
  const sink = { async write(...args) { if (++writes === 3) throw error; return store.write(...args); } };
  await assert.rejects(changeVersions(store, sink, old.root, 'unpublished',
    keys.map((key, i) => ({ key, value: number(i + 1) }))), value => value === error);
  await equalsOracle(store, old.root, keys, new Map(changes.map(change => [hex(change.key), change.value])));
  assert.deepEqual(reachable(store, old.root), before);
});

test('an update rewrites only the pages along its paths', async () => {
  const store = memory(), keys = Array.from({ length: 2049 }, (_, i) =>
    versionKey(String(i).padStart(5, '0') + 'ก'.repeat(350)));
  const first = await changeVersions(store, store, null, 'a', keys.map(key => ({ key, value: number(7) })));
  assert(first.root.height >= 2);
  const next = await changeVersions(store, store, first.root, 'b',
    [{ key: keys[0], value: undefined }, { key: keys[60], value: number(8) }]);
  assert(next.retired.length < first.written.length / 4);
  const ids = [60, 1000, 2, 0, 1, 2048, 60];
  const values = async root => (await readVersions(store, root, ids.map(i => keys[i]))).map(v => v && v / 4);
  assert.deepEqual(await values(first.root), ids.map(() => 7));
  assert.deepEqual(await values(next.root), [8, 7, 7, undefined, 7, 7, 8]);
  const active = new Set();
  for (const result of [first, next]) {
    for (const ref of result.retired) assert(active.delete(refKey(ref)));
    for (const ref of result.written) active.add(refKey(ref));
    const found = new Set();
    for await (const ref of versionReferences(store, result.root)) found.add(refKey(ref));
    assert.deepEqual(found, active);
  }
});
test('one request reads each catalog page once for keys in any order', async () => {
  const store = memory(), keys = [], reads = new Map();
  for (let i = 0; i < 12000; i++) keys.push(versionKey('entry-' + i * 7919 % 12000));
  const { root } = await changeVersions(store, store, null, 'one', keys.map((key, i) => ({ key, value: number(i) })));
  const counting = { read(generation, stream, offset, length) {
    reads.set(stream, (reads.get(stream) ?? 0) + 1);
    return store.read(generation, stream, offset, length);
  } };
  assert.deepEqual(await readVersions(counting, root, keys), keys.map((_, i) => number(i)));
  assert(reads.size > 17); assert.deepEqual(new Set(reads.values()), new Set([1]));
});
