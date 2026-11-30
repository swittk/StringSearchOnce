import { DocumentWriter, PagedIndexWriter, lengthFile, assertUnpublishedOutput } from './paged-build.mjs';
import { spillPostingRuns, mergeRuns, validateSpillOptions } from './spill.mjs';
import { defaultAnalyzer } from './analyzer.mjs';
import { cleanupAll, finishCleanup } from './owned-resources.mjs';

/** One document, a byte-budgeted pending run, bounded merge fan-in and paged metadata. */
export function buildPagedSpillIndex(rows, options = {}) {
  const { directory, positions = true, analyzer = defaultAnalyzer, chunkRows = 256,
    pendingByteBudget = 8 * 1024 * 1024, provenance = {}, onProgress = () => {} } = options;
  validateSpillOptions(options);
  assertUnpublishedOutput(directory);
  const documents = new DocumentWriter(directory);
  let generated, lengths, cleanupRuns, writer, failed = false;
  function closeInputs() {
    cleanupAll([
      () => { const owned = lengths; lengths = undefined; owned?.close(); },
      () => { if (cleanupRuns) { cleanupRuns(); cleanupRuns = undefined; } },
    ]);
  }
  try {
    generated = spillPostingRuns(rows, { ...options, pendingByteBudget }, (id, length) => documents.add(id, length));
    cleanupRuns = generated.cleanup;
    documents.close();
    lengths = lengthFile(directory);
    writer = new PagedIndexWriter(directory, { positions, analyzer, documents: generated.documents,
      totalTokens: generated.totalTokens, provenance }, ordinal => lengths.read(ordinal), onProgress);
    mergeRuns(generated.runs, positions, chunkRows, (term, entries) => writer.add(term, entries), generated.stats);
    generated.stats.mergePasses++;
    return { manifest: writer.finish(closeInputs), stats: generated.stats };
  } catch (error) { failed = true; throw error; }
  finally {
    finishCleanup([() => documents.close(), () => writer?.close(), closeInputs], failed);
  }
}
