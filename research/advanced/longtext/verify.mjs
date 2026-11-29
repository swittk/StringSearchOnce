import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGramIndex, GramReader, normalize } from './gram-index.mjs';
import { buildNative, NativeReader, unitsFor } from './native.mjs';
import { makeDocuments, queryCases } from './fixture.mjs';

export async function verify() {
  const directory=await mkdtemp(join(tmpdir(),'search-long-verify-'));
  let searches=0,boundaryChecks=0;
  try{
    const rows=makeDocuments(80,600);
    rows.push({id:'dup-000',body:('needle '+'padding '.repeat(50)+'\n\n').repeat(12)});
    for(let i=1;i<12;i++)rows.push({id:'dup-'+String(i).padStart(3,'0'),body:'a needle in another document '+i});
    rows.push({id:'edge-000',body:'x'.repeat(245)+'Café 👩🏽‍💻 กิ่ '+'z'.repeat(290)});
    rows.push({id:'edge-001',body:'z'.repeat(501)+'abcde'+'z'.repeat(600)});
    rows.push({id:'edge-002',body:'left alpha\n\nbeta right'});
    rows.push({id:'edge-003',body:'abc---bcd---cde'});
    rows.push({id:'edge-004',body:'abcde'});
    rows.push({id:'edge-005',body:'ababa'});
    rows.push({id:'edge-006',body:'aba---bab'});
    rows.push({id:'edge-007',body:'alpha separated beta'});
    rows.push({id:'edge-008',body:'alpha beta'});
    rows.push({id:'p'.repeat(128),body:'longidentifierneedle'});
    rows.push({id:'edge-009',body:'a b ก ข a\tb ก\nข İ x'});
    rows.push({id:'anchor-cutoff',body:'z'.repeat(84)+'a '.repeat(33)+'x'.repeat(200)});
    rows.push({id:'anchor-query-limit',body:'a '.repeat(33)+'y'.repeat(700)});
    rows.sort((a,b)=>a.id<b.id?-1:1);
    const byId=new Map(rows.map(row=>[row.id,row]));
    const queries=[...queryCases(rows).map(q=>q.text),'needle','alpha\n\nbeta','abcde','ababa',
      'longidentifierneedle','alpha beta','a b','ก ข','a\tb','ก\nข','İ x','Café','👩🏽‍💻','กิ่','x','', 'z'.repeat(100),'z'.repeat(520),'a '.repeat(33)+'x'.repeat(200),'a '.repeat(33)+'y'.repeat(700)];
    for(const mode of ['document','paragraph','window256','window512','window1024','window256-anchor','window512-anchor','paragraph-anchor','document-anchor','words-anchor','grams','positions']){
      const path=join(directory,mode);
      if(mode==='grams'||mode==='positions')await buildGramIndex(rows,path,{positional:mode==='positions'});
      else await buildNative(rows,path,mode);
      const reader=mode==='grams'||mode==='positions'?await GramReader.open(path):await NativeReader.open(path);
      const run=(text,map=byId,limit=rows.length)=>reader.search(text,{
        fetchSource:async id=>map.get(id),ids:rows.map(row=>row.id),limit,maxCandidates:100000,
      });
      for(const text of queries){
        const query=normalize(text);
        const expected=query?rows.filter(row=>normalize(row.body).includes(query)).map(row=>row.id).sort():[];
        const result=await run(text);
        assert.deepEqual(result.results.map(row=>row.id).sort(),expected,mode+' '+JSON.stringify(text));
        assert.equal(result.stats.complete,true);
        searches++;
      }
      const page=await run('needle',byId,10);
      assert.equal(new Set(page.results.map(r=>r.id)).size,10,mode+' parent dedup must refill');
      const fresh=new Map(byId);
      fresh.delete('edge-004');fresh.set('edge-003',{id:'edge-003',body:'changed'});
      const changed=await run('abcde',fresh);
      assert.equal(changed.results.some(row=>row.id==='edge-004'||row.id==='edge-003'),false);
      const noAccess=new Map([...byId].filter(([id])=>!id.startsWith('dup-')));
      assert.deepEqual((await run('needle',noAccess)).results.map(r=>r.id).sort(),[...noAccess.values()].filter(r=>normalize(r.body).includes('needle')).map(r=>r.id).sort());
      const bounded=await reader.search('needle',{fetchSource:async()=>undefined,ids:rows.map(r=>r.id),limit:10,maxCandidates:1});
      assert.equal(bounded.stats.complete,false,mode+' exhausted budget must be visible');
      assert(bounded.stats.sourceCandidates<=1);
      searches+=4;
      await reader.close?.();
    }
    // Fixed-overlap completeness: any literal of <= overlap+1 points fits a window.
    const points=Array.from(('abกิ่👩🏽‍💻Café ').repeat(50));
    const source={id:'boundary',body:points.join('')};
    for(const width of [256,512,1024]){
      const normalized=Array.from(normalize(source.body));
      const units=unitsFor([source],'window'+width,64);
      for(let start=0;start<normalized.length;start++)for(const length of [2,3,16,64,65]){
        if(start+length>normalized.length)continue;
        assert(units.some(unit=>unit.start<=start&&unit.end>=start+length));
        boundaryChecks++;
      }
    }
    const enormous=[{id:'book',body:'a'.repeat(270000)+'needle'}];
    await assert.rejects(()=>buildNative(enormous,join(directory,'oversize-native'),'document'),/POSTING_LEXICON_ENTRY_TOO_LARGE/);
    await buildGramIndex(enormous,join(directory,'oversize-gram'),{positional:true});
    const longReader=await GramReader.open(join(directory,'oversize-gram'));
    const longResult=await longReader.search('needle',{fetchSource:async()=>enormous[0]});
    assert.equal(longResult.results[0].id,'book');
    await longReader.close();
    await buildNative(enormous,join(directory,'oversize-projection'),'words-anchor');
    const projected=await NativeReader.open(join(directory,'oversize-projection'));
    assert.equal((await projected.search('needle',{fetchSource:async()=>enormous[0],ids:['book']})).results[0].id,'book');
    return {passed:true,searches,boundaryChecks,oversizeNativeRejected:true,oversizePositionalAccepted:true,
      node:process.version,unicode:process.versions.unicode,icu:process.versions.icu};
  }finally{await rm(directory,{recursive:true});}
}
if(process.argv[1]?.endsWith('/verify.mjs'))console.log(JSON.stringify(await verify(),null,2));
