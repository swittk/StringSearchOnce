# Fuzzy production qualification

The optional feature is proposed in [draft PR #8](https://github.com/swittk/StringSearchOnce/pull/8).
It is separate from the earlier [candidate comparisons](../advanced/fuzzy/README.md).
The package version remains 0.1.4; no merge or release is implied by this report.
The current candidate is `94b4ae21398725b5c35a23001c42ba68995b7a46`.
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

Native ordinary building, ranking and result order remain in place. Ordinary
imports do not import fuzzy, and fuzzy has independent posting caches. The
shared exact-key helper resolves terms from each decoded batch without
requiring cache retention; optional coverage readers also check cancellation
before each new lexicon or ID-page read. Shared directory initialization now
installs its load state before storage callbacks and lets optional callers
detach on cancellation while the reader-owned fill continues. Ordinary calls
do not enable fuzzy candidate traversal.

At the timed checkpoint `40fca0b`, the built ordinary ESM module grows from
96,627 to 109,174 bytes. The final `94b4ae2` module is 109,206 bytes. This includes optional reader methods, the shared helper repair
and the directory-load lifecycle changes. Cold module-import cost was not
separately isolated.

The last broad paired timing used released baseline
`28099177afc789b322c203d33673b2668390c31f` and candidate
`40fca0b536efc3c346a162e766a5528ec9263472`, Node 20.11.1 / ICU 73.2.
This repeats the ordinary controls after the directory-load changes and before
the final post-read abort check and fuzzy source-order repair. The final two
repairs are covered by correctness/counter regressions below; the timings are
not relabeled as measurements of `94b4ae2`. Two
generated 100,000-row profiles used memory and actual file adapters, five
AB/BA trials, 150 fresh-reader samples and 750 warm samples per side/adapter/profile.
Sources were resident Maps; fresh reader does not mean physical-cold storage.

Ordinary pages were byte-identical. Every paired query preserved result order,
page/source I/O and cursor counts, including matching work-limit failures.
The four profile/adapter combinations cover 3,600 paired queries and 7,200
individual timings.

Warm readers:

| Profile and adapter | Baseline p50 / p95 ms | Candidate p50 / p95 ms |
| --- | ---: | ---: |
| Repeated catalog, file | 0.0963 / 0.6150 | 0.0984 / 0.6097 |
| Repeated catalog, memory | 0.1199 / 0.7517 | 0.1192 / 0.7954 |
| Diverse names, file | 0.1556 / 35.3878 | 0.1454 / 36.3095 |
| Diverse names, memory | 0.1636 / 36.2211 | 0.1564 / 36.4554 |

Fresh readers, with OS caches retained:

| Profile and adapter | Baseline p50 / p95 ms | Candidate p50 / p95 ms |
| --- | ---: | ---: |
| Repeated catalog, file | 4.1125 / 10.4088 | 4.1513 / 10.7053 |
| Repeated catalog, memory | 2.6026 / 5.9973 | 2.7268 / 6.3637 |
| Diverse names, file | 17.1189 / 66.0464 | 17.7547 / 66.3455 |
| Diverse names, memory | 11.4403 / 57.1682 | 11.1816 / 63.7572 |

Ordinary pages occupied 1,418,834 bytes for the catalog and 10,240,549 for diverse
names. The higher fresh-memory diverse p95 prompted one focused repeat of that
profile, using the same source and harness. It adds 1,800 paired queries and
3,600 timings; all byte/result/I/O/counter assertions also pass.

| Diverse-profile repeat | Baseline p50 / p95 ms | Candidate p50 / p95 ms |
| --- | ---: | ---: |
| Fresh, memory | 11.2329 / 59.3737 | 11.0215 / 59.1272 |
| Fresh, file | 15.5588 / 68.4649 | 15.6136 / 69.2269 |
| Warm, memory | 0.1742 / 38.2670 | 0.1683 / 38.9941 |
| Warm, file | 0.1565 / 38.3195 | 0.1455 / 38.0270 |

The first fresh-memory diverse p95 was 57.17 ms baseline versus 63.76 ms
candidate; the repeat was 59.37 versus 59.13 ms. Both runs are retained. The
higher aggregate tail did not reproduce in that repeat, but these observations
do not establish zero overhead, statistical equivalence or a general speed
improvement. The separate zero-retention control below verifies the intended
page-read reduction.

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

At the current candidate, all 130 package checks pass locally on Node 20.11.1 and in
[CI run 46298157228](https://github.com/swittk/StringSearchOnce/actions/runs/46298157228)
on Node 18.18.0, 20.5.0 and 22.

Independent checks cover 190 search-oracle cases, callback/abort ownership,
generation switching, immutable pages, stale-source admission, pagination and
ceilings. A separate coverage audit compared 4,700 probes with actual ordinary
retrieval across 100 queries, both case profiles, Unicode expansion keys and
reordered source callbacks. Twenty paging cases cover alias promotion/new exact
current names.

Seven full CodeRabbit reviews have examined the entire feature PR. The
[seventh review](https://github.com/swittk/StringSearchOnce/pull/8#pullrequestreview-6104259104)
covered all 11 files then changed at `40fca0b`. Its two minor findings are repaired
in `0e7c51d` (post-read abort precedence) and `94b4ae2` (source order).
CodeRabbit subsequently verified the [source-order repair](https://github.com/swittk/StringSearchOnce/pull/8#discussion_r4732717163)
and [abort-precedence repair](https://github.com/swittk/StringSearchOnce/pull/8#discussion_r4732716716)
at `94b4ae2`. All 26 inline threads are resolved. These acknowledgments inspect
the repairs and regression tests; executed-test evidence comes from the local
runs and CI. A separate final-source audit reviewed all 12 changed files at
`94b4ae2`, including the public API, build/load format, matcher and routing,
current-source eligibility, cursor binding, optional reader helpers and final
repairs; it found no additional material defect.
This is a record of complete reviews followed by repair verification, not a
claim that the final commit received a new finding-free full CodeRabbit pass.

The shared-helper differential adds 285 ordinary result/order/budget cases,
84 grouped-term cases, 36 coverage cases and eight cancellation/shared-read
pairs. With caching disabled, 26 distinct lexicon pages require 26 reads instead
of 52, with at most four pages per storage call. Cancelling during the first
batch stops later exclusive lexicon/ID reads; active requests sharing those
reads and subsequent retries remain usable. Shared-load regressions cover
surviving waiters, failure after all waiters cancel, and synchronous abort-listener
reentry without a duplicate fill. The final coverage controls include direct
prefix, word-prefix, case-sensitive exact-key and binary ID lookup cancellation.
An earlier listener calling `stopImmediatePropagation()` cannot suppress a
fuzzy waiter's cancellation. Accepted-infix tests cover both distance metrics,
both case profiles, changed current-source scores and each traversal ceiling.

The final optional-cursor audit traces exact/prefix lookup, ID positioning and
materialization, cursor composition, descriptor/chunk continuations, progress
callbacks and generator completion. Eight old/new continuation pairs cover both
optional consumers alone and sharing active reads. Cancelled requests stop
before later descriptor or posting accesses; surviving consumers retain their
results and completed shared pages remain reusable. Active empty-key requests
still complete without opening the reader, with zero cursor steps. Ordinary
cursor construction remains unchanged. The directory initialization lifecycle
was subsequently repaired and requalified as described below.

The builder now writes little-endian typed-array views directly into the final
serialized buffer. Before/after manifests and pages matched on empty input,
Unicode and kind counts across mask boundaries. Structural copy removal is
not presented as a measured process-peak reduction.

## Final source-order and abort-precedence repairs

A conforming source callback may return each fetched batch in any order.
Previously, reversed rows could repeatedly reset a forward coverage cursor.
In the 4,000-word-prefix-hit regression, the reviewed source reaches the default
1,000,000-step ceiling before verifying a later fuzzy-only candidate. It reports
incompleteness; this is a performance/budget defect, not a falsely complete
answer.

The repaired fuzzy stage still passes the original fetched batch to eligibility
filtering. It maps eligible original values by ID and verifies them in requested
posting-ID order, preserving final score sorting. Requested, reversed and
interleaved batches now complete with identical results and every exposed
counter, and reach the later candidate. Two additional regressions preserve
original callback-array identity, authoritative fetched objects, omitted rows,
stale/current names, alias promotion and valid falsy generic values. No latency
improvement is inferred from these correctness/counter checks.

The prefix repair adds one signal check immediately after a lexicon-page read,
before key expansion can raise a matched-term ceiling. Three regressions retain
the exact abort reason, the active caller's term-limit error, a successful
selective survivor and reuse of one completed immutable page read. The old
source fails both cancellation cases. The new cases also pass on Node 18.18.0
and 20.5.0.

These six regressions bring the integrated package total to 130. Neither repair
changes native index building or ordinary result ranking. The source-order
change is confined to fuzzy verification; the shared prefix helper's additional
post-read signal check remains visible in the measured-checkpoint distinction
above.

## Shared directory wait repair

An optional request can now cancel its wait for directory initialization even
when a later storage batch is stalled. A single settlement observer owns the
shared fill; removable waiter subscriptions are disposed on cancellation or
settlement. Active callers continue to share the fill, and a failed fill resets
the reader for retry. Load state is installed before storage callbacks, so
synchronous callback reentry does not start a duplicate fill.

Four public regressions cover stalled later batches with surviving callers,
failure after all waiters cancel followed by retry, synchronous reentry, and
actual fuzzy-only search through the term-ID route. Independent checks also
exercise earlier abort listeners stopping propagation, exact abort/storage
error identity, listener cleanup and ordinary result/I/O/cache parity. Six
cancelled requests settled before the stalled gate was released; 39 repeated
cancellations left no abort listeners. The reentry fixture used 23 directory
batches instead of the old duplicate 46. This is lifecycle/correctness evidence,
not a heap or ordinary throughput benchmark.

## Wide-kind traversal repair

Accepted trie nodes previously tested every configured root separately. The
repair scans only the selected profile's mask words and enumerates set bits,
preserving ascending key order. Token-only traversal tests its selected bit
directly. The terminal spelling remains lazily normalized once per node.

A direct before/after audit compared 2,784 cases across sparse/dense masks,
unaligned profile boundaries, bit 31, both distance metrics and case profiles,
token-only traversal, Unicode cases and key ceilings. Ordered keys and all
state/edit/key counters matched.

A focused timing compared `c19ff73` with the repair commit `188ef2f`; the
repaired matcher source is identical in the integrated `40fca0b`. Both fixtures
use the same accepted 70,000-node path, varying configured kind count. Node
20.11.1 ran two warmups per implementation and five alternating measured pairs
per case: 80 timed observations. Medians in milliseconds:

| Configured kinds | Case profile | Scope | Before ms | After ms |
| ---: | --- | --- | ---: | ---: |
| 10,000 | Folded | Prefix | 5,344.354 | 166.955 |
| 10,000 | Folded | Infix | 5,337.715 | 133.722 |
| 10,000 | Case-sensitive | Prefix | 5,429.472 | 153.011 |
| 10,000 | Case-sensitive | Infix | 5,411.981 | 144.431 |
| 2 | Folded | Prefix | 13.619 | 10.551 |
| 2 | Folded | Infix | 12.667 | 10.899 |
| 2 | Case-sensitive | Prefix | 15.065 | 13.952 |
| 2 | Case-sensitive | Infix | 11.756 | 10.780 |

Every observation returned the same two ordered keys, visited 70,000 states,
used two edit cells and emitted two term keys, completing within the configured
ceilings. The 10,000-kind fixture has 626 mask words per node, a 176,119,996-byte
decoded payload and 557,465 compressed bytes; it fits the default 256 MiB decoded
payload cap. The two-kind control has one mask word per node, 1,119,996 decoded
bytes and 349,176 compressed bytes.

These timings isolate warm nomination over one shared decoded trie. They
exclude building, loading, ordinary search, source fetching and current-source
scoring. The roughly 32–40-fold reduction applies to this sparse wide-kind
nomination case, not end-to-end search. The two-kind control still has an
unusually long path, not representative short catalog names. Five samples per
implementation support these medians, not latency-tail claims.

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

## Bounded matcher follow-up

A focused comparison rebuilt `3df5790` and `81be94a` against the same 100,000-row
paired index, preloaded both readers, and alternated 11 repetitions for each of
six cases: 132 timed samples. IDs, reasons, completeness and work counters
matched in every pair. Long-title stress cases used 100,000 ASCII or
supplementary code points in current-source names.

| Current-source case | `3df5790` median ms | `81be94a` median ms |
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
