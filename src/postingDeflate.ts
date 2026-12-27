// Raw DEFLATE (RFC 1951) for index pages. `node:zlib` allocates its state and an
// output buffer per call, which a merge would leave behind for every page. Here
// all pages of a process share the same tables and the same output.
/** Shorter matches seldom cost less than their literals. */
const minimumMatch = 4, maximumMatch = 258;
const window = 32768, windowMask = window - 1;
/** Search effort: candidates per position, and the length from which a match is taken without comparing the next one. */
const longestChain = 32, lazyLength = 16, goodLength = 8, niceLength = 64;
const blockSymbols = 16384;
const endOfBlock = 256;

const lengthBase = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const lengthExtra = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const distanceBase = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const distanceExtra = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
/** The order in which a block lists the lengths of its length codes. */
const lengthOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const lengthCodes = new Uint8Array(maximumMatch + 1);
for (let code = 0; code < 29; code++) lengthCodes.fill(code, lengthBase[code]);
/** Codes of distances up to 256, then of every 128th distance. */
const distanceCodes = new Uint8Array(512);
for (let code = 0; code < 30; code++) {
  if (distanceBase[code]! <= 256) distanceCodes.fill(code, distanceBase[code]! - 1, 256);
  else distanceCodes.fill(code, 256 + (distanceBase[code]! - 1) / 128);
}
const distanceCode = (distance: number): number =>
  distanceCodes[distance <= 256 ? distance - 1 : 256 + ((distance - 1) >>> 7)]!;

/** One Huffman alphabet: symbol counts of a block and the code made from them. */
class Alphabet {
  readonly counts: Uint32Array;
  readonly lengths: Uint8Array;
  readonly codes: Uint16Array;
  private readonly sorted: Uint32Array;
  private readonly depths: Uint32Array;
  private readonly perLength = new Uint32Array(33);
  constructor(readonly size: number, private readonly limit: number) {
    this.counts = new Uint32Array(size);
    this.lengths = new Uint8Array(size);
    this.codes = new Uint16Array(size);
    this.sorted = new Uint32Array(size);
    this.depths = new Uint32Array(size);
  }

  /** Give frequent symbols short codes of at most `limit` bits. */
  build(): void {
    const { counts, lengths, sorted, depths, perLength, limit } = this;
    let used = 0;
    for (let symbol = 0; symbol < this.size; symbol++)
      if (counts[symbol]) sorted[used++] = counts[symbol]! * 512 + symbol;
    sorted.subarray(0, used).sort();
    for (let at = 0; at < used; at++) {
      depths[at] = sorted[at]! >>> 9;
      sorted[at] = sorted[at]! & 511;
    }
    optimalDepths(depths, used);
    lengths.fill(0);
    perLength.fill(0);
    for (let at = 0; at < used; at++) perLength[Math.min(limit, depths[at]!)]!++;
    if (used > 1) {
      // Shortening codes to the limit takes too much of the code space; lengthen others until it fits.
      let space = 0;
      for (let length = 1; length <= limit; length++) space += perLength[length]! << (limit - length);
      for (; space > 1 << limit; space--) {
        let length = limit - 1;
        while (!perLength[length]) length--;
        perLength[limit]!--;
        perLength[length]!--;
        perLength[length + 1]! += 2;
      }
    }
    for (let length = 1, at = used; length <= limit; length++)
      for (let left = perLength[length]!; left > 0; left--) lengths[sorted[--at]!] = length;
    this.assign();
  }
  /** Canonical codes for the lengths, reversed because they are written from the lowest bit. */
  assign(): void {
    const { lengths, codes } = this;
    for (let length = 1, next = 0; length <= this.limit; length++, next *= 2)
      for (let symbol = 0; symbol < this.size; symbol++) {
        if (lengths[symbol] !== length) continue;
        let reversed = 0;
        for (let bit = 0, code = next++; bit < length; bit++, code >>>= 1) reversed = reversed * 2 + (code & 1);
        codes[symbol] = reversed;
      }
  }
}

/** Replace ascending counts by the depths of an optimal tree (Moffat and Katajainen). */
function optimalDepths(values: Uint32Array, count: number): void {
  if (count === 1) values[0] = 1;
  if (count < 2) return;
  values[0]! += values[1]!;
  let root = 0, leaf = 2;
  for (let next = 1; next < count - 1; next++) {
    if (leaf >= count || values[root]! < values[leaf]!) {
      values[next] = values[root]!;
      values[root++] = next;
    } else values[next] = values[leaf++]!;
    if (leaf >= count || (root < next && values[root]! < values[leaf]!)) {
      values[next]! += values[root]!;
      values[root++] = next;
    } else values[next]! += values[leaf++]!;
  }
  values[count - 2] = 0;
  for (let next = count - 3; next >= 0; next--) values[next] = values[values[next]!]! + 1;
  root = count - 2;
  for (let next = count - 1, open = 1, depth = 0; open > 0; depth++) {
    let inner = 0;
    for (; root >= 0 && values[root] === depth; root--) inner++;
    for (; open > inner; open--) values[next--] = depth;
    open = 2 * inner;
  }
}

const fixedLiterals = new Alphabet(288, 9), fixedDistances = new Alphabet(30, 5);
fixedLiterals.lengths.fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280);
fixedDistances.lengths.fill(5);
fixedLiterals.assign();
fixedDistances.assign();

const hashAt = (input: Uint8Array, at: number): number =>
  Math.imul(input[at]! | input[at + 1]! << 8 | input[at + 2]! << 16 | input[at + 3]! << 24, 0x9e3779b1) >>> 17;

class PageDeflater {
  // Positions continue from page to page, so entries of earlier pages are recognized without clearing the tables.
  private readonly head = new Int32Array(32768);
  private readonly previous = new Int32Array(window);
  private base = 1;
  /** A literal, or a match as `length << 16 | distance`. */
  private readonly symbols = new Uint32Array(blockSymbols);
  private count = 0;
  private extraBits = 0;
  private readonly literals = new Alphabet(286, 15);
  private readonly distances = new Alphabet(30, 15);
  private readonly runs = new Alphabet(19, 7);
  /** The code lengths of a block with repeats, as `extra << 5 | symbol`. */
  private readonly repeats = new Uint16Array(316);
  private output = new Uint8Array(16384);
  private used = 0;
  private hold = 0;
  private held = 0;

  /** The result is valid until the next call. */
  deflate(input: Uint8Array): Uint8Array {
    const { length } = input, { head, previous } = this;
    if (this.base + length > 0x7fffffff) {
      head.fill(0);
      this.base = 1;
    }
    const { base } = this, hashed = length - minimumMatch;
    this.used = this.hold = this.held = 0;
    let blockStart = 0, priorLength = 0, priorDistance = 0, waiting = false;
    for (let at = 0; at < length;) {
      let best = 0, distance = 0;
      if (at <= hashed) {
        const hash = hashAt(input, at), position = base + at;
        let candidate = head[hash]!;
        previous[position & windowMask] = candidate;
        head[hash] = position;
        const oldest = Math.max(base, position - windowMask);
        if (candidate >= oldest && priorLength < lazyLength) {
          const most = Math.min(maximumMatch, length - at), nice = Math.min(niceLength, most);
          best = Math.max(priorLength, minimumMatch - 1);
          let chain = priorLength >= goodLength ? longestChain >>> 2 : longestChain;
          let last = input[at + best]!;
          do {
            const from = candidate - base;
            if (input[from + best] === last && input[from] === input[at] && input[from + 1] === input[at + 1]) {
              let size = 2;
              while (size < most && input[from + size] === input[at + size]) size++;
              if (size > best) {
                best = size;
                distance = at - from;
                if (size >= nice) break;
                last = input[at + best]!;
              }
            }
            candidate = previous[candidate & windowMask]!;
          } while (candidate >= oldest && --chain > 0);
          if (!distance) best = 0;
        }
      }
      if (priorLength && best <= priorLength) {
        // The match at the previous position is at least as long.
        this.addMatch(priorLength, priorDistance);
        const end = at - 1 + priorLength;
        for (at++; at < end; at++) {
          if (at > hashed) continue;
          const hash = hashAt(input, at);
          previous[(base + at) & windowMask] = head[hash]!;
          head[hash] = base + at;
        }
        priorLength = 0;
        waiting = false;
      } else {
        if (waiting) this.addLiteral(input[at - 1]!);
        waiting = true;
        priorLength = best;
        priorDistance = distance;
        at++;
      }
      if (this.count === blockSymbols) {
        const end = waiting ? at - 1 : at;
        this.writeBlock(input, blockStart, end, end === length);
        if (end === length) return this.finish(length);
        blockStart = end;
      }
    }
    if (waiting) this.addLiteral(input[length - 1]!);
    this.writeBlock(input, blockStart, length, true);
    return this.finish(length);
  }
  private finish(length: number): Uint8Array {
    this.base += length;
    if (this.held) this.output[this.used++] = this.hold;
    return this.output.subarray(0, this.used);
  }

  private addLiteral(byte: number): void {
    this.symbols[this.count++] = byte;
    this.literals.counts[byte]!++;
  }
  private addMatch(length: number, distance: number): void {
    this.symbols[this.count++] = length << 16 | distance;
    const code = lengthCodes[length]!, far = distanceCode(distance);
    this.literals.counts[257 + code]!++;
    this.distances.counts[far]!++;
    this.extraBits += lengthExtra[code]! + distanceExtra[far]!;
  }

  private put(value: number, bits: number): void {
    this.hold |= value << this.held;
    this.held += bits;
    for (; this.held >= 8; this.held -= 8) {
      this.output[this.used++] = this.hold;
      this.hold >>>= 8;
    }
  }

  /** Write the collected symbols, which stand for the input from `start` to `end`, in the shortest way. */
  private writeBlock(input: Uint8Array, start: number, end: number, final: boolean): void {
    const { literals, distances, runs } = this;
    literals.counts[endOfBlock] = 1;
    literals.build();
    distances.build();
    let literalCount = 286, distanceCount = 30, runCount = 19;
    while (literalCount > 257 && !literals.lengths[literalCount - 1]) literalCount--;
    while (distanceCount > 1 && !distances.lengths[distanceCount - 1]) distanceCount--;
    const repeats = this.collectRepeats(literalCount, distanceCount);
    runs.build();
    while (runCount > 4 && !runs.lengths[lengthOrder[runCount - 1]!]) runCount--;
    let dynamicBits = 14 + 3 * runCount + 2 * runs.counts[16]! + 3 * runs.counts[17]! + 7 * runs.counts[18]!;
    dynamicBits += codedBits(runs, runs) + codedBits(literals, literals) + codedBits(distances, distances);
    const fixedBits = codedBits(literals, fixedLiterals) + codedBits(distances, fixedDistances);
    const bits = 3 + this.extraBits + Math.min(dynamicBits, fixedBits), storedBytes = end - start + 5;
    const stored = storedBytes < 65541 && storedBytes * 8 < bits;
    this.reserve(stored ? storedBytes + 1 : Math.ceil(bits / 8) + 1);
    if (stored) {
      this.put(Number(final), 3);
      if (this.held) this.put(0, 8 - this.held);
      this.put(end - start, 16);
      this.put(end - start ^ 0xffff, 16);
      this.output.set(input.subarray(start, end), this.used);
      this.used += end - start;
    } else if (fixedBits <= dynamicBits) {
      this.put(Number(final) | 1 << 1, 3);
      this.writeSymbols(fixedLiterals, fixedDistances);
    } else {
      this.put(Number(final) | 2 << 1, 3);
      this.put(literalCount - 257, 5);
      this.put(distanceCount - 1, 5);
      this.put(runCount - 4, 4);
      for (let at = 0; at < runCount; at++) this.put(runs.lengths[lengthOrder[at]!]!, 3);
      for (let at = 0; at < repeats; at++) {
        const symbol = this.repeats[at]! & 31, extra = this.repeats[at]! >>> 5;
        this.put(runs.codes[symbol]!, runs.lengths[symbol]!);
        if (symbol > 15) this.put(extra, symbol === 16 ? 2 : symbol === 17 ? 3 : 7);
      }
      this.writeSymbols(literals, distances);
    }
    literals.counts.fill(0);
    distances.counts.fill(0);
    this.count = this.extraBits = 0;
  }

  /** Describe the code lengths of both alphabets with repeats; returns the number of entries. */
  private collectRepeats(literalCount: number, distanceCount: number): number {
    const { repeats, runs: { counts } } = this, total = literalCount + distanceCount;
    const lengthAt = (at: number) =>
      at < literalCount ? this.literals.lengths[at]! : this.distances.lengths[at - literalCount]!;
    let used = 0;
    const add = (symbol: number, extra: number) => {
      counts[symbol]!++;
      repeats[used++] = extra << 5 | symbol;
    };
    counts.fill(0);
    for (let at = 0, end = 0; at < total; at = end) {
      const length = lengthAt(at);
      for (end = at + 1; end < total && lengthAt(end) === length;) end++;
      let left = end - at;
      if (length) {
        add(length, 0);
        for (left--; left >= 3; left -= Math.min(6, left)) add(16, Math.min(6, left) - 3);
      } else {
        for (; left >= 11; left -= Math.min(138, left)) add(18, Math.min(138, left) - 11);
        if (left >= 3) {
          add(17, left - 3);
          left = 0;
        }
      }
      for (; left > 0; left--) add(length, 0);
    }
    return used;
  }

  private writeSymbols(literals: Alphabet, distances: Alphabet): void {
    const { symbols, count, output } = this;
    const { codes, lengths } = literals;
    let { hold, held, used } = this;
    for (let at = 0; at < count; at++) {
      const symbol = symbols[at]!, matched = symbol >>> 16;
      const code = matched ? lengthCodes[matched]! : 0, literal = matched ? 257 + code : symbol;
      hold |= codes[literal]! << held;
      held += lengths[literal]!;
      if (matched) {
        for (; held >= 8; held -= 8, hold >>>= 8) output[used++] = hold;
        hold |= (matched - lengthBase[code]!) << held;
        held += lengthExtra[code]!;
        for (; held >= 8; held -= 8, hold >>>= 8) output[used++] = hold;
        const distance = symbol & 0xffff, far = distanceCode(distance);
        hold |= distances.codes[far]! << held;
        held += distances.lengths[far]!;
        for (; held >= 8; held -= 8, hold >>>= 8) output[used++] = hold;
        hold |= (distance - distanceBase[far]!) << held;
        held += distanceExtra[far]!;
      }
      for (; held >= 8; held -= 8, hold >>>= 8) output[used++] = hold;
    }
    this.hold = hold;
    this.held = held;
    this.used = used;
    this.put(codes[endOfBlock]!, lengths[endOfBlock]!);
  }

  private reserve(bytes: number): void {
    if (this.used + bytes <= this.output.length) return;
    const larger = new Uint8Array(Math.max(this.used + bytes, 2 * this.output.length));
    larger.set(this.output.subarray(0, this.used));
    this.output = larger;
  }
}

function codedBits({ counts }: Alphabet, { lengths }: Alphabet): number {
  let bits = 0;
  for (let symbol = 0; symbol < counts.length; symbol++) bits += counts[symbol]! * lengths[symbol]!;
  return bits;
}

let shared: PageDeflater | undefined;
/** Compress one page. The result is valid until the next call. */
export function deflatePage(bytes: Uint8Array): Uint8Array {
  return (shared ??= new PageDeflater()).deflate(bytes);
}
