import {AppearanceGraphBuilder} from '../../.test-dist/material/AppearanceGraph.js';
import {compileAppearanceGraph} from '../../.test-dist/material/AppearanceGraphCompiler.js';
import {lowerNativeMaterial,nativeMaterialParameters} from '../../.test-dist/shaders/native/native_material.js';
import {giHitMaterialWgsl} from '../../.test-dist/shaders/gi/gi_hit_material.js';
import {giSourceEonEndpointResolveWgsl} from "./reference/gi-before-coarse-atlas-eon.mjs";
import {GI_CURRENT_EON_ENDPOINT_TAG,GI_CURRENT_FIELD_ENDPOINT_TAG,GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG as EON_RESIDUAL} from "../../.test-dist/shaders/gi/gi_source_exact_tags.js";
import {GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES} from "../../.test-dist/shaders/gi/gi_field_diffuse_residual.js";
import {GI_WEATHER_ROOF_REQUEST_WGSL,GI_WEATHER_ROOF_SCATTER_WGSL} from "../../.test-dist/shaders/gi/gi_weather_roof_query.js";
import {PRECIPITATION_OCCLUSION_PACKED_WORDS} from "../../.test-dist/shaders/atmosphere/precipitation.js";
import {giSurfaceCacheSplitRaygenWgsl,giSurfaceCacheSplitShadeWgsl,GI_SC_SPLIT_MAX_RAYS,GI_SC_SPLIT_DIRECT_ROUTE_TAIL_WORDS,GI_SC_SPLIT_CELL_DIRECT_BYTES,GI_SC_SPLIT_COUNTER_WORDS} from "../../.test-dist/shaders/gi/gi_surface_cache_cwbvh8.js";
import {giF90CompactWgsl,giF90PrimaryProofWgsl,giF90ApplyWgsl,GI_F90_PENDING_TAG,GI_F90_RANGE_ARGS_WGSL} from "../../.test-dist/shaders/gi/gi_source_exact_fallback.js";
import {GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG} from "../../.test-dist/shaders/gi/gi_source_exact_tags.js";
import {prepareGiSourcePrimaryPipelines} from "../../.test-dist/render/gi/GiSourcePrimary.js";
import assert from 'node:assert/strict';
import {GI_SECONDARY_EVENT_ACTIVE_RESET_WGSL,GI_SECONDARY_EVENT_TAIL_WGSL,giSecondaryEventPartitionWgsl,secondaryEventGateBytes,giSecondaryEventResetWgsl,giSecondaryEventTailWgsl} from '../../.test-dist/shaders/gi/gi_secondary_events.js';
import {giForwardSecondarySeedWgsl} from '../../.test-dist/shaders/gi/gi_forward_secondary.js';
import {giForwardPathWgsl,giForwardPathArenaBytes,giForwardShadeWgsl,giForwardCurrentFieldOwnerWgsl,GI_FORWARD_PRIMARY_RESIDUAL_RESET_WGSL} from '../../.test-dist/shaders/gi/gi_forward_incident.js';

import {giCompactFactArenaLayout,giCompactFactArenaFooter,giSelectedEventQueueBytes} from '../../.test-dist/shaders/gi/gi_scene_query.js';
import {GLASS_LOCAL_INTERFACE_WGSL} from '../../.test-dist/shaders/lighting/glass_local_interface.js';
import {appendGlassLocalOwner} from '../../.test-dist/render/lighting/GlassLocalInterface.js';
import {packBroadUncertainRisk} from '../../.test-dist/render/gi/GiBroadUncertainRisk.js';
import {GI_WORLD_CAUSTIC_DEPOSIT_WGSL,GI_WORLD_CAUSTIC_SCRATCH_WORDS} from "../../.test-dist/shaders/gi/gi_world_caustic_deposit.js";
import {GI_CLF_CAUSTIC_WORDS,giCurrentLightingFieldWgsl,GI_CLF_SPATIAL_INDEX_WGSL,GI_CURRENT_LIGHTING_FIELD_WORDS as FW,GI_CURRENT_LIGHTING_FIELD_CAPACITY as FC,GI_CLF_SPATIAL_MAP_CAPACITY as FM,GI_CURRENT_LIGHTING_FIELD_MAGIC as MAGIC,GI_SOURCE_RAY_DEMAND_BYTES} from '../../.test-dist/shaders/gi/gi_current_lighting_field.js';
import {GI_SURFACE_CACHE_LOOKUP_WGSL,GI_SURFACE_CACHE_DIRECT_BIRTH_WGSL,GI_SURFACE_CACHE_RAY_DEMAND_WGSL,GI_SURFACE_CACHE_MATERIAL_WORDS,GI_SURFACE_CACHE_INDIRECT_WORDS,GI_SURFACE_CACHE_LOCAL_WORDS,GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS,GI_SURFACE_CACHE_RAY_DEMAND_BIT,GI_SURFACE_CACHE_N_BIRTH,GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS,GI_SURFACE_CACHE_U_CELLS_RESPONSE,giSurfaceCacheOwnerWgsl} from '../../.test-dist/shaders/gi/gi_surface_cache.js';
import {runProductSlotOpticalComparisonGpu} from "./optical-card-current-gpu.mjs";
import {giLegacyScreenInlineFieldWgsl} from './reference/gi-inline-field-legacy.mjs';
import {GI_SCREEN_PROBE_PARAMS_BYTES,giScreenProbeScreenResolveWgsl,giScreenProbePrepareWgsl,giScreenProbeWorldShadeCwbvh8Wgsl} from '../../.test-dist/shaders/gi/gi_screen_probe.js';
import {GI_CURRENT_SOURCE_DEMAND_TAG} from '../../.test-dist/shaders/gi/gi_source_exact_tags.js';
import {GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES} from '../../.test-dist/shaders/gi/gi_surface_direct_abi.js';
import {GI_SURFACE_CACHE_PRIVATE_LAYOUT,GI_COARSE_SURFACE_ATLAS,GI_SOURCE_CARD_DESCRIPTOR_WORDS} from '../../.test-dist/shaders/gi/gi_surface_attachment.js';
import {GPU_INSTANCE_FLAGS as F,GPU_INSTANCE_RECORD_STRIDE as INSTANCE_BYTES,GPU_INSTANCE_RECORD_OFFSETS as INST} from '../../.test-dist/gpu/GpuInstanceAbi.js';
import {giCompactMaterialArenaLayout,giCompactMaterialArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_material.js';
/** Small correctness-only L1. No Renderer, canvas, scene load, perf counters,
 * random convergence or large buffers. Execute the actual joint partition and
 * both production physical seed entry points against the unpartitioned exact
 * reference, using the same authored base material and real path ABI. */
export async function runJointSecondaryEventGpu(device){
 const count=65,lease=71;
 const all=[];
 const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 const make=(size,usage=storage,init=null)=>{const b=device.createBuffer({size,usage});all.push(b);if(init)device.queue.writeBuffer(b,0,init);return b;};
 const args=(n=0)=>make(48,storage|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM,new Uint32Array([Math.ceil(n/32),1,1,n,Math.ceil(n/64),1,1,n,Number(n>0),1,1,0]));
 const raysData=new Float32Array(count*12),hitData=new Float32Array(count*48),hitU=new Uint32Array(hitData.buffer);
 const material=new Float32Array(count*48),materialU=new Uint32Array(material.buffer),paths=new Float32Array(giForwardPathArenaBytes(count,true,false)/4),pathU=new Uint32Array(paths.buffer),uniformPaths=new Float32Array(giForwardPathArenaBytes(count,true,false,true,count)/4),uniformU=new Uint32Array(uniformPaths.buffer),origins=new Float32Array(count*4);
 const ch=giCompactFactArenaLayout(count,device.limits.minStorageBufferOffsetAlignment),cm=giCompactMaterialArenaLayout(count,0);
 const compactHit=new Uint32Array(ch.bytes/4),compactMat=new Uint32Array(cm.bytes/4);
 compactHit.set(giCompactFactArenaFooter(ch),ch.footerOffset/4);compactMat.set(giCompactMaterialArenaFooter(cm),cm.footerOffset/4);compactMat.fill(0xffffffff,cm.mapOffset/4,cm.footerOffset/4);
 pathU.set([count,2,0,1+count*13]);uniformU.set([count,3,count,1+count*6]);
 const common=i=>4+16*i,header=i=>4+16*count+4*i,fullBoundary=i=>4+20*count+32*i,compactBoundary=i=>4+20*count+4*i,table=i=>4+24*count+8*i;
 const skipped=new Set(),complex=new Set();
 for(let i=0;i<count;i++){
  raysData.set([i*.03125,0,1,0,0,0,-1,512],i*12);
  const h=i*48;hitU.set([1,i,0,0,1,2,i,0],h);hitData.set([1,.25,.25,1],h+8);hitData.set([0,0,1,1],h+24);hitData[h+43]=1;
  const m=i*24;material.set([.4,.6,.7,0,0,0,0,0,0,0,1,.5,0,0,1,0,0,0,0,1,1,1,1,1],m);
  if(i%11===0){material.set([0,0,0,0],m);}// known zero scattering
  compactHit.set(hitU.subarray(h,h+20),i*20);compactHit.set(hitU.subarray(h+24,h+28),ch.geometricOffset/4+i*4);
  compactMat.set(materialU.subarray(m,m+24),i*24);
  pathU.set([0,lease,1,0x3f800000],header(i));uniformU.set([0,lease,1,0x3f800000],header(i));
  uniformU.set([i,i+1,1,2],table(i));uniformPaths.set([.2,.3,.4,1.5],table(i)+4);
  if(i%7===0){complex.add(i);pathU[header(i)]=1;uniformU[header(i)]=1;pathU.set([i,i+1,1,2],fullBoundary(i));paths.set([.2,.3,.4,1.5],fullBoundary(i)+4);uniformU[compactBoundary(i)]=i+1;}
  if(i%13===0){skipped.add(i);complex.delete(i);pathU[common(i)]=2;uniformU[common(i)]=2;}
  origins.set([i*.03125,0,1,1],i*4);
 }
 const ray=make(raysData.byteLength,storage,raysData),hit=make(hitData.byteLength,storage,hitData),exact=make(material.byteLength,storage,material),origin=make(origins.byteLength,storage,origins);
 const hitCompact=make(compactHit.byteLength,storage,compactHit),exactCompact=make(compactMat.byteLength,storage,compactMat);
 const wave=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,new Uint32Array([23,count,lease,1024]));
 const srcArgs=args(count),direct=make(count*16),bounds=make(16),lanes=make(count*8),ordinaryArgs=args(),complexArgs=args(),local=args();
 const branch=(p)=>({paths:make(p.byteLength,storage,p),rays:make(count*48),map:make(count*4),args:args(),out:make(count*16)});
 const a=branch(paths),b=branch(uniformPaths),next=args(17),zeroTailProbe=args(7);
 // Real mixed stack must retain optics from actual previous scatter, not
 // substitute a source table approximation. Uncertified volumes are isolated.
 const mixedFull=paths.slice(),mfU=new Uint32Array(mixedFull.buffer),mixed=new Float32Array(giForwardPathArenaBytes(count,true,false,false,count,true)/4),mxU=new Uint32Array(mixed.buffer);
 const mixBoundary=i=>4+20*count+20*i,mixTable=i=>4+40*count+8*i;
 mfU.set([7,0x80000011,1,2],fullBoundary(7));mixedFull.set([.125,.3125,.625,1.375],fullBoundary(7)+4);
 mfU[header(14)]=2;mfU.set([15,16,1,2],fullBoundary(14)+8);mixedFull.set([.175,.45,.325,1.875],fullBoundary(14)+12);
 mixedFull.set([.225,.35,.5,1.625],fullBoundary(14)+4);
 mxU.set([count,10,count,1+count*10]);mxU.set(mfU.subarray(4,4+20*count),4);
 for(let i=0;i<count;i++){
  mxU.set(uniformU.subarray(table(i),table(i)+8),mixTable(i));
  const depth=mfU[header(i)],base=fullBoundary(i),at=mixBoundary(i);
  if(depth===1&&(mfU[base+1]&0x80000000)){mxU.set(mfU.subarray(base,base+8),at);}
  else for(let j=0;j<depth;j++){mxU[at+j]=mfU[base+8*j+1];mxU.set(mfU.subarray(base+8*j+4,base+8*j+8),at+4+4*j);}
 }
 const d=branch(mixedFull),e=branch(mixed);
 const gateStride=Math.max(16,device.limits.minStorageBufferOffsetAlignment),gates=make(secondaryEventGateBytes(gateStride),storage|GPUBufferUsage.INDIRECT);
 const pipeline=async(code,label)=>device.createComputePipelineAsync({label,layout:'auto',compute:{module:device.createShaderModule({code,label}),entryPoint:'main'}});
 const [reset,partition,oldSeed,ordinarySeed,complexSeed,tail]=await Promise.all([
  pipeline(GI_SECONDARY_EVENT_ACTIVE_RESET_WGSL,'Joint active reset'),pipeline(giSecondaryEventPartitionWgsl(false,true,false,true,true),'Joint actual activity and partition'),
  pipeline(giForwardSecondarySeedWgsl(false,true,true,true,false,false),'Reference physical seed'),
  pipeline(giForwardSecondarySeedWgsl(false,true,true,true,false,false,'ordinary',true,true),'Ordinary actual event'),
  pipeline(giForwardSecondarySeedWgsl(false,true,true,true,false,false,'complex',true,true),'Complex actual event'),pipeline(GI_SECONDARY_EVENT_TAIL_WGSL,'Fused actual next reset')]);
 const E=(binding,buffer,size,offset)=>({binding,resource:{buffer,...(size?{size}:{}),...(offset?{offset}:{})}});
 const group=(p,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(0),entries});
 const enc=device.createCommandEncoder(),pass=enc.beginComputePass();
 const dispatch=(p,entries,indirect=null,offset=0,x=1)=>{pass.setPipeline(p);pass.setBindGroup(0,group(p,entries));if(indirect)pass.dispatchWorkgroupsIndirect(indirect,offset);else pass.dispatchWorkgroups(x);};
 const seed=(p,dst,cls)=>{
  const typed=cls!==null;const ca=cls==='ordinary'?ordinaryArgs:complexArgs;
  dispatch(p,[...(!typed?[E(0,srcArgs,16)]:[]),E(1,wave),E(2,ray),E(3,typed?hitCompact:hit),E(4,typed?exactCompact:exact),E(5,direct),E(6,dst.paths),E(7,dst.rays),E(8,dst.map),E(9,dst.args),E(10,dst.out),...(typed?[E(11,lanes),E(12,ca,16)]:[]),...(cls!=='ordinary'?[E(13,origin),E(14,bounds)]:[])],typed?ca:srcArgs,16);
 };
 dispatch(reset,[E(0,b.args),E(1,ordinaryArgs),E(2,complexArgs),E(3,local),E(4,next),E(5,gates)]);
 dispatch(partition,[E(0,srcArgs,16),E(1,wave),E(2,b.paths),E(3,exactCompact),E(4,lanes),E(5,ordinaryArgs),E(6,complexArgs),E(8,gates,16)],srcArgs,16);
 seed(oldSeed,a,null);seed(ordinarySeed,b,'ordinary');seed(complexSeed,b,'complex');seed(oldSeed,d,null);seed(oldSeed,e,null);pass.end();
 const readbacks=[];
 const read=(b,bytes=b.size)=>{const r=make(bytes,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);enc.copyBufferToBuffer(b,0,r,0,bytes);readbacks.push(r);return r;};
 const rA=[a.paths,a.rays,a.map,a.args,a.out].map(x=>read(x)),rB=[b.paths,b.rays,b.map,b.args,b.out].map(x=>read(x)),rD=[d.paths,d.rays,d.map,d.args,d.out].map(x=>read(x)),rE=[e.paths,e.rays,e.map,e.args,e.out].map(x=>read(x)),ra=read(ordinaryArgs),rb=read(complexArgs),rm=read(lanes);
 const p2=enc.beginComputePass();p2.setPipeline(tail);p2.setBindGroup(0,group(tail,[E(0,b.rays),E(1,b.args,16),E(2,next),E(3,ordinaryArgs),E(4,complexArgs),E(5,local)]));p2.dispatchWorkgroupsIndirect(gates,0);
 p2.setBindGroup(0,group(tail,[E(0,b.rays),E(1,b.args,16),E(2,zeroTailProbe),E(3,ordinaryArgs),E(4,complexArgs),E(5,local)]));p2.dispatchWorkgroupsIndirect(gates,gateStride);p2.end();
 const resetRead=[next,ordinaryArgs,complexArgs,local].map(x=>read(x)),rg=read(gates),rz=read(zeroTailProbe);
 device.queue.submit([enc.finish()]);await device.queue.onSubmittedWorkDone();
 for(const r of readbacks)await r.mapAsync(GPUMapMode.READ);
 const words=r=>new Uint32Array(r.getMappedRange());const ca=words(ra)[3],cb=words(rb)[3];
 assert.equal(cb,complex.size);assert.equal(ca,count-skipped.size-complex.size);
 const seen=new Set(),m=words(rm);for(let cls=0;cls<2;cls++)for(let i=0;i<(cls?cb:ca);i++){
  const j=cls?count-1-i:i,l=m[j*2],p=m[j*2+1];assert.equal(l,p);assert.ok(!seen.has(p)&&!skipped.has(p));assert.equal(complex.has(p),Boolean(cls));seen.add(p);
 }
 const [ap,ar,am,aa,ao]=rA.map(words),[bp,br,bm,ba,bo]=rB.map(words);
 assert.equal(aa[3],ba[3]);let comparable=0;
 const remap=new Map();for(let j=0;j<ba[3];j++)remap.set(bm[j],j);
 for(let j=0;j<aa[3];j++){const q=remap.get(am[j]);assert.ok(q!==undefined);for(let k=0;k<12;k++)assert.equal(ar[j*12+k],br[q*12+k],`actual ray ${am[j]} word${k}`);}
 for(let i=0;i<count;i++){const p=common(i),h=header(i);for(let k=0;k<16;k++){if(k===1&&ap[p]===1)continue;assert.equal(ap[p+k],bp[p+k],`physical path ${i}/${k}`);}for(let k=0;k<4;k++)assert.equal(ap[h+k],bp[h+k],`medium header ${i}/${k}`);for(let j=0;j<ap[h];j++){const id=bp[compactBoundary(i)+j];assert.ok(id>0&&id<=count);for(let k=0;k<8;k++)assert.equal(ap[fullBoundary(i)+j*8+k],bp[table(id-1)+k],`true medium boundary ${i}/${j}/${k}`);}for(let k=0;k<4;k++)assert.equal(ao[i*4+k],bo[i*4+k],`outgoing ${i}/${k}`);comparable++;}
 const [dp,dr,dm,da,doo]=rD.map(words),[ep,er,em,ea,eo]=rE.map(words);
 assert.equal(da[3],ea[3]);const mixedRemap=new Map();for(let j=0;j<ea[3];j++)mixedRemap.set(em[j],j);
 for(let j=0;j<da[3];j++){const q=mixedRemap.get(dm[j]);assert.ok(q!==undefined);for(let k=0;k<12;k++)assert.equal(dr[j*12+k],er[q*12+k],`mixed ray ${dm[j]}/${k}`);}
 let mixedUncertified=0,mixedNested=0;
 for(let i=0;i<count;i++){
  const p=common(i),h=header(i),at=mixBoundary(i),base=fullBoundary(i);
  for(let k=0;k<16;k++){if(k===1&&dp[p]===1)continue;assert.equal(dp[p+k],ep[p+k],`mixed physical path ${i}/${k}`);}
  for(let k=0;k<4;k++)assert.equal(dp[h+k],ep[h+k],`mixed medium header ${i}/${k}`);
  for(let j=0;j<dp[h];j++){
   const uncert=(dp[base+8*j+1]&0x80000000)!==0;
   if(uncert){mixedUncertified++;assert.equal(dp[h],1);for(let k=0;k<8;k++)assert.equal(dp[base+k],ep[at+k]);}
   else{const id=ep[at+j];assert.ok(id>0&&id<=count);for(let k=0;k<4;k++){assert.equal(dp[base+8*j+k],ep[mixTable(id-1)+k]);assert.equal(dp[base+8*j+4+k],ep[at+4+4*j+k]);}}
  }
  if(dp[h]>1)mixedNested++;
  for(let k=0;k<4;k++)assert.equal(doo[i*4+k],eo[i*4+k],`mixed outgoing ${i}/${k}`);
 }
 assert.ok(mixedUncertified>0&&mixedNested>0);assert.ok(mixed.byteLength<mixedFull.byteLength);
 for(const r of resetRead){const w=words(r);for(let i=0;i<w.length;i++)assert.equal(w[i],i%4===1||i%4===2?1:0);}
 const gateWords=words(rg),zeroProbeWords=words(rz);assert.equal(gateWords[0],1);assert.equal(gateWords[gateStride/4],0);assert.equal(zeroProbeWords[3],7);
 const continuationCount=aa[3];for(const r of readbacks)r.unmap();for(const b of all)b.destroy();
 const localExactQueues=await runLocalExactQueues(device);
 const coarseAtlasField=await runCoarseAtlasField(device);
 const coarseAtlasCaustic=await runCoarseAtlasCaustic(device);
 const currentPlaneOwner=await runCurrentPlaneOwner(device);
 const currentWorldDemand=await runCurrentWorldDemand(device);
 const worldExactOwner=await runWorldExactOwner(device);
 const weatherRoofOwner=await runWeatherRoofOwner(device);
 const currentRayDemandFeedback=await runCurrentRayDemandFeedback(device);
 const terminalFrontier=await runTerminalFrontier(device);
 const physicalScreenResidual=await runPhysicalScreenResidual(device);
 return {worldExactOwner,weatherRoofOwner,physicalScreenResidual,localExactQueues,coarseAtlasField,coarseAtlasCaustic,currentPlaneOwner,currentWorldDemand,currentRayDemandFeedback,count,ordinary:ca,complex:cb,skipped:skipped.size,comparedPhysicalPaths:comparable,compactFactMaterial:true,uniformMediumExactTable:true,mixedMediumExactSampledOptics:true,mixedUncertified,mixedNested,mixedArenaBytes:mixed.byteLength,mixedReferenceBytes:mixedFull.byteLength,continuationCount,sharedReset:true,zeroActualTailSkipped:true,terminalFrontier,correctnessOnly:true};
}

/** Current gas-profile terminal producer: full terminal reference versus one
 * classification plus actual terminal-only shader, then post-terminal scatter
 * ownership. Inactive, miss, terminal Le, zero-scatter, delta, volume, unknown. */
async function runTerminalFrontier(device){
 const n=65,actual=n,lease=71;const all=[];const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 const make=(size,usage=U,data)=>{const b=device.createBuffer({size,usage});all.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const args=(count=0)=>make(32,U|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT,Uint32Array.of(Math.ceil(count/32),1,1,count,Math.ceil(count/64),1,1,count));
 const hitLayout=giCompactFactArenaLayout(n,device.limits.minStorageBufferOffsetAlignment),matLayout=giCompactMaterialArenaLayout(n,0);
 const hit=new Uint32Array(hitLayout.bytes/4),hf=new Float32Array(hit.buffer),mat=new Uint32Array(matLayout.bytes/4),mf=new Float32Array(mat.buffer);
 hit.set(giCompactFactArenaFooter(hitLayout),hitLayout.footerOffset/4);mat.set(giCompactMaterialArenaFooter(matLayout),matLayout.footerOffset/4);mat.fill(0xffffffff,matLayout.mapOffset/4,matLayout.footerOffset/4);
 const rays=new Float32Array(n*12),paths=new Float32Array(giForwardPathArenaBytes(n,false,true)/4),pu=new Uint32Array(paths.buffer),map=Uint32Array.from({length:n},(_,i)=>(i*7)%n);
 pu.set([n,4,0,1+n*8]);
 for(let i=0;i<n;i++){
   const type=i%9,h=i*20,m=i*24,p=4+i*16,sky=4+n*16+i*4;
   rays.set([i*.01,0,1,0,0,0,-1,16],i*12);
   hit.set([type===0?0:type===6?2:1,i,0,0,1,2,i,0],h);hf.set([1,.2,.3,1],h+8);hf.set([0,0,1,1],hitLayout.geometricOffset/4+i*4);
   mf.set([.4,.5,.6,0,0,0,0,0,0,0,1,.5,0,0,1,0,.25,.5,.75,1,1,1,1,1],m);
   if(type===1){mf[m+23]=2;mat[m+15]=4;}if(type===2){mf.fill(0,m,m+8);}
   pu.set([type===7?2:1,i,1,123+i],p);paths.set([.1,.2,.3,1,.8,.7,.6,type===3?2:1,0,0,0,1],p+4);
   paths.set([1,0,type===4?3:type===8?0:1,0],sky);
 }
 const hitB=make(hit.byteLength,U,hit),matB=make(mat.byteLength,U,mat),rayB=make(rays.byteLength,U,rays),mapB=make(map.byteLength,U,map);
 const wave=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(0,n,lease,0));
 const count=args(actual),oa=args(),ca=args(),ta=args(),tc=args(),scatter=make(n*8),terminal=make(n*8),next=make(48),local=make(16);
 const fullPath=make(paths.byteLength,U,paths),splitPath=make(paths.byteLength,U,paths),fullOut=make(n*16),splitOut=make(n*16);
 const env=device.createTexture({size:[1,1],format:'rgba16float',usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});device.queue.writeTexture({texture:env},Uint16Array.of(0x3c00,0x4000,0x3800,0x3c00),{bytesPerRow:8,rowsPerImage:1},[1,1,1]);
 const pipe=async(code,label)=>device.createComputePipelineAsync({label,layout:'auto',compute:{module:device.createShaderModule({code,label}),entryPoint:'main'}});
 const [reset,partition,reference,ordinary,complex]=await Promise.all([
  pipe(giSecondaryEventResetWgsl(true,false),'terminal actual reset'),
  pipe(giSecondaryEventPartitionWgsl(true,false,true,false,true,true),'terminal actual classify'),
  pipe(giForwardShadeWgsl(false,false,'generic-secondary',false,true,false,'all',true,true),'terminal reference'),
  pipe(giForwardShadeWgsl(false,false,'generic-secondary',false,true,false,'ordinary',true,true,true),'terminal ordinary producer'),
  pipe(giForwardShadeWgsl(false,false,'generic-secondary',false,true,false,'complex',true,true,true),'terminal complex producer')]);
 const e=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}}),group=(p,i,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(i),entries});
 const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();const dispatch=(p,entries,indirect)=>{pass.setPipeline(p);pass.setBindGroup(0,group(p,0,entries));if(indirect)pass.dispatchWorkgroupsIndirect(indirect,0);else pass.dispatchWorkgroups(1);};
 dispatch(reset,[e(0,next),e(1,oa),e(2,ca),e(3,local),e(4,ta),e(5,tc)]);
 pass.setPipeline(partition);pass.setBindGroup(0,group(partition,0,[e(0,count,16),e(1,wave),e(2,splitPath),e(3,matB),e(4,scatter),e(5,oa),e(6,ca),e(7,mapB),e(9,hitB),e(10,terminal),e(11,ta),e(12,tc)]));pass.dispatchWorkgroupsIndirect(count,16);
 const run=(p,a,mapping,out,state,writeArgs)=>{pass.setPipeline(p);pass.setBindGroup(0,group(p,0,[e(0,a,16),e(1,rayB),e(2,hitB),e(4,wave),e(5,out),e(6,state),e(7,mapping),e(9,matB),...(writeArgs?[e(10,scatter),e(11,writeArgs)]:[])]));pass.setBindGroup(2,group(p,2,[{binding:2,resource:env.createView()}]));pass.dispatchWorkgroupsIndirect(a,0);};
 run(reference,count,mapB,fullOut,fullPath);run(ordinary,ta,terminal,splitOut,splitPath,oa);run(complex,tc,terminal,splitOut,splitPath,ca);pass.end();
 const readbacks=[];for(const b of [fullPath,splitPath,fullOut,splitOut,oa,ca,ta,tc,scatter]){const r=make(b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(b,0,r,0,b.size);readbacks.push(r);}
 device.queue.submit([cmd.finish()]);await device.queue.onSubmittedWorkDone();for(const b of readbacks)await b.mapAsync(GPUMapMode.READ);
 const [ap,bp,ar,br,o,c,tOrd,tComp,lanes]=readbacks.map(b=>new Uint32Array(b.getMappedRange()));
 assert.deepEqual(bp,ap,'terminal path state exact');assert.deepEqual(br,ar,'terminal radiance bitwise');const seen=new Set();
 for(let cls=0;cls<2;cls++)for(let k=0;k<(cls?c:o)[3];k++){const j=cls?n-1-k:k,lane=lanes[j*2],index=lanes[j*2+1];assert.equal(map[lane],index);assert.ok(!seen.has(index));seen.add(index);}
 let expected=0;for(let i=0;i<n;i++)if(ap[4+i*16]!==2){expected++;assert.ok(seen.has(i),`unresolved physical scatter ${i}`);}assert.equal(seen.size,expected);
 const result={actual:n,terminalWork:tOrd[3]+tComp[3],scatteringAfterTerminal:expected,completed:n-expected,bitwise:true,actualScatterOwner:true};
 for(const b of readbacks)b.unmap();for(const b of all)b.destroy();env.destroy();return result;
}

/** A true closed cube with current source row/primitive address and actual
 * source-local acceleration packer, solved and unknown paths in two groups.
 * Current all-source risk blocks a genuine competitor; it is never skipped. */
async function runLocalExactQueues(device){
 const lease=71,n=70,product=3,generation=7,reference=8,material=9,leaf=5,dirAt=8;
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST,all=[];
 const make=(size,usage=U,data)=>{const x=device.createBuffer({size,usage});all.push(x);if(data)device.queue.writeBuffer(x,0,data);return x;};
 const faces=[
  [[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1]],
  [[-1,-1,-1],[-1,1,-1],[1,1,-1],[1,-1,-1]],
  [[-1,-1,-1],[-1,-1,1],[-1,1,1],[-1,1,-1]],
  [[1,-1,-1],[1,1,-1],[1,1,1],[1,-1,1]],
  [[-1,-1,-1],[1,-1,-1],[1,-1,1],[-1,-1,1]],
  [[-1,1,-1],[-1,1,1],[1,1,1],[1,1,-1]]
 ];
 const tri=Float32Array.from(faces.flatMap(q=>[...q[0],...q[1],...q[2],...q[0],...q[2],...q[3]]));
 const source=[1,lease,0,1,0],solid={ordinal:0,material,product,generation,reference},cert={componentCount:1,localTriangles:tri,triangles:12,clusters:[{cluster:leaf,count:12}]};
 assert.equal(appendGlassLocalOwner(source,solid,cert,Uint32Array.of(product,generation,leaf,reference,dirAt,0,12,leaf)),true);source[2]=source.length;
 const risk=packBroadUncertainRisk({complete:true,unboundedCount:0,candidateCount:2,boxes:[{ordinal:0,min:[-1,-1,-1],max:[1,1,1]},{ordinal:1,min:[.5,-.2,-.2],max:[.9,.3,.2]}]},lease);assert.ok(risk);
 const inst=new Uint32Array(INSTANCE_BYTES/4);inst[INST.geometry_record_index/4]=reference;inst[INST.material_handle/4]=material;inst[INST.flags/4]=F.Active|F.Transparent|F.VirtualGeometry;inst[INST.geometry_generation/4]=generation;inst[INST.product_table_slot/4]=product;
 const tx=new Float32Array(32);tx.set([1,0,0,0,0,1,0,0,0,0,1,0],0);tx.set(tx.subarray(0,12),12);
 const dir=new Uint32Array(48);dir[dirAt+3]=12;dir[dirAt+15]=leaf;dir[dirAt+18]=36;for(let j=0;j<12;j++)dir[36+j]=100+j;
 const ray=new Float32Array(n*12),ru=new Uint32Array(ray.buffer),map=Uint32Array.from({length:n},(_,i)=>i);
 const path=new Uint32Array(giForwardPathArenaBytes(n,true,false,false,1,true)/4);path.set([n,10,1,1+n*10]);path.set([0,1,product,generation],4+40*n);
 const accepted=new Set(),worldOwed=new Set(),materialOwed=new Set();
 for(let i=0;i<n;i++){
  const kind=i%7,skip=kind===0,x=kind===2?.65:.2;
  ray.set([x,.1,.99,.00001,0,0,-1,8],i*12);ru.set([16,(dirAt<<5)|16,0,0],i*12+8);
  path[4+16*i]=skip?2:1;const head=4+16*n+4*i,base=4+20*n+20*i;
  path.set([kind===3?0:1,kind===4?lease+1:lease,1,0x3f800000],head);path[base]=1;
  if(kind===5)path.set([0,0x80000001,product,generation],base);if(kind===6)ru[i*12+9]=0;
  if(!skip){materialOwed.add(i);if(kind===1)accepted.add(i);else worldOwed.add(i);}
 }
 const factLayout=giCompactFactArenaLayout(n,device.limits.minStorageBufferOffsetAlignment),facts=new Uint32Array(factLayout.bytes/4);facts.fill(0xdeadbeef);facts.set(giCompactFactArenaFooter(factLayout),factLayout.footerOffset/4);
 const raw=(a)=>make(a.byteLength,U,a),f=raw(facts),q=raw(Uint32Array.from(source)),riskBuf=raw(risk),ins=raw(inst),tr=raw(tx),db=raw(dir),rb=raw(ray),mb=raw(map),pb=raw(path);
 const A=GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM|U,actual=make(48,A,Uint32Array.of(3,1,1,n,2,1,1,n,1,1,1,0)),zero=make(48,A,Uint32Array.of(0,1,1,0,0,1,1,0,0,1,1,0)),wave=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(23,n,lease,0));
 const world=make(giSelectedEventQueueBytes(n),A),mat=make(giSelectedEventQueueBytes(n),A),extension=make(16,U,Uint32Array.of(25,25,25,25)),seen=make(n*4,U);
 device.queue.writeBuffer(world,48,Uint32Array.of(21,22,23,24));
 const next=make(48,A),alt=make(48,A),ord=make(32,A),complex=make(32,A),local=make(16,A),to=make(32,A),tc=make(32,A),gates=make(secondaryEventGateBytes(device.limits.minStorageBufferOffsetAlignment),A),nextRays=make(Math.ceil(n/64)*64*48,U);
 const pipe=async(code,label)=>device.createComputePipelineAsync({label,layout:'auto',compute:{module:device.createShaderModule({code,label}),entryPoint:'main'}});
 const [p,reset,tail]=await Promise.all([pipe(GLASS_LOCAL_INTERFACE_WGSL,'Fused exact local actual queues'),pipe(giSecondaryEventResetWgsl(true,true,true),'Actual local initial frontier'),pipe(giSecondaryEventTailWgsl(true,true),'Actual local terminal frontier')]);
 const B=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}}),group=(p,i,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(i),entries});
 const maint=[B(8,world),B(9,mat),B(10,extension)];
 const g1=group(p,1,[B(0,q),B(1,riskBuf),B(2,ins),B(3,tr),B(4,db)]);
 const g0=(a)=>group(p,0,[B(0,a,16),B(1,wave),B(2,rb),B(3,mb),B(4,pb),B(5,f),B(6,world),B(7,mat)]);
 const enc=device.createCommandEncoder();let pass=enc.beginComputePass();
 pass.setPipeline(reset);pass.setBindGroup(0,group(reset,0,[B(0,next),B(1,ord),B(2,complex),B(3,local),B(4,alt),B(5,gates),B(6,to),B(7,tc),...maint]));pass.dispatchWorkgroups(1);
 pass.setPipeline(p);pass.setBindGroup(0,g0(actual));pass.setBindGroup(1,g1);pass.dispatchWorkgroupsIndirect(actual,16);pass.end();
 const consumer=await pipe(`@group(0) @binding(0) var<storage,read> queue:array<u32>;@group(0) @binding(1) var<storage,read_write> touched:array<u32>;@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){if id.x<queue[3]{touched[queue[16u+id.x]]=1u;}}`,'Actual one-buffer selected indirect/read alias');
 pass=enc.beginComputePass();pass.setPipeline(consumer);pass.setBindGroup(0,group(consumer,0,[B(0,world),B(1,seen)]));pass.dispatchWorkgroupsIndirect(world,16);pass.end();
 const copy=(b)=>{const r=make(b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);enc.copyBufferToBuffer(b,0,r,0,r.size);return r;};
 const positive=[world,mat,f,seen].map(copy);
 pass=enc.beginComputePass();pass.setPipeline(tail);pass.setBindGroup(0,group(tail,0,[B(0,nextRays),B(1,actual,16),B(2,next),B(3,ord),B(4,complex),B(5,local),B(6,to),B(7,tc),...maint]));pass.dispatchWorkgroups(1);
 pass.setPipeline(p);pass.setBindGroup(0,g0(zero));pass.setBindGroup(1,g1);pass.dispatchWorkgroupsIndirect(zero,16);pass.end();const empty=[world,mat,extension].map(copy);
 device.queue.submit([enc.finish()]);await device.queue.onSubmittedWorkDone();for(const r of [...positive,...empty])await r.mapAsync(GPUMapMode.READ);
 const w=r=>new Uint32Array(r.getMappedRange());const [ws,ms,hits,seenRaw]=positive.map(w);const hf=new Float32Array(hits.buffer,hits.byteOffset,hits.length);
 const match=(record,expected)=>{assert.equal(record[3],expected.size);assert.equal(record[7],expected.size);assert.equal(record[0],Math.ceil(expected.size/32));assert.equal(record[4],Math.ceil(expected.size/64));assert.deepEqual([...record.subarray(16,16+expected.size)].sort((a,b)=>a-b),[...expected].sort((a,b)=>a-b));};
 match(ws,worldOwed);match(ms,materialOwed);assert.equal(ws[13],accepted.size);for(let i=0;i<n;i++)assert.equal(seenRaw[i],Number(worldOwed.has(i)));
 for(let i=0;i<n;i++){const at=i*20;if(accepted.has(i)){assert.equal(hits[at],1);assert.equal(hits[at+1],0);assert.equal(hits[at+4],product);assert.equal(hits[at+5],generation);assert.ok(hits[at+6]===102||hits[at+6]===103);assert.ok(Math.abs(hf[at+8]-1.99)<1e-5);}else assert.equal(hits[at],0xdeadbeef);}
 const [ew,em,ex]=empty.map(w);for(const a of [ew,em])assert.deepEqual([...a.subarray(0,12)],[0,1,1,0,0,1,1,0,0,1,1,0]);assert.deepEqual([...ew.subarray(12,16)],[0,0,23,24]);assert.deepEqual([...ex],[0,0,0,0]);
 for(const r of [...positive,...empty])r.unmap();for(const b of all)b.destroy();
 return {actualRays:n,solved:accepted.size,exactWorld:worldOwed.size,actualMaterials:materialOwed.size,emptyReset:true,exactIdentity:true,competitorRetained:true,combinedIndirectAndLaneQueue:true,frameEvidencePreserved:true};
}

/** Direct execution of the real production source reader with the actual arena
 * dimensions and complete immutable source directory. No extra cache or
 * previous presentation RGB; the incident-only row is not a terminal Lo. */
/** Actual photon deposit must still use the original fine world kernel and
 * exact source after the ordinary linked directory was removed. */
const CARD_DIR=32*GI_SOURCE_CARD_DESCRIPTOR_WORDS;
function cardDescriptor(base,slots,product=3,generation=4,metric=[1,0,0,0,0,1,0,0,0,0,1,0]){
 const words=new Uint32Array(GI_SOURCE_CARD_DESCRIPTOR_WORDS);words.set([base,slots-1,product,generation]);new Float32Array(words.buffer).set(metric,4);return words;
}
function cardHome(base,mask,x,y,z,side=4,lod=0){
 const mix=v=>{v=Math.imul(v^(v>>>16),0x7feb352d);v=Math.imul(v^(v>>>15),0x846ca68b);return (v^(v>>>16))>>>0;};
 return base+(mix(mix(mix(x)^y)^z^Math.imul(side+lod*6,0x9e3779b9))&mask);
}
function installCardDirectory(write,base,sources){
 for(const [id,start,slots,metric,product=3,generation=4] of sources)write(base+id*GI_SOURCE_CARD_DESCRIPTOR_WORDS,cardDescriptor(start,slots,product,generation,metric));
}
async function runCoarseAtlasCaustic(device){
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST,all=[];
 const make=(size,usage=U)=>{const b=device.createBuffer({size,usage});all.push(b);return b;};
 const cardBase=FC*GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords,causticBase=cardBase+CARD_DIR,fieldBase=causticBase+FC*GI_CLF_CAUSTIC_WORDS,h=fieldBase+FC*FW+FM*2;
 const geometry=make((h+16)*4),scratch=make(GI_WORLD_CAUSTIC_SCRATCH_WORDS*4),header=make(256),events=make(3*96),args=make(16,U|GPUBufferUsage.INDIRECT),read=make(64+48+16,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),singularRead=make(16);
 const lease=71,frame=7,epoch=13,flags=F.Active|F.VirtualGeometry,A=GI_COARSE_SURFACE_ATLAS;
 const slot=cardHome(0,255,0,0,0),pos=[.25,.25,.08],meta=(A.meta|0x80000000|4)>>>0,write=(at,w)=>device.queue.writeBuffer(geometry,at*4,w);
 const g=new Uint32Array(16);g.set([MAGIC,FC,lease,frame]);g[14]=epoch;g[15]=29;write(h,g);installCardDirectory(write,cardBase,[[1,0,256]]);write(slot*4,Float32Array.of(...pos,0));write((FC+slot)*4,Uint32Array.of(0,0,0,meta));write(FC*9+slot*7,Uint32Array.of(lease,1,2,3,4,103,5));
 const row=new Uint32Array(FW);row[1]=8;row[10]=flags;write(fieldBase+slot*FW,row);
 device.queue.writeBuffer(scratch,44,Uint32Array.of(lease));device.queue.writeBuffer(header,0,Uint32Array.of(1,1,1,3,3,0,0,0));
 const e=new Uint32Array(3*24),f=new Float32Array(e.buffer);
 for(let i=0;i<3;i++){const o=i*24;f.set([pos[0]+(i===2?.2:0),pos[1],pos[2],.25,0,0,1,.25,0,0,1,0,1,2,3,1],o);e.set([1,i===1?9:2,3,4,103,0,i,1|8|64],o+16);}
 device.queue.writeBuffer(events,0,e);
 try{
   const module=device.createShaderModule({label:'Actual ordinary atlas physical photon consumer',code:GI_WORLD_CAUSTIC_DEPOSIT_WGSL});
   const pipe=entryPoint=>device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint}});
   const [scatter,prepare,publish]=await Promise.all([pipe('scatter'),pipe('args'),pipe('publish')]);
   const queryCode=giCurrentLightingFieldWgsl('f')+`@group(0) @binding(0) var<storage,read> f:array<u32>;@group(0) @binding(1) var<storage,read_write> out:array<vec4f>;
   @compute @workgroup_size(1) fn main(){let q=gi_current_coarse_indirect_field(vec3f(.25,.25,.08),vec3f(0,0,1),vec4u(1,1,2,${flags}u),vec4u(3,4,103,5),${lease}u);out[0]=vec4f(q.singularIrradiance,f32(q.singularValid&&!q.indirectValid));}`;
   const query=await device.createComputePipelineAsync({layout:'auto',compute:{module:device.createShaderModule({code:queryCode}),entryPoint:'main'}});
   const b=(binding,buffer)=>({binding,resource:{buffer}}),group=(p,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(0),entries});
   const cmd=device.createCommandEncoder();let pass=cmd.beginComputePass();pass.setPipeline(scatter);pass.setBindGroup(0,group(scatter,[b(0,geometry),b(1,header),b(2,scratch),b(4,events)]));pass.dispatchWorkgroups(1);pass.end();
   pass=cmd.beginComputePass();pass.setPipeline(prepare);pass.setBindGroup(0,group(prepare,[b(1,header),b(2,scratch),b(3,args)]));pass.dispatchWorkgroups(1);pass.end();
   pass=cmd.beginComputePass();pass.setPipeline(publish);pass.setBindGroup(0,group(publish,[b(0,geometry),b(2,scratch)]));pass.dispatchWorkgroupsIndirect(args,0);pass.end();
   pass=cmd.beginComputePass();pass.setPipeline(query);pass.setBindGroup(0,group(query,[b(0,geometry),b(1,singularRead)]));pass.dispatchWorkgroups(1);pass.end();
   cmd.copyBufferToBuffer(scratch,0,read,0,64);cmd.copyBufferToBuffer(geometry,(causticBase+slot*GI_CLF_CAUSTIC_WORDS)*4,read,64,48);cmd.copyBufferToBuffer(singularRead,0,read,112,16);device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);
   const bytes=read.getMappedRange(),u=new Uint32Array(bytes),v=new Float32Array(bytes),kernel=2/(Math.PI*.0625**2);
   assert.deepEqual(Array.from(u.slice(0,5)),[1,3,1,2,0]);assert.equal(u[12],3);assert.equal(u[14],1);assert.equal(u[20],frame+1);assert.equal(u[21],1);
   for(let i=0;i<3;i++){assert.ok(Math.abs(v[16+i]-(i+1)*kernel)<.001);assert.equal(v[28+i],v[16+i]);}assert.equal(v[31],1);
   return {actualSingularKernelUnchanged:true,served:1,wrongSourceAndOutsideKernelUnserved:2,actualEnergy:Array.from(v.slice(16,19)),ordinarySourceMapAbsent:true,actualColdSingularRetained:true};
 }finally{if(read.mapState==='mapped')read.unmap();for(const b of all)b.destroy();}
}

/** Direct-addressed ordinary field with real current rows. The receiving
 * Native material ID deliberately differs from every donor. A true
 * same-geometry incident field is independent of that material. */
// Actual production queue pass, no camera or random frame required. A
// retained unqueried normal source with real D but cold I must remain live
// and receive a real update. No anonymous old row may compete for it.
async function runAtlasCurrentDebt(device,core){
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
 const all=[],make=(n,usage=U)=>{const buffer=device.createBuffer({size:n,usage});all.push(buffer);return buffer;};
 const write=(b,at,v)=>device.queue.writeBuffer(b,at*4,v);
 const A=GI_COARSE_SURFACE_ATLAS,cardBase=FC*GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords,base=cardBase+CARD_DIR,h=base+FC*FW+FM*2;
 const keys=make((FC+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS)*4),life=make(FC*4),geometry=make((h+16)*4);
 const material=make(FC*GI_SURFACE_CACHE_MATERIAL_WORDS*4),indirect=make(FC*GI_SURFACE_CACHE_INDIRECT_WORDS*4),sun=make(FC*4),local=make(FC*GI_SURFACE_CACHE_LOCAL_WORDS*4);
 const world=make(GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
 const worldBits=new Uint32Array(GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES/4),wf=new Float32Array(worldBits.buffer);wf[1]=1;worldBits[3]=512|64;write(world,0,worldBits);
 const br=make(3*GI_SURFACE_CACHE_N_BIRTH*4),update=make(4*GI_SURFACE_CACHE_U_CELLS_RESPONSE*4),counter=make(GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS*4),control=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),dirty=make(16);
 write(control,0,Uint32Array.of(0,0,0,GI_SURFACE_CACHE_U_CELLS_RESPONSE|(1<<18)|(1<<25)|(1<<26)));
 const lease=71,frame=4,epoch=13,header=new Uint32Array(16);header.set([MAGIC,FC,lease,frame]);header[14]=epoch;header[15]=17;write(geometry,h,header);
 installCardDirectory((at,w)=>write(geometry,at,w),cardBase,[[1,0,256]]);
 const cold=cardHome(0,255,0,0,0),warm=cardHome(0,255,1,0,0),anonymous=A.slots+5,invalid=cardHome(0,255,3,0,0),migrated=cardHome(0,255,4,0,0);
 const slots=[cold,warm,anonymous,invalid,migrated],keyWords=new Uint32Array(FC+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS);
 for(let i=0;i<slots.length;i++){
   const slot=slots[i];keyWords[slot]=3;keyWords[FC+(slot>>5)]|=1<<(slot&31);
   write(life,slot,Uint32Array.of((2<<16)|1));
   if(slot===anonymous)continue;
   write(geometry,slot*4,Float32Array.of(.25+.5*i,.25,.08,0));
   write(geometry,(FC+slot)*4,Uint32Array.of(i,0,0,(A.meta|0x80000000|4)>>>0));
   if(slot!==invalid)write(geometry,FC*9+slot*7,Uint32Array.of(slot===migrated?lease-1:lease,1,77,3,4,999,5));
   const r=new Uint32Array(FW),f=new Float32Array(r.buffer);
   r[1]=8|64|128|1024;r[10]=F.Active|F.VirtualGeometry;r[25]=epoch;r[28]=frame+1;
   if(slot===warm||slot===migrated){r[0]=frame+1;r[1]|=2|512|16384;r[11]=8;r[27]=4|(3<<8);f.set([.5,1,2],5);}
   write(geometry,base+slot*FW,r);
 }
 write(keys,0,keyWords);
 const C=GPUShaderStage.COMPUTE,entry=(binding,type="storage")=>({binding,visibility:C,buffer:{type}});
 const empty=device.createBindGroupLayout({entries:[]}),g1=device.createBindGroupLayout({entries:[0,1,2,3,4,5,7].map(b=>entry(b)).concat(entry(6,"uniform"))}),g3=device.createBindGroupLayout({entries:[entry(0),entry(1),entry(2),entry(3,"uniform"),entry(10,"read-only-storage")]});
 const layout=device.createPipelineLayout({bindGroupLayouts:[empty,g1,empty,g3]}),bind=(l,es)=>device.createBindGroup({layout:l,entries:es.map(([binding,buffer])=>({binding,resource:{buffer}}))});
 const [reset,decay,compact]=await Promise.all(["gi_surface_cache_reset_queues","gi_surface_cache_decay","gi_surface_cache_compact_queues"].map(entryPoint=>device.createComputePipelineAsync({layout,compute:{module:core,entryPoint}})));
 const g0=bind(empty,[]),group1=bind(g1,[[0,keys],[1,life],[2,geometry],[3,material],[4,indirect],[5,sun],[6,world],[7,local]]),group3=bind(g3,[[0,br],[1,update],[2,counter],[3,control],[10,dirty]]);
 const read=make((GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS+8+10+2)*4,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
 try{
   const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setBindGroup(0,g0);pass.setBindGroup(1,group1);pass.setBindGroup(2,g0);pass.setBindGroup(3,group3);
   pass.setPipeline(reset);pass.dispatchWorkgroups(128);pass.setPipeline(decay);pass.dispatchWorkgroups(128);pass.setPipeline(compact);pass.dispatchWorkgroups(1);pass.end();
   const off=GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS*4;cmd.copyBufferToBuffer(counter,0,read,0,off);cmd.copyBufferToBuffer(update,0,read,off,32);
   for(let i=0;i<slots.length;i++){cmd.copyBufferToBuffer(keys,slots[i]*4,read,off+32+i*8,4);cmd.copyBufferToBuffer(life,slots[i]*4,read,off+36+i*8,4);}
   cmd.copyBufferToBuffer(geometry,(FC*9+migrated*7)*4,read,off+72,4);cmd.copyBufferToBuffer(geometry,(base+migrated*FW+1)*4,read,off+76,4);
   device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);const a=new Uint32Array(read.getMappedRange()),rows=Array.from(a.slice(GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS+8)),count=a[27],queue=Array.from(a.slice(GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS,GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS+Math.min(count,8)));
   assert.equal(count,2);assert.deepEqual(queue.slice().sort((a,b)=>a-b),[cold,migrated].sort((a,b)=>a-b));assert.equal(rows[0],3);assert.ok((rows[1]&65535)>=2);assert.equal(rows[2],3);assert.ok((rows[3]&65535)>=2);assert.equal(rows[4],2);assert.equal(rows[5],0);assert.equal(rows[6],2);assert.equal(rows[8],3);assert.equal(rows[10],lease);assert.ok(rows[11]&65536);assert.equal(rows[11]&1,0);assert.equal(rows[11]&64,0);
   return {coldUnqueriedActuallySelected:true,stableUnqueriedRetained:true,anonymousAndInvalidCleared:true,actualUpdateCount:count,queue,unchangedActualSourceLeaseRebound:true,worldLeaseLightingRevoked:true};
 }finally{if(read.mapState==="mapped")read.unmap();for(const b of all)b.destroy();}
}
/** True existing publication counter owner. Independently inject actual
 * qualified/unqualified first hit and current continuation state into the
 * real shader, not a separate diagnostic transport or fake completed path. */
export async function runCurrentSourcePendingCensus(device){
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC,all=[];
 const make=(data,usage=U)=>{const b=device.createBuffer({size:typeof data==="number"?data:data.byteLength,usage});all.push(b);if(typeof data!=="number")device.queue.writeBuffer(b,0,data);return b;};
 const n=4,hits=new Uint32Array(n*8),maps=new Uint32Array(n*4),states=new Uint32Array(4+n*16);
 states[0]=n;
 for(let i=0;i<n;i++){hits[i*8+7]=GI_F90_PENDING_TAG;maps.set([i,(i===1?77:(77|0x80000000))>>>0,0x3f800000,i===2?0x80000001:GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG],i*4);states[4+i*16]=i===2?1:i===1?3:2;if(i===1){states[4+i*16+1]=0xfd000004;states[4+i*16+2]=2;}}
 const original=make(hits),map=make(maps),out=make(Float32Array.of(1,2,3,2,2,3,4,2,0,0,0,0,3,4,5,3)),path=make(states),args=make(Uint32Array.of(1,1,1,n),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),cfg=make(Uint32Array.of(n,n,0,2|16|32),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),receipt=make(144),read=make(144,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
 try{
   const apply=await device.createComputePipelineAsync({label:"Actual detailed source pending census",layout:"auto",compute:{module:device.createShaderModule({code:giF90ApplyWgsl()}),entryPoint:"main"}});
   await device.createComputePipelineAsync({label:"Actual detailed source primary proof",layout:"auto",compute:{module:device.createShaderModule({code:giF90PrimaryProofWgsl(true)}),entryPoint:"main"}});
   const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setPipeline(apply);pass.setBindGroup(0,device.createBindGroup({layout:apply.getBindGroupLayout(0),entries:[[0,original],[1,map],[2,out],[4,args],[5,receipt],[6,cfg],[7,path]].map(([binding,buffer])=>({binding,resource:{buffer}}))}));pass.dispatchWorkgroups(1);pass.end();cmd.copyBufferToBuffer(receipt,0,read,0,144);device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);const r=new Uint32Array(read.getMappedRange());
   assert.equal(r[4],2);assert.equal(r[5],2);assert.equal(r[9],1);assert.equal(r[10],1);assert.equal(r[13],1);assert.equal(r[15],1);assert.equal(r[16],4);assert.equal(r[24],GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG);assert.equal(r[25],77);assert.equal(r[32],2);assert.equal(r[17],1);assert.equal(r[18],1);assert.equal(r[20],1);assert.equal(r[21],1);
   const pending={proofPending:r[9],outgoingPending:r[10],activeTail:r[13],invalidTail:r[15],firstInvalidReason:r[16],boundaryPending:r[17],ordinaryResidualPending:r[18],exactSolved:r[20],fieldSolved:r[21],actualPending:r[5]};
   const state=new Uint32Array(giForwardPathArenaBytes(1,false,false)/4);state[0]=1;state.set([1,13,5,99],4);const actualPath=make(state),stateRead=make(16,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
   const marker=await device.createComputePipelineAsync({label:"Actual failed-dependency path-state contract",layout:"auto",compute:{module:device.createShaderModule({code:giForwardPathWgsl(false,false)+`@group(0) @binding(0) var<storage,read_write> paths:array<vec4u>; @compute @workgroup_size(1) fn main(){fgi_set_pending(0u,7u);}`}),entryPoint:"main"}});
   const mc=device.createCommandEncoder(),mp=mc.beginComputePass();mp.setPipeline(marker);mp.setBindGroup(0,device.createBindGroup({layout:marker.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:actualPath}}]}));mp.dispatchWorkgroups(1);mp.end();mc.copyBufferToBuffer(actualPath,16,stateRead,0,16);device.queue.submit([mc.finish()]);await stateRead.mapAsync(GPUMapMode.READ);const marked=Array.from(new Uint32Array(stateRead.getMappedRange()));stateRead.unmap();assert.deepEqual(marked,[3,0xfd000007,5,99]);
   const h=FC*GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords+FC*FW+FM*2;
   const arena=make((h+16)*4),outActive=make(16),readActive=make(16,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
   const header=new Uint32Array(16);header.set([MAGIC,FC,71,1]);header[15]=17;device.queue.writeBuffer(arena,h*4,header);
   device.queue.writeBuffer(arena,(FC*4+3)*4,Uint32Array.of((GI_COARSE_SURFACE_ATLAS.meta|0x80000000|4)>>>0));
   const code=giCurrentLightingFieldWgsl("rows")+`
     @group(0) @binding(0) var<storage,read> rows:array<u32>;
     @group(0) @binding(1) var<storage,read_write> result:vec4u;
     @compute @workgroup_size(1) fn main(){result=vec4u(u32(gi_clf_incident_receiver_active(0u,false)),u32(gi_clf_incident_receiver_active(0u,true)),u32(gi_clf_incident_receiver_active(${GI_COARSE_SURFACE_ATLAS.slots}u,false)),u32(gi_clf_incident_receiver_active(${GI_COARSE_SURFACE_ATLAS.slots}u,true)));}
   `;
   const active=await device.createComputePipelineAsync({label:"Actual atlas independent incident direct eligibility",layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"main"}});
   const c2=device.createCommandEncoder(),p2=c2.beginComputePass();p2.setPipeline(active);p2.setBindGroup(0,device.createBindGroup({layout:active.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:arena}},{binding:1,resource:{buffer:outActive}}]}));p2.dispatchWorkgroups(1);p2.end();c2.copyBufferToBuffer(outActive,0,readActive,0,16);device.queue.submit([c2.finish()]);await readActive.mapAsync(GPUMapMode.READ);const eligibility=Array.from(new Uint32Array(readActive.getMappedRange()));readActive.unmap();
   assert.deepEqual(eligibility,[1,1,0,1]);return {...pending,blackAtlasReceivesActualIncident:true,preciseTailMaterialPolicyPreserved:true,failedDependencyNotActiveSurvivor:true};
 }finally{if(read.mapState==="mapped")read.unmap();for(const b of all)b.destroy();}
}
export async function runCoarseAtlasCurrentGpu(device){
 const field=await runCoarseAtlasField(device);
 const core=device.createShaderModule({code:giSurfaceCacheOwnerWgsl(true,false)});
 const worldShade=device.createShaderModule({code:giSurfaceCacheSplitShadeWgsl(true,false,true)});
 const screenShade=device.createShaderModule({code:giScreenProbeWorldShadeCwbvh8Wgsl(true,false,false,true)});
 await Promise.all([[core,"gi_surface_cache_apply"],[worldShade,"gi_sc_split_shade"],[screenShade,"gi_screen_probe_world_shade_cwbvh8"]].map(([module,entryPoint])=>device.createComputePipelineAsync({label:"actual atlas "+entryPoint,layout:"auto",compute:{module,entryPoint}})));
 const debt=await runAtlasCurrentDebt(device,core);
 const caustic=await runCoarseAtlasCaustic(device);
 const sourceWriter=await runCurrentWorldDemand(device);
 const sourceFeedback=await runCurrentRayDemandFeedback(device);
 const until=performance.now()+60000;let world,screen;while(!(world=prepareGiSourcePrimaryPipelines(device,"world",true))||!(screen=prepareGiSourcePrimaryPipelines(device,"screen",true))){prepareGiSourcePrimaryPipelines(device,"screen",true);await new Promise(r=>setTimeout(r,25));assert.ok(performance.now()<until,"actual canonical raw production PSO unavailable");}
 assert.equal(world.currentField,true);assert.equal(screen.currentField,true);
 return {field,debt,caustic,sourceWriter,sourceFeedback,canonicalWorldRaw:true,canonicalScreenRaw:true,noSeparateEndpointMedium:true};
}
async function runCoarseAtlasField(device){
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
 const cardBase=FC*GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords,base=cardBase+CARD_DIR,h=base+FC*FW+FM*2;
 const arena=device.createBuffer({size:(h+16)*4,usage:U}),output=device.createBuffer({size:13*4*4*4,usage:U}),read=device.createBuffer({size:output.size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
 const lease=71,frame=7,epoch=13,flags=F.Active|F.VirtualGeometry,write=(at,w)=>device.queue.writeBuffer(arena,at*4,w);
 const header=new Uint32Array(16);header.set([MAGIC,FC,lease,frame]);header[14]=epoch;header[15]=17;write(h,header);
 const A=GI_COARSE_SURFACE_ATLAS;installCardDirectory(write,cardBase,[[1,0,256],[10,256,256]]);
 const taken=new Set();
 function row(x,y,pos,{material=2,depth=3,local=.25,stale=false,plane=0,cellX=x,dOnly=false,dirty=false,source=1,indirect=[.5,1,2]}={}){
   const start=source===1?0:256;let slot=cardHome(start,255,cellX,y,0);
   while(taken.has(slot))slot=start+((slot-start+1)&255);taken.add(slot);const at=(FC+slot)*4;
   write(slot*4,Float32Array.of(...pos,0));write(at,Uint32Array.of(cellX,y,0,(A.meta|0x80000000|4)>>>0));
   write(FC*9+slot*7,Uint32Array.of(lease,source,material,3,4,103,5));
   const r=new Uint32Array(FW),f=new Float32Array(r.buffer);
   r[0]=frame+1;r[1]=1|2|8|64|128|512|1024|16384;r[10]=flags;r[11]=8;r[25]=stale?epoch-1:epoch;r[26]=frame;r[27]=(31<<3)|4|(depth<<8);r[28]=frame+1;if(dOnly){r[0]=0;r[1]=8|64|128|1024;r[11]=0;}if(dirty){r[1]=(r[1]&~1)|65536;}
   f.set([local,local*2,local*3],2);f.set(indirect,5);f[8]=1;f[9]=.2;write(base+slot*FW,r);
   return slot;
 }
 row(0,0,[.25,.25,.08],{material:2});row(1,0,[.75,.25,.08],{material:3});
 row(0,0,[.25,.25,.31],{material:2,plane:1,local:8});
 row(0,2,[.25,1.25,.08]);row(1,2,[.75,1.25,.08],{local:4});
 row(0,4,[.25,2.25,.08],{depth:1});row(1,4,[.75,2.25,.08],{depth:1});
 row(0,5,[.25,2.75,.08],{stale:true});row(1,5,[.75,2.75,.08],{cellX:17});
 row(3,0,[1.75,.25,.08],{dOnly:true});row(4,0,[2.25,.25,.08],{dOnly:true});
 row(0,0,[.25,.25,.08],{source:10,indirect:[4,5,6]});row(1,0,[.75,.25,.08],{source:10,indirect:[4,5,6]});
 row(-5,0,[-2.25,.25,.08],{dirty:true});row(-4,0,[-1.75,.25,.08],{dirty:true});
 const code=giCurrentLightingFieldWgsl('rows')+`
 @group(0) @binding(0) var<storage,read> rows:array<u32>;
 @group(0) @binding(1) var<storage,read_write> o:array<vec4f>;
 @compute @workgroup_size(13) fn main(@builtin(global_invocation_id) q:vec3u){
   let i=q.x;var p=vec3f(.5,.25,.08);var n=vec3f(0,0,1);var id=vec4u(1,1,77,${flags}u);var geo=vec4u(3,4,999,5);var lease=${lease}u;
   if i==1u{id.z=2u;}if i==2u{geo.y=9u;}if i==3u{n=-n;}if i==4u{p.y=1.25;}if i==5u{p.y=2.25;}if i==6u{id.y=9u;}if i==7u{lease++;}if i==8u{p.y=2.75;}if i==9u{p.z=.31;}if i==10u{p.x=2.;}if i==11u{p.x=-2.;}if i==12u{id.y=10u;}
   let f=gi_current_coarse_indirect_field(p,n,id,geo,lease);
   let outward=gi_current_lighting_field(p,n,id,geo,lease);
   let pred=gi_current_coarse_field(p,n,id,geo,lease,true);
   o[i*4u+3u]=vec4f(pred.indirectIrradiance,f32(pred.indirectValid));o[i*4u]=vec4f(f.indirectIrradiance,f32(f.indirectValid));o[i*4u+1u]=vec4f(f.localIrradiance,f32(f.atlasDirectValid));
   o[i*4u+2u]=vec4f(f32(f.propagation),f32(outward.valid),f32(outward.indirectValid),gi_current_source_known_outgoing(p,n,n,id,geo,lease,.5,true).w);
 }`;
 try{
   const pipeline=await device.createComputePipelineAsync({label:'Direct ordinary atlas actual incident ownership',layout:'auto',compute:{module:device.createShaderModule({code}),entryPoint:'main'}});
   const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:arena}},{binding:1,resource:{buffer:output}}]}));pass.dispatchWorkgroups(1);pass.end();cmd.copyBufferToBuffer(output,0,read,0,read.size);device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);
   const a=new Float32Array(read.getMappedRange()),r=i=>Array.from(a.slice(i*16,(i+1)*16));
   for(const i of [0,1]){assert.deepEqual(r(i).slice(0,4),[.5,1,2,1]);assert.deepEqual(r(i).slice(4,8),[.25,.5,.75,1]);assert.deepEqual(r(i).slice(8,12),[3,1,1,0]);}
   for(const i of [2,3,6,7,8]){assert.equal(r(i)[3],0);assert.equal(r(i)[7],0);assert.equal(r(i)[9],0);}
   assert.deepEqual(r(4).slice(0,4),[.5,1,2,1]);assert.equal(r(4)[7],0);assert.equal(r(4)[9],0); // true direct discontinuity retains exact NEE
   assert.equal(r(5)[3],1);assert.equal(r(5)[8],1);assert.equal(r(5)[9],0);assert.equal(r(5)[10],0); // internal cold propagation is not external Lo
   assert.deepEqual(r(9).slice(0,4),[.5,1,2,1]);assert.equal(r(9)[7],0); // distinct actual plane never inherits other direct samples
   assert.equal(r(10)[3],0);assert.deepEqual(r(10).slice(4,8),[.25,.5,.75,1]);assert.equal(r(10)[9],0);
   assert.equal(r(11)[3],0);assert.equal(r(11)[9],0);assert.deepEqual(r(11).slice(12,16),[.5,1,2,1]);
   assert.deepEqual(r(12).slice(0,4),[4,5,6,1]); // overlapping distinct actual sources never compete
   const ordinaryOwner=await runCoarseAtlasOrdinaryOwner(device,arena,lease,flags);
   const rasterScreen=await runCurrentAtlasRasterScreen(device,arena,lease,frame,flags);
   const opticalRiskScreen=await runCurrentAtlasRasterScreen(device,arena,lease,frame,flags,true);
   return {ordinaryOwner,rasterScreen,opticalRiskScreen,actualSourceLocalCard:true,independentOverlappingSources:true,dOnlyIndependent:true,dirtyPredictorWorldOnly:true,materialIndependentIncident:true,realNearPlaneRejected:true,actualDirectDiscontinuityRejected:true,wrongGeometrySideSourceStaleLeaseRejected:true,internalColdNotExternal:true,preciseTailBytes:FM*2*4,ordinaryLinkedIndex:false};
 }finally{if(read.mapState==='mapped')read.unmap();for(const b of [arena,output,read])b.destroy();}
}

/** Real screen queue consumer shares the current canonical incident atlas. A
 * valid low-frequency actual raster closure has a known outgoing value; the
 * sharp, stale, unsupported and cold cases retain the original world ray. */
async function runCurrentAtlasRasterScreen(device,field,lease,frame,flags,blocked=false){
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST,all=[];
 const make=(data,usage=U)=>{const b=device.createBuffer({size:typeof data==='number'?data:data.byteLength,usage});all.push(b);if(typeof data!=='number')device.queue.writeBuffer(b,0,data);return b;};
 const tex=(format,data,bpp)=>{const t=device.createTexture({size:[8,1],format,usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});all.push(t);device.queue.writeTexture({texture:t},data,{bytesPerRow:8*bpp},[8,1]);return t.createView();};
 const n=5,queue=new Uint32Array(n*8),qf=new Float32Array(queue.buffer);
 const world=new Uint32Array(n*8),params=new Uint32Array(GI_SCREEN_PROBE_PARAMS_BYTES/4),pf=new Float32Array(params.buffer);params.set([8,1,1,1,8,n,frame,0]);params[15]=2048;pf[48]=1;
 const origin=[.5,.25,1-.0085];
 for(let i=0;i<n;i++){const p=[.5,i===4?2.25:.25,.08],d=p.map((v,k)=>v-origin[k]),l=Math.hypot(...d),at=(n-i-1)*8;qf.set(p,at);queue[at+3]=i;qf.set(d.map(x=>x/l),at+4);queue[at+7]=i+1;}
 const input=make(queue),c=make(Uint32Array.of(0,n,0,0)),samples=make(n*8),p=make(params,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),probes=make(Float32Array.of(.5,.25,1,1,0,0,-1,1)),out=make(world),dirs=make(n*4),ord=make(Uint32Array.of(0,1,2));
 const instances=new Uint32Array(3*INSTANCE_BYTES/4);for(let i=0;i<3;i++){const at=i*INSTANCE_BYTES/4;instances[at+INST.flags/4]=flags;instances[at+INST.material_handle/4]=i===2?3:2;instances[at+INST.geometry_generation/4]=4;instances[at+INST.product_table_slot/4]=3;}
 const ins=make(instances),risk=make(packBroadUncertainRisk({complete:true,unboundedCount:0,candidateCount:blocked?1:0,boxes:blocked?[{ordinal:2,min:[.499,.24,.45],max:[.501,.26,.55]}]:[]},lease)),support=make(Uint32Array.of(4,0,3,lease,frame,0,0,0,0,0,1,0));
 const ids=tex('r32uint',Uint32Array.of(1,2,2,2,3,2,0,0),4),g=new Uint32Array(8*2),d=new Float32Array(8*4),spec=new Float32Array(8*4);
 for(let i=0;i<8;i++){g[i*2+1]=(1|(0x7f7f<<8)|((i===3?frame-1:frame)<<25))>>>0;d.set([.5,.5,.5,1],i*4);if(i===2)spec.set([.4,.4,.4,.15],i*4);}
 const rt2=tex('rg32uint',g,8),rt0=tex('rgba32float',d,16),rt1=tex('rgba32float',spec,16);
 const read=make(n*8+n*32+16,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
 try{
 const shader=device.createShaderModule({code:giScreenProbeScreenResolveWgsl(false)});const info=await shader.getCompilationInfo();assert.equal(info.messages.filter(m=>m.type==='error').length,0,info.messages.map(m=>m.message).join('\n'));
 const pipe=await device.createComputePipelineAsync({layout:'auto',compute:{module:shader,entryPoint:'gi_screen_probe_screen_resolve'}});
 const B=(binding,buffer)=>({binding,resource:{buffer}}),T=(binding,resource)=>({binding,resource});const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setPipeline(pipe);pass.setBindGroup(0,device.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[B(0,input),B(1,c),B(2,samples),B(3,p),B(4,probes),B(5,out),B(6,dirs),B(7,field),B(8,ord),B(9,ins),B(10,risk),T(11,ids),T(12,rt2),B(13,support),T(14,rt0),T(15,rt1)]}));pass.dispatchWorkgroups(1);pass.end();cmd.copyBufferToBuffer(samples,0,read,0,n*8);cmd.copyBufferToBuffer(out,0,read,n*8,n*32);cmd.copyBufferToBuffer(c,0,read,n*8+n*32,16);device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);
 const u=new Uint32Array(read.getMappedRange()),f=new Float32Array(u.buffer);
 if(blocked){assert.equal(u[n*10],5,'current optical blocker restores the entire exact world debt');const seen=new Set();for(let i=0;i<n;i++){const a=n*2+i*8,k=u[a+3],q=(n-k-1)*8;assert.ok(k<n&&!seen.has(k));seen.add(k);for(let j=0;j<3;j++){assert.equal(u[a+4+j],queue[q+4+j]);assert.ok(Math.abs(f[a+j]-origin[j])<1e-6);}}return {actualOpticalBlocker:true,allWorldDebt:n,actualRayIdentity:true};}
 assert.equal(u[n*10],4,'only one known supported screen ray resolves');
 const half=h=>{const sign=h&0x8000?-1:1,exp=(h>>10)&31,m=h&1023;return exp===0?sign*m*2**-24:sign*(1+m/1024)*2**(exp-15);};
 const rgb=[half(u[0]&65535),half(u[0]>>>16),half(u[1]&65535)];
 // Constant Lambert response: current indirect [.5,1,2] plus independent
 // local [.25,.5,.75], actual raster squared diffuse .25; no old Lo exists.
 const expected=[.75,1.5,2.75].map(v=>v*.25/Math.PI);for(let i=0;i<3;i++)assert.ok(Math.abs(rgb[i]-expected[i])<.0008,`actual screen radiance ${rgb[i]} expected ${expected[i]}`);
 const debt=new Set();for(let i=0;i<4;i++){const at=n*2+i*8,index=u[at+3];debt.add(index);const q=(n-index-1)*8;for(let j=0;j<3;j++){assert.equal(u[at+4+j],queue[q+4+j]);assert.ok(Math.abs(f[at+j]-origin[j])<1e-6);}}
 assert.deepEqual([...debt].sort(),[1,2,3,4]);return {currentLowFrequencyRaster:1,physicalWorldDebt:4,sharpStaleUnsupportedColdPreserved:true,radiance:rgb,expected,actualRayIdentity:true};
 }finally{if(read.mapState==='mapped')read.unmap();for(const b of all)b.destroy();}
}

/** Actual ordinary field front-end -> actual common NEE/BSDF seed. A paid
 * broad incident residual cannot emit a second physical path. World cold
 * direct-only recurrence is explicit and never accepted by external optics. */
async function runCoarseAtlasOrdinaryOwner(device,field,lease,flags){
 const n=4,U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST,all=[];
 const make=(data,usage=U)=>{const b=device.createBuffer({size:typeof data==='number'?data:data.byteLength,usage});all.push(b);if(typeof data!=='number')device.queue.writeBuffer(b,0,data);return b;};
 const h=giCompactFactArenaLayout(n,device.limits.minStorageBufferOffsetAlignment),m=giCompactMaterialArenaLayout(n,0),hit=new Uint32Array(h.bytes/4),hf=new Float32Array(hit.buffer),mat=new Uint32Array(m.bytes/4),mf=new Float32Array(mat.buffer);
 hit.set(giCompactFactArenaFooter(h),h.footerOffset/4);mat.set(giCompactMaterialArenaFooter(m),m.footerOffset/4);mat.fill(0xffffffff,m.mapOffset/4,m.footerOffset/4);
 const rays=new Float32Array(n*12),origins=new Float32Array(n*4),path=new Uint32Array(giForwardPathArenaBytes(n,false,false)/4);path.set([n,0,0,1+n*4]);
 const pts=[[.5,.25,.08],[.5,1.25,.08],[1.75,1.25,.08],[2.,.25,.08]],rho=[.4,.5,.6];
 for(let i=0;i<n;i++){
   const [x,y,z]=pts[i];const at=i*20,ma=i*24;rays.set([x,y,z+1,0,0,0,-1,16],i*12);origins.set([x,y,z+1,1],i*4);
   hit.set([1,1,77,flags,3,4,999,5],at);hf.set([1,.25,.25,1],at+8);hf.set([0,0,1,1],h.geometricOffset/4+i*4);
   mf.set([...rho,0,0,0,0,0,0,0,1,.75,0,0,1,0,0,0,0,1,1,1,1,1],ma);
 }
 const b=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}}),group=(p,i,es)=>device.createBindGroup({layout:p.getBindGroupLayout(i),entries:es});
 const ray=make(rays),origin=make(origins),hits=make(hit),material=make(mat),count=make(Uint32Array.of(1,1,1,n,1,1,1,n),U|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT);
 const direct=make(Float32Array.of(99,99,99,1,.11,.22,.33,1,.11,.22,.33,1,99,99,99,1)); // independent actual local result supplied once
 const pipe=(code,label)=>device.createComputePipelineAsync({label,layout:'auto',compute:{module:device.createShaderModule({code}),entryPoint:'main'}});
 const [front,seed,apply]=await Promise.all([pipe(giForwardCurrentFieldOwnerWgsl(false,false,false,true),'Atlas actual broad field front'),pipe(giForwardSecondarySeedWgsl(false,true,false,false,false,false,'all',true,true,true),'Atlas actual remaining source seed'),pipe(giF90ApplyWgsl(),'Actual recurrence source publication')]);
 const cmd=device.createCommandEncoder(),readbacks=[];
 function run(world){
   const wave=make(Uint32Array.of(0,n,lease,2|4|32|(world?16384:0)),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
   const paths=make(path),out=make(n*16),residual=make(n*16+GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES),lane=make(n*8),rest=make(Uint32Array.of(0,1,1,0,0,1,1,0),U|GPUBufferUsage.INDIRECT),next=make(Uint32Array.of(0,1,1,0,0,1,1,0),U|GPUBufferUsage.INDIRECT),nextRay=make(n*48),nextMap=make(n*4);
   let pass=cmd.beginComputePass();pass.setPipeline(front);pass.setBindGroup(0,group(front,0,[b(0,count,16),b(1,ray),b(2,hits),b(3,residual),b(4,wave),b(5,out),b(6,paths),b(7,material),b(8,origin),b(9,lane),b(10,rest)]));pass.setBindGroup(1,group(front,1,[b(0,field)]));pass.dispatchWorkgroups(1);pass.end();
   pass=cmd.beginComputePass();pass.setPipeline(seed);pass.setBindGroup(0,group(seed,0,[b(0,count,16),b(1,wave),b(2,ray),b(3,hits),b(4,material),b(5,direct),b(6,paths),b(7,nextRay),b(8,nextMap),b(9,next),b(10,out),b(15,residual)]));pass.dispatchWorkgroups(1);pass.end();
   const read=make(n*16+32+n*16,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(out,0,read,0,n*16);cmd.copyBufferToBuffer(next,0,read,n*16,32);cmd.copyBufferToBuffer(paths,16,read,n*16+32,n*16);readbacks.push(read);
   if(world){
     const initial=new Uint32Array(n*8),maps=new Uint32Array(n*4);for(let i=0;i<n;i++){initial[i*8+7]=GI_F90_PENDING_TAG;maps.set([i,(77|0x80000000)>>>0,0x3f800000,GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG],i*4);}
     const raw=make(initial),map=make(maps),receipt=make(144),cfg=make(Uint32Array.of(n,n,0,16),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
     pass=cmd.beginComputePass();pass.setPipeline(apply);pass.setBindGroup(0,group(apply,0,[b(0,raw),b(1,map),b(2,out),b(4,count,16),b(5,receipt),b(6,cfg),b(7,paths)]));pass.dispatchWorkgroups(1);pass.end();
     const r=make(n*32,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(raw,0,r,0,r.size);readbacks.push(r);
   }
 }
 try{
   run(true);run(false);device.queue.submit([cmd.finish()]);for(const r of readbacks)await r.mapAsync(GPUMapMode.READ);
   const worldBytes=readbacks[0].getMappedRange(),outsideBytes=readbacks[2].getMappedRange(),world=new Float32Array(worldBytes),worldU=new Uint32Array(worldBytes),depth=new Uint32Array(readbacks[1].getMappedRange()),outside=new Float32Array(outsideBytes),outsideU=new Uint32Array(outsideBytes);
   for(let k=0;k<3;k++){assert.ok(Math.abs(world[k]-([.5,1,2][k]+[.25,.5,.75][k])*rho[k]/Math.PI)<.0002);assert.ok(Math.abs(world[4+k]-([.5,1,2][k]*rho[k]/Math.PI+[.11,.22,.33][k]))<.0002);assert.ok(Math.abs(world[8+k]-[.11,.22,.33][k])<1e-6);}
   for(let k=0;k<3;k++)assert.ok(Math.abs(world[12+k]-[.25,.5,.75][k]*rho[k]/Math.PI)<.0002);
   assert.deepEqual([world[3],world[7],world[11],world[15]],[3,3,3,3]);assert.equal(worldU[n*4+3],0);assert.deepEqual([depth[3],depth[11],depth[19],depth[27]],[4,4,1,1]);
   assert.equal(outside[3],3);assert.equal(outside[7],3);assert.equal(outside[11],0);assert.equal(outside[15],0);assert.equal(outsideU[n*4+3],2);
   return {directPaidBeforeNEE:true,onlyActualRemainingNEE:true,noOrdinaryContinuation:worldU[n*4+3]===0,actualRecurrenceDepths:[depth[3],depth[11],depth[19],depth[27]],externalColdStillTraces:outsideU[n*4+3]===2,dOnlyBeforeNEE:true};
 }finally{for(const r of readbacks)if(r.mapState==='mapped')r.unmap();for(const b of all)b.destroy();}
}

export async function runCurrentPlaneOwner(device){
 const lease=71,frame=7,epoch=13,flags=F.Active|F.VirtualGeometry,source=[1,2,3,4],N=16;
 const fieldBase=FC*GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords,h=fieldBase+FC*FW+FM*2,base=h-2*FM,links=base+FM;
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
 const arena=device.createBuffer({size:(h+16)*4,usage:U});const result=device.createBuffer({size:N*20*4,usage:U});const read=device.createBuffer({size:result.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
 const write=(at,x)=>device.queue.writeBuffer(arena,at*4,x);const header=new Uint32Array(16),hf=new Float32Array(header.buffer);header.set([MAGIC,FC,lease,frame]);hf[9]=1;header[14]=epoch;header[15]=1;write(h,header);
 const fieldRows=[],keys=device.createBuffer({size:(FC+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS)*4,usage:U}),keyWords=new Uint32Array(FC+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS);
 const beforeCurrentLighting=(slot,row)=>{
   fieldRows.push([slot,row]);const cold=new Uint32Array(FW);cold[1]=8; cold[10]=flags;write(fieldBase+slot*FW,cold);
   keyWords[slot]=3;keyWords[FC+(slot>>5)]|=1<<(slot&31);
 };
 for(const [offset,p,outgoing,directOnly] of [[7,[.0625,.0625,0],true,false],[19,[2.0625,.0625,0],false,false],[31,[4.0625,.0625,0],true,true]]){
  const slot=GI_COARSE_SURFACE_ATLAS.slots+offset;
  write(slot*4,Float32Array.of(...p,0));write(FC*9+slot*7,Uint32Array.of(lease,...source,103,5));
  const row=new Uint32Array(FW),rf=new Float32Array(row.buffer);row[0]=frame+1;row[1]=1|2|8|64|128|512|1024|16384|(outgoing?(4|16|8192):0);row[10]=flags;row[11]=4;row[25]=epoch;row[26]=frame;row[27]=(31<<3)|4|(!directOnly&&outgoing?3<<8:0);row[28]=frame+1;if(directOnly){row[0]=0;row[1]=8|16|64|128|1024|8192;row[11]=0;}
  rf.set([.25,.5,.75],2);rf.set([.125,.25,.375],5);rf[8]=1;rf[9]=.25;rf.set(outgoing?[1,2,3]:[-99,-99,-99],17);rf.set([.375,.75,1.125],20);rf.set([.5,1,1.5],29);beforeCurrentLighting(slot,row);
 }
 // Existing row count, source and actual physical material facts. The EON
 // payload cannot alias an outgoing Lo: use the mutually exclusive row words.
 for(const [offset,p,directOnly,sharp] of [[47,[6.0625,.0625,0],false,false],[59,[8.0625,.0625,0],true,false],[61,[10.0625,.0625,0],false,true]]){
  const slot=GI_COARSE_SURFACE_ATLAS.slots+offset;
  write(slot*4,Float32Array.of(...p,0));write(FC*9+slot*7,Uint32Array.of(lease,...source,103,5));
  const row=new Uint32Array(FW),rf=new Float32Array(row.buffer);
  row[0]=directOnly?0:frame+1;row[1]=8|64|128|1024|32768|(directOnly?0:1|2|512|16384);
  row[10]=flags;row[11]=directOnly?0:4;row[25]=epoch;row[26]=frame;row[27]=(31<<3)|4|(!directOnly?3<<8:0);row[28]=frame+1;
  rf.set([.25,.5,.75],2);rf.set(directOnly?[0,0,0]:[.125,.25,.375],5);rf[8]=1;rf[9]=.25;
  rf.set([.4,.5,.6],17);row[29]=(51|51<<8|51<<16|(sharp?81:206)<<24)>>>0;row[30]=90|204<<8;row[31]=0;
  beforeCurrentLighting(slot,row);
 }
 // Actual structural directory is built once before the frame's paid
 // lighting. Then the fixture publishes actual row facts (not cached link
 // status). All later real field/Native/ordinary consumers see the update.
 device.queue.writeBuffer(keys,0,keyWords);
 const index=await device.createComputePipelineAsync({label:"actual cold-source structural directory",layout:"auto",compute:{module:device.createShaderModule({code:GI_CLF_SPATIAL_INDEX_WGSL}),entryPoint:"cs_gi_clf_spatial_index"}});
 const ic=device.createCommandEncoder(),ip=ic.beginComputePass();ip.setPipeline(index);ip.setBindGroup(0,device.createBindGroup({layout:index.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:arena}},{binding:1,resource:{buffer:keys}}]}));ip.dispatchWorkgroups(Math.ceil(GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS/64));ip.end();device.queue.submit([ic.finish()]);
 for(const [slot,row] of fieldRows)write(fieldBase+slot*FW,row);
 await device.queue.onSubmittedWorkDone();keys.destroy();

 const code=giCurrentLightingFieldWgsl('rows')+`
 @group(0) @binding(0) var<storage,read> rows:array<u32>;
 @group(0) @binding(1) var<storage,read_write> values:array<vec4f>;
 @compute @workgroup_size(8) fn main(@builtin(global_invocation_id) gid:vec3u){
  let i=gid.x;let px=select(select(.0625,2.0625,i==1u||i==2u||i==10u),4.0625,i==9u||i==11u||i==12u||i==13u);let p=vec3f(px,.0625,0.0);let n=vec3f(0,0,1);
  let id=vec4u(1u,1u,select(2u,8u,i==6u||i==12u),${flags}u);let geo=vec4u(3u,4u,select(0xffffffffu,0u,i==5u),0xffffffffu);
  let f=gi_current_source_plane_field(p,n,n,id,geo,select(${lease}u,${lease+1}u,i==4u||i==11u),select(.4,.05,i==3u),true,i==2u||i==7u);
  values[i*5u]=vec4f(f.outgoingRadiance,f32(f.outgoingValid));values[i*5u+1u]=vec4f(f.indirectIrradiance,f32(f.valid));values[i*5u+2u]=vec4f(f.localIrradiance,f32(f.indirectMediumQualified));
  values[i*5u+3u]=gi_current_source_solver_seed(p,n,select(n,-n,i==14u),id,vec4u(3u,4u,103u,5u),select(${lease}u,${lease+1}u,i==11u),.4);
  values[i*5u+4u]=gi_current_source_known_outgoing(p,n,select(n,-n,i==14u),id,vec4u(3u,4u,103u,5u),select(${lease}u,${lease+1}u,i==11u),0.0,true);
 }`;
 const p=await device.createComputePipelineAsync({label:'Current single source plane owner',layout:'auto',compute:{module:device.createShaderModule({code}),entryPoint:'main'}});const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();pass.setPipeline(p);pass.setBindGroup(0,device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:arena}},{binding:1,resource:{buffer:result}}]}));pass.dispatchWorkgroups(2);pass.end();cmd.copyBufferToBuffer(result,0,read,0,read.size);device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);const r=new Float32Array(read.getMappedRange());
 const row=i=>Array.from(r.subarray(i*20,i*20+20));
 assert.deepEqual(row(0).slice(0,4),[1,2,3,1]);assert.equal(row(0)[7],0); // cheap full Lo
 assert.deepEqual(row(1).slice(4,8),[.125,.25,.375,1]);assert.deepEqual(row(1).slice(8,12),[.25,.5,.75,1]);assert.equal(row(1)[3],0); // incident-only actual
 for(const i of [2,4,5,6]){assert.equal(row(i)[3],0);assert.equal(row(i)[7],0);} // no invented Lo/stale/placeholder/wrong material
 assert.equal(row(3)[7],1); // footprint too narrow: full incident, never cheap/terminal Lo
 assert.deepEqual(row(7).slice(0,4),[1,2,3,1]);assert.equal(row(7)[7],0);
 assert.deepEqual(row(8).slice(12,16),[1,2,3,4]); // true source depth 3+1
 assert.deepEqual(row(9).slice(12,16),[.5,1,1.5,1]);assert.equal(row(9)[3],0);assert.equal(row(9)[7],0); // direct-only seed internal; never public Lo
 assert.deepEqual(row(10).slice(12,16),[0,0,0,-1]); // actual incident-only material is incompatible, not forever pending
 for(const i of [11,12,14])assert.deepEqual(row(i).slice(12,16),[0,0,0,0]);
 assert.deepEqual(row(13).slice(12,16),[.5,1,1.5,1]);
 assert.deepEqual(row(8).slice(16,20),[1,2,3,1]);
 for(const i of [9,11,12,14])assert.deepEqual(row(i).slice(16,20),[0,0,0,0]);
 assert.deepEqual(row(10).slice(16,20),[0,0,0,-1]);
 const ordinaryFieldFrontEnd=await runCurrentFieldOwner(device,arena,lease,flags);
 const eonSourceOwner=await runCurrentEonSourceOwner(device,arena,lease,flags);
 const receipts={ordinaryFieldFrontEnd,eonSourceOwner,actualCurrentRowsVisibleAfterColdDirectory:true,cheapLo:row(0).slice(0,12),incidentOnly:row(1).slice(0,12),narrow:row(3).slice(0,12),internalFull:row(8).slice(12,16),internalDirectOnly:row(9).slice(12,16),internalSourceDepth:true,externalCompactKnownOutgoing:row(8).slice(16,20),externalRejectsInternalOnly:true,internalRejectsIncidentOnlyStaleWrongSide:true,staleRejected:true,unknownPrimitiveSentinelRequired:true,wrongMaterialRejected:true,onlyOutgoingRejectsIncident:true};read.unmap();arena.destroy();result.destroy();read.destroy();return receipts;
}

/** Actual same-source field and exact Native closure: the separated ordinary
 * owner must publish the original physical response, and route only the genuine
 * remaining terminal events. No convergence, quality switch or captured RGB. */
async function runCurrentFieldOwner(device,field,lease,flags){
 const n=65,U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC,all=[];
 const make=(size,usage=U,data)=>{const b=device.createBuffer({size,usage});all.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const args=(count=0)=>make(32,U|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT,Uint32Array.of(Math.ceil(count/32),1,1,count,Math.ceil(count/64),1,1,count));
 const hl=giCompactFactArenaLayout(n,device.limits.minStorageBufferOffsetAlignment),ml=giCompactMaterialArenaLayout(n,0);
 const hit=new Uint32Array(hl.bytes/4),hf=new Float32Array(hit.buffer),mat=new Uint32Array(ml.bytes/4),mf=new Float32Array(mat.buffer);
 hit.set(giCompactFactArenaFooter(hl),hl.footerOffset/4);mat.set(giCompactMaterialArenaFooter(ml),ml.footerOffset/4);mat.fill(0xffffffff,ml.mapOffset/4,ml.footerOffset/4);
 const rays=new Float32Array(n*12),origins=new Float32Array(n*4),paths=new Float32Array(giForwardPathArenaBytes(n,false,true)/4),pu=new Uint32Array(paths.buffer);
 pu.set([n,4,0,1+n*8]);
 for(let i=0;i<n;i++){
   const type=i%10,h=i*20,m=i*24,p=4+i*16,sky=4+n*16+i*4,x=type===2?8.0625:2.0625;
   rays.set([x,.0625,1,0,0,0,-1,16],i*12);origins.set([x,.0625,1,1],i*4);
   hit.set([type===3?0:1,1,type===2?8:2,flags,3,4,103,5],h);hf.set([1,.2,.3,1],h+8);hf.set([0,0,1,1],hl.geometricOffset/4+i*4);
   mf.set([.4,.5,.6,0,0,0,0,0,0,0,1,.65,0,0,1,0,0,0,0,1,1,1,1,1],m);
   if(type===1||type===9){mf.set([.04,.04,.04,1],m+4);mf[m+11]=.05;if(type===9)mf.fill(0,m,m+4);}
   if(type===4){mf[m+23]=2;mat[m+15]=4;mf.set([.25,.5,.75],m+16);}
   if(type===8){mf.fill(0,m,m+8);}
   pu.set([1,i,1,123+i],p);paths.set([.1,.2,.3,1,.8,.7,.6,1,0,0,0,1],p+4);
   paths.set([1,0,type===6?0:type===7?3:1,0],sky);
 }
 const rayB=make(rays.byteLength,U,rays),originB=make(origins.byteLength,U,origins),hitB=make(hit.byteLength,U,hit),matB=make(mat.byteLength,U,mat);
 const wave=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(0,n,lease,2|32));
 const count=args(n),rest=args(),laneB=make(n*8),mapB=make(n*4,U,Uint32Array.from({length:n},(_,i)=>i));
 const co=args(),cc=args(),to=args(),tc=args(),scatter=make(n*8),terminal=make(n*8),next=make(48),local=make(16);
 const residualBytes=n*16+GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES;
 const branch=()=>({path:make(paths.byteLength,U,paths),out:make(n*16),residual:make(residualBytes)});
 const old=branch(),split=branch(),oldCont=branch(),splitCont=branch();
 const env=device.createTexture({size:[1,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});
 device.queue.writeTexture({texture:env},Uint16Array.of(0x3c00,0x4000,0x3800,0x3c00),{bytesPerRow:8,rowsPerImage:1},[1,1,1]);
 const pipe=(code,label)=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({code,label}),entryPoint:"main"}});
 const [reset,ref,front,residual,contRef,contFront,partitionReset,partition,ordinary,complex]=await Promise.all([
   pipe(GI_FORWARD_PRIMARY_RESIDUAL_RESET_WGSL,"Field primary residual reset"),
   pipe(giForwardShadeWgsl(false,false,"generic-primary",false,true,false,"all",true,true,false,true),"Field old primary reference"),
   pipe(giForwardCurrentFieldOwnerWgsl(false,false,true,true),"Current field actual primary"),
   pipe(giForwardShadeWgsl(false,false,"generic-primary",false,true,false,"all",true,true,false,true,false,true,true),"Field primary exact residual"),
   pipe(giForwardShadeWgsl(false,false,"generic-secondary",false,true,false,"all",true,true,false,true),"Field old continued reference"),
   pipe(giForwardCurrentFieldOwnerWgsl(false,false,true,false),"Current field actual continuing"),
   pipe(giSecondaryEventResetWgsl(true,false),"Current field residual partition reset"),
   pipe(giSecondaryEventPartitionWgsl(true,false,true,false,true,true,true,false),"Current field residual actual partition"),
   pipe(giForwardShadeWgsl(false,false,"generic-secondary",false,true,false,"ordinary",true,true,true,true,false,true),"Current field ordinary actual residual terminal"),
   pipe(giForwardShadeWgsl(false,false,"generic-secondary",false,true,false,"complex",true,true,true,true,false,true),"Current field complex actual residual terminal"),
   pipe(giForwardCurrentFieldOwnerWgsl(true,true,true,true,true),"Field actual physical mixed source specialization")
 ]);
 const e=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}}),group=(p,i,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(i),entries});
 const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();
 const common=(b,a)=>[e(0,a,16),e(1,rayB),e(2,hitB),e(4,wave),e(5,b.out),e(6,b.path)];
 const fieldGroup=p=>pass.setBindGroup(1,group(p,1,[e(0,field)]));
 const environment=p=>pass.setBindGroup(2,group(p,2,[{binding:2,resource:env.createView()}]));
 const go=(p,entries,a,offset,haveField=false,haveEnv=false)=>{pass.setPipeline(p);pass.setBindGroup(0,group(p,0,entries));if(haveField)fieldGroup(p);if(haveEnv)environment(p);pass.dispatchWorkgroupsIndirect(a,offset);};
 pass.setPipeline(reset);pass.setBindGroup(0,group(reset,0,[e(0,rest)]));pass.dispatchWorkgroups(1);
 go(ref,[...common(old,count),e(3,old.residual),e(7,matB),e(8,originB)],count,0,true,true);
 go(front,[...common(split,count),e(3,split.residual),e(7,matB),e(8,originB),e(9,laneB),e(10,rest)],count,16,true);
 go(residual,[...common(split,rest),e(7,matB),e(8,originB),e(9,laneB)],rest,0,false,true);
 // Same existing current surface product on a continuing lane, with the
 // previous RGB throughput and local term already determined independently.
 go(contRef,[...common(oldCont,count),e(3,oldCont.residual),e(7,mapB),e(9,matB)],count,0,true,true);
 go(contFront,[...common(splitCont,count),e(3,splitCont.residual),e(7,matB),e(8,mapB)],count,16,true);
 pass.setPipeline(partitionReset);pass.setBindGroup(0,group(partitionReset,0,[e(0,next),e(1,co),e(2,cc),e(3,local),e(4,to),e(5,tc)]));pass.dispatchWorkgroups(1);
 go(partition,[e(0,count,16),e(1,wave),e(2,splitCont.path),e(3,matB),e(4,scatter),e(5,co),e(6,cc),e(7,mapB),e(9,hitB),e(10,terminal),e(11,to),e(12,tc)],count,16);
 go(ordinary,[...common(splitCont,to),e(7,terminal),e(9,matB),e(10,scatter),e(11,co)],to,0,false,true);
 go(complex,[...common(splitCont,tc),e(7,terminal),e(9,matB),e(10,scatter),e(11,cc)],tc,0,false,true);
 pass.end();
 const readbacks=[];for(const b of [old.path,split.path,old.out,split.out,old.residual,split.residual,rest,laneB,oldCont.path,splitCont.path,oldCont.out,splitCont.out,oldCont.residual,splitCont.residual,co,cc,to,tc]){const r=make(b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(b,0,r,0,b.size);readbacks.push(r);}
 device.queue.submit([cmd.finish()]);await device.queue.onSubmittedWorkDone();for(const r of readbacks)await r.mapAsync(GPUMapMode.READ);
 const [ap,bp,ao,bo,ad,bd,ar,al,ac,bc,aco,bco,acd,bcd,cor,ccr,tor,tcr]=readbacks.map(b=>new Uint32Array(b.getMappedRange()));
 assert.deepEqual(bp,ap,"primary common physical state");assert.deepEqual(bo,ao,"primary actual HDR bitwise");assert.deepEqual(bd,ad,"primary current independent physical residual");
 assert.deepEqual(bc,ac,"continuing actual full path physical state");assert.deepEqual(bco,aco,"continuing actual full HDR");assert.deepEqual(bcd,acd,"continuing actual full residual");
 for(let i=0;i<ar[3];i++)assert.equal(al[i*2],al[i*2+1]);
 const sent=new Set(Array.from({length:ar[3]},(_,i)=>al[i*2]));
 let complete=0,partial=0,ordinaryWithoutTerminal=0,continuedComplete=0;
 for(let i=0;i<n;i++){
  const type=i%10,p=4+i*16,at=i*4,d=n+GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES/4+i*3;
  if(bo[at+3]===0x40400000){complete++;assert.ok(!sent.has(i));}
  if((bd[d]&0x80000000)!==0)partial++;
  if(type===1||type===2||type===9){assert.ok(!sent.has(i));ordinaryWithoutTerminal++;}
  if(type===3||type===4||type===8){assert.ok(sent.has(i));}
  if(bco[at+3]===0x40400000){
   continuedComplete++;assert.deepEqual(bco.slice(at,at+4),aco.slice(at,at+4));assert.equal(bc[p],ac[p]);
  }
  if(type===1||type===2||type===9){assert.deepEqual(bcd.slice(d,d+3),acd.slice(d,d+3));assert.equal(bco[at+3],0);}
 }
 assert.ok(complete>0&&partial>0&&ordinaryWithoutTerminal>0&&continuedComplete>0,JSON.stringify({complete,partial,ordinaryWithoutTerminal,continuedComplete,terminalResidual:ar[3],status:Array.from({length:10},(_,i)=>bo[i*4+3]),continuation:Array.from({length:10},(_,i)=>bco[i*4+3])}));
 const receipt={actual:n,fieldComplete:complete,partial,primaryTerminalResidual:ar[3],ordinaryScatterWithoutTerminal:ordinaryWithoutTerminal,continuedFieldComplete:continuedComplete,primaryHdrAndPhysicalStateBitwise:true,actualSameSourceDiffuseResidual:true,continuedTerminalResidual:tor[3]+tcr[3],continuedRemainingScatter:cor[3]+ccr[3],continuedFullHdrAndPathBitwise:true,physicalDielectricGasDemandSpecializationCompiled:true};
 for(const b of readbacks)b.unmap();for(const b of all)b.destroy();env.destroy();return receipt;
}

/** Actual canonical EON source response versus the existing exact-Native
 * ordinary field shader, with full original direction and real raw facts.
 * Distinguish internal current direct seed from external mature field. */
async function runCurrentEonSourceOwner(device,field,lease,flags){
 const n=8,all=[],U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
 const make=(size,usage=U,data)=>{const b=device.createBuffer({size,usage});all.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const hl=giCompactFactArenaLayout(n,device.limits.minStorageBufferOffsetAlignment),ml=giCompactMaterialArenaLayout(n,0);
 const facts=new Uint32Array(hl.bytes/4),ff=new Float32Array(facts.buffer),material=new Uint32Array(ml.bytes/4),mf=new Float32Array(material.buffer);
 facts.set(giCompactFactArenaFooter(hl),hl.footerOffset/4);material.set(giCompactMaterialArenaFooter(ml),ml.footerOffset/4);material.fill(0xffffffff,ml.mapOffset/4,ml.footerOffset/4);
 const rays=new Float32Array(n*12),origins=new Float32Array(n*4),raw=new Uint32Array(n*8),paths=new Uint32Array(giForwardPathArenaBytes(n,false,false)/4);
 paths.set([n,0,0,1+n*4]);
 for(let i=0;i<n;i++){
   const px=[6.0625,8.0625,10.0625,6.0625,6.0625,6.0625,12.0625,6.0625][i];
   const d=i===7?[.35,0,-Math.sqrt(1-.35*.35)]:[0,0,-1];
   const origin=[px-d[0],.0625,-d[2]];
   rays.set([...origin,0,...d,16],i*12);origins.set([...origin,1],i*4);
   const h=i*20,m=i*24,t=i*8,mt=i===3?8:2;
   facts.set([1,1,mt,i===5?flags|F.MotionInvalid:flags,3,4,103,5],h);ff.set([1,.25,.25,1],h+8);facts[h+17]=0x80000000;
   ff.set([0,0,1,1],hl.geometricOffset/4+i*4);
   mf.set([.4,.5,.6,90/255,.04,.04,.04,1,0,0,1,(i===2?81/255:206/255)**2,0,0,1,0,0,0,0,204/255,1,1,1,1],m);
   raw.set([1|(mt<<2),0,0x3f800000,i===4?999:103,1,i===6?1:0,0,GI_CURRENT_EON_ENDPOINT_TAG],t);
 }
 // JS Float32 material decode must match the actual WGSL UNORM then square.
 for(let i=0;i<n;i++){const m=i*24;const f=Math.fround(51/255);mf.set([Math.fround(f*f),Math.fround(f*f),Math.fround(f*f)],m+4);const r=Math.fround((i===2?81:206)/255);mf[m+11]=Math.fround(r*r);}
 const count=make(32,U|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT,Uint32Array.of(1,1,1,n,1,1,1,n));
 const rayCount=make(16,U,Uint32Array.of(n,0,0,0));
 const ray=make(rays.byteLength,U,rays),origin=make(origins.byteLength,U,origins),fact=make(facts.byteLength,U,facts),worldFact=make(facts.byteLength,U,facts),mat=make(material.byteLength,U,material);
 const screen=make(raw.byteLength,U,raw),world=make(raw.byteLength,U,raw),out=make(n*16),path=make(paths.byteLength,U,paths),residual=make(n*16+GI_DIFFUSE_RESIDUAL_TAIL_EXTRA_BYTES);
 const wave=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(1,n,lease,2|32));
 const env=device.createTexture({size:[1,1],format:"rgba16float",usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST});
 const pipe=(code,label)=>device.createComputePipelineAsync({label,layout:"auto",compute:{module:device.createShaderModule({code,label}),entryPoint:"main"}});
 // Actual generated Native birth ABI, not hand-authored row coefficients.
 const g=new AppearanceGraphBuilder();for(const [key,value] of Object.entries({baseColor:[.4,.5,.6],metallic:0,roughness:(206/255)**2,normalTS:[0,0,1],occlusion:204/255,ior:1.5,specularWeight:1,specularColor:[1,1,1],coatWeight:0,diffuseRoughness:90/255,emissive:[0,0,0]}))g.output(key,g.parameter(key,value));
 const birthProgram=lowerNativeMaterial(compileAppearanceGraph(g.build()));
 const birthConstants=make(birthProgram.constants.length*4,U,nativeMaterialParameters(birthProgram));const birthResult=make(48);
 const birthCode=`@group(0) @binding(0) var<storage,read> consts:array<f32>;
 @group(0) @binding(1) var<storage,read_write> result:array<vec4f>;
 fn native_material_constant(base:u32,slot:u32)->f32{return consts[base+slot];}
 ${giHitMaterialWgsl(birthProgram,false)}
 @compute @workgroup_size(1) fn main(){var inputs:NativeMaterialInputs;let m=gi_hit_material(0u,inputs);
 result[0]=vec4f(m.diffuse,1);result[1]=vec4f(m.emission,m.packedCoat);result[2]=vec4f(m.tangentNormal,m.packedSpec);}`;
 const [ps,pw,ref,birth]=await Promise.all([
  pipe(giSourceEonEndpointResolveWgsl(true,true,false),"Actual field EON screen medium endpoint"),
  pipe(giSourceEonEndpointResolveWgsl(false,false,false),"Actual field EON world internal endpoint"),
  pipe(giForwardShadeWgsl(false,false,"generic-primary",false,false,false,"all",true,true,false,true),"Same actual EON Native source response"),
  pipe(birthCode,"Actual Native birth EON source closure payload"),
  pipe(giSourceEonEndpointResolveWgsl(true,true,true),"Actual EON physical screen source"),
  pipe(giSourceEonEndpointResolveWgsl(false,false,true),"Actual EON physical world source")
 ]);
 const group=(p,j,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(j),entries}),e=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}});
 const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass();
 pass.setPipeline(birth);pass.setBindGroup(0,group(birth,0,[e(0,birthConstants),e(1,birthResult)]));pass.dispatchWorkgroups(1);
 for(const [p,dst,f] of [[ps,screen,fact],[pw,world,worldFact]]){pass.setPipeline(p);pass.setBindGroup(0,group(p,0,[e(0,ray),e(1,rayCount),e(2,dst),e(3,f),e(4,field)]));pass.dispatchWorkgroups(1);}
 pass.setPipeline(ref);pass.setBindGroup(0,group(ref,0,[e(0,count,16),e(1,ray),e(2,fact),e(3,residual),e(4,wave),e(5,out),e(6,path),e(7,mat),e(8,origin)]));pass.setBindGroup(1,group(ref,1,[e(0,field)]));pass.setBindGroup(2,group(ref,2,[{binding:2,resource:env.createView()}]));pass.dispatchWorkgroups(1);
 pass.end();
 const reads=[screen,world,out,birthResult].map(b=>{const r=make(b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(b,0,r,0,b.size);return r;});
 device.queue.submit([cmd.finish()]);await device.queue.onSubmittedWorkDone();for(const r of reads)await r.mapAsync(GPUMapMode.READ);
 const [a,b,r,birthWords]=reads.map(x=>new Uint32Array(x.getMappedRange()));
 const birthF=new Float32Array(birthWords.buffer,birthWords.byteOffset,12);
 assert.deepEqual(Array.from(birthF.slice(0,3)),Array.from(Float32Array.of(.4,.5,.6)));
 assert.equal(birthWords[7],0x04cc5a00,"actual Native EON/AO payload");assert.equal(birthWords[11],0xce333333,"actual Native F0/roughness payload");assert.deepEqual(Array.from(birthF.slice(8,11)),[0,0,1]);
 const tag=(v,i)=>v[i*8+7],rgb=(v,i)=>Array.from(new Float32Array(v.buffer,v.byteOffset+i*32+16,3));
 for(const i of [0,7]){assert.equal(tag(a,i),GI_CURRENT_FIELD_ENDPOINT_TAG,"mature directional source "+i);assert.equal(tag(b,i),GI_CURRENT_FIELD_ENDPOINT_TAG);assert.equal(r[i*4+3],0x40400000);
   const expected=new Float32Array(r.buffer,r.byteOffset+i*16,3);assert.ok(expected.every((v,k)=>Math.abs(v-rgb(a,i)[k])<2e-6),"actual Native EON response "+i);}
 assert.equal(tag(a,1),EON_RESIDUAL,"direct-only source not externally complete and still owes exact current radiance");assert.equal(tag(b,1),GI_CURRENT_FIELD_ENDPOINT_TAG);assert.equal(b[1*8+3],1);
 assert.equal(tag(a,2),EON_RESIDUAL,"narrow lobe exact");assert.equal(tag(b,2),EON_RESIDUAL);
 assert.equal(tag(a,3),EON_RESIDUAL,"real other material unknown retains exact same-frame contribution");assert.equal(a[4*8],0,"wrong primitive never field");assert.equal(tag(a,5),EON_RESIDUAL,"motion-invalid exact");
 assert.equal(tag(a,6),EON_RESIDUAL);assert.equal(tag(b,6),EON_RESIDUAL,"retained original edge exact when missing");
 assert.ok(rgb(a,0).some((v,k)=>Math.abs(v-rgb(a,7)[k])>1e-5),"genuinely directional EON response");
 const receipt={actual:n,mature:[rgb(a,0),rgb(a,7)],internalDirect:rgb(b,1),actualNativeEonSameResponse:true,actualNativeBirthPayload:true,externalDirectOnlyRejected:true,sharpAndChangedSourceRejected:true,missingAndRetainedOriginalEdge:true,noColdSourceContributionDeferred:true,physicalVariantsCompiled:true};
 for(const q of reads)q.unmap();for(const q of all)q.destroy();env.destroy();return receipt;
}

/** Actual same retained source request and production direct-birth shader.
 * No second geometry query, fake source sample, extra product or ready Lo. */
async function runCurrentWorldDemand(device){
 const lease=71,frame=7,sourceFlags=F.Active|F.VirtualGeometry,all=[];
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
 const make=(size,usage=U)=>{const b=device.createBuffer({size,usage});all.push(b);return b;};
 const cardBase=FC*GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords,h=cardBase+CARD_DIR+FC*FW+FM*2;
 const keys=make((FC+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS)*4),life=make(FC*4),geometry=make((h+16)*4),material=make(FC*GI_SURFACE_CACHE_MATERIAL_WORDS*4),ind=make(FC*GI_SURFACE_CACHE_INDIRECT_WORDS*4),local=make(FC*GI_SURFACE_CACHE_LOCAL_WORDS*4),sun=make(FC*4),world=make(GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),queue=make(16),proof=make(64);
 const header=new Uint32Array(16);header.set([MAGIC,FC,lease,frame]);header[15]=17;device.queue.writeBuffer(geometry,h*4,header);installCardDirectory((at,w)=>device.queue.writeBuffer(geometry,at*4,w),cardBase,[[1,0,256],[2,256,256],[3,512,256]]);const worldWords=new Uint32Array(GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES/4);worldWords[7]=lease;device.queue.writeBuffer(world,0,worldWords);
 const code=GI_SURFACE_CACHE_LOOKUP_WGSL+`
 @group(0) @binding(0) var<storage,read_write> birth:array<u32>;
 @group(0) @binding(1) var<storage,read_write> proof:array<u32>;
 @compute @workgroup_size(1) fn main(){
  let p=vec3f(.0625,.0625,0);let n=vec3f(0,0,1);let id=vec4u(1u,1u,2u,${sourceFlags}u);let geom=vec4u(3u,4u,103u,5u);
  let bary=vec4f(.5,.25,.25,1);let addr=vec4u(123u,902u,103u,9u);
  proof[0]=u32(gi_surface_cache_request_current_source(p,n,id,geom,bary,addr));
  proof[1]=u32(gi_surface_cache_request_current_source(p,n,id,geom,bary,addr));
  proof[2]=u32(gi_surface_cache_request_current_source(p,n,vec4u(id.xyz,id.w|${F.AlphaTested}u),geom,bary,addr));
  proof[3]=u32(gi_surface_cache_request_current_source(p,n,id,geom,vec4f(1,1,1,1),addr));
  var count=0u;
  for(var block=0u;block<GI_SURFACE_CACHE_CAPACITY/32u;block++){
    let bits=atomicLoad(&gi_surface_cache_keys[GI_SURFACE_CACHE_CAPACITY+block]);if bits==0u{continue;}
    count+=countOneBits(bits);let slot=block*32u+firstTrailingBit(bits);birth[0]=slot;
    proof[4]=atomicLoad(&gi_surface_cache_keys[slot]);proof[5]=atomicLoad(&gi_surface_cache_life[slot]);
    let b=gi_clf_base(slot);proof[6]=gi_surface_cache_geometry[b+1u];proof[7]=gi_surface_cache_geometry[gi_surface_cache_source_base(slot)];
    proof[8]=gi_surface_cache_geometry[b+16u];proof[9]=gi_surface_cache_geometry[b+17u];proof[10]=gi_surface_cache_geometry[b+19u];
  }
  proof[11]=count;
 }`;
 const p=await device.createComputePipelineAsync({label:'Actual current geometry source nomination',layout:'auto',compute:{module:device.createShaderModule({code}),entryPoint:'main'}});
 const B=(binding,buffer)=>({binding,resource:{buffer}}),bg=(p,i,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(i),entries});
 const g0=bg(p,0,[B(0,queue),B(1,proof)]),g1=bg(p,1,[B(0,keys),B(1,life),B(2,geometry),B(3,material),B(4,ind),B(5,local),B(6,world),B(7,sun)]);
 const birthRays=make(48),birthHits=make(192),fallbackRays=make(48),fallbackMap=make(4),fallbackArgs=make(32),height=make(16);
 const bp=await device.createComputePipelineAsync({label:'Actual production retained-source birth',layout:'auto',compute:{module:device.createShaderModule({code:GI_SURFACE_CACHE_DIRECT_BIRTH_WGSL}),entryPoint:'gi_direct_birth_prepare'}});
 const b1=bg(bp,1,[B(1,life),B(2,geometry),B(6,world)]),b3=bg(bp,3,[B(0,queue),B(1,birthRays),B(2,birthHits),B(3,fallbackRays),B(4,fallbackMap),B(5,fallbackArgs),B(6,height)]);
 const cmd=device.createCommandEncoder();let pass=cmd.beginComputePass();pass.setPipeline(p);pass.setBindGroup(0,g0);pass.setBindGroup(1,g1);pass.dispatchWorkgroups(1);pass.end();
 // The same live row is consumed by production birth. No anonymous self ray.
 pass=cmd.beginComputePass();pass.setPipeline(bp);pass.setBindGroup(1,b1);pass.setBindGroup(3,b3);pass.dispatchWorkgroups(1);pass.end();
 const copy=b=>{const r=make(b.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(b,0,r,0,r.size);return r;};const r=[proof,birthHits,fallbackArgs].map(copy);device.queue.submit([cmd.finish()]);for(const x of r)await x.mapAsync(GPUMapMode.READ);
 const a=new Uint32Array(r[0].getMappedRange()),hit=new Uint32Array(r[1].getMappedRange()),args=new Uint32Array(r[2].getMappedRange());
 assert.deepEqual([...a.slice(0,4)],[1,0,0,0]);assert.equal(a[4],1);assert.equal(a[6],32);assert.equal(a[7],lease);assert.deepEqual([...a.slice(8,12)],[123,902,9,1]);
 assert.deepEqual([...hit.slice(0,8)],[1,1,2,sourceFlags,3,4,103,5]);assert.equal(hit[15],902);assert.equal(hit[16],9);assert.equal(hit[18],123);assert.equal(args[3],0);
 for(const x of r)x.unmap();
 // Screen and world use the same original retained-source table. Feed a
 // distinct actual canonical screen hit through the production screen helper,
 // and a negative raw fact/address mismatch. No second radiance owner.
 const factLayout=giCompactFactArenaLayout(2,device.limits.minStorageBufferOffsetAlignment),facts=make(factLayout.bytes),screenProof=make(16);
 const words=new Uint32Array(factLayout.bytes/4),fw=new Float32Array(words.buffer);words.set(giCompactFactArenaFooter(factLayout),factLayout.footerOffset/4);
 for(let i=0;i<2;i++){const at=i*20;words.set([1,2+i,2,sourceFlags,3,4,104+i,5],at);fw.set([1,.25,.25,1],at+8);words[at+15]=903+i;words.set([9,0x80000000,124,0],at+16);}
 device.queue.writeBuffer(facts,0,words);
 // The complete current world-shade PSOs must really fit actual Dawn limits,
 // including optional resolved local and brick outputs. No frame matrix.
 const shaders=[false,true].flatMap(resolved=>[false,true].map(brick=>giScreenProbeWorldShadeCwbvh8Wgsl(false,resolved,brick,true)));
 await Promise.all(shaders.map(code=>device.createComputePipelineAsync({label:"Actual canonical screen shade profile",layout:"auto",compute:{module:device.createShaderModule({code}),entryPoint:"gi_screen_probe_world_shade_cwbvh8"}})));
 const follow=giLegacyScreenInlineFieldWgsl('@group(0) @binding(6) var<storage,read> gi_screen_current_field:array<u32>;\n'+giCurrentLightingFieldWgsl("gi_screen_current_field"));
 await device.createComputePipelineAsync({label:"Historical canonical screen follow profile",layout:"auto",compute:{module:device.createShaderModule({code:follow}),entryPoint:"gi_screen_probe_world_trace_cwbvh8"}});
 const screenCode=shaders[0]+`
 @group(0) @binding(9) var<storage,read_write> screenProof:array<u32>;
 @compute @workgroup_size(1) fn screen_nomination_control(){
   let item=GiScreenProbeQueueItem(vec3f(1.0625,.0625,1),0u,vec3f(0,0,-1),0u);
   let ch=GiScreenProbeCwbvhHit(vec4u(9u,0u,bitcast<u32>(1.0),104u),vec4u(0u,0u,0u,${GI_CURRENT_SOURCE_DEMAND_TAG}u));
   screenProof[0]=u32(gi_screen_nominate_current_source(0u,item,ch,vec3f(0,0,1)));
   screenProof[1]=u32(gi_screen_nominate_current_source(1u,item,ch,vec3f(0,0,1)));
   var count=0u;for(var block=0u;block<GI_SURFACE_CACHE_CAPACITY/32u;block++){count+=countOneBits(atomicLoad(&gi_surface_cache_keys[GI_SURFACE_CACHE_CAPACITY+block]));}screenProof[2]=count;
 }`;
 const sp=await device.createComputePipelineAsync({label:"Actual compact screen source nomination",layout:"auto",compute:{module:device.createShaderModule({code:screenCode}),entryPoint:"screen_nomination_control"}});
 const sg0=bg(sp,0,[B(8,facts),B(9,screenProof)]),sg1=bg(sp,1,[B(0,keys),B(1,life),B(2,geometry),B(3,material),B(4,ind),B(5,local),B(6,world),B(7,sun)]);
 const scmd=device.createCommandEncoder(),spass=scmd.beginComputePass();spass.setPipeline(sp);spass.setBindGroup(0,sg0);spass.setBindGroup(1,sg1);spass.dispatchWorkgroups(1);spass.end();
 const sr=make(16,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);scmd.copyBufferToBuffer(screenProof,0,sr,0,16);device.queue.submit([scmd.finish()]);await sr.mapAsync(GPUMapMode.READ);
 assert.deepEqual([...new Uint32Array(sr.getMappedRange()).slice(0,3)],[1,0,2]);sr.unmap();
 for(const b of all)b.destroy();return {actualNomination:true,retainedRows:1,duplicatesRejected:true,alphaAndInvalidBaryRejected:true,directBirthOriginalHit:true,noSelfQuery:true,actualSourceLease:lease,screenSameOwner:true,screenSourceMismatchRejected:true,screenAndWorldRows:2,actualScreenProfiles:5};
}

/** Use the real secondary source-feedback producer and the same scene source
 * cache consumer. A changed actual affine between production/service may not
 * create a stale source row. Nothing in the current sample is replaced. */
export async function runProductZeroSourceAdmissionGpu(device){
 const zero=await runCurrentRayDemandFeedback(device,true,0),nonzero=await runCurrentRayDemandFeedback(device,true,3);
 assert.deepEqual({...zero,productTableSlot:3},nonzero,"same original ray-demand contract at zero and nonzero slots");
 const optics=await runProductSlotOpticalComparisonGpu(device);return {zero,nonzero,optics};
}
async function runCurrentRayDemandFeedback(device,admissionOnly=false,acceptedProduct=3){
 const lease=71,frame=7,sourceFlags=F.Active|F.VirtualGeometry,all=[];
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
 const make=(size,usage=U)=>{const b=device.createBuffer({size,usage});all.push(b);return b;};
 const cardBase=FC*GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords,h=cardBase+CARD_DIR+FC*FW+FM*2;
 const keys=make((FC+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS)*4),life=make(FC*4),geometry=make((h+16)*4),material=make(FC*GI_SURFACE_CACHE_MATERIAL_WORDS*4),ind=make(FC*GI_SURFACE_CACHE_INDIRECT_WORDS*4),local=make(FC*GI_SURFACE_CACHE_LOCAL_WORDS*4),sun=make(FC*4),world=make(GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),queue=make(GI_SOURCE_RAY_DEMAND_BYTES,U|GPUBufferUsage.INDIRECT),proof=make(32),instances=make(2*INSTANCE_BYTES),changed=make(2*INSTANCE_BYTES);
 const header=new Uint32Array(16);header.set([MAGIC,FC,lease,frame]);header[15]=17;device.queue.writeBuffer(geometry,h*4,header);installCardDirectory((at,w)=>device.queue.writeBuffer(geometry,at*4,w),cardBase,[[0,0,256,undefined,acceptedProduct],[1,256,256]]);const worldWords=new Uint32Array(GI_SURFACE_CACHE_WORLD_UNIFORM_BYTES/4);worldWords[7]=lease;device.queue.writeBuffer(world,0,worldWords);device.queue.writeBuffer(queue,0,Uint32Array.of(0,1,1,0));
 const inst=new ArrayBuffer(2*INSTANCE_BYTES),v=new DataView(inst);
 for(let i=0;i<2;i++){
  const b=i*INSTANCE_BYTES;
  for(const [o,val] of [[INST.geometry_record_index,9],[INST.material_handle,2],[INST.flags,sourceFlags],[INST.product_table_slot,i===0?acceptedProduct:3],[INST.geometry_generation,4],[INST.instance_lifetime_generation,7]])v.setUint32(b+o,val,true);
  for(let k=0;k<3;k++)v.setFloat32(b+INST.current_affine+(k*4+k)*4,1,true);
 }
 device.queue.writeBuffer(instances,0,inst);v.setFloat32(INSTANCE_BYTES+INST.current_affine+12,1,true);device.queue.writeBuffer(changed,0,inst);
 const producer=giForwardShadeWgsl(false,false,'generic-primary',false,false,false,'all',true,true,false,true,true)+`
 @compute @workgroup_size(1) fn demand_test(@builtin(global_invocation_id) gid:vec3u){
  let i=gid.x;var hit:GiCompactShadeHit;
  hit.identity=vec4u(1u,i,2u,${sourceFlags}u);hit.geometry=vec4u(select(3u,${acceptedProduct}u,i==0u),4u,103u,5u);hit.work=vec4u(9u,0x80000000u,123u,0u);
  hit.surface=vec4f(1,.25,.25,1);hit.uvUnknown.w=bitcast<f32>(902u);
  fgi_nominate_current_source(vec3f(.0625+f32(i),.0625,0),vec3f(0,0,1),hit,${lease}u);
  fgi_nominate_current_source(vec3f(.1025+f32(i),.0625,0),vec3f(0,0,1),hit,${lease}u);
 }`;
 const p=await device.createComputePipelineAsync({label:'Actual Native ordinary hit source feedback',layout:'auto',compute:{module:device.createShaderModule({code:producer}),entryPoint:'demand_test'}});
 const consume=await device.createComputePipelineAsync({label:'Actual same-source feedback admission',layout:'auto',compute:{module:device.createShaderModule({code:GI_SURFACE_CACHE_RAY_DEMAND_WGSL}),entryPoint:'main'}});
 const inspect=await device.createComputePipelineAsync({label:'Inspect true source rows',layout:'auto',compute:{module:device.createShaderModule({code:GI_SURFACE_CACHE_LOOKUP_WGSL+`
 @group(0) @binding(0) var<storage,read_write> proof:array<u32>;
 @compute @workgroup_size(1) fn inspect(){var total=0u;var current=0u;var stale=0u;for(var block=0u;block<GI_SURFACE_CACHE_CAPACITY/32u;block++){
  var bits=atomicLoad(&gi_surface_cache_keys[GI_SURFACE_CACHE_CAPACITY+block]);while bits!=0u{let bit=firstTrailingBit(bits);bits&=bits-1u;let slot=block*32u+bit;let src=gi_surface_cache_source_base(slot);
   total++;current+=u32(gi_surface_cache_geometry[src+1u]==0u);stale+=u32(gi_surface_cache_geometry[src+1u]==1u);
   proof[3]=gi_surface_cache_geometry[src];proof[4]=slot;proof[5]=atomicLoad(&gi_surface_cache_life[slot]);proof[6]=gi_surface_cache_geometry[src+3u];proof[7]=gi_surface_cache_geometry[src+4u];}}
  proof[0]=total;proof[1]=current;proof[2]=stale;
 }`}),entryPoint:'inspect'}});
 const B=(binding,buffer)=>({binding,resource:{buffer}}),bg=(p,i,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(i),entries});const p1=bg(p,1,[B(0,geometry),B(1,queue),B(2,instances)]),c1=bg(consume,1,[B(0,keys),B(1,life),B(2,geometry),B(3,material),B(4,ind),B(5,local),B(6,world),B(7,sun)]),c3=bg(consume,3,[B(0,queue),B(1,instances)]),i0=bg(inspect,0,[B(0,proof)]),i1=bg(inspect,1,[B(0,keys),B(1,life),B(2,geometry)]);
 const cmd=device.createCommandEncoder();let pass=cmd.beginComputePass();pass.setPipeline(p);pass.setBindGroup(1,p1);pass.dispatchWorkgroups(2);pass.end();
 cmd.copyBufferToBuffer(changed,0,instances,0,instances.size);pass=cmd.beginComputePass();pass.setPipeline(consume);pass.setBindGroup(1,c1);pass.setBindGroup(3,c3);pass.dispatchWorkgroupsIndirect(queue,0);pass.end();
 pass=cmd.beginComputePass();pass.setPipeline(inspect);pass.setBindGroup(0,i0);pass.setBindGroup(1,i1);pass.dispatchWorkgroups(1);pass.end();
 const copy=(b,size)=>{const r=make(size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(b,0,r,0,size);return r;};const r=[copy(queue,16),copy(proof,32)];device.queue.submit([cmd.finish()]);for(const x of r)await x.mapAsync(GPUMapMode.READ);
 const args=new Uint32Array(r[0].getMappedRange()),a=new Uint32Array(r[1].getMappedRange());assert.deepEqual([...args],[1,1,1,2]);assert.deepEqual([...a.slice(0,4)],[1,1,0,lease]);const hot=a[4];assert.ok(a[5]&GI_SURFACE_CACHE_RAY_DEMAND_BIT);assert.equal(a[6],acceptedProduct);assert.equal(a[7],4);for(const x of r)x.unmap();
 if(admissionOnly){for(const buffer of all)buffer.destroy();return {productTableSlot:acceptedProduct,generation:4,actualRayDemandSourceAdmitted:true,changedAffineRejected:true,originalSourceRows:1};}
 // Actual real retained row, then the existing production compactor with
 // independently labeled ordinary-area and genuine fallback candidates.
 // The one physical birth budget is not expanded by this preference.
 const comp=await device.createComputePipelineAsync({label:"actual source-demand priority",layout:"auto",compute:{module:device.createShaderModule({code:giSurfaceCacheOwnerWgsl(false)}),entryPoint:"gi_surface_cache_compact_queues"}});
 const births=make(3*GI_SURFACE_CACHE_N_BIRTH*4),updates=make(GI_SURFACE_CACHE_U_CELLS_RESPONSE*4),counters=make(GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS*4),control=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
 const area=Array.from({length:4},(_,i)=>(hot+1+i)%FC),fallback=Array.from({length:4},(_,i)=>(hot+10+i)%FC);
 device.queue.writeBuffer(births,0,Uint32Array.of(hot));device.queue.writeBuffer(births,GI_SURFACE_CACHE_N_BIRTH*4,Uint32Array.from(area));device.queue.writeBuffer(births,2*GI_SURFACE_CACHE_N_BIRTH*4,Uint32Array.from(fallback));
 const countWords=new Uint32Array(GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS);countWords[0]=1;countWords[23]=4;countWords[50]=4;countWords[16]=1;countWords[17]=1;
 device.queue.writeBuffer(counters,0,countWords);device.queue.writeBuffer(control,0,Uint32Array.of(0,0,5<<16,4));
 const cg1=bg(comp,1,[B(1,life),B(2,geometry)]),cg3=bg(comp,3,[B(0,births),B(1,updates),B(2,counters),B(3,control)]);
 const cmd2=device.createCommandEncoder(),pass2=cmd2.beginComputePass();pass2.setPipeline(comp);pass2.setBindGroup(1,cg1);pass2.setBindGroup(3,cg3);pass2.dispatchWorkgroups(1);pass2.end();
 const picked=make(16,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd2.copyBufferToBuffer(births,0,picked,0,16);device.queue.submit([cmd2.finish()]);await picked.mapAsync(GPUMapMode.READ);
 assert.deepEqual([...new Uint32Array(picked.getMappedRange())],[hot,area[0],area[1],fallback[0]]);picked.unmap();
 // Actual production join must retain existing dirty/visible service, then
 // pay material-ready current ray births ahead of speculative maintenance.
 // These are deliberately labelled scheduler input records, not fake light.
 const join=await device.createComputePipelineAsync({label:"actual ready birth first-current-source join",layout:"auto",compute:{module:device.createShaderModule({code:giSurfaceCacheOwnerWgsl(false)}),entryPoint:"gi_surface_cache_join_ready_birth"}});
 const priority=[hot,area[0]],speculative=area[1],unready=fallback[0],old=Array.from({length:2048},(_,i)=>(hot+20+i)%FC);
 for(const slot of [...priority,speculative,unready]){
   const lifeWord=480|((slot===unready?0:1)<<16)|(priority.includes(slot)?GI_SURFACE_CACHE_RAY_DEMAND_BIT:0);
   device.queue.writeBuffer(life,slot*4,Uint32Array.of(lifeWord));
   device.queue.writeBuffer(geometry,((FC+slot)*4+3)*4,Uint32Array.of(0x80000004));
   device.queue.writeBuffer(geometry,(FC*9+slot*7)*4,Uint32Array.of(lease));
   device.queue.writeBuffer(geometry,(cardBase+CARD_DIR+slot*FW+1)*4,Uint32Array.of(slot===unready?0:8));
 }
 device.queue.writeBuffer(updates,0,Uint32Array.from(old));
 const jc=new Uint32Array(GI_SURFACE_CACHE_SERVICE_COUNTER_WORDS);jc[1]=2045;jc[16]=2045;jc[8]=4;jc[27]=2048;device.queue.writeBuffer(counters,0,jc);device.queue.writeBuffer(control,0,Uint32Array.of(0,0,5<<16,2048));
 const jg1=bg(join,1,[B(1,life),B(2,geometry)]),jg3=bg(join,3,[B(0,births),B(1,updates),B(2,counters),B(3,control)]);
 const jcmd=device.createCommandEncoder(),jp=jcmd.beginComputePass();jp.setPipeline(join);jp.setBindGroup(1,jg1);jp.setBindGroup(3,jg3);jp.dispatchWorkgroups(1);jp.end();
 const output=make(2048*4,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);jcmd.copyBufferToBuffer(updates,0,output,0,2048*4);device.queue.submit([jcmd.finish()]);await output.mapAsync(GPUMapMode.READ);
 const joined=Array.from(new Uint32Array(output.getMappedRange()));assert.deepEqual(joined.slice(0,2045),old.slice(0,2045));assert.deepEqual(joined.slice(2045,2047).sort((a,b)=>a-b),priority.slice().sort((a,b)=>a-b));assert.equal(joined[2047],speculative);assert.ok(!joined.includes(unready));output.unmap();
 for(const b of all)b.destroy();return {actualProducerSamples:2,actualSourceRows:1,changedAffineRejected:true,sameRetainedOwner:true,usingActualIndirectCount:true,transientFeedbackOnly:true,realRayBirthPriority:true,sharedBirthBudget:4,selectedActual:1,selectedArea:2,selectedFallback:1,actualReadyJoinPriority:true,oldCriticalRetained:true,unreadyExcluded:true};
}

/** Actual screen medium profile and actual same-source exact-tail mark.
 * Different source address must not get an exact certificate. */
export async function runPrecisionFrontierGpu(device){return runPhysicalScreenResidual(device,true);}
async function runPhysicalScreenResidual(device,routed=false){
 const currentField='@group(0) @binding(6) var<storage,read> gi_screen_current_field:array<u32>;\n'+giCurrentLightingFieldWgsl("gi_screen_current_field");
 const code=giLegacyScreenInlineFieldWgsl(currentField,true);
 const module=device.createShaderModule({label:"Historical canonical physical screen medium",code});const info=await module.getCompilationInfo();assert.equal(info.messages.filter(x=>x.type==='error').length,0,info.messages.map(x=>x.message).join('\n'));
 await device.createComputePipelineAsync({layout:"auto",compute:{module,entryPoint:"gi_screen_probe_world_trace_cwbvh8"}});
 const until=performance.now()+30000;let prod;while(!(prod=prepareGiSourcePrimaryPipelines(device,"screen",true))){await new Promise(r=>setTimeout(r,10));assert.ok(performance.now()<until,"current production canonical raw screen pipeline unavailable");}assert.equal(prod.currentField,true);
 const all=[],n=routed?3:2,markCount=2,U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 const make=(data,usage=U)=>{const b=device.createBuffer({size:typeof data==='number'?data:data.byteLength,usage});all.push(b);if(typeof data!=='number')device.queue.writeBuffer(b,0,data);return b;};
 const b=(binding,buffer)=>({binding,resource:{buffer}}),g0=(p,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(0),entries});
 const r=new Float32Array(n*8),ray=new Float32Array(n*12),ru=new Uint32Array(ray.buffer),hit=new Uint32Array(n*8),hf=new Float32Array(hit.buffer),layout=giCompactFactArenaLayout(n,device.limits.minStorageBufferOffsetAlignment),f=new Uint32Array(layout.bytes/4),ff=new Float32Array(f.buffer),mLayout=giCompactMaterialArenaLayout(n,0),m=new Uint32Array(mLayout.bytes/4),mf=new Float32Array(m.buffer);
 const dst=new Uint32Array(layout.bytes/4);dst.set(giCompactFactArenaFooter(layout),layout.footerOffset/4);f.set(giCompactFactArenaFooter(layout),layout.footerOffset/4);m.set(giCompactMaterialArenaFooter(mLayout),mLayout.footerOffset/4);m.fill(0xffffffff,mLayout.mapOffset/4,mLayout.footerOffset/4);
 for(let i=0;i<n;i++){
  r.set([i,1,0,0,0,0,-1,512],8*i);ray.set([i,1,0,.004,0,0,-1,512],12*i);ru.set([4,11,0xbf800000,0],12*i+8);
  hit.set([0,2,0,104,0,0,0,GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG],8*i);hf[i*8+2]=1;
  f.set([1,0,2,F.Active,3,4,i===0?104:105,5],20*i);ff.set([1,.25,.25,1],20*i+8);f[20*i+17]=0x80000000;
  mf.set([.5,.4,.3,0,0,0,0,0,0,0,1,.8,0,0,1,0,0,0,0,1,1,1,1,1],i*24);
 }
 const rb=make(r),hr=make(hit),cnt=make(routed?Uint32Array.of(1,1,1,markCount,1,0xffffffff,0,0,0xffffffff,0,0xffffffff,0,0,0xffffffff):Uint32Array.of(n,0,0,0),U|GPUBufferUsage.INDIRECT),optic=make(new Uint32Array(36)),receipt=make(144),map=make(n*16),rays=make(n*48),origins=make(n*16),src=make(f),out=make(dst),sr=make(ray),mat=make(m),cfg=make(Uint32Array.of(n,n,1,1|(routed?256:0),0,n,1,0),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),args=make(Uint32Array.of(1,1,1,markCount),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
 const mark=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:giF90CompactWgsl(true)}),entryPoint:"main"}});
 const proof=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:giF90PrimaryProofWgsl(true)}),entryPoint:"main"}});
 const cmd=device.createCommandEncoder();let pass=cmd.beginComputePass();pass.setPipeline(mark);pass.setBindGroup(0,g0(mark,[b(0,rb),b(1,hr),b(2,cnt),b(3,optic),b(4,receipt),b(5,map),b(6,rays),b(7,cfg),b(8,origins),b(9,src),b(10,out),b(11,sr)]));if(routed)pass.dispatchWorkgroupsIndirect(cnt,0);else pass.dispatchWorkgroups(1);pass.end();
 pass=cmd.beginComputePass();pass.setPipeline(proof);pass.setBindGroup(0,g0(proof,[b(0,map),b(1,hr),b(2,out),b(3,mat),b(4,args),{binding:5,resource:{buffer:cfg,size:16}},b(6,receipt)]));pass.dispatchWorkgroups(1);pass.end();
 const copy=x=>{const read=make(x.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(x,0,read,0,x.size);return read;};const reads=[copy(map),copy(receipt),copy(hr)];device.queue.submit([cmd.finish()]);await Promise.all(reads.map(x=>x.mapAsync(GPUMapMode.READ)));
 const row=new Uint32Array(reads[0].getMappedRange()),c=new Uint32Array(reads[1].getMappedRange()),hh=new Uint32Array(reads[2].getMappedRange());assert.equal(c[0],2);assert.equal(c[1],2);assert.equal(c[34],1);assert.equal(c[35],1);assert.equal(hh[7],GI_F90_PENDING_TAG);assert.equal(hh[15],GI_F90_PENDING_TAG);
 for(let i=0;i<markCount;i++)assert.equal(Boolean(row[i*4+1]&0x80000000),row[i*4]===0);
 if(routed){
   assert.deepEqual([row[0],row[4]].sort((a,b)=>a-b),[0,1]);
   assert.equal(hh[23],GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG,"non-frontier original ray unchanged");
   for(const x of reads)x.unmap();
   // An independently bounded range uses the same current compact order.
   device.queue.writeBuffer(cfg,0,Uint32Array.of(n,n,1,257,1,1,1,0));
   const rp=await device.createComputePipelineAsync({layout:"auto",compute:{module:device.createShaderModule({code:GI_F90_RANGE_ARGS_WGSL}),entryPoint:"main"}}),range=make(16),check=make(16,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);
   const mc=device.createCommandEncoder(),mp=mc.beginComputePass();mp.setPipeline(rp);mp.setBindGroup(0,g0(rp,[b(0,cnt),b(1,cfg),b(2,range)]));mp.dispatchWorkgroups(1);mp.end();mc.copyBufferToBuffer(range,0,check,0,16);device.queue.submit([mc.finish()]);await check.mapAsync(GPUMapMode.READ);assert.deepEqual([...new Uint32Array(check.getMappedRange())],[1,1,1,1]);check.unmap();
   for(const x of all)x.destroy();return {actualOriginalLanes:3,precisionFrontier:2,exactPrefillQualified:1,mismatchingPrimitiveRejected:1,nonFrontierPreserved:1,mappedRangeCount:1,noAdditionalBindings:true};
 }
 // Actual screen prefix preparation + true append-only indirect suffix.
 const countsData=new Uint32Array(132);countsData[0]=65;countsData[1]=13;countsData[4]=65;
 const cb=make(countsData),ib=make(32),prepMod=device.createShaderModule({code:giScreenProbePrepareWgsl()});
 const prep=await device.createComputePipelineAsync({label:"actual initial GI miss prefix",layout:"auto",compute:{module:prepMod,entryPoint:"gi_screen_probe_prepare"}}),suffix=await device.createComputePipelineAsync({label:"actual GI rejected suffix only",layout:"auto",compute:{module:prepMod,entryPoint:"gi_screen_probe_prepare_appended"}});
 let pc=device.createCommandEncoder(),pp=pc.beginComputePass();pp.setPipeline(prep);pp.setBindGroup(0,g0(prep,[b(0,cb),b(1,ib)]));pp.dispatchWorkgroups(1);pp.end();device.queue.submit([pc.finish()]);
 // Fixture adds exactly six actual rejected screen proposals; suffix only
 // uses the original prefix counter, no second scan or new initial query.
 device.queue.writeBuffer(cb,0,Uint32Array.of(71));
 pc=device.createCommandEncoder();pp=pc.beginComputePass();pp.setPipeline(suffix);pp.setBindGroup(0,g0(suffix,[b(0,cb),b(1,ib)]));pp.dispatchWorkgroups(1);pp.end();
 const spanRead=make(32,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);pc.copyBufferToBuffer(ib,0,spanRead,0,32);device.queue.submit([pc.finish()]);await spanRead.mapAsync(GPUMapMode.READ);
 assert.deepEqual([...new Uint32Array(spanRead.getMappedRange())],[2,1,1,71,1,1,1,6]);spanRead.unmap();
 for(const x of reads)x.unmap();for(const x of all)x.destroy();return {actualProductionMediumProfile:true,actualAppendOnlyPrefix:65,actualRejectSuffix:6,actualTailRequests:2,exactSourceQualified:1,mismatchingPrimitiveRejected:1};
}

/** Actual ordinary source plan + exact ray generation, no SDF bindings or dispatch.
 * Two real retained material rows, one facing finite solar, one deterministically
 * away. Validate exact actual ray count and the retained precise same-edge flag. */
async function runWorldExactOwner(device){
 const C=GI_SURFACE_CACHE_U_CELLS_RESPONSE,lease=71,frame=7,slots=[3,5],all=[];
 const U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST,Q=GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST;
 const make=(d,usage=U)=>{const b=device.createBuffer({size:typeof d==='number'?d:d.byteLength,usage});all.push(b);if(typeof d!=='number')device.queue.writeBuffer(b,0,d);return b;};
 const h=FC*GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords+FC*FW+FM*2,base=FC*GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords;
 const keys=make((FC+GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS)*4),life=make(FC*4),geometry=make((h+16)*4),material=make(FC*GI_SURFACE_CACHE_MATERIAL_WORDS*4),ind=make(FC*GI_SURFACE_CACHE_INDIRECT_WORDS*4),sun=make(FC*4),local=make(FC*GI_SURFACE_CACHE_LOCAL_WORDS*4);
 const header=new Uint32Array(16),hf=new Float32Array(header.buffer);header.set([MAGIC,FC,lease,frame]);hf[9]=1;header[14]=13;header[15]=1;device.queue.writeBuffer(geometry,h*4,header);
 for(let i=0;i<2;i++){
  const slot=slots[i],row=new Uint32Array(FW);row[1]=8|16;row[25]=13;
  if(i===1)row[26]=0x80400000|3;
  device.queue.writeBuffer(keys,slot*4,Uint32Array.of(i+1));device.queue.writeBuffer(geometry,slot*16,Uint32Array.of(0,0,0,i===0?0x7fff0000:0x80010000));
  device.queue.writeBuffer(geometry,(FC*9+slot*7)*4,Uint32Array.of(lease,1,2,3,4,103+i,5));device.queue.writeBuffer(geometry,(base+slot*FW)*4,row);
  device.queue.writeBuffer(material,slot*GI_SURFACE_CACHE_MATERIAL_WORDS*4,Uint32Array.of(0xb0ffffff,0,0));
 }
 const w=new Uint32Array(16),wf=new Float32Array(w.buffer);wf.set([0,1,0,0,1,1,1,0,0,0,0,0,.004],0);w[3]=64;w[7]=lease;w[11]=13;
 const updateWords=new Uint32Array(64).fill(0xffffffff);updateWords.set(slots);
 const world=make(w,Q),frameCtrl=make(Uint32Array.of(frame,0,2,1),Q),queue=make(updateWords),staging=make(C*14*16),route=make((GI_SC_SPLIT_MAX_RAYS+GI_SC_SPLIT_DIRECT_ROUTE_TAIL_WORDS)*4),grid=make(32,Q),records=make(64),data=make(256),fog=make(320,Q),risk=make(80),rays=make(6*32),counter=make(GI_SC_SPLIT_COUNTER_WORDS*4),direct=make(64*GI_SC_SPLIT_CELL_DIRECT_BYTES);
 const e=(binding,buffer)=>({binding,resource:{buffer}}),storage=(binding,read=false)=>({binding,visibility:GPUShaderStage.COMPUTE,buffer:{type:read?'read-only-storage':'storage'}}),uniform=binding=>({binding,visibility:GPUShaderStage.COMPUTE,buffer:{type:'uniform'}}),layout=entries=>device.createBindGroupLayout({entries}),group=(layout,entries)=>device.createBindGroup({layout,entries});
 const gEmpty=layout([]),g1=layout([0,1,2,3,4,5,7].map(x=>storage(x)).concat([uniform(6)])),g2=layout([{binding:2,visibility:GPUShaderStage.COMPUTE,texture:{sampleType:'float'}}]);
 const env=device.createTexture({size:[1,1],format:'rgba8unorm',usage:GPUTextureUsage.TEXTURE_BINDING});
 const bind1=group(g1,[e(0,keys),e(1,life),e(2,geometry),e(3,material),e(4,ind),e(5,sun),e(6,world),e(7,local)]),bind2=group(g2,[{binding:2,resource:env.createView()}]);
 const g3=layout([storage(1),storage(8),uniform(9),uniform(12),storage(13,true),storage(14,true),uniform(19),storage(22,true),storage(23)]),bind3=group(g3,[e(1,queue),e(8,staging),e(9,frameCtrl),e(12,grid),e(13,records),e(14,data),e(19,fog),e(22,risk),e(23,route)]);
 const broad=device.createShaderModule({code:giSurfaceCacheOwnerWgsl(false,false,true,false)}),pl=device.createPipelineLayout({bindGroupLayouts:[gEmpty,g1,g2,g3]});
 const plan=await device.createComputePipelineAsync({label:'Actual one current direct source plan, no SDF',layout:pl,compute:{module:broad,entryPoint:'gi_surface_cache_update_trace',constants:{gi_sc_broad_phase:0}}});
 await device.createComputePipelineAsync({label:'Actual world authored segment/apply without SDF',layout:pl,compute:{module:broad,entryPoint:'gi_surface_cache_update_trace',constants:{gi_sc_broad_phase:3}}});
 const physMod=device.createShaderModule({code:giSurfaceCacheOwnerWgsl(true,false,true,true)});
 for(const phase of [0,3])await device.createComputePipelineAsync({label:'Actual physical Air+gas world owner '+phase,layout:'auto',compute:{module:physMod,entryPoint:'gi_surface_cache_update_trace',constants:{gi_sc_broad_phase:phase}}});
 const g0r=layout([storage(0),storage(1),storage(2),storage(3),uniform(4)]),g3r=layout([storage(1,true),uniform(12),storage(13,true),storage(14,true)]);
 const raygen=await device.createComputePipelineAsync({label:'Actual one world exact ray owner',layout:device.createPipelineLayout({bindGroupLayouts:[g0r,g1,g2,g3r]}),compute:{module:device.createShaderModule({code:giSurfaceCacheSplitRaygenWgsl(false,false)}),entryPoint:'gi_sc_split_raygen'}});
 const birthOwner=await device.createComputePipelineAsync({label:"Actual current Native source birth write",layout:"auto",compute:{module:device.createShaderModule({code:giSurfaceCacheOwnerWgsl(false,false,true)}),entryPoint:"gi_surface_cache_birth_apply"}});
 const shade=giSurfaceCacheSplitShadeWgsl(false,false,true);await device.createComputePipelineAsync({label:'Actual current world shade with canonical original facts',layout:'auto',compute:{module:device.createShaderModule({code:shade}),entryPoint:'gi_sc_split_shade'}});
 const until=performance.now()+30000;let current;while(!(current=prepareGiSourcePrimaryPipelines(device,'world',true))){await new Promise(r=>setTimeout(r,10));assert.ok(performance.now()<until,'actual current world canonical pipeline unavailable');}
 const cmd=device.createCommandEncoder();let pass=cmd.beginComputePass();pass.setPipeline(plan);pass.setBindGroup(0,group(gEmpty,[]));pass.setBindGroup(1,bind1);pass.setBindGroup(2,bind2);pass.setBindGroup(3,bind3);pass.dispatchWorkgroups(1);pass.end();
 const planRead=make(12*4,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(route,0,planRead,0,planRead.size);
 pass=cmd.beginComputePass();pass.setPipeline(raygen);pass.setBindGroup(0,group(g0r,[e(0,rays),e(1,counter),e(2,direct),e(3,route),e(4,frameCtrl)]));pass.setBindGroup(1,bind1);pass.setBindGroup(2,bind2);pass.setBindGroup(3,group(g3r,[e(1,queue),e(12,grid),e(13,records),e(14,data)]));pass.dispatchWorkgroups(1);pass.end();
 const read=make(16+6*32+direct.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(counter,0,read,0,16);cmd.copyBufferToBuffer(rays,0,read,16,6*32);cmd.copyBufferToBuffer(direct,0,read,16+6*32,direct.size);
 device.queue.submit([cmd.finish()]);await Promise.all([read.mapAsync(GPUMapMode.READ),planRead.mapAsync(GPUMapMode.READ)]);
 const p=new Uint32Array(planRead.getMappedRange()),u=new Uint32Array(read.getMappedRange());assert.equal(p[1]>>>30,1,'illuminated source must await actual sun visibility');assert.equal(p[7]>>>31,1,'away source paid without visibility');assert.equal(u[0],3,'one bounce per cell and one actual sun ray');
 const raysOut=Array.from({length:3},(_,i)=>u[4+i*8+3]);const kinds=raysOut.map(x=>x&3);assert.equal(kinds.filter(x=>x===0).length,2);assert.equal(kinds.filter(x=>x===1).length,1);
 const precise=raysOut.filter(x=>(x&3)===0&&(x>>>31)===1);assert.equal(precise.length,1);assert.equal((precise[0]>>8)&0x1fff,1,'actual retained second attempt preserves source cell');
 planRead.unmap();read.unmap();for(const b of all)b.destroy();env.destroy();
 return {actualRetainedSources:2,actualBounces:2,actualSolarRays:1,preciseSameEdge:1,sdfBindings:0,canonicalActualPipeline:true,nativeSourceBirthWriterCompiled:!!birthOwner,actualPlanAndRaygen:true};
}

async function runWeatherRoofOwner(device){
 const n=5,all=[],U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST;
 const make=(d,usage=U)=>{const b=device.createBuffer({size:typeof d==='number'?d:d.byteLength,usage});all.push(b);if(typeof d!=='number')device.queue.writeBuffer(b,0,d);return b;};
 const orig=new Float32Array(n*12),hits=new Uint32Array(n*48),hf=new Float32Array(hits.buffer);
 for(let i=0;i<n;i++){orig.set([i===0?0:50+i,2,0,0,0,-1,0,2],i*12);hits.set([1,1,2,i===4?F.NoSurfaceWeather:0],i*48);hf[i*48+8]=1;}
 const params=new Float32Array(16);params.set([1,0,0,0,0,90,0,1/80,180,0,1,.5]);
 const b0=make(orig),h0=make(hits),count=make(Uint32Array.of(0,0,0,0,0,0,0,0,n)),weather=make(params,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST),precip=make(PRECIPITATION_OCCLUSION_PACKED_WORDS*4),rays=make(n*48),map=make(n*4),args=make(Uint32Array.of(0,1,1,0,0,1,1,0)),roof=make(n*4),exact=make(n*192);
 const req=await device.createComputePipelineAsync({layout:'auto',compute:{module:device.createShaderModule({code:GI_WEATHER_ROOF_REQUEST_WGSL}),entryPoint:'main'}}),scatter=await device.createComputePipelineAsync({layout:'auto',compute:{module:device.createShaderModule({code:GI_WEATHER_ROOF_SCATTER_WGSL}),entryPoint:'main'}});
 const B=(binding,buffer)=>({binding,resource:{buffer}}),bg=(p,entries)=>device.createBindGroup({layout:p.getBindGroupLayout(0),entries});
 const read=make(32+n*4+n*48,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),cmd=device.createCommandEncoder();let pass=cmd.beginComputePass();pass.setPipeline(req);pass.setBindGroup(0,bg(req,[B(0,b0),B(1,h0),B(2,count),B(3,weather),B(4,precip),B(5,rays),B(6,map),B(7,args),B(8,roof)]));pass.dispatchWorkgroups(1);pass.end();cmd.copyBufferToBuffer(args,0,read,0,32);cmd.copyBufferToBuffer(map,0,read,32,n*4);cmd.copyBufferToBuffer(rays,0,read,32+n*4,n*48);device.queue.submit([cmd.finish()]);await read.mapAsync(GPUMapMode.READ);
 const bytes=read.getMappedRange(),w=new Uint32Array(bytes),f=new Float32Array(bytes);assert.equal(w[3],3);const ids=Array.from(w.slice(8,11));assert.deepEqual(ids.slice().sort((a,b)=>a-b),[1,2,3]);
 const out=new Uint32Array(n*48);for(let lane=0;lane<3;lane++){const i=ids[lane];assert.equal(f[8+n+lane*12],50+i);assert.ok(Math.abs(f[8+n+lane*12+1]-1.24)<1e-6);assert.equal(f[8+n+lane*12+5],1);assert.ok(f[8+n+lane*12+7]>1e30);out[lane*48]=i===1?1:i===2?0:2;}
 read.unmap();device.queue.writeBuffer(exact,0,out);const cmd2=device.createCommandEncoder();pass=cmd2.beginComputePass();pass.setPipeline(scatter);pass.setBindGroup(0,bg(scatter,[B(0,exact),B(1,map),B(2,args),B(3,roof)]));pass.dispatchWorkgroups(1);pass.end();const rr=make(n*4,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd2.copyBufferToBuffer(roof,0,rr,0,n*4);device.queue.submit([cmd2.finish()]);await rr.mapAsync(GPUMapMode.READ);assert.deepEqual([...new Float32Array(rr.getMappedRange())],[-1,0,1,-1,-1]);rr.unmap();for(const b of all)b.destroy();
 return {actualBirthRecords:5,actualFarRoofQueries:3,insideMapSkipped:1,weatherExemptSkipped:1,blocked:1,clear:1,unknown:1,fullRootRay:true,noSdf:true};
}
