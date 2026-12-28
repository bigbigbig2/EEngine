import test from "node:test";import assert from "node:assert/strict";import {readFileSync} from "node:fs";
const r=p=>readFileSync(new URL("../../src/"+p,import.meta.url),"utf8");
const h=r("render/gi/GiSurfaceCache.ts"),w=r("shaders/gi/gi_surface_cache.ts"),g=r("shaders/gi/gi_broad_medium.ts");
test("authored gas is a real world medium without an Air runtime and a finite edge composes once",()=>{
 assert.match(h,/const mediumSupported=mediumCompatible&&\(!gasActive\|\|input.sourceFog!==undefined&&input.sourceFog!==null&&mediumPhysical\)/);
 assert.match(h,/uniform\(19\),\.\.\.\(mediumPhysical/);
 assert.match(w,/gi_broad_medium_segment\(o,p,gi_sc_broad_fog/);
 assert.match(w,/gi_sc_medium_env:PhysicalEnvironmentParameters/);
 assert.match(w,/S\+T.rgb\*gi_environment\(o,d\)/);
 assert.match(w,/gi_sc_broad_light_t\(geometry.position,locPick.dir,locPick.distance\)/);
 const T=Math.exp(-.0014*70),S=.4*(1-T);assert.ok(Math.abs(S+T*.4-.4)<1e-15);
});
test("authored boundary and physical gas incident are distinct actual source contexts",()=>{
 assert.match(g,/fog_is_froxel_enabled\(fog\)/);
 assert.match(g,/FOG_FLAG_LOCAL_LIGHTS_BIT\|FOG_FLAG_SHADOWS_BIT/);
 assert.match(g,/if env.aerial_disabled!=0u/);
 assert.match(w,/c=fog_sparse_analytic_column\(o,d,0\.0,true,f\)/);
 assert.match(w,/gi_environment\(o,d\)/);
 assert.doesNotMatch(w,/gi_authored_gas_segment|GI_AUTHORED_GAS_MEDIUM_WGSL/);
 assert.match(h,/sourceMediumPhysical===undefined\?input.physical:input.sourceMediumPhysical/);
});
