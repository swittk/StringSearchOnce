// Narrow declaration boundary for the shared JavaScript query implementation.
export { prepareDenseDocumentLengths } from './dense-document-lengths.mjs';
export { PageCache } from './query-pages.mjs';
export { analyzerProfile } from './analyzer.mjs';
export { RemappedDocumentTextReader } from './remapped-document-storage.mjs';
export { createPackedDocumentLengthOwner, openPackedDocumentLengthOwner } from './packed-document-lengths-storage.mjs';
export { newStats as createReadStats } from './paged-compact.mjs';
