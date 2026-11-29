# Real-corpus full-text investigation

This research continues the synthetic full-text experiments using actual public MIRACL passages and development judgments. It remains outside the package entry point. Earlier findings and the production engine are unchanged.

## Pinned inputs and scope

- Corpus repository: [miracl/miracl-corpus](https://huggingface.co/datasets/miracl/miracl-corpus), revision `d921ec7e349ce0d28daf30b2da9da5ee698bef0d`.
- Topics and judgments: [miracl/miracl](https://huggingface.co/datasets/miracl/miracl), revision `5be20db9509754dadad47689368639fcec739c00`.
- Project documentation/license: [project-miracl/miracl](https://github.com/project-miracl/miracl), revision `fa3a57c89ad8f61f0a02d8c27167d8141cfd77ca`.

The dataset cards declare Apache-2.0. The underlying passages originate in Wikipedia; acquisition preserves the source cards, project license, original document identities and per-file hashes. Raw text, judgments, indexes and result logs belong outside this checkout. The acquisition runner downloads data files directly and never executes remote dataset loading code.

The complete Thai corpus contains 542,166 passages and 539,067,443 UTF-8 title/body bytes. Its 733 development queries have 7,573 judgments, including 1,343 positive judgments. Extraction retains every judged document. This complete-corpus evaluation is distinct from sampled mixed-language pools.

The six corpus-wide pools cover Thai, English, Chinese, Japanese, Korean and Arabic. Each pool unions a deterministic SHA256 bottom-200,000 sample over every corpus shard with all positively and negatively judged documents for 100 deterministically selected development queries. Manifests disclose original corpus counts, sampled/enriched counts, selected/all query counts, original relevant denominators and missing judgments. These easier, judgment-enriched pools cannot support official full-corpus performance claims.

## Analyzer contract

The generic index receives only opaque IDs and title/body fields. Language and relevance labels remain outside the core, in evaluation sidecars. The shared export supplies pre-analyzed per-field tokens to the index builder and comparator adapters.

The word analyzer requests `und` once, records the runtime-resolved locale, and reuses that resolved locale with pinned ICU/Unicode identities for the generation. `und` is not claimed to expose ICU root behavior: it can resolve differently under different process locales. The reader rejects a mismatched ICU/Unicode generation. Normalization is NFC, lowercase, final-sigma folding, then NFC; meaningful marks remain.

Intl segmentation uses ICU's script-sensitive rules and internal dictionary data. Supplying no application language label does not mean the runtime has no linguistic data. A separate generic character-bigram control uses Unicode letter/number/mark runs and requires no application language routing. Its token positions represent bigrams, not words.

## Current executable stages

~~~sh
python3 research/real-fulltext/acquire.py "$OUT"
python3 research/real-fulltext/extract.py "$OUT" --language th --full
python3 research/real-fulltext/extract.py "$OUT" --language en --sample 200000 --queries 100
node research/real-fulltext/export.mjs "$OUT/profiles/th-full" intl-word
node research/real-fulltext/verify.mjs
node --max-old-space-size=8192 --expose-gc research/real-fulltext/baseline.mjs \
  "$OUT/profiles/th-full" "$OUT/runs/th-full-frequency" frequency intl-word
~~~

The initial real-data baseline preserves the previous packed reader and per-term chunk-flush builder. It streams the shared token export, avoiding a resident copy of every source document. This builder still does not globally bound pending rare-term postings, vocabulary, metadata or compressed output. Subsequent candidates must address measured limits while retaining exact ranking and eligibility behavior.

Natural judged queries use OR BM25 with positive IDF, k1=1.2, b=0.75, equal title/body term weights and total document length. Query terms are scored once. Results use descending score then ascending opaque ID. Phrase/proximity capability checks are separate from natural-query relevance evaluation.

The evaluator reports binary nDCG@10, recall@100, MRR@10 and precision@10 over every selected query, including zero-hit queries. Recall and ideal DCG use each original positive count, including any positives omitted from a sampled corpus. Unjudged documents receive zero gain. Source callbacks recheck current text before satisfying top-100 eligibility; ranking statistics remain generation snapshots.

Index-only builds consume the common saved token stream. Shared segmentation/export cost is separate. Source reads use the actual raw JSONL file; the OS cache is uncontrolled. Initial sequential-query latency is exploratory and differs from a repeated fresh/warm query study. The first token export did not capture Node CPU or peak RSS; those values must not be inferred.
