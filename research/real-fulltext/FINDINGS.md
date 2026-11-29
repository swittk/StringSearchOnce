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

Fresh-process reader retention and exact-token SQLite/Lucene comparisons are measured separately. Build high-water RSS and post-query garbage are not presented as the resident serving footprint. Sampled multilingual pools remain distinct from this complete Thai corpus and retain their original relevant denominators. MIRACL judgments are monolingual: cross-language mixed-index hits are unjudged, so mixed metrics describe a restricted-judgment task rather than official benchmark quality.

## Qualified next candidates

`spill.mjs` flushes a global pending posting-row budget rather than retaining an independent unfinished chunk for every term. Bounded fan-in merges restore term/document order and stream final pages directly to disk. The pending-position budget can be exceeded by one entry; one source document, the document IDs/lengths, final lexicon, and metadata serialization remain outside that cap. Forced small-budget, multi-pass checks reproduce the original per-term compressed pages exactly. On the complete Thai corpus, compressed-run spill took 170.67 s versus 60.14 s for the old builder, with peak RSS 476,612 KiB (465.44 MiB) versus 2,330,228 KiB. Its pending row maximum was exactly 250,000. It used 125 initial runs, two merge passes and 181,696,326 temporary bytes written and read. Final posting bytes were exactly 53,149,170; metadata was 5,152,034 bytes. One observed document contained 8,289 tokens and 1,119 unique terms. This is a measured memory/time tradeoff, not a fixed-total-memory guarantee. The raw-varint temporary-run control completed in 86.30 s with 427,428 KiB peak RSS (417.41 MiB). It wrote and read 262,372,562 temporary bytes. Both final compressed files are SHA256-identical to the compressed-run build, so the time improvement changes temporary storage work without changing the resulting index.

`touched.mjs` specializes exact OR queries with reusable scores/epochs and an ordinal heap. It scores the same postings, preserves source-verification eligibility and rank budgets, and avoids one object per nominated document. It retains 12 bytes per document in score/epoch arrays; candidate ordinals and active decoded postings are additional. Other modes, typo expansion, and overlapping calls use the qualified general reader. Small independent scans and baseline comparisons cover ties, zero field weights, current-source removal/edits, epoch wrap, and overlapping requests. All 733 Thai result lists, floating-point scores and completeness flags match the saved baseline exactly. The fresh query-only touched process measured 93.58/246.58 ms p50/p95, with 421,480 KiB peak RSS. The initial packed measurement followed a build/GC in the same process, so a same-layout fresh query-only packed control is needed before treating that latency difference as an isolated reader effect.

## Reader retention and additional controls

A fresh process opened the existing Thai frequency index and then performed two explicit GCs before its first query. It retained 226,418,688 bytes RSS and 89,549,968 bytes JS heap, with an empty posting cache; process peak RSS during metadata loading was 290,304 KiB. Source offset tables, query scratch, fetched source records and retained benchmark outputs are excluded from this particular measurement. The touched process after the full sweep and explicit GC retained 373,682,176 bytes RSS and 105,227,816 bytes JS heap; that measurement includes source offsets, reusable score/epoch arrays, cache and benchmark outputs.

The sparse Map control avoids document-sized scratch arrays but allocates an entry per nominated document. The WAND control keeps only source-verified top-k hits and computes exact per-term maxima from the same floating-point scorer. Pivot bounds add term maxima in original query order, preserving monotone floating-point upper bounds and cutoff ties. The block-range variant can also skip a document interval bounded by the current posting blocks. Both controls currently load every query posting page; they qualify scoring-work skipping, not storage-I/O skipping. Initial bound construction is timed and counted; cached term/block bounds are additional to the posting-cache budget. Finite rank budgets and unsupported query contracts use the general reader.

Small tests now cover 1,416 comparisons, including forced raw/compressed multi-stage spill equivalence and source-filtered WAND results. `probe-generations.mjs` additionally derives phrase, ordered-gap, reversal, repeated-token and field-boundary queries from real input text, checks two independently rebuilt generations against source-scan oracles, and checks pinned-old-generation source eligibility. These are capability tests, not new human relevance labels or an incremental update API.

An explicit immutable-snapshot query control omits current-source callbacks so engine retrieval can be compared on the same broad pipeline as the external engines. It rejects a simultaneous source filter and requires positions for snapshot phrase/proximity semantics. This mode is reported separately from source-verified queries; its top-k threshold relies on the immutable-snapshot eligibility contract.
