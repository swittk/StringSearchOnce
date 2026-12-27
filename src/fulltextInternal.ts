import type { FullTextSearchStats } from './fulltext';
import type { PageCache } from './fulltext/runtime/public-reader.mjs';

const peakStats = new Set(['activeBlockBytes', 'sourcePeakBatch', 'maxRawBytes', 'rawScratchPeakBytes',
  'compactMaxInflateChunkBackingBytes', 'compactMaxBlockMaterializedBackingBytes',
  'hybridMaximumScoreIdBackingBytes', 'boundedPositionMaximumInputBackingBytes',
  'boundedPositionMaximumScratchBytes', 'boundedPositionMaximumLengthBackingBytes']);
export function addStats(into: FullTextSearchStats, from: FullTextSearchStats) {
  for (const key in from) into[key] = peakStats.has(key)
    ? Math.max(into[key] ?? 0, from[key]!) : (into[key] ?? 0) + from[key]!;
}

/** Run an operation whose cached pages must keep their contents until it ends. */
export async function readPages<T>(caches: readonly PageCache[], operation: () => Promise<T>): Promise<T> {
  const starts = caches.map(cache => cache.begin());
  let completed = false;
  try {
    const result = await operation();
    completed = true;
    return result;
  } finally { caches.forEach((cache, i) => cache.end(starts[i]!, completed)); }
}
