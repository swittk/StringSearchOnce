# Architecture after the comparisons

## Keep the matching contracts separate

The experiments support four retrieval families. They do not support replacing
ordinary search with one universal scorer.

| Family | Meaning and order | Index payload |
| --- | --- | --- |
| Ordinary strings | Existing exact, prefix, word-prefix and substring tiers; kind then ID | Existing name/word keys, character grams and document ordinals |
| Typo-tolerant strings | Explicit whole, prefix, infix or multiword edit contract; ordinary results first | Term dictionary or optional compact trie, plus ordinary posting references |
| Literal long text | Contiguous normalized text, with parent-document deduplication | Document or passage grams; optional code-point positions |
| Full text | Analyzer-defined words, phrases and ordered proximity; snapshot relevance score then ID | Term frequencies, per-field token positions, document lengths and corpus statistics |

Literal long-text benchmarks return any ten eligible matching documents. Their
candidate order is deliberately not a common relevance ranking. The verifier
compares complete matching sets separately. A production API must choose a
rank contract before exposing pagination.

A fuzzy multiword query is also not a phrase. In the current experiment its
words may occur in different names, in any order, and may reuse an occurrence.
The total edit budget spans the query. Full-text phrases require distinct token
positions, preserve order, and cannot cross fields.

## Share the machinery that has the same meaning

Generation identity, document ordinals, external IDs, integer encoders,
independent compressed byte ranges, page-store callbacks, retained-cache
accounting and explicit work budgets can be shared. Optional sections should
load only when their feature is requested.

The packed fuzzy sidecar is the best demonstrated example of this boundary:
it navigates terms independently and reuses native posting and source access.
It should not require changes to ordinary ranking or load itself for an
ordinary query.

Full-text postings need term frequencies and positions that ordinary postings
do not carry. The storage contract can still return immutable byte ranges.
Sharing a store or integer codec does not require interpreting every payload as
the ordinary index format. Avoid generic runtime machinery unless measurements
show it helps these actual layouts.

The research keeps independent implementations where that makes alternatives
comparable. It is not a consolidated production kernel, and duplicate prototype
code should not be promoted wholesale.

## One normalization owner

Index construction, query preparation and current-source verification must use
the same declared text profile. The strict profile remains the existing
NFC/lowercase/final-sigma policy. Optional Latin accents, Thai sara-am forms and
full Unicode folding change equivalence and need explicit generation identity.

Analyzer identity also includes tokenization and its Unicode/ICU data version.
Thai word segmentation belongs to the full-text analyzer. Keyboard substitution,
phonetic matching and transliteration were outside this investigation.

Normalize complete source fields before dividing them into passages. Fragment
normalization can change composition at boundaries. A passage offset counts
normalized code points; a full-text position counts tokens within one field;
a displayed source cover uses original UTF-16 offsets. These are three distinct
units, even if all are encoded as integers.

Original-source covers are calculated after retrieval. Their measured cost and
conservative grapheme coverage make them unsuitable as an invisible step on
every ordinary candidate.

## One current-source admission boundary

Nomination produces candidate IDs; it does not grant access or prove a current
match. Fetch current records through the caller's callback, apply eligibility,
and run the mode-specific verifier before satisfying the result limit.
Deduplicate parent documents before stopping, and continue after denied,
deleted or duplicate candidates.

Verification cannot recover a record that nomination omitted. A gram threshold
needs a recall argument; an adaptive edit-length rule is a policy exclusion;
a work cap is incomplete coverage. Report these separately.

Rechecking current text removes stale nonmatches. It does not make new words,
new positions or new names discoverable in an old immutable generation.
Full-text scores and corpus statistics also remain snapshot values. Updates
need a new generation or a separately specified overlay. None of the prototypes
claims complete current-state relevance after edits.

## Budgets and continuation

Keep result-limit reached, exhaustion of the matching set, and incomplete
coverage distinct. A successful request for ten results does not enumerate
every match. A capped search cannot be presented as an exhaustive empty result
or a globally best top ten.

An eventual ordinary cursor follows tier/kind/ID. A fuzzy cursor also needs
distance and scope. A full-text cursor follows snapshot score/ID and analyzer
policy. Each binds generation, query, access/filter scope and relevant feature
settings. Stable pagination and live overlays are integration work still to be
qualified; the experiments do not add cursors to these new modes.

## Integration order supported by evidence

1. Retain the compact optional fuzzy trie and native-only fallback. Decide
   activation and short-query policies using representative typo queries.
2. Keep strict multilingual behavior, with explicitly selected equivalence
   profiles and on-demand source covers.
3. Choose a literal-text candidate by measured source-read cost and index
   footprint. Passing paragraphs through a name index is not automatically
   economical, and boundaries require explicit coverage.
4. Develop full text as a separate token/position section with compact readers.
   Keep frequency-only and alternative rank-selection strategies as controls.
5. Define generation updates, cancellation, streaming builds, bounded
   concurrency and pagination before exposing shipping APIs.

These decisions preserve useful candidates without claiming that the measured
synthetic workload establishes one universally optimal search architecture.
