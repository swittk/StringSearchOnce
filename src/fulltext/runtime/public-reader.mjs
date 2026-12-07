// Narrow declaration boundary for the shared JavaScript query implementation.
export { DocumentGroupTextReader, prepareDocumentGroupLengths } from './document-groups-reader.mjs';
export { PageCache } from './paged-storage.mjs';
export { analyzerProfile } from './analyzer.mjs';
export { RemappedDocumentTextReader } from './remapped-document-storage.mjs';
export { createPackedDocumentLengthOwner, openPackedDocumentLengthOwner } from './packed-document-lengths-storage.mjs';
