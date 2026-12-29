import assert from 'node:assert/strict';
import {
 GLASS_SECONDARY_CLASSIFY_PILOTS,GLASS_ADAPTIVE_PILOT_PUBLISH,GLASS_ADAPTIVE_REPAIR,
 GLASS_ADAPTIVE_MERGE_COUNTS,GI_OPTICAL_ADAPTIVE_BYTES
} from './reference/glass-retired-optical-experiments.mjs';
import {GLASS_SECONDARY_ARGS} from '../../.test-dist/shaders/lighting/glass_secondary_transport.js';
import {GPU_INSTANCE_FLAGS,packGpuInstanceRecord} from '../../.test-dist/gpu/GpuInstanceAbi.js';
import {packHotRasterCountsFormatFlags} from '../../.test-dist/gpu/ResidentClusterAbi.js';

/**
 * 24x16 current-command signal consumer oracle. Six 8x8 source regions:
 * valid same-plane optical support, previous-command stamp, actual background
 * discontinuity, real vertex-color attribute, complex/delta endpoint, unknown
 * source product. Frozen retired classify/publish/repair/merge reference; not current production.
 * A small analytic fixture provides solver guide records keyed by the actual
 * GPU compact list (not a substitute physical-path correctness fixture).
 */
export async function runJointGlassCurrentPilotGpu(device){
 const W=24,H=16,N=W*H,cells=(W/2)*(H/2),stamp=18,oldStamp=17;
 const all=[],textures=[],storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
 const make=(size,usage=storage,data)=>{const b=device.createBuffer({size,usage});all.push(b);if(data)device.queue.writeBuffer(b,0,data);return b;};
 const tex=(format,usage)=>{const t=device.createTexture({size:[W,H,1],format,usage});textures.push(t);return t;};
 const E=(binding,buffer,size)=>({binding,resource:{buffer,...(size?{size}:{})}});
 const T=(binding,t,aspect)=>({binding,resource:t.createView(aspect?{aspect}:{})});
 const region=(x,y)=>Math.floor(x/8)+3*Math.floor(y/8);
 const key=(x,y)=>(x|(y<<16))>>>0;
 const role=(x,y)=>(x&1)===(y&1)?(x&1?2:1):0;
 const I=new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
 const frame=new Float32Array(60),frameU=new Uint32Array(frame.buffer);
 frame.set(I,0);frame.set(I,16);frame.set([0,0,0,1],32);frameU.set([W,H,0,0,N*0,N,N,((stamp-1)<<16)>>>0],36);frame.set(I,44);
 const params=make(240,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST,frame);
 const tiles=make(N*4),count=make(16),firstCount=make(16),pending=make(32),args=make(48,storage|GPUBufferUsage.INDIRECT|GPUBufferUsage.UNIFORM);
 const outgoing=make(N*GI_OPTICAL_ADAPTIVE_BYTES),uniform=make(16,storage,Uint32Array.of(1,7,0,0));
 const instance=make(packGpuInstanceRecord({
   geometryRecordIndex:0,geometryGeneration:1,productTableSlot:2,instanceLifetimeGeneration:1,
   materialHandle:7,flags:GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|GPU_INSTANCE_FLAGS.Transparent,
   debugId:1,boundsSphere:[0,0,0,2],boundsMin:[-1,-1,0],boundsMax:[1,1,1],
   currentObjectToWorld:I,previousObjectToWorld:I
 }).byteLength,storage,packGpuInstanceRecord({
   geometryRecordIndex:0,geometryGeneration:1,productTableSlot:2,instanceLifetimeGeneration:1,
   materialHandle:7,flags:GPU_INSTANCE_FLAGS.Active|GPU_INSTANCE_FLAGS.VirtualGeometry|GPU_INSTANCE_FLAGS.Transparent,
   debugId:1,boundsSphere:[0,0,0,2],boundsMin:[-1,-1,0],boundsMax:[1,1,1],
   currentObjectToWorld:I,previousObjectToWorld:I
 }));
 const cap=7,desc=new Uint32Array(cap*20);desc.set([cap,cap*8,cap*16,0]);
 for(let slot=1;slot<cap;slot++){
   desc[slot*8+3]=packHotRasterCountsFormatFlags(3,1,slot===4?32:0,slot===4?3:0,0,false);
   desc.set([1,slot,0,slot===6?3:2],cap*16+slot*4);
 }
 const descBuffer=make(desc.byteLength,storage,desc);
 const stale=new Float32Array(cells*24),staleU=new Uint32Array(stale.buffer);
 const wp=(x,y,z)=>[(x+.5)/W*2-1,1-(y+.5)/H*2,z];
 for(let y=0;y<H;y+=2)for(let x=0;x<W;x+=2)if(region(x,y)===1){
   const b=(y/2*(W/2)+x/2)*24;
   stale.set([.5,.5,.5,oldStamp],b);stale.set([...wp(x,y,.5),2],b+4);
   stale.set([...wp(x,y,.25),1],b+8);staleU.set([17,2,1,7],b+12);stale.set([0,0,1,1],b+16);
   stale.set([.25,.5,.75,oldStamp],b+20);
 }
 const records=make(stale.byteLength,storage,stale);
 const sampled=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST;
 const gbuf=tex('rgba32uint',sampled),opaqueHdr=tex('rgba16float',sampled),reflection=tex('rgba16float',sampled);
 const glassDepth=tex('depth32float',GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT);
 const opaqueDepth=tex('depth32float',GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.RENDER_ATTACHMENT);
 const motion=tex('rgba16float',GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_SRC);
 const output=tex('rgba16float',GPUTextureUsage.STORAGE_BINDING|GPUTextureUsage.COPY_SRC);
 const raster=new Uint32Array(N*4),opaque=new Uint16Array(N*4);
 for(let y=0;y<H;y++)for(let x=0;x<W;x++){
   const at=(y*W+x)*4,r=region(x,y);
   raster.set([0,0,0,r+1],at);
   const c=r===2&&((x+y)&1)?0x4000:0x3c00;opaque.set([c,c,c,0x3c00],at);
 }
 device.queue.writeTexture({texture:gbuf},raster,{bytesPerRow:W*16,rowsPerImage:H},[W,H,1]);
 device.queue.writeTexture({texture:opaqueHdr},opaque,{bytesPerRow:W*8,rowsPerImage:H},[W,H,1]);
 const pipeline=(code,label)=>device.createComputePipelineAsync({label,layout:'auto',compute:{module:device.createShaderModule({code,label}),entryPoint:'main'}});
 const [classify,publish,repair,merge,makeArgs,guide]=await Promise.all([
   pipeline(GLASS_SECONDARY_CLASSIFY_PILOTS,'actual Glass current pilot classifier'),
   pipeline(GLASS_ADAPTIVE_PILOT_PUBLISH,'actual Glass current guide publication'),
   pipeline(GLASS_ADAPTIVE_REPAIR,'actual Glass current reconstruction and fallback'),
   pipeline(GLASS_ADAPTIVE_MERGE_COUNTS,'actual Glass current count merge'),
   pipeline(GLASS_SECONDARY_ARGS,'actual Glass work args'),
   pipeline(`
@group(0) @binding(0) var<storage,read> tiles:array<u32>;
@group(0) @binding(1) var<uniform> args:vec4u;
@group(0) @binding(2) var<storage,read_write> out:array<vec4f>;
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=args.w{return;}
 let p=vec2u(tiles[i]&65535u,tiles[i]>>16u);
 let r=p.x/8u+3u*(p.y/8u);
 let q=vec2f(p)+0.5;
 let xy=q/vec2f(${W}.0,${H}.0)*vec2f(2,-2)+vec2f(-1,1);
 let production=all((p&vec2u(1u))==vec2u(1u));
 out[i]=vec4f(select(vec3f(.5),vec3f(.25,.5,.75),production),2.0);
 // Old-frame negative: current exact output exists but new exterior guide
 // absent. The otherwise-valid previous record must not be authorized.
 // Complex negative: alternate delta/unsupported exterior witnesses.
 let firstType=select(2.0,3.0,r==4u&&((p.x/2u)&1u)==0u);
 out[i+${N}u]=vec4f(xy,0.5,firstType);
 out[i+${6*N}u]=vec4f(xy,0.25,select(1.0,0.0,r==1u||(r==4u&&((p.x/2u)&1u)==1u)));
 out[i+${7*N}u]=bitcast<vec4f>(vec4u(17,2,1,7));
 out[i+${8*N}u]=vec4f(0,0,1,1);
}
`,'analytic current guide fixture (actual compact lane mapping)')
 ]);
 const enc=device.createCommandEncoder();
 const clearDepth=(t,z)=>{enc.beginRenderPass({colorAttachments:[],depthStencilAttachment:{view:t.createView(),depthClearValue:z,depthLoadOp:'clear',depthStoreOp:'store'}}).end();};
 clearDepth(glassDepth,.5);clearDepth(opaqueDepth,.25);
 const dispatch=(p,entries,indirect=false,x=1,y=1)=>{
   const pass=enc.beginComputePass();pass.setPipeline(p);pass.setBindGroup(0,device.createBindGroup({layout:p.getBindGroupLayout(0),entries}));
   if(indirect)pass.dispatchWorkgroupsIndirect(args,0);else pass.dispatchWorkgroups(x,y);pass.end();
 };
 const workArgs=()=>dispatch(makeArgs,[E(0,params),E(1,count),E(2,args),E(3,pending)]);
 const readbacks=[];
 const read=(b)=>{const r=make(b.size,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);enc.copyBufferToBuffer(b,0,r,0,b.size);readbacks.push(r);return r;};
 try{
   dispatch(classify,[E(0,params),T(1,glassDepth,'depth-only'),E(2,tiles),E(3,count),T(4,reflection),T(5,motion),T(6,gbuf),E(7,instance),E(8,uniform),E(9,descBuffer)],false,W/8,H/8);
   workArgs();dispatch(guide,[E(0,tiles),E(1,args,16),E(2,outgoing)],true);
   dispatch(publish,[E(0,params),E(2,tiles),E(3,args,16),E(4,outgoing),E(5,records)],true);
   const pilotKeys=read(tiles);enc.copyBufferToBuffer(count,0,firstCount,0,16);
   enc.clearBuffer(count);
   dispatch(repair,[E(0,params),T(1,glassDepth,'depth-only'),E(2,tiles),E(3,count),T(4,gbuf),E(5,instance),E(6,uniform),E(7,records),T(8,opaqueDepth,'depth-only'),T(9,opaqueHdr),T(10,output),T(11,motion),E(12,descBuffer)],false,W/8,H/8);
   workArgs();
   const repairKeys=read(tiles),repairCounts=read(count),pilotCounts=read(firstCount);
   dispatch(merge,[E(0,firstCount),E(1,count)]);
   const finalCounts=read(count),pendingReceipt=read(pending),pilotRecords=read(records);
   const bytesPerRow=256,pixels=make(bytesPerRow*H,GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST);
   enc.copyTextureToBuffer({texture:output},{buffer:pixels,bytesPerRow,rowsPerImage:H},[W,H,1]);readbacks.push(pixels);
   device.queue.submit([enc.finish()]);await device.queue.onSubmittedWorkDone();
   for(const r of readbacks)await r.mapAsync(GPUMapMode.READ);
   const u=r=>new Uint32Array(r.getMappedRange());
   const pc=Array.from(u(pilotCounts)),rc=Array.from(u(repairCounts)),fc=Array.from(u(finalCounts)),pr=Array.from(u(pendingReceipt));
   const expectedPilot=new Set(),expectedRepair=new Set(),expectedReuse=new Set(),perRegion=Array.from({length:6},()=>({pilot:0,repair:0,reconstructed:0}));
   for(let y=0;y<H;y++)for(let x=0;x<W;x++){
     const r=region(x,y),k=key(x,y);
     if(r===3||r===5||role(x,y)!==0){expectedPilot.add(k);perRegion[r].pilot++;continue;}
     // Analytic exact support of 4 current neighboring 2x2 strata inside
     // positive region and their 3x3 opaque depth/contrast guard.
     const positive=r===0&&(((x&1)!==0&&[3,5].includes(x)&&[4,6].includes(y))||((y&1)!==0&&[4,6].includes(x)&&[3,5].includes(y)));
     if(positive){expectedReuse.add(k);perRegion[r].reconstructed++;}else{expectedRepair.add(k);perRegion[r].repair++;}
   }
   assert.ok(expectedReuse.size>0);assert.equal(pc[0],expectedPilot.size);assert.equal(pc[1],N);assert.equal(pc[2],0);
   assert.equal(rc[0],expectedRepair.size);assert.equal(rc[3],expectedReuse.size);assert.equal(rc[2],0);
   assert.deepEqual(fc,[expectedPilot.size+expectedRepair.size,N,0,expectedReuse.size]);
   assert.equal(fc[0]+fc[3],fc[1]);assert.equal(pr[0],0);assert.equal(pr[3],expectedReuse.size);
   const actualKeys=(r,n)=>Array.from(u(r).subarray(0,n));
   const pkeys=actualKeys(pilotKeys,pc[0]),rkeys=actualKeys(repairKeys,rc[0]);
   assert.equal(new Set(pkeys).size,pkeys.length);assert.equal(new Set(rkeys).size,rkeys.length);
   assert.deepEqual([...pkeys].sort((a,b)=>a-b),[...expectedPilot].sort((a,b)=>a-b));
   assert.deepEqual([...rkeys].sort((a,b)=>a-b),[...expectedRepair].sort((a,b)=>a-b));
   const raw=new Uint16Array(pixels.getMappedRange());
   for(let y=0;y<H;y++)for(let x=0;x<W;x++){
     const at=y*bytesPerRow/2+x*4,actual=Array.from(raw.subarray(at,at+4));
     assert.deepEqual(actual,expectedReuse.has(key(x,y))?[0x3400,0x3800,0x3a00,0x3c00]:[0,0,0,0],`actual output ${x},${y}`);
   }
   const rec=new Float32Array(pilotRecords.getMappedRange());
   for(let y=0;y<H;y+=2)for(let x=0;x<W;x+=2){
     const b=(y/2*(W/2)+x/2)*24,r=region(x,y);
     if(r===1)assert.equal(rec[b+3],oldStamp);
     if(r===4)assert.equal(rec[b+3],0);
   }
   for(const r of readbacks)r.unmap();
   return {correctnessOnly:true,pixels:N,actualPilot:pc[0],actualRepair:rc[0],actualReconstructed:rc[3],receiverClosed:true,outputIndependentProduction:true,regions:perRegion};
 }finally{for(const b of all)b.destroy();for(const t of textures)t.destroy();}
}
