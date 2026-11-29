import { openSync, closeSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { restoreIndex, decodePage, scoreTerm } from './index.mjs';
import { readAt } from './paged-storage.mjs';
import { DocumentWriter, PagedIndexWriter } from './paged-build.mjs';
export { pagedFiles } from './paged-build.mjs';

/** Offline conversion oracle. Its legacy input metadata is deliberately not memory bounded. */
export function writePagedIndex(index, readPage, directory, provenance = {}, onProgress = () => {}) {
  const documents = new DocumentWriter(directory);
  try { for (let doc = 0; doc < index.ids.length; doc++) documents.add(index.ids[doc], index.lengths[doc]); }
  finally { documents.close(); }
  const writer = new PagedIndexWriter(directory, { positions: index.positions, analyzer: index.analyzer,
    documents: index.ids.length, totalTokens: index.totalTokens, provenance }, doc => index.lengths[doc], onProgress);
  try {
    for (const [term, descriptor] of index.lexicon) for (const number of descriptor.chunks) {
      const page = readPage(number), decoded = decodePage(page, index.positions), entries = [];
      for (const entry of decoded.entries) entries.push({ doc: entry.doc, fields: index.positions ? entry.positions : entry.counts });
      writer.add(term, entries, { page, rawBytes: decoded.rawBytes });
    }
    return writer.finish();
  } finally { writer.close(); }
}
export function convertLegacy(directory, output) {
  const start = performance.now(), baseline = process.memoryUsage();
  const index = restoreIndex(readFileSync(join(directory, 'metadata.bin')));
  const fd = openSync(join(directory, 'postings.bin'), 'r'), offsets = new Float64Array(index.pageSizes.length);
  let at = 0; for (let i = 0; i < offsets.length; i++) { offsets[i] = at; at += index.pageSizes[i]; }
  const build = JSON.parse(readFileSync(join(directory, 'build.json')));
  let manifest;
  try { manifest = writePagedIndex(index, number => readAt(fd, offsets[number], index.pageSizes[number]), output,
    { corpus: build.corpus, legacyMetadataSha256: createHash('sha256').update(readFileSync(join(directory, 'metadata.bin'))).digest('hex') },
    value => console.log(JSON.stringify({ stage: 'convert', ...value }))); }
  finally { closeSync(fd); }
  const report = { stage: 'converted', elapsedMs: performance.now() - start, baseline, memory: process.memoryUsage(),
    peakRssKiB: process.resourceUsage().maxRSS, node: process.version, manifest,
    limitations: ['This offline converter materializes the legacy index metadata; it is not the bounded builder or reader.'] };
  writeFileSync(join(output, 'conversion.json'), JSON.stringify(report) + '\n'); console.log(JSON.stringify(report));
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) convertLegacy(...process.argv.slice(2));
