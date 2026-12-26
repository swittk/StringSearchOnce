// Incremental substring index: node bench/incremental.mjs [rows] [file|sqlite]
// The sqlite adapter needs Node 22.13 or later.
// CACHE_MB sets the decoded cache; BACKGROUND=0 leaves merges to updates.
// The build, the measured index and a control run in separate processes. The
// control generates, fetches and ranks the same kind of rows without an index,
// so the difference between their peak resident sizes belongs to the index.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { PostingIndex, createPostingKindRanks, findBestPostingRank, foldPostingText } from '../dist/index.js';

const kinds = ['title', 'alias', 'tag'];
const rowCount = Number(process.argv[2] ?? 100000), adapter = process.argv[3] ?? 'file';
const cacheBytes = Number(process.env.CACHE_MB ?? 12) * 1048576;
const idOf = (number) => 'item-' + String(number).padStart(8, '0');
const syllables = ['ba', 'ko', 'ri', 'ten', 'mu', 'sal', 'dor', 'fi', 'gan', 'lo', 'pre', 'vis', 'chu', 'ne', 'tra', 'wel', 'qui', 'zan', 'hy', 'jo'];
const thai = ['โต๊ะ', 'โคมไฟ', 'เก้าอี้', 'ชั้นวาง', 'แจกัน', 'ตะกร้า', 'ตู้ไม้', 'นาฬิกา', 'ม้านั่ง', 'กระจก', 'พรม', 'ผ้าม่าน'];
function mix(value) {
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  value = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  return (value ^ (value >>> 16)) >>> 0;
}
// A skewed 12,000-word vocabulary: common words repeat, most words are rare.
function word(seed) {
  let number = Math.floor(12000 * (mix(seed) / 2 ** 32) ** 3), text = '';
  do { text += syllables[number % 20]; number = Math.floor(number / 20); } while (number);
  return text + syllables[mix(text.length + seed % 7) % 3];
}
function namesOf(number, version) {
  const seed = mix(number * 31 + version * 7919) >>> 4;
  const title = Array.from({ length: 3 + seed % 4 }, (_, at) => word(seed + at * 104729)).join(' ');
  return [
    { kind: 'title', text: title + ' ' + (seed % 900) + 'mg' },
    { kind: 'alias', text: thai[seed % 12] + thai[(seed >>> 5) % 12] + ' ' + word(seed + 17) },
    { kind: 'tag', text: 'group ' + (seed % 40) },
  ];
}
const queries = ['bako', 'riten', 'kora 1', 'mg', '500mg', 'โคมไฟ', 'ไฟ', 'group 7', 'salba', 'tenmu fi', 'zzabsent', 'ko', 'b', 'visgan', 'dorko ba'];

/** Plain files without fsync; the current reference is replaced by rename. */
class FileStore {
  constructor(directory) { this.directory = directory; }
  path = (generation, stream) => join(this.directory, generation + '.' + stream);
  async read(generation, stream, offset, length, bytes = Buffer.allocUnsafeSlow(length)) {
    const file = await open(this.path(generation, stream));
    try {
      await file.read(bytes, 0, length, offset);
      return bytes;
    } finally { await file.close(); }
  }
  async write(generation, stream, offset, bytes) {
    const file = await open(this.path(generation, stream), offset ? 'r+' : 'wx');
    try { await file.write(bytes, 0, bytes.byteLength, offset); } finally { await file.close(); }
  }
  async compareExchange(expected, next) {
    const current = await this.current();
    if (current?.generation !== expected?.generation) return false;
    await writeFile(join(this.directory, 'current.next'), JSON.stringify(next));
    await rename(join(this.directory, 'current.next'), join(this.directory, 'current'));
    return true;
  }
  current = () => readFile(join(this.directory, 'current'), 'utf8').then(JSON.parse, () => null);
  remove = (streams) => Promise.all(streams.map(({ generation, stream }) => rm(this.path(generation, stream))));
}
/** Binary chunks in a table, as a document or SQL database would hold them; every commit is synced. */
class SqliteStore {
  static async open(directory) {
    const { DatabaseSync } = await import('node:sqlite');
    const store = new SqliteStore(), db = store.db = new DatabaseSync(join(directory, 'index.db'));
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS chunks (generation TEXT, stream TEXT, offset INTEGER, bytes BLOB, PRIMARY KEY (generation, stream, offset));
      CREATE TABLE IF NOT EXISTS head (id INTEGER PRIMARY KEY, generation TEXT, reference TEXT)`);
    store.select = db.prepare(`SELECT max(offset, ?3) AS at, substr(bytes, max(?3 - offset, 0) + 1, ?4 - max(offset, ?3)) AS part FROM chunks
      WHERE generation = ?1 AND stream = ?2 AND offset > ?3 - 32768 AND offset < ?4 ORDER BY offset`);
    store.insert = db.prepare('INSERT INTO chunks VALUES (?, ?, ?, ?)');
    return store;
  }
  async read(generation, stream, offset, length, bytes = new Uint8Array(length)) {
    for (const { at, part } of this.select.iterate(generation, stream, offset, offset + length)) bytes.set(part, at - offset);
    return bytes;
  }
  async write(generation, stream, offset, bytes) {
    this.db.exec('BEGIN');
    for (let at = 0; at < bytes.byteLength; at += 32768)
      this.insert.run(generation, stream, offset + at, bytes.subarray(at, at + 32768));
    this.db.exec('COMMIT');
  }
  async compareExchange(expected, next) {
    const values = [next.generation, JSON.stringify(next)];
    return (expected
      ? this.db.prepare('UPDATE head SET generation = ?, reference = ? WHERE id = 1 AND generation = ?').run(...values, expected.generation)
      : this.db.prepare('INSERT OR IGNORE INTO head VALUES (1, ?, ?)').run(...values)).changes === 1;
  }
  current = async () => JSON.parse(this.db.prepare('SELECT reference FROM head').get().reference);
  remove = async (streams) => {
    for (const { generation, stream } of streams)
      this.db.prepare('DELETE FROM chunks WHERE generation = ? AND stream = ?').run(generation, stream);
  };
}
const openStore = (directory) => adapter === 'sqlite' ? SqliteStore.open(directory) : new FileStore(directory);

/** The control: each search fetches and ranks ten rows, and updates are dropped. */
class NoIndex {
  segmentEntries = [];
  storedBytes = 0;
  compactionDue = false;
  at = 0;
  cacheUsage = () => ({ rows: 0 });
  async search({ fetchSources, getNames, text }) {
    const rows = await fetchSources(Array.from({ length: 10 }, () => idOf(mix(this.at++) % rowCount)));
    for (const row of rows) findBestPostingRank(getNames(row), rankingOf(text));
    return { results: rows.map((object) => ({ object, stage: 'exact', kind: 'title' })), sourceCandidates: 10 };
  }
  async update() {
    return { status: 'published', index: this, written: [], retired: [], stats: { readCalls: 0, readBytes: 0, writeCalls: 0, writeBytes: 0, mergedDocuments: 0 } };
  }
  async compact() {}
}
const rankingOf = (text) => ({
  phrase: foldPostingText(text), words: foldPostingText(text).split(' '),
  prefixOnly: text === 'b', kindRanks: createPostingKindRanks(kinds),
});

const [mode, workDirectory] = process.argv.slice(4);
if (mode === 'build') {
  const started = performance.now();
  let raw = 0;
  async function* documents() {
    for (let number = 0; number < rowCount; number++) {
      const names = namesOf(number, 0);
      for (const { text } of names) raw += Buffer.byteLength(text);
      yield { id: idOf(number), names };
    }
  }
  const { index, stats } = await PostingIndex.create({
    generation: 'base', kinds,
    initial: { documents: documents(), scratchDirectory: join(workDirectory, 'scratch'), runBytes: 16 * 1048576, mergeFanIn: 16 },
  }, await openStore(workDirectory));
  console.log(JSON.stringify({
    seconds: round((performance.now() - started) / 1000), rawNameBytes: raw, rawBytes: raw + rowCount * 13,
    indexBytes: index.storedBytes, writeCalls: stats.writeCalls,
  }));
} else if (mode) {
  await run(workDirectory, mode === 'control');
} else {
  const directory = await mkdtemp(join(process.env.BENCH_DIRECTORY ?? tmpdir(), 'posting-incremental-'));
  const child = (childMode, base = '') => {
    const { status, stdout, stderr } = spawnSync(process.execPath,
      [...process.execArgv, fileURLToPath(import.meta.url), String(rowCount), adapter, childMode, directory, base],
      { encoding: 'utf8', maxBuffer: 1 << 26 });
    if (status) throw new Error(stderr);
    return JSON.parse(stdout);
  };
  try {
    await mkdir(join(directory, 'scratch'));
    const base = child('build');
    const control = child('control', JSON.stringify(base)), index = child('index', JSON.stringify(base));
    const difference = Object.fromEntries(Object.entries(index.peakMB)
      .map(([phase, value]) => [phase, round(value - control.peakMB[phase])]));
    index.residentMB = [index, control].some(({ peakMB }) => Object.values(peakMB).includes(null)) ? 'unavailable'
      : { index: index.peakMB, control: control.peakMB, difference };
    delete index.peakMB;
    console.log(JSON.stringify(index, null, 1).replace(/\n\s{2,}/g, ' '));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

function round(value) { return Math.round(value * 100) / 100; }
function spread(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (part) => round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]);
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: round(sorted.at(-1)) };
}
/**
 * The peak resident size since the previous call, or null where the system cannot
 * report and reset it, as only Linux does. Polling would miss short spikes.
 */
function takePeak() {
  try {
    const peak = /VmHWM:\s+(\d+)/.exec(readFileSync('/proc/self/status', 'latin1'));
    writeFileSync('/proc/self/clear_refs', '5');
    return peak && round(Number(peak[1]) / 1024);
  } catch { return null; }
}

async function run(directory, control) {
  const base = JSON.parse(process.argv[6]);
  const store = await openStore(directory);
  const reference = await store.current();
  const versions = new Int16Array(rowCount + 20000).fill(-1).fill(0, 0, rowCount);
  let rows = rowCount, rawBytes = base.rawBytes;
  const size = (number, version) => namesOf(number, version).reduce((sum, { text }) => sum + Buffer.byteLength(text), 13);
  const fetchSources = async (ids) => {
    const found = [];
    for (const id of ids) {
      const number = Number(id.slice(5)), version = versions[number];
      if (version >= 0) found.push({ id, names: namesOf(number, version) });
    }
    return found;
  };
  const request = { getId: (row) => row.id, getNames: (row) => row.names, fetchSources, limit: 10 };
  for (let number = 0; number < 20000; number++) namesOf(number, 1);
  const peakMB = { ready: takePeak() };
  let index = control ? new NoIndex() : await PostingIndex.open(reference, store, { cacheBytes }), generation = 0, seed = 1;
  const next = (limit) => mix(seed++) % limit;
  const background = process.env.BACKGROUND !== '0', overlapping = [], publishing = [];
  let running, finished, held = [], superseded = 0;
  const waits = [];
  const samples = { insert: [], update: [], delete: [], batch64: [], batch1000: [] }, traffic = {};
  let transcript = createHash('sha256'), merges = 0, segments = 0;
  const search = async (target = index) => {
    const times = [], results = [];
    let candidates = 0;
    for (const text of queries) {
      const started = performance.now();
      const result = await target.search({ ...request, text });
      times.push(performance.now() - started);
      candidates += result.sourceCandidates;
      results.push(result.results.map(({ object, stage, kind }) => [object.id, stage, kind]));
    }
    return { times, results, candidates };
  };
  const mutate = (kind) => {
    if (kind === 'insert') versions[rows++] = 0;
    let number = kind === 'insert' ? rows - 1 : next(rows);
    while (versions[number] < 0) number = next(rows);
    if (kind !== 'insert') rawBytes -= size(number, versions[number]);
    if (kind === 'update') versions[number]++;
    if (kind === 'delete') versions[number] = -1;
    else rawBytes += size(number, versions[number]);
    return { id: idOf(number), names: kind === 'delete' ? null : namesOf(number, versions[number]) };
  };
  const apply = async (label, changes) => {
    if (running && index.cacheUsage().rows > 4096) {
      const begun = performance.now();
      await running;
      await maintain();
      waits.push(performance.now() - begun);
    }
    const unique = [...new Map(changes.map((change) => [change.id, change])).values()];
    const logical = unique.reduce((sum, { id, names }) => sum + id.length + (names ?? []).reduce((all, { text }) => all + Buffer.byteLength(text), 0), 0);
    // A step can end during the searches since the last update.
    const overlaps = running && !finished, started = performance.now();
    const written = await index.update(unique, { generation: 'g' + ++generation });
    samples[label].push(performance.now() - started);
    const total = traffic[label.startsWith('batch') ? label : 'single'] ??= { readBytes: 0, readCalls: 0, writeBytes: 0, writeCalls: 0, logicalBytes: 0 };
    for (const key of ['readBytes', 'readCalls', 'writeBytes', 'writeCalls']) total[key] += written.stats[key];
    total.logicalBytes += logical;
    transcript.update(JSON.stringify(written.stats));
    if (written.stats.mergedDocuments) merges++;
    index = written.index;
    segments = Math.max(segments, index.segmentEntries.length);
    held.push(...written.retired);
    if (overlaps) overlapping.push(samples[label].at(-1));
    await maintain();
  };
  // Publication and updates take turns here; only the merge itself overlaps them.
  const maintain = async () => {
    if (finished) {
      const compaction = finished, begun = performance.now();
      running = finished = undefined;
      const published = await index.publishCompaction(compaction, { generation: 'm' + ++generation });
      publishing.push(performance.now() - begun);
      if (published.status === 'superseded') {
        superseded++;
        held.push(...published.written);
      } else index = published.index;
      held.push(...published.retired);
      const total = traffic.background ??= { readBytes: 0, readCalls: 0, writeBytes: 0, writeCalls: 0 };
      for (const key of Object.keys(total)) total[key] += compaction.stats[key] + published.stats[key];
    }
    if (!running) await store.remove(held.splice(0));
    if (background && !running && index.compactionDue) {
      running = index.compact({ generation: 'b' + ++generation });
      running.then((compaction) => { finished = compaction; });
    }
  };
  const loop = monitorEventLoopDelay({ resolution: 1 });
  const cold = await search(), warm = [];
  for (let round = 0; round < 5; round++) warm.push(...(await search()).times);
  peakMB.search = takePeak();
  const during = [];
  const phase = async (count, label, changes) => {
    for (let step = 0; step < count; step++) {
      await apply(label(step), changes(step));
      // Separate requests arrive through the event loop, even when a store is synchronous.
      await new Promise(setImmediate);
      if (step % Math.ceil(count / 40) === 0) {
        during.push(...(await search()).times);
      }
    }
  };
  const order = ['insert', 'update', 'delete', 'update'];
  loop.enable();
  await phase(1200, (step) => order[step % 4], (step) => [mutate(order[step % 4])]);
  peakMB.singles = takePeak();
  await phase(80, () => 'batch64', () => Array.from({ length: 64 }, (_, at) => mutate(order[at % 4])));
  peakMB.batch64 = takePeak();
  await phase(12, () => 'batch1000', () => Array.from({ length: 1000 }, (_, at) => mutate(order[at % 4])));
  loop.disable();
  while (running) {
    await running;
    await maintain();
  }
  peakMB.batch1000 = takePeak();
  const stored = () => index.storedBytes;
  const report = {
    rows: rowCount, adapter, cacheBytes, node: process.version, base: { ...base, ratio: round(base.indexBytes / base.rawBytes) },
    updateMs: Object.fromEntries(Object.entries(samples).map(([key, values]) => [key, spread(values)])),
    ...(overlapping.length && { overlappingUpdateMs: spread(overlapping), publishCompactionMs: spread(publishing) }),
    eventLoopDelayMs: { p99: round(loop.percentile(99) / 1e6), max: round(loop.max / 1e6) },
    backlogWaits: { count: waits.length, longestMs: round(Math.max(0, ...waits)) },
    traffic, superseded, merges, mostSegments: segments,
    searchMs: { baseCold: spread(cold.times), baseWarm: spread(warm), interleaved: spread(during) },
    storage: { bytes: stored(), rawBytes, ratio: round(stored() / rawBytes), slices: index.baseEntry?.slices.length, segments: index.segmentEntries.map(({ weight, bytes }) => [weight, bytes]) },
  };
  const before = await search();
  const steps = { count: 0, seconds: 0, longestSeconds: 0, readBytes: 0, writeBytes: 0, largestWriteBytes: 0 };
  for (;;) {
    const started = performance.now();
    const compaction = await index.compact({ generation: 'c-' + steps.count });
    if (!compaction) break;
    const published = await index.publishCompaction(compaction, { generation: 'r-' + steps.count++ });
    const seconds = (performance.now() - started) / 1000;
    index = published.index;
    await store.remove(published.retired);
    steps.seconds += seconds;
    steps.longestSeconds = Math.max(steps.longestSeconds, seconds);
    const writeBytes = compaction.stats.writeBytes + published.stats.writeBytes;
    steps.readBytes += compaction.stats.readBytes + published.stats.readBytes;
    steps.writeBytes += writeBytes;
    steps.largestWriteBytes = Math.max(steps.largestWriteBytes, writeBytes);
  }
  peakMB.compaction = takePeak();
  if (steps.count) {
    const after = await search(), times = [];
    if (JSON.stringify(after.results) !== JSON.stringify(before.results)) throw new Error('compaction changed results');
    for (let round = 0; round < 5; round++) times.push(...(await search()).times);
    report.compaction = {
      ...steps, bytes: stored(), ratio: round(stored() / rawBytes),
      searchMs: spread(times), candidates: after.candidates, candidatesBefore: before.candidates,
    };
  }
  report.peakMB = peakMB;
  if (control) {
    console.log(JSON.stringify(report));
    return;
  }
  // Exhaustive ranking of the current rows is the reference answer.
  const best = queries.map(() => []);
  const ranking = queries.map(rankingOf);
  for (let number = 0; number < rows; number++) {
    if (versions[number] < 0) continue;
    const names = namesOf(number, versions[number]), text = names.map((name) => foldPostingText(name.text)).join('\n');
    for (let query = 0; query < queries.length; query++) {
      if (!ranking[query].words.every((part) => text.includes(part))) continue;
      const rank = findBestPostingRank(names, ranking[query]), top = best[query];
      if (rank === Infinity || (top.length === 10 && rank >= top[9][0])) continue;
      let at = top.length;
      while (at && top[at - 1][0] > rank) at--;
      top.splice(at, 0, [rank, idOf(number)]);
      top.length = Math.min(10, top.length);
    }
  }
  for (let query = 0; query < queries.length; query++)
    if (JSON.stringify(best[query].map(([, id]) => id)) !== JSON.stringify(before.results[query].map(([id]) => id)))
      throw new Error('search differs from exhaustive ranking: ' + queries[query]);
  report.exhaustivelyChecked = queries.length;
  report.transcript = transcript.digest('hex').slice(0, 16);
  console.log(JSON.stringify(report));
}
