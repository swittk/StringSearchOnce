import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { readFile, writeFile, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { foldPostingText } from '../../../dist/index.js';

function put(values,n) { while(n>=128){values.push(n%128+128);n=Math.floor(n/128);}values.push(n); }
function take(bytes,state){let n=0,m=1,b;do{b=bytes[state.i++];n+=(b&127)*m;m*=128;}while(b&128);return n;}
function lowerBound(values,value){let lo=0,hi=values.length;while(lo<hi){const mid=(lo+hi)>>>1;if(values[mid]<value)lo=mid+1;else hi=mid;}return lo;}
export const normalize=foldPostingText;

export async function buildGramIndex(rows,directory,{positional=false,chunkDocuments=256}={}) {
  await mkdir(directory,{recursive:true});
  const terms=new Map();
  const ids=[];
  let rawTextBytes=0;
  for(let ordinal=0;ordinal<rows.length;ordinal++) {
    const row=rows[ordinal];ids.push(row.id);
    const chars=Array.from(normalize(row.body));
    rawTextBytes+=Buffer.byteLength(row.body);
    const local=new Map();
    for(const width of [2,3])for(let i=0;i+width<=chars.length;i++) {
      const key=width+'|'+chars.slice(i,i+width).join('');
      let positions=local.get(key);
      if(!positions)local.set(key,positions=[]);
      if(positional&&width===3)positions.push(i);
    }
    for(const char of chars)if(/^\p{S}$/u.test(char))local.set('1|'+char,[]);
    for(const [key,positions] of local) {
      let entries=terms.get(key);
      if(!entries)terms.set(key,entries=[]);
      entries.push({ordinal,positions});
    }
  }
  const lexicon=[],payloads=[],ranges=[];
  let page=0,compressedBytes=0,uncompressedBytes=0;
  for(const key of [...terms.keys()].sort()) {
    const entries=terms.get(key),chunks=[];
    for(let start=0;start<entries.length;start+=chunkDocuments) {
      const selected=entries.slice(start,start+chunkDocuments),values=[];
      let previousOrdinal=0;
      for(const entry of selected) {
        put(values,entry.ordinal-previousOrdinal);previousOrdinal=entry.ordinal;
        put(values,entry.positions.length);
        let previousPosition=0;
        for(const position of entry.positions){put(values,position-previousPosition);previousPosition=position;}
      }
      const bytes=Uint8Array.from(values),packed=deflateRawSync(bytes);
      ranges.push([compressedBytes,packed.length]);payloads.push(packed);
      chunks.push({page,count:selected.length,first:selected[0].ordinal,last:selected.at(-1).ordinal});
      page++;compressedBytes+=packed.length;uncompressedBytes+=bytes.length;
    }
    lexicon.push([key,{count:entries.length,chunks}]);
    terms.delete(key);
  }
  await writeFile(join(directory,'pages.bin'),Buffer.concat(payloads));
  const metadata={version:1,positional,ids,lexicon,ranges,pages:page,rawTextBytes};
  const text=JSON.stringify(metadata);
  await writeFile(join(directory,'index.json'),text);
  return {metadata,bytes:compressedBytes+Buffer.byteLength(text),compressedBytes,
    metadataBytes:Buffer.byteLength(text),uncompressedBytes,terms:lexicon.length,pages:page};
}

export class GramReader {
  constructor(metadata,directory,{cacheBytes=32*1024*1024}={}) {
    this.metadata=metadata;this.directory=directory;this.terms=new Map(metadata.lexicon);
    this.cache=new Map();this.cacheBytes=cacheBytes;this.retainedBytes=0;
    this.io={pages:0,bytes:0,calls:0,decodes:0};
  }
  static async open(directory,options) {
    const bytes=await readFile(join(directory,'index.json'));
    const reader=new GramReader(JSON.parse(bytes.toString()),directory,options);
    reader.handle=await open(join(directory,'pages.bin'),'r');
    reader.io.bytes+=bytes.length;reader.io.calls++;return reader;
  }
  async close(){if(this.handle){await this.handle.close();this.handle=undefined;}}
  async chunk(ref) {
    let entry=this.cache.get(ref.page);
    if(entry){this.cache.delete(ref.page);this.cache.set(ref.page,entry);return entry;}
    const [offset,length]=this.metadata.ranges[ref.page],compressed=Buffer.allocUnsafe(length);
    let done=0;
    while(done<length){const result=await this.handle.read(compressed,done,length-done,offset+done);
      if(!result.bytesRead)throw Error('Truncated research page file');done+=result.bytesRead;this.io.calls++;}
    this.io.pages++;this.io.bytes+=compressed.length;this.io.decodes++;
    const bytes=inflateRawSync(compressed),state={i:0};
    const ids=new Uint32Array(ref.count),offsets=new Uint32Array(ref.count+1),positions=[];
    let previousOrdinal=0;
    for(let i=0;i<ref.count;i++){
      ids[i]=previousOrdinal+=take(bytes,state);offsets[i]=positions.length;
      const count=take(bytes,state);let position=0;
      for(let j=0;j<count;j++){position+=take(bytes,state);positions.push(position);}
    }
    offsets[ref.count]=positions.length;
    entry={ids,offsets,positions:Uint32Array.from(positions)};
    entry.bytes=ids.byteLength+offsets.byteLength+entry.positions.byteLength;
    if(entry.bytes<=this.cacheBytes){
      while(this.retainedBytes+entry.bytes>this.cacheBytes&&this.cache.size){
        const oldest=this.cache.keys().next().value;
        this.retainedBytes-=this.cache.get(oldest).bytes;this.cache.delete(oldest);
      }
      this.cache.set(ref.page,entry);this.retainedBytes+=entry.bytes;
    }
    return entry;
  }
  async record(term,ordinal) {
    let lo=0,hi=term.chunks.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(term.chunks[mid].last<ordinal)lo=mid+1;else hi=mid;}
    const ref=term.chunks[lo];
    if(!ref||ref.first>ordinal)return undefined;
    const chunk=await this.chunk(ref),index=lowerBound(chunk.ids,ordinal);
    if(chunk.ids[index]!==ordinal)return undefined;
    return {positions:chunk.positions.subarray(chunk.offsets[index],chunk.offsets[index+1])};
  }
  async search(text,{fetchSource,limit=10,maxCandidates=10000}={}) {
    const query=normalize(text),points=Array.from(query),results=[];
    const stats={candidates:0,sourceCandidates:0,positionRejects:0,membershipRejects:0,
      complete:true,fallback:false};
    if(!query)return {results,stats};
    if(points.length<2&&!/^\p{S}$/u.test(query)) {
      stats.fallback=true;
      for(const id of this.metadata.ids){
        if(stats.candidates>=maxCandidates){stats.complete=false;break;}
        stats.candidates++;stats.sourceCandidates++;
        const row=await fetchSource(id);
        if(row&&normalize(row.body).includes(query)){results.push(row);if(results.length===limit)break;}
      }
      return {results,stats};
    }
    const width=points.length>=3?3:points.length===2?2:1,occurrences=[];
    for(let i=0;i+width<=points.length;i++)occurrences.push({key:width+'|'+points.slice(i,i+width).join(''),offset:i});
    const unique=[...new Set(occurrences.map(o=>o.key))];
    for(const key of unique)if(!this.terms.has(key))return {results,stats};
    unique.sort((a,b)=>this.terms.get(a).count-this.terms.get(b).count||a.localeCompare(b));
    const anchorKey=unique[0],anchor=this.terms.get(anchorKey);
    const anchorOffset=occurrences.find(o=>o.key===anchorKey).offset;
    for(const ref of anchor.chunks) {
      const chunk=await this.chunk(ref);
      for(let i=0;i<chunk.ids.length;i++) {
        if(stats.candidates>=maxCandidates){stats.complete=false;return {results,stats};}
        stats.candidates++;
        const ordinal=chunk.ids[i],records=new Map([[anchorKey,{
          positions:chunk.positions.subarray(chunk.offsets[i],chunk.offsets[i+1])}]]);
        let eligible=true;
        for(const key of unique.slice(1)){
          const record=await this.record(this.terms.get(key),ordinal);
          if(!record){eligible=false;stats.membershipRejects++;break;}
          records.set(key,record);
        }
        if(!eligible)continue;
        if(this.metadata.positional&&width===3){
          let aligned=false;
          for(const anchorPosition of records.get(anchorKey).positions){
            const start=anchorPosition-anchorOffset;if(start<0)continue;
            let all=true;
            for(const occurrence of occurrences){
              const positions=records.get(occurrence.key).positions,wanted=start+occurrence.offset;
              if(positions[lowerBound(positions,wanted)]!==wanted){all=false;break;}
            }
            if(all){aligned=true;break;}
          }
          if(!aligned){stats.positionRejects++;continue;}
        }
        stats.sourceCandidates++;
        const row=await fetchSource(this.metadata.ids[ordinal]);
        if(row&&normalize(row.body).includes(query)){
          results.push(row);if(results.length===limit)return {results,stats};
        }
      }
    }
    return {results,stats};
  }
}
