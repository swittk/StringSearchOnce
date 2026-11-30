import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { DocumentWriter, PagedIndexWriter, lengthFile } from './paged-build.mjs';
import { LexiconWriter, fileByteStore } from './paged-storage.mjs';
import { sourceFile, buildSourceOffsets } from './paged-source.mjs';
import { buildPagedSpillIndex } from './paged-spill.mjs';
import { spillPostingRuns, mergeRuns } from './spill.mjs';
import { convertLegacy } from './convert-paged.mjs';
import { buildIndex } from './index.mjs';
import { defaultAnalyzer } from './analyzer.mjs';

const native = { openSync: fs.openSync, closeSync: fs.closeSync, fstatSync: fs.fstatSync,
  writeSync: fs.writeSync, rmSync: fs.rmSync };
const directory = fs.mkdtempSync(join(tmpdir(), 'paged-cleanup-test-')), checks = [];
const rows = [{ id: '0', title: 'alpha beta', body: 'gamma' }, { id: '1', title: 'alpha delta', body: 'beta' }];
function output(name) { const path = join(directory, name); fs.mkdirSync(path); return path; }
function noScratch(path) {
  assert(!fs.readdirSync(path).some(name => name.startsWith('spill-runs-') || name.startsWith('lexicon-levels-')));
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
      const record = live.get(fd);
      native.closeSync(fd);
      if (record) { record.closes++; live.delete(fd); }
    },
  };
  return { records, live, methods };
}
function allClosed(watched) {
  assert(watched.records.length > 0); assert.equal(watched.live.size, 0);
  for (const record of watched.records) assert.equal(record.closes, 1, record.path);
  for (const fd of new Set(watched.records.map(record => record.fd)))
    assert.throws(() => native.fstatSync(fd), { code: 'EBADF' });
}
async function check(name, action) { await action(); checks.push(name); }
try {
  await check('document close attempts both descriptors once', async () => {
    const path = output('documents'), writer = new DocumentWriter(path), fds = [writer.documents, writer.identities], calls = [];
    const reason = new Error('delayed document close');
    await withFs({ closeSync(fd) { calls.push(fd); native.closeSync(fd); if (fd === fds[0]) throw reason; } }, () => {
      assert.throws(() => writer.close(), error => error === reason); writer.close();
    });
    assert.deepEqual(calls, fds);
    for (const fd of fds) assert.throws(() => native.fstatSync(fd), { code: 'EBADF' });
  });
  await check('document initialization preserves the open error', async () => {
    const path = output('document-init'), watched = watch(), reason = new Error('identity open'), secondary = new Error('document close');
    await withFs({ ...watched.methods,
      openSync(file, flags, ...args) { if (basename(String(file)) === 'identities.bin') throw reason; return watched.methods.openSync(file, flags, ...args); },
      closeSync(fd) { watched.methods.closeSync(fd); throw secondary; },
    }, () => assert.throws(() => new DocumentWriter(path), error => error === reason));
    allClosed(watched);
  });
  for (const failure of ['missing', 'fstat']) await check('byte store initialization ' + failure, async () => {
    const path = output('store-' + failure), watched = watch(), reason = new Error('second fstat');
    fs.writeFileSync(join(path, 'first.bin'), 'first');
    if (failure === 'fstat') fs.writeFileSync(join(path, 'second.bin'), 'second');
    await withFs({ ...watched.methods, fstatSync(fd) {
      if (failure === 'fstat' && basename(watched.live.get(fd)?.path ?? '') === 'second.bin') throw reason;
      return native.fstatSync(fd);
    } }, () => assert.throws(() => fileByteStore(path, ['first.bin', 'second.bin']),
      error => failure === 'fstat' ? error === reason : error.code === 'ENOENT'));
    allClosed(watched);
  });
  await check('byte store close releases every fd and its slab', async () => {
    const path = output('store-close'), watched = watch(), reason = new Error('first store close');
    fs.writeFileSync(join(path, 'first.bin'), 'first'); fs.writeFileSync(join(path, 'second.bin'), 'second');
    let store, held;
    await withFs({ ...watched.methods, closeSync(fd) {
      const record = watched.live.get(fd); watched.methods.closeSync(fd);
      if (basename(record?.path ?? '') === 'first.bin') throw reason;
    } }, async () => {
      store = fileByteStore(path, ['first.bin', 'second.bin'], { readSlabBytes: 1024 });
      held = await store.read('first.bin', 0, 5);
      assert.equal(store.allocationStats.activeSlabBytes, 1024);
      assert.throws(() => store.close(), error => error === reason); store.close();
      assert.equal(store.allocationStats.activeSlabBytes, 0); assert.equal(held.toString(), 'first');
    });
    allClosed(watched);
  });
  await check('length file fstat failure closes its fd', async () => {
    const path = output('length-file'), watched = watch(), reason = new Error('length fstat');
    fs.writeFileSync(join(path, 'documents.bin'), Buffer.alloc(16));
    await withFs({ ...watched.methods, fstatSync() { throw reason; } },
      () => assert.throws(() => lengthFile(path), error => error === reason));
    allClosed(watched);
  });
  await check('source table open failure closes source', async () => {
    const path = output('source-init'), input = join(path, 'source.jsonl'), watched = watch();
    fs.writeFileSync(input, '{"id":"0"}\n');
    await withFs(watched.methods, () => assert.throws(() => sourceFile(input, join(path, 'absent')), { code: 'ENOENT' }));
    allClosed(watched);
  });
  await check('source close attempts both fds once', async () => {
    const path = output('source-close'), input = join(path, 'source.jsonl'), table = join(path, 'offsets'), watched = watch();
    fs.writeFileSync(input, '{"id":"0"}\n'); fs.writeFileSync(table, Buffer.alloc(16));
    const reason = new Error('source close');
    await withFs({ ...watched.methods, closeSync(fd) {
      const record = watched.live.get(fd); watched.methods.closeSync(fd); if (record?.path === input) throw reason;
    } }, () => {
      const source = sourceFile(input, table);
      assert.throws(() => source.close(), error => error === reason); source.close();
    });
    allClosed(watched);
  });
  await check('source offset output failure closes input', async () => {
    const path = output('offset-init'), input = join(path, 'source.jsonl'), table = join(path, 'offsets'), watched = watch();
    fs.writeFileSync(input, '{"id":"0"}\n');
    const reason = new Error('offset output open');
    await withFs({ ...watched.methods, openSync(file, flags, ...args) {
      if (file === table) throw reason; return watched.methods.openSync(file, flags, ...args);
    } }, () => assert.rejects(buildSourceOffsets(input, table), error => error === reason));
    allClosed(watched);
  });
  await check('offset receipt refusal preserves existing files and removes only its table', async () => {
    const path = output('offset-receipt-init'), input = join(path, 'source.jsonl'), table = join(path, 'offsets'), receipt = table + '.json';
    const watched = watch(), inputBytes = Buffer.from('{"id":"0"}\n'), sentinel = Buffer.from('existing receipt');
    fs.writeFileSync(input, inputBytes); fs.writeFileSync(receipt, sentinel);
    const secondary = new Error('new table close');
    await withFs({ ...watched.methods, closeSync(fd) {
      const record = watched.live.get(fd); watched.methods.closeSync(fd); if (record?.path === table) throw secondary;
    } }, () => assert.rejects(buildSourceOffsets(input, table), { code: 'EEXIST' }));
    allClosed(watched);
    assert.equal(fs.existsSync(table), false); assert.deepEqual(fs.readFileSync(receipt), sentinel);
    assert.deepEqual(fs.readFileSync(input), inputBytes);
    assert.deepEqual(fs.readdirSync(path).sort(), ['offsets.json', 'source.jsonl']);
  });
  for (const mode of ['write', 'close']) await check('offset receipt ' + mode + ' failure releases only newly created outputs', async () => {
    const path = output('offset-receipt-' + mode), input = join(path, 'source.jsonl'), table = join(path, 'offsets'), receipt = table + '.json';
    const watched = watch(), inputBytes = Buffer.from('{"id":"0"}\n'); fs.writeFileSync(input, inputBytes);
    const reason = new Error('receipt write'), secondary = new Error('receipt close');
    await withFs({ ...watched.methods,
      writeSync(fd, ...args) {
        if (mode === 'write' && watched.live.get(fd)?.path === receipt) throw reason;
        return native.writeSync(fd, ...args);
      },
      closeSync(fd) {
        const record = watched.live.get(fd); watched.methods.closeSync(fd); if (record?.path === receipt) throw secondary;
      },
    }, () => assert.rejects(buildSourceOffsets(input, table), error => error === (mode === 'write' ? reason : secondary)));
    allClosed(watched); assert.deepEqual(fs.readdirSync(path), ['source.jsonl']); assert.deepEqual(fs.readFileSync(input), inputBytes);
    // Both paths are absent after owned failure cleanup, so an unpatched retry can create them.
    const report = await buildSourceOffsets(input, table);
    assert.equal(report.documents, 1); assert.equal(report.bytes, inputBytes.length);
    assert.deepEqual(JSON.parse(fs.readFileSync(receipt)), report);
    const source = sourceFile(input, table);
    try { assert.deepEqual(await source.fetch(['0']), [{ id: '0' }]); } finally { source.close(); }
  });
  await check('lexicon close error never retries an fd and removes scratch', async () => {
    const path = output('lexicon'), writer = new LexiconWriter(path), work = writer.work;
    writer.add('alpha', { df: 1, firstBlock: 0, blocks: 1, maxScore: 1, maxTitle: 1, maxBody: 0, minLength: 1 });
    const summary = writer.summaries, lexicon = writer.lexicon, terms = writer.terms, calls = [];
    const sentinel = join(path, 'unrelated'); fs.writeFileSync(sentinel, 'held');
    const reason = new Error('summary close'), secondary = new Error('lexicon close');
    let held, injected = false;
    try {
      await withFs({ closeSync(fd) {
        calls.push(fd); native.closeSync(fd);
        if (fd === summary && !injected) { injected = true; held = native.openSync(sentinel, 'r'); throw reason; }
        if (fd === lexicon) throw secondary;
      } }, () => {
        assert.throws(() => writer.finish(), error => error === reason); writer.close();
      });
      assert.equal(calls.filter(fd => fd === summary).length, 1);
      assert.equal(calls.filter(fd => fd === lexicon).length, 1);
      assert.equal(calls.filter(fd => fd === terms).length, 1);
      assert.equal(fs.existsSync(work), false); assert.equal(native.fstatSync(held).size, 4);
    } finally { if (held !== undefined) native.closeSync(held); }
  });
  await check('paged writer initialization preserves primary open failure', async () => {
    const path = output('writer-init'), watched = watch(), reason = new Error('blocks open'), secondary = new Error('postings close');
    await withFs({ ...watched.methods,
      openSync(file, flags, ...args) { if (basename(String(file)) === 'blocks.bin') throw reason; return watched.methods.openSync(file, flags, ...args); },
      closeSync(fd) { watched.methods.closeSync(fd); throw secondary; },
    }, () => assert.throws(() => new PagedIndexWriter(path,
      { positions: true, analyzer: defaultAnalyzer, documents: 1, totalTokens: 1 }, () => 1), error => error === reason));
    allClosed(watched); noScratch(path);
  });
  await check('document close failure cleans completed spill generation', async () => {
    const path = output('spill-doc-close'), watched = watch(), reason = new Error('document close after spill');
    await withFs({ ...watched.methods, closeSync(fd) {
      const record = watched.live.get(fd); watched.methods.closeSync(fd);
      if (record?.flags === 'w' && basename(record.path) === 'documents.bin') throw reason;
    } }, () => assert.throws(() => buildPagedSpillIndex(rows,
      { directory: path, chunkRows: 1, pendingByteBudget: 256, fanIn: 2 }), error => error === reason));
    allClosed(watched); noScratch(path); assert.equal(fs.existsSync(join(path, 'manifest.json')), false);
  });
  await check('merge error survives writer cleanup while lengths and scratch close', async () => {
    const path = output('spill-merge-error'), watched = watch(), reason = new Error('posting write'), secondary = new Error('posting close');
    await withFs({ ...watched.methods,
      writeSync(fd, ...args) { if (basename(watched.live.get(fd)?.path ?? '') === 'postings.bin') throw reason; return native.writeSync(fd, ...args); },
      closeSync(fd) {
        const record = watched.live.get(fd); watched.methods.closeSync(fd);
        if (basename(record?.path ?? '') === 'postings.bin') throw secondary;
      },
    }, () => assert.throws(() => buildPagedSpillIndex(rows,
      { directory: path, chunkRows: 1, pendingByteBudget: 256, fanIn: 2 }), error => error === reason));
    assert(watched.records.some(record => basename(record.path) === 'documents.bin' && record.flags === 'r'));
    allClosed(watched); noScratch(path); assert.equal(fs.existsSync(join(path, 'manifest.json')), false);
  });
  await check('generation error survives scratch cleanup failure', async () => {
    const path = output('spill-generation-error'), watched = watch(), reason = new Error('input integrity'), secondary = new Error('scratch removal');
    function* input() { yield rows[0]; throw reason; }
    await withFs({ ...watched.methods, rmSync(file, options) { native.rmSync(file, options); throw secondary; } },
      () => assert.throws(() => buildPagedSpillIndex(input(), { directory: path, pendingByteBudget: 1 }), error => error === reason));
    allClosed(watched); noScratch(path);
  });
  await check('merge attempts every input close and preserves emit failure', async () => {
    const path = output('run-close'), generated = spillPostingRuns(rows, { directory: path, pendingByteBudget: 1, fanIn: 32 });
    const watched = watch(), reason = new Error('emit failure'), secondary = new Error('run close');
    assert(generated.runs.length > 1);
    try {
      await withFs({ ...watched.methods, closeSync(fd) { watched.methods.closeSync(fd); throw secondary; } },
        () => assert.throws(() => mergeRuns(generated.runs, true, 1, () => { throw reason; }, generated.stats), error => error === reason));
      allClosed(watched);
    } finally { generated.cleanup(); }
    noScratch(path);
  });
  await check('run write error survives delayed close and cleans scratch', async () => {
    const path = output('run-write'), watched = watch(), reason = new Error('run write'), secondary = new Error('run close');
    await withFs({ ...watched.methods,
      writeSync(fd, ...args) { if (basename(watched.live.get(fd)?.path ?? '').startsWith('initial-')) throw reason; return native.writeSync(fd, ...args); },
      closeSync(fd) { watched.methods.closeSync(fd); throw secondary; },
    }, () => assert.throws(() => spillPostingRuns(rows, { directory: path, pendingByteBudget: 1 }), error => error === reason));
    allClosed(watched); noScratch(path);
  });
  const legacy = output('converter-input'), index = buildIndex(rows);
  fs.writeFileSync(join(legacy, 'metadata.bin'), index.metadataBytes); fs.writeFileSync(join(legacy, 'postings.bin'), Buffer.concat(index.pages));
  for (const kind of ['missing', 'invalid']) await check('converter ' + kind + ' report opens no postings', async () => {
    if (kind === 'invalid') fs.writeFileSync(join(legacy, 'build.json'), '{');
    const watched = watch(), target = join(directory, 'converter-' + kind);
    const expected = kind === 'missing'
      ? { code: 'ENOENT', path: join(legacy, 'build.json') } : SyntaxError;
    await withFs(watched.methods, () => assert.throws(() => convertLegacy(legacy, target), expected));
    assert(!watched.records.some(record => basename(record.path) === 'postings.bin'));
    assert.equal(watched.live.size, 0);
  });
  console.log(JSON.stringify({ checks: checks.length, cases: checks, status: 'passed' }));
} finally { fs.rmSync(directory, { recursive: true, force: true }); }
