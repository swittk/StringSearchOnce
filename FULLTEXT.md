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

Set `persistDocumentLengths: true` to include an optional prepared-length stream
when the builder selects document groups. This adds two bytes per document and
its manifest pin to persistent storage; the default is `false`. A conversion
fallback may omit the stream. The returned `layout.documentLengths` records
whether it is present, and the sink receives it as `document-lengths.u16`.
Existing binary streams and scoring stay unchanged.

A reader adapter implements `read(generation, stream, offset, length)`. Return
exactly that immutable byte range as a `Uint8Array` or `Buffer`. Later operations
must not overwrite the returned backing. Queries borrow these bytes; opening a
persisted length stream copies bounded ranges into its owned plane. The caller
owns adapter connections and their lifetime.

Use `await FullTextReader.open(manifest, stored, options)` to prepare document
lengths before serving queries. Opening retains two bytes per document plus a
256-byte accounting reserve inside the total cache budget. It loads the optional
length stream in bounded chunks, checks its pinned extent against the document
count, and verifies the returned bytes' SHA-256. When that stream is absent, it
scans the indexed document metadata once. A stored value
of 65,535 always uses an exact lookup in the original record, including lengths
of exactly 65,535. If the plane does not fit, opening returns a paged reader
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
document lengths, retained cache backing, and dictionary/decoder reservations.
Prepared lengths reduce the remaining page-cache budget. `cacheUsage()` reports
their combined charge and the original total limit, not process RSS or every
active query allocation. Queries have independent traversal state and may
overlap; aggregate memory also depends on query lengths, result limits, source
batches, and caller concurrency.

`clear()` retires page and dictionary state. A reader returned by `open()` keeps
its immutable prepared length plane across clears, including its accounting
reserve. Pending cache owners retain their charge until their reads settle.
Clearing does not cancel queries or close the caller's byte store. To release a
reader completely, let its searches settle, release the reader reference, and
manage caller-owned adapter connections separately.

Build controls are specific budgets:

| Option | Default | What it bounds |
| --- | --- | --- |
| `runBytes` | 8 MiB | Estimated pending spill entries; one input document remains indivisible. |
| `mergeFanIn` | 32 | Simultaneous inputs in a spill merge. |
| `scoreDictionaryBytes` | 64 MiB | Exact-score dictionary construction workspace. |

If the score dictionary cannot fit its budget, the builder uses the existing
literal-score representation with identical scoring and positional semantics.
Set `scoreDictionaryBytes` to zero to select that representation directly. The
returned layout records the selected score mode and actual stream sizes.

These controls are not total RSS or disk limits. Conversion uses fixed buffers
and temporarily retains a source representation and its successor; scratch disk
is proportional to the index. The builder creates a unique child under
`scratchDirectory` and removes only that owned child. Run construction in a
caller-owned worker when its CPU and local I/O should not share a request loop.

Both build and search accept `signal`. Cancellation is cooperative at source,
traversal, conversion, and storage boundaries. Callback errors and abort reasons
propagate; outstanding caller callbacks must settle before their operation can
finish.
