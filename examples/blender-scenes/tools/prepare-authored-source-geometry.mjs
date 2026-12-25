/** Private source geometry publication. Preserve original binary chunk prefix
 * and all unrelated geometry/material identities. Missing Col RGB is zero,
 * alpha one, per the pinned Cycles AttributeNode default verified against
 * authenticated source meshes. The original raw source is never modified. */
import assert from "node:assert/strict";
import {readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {resolve,dirname} from "node:path";
const [srcPath,planPath,dstPath,receiptPath]=process.argv.slice(2).map(p=>resolve(p));
assert.notEqual(srcPath,dstPath);
const sha=b=>createHash("sha256").update(b).digest("hex");
const source=await readFile(srcPath),plan=JSON.parse(await readFile(planPath,"utf8"));
assert.equal(sha(source),plan.sourceSha256);
assert.equal(source.readUInt32LE(0),0x46546c67);assert.equal(source.readUInt32LE(4),2);assert.equal(source.readUInt32LE(8),source.length);
const jsonLen=source.readUInt32LE(12);assert.equal(source.readUInt32LE(16),0x4e4f534a);
const doc=JSON.parse(source.subarray(20,20+jsonLen)),binOffset=28+jsonLen,bin=source.subarray(binOffset);
assert.equal(source.readUInt32LE(binOffset-4),0x004e4942);assert.equal(source.readUInt32LE(binOffset-8),bin.length);
assert.equal(doc.buffers.length,1);assert.ok(doc.buffers[0].byteLength<=bin.length&&bin.length-doc.buffers[0].byteLength<4);
const proofs={};
for(const [name,p] of Object.entries(plan.proofs)){
 const raw=await readFile(resolve(dirname(planPath),p.path));assert.equal(sha(raw),p.sha256);proofs[name]=JSON.parse(raw);
}
assert.equal(proofs.col.glbSha256,plan.sourceSha256);assert.equal(proofs.uv.glbSha256,plan.sourceSha256);assert.equal(proofs.orco.sourceSha256,plan.sourceSha256);
const chunks=[bin];let bytes=bin.length;const edits=[],demands=[];
const unique=(a)=>[...new Set(a)];
for(const [material,rule] of Object.entries(plan.materials)){
 const live=doc.materials.map((m,i)=>({m,i})).filter(({m})=>m.name===material);assert.equal(live.length,1);
 const {m,i:materialIndex}=live[0];assert.equal(m.extras?.eengineSourceMaterialContract,rule.contractDigest);
 const actual=[];
 for(let mesh=0;mesh<doc.meshes.length;mesh++)for(let primitive=0;primitive<doc.meshes[mesh].primitives.length;primitive++){
  const p=doc.meshes[mesh].primitives[primitive];if(p.material===materialIndex)actual.push({mesh,primitive,p});
 }
 assert.ok(actual.length);
 const demand=(rule.needUV?8:0)|(rule.needCol?32:0);
 if(demand){
  m.extras.eengineAuthoredSourceGeometry={contractDigest:rule.contractDigest,proofSha256:plan.proofDigest,attributeMask:demand,
    ...(rule.needUV?{uv0Weights:rule.uv0Weights}:{})};demands.push({material,...m.extras.eengineAuthoredSourceGeometry});
 }
 for(const {mesh,primitive,p} of actual){
  const attrs=p.attributes;
  const uv=proofs.uv.results.find(r=>r.material===material&&r.meshIndex===mesh&&r.primitiveIndex===primitive);
  const col=proofs.col.results.find(r=>r.material===material&&r.meshIndex===mesh&&r.primitiveIndex===primitive);
  const runtimeClock=material==="L_wallClock_darkWood"&&proofs.orco.wallClock.matchesRuntimeQuantization===true&&proofs.orco.wallClock.targetTriangles===doc.accessors[p.indices].count/3;
  if(rule.needUV)assert.ok((uv?.status==="PASS"||runtimeClock)&&attrs.TEXCOORD_0!==undefined,`Source UV proof ${material}/${mesh}`);
  if(!rule.needCol)continue;
  const count=doc.accessors[attrs.POSITION].count;
  if(col?.status==="PASS"||runtimeClock){
   assert.equal(col?.dummyWhite,true);assert.equal(attrs.COLOR_0,col.color0Accessor);assert.equal(attrs.COLOR_1,col.color1Accessor);
   const picked=doc.accessors[attrs.COLOR_1];assert.equal(picked.count,count);assert.equal(picked.componentType,5123);assert.equal(picked.normalized,true);assert.equal(picked.type,"VEC4");
   edits.push({material,meshIndex:mesh,primitiveIndex:primitive,from:attrs.COLOR_0,to:attrs.COLOR_1,triangleCount:doc.accessors[p.indices].count/3,proof:runtimeClock?"runtime-quantization":"exact-source-f32"});
   attrs.COLOR_0=attrs.COLOR_1;
  }else{
   assert.equal(col?.status,"NO_COLOR1");assert.equal(attrs.COLOR_1,undefined);assert.equal(uv?.status,"PASS");
   const missing=uv.matches.every(([object,data])=>proofs.orco.missingColor.some(r=>r.material===material&&r.object===object&&r.mesh===data&&r.ColAbsent===true));
   assert.ok(missing&&uv.matches.length,`Source Col absence unproved ${material}/${mesh}`);
   const old=attrs.COLOR_0;
   if(old!==undefined){
    const a=doc.accessors[old],v=doc.bufferViews[a.bufferView];
    assert.equal(a.componentType,5121);assert.equal(a.type,"VEC4");
    for(let j=0;j<count;j++){const at=(v.byteOffset??0)+(a.byteOffset??0)+j*(v.byteStride??4);assert.ok(bin.subarray(at,at+4).every(v=>v===255));}
   }
   const data=Buffer.alloc(count*4);
   for(let j=3;j<data.length;j+=4)data[j]=255;
   const view=doc.bufferViews.length,accessor=doc.accessors.length;
   doc.bufferViews.push({buffer:0,byteOffset:bytes,byteLength:data.length,target:34962});
   doc.accessors.push({bufferView:view,componentType:5121,count,type:"VEC4",normalized:true});
   attrs.COLOR_0=accessor;chunks.push(data);bytes+=data.length;
   edits.push({material,meshIndex:mesh,primitiveIndex:primitive,from:old??null,to:accessor,triangleCount:doc.accessors[p.indices].count/3,proof:"source-attribute-absent-cycles-zero-rgb-one-alpha"});
  }
 }
}
doc.buffers[0].byteLength=bytes;
const encoded=Buffer.from(JSON.stringify(doc)),padded=Buffer.alloc((encoded.length+3)&~3,0x20);encoded.copy(padded);
const header=Buffer.alloc(20);source.copy(header,0,0,20);header.writeUInt32LE(padded.length,12);
const binary=Buffer.concat(chunks),binHeader=Buffer.alloc(8);binHeader.writeUInt32LE(binary.length,0);binHeader.writeUInt32LE(0x004e4942,4);
header.writeUInt32LE(header.length+padded.length+binHeader.length+binary.length,8);
const result=Buffer.concat([header,padded,binHeader,binary]);
assert.ok(binary.subarray(0,bin.length).equals(bin));
await writeFile(dstPath,result,{flag:"wx"});
const receipt={schema:"eengine-authored-source-geometry-map-v2",sourceSha256:sha(source),patchedSha256:sha(result),originalBinPrefixSha256:sha(bin),originalBinBytes:bin.length,newBinBytes:binary.length,proofDigest:plan.proofDigest,edits,demands};
await writeFile(receiptPath,JSON.stringify(receipt,null,2)+"\n",{flag:"wx"});console.log({source:receipt.patchedSha256,edits:edits.length,demands:demands.length,appendedBytes:binary.length-bin.length});