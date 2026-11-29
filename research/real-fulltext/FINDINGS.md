# Real-corpus findings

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

The baseline decodes 424,705,298 postings across 733 queries: about 579,407 per query. It nominates about 321,376 documents per query and reads 445,390,335 compressed posting bytes overall. Each successful top-100 query checks 128 source rows because the source batch is 32.

The previous per-term buffer cap does not bound total pending rare-term rows; the real vocabulary makes that limitation measurable. A global spill/merge budget is therefore a build candidate. For queries, touched accumulators, compact rank selection and safe posting/block skipping can target measured work. Any score threshold used to prune must be justified by already source-eligible results, and optimized results must match this retained baseline before claiming a win.

A fresh-process reader-retention measurement and the exact-token SQLite/Lucene comparisons are separate stages. Build high-water RSS and post-query garbage are not presented as the resident serving footprint. Sampled multilingual pools remain distinct from this complete Thai corpus and retain their original relevant denominators. MIRACL judgments are monolingual: cross-language mixed-index hits are unjudged, so mixed metrics describe a restricted-judgment task rather than official benchmark quality.

## Qualified next candidates

`spill.mjs` flushes a global pending posting-row budget rather than retaining an independent unfinished chunk for every term. Bounded fan-in merges restore term/document order and stream final pages directly to disk. The pending-position budget can be exceeded by one entry; one source document, the document IDs/lengths, final lexicon, and metadata serialization remain outside that cap. Forced small-budget, multi-pass checks reproduce the original per-term compressed pages exactly. Build measurements are pending.

`touched.mjs` specializes exact OR queries with reusable scores/epochs and an ordinal heap. It scores the same postings, preserves source-verification eligibility and rank budgets, and avoids one object per nominated document. It retains 12 bytes per document in score/epoch arrays; candidate ordinals and active decoded postings are additional. Other modes, typo expansion, and overlapping calls use the qualified general reader. Small independent scans and baseline comparisons cover ties, zero field weights, current-source removal/edits, epoch wrap, and overlapping requests. Real-corpus measurements are pending.
