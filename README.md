# StringSearchOnce

An embedded Node.js substring search engine built on compressed, independently
retrievable inverted-index pages. Keep your original records in your own
storage; the index nominates IDs, then your fetch callback retrieves the current
records before ranking and filtering the results.

The runtime uses only Node's standard library. This is not a search server,
database driver, durable queue, or distributed indexing system.

## Use

Use Node.js 18.18.0 or later on the 18.x line, or Node.js 20.5.0 or later.
Build and test this branch with:

```sh
npm ci
npm run check
```

```ts
import { buildPostingGeneration, PostingReader } from 'stringsearchonce';

const rows = [
  { id: '01', names: [{ kind: 'title', text: 'Blue wooden table' }] },
  { id: '02', names: [{ kind: 'title', text: 'โต๊ะไม้' }] },
  { id: '03', names: [{ kind: 'title', text: 'Folding table' }] },
];
const byId = new Map(rows.map(row => [row.id, row]));
const built = buildPostingGeneration(rows, {
  generation: 'catalog-v1',
  kinds: ['title'],
});

// An in-memory example. A persistent adapter can load just the requested pages.
const reader = new PostingReader(built.manifest, {
  async readPages(generation, kind, pages) {
    if (generation !== built.manifest.generation) throw Error('Unknown generation');
    const stored = built.pages.get(kind)!;
    return new Map(pages.map(page => [page, stored[page]!]));
  },
});

const result = await reader.search({
  text: 'table',
  limit: 10,
  fetchSources: async ids => ids.flatMap(id => byId.has(id) ? [byId.get(id)!] : []),
  getId: row => row.id,
  getNames: row => row.names,
});
console.log(result.results);
```

The same API is available from CommonJS. The synchronous builder retains the
input, posting map and completed pages. `buildPostingGenerationInWorker(rows,
options, signal?)` moves that build off the calling event loop; it still has the
array input/output memory contract. The calling thread sends selected fields in
acknowledged batches of up to 256 rows. Large name values can make a batch
expensive to send.

For a bounded build, stream documents in strictly ascending ASCII ID order and
persist each completed page:

```ts
import { buildPostingGenerationFromOrderedDocuments } from 'stringsearchonce';

const manifest = await buildPostingGenerationFromOrderedDocuments(
  readDocumentsInIdOrder(),
  {
    generation: 'catalog-v2',
    kinds: ['title'],
    scratchDirectory: temporaryDirectory,
    runBytes: 8 * 1024 * 1024,
    mergeFanIn: 4,
  },
  {
    async writePage(generation, kind, page, bytes) {
      await saveUnpublishedPage(generation, kind, page, bytes);
    },
  },
);
```

The builder buffers a bounded run of terms and ordinals, spills sorted runs into
its own temporary child directory, and merges a bounded number at a time.
`runBytes` accounts for posting arrays, term strings and their containers; it is
not a total process-memory limit. One source document is indivisible and can
exceed the target. Each sink write is awaited before more output is retained.
The builder removes its temporary child on success or failure. The caller owns
unpublished page cleanup and publishes the returned manifest only after success.
Use this function inside a caller-owned worker when the build must not share the
request event loop.

Keep `stringsearchonce` external when bundling an application. If you inline it,
place the packaged array-builder worker beside the bundle and match its module
format and extension. Use a `.js` ESM bundle with `stringSearchBuilderWorker.js`
or a `.cjs` CommonJS bundle with `stringSearchBuilderWorker.cjs`.

## Index and storage

A build creates an immutable manifest and five groups of compressed
`Uint8Array` pages:

| Page kind | Content |
| --- | --- |
| directory | Sparse upper term fences for lexicon pages |
| lexicon | Sorted terms with inline singleton ordinals or larger-list descriptor ranges |
| descriptors | Fixed-width posting-chunk locations and ordinal fences |
| postings | Sorted integer ordinals encoded as delta-varints |
| ids | ID lengths and ASCII bytes, addressed by ordinal |

Pages use raw DEFLATE compression. Use a unique generation identifier. Build
and store all pages. Construct a reader for the stored generation with the
intended reader options and call `await reader.open()` before making the
manifest visible. Opening reads only the sparse directory. Exact and multi-gram
lookups load the needed lexicon blocks; hot terms seek within independently
paged chunk descriptors instead of loading one large per-term directory. A term
that occurs in one document stores its ordinal directly in the lexicon, with no
posting chunk or descriptor. ID pages retain compact bytes and offsets; only
requested IDs become strings during search.

A `PostingReader` stays bound to one immutable generation. The default cache
layout uses 4 MiB for raw pages, 2 MiB for requested IDs, and 36 MiB shared by
the parsed lexicon, decoded chunks and pinned sparse directory. The directory
has a 32 MiB admission ceiling; its retained charge is reserved from the shared
pool. Supplying any byte-budget option retains independent page, chunk, ID
and lexicon budgets, with omitted values using 4, 4, 2 and 32 MiB respectively.
In that case, `maxLexiconBytes` bounds the directory plus parsed lexicon.
These are retained-cache estimates, not a total V8 heap or process-RSS limit:
active queries also pin the blocks and cursor state they use. Cold loads of the
same pages are shared within one reader. Reuse a reader across searches of the
same generation. The index does not cache source records or access decisions
across searches.

The `PostingPageStore` interface is the only storage boundary. It returns
binary bytes for the requested page numbers and generation. An adapter
chooses how to store them and transport them. The build does not require a
database, and the reader does not write to storage. An application can
publish replacement generations or combine readers with its own live
changes; the library does not provide a mutable index or background
publication lifecycle.

Source IDs are unique strings of 1 to 128 ASCII characters from `0x21`
through `0x7E`. The caller supplies the ordered nonempty name kinds. Default
matching lowercases NFC text and maps Greek final sigma (`ς`) to `σ`, retaining
accents and combining marks. `STRASSE` and `Straße` have different lookup keys.
Search uses Unicode code points. Build and read a generation with the same
Node.js Unicode data version (`process.versions.unicode`). Rebuild the
generation when changing Unicode versions.

## Search order and eligibility

The reader ranks exact names by kind, then whole-name prefixes by kind, then
all-word token-prefix matches, then interior substring matches. Within a tier,
source IDs sort in bytewise order. Words can match different names on the same
record. A query with one ordinary code point has prefix-only coverage.
The reader counts code points in the trimmed query after lowercasing and
normalization by default, or after NFC normalization alone in `caseSensitive`
mode. For example, `İ` can use substring coverage because it lowercases to two
code points. Standalone symbols can also use substring coverage. Queries
containing only multiple ordinary one-character words are not supported.

The fetch callback must enforce the caller's access rules and current source
filters and return at most one current record per requested ID. Deleted,
denied, and stale-name candidates are excluded before the
limit; the reader continues to later candidates when needed. Optional
`filterCandidates` can perform additional eligibility checks. The IDs of its returned
objects select from the originally fetched objects; the filter does not replace the
source objects used for matching or returned to the caller.
When a name-prefix expansion exceeds `maxMatchedTerms`, the reader can nominate
from complete word-prefix groups instead. If one word group exceeds the limit,
its whole incomplete expansion is discarded; the remaining complete groups
supply a candidate superset and current source names still verify every word.
A complete empty group proves that tier empty. If no complete group is
available, the request retains the matched-term error. Source and cursor work
limits still apply to every plan.

A changed name absent from the built snapshot cannot be discovered just by
rechecking the source rows. Rebuild or provide a live overlay at the application
layer.

Use `reader.searchPage` for signed keyset pagination. Supply the same
`scopeKey`, query and server-only `signingKey` on each page. Include
the actual caller identity, collection and filters in the scope. A different
generation, query or scope invalidates the cursor. Live name edits can move a
row across the cursor and cause skipped or repeated results. To restart on
such edits, include a source revision in `scopeKey` and start a new traversal
when the revision changes. `searchAfterRank` continues
after a rank and source-ID boundary for applications combining ranked streams.

## Multiple generations

Use `reader.idBatches()` to enumerate a generation's IDs in ascending order
using only ID pages. Batches are readonly.

```ts
for await (const ids of deltaReader.idBatches())
  for (const id of ids) affectedIds.add(id);

const page = await PostingReader.searchCompositePage([baseReader, deltaReader], {
  text, fetchSources, getId, getNames, scopeKey, signingKey, cursor,
  readLive: (after, limit) => findCurrentMatchesAfter(after, limit),
});
```

All readers must use the same ordered kinds. The optional live callback
returns a bounded prefix of distinct, eligible matches in the same rank/ID
order, strictly after the supplied boundary. Use the same current-record,
name ranking and access policies for every stream. Each page keeps the first
match per ID in rank order. Ties keep the first reader's result, with live
results last. The page reads at most one prefix of `limit + 1` hits per stream.
Reader work limits apply to each reader. Bound live work in `readLive`.

Pass `nextCursor` with the same ordered generations and kinds, query,
`caseSensitive` setting, `scopeKey`, signing key and live-stream presence.
Live edits can move a match across the cursor. Include a live revision in
`scopeKey` to restart traversal on such edits. The caller owns live nomination,
source reads and publication.

Source-fetch batches adapt to remaining result demand and the observed acceptance
rate within each rank tier. The caller's `batchSize` remains a ceiling. Rows fetched
beyond the required result and lookahead prefix are not ranked.

The reader has explicit limits for cache size, lexicon size, candidate reads,
and cursor work. Exceeding a limit throws rather than returning silently
truncated results. If multiple work limits are insufficient, batching can affect
which exhausted limit is reported first.

`POSTING_INDEX_COMPATIBILITY_VERSION` identifies the stored index contract:
page encoding plus persisted normalization, token and gram semantics. Its value
is `1` for the paged dictionary and descriptor layout. Applications can include
it in their own index fingerprints without rebuilding for unrelated package
releases. This format requires rebuilding derived indexes before switching
readers; it does not read format-0 pages. Keep the publication switch separate
from page construction, and do not point older readers at the replacement
manifest. Signed-cursor compatibility is tracked separately.

## Low-level candidate traversal

`PostingReader.termIdBatches` enumerates IDs from exact posting-key groups. Its
`batchSize` is a positive safe integer; `maxCursorSteps` is a nonnegative safe
integer, with zero permitting no cursor advancement.

`PostingReader.rankCoverage` creates a stateful, request-local membership
checker for an ordinary query and numeric tier. Await each probe before starting
the next. Backward IDs remain supported. Concurrent consumers create independent
checkers, even when sharing a reader. Discard a checker after any rejection;
a new request creates a fresh checker. `FuzzyReader` uses one sequential checker
per search and does not retain it after the request.

## Tests and benchmark

```sh
npm run check
npm run bench
# After building, choose a generated corpus size:
node bench/search.mjs 33000
```

The tests cover binary pages, Unicode ranking, current-record verification,
permissions supplied by the caller, signed pagination, cold/warm decoding
the bounded builder's spill/merge cleanup, lazy dictionary/descriptor reads
and both module formats' worker entrypoint. The benchmark uses a generated
catalog and an in-memory page store. Its latency measures the engine and
callback path, not network or real database latency. No comparative claims
about other engines are made.

MIT licensed.

## Optional fuzzy search

The separate `stringsearchonce/fuzzy` entrypoint adds typo tolerance without
loading fuzzy code or a fuzzy index for ordinary consumers. Build its sidecar
from the same immutable rows and ordered kinds as the native generation. Publish
both manifests and page sets together.

```ts
import { buildPostingGeneration } from 'stringsearchonce';
import { buildFuzzyIndex, FuzzyReader } from 'stringsearchonce/fuzzy';

const rows = [{ id: 'item-01', names: [{ kind: 'title', text: 'Coffee kettle' }] }];
const native = buildPostingGeneration(rows, { generation: 'catalog-v1', kinds: ['title'] });
const fuzzy = buildFuzzyIndex(rows, native.manifest);
const reader = new FuzzyReader(
  native.manifest,
  { async readPages(_generation, kind, pages) {
    return new Map(pages.map(page => [page, native.pages.get(kind)![page]!]));
  } },
  fuzzy.manifest,
  { async readPages(_generation, pages) {
    return new Map(pages.map(page => [page, fuzzy.pages[page]!]));
  } },
);
const source = new Map(rows.map(row => [row.id, row]));
const result = await reader.search({
  text: 'cofee', scope: 'whole', radius: 1, metric: 'osa',
  fetchSources: async ids => ids.flatMap(id => source.has(id) ? [source.get(id)!] : []),
  getId: row => row.id,
  getNames: row => row.names,
});
```

The application owns storage and source authorization. `fetchSources` may omit
denied or deleted records; `filterCandidates` may exclude additional rows.
Current names are verified before ranking and applying the result limit.

### Matching and order

Edits count Unicode code points. `metric: 'levenshtein'` allows insertion,
deletion and substitution; `'osa'` additionally allows an adjacent
transposition. OSA is not unrestricted Damerau–Levenshtein: `ca` to `abc`
costs three. The default metric is OSA and the default radius is one; radii zero,
one and two are supported. `radius: 'adaptive'` deliberately permits zero
edits below three normalized code points, one below seven, and two thereafter.

Default normalization matches ordinary search: NFC, lowercase, final-sigma
normalization, NFC, then trim. Accents and Thai marks remain. With
`caseSensitive: true`, the edit metric uses case-preserving NFC text. Separate
terminal profiles share packed trie edges; case-sensitive candidates are not
nominated by applying the same radius to a lowercase query.

| Scope | Fuzzy acceptance |
| --- | --- |
| `whole` (default) | A complete name or whitespace token |
| `prefix` | A complete match or a prefix of a name/token |
| `infix` | A complete match or a contiguous window inside one name |
| `multiword` | Every query word matches a token; the total edit cost fits the radius |

Multiword matching may use different names, any word order, or the same token
more than once. It is not a positional phrase. Its final token permits prefix
completion unless `lastWordPrefix: false`. Unlike ordinary search, an enabled
fuzzy multiword query can answer all-single-character inputs such as `a b`.
Raw prefix/infix distance permits an empty window when query length does not
exceed the radius; choose an adaptive radius when broad short queries are
undesirable.

Existing ordinary tiers come first, even when an ordinary hit is outside the
selected fuzzy scope. Fuzzy-only hits follow by edit distance, then whole-name,
token, prefix or infix match, configured kind priority, and ASCII ID. Multiword
ties use the best participating kind. Fuzzy hits have `stage: 'fuzzy'`,
`distance` and `scope`.

`activation: 'underfilled'` is the default and skips fuzzy work when a
nonpaged ordinary result already fills the limit. `'always'` evaluates fuzzy
candidates in that case too; `'off'` uses only ordinary retrieval.
An empty query returns no rows and does not load the sidecar. Zero-edit requests
can still use fuzzy retrieval: a current name edit can promote an indexed match
to an ordinary tier absent from the snapshot. Use `activation: 'off'` for explicit
ordinary-only retrieval.

### Work, memory and cancellation

`FuzzyReader` reads packed trie pages and native directory pages on demand.
Its trie, directory, lexicon, posting and ID caches share one 8 MiB accounting
budget across optional readers in one JavaScript realm, including ESM and CommonJS
imports. Node.js worker threads have separate realms and cache budgets. Accounting
includes payloads and conservative entry/string overhead.
It does not evict a separate ordinary reader's caches. Optional `posting`
constructor options can further restrict individual native caches.
`maxIndexBytes`, when supplied, limits the logical on-disk sidecar size;
there is no default whole-index allocation or size limit.
`await reader.open()` warms only the root page. `reader.cacheUsage()` reports
this reader's caches and the shared accounting total. After active requests and
reader-owned fills settle, `reader.clearCache()` releases this reader's retained
cache entries. An aborted request can leave shared native posting fills running;
an earlier clear does not prevent those fills from caching their results. Fuzzy
trie fills started before a clear still serve their waiters, but do not retain
their completed pages.
An ordinary `PostingReader` keeps its opened directory fences when
`clearCache()` evicts its other caches.

The cache budget is not a total process-memory limit: runtime, caller records,
active query state and temporary decoding allocations are separate. Work
ceilings bound query enumeration, and simultaneous queries have separate active
state. The array builder retains its dictionary and output during construction;
it is not a bounded streaming builder.

Search defaults are 10 results, 64 sources per batch, 10,000 source candidates,
1,000,000 cursor steps, 1,000,000 trie states, 30,000 term keys and 20,000,000 edit
cells. Configure `limit`, `batchSize`, `maxSourceCandidates`,
`maxCursorSteps`, `maxStates`, `maxTermKeys` and `maxEditCells` explicitly
when needed. Source and cursor budgets span ordinary and fuzzy work, including
snapshot coverage checks for current ordinary ranks.

Results report work counters, `complete` and `reasons`. A reached work ceiling
returns `complete: false`; its partial matches are not a guaranteed global
top-k prefix and do not receive a continuation cursor. Verification cannot
recover candidates excluded by a work ceiling. If ordinary search ends at a
source or matched-term limit before returning its cursor total, `cursorSteps`
omits that failed ordinary stage. Broad fuzzy/infix queries can still be expensive.

An `AbortSignal` is checked between bounded fuzzy traversal chunks and source
operations. Fuzzy traversal yields to the event loop, but sharing a thread
still consumes CPU. Ordinary prefix-page enumeration does not check the signal;
that phase detects cancellation at a later wrapped source operation or after
ordinary search returns. In-flight caller callbacks settle before their result is
used. An aborted cold-load waiter detaches independently; the reader-owned
immutable cache fill can continue for other waiters.

### Pagination and generation changes

`searchPage` adds the same `scopeKey`, `signingKey` and optional `cursor`
shape as ordinary paging. Both cursor phases bind the literal query text
normalized to NFC, retaining its case and whitespace, plus the generation, case
mode, metric, radius, scope, final-word policy, activation and caller scope.
Pages exhaust ordinary hits before fuzzy-only hits. An exactly full final
ordinary page performs fuzzy lookahead so a subsequent cursor can reach fuzzy
rows. Denied or stale rows do not prove that another page exists.

Fuzzy ranking uses every admitted current candidate before taking a page; it
does not stop at a snapshot-distance boundary. A row is excluded as ordinary only
when the snapshot nominates it at its current best ordinary tier. A row reached
through an unchanged indexed name can therefore remain a fuzzy hit after another
name is edited to an exact match. Keep the source view stable
across pages, or include a source revision in `scopeKey` and restart after
rank-changing edits. Rechecking sources removes stale matches but cannot
discover newly introduced names absent from the indexed snapshot. Rebuild and
publish a matching native/fuzzy generation for those changes.

The ordinary `readLive` composite contract has a different rank boundary and
is not a fuzzy overlay. This module does not introduce a mutable index service.
