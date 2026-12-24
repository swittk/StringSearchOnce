import type { FullTextIndexBase, FullTextIndexSlice, FullTextIndexStream } from '../../fulltextIndex';

export function baseStreams(base: Pick<FullTextIndexBase, 'extents' | 'dead' | 'slices'>): FullTextIndexStream[];
export function sliceBytes(slice: FullTextIndexSlice): number;
