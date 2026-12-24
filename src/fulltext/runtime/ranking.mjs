export function orderedWithin(lists, slop = 0) {
  if (!lists.length || lists.some(list => !list.length)) return false;
  for (const start of lists[0]) {
    let previous = start, found = true;
    for (let i = 1; i < lists.length; i++) {
      const list = lists[i]; let low = 0, high = list.length;
      while (low < high) { const middle = (low + high) >>> 1; if (list[middle] <= previous) low = middle + 1; else high = middle; }
      if (low === list.length) { found = false; break; }
      previous = list[low];
    }
    if (found && previous - start - (lists.length - 1) <= slop) return true;
  }
  return false;
}
export function scoreTerm(counts, weights, length, average, df, total) {
  let tf = 0;
  for (let field = 0; field < counts.length; field++) tf += counts[field] * weights[field];
  return scoreFrequency(tf, length, average, df, total);
}
export function inverseDocumentFrequency(df, total) {
  return Math.log1p((total - df + 0.5) / (df + 0.5));
}
export function lengthNormalization(length, average) {
  return 1.2 * (0.25 + 0.75 * length / (average || 1));
}
export function scorePreparedFrequency(tf, idf, normalization) {
  // Keep the two numerator multiplications in their original order.
  return idf * tf * 2.2 / (tf + normalization);
}
export function scoreFrequency(tf, length, average, df, total) {
  return scorePreparedFrequency(tf, inverseDocumentFrequency(df, total), lengthNormalization(length, average));
}
