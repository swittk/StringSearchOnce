// Current source text decides every phrase and proximity match. The index only
// has to rule out most other rows, so it stores which positions modulo 12
// occur in a field rather than the positions themselves.
export const RESIDUES = 12;
const VALUES = 1 << RESIDUES;

// Nonempty masks ordered by population and then by value. The first
// START[n + 1] masks are those n positions can produce. Within one population,
// the masks of a field shorter than 12 tokens come before all others.
const MASKS = new Uint16Array(VALUES - 1), RANKS = new Uint16Array(VALUES);
const START = new Uint16Array(RESIDUES + 2);
const CHOOSE = new Uint16Array((RESIDUES + 1) * (RESIDUES + 1));
{
  let used = 0;
  for (let size = 1; size <= RESIDUES; size++) {
    START[size] = used;
    for (let mask = 1; mask < VALUES; mask++) {
      let bits = 0;
      for (let rest = mask; rest; rest &= rest - 1) bits++;
      if (bits !== size) continue;
      RANKS[mask] = used; MASKS[used++] = mask;
    }
  }
  START[RESIDUES + 1] = used;
  for (let length = 0; length <= RESIDUES; length++) {
    CHOOSE[length * (RESIDUES + 1)] = 1;
    for (let count = 1; count <= length; count++)
      CHOOSE[length * (RESIDUES + 1) + count] = CHOOSE[(length - 1) * (RESIDUES + 1) + count - 1] +
        (count < length ? CHOOSE[(length - 1) * (RESIDUES + 1) + count] : 0);
  }
}

// Positions of a document with at most 12 tokens remain exact.
const base = (length, count) => length <= RESIDUES ? START[count] : 0;
const choices = (length, count) => length <= RESIDUES
  ? CHOOSE[length * (RESIDUES + 1) + count] : START[Math.min(count, RESIDUES) + 1];

/** One entropy interval per field: every admissible mask is equally likely. */
export function writeResidues(stack, mask, count, length) {
  const values = choices(length, count);
  if (values === 1) return;
  const width = Math.floor(VALUES / values), index = RANKS[mask] - base(length, count);
  stack.push((width - 1) << 12 | index * width);
}
export function readResidues(reader, count, length) {
  const values = choices(length, count);
  if (values === 1) return MASKS[base(length, count)];
  const width = Math.floor(VALUES / values), value = reader.value & (VALUES - 1);
  const index = Math.floor(value / width);
  if (index >= values) throw new Error('Invalid packet position interval');
  reader.value = (reader.value >>> 12) * width + value - index * width;
  reader.refill();
  return MASKS[base(length, count) + index];
}

/** Fold an increasing run of exact positions. */
export function foldPositions(points, start, end) {
  let mask = 0;
  for (let at = start; at < end; at++) mask |= 1 << (points[at] % RESIDUES);
  return mask;
}

/** Whether some ordered occurrences may fit within the slop in one field.
 * Take the nearest admissible occurrence of each next term from every start. */
export function mayMatchOrdered(sequence, slop) {
  const first = sequence[0];
  for (let field = 0; field < 2; field++) {
    for (let starts = first.masks[first.row * 2 + field]; starts; starts &= starts - 1) {
      let residue = 31 - Math.clz32(starts & -starts), extra = 0, at = 1;
      for (; at < sequence.length; at++) {
        const cursor = sequence[at], mask = cursor.masks[cursor.row * 2 + field];
        if (!mask) break;
        residue = (residue + 1) % RESIDUES;
        const ahead = (mask >>> residue | mask << (RESIDUES - residue)) & (VALUES - 1);
        const gap = 31 - Math.clz32(ahead & -ahead);
        extra += gap; residue = (residue + gap) % RESIDUES;
        if (extra > slop) break;
      }
      if (at === sequence.length) return true;
    }
  }
  return false;
}
