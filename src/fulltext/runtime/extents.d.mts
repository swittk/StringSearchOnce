import type { FullTextIndexExtent } from '../../fulltextIndex';

export const EXTENT_GROUP: 2048;
export function alignOrdinal(ordinal: number): number;
export function extentsEnd(extents: readonly FullTextIndexExtent[]): number;
export class OrdinalSet {
  readonly size: number;
  addAll(ordinals: Uint32Array): this;
  fork(): OrdinalSet;
}
