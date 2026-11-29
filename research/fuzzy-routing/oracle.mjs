// Independent qualification helpers. No production edit recurrence is imported.
import assert from 'node:assert/strict';

export function normalize(text, caseSensitive = false) {
  const canonical = text.normalize('NFC');
  return (caseSensitive ? canonical : canonical.toLowerCase().replace(/\u03c2/g, '\u03c3'))
    .normalize('NFC').trim();
}

export function editDistance(left, right, transpose = true) {
  const a = typeof left === 'string' ? Array.from(left) : left;
  const b = typeof right === 'string' ? Array.from(right) : right;
  const memo = new Map();
  function solve(i, j) {
    if (i === 0) return j;
    if (j === 0) return i;
    const key = i + ',' + j;
    if (memo.has(key)) return memo.get(key);
    let value = Math.min(solve(i - 1, j) + 1, solve(i, j - 1) + 1,
      solve(i - 1, j - 1) + Number(a[i - 1] !== b[j - 1]));
    if (transpose && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
      value = Math.min(value, solve(i - 2, j - 2) + 1);
    memo.set(key, value); return value;
  }
  return solve(a.length, b.length);
}

export function windowDistance(query, source, scope = 'whole', transpose = true) {
  const a = Array.from(query), b = Array.from(source);
  if (scope === 'whole') return editDistance(a, b, transpose);
  let best = Infinity;
  const lastStart = scope === 'prefix' ? 0 : b.length;
  for (let start = 0; start <= lastStart; start++)
    for (let end = start; end <= b.length; end++)
      best = Math.min(best, editDistance(a, b.slice(start, end), transpose));
  return best;
}

export function namesFor(row, kinds, caseSensitive = false) {
  return row.names.filter(name => kinds.includes(name.kind)).map(name => {
    const text = normalize(name.text, caseSensitive);
    return { text, kind: kinds.indexOf(name.kind), words: text.split(/\s+/u).filter(Boolean) };
  });
}

export function minimumEditCost(row, text, {
  kinds = ['title', 'alias'], caseSensitive = false, transpose = true,
  scope = 'whole', lastPrefix = true,
} = {}) {
  const query = normalize(text, caseSensitive), names = namesFor(row, kinds, caseSensitive);
  if (scope === 'multiword') {
    const queryWords = query.split(/\s+/u).filter(Boolean), tokens = names.flatMap(name => name.words);
    let total = 0;
    for (let i = 0; i < queryWords.length; i++) {
      let best = Infinity;
      for (const token of tokens) best = Math.min(best, windowDistance(queryWords[i], token,
        lastPrefix && i === queryWords.length - 1 ? 'prefix' : 'whole', transpose));
      total += best;
    }
    return total;
  }
  let best = Infinity;
  for (const name of names) {
    best = Math.min(best, windowDistance(query, name.text, scope, transpose));
    for (const token of name.words)
      best = Math.min(best, windowDistance(query, token, scope === 'infix' ? 'whole' : scope, transpose));
  }
  return best;
}

export function shortWords(alphabet = ['a', 'b'], maximum = 3) {
  const all = ['']; let frontier = [''];
  for (let length = 1; length <= maximum; length++) {
    frontier = frontier.flatMap(word => alphabet.map(point => word + point));
    all.push(...frontier);
  }
  return all;
}

export function fixture() {
  const cases = [
    ['coffee', 'cofee'], ['red coffee', 'coffee red'], ['blue desk', 'desk blue'],
    ['A', 'a'], ['İ', 'i\u0307'], ['I', 'i'], ['a', 'á'],
    ['café', 'cafe\u0301'], ['Straße', 'STRASSE'], ['ΟΣ', 'οσ'],
    ['ΟΣΑ', 'οσα'], ['ค่า', 'คา่'], ['กำ', 'ก\u0e4dา'],
    ['😀b', 'b😀'], ['👩🏽‍💻', '👩‍💻'], ['e\u0301', 'é'],
    ['CA', 'ABC'], ['ab cd', 'cd ab'], ['aa aa', 'aa'],
    ['x\0y', 'x\0z'], ['a\u00a0bc', 'a bc'], ['𐐀x', '𐐨x'],
  ];
  const rows = cases.map(([title, alias], index) => ({
    id: 'row-' + String(index).padStart(3, '0'),
    names: [{ kind: 'title', text: title }, { kind: 'alias', text: alias }],
  }));
  for (const word of shortWords(['a', 'b'], 3).filter(Boolean))
    rows.push({ id: 'word-' + word, names: [{ kind: 'title', text: word }] });
  return rows;
}

export function selfCheck() {
  assert.equal(editDistance('ca', 'ac'), 1);
  assert.equal(editDistance('ca', 'ac', false), 2);
  assert.equal(editDistance('CA', 'ABC'), 3);
  assert.equal(editDistance('😀', ''), 1);
  assert.equal(editDistance('👩🏽‍💻', ''), 4);
  assert.equal(editDistance(normalize('İ', true), normalize('a', true)), 1);
  assert.equal(editDistance(normalize('İ'), normalize('a')), 2);
  assert.equal(editDistance(normalize('cafe\u0301'), normalize('café')), 0);
  assert.equal(windowDistance('a', 'zz', 'prefix'), 1); // Empty prefix is a raw edit window.
  assert.equal(windowDistance('abc', 'zzabczz', 'infix'), 0);
  assert.notEqual(normalize('Straße'), normalize('STRASSE'));
  assert.equal(minimumEditCost({names:[{kind:'title',text:'ab cd'}]},'ac ce',{scope:'multiword',lastPrefix:false}), 2);
  return {passed:true, cases:12, rows:fixture().length};
}

export function scoreRecord(row,text,{kinds=['title','alias'],caseSensitive=false,metric='osa',scope='whole',radius=1,lastWordPrefix=true}={}){
 const query=normalize(text,caseSensitive),transpose=metric==='osa',names=namesFor(row,kinds,caseSensitive);
 const n=Array.from(query).length,limit=radius==='adaptive'?(n<3?0:n<7?1:2):radius;
 if(scope==='multiword'){
  let total=0,kind=Infinity;const words=query.split(/\s+/u).filter(Boolean);
  for(let i=0;i<words.length;i++){
   const choices=names.flatMap(name=>name.words.map(word=>[windowDistance(words[i],word,lastWordPrefix&&i===words.length-1?'prefix':'whole',transpose),name.kind]));
   choices.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);if(!choices.length)return;
   total+=choices[0][0];kind=Math.min(kind,choices[0][1]);
  }return total<=limit?[total,4,kind]:undefined;
 }
 const choices=[];
 for(const name of names){
  choices.push([editDistance(query,name.text,transpose),0,name.kind]);
  for(const word of name.words)choices.push([editDistance(query,word,transpose),1,name.kind]);
  if(scope==='prefix'){
   choices.push([windowDistance(query,name.text,'prefix',transpose),2,name.kind]);
   for(const word of name.words)choices.push([windowDistance(query,word,'prefix',transpose),2,name.kind]);
  }
  if(scope==='infix')choices.push([windowDistance(query,name.text,'infix',transpose),3,name.kind]);
 }
 choices.sort((a,b)=>a[0]-b[0]||a[1]-b[1]||a[2]-b[2]);
 return choices[0]?.[0]<=limit?choices[0]:undefined;
}
