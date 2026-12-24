import { DocumentWriter, PagedIndexWriter, lengthFile, assertUnpublishedOutput } from './paged-build.mjs';
import { spillPostingRuns, spillPostingRunsAsync, mergeRuns, mergeRunsAsync, validateSpillOptions } from './spill.mjs';
import { encodePostingEntries } from './index.mjs';
import { HYBRID_GROUP_ROWS } from './hybrid-descriptors.mjs';
import { POSTING_ROWS } from './hybrid-codec.mjs';
import { defaultAnalyzer } from './analyzer.mjs';
import { cleanupAll, finishCleanup } from './owned-resources.mjs';

/** One document, a byte-budgeted pending run, bounded merge fan-in and paged metadata. */
export function buildPagedSpillIndex(rows, options = {}) {
  const { directory, positions = true, analyzer = defaultAnalyzer, chunkRows = 256,
    pendingByteBudget = 8 * 1024 * 1024, provenance = {}, onProgress = () => {}, compressPostings = true } = options;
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
    documents.finish();
    lengths = lengthFile(directory);
    writer = new PagedIndexWriter(directory, { positions, analyzer, documents: generated.documents,
      totalTokens: generated.totalTokens, provenance, compressPostings }, ordinal => lengths.read(ordinal), onProgress);
    mergeRuns(generated.runs, positions, chunkRows, (term, entries) => writer.add(term, entries), generated.stats);
    generated.stats.mergePasses++;
    return { manifest: writer.finish(closeInputs), stats: generated.stats };
  } catch (error) { failed = true; throw error; }
  finally {
    finishCleanup([() => documents.close(), () => writer?.close(), closeInputs], failed);
  }
}

/** The asynchronous source path shares the exact writer and sorted-run format. */
export async function buildPagedSpillIndexAsync(rows, options = {}, check = () => {}) {
  const { directory, positions = true, analyzer = defaultAnalyzer, chunkRows = POSTING_ROWS,
    pendingByteBudget = 8 * 1024 * 1024, provenance = {}, onProgress = () => {}, compressPostings = true } = options;
  validateSpillOptions(options); check();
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
    generated = await spillPostingRunsAsync(rows, { ...options, pendingByteBudget, chunkRows },
      (id, length) => documents.add(id, length), check);
    cleanupRuns = generated.cleanup; documents.finish(); check();
    lengths = lengthFile(directory);
    writer = new PagedIndexWriter(directory, { positions, analyzer, documents: generated.documents,
      totalTokens: generated.totalTokens, provenance, compressPostings }, ordinal => lengths.read(ordinal), onProgress);
    let blockCount = 0, groupBytes = 0, maximumInputGroupBytes = 0, maximumInputRawBytes = 0;
    await mergeRunsAsync(generated.runs, positions, chunkRows, (term, entries) => {
      const encoded = encodePostingEntries(entries, 0, entries.length, positions, compressPostings);
      maximumInputRawBytes = Math.max(maximumInputRawBytes, encoded.rawBytes);
      groupBytes += encoded.page.length;
      maximumInputGroupBytes = Math.max(maximumInputGroupBytes, groupBytes);
      writer.add(term, entries, encoded);
      if (++blockCount % HYBRID_GROUP_ROWS === 0) groupBytes = 0;
    }, generated.stats, check);
    generated.stats.mergePasses++; check();
    const manifest = writer.finish(closeInputs);
    check();
    return { manifest, stats: generated.stats,
      maximumInputRawBytes: Math.max(1, maximumInputRawBytes),
      maximumInputGroupBytes: Math.max(1, maximumInputGroupBytes) };
  } catch (error) { failed = true; throw error; }
  finally { finishCleanup([() => documents.close(), () => writer?.close(), closeInputs], failed); }
}
