import { createHash } from 'node:crypto';

const assert = (ok, message) => { if (!ok) throw new Error(message); };
// Yield a real event-loop turn: promise-only microtasks do not deliver timers or
// AbortSignal callbacks while a large graph partition is running.
const COOPERATIVE_WORK = 65536;
const COOPERATIVE_MASK = COOPERATIVE_WORK - 1;
export const BP_PROFILE = Object.freeze({
  algorithm: 'bp-equation5-stable-median-linear-cooling-v1',
  minDocumentFrequency: 4096, maxDocumentFrequencyRatio: 1,
  minPartitionSize: 32, maxIterations: 20,
});
export const BP_BOOKKEEPING_BYTES = 65536;

/** Exact raw component authority; the enclosing process also bounds GC/native memory. */
export function bpComponentBytes(documents, postingRows, minDocumentFrequency = 4096) {
  const terms = Math.floor(postingRows / minDocumentFrequency);
  return { graphTermsMaximum: terms, edges: 4 * postingRows,
    offsets: 4 * (documents + 1), cursorAndSides: 4 * documents,
    order: 4 * documents, inverseAndSelection: 4 * documents, swap: 4 * documents,
    gains: 8 * documents, termArrays: 28 * terms, logarithms: 8 * (documents + 1),
    bookkeeping: BP_BOOKKEEPING_BYTES };
}

function insertion(values, from, to, compare) {
  for (let at = from + 1; at < to; at++) {
    const value = values[at]; let out = at;
    while (out > from && compare(value, values[out - 1]) < 0) {
      values[out] = values[out - 1]; out--;
    }
    values[out] = value;
  }
}
function swap(values, a, b) { const value = values[a]; values[a] = values[b]; values[b] = value; }

/** Deterministic median-of-medians selection, using only the admitted typed array. */
async function select(values, from, to, target, compare, owner) {
  for (;;) {
    if (to - from <= 16) { insertion(values, from, to, compare); return values[target]; }
    let groups = 0;
    for (let first = from; first < to; first += 5) {
      const end = Math.min(first + 5, to); insertion(values, first, end, compare);
      swap(values, from + groups, first + Math.floor((end - first) / 2)); groups++;
      if (owner.cooperate(16)) await owner.yield();
    }
    const pivot = await select(values, from, from + groups, from + Math.floor(groups / 2), compare, owner);
    let low = from, at = from, high = to;
    while (at < high) {
      const relation = compare(values[at], pivot);
      if (relation < 0) { swap(values, low++, at++); }
      else if (relation > 0) swap(values, at, --high);
      else at++;
      if (owner.cooperate(1)) await owner.yield();
    }
    if (target < low) to = low;
    else if (target >= high) from = high;
    else return values[target];
  }
}

/**
 * Serial builder-only BP owner. Graph edges are term membership, never frequencies.
 * The budget owns all raw arrays. The caller keeps source input immutable until
 * build/finish settle and releases this owner in its existing finally path.
 */
export class BPPermutation {
  constructor(documents, postingRows, budget, check = () => {}, profile = BP_PROFILE) {
    assert(Number.isInteger(documents) && documents >= 0 && documents <= 0xffffffff &&
      Number.isInteger(postingRows) && postingRows >= 0 && postingRows <= 0xffffffff,
    'BP graph extent exceeds uint32');
    assert(Number.isInteger(profile.minDocumentFrequency) && profile.minDocumentFrequency > 0 &&
      profile.maxDocumentFrequencyRatio === 1 && Number.isInteger(profile.minPartitionSize) &&
      profile.minPartitionSize > 0 && Number.isInteger(profile.maxIterations) && profile.maxIterations > 0 &&
      profile.maxIterations <= 20, 'BP profile outside bounded domain');
    this.documents = documents; this.postingRows = postingRows; this.budget = budget;
    this.check = check; this.profile = profile; this.claims = [];
    this.maximumTerms = Math.floor(postingRows / profile.minDocumentFrequency);
    this.graphTerms = 0; this.edges = 0; this.sourceTerms = 0; this.built = false; this.finished = false;
    this.epoch = 0; this.edgeWork = 0; this.lastEdgeCheck = 0; this.comparisons = 0;
    this.cooperativeWork = 0;
    this.countPass = undefined; this.fillPass = undefined;
    this.metrics = { partitions: 0, leaves: 0, iterations: 0, iterationCapPartitions: 0,
      movedDocuments: 0, biasEdgeVisits: 0, frequencyEdgeVisits: 0, maximumDepth: 0 };
    const allocate = (field, kind, count) => {
      const value = kind === 'f64' ? budget.f64('bp-' + field, count) : budget.u32('bp-' + field, count);
      this[field] = value; this.claims.push(field); return value;
    };
    try {
      budget.claim('bp-bookkeeping', BP_BOOKKEEPING_BYTES); this.claims.push('bookkeeping');
      this.byDepth = Array.from({ length: 32 }, () => ({ partitions: 0, iterations: 0, movedDocuments: 0 }));
      this.iterationHistogram = new Uint32Array(21);
      this.marker = Buffer.allocUnsafeSlow(16);
      allocate('offsets', 'u32', documents + 1); allocate('cursorSide', 'u32', documents);
      allocate('order', 'u32', documents); allocate('inverse', 'u32', documents);
      allocate('swapOutput', 'u32', documents); allocate('gains', 'f64', documents);
      for (const field of ['dfs', 'left', 'right', 'epochs', 'touched']) allocate(field, 'u32', this.maximumTerms);
      allocate('termBias', 'f64', this.maximumTerms); allocate('logs', 'f64', documents + 1);
    } catch (error) { this.close(); throw error; }
  }
  cooperate(work) {
    this.cooperativeWork += work;
    return this.cooperativeWork >= COOPERATIVE_WORK;
  }
  async yield() {
    this.check();
    this.cooperativeWork = 0;
    await new Promise(resolve => setImmediate(resolve));
    this.check();
  }
  work(edges) {
    this.edgeWork += edges;
    if (this.edgeWork - this.lastEdgeCheck >= 65536) {
      this.lastEdgeCheck = this.edgeWork; this.check();
    }
    return this.cooperate(edges);
  }
  async walk(source, filling) {
    source.reset(); this.check();
    const digest = createHash('sha256');
    let selected = 0, edges = 0, terms = 0, heads = 0;
    // visitTerms must await the visitor before reusing any borrowed source view.
    await source.visitTerms(async (ordinal, df, first, blocks) => {
      assert(ordinal === terms++, 'BP source term order differs');
      const eligible = df >= this.profile.minDocumentFrequency && df <= this.documents;
      if (eligible) {
        assert(selected < this.maximumTerms, 'BP selected term bound exceeded');
        if (filling) assert(this.dfs[selected] === df, 'BP pass document frequency differs');
        else this.dfs[selected] = df;
        this.marker.writeUInt32LE(ordinal, 0); this.marker.writeUInt32LE(df, 4);
        this.marker.writeUInt32LE(first, 8); this.marker.writeUInt32LE(blocks, 12);
        digest.update(this.marker);
      }
      let rows = 0, previous = -1;
      for (let at = 0; at < blocks; at++) {
        const descriptor = source.descriptor(first + at);
        if (!eligible) {
          if (this.cooperate(1)) await this.yield();
          continue;
        }
        const block = source.block(descriptor, false); heads++;
        assert(block.docs.length === Math.min(256, df - rows) && block.docs[0] > previous,
          'BP selected posting coverage differs');
        for (let row = 0; row < block.docs.length; row++) {
          const doc = block.docs[row];
          assert(doc < this.documents && doc > previous, 'BP membership order differs');
          if (filling) {
            const writeAt = this.cursorSide[doc]++;
            assert(writeAt < this.offsets[doc + 1], 'BP CSR row overflow');
            this.neighbors[writeAt] = selected;
          } else this.cursorSide[doc]++;
          previous = doc;
        }
        digest.update(Buffer.from(block.docs.buffer, block.docs.byteOffset, block.docs.byteLength));
        rows += block.docs.length;
        // The borrowed head has been consumed and hashed before yielding.
        if (this.work(block.docs.length)) await this.yield();
      }
      if (eligible) { assert(rows === df, 'BP selected term row count differs'); edges += rows; selected++; }
      if (this.cooperate(1)) await this.yield();
    });
    source.complete(); this.check();
    return { terms, selectedTerms: selected, edges, decodedHeads: heads,
      descriptors: source.descriptors, membershipSha256: digest.digest('hex') };
  }
  async build(source) {
    assert(!this.built && !this.finished, 'BP graph already built');
    // Keep the constructor allocation-only so initialization can observe aborts.
    await this.yield();
    for (let doc = 0; doc < this.documents; doc++) {
      if ((doc & COOPERATIVE_MASK) === 0) await this.yield();
      this.order[doc] = doc;
    }
    for (let value = 2; value <= this.documents; value++) {
      if ((value & COOPERATIVE_MASK) === 0) await this.yield();
      this.logs[value] = Math.log2(value);
    }
    this.countPass = await this.walk(source, false);
    this.graphTerms = this.countPass.selectedTerms; this.edges = this.countPass.edges;
    this.sourceTerms = this.countPass.terms;
    assert(this.edges <= this.postingRows, 'BP edge bound exceeded');
    let total = 0;
    for (let doc = 0; doc < this.documents; doc++) {
      if ((doc & COOPERATIVE_MASK) === 0) await this.yield();
      this.offsets[doc] = total; total += this.cursorSide[doc]; this.cursorSide[doc] = this.offsets[doc];
    }
    this.offsets[this.documents] = total;
    assert(total === this.edges, 'BP CSR degree sum differs');
    this.neighbors = this.budget.u32('bp-neighbors', this.edges); this.claims.push('neighbors');
    this.fillPass = await this.walk(source, true);
    assert(this.fillPass.terms === this.sourceTerms && this.fillPass.selectedTerms === this.graphTerms &&
      this.fillPass.edges === this.edges && this.fillPass.membershipSha256 === this.countPass.membershipSha256,
    'BP membership passes differ');
    for (let doc = 0; doc < this.documents; doc++) {
      if ((doc & 1023) === 0) this.check();
      assert(this.cursorSide[doc] === this.offsets[doc + 1], 'BP CSR row incomplete');
      let previous = -1;
      for (let at = this.offsets[doc]; at < this.offsets[doc + 1]; at++) {
        const term = this.neighbors[at];
        assert(term > previous && term < this.graphTerms, 'BP CSR neighbors are not a set');
        this.left[term]++; previous = term;
        if ((at & COOPERATIVE_MASK) === COOPERATIVE_MASK) await this.yield();
      }
      if (this.work(this.offsets[doc + 1] - this.offsets[doc]) || this.cooperate(1))
        await this.yield();
    }
    for (let term = 0; term < this.graphTerms; term++) {
      assert(this.left[term] === this.dfs[term], 'BP CSR term conservation differs');
      if ((term & COOPERATIVE_MASK) === COOPERATIVE_MASK) await this.yield();
    }
    this.built = true; this.check();
  }
  async partition(from, to, depth) {
    const size = to - from;
    if (this.cooperate(1)) await this.yield();
    this.check(); this.metrics.maximumDepth = Math.max(this.metrics.maximumDepth, depth);
    if (size <= this.profile.minPartitionSize) { this.metrics.leaves++; return; }
    assert(depth < this.byDepth.length && ++this.epoch < 0xffffffff, 'BP recursion or epoch bound exceeded');
    const mid = from + Math.floor(size / 2), epoch = this.epoch, metrics = this.byDepth[depth];
    this.metrics.partitions++; metrics.partitions++;
    let touched = 0;
    for (let at = from; at < to; at++) {
      const doc = this.order[at], side = Number(at >= mid); this.cursorSide[doc] = side;
      for (let edge = this.offsets[doc]; edge < this.offsets[doc + 1]; edge++) {
        const term = this.neighbors[edge];
        if (this.epochs[term] !== epoch) {
          this.epochs[term] = epoch; this.left[term] = 0; this.right[term] = 0;
          this.touched[touched++] = term;
        }
        if (side) this.right[term]++; else this.left[term]++;
        if ((edge & COOPERATIVE_MASK) === COOPERATIVE_MASK) await this.yield();
      }
      const degree = this.offsets[doc + 1] - this.offsets[doc];
      this.metrics.frequencyEdgeVisits += degree;
      if (this.work(degree) || this.cooperate(1)) await this.yield();
      if ((at & 1023) === 0) this.check();
    }
    const compare = (a, b) => {
      if ((++this.comparisons & 8191) === 0) this.check();
      const difference = this.gains[a] - this.gains[b];
      return difference || this.cursorSide[a] - this.cursorSide[b] || a - b;
    };
    let iterations = 0, lastMoved = 0;
    for (let iteration = 0; iteration < this.profile.maxIterations; iteration++) {
      this.check(); iterations++;
      for (let at = 0; at < touched; at++) {
        const term = this.touched[at];
        this.termBias[term] = this.logs[this.right[term]] - this.logs[this.left[term]];
        if (this.cooperate(1)) await this.yield();
      }
      for (let at = from; at < to; at++) {
        const doc = this.order[at]; let bias = 0;
        for (let edge = this.offsets[doc]; edge < this.offsets[doc + 1]; edge++) {
          bias += this.termBias[this.neighbors[edge]];
          if ((edge & COOPERATIVE_MASK) === COOPERATIVE_MASK) await this.yield();
        }
        this.gains[doc] = bias + (this.cursorSide[doc] ? iteration / 2 : -iteration / 2);
        this.inverse[at] = doc;
        const degree = this.offsets[doc + 1] - this.offsets[doc];
        this.metrics.biasEdgeVisits += degree;
        if (this.work(degree) || this.cooperate(1)) await this.yield();
        if ((at & 1023) === 0) this.check();
      }
      const pivot = await select(this.inverse, from, to, mid - 1, compare, this);
      let leftAt = from, rightAt = mid, moved = 0;
      for (let at = from; at < to; at++) {
        const doc = this.order[at], side = Number(compare(doc, pivot) > 0);
        this.swapOutput[side ? rightAt++ : leftAt++] = doc;
        if (side !== this.cursorSide[doc]) {
          moved++;
          for (let edge = this.offsets[doc]; edge < this.offsets[doc + 1]; edge++) {
            const term = this.neighbors[edge];
            if (side) { this.left[term]--; this.right[term]++; }
            else { this.right[term]--; this.left[term]++; }
            if ((edge & COOPERATIVE_MASK) === COOPERATIVE_MASK) await this.yield();
          }
          const degree = this.offsets[doc + 1] - this.offsets[doc];
          this.metrics.frequencyEdgeVisits += degree;
          if (this.work(degree)) await this.yield();
        }
        if (this.cooperate(1)) await this.yield();
      }
      assert(leftAt === mid && rightAt === to && !(moved & 1), 'BP median partition is unbalanced');
      for (let at = from; at < to; at++) {
        if ((at & COOPERATIVE_MASK) === 0) await this.yield();
        const doc = this.swapOutput[at]; this.order[at] = doc; this.cursorSide[doc] = Number(at >= mid);
      }
      this.metrics.iterations++; metrics.iterations++; this.metrics.movedDocuments += moved;
      metrics.movedDocuments += moved; lastMoved = moved;
      if (!moved) break;
    }
    this.iterationHistogram[iterations]++;
    if (lastMoved && iterations === this.profile.maxIterations) this.metrics.iterationCapPartitions++;
    await this.partition(from, mid, depth + 1); await this.partition(mid, to, depth + 1);
  }
  release(field) {
    this[field] = undefined; this.budget.release('bp-' + field);
    this.claims.splice(this.claims.indexOf(field), 1);
  }
  async finish() {
    assert(this.built && !this.finished, 'BP graph must be built exactly once');
    // Without terms every document already has its place.
    if (this.graphTerms) await this.partition(0, this.documents, 0);
    for (let first = 0; first < this.documents; first += COOPERATIVE_WORK) {
      this.inverse.fill(0xffffffff, first, Math.min(this.documents, first + COOPERATIVE_WORK));
      await this.yield();
    }
    for (let at = 0; at < this.documents; at++) {
      if ((at & COOPERATIVE_MASK) === 0) await this.yield();
      const old = this.order[at];
      assert(old < this.documents && this.inverse[old] === 0xffffffff, 'BP order is not a permutation');
      this.inverse[old] = at;
    }
    for (let old = 0; old < this.documents; old++) {
      if ((old & COOPERATIVE_MASK) === 0) await this.yield();
      assert(this.order[this.inverse[old]] === old, 'BP inverse differs');
    }
    this.finished = true; this.finalDiagnostics = this.snapshot();
    for (const field of [...this.claims]) if (field !== 'order' && field !== 'inverse') this.release(field);
    this.marker = undefined; this.byDepth = undefined; this.iterationHistogram = undefined;
    assert(this.claims.join(',') === 'order,inverse', 'BP graph survived permutation completion');
    return { newToOld: this.order, oldToNew: this.inverse, documents: this.documents,
      terms: this.sourceTerms, selectedTerms: this.graphTerms, graphEdges: this.edges,
      graphReleasedBeforeCost: true, diagnostics: this.finalDiagnostics };
  }
  snapshot() {
    if (this.finalDiagnostics) return this.finalDiagnostics;
    return { profile: { ...this.profile }, documents: this.documents, selectedTerms: this.graphTerms,
      graphEdges: this.edges, graphBuilt: this.built, permutationComplete: this.finished,
      countPass: this.countPass, fillPass: this.fillPass, ...this.metrics,
      comparisons: this.comparisons, checkedEdgeWork: this.edgeWork,
      byDepth: this.byDepth?.slice(0, this.metrics.maximumDepth + 1).map(x => ({ ...x })),
      iterationHistogram: this.iterationHistogram ? Array.from(this.iterationHistogram) : [] };
  }
  close() {
    for (const field of this.claims ?? []) { this[field] = undefined; this.budget.release('bp-' + field); }
    this.claims = []; this.marker = this.byDepth = this.iterationHistogram = undefined;
  }
}
