import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {giForwardCurrentFieldOwnerWgsl} from "../../.test-dist/shaders/gi/gi_forward_incident.js";

test("canonical outgoing consumes the actual paid medium segment rather than re-integrating an SDF proxy",()=>{
 const host=readFileSync(new URL("../../src/render/gi/SecondaryTransport.ts",import.meta.url),"utf8");
 const publication=readFileSync(new URL("../../src/render/environment/PhysicalEnvironmentState.ts",import.meta.url),"utf8");
 const code=giForwardCurrentFieldOwnerWgsl(true,true,true,false);
 assert.match(publication,/snapshot\.source === "physical" && snapshot\.aerialPerspectiveEnabled/);
 const service=host.slice(host.indexOf("const service ="));
 assert.ok(service.indexOf("mediumSegment(rays,s.hits,args,map,sharedPass)")<service.indexOf("runCurrentField(field,rays,s.hits,s.exactMaterials,args,map)"));
 assert.match(code,/let tag=fgi_sky_source\(index\).z;if tag!=1.0&&tag!=2.0\{return true;\}/);
 assert.match(code,/priorLocal.rgb\+priorBeta.rgb\*response.rgb/);
 assert.match(code,/fgi_set_state_x\(index,2u\)/);
 assert.doesNotMatch(code,/gi_broad_medium|fog_eval_analytic_height_raw|gi_world_trace_coarse_qualified/);
});
