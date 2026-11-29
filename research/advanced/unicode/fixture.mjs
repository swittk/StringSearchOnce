// Hand-authored equivalences and distinctions; not mined user records.
export const equivalentPairs = [
  { label: 'Latin composed accent', a: 'Café', b: 'Cafe\u0301', expected: ['strict', 'latin-accent', 'thai-sara-am', 'compatibility', 'drop-marks'] },
  { label: 'Canonical mark order', a: 'q\u0307\u0323', b: 'q\u0323\u0307', expected: ['strict', 'latin-accent', 'thai-sara-am', 'compatibility', 'drop-marks'] },
  { label: 'Hangul composition', a: '각', b: '\u1100\u1161\u11a8', expected: ['strict', 'latin-accent', 'thai-sara-am', 'compatibility', 'drop-marks'] },
  { label: 'Final sigma fold', a: 'ΟΣ', b: 'οσ', expected: ['strict', 'latin-accent', 'thai-sara-am', 'compatibility', 'drop-marks'] },
  { label: 'Optional Latin accent', a: 'café', b: 'cafe', expected: ['latin-accent', 'drop-marks'] },
  { label: 'Thai sara am', a: 'ตำ', b: 'ต\u0e4d\u0e32', expected: ['thai-sara-am', 'compatibility'] },
  { label: 'Thai sara am with tone', a: 'น้ำ', b: 'น\u0e4d\u0e49\u0e32', expected: ['thai-sara-am'] },
  { label: 'Alternate decomposed sara am tone order', a: 'น\u0e49\u0e4d\u0e32', b: 'น\u0e4d\u0e49\u0e32', expected: ['thai-sara-am', 'drop-marks'] },
  { label: 'Fullwidth Latin compatibility', a: 'ＡＢＣ', b: 'ABC', expected: ['compatibility'] },
  { label: 'Ligature compatibility', a: 'oﬃce', b: 'office', expected: ['compatibility'] },
  { label: 'Halfwidth voiced kana compatibility', a: 'ｶﾞ', b: 'ガ', expected: ['compatibility'] },
];

export const distinctionPairs = [
  { label: 'Thai tone', a: 'ปา', b: 'ป่า' },
  { label: 'Thai vowel', a: 'กน', b: 'กิน' },
  { label: 'Thai different tone', a: 'ขาว', b: 'ข่าว' },
  { label: 'Thai non-sara-am mark order', a: 'ก\u0e48\u0e4d', b: 'ก\u0e4d\u0e48' },
  { label: 'Turkish dotted I', a: 'İ', b: 'I' },
  { label: 'Latin accent distinction', a: 'résumé', b: 'resume' },
  { label: 'German sharp s', a: 'Straße', b: 'STRASSE' },
  { label: 'Subscript', a: 'H₂O', b: 'H2O' },
  { label: 'Superscript', a: 'm²', b: 'm2' },
  { label: 'Circled numeral', a: '①', b: '1' },
  { label: 'Emoji modifier', a: '👩🏽', b: '👩' },
  { label: 'Emoji variation selector', a: '❤', b: '❤️' },
  { label: 'ZWJ sequence', a: '👩‍💻', b: '👩💻' },
];

export const editPairs = [
  { label: 'ASCII transpose', a: 'abcd', b: 'acbd' },
  { label: 'Thai tone deletion', a: 'ป่า', b: 'ปา' },
  { label: 'Thai vowel substitution', a: 'กิน', b: 'กุน' },
  { label: 'Three changes within one Thai cluster', a: 'กิ่', b: 'ขู๊' },
  { label: 'Emoji sequence deletion', a: 'x👩🏽‍💻y', b: 'xy' },
  { label: 'Emoji modifier deletion', a: 'x👩🏽y', b: 'x👩y' },
  { label: 'Dotted I deletion', a: 'İx', b: 'ix' },
  { label: 'Supplementary substitution', a: 'x𐐀y', b: 'x𐐁y' },
  { label: 'Canonical equality', a: 'Cafe\u0301', b: 'Café' },
  { label: 'Thai sara am representation', a: 'ตำ', b: 'ต\u0e4d\u0e32' },
];

export const sourceExamples = [
  '  Cafe\u0301 👩🏽‍💻 น้ำ  ',
  'ΟΣ ος οσ İ i\u0307 I',
  'กำ ก\u0e4dา น้\u0e4dา น\u0e4d้า',
  '각 \u1100\u1161\u11a8 xㄱㅏy',
  'oﬃce ＡＢＣ ｶﾞ ① H₂O',
  'q\u0307\u0323 a\u0301\u0327',
  '👩🏽‍💻 🇹🇭 ❤️ 🪴 𐐀',
  'สมชาย กินยาหลังอาหาร ตรวจติดตามอาการ',
];

export function corpus(count) {
  const rows = [];
  for (let i = 0; i < count; i++)
    rows.push(sourceExamples[i % sourceExamples.length] + ' entry ' + i.toString(36));
  return rows;
}
