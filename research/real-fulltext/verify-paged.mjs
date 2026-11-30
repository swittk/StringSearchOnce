import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildIndex, memoryStore } from './index.mjs';
import { PackedTextReader } from './packed.mjs';
import { PagedTextReader } from './paged.mjs';
import { writePagedIndex, pagedFiles } from './convert-paged.mjs';
import { buildPagedSpillIndex } from './paged-spill.mjs';
import { fileByteStore, PageCache } from './paged-storage.mjs';

const directory = mkdtempSync(join(tmpdir(), 'paged-fts-test-')), rows = [];
let comparisons = 0, lifecycleChecks = 0;
const reuseRawBuffer = process.env.TEXT_RAW_SCRATCH !== '0';
for (let i = 0; i < 800; i++) rows.push({ id: i % 2 ? 'id-' + (1000 - i) : 'ชื่อ-' + i,
  title: ['alpha beta', 'beta gamma', 'ตรวจ OCT', '日本 語', '한국어', 'مرحبا العالم'][i % 6] + ' unique' + i,
  body: i % 7 ? 'alpha beta gamma alpha delta' : 'rare omega ' + 'delta '.repeat(i % 31) });
rows.push({ id: 'long', title: 'x'.repeat(10000), body: 'alpha beta beta alpha' });
try {
  for (const positions of [false, true]) {
    const index = buildIndex(rows, { positions, chunkRows: 8 });
    const output = join(directory, String(positions)), manifest = writePagedIndex(index, n => index.pages[n], output);
    const spilled = join(directory, 'spill-' + positions);
    const built = buildPagedSpillIndex(rows, { directory: spilled, positions, chunkRows: 8, pendingRowBudget: 47,
      pendingPositionBudget: 100, pendingByteBudget: 4096, fanIn: 3, compressRuns: false });
    assert(built.stats.mergePasses > 1);
    for (const file of pagedFiles) assert.deepEqual(readFileSync(join(spilled, file)), readFileSync(join(output, file)), 'Spill/legacy byte parity: ' + file);
    const store = fileByteStore(output, pagedFiles), cache = new PageCache(32768);
    const reader = new PagedTextReader(manifest, store, { cache, reuseRawBuffer }), reference = new PackedTextReader(index, memoryStore(index.pages));
    const sources = new Map();
    for (let i = 0; i < rows.length; i++) if (i % 17) sources.set(rows[i].id, i % 23 ? rows[i] : { ...rows[i], title: 'removed', body: 'edited' });
    const fetchSources = async ids => { const result = []; for (let i = ids.length - 1; i >= 0; i--) { const row = sources.get(ids[i]); if (row) result.push(row); } return result; };
    for (const text of ['alpha beta', 'beta alpha', 'alpha alpha', 'rare omega', 'unique502', 'OCT', 'missing alpha', 'missing', 'x'.repeat(10000)]) {
      for (const mode of ['or', 'and', 'phrase', 'near']) for (const weights of [[1, 1], [3, 1], [0, 0]]) {
        for (const sourcePolicy of ['current', 'snapshot']) {
          if (sourcePolicy === 'snapshot' && !positions && (mode === 'phrase' || mode === 'near')) continue;
          const options = { text, mode, weights, slop: 2, limit: 7, sourcePolicy, sourceBatch: 3, ...(sourcePolicy === 'current' ? { fetchSources } : {}) };
          const expected = await reference.search(options);
          for (const algorithm of ['exhaustive', 'wand', 'blockmax']) {
            const found = await reader.search({ ...options, algorithm });
            assert.deepEqual(found.results, expected.results, JSON.stringify({ text: text.slice(0, 30), mode, weights, sourcePolicy, algorithm, positions }));
            assert.equal(found.complete, expected.complete); assert(cache.retained <= cache.maxBytes);
            assert.equal(found.stats.rawScratchPeakBytes, reuseRawBuffer ? found.stats.maxRawBytes : 0);
            assert(found.stats.rawScratchAllocations <= found.stats.decodes);
            if (!reuseRawBuffer) assert.equal(found.stats.rawScratchAllocatedBytes, 0);
            comparisons++;
          }
        }
      }
    }
    const concurrent = { text: 'alpha beta', mode: 'and', limit: 7, weights: [1, 1], sourcePolicy: 'snapshot' };
    const concurrentExpected = await reference.search(concurrent);
    for (const found of await Promise.all([reader.search(concurrent), reader.search({ ...concurrent, algorithm: 'exhaustive' })])) {
      assert.deepEqual(found.results, concurrentExpected.results); lifecycleChecks++;
    }
    const duringRead = new AbortController(), duringReason = new Error('cancelled during posting read');
    const abortReader = new PagedTextReader(manifest, { sizes: store.sizes, async read(file, offset, length) {
      const bytes = await store.read(file, offset, length);
      if (file === 'postings.bin') duringRead.abort(duringReason);
      return bytes;
    } }, { cache: new PageCache(32768), reuseRawBuffer });
    await assert.rejects(abortReader.search({ ...concurrent, signal: duringRead.signal }), error => error === duringReason);
    abortReader.clear(); lifecycleChecks++;
    const callbackReason = new Error('source callback failed');
    await assert.rejects(reader.search({ text: 'alpha', fetchSources: async () => { throw callbackReason; } }), error => error === callbackReason);
    lifecycleChecks++;
    const controller = new AbortController(), reason = new Error('cancelled'); controller.abort(reason);
    await assert.rejects(reader.search({ text: 'alpha', signal: controller.signal, fetchSources }), error => error === reason);
    reader.clear(); assert.equal(cache.retained, 0); store.close();
  }
  console.log(JSON.stringify({ comparisons, lifecycleChecks, reuseRawBuffer, status: 'passed' }));
} finally { rmSync(directory, { recursive: true, force: true }); }
