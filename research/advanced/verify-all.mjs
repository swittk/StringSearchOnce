import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const cwd=fileURLToPath(new URL('../../',import.meta.url));
const checks=[
  ['fuzzy','research/advanced/fuzzy/verify.mjs'],
  ['fuzzy-boundaries','research/advanced/fuzzy/verify-boundaries.mjs'],
  ['unicode','research/advanced/unicode/verify.mjs','./dist/index.js',
    ...(process.env.SEARCH_RESEARCH_UCD ? [process.env.SEARCH_RESEARCH_UCD] : [])],
  ['longtext','research/advanced/longtext/verify.mjs'],
  ['longtext-exhaustive','research/advanced/longtext/verify-exhaustive.mjs'],
  ['fulltext','research/advanced/fulltext/verify.mjs'],
];
const results=[];
for(const [name,...args] of checks){
  const child=spawnSync(process.execPath,args,{cwd,encoding:'utf8',maxBuffer:16*1024*1024});
  if(child.status!==0){
    process.stderr.write(name+' failed\n'+(child.stderr??'')+(child.stdout??''));
    process.exit(child.status??1);
  }
  results.push({name,result:JSON.parse(child.stdout)});
}
console.log(JSON.stringify({passed:true,node:process.version,results},null,2));
