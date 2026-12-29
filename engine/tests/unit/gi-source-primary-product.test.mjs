import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read=(p)=>fs.readFileSync(new URL('../../src/'+p,import.meta.url),'utf8');
const primary=read('render/gi/GiSourcePrimary.ts');
const screen=read('render/gi/GiScreenProbes.ts');
const world=read('render/gi/GiSurfaceCache.ts');
const s=read('shaders/gi/gi_screen_probe.ts');
const w=read('shaders/gi/gi_surface_cache_cwbvh8.ts');
test('same physical original GI ray, all positive allowed sources and real shadow separation',()=>{
 for(const code of [s,w]){
  assert.match(code,/curTMin = select\(0\.004, 0\.0005, stepIsWallCheck\)/);
  assert.match(code,/GiSceneRay\(vec4f\(curRo,curTMin\),vec4f\(curRd,curTMax\),vec4u\(4u,11u,bitcast<u32>\(-1\.0\),0u\)\)/);
 }
 assert.match(s,/var curTMax = 512\.0/);
 assert.match(w,/var curTMax = ray.tMax/);
 assert.match(w,/if step==0u&&rayKind==0u/);
});
test('canonical actual raw GI query owns one traversal; facts and real origin are published in the same dispatch',()=>{
 assert.doesNotMatch(primary,/query\.encode\(|rayConversion|encodeGiSourcePrimary/);
 const core=read("shaders/gi/gi_cwbvh8.ts");
 assert.match(core,/let exact=gi_watertight_intersect\(v0,p1,p2,localSetup/);
 assert.match(core,/origTri>=best.originalPrimitive/);
 assert.match(core,/f.surface=vec4f\(bitcast<f32>\(q.key.x\),q.barycentric,f32\(q.front\)\)/);
 for(const code of [s,w]){
   assert.match(code,/let q=rfr_trace_with_alpha_candidate\(curRo,curRd,curTMin,curTMax/);
   assert.match(code,/fact=gi_rfr_canonical_fact\(q\)/);
   assert.match(code,/gi_compact_fact_store_raw\(/);
   assert.doesNotMatch(code,/gi_compact_hit_to_rfr/);
 }
 for(const host of [screen,world]){
  assert.match(host,/sourcePrimary&&sourcePrimaryCore&&sourcePrimaryG0/);
  assert.match(host,/pass.setPipeline\(sourcePrimary.follow\)/);
  assert.doesNotMatch(host,/encodeGiSourcePrimary/);
  assert.match(host,/primaryFacts:sourceScratch\.facts,primaryRays:sourceScratch\.rays/);
  assert.match(host,/else if\(alphaPlan!==null\)alphaPlan\.encode/);
 }
 assert.match(primary,/hasQualifiedZeroAlphaGeometry\(command\)/);
});
