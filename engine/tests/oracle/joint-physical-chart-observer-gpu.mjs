import {GI_SC_SPLIT_CELL_DIRECT_BYTES} from "../../.test-dist/shaders/gi/gi_surface_direct_abi.js";
import assert from 'node:assert/strict';
import {
 giF90CompactWgsl,GI_F90_ARGS_WGSL,giF90PrimaryProofWgsl,giF90ApplyWgsl,
 GI_F90_OUTGOING_TAG
} from '../../.test-dist/shaders/gi/gi_source_exact_fallback.js';
import {
 GI_SURFACE_CACHE_CAPACITY,GI_SURFACE_CACHE_PHYSICAL_CHART_BASE_WORDS,
 GI_SURFACE_CACHE_PHYSICAL_CHART_WORDS,GI_SURFACE_CACHE_U_CELLS_RESPONSE,
 GI_SURFACE_CACHE_SOURCE_SUPPORT_BIT,GI_SURFACE_CACHE_CHART_DEMAND_BIT,
 GI_SURFACE_CACHE_LOOKUP_WGSL
} from '../../.test-dist/shaders/gi/gi_surface_cache.js';
import {giCompactFactArenaLayout,giCompactFactArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_query.js';
import {giCompactMaterialArenaLayout,giCompactMaterialArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_material.js';
import {NATIVE_F90_SOURCE_POINT} from '../../.test-dist/gpu/GpuNativeMaterialPublication.js';

/** Production mark/actual args/first proof/apply + actual chart bank helpers.
 * The tiny analytic result adapter is intentionally an isolated receipt
 * fixture, not a claim of physical path integration or natural image quality.
 * Geometry storage uses the true production plane offsets, not a resized
 * shader; we populate/read only four cells and five actual ray lanes. */
export async function runJointPhysicalChartObserverGpu(device){
 const N=5,C=4,epoch=71;
 assert.ok(device.limits.maxStorageBuffersPerShaderStage>=15);
 const all=[],U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 const make=(size,usage=U,data)=>{const b=device.createBuffer({size,usage});all.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const write=(b,data,at=0)=>device.queue.writeBuffer(b,at,data);
 const E=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}});
 const pipe=(code,label)=>device.createComputePipelineAsync({label,layout:'auto',compute:{module:device.createShaderModule({code,label}),entryPoint:'main'}});
 const add=(pass,p,entries,group=0)=>{pass.setPipeline(p);pass.setBindGroup(group,device.createBindGroup({layout:p.getBindGroupLayout(group),entries}));};
 const pubAt=4*GI_SURFACE_CACHE_CAPACITY*(GI_SURFACE_CACHE_PHYSICAL_CHART_BASE_WORDS+GI_SURFACE_CACHE_PHYSICAL_CHART_WORDS);
 const geometry=make(pubAt+16),life=make(C*4,U,new Uint32Array([GI_SURFACE_CACHE_SOURCE_SUPPORT_BIT|GI_SURFACE_CACHE_CHART_DEMAND_BIT,GI_SURFACE_CACHE_SOURCE_SUPPORT_BIT|GI_SURFACE_CACHE_CHART_DEMAND_BIT,GI_SURFACE_CACHE_SOURCE_SUPPORT_BIT,GI_SURFACE_CACHE_SOURCE_SUPPORT_BIT]));
 const positions=new Float32Array(C*4);for(let i=0;i<C;i++){positions[i*4]=i+1;positions[i*4+1]=2;positions[i*4+2]=3;}
 write(geometry,positions);
 // Real birth source provenance is separate from the old strict point
 // incident bit. Every active receiver here has a real source identity.
 for(let c=0;c<C;c++)write(geometry,Uint32Array.of(1,c+1,1,1,2,c,0),(GI_SURFACE_CACHE_CAPACITY*9+c*7)*4);
 const staging=make((3*GI_SURFACE_CACHE_U_CELLS_RESPONSE+2*C)*16);
 const stride=GI_SC_SPLIT_CELL_DIRECT_BYTES/4;
 const cells=new Uint32Array(C*stride);
 for(let c=0;c<C;c++){cells.set([c===0?0:c+1,c===0?2:1,0xffffffff,0xffffffff],c*stride+4);cells[c*stride+11]=c|0x80000000;}
 const cellDirect=make(cells.byteLength,U,cells);
 const orig=make(N*32),hits=make(N*32),counts=make(16,U,Uint32Array.of(N,0,0,0));
 const opticsData=new Uint32Array(24);opticsData[17]=NATIVE_F90_SOURCE_POINT;
 const optics=make(opticsData.byteLength,U,opticsData),receipt=make(304),map=make(N*16);
 // Padded rays match production args' inactive-tail clearing contract.
 const rays=make(64*48),origins=make(N*16),sourceRays=make(N*48);
 const layout=giCompactFactArenaLayout(N,device.limits.minStorageBufferOffsetAlignment);
 const sourceData=new Uint32Array(layout.bytes/4),sf=new Float32Array(sourceData.buffer);
 sourceData.set(giCompactFactArenaFooter(layout),layout.footerOffset/4);
 // Lanes 0/1: actual miss observations, 2/3: real F90 source requirements,
 // lane4: ordinary unrequested receiver (never selected, never compacted).
 for(let i=2;i<=3;i++){sourceData.set([1,1,1,0,1,2,i,0],i*20);sf[i*20+8]=1;}
 const sourceFacts=make(layout.bytes,U,sourceData),facts=make(layout.bytes,U,sourceData);
 const ml=giCompactMaterialArenaLayout(N,0),mat=new Uint32Array(ml.bytes/4),mf=new Float32Array(mat.buffer);
 mat.set(giCompactMaterialArenaFooter(ml),ml.footerOffset/4);mat.fill(0xffffffff,ml.mapOffset/4,ml.footerOffset/4);
 for(let i=0;i<N;i++)mf.set([.4,.6,.7,0,0,0,0,0,0,0,1,.5,0,0,1,0,0,0,0,1,1,1,1,1],i*24);
 const materials=make(ml.bytes,U,mat),args=make(48,U|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT),outgoing=make(N*16),paths=make(16);
 const cfg=make(32,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(N,N,0,9,0,N,1,0));
 const control=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
 const result=make((C+8*2)*16);
 const [mark,makeArgs,proof,fixture,apply,publish]=await Promise.all([
   pipe(giF90CompactWgsl(true,true),'Chart actual selected source mark'),
   pipe(GI_F90_ARGS_WGSL,'Chart actual combined args'),
   pipe(giF90PrimaryProofWgsl(true),'Chart actual source proof'),
   pipe(`
@group(0) @binding(0) var<storage,read> srcMap:array<vec4u>;
@group(0) @binding(1) var<uniform> args:vec4u;
@group(0) @binding(2) var<uniform> ctl:vec4u;
@group(0) @binding(3) var<storage,read_write> outgoing:array<vec4f>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w{return;}let lane=srcMap[i].x&0x7fffffffu;
 let rgb=vec3f(f32(ctl.x),f32(lane+1u),0.25);
 let failed=ctl.y!=0u&&srcMap[i].w==0x20000000u;
 outgoing[i]=vec4f(rgb,select(2.0,0.0,failed));
}`,'Analytic completed/pending observation receipt fixture'),
   pipe(giF90ApplyWgsl(true),'Chart actual source apply'),
   pipe(`${GI_SURFACE_CACHE_LOOKUP_WGSL}
@group(0) @binding(0) var<storage,read> chartStaging:array<vec4f>;
@group(0) @binding(1) var<storage,read_write> result:array<vec4u>;
@group(0) @binding(2) var<uniform> ctl:vec4u;
@compute @workgroup_size(1) fn main(){
 let publication=gi_surface_cache_physical_chart_publication();
 for(var c=0u;c<4u;c++){
   let a=3u*${GI_SURFACE_CACHE_U_CELLS_RESPONSE}u+2u*c;
   let header=bitcast<vec4u>(chartStaging[a]);
   if ctl.z!=0u{if c==0u{gi_surface_cache_clear_source(c);}}
   else if header.y==publication.y{gi_surface_cache_observe_physical_chart(c,header,chartStaging[a+1u].xyz);}
   result[c]=gi_surface_cache_physical_chart_header(c,publication.x);
 }
 for(var j=0u;j<8u;j++){
   let s=gi_surface_cache_physical_chart_sample(0u,j);
   result[4u+j*2u]=bitcast<vec4u>(vec4f(s.direction,0));
   result[5u+j*2u]=bitcast<vec4u>(vec4f(s.radiance,0));
 }
}`,'Chart actual observation/header/sample and source invalidation')
 ]);
 const mix=v=>{v=Math.imul((v^(v>>>16))>>>0,0x7feb352d)>>>0;v=Math.imul((v^(v>>>15))>>>0,0x846ca68b)>>>0;return (v^(v>>>16))>>>0;};
 const expectedLane=f=>mix(mix((f+0x91b7c3d5)>>>0))%2;
 const direction=(frame,lane)=>{const a=frame*.59+lane*.2;return [Math.cos(a)*Math.SQRT1_2,Math.sin(a)*Math.SQRT1_2,Math.SQRT1_2];};
 const records=[];
 try{
  const step=(frame,ep,fail=false,dirty=false)=>{
   const o=new Float32Array(N*8),ou=new Uint32Array(o.buffer),sr=new Float32Array(N*12),su=new Uint32Array(sr.buffer),h=new Uint32Array(N*8),hf=new Float32Array(h.buffer);
   for(let i=0;i<N;i++){
    const c=i<2?0:i-1,d=direction(frame,i),p=[c+1,2,3.01];
    o.set([...p,0,...d,512],i*8);ou[i*8+3]=c<<8;
    sr.set([...p,.004,...d,512],i*12);su.set([4,11,0xbf800000,0],i*12+8);
    if(i>=2&&i<=3){h[i*8]=5;hf[i*8+2]=1;}
    else if(i===4){h[i*8]=1;hf[i*8+2]=1;}
   }
   write(orig,o);write(sourceRays,sr);write(hits,h);write(geometry,Uint32Array.of(ep,frame,1,0),pubAt);write(control,Uint32Array.of(frame,Number(fail),Number(dirty),0));
   const enc=device.createCommandEncoder();enc.clearBuffer(receipt);enc.clearBuffer(staging,3*GI_SURFACE_CACHE_U_CELLS_RESPONSE*16,2*C*16);
   const p=enc.beginComputePass();
   if(!dirty){
    add(p,mark,[E(0,orig),E(1,hits),E(2,counts),E(3,optics),E(4,receipt),E(5,map),E(6,rays),E(7,cfg),E(8,origins),E(9,sourceFacts),E(10,facts),E(11,sourceRays),E(12,cellDirect),E(13,geometry),E(14,life),E(15,staging)]);p.dispatchWorkgroups(1);
    add(p,makeArgs,[E(0,receipt),E(1,args),E(2,rays),E(3,cfg,16)]);p.dispatchWorkgroups(1);
    add(p,proof,[E(0,map),E(1,hits),E(2,facts),E(3,materials),E(4,args,16),E(5,cfg,16),E(6,receipt)]);p.dispatchWorkgroupsIndirect(args,0);
    add(p,fixture,[E(0,map),E(1,args,16),E(2,control),E(3,outgoing)]);p.dispatchWorkgroupsIndirect(args,0);
    add(p,apply,[E(0,hits),E(1,map),E(2,outgoing),E(4,args,16),E(5,receipt),E(6,cfg,16),E(7,paths),E(8,orig),E(9,staging)]);p.dispatchWorkgroupsIndirect(args,0);
   }
   add(p,publish,[E(0,staging),E(1,result),E(2,control)]);p.setBindGroup(1,device.createBindGroup({layout:publish.getBindGroupLayout(1),entries:[E(1,life),E(2,geometry)]}));p.dispatchWorkgroups(1);p.end();
   const size=result.size+receipt.size+origins.size+hits.size+map.size;
   const read=make(size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);let off=0;
   for(const b of [result,receipt,origins,hits,map]){enc.copyBufferToBuffer(b,0,read,off,b.size);off+=b.size;}
   device.queue.submit([enc.finish()]);records.push({frame,ep,fail,dirty,read});
  };
  for(let f=1;f<=8;f++)step(f,epoch);
  step(9,epoch,true);
  for(let f=10;f<=17;f++)step(f,epoch);
  step(18,epoch+1);
  step(19,epoch+1,false,true);
  await device.queue.onSubmittedWorkDone();
  let windows=0,checked=0;
  for(const r of records){
   await r.read.mapAsync(GPUMapMode.READ);
   const raw=new Uint32Array(r.read.getMappedRange()),rf=new Float32Array(raw.buffer);
   const {frame:f,ep,fail,dirty}=r,b=result.size/4,originAt=b+receipt.size/4,hitAt=originAt+origins.size/4,mapAt=hitAt+hits.size/4;
   const count=f<=8?f:f===9?0:f<=17?f-9:f===18?1:0;
   assert.deepEqual(Array.from(raw.subarray(0,4)),[ep,count,dirty?18:f,f>=9&&f<17?1:0],`chart header frame ${f}`);
   if(!dirty){
    assert.deepEqual(Array.from(raw.subarray(b,b+6)),[2,2,0,0,2,0],`required receipt frame ${f}`);
    assert.deepEqual(Array.from(raw.subarray(b+72,b+76)),[3,2,fail?1:2,1]);
    let saw=false;for(let i=0;i<3;i++){const idx=raw[mapAt+i*4]&0x7fffffff;if(idx===expectedLane(f)){saw=true;assert.deepEqual(Array.from(rf.subarray(originAt+i*4,originAt+i*4+4)),[1,2,3,1]);}}
    assert.ok(saw);assert.equal(raw[hitAt+0],0);assert.equal(raw[hitAt+8],0);assert.equal(raw[hitAt+2*8+7],GI_F90_OUTGOING_TAG);assert.equal(raw[hitAt+3*8+7],GI_F90_OUTGOING_TAG);assert.equal(raw[hitAt+4*8],1);checked++;
   }
   if(f===8||f===17){
    const start=f-7;for(let j=0;j<8;j++){
     const frame=start+j,lane=expectedLane(frame),d=direction(frame,lane),at=16+j*8;
     assert.ok(Math.hypot(rf[at]-d[0],rf[at+1]-d[1],rf[at+2]-d[2])<2e-4,`direction ${frame}`);
     assert.deepEqual(Array.from(rf.subarray(at+4,at+7)),[frame,lane+1,.25]);
    }windows++;
   }
   r.read.unmap();
  }
  return {actualRequired:2,actualOptional:1,actualCombined:3,observationsPerStep:2,checkedSteps:checked,completeEightDirectionWindows:windows,incompleteDebt:true,epochReset:true,sourceDirtyReset:true,ordinaryUntouched:true,correctnessOnly:true};
 }finally{for(const b of all)b.destroy();}
}

