import { foldPostingText, postingGrams, postingNameKey, type PostingName } from './postingFormat';
import { fuzzyText, type FuzzyManifest, type FuzzyTrie } from './fuzzyFormat';

export type FuzzyScope = 'whole' | 'prefix' | 'infix' | 'multiword';
export type FuzzyMetric = 'osa' | 'levenshtein';
export type FuzzyReason = 'states' | 'editCells' | 'termKeys' | 'sourceCandidates' | 'cursorSteps' | 'ordinaryTerms';
export type FuzzyPolicy = {
  scope?: FuzzyScope; radius?: 0 | 1 | 2 | 'adaptive'; metric?: FuzzyMetric;
  lastWordPrefix?: boolean; caseSensitive?: boolean;
};
export type PreparedFuzzy = {
  text: string; points: readonly string[]; words: readonly string[];
  scope: FuzzyScope; radius: number; transpose: boolean; lastWordPrefix: boolean; caseSensitive: boolean;
};
export function prepareFuzzy(text: string, policy: FuzzyPolicy): PreparedFuzzy {
  if (text.length > 512) throw new Error('POSTING_QUERY_TOO_LONG');
  const normalized = fuzzyText(text, Boolean(policy.caseSensitive)), points = Array.from(normalized);
  const words = normalized ? normalized.split(/\s+/u) : [];
  if (words.length > 32) throw new Error('POSTING_QUERY_TOO_LONG');
  const radius = policy.radius === 'adaptive' ? points.length < 3 ? 0 : points.length < 7 ? 1 : 2 : policy.radius ?? 1;
  return { text: normalized, points, words, radius, scope: policy.scope ?? 'whole',
    transpose: policy.metric !== 'levenshtein', lastWordPrefix: policy.lastWordPrefix !== false,
    caseSensitive: Boolean(policy.caseSensitive) };
}
export class FuzzyLimit extends Error {
  constructor(readonly reason: FuzzyReason) { super('FUZZY_WORK_LIMIT'); }
}
export class FuzzyWork {
  states = 0; editCells = 0; termKeys = 0; lastYieldCells = 0; calls = 0;
  private scoringRows?: [Uint32Array, Uint32Array, Uint32Array];
  private scoringPoints?: string[];
  // Source scoring is serial within one query; concurrent queries own separate work.
  distanceRows(size: number): [Uint32Array, Uint32Array, Uint32Array] {
    if (!this.scoringRows || this.scoringRows[0].length < size)
      this.scoringRows = [new Uint32Array(size), new Uint32Array(size), new Uint32Array(size)];
    return this.scoringRows;
  }
  distancePoints(): string[] {
    const points = this.scoringPoints ??= []; points.length = 0; return points;
  }
  constructor(readonly maxStates: number, readonly maxEditCells: number, readonly maxTermKeys: number,
    readonly signal?: AbortSignal) {}
  check(): void { this.signal?.throwIfAborted(); }
  cells(count: number): void {
    if (this.editCells + count > this.maxEditCells) throw new FuzzyLimit('editCells');
    this.editCells += count;
  }
  async yield(): Promise<void> {
    this.check(); await new Promise<void>((resolve) => setImmediate(resolve)); this.check();
    this.lastYieldCells = this.editCells; this.calls = 0;
  }
}
function nextRow(q: PreparedFuzzy, point: string, depth: number, previous: Uint32Array,
  older: Uint32Array | undefined, previousPoint: string | undefined, work: FuzzyWork,
  row: Uint32Array = new Uint32Array(q.points.length + 1),
  scope: FuzzyScope = q.scope): { row: Uint32Array; minimum: number } {
  work.cells(q.points.length + 1);
  row[0] = scope === 'infix' ? 0 : depth;
  let minimum = row[0]!;
  for (let j = 1; j <= q.points.length; j++) {
    let value = Math.min(previous[j]! + 1, row[j - 1]! + 1,
      previous[j - 1]! + Number(point !== q.points[j - 1]));
    if (q.transpose && older && j > 1 && point === q.points[j - 2] && previousPoint === q.points[j - 1])
      value = Math.min(value, older[j - 2]! + 1);
    row[j] = value; minimum = Math.min(minimum, value);
  }
  return { row, minimum };
}
async function distance(q: PreparedFuzzy, text: string, scope: 'whole' | 'prefix' | 'infix',
  work: FuzzyWork): Promise<number> {
  if (++work.calls >= 64 || work.editCells - work.lastYieldCells >= 8192) await work.yield();
  const length = q.points.length;
  if (scope !== 'whole' && length === 0) return 0;
  let target: string | readonly string[] = text;
  if (scope === 'whole') {
    const bounded = work.distancePoints();
    for (let offset = 0; offset < text.length;) {
      if (bounded.length === length + q.radius) return q.radius + 1;
      const point = String.fromCodePoint(text.codePointAt(offset)!);
      bounded.push(point); offset += point.length;
    }
    if (length - bounded.length > q.radius) return q.radius + 1;
    target = bounded;
  }
  let [previous, buffer, spare] = work.distanceRows(length + 1);
  for (let i = 0; i <= length; i++) previous[i] = i;
  let older: Uint32Array | undefined, priorPoint: string | undefined;
  let best = length, depth = 0;
  for (let offset = 0; offset < target.length;) {
    let point: string;
    if (typeof target === 'string') {
      point = String.fromCodePoint(target.codePointAt(offset)!); offset += point.length;
    } else point = target[offset++]!;
    const result = nextRow(q, point, ++depth, previous, older, priorPoint, work, buffer, scope);
    buffer = older ?? spare; older = previous; previous = result.row; priorPoint = point;
    best = Math.min(best, previous[length]!);
    if (scope === 'whole' && result.minimum > q.radius) return q.radius + 1;
    if (scope !== 'whole' && best === 0) return 0;
    if (work.editCells - work.lastYieldCells >= 8192) await work.yield();
    if (scope === 'prefix' && depth === length + q.radius) break;
  }
  return Math.min(q.radius + 1, scope === 'whole' ? previous[length]! : best);
}
const tokenWhitespace = /\s/u;
/** Scan one normalized name without retaining its full token list. */
async function tokenDistance(q: PreparedFuzzy, text: string, scope: 'whole' | 'prefix',
  work: FuzzyWork, fullNameCost?: number): Promise<number> {
  work.check();
  let offset = 0, scanned = 0, best = q.radius + 1;
  while (offset < text.length) {
    const start = offset;
    while (offset < text.length && !tokenWhitespace.test(text[offset]!)) {
      offset++;
      if (++scanned === 8192) { await work.yield(); scanned = 0; }
    }
    // One token spanning the name has the exact cost already computed for that name.
    const value = start === 0 && offset === text.length && fullNameCost !== undefined
      ? fullNameCost : await distance(q, text.slice(start, offset), scope, work);
    best = Math.min(best, value);
    if (best === 0) return 0;
    while (offset < text.length && tokenWhitespace.test(text[offset]!)) {
      offset++;
      if (++scanned === 8192) { await work.yield(); scanned = 0; }
    }
  }
  return best;
}
/** [distance, match scope, configured name priority]. */
export type FuzzyScore = readonly [number, number, number];
export async function scoreFuzzy(names: readonly PostingName[], q: PreparedFuzzy,
  kinds: ReadonlyMap<string, number>, work: FuzzyWork): Promise<FuzzyScore | undefined> {
  const prepared: { text: string; kind: number }[] = [];
  let preparedNames = 0;
  for (const name of names) {
    if (++preparedNames % 64 === 0) await work.yield();
    const kind = kinds.get(name.kind);
    if (kind === undefined) continue;
    const text = fuzzyText(name.text, q.caseSensitive);
    if (text) prepared.push({ text, kind });
  }
  if (q.scope === 'multiword') {
    let total = 0, kind = Infinity;
    for (let i = 0; i < q.words.length; i++) {
      const word = q.words[i]!, part = { ...q, text: word, points: Array.from(word) };
      const scope = q.lastWordPrefix && i === q.words.length - 1 ? 'prefix' : 'whole';
      let cost = q.radius + 1, selected = Infinity;
      for (const name of prepared) {
        const value = await tokenDistance(part, name.text, scope, work);
        if (value < cost || value === cost && name.kind < selected) { cost = value; selected = name.kind; }
      }
      total += cost; kind = Math.min(kind, selected);
      if (total > q.radius) return;
    }
    return [total, 4, kind];
  }
  let best: FuzzyScore | undefined;
  const accept = (cost: number, scope: number, kind: number) => {
    if (cost <= q.radius && (!best || cost < best[0] ||
      cost === best[0] && (scope < best[1] || scope === best[1] && kind < best[2]))) best = [cost, scope, kind];
  };
  for (const name of prepared) {
    const whole = await distance(q, name.text, 'whole', work);
    if (whole === 0 && name.kind === 0) { work.check(); return [0, 0, 0]; }
    accept(whole, 0, name.kind);
    accept(await tokenDistance(q, name.text, 'whole', work, whole), 1, name.kind);
    if (q.scope === 'prefix') {
      const prefix = await distance(q, name.text, 'prefix', work);
      accept(prefix, 2, name.kind);
      accept(await tokenDistance(q, name.text, 'prefix', work, prefix), 2, name.kind);
    }
    if (q.scope === 'infix') accept(await distance(q, name.text, 'infix', work), 3, name.kind);
  }
  return best;
}
export function gramPlan(q: PreparedFuzzy): { groups: string[][]; minimum: number } | undefined {
  if (q.scope !== 'infix' || q.caseSensitive) return;
  let selected: { groups: string[][]; minimum: number } | undefined;
  for (const width of [2, 3]) {
    const grams = postingGrams(q.text, width);
    const minimum = grams.length - q.radius * (width + Number(q.transpose));
    if (minimum > 0 && (!selected || grams.length < selected.groups.length))
      selected = { groups: grams.map((gram) => [gram]), minimum };
  }
  return selected;
}
type EditRow = { values: Uint32Array; references: number };
type Frame = { at: number; edge: number; end: number; all: boolean; previous?: EditRow;
  older?: EditRow; previousPoint?: string; best: number };

/** Explicit frames retain deep-name correctness and permit cooperative cancellation. */
export async function fuzzyKeys(trie: FuzzyTrie, manifest: FuzzyManifest, q: PreparedFuzzy,
  work: FuzzyWork, tokensOnly = false): Promise<string[]> {
  const keys = new Set<string>(), path: string[] = [], length = q.points.length;
  const rootCount = manifest.kinds.length + 1, bank = q.caseSensitive ? rootCount : 0;
  const pointsAt = manifest.nodes + 1, targetsAt = pointsAt + manifest.nodes - 1;
  const masksAt = targetsAt + manifest.nodes - 1;
  const firstWord = Math.floor(bank / 32), lastWord = Math.floor((bank + rootCount - 1) / 32);
  const firstMask = -1 << (bank & 31), lastMask = -1 >>> (31 - ((bank + rootCount - 1) & 31));
  const tokenMask = 1 << (bank & 31);
  const freeRows: EditRow[] = [];
  const takeRow = (): EditRow => {
    const row = freeRows.pop() ?? { values: new Uint32Array(length + 1), references: 0 };
    row.references = 1; return row;
  };
  const holdRow = (row: EditRow): EditRow => { row.references++; return row; };
  const releaseRow = (row: EditRow | undefined) => {
    if (row && --row.references === 0 && freeRows.length < 3) freeRows.push(row);
  };
  const releaseFrame = (frame: Frame) => {
    releaseRow(frame.previous); releaseRow(frame.older);
    frame.previous = undefined; frame.older = undefined;
  };
  // Pending siblings keep their parent/grandparent rows. Exhausted frames need
  // only their path bookkeeping, so a linear tail can rotate three edit rows.
  const stack: Frame[] = [{ at: 0, edge: -1, end: 0, all: false,
    previous: { values: Uint32Array.from({ length: length + 1 }, (_, i) => i), references: 1 }, best: length }];
  let maskWords = 0;
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    if (frame.edge === -1) {
      if (work.states >= work.maxStates) throw new FuzzyLimit('states');
      work.states++; work.check();
      // An accepted prefix/window remains a candidate throughout its subtree.
      // Current-source scoring still computes the final distance.
      if (!frame.all && (
        (q.scope === 'prefix' && frame.previous!.values[length]! <= q.radius) ||
        (q.scope === 'infix' && frame.best <= q.radius)
      )) frame.all = true;
      if (frame.all) releaseFrame(frame);
      if (frame.all || (q.scope === 'infix' ? frame.best : frame.previous!.values[length]!) <= q.radius) {
        const base = frame.at * manifest.maskWords;
        if (tokensOnly) {
          const loaded = trie.word(masksAt + base + firstWord, work.signal);
          const bits = typeof loaded === 'number' ? loaded : await loaded;
          work.check();
          if (bits & tokenMask) {
            const text = path.join(''), key = 'w|' + (q.caseSensitive ? foldPostingText(text) : text);
            if (!keys.has(key)) {
              if (work.termKeys >= work.maxTermKeys) throw new FuzzyLimit('termKeys');
              work.termKeys++; keys.add(key);
            }
          }
        } else {
          let text: string | undefined, folded: string | undefined;
          for (let word = firstWord; word <= lastWord; word++) {
            const loaded = trie.word(masksAt + base + word, work.signal);
            let bits = typeof loaded === 'number' ? loaded : await loaded;
            work.check();
            if (++maskWords === 8192) { await work.yield(); maskWords = 0; }
            if (word === firstWord) bits &= firstMask;
            if (word === lastWord) bits &= lastMask;
            while (bits) {
              const root = word * 32 + 31 - Math.clz32(bits & -bits) - bank;
              bits &= bits - 1;
              text ??= path.join('');
              folded ??= q.caseSensitive ? foldPostingText(text) : text;
              const key = root === 0 ? 'w|' + folded : postingNameKey(manifest.kinds[root - 1]!, folded);
              if (!keys.has(key)) {
                if (work.termKeys >= work.maxTermKeys) throw new FuzzyLimit('termKeys');
                work.termKeys++; keys.add(key);
              }
            }
          }
        }
      }
      const start = trie.word(frame.at, work.signal);
      frame.edge = typeof start === 'number' ? start : await start;
      const end = trie.word(frame.at + 1, work.signal);
      frame.end = typeof end === 'number' ? end : await end;
      work.check();
      if (work.states % 1024 === 0 || work.editCells - work.lastYieldCells >= 8192) await work.yield();
    }
    if (frame.edge >= frame.end) {
      releaseFrame(frame); stack.pop(); if (stack.length) path.pop(); continue;
    }
    const edge = frame.edge++, loadedPoint = trie.word(pointsAt + edge, work.signal);
    const point = String.fromCodePoint(typeof loadedPoint === 'number' ? loadedPoint : await loadedPoint);
    work.check();
    if (tokensOnly && /\s/u.test(point)) continue;
    if (frame.all) {
      const target = trie.word(targetsAt + edge, work.signal);
      const at = typeof target === 'number' ? target : await target;
      work.check();
      path.push(point); stack.push({ at,
        edge: -1, end: 0, all: true, best: 0 }); continue;
    }
    const depth = path.length + 1;
    const ownedRow = takeRow();
    const { row, minimum } = nextRow(q, point, depth, frame.previous!.values,
      frame.older?.values, frame.previousPoint, work, ownedRow.values);
    if (work.editCells - work.lastYieldCells >= 8192) await work.yield();
    if (q.scope === 'infix' || minimum <= q.radius) {
      const target = trie.word(targetsAt + edge, work.signal);
      const at = typeof target === 'number' ? target : await target;
      work.check();
      const child: Frame = { at, edge: -1, end: 0, all: false, previous: ownedRow,
        older: holdRow(frame.previous!), previousPoint: point, best: Math.min(frame.best, row[length]!) };
      // Establish the child's references before an exhausted parent releases them.
      if (frame.edge === frame.end) releaseFrame(frame);
      path.push(point); stack.push(child);
    } else releaseRow(ownedRow);
  }
  return [...keys];
}
