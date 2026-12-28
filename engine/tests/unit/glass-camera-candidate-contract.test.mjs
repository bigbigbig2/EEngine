import test from "node:test";
import assert from "node:assert/strict";
import {GLASS_SECONDARY_SEED,GLASS_SECONDARY_SEED_CANDIDATE} from "../../.test-dist/shaders/lighting/glass_secondary_transport.js";

test("Glass current winner is only a primitive hint; original camera ray remains identical",()=>{
 const original=GLASS_SECONDARY_SEED, candidate=GLASS_SECONDARY_SEED_CANDIDATE;
 const line=/rays\[i\]=GiSceneRay\([^\n]*\);/;
 assert.equal(candidate.match(line)?.[0],original.match(line)?.[0]);
 assert.match(candidate,/candidates\[i\]=vec4u\(0u\);/);
 assert.match(candidate,/view_geometry_key_decode\(textureLoad\(gbuf,vec2i\(p\),0\).zw\)/);
 assert.match(candidate,/let wanted=vec3u\(product,eengine_instance_geometry_generation\(instance\),cluster.cluster_id\)/);
 assert.match(candidate,/k.w!=instance.geometry_record_index/);
 assert.match(candidate,/row.w==0xffffffffu/);
 assert.match(candidate,/return vec4u\(ordinal,row.x,row.y,key.primitive\+1u\)/);
 assert.match(candidate,/candidates\[i\]=glass_screen_candidate\(p\)/);
 assert.doesNotMatch(original,/candidates\[i\]/);
 assert.doesNotMatch(candidate,/gi_hits\[/);
});
