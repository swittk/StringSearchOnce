# Fuzzy search candidates

These executable experiments target frozen 0.1.4 source
28099177afc789b322c203d33673b2668390c31f. They add no public API and change
no shipped source, ranking, format, dependency or ordinary search path.
The native candidates intentionally call private TypeScript methods of that
reader. A supported API needs a separate design and review.

## Run

Build using the repository's Node version, then run:

~~~sh
npm run build
node research/advanced/fuzzy/verify.mjs
node research/advanced/fuzzy/verify-boundaries.mjs
node --expose-gc research/advanced/fuzzy/bench.mjs 10000 2 memory
node --expose-gc research/advanced/fuzzy/bench.mjs 100000 2 file native-hybrid,selective-hybrid,packed-hybrid
node research/advanced/fuzzy/policy.mjs 10000
node --expose-gc --max-old-space-size=8192 research/advanced/fuzzy/scale.mjs 1000000 2 native-hybrid
node --expose-gc --max-old-space-size=8192 research/advanced/fuzzy/scale.mjs 1000000 2 packed-hybrid
~~~

Programs print JSON; keep captured measurements outside the checkout.
Benchmark arguments: row count, repetitions, page store, comma-separated
methods, optional core/extended query suite. Extended adds full-name mutations
and adaptive-distance cases. All rows are generated with reproducible seeds.

## Matching contracts

Candidates use the package's NFC/lowercase/final-sigma/NFC/trim fold.
Accents and Thai marks remain. This is not Unicode full case folding:
Straße and STRASSE remain different. The edit unit is a Unicode code point.
Case-sensitive fuzzy search, language equivalences, keyboard rules and
phonetic matching are not implemented.

Levenshtein counts insertions, deletions and substitutions. OSA additionally
counts an adjacent swap as one edit. OSA is not unrestricted Damerau-Levenshtein:
ca to abc costs more than two under OSA although unrestricted DL allows two.
Radii zero, one and two are executable.

The adaptive **policy** allows zero edits below three code points, one below
seven, and two thereafter. It deliberately excludes some short typos. Policy
exclusions are reported separately from algorithm failures.

| Scope | Accepted match |
| --- | --- |
| whole | Whole selected name or one whitespace token |
| prefix | Whole matches or a prefix of a name/token |
| infix | Whole/token matches or a contiguous window within one name |
| multiword | Every query word matches a token, possibly across names; the **total** edit cost must fit the radius |

The final multiword token can be an incomplete prefix. Words need not be ordered,
adjacent or distinct occurrences. This is not a positional full-text phrase.
Raw prefix/infix matching allows an empty window if query length is no greater
than the radius. An optional minimum-length policy can prevent that broad case.

Current sources are fetched and verified before return. Deletions, denied reads,
stale names and an extra eligibility filter are tested. Names absent from the
indexed snapshot need a rebuild or application overlay to become discoverable.

Ordinary tiers precede fuzzy-only matches. Fuzzy ranking uses distance, scope,
configured kind priority and ASCII ID. It preserves the ordinary one-character
prefix-only rule and does not let source-name array order change kind ties.

## Implemented families

| Method | Implementation | Extra structure |
| --- | --- | --- |
| lexicon | Edit-row traversal of actual paged name/word terms | None |
| gram-union | Any shared bigram/trigram, followed by verification | None; deliberately unsafe control |
| gram-safe | Conservative distinct-gram threshold with lexicon fallback | None |
| trie | DP traversal of a resident trie | Text/key dictionary and Map trie |
| packed-trie | Same edit traversal over typed adjacency arrays | Code-point edges and terminal field masks; no retained text dictionary |
| packed-hybrid | Packed trie for whole/prefix, safe grams for infix | Packed trie |
| delete7 | Symmetric deletion of seven-code-point prefixes, then full-term verification | Dictionary and deletion buckets |
| length-hybrid | Initial query-length/scope routing hypothesis | Deletion dictionary |
| native-hybrid | Lexicon for whole/prefix; safe grams for infix | None |
| hybrid | Deletions for whole, trie for prefix, safe grams for infix | Dictionary, deletion buckets and trie |
| selective-hybrid | Scope hybrid with lexicon fallback for large deletion buckets | Same optional structures |

The selective candidate switches plans above 256 distinct deletion candidates.
This is a complete fallback, not truncated output. The threshold is a tested
heuristic rather than a claim of universal optimality.

Native candidates read the actual compressed lexicon, descriptors, postings and
ID pages. Native lexicon infix search scans terms: free starting positions remove
the useful prefix-pruning bound. It remains a measured control.

The resident trie is straightforward DP traversal, not a compact FST or a
determinized Levenshtein automaton. The deletion candidate is independently
written; it is not a benchmark of the complete SymSpell package.

The sidecars have real binary encoders, 64 KiB compressed blocks and roundtrip
tests. The dictionary/deletion controls expand into resident maps. The packed trie
decodes to typed arrays and reconstructs text only for matches. Its direct
two-pass builder uses a temporary dictionary and typed scratch arrays, not a
Map trie. Terminal masks support more than 64 kinds. Lazy sidecar pages and
bounded decoded caches are not implemented. Heap and startup costs are charged
to the candidate instead of treating preprocessing as free.

## Gram recall and budgets

acbd/abcd share no bigram or trigram but differ by one swap. aba/aaa share
none either but differ by one substitution. The unsafe union therefore loses
valid matches.

One ordinary edit destroys at most q original q-grams; an adjacent swap destroys
at most q+1. A conservative necessary overlap is:

    distinct query grams - radius × (q + 1)

Use q when swaps are disabled. Distinct counting weakens this bound but does
not invalidate it. A zero/negative threshold cannot justify requiring a shared
gram; the complete candidate changes plans. Positive thresholds can still
nominate many unrelated rows. Source verification removes false candidates but
cannot recover a row never nominated.

Measurements include probes, edit states, deletion references, cursor steps,
compressed bytes/pages and source calls/IDs. Every hit budget is exposed through
stats.caps and complete:false. Unsafe union is always marked incomplete.

Native/trie/deletion multiword plans intersect posting groups **before** applying
the candidate cap. Capping a common word first loses valid rows despite a tiny
final intersection; a regression covers that. Mixed gram plans still materialize
bounded groups and can remain incomplete. Budget-limited output must not be
presented as a complete or globally best result set.

The prototypes collect and rank accepted candidates. Streaming fuzzy top-k,
signed fuzzy pagination, live fuzzy overlays, cancellation across auxiliary
work and bounded sidecar readers remain unimplemented. A production sidecar
would also need a versioned format tied to the same generation and kind order
as its posting index. The packed trie uses explicit traversal stacks and has
deep-name regressions. Other controls remain recursive, and the edit rows are
16-bit; this is not a general long-document fuzzy engine.

## Verification and measurement limits

verify.mjs checks a separate recursive alignment/window oracle against the
streaming recurrence, then compares complete candidate sets and order.
It covers radii 0/1/2, both metrics, all scopes, supplementary points, Thai marks,
repetition, NFC representations, eligibility, budgets and ordinary-first merging.

verify-boundaries.mjs generates edits around the seven-code-point deletion cutoff,
including supplementary characters and UTF-16 upper fences. It independently
checks deletion recall, gram bounds and trie pruning. These are finite experiments,
not an exhaustive proof over all Unicode strings.

The new-reader benchmark state empties library caches; sidecar maps/arrays remain
resident and filesystem caches are not flushed. Startup decoding is reported
separately. Source callbacks read an in-memory Map; external source latency is
not simulated, so source counts matter when choosing an application adapter.
File mode does real native-page file reads but does not claim cold
physical-device latency. Different adapters will have different costs.

scale.mjs runs selected rare and broad queries against a larger native index,
with either no sidecar or an isolated packed trie. The latter releases its
construction dictionary before measuring retained memory. It is a scale probe with target checks, not a full
million-row oracle or human-relevance evaluation.

The scan control uses pre-normalized names. Sources, oracle data and candidate
structures coexist in the benchmark process; per-structure post-GC deltas are
more useful than whole-process RSS for optional memory costs. Build, sidecar
encoding and startup are measured separately.

Synthetic intent labels measure recall/rank changes, not human relevance.
A common fuzzy word can have thousands of equally valid rows. Complete edit
recall does not ensure the intended result appears in the top ten.

## Ordinary/fuzzy policy

policy.mjs compares disabled, empty-only, underfilled and always-run policies.
It keeps ordinary results first. A literal cofee poster result suppresses the
useful coffee correction under empty-only fallback; underfilled fallback appends
it. Always-run also charges queries with enough ordinary hits. Disabled mode
calls the unchanged ordinary reader and makes no fuzzy source reads.

## Qualified findings

The timings below refer to packed checkpoint d34006b and initial candidate
checkpoint 21fdf12. A subsequent correctness refinement replaces packed
recursion with explicit stacks; the historical timings are not re-labeled as
measurements of that fix.

The checked comparison used Node 20 on one Linux host, generated 10k/100k
catalogs, a 91-query extended suite, and two repetitions of each query at 100k.
These numbers describe this fixture and cache protocol, not a product latency
promise. Per-scope sample sizes differ; the whole group has 150 measurements
per method/state, while infix and multiword each have only ten.

| 100k whole-name/token route | New-reader p50/p95, ms | Warm-reader p50/p95, ms | Optional retained structure |
| --- | ---: | ---: | --- |
| native-hybrid | 56.33 / 215.52 | 0.92 / 6.27 | None |
| selective-hybrid | 2.04 / 81.76 | 0.10 / 6.45 | Dictionary, deletion buckets, Map trie |
| Map trie | 2.25 / 7.40 | 0.20 / 1.62 | Dictionary + Map trie |
| packed-hybrid | 1.96 / 7.09 | 0.16 / 1.15 | 11.03 MB typed payload |

The 100k native index occupies 3.83 MB compressed. The packed trie adds 3.17 MB
compressed, decodes in 64 ms, and requires no retained text/key dictionary.
Its 689,375 nodes occupy 11,029,996 bytes of typed payload, excluding small
JavaScript wrappers and root labels. The Map trie and its dictionary retained
approximately 241 MB of heap together. The deletion sidecar added approximately
212 MB beyond its 76 MB dictionary, plus a 3.05 MB compressed deletion payload.
These are concrete reasons to retain the packed candidate for further design.

Packing did not solve infix pruning. On these infix queries, the packed trie
alone took a warm p50 of 188 ms; safe grams plus fallback took 41 ms. That hybrid
can still hit the source-candidate cap. It preserves the known oracle matches
in this fixture while reporting incompleteness.

All selected complete-planning routes found 50,012 of 60,028 aggregate oracle
matches per cache state. The missing 10,016 are exactly the two broad sliver
variants, each with 12,504 valid rows, capped at 10,000 across two repetitions.
This is **not** uncapped 100% recall. Native/gram hybrids also reported four
infix candidate-cap events despite finding the known matches. The pure tries
avoided those infix candidate caps but paid for scanning their edit states.
No selected route reported unsupported source matches.

The million-row probe has 14 selected queries repeated twice per state, without
a full million-row source oracle. Its native index occupies 32.29 MB compressed.
The default reader cache no longer holds the required native lexicon working
set: one warm cofee query reread 58 lexicon pages to verify one source row.

| Million-row selected probe | New-reader p50/p95, ms | Warm-reader p50/p95, ms | Extra packed bytes |
| --- | ---: | ---: | --- |
| native-hybrid | 150.65 / 807.10 | 78.04 / 791.35 | None |
| packed-hybrid | 2.73 / 262.64 | 0.25 / 195.32 | 15.81 MB compressed / 68.63 MB typed payload |

The packed sidecar contains 4,289,375 nodes. Construction took 19.16 s and
encoding 2.10 s; decoding measured in that build process took 4.25 s and includes
its allocation/GC conditions. The temporary dictionary is released: post-GC heap
returned to approximately 409 MB, including the retained source fixture. The
dictionary construction snapshot reached 1.56 GB heap, while process peak RSS
was 2.87 GB including native-index construction. Compact query retention does
not imply a bounded-memory builder.

The packed warm cofee query took 0.15 ms, fetched one source row and read no
pages. Broad query caps did not disappear: both million-row routes reported six
incomplete query instances per state. The packed cofee silvr query found its
intended source but hit 30,000 matched terms; sliver verified 10,000 sources in
157 calls and still excluded its intended row from the top ten. Candidate
pruning, result budgets and useful ranking remain separate concerns.

The candidates worth carrying forward are the native plan when zero additional
index bytes matter, and the packed hybrid when a compact optional structure is
acceptable. The deletion/Map controls establish useful alternatives but their
measured resident cost does not justify choosing them as a general default.
Prefix completion and multiword intersection can share this fuzzy machinery;
full positional text search remains a separate indexing problem.

The naive gram union is rejected: the small independent oracle suite records
1,397 omissions. The complete candidates instead fall back when the overlap
bound cannot establish safe nomination. A long-name deletion-prefix bucket can
also be large; switching to lexicon traversal above 256 unique candidates
avoided that measured pathology without presenting the bucket cutoff as a
complete answer.

The ordinary-policy fixture contained 75 labeled queries. Disabled, empty-only,
underfilled and always-run policies found 13, 61, 63 and 63 intended top-ten
results respectively. Added fuzzy source IDs were 0, 3,795, 5,303 and 5,409.
Underfilled is a useful candidate policy when a literal typo result already
occupies the ordinary list; these synthetic labels do not establish a universal
default or a human relevance improvement.

## References

- [Lucene FuzzyQuery](https://lucene.apache.org/core/10_0_0/core/org/apache/lucene/search/FuzzyQuery.html): OSA versus Levenshtein, term expansion and distance limits.
- [SymSpell](https://github.com/wolfgarbe/SymSpell): symmetric deletion and bounded-prefix dictionaries.

No external implementation code is copied into the runtime or research modules.
