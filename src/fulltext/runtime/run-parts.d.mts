import type { FullTextByteStore } from '../../fulltext';
import type { FullTextIndexRun } from '../../fulltextIndex';
import type { RunBatch } from './delta.mjs';

export class RunParts {
  constructor(scratchDirectory: string, basis: FullTextIndexRun['basis'], fanIn: number, check: () => void);
  readonly runs: readonly FullTextIndexRun[];
  readonly store: FullTextByteStore;
  add(batch: RunBatch): Promise<void>;
  close(): Promise<void>;
}
