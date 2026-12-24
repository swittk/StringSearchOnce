import type { Buffer } from 'node:buffer';
import type { FullTextByteStore } from '../../fulltext';
import type { FullTextByteSink } from '../../fulltextBuilder';
import type { FullTextIndexRun, FullTextIndexSegment, FullTextIndexWriteStats } from '../../fulltextIndex';
import type { OrdinalSet } from './extents.mjs';

/** The prefix of a run's keys in the shared cache. */
export function runScope(manifest: FullTextIndexRun): string;

export class RunBatch {
  constructor(first: number);
  readonly first: number;
  readonly documents: readonly { id: string; length: number }[];
  readonly bytes: number;
  add(tokens: readonly string[], field: 0 | 1): void;
  finish(id: string): void;
  clear(): void;
  remove(title: readonly string[], body: readonly string[]): void;
  eachTerm(keys: readonly Buffer[], visit: (slice: number, added: number, obsolete: number) => void): void;
}

export function writeRun(options: {
  inputs?: readonly FullTextIndexSegment[]; store?: FullTextByteStore;
  parts?: readonly FullTextIndexRun[]; partStore?: FullTextByteStore;
  batch: RunBatch; removed?: Uint32Array; dead?: OrdinalSet; from?: number; settled?: number;
  slices?: readonly { key: Buffer; revision: number }[];
  length?: (ordinal: number) => number | undefined;
  basis: FullTextIndexRun['basis']; generation: string; sink: FullTextByteSink; check: () => void;
}): Promise<{ manifest: FullTextIndexRun; stats: NonNullable<FullTextIndexWriteStats['compaction']> }>;
