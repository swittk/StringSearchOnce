import {TermPlan} from './term-plan.mjs';
import {createHash} from 'node:crypto';
import {deflateRawSync} from 'node:zlib';

const LIMIT = 0xffffffff;
function verify(ok) {
  if (!ok) throw new RangeError('Packet term coverage or workspace bound exceeded');
}
class Column {
  constructor(size) {
    this.data = Buffer.allocUnsafeSlow(size);
    this.at = 0;
  }
  bytes(b, start = 0) {
    verify(this.at + b.length - start <= this.data.length);
    this.at += b.copy(this.data, this.at, start);
  }
  word(x) { this.at = this.data.writeUInt32LE(x, this.at); }
  offset(x, width) {
    if (width === 4) this.word(x);
    else { this.word(x >>> 0); this.word(Math.floor(x / 4294967296)); }
  }
  integer(x) {
    do {
      this.at = this.data.writeUInt8((x & 127) | (x >= 128 ? 128 : 0), this.at);
      x >>>= 7;
    } while (x);
  }
  view() { return this.data.subarray(0, this.at); }
}

// Read native keys separately so no callback can invalidate a borrowed lexicon page.
export async function writePacketTerms({inheritFrequencies, inputs, source, proof, check, write, plan, offsetBytes = 4}) {
  // At most 16 groups per page. Each starts with the part of the current
  // 32-term short frame preceding this group, even across page boundaries.
  const prefix = inheritFrequencies ? Buffer.alloc(32) : undefined;
  const extra = prefix ? 16 * 31 : 0;
  const pageBytes = plan.maximum + extra, fenceBytes = plan.fenceBytes;
  verify(pageBytes <= LIMIT && fenceBytes <= LIMIT);
  const measured = new TermPlan();
  const index = new Column((4 + offsetBytes) * (plan.pages + 1));
  const keys = new Column(fenceBytes), marks = new Column(4 + 17 * 24);
  const fences = new Column(pageBytes), widths = new Column(40960);
  const tails = new Column(pageBytes), frequencies = new Column(4096 * 13 + extra);
  const termHash = createHash('sha256'), lexHash = createHash('sha256');
  let prior = Buffer.alloc(0), previous, ordinal = 0, size = 0, next = 0, blocks = 0, shorts = 0;
  let maximum = 0, pages = 0, rows = 0;
  function mark() {
    marks.word(fences.at); marks.word(widths.at); marks.word(tails.at);
    marks.word(frequencies.at); marks.word(blocks); marks.word(shorts);
  }
  function flush() {
    mark();
    marks.data.writeUInt32LE(rows, 0);
    const sections = [marks.view(), fences.view(), widths.view(), tails.view(), frequencies.view()];
    const length = sections.reduce((n, b) => n + b.length, 0);
    verify(length <= pageBytes);
    const compressed = deflateRawSync(Buffer.concat(sections, length), {level: 9});
    maximum = Math.max(maximum, length);
    size += compressed.length;
    verify(Number.isSafeInteger(size) && (offsetBytes === 8 || size <= LIMIT));
    write('metadata.pages', compressed);
    pages++; rows = marks.at = fences.at = widths.at = tails.at = frequencies.at = 0;
  }
  for (let i = 0; i < source.lexiconPages; i++) {
    check();
    const leaf = inputs.read('nativeLexicon', i * 8192, 8192);
    lexHash.update(leaf);
    if (ordinal === source.vocabulary) { verify(leaf.readUInt32LE(0) === 1); continue; }
    const count = leaf.readUInt32LE(4);
    verify(!leaf.readUInt32LE(0) && count === Math.min(170, source.vocabulary - ordinal));
    for (let j = 0; j < count; j++, ordinal++) {
      const at = 16 + j * 48, n = leaf.readUInt32LE(at + 8), df = leaf.readUInt32LE(at + 12);
      const nb = Math.ceil(df / 256);
      verify(n && n <= pageBytes && next === leaf.readDoubleLE(at) && df && df <= source.documents &&
        blocks === leaf.readUInt32LE(at + 16) && nb === leaf.readUInt32LE(at + 20));
      if (measured.add(n, df) && rows) flush();
      const key = Buffer.allocUnsafeSlow(n);
      for (let j = 0; j < n; j += inputs.maximumReadBytes) {
        check();
        inputs.read('nativeTerms', next + j, Math.min(inputs.maximumReadBytes, n - j)).copy(key, j);
      }
      termHash.update(key);
      next += n;
      const token = key.toString('utf8');
      verify((previous === undefined || token > previous) && Buffer.from(token).equals(key));
      previous = token;
      if (!rows) {
        index.word(keys.at); index.offset(size, offsetBytes); keys.bytes(key);
        marks.word(0);
      }
      let common = 0;
      if (rows % 256 === 0) {
        mark(); fences.bytes(key);
        if (prefix) frequencies.bytes(prefix.subarray(0, shorts % 32));
      } else while (common < prior.length && common < n && prior[common] === key[common]) common++;
      widths.integer(common); widths.integer(n - common); tails.bytes(key, common);
      frequencies.integer(df - 1);
      if (nb > 1) frequencies.bytes(leaf.subarray(at + 24, at + 32));
      else {
        if (prefix) prefix[shorts % 32] = df - 1;
        shorts++;
      }
      blocks += nb;
      prior = key;
      rows++;
    }
    if ((i & 15) === 15) await new Promise(resolve => setImmediate(resolve));
  }
  check();
  verify(next === source.termBytes && blocks === source.blocks && ordinal === source.vocabulary &&
    lexHash.digest('hex') === proof.sourceFiles['lexicon.bin'].sha256 &&
    termHash.digest('hex') === proof.sourceFiles['terms.bin'].sha256);
  if (rows) flush();
  verify(pages === plan.pages && keys.at === fenceBytes);
  index.word(keys.at); index.offset(size, offsetBytes);
  write('metadata.offsets', index.view());
  write('metadata.offsets', keys.view());
  return {pages, maximum, stride: 256};
}
