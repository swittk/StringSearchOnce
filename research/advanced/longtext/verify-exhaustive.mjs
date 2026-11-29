import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGramIndex, GramReader, normalize } from './gram-index.mjs';
import { firstLiteralCover } from '../unicode/profiles.mjs';

const directory=await mkdtemp(join(tmpdir(),'search-gram-oracle-'));
const rows=[];
for(let length=0;length<=9;length++)for(let bits=0;bits<2**length;bits++){
  let text='';for(let i=0;i<length;i++)text+=(bits>>i)&1?'a':'b';
  rows.push({id:'row-'+String(rows.length).padStart(6,'0'),body:text});
}
let seed=32771;
const alphabet=['a','b',' ','ก','ิ','🪴','É','Σ'];
const next=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return seed>>>0;};
for(let i=0;i<200;i++){
  let text='';for(let j=0;j<8+next()%20;j++)text+=alphabet[next()%alphabet.length];
  rows.push({id:'row-'+String(rows.length).padStart(6,'0'),body:text});
}
const queries=new Set(['','ก','กิ','🪴','a b','é','σ']);
for(let length=1;length<=5;length++)for(let bits=0;bits<2**length;bits++){
  let text='';for(let i=0;i<length;i++)text+=(bits>>i)&1?'a':'b';queries.add(text);
}
for(const row of rows.slice(-100)){
  const points=Array.from(normalize(row.body));
  queries.add(points.slice(1,5).join(''));queries.add(points.slice(4,7).join(''));
}
const byId=new Map(rows.map(row=>[row.id,row]));
let searches=0,covers=0;
try{
  for(const positional of [false,true]){
    const path=join(directory,positional?'positions':'grams');
    await buildGramIndex(rows,path,{positional,chunkDocuments:23});
    const reader=await GramReader.open(path,{cacheBytes:8192});
    for(const text of queries){
      const query=normalize(text),expected=query?rows.filter(row=>normalize(row.body).includes(query)):[];
      const result=await reader.search(text,{fetchSource:async id=>byId.get(id),limit:rows.length,maxCandidates:100000});
      assert.equal(result.stats.complete,true);
      assert.deepEqual(result.results.map(row=>row.id),expected.map(row=>row.id));
      const limited=await reader.search(text,{fetchSource:async id=>byId.get(id),limit:10,maxCandidates:100000});
      assert.deepEqual(limited.results.map(row=>row.id),expected.slice(0,10).map(row=>row.id));
      searches+=2;
    }
    await reader.close();
  }
  for(const [source,query,wanted] of [
    ['prefix Cafe\u0301 suffix','café','Cafe\u0301'],
    ['prefix 👩🏽‍💻 suffix','🏽','👩🏽‍💻'],
    ['prefix กิ่ suffix','ิ','กิ่'],
    ['AAA İ ZZZ','i','İ'],
  ]){
    const cover=firstLiteralCover(source,query);
    assert.equal(source.slice(cover.start,cover.end),wanted);
    covers++;
  }
  console.log(JSON.stringify({passed:true,documents:rows.length,queries:queries.size,searches,covers,
    node:process.version,unicode:process.versions.unicode},null,2));
}finally{await rm(directory,{recursive:true});}
