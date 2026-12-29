import test from "node:test";
import assert from "node:assert/strict";
import {reflExactTransportSeedWgsl,REFL_SCREEN_CANDIDATE_BYTES} from "../../.test-dist/shaders/sssr/refl_hit_light.js";
import {reflShadeExactTransportWgsl,reflSharedPrimaryReceiptWgsl} from "../../.test-dist/shaders/sssr/sssr_intersect.js";
import {GLASS_SECONDARY_APPLY,GLASS_SECONDARY_APPLY_HISTORY} from "../../.test-dist/shaders/lighting/glass_secondary_transport.js";

test("screen hint only allocates actual 16-byte private candidate on certified route",()=>{
 assert.equal(REFL_SCREEN_CANDIDATE_BYTES,16);
 assert.throws(()=>reflExactTransportSeedWgsl(false,true),/certified/);
 assert.doesNotMatch(reflExactTransportSeedWgsl(true),/binding\(19\) var<storage,read_write> screen_candidates/);
 const actual=reflExactTransportSeedWgsl(true,true);
 assert.match(actual,/binding\(19\) var<storage,read_write> screen_candidates/);
 assert.match(actual,/c.kind!=REFL_SPAWN_EXACT_LEAF\|\|c.alphaTested/);
 assert.match(actual,/screen_candidates\[local_i\]=vec4u\(0u\)/);
 assert.match(actual,/c.ordinal,c.rules.y>>5u,c.rules.w>>7u,\(c.rules.w&127u\)\+1u/);
 assert.match(actual,/vec4f\(direction, 512.0\)/,"candidate itself never shortens the true ray domain");
});
test("current provisional incident remains explicitly separate from exact and legacy reference",()=>{
 const r=reflShadeExactTransportWgsl();
 assert.match(r,/outgoing\[i\].w!=2.0&&outgoing\[i\].w!=3.0/);
 assert.match(r,/else if provisional\{atomicAdd\(&medium_counts\[400u\],1u\);\}/);
 assert.match(r,/select\(3u,4u,provisional\)/);
 for(const g of [GLASS_SECONDARY_APPLY,GLASS_SECONDARY_APPLY_HISTORY]){
  assert.match(g,/li.w!=2.0&&li.w!=3.0/);
  assert.match(g,/if provisional\{atomicAdd\(&pending\[4\],1u\);\}/);
  assert.match(g,/glass_history_resolve\(p,li,!provisional\)/);
  assert.match(g,/if provisional\{signal=vec4f\(0.0,0.0,0.0,1.0\);\}/);
 }
});


test("shared first ray is reusable; final reflection consumes its exact only retained endpoint",()=>{
 for(const compact of [false,true]){
  const s=reflSharedPrimaryReceiptWgsl(compact);
  assert.match(s,/receipt\[2u\*i\]=vec4u\(hit.identity.x,hit.identity.y,bitcast<u32>\(hit.surface.x\),0u\)/);
  assert.match(s,/point=ray.originNear.xyz\+ray.directionFar.xyz\*hit.surface.x/);
  assert.match(s,/select\(ray.directionFar.xyz,point,hit.identity.x==1u\),ray.directionFar.w/);
 }
 const s=reflShadeExactTransportWgsl(true,true,true,true);assert.doesNotMatch(s,/var<storage,read> rays:/);assert.doesNotMatch(s,/marker==0x80000000u/);
 assert.match(s,/let p=endpoint.xyz/);assert.match(s,/sky=true;distance=endpoint.w/);
});
