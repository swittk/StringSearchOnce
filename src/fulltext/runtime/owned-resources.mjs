import { closeSync, mkdirSync, readdirSync } from 'node:fs';

/** Drop fd ownership before close: an I/O error can follow release of the fd. */
export function closeOwned(owner, key) {
  const fd = owner[key]; owner[key] = undefined;
  if (fd !== undefined) closeSync(fd);
}

/** Attempt every owned cleanup and report the first cleanup error. */
export function cleanupAll(actions) {
  let failed = false, first;
  for (const action of actions) {
    try { action(); } catch (error) { if (!failed) { failed = true; first = error; } }
  }
  if (failed) throw first;
}

/** A primary operation error remains authoritative over secondary cleanup errors. */
export function finishCleanup(actions, operationFailed) {
  if (!operationFailed) return cleanupAll(actions);
  try { cleanupAll(actions); } catch {}
}

/** Research CLIs publish only into a fresh/empty output, never over a generation. */
export function emptyOutput(directory) {
  try {
    if (readdirSync(directory).length) throw new Error('Output directory must be empty');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    mkdirSync(directory, { recursive: true });
  }
}
