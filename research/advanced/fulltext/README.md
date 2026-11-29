# Full-text candidates

These executable research candidates sit outside the package entry point and leave the released string-search engine unchanged. They compare full-text structures; they are not a proposed production API.

Measured decisions and limitations are recorded in [FINDINGS.md](FINDINGS.md).

## Candidates and semantics

- **frequency** stores delta-coded document ordinals and per-field term frequencies in independently compressed pages. Phrase and ordered-proximity queries nominate documents by words and verify the current source text.
- **positions** adds per-field token positions. It rejects impossible phrases before fetching sources.
- **positions-first** checks token positions before scoring. This saves score accumulation for selective phrases, but adds work when almost every candidate satisfies the proximity condition.
- **positions-packed** retains typed document/count/offset/position arrays and uses dense score arrays instead of per-posting objects and maps. It uses the same index bytes and source policy.
- **positions-packed-heap** heapifies matching candidates and pops only the required eligible prefix. It avoids sorting every match while preserving rank and source filtering.
- **positions-packed-heap-chunked** flushes each term at a bounded number of posting rows and retains compact copies of compressed pages. It accepts an iterable, while dictionary, metadata and compressed output remain resident.
- **positions-whitespace** substitutes whitespace tokenization as a deliberately limited multilingual control.
- **Lucene** compares a pinned positional index with field-local BM25, phrase queries, ordered proximity and capped typo expansion. It is a development comparator, not a runtime dependency.
- **SQLite FTS5** compares contentless positional indexing of original and already segmented text. The Python standard library supplies SQLite; it is not a runtime dependency of these candidates.

All candidates index a title and body. The generic experiment uses positive BM25 IDF, k1=1.2 and b=0.75, weighted term frequency (title 3, body 1), and unweighted total document length. This is weighted-TF BM25, not full BM25F with independent field-length normalization. Repeated query terms contribute once to relevance scoring; repeated terms in a phrase require distinct successive token positions. Phrases cannot cross fields. Ordered proximity allows a total number of intervening tokens, not a per-pair allowance.

The optional typo stage scans the vocabulary with radius-one Optimal String Alignment edits, including adjacent transpositions. An expansion group takes its best penalized contribution instead of summing every alternative. An expansion cap and candidate cap report incomplete coverage. This vocabulary scan is a correctness prototype; a production implementation should compare the dedicated fuzzy candidates before adopting it.

Current source callbacks exclude deleted, denied and stale nonmatching rows before satisfying the limit. Ranking statistics and scores belong to the immutable index snapshot. Newly matching words or positions, and live relevance changes, require a new generation or a separately designed overlay. The experiment does not claim complete current-state retrieval after edits.

The word analyzer uses NFC, lowercase, final-sigma folding, NFC again, then Intl.Segmenter with Thai word segmentation. Marks are preserved. Record ICU and Unicode versions with a generation; this prototype records them but does not implement cross-runtime migration. Whitespace is not a Thai word analyzer.

## Running

Use the Node version selected by the repository. All corpus content is generated. Keep output outside the source tree:

~~~sh
OUT="$(mktemp -d)"
node research/advanced/fulltext/verify.mjs
node --expose-gc research/advanced/fulltext/bench.mjs bench 10000 frequency "$OUT" file
node --expose-gc research/advanced/fulltext/bench.mjs bench 10000 positions "$OUT" file
node --expose-gc research/advanced/fulltext/bench.mjs bench 10000 positions-packed-heap "$OUT" file
node --expose-gc research/advanced/fulltext/bench.mjs bench 10000 positions-packed-heap-chunked "$OUT" file
node --expose-gc research/advanced/fulltext/bench.mjs bench 10000 positions-first "$OUT" file
node --expose-gc research/advanced/fulltext/bench.mjs bench 10000 positions-whitespace "$OUT" file
node research/advanced/fulltext/bench.mjs export 10000 positions "$OUT"
python3 research/advanced/fulltext/sqlite.py "$OUT" 10000 segment
python3 research/advanced/fulltext/sqlite.py "$OUT" 10000 raw
~~~

Replace 10000 with 100000 for the next scale. Only the selected `positions-packed-heap-chunked` candidate received the 1000000-document probe; it uses several GiB including the resident synthetic harness. Append `-long` to the variant for the ten-section profile in both bench and export commands; use a separate output directory because comparator corpus filenames contain the document count, not the profile. The final argument selects actual file reads or memory pages. TEXT_REPEATS changes the default three repeated warm samples per query. Metadata can be reconstructed with restoreIndex and its page file reopened with openPageFile; page and source adapters are independent.

The verifier executes 1,179 query comparisons and includes token positions beyond 65,535, large gaps and per-term chunk flushing. It uses an independent source scan and recursive token-window oracle, plus direct edit scripts rather than the candidate edit recurrence. It checks matching sets, BM25 scores, score ordering and exact-score ID ties. Tiny floating-point differences between equivalent formulas are tolerated. Exhaustive short-token documents cover repeated terms, field boundaries and proximity; separate fixtures cover Thai, Unicode normalization, weights, typo expansion, denied/deleted/stale sources, budget incompleteness and persisted page reopening.

## Established-engine comparison

The optional Lucene runner uses Java and the pinned Maven artifacts lucene-core, lucene-analysis-common and lucene-queries, all at 9.12.0. Keep jars and generated classes in an external directory, then run:

~~~sh
python3 research/advanced/fulltext/lucene.py "$OUT" 10000 /path/to/pinned-jars
~~~

Lucene receives the same already segmented text through WhitespaceAnalyzer, with field-local BM25 and title query boosts. SQLite receives original text or the same segmented tokens through unicode61 with combining marks included. SQLite's clamped IDF and score sign differ from the prototype, and Lucene's field-length normalization differs too. Compare matching capability and measured work without treating scores as numerically interchangeable. Both comparators return snapshot hits without the prototype's application source rechecks. SQLite stores integer rowids; a general external-ID mapping is not included. Lucene stores source IDs.

## Practical limits

The initial builder retains an unbounded posting map. The chunked alternative caps pending rows per term, not total memory: vocabulary size, term-position frequency, document metadata and compressed output still grow. Source rows remain resident in the benchmark harness. The whole term dictionary and ID/length metadata remain resident. Every query loads complete postings for its terms; these candidates do not implement WAND or block-max score skipping. The packed reader allocates 21 bytes per document in fresh dense score/membership arrays before candidate objects and active postings. Its cache budget accounts for retained typed arrays, not total process memory or active query work. Concurrent source eligibility is rechecked independently.

Benchmark reports include compressed postings plus compressed metadata (IDs, lengths, dictionary, page sizes), actual file page and source reads, CPU, build memory and retained memory. Source documents are reported separately. `readCalls` counts logical adapter batches; `pages` counts discrete compressed page reads, which the file adapter performs separately. Fresh-reader samples clear decoded pages, but do not flush the operating-system file cache. SQLite preprocessing and Lucene preprocessing exclude the shared segmentation pass. SQLite and JavaScript builds omit fsync; Lucene uses its normal commit.

Synthetic topic labels are intentionally simple and cannot establish real-world relevance quality. A perfect score here is a retrieval smoke check. Report per-query cases alongside pooled percentiles: a fast unsupported Thai query is a miss, not a speed win.

## References

- [SQLite FTS5](https://www.sqlite.org/fts5.html): positional detail, phrase/NEAR restrictions, weighted BM25 and tokenizer behavior.
- [Lucene BM25Similarity](https://lucene.apache.org/core/9_12_0/core/org/apache/lucene/search/similarities/BM25Similarity.html): BM25 parameters and positive IDF.
- [Unicode text segmentation](https://www.unicode.org/reports/tr29/tr29-49.html): scripts requiring tailored word segmentation.
