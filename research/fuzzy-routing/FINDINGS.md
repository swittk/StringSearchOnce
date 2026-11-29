# Routing findings: 100,000 generated records

Keep these routes as research candidates. Native grams can avoid a substantial
first sidecar load, but some warm queries amplify source and cursor work. The
cold policy also changes admission for certain edited sources after the sidecar
loads, so it is not a transparent replacement for the production contract.

## Measured checkpoint

Production control: `3df5790`. Executable experiment: `0632b8e`. These measurements
precede subsequent review repairs; they are not presented as timings of a later
head. The baseline imports the built production package. Its fuzzy bundle is
byte-identical to the production build; the native bundle differs only in a
source-location comment. This branch has no experimental production-source edits.

Node 20.11.1, ICU 73.2, Unicode 15.0; 100,000 records and 300,000 names across
three kinds, using the same six-script generated catalog and 19 query classes as
the product qualification. Fixture SHA-256:
`92248de79b94acd9139d759f46822517ccf957ff21025cca2bd491c3f9f56b25`.

All policies share the paired indexes, source records and work budgets. Encoded
pages and source rows are resident; source callbacks read a Map with no injected
delay. Fresh means one new-reader observation, including decoding when required,
not a cold disk/network read. Warm values are medians of three immediate repeats.
Three more samples follow an explicit sidecar open. Policy order rotates between
query cases. The small sample count does not establish deployment tail latency.

The 399 measured searches passed their checks. All 66 complete-result policy
comparisons had identical ranked results. The other 48 involved capped requests
and are not completeness or global top-k equivalence claims. The independent
small-fixture oracle separately passed 1,548 searches over 172 queries, plus both
edited-source controls described in [the design notes](README.md).

## Build and index

| Item | Observation |
| --- | ---: |
| Native build | 7.824 s |
| Sidecar build | 7.922 s |
| Native compressed pages | 10,231,423 bytes |
| Sidecar compressed pages | 54,295,128 bytes |
| Sidecar decoded arrays | 150,938,060 bytes |
| Sidecar nodes | 9,433,629 |
| Sidecar pages | 2,304 |

Decoded arrays are a format-level payload count, not complete process RSS.
Source records, native caches, transient work and object overhead are separate.
Gram routing avoids loading optional arrays; it does not remove paired-index
construction or persistent sidecar storage. Every tested index retains both
folded and case-preserving matching profiles.

## Production control

| Query class | Fresh ms | Warm median ms | Sources requested | Completion |
| --- | ---: | ---: | ---: | --- |
| ordinary-filled-fallback | 10.40 | 0.37 | 20 | Complete |
| ordinary-only-disabled | 5.02 | 0.37 | 20 | Complete |
| zero-edit-selective | 605.63 | 0.92 | 1 | Complete |
| rare-whole-radius1 | 555.14 | 4.72 | 1 | Complete |
| rare-whole-radius2 | 588.83 | 12.83 | 1 | Complete |
| rare-whole-levenshtein | 622.59 | 1.25 | 1 | Complete |
| rare-prefix-radius1 | 543.07 | 4.23 | 1 | Complete |
| rare-infix-radius1 | 34.59 | 9.64 | 116 | Complete |
| rare-multiword-radius1 | 581.39 | 8.69 | 1 | Complete |
| rare-case-sensitive-name | 601.71 | 7.27 | 2 | Complete |
| common-whole-radius1 | 762.77 | 161.08 | 10,000 | Incomplete: `sourceCandidates` |
| common-prefix-radius1 | 1027.01 | 239.16 | 10,000 | Incomplete: `sourceCandidates` |
| common-multiword-radius2 | 1068.74 | 417.79 | 10,000 | Incomplete: `sourceCandidates` |
| multilingual-latin-accent | 661.07 | 101.88 | 10,000 | Incomplete: `sourceCandidates` |
| multilingual-thai-edit | 721.86 | 145.66 | 10,000 | Incomplete: `sourceCandidates` |
| short-infix-state-budget | 649.49 | 10.64 | 20 | Incomplete: `states` |
| common-source-budget | 580.04 | 15.58 | 1,000 | Incomplete: `sourceCandidates` |
| broad-key-budget | 568.44 | 5.35 | 20 | Incomplete: `termKeys` |
| absent-selective | 621.32 | 29.99 | 0 | Complete |

The ordinary-filled and ordinary-only controls do not load the sidecar. Broad
whole/prefix/multiword cases reach the 10,000-source ceiling; the explicit source
budget stops at 1,000. Short infix reaches 10,000 trie states, and the broad-key
case reaches 20 nominated keys. Capped observations are not complete answers.

## Routing comparison

These rows compare baseline and always-gram-first. Both gram-first policies
avoided all 54,295,128 compressed sidecar bytes and 150,938,060 decoded array bytes
on nine fresh-query classes: seven completed and two reached a source ceiling.
The cold policy uses the same gram route while unloaded and the original route
after a sidecar load.

| Query class | Fresh baseline / grams ms | Warm baseline / grams ms | Sources baseline / grams | Cursor steps baseline / grams |
| --- | ---: | ---: | ---: | ---: |
| zero-edit-selective | 605.63 / 18.68 | 0.92 / 0.95 | 1 / 1 | 69 / 167 |
| rare-whole-radius1 | 555.14 / 18.71 | 4.72 / 2.83 | 1 / 1 | 24 / 1,343 |
| rare-whole-radius2 | 588.83 / 71.20 | 12.83 / 28.45 | 1 / 63 | 17 / 21,644 |
| rare-whole-levenshtein | 622.59 / 16.33 | 1.25 / 3.21 | 1 / 1 | 24 / 1,343 |
| rare-prefix-radius1 | 543.07 / 60.27 | 4.23 / 36.68 | 1 / 649 | 29 / 681 |
| rare-multiword-radius1 | 581.39 / 24.09 | 8.69 / 2.58 | 1 / 1 | 35 / 1,347 |
| common-whole-radius1 | 762.77 / 240.38 | 161.08 / 163.33 | 10,000 / 10,000 | 11,718 / 40,899 |
| common-source-budget | 580.04 / 50.21 | 15.58 / 18.51 | 1,000 / 1,000 | 2,694 / 4,803 |
| absent-selective | 621.32 / 167.61 | 29.99 / 101.95 | 0 / 0 | 8 / 222,347 |

The prefix case amplifies source work 649-fold; radius two amplifies it 63-fold.
The absent query fetches no sources but traverses 222,347 cursor steps instead
of eight. Those costs survive warmup. The selective multiword case keeps one
source and avoids substantial trie traversal. These examples do not establish
a universal threshold for choosing a plan.

The existing infix route already uses native grams when its bound is positive.
Preserved-case queries, the short common prefix, and common radius-two multiword
query keep the original route. The tempting total-radius multiword shortcut was
rejected because it can lose still-nominated current-source edits.

## Decision and limits

The conservative per-word filter retains baseline trie nominations. It can also
find additional valid current names, so nomination-superset safety is different
from identical admission after edits. Cold-gram-first can return an additional
row before `open()` and omit it afterward with the source view unchanged. It
needs a stronger snapshot-stability or explicit routing contract before promotion.
Always-gram-first has stable nomination, with expanded admission and sometimes
substantial source cost. Neither route is promoted into the production candidate.

This experiment makes no zero-code-size or zero-cold-import-cost claim for the
ordinary module: optional shared reader methods add code even though the ordinary
lookup loops remain unchanged. Active fuzzy work shares CPU with ordinary work;
this routing comparison does not replace a contention measurement.


## Bounded follow-up: matcher-loop repair

A separate check compares production source `3df5790` with `81be94a`, using
`compare-revisions.mjs`. It does not relabel or repeat the routing sweep above.
Both readers share one generated 100,000-row paired index and explicitly load
their sidecars before timing. Only the selected current source title changes:
its existing rare token is followed by 100,000 ASCII or supplementary code points.
The common cases restore the original source and use a 1,000-source ceiling.

Node 20.11.1; two warmups per version/case, then 11 alternating old/new
repetitions. All 132 timed samples have identical ranked results, completion
reasons and work counters across versions. The four long-name cases complete;
the two common cases remain explicitly incomplete at 1,000 source candidates.

| Case | Before median ms | After median ms | Sources | Completion |
| --- | ---: | ---: | ---: | --- |
| long-ascii-whole | 4.28 | 2.09 | 1 | Complete |
| long-ascii-prefix | 6.16 | 1.79 | 1 | Complete |
| long-supplementary-whole | 10.14 | 7.07 | 1 | Complete |
| long-supplementary-prefix | 22.15 | 6.26 | 1 | Complete |
| common-capped-whole | 14.51 | 14.21 | 1,000 | Incomplete: `sourceCandidates` |
| common-capped-multiword | 58.55 | 58.54 | 1,000 | Incomplete: `sourceCandidates` |

The bounded loop improves these long-name checks without a material median
regression in either capped common case. Whole-name normalization and tokenization
still process the current source; the comparison rewrite does not eliminate those
costs. These six cases address the concrete loop-change risk and are not a new
all-query performance claim or a release qualification.
