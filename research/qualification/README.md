# Fuzzy production qualification

The optional feature is proposed in [draft PR #8](https://github.com/swittk/StringSearchOnce/pull/8).
It is separate from the earlier [candidate comparisons](../advanced/fuzzy/README.md).
The package version remains 0.1.4; no merge or release is implied by this report.
The current candidate is `81be94aceb662dcc477a55cd673c9c0c29923cae`.
Use the feature branch's README for the public API and exact limits.

## What was promoted for review

- Separate `stringsearchonce/fuzzy` entrypoint, packed Unicode trie and independent native-reader caches.
- Whole-name/token, prefix, infix and multiword contracts; Levenshtein or adjacent-transposition OSA distance.
- Ordinary tiers first, then verified fuzzy ranks. Activation can be underfilled, always or off.
- Raw NFC and folded trie profiles: case-sensitive matching cannot safely rely on the same folded edit radius.
- Current-source and eligibility checks before results count toward the limit.
- Generation/query/scope-bound signed cursors, explicit incomplete results at work ceilings, and cooperative cancellation.

Keyboard, phonetic and transliteration rules remain outside scope. Optional
Unicode equivalences remain research policies. Fuzzy multiword matching is not
a positional phrase query.

## Ordinary search remains separate

Native ordinary building, ranking and lookup loops were not replaced.
Ordinary imports do not import fuzzy. New cursor/coverage helpers are used by
optional paths. Fuzzy has independent posting caches. At checkpoint `81be94a`, the built ordinary ESM module grows from 96,627 to 106,001 bytes
because the optional reader methods are present on its class. This is not a
zero-code-size change; cold module-import cost was not separately isolated.

The paired comparison used released baseline
`28099177afc789b322c203d33673b2668390c31f` and initial feature
`f0f3731fbcdc49fb273cdb19223fe201bd982963`, Node 20.11.1 / ICU 73.2.
Later fixes changed optional methods and wrappers, not ordinary lookup loops.
Two generated 100,000-row profiles used memory and actual file adapters, five
AB/BA trials, 150 fresh-reader samples and 750 warm samples per side/adapter/profile.
Sources were resident Maps; fresh reader does not mean physical-cold storage.

Ordinary pages were byte-identical. Every paired query preserved result order,
page/source I/O and cursor counts, including matching work-limit failures.

| Profile and adapter | Baseline warm p50 / p95 ms | Candidate warm p50 / p95 ms |
| --- | ---: | ---: |
| Repeated catalog, file | 0.0922 / 0.5970 | 0.0909 / 0.5845 |
| Repeated catalog, memory | 0.1207 / 0.6691 | 0.1187 / 0.6803 |
| Diverse names, file | 0.1615 / 38.9112 | 0.1619 / 37.9635 |
| Diverse names, memory | 0.1721 / 38.1344 | 0.1770 / 38.7868 |

Ordinary pages occupied 1,418,834 bytes for the catalog and 10,240,549 for diverse
names. Small timing differences do not establish a speed improvement.

## Shared CPU is still shared

A separate-process pressure probe scheduled 100 ordinary requests at 5 ms
intervals over 100,000 two-name generated rows. Sources/pages were resident.
Queue delay and service time were recorded separately. Imports/builds happened
outside measurement. Plain mode did not import fuzzy; idle mode loaded it
without concurrent queries; active mode ran bounded fuzzy work; cold mode
overlapped the first sidecar load.

| Mode | Ordinary queue-delay p95 ms |
| --- | ---: |
| Plain ordinary | 2.48 |
| Fuzzy loaded but idle | 2.79 |
| Concurrent bounded fuzzy work, initial run | 17.34 |
| Concurrent first sidecar load, initial run | 90.02 |
| Concurrent bounded fuzzy work, cooperative repeat | 16.50 |
| Concurrent first sidecar load, cooperative repeat | 83.21 |

This is a pressure probe, not a throughput benchmark or SLA. The cooperative
repeat used `06859c7`, before final review fixes. Timer quantization can produce
slightly negative raw scheduling jitter; positive p95 values are shown above.
This fixture's sidecar was 29,109,603 compressed bytes. RSS changes around the
build include garbage collection and do not isolate reader retention.

Optionality avoids charging ordinary callers for fuzzy indexing/query work.
Enabled fuzzy queries on a shared event loop can still delay those callers.
Prewarming and application-specific ceilings matter. Worker/process isolation
is an application choice, not machinery added to the generic package.

## Correctness and full review

At the current candidate, all 103 package checks pass locally on Node 20.11.1 and in
[CI run 46270189127](https://github.com/swittk/StringSearchOnce/actions/runs/46270189127)
on Node 18.18.0, 20.5.0 and 22.

Independent checks cover 190 search-oracle cases, callback/abort ownership,
generation switching, immutable pages, stale-source admission, pagination and
ceilings. A separate coverage audit compared 4,700 probes with actual ordinary
retrieval across 100 queries, both case profiles, Unicode expansion keys and
reordered source callbacks. Twenty paging cases cover alias promotion/new exact
current names.

Two full CodeRabbit reviews have examined the entire feature PR. The review loop
is still active; final fixes and reviewer dispositions are tracked in the PR.
This checkpoint is not a claim of a clean final-head review.

The builder now writes little-endian typed-array views directly into the final
serialized buffer. Before/after manifests and pages matched on empty input,
Unicode and kind counts across mask boundaries. Structural copy removal is
not presented as a measured process-peak reduction.

## Source and scale limits

Source checks remove deleted, denied and no-longer-matching rows. They cannot
discover every new name in an old index. An unchanged snapshot anchor can
nominate a row whose current name became exact. Coverage therefore follows its
current best ordinary tier. The zero-edit shortcut was removed: radius zero
can require the sidecar under this contract.

The measured 3df5790 control uses 100,000 generated rows and 300,000 names:
54,295,128 compressed and 150,938,060 decoded trie bytes, alongside 10,231,423
ordinary bytes. Native building took 7.824 seconds and the sidecar 7.922 seconds.

| Query class | One fresh query ms | Warm median ms |
| --- | ---: | ---: |
| Selective whole, radius 1 | 555 | 4.72 |
| Selective whole, radius 2 | 589 | 12.83 |
| Selective prefix | 543 | 4.23 |
| Infix through existing grams | 34.6 | 9.64 |
| Rare multiword | 581 | 8.69 |
| Radius zero | 606 | 0.92 |

These cases request 20 results with always-active fuzzy matching.
Fresh-query measurements include lazy trie loading where the route needs it;
sources and compressed pages are resident, and there are three warm repetitions.
One fresh observation per case does not establish a latency percentile.
Common whole and multiword cases hit 10,000-source ceilings and remain
incomplete, with warm medians of 161 and 418 ms. A short infix case reaches its
explicit 10,000-state test ceiling. These figures are tied to the measured head,
not later fixes. Earlier zero-edit no-load timings are obsolete.

The [routing research branch](https://github.com/swittk/StringSearchOnce/tree/research/fuzzy-routing-20261129)
records the full 19-query control and alternative routes. A conservative
gram route avoids loading the sidecar for eligible cold queries, but can greatly
amplify source/cursor work once warm. Routing that changes with cache state can
also change valid changed-source results; neither policy was silently promoted.

## Final matcher follow-up

A focused comparison rebuilt `3df5790` and `81be94a` against the same 100,000-row
paired index, preloaded both readers, and alternated 11 repetitions for each of
six cases: 132 timed samples. IDs, reasons, completeness and work counters
matched in every pair. Long-title stress cases used 100,000 ASCII or
supplementary code points in current-source names.

| Current-source case | Before median ms | Final candidate median ms |
| --- | ---: | ---: |
| Long ASCII, whole | 4.28 | 2.09 |
| Long ASCII, prefix | 6.16 | 1.79 |
| Long supplementary text, whole | 10.14 | 7.07 |
| Long supplementary text, prefix | 22.15 | 6.26 |
| Common whole, 1,000-source ceiling | 14.51 | 14.21 |
| Common multiword, 1,000-source ceiling | 58.55 | 58.54 |

The last two cases were incomplete in both versions. This resolves the targeted
regression question for bounded/streaming target preparation; it does not
replace the broader 19-query control above. Normalization and tokenization
still require linear source-text work. The executable harness and full results
are in the [routing findings](https://github.com/swittk/StringSearchOnce/blob/research/fuzzy-routing-20261129/research/fuzzy-routing/FINDINGS.md).

## Reproduce

Build baseline and feature checkouts using their prescribed Node version.
Pass absolute module paths; put generated output outside checkouts.

```sh
node --expose-gc research/qualification/ordinary-compare.mjs \
  /path/to/baseline/dist/index.js /path/to/feature/dist/index.js \
  /path/to/baseline/bench/fixture.mjs /path/to/results/catalog 100000 catalog

node --expose-gc research/qualification/ordinary-compare.mjs \
  /path/to/baseline/dist/index.js /path/to/feature/dist/index.js \
  /path/to/baseline/bench/fixture.mjs /path/to/results/diverse 100000 diverse

node --expose-gc research/qualification/fuzzy-pressure.mjs \
  /path/to/feature/dist/index.js /path/to/feature/dist/fuzzy.js plain 100000 100 5

node research/qualification/paired-generations.mjs \
  /path/to/feature/dist/index.js /path/to/feature/dist/fuzzy.js
```

Run pressure modes `plain`, `idle`, `active`, `cold` in separate processes.
Do not overlap timed comparisons. The generation helper checks paired rebuilds,
eligibility, stale/new names and cursor-generation boundaries.
