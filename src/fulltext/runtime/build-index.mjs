import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { defaultAnalyzer } from './analyzer.mjs';
import { buildPagedSpillIndexAsync } from './paged-spill.mjs';
import { pagedFiles } from './paged-build.mjs';
import { POSTING_ROWS } from './hybrid-codec.mjs';
import { fileByteStore, writeAll } from './paged-storage.mjs';
import { closeOwned, cleanupAll } from './owned-resources.mjs';
import { repackHybrid } from './repack-hybrid.mjs';
import { scoreDictionaryWorkspace } from './score-dictionary-build.mjs';
import { BASE_GROUP_FILES, GROUP_INDEX_FILES, DOCUMENT_LENGTH_FILE, prepareDocumentRepack, repackDocumentGroups } from './repack-document-groups.mjs';

const CHUNK_BYTES = 65536;
const jsonBytes = value => Buffer.from(JSON.stringify(value) + '\n');
const pin = bytes => ({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });

/** Conversion consumes borrowed output synchronously. Only closed final streams
 * reach the asynchronous sink. */
class ScratchSink {
  constructor(directory, names) {
    this.files = new Map(); mkdirSync(directory, { recursive: true });
    try {
      for (const name of names) {
        const file = { fd: openSync(join(directory, name), 'wx'), bytes: undefined, at: 0 };
        this.files.set(name, file); file.bytes = Buffer.allocUnsafeSlow(CHUNK_BYTES);
      }
    } catch (error) { try { this.close(); } catch {} throw error; }
  }
  write(name, bytes) {
    const file = this.files.get(name); let at = 0;
    while (at < bytes.length) {
      if (!file.at && bytes.length - at >= CHUNK_BYTES) { writeAll(file.fd, bytes.subarray(at)); return; }
      const count = Math.min(bytes.length - at, CHUNK_BYTES - file.at);
      bytes.copy(file.bytes, file.at, at, at + count); file.at += count; at += count;
      if (file.at === CHUNK_BYTES) this.flush(file);
    }
  }
  flush(file) { if (file.at) { writeAll(file.fd, file.bytes.subarray(0, file.at)); file.at = 0; } }
  finish() { for (const file of this.files.values()) this.flush(file); this.close(); }
  close() {
    try { cleanupAll([...this.files.values()].map(file => () => closeOwned(file, 'fd'))); }
    finally { for (const file of this.files.values()) file.bytes = undefined; }
  }
}

async function upload(directory, names, pins, generation, sink, check) {
  const buffer = Buffer.allocUnsafeSlow(CHUNK_BYTES);
  for (const name of names) {
    check(); const file = await open(join(directory, name), 'r'); let failed = false;
    try {
      const size = pins[name].bytes;
      if (size === 0) { await sink.write(generation, name, 0, buffer.subarray(0, 0)); check(); }
      for (let offset = 0; offset < size;) {
        check(); const length = Math.min(buffer.length, size - offset);
        const { bytesRead } = await file.read(buffer, 0, length, offset);
        if (!bytesRead) throw new Error('FULLTEXT_BUILD_SHORT_READ');
        await sink.write(generation, name, offset, buffer.subarray(0, bytesRead));
        check(); offset += bytesRead;
      }
    } catch (error) { failed = true; throw error; }
    finally { try { await file.close(); } catch (error) { if (!failed) throw error; } }
  }
}

export async function buildFullTextIndexRuntime(input, options, output) {
  const { generation, scratchDirectory, getId, getFields, analyzer = defaultAnalyzer,
    runBytes = 8 * 1024 * 1024, mergeFanIn = 32, scoreDictionaryBytes = 64 * 1024 * 1024,
    persistDocumentLengths = false, signal } = options;
  const check = () => signal?.throwIfAborted();
  check();
  if (typeof persistDocumentLengths !== 'boolean')
    throw new TypeError('persistDocumentLengths must be a boolean');
  if (!Number.isSafeInteger(scoreDictionaryBytes) || scoreDictionaryBytes < 0)
    throw new RangeError('scoreDictionaryBytes must be a nonnegative safe integer');
  await mkdir(scratchDirectory, { recursive: true }); check();
  const owned = await mkdtemp(join(scratchDirectory, 'fulltext-build-'));
  let pagedStore, hybridStore, scratchSink, failed = false, result;
  try {
    check();
    const pagedDirectory = join(owned, 'paged'), hybridDirectory = join(owned, 'hybrid');
    const finalDirectory = join(owned, 'final');
    async function* rows() {
      for await (const object of input) {
        check(); const values = getFields(object);
        yield { id: getId(object), title: values[0], body: values[1] };
      }
    }
    const built = await buildPagedSpillIndexAsync(rows(), { directory: pagedDirectory, positions: true,
      analyzer, chunkRows: POSTING_ROWS, pendingByteBudget: runBytes, fanIn: mergeFanIn }, check);
    const source = built.manifest, sourceManifestBytes = jsonBytes(source), sourcePin = pin(sourceManifestBytes);
    const dictionaryWorkspace = scoreDictionaryWorkspace(source.blocks);
    const limits = { maximumInputRawBytes: built.maximumInputRawBytes,
      maximumInputGroupBytes: built.maximumInputGroupBytes,
      scoreDictionary: { maximumRows: source.blocks, maximumHashSlots: Math.max(1, dictionaryWorkspace.slots),
        maximumWorkspaceBytes: scoreDictionaryBytes, maximumProbe: Math.max(1, dictionaryWorkspace.slots),
        maximumProbes: Number.MAX_SAFE_INTEGER, maximumSortComparisons: Number.MAX_SAFE_INTEGER,
        allowLiteralFallback: true } };
    pagedStore = fileByteStore(pagedDirectory, pagedFiles);
    scratchSink = new ScratchSink(hybridDirectory, BASE_GROUP_FILES);
    const hybrid = await repackHybrid({ manifest: source, sourceManifestSha256: sourcePin.sha256,
      store: pagedStore, sink: scratchSink, limits, check });
    scratchSink.finish(); scratchSink = undefined; pagedStore.close(); pagedStore = undefined;
    await rm(pagedDirectory, { recursive: true }); check();

    const baseManifestBytes = jsonBytes(hybrid.manifest), baseProofBytes = jsonBytes(hybrid.report);
    hybridStore = fileByteStore(hybridDirectory, BASE_GROUP_FILES);
    let maximumInputFileBytes = 64, maximumOutputFileBytes = 1024;
    for (const size of Object.values(source.files)) maximumOutputFileBytes += size;
    for (const size of Object.values(hybridStore.sizes)) {
      maximumInputFileBytes = Math.max(maximumInputFileBytes, size); maximumOutputFileBytes += size;
    }
    const documentLimits = { maximumDocuments: Math.max(64, source.documents),
      maximumInputFileBytes, maximumOutputFileBytes };
    const plan = await prepareDocumentRepack({ sourceManifestBytes, baseManifestBytes, baseProofBytes,
      inputPins: { sourceManifest: sourcePin, baseManifest: pin(baseManifestBytes), baseProof: pin(baseProofBytes) },
      store: hybridStore, limits: documentLimits, check });
    const names = plan.mode === 'groups'
      ? (persistDocumentLengths ? [...GROUP_INDEX_FILES, DOCUMENT_LENGTH_FILE] : GROUP_INDEX_FILES) : BASE_GROUP_FILES;
    scratchSink = new ScratchSink(finalDirectory, names);
    const converted = await repackDocumentGroups({ plan, store: hybridStore, sink: scratchSink,
      limits: documentLimits, persistDocumentLengths, check });
    scratchSink.finish(); scratchSink = undefined; hybridStore.close(); hybridStore = undefined;
    await rm(hybridDirectory, { recursive: true }); check();
    await upload(finalDirectory, names, converted.report.files, generation, output, check);
    result = { generation, source, layout: converted.manifest };
  } catch (error) { failed = true; throw error; }
  finally {
    let cleanupError;
    try { cleanupAll([() => scratchSink?.close(), () => pagedStore?.close(), () => hybridStore?.close()]); }
    catch (error) { cleanupError = error; }
    try { await rm(owned, { recursive: true, force: true }); }
    catch (error) { cleanupError ??= error; }
    if (!failed && cleanupError) throw cleanupError;
  }
  check(); return result;
}
