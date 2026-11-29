import { DocumentWriter, PagedIndexWriter, lengthFile } from './paged-build.mjs';
import { spillPostingRuns, mergeRuns, validateSpillOptions } from './spill.mjs';
import { defaultAnalyzer } from './analyzer.mjs';

/** One document, a byte-budgeted pending run, bounded merge fan-in and paged metadata. */
export function buildPagedSpillIndex(rows, options = {}) {
  const { directory, positions = true, analyzer = defaultAnalyzer, chunkRows = 256,
    pendingByteBudget = 8 * 1024 * 1024, provenance = {}, onProgress = () => {} } = options;
  validateSpillOptions(options);
  const documents = new DocumentWriter(directory);
  let generated;
  try { generated = spillPostingRuns(rows, { ...options, pendingByteBudget }, (id, length) => documents.add(id, length)); }
  finally { documents.close(); }
  let lengths, writer;
  try {
    lengths = lengthFile(directory);
    writer = new PagedIndexWriter(directory, { positions, analyzer, documents: generated.documents,
      totalTokens: generated.totalTokens, provenance }, ordinal => lengths.read(ordinal), onProgress);
    mergeRuns(generated.runs, positions, chunkRows, (term, entries) => writer.add(term, entries), generated.stats);
    generated.stats.mergePasses++;
    return { manifest: writer.finish(), stats: generated.stats };
  } finally {
    try { writer?.close(); lengths?.close(); } finally { generated.cleanup(); }
  }
}
