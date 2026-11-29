# Full Thai exact-token comparator findings

The complete Thai gate compares the same saved analyzer tokens across the
JavaScript frequency baseline, SQLite FTS5 3.37.2, and Lucene 9.12.0. All 542,166
documents, 733 development queries, and 1,343 positive judgments are present.
This is a complete-corpus evaluation of these particular analyzer/scorer
configurations. It is not the official MIRACL baseline configuration.

See [COMPARATORS.md](COMPARATORS.md) for the adapter, query, scoring, and timing
contracts, and [FINDINGS.md](FINDINGS.md) for subsequent JavaScript reader and
builder controls.

## Shared input and qualification

The saved analyzer requested und and resolved to en-US under Node 20.11.1,
ICU 73.2, and Unicode 15.0. The engines consume its output directly: neither
SQLite unicode61 nor Lucene's configured analyzer retokenizes that output.
The three indexes contain 46,604,182 token occurrences and 328,726 vocabulary
terms. There are no empty-token documents or queries in this complete corpus.
The longest corpus token is 2,345 UTF-8 bytes, below both engine limits.

The source corpus revision is
d921ec7e349ce0d28daf30b2da9da5ee698bef0d and the topics revision is
5be20db9509754dadad47689368639fcec739c00. Input identity is retained by these hashes:

| Input | SHA-256 |
| --- | --- |
| Source documents | 65f3edb72d6d0abfe2198a8a9664c9cc4e8591dbfa8622bd470b36cdb567efa3 |
| Saved document tokens | 7b1cc52ba978943d4e1b2fb0007a4b7f95faceacf7dd2d468ecfb7cef5e05cb1 |
| Saved query tokens | c18324f5c71169a7489ff445271c21c33a629a796d5d1463bb85ab5bf27f7374 |

Generated adapter controls inspect actual indexed terms and positions for both
external engines. They cover punctuation, internal whitespace, Thai marks,
composed/decomposed strings, supplementary characters, and long terms. The
selected SQLite top-k query matches its joined reference for 104 query/cutoff
combinations, including cutoff ties. Its tokenizer accepts a 32,768-byte term
and rejects oversized document and query terms instead of silently truncating.
An independent Python metric implementation also matches all 3,665 nDCG,
recall, MRR, precision, and unjudged values in the saved JavaScript query results.

## Ranking quality

Every natural query contributes to each mean, including a query with no results
if one occurs. Relevance is binary, unjudged hits receive zero gain, and the
original positive counts supply recall and ideal-ranking denominators.

| Engine/configuration | nDCG@10 | Recall@100 | MRR@10 | Precision@10 | No-hit queries |
| --- | ---: | ---: | ---: | ---: | ---: |
| JavaScript frequency baseline | 0.454840 | 0.875533 | 0.450512 | 0.103956 | 0 |
| SQLite stock BM25 | 0.446093 | 0.873555 | 0.440131 | 0.102183 | 0 |
| Lucene stock BM25Similarity | 0.460716 | 0.880649 | 0.458829 | 0.104093 | 0 |

All three use natural OR over unique saved terms and equal title/body weights.
Their scorers differ: SQLite clamps nonpositive IDF, while Lucene uses quantized
length norms and floating-point scores. Exact cross-engine score or ranked-ID
equality is therefore not an acceptance criterion.

Against the JavaScript baseline, Lucene improves per-query nDCG@10 on
89 queries, declines on 41,
and ties on 603. The first result changes on
32 queries; mean top-100 set overlap is
97.80%. The mean nDCG difference is
+0.005876. These observations do not establish statistical
significance or superiority on another analyzer or corpus. Pooled judgments
leave many retrieved passages unjudged.

## Query latency and serving boundary

The following values come from one complete sequential shared-reader sweep per
engine. These are exploratory measurements with uncontrolled OS caches. Engine
versions, heaps/caches, returned IDs, scores, and process receipts were retained.

| Configuration | Source policy | Queries | p50 ms | p95 ms |
| --- | --- | ---: | ---: | ---: |
| Original JavaScript frequency baseline | Current-source reads and verification | 733 | 147.53 | 336.91 |
| SQLite materialized top-k | Immutable snapshot | 733 | 445.29 | 795.12 |
| Lucene combined field | Immutable snapshot | 733 | 4.86 | 14.49 |

The JavaScript row includes application source retrieval and verification;
external-engine rows do not. Later fresh-process and immutable-snapshot
JavaScript controls are reported separately in [FINDINGS.md](FINDINGS.md).
The original JavaScript sweep followed its build in the same process, while
external query phases used separate processes. This table cannot isolate
engine implementation, source verification, runtime warmup, and process state
into a single speedup factor.

SQLite uses a 16 MiB connection cache. Its selected query materializes the
score/rowid top-100 before joining the persistent ID map. The separate native
rank-stream control is exact on small fixtures but was not presumed faster:
in SQLite 3.37.2 that path internally sorts every match without LIMIT. Earlier
partial sweeps were discarded; only the completed selected-plan sweep appears
here. The selected plan also preserved exact scores/IDs for five natural-query
pilot comparisons with the original joined plan.

Lucene uses its normal searcher with query-result caching disabled. Its first
reader open took 284.06 ms; query-process peak RSS was 554,976 KiB. The Lucene
query phase's whole Java process took 5.315 s, including startup. SQLite's
query-process peak RSS was 45,828 KiB. Neither figure
includes an external current-source service or that service's memory.

## Build time, memory, and stored capability

Index bytes include IDs and ranking metadata but exclude original source text
and temporary transports. The JavaScript baseline stores frequencies; SQLite
stores separate title/body positions; Lucene stores positions in one combined
field. Lucene's combined field does not preserve a title/body phrase boundary.
These sizes are therefore not feature-equivalent products.

| Configuration | Index bytes | Index build wall s | Build CPU s | Build peak RSS KiB |
| --- | ---: | ---: | ---: | ---: |
| Original JavaScript frequency builder | 58,377,099 | 60.14 | 82.34 | 2,330,228 |
| SQLite exact-token builder | 208,228,352 | 46.85 | 46.83 | 42,644 |
| Lucene prepared-transport builder | 104,588,551 | 26.89 | 48.29 | 1,795,448 |

Lucene additionally spent 30.87 s wall and
30.86 s CPU preparing its separator/Base64 transport from
the same saved-token JSON. That temporary file was 773,130,262
bytes; preparation peak RSS was 20,236 KiB. Preparation
plus Lucene indexing was 57.76 s before
one-time compiler/tool startup, so 26.89 s is not its complete input-to-index
cost. SQLite and the JavaScript builder parse saved-token JSON inside the
reported build.

All builders exclude the shared analyzer export. Its first Thai pass did not
capture CPU or peak RSS; those absent measurements are not reconstructed.
SQLite includes synchronous FULL commit and optimize; Lucene includes
forceMerge(1), normal durable commit, and writer close. The JavaScript prototype
uses a different persistence/durability path. Subsequent spill builders reduce
the original JavaScript builder's peak memory, with their measured I/O/time
tradeoffs reported in [FINDINGS.md](FINDINGS.md).

## Scope of the conclusion

The saved-token boundary works for actual Thai text and preserves the engines'
term/position contracts on the generated adapter controls. Lucene provides a
strong snapshot-retrieval reference under this configuration. SQLite provides
a compact-memory streaming build and a second scorer/reference implementation;
its query plan and natural-query costs are measured rather than inferred from
its native implementation.

This completed comparator gate covers one whole language corpus. The mixed
language pools, phrase/proximity capability probes, mutable-source behavior,
and other analyzer profiles are separate experiments. It does not enumerate
every search algorithm, tune every external engine, or establish a production
service SLO.
