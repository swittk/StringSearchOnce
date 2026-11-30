import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, linkSync, symlinkSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { buildIndex } from './index.mjs';
import { writePagedIndex, convertLegacy, pagedFiles } from './convert-paged.mjs';
import { buildPagedSpillIndex } from './paged-spill.mjs';
import { PagedTextReader } from './paged.mjs';
import { fileByteStore, PageCache, IDENTITY_ENCODING } from './paged-storage.mjs';
import { buildSourceOffsets, sourceFile } from './paged-source.mjs';

const directory = mkdtempSync(join(tmpdir(), 'paged-review-test-'));
let checks = 0;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const lexical = (a, b) => a < b ? -1 : a > b ? 1 : 0;
try {
  const ids = ['ordinary-ชื่อ', '\ud800', '\ufffd', '\udc00', 'quote"\\\n', '"literal"'];
  const rows = ids.map(id => ({ id, title: 'alpha beta', body: 'alpha' }));
  const index = buildIndex(rows, { positions: true, chunkRows: 2 });
  const converted = join(directory, 'converted'), spilled = join(directory, 'spilled');
  const convertedManifest = writePagedIndex(index, number => index.pages[number], converted);
  const spilledManifest = buildPagedSpillIndex(rows, { directory: spilled, positions: true,
    chunkRows: 2, pendingByteBudget: 256, fanIn: 2, compressRuns: false }).manifest;
  for (const name of pagedFiles) assert.deepEqual(readFileSync(join(converted, name)), readFileSync(join(spilled, name)));
  checks++;
  for (const [output, manifest] of [[converted, convertedManifest], [spilled, spilledManifest]]) {
    assert.equal(manifest.identityEncoding, IDENTITY_ENCODING);
    assert.equal(manifest.files['identities.bin'], ids.reduce((sum, id) => sum + Buffer.byteLength(JSON.stringify(id)), 0));
    const reads = [], store = fileByteStore(output, pagedFiles);
    const reader = new PagedTextReader(manifest, { sizes: store.sizes, async read(file, offset, length) {
      reads.push(file); return store.read(file, offset, length);
    } }, { cache: new PageCache(32768) });
    try {
      const actual = [];
      for (let i = 0; i < ids.length; i++) actual.push(await reader.metadata.id(await reader.metadata.document(i)));
      assert.deepEqual(actual, ids); checks++;
      for (const sourcePolicy of ['snapshot', 'current']) for (const algorithm of ['exhaustive', 'wand', 'blockmax']) {
        let calls = 0;
        const fetchSources = async requested => {
          calls++;
          for (const id of requested) assert(ids.includes(id));
          return rows.filter(row => requested.includes(row.id)).reverse();
        };
        const options = { text: 'alpha', mode: 'or', weights: [1, 1], limit: ids.length, sourcePolicy, algorithm,
          ...(sourcePolicy === 'current' ? { fetchSources } : {}) };
        const found = await reader.search(options);
        assert.equal(found.complete, true); assert.deepEqual(found.results.map(row => row.id), [...ids].sort(lexical));
        assert.equal(new Set(found.results.map(row => row.id)).size, ids.length);
        assert.equal(calls > 0, sourcePolicy === 'current'); checks++;
        calls = 0; reader.clear(); reads.length = 0;
        const empty = await reader.search({ ...options, limit: 0 });
        assert.deepEqual(empty.results, []); assert.equal(empty.complete, true);
        assert.equal(empty.stats.steps, 0); assert.equal(empty.stats.decodes, 0); assert.equal(calls, 0);
        assert(!reads.includes('blocks.bin')); assert(!reads.includes('postings.bin'));
        assert.deepEqual(empty.expansion, found.expansion); checks++;
      }
    } finally { reader.clear(); store.close(); }
  }

  const sourceRows = [{ id: '0', title: 'เริ่มต้น', body: 'x'.repeat(65540) }, { id: '1', title: 'é日本', body: 'final' }];
  for (const [label, ending, final] of [['lf', '\n', true], ['crlf', '\r\n', true], ['lf-final', '\n', false], ['crlf-final', '\r\n', false]]) {
    const input = join(directory, label + '.jsonl'), offsets = input + '.offsets';
    const pieces = sourceRows.map((row, i) => Buffer.from(JSON.stringify(row) + (i + 1 < sourceRows.length || final ? ending : '')));
    const bytes = Buffer.concat(pieces); writeFileSync(input, bytes);
    const report = await buildSourceOffsets(input, offsets), table = readFileSync(offsets);
    assert.deepEqual(report, { documents: sourceRows.length, bytes: bytes.length, sha256: hash(bytes) });
    let at = 0;
    for (let i = 0; i < pieces.length; i++) {
      assert.equal(table.readDoubleLE(i * 16), at); assert.equal(table.readUInt32LE(i * 16 + 8), pieces[i].length); at += pieces[i].length;
    }
    const source = sourceFile(input, offsets);
    try {
      assert.deepEqual(await source.fetch(['1', '0']), [...sourceRows].reverse());
      assert.deepEqual(source.stats, { reads: 2, bytes: bytes.length }); checks++;
    } finally { source.close(); source.close(); }
  }
  const single = join(directory, 'single.jsonl'); writeFileSync(single, '{"id":"0"}');
  const singleReport = await buildSourceOffsets(single, single + '.offsets');
  assert.equal(singleReport.bytes, 10); assert.equal(singleReport.documents, 1);
  const singleSource = sourceFile(single, single + '.offsets');
  try { assert.deepEqual(await singleSource.fetch(['0']), [{ id: '0' }]); checks++; }
  finally { singleSource.close(); }
  const empty = join(directory, 'empty.jsonl'); writeFileSync(empty, '');
  assert.deepEqual(await buildSourceOffsets(empty, empty + '.offsets'), { documents: 0, bytes: 0, sha256: hash(Buffer.alloc(0)) });
  assert.equal(readFileSync(empty + '.offsets').length, 0); checks++;

  const aliasBytes = Buffer.from('{"id":"0","title":"é日本"}\r\n');
  for (const target of ['table', 'receipt']) for (const kind of ['same', 'symlink', 'hardlink']) {
    const path = join(directory, 'offset-alias-' + target + '-' + kind); mkdirSync(path);
    const output = join(path, 'offsets'), blocked = target === 'table' ? output : output + '.json';
    const input = kind === 'same' ? blocked : join(path, 'input.jsonl');
    writeFileSync(input, aliasBytes);
    if (kind === 'symlink') symlinkSync(input, blocked, 'file');
    if (kind === 'hardlink') linkSync(input, blocked);
    const names = readdirSync(path).sort(), before = statSync(input);
    await assert.rejects(buildSourceOffsets(input, output), { code: 'EEXIST' });
    assert.deepEqual(readFileSync(input), aliasBytes); assert.deepEqual(readFileSync(blocked), aliasBytes);
    assert.deepEqual(readdirSync(path).sort(), names);
    const after = statSync(input); assert.equal(after.dev, before.dev); assert.equal(after.ino, before.ino);
    if (kind === 'symlink') assert.equal(readlinkSync(blocked), input);
    if (kind === 'hardlink') assert.equal(statSync(blocked).ino, after.ino);
    checks++;
  }
  for (const target of ['table', 'receipt']) {
    const path = join(directory, 'offset-existing-' + target); mkdirSync(path);
    const input = join(path, 'input.jsonl'), output = join(path, 'offsets'), blocked = target === 'table' ? output : output + '.json';
    const sentinel = Buffer.from('existing unrelated output'); writeFileSync(input, aliasBytes); writeFileSync(blocked, sentinel);
    const names = readdirSync(path).sort();
    await assert.rejects(buildSourceOffsets(input, output), { code: 'EEXIST' });
    assert.deepEqual(readFileSync(input), aliasBytes); assert.deepEqual(readFileSync(blocked), sentinel);
    assert.deepEqual(readdirSync(path).sort(), names); checks++;
  }
  const retainedTable = readFileSync(single + '.offsets'), retainedReceipt = readFileSync(single + '.offsets.json');
  await assert.rejects(buildSourceOffsets(single, single + '.offsets'), { code: 'EEXIST' });
  assert.deepEqual(readFileSync(single + '.offsets'), retainedTable);
  assert.deepEqual(readFileSync(single + '.offsets.json'), retainedReceipt); checks++;

  const legacy = join(directory, 'legacy'); mkdirSync(legacy);
  writeFileSync(join(legacy, 'metadata.bin'), index.metadataBytes);
  writeFileSync(join(legacy, 'postings.bin'), Buffer.concat(index.pages));
  writeFileSync(join(legacy, 'build.json'), JSON.stringify({ corpus: { fixture: true } }));
  const before = hash(readFileSync(join(legacy, 'postings.bin')));
  assert.throws(() => convertLegacy(legacy, legacy), /Output directory must be empty/);
  assert.equal(hash(readFileSync(join(legacy, 'postings.bin'))), before); checks++;
  const alias = join(directory, 'legacy-alias'); symlinkSync(legacy, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => convertLegacy(legacy, alias), /Output directory must be empty/);
  assert.equal(hash(readFileSync(join(legacy, 'postings.bin'))), before); checks++;
  const hardlink = join(directory, 'legacy-hardlink'); mkdirSync(hardlink);
  linkSync(join(legacy, 'postings.bin'), join(hardlink, 'postings.bin'));
  assert.throws(() => convertLegacy(legacy, hardlink), /Output directory must be empty/);
  assert.equal(hash(readFileSync(join(legacy, 'postings.bin'))), before); checks++;
  console.log(JSON.stringify({ checks, status: 'passed' }));
} finally { rmSync(directory, { recursive: true, force: true }); }
