import assert from "node:assert/strict";
import {GraphicsContext} from "../../.test-dist/gpu/GraphicsContext.js";
import {GPUCommandContext} from "../../.test-dist/framegraph/GPUCommandContext.js";
import {GeometryProductMultiRuntimeV1} from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_STRIDE,packGpuInstanceRecord} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {createDefaultWebGeometryCookerModule,encodeWebCanonicalGeometryV1,encodeWebGeometryCookRecipeV1,WEB_GEOMETRY_ATTRIBUTE_POSITION,WEB_GEOMETRY_ATTRIBUTE_UV0,WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,WEB_GEOMETRY_MESHLET_OPAQUE} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import {cookWasmGeometryProductRevisionV1} from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import {geometryQueryTransformsWgsl} from "../../.test-dist/shaders/geometry_query_instances.js";
import {GI_SCENE_HIT_BYTES,GI_SCENE_RAY_BYTES} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {giCwbvh8TraceWgsl} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import {GiSceneQuery} from "../../.test-dist/render/gi/GiSceneQuery.js";
import {compareCore8Sah} from "../../../examples/shared/breakthrough-sah-kernel.mjs";
import {buildAdversarialMultiPageGeometry} from "./r202-finite-stack-closest-hit-gpu.mjs";
import {giCwbvh8BuildTrianglesWgsl} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
const STORAGE=()=>GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
const entry=(binding,buffer)=>({binding,resource:{buffer}});
async function createPipe(device,code,entryPoint,label){return device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint}});}

/** Reconstitute the immutable original 1–4 bank shader. Only bank bindings,
 * reader dispatch and upper bound differed across the historical variants. */
export function oldBankProfile(one,banks){
 if(!Number.isInteger(banks)||banks<1||banks>4)throw Error("unknown old bank profile");
 if(banks===1)return one;
 const first="@group(0) @binding(0) var<storage, read> resident_bank_0: array<u32>;\n";
 const originalRead="fn resident_bank_word(_bank: u32, word: u32) -> u32 { return resident_bank_0[word]; }";
 const start=first+originalRead;
 if(!one.includes(start)||!one.includes("  return 0u;\n}\n\n")||!one.includes("bank < 1u &&"))throw Error("original reference template changed");
 const declarations=Array.from({length:banks},(_,i)=>"@group(0) @binding("+i+") var<storage, read> resident_bank_"+i+": array<u32>;").join("\n");
 const branches=Array.from({length:banks},(_,i)=>"  if bank == "+i+"u { return resident_bank_"+i+"[word]; }").join("\n");
 const helper=declarations+"\nfn resident_bank_word(bank: u32, word: u32) -> u32 {\n"+branches+"\n  return 0u;\n}";
 const len0="fn gi_bt_bank_len(bank: u32) -> u32 {\n  if (bank == 0u) {\n    return arrayLength(&resident_bank_0);\n  }\n";
 const extra=Array.from({length:banks-1},(_,j)=>"  if (bank == "+(j+1)+"u) {\n    return arrayLength(&resident_bank_"+(j+1)+");\n  }\n").join("");
 if(!one.includes(len0))throw Error("old bank_len missing");
 return one.replace(start,helper).replace(len0,len0+extra).replace("bank < 1u &&","bank < "+banks+"u &&");
}
export async function runBreakthroughSahGpu(device){
 const graphics=new GraphicsContext(device),products=new GeometryProductMultiRuntimeV1(device,{metadataBytes:4*1024*1024,residency:{configuredCapacityBytes:16*1024*1024}});
 const allocations=[];let lease=null,query=null;const make=(data,usage=STORAGE())=>{const b=device.createBuffer({size:typeof data==="number"?data:data.byteLength,usage});allocations.push(b);if(typeof data!=="number")device.queue.writeBuffer(b,0,data);return b;};
 try{
  const cooker=await createDefaultWebGeometryCookerModule(),{canonical}=buildAdversarialMultiPageGeometry();
  const cooked=await cookWasmGeometryProductRevisionV1(cooker,canonical,encodeWebGeometryCookRecipeV1(),{producerId:"core8-node-mechanism-r202",producerVersion:"1",revision:1,sourceIdentityKind:"content-sha256",sourceIdentityHash:new Uint8Array(32).fill(0x22),maxDecodedProductBytes:16*1024*1024});
  const loaded=await products.load({descriptor:cooked.product,readPage:cooked.readPage.bind(cooked),release:cooked.release.bind(cooked)});
  lease=loaded.residency.retainQueryGeometry(undefined,8*1024*1024);
  const mat=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
  const sourceBytes=new Uint8Array(GPU_INSTANCE_RECORD_STRIDE);
  sourceBytes.set(packGpuInstanceRecord({geometryRecordIndex:lease.assetReferenceBegin,geometryGeneration:lease.productGeneration,productTableSlot:lease.productTableSlot,instanceLifetimeGeneration:1,materialHandle:11,flags:GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|GPU_INSTANCE_FLAGS.CastsShadow|GPU_INSTANCE_FLAGS.DoubleSided,debugId:1,boundsSphere:[5.5,-1.5,0,10],boundsMin:[.1,-5.6,-2.1],boundsMax:[11.3,2.1,2.1],currentObjectToWorld:mat,previousObjectToWorld:mat}));
  const source={sourceSnapshot:make(sourceBytes),count:1,records:make(256),bounds:make(64)},lineage=make(Uint32Array.of(1,1,0,1));
  const transform=await createPipe(device,geometryQueryTransformsWgsl(),"main","Actual fixture transforms");
  const bg=device.createBindGroup({layout:transform.getBindGroupLayout(0),entries:[source.sourceSnapshot,lineage,source.records,source.bounds].map((buffer,binding)=>entry(binding,buffer))});
  const count=4096,data=new Float32Array(count*GI_SCENE_RAY_BYTES/4),u=new Uint32Array(data.buffer);
  // Fixed stratified control: same actual physical geometry as R202, half
  // nearly parallel primary/shadow, half broad hemisphere proposals. These
  // are generated analytic rays, explicitly not a natural atrium corpus.
  for(let i=0;i<count;i++){
    const a=((i%64)+.5)/64,b=((Math.floor(i/64)%32)+.5)/32;
    const x=12,y=-1.5+3.3*a,z=-1.5+3.3*b;
    let d=[-1,(a-.5)*.015,(b-.5)*.015];
    if(i>=count/2){const zz=Math.sqrt(a),phi=2*Math.PI*b,r=Math.sqrt(1-zz*zz);d=[-zz,r*Math.cos(phi),r*Math.sin(phi)];}
    const len=Math.hypot(...d);data.set([x,y,z,.004,...d.map(v=>v/len),20],i*12);u[i*12+9]=8;
  }
  const rays=make(data),firstHits=make(count*GI_SCENE_HIT_BYTES);
  query=await GiSceneQuery.create(device,source,[lease],12*1024*1024,undefined,undefined,true,true,undefined,"WorldSceneQuery",true,{stackDepth:16,maxWaves:8});
  const command=GPUCommandContext.create(graphics,"Renderer/visibility-frame");
  try{const pass=command.gpu_encoder.beginComputePass({label:"Actual one-time fixture prepare"});pass.setPipeline(transform);pass.setBindGroup(0,bg);pass.dispatchWorkgroups(1);pass.end();query.encode(command,rays,firstHits,count);command.finish();await command.gpuDone;}
  finally{if(!command.closed)command.abort();}
  const actualCount=count-1,groups=Math.ceil(actualCount/64),queue=new Uint32Array(16+count);
  queue.set([groups,1,1,actualCount,groups,1,1,actualCount,groups,1,1,actualCount,actualCount]);
  for(let i=0;i<actualCount;i++)queue[16+i]=actualCount-1-i;
  const selected=make(queue,STORAGE()|GPUBufferUsage.INDIRECT);
  const banks=query.geometryAttributeResources.bankCount;
  const original=await fetch("/engine/tests/oracle/reference/gi-micro-build-fixed-1b.wgsl");
  if(!original.ok)throw Error("Exact pre-candidate builder unavailable: "+original.status);
  const oldBuild=oldBankProfile(await original.text(),banks),newBuild=giCwbvh8BuildTrianglesWgsl(banks),trace=giCwbvh8TraceWgsl(true,banks,false,16,false,false,true,false,false,true,{distance:false,domain:false,opticalClosest:true,accountWork:false},true);
  const result=await compareCore8Sah(device,query,rays,count,selected,actualCount,oldBuild,newBuild,trace,{spawnFixture(raw){
    const f=new Float32Array(raw.buffer,raw.byteOffset,raw.length);let spawnCount=0;
    for(let i=0;i<actualCount;i++){
      const j=i*20,at=i*12;if(i%4!==0||raw[j]!==1)continue;
      const packed=raw[j+15],row=packed>>>7,dir=raw[j+18],record=dir+8+row*28,t=f[j+8];
      if(record>=0x07ffffff||!Number.isFinite(t)||t<0)continue;
      for(let axis=0;axis<3;axis++)data[at+axis]=Math.fround(data[at+axis]+data[at+4+axis]*t);
      data[at+3]=0;u[at+8]=(raw[j+1]+1)<<4;u[at+9]=(record<<5)|24;u[at+11]=packed;spawnCount++;
    }
    if(spawnCount===0)throw Error("No actual authored source spawn fixture");
    data[12+4]=0;data[12+5]=0;data[12+6]=0;device.queue.writeBuffer(rays,0,data);return spawnCount;
  }});
  if(result.unknown===0||result.hit===0)throw Error("Hit/unknown controls lost");
  return {...result,fixture:"Actual R202 cooked multipage geometry, fixed analytic 4096 rays; no natural performance claim"};

 }finally{await device.queue.onSubmittedWorkDone();if(query)await query.retire();lease?.release();for(const b of allocations)b.destroy();products.destroy();graphics.destroy();}
}
