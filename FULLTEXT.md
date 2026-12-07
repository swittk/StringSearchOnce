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
postings. It keeps the caller's original string IDs in compact identity pages
and stores a packed map from posting ordinals back to those IDs. Reordering
preserves the caller's IDs, exact scores, and score/ID result ordering. The
returned `layout.remappedDocuments` pins the identity pages, their directory,
the ordinal map, and the required full-width document-length metadata.

The sink always receives `document-identities.offsets`,
`document-identities.pages`, `document-permutation.bin`, and
`document-lengths.packed`, together with the posting, score, and other metadata
streams. Persist all of them. The packed length stream supports both prepared
opening and exact paged lookups, including indexed lengths above 65,535.

Set `persistDocumentLengths: true` to add `document-lengths.u16`, an optional
raw preparation stream. The default is `false`. This option adds two bytes per
document and a `layout.documentLengths` manifest pin. Opening uses this raw
stream in preference to packed preparation when its uint16 plane fits the
budget; the required packed stream remains available for full-width lookups.
Values of 65,535 in the raw stream are overflow sentinels, including an indexed
length of exactly 65,535.

Set `compressPositions: true` to store positions in independent 8 KiB pages,
using DEFLATE only when a page becomes smaller. The default is `false`.
This trades positional page decoding work for potential storage savings;
ordinary OR and AND scoring still avoid reading positions. Keep the complete
returned manifest: `layout.positionPages` records the logical position extent,
while the position-stream pin and byte-store requests describe physical bytes.

A reader adapter implements `read(generation, stream, offset, length)`. Return
exactly that immutable byte range as a `Uint8Array` or `Buffer`. Later operations
must not overwrite the returned backing. Queries borrow these bytes; opening a
persisted length stream copies bounded ranges into owned storage. The caller
owns adapter connections and their lifetime.

Use `await FullTextReader.open(manifest, stored, options)` to prepare document
lengths before serving queries. Without an optional raw stream, opening keeps
the required packed length bytes resident when that file is smaller than two
bytes per document and its full charge fits the total cache budget. This charge
is the exact packed file size, including its header and page directory, plus a
256-byte accounting reserve.

When an optional raw stream is present, or packed storage is not smaller,
opening prepares a uint16 plane of two bytes per document plus the same reserve
if it fits. It copies the raw values or decodes the packed stream into that
plane. An older layout without either persisted stream is prepared by scanning
its indexed document metadata once. Persisted preparation uses bounded input
ranges, validates extents, and verifies SHA-256; packed preparation also
validates its directory and encoded rows. Neither representation retains a
second full-width length array.

Prepared lookups use 65,535 as an overflow sentinel and obtain the exact value
from the generation's full-width metadata. Packed length pages decode
independently, so overflow and unprepared queries can read the needed page
without loading every document length. If the selected preparation does not
fit, opening returns a paged reader without reading storage.
`new FullTextReader(manifest, stored, options)` selects that paged path directly
and performs no reads during construction.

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

The builder retains positions. `slop` defaults to zero. BM25 scoring uses the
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

Request order and grouping depend on the traversal. A search may request an ID
again when it needs another exact pass; callbacks must not depend on a particular
request count or order. An error from a callback rejects the operation and never
triggers a traversal retry.

A generation describes the text indexed at build time. Source verification can
reject stale candidates; it does not index new text or recompute document scores
from changed fields. Build a new generation when indexed text changes. Keep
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

`pageCacheBytes` defaults to 4 MiB. It is the total charged budget for prepared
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
its immutable prepared lengths across clears, whether stored as resident packed
bytes or a uint16 plane, including their accounting reserve. Pending cache
owners retain their charge until their reads settle.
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
| `reorderingBytes` | 512 MiB | Tracked workspace for the document-order graph, permutations, identity metadata, and conversion buffers. |
| `scoreDictionaryBytes` | 64 MiB | Exact-score dictionary construction workspace. |

If the score dictionary cannot fit its budget, the builder uses the existing
literal-score representation with identical scoring and positional semantics.
Set `scoreDictionaryBytes` to zero to select that representation directly. The
returned layout records the selected score mode and actual stream sizes.

The reordering budget is separate from the pending spill-entry budget. A
reordering workspace request that exceeds its budget rejects the build. The
score dictionary has its own admission limit and literal-score fallback;
reducing that limit does not change the document layout or remove the required
packed length stream.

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
finish.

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
