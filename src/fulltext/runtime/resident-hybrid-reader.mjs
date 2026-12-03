import { HybridTextReader } from './hybrid-reader.mjs';
import { ResidentHybridBytes } from './resident-score-dictionary.mjs';

/** Explicit resident-table option; traversal, scoring, source and cursor owners
 * are inherited without a second query engine. No-fit queries remain paged. */
export class ResidentHybridTextReader extends HybridTextReader {
  createBytes(store, manifest, cache) { return new ResidentHybridBytes(store, manifest, cache); }
}
