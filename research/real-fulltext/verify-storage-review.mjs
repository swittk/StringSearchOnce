import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileByteStore, writeAll } from './paged-storage.mjs';

const native = { openSync: fs.openSync, closeSync: fs.closeSync,
  fstatSync: fs.fstatSync, writeSync: fs.writeSync };

async function withFs(patches, action) {
  const saved = {};
  try {
    for (const name of Object.keys(patches)) { saved[name] = fs[name]; fs[name] = patches[name]; }
    syncBuiltinESMExports();
    return await action();
  } finally {
    for (const name of Object.keys(saved)) fs[name] = saved[name];
    syncBuiltinESMExports();
  }
}

async function withDirectory(action) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'storage-review-test-'));
  try { return await action(directory); }
  finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

function watchDescriptors() {
  const records = [], live = new Map();
  const methods = {
    openSync(path, flags, ...args) {
      const fd = native.openSync(path, flags, ...args);
      const record = { fd, path: String(path), closes: 0 };
      records.push(record); live.set(fd, record); return fd;
    },
    closeSync(fd) {
      const record = live.get(fd);
      native.closeSync(fd);
      if (record) { record.closes++; live.delete(fd); }
    },
  };
  return { records, live, methods,
    cleanup() {
      // Keep old-source failures bounded too: release any descriptor they leaked.
      let first;
      for (const fd of live.keys()) {
        try { native.closeSync(fd); } catch (error) { first ??= error; }
        finally { live.delete(fd); }
      }
      if (first) throw first;
    },
  };
}

function allClosed(watched) {
  assert.equal(watched.live.size, 0);
  for (const record of watched.records) assert.equal(record.closes, 1, record.path);
  for (const fd of new Set(watched.records.map(record => record.fd)))
    assert.throws(() => native.fstatSync(fd), { code: 'EBADF' });
}

await test('byte store opens repeated names once and releases every descriptor', async () => {
  await withDirectory(async directory => {
    fs.writeFileSync(join(directory, 'first.bin'), 'first');
    fs.writeFileSync(join(directory, 'second.bin'), 'second');
    const watched = watchDescriptors();
    try {
      await withFs(watched.methods, async () => {
        let store;
        try {
          store = fileByteStore(directory, ['first.bin', 'second.bin', 'first.bin', 'second.bin'],
            { readSlabBytes: 32 });
          assert.equal(watched.records.length, 2);
          assert.deepEqual(store.sizes, { 'first.bin': 5, 'second.bin': 6 });
          const held = await store.read('first.bin', 0, 5);
          assert.equal((await store.read('second.bin', 0, 6)).toString(), 'second');
          assert.equal(store.allocationStats.activeSlabBytes, 32);
          store.close(); store.close();
          assert.equal(store.allocationStats.activeSlabBytes, 0);
          assert.equal(held.toString(), 'first'); allClosed(watched);

          store = fileByteStore(directory, ['second.bin', 'first.bin', 'second.bin']);
          assert.equal((await store.read('first.bin', 1, 3)).toString(), 'irs');
          store.close();
          assert.equal(watched.records.length, 4); allClosed(watched);
        } finally { store?.close(); }
      });
    } finally { watched.cleanup(); }
  });
});

for (const failure of ['open', 'fstat']) {
  await test('byte store duplicate ownership survives ' + failure + ' failure and retry', async () => {
    await withDirectory(async directory => {
      const firstPath = join(directory, 'first.bin'), secondPath = join(directory, 'second.bin');
      fs.writeFileSync(firstPath, 'first'); fs.writeFileSync(secondPath, 'second');
      const watched = watchDescriptors(), primary = new Error('second file ' + failure);
      const secondary = new Error('delayed first-file close');
      let failing = true, delayedClose = true;
      try {
        await withFs({
          openSync(path, flags, ...args) {
            if (failing && failure === 'open' && path === secondPath) throw primary;
            return watched.methods.openSync(path, flags, ...args);
          },
          fstatSync(fd) {
            if (failing && failure === 'fstat' && watched.live.get(fd)?.path === secondPath) throw primary;
            return native.fstatSync(fd);
          },
          closeSync(fd) {
            const record = watched.live.get(fd); watched.methods.closeSync(fd);
            if (failing && delayedClose && record?.path === firstPath) {
              delayedClose = false; throw secondary;
            }
          },
        }, async () => {
          assert.throws(() => fileByteStore(directory, ['first.bin', 'first.bin', 'second.bin']),
            error => error === primary);
          assert.equal(watched.records.length, failure === 'open' ? 1 : 2);
          allClosed(watched);

          failing = false;
          const store = fileByteStore(directory, ['first.bin', 'first.bin', 'second.bin']);
          try {
            assert.equal((await store.read('first.bin', 0, 5)).toString(), 'first');
            assert.equal((await store.read('second.bin', 0, 6)).toString(), 'second');
          } finally { store.close(); }
          assert.equal(watched.records.length, (failure === 'open' ? 1 : 2) + 2);
          allClosed(watched);
        });
      } finally { watched.cleanup(); }
    });
  });
}

for (const position of [null, 4]) {
  await test('writeAll preserves positive short writes with ' +
    (position === null ? 'the file cursor' : 'an explicit position'), async () => {
    await withDirectory(async directory => {
      const path = join(directory, 'short.bin'), payload = Buffer.from('0123456789ABCDEF');
      const original = position === null ? Buffer.alloc(0)
        : Buffer.concat([Buffer.from('pre:'), Buffer.alloc(payload.length, 46), Buffer.from(':tail')]);
      fs.writeFileSync(path, original);
      const fd = native.openSync(path, 'r+'); let writes = 0;
      try {
        await withFs({ writeSync(target, ...args) {
          if (target !== fd) return native.writeSync(target, ...args);
          assert(++writes <= payload.length, 'Short-write test exceeded its call bound');
          const [bytes, offset, length, at] = args;
          return native.writeSync(target, bytes, offset, Math.min(3, length), at);
        } }, () => {
          writeAll(fd, payload, position);
          const beforeEmpty = writes; writeAll(fd, Buffer.alloc(0), position);
          assert.equal(writes, beforeEmpty);
        });
        assert(writes > 1);
        const expected = position === null ? payload : Buffer.from(original);
        if (position !== null) payload.copy(expected, position);
        assert.deepEqual(fs.readFileSync(path), expected);
      } finally { native.closeSync(fd); }
    });
  });
}

for (const prefixBytes of [0, 2]) {
  await test('writeAll stops at zero progress after ' + prefixBytes + ' bytes and permits caller retry', async () => {
    await withDirectory(async directory => {
      const path = join(directory, 'stalled.bin'), payload = Buffer.from('abcdefghi');
      const fd = native.openSync(path, 'w+'); let writes = 0;
      const repeated = new Error('Repeated a zero-progress write');
      try {
        await withFs({ writeSync(target, ...args) {
          if (target !== fd) return native.writeSync(target, ...args);
          writes++;
          const [bytes, offset, length, at] = args;
          if (prefixBytes && writes === 1)
            return native.writeSync(target, bytes, offset, Math.min(prefixBytes, length), at);
          if (writes === (prefixBytes ? 2 : 1)) return 0;
          // The old loop fails promptly instead of spinning during its red check.
          throw repeated;
        } }, () => assert.throws(() => writeAll(fd, payload),
          error => error !== repeated && /progress/i.test(error.message)));
        assert.equal(writes, prefixBytes ? 2 : 1);
        assert.equal(native.fstatSync(fd).size, prefixBytes);
        writeAll(fd, payload.subarray(prefixBytes));
        assert.deepEqual(fs.readFileSync(path), payload);
      } finally { native.closeSync(fd); }
    });
  });
}
