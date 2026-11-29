# Exact-token SQLite and Lucene comparators

The complete Thai measurements are in [COMPARATOR_FINDINGS.md](COMPARATOR_FINDINGS.md).

These research programs compare natural-query OR retrieval against the same saved
analyzer output consumed by the JavaScript full-text candidate. They do not alter
the package runtime or introduce database dependencies into the library.

## Input and evaluation contract

The input is an analyzed profile directory containing:

- tokens.jsonl: ascending ASCII opaque IDs, titleTokens, and bodyTokens.
- queries.tokens.json: every selected natural query, its saved tokens, mapped
  binary judgments, originalRelevant, and missing-judgment counts.
- manifest.json: analyzer descriptor, source/token hashes, document count,
  token count, and query count.

The parent profile manifest identifies dataset revisions, document selection,
and full-corpus or enriched-pool status. Reports retain that manifest. A pool
score is not a full-corpus score even when its query denominator is intact.

Every query uses OR over unique terms, equal title/body weights, a top-100 cutoff,
and ascending ASCII opaque IDs for score ties. Reports include binary nDCG@10,
recall@100, MRR@10, and precision@10. The original positive count supplies the
ideal-ranking and recall denominators, including relevant documents absent from
a sample. Empty-token and no-hit queries remain in the mean. Unjudged hits
receive zero gain; unjudgedAt10 is a count among the first ten positions.

Both external engines return immutable snapshot matches. Their timings omit the
JavaScript candidate's application source fetch, current-document verification, and
eligibility callbacks. That distinction must accompany latency comparisons.

## Token identity

A second Unicode tokenizer can change punctuation, marks, case equivalence, or
long tokens even when it receives text already split by ICU. These comparators
consume saved tokens directly.

exact-tokenizer.c registers an FTS5 tokenizer that splits only the reserved
ASCII Unit Separator used by the transport. It emits each supplied UTF-8 token
without normalization or subdivision. The Python adapter checks that tokens
lack the separator. The adapter rejects tokens above FTS5's 32,768-byte maximum
to prevent silent truncation; the build report records the longest corpus token.

LuceneReal.java supplies pre-analyzed TokenStream fields. Term attributes
contain the saved tokens, and each token advances one position. The otherwise
unused WhitespaceAnalyzer in the writer configuration does not process these
fields. Preparation rejects terms above Lucene's 32,766-byte maximum rather than
omitting or splitting them.

Lucene's temporary TSV transports IDs and token sequences as Base64. It is
decoded before indexing: vocabulary strings remain the original Unicode tokens.
Preparation time, hashes, and temporary bytes are separate from index bytes.
SQLite likewise does not replace vocabulary strings with opaque codes.

comparator-check.py reads actual term occurrences and positions from both
indexes. Generated controls cover apostrophes, punctuation, internal whitespace,
Thai marks, composed/decomposed sequences, supplementary characters, emoji, and
a token longer than the usual whitespace-tokenizer default. It also checks OR
sets, repeated terms, ID ties, empty/no-hit queries, and omitted-positive metrics.

The selected SQLite plan materializes the explicit score/rowid top-100 query
before resolving the arbitrary ID map. This keeps the ID join outside the
full candidate scan. A visible sort alone does not establish a performance
defect: LIMIT bounds this top-k selection.

The separate rank-stream control correctly completes cutoff-score ties, but
the pinned SQLite 3.37.2 native rank path internally sorts every match without
LIMIT. It remains an exact control, not presumed faster because EXPLAIN hides
the outer sort. Partial timings of earlier plans were discarded. Only completed
saved runs are reported.

## Scoring and stored capabilities

| Engine | Scoring in this experiment | Stored text-search capability |
| --- | --- | --- |
| JavaScript frequency candidate | Positive-IDF BM25; unquantized total title+body length; equal weights | Omits positions; source checks are separate |
| SQLite FTS5 | Stock BM25; total title+body length; k1=1.2, b=0.75; nonpositive IDF clamped; smaller score ranks first | Separate title/body positions and persistent rowid-to-ID map |
| Lucene 9.12 | Stock BM25Similarity(1.2,0.75); one combined field; positive IDF, quantized length norms, float scores | Combined-field positions, stored IDs, and ID sort values |

Lucene's combined field follows this OR baseline's total term frequencies and
lengths more closely than independent field-local scorers. It does not implement
field-separated phrases. Zero-token documents are counted explicitly because
Lucene's field document count excludes them.

Index sizes represent different capabilities: frequency-only and positional
indexes are not equivalent storage products. SQLite includes an arbitrary-ID
map; Lucene includes stored IDs and values for stable ties. Original source
content is excluded from both external indexes.

Score and ranked-ID equality across different scorers is not promised. Relevance
judgments evaluate ranking differences. Each engine must return the same ranked
IDs across its repeated schedule states.

## Timing and memory boundaries

Builds and queries run in separate processes. The default query schedule executes
every query once through a shared reader, then each query through a fresh reader
or connection followed by an immediate repeat. States are separate; immediate
repeats do not represent a mixed request stream.

Reports retain shared analysis costs when available, transport preparation,
compilation, build/commit, process startup, reader open/close, query wall/CPU,
process memory, index bytes, and hashes. Query timing includes query construction
and returned-ID retrieval; relevance metrics are computed afterward.

SQLite uses a 16 MiB connection cache, a contentless FTS table, one transaction,
FULL synchronous mode, and optimize before commit. Lucene uses a 128 MiB writer
buffer, forceMerge(1), and its normal durable commit. Those costs differ from a
prototype write that does not fsync.

Fresh readers reset engine caches; OS file cache and Lucene JIT state remain
uncontrolled. Peak RSS is process-wide. The convenience --phase all includes
build memory; separate build/query phases isolate reported phase peaks.

## Reproduction

Use private input and output directories outside the repository. The scripts
take explicit paths. Downloaded content and index artifacts do not belong in
the public tree.

The SQLite adapter needs a C compiler and SQLite headers. The recorded run uses
system SQLite 3.37.2 and headers from the official
[SQLite 3.37.2 amalgamation](https://www.sqlite.org/2022/sqlite-amalgamation-3370200.zip),
SHA-256 cb25df0fb90b77be6660f6ace641bbea88f3d0441110d394ce418f35f7561bb0.
Only the headers are needed; the adapter uses the connection's SQLite API.

Lucene requires Java and these pinned external dependencies:

| Artifact | SHA-256 |
| --- | --- |
| lucene-core-9.12.0.jar | 6c7b774b75cd8f369e246f365a47caa54ae991cae6afa49c7f339e9921ca58a0 |
| lucene-analysis-common-9.12.0.jar | 8c79d8741f711cc6d7501805b03f7b5f505805d09cab1beb95f0be24b6d27655 |

Use the matching version in the
[Apache Lucene Maven distribution](https://repo.maven.apache.org/maven2/org/apache/lucene/).
The wrapper verifies hashes before compilation.

~~~sh
python3 research/real-fulltext/comparator-check.py "$SSO_CONTROLS" \
  --sqlite-headers "$SSO_SQLITE_HEADERS" --dependencies "$SSO_LUCENE_JARS"

python3 research/real-fulltext/sqlite-real.py "$SSO_ANALYZED" "$SSO_SQL_OUT" \
  --sqlite-headers "$SSO_SQLITE_HEADERS" --phase build
python3 research/real-fulltext/sqlite-real.py "$SSO_ANALYZED" "$SSO_SQL_OUT" \
  --sqlite-headers "$SSO_SQLITE_HEADERS" --phase query --plan deferred-ids --schedule shared-reader

python3 research/real-fulltext/lucene-real.py "$SSO_ANALYZED" "$SSO_LUCENE_OUT" \
  --dependencies "$SSO_LUCENE_JARS" --phase build
python3 research/real-fulltext/lucene-real.py "$SSO_ANALYZED" "$SSO_LUCENE_OUT" \
  --dependencies "$SSO_LUCENE_JARS" --phase query --schedule shared-reader
~~~

Output directories must be new for builds. Query phases reuse an index only when
its token hash matches the supplied analyzed generation.

## Primary references

- [SQLite FTS5 tokenizer, BM25, contentless table, and vocabulary APIs](https://www.sqlite.org/fts5.html).
- [Lucene pre-analyzed fields](https://lucene.apache.org/core/9_12_0/core/org/apache/lucene/document/Field.html).
- [Lucene TokenStream lifecycle and attributes](https://lucene.apache.org/core/9_12_0/core/org/apache/lucene/analysis/TokenStream.html).
- [Lucene BM25Similarity](https://lucene.apache.org/core/9_12_0/core/org/apache/lucene/search/similarities/BM25Similarity.html) and [norm representation](https://lucene.apache.org/core/9_12_0/core/org/apache/lucene/search/similarities/Similarity.html).
