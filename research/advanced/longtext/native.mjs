import { mkdir, writeFile, readFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import { buildPostingGeneration, PostingReader, foldPostingText } from '../../../dist/index.js';
function wordNames(body) {
  const names=[],seen=new Set();
  for(const word of body.split(/\s+/u)){
    const points=Array.from(word);
    for(let start=0;start<points.length;start+=192){
      const text=points.slice(start,start+256).join('');
      if(!seen.has(text)){seen.add(text);names.push({kind:'body',text});}
      if(start+256>=points.length)break;
    }
  }
  return names;
}
export function unitsFor(rows,mode,overlap=64) {
  const units=[];
  for(const [rowOrdinal,row] of rows.entries()) {
    const text=foldPostingText(row.body),points=Array.from(text);
    const add=(start,end)=>units.push({
      id:'unit-'+String(rowOrdinal).padStart(10,'0')+'~'+String(start).padStart(10,'0'),
      parentId:row.id,start,end,
      body:points.slice(start,end).join(''),
      names:[{kind:'body',text:points.slice(start,end).join('')}],
    });
    if(mode==='document'||mode==='words'){add(0,points.length);if(mode==='words')units.at(-1).names=wordNames(text);}
    else if(mode==='paragraph') {
      let start=0;
      for(const paragraph of text.split('\n\n')){
        const length=Array.from(paragraph).length;
        if(length)add(start,start+length);
        start+=length+2;
      }
    } else {
      const width=Number(mode.slice('window'.length));
      for(let start=0;start<points.length;start+=width-overlap) {
        add(start,Math.min(points.length,start+width));
        if(start+width>=points.length)break;
      }
    }
  }
  return units;
}
export async function buildNative(rows,directory,mode,overlap=64) {
  await mkdir(directory,{recursive:true});
  const units=unitsFor(rows,mode.replace('-anchor',''),overlap);
  const built=buildPostingGeneration(units,{generation:'long-'+mode,kinds:['body']});
  const groups={};
  let bytes=0,pages=0;
  for(const [kind,values] of built.pages){
    groups[kind]={pages:values.length,bytes:0};
    for(let i=0;i<values.length;i++){
      await writeFile(join(directory,kind+'-'+i+'.bin'),values[i]);
      bytes+=values[i].length;pages++;groups[kind].bytes+=values[i].length;
    }
  }
  const metadata={mode,overlap,manifest:built.manifest,
    units:units.map(unit=>[unit.id,unit.parentId,unit.start,unit.end])};
  const json=JSON.stringify(metadata);
  await writeFile(join(directory,'index.json'),json);
  return {metadata,bytes:bytes+Buffer.byteLength(json),compressedBytes:bytes,
    metadataBytes:Buffer.byteLength(json),pages,groups,terms:built.manifest.terms,units:units.length};
}
export class NativeReader {
  constructor(metadata,directory) {
    this.metadata=metadata;this.directory=directory;
    this.units=new Map(metadata.units.map(unit=>[unit[0],unit]));
    this.io={pages:0,bytes:0,calls:0};
    this.reader=new PostingReader(metadata.manifest,{
      readPages:async(generation,kind,pages)=>{
        this.io.calls++;
        const found=new Map();
        for(const page of pages){
          const bytes=await readFile(join(directory,kind+'-'+page+'.bin'));
          found.set(page,bytes);this.io.pages++;this.io.bytes+=bytes.length;
        }
        return found;
      },
    });
  }
  static async open(directory) {
    const bytes=await readFile(join(directory,'index.json'));
    const reader=new NativeReader(JSON.parse(bytes.toString()),directory);
    reader.io.bytes+=bytes.length;reader.io.calls++;return reader;
  }
  async search(text,{fetchSource,ids,limit=10,maxCandidates=10000}={}) {
    const query=foldPostingText(text),length=Array.from(query).length;
    const words=query.split(/\s+/u).filter(Boolean);
    const allSingle=words.length>1&&words.every(word=>Array.from(word).length===1&&!/^\p{S}$/u.test(word));
    if(!query)return {results:[],stats:{complete:true,fallback:false}};
    const mode=this.metadata.mode.replace('-anchor','');
    let nominationQuery=query,verifyWholeDocument=mode==='words';
    const crossesParagraph=mode==='paragraph'&&query.includes('\n');
    const crossesWindow=(mode.startsWith('window')||mode==='words')&&length>this.metadata.overlap+1;
    const tooLong=query.length>512||words.length>32;
    if(allSingle||(length===1&&!/^\p{S}$/u.test(query)))
      return scanSources(query,{fetchSource,ids,limit,maxCandidates});
    if(crossesParagraph||crossesWindow||tooLong){
      if(!this.metadata.mode.endsWith('-anchor'))return scanSources(query,{fetchSource,ids,limit,maxCandidates});
      let anchor=query;
      if(crossesParagraph)anchor=query.split(/\n+/u).sort((a,b)=>b.length-a.length)[0];
      nominationQuery=Array.from(anchor).slice(0,(mode.startsWith('window')||mode==='words')?this.metadata.overlap+1:128).join('').trim();
      const anchorWords=nominationQuery.split(/\s+/u).filter(Boolean);
      if(anchorWords.length>32||anchorWords.every(word=>Array.from(word).length===1&&!/^\p{S}$/u.test(word)))
        nominationQuery=words.reduce((best,word)=>(Array.from(word).length>=2||/^\p{S}$/u.test(word))&&Array.from(word).length>Array.from(best).length?word:best,'');
      nominationQuery=Array.from(nominationQuery).slice(0,(mode.startsWith('window')||mode==='words')?this.metadata.overlap+1:128).join('').trim();
      if(!nominationQuery||(Array.from(nominationQuery).length===1&&!/^\p{S}$/u.test(nominationQuery)))
        return scanSources(query,{fetchSource,ids,limit,maxCandidates});
      // Every complete literal contains this bounded anchor. Verify the full current parent after nomination.
      verifyWholeDocument=true;
    }
    const found=new Map(),parents=new Map();
    const stats={candidates:0,sourceCandidates:0,sourceCalls:0,cursorSteps:0,
      continuations:0,complete:true,fallback:false,anchorFallback:verifyWholeDocument};
    let last;
    while(found.size<limit) {
      const remaining=maxCandidates-stats.sourceCandidates;
      if(remaining<=0||stats.cursorSteps>=1000000){stats.complete=false;break;}
      const batchLimit=Math.min(100,Math.max(20,limit-found.size),remaining);
      let result,fetchedThisPage=0,callsThisPage=0;
      try{
      result=await this.reader.searchAfterRank({
        text:nominationQuery,limit:batchLimit,batchSize:100,maxSourceCandidates:remaining,
        maxCursorSteps:Math.max(1,1000000-stats.cursorSteps),
        fetchSources:async ids=>{
          fetchedThisPage+=ids.length;callsThisPage++;
          const rows=[];
          for(const id of ids){
            const [,parentId,start,end]=this.units.get(id);
            let current=parents.get(parentId);
            if(current===undefined){
              const source=await fetchSource(parentId);
              current=source?{source,points:Array.from(foldPostingText(source.body))}:null;
              parents.set(parentId,current);
            }
            if(current)rows.push({id,parentId,source:current.source,body:current.points.slice(start,end).join('')});
          }
          return rows;
        },
        getId:unit=>unit.id,
        getNames:unit=>mode==='words'?wordNames(unit.body):[{kind:'body',text:unit.body}],
        filterCandidates:async units=>units.filter(unit=>verifyWholeDocument?foldPostingText(unit.source.body).includes(query):unit.body.includes(query)),
      },last);
      }catch(error){
        if(!['POSTING_SOURCE_CANDIDATE_LIMIT','POSTING_CURSOR_LIMIT','POSTING_MATCHED_TERM_LIMIT'].includes(error.message))throw error;
        stats.sourceCandidates+=fetchedThisPage;stats.candidates+=fetchedThisPage;stats.sourceCalls+=callsThisPage;
        stats.complete=false;stats.limit=error.message;stats.cursorSteps=null;break;
      }
      stats.sourceCandidates+=result.sourceCandidates;stats.candidates+=result.sourceCandidates;
      stats.sourceCalls+=result.sourceReads;stats.cursorSteps+=result.cursorSteps;
      for(const hit of result.results)if(!found.has(hit.object.parentId)){
        found.set(hit.object.parentId,hit.object.source);if(found.size===limit)break;
      }
      if(found.size===limit||result.results.length<batchLimit)break;
      const hit=result.results.at(-1);
      last={id:hit.object.id,stage:hit.stage,kind:hit.kind};stats.continuations++;
    }
    return {results:[...found.values()],stats};
  }
}
export async function scanSources(query,{fetchSource,ids,limit=10,maxCandidates=10000}) {
  const results=[],stats={candidates:0,sourceCandidates:0,complete:true,fallback:true};
  for(const id of ids){
    if(stats.candidates===maxCandidates){stats.complete=false;break;}
    stats.candidates++;stats.sourceCandidates++;
    const row=await fetchSource(id);
    if(row&&foldPostingText(row.body).includes(query)){results.push(row);if(results.length===limit)break;}
  }
  return {results,stats};
}
export async function createSources(rows,directory) {
  await mkdir(directory,{recursive:true});
  const path=join(directory,'sources.jsonl'),offsets=new Map();
  const handle=await open(path,'w');
  let offset=0;
  try{
    for(let start=0;start<rows.length;start+=1000){
      const buffers=[];
      for(const row of rows.slice(start,start+1000)){
        const bytes=Buffer.from(JSON.stringify(row)+'\n');
        offsets.set(row.id,[offset,bytes.length]);offset+=bytes.length;buffers.push(bytes);
      }
      const batch=Buffer.concat(buffers);
      let written=0;
      while(written<batch.length){const result=await handle.write(batch,written,batch.length-written);written+=result.bytesWritten;}
    }
  }finally{await handle.close();}
  return {path,offsets,bytes:offset};
}
export async function openSources(built) {
  const handle=await open(built.path,'r');
  return {
    close:()=>handle.close(),
    session(){
      const cache=new Map(),io={calls:0,bytes:0,rows:0};
      return {io,fetchSource:async id=>{
        if(cache.has(id))return cache.get(id);
        const address=built.offsets.get(id);
        if(!address)return undefined;
        const [offset,length]=address,buffer=Buffer.allocUnsafe(length);
        let done=0;
        while(done<length){
          const result=await handle.read(buffer,done,length-done,offset+done);
          if(!result.bytesRead)throw Error('Truncated research source file');
          done+=result.bytesRead;io.calls++;
        }
        io.bytes+=length;io.rows++;
        const row=JSON.parse(buffer.toString());cache.set(id,row);return row;
      }};
    },
  };
}
