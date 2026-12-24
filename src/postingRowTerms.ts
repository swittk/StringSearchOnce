const shortRun = 16;

/**
 * Sorts the terms of one group of rows after another in the same few arrays.
 * Each finished group becomes a compact run of `term, row count, row deltas`.
 */
export class PostingRowTerms {
  private chars = new Uint16Array(131072);
  private starts = new Uint32Array(16384);
  private rows = new Uint32Array(16384);
  private order = new Uint32Array(16384);
  private merged = new Uint32Array(16384);
  private run = new Uint8Array(65536);
  private count = 0;

  /** Add `prefix + text.slice(from, to)`. Rows arrive in ascending order and may repeat a term. */
  add(prefix: string, text: string, from: number, to: number, row: number): void {
    if (this.count + 1 === this.starts.length) {
      this.starts = grow(this.starts);
      this.rows = grow(this.rows);
      this.order = new Uint32Array(this.starts.length);
      this.merged = new Uint32Array(this.starts.length);
    }
    const start = this.starts[this.count]!, body = start + prefix.length, end = body + to - from;
    if (end > this.chars.length) {
      const chars = new Uint16Array(Math.max(end, this.chars.length * 2));
      chars.set(this.chars);
      this.chars = chars;
    }
    const { chars } = this;
    for (let at = 0; at < prefix.length; at++) chars[start + at] = prefix.charCodeAt(at);
    for (let at = from; at < to; at++) chars[body + at - from] = text.charCodeAt(at);
    this.rows[this.count++] = row;
    this.starts[this.count] = end;
  }

  private compare(left: number, right: number): number {
    const { chars, starts } = this;
    const leftStart = starts[left]!, rightStart = starts[right]!;
    const leftLength = starts[left + 1]! - leftStart, rightLength = starts[right + 1]! - rightStart;
    const length = Math.min(leftLength, rightLength);
    for (let at = 0; at < length; at++) {
      const difference = chars[leftStart + at]! - chars[rightStart + at]!;
      if (difference) return difference;
    }
    return leftLength - rightLength;
  }

  private sort(): Uint32Array {
    const { count } = this;
    let { order, merged } = this;
    for (let start = 0; start < count; start += shortRun) {
      const end = Math.min(count, start + shortRun);
      for (let next = start; next < end; next++) {
        let at = next;
        for (; at > start && this.compare(order[at - 1]!, next) > 0; at--) order[at] = order[at - 1]!;
        order[at] = next;
      }
    }
    for (let width = shortRun; width < count; width *= 2) {
      for (let start = 0; start < count; start += width * 2) {
        const middle = Math.min(count, start + width), end = Math.min(count, middle + width);
        for (let at = start, left = start, right = middle; at < end; at++)
          merged[at] = left < middle && (right === end || this.compare(order[left]!, order[right]!) <= 0)
            ? order[left++]! : order[right++]!;
      }
      [order, merged] = [merged, order];
    }
    return order;
  }

  /** Encode the added terms as one run and start an empty group. */
  finish(): Uint8Array {
    const { count, chars, starts, rows } = this;
    const order = this.sort();
    let { run } = this, used = 0;
    const put = (value: number) => {
      for (; value >= 128; value = Math.floor(value / 128)) run[used++] = (value & 127) | 128;
      run[used++] = value;
    };
    for (let start = 0, end = 0; start < count; start = end) {
      const pair = order[start]!, from = starts[pair]!, to = starts[pair + 1]!;
      for (end = start + 1; end < count && this.compare(pair, order[end]!) === 0;) end++;
      const most = used + (to - from) * 3 + (end - start) * 5 + 10;
      if (most > run.length) {
        const larger = new Uint8Array(Math.max(most, run.length * 2));
        larger.set(run);
        run = larger;
      }
      put(to - from);
      for (let at = from; at < to; at++) put(chars[at]!);
      let distinct = 1;
      for (let at = start + 1; at < end; at++) if (rows[order[at]!] !== rows[order[at - 1]!]) distinct++;
      put(distinct);
      for (let at = start, previous = 0; at < end; at++) {
        const row = rows[order[at]!]!;
        if (at > start && row === previous) continue;
        put(row - previous);
        previous = row;
      }
    }
    this.count = 0;
    this.run = run;
    return run.slice(0, used);
  }
}

function grow(values: Uint32Array) {
  const larger = new Uint32Array(values.length * 2);
  larger.set(values);
  return larger;
}

/** Walks one run term by term. */
export class PostingTermRun {
  private at = 0;
  /** Rows left of the current term, and the latest one. */
  private left = 0;
  private row = 0;
  /** Code units of the current term. */
  codes = new Uint16Array(64);
  length = 0;
  constructor(private readonly run: Uint8Array) {}
  private take(): number {
    const { run } = this;
    let byte = run[this.at++]!, value = byte & 127;
    for (let scale = 128; byte & 128; scale *= 128) {
      byte = run[this.at++]!;
      value += (byte & 127) * scale;
    }
    return value;
  }
  /** Move to the next term, once the rows of the previous one were read. */
  next(): boolean {
    if (this.at === this.run.length) return false;
    const length = this.length = this.take();
    if (length > this.codes.length) this.codes = new Uint16Array(2 * length);
    for (let index = 0; index < length; index++) this.codes[index] = this.take();
    this.left = this.take();
    this.row = this.take();
    return true;
  }
  /** Append the current term's next rows as the ordinals that replaced them, if below `before`. Whether none is left. */
  collect(remap: Uint32Array, output: { add(ordinal: number): void }, before: number): boolean {
    while (this.left) {
      const ordinal = remap[this.row]!;
      if (ordinal >= before) return false;
      output.add(ordinal);
      if (--this.left) this.row += this.take();
    }
    return true;
  }
}
