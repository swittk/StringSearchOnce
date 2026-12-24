function number(bytes, state) {
  let value = 0, factor = 1, next;
  do { next = bytes[state.at++]; value += (next & 127) * factor; factor *= 128; } while (next & 128);
  return value;
}
export function decodePackedRaw(raw, positions, scratch = {}) {
  const state = { at: 0 }, count = number(raw, state);
  if (!scratch.docs || scratch.docs.length < count) {
    scratch.docs = new Uint32Array(count); scratch.counts = new Uint32Array(count * 2);
    scratch.offsets = new Uint32Array(positions ? count * 2 + 1 : 0);
  }
  scratch.points ??= new Uint32Array(0);
  let doc = 0, used = 0;
  for (let i = 0; i < count; i++) {
    doc += number(raw, state); scratch.docs[i] = doc;
    for (let field = 0; field < 2; field++) {
      const frequency = number(raw, state), at = i * 2 + field;
      scratch.counts[at] = frequency;
      if (positions) {
        scratch.offsets[at] = used;
        if (used + frequency > scratch.points.length) {
          let capacity = Math.max(16, scratch.points.length);
          while (capacity < used + frequency) capacity *= 2;
          const grown = new Uint32Array(capacity); grown.set(scratch.points); scratch.points = grown;
        }
        let position = 0;
        for (let j = 0; j < frequency; j++) { position += number(raw, state); scratch.points[used++] = position; }
      }
    }
  }
  if (positions) scratch.offsets[count * 2] = used;
  scratch.charge = scratch.docs.byteLength + scratch.counts.byteLength + scratch.offsets.byteLength + scratch.points.byteLength + 256;
  return { docs: scratch.docs.subarray(0, count), counts: scratch.counts.subarray(0, count * 2),
    offsets: scratch.offsets.subarray(0, positions ? count * 2 + 1 : 0), points: scratch.points.subarray(0, used), charge: scratch.charge };
}
