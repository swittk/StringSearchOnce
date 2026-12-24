/**
 * New ordinals of rows after others were inserted or removed. A shift holds from
 * its start to the next one. A removed row gets the ordinal of the row after it.
 */
export class OrdinalMap {
  constructor(readonly starts: Uint32Array, readonly shifts: Int32Array) {}
  /** The number of shifts that start at or before an ordinal. */
  private find(ordinal: number): number {
    let low = 0, high = this.starts.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.starts[middle]! <= ordinal) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  at(ordinal: number): number {
    const found = this.find(ordinal);
    return found ? ordinal + this.shifts[found - 1]! : ordinal;
  }
  /** Replace ascending ordinals from `at` to `end`. */
  apply(values: Uint32Array, at: number, end: number): void {
    const { starts, shifts } = this;
    let next = this.find(values[at]!), shift = next ? shifts[next - 1]! : 0;
    for (; at < end; at++) {
      while (next < starts.length && starts[next]! <= values[at]!) shift = shifts[next++]!;
      values[at]! += shift;
    }
  }
  /** This map followed by another one. */
  then(later: OrdinalMap): OrdinalMap {
    const writer = new OrdinalMapWriter(), { starts, shifts } = this;
    for (let index = -1, next = 0; index < starts.length; index++) {
      const start = index < 0 ? 0 : starts[index]!, shift = index < 0 ? 0 : shifts[index]!;
      const end = index + 1 < starts.length ? starts[index + 1]! : Infinity;
      // A removed row makes neighboring ranges overlap by one ordinal.
      while (next && later.starts[next - 1]! > start + shift) next--;
      while (next < later.starts.length && later.starts[next]! <= start + shift) next++;
      writer.add(start, shift + (next ? later.shifts[next - 1]! : 0));
      for (; next < later.starts.length && later.starts[next]! - shift < end; next++)
        writer.add(later.starts[next]! - shift, shift + later.shifts[next]!);
    }
    return writer.finish();
  }
}

/** Collects the shifts of a map in ascending order. */
export class OrdinalMapWriter {
  private readonly starts: number[] = [];
  private readonly shifts: number[] = [];
  /** The shift of every ordinal from here on. */
  shift = 0;
  add(start: number, shift: number): void {
    const { starts, shifts } = this;
    if (starts.at(-1) === start) {
      starts.pop();
      shifts.pop();
    }
    if (shift !== (shifts.at(-1) ?? 0)) {
      starts.push(start);
      shifts.push(shift);
    }
    this.shift = shift;
  }
  finish(): OrdinalMap {
    return new OrdinalMap(Uint32Array.from(this.starts), Int32Array.from(this.shifts));
  }
}

/** Finds ordinals in an ascending list, first by their upper bits. */
export class OrdinalLookup {
  private readonly bits: number;
  private readonly buckets: Uint32Array;
  constructor(private readonly values: Uint32Array) {
    const last = values.at(-1) ?? 0;
    // About four values share a bucket.
    this.bits = Math.max(0, 32 - Math.clz32(last) - Math.min(16, Math.max(0, 30 - Math.clz32(values.length))));
    this.buckets = new Uint32Array((last >>> this.bits) + 2);
    for (let index = 0, bucket = 0; bucket < this.buckets.length; bucket++) {
      while (index < values.length && values[index]! >>> this.bits < bucket) index++;
      this.buckets[bucket] = index;
    }
  }
  /** The number of values at or before an ordinal. */
  upperBound(ordinal: number): number {
    const { values, buckets } = this, bucket = ordinal >>> this.bits;
    if (bucket + 1 >= buckets.length) return values.length;
    let low = buckets[bucket]!, high = buckets[bucket + 1]!;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (values[middle]! <= ordinal) low = middle + 1;
      else high = middle;
    }
    return low;
  }
  has(ordinal: number): boolean {
    const found = this.upperBound(ordinal);
    return found > 0 && this.values[found - 1] === ordinal;
  }
}
