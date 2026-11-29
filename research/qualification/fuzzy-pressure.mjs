import assert from 'node:assert/strict';
import {performance,monitorEventLoopDelay} from 'node:perf_hooks';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {setTimeout as delay,setImmediate as immediate} from 'node:timers/promises';
const [ordinaryPath,fuzzyPath,mode='plain',countArg='5000',requestsArg='40',intervalArg='5']=process.argv.slice(2);
assert(['plain','idle','active','cold'].includes(mode));
const count=Number(countArg),requestCount=Number(requestsArg),intervalMs=Number(intervalArg);
const ordinaryModule=await import(pathToFileURL(resolve(ordinaryPath))),kinds=['title','alias'];
function token(i){let v=(i+1)>>>0,text='';for(let j=0;j<9;j++){v=(Math.imul(v,1664525)+1013904223)>>>0;text+=String.fromCharCode(97+v%26);}return text+i.toString(36);}
const rows=Array.from({length:count},(_,i)=>({id:'row-'+String(i).padStart(8,'0'),names:[
 {kind:'title',text:token(i)+' coffee grinder'},{kind:'alias',text:'โคมไฟ '+token(i+count)+' รุ่น '+i%31}]}));
const byId=new Map(rows.map(row=>[row.id,row]));
const built=ordinaryModule.buildPostingGeneration(rows,{generation:'pressure-'+count,kinds});
const counters=()=>({pageCalls:0,pages:0,bytes:0,sourceCalls:0,sourceIds:0});
const ordinaryIo=counters(),fuzzyIo=counters();
function nativeStore(io){return{async readPages(generation,kind,pages){
 assert.equal(generation,built.manifest.generation);io.pageCalls++;io.pages+=pages.length;const selected=new Map();
 for(const page of pages){const bytes=built.pages.get(kind)[page];io.bytes+=bytes.byteLength;selected.set(page,bytes);}return selected;
}};}
function sourceOptions(io){return{getId:row=>row.id,getNames:row=>row.names,async fetchSources(ids){
 io.sourceCalls++;io.sourceIds+=ids.length;return ids.map(id=>byId.get(id));
}};}
const ordinary=new ordinaryModule.PostingReader(built.manifest,nativeStore(ordinaryIo));
const ordinaryQueries=[{text:token(25)},{text:token(25).slice(0,6)},{text:'coffee grinder'},{text:'โคมไฟ'},{text:'รุ่น 17'},{text:'notpresentabcdefgh'}];
const ordinaryRequest=query=>ordinary.search({...query,...sourceOptions(ordinaryIo),limit:10});
const expected=[];
for(const query of ordinaryQueries)expected.push((await ordinaryRequest(query)).results.map(hit=>[hit.object.id,hit.stage,hit.kind]));
global.gc?.();const beforeOptional=process.memoryUsage();
let fuzzy,optionalImportMs=0,fuzzyBuildMs=0,fuzzyCompressedBytes=0,fuzzyWarmup;
const fuzzyQueries=[{text:'cofee',scope:'whole',radius:1},{text:token(25).slice(0,6),scope:'prefix',radius:1},
 {text:'fez',scope:'infix',radius:1},{text:'cofee grindre',scope:'multiword',radius:2}];
async function fuzzyRequest(query){return fuzzy.search({...query,...sourceOptions(fuzzyIo),limit:10,metric:'osa',activation:'always',
 maxStates:50000,maxTermKeys:5000,maxSourceCandidates:2000,maxCursorSteps:100000,lastWordPrefix:true});}
if(mode!=='plain'){
 let at=performance.now();const api=await import(pathToFileURL(resolve(fuzzyPath)));optionalImportMs=performance.now()-at;
 at=performance.now();const fb=api.buildFuzzyIndex(rows,built.manifest);fuzzyBuildMs=performance.now()-at;
 for(const bytes of fb.pages.values())fuzzyCompressedBytes+=bytes.byteLength;
 const store={async readPages(generation,pages){assert.equal(generation,fb.manifest.generation);fuzzyIo.pageCalls++;fuzzyIo.pages+=pages.length;
  const selected=new Map();for(const page of pages){const bytes=Array.isArray(fb.pages)?fb.pages[page]:fb.pages.get(page);fuzzyIo.bytes+=bytes.byteLength;selected.set(page,bytes);}return selected;}};
 fuzzy=new api.FuzzyReader(built.manifest,nativeStore(fuzzyIo),fb.manifest,store);
 if(mode!=='cold'){const result=await fuzzyRequest({text:token(25),scope:'whole',radius:1});fuzzyWarmup={complete:result.complete,reasons:result.reasons};}
}
global.gc?.();const afterOptional=process.memoryUsage();
for(const query of ordinaryQueries)await ordinaryRequest(query);
const ordinaryBefore={...ordinaryIo},fuzzyBefore={...fuzzyIo},histogram=monitorEventLoopDelay({resolution:1});
histogram.enable();await delay(10);histogram.reset();
const start=performance.now()+10,eluStart=performance.eventLoopUtilization(),ordinarySamples=[],fuzzySamples=[];
let ordinaryDone=false,fuzzyActiveStart,fuzzyActiveEnd;
const pending=Array.from({length:requestCount},(_,i)=>new Promise((accept,reject)=>{
 const planned=start+i*intervalMs,queryIndex=i%ordinaryQueries.length;
 setTimeout(async()=>{const entered=performance.now();try{
  const result=await ordinaryRequest(ordinaryQueries[queryIndex]),ended=performance.now();
  assert.deepEqual(result.results.map(hit=>[hit.object.id,hit.stage,hit.kind]),expected[queryIndex]);
  ordinarySamples.push({i,queryIndex,planned,entered,ended,queueMs:entered-planned,serviceMs:ended-entered,responseMs:ended-planned});accept();
 }catch(error){reject(error);}},Math.max(0,planned-performance.now()));
}));
const ordinaryCompletion=Promise.all(pending).finally(()=>{ordinaryDone=true;});
const active=(async()=>{if(mode!=='active'&&mode!=='cold')return;await delay(Math.max(0,start-performance.now()));fuzzyActiveStart=performance.now();
 for(let job=0;!ordinaryDone&&job<(mode==='cold'?1:100)&&performance.now()-start<5000;job++){
  const query=fuzzyQueries[job%fuzzyQueries.length],entered=performance.now();
  try{const result=await fuzzyRequest(query);fuzzySamples.push({query,ms:performance.now()-entered,complete:result.complete,reasons:result.reasons,hits:result.results.length,states:result.states,editCells:result.editCells,termKeys:result.termKeys,cursorSteps:result.cursorSteps,sourceCandidates:result.sourceCandidates});}
  catch(error){fuzzySamples.push({query,ms:performance.now()-entered,error:error.message});
   if(!/^POSTING_.*LIMIT$/.test(error.message)&&!/^FUZZY_.*LIMIT$/.test(error.message))throw error;}
  // Caller fairness between requests; a single library traversal must still cooperate.
  await immediate();
 }fuzzyActiveEnd=performance.now();
})();
await Promise.all([ordinaryCompletion,active]);histogram.disable();
const elu=performance.eventLoopUtilization(eluStart);
function percentile(values,p){if(!values.length)return null;const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.ceil(sorted.length*p)-1];}
const summary=field=>({p50:percentile(ordinarySamples.map(x=>x[field]),.5),p95:percentile(ordinarySamples.map(x=>x[field]),.95),max:Math.max(...ordinarySamples.map(x=>x[field]))});
const delta=(after,before)=>Object.fromEntries(Object.keys(before).map(key=>[key,after[key]-before[key]]));
const overlapCount=fuzzyActiveStart===undefined?0:ordinarySamples.filter(s=>s.entered>=fuzzyActiveStart&&s.entered<=fuzzyActiveEnd).length;
console.log(JSON.stringify({passed:true,node:process.version,icu:process.versions.icu,unicode:process.versions.unicode,mode,count,requestCount,intervalMs,
 definition:'Separate-process warm ordinary reader; resident generated sources/pages. Idle warms one fuzzy query. Cold leaves the sidecar unopened until one overlapping first query; build/import are outside measurement. Active runs bounded fuzzy queries with caller setImmediate between jobs. Queue delay and search service are distinct. This is a pressure probe, not a throughput benchmark.',
 optionalImportMs,fuzzyBuildMs,fuzzyCompressedBytes,fuzzyWarmup,optionalMemoryDelta:delta(afterOptional,beforeOptional),
 ordinaryIo:delta(ordinaryIo,ordinaryBefore),fuzzyIo:delta(fuzzyIo,fuzzyBefore),
 ordinary:{queueMs:summary('queueMs'),serviceMs:summary('serviceMs'),responseMs:summary('responseMs'),overlapCount},
 eventLoop:{utilization:elu.utilization,activeMs:elu.active,idleMs:elu.idle,p50Ms:histogram.percentile(50)/1e6,p95Ms:histogram.percentile(95)/1e6,maxMs:histogram.max/1e6},
 fuzzyActiveMs:fuzzyActiveEnd===undefined?0:fuzzyActiveEnd-fuzzyActiveStart,ordinarySamples,fuzzySamples},null,2));
