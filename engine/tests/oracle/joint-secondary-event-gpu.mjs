import assert from 'node:assert/strict';
import {runJointGlassCurrentPilotGpu} from './joint-glass-current-pilot-gpu.mjs';
import {GI_SECONDARY_EVENT_ACTIVE_RESET_WGSL,GI_SECONDARY_EVENT_TAIL_WGSL,giSecondaryEventPartitionWgsl,secondaryEventGateBytes,giSecondaryEventResetWgsl} from '../../.test-dist/shaders/gi/gi_secondary_events.js';
import {giForwardSecondarySeedWgsl} from '../../.test-dist/shaders/gi/gi_forward_secondary.js';
import {giForwardPathArenaBytes,giForwardShadeWgsl} from '../../.test-dist/shaders/gi/gi_forward_incident.js';

import {giCompactFactArenaLayout,giCompactFactArenaFooter} from '../../.test-dist/shaders/gi/gi_scene_query.js';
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
 const srcArgs=args(count),direct=make(count*16),cachedIndirect=make(count*16),bounds=make(16),lanes=make(count*8),ordinaryArgs=args(),complexArgs=args(),local=args();
 const branch=(p)=>({paths:make(p.byteLength,storage,p),rays:make(count*48),map:make(count*4),args:args(),out:make(count*16)});
 const a=branch(paths),b=branch(uniformPaths),next=args(17),zeroTailProbe=args(7);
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
  dispatch(p,[...(!typed?[E(0,srcArgs,16)]:[]),E(1,wave),E(2,ray),E(3,typed?hitCompact:hit),E(4,typed?exactCompact:exact),E(5,direct),E(6,dst.paths),E(7,dst.rays),E(8,dst.map),E(9,dst.args),E(10,dst.out),...(typed?[E(11,lanes),E(12,ca,16)]:[]),...(cls!=='ordinary'?[E(13,origin),E(14,bounds)]:[]),E(15,cachedIndirect)],typed?ca:srcArgs,16);
 };
 dispatch(reset,[E(0,b.args),E(1,ordinaryArgs),E(2,complexArgs),E(3,local),E(4,next),E(5,gates)]);
 dispatch(partition,[E(0,srcArgs,16),E(1,wave),E(2,b.paths),E(3,exactCompact),E(4,lanes),E(5,ordinaryArgs),E(6,complexArgs),E(8,gates,16)],srcArgs,16);
 seed(oldSeed,a,null);seed(ordinarySeed,b,'ordinary');seed(complexSeed,b,'complex');pass.end();
 const readbacks=[];
 const read=(b,bytes=b.size)=>{const r=make(bytes,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);enc.copyBufferToBuffer(b,0,r,0,bytes);readbacks.push(r);return r;};
 const rA=[a.paths,a.rays,a.map,a.args,a.out].map(x=>read(x)),rB=[b.paths,b.rays,b.map,b.args,b.out].map(x=>read(x)),ra=read(ordinaryArgs),rb=read(complexArgs),rm=read(lanes);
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
 for(const r of resetRead){const w=words(r);for(let i=0;i<w.length;i++)assert.equal(w[i],i%4===1||i%4===2?1:0);}
 const gateWords=words(rg),zeroProbeWords=words(rz);assert.equal(gateWords[0],1);assert.equal(gateWords[gateStride/4],0);assert.equal(zeroProbeWords[3],7);
 const continuationCount=aa[3];for(const r of readbacks)r.unmap();for(const b of all)b.destroy();
 const terminalFrontier=await runTerminalFrontier(device);
 const residualRoulette=await runResidualRoulette(device);
 const glassCurrentPilot=await runJointGlassCurrentPilotGpu(device);
 return {residualRoulette,glassCurrentPilot,count,ordinary:ca,complex:cb,skipped:skipped.size,comparedPhysicalPaths:comparable,compactFactMaterial:true,uniformMediumExactTable:true,continuationCount,sharedReset:true,zeroActualTailSkipped:true,terminalFrontier,correctnessOnly:true};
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
  pipe(giForwardShadeWgsl(false,false,false,'generic-secondary',false,true,false,'all',true,true,false),'terminal reference'),
  pipe(giForwardShadeWgsl(false,false,false,'generic-secondary',false,true,false,'ordinary',true,true,false,true),'terminal ordinary producer'),
  pipe(giForwardShadeWgsl(false,false,false,'generic-secondary',false,true,false,'complex',true,true,false,true),'terminal complex producer')]);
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

/** Actual production ordinary seed: supplied independent predictor is known
 * exactly in this control, while actual physical continuation weights and
 * RNG are untouched. No random convergence campaign or old/full scene. */
async function runResidualRoulette(device){
 const n=65,lease=71,all=[],U=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 const make=(size,usage=U,data)=>{const b=device.createBuffer({size,usage});all.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const args=(count=0)=>make(48,U|GPUBufferUsage.UNIFORM|GPUBufferUsage.INDIRECT,Uint32Array.of(Math.ceil(count/32),1,1,count,Math.ceil(count/64),1,1,count,Number(count>0),1,1,0));
 const h=giCompactFactArenaLayout(n,device.limits.minStorageBufferOffsetAlignment),m=giCompactMaterialArenaLayout(n,0);
 const hit=new Uint32Array(h.bytes/4),hf=new Float32Array(hit.buffer),mat=new Uint32Array(m.bytes/4),mf=new Float32Array(mat.buffer);
 hit.set(giCompactFactArenaFooter(h),h.footerOffset/4);mat.set(giCompactMaterialArenaFooter(m),m.footerOffset/4);mat.fill(0xffffffff,m.mapOffset/4,m.footerOffset/4);
 const rays=new Float32Array(n*12),paths=new Float32Array(giForwardPathArenaBytes(n,false,true)/4),pu=new Uint32Array(paths.buffer),lanes=new Uint32Array(n*2),guide=new Float32Array(n*4);
 pu.set([n,4,0,1+n*8]);
 for(let i=0;i<n;i++){
  rays.set([i*.03125,0,1,0,0,0,-1,512],i*12);
  hit.set([1,i,0,0,1,2,i,0],i*20);hf.set([1,.2,.3,1],i*20+8);hf.set([0,0,1,1],h.geometricOffset/4+i*4);
  mf.set([.5,.6,.7,0,0,0,0,0,0,0,1,.5,0,0,1,0,0,0,0,1,1,1,1,1],i*24);
  pu.set([1,i,2,0x91f63a17+i],4+i*16);paths.set([1,1,1,1,.8,.8,.8,1,0,0,0,1],8+i*16);paths.set([1,0,1,0],4+n*16+i*4);
  lanes.set([i,i],i*2);guide.set(i%3===0?[0,0,0,0]:i%3===1?[.1,.1,.1,.6]:[100,100,100,.6],i*4);
 }
 const hitB=make(hit.byteLength,U,hit),matB=make(mat.byteLength,U,mat),rayB=make(rays.byteLength,U,rays),laneB=make(lanes.byteLength,U,lanes),guideB=make(guide.byteLength,U,guide),local=make(n*16),actual=args(n);
 const wave=make(16,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,Uint32Array.of(23,n,lease,0));
 const branch=()=>({path:make(paths.byteLength,U,paths),ray:make(n*48),map:make(n*4),args:args(),out:make(n*16)}),a=branch(),b=branch();
 const pipe=async(on)=>device.createComputePipelineAsync({label:`Independent residual roulette ${on}`,layout:'auto',compute:{module:device.createShaderModule({code:giForwardSecondarySeedWgsl(true,true,false,false,true,false,'ordinary',true,true,false,on)}),entryPoint:'main'}}),[p0,p1]=await Promise.all([pipe(false),pipe(true)]);
 const cmd=device.createCommandEncoder(),pass=cmd.beginComputePass(),e=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}});
 for(const [p,d,on] of [[p0,a,false],[p1,b,true]]){pass.setPipeline(p);pass.setBindGroup(0,device.createBindGroup({layout:p.getBindGroupLayout(0),entries:[e(1,wave),e(2,rayB),e(3,hitB),e(4,matB),e(5,local),e(6,d.path),e(7,d.ray),e(8,d.map),e(9,d.args),e(10,d.out),e(11,laneB),e(12,actual,16),...(on?[e(15,guideB)]:[])]}));pass.dispatchWorkgroupsIndirect(actual,16);}
 pass.end();const readbacks=[];for(const d of [a,b]){const r=make(d.path.size,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ);cmd.copyBufferToBuffer(d.path,0,r,0,d.path.size);readbacks.push(r);}
 device.queue.submit([cmd.finish()]);await device.queue.onSubmittedWorkDone();for(const r of readbacks)await r.mapAsync(GPUMapMode.READ);
 const raw=readbacks.map(r=>r.getMappedRange()),[af,bf]=raw.map(r=>new Float32Array(r)),[au,bu]=raw.map(r=>new Uint32Array(r));
 let guided=0,invalid=0,baseAlive=0,guidedAlive=0;const near=(x,y)=>assert.ok(Math.abs(x-y)<2e-5*Math.max(1,Math.abs(y)),`${x} != ${y}`);
 for(let i=0;i<n;i++){
  const at=4+i*16,qa=af[at+15],qb=bf[at+15];assert.ok(qa>0&&qa<1&&qb>0&&qb<=qa);assert.ok(au[at]===1||au[at]===2);assert.ok(bu[at]===1||bu[at]===2);
  if(au[at]===1)baseAlive++;if(bu[at]===1)guidedAlive++;
  if(i%3!==1){for(let k=0;k<16;k++){if(k===1&&au[at]===1)continue;assert.equal(au[at+k],bu[at+k],`inadmissible guide ${i}/${k}`);}invalid++;continue;}
  assert.ok(qb<qa);guided++;const c=.8*.1,expectedQ=qa*.36/(1-qa+qa*.36);near(qb,expectedQ);
  for(let k=0;k<3;k++){near(bf[at+4+k],bu[at]===2?1+c:1-c*(1-qb)/qb);assert.ok(bf[at+4+k]>=0);if(bu[at]===1&&au[at]===1)near(bf[at+8+k]*qb,af[at+8+k]*qa);}
 }
 assert.ok(guided>0&&guidedAlive<=baseAlive);const result={actual:n,guided,rejected:invalid,baseAlive,guidedAlive,independentResidualMean:true,positiveControl:true};
 for(const r of readbacks)r.unmap();for(const v of all)v.destroy();return result;
}
