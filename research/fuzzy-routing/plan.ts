import { postingGrams } from '../../src/postingFormat';
import type { PreparedFuzzy } from '../../src/fuzzyMatch';

export type RoutingMode = 'cold-gram-first' | 'always-gram-first';

function selectGrams(query: PreparedFuzzy, totalRadius: boolean) {
  if (query.caseSensitive) return;
  const parts = query.scope === 'multiword' ? query.words : [query.text];
  let selected: { groups: string[][]; minimum: number } | undefined;
  for (const width of [2, 3]) {
    const groups: string[][] = [];
    const destroyedPerEdit = width + Number(query.transpose);
    let minimum = 0;
    for (const part of parts) {
      const grams = postingGrams(part, width);
      const required = Math.max(0, grams.length - query.radius * destroyedPerEdit);
      // Keep word identities: one native posting may satisfy several query words.
      if (totalRadius || required > 0) {
        for (const gram of grams) groups.push([gram]);
        minimum += totalRadius ? grams.length : required;
      }
    }
    if (totalRadius) minimum -= query.radius * destroyedPerEdit;
    if (minimum > 0 && (!selected || groups.length < selected.groups.length))
      selected = { groups, minimum };
  }
  return selected;
}

/**
 * Necessary for a snapshot-valid total-radius match. This aggressive control is
 * not a transparent live-source optimization: see the changed-source regression.
 */
export function snapshotAggregatePlan(query: PreparedFuzzy) {
  return selectGrams(query, true);
}

/** Research candidate: retain the current trie's per-word nomination budget. */
export function researchGramPlan(query: PreparedFuzzy, mode: RoutingMode, sidecarStarted: boolean) {
  if (mode === 'cold-gram-first' && sidecarStarted) return;
  return selectGrams(query, false);
}
