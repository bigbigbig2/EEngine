import assert from "node:assert/strict";
import {AppearanceGraphBuilder,snapshotAppearanceTexture} from "../../.test-dist/material/AppearanceGraph.js";
import {compileAppearanceGraph} from "../../.test-dist/material/AppearanceGraphCompiler.js";
import {lowerNativeMaterial,nativeMaterialParameters} from "../../.test-dist/shaders/native/native_material.js";
import {Texture} from "../../.test-dist/texture/Texture.js";
import {giSceneMaterialWgsl} from "../../.test-dist/shaders/gi/gi_scene_material.js";
// Retired candidate mechanism reference, not a current production owner.
import {giCardEndpointWgsl} from "./reference/retired-gi_card_endpoint.mjs";
import {GI_COARSE_SURFACE_ATLAS as A,GI_SURFACE_CACHE_PRIVATE_LAYOUT as L,GI_SOURCE_CARD_DESCRIPTOR_WORDS as DW} from "../../.test-dist/shaders/gi/gi_surface_attachment.js";
import {GI_CURRENT_LIGHTING_FIELD_CAPACITY as C,GI_CURRENT_LIGHTING_FIELD_WORDS as W,GI_CLF_SPATIAL_MAP_CAPACITY as M,GI_CURRENT_LIGHTING_FIELD_MAGIC as MAGIC} from "../../.test-dist/shaders/gi/gi_current_lighting_field.js";
import {GI_CURRENT_FIELD_OUTGOING_TAG as OUT,GI_F90_DEFERRED_TAG as PENDING} from "../../.test-dist/shaders/gi/gi_source_exact_tags.js";
import {giCompactFactArenaFooter,giCompactFactArenaLayout} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {GPU_INSTANCE_FLAGS as F} from "../../.test-dist/gpu/GpuInstanceAbi.js";
const mix=v=>{v=Math.imul(v^(v>>>16),0x7feb352d);v=Math.imul(v^(v>>>15),0x846ca68b);return (v^(v>>>16))>>>0;};
const home=(x,y,z)=>mix(mix(mix(x)^y)^z^Math.imul(4,0x9e3779b9))&255;
export async function runCardEndpointCurrentGpu(device){
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC,all=[];
 const make=(x,usage=U)=>{const b=device.createBuffer({size:typeof x==="number"?x:x.byteLength,usage});all.push(b);if(typeof x!=="number")device.queue.writeBuffer(b,0,x);return b;};
 const pipe=(code,entryPoint="main")=>device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint}});
 const bg=(p,i,es)=>device.createBindGroup({layout:p.getBindGroupLayout(i),entries:es}),B=(binding,buffer)=>({binding,resource:{buffer}});
 const info=()=>{const g=new AppearanceGraphBuilder(),uv=g.input("uv0",2,"surface",undefined,"uv0"),sample=g.texture(snapshotAppearanceTexture(new Texture(),"linear-rgb"),uv);g.output("baseColor",g.swizzle(sample,[0,1,2]));for(const [key,value] of Object.entries({roughness:.8,diffuseRoughness:.6,normalTS:[0,0,1],occlusion:.8,ior:1.5,specularWeight:1,metallic:0}))g.output(key,g.parameter(key,value));return lowerNativeMaterial(compileAppearanceGraph(g.build()));};
 const rawProgram=info();
 const program={...rawProgram,source:`@group(1) @binding(0) var tex:texture_2d<f32>;
 @group(1) @binding(1) var smp:sampler;
 fn native_material_sample_0(base:u32,uv:vec2f,dx:vec2f,dy:vec2f)->vec4f{return textureSampleGrad(tex,smp,uv,dx,dy);}
 ${rawProgram.source}`};
 const texture=device.createTexture({size:[2,2],format:"rgba8unorm",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});all.push(texture);
 device.queue.writeTexture({texture},Uint8Array.of(102,128,153,255,180,25,50,255,30,220,40,255,200,190,20,255),{bytesPerRow:8},[2,2]);
 const sampler=device.createSampler({magFilter:"linear",minFilter:"linear",mipmapFilter:"linear"});
 const hp=new Uint32Array(48),hf=new Float32Array(hp.buffer);hp.set([1,1,2,F.Active|F.VirtualGeometry,3,4,103,5]);hf.set([1,.25,.25,1,.25,.25,0,0],8);
 hf.set([0,0,1,1,0,0,1,0,1,0,0,1],24);hf.set([.05,0,0,.05],36);hf.set([1,1,1,1],20);
 const hit=make(hp),settings=make(Uint32Array.of(0,1,1,0),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
 const queue=make(Uint32Array.of(0)),counts=make(Uint32Array.of(1,0)),bases=make(Uint32Array.of(0xffffffff,0xffffffff,0)),constants=make(nativeMaterialParameters(rawProgram)),material=make(144);
 const capture=await pipe(giSceneMaterialWgsl(program,false,false),"gi_evaluate_material");
 const cardBase=C*L.baseWords,fieldBase=cardBase+32*DW,headerAt=fieldBase+C*W+M*2;
 const field=make((headerAt+16)*4),write=(at,v)=>device.queue.writeBuffer(field,at*4,v);
 const lease=71,frame=7,epoch=13,flags=F.Active|F.VirtualGeometry;
 const header=new Uint32Array(16);header.set([MAGIC,C,lease,frame]);header[14]=epoch;header[15]=17;write(headerAt,header);
 const desc=new Uint32Array(DW);desc.set([0,255,3,4]);new Float32Array(desc.buffer).set([1,0,0,0,0,1,0,0,0,0,1,0],4);write(cardBase+DW,desc);
 const slot0=home(0,0,0),slot1=home(1,0,0)===slot0?(slot0+1)&255:home(1,0,0);
 for(const [slot,x] of [[slot0,0],[slot1,1]]){
   write(slot*4,Float32Array.of(.25+.5*x,.25,.08,0));
   write((C+slot)*4,Uint32Array.of(x,0,0,(A.meta|0x80000000|4)>>>0));
   write(C*9+slot*7,Uint32Array.of(lease,1,2,3,4,103,5));
   const r=new Uint32Array(W),f=new Float32Array(r.buffer);
   r[0]=frame+1;r[1]=1|2|8|64|128|512|1024|16384|32768;r[10]=flags;r[11]=8;r[25]=epoch;r[26]=frame;r[27]=(31<<3)|4|(3<<8);r[28]=frame+1;r[47]=1;
   f.set([.25,.5,.75],2);f.set([.5,1,2],5);f[8]=1;f[9]=.2;f[45]=x===0?.1:.2;write(fieldBase+slot*W,r);
 }
 const n=5,layout=giCompactFactArenaLayout(n,device.limits.minStorageBufferOffsetAlignment),facts=new Uint32Array(layout.bytes/4),ff=new Float32Array(facts.buffer);
 facts.set(giCompactFactArenaFooter(layout),layout.footerOffset/4);
 const originals=new Uint32Array(n*8),of=new Float32Array(originals.buffer),rays=new Float32Array(n*12),answers=new Uint32Array(n*8);
 const direction=[.125/Math.hypot(.125,.875),0,-.875/Math.hypot(.125,.875)],t=3,p=[.25,.25,.08],origin=p.map((v,k)=>v-t*direction[k]);
 for(let i=0;i<n;i++){
   const h=i*20,r=i*8;const primitive=i===1?104:103,mat=i===2?3:2;
   facts.set([1,1,mat,flags,3,4,primitive,5],h);ff.set([t,.25,.25,1],h+8);facts[h+17]=0x80000000;
   ff.set([0,0,1],layout.geometricOffset/4+4*i);
   of.set(origin,r);originals[r+3]=i;of.set(direction,r+4);of[r+7]=512;
   rays.set([...origin,0,...direction,512],i*12);
   answers.set([0,mat,new Uint32Array(Float32Array.of(t).buffer)[0],primitive,1,0,0,PENDING],r);
 }
 // One screen probe per ray. Real hemi-oct center and original direction.
 const probes=new Float32Array(n*8),dirs=new Uint32Array(n);
 for(let i=0;i<n;i++){probes.set([...origin,1,0,0,-1,1],i*8);dirs[i]=36|64;}
 dirs[3]=0; // no actual angular support
 probes[4*8+6]=1; // wrong hemisphere
 const orig=make(originals),fact=make(facts),ray=make(rays),answer=make(answers),counter=make(Uint32Array.of(n)),bounds=make(Uint32Array.of(0,1,lease,0)),receipt=make(304),config=make(Uint32Array.of(n,n,1,16|2|32|64,0,n,1,1|(8<<8)),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),d=make(dirs),pr=make(probes);
 const [screen]=await Promise.all([pipe(giCardEndpointWgsl(true,false)),pipe(giCardEndpointWgsl(false,false)),pipe(giCardEndpointWgsl(true,true)),pipe(giCardEndpointWgsl(false,true))]);
 const command=device.createCommandEncoder();let pass=command.beginComputePass();
 pass.setPipeline(capture);pass.setBindGroup(0,bg(capture,0,[B(0,hit),B(1,queue),B(2,counts),B(3,bases),B(4,constants),B(5,material),B(6,settings)]));
 pass.setBindGroup(1,bg(capture,1,[{binding:0,resource:texture.createView()},{binding:1,resource:sampler}]));pass.dispatchWorkgroups(1);pass.end();
 // Physical coefficient packet from the one actual Native capture, preserving
 // unquantized values directly. Radius/actual geometry was independently set
 // by the fixture's real source support; no reconstructed material.
 for(const slot of [slot0,slot1]){command.copyBufferToBuffer(material,48,field,(fieldBase+slot*W+32)*4,48);command.copyBufferToBuffer(material,96,field,(fieldBase+slot*W+44)*4,4);}
 pass=command.beginComputePass();pass.setPipeline(screen);pass.setBindGroup(0,bg(screen,0,[B(0,orig),B(1,answer),B(2,counter),B(3,fact),B(4,ray),B(5,field),B(6,bounds),B(7,receipt),B(8,config),B(9,d),B(10,pr)]));pass.dispatchWorkgroups(1);pass.end();
 const read=make(answer.size+receipt.size+material.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
 command.copyBufferToBuffer(answer,0,read,0,answer.size);command.copyBufferToBuffer(receipt,0,read,answer.size,receipt.size);command.copyBufferToBuffer(material,0,read,answer.size+receipt.size,material.size);
 try{
  device.queue.submit([command.finish()]);await read.mapAsync(GPUMapMode.READ);const r=new Uint32Array(read.getMappedRange()),floats=new Float32Array(r.buffer);
  const card=answer.size/4+receipt.size/4+12;
  assert.ok(Math.abs(floats[card]-.4)<1e-6&&Math.abs(floats[card+1]-128/255)<1e-6&&Math.abs(floats[card+2]-.6)<1e-6,"actual texture source capture");
  assert.ok(Math.abs(floats[card+3]-.6)<1e-6);assert.equal(floats[card+15],1);assert.equal(floats[card+14],0,"textured, not constant");
  assert.equal(r[7],OUT, JSON.stringify({hits:[...r.slice(0,n*8)],actual:[...floats.slice(card,card+16)]}));
  for(let i=1;i<n;i++)assert.deepEqual(r.slice(i*8,i*8+8),answers.slice(i*8,i*8+8),"unqualified original preserved "+i);
  const base=answer.size/4;assert.equal(r[base],1);assert.equal(r[base+4],1);assert.equal(r[base+73],1);assert.ok(floats[4]>0&&floats[5]>0&&floats[6]>0);
  return {actualNativeTexture:[...floats.slice(card,card+4)],actualCardLo:[...floats.slice(4,7)],directSourceCompleted:1,exactOriginalRetained:4,actualTextureNotConstant:true,fourActualProfilesCompiled:true,retiredMechanismReference:true,productionOwnerActive:false};
 }finally{if(read.mapState==="mapped")read.unmap();for(const x of all)x.destroy();}
}
