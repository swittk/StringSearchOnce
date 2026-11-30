# Real-corpus full-text investigation

This research continues the synthetic full-text experiments using actual public MIRACL passages and development judgments. It remains outside the package entry point. Earlier findings and the production engine are unchanged.

## Pinned inputs and scope

- Corpus repository: [miracl/miracl-corpus](https://huggingface.co/datasets/miracl/miracl-corpus), revision `d921ec7e349ce0d28daf30b2da9da5ee698bef0d`.
- Topics and judgments: [miracl/miracl](https://huggingface.co/datasets/miracl/miracl), revision `5be20db9509754dadad47689368639fcec739c00`.
- Project documentation/license: [project-miracl/miracl](https://github.com/project-miracl/miracl), revision `fa3a57c89ad8f61f0a02d8c27167d8141cfd77ca`.

The dataset cards declare Apache-2.0. The underlying passages originate in Wikipedia; acquisition preserves the source cards, project license, original document identities and per-file hashes. Raw text, judgments, indexes and result logs belong outside this checkout. The acquisition runner downloads data files directly and never executes remote dataset loading code.

The complete Thai corpus contains 542,166 passages and 539,067,443 UTF-8 title/body bytes. Its 733 development queries have 7,573 judgments, including 1,343 positive judgments. Extraction retains every judged document. This complete-corpus evaluation is distinct from sampled mixed-language pools.

The six corpus-wide pools cover Thai, English, Chinese, Japanese, Korean and Arabic. Each pool unions a deterministic first-64-bit SHA256 bottom-200,000 sample over every corpus shard with all positively and negatively judged documents for 100 deterministically selected development queries. Manifests disclose original corpus counts, sampled/enriched counts, selected/all query counts, original relevant denominators and missing judgments. These easier, judgment-enriched pools cannot support official full-corpus performance claims.

## Analyzer contract

The generic index receives only opaque IDs and title/body fields. Language and relevance labels remain outside the core, in evaluation sidecars. The shared export supplies pre-analyzed per-field tokens to the index builder and comparator adapters.

The word analyzer requests `und` once, records the runtime-resolved locale, and reuses that resolved locale with pinned ICU/Unicode identities for the generation. `und` is not claimed to expose ICU root behavior: it can resolve differently under different process locales. The reader rejects a mismatched ICU/Unicode generation. Normalization is NFC, lowercase, final-sigma folding, then NFC; meaningful marks remain.

Intl segmentation uses ICU's script-sensitive rules and internal dictionary data. Supplying no application language label does not mean the runtime has no linguistic data. A separate generic character-bigram control uses Unicode letter/number/mark runs and requires no application language routing. Its token positions represent bigrams, not words.

## Current executable stages

~~~sh
python3 research/real-fulltext/acquire.py "$OUT"
python3 research/real-fulltext/extract.py "$OUT" --language th --full
node research/real-fulltext/export.mjs "$OUT/profiles/th-full" intl-word
node research/real-fulltext/verify.mjs
node --max-old-space-size=8192 --expose-gc research/real-fulltext/baseline.mjs \
  "$OUT/profiles/th-full" "$OUT/runs/th-full-frequency" frequency intl-word
~~~

The initial real-data baseline preserves the previous packed reader and per-term chunk-flush builder. It streams the shared token export, avoiding a resident copy of every source document. This builder still does not globally bound pending rare-term postings, vocabulary, metadata or compressed output. Subsequent candidates must address measured limits while retaining exact ranking and eligibility behavior.

Natural judged queries use OR BM25 with positive IDF, k1=1.2, b=0.75, equal title/body term weights and total document length. Query terms are scored once. Results use descending score then ascending opaque ID. Phrase/proximity capability checks are separate from natural-query relevance evaluation.

The evaluator reports binary nDCG@10, recall@100, MRR@10 and precision@10 over every selected query, including zero-hit queries. Recall and ideal DCG use each original positive count, including any positives omitted from a sampled corpus. Unjudged documents receive zero gain. Source callbacks recheck current text before satisfying top-100 eligibility; ranking statistics remain generation snapshots. Completeness is relative to the pinned generation and configured caps: source rechecks can remove stale matches, while newly added documents or terms require an updated generation. Field weights affect scores, not which fields may match.

Index-only builds consume the common saved token stream. Shared segmentation/export cost is separate. Source reads use the actual raw JSONL file; the OS cache is uncontrolled. Initial sequential-query latency is exploratory and differs from a repeated fresh/warm query study. The first token export did not capture Node CPU or peak RSS; those values must not be inferred.

## Bounded builds and query controls

~~~sh
TEXT_SPILL_COMPRESSION=raw node --expose-gc research/real-fulltext/run-spill.mjs \
  "$OUT/profiles/th-full" "$OUT/runs/thai-spill-raw" frequency
node --expose-gc research/real-fulltext/retention.mjs \
  "$OUT/runs/thai-spill-raw" "$OUT/runs/thai-spill-raw/retention.json"
node --expose-gc research/real-fulltext/run-queries.mjs \
  "$OUT/profiles/th-full" "$OUT/runs/thai-spill-raw" "$OUT/runs/thai-touched" touched
TEXT_SOURCE_POLICY=snapshot node --expose-gc research/real-fulltext/run-queries.mjs \
  "$OUT/profiles/th-full" "$OUT/runs/thai-spill-raw" "$OUT/runs/thai-wand-snapshot" wand
~~~

The spill builder defaults to compressed temporary runs; `TEXT_SPILL_COMPRESSION=raw` selects raw varints for temporary data only. Final pages always use the same compression. `TEXT_SPILL_ROWS` and `TEXT_SPILL_POSITIONS` control global pending buffers, with one-entry/largest-document and metadata limitations described in [FINDINGS.md](FINDINGS.md).

Query candidates are `packed`, `touched`, `sparse`, `wand` and `blockwand`. All default to current-source verification. The explicit `snapshot` source policy is a separate immutable-index retrieval contract, useful for comparing with SQLite/Lucene snapshot searches. It forbids a source-filter callback; it cannot silently bypass an application's eligibility policy. Snapshot phrase/proximity searches require stored positions. The default current-source contract remains appropriate when fetched records may have changed or become ineligible.

`TEXT_REFERENCE_RESULTS` names the `results.json` written by `run-queries.mjs`, whose `samples` field is an array of per-query records, for exact ID/score/completeness comparisons. This is the supported reference shape. A paged runner's `results.json` has a numeric sample count, and its `samples.jsonl` is a separate stream; neither is a reference input. `run-paged.mjs` rejects a JSON reference without the required `samples` array with an explicit format error.

`TEXT_RESULT_LIMIT` selects top-k. Report files use `recallAtRetrievedLimit` when the configured limit is below 100; the report's `resultLimit` identifies that cutoff. Limits of at least 100 retain `recall100`, with recall computed over at most the first 100 results. The paged runner applies the same label to each `samples.jsonl` record and to aggregate `results.json` metrics. `TEXT_QUERY_COUNT` limits a screening pilot; reports disclose requested and full-profile query counts and do not label a pilot as a complete sweep. Timed runs record implementation hashes. The spill runner recomputes the token-stream hash while building and checks document/token totals against the shared export manifest.

The sparse and WAND controls remain measured alternatives, not automatic routing rules. WAND retains only eligible top-k hits, but currently reads every query posting page and computes exact contribution bounds on first term use. Block-range skipping reduces scoring work without claiming reduced page I/O. Saved bound metadata is additional to the decoded posting-cache budget.

## Reproducing the mixed cohorts

Run these stages from the repository root after acquisition, using a fresh profile/output location. The corpus adapters assign ascending zero-padded ordinal IDs so the file-backed benchmark can resolve raw-source offsets; the index itself treats IDs as opaque. Original language and passage IDs stay in identity sidecars.

~~~sh
for language in th en zh ja ko ar; do
  python3 research/real-fulltext/extract.py "$OUT" --language "$language" --sample 200000 --queries 100
done
python3 research/real-fulltext/verify-mixed.py
python3 research/real-fulltext/assemble-mixed.py "$OUT"
for size in 10000 100000 1000000; do
  text_profile="$OUT/profiles/mixed-$size"
  text_index="$OUT/runs/mixed-$size-word-positions"
  node research/real-fulltext/export.mjs "$text_profile" intl-word
  TEXT_SPILL_COMPRESSION=raw node --expose-gc --max-old-space-size=6144 research/real-fulltext/run-spill.mjs "$text_profile" "$text_index" positions intl-word
  node --expose-gc --max-old-space-size=6144 research/real-fulltext/run-queries.mjs "$text_profile" "$text_index" "$OUT/runs/mixed-$size-word-query" touched
done
node research/real-fulltext/export.mjs "$OUT/profiles/mixed-100000" character-bigram
TEXT_SPILL_COMPRESSION=raw node --expose-gc --max-old-space-size=6144 research/real-fulltext/run-spill.mjs "$OUT/profiles/mixed-100000" "$OUT/runs/mixed-100000-character-positions" positions character-bigram
node --expose-gc --max-old-space-size=6144 research/real-fulltext/run-queries.mjs "$OUT/profiles/mixed-100000" "$OUT/runs/mixed-100000-character-positions" "$OUT/runs/mixed-100000-character-query" touched
node research/real-fulltext/probe-generations.mjs "$OUT/profiles/mixed-10000" "$OUT/probes/mixed-balanced" 1000
~~~

The probe runner balances its cohort using evaluation sidecars, then drops those labels from index records and query features. Phrase/proximity requests are derived capability tests with independent scan oracles. The natural-query quality sweeps use the original MIRACL judgments.

See [FINDINGS.md](FINDINGS.md) for complete-Thai and mixed-scale results, measured negative controls, source-policy distinctions, and the resident-memory limitation. [COMPARATORS.md](COMPARATORS.md) gives exact-token external-engine reproduction; [COMPARATOR_FINDINGS.md](COMPARATOR_FINDINGS.md) records the completed SQLite/Lucene results.


## Query decoding allocation

The paged research reader now reuses one raw decoding buffer per active query. `TEXT_RAW_SCRATCH=0` retains the owned-output control. [Raw scratch research](RAW_SCRATCH.md) records the qualified ownership/default behavior, allocation reduction, mixed latency result, and unresolved memory and disk gates.


## Paged research file contracts

New paged builds store each opaque ID as UTF-8 JSON string bytes and declare `identityEncoding: "json-string-v1"` in `manifest.json`. This preserves ordinary Unicode, lone UTF-16 surrogates, quotation marks and replacement characters as distinct JavaScript strings. The reader and writer use this single current representation; IDs are decoded directly as JSON strings.

The ID representation costs two quote bytes for an ordinary ID, plus any JSON escaping. A million ordinary ordinal IDs therefore add 2,000,000 identity bytes, with the marker also adding manifest bytes. The manifest records actual payload sizes; reports must include this overhead and the required manifest in storage totals. Posting bytes, scoring bounds and result order are unchanged.

`run-paged-build.mjs` and `convert-paged.mjs` require a fresh or empty output directory. Rejecting nonempty converter output also prevents overwriting input through directory, symlink or hardlink aliases. The paged build runner validates `TEXT_SPILL_BYTES` as a positive safe integer before creating output; its absent-value default is 8 MiB. It verifies the token export digest and document/token totals at input exhaustion, before final merge and manifest publication. A failed fresh build may retain incomplete `documents.bin` and `identities.bin` for inspection, but publishes no manifest on an input-integrity failure and removes owned spill scratch. Retry in another empty output; preexisting files are never cleared by these CLIs.

The exported direct builders `writePagedIndex` and `buildPagedSpillIndex` require all six paged payload names and `manifest.json` to be absent before starting. They reject published or incomplete generations before opening payloads or consuming input, while preserving unrelated files in the destination.

Source-offset tables count original JSONL bytes, including CRLF separators and an unterminated final record, using a fixed-size scan buffer. Their receipt hashes the original bytes. The table and its `.json` receipt must both be absent: exclusive opens reject existing paths, including aliases of the input. Failure closes owned descriptors and attempts to remove only files created by that call. To rebuild successful outputs, choose fresh paths; retry a failed attempt only when both output paths are absent. A zero-limit search preserves term expansion metadata while skipping block-descriptor initialization, posting traversal and source callbacks.

Focused regression sources are `verify-paged-review.mjs`, `verify-paged-cleanup.mjs`, `verify-paged-build-cli.mjs` and `verify-paged-reporting.mjs`; the CLI checks use small synthetic fixtures with per-child time and output limits. These complement the existing query, inflater and spill-resource suites.
