import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

test('packed artifact works outside the checkout, with ESM/CJS workers, full-text search and declarations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stringsearchonce-consumer-'));
  const run = (file, args, cwd = dir) => execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const [packed] = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', dir], root));
    assert(packed.files.some(file => file.path === 'dist/stringSearchBuilderWorker.js'));
    assert(packed.files.some(file => file.path === 'FULLTEXT.md'));
    assert(packed.files.every(file => file.path.startsWith('dist/') || ['package.json','README.md','FULLTEXT.md','LICENSE'].includes(file.path)));
    writeFileSync(join(dir,'package.json'), '{"name":"consumer-test","private":true,"type":"module"}');
    run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(dir,packed.filename)]);
    const body = `
if (POSTING_INDEX_COMPATIBILITY_VERSION !== 1) throw Error('Bad index compatibility export');
const rows = [{id:'01', names:[{kind:'title',text:'Blue desk'}]}];
const built = await buildPostingGenerationInWorker(rows,{generation:'test',kinds:['title']});
const reader = new PostingReader(built.manifest,{
  async readPages(_generation,kind,pages) {
    return new Map(pages.map(page=>[page,built.pages.get(kind)[page]]));
  }
});
const search = {
  text:'desk',fetchSources:async()=>rows,getId:row=>row.id,getNames:row=>row.names,
};
const result = await reader.search(search);
if (result.results[0]?.object.id !== '01') throw Error('Bad consumer result');
const allIds = [];
for await (const ids of reader.idBatches()) allIds.push(...ids);
if (allIds.length !== 1 || allIds[0] !== '01') throw Error('Bad ID sequence');
const page = await PostingReader.searchCompositePage([reader], {
  ...search, scopeKey:'catalog', signingKey:'example-server-signing-key',
});
if (page.results[0]?.object.id !== '01') throw Error('Bad composite result');
const streamedPages = new Map();
const streamedManifest = await buildPostingGenerationFromOrderedDocuments(
  (async function* () { yield* rows; })(),
  {generation:'streamed',kinds:['title'],scratchDirectory:'.',runBytes:1024,mergeFanIn:2},
  {async writePage(_generation,kind,page,bytes) {
    let pages=streamedPages.get(kind);
    if (!pages) { pages=[]; streamedPages.set(kind,pages); }
    pages[page]=bytes;
  }}
);
const streamedReader = new PostingReader(streamedManifest,{
  async readPages(_generation,kind,pages) {
    return new Map(pages.map(page=>[page,streamedPages.get(kind)[page]]));
  }
});
if ((await streamedReader.search(search)).results[0]?.object.id !== '01')
  throw Error('Bad streamed consumer result');
const segments = new Map();
const store = {
  async read(generation,stream,offset,length) { return segments.get(generation+stream).slice(offset,offset+length); },
  async write(generation,stream,offset,bytes) {
    const stored = segments.get(generation+stream) ?? new Uint8Array(0);
    const joined = new Uint8Array(offset+bytes.length);
    joined.set(stored); joined.set(bytes,offset);
    segments.set(generation+stream,joined);
  },
  async compareExchange() { return true; },
};
const { index } = await PostingIndex.create({generation:'i1',kinds:['title']},store);
// An update of this size builds its posting pages in the packaged worker.
const many = Array.from({length:3000},(_,row)=>({id:String(row).padStart(4,'0'),names:[{kind:'title',text:row===7?'Blue desk':'Red chair'}]}));
const updated = await index.update(many,{generation:'i2'});
const found = await updated.index.search({...search,fetchSources:async ids=>many.filter(row=>ids.includes(row.id))});
if (!updated.index.segmentEntries[0].posting || found.results[0]?.object.id !== '0007')
  throw Error('Bad incremental consumer result');
`;
    const esm = `import {POSTING_INDEX_COMPATIBILITY_VERSION,buildPostingGenerationInWorker,buildPostingGenerationFromOrderedDocuments,PostingReader,PostingIndex} from 'stringsearchonce';\n` + body;
    writeFileSync(join(dir,'esm.mjs'), esm);
    writeFileSync(join(dir,'cjs.cjs'), `const {POSTING_INDEX_COMPATIBILITY_VERSION,buildPostingGenerationInWorker,buildPostingGenerationFromOrderedDocuments,PostingReader,PostingIndex}=require('stringsearchonce');
(async()=>{
${body}
})().catch(e=>{console.error(e);process.exitCode=1});`);
    run(process.execPath, ['esm.mjs']);
    run(process.execPath, ['cjs.cjs']);
    execFileSync(process.execPath, ['--input-type=module', '--max-old-space-size=1024'], {
      cwd: dir, input: esm, stdio: ['pipe', 'pipe', 'pipe'],
    });
    run(process.execPath, ['--input_type', 'module', '--eval', esm]);
    execFileSync(process.execPath, [], {
      cwd: dir, env: { ...process.env, NODE_OPTIONS: '--input-type=module' },
      input: esm, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const fulltext = `
for (const name of ['buildFullTextIndex','FullTextReader','createFullTextAnalyzer'])
  if (name in rootExports) throw Error('Full-text export leaked into root');
const articles = [
  {key:'blue',fields:['Blue desk','Small office'],revision:7},
  {key:'red',fields:['Red chair','Large office'],revision:4},
];
const getId = article => article.key;
const getFields = article => article.fields;
const streams = new Map();
const manifest = await buildFullTextIndex(
  (async function* () { yield* articles; })(),
  {generation:'fulltext-consumer',scratchDirectory:'.',getId,getFields,
   analyzer:createFullTextAnalyzer(),persistDocumentLengths:true},
  {async write(generation,name,offset,bytes) {
    if (generation !== 'fulltext-consumer') throw Error('Bad sink generation');
    let stream = streams.get(name);
    if (!stream) { stream = {parts:[],length:0}; streams.set(name,stream); }
    if (offset !== stream.length) throw Error('Bad sink offset');
    stream.parts.push(Buffer.from(bytes)); stream.length += bytes.length;
  }}
);
const files = new Map([...streams].map(([name,stream])=>[name,Buffer.concat(stream.parts)]));
const plane = files.get('document-lengths.u16');
if (manifest.layout.documentLengths?.encoding !== 'uint16-le-65535-overflow' ||
    manifest.layout.documentLengths.file.bytes !== 4 || !plane ||
    plane.toString('hex') !== '04000400' ||
    manifest.layout.documentLengths.file.sha256 !==
      (await import('node:crypto')).createHash('sha256').update(plane).digest('hex'))
  throw Error('Bad persisted document-length output');
const openingReads = [];
const reader = await FullTextReader.open(manifest,{
  async read(generation,name,offset,length) {
    if (generation !== manifest.generation) throw Error('Bad reader generation');
    openingReads.push({name,length});
    const bytes = files.get(name).subarray(offset,offset+length);
    if (bytes.length !== length) throw Error('Bad reader extent');
    return bytes;
  }
});
if (openingReads.length !== 2 || openingReads[0].name !== 'document-lengths.u16' ||
    openingReads[0].length !== 4 || openingReads[1].name !== 'document-lengths.packed' ||
    openingReads[1].length !== 32) throw Error('Packed reader did not use persisted lengths and validate the fallback header');
try {
  const page = await reader.search({
    text:'blue desk',mode:'phrase',getId,getFields,
    fetchSources:async ids=>articles.filter(article=>ids.includes(article.key)),
  });
  if (page.generation !== 'fulltext-consumer' || page.complete !== true ||
      page.results.length !== 1 || page.results[0].object !== articles[0] ||
      !Number.isFinite(page.results[0].score)) throw Error('Bad full-text consumer result');
} finally { reader.clear(); }
`;
    writeFileSync(join(dir,'fulltext-esm.mjs'), `
import * as rootExports from 'stringsearchonce';
import {buildFullTextIndex,FullTextReader,createFullTextAnalyzer} from 'stringsearchonce/fulltext';
` + fulltext);
    writeFileSync(join(dir,'fulltext-cjs.cjs'), `
const rootExports=require('stringsearchonce');
const {buildFullTextIndex,FullTextReader,createFullTextAnalyzer}=require('stringsearchonce/fulltext');
(async()=>{
` + fulltext + `
})().catch(e=>{console.error(e);process.exitCode=1});
`);
    run(process.execPath, ['fulltext-esm.mjs']);
    run(process.execPath, ['fulltext-cjs.cjs']);
    const typed = `
const indexCompatibility: 1 = POSTING_INDEX_COMPATIBILITY_VERSION;
const rows: PostingDocument[] = [{id:'01',names:[{kind:'title',text:'Desk'}]}];
const built = buildPostingGeneration(rows,{generation:'test',kinds:['title']});
const store: PostingPageStore = {async readPages(_generation,kind,pages) {
  return new Map(pages.map(page=>[page,built.pages.get(kind)![page]!]));
}};
const reader = new PostingReader(built.manifest,store);
const batches: AsyncIterable<readonly string[]> = reader.idBatches();
const buildOptions: BuildOrderedPostingOptions = {
  generation:'streamed',kinds:['title'],scratchDirectory:'.',runBytes:1024,mergeFanIn:2,
};
const sink: PostingPageSink = {async writePage(_generation,_kind,_page,_bytes) {}};
const manifest: Promise<PostingManifest> = buildPostingGenerationFromOrderedDocuments(
  (async function* () { yield* rows; })(), buildOptions, sink
);
const page: Promise<PostingCompositePageResult<PostingDocument>> = PostingReader.searchCompositePage([reader],{
  text:'desk',fetchSources:async()=>rows,getId:row=>row.id,getNames:row=>row.names,
  scopeKey:'catalog',signingKey:'example-server-signing-key',
  readLive:async(after,limit)=>after?.id === '01' || !limit ? [] : [{object:rows[0],stage:'exact',kind:'title'}],
});
`;
    const imports = `import {POSTING_INDEX_COMPATIBILITY_VERSION,buildPostingGeneration,buildPostingGenerationFromOrderedDocuments,PostingReader,type PostingDocument,type PostingPageStore,type PostingPageSink,type PostingManifest,type BuildOrderedPostingOptions,type PostingCompositePageResult} from 'stringsearchonce';
`;
    const fulltextImports = `
import {
  buildFullTextIndex,FullTextReader,createFullTextAnalyzer,
  type BuildFullTextOptions,type FullTextAnalyzer,type FullTextByteSink,type FullTextByteStore,
  type FullTextManifest,type FullTextReaderOptions,type FullTextOpenOptions,type FullTextSearchOptions,
  type FullTextSearchResult,type FullTextHit,type FullTextDocumentLengths,
} from 'stringsearchonce/fulltext';
`;
    const typedFulltext = `
type Article = {key:string;fields:readonly [string,string];revision:number};
const articles: Article[] = [{key:'blue',fields:['Blue desk','Small office'],revision:7}];
const getId = (article:Article) => article.key;
const getFields = (article:Article) => article.fields;
const analyzer: FullTextAnalyzer = createFullTextAnalyzer();
const fulltextOptions: BuildFullTextOptions<Article> = {
  generation:'fulltext-consumer',scratchDirectory:'.',getId,getFields,analyzer,persistDocumentLengths:true,
};
const fulltextSink: FullTextByteSink = {async write(_generation,_stream,_offset,_bytes) {}};
const fulltextStore: FullTextByteStore = {
  async read(_generation,_stream,_offset,length) { return new Uint8Array(length); },
};
const fulltextManifest: Promise<FullTextManifest> = buildFullTextIndex(
  (async function* () { yield* articles; })(),fulltextOptions,fulltextSink
);
async function consumeFulltext() {
  const options: FullTextReaderOptions = {pageCacheBytes:1024*1024};
  const opening: FullTextOpenOptions = {...options,signal:new AbortController().signal};
  const generation = await fulltextManifest;
  const persistedLengths: FullTextDocumentLengths | undefined = generation.layout.documentLengths;
  const lengthEncoding: 'uint16-le-65535-overflow' | undefined = generation.layout.documentLengths?.encoding;
  const lengthBytes: number | undefined = generation.layout.documentLengths?.file.bytes;
  const lengthHash: string | undefined = generation.layout.documentLengths?.file.sha256;
  const fulltextReader = await FullTextReader.open(generation,fulltextStore,opening);
  const query: FullTextSearchOptions<Article> = {
    text:'blue desk',mode:'phrase',getId,getFields,
    fetchSources:async ids=>articles.filter(article=>ids.includes(article.key)),
  };
  const page: FullTextSearchResult<Article> = await fulltextReader.search(query);
  const hit: FullTextHit<Article> | undefined = page.results[0];
  const revision: number | undefined = hit?.object.revision;
  // @ts-expect-error The inferred hit retains Article rather than an untyped object.
  const missing = (await fulltextReader.search(query)).results[0]?.object.missing;
  const usage: {bytes:number;limit:number} = fulltextReader.cacheUsage();
  fulltextReader.clear();
}
`;
    writeFileSync(join(dir,'typed.mts'), imports + fulltextImports + typed + typedFulltext);
    writeFileSync(join(dir,'typed.cts'), imports + fulltextImports + typed + typedFulltext);
    run(process.execPath, [resolve(root,'node_modules/typescript/bin/tsc'),'--noEmit','--strict','--module','NodeNext','--moduleResolution','NodeNext','--target','ES2022','--skipLibCheck','typed.mts','typed.cts']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the CJS package compacts from a path with characters that URLs escape', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stringsearchonce #1 %20?-'));
  try {
    cpSync(new URL('../dist/', import.meta.url), join(dir, 'dist'), { recursive: true });
    const { FullTextIndex, createFullTextAnalyzer } = createRequire(import.meta.url)(join(dir, 'dist', 'fulltext.cjs'));
    const files = new Map(), options = generation => ({ generation, scratchDirectory: dir });
    const store = {
      async read(generation, stream, offset, length) { return files.get(generation + '/' + stream).subarray(offset, offset + length); },
      async write(generation, stream, offset, bytes) {
        const name = generation + '/' + stream;
        files.set(name, Buffer.concat([files.get(name) ?? Buffer.alloc(0), bytes]));
      },
      async compareExchange() { return true; },
    };
    const rows = (async function* () { yield { id: 'a', fields: ['alpha', 'beta'] }; })();
    const created = await FullTextIndex.create(rows, { ...options('g0'), getId: row => row.id, getFields: row => row.fields,
      analyzer: createFullTextAnalyzer() }, store);
    let index = await FullTextIndex.open(created.reference, store), steps = 0;
    index = await index.reopen((await index.update([{ id: 'a', before: ['alpha', 'beta'], after: ['gamma', 'beta'] }], options('g1'), store)).reference);
    for (let step; (step = await index.compact(options('c' + steps), store)); steps++)
      index = await index.reopen((await index.publishCompaction(step, options('r' + steps), store)).reference);
    assert(steps > 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
