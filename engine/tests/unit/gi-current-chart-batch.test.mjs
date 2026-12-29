import test from "node:test";
import assert from "node:assert/strict";
import {GI_SURFACE_CACHE_LOOKUP_WGSL,GI_SURFACE_CACHE_BASE_WORDS} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import {GI_F90_COMPACT_WGSL,GI_F90_ARGS_WGSL,GI_F90_PRIMARY_PROOF_WGSL,GI_F90_APPLY_WGSL} from "../../.test-dist/shaders/gi/gi_source_exact_fallback.js";

test("retired strict incident sidecar has no producer or read path in current cache",()=>{
 const text=GI_SURFACE_CACHE_LOOKUP_WGSL;
 assert.equal(GI_SURFACE_CACHE_BASE_WORDS,19);
 assert.doesNotMatch(text,/gi_surface_cache_current_chart_indirect|gi_surface_cache_source_incident_raw|GI_SC_STRICT_INCIDENT/);
});
test("GI combined mark preserves original domain and one common actual queue",()=>{
 assert.match(GI_F90_COMPACT_WGSL,/atomicAdd\(&receipt\[72u\],1u\)/);
 assert.match(GI_F90_ARGS_WGSL,/demand=receipt\[72u\]/);
 for(const code of [GI_F90_PRIMARY_PROOF_WGSL,GI_F90_APPLY_WGSL]){
  assert.match(code,/\(map.x>>31u\)!=cfg.z/);
  assert.match(code,/originalIndex=map.x&0x7fffffffu/);
 }
});

test("GI typed deferred source preserves true primary identity in exact proof",()=>{
 assert.match(GI_F90_COMPACT_WGSL,/deferred=hits\[i\]\.surf\.w==/);
 assert.match(GI_F90_COMPACT_WGSL,/boundary\|\|deferred/);
 assert.match(GI_F90_PRIMARY_PROOF_WGSL,/deferredIdentity=!deferred\|\|\(h.identity.y==originalHits\[originalIndex\].surf.x&&primitiveOK\)/);
});
