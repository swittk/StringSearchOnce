import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration, PostingReader } from '../dist/index.js';
import { buildFuzzyIndex, FuzzyReader } from '../dist/fuzzy.js';

const kinds = ['title', 'alias'];
const row = (id, text, kind = 'title') => ({ id, names: [{ kind, text }] });
function fixture(rows, current = new Map(rows.map(value => [value.id, value])), generation = 'fuzzy-test') {
  const native = buildPostingGeneration(rows, { generation, kinds });
  const fuzzy = buildFuzzyIndex(rows, native.manifest);
  const reads = { native: 0, fuzzy: 0 };
  const store = { async readPages(_generation, kind, pages) {
    assert.equal(_generation, generation); reads.native += pages.length;
    return new Map(pages.map(page => [page, native.pages.get(kind)[page]]));
  } };
  const sidecar = { async readPages(_generation, pages) {
    assert.equal(_generation, generation); reads.fuzzy += pages.length;
    return new Map(pages.map(page => [page, fuzzy.pages[page]]));
  } };
  return { native, fuzzy, reads, store, sidecar, current,
    reader: new FuzzyReader(native.manifest, store, fuzzy.manifest, sidecar),
    request: { getId: value => value.id, getNames: value => value.names,
      fetchSources: async ids => ids.flatMap(id => current.has(id) ? [current.get(id)] : []) },
  };
}
const ids = result => result.results.map(hit => hit.object.id);

function observeColdWaiter(promise) {
  const state = { settled: false, rejected: false, value: undefined, error: undefined };
  state.done = promise.then(value => { state.settled = true; state.value = value; }, error => {
    state.settled = true; state.rejected = true; state.error = error;
  });
  return state;
}
const coldTurn = () => new Promise(resolve => setImmediate(resolve));
async function coldObservation(predicate) {
  for (let turn = 0; turn < 32 && !predicate(); turn++) await coldTurn();
  return predicate();
}

test('case-preserving edit nomination survives lowercase expansion and native-key collisions', async () => {
  const f = fixture([row('a', 'a'), row('i', 'İ'), row('lower', 'i̇'), row('other', 'b')]);
  const result = await f.reader.search({ ...f.request, text: 'İ', radius: 1, caseSensitive: true, activation: 'always' });
  assert(result.complete); assert(ids(result).includes('a')); assert(ids(result).includes('i'));
  assert(!ids(result).includes('lower'), 'raw NFC i-dot has distance two from capital dotted I');
  const folded = await f.reader.search({ ...f.request, text: 'İ', radius: 0, activation: 'always' });
  assert.deepEqual(ids(folded), ['i', 'lower']);
});

test('ordinary-only and filled nonpaged fallback preserve the ordinary source ceiling', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => row(String(i).padStart(2, '0'), 'coffee'));
  const f = fixture(rows, new Map(rows.slice(0, 10).map(value => [value.id, value])));
  for (const activation of ['off', 'underfilled']) {
    const result = await f.reader.search({ ...f.request, text: 'coffee', activation, limit: 10, maxSourceCandidates: 10 });
    assert(result.complete); assert.equal(result.results.length, 10);
    assert.equal(result.sourceCandidates, 10);
  }
  assert.equal(f.reads.fuzzy, 0);
  assert.deepEqual(ids(await f.reader.search({ ...f.request, text: '  ' })), []);
  assert.equal(f.reads.fuzzy, 0);
});

test('signed pages cross an exactly full ordinary page into fuzzy rank order', async () => {
  const f = fixture([row('a', 'cat'), row('b', 'bat'), row('c', 'cot'), row('d', 'cut'), row('e', 'cat')]);
  for (const activation of ['always', 'underfilled']) {
    const options = { ...f.request, text: 'cat', activation, limit: 2, scopeKey: 'records:revision1',
      signingKey: 'example-private-signing-key' };
    const first = await f.reader.searchPage(options);
    assert.deepEqual(ids(first), ['a', 'e']); assert(first.nextCursor);
    const all = [...ids(first)]; let cursor = first.nextCursor, pages = 1;
    while (cursor) {
      assert(pages++ < Math.ceil(f.current.size / options.limit), 'pagination exceeded the fixture result count');
      const page = await f.reader.searchPage({ ...options, cursor });
      assert(page.complete); all.push(...ids(page)); cursor = page.nextCursor;
    }
    assert.deepEqual(all, ['a', 'e', 'b', 'c', 'd']);
    for (const change of [{ radius: 2 }, { metric: 'levenshtein' }, { caseSensitive: true },
      { scope: 'prefix' }, { lastWordPrefix: false }, { activation: 'off' }, { scopeKey: 'records:revision2' }])
      await assert.rejects(f.reader.searchPage({ ...options, ...change, cursor: first.nextCursor }), /CURSOR_INVALID/);
    await assert.rejects(f.reader.searchPage({ ...options, cursor: first.nextCursor + 'x' }), /CURSOR_INVALID/);
  }
});

test('short multiword fallback, total budgets and final-token prefix are explicit', async () => {
  const f = fixture([row('a', 'a b'), row('b', 'a c'), row('c', 'blue lantern'),
    { id: 'd', names: [{ kind: 'title', text: 'blue' }, { kind: 'alias', text: 'lantern' }] }]);
  await assert.rejects(f.reader.search({ ...f.request, text: 'a b', activation: 'off' }), /QUERY_TOO_SHORT/);
  const short = await f.reader.search({ ...f.request, text: 'a b', scope: 'multiword', radius: 0, lastWordPrefix: false });
  assert(short.complete); assert.deepEqual(ids(short), ['a']);
  const prefix = await f.reader.search({ ...f.request, text: 'blue lant', scope: 'multiword', radius: 0 });
  assert.deepEqual(ids(prefix), ['c', 'd']);
  const twoEdits = await f.reader.search({ ...f.request, text: 'blxe lantxrn', scope: 'multiword', radius: 1, lastWordPrefix: false });
  assert.deepEqual(ids(twoEdits), []);
});

test('current source access, filters and names are checked before the result limit', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => row(String(i).padStart(2, '0'), 'cat'));
  const current = new Map(rows.slice(15).map(value => [value.id, value]));
  current.set('15', row('15', 'changed'));
  const f = fixture(rows, current);
  const result = await f.reader.search({ ...f.request, text: 'cot', limit: 3,
    filterCandidates: async values => values.filter(value => value.id !== '16') });
  assert(result.complete); assert.deepEqual(ids(result), ['17', '18', '19']);
  const absent = fixture([row('new', 'unrelated')]);
  absent.current.set('new', row('new', 'cat'));
  assert.deepEqual(ids(await absent.reader.search({ ...absent.request, text: 'cot' })), []);
  const rebuilt = fixture([...absent.current.values()], absent.current, 'new-generation');
  assert.deepEqual(ids(await rebuilt.reader.search({ ...rebuilt.request, text: 'cot' })), ['new']);
});

test('work ceilings are visible and do not issue resumable global-rank cursors', async () => {
  const f = fixture(Array.from({ length: 40 }, (_, i) => row(String(i).padStart(2, '0'), 'cat')));
  const base = { ...f.request, text: 'cot', activation: 'always', limit: 1,
    scopeKey: 'scope', signingKey: 'example-private-signing-key' };
  for (const [limits, reason] of [
    [{ maxSourceCandidates: 3 }, 'sourceCandidates'], [{ maxStates: 1 }, 'states'],
    [{ maxEditCells: 1 }, 'editCells'], [{ maxTermKeys: 1 }, 'termKeys'],
    [{ maxCursorSteps: 1 }, 'cursorSteps'],
  ]) {
    const result = await f.reader.searchPage({ ...base, ...limits });
    assert(!result.complete, JSON.stringify(limits)); assert(result.reasons.includes(reason));
    assert.equal(result.nextCursor, undefined);
    assert(result.sourceCandidates <= (limits.maxSourceCandidates ?? 10000));
    assert(result.cursorSteps <= (limits.maxCursorSteps ?? 1000000));
  }
});

test('deep names and mask boundaries retain matching without recursive traversal', async () => {
  const names = Array.from({ length: 65 }, (_, i) => 'kind' + i);
  const rows = [{ id: 'deep', names: names.map(kind => ({ kind, text: '🪴'.repeat(5000) + 'tail' })) }];
  const native = buildPostingGeneration(rows, { generation: 'deep', kinds: names });
  const fuzzy = buildFuzzyIndex(rows, native.manifest);
  const reader = new FuzzyReader(native.manifest, { async readPages(g, kind, pages) {
    return new Map(pages.map(page => [page, native.pages.get(kind)[page]]));
  } }, fuzzy.manifest, { async readPages(g, pages) { return new Map(pages.map(page => [page, fuzzy.pages[page]])); } });
  const result = await reader.search({ text: '🪴x', scope: 'prefix', radius: 1, caseSensitive: true,
    fetchSources: async () => rows, getId: value => value.id, getNames: value => value.names });
  assert(result.complete); assert.deepEqual(ids(result), ['deep']); assert.equal(result.results[0].kind, 'kind0');
});

test('aborting a cold-load waiter does not cancel another query sharing that load', { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'coffee')]);
  let release, entered = false;
  const gate = new Promise(resolve => { release = resolve; });
  const reader = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, {
    async readPages(generation, pages) { entered = true; await gate; return f.sidecar.readPages(generation, pages); },
  });
  const controller = new AbortController();
  const first = observeColdWaiter(reader.search({ ...f.request, text: 'cofee', signal: controller.signal }));
  let second;
  try {
    const started = await coldObservation(() => entered);
    second = observeColdWaiter(reader.search({ ...f.request, text: 'cofee' }));
    controller.abort();
    const cancelledWhileBlocked = await coldObservation(() => first.settled);
    release(); await Promise.all([first.done, second.done]);
    assert(started, 'the cold storage read must start');
    assert(cancelledWhileBlocked, 'cancellation must settle before the shared storage read');
    assert(first.rejected); assert.equal(first.error, controller.signal.reason);
    assert.equal(first.error.name, 'AbortError'); assert.equal(second.rejected, false);
    assert.deepEqual(ids(second.value), ['a']);
  } finally { release(); await Promise.all([first.done, second?.done]); reader.clearCache(); }
});

test('exact native candidate groups intersect or meet a distinct-group threshold', async () => {
  const f = fixture([row('a', 'red blue'), row('b', 'red green'), row('c', 'blue green'), row('d', 'red blue green')]);
  const reader = new PostingReader(f.native.manifest, f.store);
  for (const [minimumGroups, expected] of [[2, ['a','b','c','d']], [3, ['d']]]) {
    const iterator = reader.termIdBatches([['w|red'], ['w|blue'], ['w|green']], { minimumGroups, batchSize: 2 });
    const found = [];
    for (;;) { const next = await iterator.next(); if (next.done) { assert(next.value.complete); break; } found.push(...next.value); }
    assert.deepEqual(found, expected);
  }
});

const normalize = (text, sensitive) => sensitive ? text.normalize('NFC').trim() :
  text.normalize('NFC').toLowerCase().replaceAll('ς', 'σ').normalize('NFC').trim();
// Independent full-matrix definition, with literal prefix/window enumeration.
function editOracle(a, b, transpose) {
  const x = Array.from(a), y = Array.from(b);
  const matrix = Array.from({ length: x.length + 1 }, () => Array(y.length + 1).fill(0));
  for (let i = 0; i <= x.length; i++) matrix[i][0] = i;
  for (let j = 0; j <= y.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) {
    matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1,
      matrix[i - 1][j - 1] + Number(x[i - 1] !== y[j - 1]));
    if (transpose && i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1])
      matrix[i][j] = Math.min(matrix[i][j], matrix[i - 2][j - 2] + 1);
  }
  return matrix[x.length][y.length];
}
function windowOracle(query, text, scope, transpose) {
  if (scope === 'whole') return editOracle(query, text, transpose);
  const points = Array.from(text); let cost = Infinity;
  for (let start = 0; start <= (scope === 'prefix' ? 0 : points.length); start++)
    for (let end = start; end <= points.length; end++)
      cost = Math.min(cost, editOracle(query, points.slice(start, end).join(''), transpose));
  return cost;
}
function oracleRank(source, options) {
  const text = normalize(options.text, options.caseSensitive), words = text.split(/\s+/u);
  const names = source.names.map(name => ({ text: normalize(name.text, options.caseSensitive),
    kind: kinds.indexOf(name.kind) }));
  const ordinaryPossible = words.length <= 1 || words.some(word => !/^[^\p{S}]$/u.test(word));
  let ordinary = Infinity;
  if (ordinaryPossible) {
    for (const name of names) {
      if (name.text === text) ordinary = Math.min(ordinary, name.kind);
      else if (name.text.startsWith(text)) ordinary = Math.min(ordinary, kinds.length + name.kind);
    }
    if (ordinary === Infinity && !/^[^\p{S}]$/u.test(text)) {
      if (words.every(word => names.some(name => name.text.split(/\s+/u).some(token => token.startsWith(word)))))
        ordinary = kinds.length * 2;
      else if (words.every(word => names.some(name => name.text.includes(word)))) ordinary = kinds.length * 2 + 1;
    }
  }
  if (ordinary !== Infinity) return [0, ordinary, 0, 0, source.id];
  let best;
  const accept = (cost, scope, kind) => {
    const score = [1, cost, scope, kind, source.id];
    if (cost <= options.radius && (!best || compareOracle(score, best) < 0)) best = score;
  };
  const transpose = options.metric === 'osa';
  if (options.scope === 'multiword') {
    let total = 0, kind = Infinity;
    for (let i = 0; i < words.length; i++) {
      let cost = Infinity, selected = Infinity;
      for (const name of names) for (const token of name.text.split(/\s+/u)) {
        const value = windowOracle(words[i], token, i === words.length - 1 ? 'prefix' : 'whole', transpose);
        if (value < cost || value === cost && name.kind < selected) { cost = value; selected = name.kind; }
      }
      total += cost; kind = Math.min(kind, selected);
    }
    accept(total, 4, kind);
  } else {
    for (const name of names) {
      accept(editOracle(text, name.text, transpose), 0, name.kind);
      for (const token of name.text.split(/\s+/u)) accept(editOracle(text, token, transpose), 1, name.kind);
      if (options.scope === 'prefix') {
        accept(windowOracle(text, name.text, 'prefix', transpose), 2, name.kind);
        for (const token of name.text.split(/\s+/u)) accept(windowOracle(text, token, 'prefix', transpose), 2, name.kind);
      }
      if (options.scope === 'infix') accept(windowOracle(text, name.text, 'infix', transpose), 3, name.kind);
    }
  }
  return best;
}
function compareOracle(a, b) {
  for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a[4] < b[4] ? -1 : Number(a[4] > b[4]);
}
test('public candidate sets and order match an independent scan across metrics, scopes and case profiles', async () => {
  const values = ['a','b'];
  for (let length = 2; length <= 4; length++)
    for (const prior of values.filter(value => value.length === length - 1)) for (const point of ['a','b']) values.push(prior + point);
  values.push('A', 'İ', 'i̇', 'ก่', 'ก', '🪴a', 'a🪴', 'café', 'café', 'ca', 'abc', 'a b', 'ab a');
  const rows = values.map((text, i) => row('row-' + String(i).padStart(3, '0'), text, i % 3 ? 'title' : 'alias'));
  rows.push({ id: 'mixed', names: [{ kind: 'alias', text: 'ab' }, { kind: 'title', text: 'a' }] });
  const f = fixture(rows);
  assert.equal(editOracle('ca', 'abc', true), 3);
  for (const text of ['ab','ba','a b','İ','i̇','🪴a','ก่','café']) {
    for (const caseSensitive of [false,true]) for (const radius of [0,1,2])
      for (const metric of ['osa','levenshtein']) for (const scope of ['whole','prefix','infix','multiword']) {
        const options = { text, caseSensitive, radius, metric, scope, activation: 'always', limit: 1000 };
        const expected = rows.map(value => oracleRank(value, options)).filter(Boolean).sort(compareOracle).map(value => value[4]);
        const actual = await f.reader.search({ ...f.request, ...options });
        assert(actual.complete, JSON.stringify(options));
        assert.deepEqual(ids(actual), expected, JSON.stringify(options));
      }
  }
});

test('active trie traversal yields so same-thread abort can interrupt CPU work', async () => {
  const rows = Array.from({ length: 700 }, (_, i) => row('r' + i, 'alpha' + i.toString(36).padStart(5, 'a') + ' beta'));
  const f = fixture(rows); await f.reader.open();
  const controller = new AbortController(); let heartbeat = false;
  setImmediate(() => { heartbeat = true; controller.abort(); });
  await assert.rejects(f.reader.search({ ...f.request, text: 'zzzzzz', scope: 'infix',
    radius: 2, signal: controller.signal }), error => error.name === 'AbortError');
  assert(heartbeat);
});

test('caller failures and abort reasons keep identity when their messages resemble engine budgets', async () => {
  for (const message of ['POSTING_SOURCE_CANDIDATE_LIMIT', 'POSTING_CURSOR_LIMIT', 'POSTING_MATCHED_TERM_LIMIT']) {
    for (const boundary of ['fetchSources', 'filterCandidates', 'getId', 'getNames']) {
      const f = fixture([row('a', 'coffee')]), failure = new Error(message);
      await assert.rejects(f.reader.search({ ...f.request, text: 'coffee',
        [boundary]: () => { throw failure; } }), error => error === failure);
    }
    const f = fixture([row('a', 'coffee')]), failure = new Error(message);
    const reader = new FuzzyReader(f.native.manifest, {
      async readPages() { throw failure; },
    }, f.fuzzy.manifest, f.sidecar);
    await assert.rejects(reader.search({ ...f.request, text: 'coffee' }), error => error === failure);
    const sidecar = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, {
      async readPages() { throw failure; },
    });
    await assert.rejects(sidecar.open(), error => error === failure);
  }
  const f = fixture([row('a', 'coffee')]), controller = new AbortController();
  const reason = new Error('POSTING_SOURCE_CANDIDATE_LIMIT');
  await assert.rejects(f.reader.search({ ...f.request, text: 'coffee', signal: controller.signal,
    fetchSources: async ids => { controller.abort(reason); return f.request.fetchSources(ids); },
  }), error => error === reason);
});


test('zero-edit requests preserve literal, single-character and short-multiword coverage', async () => {
  for (const caseSensitive of [false, true]) for (const scope of ['whole', 'prefix', 'infix', 'multiword']) {
    const f = fixture([row('a', 'blue kettle'), row('b', 'kettle blue'), row('c', 'Blue kettle')]);
    const options = { ...f.request, text: scope === 'multiword' ? 'blue ket' : 'kettle',
      scope, caseSensitive, radius: 0, activation: 'always' };
    for (const result of [await f.reader.search(options), await f.reader.searchPage({ ...options,
      scopeKey: 'stable', signingKey: 'example-private-signing-key' })]) {
      assert(result.complete); assert.equal(result.nextCursor, undefined);
      assert.equal(result.results.length, caseSensitive && scope === 'multiword' ? 2 : 3);
    }
  }
  const adaptive = fixture([row('a', 'caterpillar')]);
  const exact = await adaptive.reader.search({ ...adaptive.request, text: 'at', radius: 'adaptive', activation: 'always' });
  assert(exact.complete); assert.deepEqual(ids(exact), ['a']);
  const single = fixture([row('a', 'z a'), row('b', 'ba')]);
  assert.deepEqual(ids(await single.reader.search({ ...single.request, text: 'a', radius: 0, scope: 'infix' })), ['a', 'b']);
  assert(single.reads.fuzzy > 0);
  const multi = fixture([row('a', 'a b')]);
  assert.deepEqual(ids(await multi.reader.search({ ...multi.request, text: 'a b', radius: 0, scope: 'multiword' })), ['a']);
  assert(multi.reads.fuzzy > 0);
});


test('optional posting traversal cooperates inside empty intersections and wide union seeks', async () => {
  const disjoint = fixture(Array.from({ length: 2048 }, (_, i) => row(String(i).padStart(4, '0'), i % 2 ? 'bravo' : 'alpha')));
  const names = Array.from({ length: 1024 }, (_, i) => ({ kind: 'alias', text: 'term' + String(i).padStart(4, '0') }));
  const wide = fixture([{ id: 'a', names }, { id: 'z', names }]);
  const keys = names.map(name => 'w|' + name.text);
  for (const [f, groups, minimumGroups, expected] of [
    [disjoint, [['w|alpha'], ['w|bravo']], 2, []],
    [wide, [keys], 1, ['a', 'z']],
    [wide, [keys, []], 1, ['a', 'z']],
  ]) {
    const reader = new PostingReader(f.native.manifest, f.store), found = [];
    for await (const batch of reader.termIdBatches(groups, { minimumGroups })) found.push(...batch);
    assert.deepEqual(found, expected);
    const controller = new AbortController(), reason = new Error('interrupted traversal');
    let scheduled = false, progress = 0, batches = 0;
    await assert.rejects(async () => {
      for await (const _batch of reader.termIdBatches(groups, { minimumGroups, signal: controller.signal,
        onProgress: steps => {
          progress = steps;
          if (steps > 0 && !scheduled) { scheduled = true; setImmediate(() => controller.abort(reason)); }
        },
      })) batches++;
    }, error => error === reason);
    assert(scheduled); assert(progress > 0 && progress < 512, String(progress)); assert.equal(batches, 0);
  }
});


test('synchronous store abort still observes a failed shared sidecar load', async () => {
  const f = fixture([row('a', 'coffee')]), controller = new AbortController();
  const reason = new Error('cancelled cold waiter'), failure = new Error('sidecar unavailable');
  let attempts = 0;
  const reader = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, {
    async readPages(generation, pages) {
      if (++attempts === 1) { controller.abort(reason); throw failure; }
      return f.sidecar.readPages(generation, pages);
    },
  });
  await assert.rejects(reader.search({ ...f.request, text: 'cofee', signal: controller.signal }), error => error === reason);
  await new Promise(resolve => setImmediate(resolve));
  const retried = await reader.search({ ...f.request, text: 'cofee' });
  assert(retried.complete); assert.deepEqual(ids(retried), ['a']); assert(attempts > 1);
});

test('a wide run of pruned trie edges yields before accepting a pending abort', async () => {
  const names = Array.from({ length: 4096 }, (_, i) => ({ kind: 'alias', text: 'x' + String.fromCodePoint(0x4e00 + i) }));
  const f = fixture([{ id: 'a', names }]);
  await f.reader.search({ ...f.request, text: 'cat', activation: 'off' });
  await f.reader.open();
  const controller = new AbortController(), reason = new Error('pruned-edge interrupt');
  setImmediate(() => controller.abort(reason));
  await assert.rejects(f.reader.search({ ...f.request, text: 'cat', radius: 1, signal: controller.signal }), error => error === reason);
});

test('optional posting batches check abort after a cold ID read in every yield path', async () => {
  for (const [groups, minimumGroups, batchSize] of [
    [[['w|cat']], 1, 1], [[['w|cat'], []], 1, 1], [[['w|cat']], 1, 64],
  ]) {
    const f = fixture([row('a', 'cat')]), controller = new AbortController();
    const reason = new Error('interrupted ID read'); let interrupted = false;
    const reader = new PostingReader(f.native.manifest, { async readPages(generation, kind, pages) {
      if (kind === 'ids' && !interrupted) { interrupted = true; controller.abort(reason); }
      return f.store.readPages(generation, kind, pages);
    } });
    let batches = 0;
    await assert.rejects(async () => {
      for await (const _batch of reader.termIdBatches(groups, { minimumGroups, batchSize, signal: controller.signal })) batches++;
    }, error => error === reason);
    assert(interrupted); assert.equal(batches, 0);
    const survivor = [];
    for await (const batch of reader.termIdBatches(groups, { minimumGroups, batchSize })) survivor.push(...batch);
    assert.deepEqual(survivor, ['a']);
  }
});


test('ordinary fuzzy-page cursors roundtrip with long registered kind names', async () => {
  const kind = 'k'.repeat(4000), rows = [row('a', 'cat', kind), row('b', 'cat', kind), row('c', 'bat', kind)];
  const native = buildPostingGeneration(rows, { generation: 'long-kind', kinds: [kind] });
  const fuzzy = buildFuzzyIndex(rows, native.manifest);
  const reader = new FuzzyReader(native.manifest, { async readPages(_generation, type, pages) {
    return new Map(pages.map(page => [page, native.pages.get(type)[page]]));
  } }, fuzzy.manifest, { async readPages(_generation, pages) {
    return new Map(pages.map(page => [page, fuzzy.pages[page]]));
  } });
  const source = new Map(rows.map(row => [row.id, row])), collected = [];
  const options = { text: 'cat', limit: 1, activation: 'always', scopeKey: 'long-kind',
    signingKey: 'example-private-signing-key', getId: row => row.id, getNames: row => row.names,
    fetchSources: async ids => ids.map(id => source.get(id)) };
  let cursor, pages = 0;
  do {
    assert(++pages <= rows.length, 'pagination exceeded the fixture result count');
    const page = await reader.searchPage({ ...options, cursor });
    assert(page.complete); collected.push(...ids(page)); cursor = page.nextCursor;
    if (cursor) assert(cursor.length < 4096);
  } while (cursor);
  assert.deepEqual(collected, ['a', 'b', 'c']);
});

test('ordinary page lookahead distinguishes exact source-budget fit from unresolved candidates', async () => {
  for (const activation of ['off', 'underfilled', 'always']) {
    const f = fixture([row('a', 'cat'), row('unrelated', 'zzzzzz')]);
    const result = await f.reader.searchPage({ ...f.request, text: 'cat', activation,
      limit: 1, maxSourceCandidates: 1, scopeKey: 'one-result', signingKey: 'example-private-signing-key' });
    assert(result.complete); assert.deepEqual(ids(result), ['a']); assert.equal(result.sourceCandidates, 1);
    assert.equal(result.nextCursor, undefined);
  }
  const f = fixture([row('a', 'catfish'), row('b', 'catsup')]);
  const unresolved = await f.reader.searchPage({ ...f.request, text: 'cat', activation: 'off',
    limit: 1, maxSourceCandidates: 1, scopeKey: 'two-results', signingKey: 'example-private-signing-key' });
  assert(!unresolved.complete); assert(unresolved.reasons.includes('sourceCandidates'));
  assert.equal(unresolved.sourceCandidates, 1); assert.equal(unresolved.nextCursor, undefined);
});


test('unchanged indexed names retain edited-source hits without repeating ordinary pages', async () => {
  const rows = [row('ordinary-a', 'cat'), row('ordinary-b', 'cat'), row('fuzzy', 'bat'),
    { id: 'promoted', names: [{ kind: 'title', text: 'cot' }, { kind: 'alias', text: 'dog' }] },
    { id: 'promoted-title', names: [{ kind: 'title', text: 'dog' }, { kind: 'alias', text: 'cat' }] }];
  const f = fixture(rows);
  f.current.set('promoted', { id: 'promoted', names: [{ kind: 'title', text: 'cot' }, { kind: 'alias', text: 'cat' }] });
  f.current.set('promoted-title', { id: 'promoted-title', names: [{ kind: 'title', text: 'cat' }, { kind: 'alias', text: 'cat' }] });
  for (const reverse of ['fetch', 'filter', 'neither']) {
    const options = { ...f.request, text: 'cat', radius: 1, activation: 'always', limit: 1,
      scopeKey: 'stable-edited-source', signingKey: 'example-private-signing-key',
      fetchSources: async ids => {
        const rows = await f.request.fetchSources(ids); return reverse === 'fetch' ? [...rows].reverse() : rows;
      },
      filterCandidates: async rows => reverse === 'filter' ? [...rows].reverse() : rows,
    };
    const found = []; let cursor, pages = 0;
    do {
      const page = await f.reader.searchPage({ ...options, cursor });
      assert(page.complete); found.push(...page.results); cursor = page.nextCursor; assert(++pages < 10);
    } while (cursor);
    assert.deepEqual(found.map(hit => hit.object.id), ['ordinary-a', 'ordinary-b', 'promoted-title', 'promoted', 'fuzzy']);
    for (const hit of found.filter(hit => hit.object.id.startsWith('promoted'))) {
      assert.equal(hit.stage, 'fuzzy'); assert.equal(hit.distance, 0);
    }
  }
  const zero = await f.reader.search({ ...f.request, text: 'cat', radius: 0, activation: 'always' });
  assert(zero.complete); assert.deepEqual(ids(zero), ['ordinary-a', 'ordinary-b', 'promoted-title']);
  assert.equal(zero.results.at(-1).stage, 'fuzzy'); assert.equal(zero.results.at(-1).distance, 0);
  const native = new PostingReader(f.native.manifest, f.store);
  const covered = await native.rankCoverage({ text: 'cat' });
  assert.equal(await covered('promoted-title', 0), false);
  assert.equal(await covered('ordinary-b', 0), true);
  assert.equal(await covered('ordinary-a', 0), true);
  assert.equal(await covered('promoted-title', 1), true);
  assert.equal(await covered('promoted', 1), false);
});

test('ordinary coverage mirrors prefix fallback, word and substring tiers and case-sensitive extra keys', async () => {
  for (const item of [
    { names: ['cat alpha', 'cat beta', 'bat'], text: 'cat', scope: 'prefix', radius: 1, posting: { maxMatchedTerms: 1 } },
    { names: ['dog cat', 'dog cat', 'bat dog'], text: 'cat dog', scope: 'multiword', radius: 1 },
    { names: ['scat xdog', 'scat xdog', 'bat fog'], text: 'cat dog', scope: 'multiword', radius: 2 },
    { names: ['J\u030c', 'J\u030c', 'J'], text: 'J\u030c', scope: 'whole', radius: 1, caseSensitive: true },
  ]) {
    const f = fixture(item.names.map((text, i) => row(String(i), text)));
    const reader = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, f.sidecar, { posting: item.posting });
    const options = { ...f.request, text: item.text, scope: item.scope, radius: item.radius,
      caseSensitive: item.caseSensitive, activation: 'always', limit: 1,
      scopeKey: 'coverage-tiers', signingKey: 'example-private-signing-key',
      fetchSources: async ids => [...await f.request.fetchSources(ids)].reverse() };
    const found = []; let cursor, pages = 0;
    do {
      const result = await reader.searchPage({ ...options, cursor });
      assert(result.complete, JSON.stringify({ text: item.text, reasons: result.reasons }));
      found.push(...ids(result)); cursor = result.nextCursor; assert(++pages < 6);
    } while (cursor);
    assert.deepEqual(found, ['0', '1', '2']);
  }
});

test('snapshot coverage exhaustion throws instead of proving a row absent', async () => {
  const f = fixture([row('a', 'dog cat'), row('b', 'dog cat')]);
  const native = new PostingReader(f.native.manifest, f.store);
  const covered = await native.rankCoverage({ text: 'cat dog', maxCursorSteps: 1 });
  await assert.rejects(covered('a', 4), /POSTING_CURSOR_LIMIT/);
});

test('both fuzzy cursor phases bind literal NFC query identity', async () => {
  const f = fixture([row('a', 'cat'), row('b', 'cat'), row('c', 'bat'), row('d', 'cot')]);
  const options = { ...f.request, text: 'cat', limit: 1, activation: 'always',
    scopeKey: 'literal-query', signingKey: 'example-private-signing-key' };
  const ordinary = await f.reader.searchPage(options);
  const lastOrdinary = await f.reader.searchPage({ ...options, cursor: ordinary.nextCursor });
  const fuzzy = await f.reader.searchPage({ ...options, cursor: lastOrdinary.nextCursor });
  assert.equal(ordinary.results[0].stage, 'exact'); assert.equal(fuzzy.results[0].stage, 'fuzzy');
  assert(ordinary.nextCursor); assert(fuzzy.nextCursor);
  for (const cursor of [ordinary.nextCursor, fuzzy.nextCursor]) {
    for (const text of ['cat ', ' cat', 'CAT'])
      await assert.rejects(f.reader.searchPage({ ...options, text, cursor }), /CURSOR_INVALID/);
  }
  const canonical = fixture([row('a', 'café'), row('b', 'café'), row('c', 'cafe'), row('d', 'cafi')]);
  const request = { ...options, ...canonical.request, text: 'cafe\u0301' };
  const first = await canonical.reader.searchPage(request);
  const second = await canonical.reader.searchPage({ ...request, text: 'café', cursor: first.nextCursor });
  const third = await canonical.reader.searchPage({ ...request, cursor: second.nextCursor });
  const fourth = await canonical.reader.searchPage({ ...request, text: 'café', cursor: third.nextCursor });
  assert.deepEqual([first, second, third, fourth].flatMap(ids), ['a', 'b', 'c', 'd']);
});

test('eligibility filter IDs retain fetched objects and their current names', async () => {
  const f = fixture([row('stale', 'cot'), row('valid', 'cut'),
    { id: 'promoted', names: [{ kind: 'title', text: 'cot' }, { kind: 'alias', text: 'dog' }] }]);
  f.current.set('stale', row('stale', 'dog'));
  f.current.set('promoted', { id: 'promoted',
    names: [{ kind: 'title', text: 'cot' }, { kind: 'alias', text: 'cat' }] });
  const result = await f.reader.search({ ...f.request, text: 'cat', radius: 1, activation: 'always',
    filterCandidates: async rows => [...rows].reverse().map(value => row(value.id, 'cut')) });
  assert(result.complete); assert.deepEqual(ids(result), ['promoted', 'valid']);
  assert.equal(result.results[0].distance, 0);
  for (const hit of result.results) assert.equal(hit.object, f.current.get(hit.object.id));
});

test('long current names retain bounded prefix and whole comparisons by code point', async () => {
  for (const [anchor, text, long] of [
    ['xy', 'xx', 'xx' + 'a'.repeat(5000)],
    ['😀x', '😀😀', '😀😀' + '🪴'.repeat(5000)],
  ]) {
    const f = fixture([row('a', anchor)]);
    f.current.set('a', row('a', long));
    for (const metric of ['osa', 'levenshtein']) {
      const options = { ...f.request, text, radius: 1, metric, activation: 'always', maxEditCells: 64 };
      const prefix = await f.reader.search({ ...options, scope: 'prefix' });
      assert(prefix.complete); assert.deepEqual(ids(prefix), ['a']);
      assert.equal(prefix.results[0].distance, 0);
      const whole = await f.reader.search({ ...options, scope: 'whole' });
      assert(whole.complete); assert.deepEqual(ids(whole), []);
    }
  }
  const short = fixture([row('a', '😀')]);
  const result = await short.reader.search({ ...short.request, text: '😀😀', scope: 'whole',
    radius: 1, activation: 'always' });
  assert(result.complete); assert.deepEqual(ids(result), ['a']); assert.equal(result.results[0].distance, 1);
});

test('independent coverage checkers support concurrent requests and fresh state after failure', async () => {
  const f = fixture([row('a', 'dog cat'), row('b', 'dog cat')]);
  const native = new PostingReader(f.native.manifest, f.store);
  const [left, right] = await Promise.all([
    native.rankCoverage({ text: 'cat dog' }), native.rankCoverage({ text: 'cat dog' }),
  ]);
  assert.deepEqual(await Promise.all([left('b', 4), right('a', 4)]), [true, true]);
  assert.equal(await left('a', 4), true, 'one sequential checker still supports backward targets');
  const exhausted = await native.rankCoverage({ text: 'cat dog', maxCursorSteps: 0 });
  await assert.rejects(exhausted('a', 4), /POSTING_CURSOR_LIMIT/);
  const fresh = await native.rankCoverage({ text: 'cat dog' });
  assert.equal(await fresh('a', 4), true);
});

test('cancelled cold-load waiters detach while a survivor and warm reuse share one fill', { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'coffee')]);
  let release, entered = false, loads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const reader = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, {
    async readPages(generation, pages) {
      loads++; entered = true; await gate;
      return f.sidecar.readPages(generation, pages);
    },
  });
  const controllers = Array.from({ length: 16 }, () => new AbortController());
  const reasons = controllers.map((_, i) => new Error('cancelled waiter ' + i));
  const cancelled = controllers.map(controller =>
    observeColdWaiter(reader.search({ ...f.request, text: 'cofee', signal: controller.signal })));
  let survivor;
  try {
    const started = await coldObservation(() => entered);
    survivor = observeColdWaiter(reader.search({ ...f.request, text: 'cofee', signal: new AbortController().signal }));
    await coldTurn();
    for (let i = 0; i < controllers.length; i++) controllers[i].abort(reasons[i]);
    const detachedWhileBlocked = await coldObservation(() => cancelled.every(waiter => waiter.settled));
    const survivorWasPending = !survivor.settled, coldLoads = loads;
    release(); await Promise.all([...cancelled.map(waiter => waiter.done), survivor.done]);
    assert(started); assert(detachedWhileBlocked, 'all cancelled waiters must detach while storage is blocked');
    for (let i = 0; i < cancelled.length; i++) {
      assert(cancelled[i].rejected); assert.equal(cancelled[i].error, reasons[i]);
    }
    assert(survivorWasPending); assert.equal(coldLoads, 1); assert.equal(survivor.rejected, false);
    assert.deepEqual(ids(survivor.value), ['a']);
    await reader.open();
    assert.deepEqual(ids(await reader.search({ ...f.request, text: 'cofee',
      signal: new AbortController().signal })), ['a']);
    assert.equal(loads, 1);
  } finally {
    release(); await Promise.all([...cancelled.map(waiter => waiter.done), survivor?.done]); reader.clearCache();
  }
});

test('a failed shared load is observed after every waiter cancels and a new request retries', { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'coffee')]);
  let fail, release, entered = false, loads = 0;
  const gate = new Promise((resolve, reject) => { release = resolve; fail = reject; });
  const failure = new Error('sidecar unavailable after cancellation');
  const reader = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, {
    async readPages(generation, pages) {
      if (++loads === 1) { entered = true; await gate; }
      return f.sidecar.readPages(generation, pages);
    },
  });
  const controllers = [new AbortController(), new AbortController()];
  const reasons = controllers.map((_, i) => new Error('cancelled waiter ' + i));
  const cancelled = controllers.map(controller =>
    observeColdWaiter(reader.search({ ...f.request, text: 'cofee', signal: controller.signal })));
  try {
    const started = await coldObservation(() => entered); await coldTurn();
    for (let i = 0; i < controllers.length; i++) controllers[i].abort(reasons[i]);
    const detachedWhileBlocked = await coldObservation(() => cancelled.every(waiter => waiter.settled));
    if (entered) fail(failure); else release();
    await Promise.all(cancelled.map(waiter => waiter.done)); await coldTurn();
    assert(started); assert(detachedWhileBlocked, 'cancellation must settle before the late store failure');
    for (let i = 0; i < cancelled.length; i++) {
      assert(cancelled[i].rejected); assert.equal(cancelled[i].error, reasons[i]);
    }
    assert.deepEqual(ids(await reader.search({ ...f.request, text: 'cofee' })), ['a']);
    assert.equal(loads, 2);
  } finally {
    if (entered) fail(failure); else release();
    await Promise.all(cancelled.map(waiter => waiter.done)); await coldTurn(); reader.clearCache();
  }
});

test('a synchronous store abort can reenter open without starting another shared fill', { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'coffee')]), controller = new AbortController();
  const reason = new Error('cancelled while opening');
  let release, reentrantOpen, loads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const reader = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, {
    async readPages(generation, pages) {
      loads++;
      if (loads === 1) controller.abort(reason);
      await gate;
      return f.sidecar.readPages(generation, pages);
    },
  });
  controller.signal.addEventListener('abort', () => { reentrantOpen = observeColdWaiter(reader.open()); }, { once: true });
  const first = observeColdWaiter(reader.search({ ...f.request, text: 'cofee', signal: controller.signal }));
  try {
    const detachedWhileBlocked = await coldObservation(() => first.settled);
    const reentered = Boolean(reentrantOpen), coldLoads = loads;
    release(); await Promise.all([first.done, reentrantOpen?.done]);
    assert(detachedWhileBlocked, 'synchronous cancellation must detach before the shared store read');
    assert(first.rejected); assert.equal(first.error, reason); assert(reentered);
    assert.equal(reentrantOpen.rejected, false); assert.equal(coldLoads, 1);
    await reader.open();
    assert.deepEqual(ids(await reader.search({ ...f.request, text: 'cofee' })), ['a']);
    assert.equal(loads, 1);
  } finally { release(); await Promise.all([first.done, reentrantOpen?.done]); reader.clearCache(); }
});

test('cold-load cancellation survives an earlier listener stopping abort propagation', async () => {
  const f = fixture([row('a', 'coffee')]), controller = new AbortController();
  const reason = new Error('cancelled shared waiter');
  controller.signal.addEventListener('abort', event => event.stopImmediatePropagation(), { once: true });
  let release, entered = false, loads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const reader = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, {
    async readPages(generation, pages) {
      loads++; entered = true; await gate;
      return f.sidecar.readPages(generation, pages);
    },
  });
  const first = observeColdWaiter(reader.search({ ...f.request, text: 'cofee', signal: controller.signal }));
  let survivor;
  try {
    const started = await coldObservation(() => entered);
    if (started) survivor = observeColdWaiter(reader.search({ ...f.request, text: 'cofee',
      signal: new AbortController().signal }));
    controller.abort(reason);
    await coldTurn();
    const cancelledWhileLoading = first.settled && first.rejected;
    release(); await Promise.all([first.done, survivor?.done]);
    assert(started, 'the cold sidecar read must start');
    assert.equal(first.error, reason);
    assert.equal(cancelledWhileLoading, true, 'cancellation must settle before the shared storage read');
    assert.equal(survivor.rejected, false);
    assert.deepEqual(ids(survivor.value), ['a']);
    await reader.open();
    assert.deepEqual(ids(await reader.search({ ...f.request, text: 'cofee',
      signal: new AbortController().signal })), ['a']);
    assert.equal(loads, 1);
  } finally {
    release(); await Promise.all([first.done, survivor?.done]); reader.clearCache();
  }
});


test('accepted infix subtrees skip suffix edit rows and preserve current-source scoring', async () => {
  for (const metric of ['osa', 'levenshtein']) for (const caseSensitive of [false, true]) {
    // Keep raw and folded spellings equal here to isolate the accepted subtree.
    const letter = 'x';
    const exact = fixture([row('deep', 'z' + letter + 'q'.repeat(5000))]);
    const result = await exact.reader.search({ ...exact.request, text: letter, scope: 'infix', radius: 0,
      metric, caseSensitive, activation: 'always', limit: 10, maxEditCells: 64, maxStates: 10000 });
    assert(result.complete); assert.deepEqual(ids(result), ['deep']);
    assert(result.editCells <= 64); assert(result.states > 5000);

    const query = 'xy';
    const indexed = 'zyx';
    const current = new Map([['deep', row('deep', 'zxy')]]);
    const fuzzy = fixture([row('deep', indexed + 'q'.repeat(5000))], current);
    const options = { ...fuzzy.request, text: query, scope: 'infix', radius: 1,
      metric, caseSensitive, activation: 'always', limit: 10, maxEditCells: 64, maxStates: 10000 };
    const improved = await fuzzy.reader.search(options);
    assert(improved.complete); assert.deepEqual(ids(improved), ['deep']);
    assert.equal(improved.results[0].stage, 'fuzzy');
    assert.equal(improved.results[0].distance, 0, 'current text can improve on the indexed window');
    current.set('deep', row('deep', 'zy'));
    const oneEdit = await fuzzy.reader.search(options);
    assert(oneEdit.complete); assert.deepEqual(ids(oneEdit), ['deep']);
    assert.equal(oneEdit.results[0].distance, 1, 'accepted nomination does not assign the result score');
    current.set('deep', row('deep', 'qqqq'));
    const rejected = await fuzzy.reader.search(options);
    assert(rejected.complete); assert.deepEqual(ids(rejected), []);
  }
});

test('accepted infix subtrees retain state and key ceilings and unmatched edit work', async () => {
  const current = new Map([['deep', row('deep', 'zxy')]]);
  const f = fixture([row('deep', 'zyx' + 'q'.repeat(5000))], current);
  const options = { ...f.request, text: 'xy', scope: 'infix', radius: 1, activation: 'always', limit: 10,
    maxStates: 10000, maxEditCells: 64, scopeKey: 'infix-budget', signingKey: 'example-private-signing-key' };
  for (const [limits, reason] of [
    [{ maxStates: 8 }, 'states'], [{ maxTermKeys: 1 }, 'termKeys'], [{ maxEditCells: 1 }, 'editCells'],
  ]) {
    const result = await f.reader.searchPage({ ...options, ...limits });
    assert(!result.complete); assert(result.reasons.includes(reason));
    assert.equal(result.nextCursor, undefined);
    assert(result.states <= (limits.maxStates ?? 10000));
    assert(result.editCells <= (limits.maxEditCells ?? 64));
    assert(result.termKeys <= (limits.maxTermKeys ?? 100000));
  }

  // An accepted raw branch must not suppress edit work in its unmatched sibling.
  const sibling = fixture([row('deep', 'zX' + 'q'.repeat(5000))]);
  const bounded = await sibling.reader.search({ ...sibling.request, text: 'X', scope: 'infix', radius: 0,
    caseSensitive: true, activation: 'always', maxEditCells: 64, maxStates: 10000 });
  assert(!bounded.complete); assert(bounded.reasons.includes('editCells'));
  assert(bounded.termKeys > 0); assert(bounded.editCells <= 64);
});


test('terminal mask words preserve profile boundaries, sparse kinds and ranked output', async () => {
  for (const size of [1, 14, 15, 16, 30, 31, 32, 33, 62, 63, 64, 65, 257]) {
    const kinds = Array.from({ length: size }, (_, i) => 'kind-' + i);
    const positions = size === 65 ? Array.from({ length: size }, (_, i) => i)
      : [...new Set([0, 14, 15, 16, 30, 31, 32, 33, size - 1].filter(i => i < size))].sort((a, b) => a - b);
    const rows = positions.flatMap(i => ['lower', 'upper'].map(profile => ({
      id: profile + '-' + String(i).padStart(3, '0'),
      names: [{ kind: kinds[i], text: profile === 'lower' ? 'cat' : 'CAT' }],
    })));
    const native = buildPostingGeneration(rows, { generation: 'mask-words-' + size, kinds });
    const fuzzy = buildFuzzyIndex(rows, native.manifest);
    const reader = new FuzzyReader(native.manifest, { async readPages(_generation, kind, pages) {
      return new Map(pages.map(page => [page, native.pages.get(kind)[page]]));
    } }, fuzzy.manifest, { async readPages(_generation, pages) {
      return new Map(pages.map(page => [page, fuzzy.pages[page]]));
    } });
    const current = new Map(rows.map(value => [value.id, value]));
    const access = { getId: value => value.id, getNames: value => value.names,
      fetchSources: async ids => [...ids].reverse().map(id => current.get(id)) };
    for (const caseSensitive of [false, true]) for (const query of [
      { text: 'cot', scope: 'whole', radius: 1 },
      { text: 'cu', scope: 'prefix', radius: 1 },
      { text: 'cu', scope: 'infix', radius: 1 },
      { text: 'cot cot', scope: 'multiword', radius: 2, lastWordPrefix: false },
    ]) {
      const expected = rows.filter(value => !caseSensitive || value.id.startsWith('lower'));
      const result = await reader.search({ ...access, ...query, caseSensitive, activation: 'always', limit: rows.length + 1 });
      assert(result.complete, JSON.stringify({ size, caseSensitive, query, reasons: result.reasons }));
      assert.deepEqual(result.results.map(hit => [hit.object.id, hit.kind, hit.distance]),
        expected.map(value => [value.id, value.names[0].kind, query.radius]));
      assert.equal(result.termKeys, query.scope === 'multiword' ? 2 : positions.length + 1);
    }
    if (size === 33) for (const caseSensitive of [false, true]) {
      const capped = await reader.search({ ...access, text: 'cot', radius: 1, caseSensitive,
        activation: 'always', maxTermKeys: positions.length });
      assert(!capped.complete); assert.deepEqual(capped.reasons, ['termKeys']);
      assert.equal(capped.termKeys, positions.length);
    }
  }
});


test('source batch order preserves broad ordinary coverage and the default cursor budget', async () => {
  const rows = Array.from({ length: 4000 }, (_, i) => {
    const suffix = String(i).padStart(4, '0');
    return { id: 'prefix-' + suffix, names: [
      { kind: 'title', text: 'item cat' + suffix }, { kind: 'alias', text: 'cot' },
    ] };
  });
  rows.push(row('zz-fuzzy', 'cut'));
  const f = fixture(rows);
  let expected;
  for (const order of ['requested', 'reversed', 'interleaved']) {
    const reader = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, f.sidecar);
    let reachedFuzzyOnly = false;
    const result = await reader.search({ ...f.request, text: 'cat', radius: 1, activation: 'always', limit: 1,
      fetchSources: async requested => {
        const values = await f.request.fetchSources(requested);
        if (order === 'reversed') return values.reverse();
        if (order === 'interleaved') return values.filter((_, i) => i % 2).concat(values.filter((_, i) => !(i % 2)));
        return values;
      },
      getNames: value => {
        if (value.id === 'zz-fuzzy') reachedFuzzyOnly = true;
        return value.names;
      },
    });
    assert(result.complete, JSON.stringify({ order, reasons: result.reasons, cursorSteps: result.cursorSteps }));
    assert(reachedFuzzyOnly, 'coverage work must reach the later fuzzy-only candidate');
    assert.deepEqual(ids(result), ['prefix-0000']);
    assert.deepEqual(result.reasons, []);
    if (expected) assert.deepEqual(result, expected, order);
    else expected = result;
  }
});

test('requested source order preserves original batches, eligibility, omissions and current names', async () => {
  const f = fixture([row('ordinary', 'cat'), row('missing', 'cot'), row('denied', 'cot'),
    row('stale', 'cot'), row('valid', 'cut'),
    { id: 'promoted', names: [{ kind: 'title', text: 'cot' }, { kind: 'alias', text: 'dog' }] }]);
  f.current.delete('missing');
  f.current.set('stale', row('stale', 'dog'));
  f.current.set('promoted', { id: 'promoted', names: [{ kind: 'title', text: 'cot' }, { kind: 'alias', text: 'cat' }] });
  let fetched;
  const result = await f.reader.search({ ...f.request, text: 'cat', radius: 1, activation: 'always', batchSize: 2,
    fetchSources: async requested => {
      fetched = [...await f.request.fetchSources(requested)].reverse();
      return fetched;
    },
    filterCandidates: async values => {
      assert.equal(values, fetched, 'eligibility receives the original fetched batch');
      return values.filter(value => value.id !== 'denied').map(value => row(value.id, 'unrelated')).reverse();
    },
  });
  assert(result.complete); assert.deepEqual(ids(result), ['ordinary', 'promoted', 'valid']);
  assert.equal(result.results[1].stage, 'fuzzy'); assert.equal(result.results[1].distance, 0);
  assert.equal(result.results[2].distance, 1);
  for (const hit of result.results) assert.equal(hit.object, f.current.get(hit.object.id));
});

test('requested source ordering retains a falsy source value', async () => {
  const f = fixture([row('0', 'cot'), row('1', 'cot'), row('2', 'cot')]);
  const result = await f.reader.search({ text: 'cat', radius: 1, activation: 'always',
    getId: value => String(value), getNames: () => [{ kind: 'title', text: 'cot' }],
    fetchSources: async requested => requested.map(Number).reverse(),
    filterCandidates: async values => values.filter(value => value !== 1),
  });
  assert(result.complete); assert.deepEqual(result.results.map(hit => hit.object), [0, 2]);
});

test('ordinary work ceilings preserve abort reasons while live requests remain incomplete', async () => {
  for (const [index, reason] of [new Error('ordinary lexicon cancellation'), 0, null].entries()) {
    const f = fixture([row('a', 'red catfish'), row('b', 'blue catsup')],
      undefined, 'ordinary-ceiling-cancel-' + index);
    const controller = new AbortController(); let interrupted = false;
    const reader = new FuzzyReader(f.native.manifest, {
      async readPages(generation, kind, pages) {
        if (kind === 'lexicon' && !interrupted) { interrupted = true; controller.abort(reason); }
        return f.store.readPages(generation, kind, pages);
      },
    }, f.fuzzy.manifest, f.sidecar, { posting: { maxMatchedTerms: 1 } });
    try {
      await assert.rejects(reader.search({ ...f.request, text: 'cat', activation: 'off',
        signal: controller.signal }), error => Object.is(error, reason));
      assert(interrupted); assert.equal(f.reads.fuzzy, 0);
    } finally { reader.clearCache(); }
    const live = new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, f.sidecar,
      { posting: { maxMatchedTerms: 1 } });
    try {
      const result = await live.search({ ...f.request, text: 'cat', activation: 'off' });
      assert.equal(result.complete, false); assert(result.reasons.includes('ordinaryTerms'));
    } finally { live.clearCache(); }
  }
});

test('source token scans yield during a long token before a later edit ceiling', { timeout: 10000 }, async () => {
  const f = fixture([row('a', 'a b')]), controller = new AbortController();
  const current = row('a', 'x'.repeat(1024 * 1024) + ' ' + 'a '.repeat(128) + 'b');
  f.current.set('a', current);
  const reason = new Error('interrupt source token scan'); let scheduled = false, immediate;
  try {
    await assert.rejects(f.reader.search({ ...f.request, text: 'a b', scope: 'multiword',
      radius: 0, lastWordPrefix: false, maxEditCells: 128, signal: controller.signal,
      getNames(value) {
        if (!scheduled) { scheduled = true; immediate = setImmediate(() => controller.abort(reason)); }
        return value.names;
      },
    }), error => error === reason);
    assert(scheduled);
  } finally {
    clearImmediate(immediate); f.reader.clearCache();
  }
});

test('streamed source tokens preserve whitespace, per-word minima and name priority', async () => {
  const rows = [
    row('a', 'a b'),
    { id: 'b', names: [{ kind: 'title', text: 'a' }, { kind: 'alias', text: 'b' }] },
    row('c', 'a b'),
  ];
  for (const separator of [' ', '\t', '\r\n', '\u00a0', '\u2028', '\u3000']) {
    const f = fixture(rows, undefined, 'source-token-whitespace-' + separator.codePointAt(0));
    f.current.set('a', row('a', 'noise' + separator + 'a' + separator + 'b'));
    f.current.set('c', row('c', 'a' + separator + 'c'));
    try {
      const exact = await f.reader.search({ ...f.request, text: 'a b', scope: 'multiword',
        radius: 0, lastWordPrefix: false });
      assert(exact.complete); assert.deepEqual(ids(exact), ['a', 'b']);
      assert(exact.results.every(hit => hit.distance === 0 && hit.kind === 'title'));
      const edited = await f.reader.search({ ...f.request, text: 'a b', scope: 'multiword',
        radius: 1, lastWordPrefix: false });
      assert(edited.complete); assert.deepEqual(ids(edited), ['a', 'b', 'c']);
      assert.deepEqual(edited.results.map(hit => hit.distance), [0, 0, 1]);
    } finally { f.reader.clearCache(); }
  }
});


test('a supplied sidecar byte ceiling must be a nonnegative safe integer', () => {
  const f = fixture([row('a', 'cat')]);
  const create = options => new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, f.sidecar, options);
  for (const maxIndexBytes of [NaN, Infinity, -Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => create({ maxIndexBytes }), /FUZZY_INDEX_LIMIT/);
  assert.throws(() => create({ maxIndexBytes: 0 }), /FUZZY_INDEX_LIMIT/);
  assert.throws(() => create({ maxIndexBytes: f.fuzzy.manifest.bytes - 1 }), /FUZZY_INDEX_LIMIT/);
  assert.doesNotThrow(() => create({ maxIndexBytes: f.fuzzy.manifest.bytes }));
  assert.doesNotThrow(() => create({}));
});

test('fuzzy page cursors bind the effective matched-term ceiling', async () => {
  const rows = [row('a', 'red cat'), row('b', 'cot'), row('c', 'cat dog'), row('d', 'cat fish')];
  const f = fixture(rows, new Map([['a', row('a', 'cat red')], ['b', rows[1]]]));
  const create = limit => new FuzzyReader(f.native.manifest, f.store, f.fuzzy.manifest, f.sidecar,
    { posting: limit === undefined ? {} : { maxMatchedTerms: limit } });
  const request = { ...f.request, text: 'cat', scope: 'prefix', radius: 1, activation: 'always',
    limit: 1, scopeKey: 'matched-term-policy', signingKey: 'example-private-signing-key' };
  for (const [firstLimit, sameLimit, changedLimit] of [[1, 1, 2], [2, 2, 1], [undefined, 20000, 1], [20000, undefined, 1]]) {
    const firstReader = create(firstLimit), sameReader = create(sameLimit), changedReader = create(changedLimit);
    try {
      const first = await firstReader.searchPage(request);
      assert(first.complete); assert.deepEqual(ids(first), ['a']); assert(first.nextCursor);
      const next = await sameReader.searchPage({ ...request, cursor: first.nextCursor });
      assert(next.complete); assert.deepEqual(ids(next), ['b']);
      await assert.rejects(changedReader.searchPage({ ...request, cursor: first.nextCursor }), /CURSOR_INVALID/);
    } finally { firstReader.clearCache(); sameReader.clearCache(); changedReader.clearCache(); }
  }
});

test('ordinary hit ID collection preserves cancellation and callback failures before every return', async () => {
  for (const method of ['search', 'searchPage']) {
    const interruptAt = method === 'searchPage' ? 3 : 2;
    const f = fixture([row('a', 'cat'), row('b', 'cat')]);
    const request = { ...f.request, text: 'cat', activation: 'off', limit: 1, batchSize: 1,
      scopeKey: 'ordinary-id-cancellation', signingKey: 'example-private-signing-key' };
    try {
      const live = await f.reader[method](request);
      assert(live.complete); assert.deepEqual(ids(live), ['a']);
      if (method === 'searchPage') assert(live.nextCursor);
      for (const reason of [new Error('ordinary ID cancellation'), 0, null]) {
        const controller = new AbortController(); let calls = 0;
        await assert.rejects(f.reader[method]({ ...request, signal: controller.signal,
          getId(value) { if (++calls === interruptAt) controller.abort(reason); return value.id; },
        }), error => error === reason);
        assert.equal(calls, interruptAt);
      }
      const controller = new AbortController(), failure = new Error('ordinary ID callback failed');
      let calls = 0;
      await assert.rejects(f.reader[method]({ ...request, signal: controller.signal,
        getId(value) { if (++calls === interruptAt) { controller.abort('callback abort'); throw failure; } return value.id; },
      }), error => error === failure);
      assert.equal(calls, interruptAt);
    } finally { f.reader.clearCache(); }
  }
});


test('zero token distance skips suffix work while preserving later name priority', async () => {
  const f = fixture([row('a', 'a b')]);
  f.current.set('a', { id: 'a', names: [
    { kind: 'alias', text: 'a b ' + 'x '.repeat(1000) },
    { kind: 'title', text: 'a b ' + 'y '.repeat(1000) },
  ] });
  try {
    for (const lastWordPrefix of [false, true]) {
      const result = await f.reader.search({ ...f.request, text: 'a b', scope: 'multiword',
        radius: 0, lastWordPrefix, maxEditCells: 64 });
      assert(result.complete); assert.deepEqual(result.reasons, []); assert.deepEqual(ids(result), ['a']);
      assert.equal(result.results[0].distance, 0); assert.equal(result.results[0].kind, 'title');
      assert(result.editCells <= 64);
    }
  } finally { f.reader.clearCache(); }
});

test('wide empty terminal-mask scans yield on cached pages before a pending abort', { timeout: 10000 }, async () => {
  const wideKinds = Array.from({ length: 10000 }, (_, i) => 'k' + i);
  const rows = [row('a', 'a'.repeat(40), wideKinds[0])];
  const native = buildPostingGeneration(rows, { generation: 'wide-empty-mask', kinds: wideKinds });
  const fuzzy = buildFuzzyIndex(rows, native.manifest);
  let reads = 0;
  const reader = new FuzzyReader(native.manifest, { async readPages(_generation, kind, pages) {
    return new Map(pages.map(page => [page, native.pages.get(kind)[page]]));
  } }, fuzzy.manifest, { async readPages(_generation, pages) {
    reads += pages.length; return new Map(pages.map(page => [page, fuzzy.pages[page]]));
  } });
  const request = { text: 'a', scope: 'prefix', radius: 0, activation: 'always',
    getId: value => value.id, getNames: value => value.names, fetchSources: async () => rows };
  let trie, original, immediate;
  try {
    const live = await reader.search(request); assert(live.complete); assert.deepEqual(ids(live), ['a']);
    const warmReads = reads, controller = new AbortController(), reason = new Error('empty mask scan interrupt');
    trie = reader.loaded.value; original = trie.word;
    const masksAt = fuzzy.manifest.nodes + 1 + 2 * (fuzzy.manifest.nodes - 1);
    let scanned = 0, empty = 0, scheduled = false;
    // Instrument only the internal trie to schedule at the first actual mask read.
    trie.word = function(index, signal) {
      const value = original.call(this, index, signal);
      if (index >= masksAt) {
        scanned++; if (value === 0) empty++;
        if (!scheduled) { scheduled = true; immediate = setImmediate(() => controller.abort(reason)); }
      }
      return value;
    };
    await assert.rejects(reader.search({ ...request, signal: controller.signal }), error => error === reason);
    assert(scheduled); assert.equal(scanned, 8192); assert.equal(empty, scanned);
    assert.equal(reads, warmReads, 'the interrupt must occur without a cold page read');
  } finally {
    if (trie && original) trie.word = original;
    clearImmediate(immediate); reader.clearCache();
  }
});
