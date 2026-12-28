import test from "node:test";
import assert from "node:assert/strict";
import {GI_SURFACE_CACHE_LOOKUP_WGSL} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import {GI_F90_COMPACT_WGSL,GI_F90_ARGS_WGSL,GI_F90_PRIMARY_PROOF_WGSL,GI_F90_APPLY_WGSL} from "../../.test-dist/shaders/gi/gi_source_exact_fallback.js";

test("GI chart witness cannot promote spatial reconstruction to exact",()=>{
 const text=GI_SURFACE_CACHE_LOOKUP_WGSL;
 const part=text.slice(text.indexOf("fn gi_surface_cache_current_chart_indirect("),text.indexOf("fn gi_surface_cache_write_identity("));
 assert.match(part,/length\(g.position-p\)<=1e-6/);
 assert.match(part,/life&GI_SC_STRICT_INCIDENT\)!=0u/);
 assert.match(part,/return vec4f\(ind.xyz,1.0\)/);
 assert.match(part,/gi_surface_cache_source_matches\(slot,identity,geometry,lease\)/);
 assert.match(part,/min\(wa,min\(wb,wc\)\)<0.0/);
 assert.match(part,/return vec4f\(incoming,2.0\)/);
});
test("GI combined mark preserves original domain and one common actual queue",()=>{
 assert.match(GI_F90_COMPACT_WGSL,/atomicAdd\(&receipt\[72u\],1u\)/);
 assert.match(GI_F90_ARGS_WGSL,/demand=receipt\[72u\]/);
 for(const code of [GI_F90_PRIMARY_PROOF_WGSL,GI_F90_APPLY_WGSL]){
  assert.match(code,/\(map.x>>31u\)!=cfg.z/);
  assert.match(code,/originalIndex=map.x&0x7fffffffu/);
 }
});

test("GI raw recursive tuple never certifies external strict incident",()=>{
 const text=GI_SURFACE_CACHE_LOOKUP_WGSL;
 const observe=text.slice(text.indexOf("fn gi_surface_cache_observe_source_incident("),text.indexOf("const GI_SC_SERVICE_BASE"));
 assert.match(observe,/atomicAnd\(&gi_surface_cache_life\[slot\],~GI_SC_STRICT_INCIDENT\)/);
 assert.match(observe,/gi_surface_cache_source_incident_raw\(slot\)/);
 assert.doesNotMatch(observe,/atomicOr\([^\n]+GI_SC_STRICT_INCIDENT/);
});
test("GI typed deferred source preserves true primary identity in exact proof",()=>{
 assert.match(GI_F90_COMPACT_WGSL,/deferred=hits\[i\]\.surf\.w==/);
 assert.match(GI_F90_COMPACT_WGSL,/boundary\|\|deferred/);
 assert.match(GI_F90_PRIMARY_PROOF_WGSL,/deferredIdentity=!deferred\|\|\(h.identity.y==originalHits\[originalIndex\].surf.x&&primitiveOK\)/);
});
