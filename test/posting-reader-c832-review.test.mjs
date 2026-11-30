import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { buildPostingGeneration } from '../dist/index.js';
import { buildFuzzyIndex, FuzzyReader } from '../dist/fuzzy.js';

const rows = Array.from({ length: 80 }, (_, index) => ({
  id: 'doc-' + String(index).padStart(3, '0'),
  names: [{ kind: 'title', text: 'AJ\u030cZreview' + String(index).padStart(3, '0') + 'term' }],
}));
const built = buildPostingGeneration(rows, {
  generation: 'review-c832-directory-fences', kinds: ['title'], metadataPageBytes: 128,
});
const decode = bytes => JSON.parse(inflateRawSync(bytes).toString('utf8'));
const encode = value => deflateRawSync(Buffer.from(JSON.stringify(value)));
const entries = built.pages.get('lexicon').flatMap(decode);
const byKey = new Map(entries.map(entry => [entry[0], entry]));
// Repack canonical entries without changing keys, ordinals, descriptors, or their
// ordering. Four decoded terms and eight directory fences exceed the 1 KiB caches.
const lexicon = [];
for (let at = 0; at < entries.length; at += 4) lexicon.push(entries.slice(at, at + 4));
const fences = lexicon.map((page, number) => [page.at(-1)[0], number]);
const directory = [];
for (let at = 0; at < fences.length; at += 8) directory.push(fences.slice(at, at + 8));
assert(directory.length > 4);
const lexiconBytes = lexicon.map(encode), directoryBytes = directory.map(encode);
const manifest = { ...built.manifest, lexiconPages: lexicon.length, directoryPages: directory.length };
const fuzzy = buildFuzzyIndex(rows, manifest);
const physicalPage = Math.floor(directory.length / 2);
assert(physicalPage > 0 && physicalPage < directory.length - 1);
assert.equal(directory[physicalPage].length, 8);
const targetPages = directory[physicalPage].map(([, number]) => number);
assert(targetPages.every(number => lexicon[number].length === 4));
const targetKeys = targetPages.map(number => lexicon[number][1][0]);
const extraKeys = entries.filter(([key]) => key.startsWith('x|')).slice(0, 64).map(([key]) => key.slice(2));
assert(extraKeys.length > 8, 'Fixture must exercise ordinary and extra lookup variants');

const expected = (keys, extra = false) => keys.map(key =>
  (extra ? [key, 'x|' + key] : [key]).flatMap(value => byKey.has(value) ? [byKey.get(value)] : []));
const turn = () => new Promise(resolve => setImmediate(resolve));

async function fixture({ replacement, beforeLexicon } = {}) {
  const reads = [], validationDirectoryReads = [];
  let lexiconStarted = false;
  const reader = new FuzzyReader(manifest, {
    async readPages(generation, kind, numbers) {
      assert.equal(generation, manifest.generation);
      reads.push({ kind, numbers: [...numbers] });
      if (kind === 'directory' && lexiconStarted) validationDirectoryReads.push(...numbers);
      if (kind === 'lexicon') {
        lexiconStarted = true;
        if (beforeLexicon) await beforeLexicon(numbers);
      }
      const pages = kind === 'directory' ? directoryBytes : kind === 'lexicon' ? lexiconBytes : built.pages.get(kind);
      return new Map(numbers.map(number =>
        [number, kind === 'lexicon' && replacement?.number === number ? replacement.bytes : pages[number]]));
    },
  }, fuzzy.manifest, {
    async readPages(_generation, numbers) { return new Map(numbers.map(number => [number, fuzzy.pages[number]])); },
  }, { posting: { pageCacheBytes: 0, chunkCacheBytes: 0, idCacheBytes: 0, maxLexiconBytes: 1024 } });
  const posting = reader.posting;
  await posting.open(); reader.clearCache(); reads.length = 0;
  return {
    posting, reads, validationDirectoryReads,
    lookup: (keys, signal, extra = false) => posting.exactMany(keys, extra, signal),
    clear: () => reader.clearCache(),
  };
}

test('exact-key validation reuses routed fences across four-page batches without page retention', async () => {
  for (const extra of [false, true]) for (const signal of [undefined, new AbortController().signal]) {
    const f = await fixture();
    try {
      const source = extra ? [...targetKeys, ...extraKeys] : targetKeys;
      const keys = Array.from({ length: 256 }, (_, index) => source[source.length - 1 - index % source.length]);
      assert.deepEqual(await f.lookup(keys, signal, extra), expected(keys, extra));
      assert.deepEqual(f.validationDirectoryReads, [],
        'Lexicon validation must reuse routing fences in every decoded batch');
      if (!extra) {
        const reads = f.reads.filter(row => row.kind === 'directory').flatMap(row => row.numbers);
        assert.equal(reads.filter(number => number === physicalPage).length, 1,
          'The oversized target directory page is read once for the complete exactMany call');
      }
      const pages = f.reads.filter(row => row.kind === 'lexicon').flatMap(row => row.numbers);
      assert(pages.length >= 8, 'The lookup must cross the four-page decode batch boundary');
    } finally { f.clear(); }
  }
});

test('routed and standalone lexicon validation preserve both upper and predecessor fence checks', async () => {
  const number = targetPages[0], previous = lexicon[number - 1].at(-1)[0];
  for (const fault of ['upper', 'predecessor']) for (const mode of ['batch', 'standalone']) {
    const changed = lexicon[number].map(entry => [...entry]);
    if (fault === 'upper') changed.at(-1)[0] += '\0';
    else changed[0][0] = previous;
    // Internal ordering and all record fields remain valid. Only a directory
    // fence comparison can reject this page.
    assert(changed.every((entry, index) => !index || changed[index - 1][0] < entry[0]));
    const f = await fixture({ replacement: { number, bytes: encode(changed) } });
    try {
      const pending = mode === 'batch'
        ? f.lookup([lexicon[number][1][0]], new AbortController().signal)
        : f.posting.readLexiconPage(number, new AbortController().signal);
      await assert.rejects(pending, error => error?.message === 'POSTING_DIRECTORY_FENCE_MISMATCH');
    } finally { f.clear(); }
  }
});

test('routed fence validation stays reader-owned when one shared lexicon waiter aborts', async () => {
  let release, entered, first = true, cancelled = false;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const f = await fixture({ beforeLexicon: async () => {
    if (first) { first = false; entered(); await gate; }
  } });
  const controller = new AbortController(), reason = { cancellation: 'routed lexicon waiter' };
  controller.signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true });
  const pending = f.lookup(targetKeys, controller.signal).then(
    value => ({ value }), error => { cancelled = true; return { error }; });
  let survivor, detached;
  try {
    await started;
    survivor = f.lookup(targetKeys, new AbortController().signal).then(value => ({ value }), error => ({ error }));
    await turn(); controller.abort(reason); await turn(); detached = cancelled;
  } finally { release(); }
  try {
    const [aborted, active] = await Promise.all([pending, survivor]);
    assert.equal(detached, true, 'The aborted waiter must detach while its shared raw fill remains stalled');
    assert.equal(aborted.error, reason); assert.equal(active.error, undefined);
    assert.deepEqual(active.value, expected(targetKeys));
    const pages = f.reads.filter(row => row.kind === 'lexicon').flatMap(row => row.numbers);
    assert.equal(pages.length, targetPages.length);
    assert.deepEqual([...new Set(pages)].sort((a, b) => a - b), targetPages);
  } finally { f.clear(); }
});

test('case-sensitive rankCoverage rejects an abort delivered during a warm directory lookup', async () => {
  const sources = [{ id: 'one', names: [{ kind: 'title', text: 'Cat' }] }];
  const native = buildPostingGeneration(sources, { generation: 'warm-case-directory-abort', kinds: ['title'] });
  assert.equal(native.manifest.directoryPages, 1);
  const sidecar = buildFuzzyIndex(sources, native.manifest);
  let directoryReads = 0;
  const reader = new FuzzyReader(native.manifest, {
    async readPages(_generation, kind, numbers) {
      if (kind === 'directory') directoryReads += numbers.length;
      return new Map(numbers.map(number => [number, native.pages.get(kind)[number]]));
    },
  }, sidecar.manifest, {
    async readPages(_generation, numbers) { return new Map(numbers.map(number => [number, sidecar.pages[number]])); },
  });
  const posting = reader.posting;
  try {
    await posting.open();
    const before = directoryReads, controller = new AbortController(), reason = { cancellation: 'warm case fence' };
    const pending = posting.rankCoverage({ text: 'Cat', caseSensitive: true, signal: controller.signal });
    queueMicrotask(() => controller.abort(reason));
    await assert.rejects(pending, error => error === reason);
    assert.equal(directoryReads, before, 'The cancelled lookup must exercise the cached directory path');
    const checker = await posting.rankCoverage({ text: 'Cat', caseSensitive: true,
      signal: new AbortController().signal });
    assert.equal(await checker('one', 0), true, 'An active caller still receives a usable coverage checker');
  } finally { reader.clearCache(); }
});
