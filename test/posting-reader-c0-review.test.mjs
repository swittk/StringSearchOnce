import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPostingGeneration, PostingReader } from '../dist/index.js';

const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function observe(promise) {
  const out = { state: 'pending' };
  out.done = promise.then(value => { out.state = 'fulfilled'; out.value = value; },
    error => { out.state = 'rejected'; out.error = error; });
  return out;
}
async function bounded(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('regression guard: ' + label)), 3000);
    })]);
  } finally { clearTimeout(timer); }
}
function row(ordinal, text) {
  return { id: 'doc-' + String(ordinal).padStart(3, '0'), names: [{ kind: 'title', text }] };
}
function pagesFor(built, kind, pages) {
  return new Map(pages.map(page => {
    const bytes = built.pages.get(kind)[page]; assert(bytes); return [page, bytes];
  }));
}
function fixture(rows) {
  const built = buildPostingGeneration(rows, { generation: 'posting-c0-review',
    kinds: ['title'], chunkIds: 16, idsPerPage: 1 });
  const reader = new PostingReader(built.manifest, {
    async readPages(generation, kind, pages) {
      assert.equal(generation, built.manifest.generation); return pagesFor(built, kind, pages);
    },
  });
  return { built, reader };
}
async function collect(reader, groups, options = {}) {
  const iterator = reader.termIdBatches(groups, options), ids = [], batches = [];
  for (let pulls = 0; pulls <= reader.manifest.documents; pulls++) {
    const next = await iterator.next();
    if (next.done) return { ids, batches, stats: next.value };
    ids.push(...next.value); batches.push([...next.value]);
  }
  assert.fail('enumeration exceeded fixture size');
}

for (const failShared of [false, true]) {
  test('optional ID batch rejects before an unrelated shared read settles: ' + (failShared ? 'late failure' : 'success'),
    { timeout: 10000 }, async () => {
      const rows = [row(0, 'alpha common'), row(1, 'beta common')];
      const { built } = fixture(rows), entered = deferred(), gate = deferred(), failed = deferred();
      const firstFailure = new Error('page one failed'), lateFailure = new Error('page zero failed later');
      const requests = []; let firstZero = true, firstOne = true;
      const reader = new PostingReader(built.manifest, {
        async readPages(generation, kind, pages) {
          assert.equal(generation, built.manifest.generation);
          if (kind === 'ids') {
            requests.push([...pages]);
            if (pages.includes(0) && firstZero) {
              firstZero = false; entered.resolve(); await gate.promise;
            }
            if (pages.includes(1) && firstOne) {
              firstOne = false; failed.resolve(); throw firstFailure;
            }
          }
          return pagesFor(built, kind, pages);
        },
      });
      await reader.open();
      const shared = observe(collect(reader, [['w|alpha']], { batchSize: 1 }));
      let batch, before;
      try {
        await bounded(entered.promise, 'shared page zero entered');
        batch = observe(collect(reader, [['w|common']], { batchSize: 2 }));
        await bounded(failed.promise, 'page one failure');
        for (let index = 0; index < 4; index++) await turn();
        before = { state: batch.state, error: batch.error, shared: shared.state };
      } finally {
        if (failShared && !firstZero) gate.reject(lateFailure); else gate.resolve();
        await bounded(Promise.all([shared.done, batch?.done]), 'drain both ID consumers');
        await turn();
      }
      assert.equal(before.state, 'rejected', 'optional ID failure must settle while the other page stays gated');
      assert.equal(before.error, firstFailure); assert.equal(before.shared, 'pending');
      assert.equal(batch.error, firstFailure, 'a later shared failure must not replace the first batch error');
      if (failShared) { assert.equal(shared.state, 'rejected'); assert.equal(shared.error, lateFailure); }
      else { assert.equal(shared.state, 'fulfilled'); assert.deepEqual(shared.value.ids, [rows[0].id]); }
      assert.deepEqual(requests.slice(0, 2), [[0], [1]]);
      const retried = await bounded(collect(reader, [['w|common']], { batchSize: 2 }), 'retry failed pages');
      assert.equal(retried.stats.complete, true); assert.deepEqual(retried.ids, rows.map(item => item.id));
      const readCount = requests.length;
      const warm = await bounded(collect(reader, [['w|common']], { batchSize: 2 }), 'warm after retry');
      assert.deepEqual(warm.ids, retried.ids); assert.equal(requests.length, readCount);
    });
}

test('threshold work stays bounded when many live groups wait at a later ordinal', async () => {
  const late = Array.from({ length: 64 }, (_, index) => 'later' + String(index).padStart(2, '0'));
  const rows = Array.from({ length: 128 }, (_, index) => row(index,
    'alpha beta' + (index === 127 ? ' ' + late.join(' ') : '')));
  const { reader } = fixture(rows), create = reader.cooperativeCursor.bind(reader);
  let peeks = 0;
  reader.cooperativeCursor = async (...args) => {
    const stream = await create(...args), cursor = stream.cursor;
    return { size: stream.size, cursor: {
      peek() { peeks++; return cursor.peek(); },
      seek(target) { return cursor.seek(target); },
    } };
  };
  const groups = [['w|alpha'], ['w|beta'], ...late.map(term => ['w|' + term])];
  const found = await collect(reader, groups, { minimumGroups: 2, batchSize: 17, maxCursorSteps: 1024 });
  assert.equal(found.stats.complete, true); assert.deepEqual(found.ids, rows.map(item => item.id));
  assert(peeks <= 8 * (groups.length + found.stats.cursorSteps),
    'live-group inspections must be bounded by group setup and reported cursor work');
  assert.deepEqual(found.batches.map(batch => batch.length), [17, 17, 17, 17, 17, 17, 17, 9]);
});

test('threshold overlap and ID ordering survive staggered groups and partial final batches', async () => {
  const terms = Array.from({ length: 12 }, (_, index) => 'word' + String(index).padStart(2, '0'));
  const memberships = Array.from({ length: 32 }, (_, ordinal) => terms.filter((_, index) =>
    (ordinal + index) % (index % 4 + 2) === 0 || ordinal === 31));
  const rows = memberships.map((names, ordinal) => row(ordinal, names.join(' ')));
  const groups = terms.map(term => ['w|' + term]);
  for (const minimumGroups of [1, 2, 6, 12]) for (const batchSize of [1, 7, 64]) {
    const { reader } = fixture(rows), found = await collect(reader, groups,
      { minimumGroups, batchSize, maxCursorSteps: 10000 });
    const expected = rows.filter((_, ordinal) => memberships[ordinal].length >= minimumGroups).map(item => item.id);
    assert.equal(found.stats.complete, true); assert.deepEqual(found.ids, expected);
    assert(found.batches.every(batch => batch.length > 0 && batch.length <= batchSize));
  }
});
