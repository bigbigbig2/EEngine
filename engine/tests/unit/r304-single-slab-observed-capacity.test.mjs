import test from "node:test";
import assert from "node:assert/strict";
import {
  planSparseTileClosurePool,
  sparseClosurePoolMetaWords,
  SPARSE_CLOSURE_POOL_META_BYTES,
  SPARSE_CLOSURE_SLAB_BYTES,
  TILE_CLOSURE_PRE_ALLOC_WGSL,
  TILE_CLOSURE_WAVE_PREPARE_WGSL
} from "../../.test-dist/gpu/SparseTileClosurePoolAbi.js";

const W=128,H=128;
const normal=()=>planSparseTileClosurePool(W,H,true,false);
const adaptive=(observedSingleSlabPixels,options={})=>planSparseTileClosurePool(W,H,true,false,{...options,observedSingleSlabPixels});

test("R3.04 single-slab observed demand: default, malformed, dual/EON-only and explicit fixed ratios retain original plans",()=>{
 const p=normal();assert.equal(p.slab1Cap,2112);assert.equal(p.fullSlab1Wave0,false);assert.equal(sparseClosurePoolMetaWords(p)[15],1);
 for(const observation of [undefined,0,-1,1.2,NaN,Infinity,p.tileCount*64+1])assert.deepEqual(adaptive(observation),p);
 const fixed={slab1Ratio:.125};assert.deepEqual(adaptive(5000,fixed),planSparseTileClosurePool(W,H,true,false,fixed));
 const secondRatio={slab2Ratio:.5};assert.deepEqual(adaptive(5000,secondRatio),planSparseTileClosurePool(W,H,true,false,secondRatio));
 for(const hasSlab2 of [false,true]){
   const eon={hasSlab1:false,hasEon:true};assert.deepEqual(planSparseTileClosurePool(W,H,true,hasSlab2,{...eon,observedSingleSlabPixels:5000}),planSparseTileClosurePool(W,H,true,hasSlab2,eon));
 }
 assert.deepEqual(planSparseTileClosurePool(W,H,true,true,{observedSingleSlabPixels:5000}),planSparseTileClosurePool(W,H,true,true));
 assert.deepEqual(planSparseTileClosurePool(W,H,false,false,{observedSingleSlabPixels:5000}),planSparseTileClosurePool(W,H,false,false));
});

test("R3.04 observed single slab fits only whole 64-pixel capacity with sufficient slack",()=>{
 const p=normal(),q=adaptive(5000);assert.equal(q.slab1Cap,5120);assert.equal(q.slab1Cap%64,0);assert.equal(q.slab2Cap,0);assert.equal(q.fullSlab1Wave0,true);assert.equal(sparseClosurePoolMetaWords(q)[15],2);
 const small=adaptive(1000);assert.equal(small.slab1Cap,p.slab1Cap);assert.equal(small.fullSlab1Wave0,true);assert.equal(small.totalBytes,p.totalBytes);
 const eon=adaptive(5000,{hasEon:true});assert.equal(eon.eonBytes,W*H);assert.equal(eon.slab1Cap,q.slab1Cap);assert.equal(eon.fullSlab1Wave0,true);
 const maxStorageBytes=SPARSE_CLOSURE_POOL_META_BYTES+p.headerBytes+3072*SPARSE_CLOSURE_SLAB_BYTES;
 const constrained=adaptive(5000,{maxStorageBytes});assert.equal(constrained.slab1Cap,3072);assert.equal(constrained.fullSlab1Wave0,false);assert.equal(sparseClosurePoolMetaWords(constrained)[15],1);assert.ok(constrained.totalBytes<=maxStorageBytes);
 const whole=adaptive(W*H);assert.equal(whole.slab1Cap,W*H);assert.equal(whole.fullSlab1Wave0,true);assert.equal(whole.maxWaves,1);
});

test("R3.04 next-frame growth: exact full-wave fragmentation bound and metadata mode survival",()=>{
 const p=adaptive(5000),total=p.tileCount*64,eff=p.slab1Cap-63;assert.equal(p.maxWaves,1+Math.ceil((total-eff)/eff));
 // The observation is not a demand bound. Exhaustive adversarial homogeneous
 // tile occupancy patterns, including the wholly populated next frame; use
 // actual same-frame first-fit whole-tile reserve and spill, never partial data.
 for(let perTile=1;perTile<=64;perTile++){
   let pending=Array(p.tileCount).fill(perTile),waves=0,committed=0;
   while(pending.length){let used=0;const rest=[];for(const n of pending){if(used+n<=p.slab1Cap){used+=n;committed+=n;}else rest.push(n);}assert.ok(used>0);pending=rest;waves++;assert.ok(waves<=p.maxWaves);}
   assert.equal(committed,perTile*p.tileCount);
 }
 assert.match(TILE_CLOSURE_PRE_ALLOC_WGSL,/pool\[3u\]\.w == 2u && s2_cap == 0u/);
 assert.match(TILE_CLOSURE_PRE_ALLOC_WGSL,/s1_cap < tile_cap \* 64u && !full_single_slab_wave0/);
 assert.equal([...TILE_CLOSURE_WAVE_PREPARE_WGSL.matchAll(/pool\[3u\] = vec4u\([^;]+pool\[3u\]\.w\);/g)].length,2);
});


globalThis.GPUShaderStage ??= {VERTEX:1,FRAGMENT:2,COMPUTE:4};
globalThis.GPUBufferUsage ??= {MAP_READ:1,COPY_SRC:4,COPY_DST:8,UNIFORM:64,STORAGE:128,INDIRECT:256};
globalThis.GPUTextureUsage ??= {COPY_SRC:1,COPY_DST:2,TEXTURE_BINDING:4,STORAGE_BINDING:8,RENDER_ATTACHMENT:16};
globalThis.GPUMapMode ??= {READ:1};
const {NativeSurface}=await import("../../.test-dist/render/surface/NativeSurface.js");
const later=()=>new Promise(resolve=>setImmediate(resolve));
function fence(){let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return{promise,resolve,reject};}
function ownerFixture(){
 const plan=normal(), pool={size:plan.totalBytes},ctrl={size:plan.ctrlBytes},rt0={},rt1={},rt2={width:W,height:H};
 const gbuf={rt0,rt1,rt2,closurePool:pool,closurePoolBuffer:pool,closureCtrl:ctrl,closureCtrlBuffer:ctrl,closurePoolPlan:plan};
 const slot={width:W,height:H,hasExtended:true,hasSlab2:false,gbuf,lastFrameIndex:7};
 const raw=new Uint32Array(20);raw[15]=3;raw[16]=5000;raw[18]=12;
 const copied=[],mapped=[],released=[],retired=[];
 const buffer={mapState:"unmapped",size:80,async mapAsync(){mapped.push(1);this.mapState="mapped";},getMappedRange(){return raw.buffer;},unmap(){this.mapState="unmapped";}};
 const encoder={copyBufferToBuffer(...args){copied.push(args);}};
 const governor={budgetBytes:4*1024**3,softWatermarkBytes:3*1024**3,normalTransientOverlapBytes:256*1024**2,underPressure:false};
 const owner=Object.create(NativeSurface.prototype);
 Object.assign(owner,{destroyed:false,ownedDeferredGbuf:slot,closureCapacityObservation:null,closureCapacityReadback:null,
   closureCapacityReadbackBusy:false,closureCapacityReadbackRetiring:false,closureCapacityBoundaryFrame:7,
   graphics:{vram_governor:governor,resource_accounting:{totalBytes:1e8,setRetired:(...a)=>retired.push(a)}},
   device:{limits:{maxBufferSize:128*1024**2,maxStorageBufferBindingSize:128*1024**2},createBuffer:()=>buffer},
   track(){},releaseResource:r=>released.push(r),accountingHandles:new Map([[pool,1],[ctrl,2]]),
   bindGroups:{clear(){}},retiredDeferredGbufBytes:0,
   state:{allocation:{deferredGbuf:gbuf,resources:[{size:4096}],ownedHdr:{},deferredLocalDirect:{}}}});
 return{owner,slot,gbuf,pool,ctrl,buffer,raw,encoder,governor,copied,mapped,released,retired};
}
test("R3.04 capacity advisory never waits or reads before its actual successful command fence",async()=>{
 const q=ownerFixture(),f=fence();const command={gpu_encoder:q.encoder,closed:false,gpuDone:f.promise};
 q.owner.observeClosureCapacity(q.encoder,q.gbuf,command,7);
 assert.equal(q.copied.length,1);assert.equal(q.copied[0][4],80);assert.equal(q.mapped.length,0);
 assert.equal(q.owner.closureCapacityObservation,null);
 f.resolve();await later();assert.equal(q.mapped.length,1);assert.equal(q.owner.closureCapacityReadbackBusy,false);
 assert.deepEqual(q.owner.closureCapacityObservation,{gbuf:q.gbuf,frameIndex:7,slab1Pixels:5000,wave0SpilledTiles:12});
 const aborted=ownerFixture(),a=fence();aborted.owner.observeClosureCapacity(aborted.encoder,aborted.gbuf,{gpu_encoder:aborted.encoder,closed:false,gpuDone:a.promise},7);
 a.reject(Error("aborted, no publication"));await later();assert.equal(aborted.mapped.length,0);assert.equal(aborted.owner.closureCapacityObservation,null);
 const stale=ownerFixture(),b=fence();stale.owner.observeClosureCapacity(stale.encoder,stale.gbuf,{gpu_encoder:stale.encoder,closed:false,gpuDone:b.promise},7);
 stale.owner.ownedDeferredGbuf={...stale.slot,gbuf:{...stale.gbuf}};b.resolve();await later();assert.equal(stale.owner.closureCapacityObservation,null);
});
test("R3.04 only observed real spill + a later safe budgeted frame can admit a larger pool",()=>{
 const setup=()=>{
  const q=ownerFixture();q.owner.closureCapacityObservation={gbuf:q.gbuf,frameIndex:7,slab1Pixels:5000,wave0SpilledTiles:12};
  q.changes=[];q.owner.replaceOwnedClosureStorage=(slot,plan)=>{q.changes.push(plan);return{...slot,gbuf:{...slot.gbuf,closurePoolPlan:plan}};};return q;
 };
 let q=setup();assert.equal(q.owner.maybeGrowObservedClosurePool(q.slot,7),q.slot);assert.equal(q.changes.length,0);
 assert.equal(q.owner.maybeGrowObservedClosurePool(q.slot,8).gbuf.closurePoolPlan.slab1Cap,5120);assert.equal(q.changes.length,1);
 for(const bad of [x=>x.governor.budgetBytes=null,x=>x.governor.underPressure=true,x=>x.governor.softWatermarkBytes=1,
  x=>x.owner.closureCapacityObservation.wave0SpilledTiles=0,x=>x.owner.state.allocation.deferredGbuf={}]) {
   q=setup();bad(q);assert.equal(q.owner.maybeGrowObservedClosurePool(q.slot,8),q.slot);assert.equal(q.changes.length,0);
 }
});
test("R3.04 pool replacement reuses ordinary MRT and retires old closure storage only on its existing fence",async()=>{
 const q=ownerFixture(),f=fence(),next=adaptive(5000),newPool={size:next.totalBytes},newCtrl={size:next.ctrlBytes};
 q.owner.lastCompletion=f.promise;q.owner.allocateClosureStorage=()=>({closurePool:newPool,closureCtrl:newCtrl});
 const slot=q.owner.replaceOwnedClosureStorage(q.slot,next,128*1024**2);
 assert.equal(slot.gbuf.rt0,q.gbuf.rt0);assert.equal(slot.gbuf.rt1,q.gbuf.rt1);assert.equal(slot.gbuf.rt2,q.gbuf.rt2);
 assert.equal(slot.gbuf.closurePool,newPool);assert.equal(slot.gbuf.closureCtrl,newCtrl);assert.equal(q.released.length,0);
 assert.equal(q.retired.length,2);f.resolve();await later();assert.deepEqual(q.released,[q.pool,q.ctrl]);assert.equal(q.owner.retiredDeferredGbufBytes,0);
});

