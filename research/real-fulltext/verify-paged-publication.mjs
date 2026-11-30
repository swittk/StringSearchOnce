import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test, after } from 'node:test';
import { syncBuiltinESMExports } from 'node:module';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { buildIndex } from './index.mjs';
import { writePagedIndex } from './convert-paged.mjs';
import { pagedFiles } from './paged-build.mjs';
import { buildPagedSpillIndex } from './paged-spill.mjs';

const native = { openSync: fs.openSync, closeSync: fs.closeSync, fstatSync: fs.fstatSync,
  writeSync: fs.writeSync, writeFileSync: fs.writeFileSync, renameSync: fs.renameSync,
  unlinkSync: fs.unlinkSync, rmSync: fs.rmSync };
const directory = fs.mkdtempSync(join(tmpdir(), 'paged-publication-test-'));
const rows = [
  { id: 'zero', title: 'alpha zeta', body: 'zeta' },
  { id: 'one', title: 'beta zeta', body: 'alpha zeta' },
  { id: 'two', title: 'alpha', body: 'zeta zeta' },
];
after(() => native.rmSync(directory, { recursive: true, force: true }));
function output(name) { const path = join(directory, name); fs.mkdirSync(path); return path; }
function temporary(file) { const name = basename(String(file)); return name.startsWith('manifest-') && name.endsWith('.tmp'); }
function spill(file) { return basename(String(file)).startsWith('spill-runs-'); }
function noScratch(path) {
  assert(!fs.readdirSync(path).some(name => name.startsWith('spill-runs-') || name.startsWith('lexicon-levels-')));
}
function unpublished(path) {
  assert.equal(fs.existsSync(join(path, 'manifest.json')), false, 'failed generation must remain unpublished');
  assert(!fs.readdirSync(path).some(temporary), 'owned manifest temporary must be removed');
  noScratch(path);
}
function build(path, positions = true) {
  return buildPagedSpillIndex(rows, { directory: path, positions, chunkRows: 1, pendingByteBudget: 128, fanIn: 2 });
}
function reference(name, positions = true) {
  const path = output(name), index = buildIndex(rows, { positions, chunkRows: 1 });
  const manifest = writePagedIndex(index, number => index.pages[number], path);
  return { path, manifest };
}
function samePayloads(actual, expected) {
  for (const name of pagedFiles) assert.deepEqual(fs.readFileSync(join(actual, name)), fs.readFileSync(join(expected, name)), name);
}
async function withFs(patches, action) {
  const saved = {};
  for (const name of Object.keys(patches)) { saved[name] = fs[name]; fs[name] = patches[name]; }
  syncBuiltinESMExports();
  try { return await action(); }
  finally { for (const name of Object.keys(saved)) fs[name] = saved[name]; syncBuiltinESMExports(); }
}
function watch() {
  const records = [], live = new Map();
  const methods = {
    openSync(path, flags, ...args) {
      const fd = native.openSync(path, flags, ...args), record = { fd, path: String(path), flags, closes: 0 };
      records.push(record); live.set(fd, record); return fd;
    },
    closeSync(fd) {
      const record = live.get(fd); native.closeSync(fd);
      if (record) { record.closes++; live.delete(fd); }
    },
  };
  return { records, live, methods };
}
function allClosed(watched) {
  assert(watched.records.length > 0); assert.equal(watched.live.size, 0);
  for (const record of watched.records) assert.equal(record.closes, 1, record.path);
  for (const fd of new Set(watched.records.map(record => record.fd))) assert.throws(() => native.fstatSync(fd), { code: 'EBADF' });
}

// These cases deliberately run serially: their filesystem fault injection is process-local.
test('publication preserves converter and spill bytes', { concurrency: false }, async () => {
  for (const positions of [true, false]) {
    const expected = reference('reference-' + positions, positions), path = output('success-' + positions), watched = watch();
    let result;
    await withFs(watched.methods, () => { result = build(path, positions); });
    allClosed(watched); noScratch(path);
    assert.deepEqual(result.manifest, expected.manifest); samePayloads(path, expected.path);
    assert.equal(fs.readFileSync(join(path, 'manifest.json'), 'utf8'), JSON.stringify(result.manifest) + '\n');
    assert.deepEqual(fs.readFileSync(join(path, 'manifest.json')), fs.readFileSync(join(expected.path, 'manifest.json')));
    assert.equal(result.manifest.vocabulary, 3); assert.equal(result.manifest.blocks, 7);
    assert.equal(result.manifest.postingsSha256, createHash('sha256').update(fs.readFileSync(join(path, 'postings.bin'))).digest('hex'));
    const blocks = fs.readFileSync(join(path, 'blocks.bin'));
    assert(blocks.readDoubleLE(blocks.length - 8) > 0, 'last term has finalized score bounds');
    for (const name of pagedFiles) assert.equal(result.manifest.files[name], fs.statSync(join(path, name)).size);
  }
});

test('publication completes short writes before atomic rename', { concurrency: false }, async () => {
  const path = output('short-write'), watched = watch();
  let writes = 0, renames = 0, spillRemovals = 0, staged;
  await withFs({ ...watched.methods,
    writeSync(fd, bytes, offset, length, position) {
      if (temporary(watched.live.get(fd)?.path ?? '')) {
        writes++; assert.equal(fs.existsSync(join(path, 'manifest.json')), false);
        return native.writeSync(fd, bytes, offset, Math.min(7, length), position);
      }
      return native.writeSync(fd, bytes, offset, length, position);
    },
    rmSync(file, options) {
      if (spill(file)) { spillRemovals++; assert.equal(fs.existsSync(join(path, 'manifest.json')), false); }
      return native.rmSync(file, options);
    },
    renameSync(from, to) {
      renames++; assert.equal(String(to), join(path, 'manifest.json'));
      assert(temporary(from)); assert.equal(watched.live.size, 0, 'all build descriptors close before publication');
      assert.equal(fs.existsSync(to), false); noScratch(path);
      staged = fs.readFileSync(from, 'utf8'); JSON.parse(staged);
      return native.renameSync(from, to);
    },
  }, () => {
    const result = build(path);
    assert.equal(staged, JSON.stringify(result.manifest) + '\n');
  });
  assert(writes > 1); assert.equal(renames, 1); assert.equal(spillRemovals, 1);
  allClosed(watched); noScratch(path);
  assert.equal(fs.readFileSync(join(path, 'manifest.json'), 'utf8'), staged);
  assert(!fs.readdirSync(path).some(temporary));
});

test('publication rejects partial manifest writes', { concurrency: false }, async () => {
  const path = output('partial-write'), watched = watch(), reason = new Error('partial manifest write'), secondary = new Error('delayed manifest close');
  const sentinel = join(path, 'keep.txt'); fs.writeFileSync(sentinel, 'keep');
  let prefix = false;
  await withFs({ ...watched.methods,
    // Exercise the original direct publication path on the unmodified control too.
    writeFileSync(file, data, options) {
      if (String(file) === join(path, 'manifest.json')) {
        native.writeFileSync(file, Buffer.from(data).subarray(0, 11), options); prefix = true; throw reason;
      }
      return native.writeFileSync(file, data, options);
    },
    writeSync(fd, bytes, offset, length, position) {
      if (temporary(watched.live.get(fd)?.path ?? '')) {
        if (!prefix) { prefix = true; return native.writeSync(fd, bytes, offset, Math.min(11, length), position); }
        throw reason;
      }
      return native.writeSync(fd, bytes, offset, length, position);
    },
    closeSync(fd) {
      const record = watched.live.get(fd); watched.methods.closeSync(fd);
      if (temporary(record?.path ?? '')) throw secondary;
    },
  }, () => assert.throws(() => build(path), error => error === reason));
  assert(prefix); allClosed(watched); unpublished(path); assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
});

test('publication rejects manifest close without retrying a reused descriptor', { concurrency: false }, async () => {
  const path = output('manifest-close'), watched = watch(), reason = new Error('manifest close');
  const sentinel = join(path, 'keep.txt'); fs.writeFileSync(sentinel, 'keep');
  let held, injected = false;
  try {
    await withFs({ ...watched.methods, closeSync(fd) {
      const record = watched.live.get(fd); watched.methods.closeSync(fd);
      if (temporary(record?.path ?? '') && !injected) {
        injected = true; held = native.openSync(sentinel, 'r'); throw reason;
      }
    } }, () => assert.throws(() => build(path), error => error === reason));
    assert(injected); assert.equal(native.fstatSync(held).size, 4); unpublished(path);
  } finally { if (held !== undefined) native.closeSync(held); }
  allClosed(watched); assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
});

test('publication preserves rename failure through temporary cleanup', { concurrency: false }, async () => {
  const path = output('rename-failure'), watched = watch(), reason = new Error('manifest rename'), secondary = new Error('temporary unlink');
  let renames = 0, removals = 0;
  await withFs({ ...watched.methods,
    renameSync(from, to) {
      renames++; assert(temporary(from)); assert.equal(String(to), join(path, 'manifest.json'));
      assert.equal(watched.live.size, 0); JSON.parse(fs.readFileSync(from, 'utf8')); throw reason;
    },
    unlinkSync(file) {
      native.unlinkSync(file);
      if (temporary(file)) { removals++; throw secondary; }
    },
  }, () => assert.throws(() => build(path), error => error === reason));
  assert.equal(renames, 1); assert.equal(removals, 1); allClosed(watched); unpublished(path);
});

test('publication does not claim an existing temporary on open failure', { concurrency: false }, async () => {
  const path = output('temporary-collision'), watched = watch(), sentinel = Buffer.from('pre-existing temporary');
  let collision, primary;
  await withFs({ ...watched.methods, openSync(file, flags, ...args) {
    if (temporary(file)) {
      collision = String(file);
      const fd = native.openSync(file, 'wx');
      try { native.writeSync(fd, sentinel); } finally { native.closeSync(fd); }
      try { return watched.methods.openSync(file, flags, ...args); }
      catch (error) { primary = error; throw error; }
    }
    return watched.methods.openSync(file, flags, ...args);
  } }, () => assert.throws(() => build(path), error => error === primary && error.code === 'EEXIST'));
  assert(collision); allClosed(watched); noScratch(path);
  assert.equal(fs.existsSync(join(path, 'manifest.json')), false);
  assert.deepEqual(fs.readFileSync(collision), sentinel);
  assert.deepEqual(fs.readdirSync(path).filter(temporary), [basename(collision)]);
});

test('publication rejects length-close failure and still removes spill scratch', { concurrency: false }, async () => {
  const expected = reference('length-reference'), path = output('length-close'), watched = watch();
  const reason = new Error('length close'), secondary = new Error('spill cleanup after length failure');
  let lengthCloses = 0, removals = 0;
  await withFs({ ...watched.methods,
    closeSync(fd) {
      const record = watched.live.get(fd);
      const lengthReader = watched.records.find(item => item.flags === 'r' && item.path === join(path, 'documents.bin'));
      if (lengthReader && record === lengthReader) {
        samePayloads(path, expected.path);
        assert.equal(watched.live.size, 1, 'last term and all payload writers are finalized before length close');
        lengthCloses++; watched.methods.closeSync(fd); throw reason;
      }
      watched.methods.closeSync(fd);
    },
    rmSync(file, options) {
      native.rmSync(file, options);
      if (spill(file)) { removals++; throw secondary; }
    },
  }, () => assert.throws(() => build(path), error => error === reason));
  assert.equal(lengthCloses, 1); assert(removals > 0); allClosed(watched); unpublished(path);
});

test('publication rejects spill-cleanup failure', { concurrency: false }, async () => {
  const expected = reference('spill-reference'), path = output('spill-cleanup'), watched = watch(), reason = new Error('spill cleanup');
  let removals = 0;
  await withFs({ ...watched.methods, rmSync(file, options) {
    if (spill(file)) {
      samePayloads(path, expected.path);
      assert.equal(watched.live.size, 0, 'last term, payloads and length reader are finalized before spill cleanup');
      native.rmSync(file, options); removals++; throw reason;
    }
    return native.rmSync(file, options);
  } }, () => assert.throws(() => build(path), error => error === reason));
  assert(removals > 0); allClosed(watched); unpublished(path);
});
