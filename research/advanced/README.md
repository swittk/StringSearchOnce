# Advanced search research

This investigation starts from StringSearchOnce 0.1.4 at
`28099177afc789b322c203d33673b2668390c31f`. It implements and measures
alternatives outside the published package. Production source, exports,
dependencies, ordinary ranking and the released index format are unchanged.

The strongest candidates are an optional compact trie for typo-tolerant strings,
dedicated document grams for contiguous long-text matching, and a separate
token-position section with packed readers for full text. Each solves a different
matching contract. The measurements also expose meaningful limits; these are
investigative implementations, not shipping APIs.

## Follow-up qualification

The initial comparisons below use generated corpora. Subsequent work is kept
separate so these measurements are not mistaken for new real-corpus evidence:

- [Optional fuzzy production qualification](../qualification/README.md), with
  [draft PR #8](https://github.com/swittk/StringSearchOnce/pull/8).
- [Real multilingual FTS study](https://github.com/swittk/StringSearchOnce/tree/research/multilingual-fts-20261129/research/real-fulltext),
  including the complete Thai corpus, balanced six-language scaling sets and
  exact-token established-engine controls.
- [Fuzzy routing controls](https://github.com/swittk/StringSearchOnce/tree/research/fuzzy-routing-20261129),
  which remain investigative and are not part of the feature PR.

The current production proposal is limited to optional fuzzy matching. Literal
long-text and full-text APIs remain investigative. The real-corpus full-text
follow-up reaches one million passages without application-specific language
branches, but resident dictionary/metadata memory and query tails remain material
limits. Its spill builder and touched-score accumulator are useful retained
components, not a claim that the full prototype is ready for production.

## Coverage and decisions

| Level | Implemented comparisons | Candidate to retain |
| --- | --- | --- |
| 0 — Ordinary control | Released engine, actual index-file and memory adapters, fresh/warm readers, 10k/100k/1m catalog rows | Preserve the existing contract and keep this control |
| 1 — Basic typo tolerance | Levenshtein and OSA transpositions; radii 0/1/2; scan, native lexicon traversal, unsafe gram control, recall-safe grams, deletion dictionaries | Native traversal when avoiding extra index storage; optional packed trie when predictable dictionary navigation matters |
| 2 — Advanced fuzzy matching | Whole names/tokens, prefix, infix, multiword total budgets, final-token prefix, adaptive policies, Map/packed tries, routing hybrids, activation policies | Packed/native/gram hybrid chosen by scope; ordinary-first underfilled fallback remains a policy candidate |
| 3 — Multilingual correctness | Strict NFC/lowercase policy, Latin accents, narrow Thai sara-am equivalence, NFKC, full case folding, code-point/grapheme edits, source covers | Strict default, explicit optional profiles, source covers after retrieval |
| 4 — Literal long text | Whole bodies, paragraphs, overlapping windows, bounded anchors, word projection, document grams, character positions | Dedicated document grams for literal coverage; native wrappers remain lower-integration-cost alternatives |
| 5 — Full text | Frequencies, per-field token positions, positions-first matching, packed readers, heap selection, chunked building, Thai segmentation, weighted BM25, phrase/proximity, typo expansion; actual SQLite FTS5 and Lucene comparisons | Separate segmented positional index with packed readers; keep established engines as serious alternatives |
| 6 — Integration architecture | Shared storage/codecs, normalization ownership, source admission, ranking/cursor distinctions, generation/update and work-budget contracts | Share machinery whose meaning agrees; keep retrieval semantics explicit |

Keyboard-neighbor edits, wrong-layout correction, transliteration and phonetic
matching were outside the agreed scope. The matrix is a bounded investigation
of the agreed levels, not a claim to enumerate every possible search algorithm.

Detailed reports:

- [Fuzzy candidates and measurements](fuzzy/README.md)
- [Unicode contracts and conformance](unicode/README.md)
- [Literal long-text results](longtext/README.md)
- [Full-text semantics and reproduction](fulltext/README.md)
- [Full-text measurements and established-engine comparisons](fulltext/FINDINGS.md)
- [Integration architecture and remaining work](ARCHITECTURE.md)

## Reproduce the checks

Use the repository's Node version and build before running the research suite:

~~~sh
npm ci --ignore-scripts
npm run check
node research/advanced/verify-all.mjs
~~~

The combined runner invokes independent fuzzy, boundary, Unicode, literal-text,
exhaustive-literal and full-text verifiers. It stops on a failed child and prints
one JSON report. The individual directories document their benchmark commands.
Generated outputs belong outside the checkout.

Official Unicode conformance data is optional and is not vendored or downloaded
by the runner. Supply version-matched NormalizationTest.txt,
GraphemeBreakTest.txt and CaseFolding.txt as described in the Unicode README:

~~~sh
SEARCH_RESEARCH_UCD=/path/to/version-matched-ucd node research/advanced/verify-all.mjs
~~~

Without that environment variable, the fixture checks still run, but the report
does not establish a new official-data conformance run.

## Level 0: ordinary control

`baseline.mjs` uses the repository's existing generated catalog fixture and
released public API. Each adapter/state has 75 samples: 15 queries, repeated
five times. The warm phase uses a separate reader explicitly primed with every
query. Source callbacks use a resident Map; the file variant performs actual
index-file reads.

~~~sh
node --expose-gc research/advanced/baseline.mjs 10000
node --expose-gc research/advanced/baseline.mjs 100000
node --max-old-space-size=8192 --expose-gc research/advanced/baseline.mjs 1000000
~~~

Final Node 20.11.1 measurements:

| Rows | Compressed page MB | Build seconds | File fresh p50 / p95 ms | File warm p50 / p95 ms |
| ---: | ---: | ---: | ---: | ---: |
| 10,000 | 0.169 | 0.44 | 4.48 / 7.49 | 0.162 / 0.384 |
| 100,000 | 1.419 | 3.33 | 4.05 / 6.80 | 0.094 / 0.618 |
| 1,000,000 | 7.194 | 30.90 | 6.20 / 14.99 | 0.102 / 0.652 |

Page bytes exclude the small resident manifest. Warm memory-adapter medians
were 0.106, 0.116 and 0.170 ms respectively. All warm samples read zero index
pages in this finite-vocabulary control. Mean source rows were eight per query.

These are baseline observations, not general million-row latency guarantees.
The title vocabulary repeats on a finite cycle. The fuzzy fixture has a much
higher-cardinality dictionary, while literal and full-text fixtures have
different document lengths. Row count alone does not make their timing or
storage ratios comparable.

## Levels 1–2: typo tolerance

The packed trie is the strongest optional acceleration candidate in the measured
whole-name/token profile. At 100k rows it adds 3.17 MB compressed / 11.03 MB
of typed payload to the 3.83 MB native index. Warm p50/p95 changes from
0.92/6.27 ms for the native hybrid to 0.16/1.15 ms for the packed hybrid.
New-reader p50/p95 changes from 56.33/215.52 to 1.96/7.09 ms; the sidecar remains
resident in those query measurements, and startup is measured separately.

The million-row selected-query probe shows why this helps. The native hybrid's
warm p50/p95 is 78.04/791.35 ms, versus 0.246/195.32 ms for the packed hybrid.
A rare typo can otherwise reread 58 lexicon pages to verify one source.
The optional sidecar is 15.81 MB compressed / 68.63 MB typed at this scale.

This does not solve broad fuzzy queries. Both routes report six incomplete
instances out of 28 per reader state in the million-row probe. Infix also needs
different routing: pure trie traversal was slower than safe grams plus fallback
in the selected 100k profile. A source verifier removes false candidates but
cannot restore candidates excluded by an unsafe gram rule or exhausted budget.

The Map trie and deletion buckets remain useful controls, but their resident
heap cost is large. The unsafe shared-gram control demonstrably omits valid
transpositions. A recall-safe fallback is necessary when an edit bound permits
zero shared grams.

Underfilled activation preserves ordinary results first and recovered two more
synthetic intended top-ten results than empty-only activation (63/75 versus
61/75), at additional source work. This supports further evaluation, not a
universal relevance default.

Large fuzzy timings belong to original investigative commits `21fdf12` and
`d34006b`. The later `3ee17ba` replaces recursion with explicit frames for valid
very long names. The integrated equivalents are `2e431db`, `500733b` and
`3b921db`. A focused old/new comparison preserves candidates, caps and state
counts with no material common-route slowdown; it is not a rerun of the large
study. The original investigative branch is retained for provenance.

## Level 3: multilingual behavior

The investigation supports explicit equivalence policies. Global mark removal
loses meaningful Thai vowels and tones. NFKC and Latin accent folding also merge
distinctions that some applications need. The narrow Thai sara-am profile is
more conservative, but remains an opt-in matching policy.

Full case folding changes the existing lowercase contract and needs a pinned
table. Code-point and grapheme edit distances are different metrics. In the
generated mixed-script workload, grapheme segmentation was about 2.00 seconds
per 100k fields versus 27.70 ms for code-point segmentation. It is not an
invisible replacement for existing fuzzy edit units.

Original-source covers are useful for snippets. Mapping 10k fields took about
504 ms in the strict profile, so the recommended placement is after retrieval.
A normalized match may cover a whole original grapheme; source offsets are
UTF-16 while matching positions are normalized code points.

## Level 4: contiguous long text

At 100k documents / 204.47 MB of source text:

| Candidate | Index MB | Warm p50 / p95 ms | Incomplete samples per state |
| --- | ---: | ---: | ---: |
| Native complete bodies | 35.92 | 3.23 / 2042.38 | 3/48 |
| Native 512-point windows plus bounded anchor | 80.66 | 2.58 / 1228.00 | 3/48 |
| Native word projection | 20.02 | 5.12 / 2609.37 | 3/48 |
| Dedicated document grams, 2,048-document chunks | 19.14 | 1.30 / 173.84 | 0/48 |

The dedicated gram index retains local literal structure, including spaces and
line breaks. Native all-word nomination can produce thousands of candidates
whose words occur in unrelated places. Full current-source verification is
required in either route.

A real mixed-language boundary query has one matching document; native routes
exhaust their source or cursor budgets before finding it. The gram candidate
completes every query in this profile. Its drawback is build cost: 207.18 seconds
and about 5.59 GiB peak process RSS, including corpus and harness. A bounded
builder remains necessary before general large-corpus integration.

At 10k, adding character positions reduces mean source fetches from 16.5 to 6.3
but grows the index from 2.04 MB to 18.10 MB without improving the warm tail.
That may be worthwhile with expensive source access; it is not the default
supported by this local file-adapter profile.

These timings measure time to any ten eligible literal matches. Native and
custom candidate order differs; complete matching sets are checked separately.
The million-document long-text build and 100k character-position build were
not run. Their preceding memory/storage results are documented instead of
extrapolated as successful qualifications.

## Level 5: actual full-text indexing

Full text needs an analyzer, term frequencies, document lengths and usually
token positions. The prototype implements weighted-TF BM25, per-field phrases,
ordered total-gap proximity and optional typo expansion. It is not full BM25F.

At 100k documents, frequency-only indexing occupies 1.42 MB and positional
indexing 3.54 MB. For an absent reversed phrase, frequency-only nomination
fetches 100,000 sources and takes about 10.81 seconds warm. Positions reject it
before source access; the packed/heap reader takes about 52.89 ms.

On identical positional bytes and ordered results, object postings give a warm
p50/p95 of 29.33/555.85 ms. Packed arrays with sorting give 18.94/88.04 ms;
packed arrays with heap selection give 15.85/66.88 ms. Heap selection does not
win every fresh-reader median, so both remain candidates.

A chunk-flush builder completes one million documents / 46.04 million tokens
in 151.54 seconds, with a 34.08 MB index and about 3.07 GiB peak process RSS,
including the resident fixture. Warm p50/p95 is 240.19/1183.25 ms. Broad terms
decode two million postings and outgrow the 4 MiB retained cache; chunking the
build does not remove that query-work limit.

SQLite FTS5 and Lucene were actually executed at 10k and 100k, plus a longer
10k-document profile. Lucene is faster on important measured cases: at 100k its
warm p50/p95 is 6.98/16.66 ms with a 7.03 MB index, compared with the prototype's
15.85/66.88 ms and 3.54 MB. These pipelines differ in source revalidation,
scoring, supported operators, durability and ID accounting. The full report
records those differences. No general superiority claim is supported.

Unspaced Thai and mixed-script examples require segmentation; whitespace
tokenization and the raw SQLite control miss the intended matches. All corpus
statistics are snapshot values. Rechecking current sources removes stale
nonmatches but does not discover newly introduced text or update relevance.

## Verification and limits of the evidence

The final integrated suite covers:

- 36,450 independent fuzzy distance comparisons, 2,976 deletion pairs and
  2,494 candidate searches, plus source/rank/budget and deep-name regressions.
- 3,072 generated edit attempts, 6,120 gram-bound checks and 128 trie comparisons.
- Official Unicode data and original-source covers under version-matched runtimes.
- 468 literal reader/oracle searches, 10,050 overlap checks and 1,032 exhaustive
  custom searches over 1,223 documents.
- 1,179 full-text oracle comparisons, including repeated terms, field boundaries,
  positions above 65,535, a 300-token gap, persisted page reopening and source eligibility.

Independent reviews found and resolved a valid long-name recursion failure,
native query-boundary/cap cases and a replacement-anchor coverage error. These
are preserved as regressions. The ordinary package check also passes all 77 tests.

The final combined gates passed on Node 20.11.1, 22.22.1 and 24.14.1. Official data
matches Unicode 15.0 for the first runtime and 17.0 for the latter two. Runtime
and data hashes are recorded in the generated reports.

All timing corpora are synthetic. Repeated templates and fixed vocabularies
favor compression; synthetic intent labels do not establish human relevance.
Fresh-reader means library caches are reset, not that OS caches or hardware are
cold. The machine was not reserved from unrelated activity. Sample counts are
exploratory, and costs from different fixtures should not be divided into
cross-family speedup ratios.

The research identifies concrete next implementations and their constraints.
Production work still includes bounded builds and caches, streaming top-k,
generation-bound pagination, cancellation, live updates, representative
relevance evaluation and an explicit public API. See
[the architecture decisions](ARCHITECTURE.md) before promoting a prototype.
