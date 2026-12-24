import type { Buffer } from 'node:buffer';
import type { FullTextByteStore } from '../../fulltext';
import type { FullTextByteSink } from '../../fulltextBuilder';
import type { PageCache } from './public-reader.mjs';

export type CatalogRef = Readonly<{ generation: string; id: number; bytes: number }>;
export type CatalogRoot = CatalogRef & Readonly<{ height: number }>;
export type VersionChange = { key: Buffer; value: number | undefined };
export function versionKey(id: string): Buffer;
/** The key of a page in the shared cache. */
export function cacheKey(ref: CatalogRef): string;
export function readVersions(
  store: FullTextByteStore, root: CatalogRoot | null, keys: readonly Buffer[], pages?: PageCache
): Promise<Array<number | undefined>>;
export function changeVersions(
  store: FullTextByteStore, sink: FullTextByteSink, root: CatalogRoot | null,
  generation: string, changes: readonly VersionChange[], check?: () => void, floor?: number
): Promise<{ root: CatalogRoot | null; written: CatalogRef[]; retired: CatalogRef[];
  stats: { writeCalls: number; writeBytes: number; retiredBytes: number } }>;
export function versionReferences(
  store: FullTextByteStore, root: CatalogRoot | null, check?: () => void
): AsyncIterable<CatalogRef>;
export function versionRows(
  store: FullTextByteStore, root: CatalogRoot | null, check?: () => void
): AsyncIterable<{ key: Buffer; value: number }>;
