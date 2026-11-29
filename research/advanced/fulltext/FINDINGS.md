# Full-text investigation findings

## Decision

A separate token index is justified when the feature means ranked word search, phrases, field weights or ordered proximity. The useful prototype combines a segmented analyzer, compressed positional pages and a typed-array reader. Heap selection is an optional improvement for broad top-k queries; it did not win every fresh-reader median. Keep frequency-only indexing as a word-search baseline and avoid making phrase verification its default purpose.

This remains research code outside the public package API. It does not establish production readiness or a general advantage over established full-text engines.

## What was executed

The generated English/Thai/mixed corpus includes varied lengths, multiple topics, a 4,169-term vocabulary, reversed phrases, repeated words, common terms and absent terms. The main profile has 100,000 documents, 4,603,956 tokens and 46,179,253 UTF-8 source-text bytes. A longer profile has 10,000 documents, 3,780,437 tokens and 39,797,688 source-text bytes. The latter is about 378 tokens per document, so it still does not model books or every language. Repeated synthetic topic templates favor compression and keep the vocabulary fixed as document count rises; these byte ratios should not be extrapolated to diverse real documents.

The Node 20.11.1 run uses ICU 73.2 and Unicode 15.0. The independent verifier also passes on Node 22.22.1 and 24.14.1, whose ICU/Unicode versions differ. Exact tokenization outside the tested fixtures is not promised across these runtimes.

Each timing profile contains twelve distinct query cases, one fresh-reader sample per case and three repeated warm samples. These are exploratory case-mixture percentiles, not a statistically qualified service-level latency distribution. Real file adapters read compressed pages and sources. A fresh reader clears decoded blocks; the OS cache remains uncontrolled. Source documents, offsets and generation metadata remain resident in the harness. Peak RSS includes that harness.

## Retrieval and reader choices

At 100,000 documents, frequency-only indexing occupies **1,421,196 bytes**, including compressed metadata. Positional indexing occupies **3,537,102 bytes**. The extra positions prevent common-term phrase negatives from fetching almost the whole corpus:

| Query case | Frequency-only source reads | Positional source reads | Frequency-only warm median | Packed + heap warm median |
|---|---:|---:|---:|---:|
| Positive common phrase | 1,776 | 16 | 324.28 ms | 49.90 ms |
| Reversed common phrase, absent | 100,000 | 0 | 10,813.85 ms | 52.89 ms |
| Repeated-token phrase, absent | 94,280 | 0 | 10,232.88 ms | 36.52 ms |
| Thai word | 16 | 16 | 5.08 ms | 3.50 ms |

The matched reader comparison uses exactly the same positional bytes and yields identical ordered IDs, completeness flags and source-read counts in every saved sample:

| Reader | Fresh p50 / p95 | Warm p50 / p95 | Total compressed page bytes in warm samples |
|---|---:|---:|---:|
| Object postings | 47.47 / 521.77 ms | 29.33 / 555.85 ms | 2,041,476 |
| Packed arrays + sort | 17.45 / 168.44 ms | 18.94 / 88.04 ms | 273,739 |
| Packed arrays + heap | 35.29 / 139.71 ms | 15.85 / 66.88 ms | 273,739 |

The packed representation reduces allocation and keeps more postings within the same nominal cache budget. Heap selection improves the warm tail but regresses the fresh median against packed sorting. Position checks before scoring also show a selectivity tradeoff: selective phrases benefit, while broad proximity matches can add work. These options should stay workload choices.

Whitespace tokenization and SQLite's raw unicode61 profile miss the unspaced Thai word/multiple-word and mixed-language fixtures. The segmented profiles retrieve them. This is a coverage failure, so the very short failed-query latency is not a speed improvement.

## Established engines are serious baselines

| 100,000-document implementation | Index bytes, excluding source text | Fresh p50 / p95 | Warm p50 / p95 |
|---|---:|---:|---:|
| Prototype packed + heap | 3,537,102 | 35.29 / 139.71 ms | 15.85 / 66.88 ms |
| SQLite FTS5 3.37.2, segmented | 24,674,304 | 11.06 / 112.30 ms | 10.49 / 112.33 ms |
| Lucene 9.12.0, segmented | 7,028,633 | 12.74 / 60.30 ms | 6.98 / 16.66 ms |

These columns describe different query pipelines. The prototype rechecks current application sources; the comparators return immutable snapshot matches. SQLite has eleven query cases because this comparator has no typo query, and its NEAR is unordered. Lucene uses ordered proximity but field-local BM25 normalization and query boosts. SQLite has clamped IDF and integer rowids, with no general external-ID mapping counted; Lucene and the prototype include source IDs. Scores are not numerically interchangeable. Lucene reader-open time is recorded separately and excluded from these query timings; the JavaScript reader already has resident generation metadata.

Segmented SQLite builds in 1.42 seconds and Lucene in 1.85 seconds for this profile, **excluding the shared segmentation pass**. The initial JavaScript positional build takes about 15 seconds including segmentation. SQLite and JavaScript omit fsync; Lucene uses its normal durable commit. These build times therefore do not measure identical work.

On the longer profile, the prototype uses 2,829,674 index bytes, compared with SQLite's 14,032,896 and Lucene's 4,680,477. Warm p95 is respectively 28.17, 10.58 and 14.61 ms. The prototype's smaller compressed index is useful evidence; both established engines remain faster on important tested cases, with richer mature implementations behind them.

## Correctness and ranking limits

All **1,179 oracle comparisons** pass on Node 20, 22 and 24, including token positions above 65,535 and a 300-token gap. The verifier checks independent source-scan matching, recursive token-window phrase/proximity truth and independently calculated weighted-TF BM25 scores. Repeated terms require separate positions, and phrases cannot cross title/body boundaries. Zero field weight changes relevance, not admission. Separate checks cover typo alternatives, score ties, cache accounting, persisted pages and deleted/denied/stale rows before the limit.

The synthetic topic labels produce P@10 and NDCG@10 of 1 on the six labeled 100,000-document queries. Their construction makes this an easy retrieval smoke test, not evidence of real-world relevance quality. A curated external query/judgment set is still required to choose ranking parameters, field normalization, stemming or language-specific behavior.

Snapshot source revalidation suppresses stale nonmatches, but newly matching text and live score/statistic changes require rebuilding or an overlay. Optional vocabulary expansion and candidate budgets explicitly report incomplete results when capped. No keyboard, phonetic or transliteration expansion was added.

## Scale boundary

The initial positional builder reaches about **1.3 GiB peak RSS at 100,000 documents**, including the harness. Its whole posting-object map was not naively run at one million. The chunk-flush builder retains at most 256 pending document rows per term and copies compressed pages out of oversized compressor output slabs. It preserves posting bytes, with slightly different compressed metadata due to interleaved page numbers. It is not a globally bounded external-memory builder.

The selected packed/heap reader with this builder completed both scale probes:

| Documents | Index bytes including metadata | Build time | Peak process RSS | Fresh p50 / p95 | Warm p50 / p95 |
|---:|---:|---:|---:|---:|---:|
| 100,000 | 3,538,682 | 14.30 s | 864.5 MiB | 10.57 / 155.60 ms | 10.51 / 68.53 ms |
| 1,000,000 | 34,082,718 | 151.54 s | 3,147.9 MiB | 231.32 / 1,237.87 ms | 240.19 / 1,183.25 ms |

The 100k probe has exactly the same corpus fingerprint, ordered IDs, completeness flags and source-read counts as the prior packed/heap run. Its timing is a separate exploratory run, not a controlled attribution of every latency change to the builder. Pending posting rows still reach 860,234 at 100k and 1,021,400 at one million across the fixed vocabulary. A growing dictionary or a very long individual document can increase memory further.

The million-document corpus contains 46,043,858 tokens and 461,825,722 source-text bytes, still with only 4,169 unique terms. The harness already uses about 1.07 GiB RSS before building. All measured requests report complete coverage; the common phrase retains the fixture's independently calculable 1,004 matches before limiting, and reversed/repeated negative phrases fetch no sources. This is a scale smoke check, not an exhaustive million-row ranking oracle or an established-engine comparison at that size.

The million-row timings expose the next limit: common two-term queries read 7,814 compressed pages and decode two million postings. The 4 MiB decoded cache cannot retain that active working set, so warm queries reread most pages; the 36 warm samples read 24,232,294 compressed page bytes. Broad phrase/proximity requests remain around a second, despite fetching only 16 sources for a positive top-ten result. The successful build does not make this a low-latency million-document service.

The packed query path still allocates **21 bytes per document** of dense scratch arrays before candidate objects, active postings, metadata and the cache. It loads and scores every nominated posting. Heap selection avoids sorting all candidates but still materializes them. A production design needs measured bounds on vocabulary, document size and concurrent queries; source eligibility semantics; atomic generation publication and migration; a streaming page sink; and a comparison of sparse accumulators or block-max top-k skipping. These are explicit boundaries rather than claims that the current prototype scales without limit.
