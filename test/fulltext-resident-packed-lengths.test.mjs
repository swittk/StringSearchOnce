import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { prepareDenseDocumentLengths } from '../src/fulltext/runtime/dense-document-lengths.mjs';
import { createPackedDocumentLengthOwner } from '../src/fulltext/runtime/packed-document-lengths-storage.mjs';
import { encodePackedDocumentLengths, PACKED_DOCUMENT_LENGTH_ENCODING, PACKED_DOCUMENT_LENGTH_FILE }
  from '../src/fulltext/runtime/packed-document-lengths-codec.mjs';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture(values, wire = encodePackedDocumentLengths(values)) {
  const manifest = { documents: values.length, totalTokens: values.reduce((a,b) => a+b, 0) };
  const pin = { bytes: wire.length, sha256: hash(wire) };
  const compactManifest = { payload: { bytes: 0, sha256: 'a'.repeat(64) },
    directory: { bytes: 0, sha256: 'b'.repeat(64) },
    remappedDocuments: { lengths: { encoding: PACKED_DOCUMENT_LENGTH_ENCODING, file: pin } } };
  const backing = Buffer.alloc(wire.length + 16384);
  wire.copy(backing, 8192);
  const store = { sizes: { [PACKED_DOCUMENT_LENGTH_FILE]: wire.length }, calls: [],
    async read(name, at, length) {
      assert.equal(name, PACKED_DOCUMENT_LENGTH_FILE); this.calls.push([at, length]);
      return backing.subarray(8192 + at, 8192 + at + length);
    } };
  return { manifest, compactManifest, store, backing, wire, pin,
    budgetBytes: wire.length + 256 + 8192 };
}
const lengths = Array.from({ length: 2561 }, (_, i) => i % 254);
for (const [i,value] of [0,254,255,256,383,384,65534,65535,65536,0xffffffff].entries()) {
  lengths[i * 257] = value;
}
lengths[511] = 0xffffffff; lengths[512] = 255; lengths[1023] = 65535; lengths[2560] = 65536;

test('resident packed lengths own fewer bytes and retain every exact uint32 and logical uint16 value', async () => {
  const f = fixture(lengths), owner = await prepareDenseDocumentLengths(f);
  const expected = Buffer.alloc(lengths.length * 2);
  for (let i=0;i<lengths.length;i++) expected.writeUInt16LE(Math.min(lengths[i],65535),i*2);
  assert(owner.enabled); assert.equal(owner.preparation.mode, 'resident-packed');
  assert.equal(owner.preparation.preparedRows,lengths.length);
  assert.equal(owner.preparation.planeSha256,hash(expected));
  assert.equal(owner.preparation.storedPlaneSha256,hash(f.wire));
  assert.equal(owner.preparation.maximumLength,0xffffffff);
  assert.equal(owner.preparation.sourceLengthSum,f.manifest.totalTokens);
  assert.equal(owner.preparation.planeBackingBytes,f.wire.length);
  assert.equal(owner.preparation.validationScratchBytes,1024);
  assert(owner.preparation.maximumBorrowedLengthRangeBackingBytes > f.wire.length);
  assert.equal(owner.snapshot().reservationBytes,f.wire.length+256);
  assert.equal(owner.cache.maxBytes,8192);
  owner.assertGeneration(f.manifest,f.compactManifest,f.store);
  assert.throws(()=>owner.assertGeneration({...f.manifest},f.compactManifest,f.store));
  for(let i=lengths.length-1;i>=0;i--) {
    assert.equal(owner.readEncodedLength(i),Math.min(lengths[i],65535));
    assert.equal(owner.readFullLength(i),lengths[i]);
  }
  const paged=createPackedDocumentLengthOwner({store:f.store,pin:f.pin,documents:lengths.length,
    cache:owner.cache,denseLengths:owner});
  await paged.ensureHeader();
  for(const ordinal of [0,511,512,1023,2056,2560]) {
    const page=await paged.readPage(Math.floor(ordinal/512));
    assert.equal(paged.readFullLength(page.lengths,ordinal),lengths[ordinal]);
  }
  paged.close(); owner.cache.clear(); f.backing.fill(0);
  for(let i=0;i<lengths.length;i++) assert.equal(owner.readFullLength(i),lengths[i]);
  owner.close(); assert.equal(owner.retained,0); assert.equal(owner.enabled,false);
  assert.throws(()=>owner.readEncodedLength(0)); assert.throws(()=>owner.assertGeneration(f.manifest,f.compactManifest,f.store));
});

test('resident packed selection obeys the exact shared budget and leaves optional raw planes unchanged', async () => {
  const f=fixture(lengths);
  const paged=await prepareDenseDocumentLengths({...f,budgetBytes:f.wire.length+255});
  assert.equal(paged.enabled,false); assert.equal(paged.preparation.mode,'paged'); paged.close();
  const raw=Buffer.alloc(lengths.length*2);
  lengths.forEach((value,i)=>raw.writeUInt16LE(Math.min(value,65535),2*i));
  f.compactManifest.documentLengths={encoding:'uint16-le-65535-overflow',file:{bytes:raw.length,sha256:hash(raw)}};
  f.store.sizes['document-lengths.u16']=raw.length;
  const read=f.store.read;
  f.store.read=function(name,at,n){return name==='document-lengths.u16'?Promise.resolve(raw.subarray(at,at+n)):read.call(this,name,at,n);};
  const owner=await prepareDenseDocumentLengths({...f,budgetBytes:raw.length+256});
  assert.equal(owner.preparation.mode,'dense'); assert.equal(owner.preparation.planeBackingBytes,raw.length);
  for(let i=0;i<lengths.length;i++) assert.equal(owner.readEncodedLength(i),Math.min(lengths[i],65535));
  owner.close();
});

test('resident packed opening rejects malformed extents and canonical exceptions even with a matching file hash', async () => {
  const examples=[];
  const badDirectory=Buffer.from(encodePackedDocumentLengths(lengths));
  badDirectory.writeUInt32LE(badDirectory.readUInt32LE(32)+1,32); examples.push(badDirectory);
  const badHeader=Buffer.from(encodePackedDocumentLengths(lengths));badHeader.writeUInt32LE(1,28);examples.push(badHeader);
  const single=Array(1024).fill(1);single[0]=255;
  const malformed=Buffer.from(encodePackedDocumentLengths(single));
  malformed[malformed.readUInt32LE(32)+512]=128; examples.push({values:single,bytes:malformed});
  for(const example of examples) {
    const f=Buffer.isBuffer(example)?fixture(lengths,example):fixture(example.values,example.bytes);
    await assert.rejects(prepareDenseDocumentLengths(f));
  }
  const wrongHash=fixture(lengths);wrongHash.compactManifest.remappedDocuments.lengths.file.sha256='0'.repeat(64);
  await assert.rejects(prepareDenseDocumentLengths(wrongHash),/SHA-256 mismatch/);
  const short=fixture(lengths);const read=short.store.read;
  short.store.read=async function(...args){return (await read.apply(this,args)).subarray(1);};
  await assert.rejects(prepareDenseDocumentLengths(short),/inexact read/);
});

test('resident packed opening cooperates with cancellation and preserves arbitrary rejection identity', async () => {
  const f=fixture(Array.from({length:100000},(_,i)=>i%255)),controller=new AbortController();
  const reason={cancelled:true};setImmediate(()=>controller.abort(reason));
  let caught;
  try {await prepareDenseDocumentLengths({...f,signal:controller.signal});} catch(error){caught=error;}
  assert.strictEqual(caught,reason);
  assert(f.store.calls.reduce((n,row)=>n+row[1],0)<f.wire.length);
  const g=fixture(lengths);g.store.read=async()=>{throw reason;};
  try {await prepareDenseDocumentLengths(g);assert.fail('must reject');} catch(error){assert.strictEqual(error,reason);}
});

test('reentrant and concurrent preparation keep independent owners and caches', async () => {
  const f=fixture(lengths),g=fixture(lengths),read=f.store.read;let peer;
  f.store.read=async function(...args){
    if(!peer){peer=prepareDenseDocumentLengths(g);await peer;}
    return read.apply(this,args);
  };
  const first=await prepareDenseDocumentLengths(f),second=await peer;
  assert.notStrictEqual(first.cache,second.cache);
  first.close(); assert.equal(second.readFullLength(511),0xffffffff);
  second.close();
});
