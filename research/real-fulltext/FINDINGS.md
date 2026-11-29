# Real-corpus findings

The strongest measured JavaScript research candidate combines globally budgeted raw-run spill construction with the touched-score reader. It completes the full Thai relevance gate and one million diverse mixed-language passages. **At one million passages, the positional index occupies 217.0 MB on disk and its fresh reader retains 937.8 MB of RSS after GC, before queries.** The whole vocabulary and metadata remain the main memory limit. Word and character analyzers retain different measured tradeoffs; no new production FTS API is qualified here.

## Complete Thai baseline

The first complete-corpus gate uses all 542,166 MIRACL Thai passages and all 733 development queries. Every one of the 7,573 judgments is present, including all 1,343 positive judgments. It uses the pinned corpus and topics revisions described in [README.md](README.md).

The generic analyzer requested `und`, resolved to `en-US`, and records ICU 73.2 / Unicode 15.0. It supplies 46,604,182 tokens and 328,726 distinct terms. This is about 79 times the vocabulary of the earlier synthetic profile. No language labels enter the index or query scorer; ICU still supplies its normal dictionary-based script support.

| Measure | Existing packed frequency baseline |
|---|---:|
| Source title/body UTF-8 bytes | 539,067,443 |
| Compressed posting bytes | 53,149,170 |
| Compressed metadata bytes | 5,227,929 |
| Total index bytes | 58,377,099 |
| Posting pages | 437,532 |
| Index-only build time | 60.14 s |
| Build peak process RSS | 2,330,228 KiB (2.22 GiB) |
| Maximum pending posting rows | 3,190,530 |
| nDCG@10 | 0.454840 |
| Recall@100 | 0.875533 |
| MRR@10 | 0.450512 |
| Incomplete queries | 0 / 733 |
| Zero-hit queries | 0 / 733 |
| Sequential shared-reader p50 / p95 | 147.53 / 336.91 ms |

Natural queries use OR BM25, positive IDF, k1=1.2, b=0.75, equal title/body weights, unique query terms and total document length. The evaluator includes every query and treats unjudged results as zero gain. About 66.75% of top-ten positions are unjudged, so these are pooled-judgment benchmark scores rather than complete human judgments of every returned passage.

The index stores frequencies, not token positions. Its bytes must not be presented as feature-equivalent to a positional comparator. Index-only build timing excludes the shared token export. Query timing includes current-source file reads and token verification. The OS cache remains uncontrolled, and a shared-reader query sequence is not a physical-cold test.

## Concrete next limits

The baseline decodes 424,705,298 postings across 733 queries: about 579,407 per query. It nominates about 321,376 documents per query and reads 445,390,335 compressed posting bytes overall. On this unchanged source snapshot, each top-100 query fetches 128 source rows because the source batch is 32, and token-verifies the first 100 successful rows.

The previous per-term buffer cap does not bound total pending rare-term rows; the real vocabulary makes that limitation measurable. A global spill/merge budget is therefore a build candidate. For queries, touched accumulators, compact rank selection and safe posting/block skipping can target measured work. Any score threshold used to prune must be justified by already source-eligible results, and optimized results must match this retained baseline before claiming a win.

Fresh-process reader retention and exact-token SQLite/Lucene comparisons are measured separately. Build high-water RSS and post-query garbage are not presented as the resident serving footprint. Sampled multilingual pools remain distinct from this complete Thai corpus and retain their original relevant denominators. MIRACL judgments are monolingual: cross-language mixed-index hits are unjudged, so mixed metrics describe a restricted-judgment task rather than official benchmark quality.

## Qualified next candidates

`spill.mjs` flushes a global pending posting-row budget rather than retaining an independent unfinished chunk for every term. Bounded fan-in merges restore term/document order and stream final pages directly to disk. The pending-position budget can be exceeded by one entry; one source document, the document IDs/lengths, final lexicon, and metadata serialization remain outside that cap. Forced small-budget, multi-pass checks reproduce the original per-term compressed pages exactly. On the complete Thai corpus, compressed-run spill took 170.67 s versus 60.14 s for the old builder, with peak RSS 476,612 KiB (465.44 MiB) versus 2,330,228 KiB. Its pending row maximum was exactly 250,000. It used 125 initial runs, two merge passes and 181,696,326 temporary bytes written and read. Final posting bytes were exactly 53,149,170; metadata was 5,152,034 bytes. One observed document contained 8,289 tokens and 1,119 unique terms. This is a measured memory/time tradeoff, not a fixed-total-memory guarantee. The raw-varint temporary-run control completed in 86.30 s with 427,428 KiB peak RSS (417.41 MiB). It wrote and read 262,372,562 temporary bytes. Both final compressed files are SHA256-identical to the compressed-run build, so the time improvement changes temporary storage work without changing the resulting index.

`touched.mjs` specializes exact OR queries with reusable scores/epochs and an ordinal heap. It scores the same postings, preserves source-verification eligibility and rank budgets, and avoids one object per nominated document. It retains 12 bytes per document in score/epoch arrays; candidate ordinals and active decoded postings are additional. Other modes, typo expansion, and overlapping calls use the qualified general reader. Small independent scans and baseline comparisons cover ties, zero field weights, current-source removal/edits, epoch wrap, and overlapping requests. All 733 Thai result lists, floating-point scores and completeness flags match the saved baseline exactly. The fresh query-only touched process measured 93.58/246.58 ms p50/p95, with 421,480 KiB peak RSS. A fresh query-only packed control on the identical spill index subsequently measured 153.12/337.80 ms p50/p95 and 538,704 KiB peak RSS; all 733 result lists, scores and completeness flags again matched. Both readers used a 4 MiB posting cache, the same query order and the same current-source policy. This isolates the reader improvement from the initial builder heap history, while retaining the uncontrolled-OS-cache and shared-host caveats.

## Reader retention and additional controls

A fresh process opened the existing Thai frequency index and then performed two explicit GCs before its first query. It retained 226,418,688 bytes RSS and 89,549,968 bytes JS heap, with an empty posting cache; process peak RSS during metadata loading was 290,304 KiB. Source offset tables, query scratch, fetched source records and retained benchmark outputs are excluded from this particular measurement. The touched process after the full sweep and explicit GC retained 373,682,176 bytes RSS and 105,227,816 bytes JS heap; that measurement includes source offsets, reusable score/epoch arrays, cache and benchmark outputs.

The sparse Map control avoids document-sized scratch arrays but allocates an entry per nominated document. The WAND control keeps only source-verified top-k hits and computes exact per-term maxima from the same floating-point scorer. Pivot bounds add term maxima in original query order, preserving monotone floating-point upper bounds and cutoff ties. The block-range variant can also skip a document interval bounded by the current posting blocks. Both controls currently load every query posting page; they qualify scoring-work skipping, not storage-I/O skipping. Initial bound construction is timed and counted; cached term/block bounds are additional to the posting-cache budget. Finite rank budgets and unsupported query contracts use the general reader.

Small tests now cover 1,416 comparisons, including forced raw/compressed multi-stage spill equivalence and source-filtered WAND results. `probe-generations.mjs` additionally derives phrase, ordered-gap, reversal, repeated-token and field-boundary queries from real input text, checks two independently rebuilt generations against source-scan oracles, and checks pinned-old-generation source eligibility. These are capability tests, not new human relevance labels or an incremental update API.

An explicit immutable-snapshot query control omits current-source callbacks so engine retrieval can be compared on the same broad pipeline as the external engines. It rejects a simultaneous source filter and requires positions for snapshot phrase/proximity semantics. This mode is reported separately from source-verified queries; its top-k threshold relies on the immutable-snapshot eligibility contract.

## Measured controls that did not win

The following screening runs use the same first 25 complete-Thai queries, with fresh processes and identical index bytes. Every ID, score and completeness flag matches the saved reference. They are screening results, not 733-query performance estimates. The first 25 queries are broader than the whole set: they visit about 728,353 postings per query, versus 579,407 over all 733.

| Reader / source policy / result limit | p50 (ms) | p95 (ms) | Mean source records fetched |
|---|---:|---:|---:|
| Packed / current / 100 | 188.93 | 405.42 | 128 |
| Touched / current / 100 | 119.46 | 282.23 | 128 |
| Sparse Map / current / 100 | 229.11 | 533.46 | 128 |
| WAND / current / 100 | 363.86 | 697.26 | 1,023.92 |
| Block-range WAND / current / 100 | 353.12 | 749.94 | 1,023.92 |
| Touched / immutable snapshot / 100 | 97.31 | 240.34 | 0 |
| WAND / immutable snapshot / 100 | 165.83 | 495.63 | 0 |
| Block-range WAND / immutable snapshot / 100 | 157.73 | 532.74 | 0 |
| Touched / current / 10 | 95.30 | 207.42 | 32 |
| WAND / current / 10 | 137.54 | 502.84 | 229.16 |
| Block-range WAND / current / 10 | 146.22 | 518.53 | 229.16 |

The sparse Map pays for hundreds of thousands of hash entries on these broad queries; its pilot peak RSS was 695,648 KiB. WAND reduces scored candidate documents from roughly 360,925 to 12,787 per query at top-100, but performs about 174,837 seeks and fetches eight times as many source rows. First-use bound construction adds another 275,843 scored postings per query across this short sequence. The snapshot controls show that cursor/pivot overhead also matters even when source checks are removed. Block-range skipping rejects additional intervals but does not overcome that overhead. These implementations therefore remain correctness-qualified negative controls; this does not establish that optimized WAND designs generally lose.

The top-ten controls match the corresponding baseline prefixes. Reports below 100 results name their truncated recall `recallAtRetrievedLimit`, avoiding a claim to full Recall@100.

## Real-text positional and generation evidence

The first real-text capability cohort used 1,000 hash-ordered mixed passages and 173 derived phrase, ordered-gap, reversal, repetition, field-boundary and OR requests. Two complete generations were checked: the second has 994 documents after controlled deletions, insertions and field edits. Both frequency-plus-source-verification and stored-position readers agree with independent source-scan oracles. Another 90 checks cover pinned-old-generation source eligibility across packed, WAND and block-range readers.

In that first cohort, positions increased index bytes from 365,325 to 436,480, while rejecting 1,376 candidates before source fetch and reducing fetched source records from 3,906 to 2,530. After updates, the corresponding counts were 3,889 versus 2,526. These callbacks are memory-backed capability probes; the counts do not imply measured disk latency savings. The initial probe source rows covered four languages despite all six being present in the selected corpus. The final probe runner balances evaluation-sidecar language quotas and interleaves the cohort to strengthen query-source coverage; language labels still never enter index records.

The updates are full generation rebuilds. No incremental merge service, concurrent publication protocol or crash-durable update transaction is claimed. Snapshot BM25 statistics and cached bounds remain fixed for a pinned generation; newly indexed terms and documents become discoverable through the rebuilt generation.

## Comparison boundaries

[COMPARATOR_FINDINGS.md](COMPARATOR_FINDINGS.md) records the complete SQLite and Lucene same-token controls, exact-token adapter checks, scorer differences, transport costs and field-position differences. Those engines measure immutable-snapshot retrieval. Their quality scores and runtime versions are not presented as official MIRACL leaderboard results.

The JavaScript build measurements include JSON-token input, final file writes and close, but no `fsync` or directory sync. SQLite uses its recorded FULL transaction/optimize/commit pipeline; Lucene includes its recorded merge and commit pipeline, with transport preparation listed separately. This limits raw build-time comparisons.

Mixed 10k/100k/1m profiles are judgment-enriched subsets of six complete input corpora. The 10k mixture is heavily enriched: 6,360 documents were added beyond the un-enriched bottom quotas; the corresponding counts are 6,326 and 5,764 at 100k and 1m. All 600 selected queries retain every judged positive and negative. Cross-language hits remain unjudged by MIRACL, and the smaller candidate pools make relevance easier. Complete Thai remains the primary full-corpus relevance anchor.

## Six-language scale and analyzer results

The mixed runs use Node 20.11.1 / ICU 73.2 / Unicode 15.0. Spill and query processes use explicit GC and a 6 GiB old-space ceiling. RSS figures describe these measured processes and do not establish minimum-memory requirements.

Each row below uses the same deterministic six-language selection at its scale, a generic persisted analyzer, stored per-field positions, raw-varint temporary runs, and one complete 600-query OR BM25 sweep with current-source verification. MB denotes decimal bytes; MiB denotes binary memory units. There is no language routing or per-language scoring configuration.

| Documents / analyzer | Tokens | Vocabulary | Index MB | Analyzer export s | Index build s | Build peak RSS MiB |
|---|---:|---:|---:|---:|---:|---:|
| 10,000 / word | 949,729 | 145,902 | 4.67 | 2.66 | 7.48 | 484.1 |
| 100,000 / word | 6,735,007 | 551,992 | 27.28 | 17.20 | 39.67 | 648.0 |
| 1,000,000 / word | 64,616,338 | 2,195,630 | 217.02 | 167.20 | 363.06 | 1683.8 |
| 10,000 / character | 2,761,540 | 156,313 | 8.74 | 0.73 | 10.33 | 527.3 |
| 100,000 / character | 19,087,193 | 594,848 | 55.34 | 4.77 | 71.61 | 557.2 |

| Documents / analyzer | nDCG@10 | Recall@100 | MRR@10 | p50 / p95 ms | Query-process peak RSS MiB |
|---|---:|---:|---:|---:|---:|
| 10,000 / word | 0.605797 | 0.946028 | 0.577722 | 25.71 / 38.33 | 169.5 |
| 100,000 / word | 0.561335 | 0.905905 | 0.551826 | 20.31 / 34.34 | 323.8 |
| 1,000,000 / word | 0.486025 | 0.831020 | 0.490115 | 44.21 / 454.06 | 1442.1 |
| 10,000 / character | 0.618050 | 0.973750 | 0.600048 | 12.52 / 37.46 | 218.4 |
| 100,000 / character | 0.575927 | 0.938583 | 0.561650 | 14.86 / 131.73 | 372.9 |

Every scale/analyzer run includes all 600 selected queries, with zero incomplete and zero zero-hit queries. All original positive denominators remain intact. These are enriched mixed-corpus scores, not full-corpus MIRACL scores; the falling scores as the candidate pool grows do not represent a change of algorithm. Differences in passage lengths and returned records also prevent treating these few latency points as a controlled asymptotic scaling curve.

The 100k character control confirms a real tradeoff: its pooled nDCG and recall improve, largely through Korean, while English declines and tail latency increases. It remains a useful optional generic analyzer, with a larger positional index and slower build. This does not justify mandatory language detection or a universal character default. Character positions represent bigrams rather than words.

| Query language | Word 100k nDCG@10 | Character 100k nDCG@10 | Word 100k Recall@100 | Character 100k Recall@100 | Word 1m nDCG@10 | Word 1m Recall@100 |
|---|---:|---:|---:|---:|---:|---:|
| ar | 0.613834 | 0.606895 | 0.956333 | 0.939667 | 0.521464 | 0.860000 |
| en | 0.570851 | 0.514091 | 0.950265 | 0.893496 | 0.520604 | 0.890356 |
| ja | 0.627907 | 0.640917 | 0.996667 | 0.978333 | 0.569149 | 0.962500 |
| ko | 0.382653 | 0.553326 | 0.723833 | 0.977500 | 0.310835 | 0.602349 |
| th | 0.649748 | 0.632192 | 0.931667 | 0.942500 | 0.542301 | 0.879667 |
| zh | 0.523016 | 0.508140 | 0.876667 | 0.900000 | 0.451799 | 0.791250 |

**The million-document index occupies 217,024,975 bytes on disk, but its fresh reader retains 937,766,912 bytes of RSS (937.8 MB) after two explicit GCs, before any query or posting-cache fill.** Its retained JS heap is 476,300,696 bytes. Metadata loading peaks at 1,404,484 KiB. The posting buffers are globally capped at 250,000 rows, but the whole 2,195,630-term dictionary, document identities, page directory and metadata parsing are not memory-bounded. This is the main remaining scale limit, not hidden inside an index-byte figure.

The million-document builder observed at most 379,470 pending positions, a largest document of 3,476 tokens, and a largest single term/document entry of 242 positions. It used 189 initial runs, two merge passes, at most 32 open runs, and 799,561,499 temporary bytes written and read. Its source title/body text occupies 519,573,744 bytes. Analyzer token-length quantiles are 48 / 173 / 283 at p50/p95/p99; the vocabulary is real rather than a reused small template dictionary.

The final million-document top-ten pilot checks all 25 selected query results and exact scores against the prefixes of the corresponding top-100 sweep; all match. Its observed p50/p95 is 30.38/133.74 ms. The same 25-query top-100 subset measured 57.76/203.77 ms. This pilot contains 11 Arabic, 6 Thai, 3 Chinese, 3 Japanese and 2 Korean queries, with no English query. It is labeled a 25-query pilot, not a complete or balanced 600-query timing sweep.

### Balanced real-text capability receipt

The final 1,000-document fixture selects 166 or 167 rows per language using evaluation sidecars, then interleaves them. All six languages supply five probe source rows and 30 derived requests each. All 180 requests pass source-scan checks on both complete generations and both frequency/position formats, with another 90 pinned-generation eligibility checks across three readers. Labels remain outside the core.

| Generation | Frequency index bytes | Positional index bytes | Source records fetched: frequency / positions | Rejected before source fetch by positions |
|---|---:|---:|---:|---:|
| before | 426,440 | 499,002 | 2,084 / 1,547 | 537 |
| after | 421,612 | 491,722 | 2,087 / 1,546 | 541 |

These remain derived capability queries with independent mechanical oracles, not newly judged relevance data. Updates still use full generation rebuilds.

### Qualified outcome

The strongest measured JavaScript candidate is the globally budgeted raw-run spill builder plus the touched-score reader. Generic word and character analyzers expose different quality, build-size and tail-latency tradeoffs; both are retained. Sparse and these WAND/block-range implementations preserve exact results but lose on the measured broad-query controls. Stored positions reduce source admissions for actual phrase/proximity probes. A million diverse passages are executable, with substantial resident dictionary/metadata cost.

This supports continued full-text research as a separate indexing tier. It does not qualify a new production FTS API, an incremental update engine, a fixed-total-memory builder, or a general performance win over mature search engines. Resident lexicon design, lazy posting/block access, durable generation publication, real application eligibility policies and broader relevance validation remain concrete production gates.
