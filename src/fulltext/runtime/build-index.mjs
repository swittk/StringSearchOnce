import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { defaultAnalyzer } from './analyzer.mjs';
import { buildPagedSpillIndexAsync } from './paged-build.mjs';
import { POSTING_ROWS } from './hybrid-codec.mjs';
import { repackRemappedIndex } from './repack-remapped-index.mjs';
import { scoreDictionaryWorkspace } from './reordering-postings-build.mjs';
import { DEFAULT_REORDERING_BYTES } from './reordering-build-io.mjs';

const CHUNK_BYTES = 65536;
const jsonBytes = value => Buffer.from(JSON.stringify(value) + '\n');
const pin = bytes => ({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });

export async function upload(directory, names, pins, generation, sink, check, streamOf = name => name) {
  const buffer = Buffer.allocUnsafeSlow(CHUNK_BYTES);
  for (const name of names) {
    check(); const file = await open(join(directory, name), 'r'); let failed = false;
    try {
      check();
      const size = pins[name].bytes;
      if (size === 0) { await sink.write(generation, streamOf(name), 0, buffer.subarray(0, 0)); check(); }
      for (let offset = 0; offset < size;) {
        const length = Math.min(buffer.length, size - offset);
        const { bytesRead } = await file.read(buffer, 0, length, offset); check();
        if (!bytesRead) throw new Error('FULLTEXT_BUILD_SHORT_READ');
        await sink.write(generation, streamOf(name), offset, buffer.subarray(0, bytesRead));
        check(); offset += bytesRead;
      }
    } catch (error) { failed = true; throw error; }
    finally { try { await file.close(); } catch (error) { if (!failed) throw error; } }
  }
}

export async function buildFullTextIndexRuntime(input, options, output) {
  const { generation, scratchDirectory, getId, getFields, analyzer = defaultAnalyzer,
    runBytes = 8 * 1024 * 1024, mergeFanIn = 32, scoreDictionaryBytes = 64 * 1024 * 1024,
    persistDocumentLengths = false, compressPositions = false,
    reorderingBytes = DEFAULT_REORDERING_BYTES, signal } = options;
  const check = () => signal?.throwIfAborted();
  check();
  if (typeof persistDocumentLengths !== 'boolean')
    throw new TypeError('persistDocumentLengths must be a boolean');
  if (!Number.isSafeInteger(scoreDictionaryBytes) || scoreDictionaryBytes < 0)
    throw new RangeError('scoreDictionaryBytes must be a nonnegative safe integer');
  if (!Number.isSafeInteger(reorderingBytes) || reorderingBytes <= 0)
    throw new RangeError('reorderingBytes must be a positive safe integer');
  await mkdir(scratchDirectory, { recursive: true }); check();
  const owned = await mkdtemp(join(scratchDirectory, 'fulltext-build-'));
  let failed = false, result;
  try {
    check();
    const pagedDirectory = join(owned, 'paged');
    async function* rows() {
      for await (const object of input) {
        check(); const values = getFields(object);
        yield { id: getId(object), title: values[0], body: values[1] };
      }
    }
    const built = await buildPagedSpillIndexAsync(rows(), { directory: pagedDirectory,
      positions: compressPositions ? true : 'residues',
      analyzer, chunkRows: POSTING_ROWS, pendingByteBudget: runBytes, fanIn: mergeFanIn,
      compressRuns: false, compressPostings: false }, check);
    result = await finishFullTextIndex(built, options, output, owned, check);
  } catch (error) { failed = true; throw error; }
  finally {
    let cleanupError;
    try { await rm(owned, { recursive: true, force: true }); }
    catch (error) { cleanupError ??= error; }
    if (!failed && cleanupError) throw cleanupError;
  }
  check(); return result;
}

/** Final conversion shared by text construction and indexed-evidence merging. */
export async function finishFullTextIndex(built, options, output, owned, check) {
  const { generation, scoreDictionaryBytes = 64 * 1024 * 1024,
    persistDocumentLengths = false, compressPositions = false,
    reorderingBytes = DEFAULT_REORDERING_BYTES, sortIds } = options;
  const pagedDirectory = join(owned, 'paged'), finalDirectory = join(owned, 'final');
  const source = built.manifest, sourceManifestBytes = jsonBytes(source), sourcePin = pin(sourceManifestBytes);
  const dictionaryWorkspace = scoreDictionaryWorkspace(source.blocks);
  const limits = { maximumInputRawBytes: built.maximumInputRawBytes,
    maximumInputGroupBytes: built.maximumInputGroupBytes,
    scoreDictionary: { maximumRows: source.blocks, maximumHashSlots: Math.max(1, dictionaryWorkspace.slots),
      maximumWorkspaceBytes: scoreDictionaryBytes, maximumProbe: Math.max(1, dictionaryWorkspace.slots),
      maximumProbes: Number.MAX_SAFE_INTEGER, maximumSortComparisons: Number.MAX_SAFE_INTEGER,
      allowLiteralFallback: true } };
  const converted = await repackRemappedIndex({ source, sourceManifestSha256: sourcePin.sha256,
    inputDirectory: pagedDirectory, outputDirectory: finalDirectory, workspaceDirectory: owned,
    limits, reorderingBytes, persistDocumentLengths, sortIds, compressPositions, check, packetMode: true });
  await rm(pagedDirectory, { recursive: true }); check();
  await upload(finalDirectory, converted.names, converted.files, generation, output, check);
  return { generation, source, layout: converted.manifest };
}

export { compactFullTextIndexRuntime } from './compact-index.mjs';
export { createBaseRuntime } from './slice-build.mjs';
export { compactInThread, serveCompaction } from './compact-index.mjs';
