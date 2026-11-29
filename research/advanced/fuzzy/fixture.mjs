// Invented rows and labels. This is an algorithm workload, not user relevance data.
export const kinds = ['title', 'alias'];
export const controls = [
  ['coffee', 'Silver coffee kettle', 'gooseneck brewer'],
  ['market', 'Harbor market calendar'],
  ['alice', 'Alice Morgan', 'Allie Morgan'],
  ['alicia', 'Alicia Morgan'],
  ['john', 'John Ellis'],
  ['jon', 'Jon Ellis'],
  ['li', 'Li'],
  ['lu', 'Lu'],
  ['repeat', 'aaa'],
  ['swap', 'abcd'],
  ['cafe', 'Café lantern'],
  ['emoji', '🪴 planter'],
  ['astral', '🪵b'],
  ['dotted', 'İstanbul'],
  ['sigma', 'ΟΣ'],
  ['sara', 'ตำ'],
  ['water', 'น้ำตาลทรายแดง'],
  ['chair', 'เก้าอี้ไม้พับ'],
  ['light', 'โคมไฟตั้งโต๊ะ'],
  ['mali', 'มะลิ ใจดี'],
  ['niran', 'นิรันดร์ แสงทอง'],
  ['tone', 'กั่'],
  ['short', 'ต้น'],
  ['one', 'a'],
  ['classic', 'CA'],
];

export function rowId(index) {
  return 'row-' + (Math.imul(index + 1, 2654435761) >>> 0).toString(16).padStart(8, '0');
}
const labelIds = new Map(controls.map((row, index) => [row[0], rowId(index)]));
function item(text, label, scope, radius = 1, group = 'curated') {
  return { text, target: label ? labelIds.get(label) : undefined, scope, radius, group };
}
export const queries = [
  item('cofee', 'coffee', 'whole'), item('cofffe', 'coffee', 'whole'),
  item('brewr', 'coffee', 'whole'), item('sliver', 'coffee', 'whole'),
  item('Alic Morgan', 'alice', 'whole'), item('Alice Mrogan', 'alice', 'whole'),
  item('Alixce Morgna', 'alice', 'whole', 2), item('Alicia Morgan', 'alicia', 'whole'),
  item('Jno', 'jon', 'whole'), item('iL', 'li', 'whole'),
  item('Lx', 'li', 'whole'), item('aba', 'repeat', 'whole'),
  item('acbd', 'swap', 'whole'), item('adcb', 'swap', 'whole', 2),
  item('Cafe\u0301', 'cafe', 'whole'), item('Cafè', 'cafe', 'whole'),
  item('🪴 plnter', 'emoji', 'whole'), item('🪴b', 'astral', 'whole'),
  item('istanbul', 'dotted', 'whole'), item('οσ', 'sigma', 'whole', 0),
  item('ตํา', 'sara', 'whole', 2), item('ก่ั', 'tone', 'whole'),
  item('ตน', 'short', 'whole'), item('มะลิ่', 'mali', 'whole'),
  item('นิรนัดร์', 'niran', 'whole'), item('นรันดร์', 'niran', 'whole'),
  item('Silvr cof', 'coffee', 'prefix'), item('coff', 'coffee', 'prefix'),
  item('Caf', 'cafe', 'prefix'), item('น้ำตลท', 'water', 'prefix'),
  item('คมไฟตั้ง', 'light', 'prefix'), item('fee kettl', 'coffee', 'infix'),
  item('arbor mrket', 'market', 'infix'), item('ทรยแดง', 'water', 'infix'),
  item('ไม้ภับ', 'chair', 'infix'), item('silver coffe', 'coffee', 'multiword'),
  item('cofee silvr', 'coffee', 'multiword', 2),
  item('นรันดร์ แสงท', 'niran', 'multiword'), item('มะลิ ใจด', 'mali', 'multiword'),
  item('blue lamp', undefined, 'multiword'), item('zzqvaxzzz', undefined, 'whole'),
  item('lunar nebula comet', undefined, 'infix'), item('purple absent', undefined, 'prefix'),
  item('a', 'one', 'whole'), item('ABC', 'classic', 'whole', 2, 'osa-dl-distinction'),
];
const objects = ['kettle', 'lantern', 'chair', 'mirror', 'basket', 'table', 'lamp', 'vase'];
const colors = ['amber', 'blue', 'green', 'silver', 'red', 'violet', 'black', 'white'];
const thai = ['โคมไฟ', 'เก้าอี้', 'โต๊ะไม้', 'กระจก', 'ตะกร้า', 'ตู้หนังสือ', 'แจกัน', 'พรม'];
const syllables = ['ba','co','di','fe','gu','ha','ji','ko','lu','ma','ni','po','ra','se','tu','vi'];
function invented(index) {
  let n = (Math.imul(index + 5, 2246822519) >>> 0);
  let value = '';
  for (let i = 0; i < 5; i++) { value += syllables[n % syllables.length]; n >>>= 4; }
  return value;
}
export function makeCorpus(count) {
  const rows = [];
  for (const [, title, alias] of controls) {
    const names = [{ kind: 'title', text: title }];
    if (alias) names.push({ kind: 'alias', text: alias });
    rows.push({ id: rowId(rows.length), names });
  }
  for (let index = rows.length; index < count; index++) {
    const unique = invented(index);
    rows.push({
      id: rowId(index),
      names: [
        { kind: 'title', text: colors[(index >>> 3) % colors.length] + ' ' + objects[index % objects.length] + ' ' + unique },
        { kind: 'alias', text: thai[index % thai.length] + ' รุ่น ' + (index % 997) },
      ],
    });
  }
  return rows;
}

export function generatedQueries(rows, count = 24) {
  const output = [];
  for (let i = 0; i < count; i++) {
    const row = rows[controls.length + (Math.imul(i + 19, 7919) >>> 0) % (rows.length - controls.length)];
    const word = row.names[0].text.split(' ').at(-1);
    const points = Array.from(word), position = (i * 7) % points.length;
    const method = i % 4;
    let text;
    if (method === 0) text = points.slice(0, position).concat(points.slice(position + 1)).join('');
    if (method === 1) text = points.slice(0, position).concat('x', points.slice(position)).join('');
    if (method === 2) text = points.slice(0, position).concat('z', points.slice(position + 1)).join('');
    if (method === 3) {
      const at = Math.min(position, points.length - 2);
      [points[at], points[at + 1]] = [points[at + 1], points[at]];
      text = points.join('');
    }
    output.push({ text, target: row.id, scope: 'whole', radius: 1, group: 'generated-' + method });
  }
  for (let i = 0; i < 8; i++) {
    const row = rows[controls.length + (Math.imul(i + 71, 3571) >>> 0) % (rows.length - controls.length)];
    const points = Array.from(row.names[0].text);
    points.splice(points.length - 3, 1);
    if (i % 2) points.splice(2, 0, 'x');
    output.push({ text: points.join(''), target: row.id, scope: 'whole', radius: i % 2 ? 2 : 1, group: 'generated-full-name' });
  }
  for (const item of queries.slice(0, 14)) output.push({ ...item, radius: 'adaptive', group: 'adaptive-policy' });
  return output;
}
