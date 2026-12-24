import { selectIdentity } from './identity-graph.mjs';
import { REMAPPED_HEADER_BYTES, REMAPPED_GROUP_ROWS } from './compact-original-identities.mjs';

const yieldTurn = () => new Promise(resolve => setImmediate(resolve));

// Bound the complete graph by one directory page and by the old directory
// alone. Every byte of a path requires a distinct node and an edge.
export async function identityGraph({ chunks, rows, bytes }, budget, check) {
  const capacity = Math.min(8192 - REMAPPED_HEADER_BYTES, 16 * Math.ceil(rows / REMAPPED_GROUP_ROWS));
  const depth = Math.floor((capacity - 11) / 10);
  if (depth < 2 || bytes > rows * depth) return;
  const workspace = 3 * capacity + 9 * (depth + 1);
  if (workspace > budget.limit - budget.live) return;
  budget.claim('identity-graph', workspace);
  try {
    const graph = Buffer.allocUnsafeSlow(capacity), pending = Buffer.allocUnsafeSlow(capacity);
    const start = new Uint16Array(depth + 1), terminal = new Uint8Array(depth + 1);
    const counts = new Uint32Array(depth + 1), path = new Uint8Array(depth + 1), interned = new Map();
    let size = 4, top = 0, length = 0, maximum = 0;
    // Pending edges of each open prefix occupy one consecutive stack slice.
    function close(level) {
      const first = start[level], end = size + 7 + top - first;
      if (end > capacity) return;
      graph.writeUInt32LE(counts[level], size);
      graph.writeUInt16LE((top - first) / 3, size + 4);
      graph[size + 6] = terminal[level];
      pending.copy(graph, size + 7, first, top);
      const key = graph.toString('latin1', size, end);
      let ref = interned.get(key);
      if (ref === undefined) { ref = size; interned.set(key, ref); size = end; }
      top = first;
      if (level) {
        if (top + 3 > capacity) return;
        pending[top++] = path[level - 1];
        pending.writeUInt16LE(ref, top); top += 2;
        counts[level - 1] += counts[level];
      }
      return ref;
    }
    for await (const { identities, offsets } of chunks()) for (let i = 0; i < offsets.length - 1; i++) {
      if (!(i % 16384)) { await yieldTurn(); check(); }
      const from = offsets[i], n = offsets[i + 1] - from;
      if (n > depth || n < 2) return;
      let common = 0;
      while (common < n && common < length && path[common] === identities[from + common]) common++;
      if (common === n) return;
      for (let k = length; k > common; k--) if (!close(k)) return;
      for (let k = common + 1; k <= n; k++) {
        path[k - 1] = identities[from + k - 1];
        start[k] = top; terminal[k] = 0; counts[k] = 0;
      }
      terminal[n] = counts[n] = 1;
      maximum = Math.max(maximum, n);
      length = n;
    }
    for (let k = length; k > 0; k--) if (!close(k)) return;
    const root = close(0);
    if (!root) return;
    graph.writeUInt16LE(root, 0); graph.writeUInt16LE(maximum, 2);
    const wire = graph.subarray(0, size), scratch = Buffer.allocUnsafeSlow(maximum);
    for await (const { first, identities, offsets } of chunks()) for (let i = 0; i < offsets.length - 1; i++) {
      if (!(i % 16384)) { await yieldTurn(); check(); }
      const value = selectIdentity(wire, first + i, scratch);
      if (!value.equals(identities.subarray(offsets[i], offsets[i + 1]))) throw new Error('Identity projection differs');
    }
    return wire;
  } finally { budget.release('identity-graph'); }
}
