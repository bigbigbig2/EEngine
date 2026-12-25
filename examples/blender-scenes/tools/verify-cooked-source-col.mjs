import assert from "node:assert/strict";
import {readFile,writeFile} from "node:fs/promises";
import {resolve,relative} from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
import {readBlob} from "../../../engine/tools/asset-release-accounting.mjs";
import {verifyAssetRelease} from "../../../engine/tools/asset-package-planner.mjs";
import {openOegPackV7,decodeOegPackV7Page} from "../../../engine/.test-dist/assets/OegPackV7.js";
import {MemoryRangeReadablePackV6} from "../../../engine/.test-dist/assets/OegPackRange.js";
import {descriptorFromOegPack} from "../../../engine/.test-dist/assets/geometry-product/OegPackProductProvider.js";
import {geometryQueryIndex,decodeGeometryQueryPage,geometryQueryPrimitiveIdentity} from "../../../engine/.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import {decodeGroupHeaderV4} from "../../../engine/.test-dist/assets/GeometryAbiV4.js";
import {decodeMeshletHeaderV5,decodeMeshletPositionsV5,GEOMETRY_V5_MESHLET_HEADER_BYTES as MH} from "../../../engine/.test-dist/assets/GeometryAbiV5.js";
import {decodeGeometryColor} from "../../../engine/.test-dist/assets/GeometryAssetPackage.js";
const [glbPath,releaseDir,reportPath]=process.argv.slice(2,5).map(p=>resolve(p));
const [material='white_glossPaint',...targetMeshes]=process.argv.slice(5);
const glb=await readFile(glbPath), hash=b=>createHash("sha256").update(b).digest("hex");
const jsonLen=glb.readUInt32LE(12),doc=JSON.parse(glb.subarray(20,20+jsonLen)),bin=28+jsonLen;
const readAccessor=(id,kind)=>{
 const a=doc.accessors[id],v=doc.bufferViews[a.bufferView],n={SCALAR:1,VEC3:3,VEC4:4}[a.type],size={5123:2,5126:4}[a.componentType];
 assert.equal(a.componentType,kind);assert.ok(size&&n&&!a.sparse);
 return Array.from({length:a.count},(_,i)=>Array.from({length:n},(_,k)=>{
 const at=bin+(v.byteOffset??0)+(a.byteOffset??0)+i*(v.byteStride??n*size)+k*size;
 return kind===5123?glb.readUInt16LE(at):glb.readFloatLE(at);
 }));
};
const refs=(targetMeshes.length?targetMeshes.map(Number):[5,7]).map(mesh=>{
 const p=doc.meshes[mesh].primitives[0],positions=readAccessor(p.attributes.POSITION,5126),colors=readAccessor(p.attributes.COLOR_0,5123), indices=readAccessor(p.indices,5123).flat();
 assert.equal(doc.accessors[p.attributes.COLOR_0].normalized,true);
 return {mesh,positions,colors,indices,seen:new Set(),samples:0,maxError:0,maxPosition:0};
});
const vendor=fileURLToPath(new URL("../../../engine/.test-dist/assets/codec/vendor/geometry-zstd/",import.meta.url));
const originalFetch=globalThis.fetch;
globalThis.fetch=async(input,init)=>{
 if(input instanceof URL&&input.protocol==="file:"){
 assert.ok(["source.json","geometry_zstd.wasm"].includes(relative(vendor,fileURLToPath(input))));
 return new Response(await readFile(input));
 } return originalFetch(input,init);
};
const receipt=await verifyAssetRelease(releaseDir),rows=receipt.rows;
const product=async id=>JSON.parse(await readBlob(releaseDir,rows,id));
const scene=await product(receipt.root.scene);
const compiler=JSON.parse(await readFile(resolve(releaseDir,"compiler-release.json"),"utf8"));
const slot=compiler.sourceMaterialBinding.entries.find(e=>e.exportMaterial===material).productIndex;
const models=(await Promise.all(scene.models.map(product))).filter(m=>m.materials.includes(slot));
assert.equal(models.length,refs.length);
for (const geometry of new Set(models.map(m=>m.geometry))) {
const geom=await product(geometry),pack=await openOegPackV7(new MemoryRangeReadablePackV6(await readBlob(releaseDir,rows,geom.metadata,64*1024**2)));
const owners=new Map(models.filter(m=>m.geometry===geometry).map(m=>{
 const d=m.domains.find(d=>m.materials[d.slot]===slot),asset=pack.assets[d.asset];
 const ref=refs.find(r=>r.indices.length===asset.sourceTriangleCount*3);
 assert.ok(ref);return [d.asset,ref];
}));
const descriptor=descriptorFromOegPack(pack),query=geometryQueryIndex(descriptor),permutations=[[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]];
for(const [pageId,page] of pack.pages.entries()){
 const pair=geom.pages[pageId],decoded=await decodeOegPackV7Page(pageId,await readBlob(releaseDir,rows,pair.geometry),await readBlob(releaseDir,rows,pair.query),page,pack.groups,pack.vertexFormats,true);
 const view=new DataView(decoded.bytes.buffer,decoded.bytes.byteOffset,decoded.bytes.byteLength),mapping=decodeGeometryQueryPage(descriptor,pageId,decoded.queryBytes);
 for(let group=page.firstGroup;group<page.firstGroup+page.groupCount;group++){
 const entry=pack.groups[group],owner=query.view.getUint32(query.groups+group*64+4,true),ref=owners.get(owner);if(!ref)continue;
 const header=decodeGroupHeaderV4(view,entry.offsetInDecodedPage),format=pack.vertexFormats[header.vertexFormatId],firstCluster=query.view.getUint32(query.groups+group*64+8,true);
 assert.ok(format.attributeMask&32);
 for(let c=0;c<header.meshletCount;c++){
 const m=decodeMeshletHeaderV5(view,entry.offsetInDecodedPage+header.meshletHeaderOffset+c*MH);if(m.refineGroupId!==0xffffffff)continue;
 const gv=new DataView(decoded.bytes.buffer,decoded.bytes.byteOffset+entry.offsetInDecodedPage),pos=decodeMeshletPositionsV5(gv,m,format),
    colorBase=entry.offsetInDecodedPage+m.vertexByteOffset+format.colorOffset*m.vertexCount;
 const asset={vertexStreamDescriptors:[{semantic:"color",dataByteOffset:colorBase,elementStride:4,dataType:"uint8",componentCount:4,normalized:true,vertexCount:m.vertexCount,flags:0,decodeScale:[1,1,1,1],decodeBias:[0,0,0,0]}],vertexStreamData:decoded.bytes};
 for(let t=0;t<m.triangleCount;t++){
 const id=geometryQueryPrimitiveIdentity(mapping,firstCluster+c,t);assert.ok(id<ref.indices.length/3&&!ref.seen.has(id));ref.seen.add(id);
 const loc=[0,1,2].map(k=>view.getUint8(entry.offsetInDecodedPage+m.triangleByteOffset+t*3+k)),source=ref.indices.slice(id*3,id*3+3);
 let best=null;
 for(const perm of permutations){
 let maxPos=0,maxColor=0;for(let k=0;k<3;k++){
 const i=loc[k],j=source[perm[k]],color=decodeGeometryColor(asset,i);assert.ok(color);
 for(let a=0;a<3;a++)maxPos=Math.max(maxPos,Math.abs(pos[i*3+a]-ref.positions[j][a]));
 for(let a=0;a<4;a++)maxColor=Math.max(maxColor,Math.abs(color[a]-ref.colors[j][a]/65535));
 }
 if(!best||maxPos<best.maxPos-1e-9||Math.abs(maxPos-best.maxPos)<=1e-9&&maxColor<best.maxColor)best={maxPos,maxColor};
 }
 assert.ok(best.maxPos<=2**format.positionStepLog2/2+1e-7,JSON.stringify({mesh:ref.mesh,id,best}));
 assert.ok(best.maxColor<=.5/255+1e-7,JSON.stringify({mesh:ref.mesh,id,best}));
 ref.maxPosition=Math.max(ref.maxPosition,best.maxPos);ref.maxError=Math.max(ref.maxError,best.maxColor);ref.samples+=3;
 }
 }
 }
}
}
for(const ref of refs)assert.equal(ref.seen.size,ref.indices.length/3);
const report={schema:"eengine-source-col-production-proof-v1",sourceSha256:hash(glb),releaseId:receipt.root.releaseId,material,slot,meshes:refs.map(({mesh,seen,samples,maxError,maxPosition})=>({mesh,triangles:seen.size,samples,maxError,maxPosition})),quantization:"linear-unorm8",bound:.5/255};
await writeFile(reportPath,JSON.stringify(report,null,2)+"\n",{flag:"wx"});console.log(report);