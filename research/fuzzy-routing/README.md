# Native gram routing experiment

This branch compares the reviewed fuzzy reader with two research-only routing
policies. Production source remains unchanged by the experiment: the runner
compiles a checked one-site substitution into temporary bundles. The baseline
imports the freshly built production package directly.

| Policy | Native grams outside the original infix route |
| --- | --- |
| Baseline | Never |
| Cold gram first | Try a necessary filter until the reader starts loading its sidecar |
| Always gram first | Try that filter even after the sidecar is resident |

The existing source verifier, ordinary-first ordering, pagination, budgets and
current-rank coverage checks are shared by all three bundles. An absent positive
gram bound falls back to the original route. Preserved-case queries also keep
the original route, because lowercase expansion does not preserve edit radius.

## Necessary bounds and a rejected shortcut

For width `q`, one Levenshtein edit destroys at most `q` query grams; one OSA
adjacent transposition destroys at most `q + 1`. A query with `G` distinct grams
and radius `r` therefore requires at least `G - r * cost` surviving grams.
The bound applies to whole names, tokens and matching prefixes as well as
infix windows. A nonpositive bound proves nothing.

Multiword nomination needs a further distinction. The existing trie nominates
each word with radius `r`, then checks the sum of current-source edit costs.
To preserve those nominations, the candidate sums
`max(0, G_i - r * cost)` over words with a positive individual bound. Grams
belonging to different query words stay separate, including duplicates:
one source occurrence can satisfy repeated query words. There are no grams
across query-word boundaries.

The stronger bound `sum(G_i) - r * cost` is valid for a total-radius match
in an unchanged snapshot, but it is **not a transparent current-source
optimization**. The executable regression uses an old row with names
`abcdefgh` and `ijklmnop`, a query `abcdzfgh ijklznop` at radius one,
and a newly added current alias `ijklznop`. The unchanged old names
still nominate both words separately; the current total cost is one.
The aggressive aggregate control nominates no row. The baseline and both
conservative candidates return the row. The rejected control remains
available as `snapshotAggregatePlan` for that explicit experiment only.

Even the conservative plan is a nomination superset, not identical admission for
all edited sources. Another executable control starts with `abcxxxfgh`, adds
the current alias `abcdefgh`, and searches `abcdefgh` at radius one. The old
snapshot's `abc` and `fgh` trigrams satisfy the necessary bound, but no old
whole term is within one edit. Always-gram-first finds the current exact alias;
the baseline trie does not. Both outcomes still verify the current source.

This also limits the cold policy: it finds that additional row while unloaded
and loses it after an explicit `open()`, despite an unchanged current-source
view. Its cache-dependent routing is therefore only transparent for
snapshot-stable names. It is not ready to replace production routing for the
existing current-source/pagination contract. Always-gram-first keeps a stable
nomination plan, with potentially greater source work and expanded admission.

## Reproduce

Use the repository's development dependencies:

```sh
npm ci
npm run build
node research/fuzzy-routing/verify.mjs
node --expose-gc research/fuzzy-routing/benchmark.mjs 100000 3 0 > /tmp/fuzzy-routing.json
```

The benchmark arguments are row count, warm repetitions, and optional source-callback delay in milliseconds. It also records separately timed explicit sidecar loading, exact source work, compressed bytes read and decoder array bytes left unloaded.

The verifier contains an independent recursive edit oracle; it does not import
the production edit recurrence. Its initial qualification covers 172 queries,
44 rows and 1,548 searches across three policies and fresh, warm, and explicitly
opened readers. It includes repeated grams and words, cross-name matching,
OSA/Levenshtein, short queries, final-word prefixes, Unicode/case behavior,
and the changed-source regression. These are generated correctness fixtures,
not relevance judgments.

The runner records source hashes and compiler/runtime versions. Raw execution
receipts should be stored outside the repository. The comparison harness
measures cold and resident behavior on the same deterministic three-name
catalog, including source amplification and explicit incomplete results.
No production promotion or latency claim follows from the small oracle run.

## Measured outcome

The [100,000-row findings](FINDINGS.md) report the measured production control and
routing tradeoffs, including complete-result comparisons and capped cases.

## Focused revision comparison

`compare-revisions.mjs` accepts two already-built checkout paths, then optional
row count, repetition count and long-name code-point count. It shares one paired
index, opens both readers, alternates query order, and requires identical results
and work counters for selective long-name whole/prefix and capped common cases.
This is a bounded matcher-loop check, separate from the routing sweep.
