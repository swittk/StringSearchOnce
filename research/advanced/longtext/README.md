# Literal long-text experiments

These programs compare contiguous normalized substring search over generated
English, Thai and mixed-language documents. They do not provide relevance-ranked
full-text search. The separate full-text experiments handle that contract.

## Implemented alternatives

| Mode | Structure |
| --- | --- |
| document | Existing reader and one complete body as a name |
| paragraph | Existing reader with paragraph units and parent deduplication |
| window256 / window512 / window1024 | Existing reader with fixed code-point windows and 64-point overlap |
| *-anchor | Use a bounded query fragment to nominate passages, then verify the full current parent |
| words-anchor | Project distinct whitespace words into existing names; split long words into bounded overlapping names |
| grams / grams2048 | Dedicated bigram/trigram document presence, with symbol unigrams |
| positions / positions2048 | Add normalized-code-point positions to trigram postings |
| scan | Resident-source literal scan, with no index and no physical source reads |

The suffix 2048 changes posting chunks from 256 to 2,048 documents. Custom chunks
are independently DEFLATE-compressed and addressed by ranges in one byte file.
Their directory and external IDs are included in index-size measurements.

The native wrappers use the released public builder/reader API. The dedicated
gram index has its own research format and does not modify the shipped format.
All native units have short generation-local IDs, so a valid 128-character
parent ID remains supported.

Normalization happens on complete fields before splitting. The strict profile
matches the existing engine. Parent source records are loaded through an actual
JSONL file adapter, cached only within one request, and checked before return.
Deletion and eligibility checks apply before the result limit.

## Boundary and budget contracts

A window of width W with overlap O covers every contained literal of at most
O+1 code points. Longer literals need another plan. The original controls scan
sources when coverage is unavailable. The anchor variants choose a substring
that fits the guarantee and verify the whole query against the current parent.
The final replacement anchor is bounded again, including after choosing a word
from an all-single-letter prefix.

Paragraph anchors cannot assume that matching words are adjacent. The source
verifier checks the full contiguous query, including line breaks. Ordinary
one-character and unsupported all-single-word queries use an explicit scan
fallback. The same applies to queries beyond native query limits when no
supported bounded nomination is available.

The word projection removes large whole-document dictionary keys and keeps one
indexed ID per parent. Its source checker still verifies the complete literal,
and its ordinary names are projected consistently during build and read.
It remains a candidate generator with ordinary all-word behavior, not a
positional phrase index.

Source, cursor and candidate limits are explicit. An exhausted native call
returns an incomplete experimental result and its limit reason. It can discard
a partially built inner page because the released reader throws on exhaustion.
A successful limit of ten means the request found ten eligible documents, not
that every match was enumerated. Keep these meanings separate in a public API.

Native ranking follows the best unit's ordinary tier and ID. Gram ranking follows
document ordinals. Timings therefore mean **time to any ten eligible literal
matches**, not equal relevance or equal ordered top-k. Complete-set correctness
is checked independently.

## Run

Build the package first:

~~~sh
npm run build
node research/advanced/longtext/verify.mjs
node research/advanced/longtext/verify-exhaustive.mjs
node --expose-gc research/advanced/longtext/bench.mjs 10000 document 1024 3
node --expose-gc research/advanced/longtext/bench.mjs 10000 window512-anchor 1024 3
node --expose-gc research/advanced/longtext/bench.mjs 10000 words-anchor 1024 3
node --expose-gc research/advanced/longtext/bench.mjs 10000 grams2048 1024 3
node --expose-gc research/advanced/longtext/bench.mjs 10000 positions2048 1024 3
~~~

Arguments are document count, mode, target source length and repetitions.
Programs print JSON. Keep measurements outside the checkout. The 100k gram
build used a larger Node heap; it is a resident build prototype, not a bounded
builder. Do not extrapolate its memory to arbitrarily large corpora.

Each profile has 16 query categories and three repetitions in each reader state.
Fresh-reader timing includes reloading generation metadata; OS caches are not
evicted. Cold physical-device performance is not measured. Native page-store
call counts are batches, while custom gram call counts are file-read operations;
do not compare those counters as equivalent syscalls.

The generated corpus reuses prose templates and vocabulary. It includes rare
sentinels, late matches, ordinary and symbol queries, repeated grams, line-break
boundaries and longer queries. The resulting compression and query statistics
are not representative estimates for every document collection.

## 100,000-document result

Source text occupies 204,467,963 UTF-8 bytes. All sizes below include index
metadata and parent mapping but exclude original source text.

| Candidate | Index MB | Build seconds | Fresh p50 / p95 ms | Warm p50 / p95 ms | Incomplete / 48 samples per state |
| --- | ---: | ---: | ---: | ---: | ---: |
| Native complete body | 35.92 | 76.41 | 205.13 / 2137.86 | 3.23 / 2042.38 | 3 |
| Native 512-point windows + anchor | 80.66 | 98.61 | 393.69 / 1942.57 | 2.58 / 1228.00 | 3 |
| Native word projection | 20.02 | 53.81 | 120.39 / 2830.22 | 5.12 / 2609.37 | 3 |
| Dedicated grams, 2,048-document chunks | 19.14 | 207.18 | 64.32 / 283.21 | 1.30 / 173.84 | 0 |

One mixed-language paragraph-boundary query has one true match. Native complete
bodies and word projection fetch 10,000 source rows and hit the source budget
without reaching it. Windows fetch 6,164 distinct parents before hitting the
cursor budget. These zero-result cases are explicitly incomplete, not false
claims of an empty matching set. The dedicated gram candidate completes every
query in this profile.

Native index tiers split query words. A literal can therefore have many ordinary
candidates whose words occur in unrelated places. Dedicated grams also contain
spaces and line breaks, retaining more of the literal's local structure before
source verification.

Mean source reads per query are about 1,064 parents for complete-body and word
projection wrappers, 533 for windows, and 45 for dedicated grams. The custom
reader still churns its decoded cache on broad queries: a warm median near one
millisecond does not imply a uniformly short tail.

The dedicated builder has a real drawback: peak process RSS is approximately
5.59 GiB, versus 2.25 GiB for native complete bodies. The corpus and harness are
included. Build time is also substantially longer. This candidate needs a
streaming or packed build path before it deserves a general large-corpus API.

## 10,000-document structural comparisons

The source corpus contains 21,328,896 bytes.

| Alternative | Index MB | Warm p50 / p95 ms | Observation |
| --- | ---: | ---: | --- |
| Native complete body | 3.66 | 3.19 / 55.69 | Control |
| Paragraphs with scan fallback | 12.46 | 2.00 / 715.58 | Boundary fallback dominates the tail |
| 256-point windows with scan fallback | 14.45 | 1.73 / 661.08 | Duplicated IDs/postings and fallback cost |
| 512-point windows with scan fallback | 8.39 | 1.78 / 662.38 | Bounded windows alone do not cover long queries |
| 1,024-point windows with scan fallback | 5.70 | 2.24 / 726.63 | Less duplication, same fallback problem |
| 512-point windows with bounded anchors | 8.39 | 1.72 / 11.67 | Whole-source verification resolves long-query coverage |
| Paragraphs with bounded anchors | 12.46 | 1.59 / 226.44 | A short anchor can remain unselective |
| Native word projection | 1.99 | 5.32 / 66.73 | Compact but verification-heavy |
| Dedicated grams, 256-document chunks | 3.99 | 0.79 / 20.75 | Directory has 26,362 tiny chunks |
| Dedicated grams, 2,048-document chunks | 2.04 | 0.90 / 18.30 | 4,439 chunks; smaller metadata and cheaper fresh reads |
| Positional grams, 2,048-document chunks | 18.10 | 0.97 / 19.37 | More source rejection for a large storage cost |

The 2,048-document gram chunks reduce metadata from about 1.91 MB to 0.50 MB and
fresh p50 from 42.73 to 12.55 ms in the matched symbol-aware candidates.
This is a page-layout tradeoff, not a universal optimal chunk size.

Character positions cut average source fetches from 16.5 to 6.3 in this profile.
Their index is almost nine times larger, and the warm tail does not improve.
They may still matter with costly source retrieval or positional requirements,
but they are not the default candidate supported by this file-adapter run.
The character-position candidate was much larger without a latency improvement
in this file-adapter profile, so it was not expanded to 100k.

## Verification

The current suite passes 468 reader/oracle searches across native and custom
routes, 10,050 overlap-coverage checks, and 1,032 exhaustive/custom searches
over 1,223 binary and Unicode documents. It covers multiple posting chunks,
cache eviction, repeated grams, Unicode normalization, parent deduplication,
denied/deleted/changed sources, empty queries, explicit caps and long anchors.

A 270,006-character field exceeds the existing complete-name dictionary-entry
limit. Both the dedicated positional index and native word projection retrieve
its match. This is a real constraint of whole-body-as-name indexing, not a
reason to change the ordinary name-index contract.

Original-source snippet covers use the separately verified Unicode helper.
Composition, Thai clusters, dotted-I expansion and emoji modifiers are tested.
The cover can intentionally include a whole original grapheme; it is not a
one-code-point-to-one-code-unit promise.

Snapshot nominations and positions cannot discover newly introduced text after
the generation was built. Current-source verification suppresses stale matches;
a rebuild or defined live overlay is needed for new matches. None of these
prototypes claims complete mutable-document retrieval.
