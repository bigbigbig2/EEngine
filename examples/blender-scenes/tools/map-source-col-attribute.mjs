/** Change selected source-verified material primitives to use original Col from
 * COLOR_1 instead of COLOR_0's dummy white. Do not alter BIN payload or unrelated attributes.
 * Only complete per-material source proofs permit this mapping. */
import fs from "node:fs/promises";
import {createHash} from "node:crypto";
import path from "node:path";
const [src,proofPath,dst,receiptPath,...requested]=process.argv.slice(2);
if(!src||!proofPath||!dst||!receiptPath||!requested.length||path.resolve(src)===path.resolve(dst))throw Error("Expected source.glb proof.json output.glb receipt.json material...");
const old=await fs.readFile(src),proof=JSON.parse(await fs.readFile(proofPath,"utf8"));
const hash=b=>createHash("sha256").update(b).digest("hex");
if(hash(old)!==proof.glbSha256||old.readUInt32LE(0)!==0x46546c67||old.readUInt32LE(4)!==2||old.readUInt32LE(8)!==old.length)throw Error("GLB source identity mismatch");
const jsonLen=old.readUInt32LE(12);if(old.readUInt32LE(16)!==0x4e4f534a)throw Error("GLB first chunk not JSON");
const gltf=JSON.parse(old.subarray(20,20+jsonLen).toString("utf8")),tail=old.subarray(20+jsonLen);
const edits=[];
for(const material of requested){
 const actual=[];
 for(let m=0;m<gltf.meshes.length;m++)for(let i=0;i<gltf.meshes[m].primitives.length;i++){
  const p=gltf.meshes[m].primitives[i];
  if(gltf.materials[p.material]?.name===material)actual.push({m,i,p});
 }
 if(!actual.length)throw Error("No source material primitives "+material);
 for(const {m,i,p} of actual){
  const verified=proof.results.filter(r=>r.meshIndex===m&&r.primitiveIndex===i&&r.material===material);
  const r=verified[0],a=p.attributes;
  if(verified.length!==1||r.status!=="PASS"||!r.dummyWhite||!r.matches?.length||a.COLOR_0!==r.color0Accessor||a.COLOR_1!==r.color1Accessor)
   throw Error("Unverified source attribute "+material+" "+m+":"+i);
  const oldColor=gltf.accessors[a.COLOR_0],newColor=gltf.accessors[a.COLOR_1];
  if(oldColor.componentType!==5121||!oldColor.normalized||newColor.componentType!==5123||!newColor.normalized||oldColor.count!==newColor.count||newColor.type!=="VEC4")throw Error("Color accessor format differs");
  edits.push({material,meshIndex:m,primitiveIndex:i,from:a.COLOR_0,to:a.COLOR_1,triangleCount:r.triangleCount,sourceMatches:r.matches});
  a.COLOR_0=a.COLOR_1;
 }
}
const encoded=Buffer.from(JSON.stringify(gltf)),jsonPadded=Buffer.alloc((encoded.length+3)&~3,0x20);encoded.copy(jsonPadded);
const header=Buffer.alloc(20);old.copy(header,0,0,20);header.writeUInt32LE(jsonPadded.length,12);header.writeUInt32LE(20+jsonPadded.length+tail.length,8);
const next=Buffer.concat([header,jsonPadded,tail]);
await fs.writeFile(dst,next,{flag:"wx"});
const receipt={schema:"eengine-source-col-mapping-v1",sourceSha256:hash(old),patchedSha256:hash(next),unchangedBinSha256:hash(tail),proofSha256:hash(await fs.readFile(proofPath)),edits};
await fs.writeFile(receiptPath,JSON.stringify(receipt,null,2)+"\n",{flag:"wx"});console.log(JSON.stringify(receipt));
