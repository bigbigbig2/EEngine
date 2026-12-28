import test from "node:test";
import assert from "node:assert/strict";
import {reflExactTransportSeedWgsl,REFL_SCREEN_CANDIDATE_BYTES} from "../../.test-dist/shaders/sssr/refl_hit_light.js";
import {reflShadeExactTransportWgsl} from "../../.test-dist/shaders/sssr/sssr_intersect.js";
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
