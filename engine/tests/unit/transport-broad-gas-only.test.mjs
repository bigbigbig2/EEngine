import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {giSecondaryBroadTraceWgsl} from "../../.test-dist/shaders/gi/gi_secondary_broad_trace.js";

test("actual authored sky + physical gas removes Air segment binding without dropping physical incident",()=>{
 const host=readFileSync(new URL("../../src/render/gi/SecondaryTransport.ts",import.meta.url),"utf8");
 const publication=readFileSync(new URL("../../src/render/environment/PhysicalEnvironmentState.ts",import.meta.url),"utf8");
 const code=giSecondaryBroadTraceWgsl(true,"gas",true,true);
 assert.match(publication,/snapshot\.source === "physical" && snapshot\.aerialPerspectiveEnabled/);
 assert.match(host,/input\.environmentSource==="authored"\?"gas":"fog"/);
 assert.match(host,/broadMode!=="gas"\?\[\{binding:4/);
 assert.match(code,/if broadEnv\.aerial_disabled==0u\{return bad;\}/);
 assert.match(code,/fog_eval_analytic_height_raw\(o,delta\/distance,0\.0,distance/);
 assert.doesNotMatch(code,/@group\(3\) @binding\(4\) var broadMulti/);
 assert.match(code,/if !m\.valid\{owe\(lane\);return;\}L=m\.inscattering\+m\.transmittance\*L/);
 assert.match(code,/let color=local\.rgb\+beta\.rgb\*L/);
 assert.match(code,/paths\[base\]\.x=2u/);
});
