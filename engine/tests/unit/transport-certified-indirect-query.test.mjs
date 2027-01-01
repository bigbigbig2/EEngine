import assert from "node:assert/strict";
import test from "node:test";
import {
  giCertifiedIndirectStackDepth,
  giCwbvh8TraceWgsl,
  giCwbvh8TraceStorageBindings
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { giMissingLeafFeedbackWgsl } from "../../.test-dist/shaders/gi/gi_missing_leaf_feedback.js";

test("proved indirect LDS class never exceeds configured stack or assumes an unproved topology", () => {
  for (let configured=1; configured<=64; configured++) {
    for (let bound=0; bound<=64; bound++) {
      const actual=giCertifiedIndirectStackDepth(bound,configured,8,65536);
      if (bound>configured) assert.equal(actual,null);
      else assert.ok(actual>=Math.max(1,bound)&&actual<=configured);
    }
  }
  for (const bound of [null,-1,.5,NaN,Infinity]) assert.equal(giCertifiedIndirectStackDepth(bound,16,8,1),null);
  assert.equal(giCertifiedIndirectStackDepth(8,16,1,64),null,"forced finite-wave diagnostic control");
  assert.equal(giCertifiedIndirectStackDepth(8,16,8,65537),null,"unproved TLAS bit-stack envelope");
  assert.equal(giCertifiedIndirectStackDepth(0,16,8,1),1);
  assert.equal(giCertifiedIndirectStackDepth(5,16,8,32),8);
});

test("arena-free indirect trace preserves exact traversal and fail-closed budget/missing paths", () => {
  const depth=giCertifiedIndirectStackDepth(5,16,8,32);
  for(const cached of [false,true])for(const partial of [false,true])for(const wind of [false,true])for(const solid of [false,true]){
    const shader=giMissingLeafFeedbackWgsl(giCwbvh8TraceWgsl(cached,1,false,depth,false,wind,solid,false),partial);
    assert.doesNotMatch(shader,/gi_query_arena|gi_next_wave_args|fn gi_cwbvh8_trace_continue|fn gi_try_spill_and_yield/);
    assert.match(shader,/wg_blas_stack: array<u32, 512>/);
    assert.match(shader,/GI_LEAF_UNKNOWN/);
    assert.match(shader,/GI_QUERY_BUDGET/);
    assert.match(shader,/gi_note_missing_leaf/);
    assert.match(shader,/finalUnresDist <= gi_best_t/);
    assert.equal(giCwbvh8TraceStorageBindings(1,false,false),12);
  }
});

test("unproved ordinary indirect multi-wave envelope retains actual continuation, not hot diagnostic atomics", () => {
  const reference=giCwbvh8TraceWgsl(true,1,false,16,true,false,true,true);
  const production=giCwbvh8TraceWgsl(true,1,false,16,true,false,true,false);
  assert.match(reference,/atomicAdd\(&gi_query_arena\[QUERY_HDR_COUNT\], 1u\)/);
  assert.match(reference,/atomicAdd\(&gi_query_arena\[gi_wave_cfg\.x \* QUERY_HEADER_WORDS \+ QUERY_HDR_RESOLVED\], 1u\)/);
  assert.doesNotMatch(production,/atomicAdd\(&gi_query_arena\[QUERY_HDR_COUNT\], 1u\)/);
  assert.doesNotMatch(production,/atomicAdd\(&gi_query_arena\[[^\n;]*QUERY_HDR_(?:RESOLVED|EXPLICIT_UNRESOLVED)\], 1u\)/);
  assert.match(production,/atomicMax\(&gi_query_arena\[nextHdrOff \+ QUERY_HDR_COUNT\], contSlot \+ 1u\)/);
  assert.match(production,/let waveCount = atomicLoad\(&gi_query_arena\[hdrOff \+ QUERY_HDR_COUNT\]\)/);
  assert.match(production,/atomicAdd\(&gi_query_arena\[QUERY_HDR_SPILL_USED\], spillNeeded\)/);
  assert.match(production,/atomicAdd\(&gi_next_wave_args\[nextArgsBase \+ 3u\], 1u\)/);
  assert.match(production,/fn gi_cwbvh8_trace_continue/);
  assert.match(production,/GI_LEAF_UNKNOWN/);
});

import { GiExactTrace } from "../../.test-dist/render/gi/GiExactTrace.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";

test("zero Alpha ordinary batch resolves true source-height in its only final attributes pass; timed path keeps accounting",()=>{
  for(const timed of [false,true]) {
    const exact=Object.create(GiExactTrace.prototype);
    Object.assign(exact,{capacity:1,observe(){},beginBindings(){},pipelines:Array(6).fill({})});
    const calls=[], passes=[];
    const query={hasQualifiedZeroAlphaGeometry(){return true},prepareSharedIndirect(){return true},
      encode(...args){calls.push(["trace",args[11],args[14]])},
      encodeHitAttributes(...args){calls.push(["resolve",args[9]])},recordExactAlphaRoute(){}};
    const command={beginComputePass(){const p={ended:false,end(){this.ended=true}};passes.push(p);return p}};
    const indirect={size:64};
    exact.trace(command,query,{}, {size:48},{size:1024},1,timed?()=>undefined:undefined,"exact",indirect,0,16,true,undefined,true,{buffer:indirect,offset:0});
    assert.deepEqual(calls,timed?[["trace",false,true],["resolve",true]]:[["trace",true,false]]);
    assert.equal(passes.length,1);
    assert.equal(passes[0].ended,true);
  }
});

test("shared certified query pins actual arena-free shader and never publishes diagnostic headers",()=>{
  const query=Object.create(GiSceneQuery.prototype);
  const buffer={size:1024};const shader={label:"arena free"};const pair={wave0:shader,cont:null,multiWave:false,accountsHeaders:false};
  const calls=[];
  const pass={setPipeline(p){calls.push(["pipeline",p])},setBindGroup(i){calls.push(["group",i])},dispatchWorkgroupsIndirect(b,o){calls.push(["dispatch",b,o])}};
  const command={id:10,observeSubmission(){}};
  Object.assign(query,{device:{limits:{maxComputeWorkgroupsPerDimension:65535}}, leases:[{valid:true,banks:[buffer]}],
    source:{sourceSnapshot:buffer,records:buffer},stackDepth:16,maxWaves:8,leafCount:32,retainedStackCertificate:{maxEntries:5},
    observe(){},ensureTopLevelBuilt(){},selectProductionIndirectTrace(){return pair},
    ensureMultiWaveBuffers(){throw Error("unexpected arena")},windEntries(){return []}, exactQueryBindGroup(){return {}},
    encodeHitAttributes(...args){calls.push(["attributes",args[8],args[9]])},
    directories:buffer,cwbvh8Nodes:buffer,instanceCwbvh:buffer,top:buffer,empty:buffer,limits:buffer,cwbvh8Leaves:buffer,domainBuffer:buffer});
  assert.equal(query.prepareSharedIndirect(command,1),true);
  query.encode(command,buffer,buffer,1,0,0,undefined,buffer,0,16,undefined,true,{pass,reset:{}});
  assert.deepEqual(calls,[["pipeline",shader],["group",0],["dispatch",buffer,16],["attributes",16,true]]);
  assert.equal(query.queryHeadersBuffer,null);
  assert.equal(query.queryHeaderWaveCount,0);
  assert.equal(query.lastQueryWaveRouteEvidence.arenaFreeRequests,1);
  assert.equal(query.lastQueryWaveRouteEvidence.telemetryFreeRequests,1);
  assert.equal(query.lastSharedPassReceipt.resetDispatches,0);
});

import { giCwbvh8ResolveAttributesWgsl } from "../../.test-dist/shaders/gi/gi_cwbvh8.js";

test("raw exact facts require a live zero-Alpha proof and do not publish height or attrs",()=>{
  const exact=Object.create(GiExactTrace.prototype);
  Object.assign(exact,{capacity:1,observe(){},beginBindings(){},pipelines:Array(6).fill({})});
  let proof=true;const calls=[];
  const query={hasQualifiedZeroAlphaGeometry(){return proof}, prepareSharedIndirect(){return true},
    encode(...args){calls.push(args[15]);},encodeHitAttributes(){throw Error("unexpected attribute decode")},recordExactAlphaRoute(){}};
  const command={beginComputePass(){return{end(){}}}};const b={size:1024};
  const run=height=>exact.trace(command,query,{},b,b,1,undefined,"facts",b,0,16,height,undefined,true,{buffer:b,offset:0},false,undefined,false);
  assert.equal(exact.canTraceRawQualified(command,query),true);run(false);assert.deepEqual(calls,[false]);
  assert.throws(()=>run(true),/zero-Alpha proof/);
  proof=false;assert.equal(exact.canTraceRawQualified(command,query),false);assert.throws(()=>run(false),/zero-Alpha proof/);
});

test("material-demand variant retains exact geometry qualification and a complete unknown fallback",()=>{
  for(const wpo of [false,true])for(const height of [false,true]){
    const variant=giCwbvh8ResolveAttributesWgsl(1,undefined,wpo,height,false,true);
    const regular=giCwbvh8ResolveAttributesWgsl(1,undefined,wpo,height,false,false);
    assert.match(variant,/hit.identity.z<arrayLength\(&gi_attribute_demand\)/);
    assert.match(variant,/demand==1u\|\|demand==2u/);
    assert.doesNotMatch(regular,/gi_attribute_demand/);
    const early=variant.indexOf("if demandProfile==1u{");
    assert.ok(variant.indexOf("let footprint = gi_hit_footprint")<early);
    assert.ok(variant.indexOf("let objectNormal = frame_vertex_normal_v5")<early);
    assert.ok(variant.indexOf("var finalTangent:")>early);
    assert.ok(variant.indexOf("let c0=frame_vertex_color_v5")>early);
    assert.match(variant,/attributes\.uv1Center=vec4f\(0\.0,0\.0,-rayDirection\.yz\)/);
    if(height)assert.match(variant,/gi_clear_source_height\(logicalCount,id.x\)/);
  }
});

import { GiSceneMaterials,giNativeGeometryAttributeDemand } from "../../.test-dist/render/gi/GiSceneMaterials.js";
import { GI_SCENE_MATERIAL_BYTES,GI_SCENE_MATERIAL_WORKGROUP } from "../../.test-dist/shaders/gi/gi_scene_material.js";
import { giSourceHeightHitBytes } from "../../.test-dist/shaders/gi/gi_source_height_context.js";

test("material demand is derived only from real Native inputs and retained source semantics",()=>{
  const p={inputs:[],outputs:{},textureQueries:[],productQueries:[]};
  assert.equal(giNativeGeometryAttributeDemand(p),2);
  assert.equal(giNativeGeometryAttributeDemand({...p,inputs:[{domain:"dynamic",name:"color"},{domain:"geometry",name:"_eeRayOutgoing"}]}),2);
  assert.equal(giNativeGeometryAttributeDemand({...p,inputs:[{domain:"geometry",name:"vertexColor"}]}),3);
  assert.equal(giNativeGeometryAttributeDemand({...p,inputs:[{domain:"geometry",name:"vertexColor"},{domain:"geometry",name:"_eeRayOutgoing"}]}),3);
  for(const change of [{inputs:[{domain:"geometry",name:"uv0"}]},{inputs:[{domain:"geometry",name:"_eeSourceObjectPosition"}]},{textureQueries:[1]},{productQueries:[1]},{pointHeight:true},{virtualTextures:true}])assert.equal(giNativeGeometryAttributeDemand({...p,...change}),0);
});

test("zero-Alpha exact owner allocates no MASK storage and fails closed when proof expires",()=>{
  assert.equal(GiExactTrace.allocationBytes(131072,true),0);
  assert.equal(GiExactTrace.allocationBytes(131072,false),131072*(48+192+GI_SCENE_MATERIAL_BYTES)+2*(131072+16)*4);
  const device={lost:new Promise(()=>{}),createBuffer(){throw Error("unexpected MASK storage")}};
  const reset={getBindGroupLayout(){return{}}};
  const exact=new GiExactTrace(device,[null,null,null,reset],131072,undefined,true);
  assert.equal(exact.byteLength,0);assert.equal(exact.zeroAlphaOnly,true);
  const b={size:1024};const query={hasQualifiedZeroAlphaGeometry(){return false}};
  assert.throws(()=>exact.trace({},query,{},b,b,1),/lost current geometry proof/);
});

test("exclusive material direct span is admitted by actual bindings, not queue capacity",()=>{
  const size=128*1024*1024;const count=1000;const material=Object.create(GiSceneMaterials.prototype);
  const routes=Array.from({length:4},()=>({pipeline:{},resources:{},settings:{},fanoutSettings:{},bases:{},virtual:false,sourceHeight:false}));
  const calls=[];const pass={setPipeline(){},setBindGroup(){},dispatchWorkgroupsIndirect(b,o){calls.push([b,o])},dispatchWorkgroups(n){calls.push([n])}};
  const receipt={encodeCalls:0,shadingCalls:0,sharedPassCalls:0,secondaryFanoutCalls:0,secondaryFanoutDispatches:0,secondaryFanoutAvoidedDispatches:0};
  Object.assign(material,{device:{limits:{maxStorageBufferBindingSize:size,maxBufferSize:size,maxComputeWorkgroupsPerDimension:65535}},capacity:64,exactEvaluator:true,routeHasSourceHeight:false,routeSecondaryExtended:false, passes:[routes,[]],queue:{},counters:{},constants:{},observe(){},groupsFor(){return{receipt,obtain(){return{}}}}});
  assert.equal(material.secondaryDirectSpanCapacity,Math.floor(size/192));
  assert.equal(material.canEncodeDirectSpan(count),true);
  material.routeHasSourceHeight=true;assert.ok(giSourceHeightHitBytes(material.secondaryDirectSpanCapacity,true)<=size);
  assert.ok(giSourceHeightHitBytes(material.secondaryDirectSpanCapacity+1,true)>size);
  material.routeHasSourceHeight=false;
  const prior=globalThis.GPUBufferUsage;globalThis.GPUBufferUsage={STORAGE:128};
  try{
    const hits={size:count*192};const out={size:count*GI_SCENE_MATERIAL_BYTES};const indirect={size:64};const secondary={size:count*96,usage:128};
    material.encode({},hits,out,false,undefined,count,undefined,indirect,0,324,"GI",pass,0,0,indirect,32,false,secondary,0);
    assert.equal(calls.length,4);assert.equal(receipt.secondaryFanoutAvoidedDispatches,4);
    assert.throws(()=>material.encode({},hits,out,false,undefined,count,undefined,indirect,0,324,"GI",pass,0,0,undefined,32,false,secondary,0),/route capacity/);
    material.passes=[[routes[0]],[]];calls.length=0;
    material.encode({},hits,out,false,undefined,count,undefined,undefined,0,324,"GI",pass,0,0,undefined,0,false,secondary,0);
    assert.deepEqual(calls,[[Math.ceil(count/GI_SCENE_MATERIAL_WORKGROUP)]]);
  } finally{globalThis.GPUBufferUsage=prior;}
});

test("screen candidate is optional proof-bound initial closest state, never an endpoint or screen hit substitute",()=>{
  for(const wave of [false,true])for(const wpo of [false,true])for(const partial of [false,true]){
    const shader=giMissingLeafFeedbackWgsl(giCwbvh8TraceWgsl(true,1,false,16,wave,wpo,true,false,true),partial);
    assert.match(shader,/gi_screen_source_rows/);
    assert.match(shader,/k\.w!=instance\.geometry_record_index/);
    assert.match(shader,/record\.x!=at\|\|record\.y!=row/);
    assert.match(shader,/gi_tr_cluster_orig_tri\(0u,gi_query_limits.z,cluster,primitive\)/);
    assert.match(shader,/gi_watertight_intersect\(tri\.v0,tri\.v1,tri\.v2,setup,span\.x,span\.y\)/);
    assert.match(shader,/if h\.unknown\|\|!h\.accepted\|\|!\(h\.t<originalFar\)\{return originalFar;\}/);
    assert.match(shader,/wg_tr_ctx\[3u\*64u\+lid\]=ord/);
    assert.match(shader,/hit\.t == gi_best_t && winsTie/);
    assert.match(shader,/finalUnresDist <= gi_best_t/);
    assert.match(shader,/initBestT=gi_try_screen_seed\(rayIdx,lid,initBestT\)/);
    assert.match(shader,/gi_cwbvh8_trace_run\(rayIdx, lid, initBestT/);
    assert.doesNotMatch(shader,/gi_rays\[rayIdx\]\.directionFar\.w\s*=/);
    if(wave)assert.match(shader,/fn gi_cwbvh8_trace_continue/);
  }
  assert.throws(()=>giCwbvh8TraceWgsl(false,1,false,16,false,false,true,false,true),/current cached exact closest-ray/);
  assert.match(giCwbvh8TraceWgsl(true,1,false,16,false,false,false,false,true),/gi_try_screen_seed/);
  assert.doesNotMatch(giCwbvh8TraceWgsl(true,1,false,16,false,false,true,false),/gi_screen_candidates/);
});

test("primary screen candidate pins private input and source rows to actual wave0 only",()=>{
  const query=Object.create(GiSceneQuery.prototype);
  const b={size:1024};const candidate={size:16};const rows={size:32};
  const shader={label:"seeded wave0"};
  const pair={wave0:shader,cont:null,multiWave:false,accountsHeaders:false,screenCandidate:true};
  const command={id:11,observeSubmission(){}};const groups=[];const passes=[];
  const pass={setPipeline(pipe){passes.push(pipe)},setBindGroup(){},dispatchWorkgroupsIndirect(){}};
  Object.assign(query,{device:{limits:{maxComputeWorkgroupsPerDimension:65535}},leases:[{valid:true,banks:[b]}],source:{sourceSnapshot:b,records:b},stackDepth:16,maxWaves:8,leafCount:32,retainedStackCertificate:{maxEntries:5},screenCandidateTrace:pair,rasterSpawnRowsCache:rows,observe(){},ensureTopLevelBuilt(){},windEntries(){return[]},exactQueryBindGroup(command,pipeline,index,entries){groups.push(entries);return{}},encodeHitAttributes(){},directories:b,cwbvh8Nodes:b,instanceCwbvh:b,top:b,empty:b,limits:b,cwbvh8Leaves:b,domainBuffer:b});
  assert.equal(query.prepareSharedIndirect(command,1,true,candidate),true);
  assert.throws(()=>query.encode(command,b,b,1,0,0,undefined,b,0,16,undefined,false,{pass,reset:{}},true,false,true,undefined,{size:16}),/no exact prepared producer/);
  query.encode(command,b,b,1,0,0,undefined,b,0,16,undefined,false,{pass,reset:{}},true,false,true,undefined,candidate);
  assert.deepEqual(passes,[shader]);
  assert.deepEqual(groups[0].filter(x=>x.binding===24||x.binding===25),[{binding:24,resource:{buffer:candidate,size:16}},{binding:25,resource:{buffer:rows}}]);
});

import { GI_SCENE_HIT_FACT_BYTES,giCompactFactArenaLayout,giCompactFactArenaFooter,giCompactFactArenaWgsl } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { giCwbvh8LocalMaterialAttributesWgsl,giCwbvh8CompactRasterReplayWgsl } from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { giCompactMaterialArenaLayout,giCompactMaterialArenaFooter,giCompactMaterialArenaWgsl,giSceneMaterialWgsl } from "../../.test-dist/shaders/gi/gi_scene_material.js";

test("compact fact/material arenas have truthful independent strides and immutable capacity footers",()=>{
  for(const capacity of [1,3,64,129,98304,131071])for(const alignment of [4,16,256,512]){
    const l=giCompactFactArenaLayout(capacity,alignment),f=giCompactFactArenaFooter(l);
    assert.equal(GI_SCENE_HIT_FACT_BYTES,80);assert.equal(l.factBytes,capacity*80);
    assert.equal(l.geometricOffset%alignment,0);assert.ok(l.geometricOffset>=l.factBytes);assert.equal(l.geometricBytes,capacity*16);
    assert.equal(l.footerOffset,l.geometricOffset+l.geometricBytes);assert.equal(l.bytes,l.footerOffset+16);
    assert.equal(f[0],capacity);assert.equal(f[1],l.geometricOffset/4);
    for(const extensions of [0,1,capacity]){
      const m=giCompactMaterialArenaLayout(capacity,extensions),mf=giCompactMaterialArenaFooter(m);
      assert.equal(m.baseBytes,capacity*96);assert.equal(m.extensionBytes,extensions*96);assert.equal(m.mapBytes,capacity*4);
      assert.equal(m.bytes,capacity*100+extensions*96+16);assert.deepEqual([...mf.slice(0,3)],[capacity,extensions,m.mapOffset/4]);
    }
  }
  const factWgsl=giCompactFactArenaWgsl("facts",true),matWgsl=giCompactMaterialArenaWgsl("mat",true);
  assert.match(factWgsl,/fn gi_compact_hit_capacity\(\)/);assert.match(factWgsl,/footer\.y!=n-4u-cap\*4u/);
  assert.match(matWgsl,/fn gi_compact_material_extension_valid/);assert.match(matWgsl,/0xfffffffeu/);
});

test("compact trace writes actual80B facts, never binds the old 192B stride",()=>{
  const shader=giCwbvh8TraceWgsl(true,1,false,16,false,false,true,false,false,true);
  assert.match(shader,/gi_hits: array<GiSceneHitFact>/);assert.doesNotMatch(shader,/gi_hits: array<GiSceneHit>/);
  assert.match(shader,/finalUnresDist <= gi_best_t/);assert.match(shader,/hit\.t == gi_best_t && winsTie/);
  const exact=Object.create(GiExactTrace.prototype);Object.assign(exact,{capacity:1,observe(){},pipelines:Array(6).fill({})});
  const query={hasQualifiedZeroAlphaGeometry(){return true},compactFactTraceReady(){return true},encode(...args){assert.equal(args[2].size,80);assert.equal(args[18],true);assert.equal(args[15],false)}};
  exact.traceCompact({},query,{size:48},{size:80},1,{size:16});
});

test("compact local Native material computes original geometry/height and sparse extension output, never full global hit or old legacy status",()=>{
  const p={source:"",outputs:{_eeAuthoredHeight:[0],baseColor:[0,1,2]},inputCount:0,constants:[],outputCount:3,inputs:[],inputPointCounts:[],textureQueries:[],productQueries:[],secondaryExtended:true};
  for(const wpo of [false,true])for(const h of [false,true])for(const demand of [0,2]){
    const geometry=giCwbvh8LocalMaterialAttributesWgsl(1,wpo,h,demand);
    assert.match(geometry,/fn gi_compact_resolve_hit/);assert.match(geometry,/gi_hit_footprint\(/);assert.match(geometry,/frame_vertex_normal_v5/);
    assert.doesNotMatch(geometry,/var<storage[^;]*\bgi_hits:/);if(h)assert.match(geometry,/heightContext=gi_source_height_point_context/);
    if(wpo)assert.match(geometry,/world_wpo_vertex\(/);
    const native=giSceneMaterialWgsl(h?p:{...p,outputs:{baseColor:[0,1,2]}},false,true,geometry);
    assert.match(native,/gi_compact_resolve_hit\(fact,gi_rays\[index\]\)/);
    assert.match(native,/gi_hit_material_secondary\(base,inputs,hit,context\)/);
    assert.match(native,/gi_compact_material_extension_store\(index,ext,gi_secondary_extension\)/);
    assert.doesNotMatch(native,/array<GiSceneHit>|array<GiSceneMaterial>/);
  }
  for(const wpo of [false,true]){
    const seam=giCwbvh8CompactRasterReplayWgsl(1,wpo);
    assert.match(seam,/seam_source_depth_proved/);assert.match(seam,/seam_edge_contains_pixel/);
    assert.match(seam,/gi_compact_fact_store\(id.x,capacity,hit\)/);assert.doesNotMatch(seam,/var<storage[^;]*\bgi_hits:/);
  }
});

test("current compact optical specialization erases unavailable SDF/domain, any-hit/MASK-floor, and work accounting without removing exact structure guards",()=>{
 const spec={distance:false,domain:false,opticalClosest:true,accountWork:false};
 for(const cached of [false,true])for(const solid of [false,true]){
  const src=giCwbvh8TraceWgsl(cached,1,false,8,true,false,solid,false,cached,true,spec);
  assert.doesNotMatch(src.slice(src.indexOf("fn gi_cwbvh8_trace_run")),/gi_distance_empty_prefix|gi_query_domain|if \(anyOpaque\)|floorMode|triTests|workPackN|topSteps =/);
  assert.match(src,/remainingTop -= 1u/);assert.match(src,/remainingBlas-=1u/);
  assert.match(src,/hit\.t == gi_best_t && winsTie/);assert.match(src,/finalUnresDist <= gi_best_t/);
  assert.match(src,/GI_QUERY_UNSUPPORTED/);if(solid)assert.match(src,/gi_spawn_plane_relation/);
 }
 const diagnosis=giCwbvh8TraceWgsl(true,1,false,8,true,false,true,true,false,true,{...spec,accountWork:true,distance:true,domain:true});
 assert.match(diagnosis,/gi_distance_empty_prefix/);assert.match(diagnosis,/gi_query_domain/);assert.match(diagnosis,/triTests\+\+/);
});

test("canonical GI fact handoff validates actual alive ray before stale arena, then source asset/cache/triangle and clears only transient marker",()=>{
 const profile={distance:false,domain:false,opticalClosest:true,accountWork:false,prefilledFacts:true};
 const source=giCwbvh8TraceWgsl(true,1,false,8,true,false,true,false,false,true,profile);
 const begin=source.indexOf("fn gi_try_prefilled_fact"),end=source.indexOf("fn gi_tlas_ascend",begin),helper=source.slice(begin,end);
 assert.ok(helper.indexOf("all(ray.directionFar.xyz==vec3f(0.0))")<helper.indexOf("let f=gi_hits[rayIdx]"));
 assert.match(helper,/inst\.geometry_record_index!=f\.work\.x/);assert.match(helper,/leaf\.directoryBase!=dir\|\|leaf\.row!=row/);
 assert.match(helper,/gi_tr_cluster_orig_tri\(0u,gi_query_limits.z,cluster,local\)!=f.geometry.z/);
 assert.match(helper,/work\.w=f\.work\.w&~0x40000000u/);
 assert.match(source,/work\.y=0x80000000u\|clusterIdx/);
 assert.match(source,/work\.x = gi_instances\[finalBestInst\]\.geometry_record_index/);
 assert.match(source,/if gi_try_prefilled_fact\(rayIdx\)\{return;\}/);
 assert.throws(()=>giCwbvh8TraceWgsl(false,1,false,8,true,false,true,false,false,true,profile),/Prefilled facts require/);
});

import {giCompactMaterialPacketLayout,giCompactMaterialPacketClassifyWgsl} from '../../.test-dist/shaders/gi/gi_scene_material.js';
import {giCompactExpandedRouteWords} from '../../.test-dist/render/gi/GiSceneMaterials.js';
test('material packet arena is O(N + route packet count), contains every lane once and respects worst case per member',()=>{
 for(const routes of [2,4,8])for(const n of [1,31,32,33,255,256,257,98304,220159]){
  const layout=giCompactMaterialPacketLayout(n,routes);
  assert.equal(layout.capacity,Math.ceil(n/256)*256);
  assert.equal(layout.payloadBytes,4*layout.capacity+8*routes*layout.packetCapacity);
  assert.equal(layout.argsBytes,routes*16);assert.equal(layout.classifyArgsBytes,16);
  for(const uniform of [true,false]){
   const totals=Array(routes).fill(0),seen=new Set();
   for(let g=0;g<layout.groups;g++){
    const lanes=Array.from({length:routes},()=>[]);
    for(let i=g*256;i<Math.min(n,g*256+256);i++)if(i%7!==6)lanes[uniform?0:((i*13)^(i>>>4))%routes].push(i);
    let start=g*256;
    for(let r=0;r<routes;r++){
     for(let j=0;j<lanes[r].length;j+=32){const packet=lanes[r].slice(j,j+32);assert.ok(packet.length>0&&packet.length<=32);assert.ok(start+packet.length<=Math.min(layout.capacity,(g+1)*256));start+=packet.length;totals[r]++;for(const i of packet){assert.ok(!seen.has(i));seen.add(i);}}
    }
   }
   assert.equal(seen.size,n-Math.floor(n/7));assert.ok(totals.every(v=>v<=layout.packetCapacity));
  }
  const shader=giCompactMaterialPacketClassifyWgsl(routes);
  assert.match(shader,/gi_classify_dispatch\[0\]=\(gi_input_dispatch\[0\]\+7u\)\/8u/);
  assert.match(shader,/atomicAdd\(&gi_dispatch\[lid\*4u\],packets\)/);
  assert.match(shader,/gi_compact_fact_vec\(index\*20u\)/);
 }
});
test('frozen expanded material membership preserves missing/unknown and linked original members',()=>{
 const directory=Uint32Array.of(1,0,2,0,1,0,0x80000005,0,0,0,1,0);
 const routes=[{bases:Uint32Array.of(0,0xffffffff,10,0xffffffff,0xffffffff,20,0,0xffffffff,1,0xffffffff,0xffffffff,0xffffffff),members:2},{bases:Uint32Array.of(0xffffffff,30,0xffffffff,0xffffffff,0xffffffff,0xffffffff),members:1}];
 assert.deepEqual(Array.from(giCompactExpandedRouteWords(directory,routes)),[0,2,1,0x80000005,0x80000002,0x80000002]);
});
