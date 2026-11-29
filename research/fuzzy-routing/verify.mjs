import assert from 'node:assert/strict';
import { variants, modes } from './variants.mjs';
import { fixture, normalize, scoreRecord, selfCheck } from './oracle.mjs';
import { kinds, readerState, signature } from './fixture.mjs';

const bundle = await variants();
try {
  const { core, apis, planner } = bundle;
  const rows = [...fixture(),
    { id: 'repeated-word', names: [{ kind: 'title', text: 'banana' }] },
    { id: 'repeated-grams', names: [{ kind: 'title', text: 'bananabanana' }] },
    { id: 'long-repeats', names: [{ kind: 'title', text: 'aaaaaaabaaaaaaa' }] },
    { id: 'cross-name', names: [{ kind: 'title', text: 'coffee' }, { kind: 'alias', text: 'grinder' }] },
    { id: 'phrase', names: [{ kind: 'title', text: 'coffee grinder' }] },
    { id: 'prefix', names: [{ kind: 'title', text: 'bananas blue' }] },
    { id: 'ordinary', names: [{ kind: 'title', text: 'long phrase coffee' }] },
    { id: 'supplementary', names: [{ kind: 'title', text: '😀ab😀cd' }] },
  ];
  const native = core.buildPostingGeneration(rows, { generation: 'routing-oracle', kinds });
  const fuzzy = apis.baseline.buildFuzzyIndex(rows, native.manifest);
  const queries = [];
  for (const text of ['cofee', 'cfofee', 'banaba', 'aaaaabaaaa', '😀ba😀cd', 'i\u0307', 'cafe\u0301', 'a']) {
    for (const scope of ['whole', 'prefix', 'infix'])
      for (const radius of [1, 2])
        for (const metric of ['osa', 'levenshtein']) queries.push({ text, scope, radius, metric });
  }
  for (const text of ['cofee grindr', 'grindr cofee', 'banana banana', 'banaba banana', 'bananas b',
    'banana b', 'aa aa', 'a b', '😀ab😀c 😀a', 'coffee coffee']) {
    for (const radius of [0, 1, 2])
      for (const lastWordPrefix of [false, true]) queries.push({ text, scope: 'multiword', radius, lastWordPrefix });
  }
  for (const text of ['İ', 'a', 'Straße', 'ΟΣ', '𐐀x', 'ค่า', 'coffee', 'banana banana']) {
    for (const scope of ['whole', 'multiword']) queries.push({ text, scope, caseSensitive: true, radius: 1 });
  }
  let searches = 0, gramPlans = 0, necessaryChecks = 0, avoided = 0, loaded = 0;
  const oracleSelfCheck = selfCheck();
  const nativeState = readerState(apis.baseline, native, fuzzy, rows);
  const nativeReader = new core.PostingReader(native.manifest, nativeState.nativeStore);
  function nativeGrams(row) {
    const values = new Set();
    for (const name of row.names) {
      const points = Array.from(normalize(name.text));
      for (const width of [2, 3]) for (let i = 0; i + width <= points.length; i++)
        values.add('g' + width + '|' + points.slice(i, i + width).join(''));
    }
    return values;
  }
  const gramsById = new Map(rows.map(row => [row.id, nativeGrams(row)]));
  for (const options of queries) {
    let ordinary = [];
    try {
      ordinary = (await nativeReader.search({ ...nativeState.access, text: options.text,
        caseSensitive: options.caseSensitive, limit: rows.length + 1 })).results;
    } catch (error) {
      if (error.message !== 'POSTING_QUERY_TOO_SHORT') throw error;
    }
    const ordinaryIds = new Set(ordinary.map(hit => hit.object.id));
    const scored = [];
    const prepared = planner.prepareFuzzy(options.text, options);
    const plan = planner.researchGramPlan(prepared, 'always-gram-first', false);
    if (plan) {
      gramPlans++;
      assert(plan.minimum > 0);
      assert.equal(planner.researchGramPlan(prepared, 'cold-gram-first', true), undefined);
    }
    if (options.caseSensitive) assert.equal(plan, undefined, 'preserved-case queries must retain the original route');
    for (const row of rows) {
      const score = scoreRecord(row, options.text, { ...options, kinds });
      if (score && plan) {
        const present = plan.groups.filter(group => group.some(key => gramsById.get(row.id).has(key))).length;
        assert(present >= plan.minimum, JSON.stringify({ options, id: row.id, present, minimum: plan.minimum }));
        necessaryChecks++;
      }
      if (score && !ordinaryIds.has(row.id)) scored.push({ row, score });
    }
    scored.sort((a, b) => a.score[0] - b.score[0] || a.score[1] - b.score[1] ||
      a.score[2] - b.score[2] || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0));
    const expected = [
      ...ordinary.map(hit => [hit.object.id, hit.stage, hit.kind, null, null]),
      ...scored.map(hit => [hit.row.id, 'fuzzy', kinds[hit.score[2]], hit.score[0], options.scope ?? 'whole']),
    ];
    for (const mode of modes) {
      const state = readerState(apis[mode], native, fuzzy, rows);
      for (const temperature of ['fresh', 'warm', 'opened']) {
        if (temperature === 'opened') await state.reader.open();
        const result = await state.reader.search({ ...state.access, ...options, activation: 'always', limit: rows.length + 1 });
        assert(result.complete, JSON.stringify({ mode, options, reasons: result.reasons }));
        assert.deepEqual(signature(result), expected, JSON.stringify({ mode, temperature, options }));
        searches++;
        if (temperature === 'fresh') {
          if (state.io.fuzzyBytes === 0) avoided++; else loaded++;
          if (mode !== 'baseline' && plan) assert.equal(state.io.fuzzyBytes, 0);
        }
      }
    }
  }
  const repeat = planner.researchGramPlan(planner.prepareFuzzy('abcdefgh abcdefgh', { scope: 'multiword', radius: 1 }),
    'always-gram-first', false);
  assert(repeat);
  assert(repeat.groups.length > new Set(repeat.groups.flat()).size, 'repeat groups retain word identity');
  // A total-radius filter over the old snapshot can lose still-nominated edits.
  const old = [{ id: 'edited', names: [{ kind: 'title', text: 'abcdefgh' },
    { kind: 'alias', text: 'ijklmnop' }] }];
  const current = [{ ...old[0], names: [...old[0].names, { kind: 'tag', text: 'ijklznop' }] }];
  const editedNative = core.buildPostingGeneration(old, { generation: 'routing-edit', kinds });
  const editedFuzzy = apis.baseline.buildFuzzyIndex(old, editedNative.manifest);
  const changedOptions = { text: 'abcdzfgh ijklznop', scope: 'multiword', radius: 1, lastWordPrefix: false };
  const changedQuery = planner.prepareFuzzy(changedOptions.text, changedOptions);
  const aggressive = planner.snapshotAggregatePlan(changedQuery);
  assert(aggressive);
  assert.equal(scoreRecord(old[0], changedOptions.text, { ...changedOptions, kinds }), undefined);
  assert.equal(scoreRecord(current[0], changedOptions.text, { ...changedOptions, kinds })[0], 1);
  const changedState = readerState(apis.baseline, editedNative, editedFuzzy, current);
  const nativeProbe = new core.PostingReader(editedNative.manifest, changedState.nativeStore);
  const nominated = [];
  for await (const batch of nativeProbe.termIdBatches(aggressive.groups, { minimumGroups: aggressive.minimum }))
    nominated.push(...batch);
  assert.deepEqual(nominated, [], 'aggressive control demonstrably misses the old anchors');
  const changedResults = {};
  for (const mode of modes) {
    const state = readerState(apis[mode], editedNative, editedFuzzy, current);
    const result = await state.reader.search({ ...state.access, ...changedOptions, activation: 'always' });
    assert(result.complete); assert.deepEqual(result.results.map(hit => hit.object.id), ['edited']);
    changedResults[mode] = { hits: signature(result), sidecarBytes: state.io.fuzzyBytes };
  }
  assert.equal(changedResults['cold-gram-first'].sidecarBytes, 0);
  assert.equal(changedResults['always-gram-first'].sidecarBytes, 0);
  const changedSourceRegression = { snapshotTotalControlCandidates: nominated.length,
    conservativeModes: changedResults, aggregateGroups: aggressive.groups.length,
    aggregateMinimum: aggressive.minimum };
  // A superset may discover an edited source which the old trie never nominates.
  const expandedOld = [{ id: 'expanded', names: [{ kind: 'title', text: 'abcxxxfgh' }] }];
  const expandedCurrent = [{ ...expandedOld[0], names: [...expandedOld[0].names,
    { kind: 'alias', text: 'abcdefgh' }] }];
  const expandedNative = core.buildPostingGeneration(expandedOld, { generation: 'routing-expanded-edit', kinds });
  const expandedFuzzy = apis.baseline.buildFuzzyIndex(expandedOld, expandedNative.manifest);
  const expandedOptions = { text: 'abcdefgh', scope: 'whole', radius: 1, activation: 'always' };
  const expandedSourceRegression = {};
  for (const mode of modes) {
    const state = readerState(apis[mode], expandedNative, expandedFuzzy, expandedCurrent);
    const observed = {};
    for (const temperature of ['fresh', 'warm', 'opened']) {
      if (temperature === 'opened') await state.reader.open();
      const result = await state.reader.search({ ...state.access, ...expandedOptions });
      assert(result.complete);
      observed[temperature] = result.results.map(hit => hit.object.id);
    }
    expandedSourceRegression[mode] = observed;
  }
  assert.deepEqual(expandedSourceRegression.baseline, { fresh: [], warm: [], opened: [] });
  assert.deepEqual(expandedSourceRegression['always-gram-first'],
    { fresh: ['expanded'], warm: ['expanded'], opened: ['expanded'] });
  assert.deepEqual(expandedSourceRegression['cold-gram-first'],
    { fresh: ['expanded'], warm: ['expanded'], opened: [] });
  console.log(JSON.stringify({ passed: true, source: bundle.provenance,
    runtime: { node: process.version, unicode: process.versions.unicode },
    oracleSelfCheck, changedSourceRegression, expandedSourceRegression, rows: rows.length, queries: queries.length, searches,
    gramPlans, necessaryChecks, freshSidecarAvoided: avoided, freshSidecarLoaded: loaded }, null, 2));
} finally { await bundle.dispose(); }
