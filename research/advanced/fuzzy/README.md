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
node --expose-gc research/advanced/fuzzy/bench.mjs 100000 2 file native-hybrid,selective-hybrid
node research/advanced/fuzzy/policy.mjs 10000
node --expose-gc research/advanced/fuzzy/scale.mjs 1000000 2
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
| trie | DP traversal of a resident trie | Text/key dictionary and trie |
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
tests. Queries currently expand them into resident maps. Lazy sidecar pages and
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
work and bounded sidecar readers remain unimplemented.

## Verification and measurement limits

verify.mjs checks a separate recursive alignment/window oracle against the
streaming recurrence, then compares complete candidate sets and order.
It covers radii 0/1/2, both metrics, all scopes, supplementary points, Thai marks,
repetition, NFC representations, eligibility, budgets and ordinary-first merging.

verify-boundaries.mjs generates edits around the seven-code-point deletion cutoff,
including supplementary characters and UTF-16 upper fences. It independently
checks deletion recall, gram bounds and trie pruning. These are finite experiments,
not an exhaustive proof over all Unicode strings.

The new-reader benchmark state empties library caches; sidecar maps remain
resident and filesystem caches are not flushed. Startup decoding is reported
separately. File mode does real native-page file reads but does not claim cold
physical-device latency. Different adapters will have different costs.

scale.mjs runs selected rare and broad queries against a larger native index
without building sidecars. It is a scale probe with target checks, not a full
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

## References

- [Lucene FuzzyQuery](https://lucene.apache.org/core/10_0_0/core/org/apache/lucene/search/FuzzyQuery.html): OSA versus Levenshtein, term expansion and distance limits.
- [SymSpell](https://github.com/wolfgarbe/SymSpell): symmetric deletion and bounded-prefix dictionaries.

No external implementation code is copied into the runtime or research modules.
