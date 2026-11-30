# Paged text reader: raw scratch research

This is an experimental exact-token reader. Public scope remains synthetic and mechanical checks plus aggregate measurements. Corpus documents, query/reference fixtures and private operational evidence stay outside the public repository.

## Research default

Each active search now owns one reusable raw decoding buffer by default. It grows only when a posting block exceeds that query's previous maximum. Posting bytes are parsed synchronously into cursor-owned arrays before reuse; separate searches have separate raw buffers. The buffer is released on search exit after the query inflater closes. The ordinary owned-output inflater API is unchanged.

PagedTextReader defaults to reuseRawBuffer: true. Passing reuseRawBuffer: false preserves the owned-output control. In the runner and generated paged verifier, an unset TEXT_RAW_SCRATCH selects scratch reuse; TEXT_RAW_SCRATCH=0 disables it, and TEXT_RAW_SCRATCH=1 explicitly enables it. Both explicit ablation arms remain available.

Default wiring passed nine focused ownership checks, 1,134 generated comparisons and eight lifecycle checks in each of the unset/0/1 modes, and one saved-reference query with unchanged results and work counters. The measurements below come from the earlier explicit 0/1 comparison; the wiring check is not an additional performance run. The owned-output control explicitly passes false.

## Allocation result and remaining memory gate

A recorded 30-query comparison used the same query order, index, source policy, cache budget and read-allocation policy in both arms. All saved-reference IDs, scores and completeness values matched, and the original work counters were equal. The explicit modes also passed the strict inflater/borrowed-view checks, eight raw-ownership checks, and 1,134 generated comparisons plus eight lifecycle checks per mode.

| Measurement | Owned output | Per-query scratch |
| --- | ---: | ---: |
| Cumulative raw output backing requested | 27,396,228 bytes | 269,448 bytes |
| Raw output allocations / scratch growths | 18,708 | 156 |
| Largest decoded block | 3,066 bytes | 3,066 bytes |
| Settled process RSS | 142,667,776 bytes | 139,190,272 bytes |
| Process RSS after cache eviction | 142,667,776 bytes | 135,561,216 bytes |
| Query latency p50 | 240.19 ms | 235.96 ms |
| Query latency p95 | 401.96 ms | 425.29 ms |

The change reduced raw output backing requests by about 99% on this workload. These counters describe this allocation site, not all allocations or total live process memory. A query retains its largest raw buffer until it finishes; concurrent searches multiply that working memory. The observed 3,066-byte maximum is a fixture measurement, not a format-wide memory bound.

The combined feature-retention target remains unqualified. Before queries, the owned and scratch arms had settled RSS of 58,572,800 and 58,535,936 bytes, respectively; the after-query and after-eviction figures above remain materially higher. The p50 improved slightly while p95 worsened, so this result does not establish a general latency improvement. Retaining the research default is an allocation-churn decision; it is not a claim that the reader meets the memory target or is ready for a shipping API.

## Disk gate remains open

The separate mixed six-language, one-million-document fixture contains **519,573,744 bytes of source UTF-8 text**. Index overhead below means index bytes divided by those source text bytes; it does not mean total source-plus-index storage.

| Research representation | Index bytes | Additional index overhead |
| --- | ---: | ---: |
| Prior compact positional representation | 217,024,975 | 41.77% |
| Current paged representation | 462,788,020 | 89.07% |

The desired index overhead is at most 40%; the practical maximum is 50%. The current paged representation fails both thresholds. The prior representation was within the practical maximum but above the desired target. These are the recorded index payload measurements from different research stages, not an isolated encoder comparison. The paged representation also requires its 3,819-byte manifest, bringing index storage to 462,791,839 bytes (89.07%). The file-backed benchmark uses a separate 16,000,000-byte source lookup table and a 116-byte receipt; including these brings the benchmark index and lookup footprint to 478,791,955 bytes (92.15%). Original text remains external. Temporary converter runs are build spill, not reader data. Raw scratch reuse changes decoding allocation and does not address this disk gap.

## Narrow default qualification

Run `node research/real-fulltext/verify-raw-scratch.mjs` and `node research/real-fulltext/verify-paged.mjs`, then run the latter with `TEXT_RAW_SCRATCH=0` and `TEXT_RAW_SCRATCH=1`. A single saved-reference query with the runner flag unset can confirm the reported default and compare its result and work counters with the previous explicit scratch arm. This is wiring qualification; its timing is not a new performance result. Keep the earlier explicit 0/1 A/B receipts unchanged.
