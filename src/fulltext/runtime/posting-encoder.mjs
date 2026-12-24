import { deflateRawSync } from 'node:zlib';
export function put(out, value) {
  while (value >= 128) { out.push((value % 128) | 128); value = Math.floor(value / 128); }
  out.push(value);
}
// Residue fields hold 4096 * frequency + mask in one number.
export function appendFields(out, fields, positions) {
  for (const list of fields) {
    if (positions === 'residues') {
      put(out, Math.floor(list / 4096));
      if (list) put(out, list % 4096);
      continue;
    }
    put(out, positions ? list.length : list);
    if (positions) {
      let previousPosition = 0;
      for (const position of list) { put(out, position - previousPosition); previousPosition = position; }
    }
  }
}
export function encodePostingEntries(entries, start, end, positions, compressed = true) {
  const out = []; put(out, end - start); let previousDoc = 0;
  for (let i = start; i < end; i++) {
    const entry = entries[i]; put(out, entry.doc - previousDoc); previousDoc = entry.doc;
    appendFields(out, entry.fields, positions);
  }
  const raw = Buffer.from(out);
  return { page: compressed ? deflateRawSync(raw) : raw, rawBytes: raw.length };
}
