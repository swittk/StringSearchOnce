import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [basePath, candidatePath, fixturePath, outputDir, countArg='100000', profile='catalog'] = process.argv.slice(2);
const base = await import(pathToFileURL(resolve(basePath)));
const candidate = await import(pathToFileURL(resolve(candidatePath)));
const fixture = await import(pathToFileURL(resolve(fixturePath)));
const count=Number(countArg), kinds=['title','alias','tag'];
let rows=[];
function token(n){let x=(n+1)>>>0, text='';for(let i=0;i<9;i++){x=(Math.imul(x,1664525)+1013904223)>>>0;text+=String.fromCharCode(97+x%26);}return text+n.toString(36);}
if(profile==='catalog') rows=fixture.makeDocuments(count);
else for(let i=0;i<count;i++) rows.push({id:'item-'+String(i).padStart(8,'0'),names:[
 {kind:'title',text:'Silver '+token(i)+' coffee grinder'},
 {kind:'alias',text:'โคมไฟ '+token(i+count)+' รุ่น '+i%43},
 {kind:'tag',text:'category '+i%37+(i%307===0?' 🪴':'')}
]});
const byId=new Map();for(const row of rows)byId.set(row.id,row);
const queries=profile==='catalog'?fixture.queries.map(text=>({text})): [
 {text:'Silver'},{text:'coffee grinder'},{text:'grinder'},{text:token(25)},
 {text:rows[25].names[0].text},{text:token(25).slice(0,6)},{text:token(25).slice(2,7)},
 {text:'โคมไฟ'},{text:'รุ่น 42'},{text:'category 17'},{text:'notpresentabcdefgh'},
 {text:'🪴'},{text:'s'},{text:'Silver',caseSensitive:true},{text:'silver',caseSensitive:true}
];
await mkdir(outputDir,{recursive:true});
const generation='ordinary-qualification-'+profile+'-'+count;
let started=performance.now();
const built=base.buildPostingGeneration(rows,{generation,kinds});
const baselineBuildMs=performance.now()-started;
started=performance.now();
let other=candidate.buildPostingGeneration(rows,{generation,kinds});
const candidateBuildMs=performance.now()-started;
assert.deepEqual(other.manifest,built.manifest);
let pageBytes=0;const pagesHash=createHash('sha256');
for(const [kind,pages] of built.pages){
 const theirs=other.pages.get(kind);assert.equal(theirs.length,pages.length);
 for(let i=0;i<pages.length;i++){
  assert.deepEqual(theirs[i],pages[i]);pageBytes+=pages[i].length;pagesHash.update(pages[i]);
  await writeFile(join(outputDir,kind+'-'+i+'.bin'),pages[i]);
 }
}
other=null;global.gc?.();
const samples=[];
function make(module,adapter){
 const io={calls:0,pages:0,bytes:0,sourceCalls:0,sourceRows:0};
 const reader=new module.PostingReader(built.manifest,{async readPages(gen,kind,ids){
  assert.equal(gen,generation);const answer=new Map();io.calls++;
  for(const id of ids){const bytes=adapter==='file'?await readFile(join(outputDir,kind+'-'+id+'.bin')):built.pages.get(kind)[id];answer.set(id,bytes);io.pages++;io.bytes+=bytes.length;}
  return answer;
 }});
 return {io,reader};
}
async function search(state,query){
 return state.reader.search({...query,limit:10,async fetchSources(ids){
  state.io.sourceCalls++;state.io.sourceRows+=ids.length;const values=[];
  for(const id of ids){const row=byId.get(id);if(row)values.push(row);}return values;
 },getId:row=>row.id,getNames:row=>row.names});
}
function hits(result){const values=[];for(const h of result.results)values.push([h.object.id,h.stage,h.kind]);return {coverage:result.coverage,results:values};}
for(const adapter of ['memory','file']){
 for(let trial=0;trial<5;trial++){
  for(const temperature of ['fresh','warm']){
   const states=[make(base,adapter),make(candidate,adapter)];
   if(temperature==='warm') for(const state of states)for(const query of queries){
    try{await search(state,query);}catch(error){if(!/^POSTING_(SOURCE_CANDIDATE_LIMIT|CURSOR_LIMIT|MATCHED_TERM_LIMIT)$/.test(error.message))throw error;}
   }
   const reps=temperature==='warm'?10:2;
   for(let repetition=0;repetition<reps;repetition++)for(let qi=0;qi<queries.length;qi++){
    const order=(trial+repetition+qi)%2?[1,0]:[0,1],pair=[];
    for(const side of order){
     const state=temperature==='fresh'?make(side===0?base:candidate,adapter):states[side];
     const before={...state.io},at=performance.now();
     let result, failed;
     try { result=await search(state,queries[qi]); } catch(error) {
      if(!/^POSTING_(SOURCE_CANDIDATE_LIMIT|CURSOR_LIMIT|MATCHED_TERM_LIMIT)$/.test(error.message))throw error;
      failed=error.message;
     }
     const ms=performance.now()-at;
     const io={};for(const key of Object.keys(before))io[key]=state.io[key]-before[key];
     pair[side]={result:failed?{error:failed}:hits(result),io,cursorSteps:result?.cursorSteps};
     samples.push({adapter,temperature,trial,repetition,query:queries[qi],side:side===0?'baseline':'candidate',ms,io,cursorSteps:result?.cursorSteps,error:failed});
    }
    assert.deepEqual(pair[1],pair[0]);
   }
  }
 }
}
function percentile(values,p){const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.ceil(p*sorted.length)-1];}
const summaries=[],perQuery=[];
for(const adapter of ['memory','file'])for(const temperature of ['fresh','warm'])for(const side of ['baseline','candidate']){
 const selected=samples.filter(s=>s.adapter===adapter&&s.temperature===temperature&&s.side===side);
 summaries.push({adapter,temperature,side,samples:selected.length,p50Ms:percentile(selected.map(s=>s.ms),.5),p95Ms:percentile(selected.map(s=>s.ms),.95)});
 for(const query of queries){
  const values=selected.filter(s=>JSON.stringify(s.query)===JSON.stringify(query));
  perQuery.push({adapter,temperature,side,query,samples:values.length,p50Ms:percentile(values.map(s=>s.ms),.5),p95Ms:percentile(values.map(s=>s.ms),.95)});
 }
}
const report={passed:true,node:process.version,icu:process.versions.icu,count,profile,sourceAdapter:'resident Map',freshDefinition:'Fresh library reader; OS caches retained',baselineBuildMs,candidateBuildMs,ordinaryPagesByteIdentical:true,pageBytes,pageSha256:pagesHash.digest('hex'),summaries,perQuery,samples};
console.log(JSON.stringify(report,null,2));
