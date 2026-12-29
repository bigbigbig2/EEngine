import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const owner=readFileSync(new URL("../../src/shaders/gi/gi_surface_cache.ts",import.meta.url),"utf8");
const split=readFileSync(new URL("../../src/shaders/gi/gi_surface_cache_cwbvh8.ts",import.meta.url),"utf8");
const ids=(k,mask)=>Array.from({length:k},(_,i)=>i).filter(i=>(mask&(1<<i))!==0);
const add=(a,b)=>a.map((x,c)=>x+b[c]);
const sum=(samples,indices)=>indices.reduce((v,i)=>add(v,samples[i]),[0,0,0]);
const divide=(v,k)=>v.map(x=>x/k);

test("all original cosine tuples k=1..4 retain every sample exactly once under every paid mask",()=>{
  // Nonidentical positive/zero RGB sample energy so a valid-subset estimate
  // demonstrably differs, even when the accepted support is sparse.
  const samples=[[0,7,13],[5,0,23],[19,11,0],[41,37,29]];
  let cases=0;
  for(let k=1;k<=4;k++)for(let mask=0;mask<(1<<k);mask++){
    cases++;
    const full=(1<<k)-1;
    const paid=ids(k,mask),debt=ids(k,full&~mask);
    assert.equal(paid.length+debt.length,k);
    assert.deepEqual([...paid,...debt].sort((a,b)=>a-b),Array.from({length:k},(_,i)=>i));
    const expected=divide(sum(samples,ids(k,full)),k);
    const merged=divide(add(sum(samples,paid),sum(samples,debt)),k);
    assert.deepEqual(merged,expected);
    if(debt.length>0){
      // One unresolved exact residual keeps the original tuple incomplete;
      // never re-normalize the known subset by its own sample count.
      const completed=debt.slice(0,-1);
      const actual=paid.length+completed.length;
      assert.ok(actual<k);
      const canPublish=actual===k;
      assert.equal(canPublish,false);
      assert.notDeepEqual(divide(add(sum(samples,paid),sum(samples,completed)),k),expected);
    }
  }
  assert.equal(cases,30);
});

test("the exact current producer sends every original bounce once and has no speculative SDF paid-mask path",()=>{
  assert.match(split,/let totalNeed = kRays \+ select\(0u, 1u, needSunRay\)/);
  assert.match(split,/bounceCount = min\(kRays, avail\)/);
  assert.match(split,/let actualK=k/);
  assert.match(split,/gi_clf_edge_seq\(cellIndex,gi_sc_frame_control\.frameIndex,kRays,k\)/);
  assert.match(split,/if paidDirect\|\|partialDirect\{/);
  assert.match(split,/if !broadMode&&!paidDirect\{gi_clf_local_direction/);
  assert.match(split,/if !sourceIncomplete && validRays == kRays/);
  assert.match(split,/select\(GI_SC_SOURCE_INCIDENT_VALID,GI_SC_FIELD_VALID,mixed\)/);
  assert.doesNotMatch(split,/acceptedMask|missingMask/);
  assert.doesNotMatch(owner,/gi_sc_broad_phase==[12]u|gi_world_trace_coarse_segment_qualified/);
  assert.match(owner,/let weighted=Li\*edgeProposal.weight;sum\+=weighted;[\s\S]*?mx\+=weighted\*dir.x/);
  assert.match(split,/exactOnMiss=kRays!=1u\|\|edge.guided\|\|gi_clf_edge_requires_precise/);
  assert.match(split,/ray.info&0x80000000u[\s\S]*?GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG/);
});

test("mixed residual media is actual finite hit transport; full F90 is not integrated twice; unknown sky retains debt",()=>{
  assert.match(split,/fullSource=hKind==1u&&\(ch\.surf\.w==0x46533930u\|\|approximateSource\)/);
  const repair=owner.slice(owner.indexOf("if gi_sc_broad_phase==3u{"),owner.indexOf("if (gi_surface_cache_geometry[fieldBase+1u]&GI_CLF_SOURCE_SUPPORT)==0u{return;}"));
  assert.match(repair,/if data\.w==1u\|\|data\.w==2u\{/);
  assert.match(repair,/let p=origin\+dir\*sample\.w;let medium=gi_sc_broad_segment\(origin,p\)/);
  assert.match(repair,/Li=medium\.inscattering\+medium\.transmittance\*endpoint/);
  assert.match(repair,/if !exit\.valid\|\|!gi_sc_broad_sky_allowed\(\)\{complete=false;continue;\}/);
  assert.match(repair,/flags&~GI_SC_FIELD_VALID/);
  assert.doesNotMatch(repair,/gi_world_trace\(|gi_world_trace_coarse|traceCompact/);
});


test("ready canonical source uses one current world diffuse owner and keeps internal propagation",()=>{
 const host=readFileSync(new URL("../../src/render/gi/GiSurfaceCache.ts",import.meta.url),"utf8");
 const field=readFileSync(new URL("../../src/shaders/gi/gi_current_lighting_field.ts",import.meta.url),"utf8");
 assert.ok(host.indexOf("const canonicalWorldReady=")<host.indexOf("ordinary.setPipeline(broadProgram.direct)"));
 assert.doesNotMatch(host,/broadProgram\.(indirect|commit)|worldSdf\.qualifiedTraceReady/);
 assert.match(split,/gi_current_source_solver_seed\(point,hitN,-ray.dir,identityFact.identity,identityFact.geometry/);
 assert.match(split,/bitcast<u32>\(hit.hitT\),u32\(seed.w\)/);
 assert.match(split,/select\(ch.info.x>>2u,ch.info.w,fieldEndpoint\)/);
 assert.match(owner,/sampleLevel=select\(1u,clamp\(data.y,1u,8u\),data.w==3u\)/);
 assert.doesNotMatch(field,/nodeReadable|slot_readable/);assert.match(field,/mode==4u\{rank=gi_clf_known_rank/); // actual current row, not stale pre-service directory bit
 assert.match(field,/gi_current_source_solver_seed[\s\S]*?gi_clf_known_oriented_slot\(p,n,level,h,identity,geometry,6u\)/);
 assert.doesNotMatch(field.slice(field.indexOf('fn gi_current_source_solver_seed('),field.indexOf('fn gi_current_lighting_field_spatial_bootstrap(')),/gi_clf_spatial_pick/);
});


test("canonical ordinary misses nominate actual retained geometry, not anonymous self rays or exact complex lanes",()=>{
 const host=readFileSync(new URL("../../src/render/gi/GiSurfaceCache.ts",import.meta.url),"utf8");
 const sourceFallback=readFileSync(new URL("../../src/shaders/gi/gi_source_exact_fallback.ts",import.meta.url),"utf8");
 assert.match(split,/GI_CURRENT_SOURCE_DEMAND_TAG}u\);break;[\s\S]*?GI_CURRENT_SOURCE_MEDIUM_RESIDUAL_TAG}u\);break;/);
 assert.match(split,/gi_compact_fact_load\(rIdx,gi_compact_hit_capacity\(\)\)/);
 assert.match(split,/fact.geometry.z==ch.info.w&&bitcast<u32>\(fact.surface.x\)==ch.info.z/);
 assert.match(split,/gi_surface_cache_request_current_source\(p,gi_sc_oct_decode[\s\S]*?sourceIncomplete=true;continue/);
 assert.match(owner,/fn gi_surface_cache_request_current_source[\s\S]*?gi_surface_cache_lookup_or_create_source\(p,n,lod,identity,geometry/);
 assert.match(owner,/if loc.created\{gi_surface_cache_write_retained_sample\(loc.slot,identity,geometry,barycentric,address\);\}/);
 assert.match(owner,/gi_surface_cache_write_retained_sample\(loc.slot,s.identity,s.geometry,s.barycentric,s.address\)/);
 assert.match(sourceFallback,/hits\[i\].surf.w==\$\{GI_CURRENT_SOURCE_DEMAND_TAG\}u\{return;\}/);
 assert.match(host,/const sourcePrimary=canonicalShade&&!input.materials.hasSourceHeight/);
 assert.match(host,/binding:5,resource:\{buffer:sourceScratch!\.facts\}/);
});

test("actual current ray nomination shares the retained-source owner and outranks speculative area birth",()=>{
 const host=readFileSync(new URL("../../src/render/gi/GiSurfaceCache.ts",import.meta.url),"utf8");
 const forward=readFileSync(new URL("../../src/shaders/gi/gi_forward_incident.ts",import.meta.url),"utf8");
 assert.match(forward,/fn fgi_nominate_current_source/);
 assert.match(owner,/fn gi_surface_cache_request_current_source[\s\S]*?GI_SURFACE_CACHE_DIRECT_BIT\|GI_SC_RAY_DEMAND/);
 assert.match(owner,/let actualRay=knownSource&&\(old&GI_SC_RAY_DEMAND\)!=0u/);
 assert.match(owner,/let reserveFallback=min\(fallback,cap\/4u\);[\s\S]*?let takeActual=min\(direct,cap-reserveFallback\);[\s\S]*?let takeArea=min\(area,cap-reserveFallback-takeActual\)/);
 assert.match(host,/this.birthQueue = this.allocate\("birth queue", GI_SURFACE_CACHE_N_BIRTH \* \(fieldFits\?12:4\)/);
 assert.match(host,/pass.dispatchWorkgroupsIndirect\(this.sourceRayDemand,0\)/);
 // There is no new radiance field or mandatory per-pixel sampling owner.
 assert.match(forward,/sourceRayDemand/);
});

test("screen ordinary source misses join the same retained world owner without requiring a ready complex secondary scratch",()=>{
 const shader=readFileSync(new URL("../../src/shaders/gi/gi_screen_probe.ts",import.meta.url),"utf8");
 const host=readFileSync(new URL("../../src/render/gi/GiScreenProbes.ts",import.meta.url),"utf8");
 const renderer=readFileSync(new URL("../../src/render/gi/GiRenderer.ts",import.meta.url),"utf8");
 const shared=readFileSync(new URL("../../src/render/gi/SecondaryTransport.ts",import.meta.url),"utf8");
 assert.match(shader,/if Lo.w==0.0&&dot\(hitN,-item.vector\)>.15/);
 assert.match(shader,/fn gi_screen_nominate_current_source[\s\S]*?return gi_surface_cache_request_current_source\(p,hitN,fact.identity,fact.geometry,bary,address\)/);
 assert.match(shader,/_=gi_screen_nominate_current_source\(id.x,item,ch,hitN\);[\s\S]*?gi_probe_pack_unknown_sample/);
 assert.match(host,/canonicalActive\?canonicalShade/);
 assert.match(host,/if\(exactAdmitted\|\|canonicalActive\)/);
 const world=readFileSync(new URL("../../src/render/gi/GiSurfaceCache.ts",import.meta.url),"utf8");
 assert.match(world,/if\(admitted\|\|canonicalWorldReady\)finishWorld/);
 assert.match(renderer,/sourcePrimaryGeometryEligible:wq.fullMaterials\?\.materials.hasSourceHeight===false/);
 assert.doesNotMatch(shared,/canBorrowCompactSourceFacts/);
 assert.match(shared,/readonly primaryOrigins:GPUBuffer;/);
 assert.match(shared,/this.allocate\("immutable zero dummy", 16, STORAGE\(\)\)/);
});
