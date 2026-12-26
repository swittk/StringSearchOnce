# Full-text search

Import the optional full-text API from `stringsearchonce/fulltext`. The root
`stringsearchonce` entry continues to contain the substring API. The full-text
runtime uses Node's standard library and caller-provided byte storage.

## Build and publish a generation

`buildFullTextIndex` consumes an `AsyncIterable<T>`. Supply a unique string ID
and two text fields for each document. Input order is unrestricted; IDs must be
unique within the generation. The fields have no application-specific schema.

```ts
import {
  buildFullTextIndex, FullTextReader,
  type FullTextByteSink, type FullTextByteStore,
} from 'stringsearchonce/fulltext';

type Article = { key: string; heading: string; text: string };
const getId = (article: Article) => article.key;
const getFields = (article: Article): readonly [string, string] =>
  [article.heading, article.text];

// Supply these adapters from your storage implementation.
declare const unpublished: FullTextByteSink;
declare const stored: FullTextByteStore;
declare const articles: AsyncIterable<Article>;
declare const temporaryDirectory: string;
declare function fetchCurrentArticles(ids: readonly string[]): Promise<Article[]>;

const manifest = await buildFullTextIndex(articles, {
  generation: 'articles-42',
  scratchDirectory: temporaryDirectory,
  getId,
  getFields,
}, unpublished);

// Persist this complete manifest, then atomically select it for new readers.
const reader = await FullTextReader.open(manifest, stored);
const page = await reader.search({
  text: 'solar energy',
  mode: 'and',
  limit: 20,
  fetchSources: fetchCurrentArticles,
  getId,
  getFields,
});
for (const hit of page.results) console.log(hit.object, hit.score);
```

The builder returns the manifest only after all output writes and owned temporary
cleanup have settled. The caller reserves the unpublished generation, cleans up
incomplete destination writes after a failed build, and publishes the successful
manifest. Existing readers remain bound to their original generation.

A sink implements `write(generation, stream, offset, bytes)`. It must consume the
borrowed bytes before its promise settles; the builder may reuse their backing
afterward. Writes are sequential, in chunks of at most 64 KiB. An empty stream
receives one empty write. Store the final manifest as returned, including its
source and layout metadata.

The default builder reorders internal document ordinals to group related
postings. It keeps the caller's original string IDs in compact identity storage
and stores a packed map from posting ordinals back to those IDs. IDs whose input
order has no version 2 form are sorted by their JSON bytes if `reorderingBytes`
has room, so that neighbors share long prefixes. Reordering
preserves the caller's IDs, exact scores, and score/ID result ordering. The
returned `layout.remappedDocuments` pins the identity pages, their directory,
the ordinal map, and the required full-width document-length metadata.

Version 1 stores framed IDs. Version 2 stores a ranked graph of the original
JSON bytes when it fits in one directory page and takes at most the space
of the version 1 directory alone. Each edge references an earlier node with
a known row count. Selecting by ordinal skips entire subtrees and keeps the
stored order even when edge labels repeat. The pages file still
contains its required header. Readers supporting only version 1 must be
updated before deploying a version 2 generation.

The sink always receives `document-identities.offsets`,
`document-identities.pages`, `document-permutation.bin`, and
`document-lengths.packed`, together with the posting, score, and other metadata
streams. Persist all of them. The packed length stream supports both prepared
opening and exact paged lookups, including indexed lengths above 65,535.

Set `persistDocumentLengths: true` to add `document-lengths.u16`, an optional
raw preparation stream. The default is `false`. This option adds two bytes per
document and a `layout.documentLengths` manifest pin. It lets opening copy the
prepared values directly; the required packed stream remains available for
full-width lookups. Values of 65,535 in the raw stream are overflow sentinels,
including an indexed length of exactly 65,535.

The default builder produces `hybrid-remapped-packets-v2` generations. Posting
packets share entropy models and term directories; exact scores are calculated
from stored frequencies and document lengths. The score stream is empty for
this profile. OR and AND scoring do not read position packets.

Position packets store residues, not positions. For each posting and field
they record which positions modulo 12 occur, as one 12-bit mask. The mask is
encoded as one of the values its frequency and document length allow, all
equally likely, so every field decodes in constant time. A phrase or `near`
query uses the masks to rule out rows and then checks the remaining rows
against the fields returned by `fetchSources`. The masks never rule out a row
whose indexed text matches. The manifest records `source.positions` as
`'residues'`.

Set `compressPositions: true` to select the separate profile with exact
positions in independent 8 KiB pages, using DEFLATE only when a page becomes smaller. The
default is `false`. Its storage and decoding costs depend on the data; compare
complete generations when choosing a profile. Keep the complete returned
manifest: `layout.positionPages` records the logical position extent, while
the position-stream pin and byte-store requests describe physical bytes.

Compaction can produce the default profile from any segments. It cannot produce
the exact-position profile from segments that only hold residues; rebuild from
the source text for that.

The reader selects its implementation from the stored format. Packet
subversion 4 shares identical short-term probability models and omits long-term
decoder tables that the segment never uses. A fixed context directory preserves
constant-time model selection. Small incremental segments avoid paying for
unused large-segment probability tables.

The builder selects subversion 8 when offsets fit in four bytes and there are
at least 128 long-list blocks. It compresses the long-list directory in pages
of up to 128 descriptors and a copy of the next descriptor for end offsets and
threshold witnesses. The final page ends with the terminal offsets and zero
padding. A trailing offset table locates each page. A page that would expand
stays raw. The reader restores one page at a time and charges retained pages to
the shared cache.
Subversion 8 also takes short-list document frequencies from the term
metadata. At each 256-term restart the frequency column begins with one byte
per preceding short list in the current 32-list frame, storing the frequency
minus one. Lookup and sequential enumeration reconstruct the same prefix
without fetching the preceding shard.
One model byte precedes each non-inline long head frame. Gap width, repeated
terms and title counts select one of 64 distributions. Each distribution
occupies 252 cumulative 16-bit endpoints. The reader expands only requested
distributions into cache entries of 5,104 payload bytes each. A direct
state-to-symbol byte table shares a single decoding word per symbol.
Both subversions store bounded score witnesses in the descriptor.
These witnesses preserve exact score evaluation and
can tighten pruning for nonnegative field weights. Values that do not fit use
literal score bounds. The initial indexed shortlist may use a certified score
floor; if source filtering makes that shortlist insufficient, the retry obtains
a new threshold from eligible sources.
Deploy a reader that supports the new subversion before publishing a newly built
packet generation to an application.

A reader adapter implements `read(generation, stream, offset, length)`. Return
exactly that immutable byte range as a `Uint8Array` or `Buffer`. Later operations
must not overwrite the returned backing. Queries borrow these bytes; opening a
persisted length stream copies bounded ranges into its owned plane. The caller
owns adapter connections and their lifetime.

Use `await FullTextReader.open(manifest, stored, options)` to prepare document
lengths before serving queries. Without an optional raw preparation stream,
opening retains the packed representation when it is smaller than two bytes
per document and fits the total cache budget. Its reservation is the packed
file size plus 256 bytes of bookkeeping; full-width exceptions remain in that
same representation.

Otherwise, when it fits, opening prepares a uint16 plane of two bytes per
document plus a 256-byte accounting reserve. It loads the optional raw stream
when present or decodes the required packed stream into that plane. Preparation
uses bounded input ranges, validates extents, and verifies the persisted
stream's SHA-256. No second full-width length array is retained.

A dense value of 65,535 triggers an exact lookup through the generation's
full-width document metadata. Packed length pages decode independently, so
overflow and unprepared queries can read the needed page without loading every
document length. If neither prepared representation fits, opening returns a paged reader
without reading storage. `new FullTextReader(manifest, stored, options)` selects
that paged path directly and performs no reads during construction.

Opening accepts an optional `signal`. Cancellation or a read failure rejects
without publishing a reader and releases owned preparation state. While loading
a persisted length stream, an invalid extent, range, or hash also rejects
opening; it is not silently replaced by reconstruction. Outstanding caller reads
settle before rejection; opening never closes the caller's store.
The opening signal does not become a cancellation signal for later queries.

## Queries and current sources

Queries match exact analyzer tokens. The default mode is `and`.

| Mode | Matching rule |
| --- | --- |
| `or` | At least one query token occurs in either field. |
| `and` | Every query token occurs; tokens may occur in different fields. |
| `phrase` | Query tokens occur consecutively in order within one field. |
| `near` | Query tokens occur in order within one field, with at most `slop` extra intervening positions. |

The builder retains position filters. `slop` defaults to zero. BM25 scoring uses the
indexed document statistics, with default field weights `[3, 1]`; a query can
supply another pair of nonnegative weights. Results are ordered by score, then
ID. Supported weight profiles use pruning bounds; other weights retain exact
results through the existing unpruned path.

`fetchSources` applies the caller's permissions, filters, and current-record
selection. It may omit unavailable or ineligible IDs. The reader verifies the
query against the returned current fields before accepting each hit. Returned
`object` values retain the original caller object identity. The library retains
only the current source batch and accepted top-k objects, alongside its traversal
state. `sourceBatch` defaults to 64.

Scores, `stats` and the selection and order of the results depend on the whole
index, including rows that `fetchSources` withholds. Where results must not depend
on such rows, keep an index per audience.

Request order and grouping depend on the traversal. A search may request an ID
again when it needs another exact pass; callbacks must not depend on a particular
request count or order. An error from a callback rejects the operation and never
triggers a traversal retry.

A generation describes the text indexed at build time. Source verification can
reject stale candidates; it does not index new text or recompute document scores
from changed fields. A row whose text changed after indexing can still be
returned when it holds the query tokens and its current text satisfies the
query. Build a new generation when indexed text changes. Keep
source inputs, query options, and adapter bytes immutable for each operation.

Successful results contain `generation`, `results`, `complete: true`, and work
counters in `stats`. There is no approximate candidate cap or silent partial
answer in this API. Substring matching remains available from the root entry.

## Analyzer identity

The default analyzer uses `Intl.Segmenter` word segmentation with the undetermined
locale and the existing Unicode normalization/case-folding rules. No language
routing table or language-specific query exception is used.

`createFullTextAnalyzer('intl-word', locale)` selects an explicit locale.
`createFullTextAnalyzer('character-bigram')` selects a distinct character-bigram
profile for both indexing and querying. Persist the analyzer returned by the
factory without editing its identity fields.

An analyzer pins its ICU, Unicode, and resolved locale identity. Build and query
a generation on a compatible runtime. Support for the package's Node versions
does not promise that one generation can move across different ICU/Unicode
versions unchanged. Rebuild the generation when changing its analyzer runtime.

## Memory, construction, and cancellation

`pageCacheBytes` defaults to 8 MiB. It is the total charged budget for prepared
document lengths, retained cache backing, and directory/dictionary/decoder
reservations. Prepared lengths reduce the remaining page-cache budget. Identity
pages, ordinal-map pages, and decoded full-width length pages use that shared
cache. `cacheUsage()` reports the combined charge and original total limit.

Process RSS also includes the Node runtime, JavaScript and native allocations,
active query state, and caller-owned data. Queries have independent traversal
state and may overlap; aggregate memory depends on query lengths, result limits,
source batches, and caller concurrency. Measure reader-only and build-process
memory separately when sizing a deployment.

`clear()` retires page and dictionary state. A reader returned by `open()` keeps
its immutable prepared lengths across clears, including its accounting
reserve. Pending cache owners retain their charge until their reads settle.
Clearing does not cancel queries or close the caller's byte store. Bytes still
held by an active query remain valid across a clear. To release a reader
completely, let its searches settle, release the reader reference, and manage
caller-owned adapter connections separately. The public reader has no `close()`
method; releasing references makes its remaining owned state eligible for
ordinary garbage collection.

Build controls are specific budgets:

| Option | Default | What it bounds |
| --- | --- | --- |
| `runBytes` | 8 MiB | Estimated pending spill entries; one input document remains indivisible. |
| `mergeFanIn` | 32 | Simultaneous inputs in a spill merge. |
| `reorderingBytes` | 512 MiB | Tracked graph, permutation, identity and conversion workspace, including staged packet payloads. |
| `scoreDictionaryBytes` | 64 MiB | Exact-score dictionary workspace for the page-compressed profile. |

The default packet profile computes scores from exact posting frequencies and
indexed lengths, so it does not construct a score dictionary. Its
`scores.bin` stream is empty regardless of `scoreDictionaryBytes`.

For the page-compressed profile, a score dictionary that cannot fit its budget
uses exact literal scores. Set `scoreDictionaryBytes` to zero to select literal
scores directly for that profile. The returned layout records the score mode
and actual stream sizes.

The reordering budget is separate from the pending spill-entry budget. A
reordering workspace request that exceeds its budget rejects the build.
Changing the score-dictionary limit does not remove the required packed length
stream.

These controls bound particular owners and estimates. Total process memory
also includes JavaScript objects, native codec state, and caller allocations.
Conversion temporarily retains a source representation and its successor;
scratch disk is proportional to the index. The builder creates a unique child
under `scratchDirectory` and removes only that owned child. Run construction in
a caller-owned worker when its CPU and local I/O should not share a request
loop.

Generation storage includes every sink stream and the complete serialized
manifest. A source adapter may also require its own records or lookup data.
Include those artifacts and the deployed package when measuring the complete
application footprint.

Both build and search accept `signal`. Cancellation is cooperative at source,
traversal, conversion, and storage boundaries. Callback errors and abort reasons
propagate; outstanding caller callbacks must settle before their operation can
finish. A search which has begun to load the score table or the compact page
directory of a generation into the page cache, for all later searches, also
finishes that load first. It checks the signal between term lookups and between
blocks of postings, so a lookup which has begun still reads its few pages.

## Package deployment

Both ESM and CommonJS expose the same public full-text API. Importing the
full-text entry loads the reader; the first `buildFullTextIndex()` call loads
the separate internal builder module. Builder loading and build failures reject
the returned promise.

Install or deploy the complete package. Its `dist` directory includes
`fulltextBuilderRuntime.js` for ESM and `fulltextBuilderRuntime.cjs` for CommonJS.
These files are part of the package even when a reader-only process never loads
them. Keep `stringsearchonce/fulltext` external when bundling an application.
If you relocate or inline the public entry and use its builder, preserve the
matching internal builder file beside that entry or configure the bundler to
preserve the deferred import correctly.


## Search a live corpus across segments

`FullTextReader.searchComposite(readers, { ...searchOptions, snapshot })` searches
immutable segments using one pinned view of the live indexed corpus. The
readers share the same analyzer and scoring profile. The snapshot supplies:

- `generation`: the identity of this complete live snapshot;
- `documents` and `totalTokens`: counts over all live indexed rows;
- `documentFrequencies(terms)`: each analyzed term's live document frequency,
  in request order;
- `documentGenerations(ids)`: the owning segment generation for each live ID,
  or `null` for a deletion, in request order.

All counts and lookups must describe the same immutable snapshot until the
request settles. Each live ID belongs to exactly one supplied segment. Counts
are computed before caller permissions and filters. The existing `fetchSources`,
`getId` and `getFields` contract still determines current-source eligibility and
preserves caller object identity.

The reader suppresses obsolete segment versions before calling `fetchSources`.
Every segment scores against the same document count, term frequencies and
average length. The reader merges each eligible result into the current top-k.
Once full, its lowest score bounds later segments. Equal scores remain eligible
for comparison by ID. A physical posting witness can strengthen the first
indexed shortlist, but a retry after filtering keeps only the eligible floor. Stored block bounds are conservatively transformed
when corpus statistics change; individual scores retain the existing arithmetic
and tie order. A change in average length can change which document maximizes
a block's score, so recomputing only its old maximum witness is insufficient.

The returned `generation` identifies the complete snapshot. Work counters sum
the segment traversals, peak workspace counters take their maximum, and source
counters measure actual caller callbacks after version suppression. Additional
`versionCalls`, `versionCandidates`, `statisticsReads` and `segments` counters
describe the composite work. Immutable catalog pages share the base reader’s
page budget and are keyed by generation and page ID. Clearing the index
releases them. Parsed catalog entries remain local to one operation.

Immutable byte generations remain caller-owned. Keep all segment bytes and
snapshot lookup data available until every query retaining that snapshot has
settled. Publish a new snapshot only after its segment bytes, live statistics and
version map are complete.

## Publish incremental snapshots

`FullTextIndex` adds a persisted snapshot lifecycle over immutable segments with
the same exact traversal:

- `FullTextIndex.create(input, buildOptions, store)` builds an initial base and
  publishes it only if the adapter's head is empty.
- `FullTextIndex.open(reference, byteStore, openOptions)` opens one pinned
  snapshot. Its `search()` accepts the ordinary search options.
- `index.reopen(reference, openOptions)` opens another snapshot on the same byte
  store, reusing unchanged immutable readers and their prepared lengths. Use it
  after publication to avoid rereading the unchanged base length plane.
  Existing searches and the original index retain their own corpus statistics.
- `index.update(changes, updateOptions, store)` indexes the changed live rows,
  updates corpus statistics and version ownership, then attempts publication
  against that reader's exact reference. The reader itself stays unchanged.

The store supplies the existing `read` and `write` methods and one operation:

```ts
compareExchange(
  expected: FullTextIndexReference | null,
  next: FullTextIndexReference
): Promise<boolean>
```

This comparison and head replacement must be atomic and durable according to
the adapter's persistence contract. `false` means the head differed and nothing
was published. The caller reserves a unique generation before each attempt.
The library finishes all segment, catalog and `index-manifest.json` writes
before invoking `compareExchange`. The reference pins the complete manifest's
byte length and SHA-256. Once publication begins, a successful result is
reported even if the cancellation signal changes while that call is pending.

Each change contains `id`, `before` and `after`. Fields are an immutable
`[title, body]` pair; `null` means absence. Supply at most one change per ID in
a batch, with `before` equal to the indexed fields in the pinned snapshot.
An insertion has `before: null`; a deletion has `after: null`. Exact field
no-ops return `unchanged` without writes or publication. The writer analyzes
old and new fields to maintain live document counts, token totals and exact
document frequencies without retaining another copy of the source text.

`published` and `conflict` results identify the prepared snapshot. A conflict
leaves the published head unchanged; open that head and form changes against
its indexed state before retrying. Storage errors propagate. If an adapter
throws after an ambiguous publication, resolve its actual head before deciding
whether the unpublished bytes can be removed.

### Snapshot formats and storage

Treat `index-manifest.json` as opaque. Every root has format
`fulltext-index-v6`. It is 0xfe followed by raw DEFLATE of the JSON,
with the fixed UTF-8 schema dictionary in `raw-deflate.mjs`. No root
depends on an older generation for decompression. The root of an update pins a
shared base descriptor by generation, catalog stream number, length and SHA-256.
Creation and each compaction step write this descriptor. A cold open verifies it,
while a reopen can reuse an already verified descriptor. The descriptor names
tables of about 32 slices each, so a step writes one of them again and not the
entries of every slice. The returned manifest
includes the resolved base and segment manifests. Storage adapters must retain
each referenced stream independently of the generation's root.

Every version of a document gets the next ordinal, in the base and in the runs
of updates alike, so nothing is ever numbered again. The base stores identities
and lengths in extents, each for a range of ordinals, and `document-dead.bin`
lists the ordinals of replaced and deleted documents. Its postings are in
slices. Each slice holds the complete lists of a range of terms, about 1 MiB by
default, in four streams named `slice-`, its number and `.pages`, `.directory`,
`.heads` or `.positions`. All slices share one space of ordinals. A list which
is too long for one slice goes on in the next. Each slice has the revision up to
which it includes the runs, so a search joins the list of a term in its slice
with those in the later runs, and skips dead ordinals.

The probability tables of the range coder are in a stream named `model-`, the
number of a slice and `.tables`: raw DEFLATE of an index of 1,081 rows for short
lists, the distinct rows, and 64 bands for long blocks. The manifest of a slice
names the tables it uses. A new slice takes those of another slice unless tables
of its own save more than they occupy, so small slices cost little space. A
`model-` stream is retired with the last slice that uses it.

Version lookups use a copy-on-write tree ordered by JSON-encoded ID, with up to
64 children per page and leaves of about 16 KiB before DEFLATE. Large keys may
exceed that target. A leaf is deflated as columns. After the
directory size and one uint32 key length per row, it stores the key bytes
as differences modulo 256 from the previous key, with a zero predictor beyond
its length. Nine byte columns hold the version flags and revision bytes. Internal
pages are deflated JSON rows of the least key, generation, ID and size of each
child.

Segments never change, so each keeps the document frequencies it was written
with. A run also counts, per term, the rows its update made obsolete in older
segments. The live frequency of a term is the sum of the stored rows minus all of
these counts. A merge drops both an obsolete row and its count.

The shared descriptor is included in `catalogBytes` and retires when a
compaction step replaces it. Use `catalog-` followed by the reference's decimal ID as the
stream name for every catalog object, including the shared descriptor.

Updates return actual segment/catalog/root write counters, catalog read
counters and publication-reference bytes. `retiredCatalog` and
`retiredStreams` are eligible for removal only after every search, update and
compaction on an earlier snapshot has finished; conflicts return no eligible old
objects. Older snapshot manifests and failed generations remain caller-owned.
Include retained old versions and root manifests in physical storage accounting.

A call writes only under its own `generation`, which the caller has reserved. If it
is cancelled or fails before it publishes, no snapshot uses what the store has under
that name, and it can be deleted. Record the name before the call, so that an attempt
which a crash ended can also be found.

If storage or the process fails so that it is unknown whether a call published, open
the head first. If it is the reference of the call, delete under the same rule the
`await index.streams()` of the snapshot before that the new one does not list.
This covers catalog objects too, and reads only inner pages of the version tree.
If the head is another one, the call never published or was followed by others, and
later snapshots can still use its streams. Do not delete its whole generation then.
Once the call can no longer publish, only those that `await index.streams()` of the
head does not list can be deleted, under the same rule.

`pageCacheBytes` on `FullTextIndex.open()` and `reopen()` bounds the one page
cache which the base and all runs share. Run and catalog pages are keyed by their
immutable generation. Reopening defaults to the previous budget. A base reader
within the new budget keeps its limit, and one exceeding it is opened again.
Catalog lookups use request-local traversal state. `cacheUsage()` reports the
charge. `clear()` clears the shared cache, including pages visible to other
snapshots, without invalidating their pending queries or immutable prepared
lengths. Keep old snapshot storage until its readers settle.


### Segment compaction and write amplification

Updates leave the base untouched. Each writes one run. Its
weight is the number of its changes and of their rows: one for each distinct term
of a new document, and of each old one that is replaced or deleted.
Rows of older runs which are already in the base do not count. The new run
absorbs the oldest run whose weight is less than twice that of everything after
it, and all runs since. Runs which a compaction step is moving stay. A merged run
has the weight of what is left in it, without obsolete rows that met their
posting. Each run which remains therefore weighed at least twice as much as all
after it, so the number of runs is logarithmic in the indexed work accumulated
since the base was created.

Each run covers a disjoint revision interval. A document's latest write revision
continues to resolve to that interval, so compaction does not rewrite every live
version record. A run without live documents remains for its counts until a merge
absorbs it. A merge increases an absorbed run's historical weight by at least a
factor of 1.5; repeated rewriting is logarithmic in accumulated work. A
particular update can still perform a large merge. Include those events when
measuring update latency and report them separately from updates that only add a
run.

A run is a single `postings.heads` stream of independently deflated pages:

- Document pages hold 512 rows of length, identity size and JSON identity.
- Term pages of about 2 KiB hold terms in JavaScript string order. Each entry has
  the prefix length it shares with the previous term, its other bytes and its
  list. A list starts with twice the row count, plus one when a count of obsolete
  rows follows.
- Up to 256 rows are stored in the entry, as ordinal gaps and both fields' counts
  and position residues. A single occurrence takes one byte. Longer lists store
  blocks of 256 rows in block pages, and keep each block's place and ordinal
  range in the entry.
- The last page is a directory of page sizes and the first term of each term page.
  The manifest pins its length and SHA-256.

Opening a run reads its last page. The reader keeps that directory, and four bytes
per document of the run, outside the page cache. A search reads the pages of its
terms, and caches the lists of those terms rather than whole pages. A run of up
to 128 KiB is read at once. Runs share the ordinary scoring, positional and source
verification code.

A merge streams the pages of its inputs, without scratch or reanalysis. It keeps
a few buffered pages per input, four bytes per input document and one output
page. An update holds its new postings and distinct terms in memory. When they
exceed `runBytes` (default 512 KiB for updates), it writes them to a run under
`scratchDirectory`. Each `mergeFanIn` of these runs are merged into a larger one,
and as many of those again. The final merge reads all that remain, fewer than
`mergeFanIn` of each size, together with the stored runs which the update absorbs.
Runs take about twice the space per document of the base, which also keeps its
obsolete rows until the runs move into it.

`index.compactionDue` tells whether a part of the base lacks enough of the runs.
Each step of `compact` brings one part up to date and is published on its own:

```ts
if (current.compactionDue) {
  const step = await current.compact({ generation: 'c7', scratchDirectory }, store);
  // Updates may be published here. `latest` is the snapshot after them.
  if (step) {
    const { status, reference } = await latest.publishCompaction(step, { generation: 'r7' }, store);
    if (status === 'published') current = await latest.reopen(reference);
  }
}
```

- A slice is due once the rows it lacks exceed 4,096 and 1/48 of its own. The step
  writes this slice without dead rows and with the rows of the runs. A slice which
  has grown too large is split, and small ones are joined. No other slice changes.
- Identities and lengths are due after 2,048 new documents, or up to 65,536 in a
  large index. The step writes an extent for them, together with earlier extents of
  similar size and those of which a quarter is dead.

A run retires when no part lacks its rows. Without a due step, `compact` continues
with the part that lacks most, until no step has anything to move. New documents
past the last full group of 2,048 stay in their runs until later ones complete it.

The work therefore follows the changes: slices and extents without enough changes are
neither read nor written unless a step joins them to small ones next to them, and no
step numbers documents again. A slice or extent is
written as a whole, with its unchanged terms or documents. A small index can have a
single extent, so that joining it reads the identities of all documents. Changes to
all kinds of terms still rewrite each slice after a 48th of it. New documents are not
placed near similar ones, as creation does, and dead ordinals keep about 4 bytes
each. Create the index again after its documents were replaced several times over.

Every snapshot between the steps is complete, and returns the same results and
scores. `retiredStreams` names the streams which a step replaced. After an
interruption, open the head and continue with `compact()`. If it is unknown whether
a call published, the `streams()` of the snapshot before it that the head does not
list are retired, also if other calls have published since.

`compact` runs the step in a worker thread, so that searches continue meanwhile and
its memory is returned at the end. The thread calls the given storage through the
calling thread. Another process can also run a step, because the result is plain
JSON data to publish from the process which updates the index. Keep the objects of
its snapshot until then. Only one step can be prepared at a time: when another was
published first, or the step itself was, publication returns `superseded`. So does a
snapshot without the updates the step has taken in, such as that of an update which
lost a conflict. The `retiredStreams` are then the streams of the step which this
snapshot does not use. Another one can, if the step was or will be published there.
Once no other call can still publish the step, open the head, and remove only those
which its `streams()` do not list, under the same rule. After a `conflict`, open the
published head and publish the same step there with a new generation.

`FullTextReader.compact()` merges complete generations. It reads stored identities,
lengths and postings through the ordinary byte adapter. It does not fetch or
re-analyze old source fields. A temporary disk map projects old ordinals to new
ordinals; its scalar cache is bounded to 4 MiB. One decoded term shard per input,
cursor workspaces and pending output blocks add to the build workspace. New rows
receive consecutive ordinals after the surviving rows. Their sorted posting runs
feed the final merge directly. Only the final segment is written to the
destination. The `additionalSpillWriteBytes` and `additionalSpillReadBytes`
counters include intermediate merge passes. The ordinal map covers only the
existing inputs.

Use `FullTextReader.compact(readers, options, sink)` when managing your own
snapshot catalogs. Supply `documentGenerations(ids)` from one pinned snapshot.
Optional `additionalDocuments` supplies new rows; exclude their older versions in the
ownership callback. Inputs share one analyzer and each surviving ID has one
owner. The method returns an unpublished manifest and work statistics, using
the ordinary bulk-builder scratch, budget and cancellation controls.
