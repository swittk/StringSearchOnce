// Byte-level helpers of the paged run format in delta.mjs.

/** A growable buffer for varints and copied byte ranges. */
export class ByteWriter {
  constructor(size = 1024) { this.raw = Buffer.allocUnsafeSlow(size); this.at = 0; }
  reserve(size) {
    if (this.at + size <= this.raw.length) return;
    const raw = Buffer.allocUnsafeSlow(Math.max(this.at + size, 2 * this.raw.length));
    this.raw.copy(raw, 0, 0, this.at); this.raw = raw;
  }
  integer(value) {
    this.reserve(8);
    const { raw } = this;
    let at = this.at;
    for (; value >= 128; value = Math.floor(value / 128)) raw[at++] = value % 128 + 128;
    raw[at++] = value;
    this.at = at;
  }
  copy(from, start, end) {
    this.reserve(end - start);
    const { raw } = this;
    let at = this.at;
    // Most copied ranges are only a few bytes long.
    if (end - start < 32) for (let i = start; i < end; i++) raw[at++] = from[i];
    else at += from.copy(raw, at, start, end);
    this.at = at;
  }
  text(value) {
    this.reserve(3 * value.length);
    const { raw, at } = this;
    // Short ASCII text costs less here than one native call.
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code >= 128) { this.at = at + raw.write(value, at); return; }
      raw[at + i] = code;
    }
    this.at = at + value.length;
  }
  used() { return this.raw.subarray(0, this.at); }
}

export class ByteReader {
  constructor(raw, at = 0) { this.raw = raw; this.at = at; }
  integer() {
    const { raw } = this;
    let byte = raw[this.at++];
    if (byte < 128) return byte;
    let value = byte - 128, scale = 128;
    for (; (byte = raw[this.at++]) >= 128; scale *= 128) value += (byte - 128) * scale;
    return value + byte * scale;
  }
}

// Terms keep the order of JavaScript strings. It differs from the order of
// UTF-8 bytes only where U+E000 to U+FFFF meet the surrogate pairs above them.
const rank = byte => byte < 0xee ? byte : byte < 0xf0 ? byte + 5 : byte - 2;
/** Compare UTF-8 ranges as strings. */
export function compareTerms(a, from, to, b, start, end) {
  for (; from < to && start < end; from++, start++)
    if (a[from] !== b[start]) return rank(a[from]) - rank(b[start]);
  return (to - from) - (end - start);
}

// One posting's title and body fields. Each has a count and a mask of its
// positions modulo 12. A single occurrence in one field or in both takes one
// byte. Other fields store their count and two mask bytes.
const BOTH = 12, TITLE = 156, GENERAL = 168, BODY_ONLY = 169, TITLE_ONLY = 170;
const residue = mask => 31 - Math.clz32(mask);

export function writeFields(out, title, titleMask, body, bodyMask) {
  if (title <= 1 && body <= 1) {
    out.reserve(1);
    out.raw[out.at++] = !title ? residue(bodyMask) :
      body ? BOTH + 12 * residue(titleMask) + residue(bodyMask) : TITLE + residue(titleMask);
    return;
  }
  out.reserve(1);
  out.raw[out.at++] = title ? body ? GENERAL : TITLE_ONLY : BODY_ONLY;
  if (title) { out.integer(title); mask(out, titleMask); }
  if (body) { out.integer(body); mask(out, bodyMask); }
}
function mask(out, value) {
  out.reserve(2);
  out.raw[out.at++] = value; out.raw[out.at++] = value >>> 8;
}
export function skipFields(input) {
  const { raw } = input, tag = raw[input.at++];
  if (tag < GENERAL) return;
  for (let fields = tag === GENERAL ? 2 : 1; fields; fields--) { input.integer(); input.at += 2; }
}
/** Read one posting's fields into its row of counts and masks. */
export function readFields(input, counts, masks, at) {
  const { raw } = input, tag = raw[input.at++];
  let title = 0, titleMask = 0, body = 0, bodyMask = 0;
  if (tag < BOTH) { body = 1; bodyMask = 1 << tag; }
  else if (tag < TITLE) {
    title = body = 1;
    titleMask = 1 << Math.floor((tag - BOTH) / 12); bodyMask = 1 << (tag - BOTH) % 12;
  } else if (tag < GENERAL) { title = 1; titleMask = 1 << tag - TITLE; }
  else {
    if (tag !== BODY_ONLY) {
      title = input.integer(); titleMask = raw[input.at] | raw[input.at + 1] << 8; input.at += 2;
    }
    if (tag !== TITLE_ONLY) {
      body = input.integer(); bodyMask = raw[input.at] | raw[input.at + 1] << 8; input.at += 2;
    }
  }
  counts[at] = title; counts[at + 1] = body; masks[at] = titleMask; masks[at + 1] = bodyMask;
}
