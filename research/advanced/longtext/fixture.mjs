// Generated prose with varied length, vocabulary, language and rare sentinels.
const nouns = ['harbor','forest','garden','library','workshop','river','station','museum','mountain','orchard','village','laboratory','market','meadow','observatory','coast'];
const verbs = ['records','compares','describes','measures','reviews','collects','examines','maps'];
const things = ['weather patterns','green glass','ancient maps','wooden bridges','water quality','summer flowers','copper vessels','blue lanterns'];
const thai = ['ห้องสมุดเก็บหนังสือและแผนที่เก่า','สวนมีต้นไม้และดอกไม้หลายชนิด','นักวิจัยตรวจสอบคุณภาพน้ำในแม่น้ำ','ผู้เดินทางบันทึกเรื่องราวของหมู่บ้าน','ตลาดมีอาหารและผลไม้ตามฤดูกาล','พิพิธภัณฑ์จัดแสดงเครื่องมือโบราณ','ภูเขามีป่าไม้และสัตว์หลายชนิด','สถานีเก็บข้อมูลอุณหภูมิทุกวัน'];
function random(seed) { let x=seed>>>0; return () => {x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)/4294967296;}; }
export function makeDocuments(count=10000, target=1024) {
  const rows=[];
  for(let i=0;i<count;i++) {
    const rand=random(i+4099), paragraphs=[];
    const pick=list=>list[Math.floor(rand()*list.length)];
    let points=0;
    const desired=target*(.6+rand()*.8);
    while(points<desired) {
      let text='';
      for(let j=0;j<4;j++) {
        text += i%3===1 || (i%3===2&&j%2===1)
          ? pick(thai)+' หมายเลข '+Math.floor(rand()*503)+'. '
          : 'The '+pick(nouns)+' '+pick(verbs)+' '+pick(things)+' near sector '+Math.floor(rand()*503)+'. ';
      }
      paragraphs.push(text.trim());points+=text.length;
    }
    let body=paragraphs.join('\n\n');
    if(i%997===13) body+=' Rare specimen quartzdragon-'+i.toString(36)+'.';
    if(i%701===17) body+=' สัญลักษณ์หายากสายรุ้งพิเศษ'+i.toString(36);
    if(i%89===2) body+=' ababa consecutive repeated pattern.';
    if(i%113===3) body+=' abax---babay separated grams, no complete pattern.';
    if(i%191===4) body+=' Café cafe\u0301 🪴 and 👩🏽‍💻.';
    rows.push({id:'doc-'+String(i).padStart(8,'0'),body});
  }
  return rows;
}
export function queryCases(rows) {
  const out=[
    {text:'forest',kind:'common-en'},
    {text:'คุณภาพน้ำ',kind:'common-th'},
    {text:'quartzdragon',kind:'rare-en'},
    {text:'สายรุ้งพิเศษ',kind:'rare-th'},
    {text:'green glass',kind:'phrase'},
    {text:'ababa',kind:'repeated-grams'},
    {text:'abacaba',kind:'shared-grams-negative'},
    {text:'sector 499',kind:'common-prefix'},
    {text:'zzneverpresentzz',kind:'absent'},
    {text:'🪴',kind:'symbol'},
    {text:'fe\u0301',kind:'canonical-substring'},
    {text:'ริ',kind:'two-codepoints'},
  ];
  const row=rows[Math.floor(rows.length*.8)];
  const points=Array.from(row.body);
  out.push({text:points.slice(238,278).join(''),kind:'window-boundary'});
  out.push({text:points.slice(478,558).join(''),kind:'long-overlap-fallback'});
  const boundary=row.body.indexOf('\n\n');
  if(boundary>=0)out.push({text:row.body.slice(boundary-12,boundary+22),kind:'paragraph-boundary'});
  const late=rows[rows.length-1];
  out.push({text:late.body.slice(-55),kind:'late-document'});
  return out;
}
