import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { buildPostingGeneration } from '../dist/index.js';
import { buildFuzzyIndex, FuzzyReader } from '../dist/fuzzy.js';

const rows = Array.from({ length: 80 }, (_, index) => ({
  id: 'doc-' + String(index).padStart(3, '0'),
  names: [{ kind: 'title', text: 'AJ\u030cZbatchkey' + String(index).padStart(3, '0') + 'term' }],
}));
const built = buildPostingGeneration(rows, {
  generation: 'directory-batch-memo', kinds: ['title'], metadataPageBytes: 64,
});
const decode = bytes => JSON.parse(inflateRawSync(bytes).toString('utf8'));
const fences = built.pages.get('directory').flatMap(decode);
assert(fences.length >= 24);
// Regroup canonical fences into valid physical pages whose eight decoded entries
// exceed the 1024-byte directory cache. Lexicon bytes and fence values stay intact.
const directory = [];
for (let at = 0; at < fences.length; at += 8) directory.push(fences.slice(at, at + 8));
const directoryBytes = directory.map(entries => deflateRawSync(Buffer.from(JSON.stringify(entries))));
const manifest = { ...built.manifest, directoryPages: directory.length };
const fuzzy = buildFuzzyIndex(rows, manifest);
const lexicon = built.pages.get('lexicon').map(decode);
const byKey = new Map(lexicon.flat().map(entry => [entry[0], entry]));
const targetPage = Math.floor(directory.length / 2);
assert(targetPage > 0 && targetPage < directory.length - 1);
assert.equal(directory[targetPage].length, 8);
const targetKeys = directory[targetPage].flatMap(([, page]) => lexicon[page].map(entry => entry[0]));
const previousFence = directory[targetPage - 1].at(-1)[0];
const upperFence = directory[targetPage].at(-1)[0];
assert(targetKeys.every(key => previousFence < key && key <= upperFence));

// Lowercasing J + caron creates non-NFC extra lookup keys, the supported
// case-sensitive rankCoverage path. Group keys by their two physical ranges.
const variantRanges = new Map();
for (const key of byKey.keys()) {
  if (!key.startsWith('x|')) continue;
  const ordinary = key.slice(2);
  const ordinaryPage = directory.findIndex(entries => ordinary <= entries.at(-1)[0]);
  const extraPage = directory.findIndex(entries => key <= entries.at(-1)[0]);
  if (ordinaryPage < 0 || ordinaryPage === extraPage ||
      directory[ordinaryPage].length !== 8 || directory[extraPage].length !== 8) continue;
  const identity = ordinaryPage + ':' + extraPage;
  let range = variantRanges.get(identity);
  if (!range) { range = { pages: [ordinaryPage, extraPage], keys: [] }; variantRanges.set(identity, range); }
  range.keys.push(ordinary);
}
const alternating = [...variantRanges.values()].find(range => range.keys.length >= 2);
assert(alternating, 'Fixture must exercise two distinct oversized variant ranges');


async function fixture() {
  let collecting = false, directoryReads = [];
  const reader = new FuzzyReader(manifest, {
    async readPages(generation, kind, numbers) {
      assert.equal(generation, manifest.generation);
      if (kind === 'lexicon') collecting = false;
      if (kind === 'directory' && collecting) directoryReads.push(...numbers);
      const pages = kind === 'directory' ? directoryBytes : built.pages.get(kind);
      return new Map(numbers.map(number => [number, pages[number]]));
    },
  }, fuzzy.manifest, {
    async readPages(_generation, numbers) {
      return new Map(numbers.map(number => [number, fuzzy.pages[number]]));
    },
  }, { posting: { pageCacheBytes: 0, chunkCacheBytes: 0, idCacheBytes: 0, maxLexiconBytes: 1024 } });
  // Exercise the real paged native lookup used by FuzzyReader and isolate its
  // exact-key batch phase from the subsequent lexicon-fence validation reads.
  const posting = reader.posting;
  await posting.open();
  return {
    clear: () => reader.clearCache(),
    async lookup(keys, signal, includeCaseSensitiveKeys = false) {
      directoryReads = []; collecting = true;
      try {
        const result = await posting.exactMany(keys, includeCaseSensitiveKeys, signal);
        return { result, directoryReads: [...directoryReads] };
      } finally { collecting = false; }
    },
  };
}
const expected = (keys, includeCaseSensitiveKeys = false) => keys.map(key =>
  (includeCaseSensitiveKeys ? [key, 'x|' + key] : [key]).flatMap(value => byKey.has(value) ? [byKey.get(value)] : []));

test('one exact-key batch reuses an oversized directory page with zero raw-page retention', async () => {
  const f = await fixture();
  try {
    const keys = Array.from({ length: 256 }, (_, index) =>
      index % 7 === 0 ? upperFence : targetKeys[(index * 13) % targetKeys.length]);
    for (const signal of [undefined, new AbortController().signal]) {
      const found = await f.lookup(keys, signal);
      assert.deepEqual(found.result, expected(keys));
      assert.equal(found.directoryReads.filter(page => page === targetPage).length, 1,
        'The target page is resolved once per call, even when its cache entry cannot be retained');
      assert(found.directoryReads.length <= Math.ceil(Math.log2(directory.length)) + 1,
        'Batch directory I/O is bounded by one binary search');
      const pairedKeys = Array.from({ length: 256 }, (_, index) => alternating.keys[index % alternating.keys.length]);
      const paired = await f.lookup(pairedKeys, signal, true);
      assert.deepEqual(paired.result, expected(pairedKeys, true));
      for (const page of alternating.pages) {
        const reads = paired.directoryReads.filter(number => number === page).length;
        assert(reads >= 1 && reads <= 2,
          'Each variant resolves its range once; the other initial binary search may also probe it');
      }
      assert(paired.directoryReads.length <= 2 * (Math.ceil(Math.log2(directory.length)) + 1),
        'Alternating ordinary/extra keys use at most two physical directory searches');
    }
  } finally { f.clear(); }
});

test('directory batch reuse respects exclusive lower and inclusive upper fences in original slot order', async () => {
  const f = await fixture();
  try {
    const firstKey = lexicon[0][0][0], firstUpper = directory[0].at(-1)[0];
    const finalFence = directory.at(-1).at(-1)[0];
    const keys = [
      targetKeys[0], upperFence, previousFence, targetKeys.at(-1),
      firstKey, '\0', firstUpper, finalFence + '\uffff',
      targetKeys[1], previousFence, firstKey, upperFence, finalFence,
    ];
    const found = await f.lookup(keys, new AbortController().signal);
    assert.deepEqual(found.result, expected(keys));
    assert.deepEqual(found.result[5], []);
    assert.deepEqual(found.result[7], []);
    assert.equal(found.result[2][0][0], previousFence);
    assert.equal(found.result[1][0][0], upperFence);
  } finally { f.clear(); }
});

test('one variant reuses two alternating oversized directory ranges within an exact-key batch', async () => {
  const f = await fixture();
  try {
    const pages = [targetPage - 1, targetPage];
    const ranges = pages.map(number => directory[number].flatMap(([, page]) => lexicon[page].map(entry => entry[0])));
    const keys = Array.from({ length: 256 }, (_, index) => {
      const range = ranges[index % 2];
      return index % 9 === 0 ? range.at(-1) : range[(index * 7) % range.length];
    });
    for (const signal of [undefined, new AbortController().signal]) {
      const found = await f.lookup(keys, signal);
      assert.deepEqual(found.result, expected(keys));
      for (const page of pages) {
        const reads = found.directoryReads.filter(number => number === page).length;
        assert(reads >= 1 && reads <= 2,
          'Each physical range is resolved once; the other binary search may also probe it');
      }
      assert(found.directoryReads.length <= 2 * (Math.ceil(Math.log2(directory.length)) + 1),
        'Alternating keys in one variant must not repeat the directory search per key');
    }
  } finally { f.clear(); }
});
