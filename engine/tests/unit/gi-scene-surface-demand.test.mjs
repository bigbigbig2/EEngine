import {readFileSync} from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import {GiSceneSurfaceDemand,giSceneSurfaceTaskRows,sameSceneSurfaceTasks,giDynamicSurfaceMembership} from "../../.test-dist/render/gi/GiSceneSurfaceDemand.js";
import {GPU_INSTANCE_FLAGS as F} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {giDynamicSceneSurfaceDemandWgsl,GI_SCENE_SURFACE_DEMAND_ARGS_WGSL,GI_SCENE_SURFACE_SAMPLE_BYTES,GI_SCENE_SURFACE_KNOWN_HIT_WGSL,GI_SCENE_SURFACE_REPROJECT_WGSL} from "../../.test-dist/shaders/gi/gi_scene_surface_demand.js";

test("world card grid task selection joins all retained actual asset rows, preserves identity and excludes nonstatic/optical sources",()=>{
 // [product, generation, original cluster, global asset, absolute row word,
 //  segment local row, triangles, actual leaf index].
 const rows=Uint32Array.from([3,7,91,100,88,0,19,5,3,7,92,100,116,1,27,8,
  3,7,95,101,144,2,8,9,4,9,5,200,300,0,7,2,3,7,96,100,172,3,12,0xffffffff]);
 const keys=Uint32Array.from([3,7,100,3,7,100,3,7,101,4,9,200,3,6,100,3,7,100,3,7,101]);
 const flags=Uint32Array.from([F.Active,F.Active|F.DoubleSided,F.Active|F.AlphaTested,F.Active,F.Active,F.Active|F.Transparent,F.Active]);
 const dynamic=Uint32Array.from([1<<6]);
 const tasks=giSceneSurfaceTaskRows(rows,keys,flags,7,dynamic);
 assert.deepEqual([...tasks],[
  0,88,0,19,3,7,91,100,5,0,0,0,0,116,1,27,3,7,92,100,8,0,0,0,
  1,88,0,19,3,7,91,100,5,0,0,0,1,116,1,27,3,7,92,100,8,0,0,0,
  3,300,0,7,4,9,5,200,2,0,0,0
 ]);
});
test("integer quota retains positive per-cluster support without capacity overflow",()=>{
 for(const weights of [[1],[1,1,1],[1,2,16384,17],[16384,16384,16384],[1,99,99,99,4,8]]){
  const n=weights.length,sum=weights.reduce((a,b)=>a+b,0);
  for(const cap of [n,n+1,33,32768,65535]){
   if(cap<n)continue;
   const selected=weights.map(w=>Math.min(w,1+Math.floor((cap-n)*(w-1)/Math.max(sum-n,1))));
   assert.ok(selected.every(v=>v>0));
   assert.ok(selected.reduce((a,b)=>a+b,0)<=cap);
  }
 }
});
test("dynamic attachment systematic strata cover both authored sides",()=>{
 for(const total of [1,2,3,17,39,128,8131])for(const n of [1,2,13,51]){
  if(n>total)continue;
  const span=Math.ceil(total/n),visited=new Set();
  for(let phase=0;phase<span;phase++){
   const exact=new Set();
   for(let k=0;k<n;k++){
    const v=(k*Math.floor(total/n)+Math.floor(k*(total%n)/n)+phase)%total;
    exact.add(v);visited.add(v);
   }
   assert.equal(exact.size,n);
  }
  assert.equal(visited.size,total);
 }
});
test("shader actual geometry path uses retained source primitive, authored winding and GPU compact count",()=>{
 const w=giDynamicSceneSurfaceDemandWgsl(1,true);
 assert.match(w,/frame_vertex_position_v5\(vert,mesh,format,idx\.x\)/);
 assert.match(w,/directory\[segment\+srcBase\+k\]/);
 assert.match(w,/normal=normalize\(cross\(b-a,c-a\)\)\*select\(1.0,-1.0,reverse\)/);
 assert.equal(GI_SCENE_SURFACE_SAMPLE_BYTES,96);
 assert.match(w,/vec4f\(bary,f32\(!reverse\)\)/);
 assert.match(w,/vec4u\(segment,\(row<<7u\)\|lo,task.address.x,task.source.w\)/);
 assert.match(GI_SCENE_SURFACE_KNOWN_HIT_WGSL,/out.hit.surface=vec4f\(span,w.yz,front\)/);
 assert.match(GI_SCENE_SURFACE_KNOWN_HIT_WGSL,/out.hit.work=vec4u\(s.address.w,0x80000000u\|s.address.z,s.address.x,0u\)/);
 assert.match(w,/out>=capacity/);
 assert.match(w,/vec4u\(task\.source\.x,task\.source\.y,origPrim\[lo\],task\.source\.z\)/);
 assert.match(GI_SCENE_SURFACE_DEMAND_ARGS_WGSL,/args\[3\]=n/);
});

test("exact unchanged retained membership can retain GPU task publication, changed ordinals cannot",()=>{
 const a=Uint32Array.from([0,88,0,19,3,7,91,100,5,0,0,0]);
 assert(sameSceneSurfaceTasks(a,a.slice()));
 assert(!sameSceneSurfaceTasks(null,a));
 assert(!sameSceneSurfaceTasks(a,a.subarray(0,11)));
 const changed=a.slice();changed[0]=1;assert(!sameSceneSurfaceTasks(a,changed));
 changed[0]=0;changed[5]=8;assert(!sameSceneSurfaceTasks(a,changed));
});

test("dynamic ordinary membership attaches actual source, keeps exact exclusions and stable local strata",()=>{
 const keys=Uint32Array.from([3,7,100,3,7,100,3,7,100,3,7,100]);
 const flags=Uint32Array.from([F.Active|F.MotionNonIdentity,F.Active|F.Transparent|F.MotionNonIdentity,F.Active|F.DoubleSided,F.Active|F.WindAnimated|F.DynamicShadowCaster]);
 const mask=Uint32Array.from([1<<2]);
 assert.deepEqual([...giDynamicSurfaceMembership(keys,flags,4,mask)],[0,3,7,100,0,2,3,7,100,F.DoubleSided]);
 const rows=Uint32Array.from([3,7,91,100,88,0,19,5]);
 const tasks=giSceneSurfaceTaskRows(rows,keys,flags,4,mask,true);
 assert.equal(tasks.length,24);assert.equal(tasks[0],0);assert.equal(tasks[12],2);assert.equal(tasks[21],F.DoubleSided);
 assert.match(giDynamicSceneSurfaceDemandWgsl(1,true),/let a=frame_vertex_position_v5/);
 assert.match(giDynamicSceneSurfaceDemandWgsl(1,true),/let spacing=\.125/);
 assert.match(GI_SCENE_SURFACE_REPROJECT_WGSL,/worldSamples\[i\]=invalid/);
 assert.match(GI_SCENE_SURFACE_REPROJECT_WGSL,/cross\(b,c\)\*s.normal.x/);
 assert.match(GI_SCENE_SURFACE_REPROJECT_WGSL,/s.identity.z=inst.material_handle/);
});

test("dynamic storage has an independent real owner budget and does not inflate static admission",()=>{
 assert.equal(GiSceneSurfaceDemand.allocationBytes(),96+16+32);
 assert.equal(GiSceneSurfaceDemand.dynamicAllocationBytes(),8192*244+128);
 assert.equal(GiSceneSurfaceDemand.dynamicAllocationBytes(1024),1024*244+128);
});

test("immutable static chart publication is admitted once, actual dynamic attachments and full clear retain service",()=>{
 const producer=readFileSync(new URL("../../src/render/gi/GiWorldCardGrid.ts",import.meta.url),"utf8");
 const cache=readFileSync(new URL("../../src/render/gi/GiSurfaceCache.ts",import.meta.url),"utf8");
 assert.match(producer,/staticRevision:this.sampleRevision/);
 assert.match(producer,/finish.dispatchWorkgroups\(1\);finish.end\(\);this.sampleRevision\+\+/);
 assert.match(cache,/if\(sceneDemand.staticRevision===undefined\|\|prior\?\.samples!==sceneDemand.samples\|\|prior.revision!==sceneDemand.staticRevision/);
 assert.match(cache,/invalidateFull\(command: GPUCommandContext\): void \{\s*this.lastStaticSceneDemand=null/);
 assert.match(cache,/if\(sceneDemand.dynamicSamples&&sceneDemand.dynamicArgs&&sceneDemand.dynamicCapacity\)/);
});

test("static world card grid alone publishes real geometry and cell identity; attachment shaders cannot generate static cards",()=>{
 const w=giDynamicSceneSurfaceDemandWgsl(1,true);
 const weigh=giDynamicSceneSurfaceDemandWgsl(1,false);
 const owner=readFileSync(new URL("../../src/render/gi/GiSceneSurfaceDemand.ts",import.meta.url),"utf8");
 const grid=readFileSync(new URL("../../src/shaders/gi/gi_world_card_grid.ts",import.meta.url),"utf8");
 for(const shader of [w,weigh]){
  assert.doesNotMatch(shader,/sourceCards|card_scan|params.camera/);
  assert.match(shader,/struct Params\{control:vec4u\}/);
 }
 assert.match(w,/reverseBits\(sampleIndex\)/);
 assert.match(grid,/radius=max\(0.0,min\(size\*\.5,min\(d.x,min\(d.y,d.z\)\)\)\)/);
 assert.match(grid,/unpack2x16float\(bits\).x>radius/);
 assert.match(grid,/GiSceneSurfaceSample\(p,sum\*twoArea\*\.5/);
 assert.match(grid,/cellIds\[out\]=at/);
 assert.doesNotMatch(owner,/ROTATION_FRAMES|giSceneSurfaceDemandWgsl/);
});
