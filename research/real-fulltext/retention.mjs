import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { restoreIndex, openPageFile } from './index.mjs';
import { PackedTextReader } from './packed.mjs';
const [directory, output] = process.argv.slice(2);
global.gc?.(); const before = process.memoryUsage();
let metadata = readFileSync(join(directory, 'metadata.bin')); const compressedMetadataBytes = metadata.length, index = restoreIndex(metadata);
metadata = null; const store = openPageFile(join(directory, 'postings.bin'), index.pageSizes), reader = new PackedTextReader(index, store);
global.gc?.(); global.gc?.();
const report = { node: process.version, documents: index.ids.length, vocabulary: index.lexicon.size, pages: index.pageSizes.length,
  compressedMetadataBytes, before, afterGc: process.memoryUsage(), peakRssKiB: process.resourceUsage().maxRSS,
  cacheBytes: reader.retained, includesSourceDocuments: false, includesQueryScratch: false, state: 'fresh-process reader, before first query' };
writeFileSync(output, JSON.stringify(report) + '\n'); console.log(JSON.stringify(report)); store.close();
