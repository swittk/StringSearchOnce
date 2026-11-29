import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGramIndex, GramReader, normalize } from './gram-index.mjs';
import { buildNative, NativeReader, createSources, openSources } from './native.mjs';
import { makeDocuments, queryCases } from './fixture.mjs';

const count=Number(process.argv[2]??10000),mode=process.argv[3]??'document';
const target=Number(process.argv[4]??1024),repeats=Number(process.argv[5]??3);
const directory=await mkdtemp(join(tmpdir(),'search-long-bench-'));
let sources;
try{
  const rows=makeDocuments(count,target),ids=rows.map(row=>row.id);
  const cases=queryCases(rows);
  const oracle=cases.map(item=>{
    const query=normalize(item.text);
    let count=0;for(const row of rows)if(normalize(row.body).includes(query))count++;
    return count;
  });
  const rawTextBytes=rows.reduce((n,row)=>n+Buffer.byteLength(row.body),0);
  const sourceBuilt=await createSources(rows,join(directory,'sources'));
  sources=await openSources(sourceBuilt);
  global.gc?.();
  const memoryBefore=process.memoryUsage();
  const indexDirectory=join(directory,'index');
  const cpu=process.cpuUsage(),start=performance.now();
  const custom=/^(grams|positions)(?:[0-9]+)?$/.test(mode),scan=mode==='scan';
  const built=scan?{bytes:0,pages:0,terms:0}:custom
    ?await buildGramIndex(rows,indexDirectory,{positional:mode.startsWith('positions'),chunkDocuments:Number(mode.match(/\d+$/)?.[0]??256)})
    :await buildNative(rows,indexDirectory,mode);
  const buildMs=performance.now()-start,buildCpu=process.cpuUsage(cpu);
  delete built.metadata;
  global.gc?.();
  const memoryAfterBuild=process.memoryUsage();
  const fresh=()=>custom?GramReader.open(indexDirectory):NativeReader.open(indexDirectory);
  const samples=[];
  for(const temperature of ['fresh-reader','warm-reader']){
    let reader=scan?undefined:await fresh();
    if(!scan&&temperature==='warm-reader'){
      for(const item of cases){
        const session=sources.session();
        try{await reader.search(item.text,{...session,ids,maxCandidates:10000});}catch{}
      }
    }
    for(let repetition=0;repetition<repeats;repetition++)for(let q=0;q<cases.length;q++){
      const item=cases[q],session=sources.session();
      const before=temperature==='fresh-reader'||scan?{pages:0,bytes:0,calls:0}:{...reader.io};
      const cpuStart=process.cpuUsage(),searchStart=performance.now();
      let result,error;
      try{
        if(scan){
          const query=normalize(item.text),found=[];
          // Resident-corpus scan is a lower-cost control; it needs no source I/O.
          for(const row of rows)if(normalize(row.body).includes(query)){
            found.push(row);if(found.length===10)break;
          }
          result={results:found,stats:{complete:true,fallback:true}};
        }else{
          if(temperature==='fresh-reader'){await reader?.close?.();reader=await fresh();}
          result=await reader.search(item.text,{...session,ids,maxCandidates:10000});
        }
      }catch(e){error=String(e.message??e);}
      const elapsedMs=performance.now()-searchStart,cpuMeasured=process.cpuUsage(cpuStart);
      const io={};for(const key of Object.keys(before))io[key]=scan?0:reader.io[key]-before[key];
      if(result){
        const unique=new Set(result.results.map(r=>r.id));assert.equal(unique.size,result.results.length);
        for(const row of result.results)assert(normalize(row.body).includes(normalize(item.text)));
        if(result.stats.complete)assert.equal(result.results.length,Math.min(10,oracle[q]),mode+' lost results for '+item.kind);
      }
      samples.push({temperature,repetition,query:item.text,kind:item.kind,expectedMatches:oracle[q],
        returned:result?.results.length??0,elapsedMs,cpuMs:(cpuMeasured.user+cpuMeasured.system)/1000,
        indexIO:io,sourceIO:session.io,stats:result?.stats,error});
    }
    await reader?.close?.();
  }
  const summary=[];
  for(const temperature of ['fresh-reader','warm-reader']){
    const selected=samples.filter(s=>s.temperature===temperature),values=selected.map(s=>s.elapsedMs).sort((a,b)=>a-b);
    const total=field=>selected.reduce((n,s)=>n+field(s),0);
    summary.push({temperature,queries:selected.length,medianMs:values[Math.ceil(values.length*.5)-1],
      p95Ms:values[Math.ceil(values.length*.95)-1],worstMs:values.at(-1),
      errors:selected.filter(s=>s.error).length,incomplete:selected.filter(s=>s.stats?.complete===false).length,
      meanIndexPages:total(s=>s.indexIO.pages)/selected.length,
      meanIndexBytes:total(s=>s.indexIO.bytes)/selected.length,
      meanSourceRows:total(s=>s.sourceIO.rows)/selected.length,
      meanSourceBytes:total(s=>s.sourceIO.bytes)/selected.length,
      fallbackQueries:selected.filter(s=>s.stats?.fallback).length,anchorQueries:selected.filter(s=>s.stats?.anchorFallback).length});
  }
  const {metadata,...build}=built;
  global.gc?.();
  console.log(JSON.stringify({
    count,mode,target,repeats,node:process.version,unicode:process.versions.unicode,icu:process.versions.icu,
    resultContract:'Time to any10 eligible literal-matching documents; candidate ordering differs. Full set equality is tested separately.',
    synthetic:true,rawTextBytes,sourceFileBytes:sourceBuilt.bytes,
    coldDefinition:'New reader including metadata read; operating-system cache is uncontrolled.',
    sourceAdapter:scan?'Resident source corpus':'File-backed JSONL with per-query parent cache',
    buildMs,buildCpuMs:(buildCpu.user+buildCpu.system)/1000,build,
    memoryBefore,memoryAfterBuild,memoryAfterQueries:process.memoryUsage(),
    processMaxRssKiB:process.resourceUsage().maxRSS,summary,samples,
  },null,2));
}finally{if(sources)await sources.close();await rm(directory,{recursive:true});}
