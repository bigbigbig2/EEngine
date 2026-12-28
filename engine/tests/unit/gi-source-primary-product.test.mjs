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
 assert.match(primary,/s\.origin,0\.004/);
 assert.match(primary,/s\.last/);
 assert.match(primary,/512\.0/);
 assert.match(primary,/vec4u\(4u,11u,bitcast<u32>\(-1\.0\),0u\)/);
 assert.match(primary,/\(s\.owner&3u\)==0u/);
 assert.match(s,/curTMin = select\(0\.004, 0\.0005, stepIsWallCheck\)/);
 assert.match(w,/curTMin = select\(0\.004, 0\.0005, stepIsWallCheck\)/);
});
test('canonical first owns exactly one source traversal; ordinary follow-up consumes fact',()=>{
 assert.match(primary,/query\.encode\(command,rays,facts/);
 assert.match(s,/if step==0u\{let fact=gi_compact_fact_load\(workIndex,gi_compact_hit_capacity\(\)\);hit=gi_compact_hit_to_rfr\(fact,curRd\);\}else\{hit=rfr_trace_ray/);
 assert.match(w,/if step==0u&&rayKind==0u\{let fact=gi_compact_fact_load\(origIdx,gi_compact_hit_capacity\(\)\);hit=gi_compact_hit_to_rfr\(fact,curRd\);\}else\{hit=rfr_trace_ray/);
 for(const host of [screen,world]){
  assert.match(host,/sourcePrimary&&sourcePrimaryCore&&sourcePrimaryG0/);
  assert.match(host,/encodeGiSourcePrimary\(/);
  assert.match(host,/primaryFacts:sourceScratch\.facts,primaryRays:sourceScratch\.rays/);
  assert.match(host,/else if\(alphaPlan!==null\)alphaPlan\.encode/);
 }
 assert.match(primary,/hasQualifiedZeroAlphaGeometry\(command\)/);
});
