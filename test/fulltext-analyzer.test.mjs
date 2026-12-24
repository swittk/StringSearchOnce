import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzerProfile, compileAnalyzer, compileBatchAnalyzer, fold } from '../src/fulltext/runtime/analyzer.mjs';

test('direct words and separators keep every Intl.Segmenter boundary', () => {
  const profile = analyzerProfile(), analyze = compileAnalyzer(profile);
  const segmenter = new Intl.Segmenter(profile.resolvedLocale, { granularity: 'word' });
  const check = text => assert.deepEqual(analyze(text),
    Array.from(segmenter.segment(fold(text))).filter(part => part.isWordLike).map(part => part.segment), JSON.stringify(text));
  for (const text of ['', "Don't stop.now 3.14,15; 1,000 a.b.c. x_y _z :a: a:b", 'end. Next\r\n\tline "quoted" (a)-b/c',
    'a \u0301b a\u0301 a.\u0301b a.é é.a', 'ภาษาไทย test ทดสอบ', '漢字 abc かな', 'שלום"א "x"', 'a\u200db a \u200d b a\u00adb'])
    check(text);
  // Every boundary rule looks at only a few neighbors, so mix short strings.
  const parts = [...'aZ19 .,;:\'_-"()\n\r\t\0@$éñกนำ漢中カアא한ợعक😀。、「」\u3000', '\u0301', '\u200d', '\u00ad', '\u0610', '\uff9e', '\u2019', '\u00b7',
    ...'яσپß각÷ـ،٣ʼ', '\u1100', '\u11a8', '\u093e'];
  const mixed = [];
  let seed = 7;
  for (let i = 0; i < 20000; i++) {
    let text = '';
    for (let j = i % 9; j >= 0; j--) {
      seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
      text += parts[(seed >>> 8) % parts.length];
    }
    check(text); mixed.push(text);
  }
  // Every letter which is read directly, alone and next to other kinds.
  for (const [from, to] of [[0xdf, 0x24f], [0x3ac, 0x3ce], [0x430, 0x481], [0x620, 0x64a], [0x671, 0x6d3], [0xac00, 0xad00]])
    for (let code = from; code <= to; code++) {
      const letter = String.fromCharCode(code);
      check(`${letter} ${letter}${letter} a${letter}b 1${letter}2 ${letter}.${letter}, ${letter}:${letter}한 ${letter}中`);
    }
  // Texts that share one segmenter keep their own boundaries.
  assert.deepEqual(compileBatchAnalyzer(profile)(mixed), mixed.map(analyze));
});
