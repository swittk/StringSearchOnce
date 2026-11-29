import { CacheBudget } from './searchCache';

// ESM/CJS entrypoints and optional tiers in one process use one recency budget.
// This module is imported only by optional readers, never the ordinary entrypoint.
const key = Symbol.for('stringsearchonce.optional-search-cache.v1');
const shared = globalThis as typeof globalThis & { [key]?: CacheBudget };
export const optionalSearchCache = shared[key] ??= new CacheBudget(8 * 1048576, 256);
