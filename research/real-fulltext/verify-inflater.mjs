import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { QueryInflater } from './query-inflater.mjs';
const cases=[];
const options={maxRawBytes:1048576,maxCompressedBytes:1114112,chunkSize:8192};
const make=extra=>new QueryInflater({...options,...extra});
function data(length,seed=3){const raw=Buffer.alloc(length);let state=seed;for(let i=0;i<length;i++){state=(Math.imul(state,1664525)+1013904223)>>>0;raw[i]=state>>>24;}return raw;}
async function guard(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('test timeout')),2000);})]);}finally{clearTimeout(timer);}}
async function rejected(promise,code){let caught,didReject=false;try{await guard(promise);}catch(error){caught=error;didReject=true;}assert.ok(didReject,`Expected rejection ${code??''}`);assert.notEqual(caught?.message,'test timeout');if(code)assert.equal(caught?.code,code);return caught;}
async function test(name,fn){await fn();cases.push(name);}

await test('sequential output, exact limits and immutable earlier results',async()=>{
 const inflater=make(),saved=[];try{for(const length of [0,1,2,63,64,65,4096,8191,8192,8193,16384,65536,262144]){const raw=data(length,length+1),decoded=await guard(inflater.decode(deflateRawSync(raw),raw.length));assert.ok(decoded.equals(raw),`valid length ${length}`);saved.push([decoded,raw]);}for(const [decoded,raw] of saved)assert.ok(decoded.equals(raw));}finally{await guard(inflater.close());}
});
await test('all truncated byte prefixes reject and fail closed',async()=>{
 const raw=data(257),encoded=deflateRawSync(raw);for(let cut=1;cut<encoded.length;cut++){const prefix=encoded.subarray(0,cut);let syncFailed=false;try{inflateRawSync(prefix);}catch{syncFailed=true;}assert.ok(syncFailed);const inflater=make();try{const original=await rejected(inflater.decode(prefix,raw.length));assert.strictEqual(await rejected(inflater.decode(encoded,raw.length)),original);}finally{await guard(inflater.close());}}cases.push(`truncation prefixes checked: ${encoded.length-1}`);
});
await test('empty compressed input rejected before native work',async()=>{const inflater=make();await rejected(inflater.decode(Buffer.alloc(0),0));assert.equal(inflater.stream,undefined);await guard(inflater.close());});
await test('invalid raw block encoding rejects and cannot be reused',async()=>{
 for(const bytes of [Buffer.from([7]),Buffer.from([1,1,0,0,0,0])]){const inflater=make();try{const error=await rejected(inflater.decode(bytes,1),'Z_DATA_ERROR');assert.strictEqual(await rejected(inflater.decode(deflateRawSync(Buffer.from('x')),1)),error);}finally{await guard(inflater.close());}}
});
await test('trailing bytes and concatenated streams rejected',async()=>{
 const encoded=deflateRawSync(Buffer.from('sample'));for(const suffix of [Buffer.from([0]),encoded]){const inflater=make();try{await rejected(inflater.decode(Buffer.concat([encoded,suffix]),6),'ERR_PAGED_INFLATE_TRAILING');}finally{await guard(inflater.close());}}
});
await test('oversized decoded stream is stopped while output is collected',async()=>{
 const inflater=make({chunkSize:64});try{await rejected(inflater.decode(deflateRawSync(Buffer.alloc(65536,65)),8),'ERR_PAGED_INFLATE_LENGTH');assert.equal(inflater.pending,undefined);assert.equal(inflater.stream.destroyed,true);}finally{await guard(inflater.close());}
});
await test('decoded length below declared size rejected',async()=>{const inflater=make();try{await rejected(inflater.decode(deflateRawSync(Buffer.from('small')),6),'ERR_PAGED_INFLATE_LENGTH');}finally{await guard(inflater.close());}});
await test('invalid size and input declarations allocate no stream',async()=>{
 const inflater=make({maxRawBytes:128,maxCompressedBytes:128});for(const length of [-1,129,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER])await rejected(inflater.decode(Buffer.from([3,0]),length));await rejected(inflater.decode(Buffer.alloc(129),0));await rejected(inflater.decode('bytes',0));assert.equal(inflater.stream,undefined);assert.equal((await guard(inflater.decode(Buffer.from([3,0]),0))).length,0);await guard(inflater.close());
});
await test('same instance overlap rejects without disturbing active decode',async()=>{
 const inflater=make(),raw=data(262144),encoded=deflateRawSync(raw);try{const first=inflater.decode(encoded,raw.length);await rejected(inflater.decode(encoded,raw.length),'ERR_PAGED_INFLATE_BUSY');assert.ok((await guard(first)).equals(raw));}finally{await guard(inflater.close());}
});
await test('two query instances can decode concurrently',async()=>{
 const first=make(),second=make();try{await Promise.all([first,second].map(async(inflater,index)=>{for(let i=0;i<32;i++){const raw=data(i*511,index+i+1);assert.ok((await guard(inflater.decode(deflateRawSync(raw),raw.length))).equals(raw));}}));}finally{await Promise.all([guard(first.close()),guard(second.close())]);}
});
await test('pending close rejects, closes the stream, and is idempotent',async()=>{
 const inflater=make(),raw=data(262144),pending=inflater.decode(deflateRawSync(raw),raw.length),closing=inflater.close();await rejected(pending,'ERR_PAGED_INFLATE_CLOSED');await guard(closing);await guard(inflater.close());await rejected(inflater.decode(deflateRawSync(raw),raw.length),'ERR_PAGED_INFLATE_CLOSED');
});
await test('unused close and later decode reject without native allocation',async()=>{const inflater=make();await guard(inflater.close());await guard(inflater.close());assert.equal(inflater.stream,undefined);await rejected(inflater.decode(Buffer.from([3,0]),0),'ERR_PAGED_INFLATE_CLOSED');});
await test('pre-aborted signal preserves its reason without native allocation',async()=>{
 const inflater=make(),controller=new AbortController(),reason=new Error('pre-aborted');controller.abort(reason);assert.strictEqual(await rejected(inflater.decode(Buffer.from([3,0]),0,{signal:controller.signal})),reason);assert.equal(inflater.stream,undefined);await guard(inflater.close());
});
await test('active abort preserves its reason and cannot leave a pending promise',async()=>{
 const inflater=make(),controller=new AbortController(),reason=new Error('active-abort'),raw=data(262144),pending=inflater.decode(deflateRawSync(raw),raw.length,{signal:controller.signal});controller.abort(reason);assert.strictEqual(await rejected(pending),reason);await guard(inflater.close());
});
await test('null and primitive abort reasons preserved before and during decode',async()=>{
 for(const reason of [null,false,0,'cancelled']){
  for(const active of [false,true]){
   const inflater=make(),controller=new AbortController(),raw=data(262144);
   if(!active)controller.abort(reason);
   const pending=inflater.decode(deflateRawSync(raw),raw.length,{signal:controller.signal});
   if(active)controller.abort(reason);
   assert.strictEqual(await rejected(pending),reason);
   assert.strictEqual(await rejected(inflater.decode(Buffer.from([3,0]),0)),reason);
   await guard(inflater.close());
  }
 }
});
await test('earlier abort listener cannot suppress cancellation',async()=>{
 const inflater=make(),controller=new AbortController(),reason=new Error('unblockable-abort'),raw=data(262144);
 controller.signal.addEventListener('abort',event=>event.stopImmediatePropagation());
 const pending=inflater.decode(deflateRawSync(raw),raw.length,{signal:controller.signal});
 controller.abort(reason);assert.strictEqual(await rejected(pending),reason);await guard(inflater.close());
});
await test('decodeInto uses only its caller-owned view and preserves owned decode output', async () => {
  const inflater = make(), storage = Buffer.alloc(80, 0xa5), output = storage.subarray(9, 74);
  const first = data(65, 99);
  try {
    const held = await guard(inflater.decode(deflateRawSync(first), first.length));
    for (const seed of [1, 2, 3]) {
      const raw = data(output.length, seed);
      assert.strictEqual(await guard(inflater.decodeInto(deflateRawSync(raw), output)), output);
      assert.deepEqual(output, raw);
      assert(storage.subarray(0, 9).every(byte => byte === 0xa5));
      assert(storage.subarray(74).every(byte => byte === 0xa5));
      assert.deepEqual(held, first);
    }
  } finally { await guard(inflater.close()); }
});
await test('decode and decodeInto share one serial owner', async () => {
  for (const intoFirst of [false, true]) {
    const inflater = make(), raw = data(65536), packed = deflateRawSync(raw), output = Buffer.alloc(raw.length);
    try {
      const active = intoFirst ? inflater.decodeInto(packed, output) : inflater.decode(packed, raw.length);
      const overlap = intoFirst ? inflater.decode(packed, raw.length) : inflater.decodeInto(packed, output);
      await rejected(overlap, 'ERR_PAGED_INFLATE_BUSY');
      assert.deepEqual(await guard(active), raw);
    } finally { await guard(inflater.close()); }
  }
});
await test('decodeInto length mismatch fails closed', async () => {
  const raw = data(65), packed = deflateRawSync(raw);
  for (const length of [64, 66]) {
    const inflater = make();
    try {
      const error = await rejected(inflater.decodeInto(packed, Buffer.alloc(length)), 'ERR_PAGED_INFLATE_LENGTH');
      assert.strictEqual(await rejected(inflater.decode(packed, raw.length)), error);
    } finally { await guard(inflater.close()); }
  }
});
await test('decodeInto cancellation and close release pending ownership', async () => {
  const raw = data(262144), packed = deflateRawSync(raw);
  {
    const inflater = make(), controller = new AbortController(), reason = new Error('decodeInto-abort');
    try {
      const active = inflater.decodeInto(packed, Buffer.alloc(raw.length), { signal: controller.signal });
      controller.abort(reason);
      assert.strictEqual(await rejected(active), reason);
    } finally { await guard(inflater.close()); }
  }
  {
    const inflater = make();
    const active = inflater.decodeInto(packed, Buffer.alloc(raw.length)), closing = inflater.close();
    await rejected(active, 'ERR_PAGED_INFLATE_CLOSED'); await guard(closing);
  }
});
await test('decodeInto rejects truncated and trailing compressed input', async () => {
  const raw = data(65), packed = deflateRawSync(raw);
  for (const input of [packed.subarray(0, packed.length - 1), Buffer.concat([packed, Buffer.from([0])])]) {
    const inflater = make();
    try {
      const error = await rejected(inflater.decodeInto(input, Buffer.alloc(raw.length)));
      assert.strictEqual(await rejected(inflater.decodeInto(packed, Buffer.alloc(raw.length))), error);
    } finally { await guard(inflater.close()); }
  }
});
await test('decodeInto preserves a falsy pre-abort reason and stops writing after close', async () => {
  const raw = data(65536), packed = deflateRawSync(raw);
  {
    const inflater = make(), controller = new AbortController(); controller.abort(0);
    try { assert.strictEqual(await rejected(inflater.decodeInto(packed, Buffer.alloc(raw.length), { signal: controller.signal })), 0); }
    finally { await guard(inflater.close()); }
  }
  {
    const inflater = make(), output = Buffer.alloc(raw.length, 0x5a);
    const active = inflater.decodeInto(packed, output), closing = inflater.close();
    await rejected(active, 'ERR_PAGED_INFLATE_CLOSED'); await guard(closing);
    const afterClose = Buffer.from(output);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(output, afterClose);
  }
});
const source=await readFile(new URL('./query-inflater.mjs',import.meta.url));
const receipt={scope:'Inflater semantics, bounded output and ownership checks',node:process.version,sourceSha256:createHash('sha256').update(source).digest('hex'),completed:new Date().toISOString(),cases,limitations:['Raw deflate has no checksum; bit changes that remain a valid stream require format checks or a checksum.','Native allocation and corpus latency are not measured by this semantics suite.']};
console.log(JSON.stringify(receipt,null,2));
