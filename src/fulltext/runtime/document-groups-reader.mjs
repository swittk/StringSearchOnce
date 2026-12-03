import { ResidentHybridTextReader } from './resident-hybrid-reader.mjs';
import { ResidentHybridBytes } from './resident-score-dictionary.mjs';
import { HybridBytes, HybridMetadata } from './hybrid-storage.mjs';
import { prepareDenseDocumentLengths } from './dense-document-lengths.mjs';
import { DocumentGroupBytes, DocumentGroupMetadata } from './document-groups-storage.mjs';
import { DOCUMENT_GROUP_FORMAT } from './document-groups-codec.mjs';

export function createDocumentGroupBytes(store, manifest, cache) {
  return manifest.format === DOCUMENT_GROUP_FORMAT ?
    new DocumentGroupBytes(store, manifest, cache) : new ResidentHybridBytes(store, manifest, cache);
}
/** One shared query engine. A legacy conversion fallback remains format 5. */
export class DocumentGroupTextReader extends ResidentHybridTextReader {
  createBytes(store, manifest, cache) { return createDocumentGroupBytes(store, manifest, cache); }
  createMetadata(manifest, bytes) {
    return bytes instanceof DocumentGroupBytes ?
      new DocumentGroupMetadata(manifest, bytes) : new HybridMetadata(manifest, bytes);
  }
}
class PreparationBytes {
  constructor(store, manifest, cache) {
    return manifest.format === DOCUMENT_GROUP_FORMAT ?
      new DocumentGroupBytes(store, manifest, cache) : new HybridBytes(store, manifest, cache);
  }
}
export function prepareDocumentGroupLengths(options) {
  return prepareDenseDocumentLengths({ ...options, Bytes: PreparationBytes });
}
