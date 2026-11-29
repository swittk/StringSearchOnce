# Unicode and multilingual experiments

These prototypes do not change production source, package exports, or index
format. They separate text equivalence, edit units, and original-source offsets.

| Candidate | Matching contract |
| --- | --- |
| strict | Existing NFC, lowercase, final-sigma fold, NFC, trim |
| latin-accent | Optional Latin diacritics removal; Thai marks retained |
| thai-sara-am | Optional sara-am representation matching, preserving tone marks |
| compatibility | Broad NFKC, including width, ligature, superscript and subscript equivalence |
| drop-marks | Rejected negative control: erases Thai vowels and tones |
| casefold.mjs | Official C/F full case folding with canonical caseless matching |

The existing lowercase-plus-sigma policy is not full Unicode case folding:
Straße and STRASSE remain different keys. Full folding changes that contract and
requires a pinned mapping table. The experiment loads official data supplied by
the caller; it does not add a vendored runtime table.

The narrow Thai profile matches sara am and its decomposed representation,
including preceding tone-mark order. It does not remove tones or rewrite
arbitrary Thai mark order. NFKC alone does not resolve every tone-order case.

Code-point and grapheme edit distances are separate product choices. Changing
all three code points in the synthetic Thai cluster กิ่ to ขู๊ costs three
code-point edits but one grapheme edit. Deleting 👩🏽‍💻 costs four versus one.
A grapheme radius is not a faster or universally better version of the same
distance.

## Original-source covers

The exports normalizeWithSourceMap and sourceCover map a nonempty half-open
normalized-code-point range to an original UTF-16 source cover. The output key
always equals the complete normalizeText result. Original graphemes remain
whole; adjacent groups merge when normalization crosses a boundary. Unexpected
wider context explicitly reports whole-source-cover rather than a false exact
offset. Partial expansion/emoji matches can therefore highlight a larger cover.

Use trim: false if passage offsets were computed without trimming. Generate maps
for retrieved snippets; measured mapping cost is much larger than normalization.

## Run

Build the package first, then run:

~~~sh
node research/advanced/unicode/verify.mjs ./dist/index.js
node research/advanced/unicode/bench.mjs 100000 ./dist/index.js
~~~

Optional official data: supply NormalizationTest.txt, GraphemeBreakTest.txt and
CaseFolding.txt from the matching Unicode release in one directory.

~~~sh
node research/advanced/unicode/verify.mjs ./dist/index.js /path/to/ucd
node research/advanced/unicode/bench.mjs 100000 ./dist/index.js /path/to/ucd/CaseFolding.txt
~~~

The runner does not download or vendor data. Official locations are
https://www.unicode.org/Public/VERSION/ucd/NormalizationTest.txt,
https://www.unicode.org/Public/VERSION/ucd/auxiliary/GraphemeBreakTest.txt, and
https://www.unicode.org/Public/VERSION/ucd/CaseFolding.txt.
Verification records their SHA-256 hashes and Node/ICU/Unicode versions.

## Measured results

On generated mixed-script strings under Node 20.11.1 / ICU 73.2, median CPU-path
wall times from five measured samples after warmup were:

| Operation | Count | Median ms |
| --- | ---: | ---: |
| Strict normalization | 100,000 fields | 81.33 |
| Latin accent profile | 100,000 fields | 204.22 |
| Narrow Thai sara-am profile | 100,000 fields | 155.57 |
| NFKC profile | 100,000 fields | 92.27 |
| Full Unicode case folding | 100,000 fields | 216.32 |
| Code-point segmentation | 100,000 fields | 27.70 |
| Grapheme segmentation | 100,000 fields | 2,003.72 |
| Code-point edit distance | 10,000 pairs | 22.38 |
| Grapheme edit distance | 10,000 pairs | 165.30 |
| Strict source-cover mapping | 10,000 fields, three samples | 504.07 |

The 1,530-entry Unicode 15.0 full-fold map serialized to 21,053 bytes, or 7,734
raw-DEFLATE bytes. That is a serialized table size, not JavaScript Map heap use.

A 10,000-row public-API projection experiment produced compressed indexes of
209,251 bytes (strict), 207,785 (Latin accents), 208,976 (Thai sara am), and
208,655 (NFKC). These small differences do not establish an index-size advantage.
Each profile was applied at build, query, and current-source verification time.
Fresh-reader runs clear reader caches, not the operating-system cache. One
sample per query is diagnostic I/O evidence, not a latency percentile.

Global mark removal collapsed meaningful Thai tone/vowel distinctions. Latin
accent folding also collapsed dotted-I and accented-Latin distinctions. NFKC
collapsed subscript, superscript and circled numeral distinctions. The narrow
Thai profile preserved every deliberately distinct pair in this fixture; that
is a bounded result, not a general linguistic quality guarantee.

## Qualification and limits

Node 20.11.1 / ICU 73.2 passed 19,074 official Unicode 15.0 normalization records
and 602 grapheme tests. Node 22.22.1 and 24.14.1 / ICU 78.2 passed 20,034 Unicode
17.0 normalization records and 766 grapheme tests. These validate the native
normalizer/segmenter and prototype maps, not an independent normalizer.

All three runs also passed 1,600 independently enumerated radius-one pairs,
78 actual reader/oracle queries, two documented short-query rejections, and
over 65,000 source-cover windows. No whole-source fallback was needed.

Timing and quality inputs are synthetic. This is not an empirical typo corpus.
The prototype does not provide full language-specific collation, word
segmentation, or transliteration. A production profile requires an explicit
generation identity and consistent builder, query, and source verification.
ICU/Unicode and optional mapping-table versions belong in that identity.

## Primary references

- [UAX #15](https://www.unicode.org/reports/tr15/): canonical versus compatibility equivalence and normalization at concatenation boundaries.
- [UAX #29](https://www.unicode.org/reports/tr29/): grapheme rules and Thai word-boundary tailoring.
- [Unicode 17 chapter 16](https://www.unicode.org/versions/Unicode17.0.0/core-spec/chapter-16/): Thai marks, sara am and tone rendering.
- [Unicode 17 chapter 3](https://www.unicode.org/versions/Unicode17.0.0/core-spec/chapter-3/): C/F full folding and D145 canonical caseless matching. The experiment uses NFD before folding and NFC afterward to store those equivalence classes in composed form.
