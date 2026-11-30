import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spillPostingRuns, buildSpillIndex, mergeRuns } from './spill.mjs';
import { buildPagedSpillIndex } from './paged-spill.mjs';

const selection = process.argv[2] ?? 'all';
assert(['all', 'invalid-budgets', 'accepted-budgets'].includes(selection), 'Unknown case selector');
const directory = mkdtempSync(join(tmpdir(), 'spill-budget-review-'));
const rows = Array.from({ length: 3 }, (_, i) => ({
  id: 'document-' + i, title: ['term' + i + 'x'.repeat(200)], body: [],
}));
const builders = [
  ['runs', spillPostingRuns], ['compact', buildSpillIndex], ['paged', buildPagedSpillIndex],
];
const invalidBudgets = [
  ['NaN', NaN], ['zero', 0], ['negative', -1], ['negative-infinity', -Infinity],
  ['fractional', 0.5], ['unsafe-integer', Number.MAX_SAFE_INTEGER + 1],
];
const preserved = ['keep.txt', 'documents.bin', 'identities.bin', 'postings.bin', 'metadata.bin', 'manifest.json'];
const outcomes = [];
let ordinal = 0;
function check(name, action) {
  try { action(); outcomes.push({ name, status: 'passed' }); }
  catch (error) { outcomes.push({ name, status: 'failed', code: error.code, message: error.message }); }
}
try {
  if (selection !== 'accepted-budgets') for (const [builderName, build] of builders) for (const [budgetName, pendingByteBudget] of invalidBudgets)
    for (const existing of [false, true]) {
      const label = builderName + '/' + budgetName + '/' + (existing ? 'preserved-output' : 'fresh-output');
      const output = join(directory, String(ordinal++));
      check(label, () => {
        if (existing) {
          mkdirSync(output);
          for (const name of preserved) writeFileSync(join(output, name), 'preserved:' + name);
        }
        let consumed = 0, progress = 0, result;
        function* input() { for (const row of rows) { consumed++; yield row; } }
        try {
          assert.throws(() => {
            result = build(input(), { directory: output, preAnalyzed: true, pendingByteBudget,
              pendingRowBudget: 1000, pendingPositionBudget: 1000,
              onProgress() { progress++; } });
          }, { name: 'RangeError', message: /pendingByteBudget/ }, label);
        } finally { result?.cleanup?.(); }
        assert.equal(consumed, 0, label + ': iterator must remain untouched');
        assert.equal(progress, 0, label + ': progress callback must not run');
        if (existing) {
          assert.deepEqual(readdirSync(output).sort(), [...preserved].sort(), label + ': no new output');
          for (const name of preserved)
            assert.equal(readFileSync(join(output, name), 'utf8'), 'preserved:' + name, label + ': ' + name);
        } else assert.equal(existsSync(output), false, label + ': output directory must not be created');
      });
    }

  // Long terms reach the byte threshold while both count budgets remain loose.
  // Infinity and the omitted budget keep their supported unlimited meaning.
  if (selection !== 'invalid-budgets')
    for (const [label, pendingByteBudget] of [['finite', 256], ['unlimited', Infinity], ['default', undefined]]) check(label, () => {
      const output = join(directory, label);
      const generated = spillPostingRuns(rows, { directory: output, preAnalyzed: true, compressRuns: false,
        chunkRows: 4, fanIn: 32, pendingRowBudget: 1000, pendingPositionBudget: 1000,
        ...(label === 'default' ? {} : { pendingByteBudget }) });
      try {
        assert.equal(generated.documents, rows.length);
        assert.equal(generated.stats.pendingByteBudget, label === 'finite' ? 256 : Infinity);
        assert.equal(generated.stats.pendingRowBudget, 1000);
        assert.equal(generated.stats.pendingPositionBudget, 1000);
        assert.equal(generated.stats.initialRuns, label === 'finite' ? rows.length : 1);
        assert.equal(generated.stats.maxPendingRows, label === 'finite' ? 1 : rows.length);
        const actual = [];
        mergeRuns(generated.runs, true, 4, (term, entries) => {
          for (const entry of entries) actual.push({ term, doc: entry.doc, fields: entry.fields });
        }, generated.stats);
        assert.deepEqual(actual, rows.map((row, doc) => ({ term: row.title[0], doc, fields: [[0], []] })));
      } finally { generated.cleanup(); }
      assert.deepEqual(readdirSync(output), []);
    });
  const failed = outcomes.filter(outcome => outcome.status === 'failed').length;
  console.log(JSON.stringify({ status: failed ? 'failed' : 'passed', selection,
    checks: outcomes.length, passed: outcomes.length - failed, failed, cases: outcomes }));
  if (failed) process.exitCode = 1;
} finally { rmSync(directory, { recursive: true, force: true }); }
