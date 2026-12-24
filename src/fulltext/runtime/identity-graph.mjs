// A node stores subtree cardinality, degree, terminal flag and ordered
// (byte, child offset) edges. Children precede parents. Equal edge labels
// are allowed: this is ordinal selection, not a dictionary lookup.
export function selectIdentity(graph, rank, scratch) {
  let node = graph.readUInt16LE(0), used = 0;
  const output = scratch ?? Buffer.allocUnsafeSlow(graph.readUInt16LE(2));
  while (node >= 4) {
    if (graph[node + 6]) {
      if (rank === 0) return output.subarray(0, used);
      rank--;
    }
    const end = node + 7 + 3 * graph.readUInt16LE(node + 4);
    let next = 0;
    for (let edge = node + 7; edge < end; edge += 3) {
      const target = graph.readUInt16LE(edge + 1);
      const count = graph.readUInt32LE(target);
      if (rank < count) {
        if (target >= node || used >= output.length) throw new Error('Invalid identity path');
        output[used++] = graph[edge]; next = target; break;
      }
      rank -= count;
    }
    node = next;
  }
  throw new Error('Identity ordinal outside graph');
}

/** Reads every identity in order, without a search from the root for each. */
export class IdentityWalk {
  constructor(graph) {
    const depth = graph.readUInt16LE(2);
    this.graph = graph; this.path = Buffer.allocUnsafeSlow(depth); this.level = 0;
    this.edge = new Uint16Array(depth + 1); this.end = new Uint16Array(depth + 1);
    this.enter(graph.readUInt16LE(0));
  }
  enter(node) {
    const { level, edge, end, graph } = this;
    edge[level] = node + 7; end[level] = node + 7 + 3 * graph.readUInt16LE(node + 4);
  }
  /** The next identity is path[0..level). */
  next() {
    const { graph, path, edge, end } = this;
    for (;;) {
      const { level } = this, at = edge[level];
      if (at === end[level]) {
        if (!level) throw new Error('Identity ordinal outside graph');
        this.level--; continue;
      }
      if (level === path.length) throw new Error('Invalid identity path');
      const node = graph.readUInt16LE(at + 1);
      edge[level] = at + 3; path[level] = graph[at];
      this.level++; this.enter(node);
      if (graph[node + 6]) return;
    }
  }
}
