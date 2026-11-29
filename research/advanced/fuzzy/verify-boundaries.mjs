import assert from 'node:assert/strict';
import { dictionaryFrom, buildDeletes, deleteLookup, deletionKeys, buildTrie, trieLookup } from './dictionary.mjs';
import { oracleDistance, prepareQuery, fold } from './model.mjs';
import { statsFor, gramThreshold } from './native.mjs';
import { postingGrams } from '../../../dist/index.js';

// Generated edits concentrate on both sides of the truncated deletion prefix.
// Supplementary characters, combining marks and UTF-16 upper fences are included.
let seed=2387413;
function rand(n){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed/4294967296*n);}
const alphabet=['a','b','c','ก','ิ','่','🪴','🪵','\uffff','\u{103ff}','\u{10400}','\u{10ffff}'];
const words=['abcdefghi','aaaaabaaaa','abcd🪴🪵efgh','กิ่กุ๊ก่กิ','ab\uffffcd\u{10ffff}xy','𐐀𐐁abcdef'];
for(let k=0;k<58;k++){let s='';for(let n=6+rand(8);n>0;n--)s+=alphabet[rand(alphabet.length)];words.push(s);}
const rows=words.map((text,i)=>({id:String(i).padStart(4,'0'),names:[{kind:'title',text}]}));
const dictionary=dictionaryFrom(rows,['title']), deletes=buildDeletes(dictionary,2,7), trie=buildTrie(dictionary);
const byText=new Map(dictionary.map((entry,id)=>[entry.text,id]));
function mutate(text,operation,where){
 const a=Array.from(text),i=Math.min(where,a.length);
 if(operation===0)return a.slice(0,i).concat(alphabet[rand(alphabet.length)],a.slice(i)).join('');
 if(operation===1)return a.slice(0,i).concat(a.slice(i+1)).join('');
 if(operation===2)return a.slice(0,i).concat(alphabet[rand(alphabet.length)],a.slice(i+1)).join('');
 if(i+1>=a.length)return text;
 return a.slice(0,i).concat(a[i+1],a[i],a.slice(i+2)).join('');
}
let attempted=0,recall=0,gramBounds=0,canonicalExcluded=0;
const queryTexts=[];
for(const word of words){
 for(const radius of [1,2])for(let n=0;n<24;n++){
  let query=word;
  for(let edit=0;edit<radius;edit++)query=mutate(query,rand(4),n<12?[0,5,6,7,8,Array.from(query).length-1][n%6]:rand(Array.from(query).length+1));
  query=fold(query);const target=fold(word);attempted++;
  if(oracleDistance(query,target,radius,'whole',true)>radius){canonicalExcluded++;continue;}
  const qkeys=deletionKeys(query,radius,7),tkeys=deletionKeys(target,2,7);
  assert([...qkeys].some(key=>tkeys.has(key)),JSON.stringify({query,target,radius}));
  const found=deleteLookup(dictionary,deletes,prepareQuery(query,{radius}),statsFor(),{});
  assert(found.includes(byText.get(target)),JSON.stringify({query,target,radius,found}));
  recall++;
  for(const width of [2,3]){
   const plan=gramThreshold(query,radius,width,true),targetGrams=new Set(postingGrams(target,width));
   const overlap=plan.keys.filter(key=>targetGrams.has(key)).length;
   assert(overlap>=Math.max(0,plan.threshold),JSON.stringify({query,target,width,overlap,plan}));
   gramBounds++;
  }
  if(n===0)queryTexts.push({query,radius});
 }
}
let trieComparisons=0;
for(const item of queryTexts.slice(0,32)){
 for(const scope of ['whole','prefix'])for(const transpose of [false,true]){
  const query=prepareQuery(item.query,{radius:item.radius,scope,transpose});
  const actual=trieLookup(trie,query,statsFor(),{}).sort((a,b)=>a-b),expected=[];
  for(let id=0;id<dictionary.length;id++)
   if(oracleDistance(query.text,dictionary[id].text,query.radius,scope,transpose)<=query.radius)expected.push(id);
  assert.deepEqual(actual,expected,JSON.stringify({query,scope,transpose}));trieComparisons++;
 }
}
console.log(JSON.stringify({passed:true,seed:2387413,words:words.length,attempted,recall,canonicalExcluded,gramBounds,trieComparisons}));
