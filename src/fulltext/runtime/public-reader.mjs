// Narrow declaration boundary for the shared JavaScript query implementation.
export { prepareDenseDocumentLengths } from './resident-packed-document-lengths.mjs';
export { PageCache } from './query-pages.mjs';
export { analyzerProfile, compileAnalyzer, compileBatchAnalyzer } from './analyzer.mjs';
export { RemappedDocumentTextReader } from './remapped-document-storage.mjs';
export { createPackedDocumentLengthOwner, openPackedDocumentLengthOwner } from './packed-document-lengths-codec.mjs';
export { newStats as createReadStats } from './paged-compact.mjs';
export { deflate, inflate, encodeRoot, decodeRoot } from './raw-deflate.mjs';
export { EXTENT_GROUP, alignOrdinal, extentsEnd, OrdinalSet, baseStreams, sliceBytes } from './extents.mjs';
export { runScope, RunBatch, writeRun, RunParts } from './delta.mjs';
export { IndexReader } from './index-reader.mjs';
export { versionKey, cacheKey, readVersions, changeVersions, versionReferences, versionRows } from './version-catalog.mjs';
