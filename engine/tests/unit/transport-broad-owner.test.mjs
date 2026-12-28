import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {giScreenProbeBroadWorldWgsl,GI_SCREEN_PROBE_BROAD_FINALIZE_WGSL} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import {giSecondaryBroadTraceWgsl,GI_SECONDARY_LOCAL_BROAD_ARGS_WGSL} from "../../.test-dist/shaders/gi/gi_secondary_broad_trace.js";
import {giForwardSecondarySeedWgsl} from "../../.test-dist/shaders/gi/gi_forward_secondary.js";
import {giCurrentLightingFieldWgsl} from "../../.test-dist/shaders/gi/gi_current_lighting_field.js";

test("ordinary screen GI replaces actual expensive world miss work and leaves the opposite screen-hit queue intact",()=>{
 const s=giScreenProbeBroadWorldWgsl("fog");
 assert.match(s,/gi_world_trace_coarse_qualified\(item.point,item.vector/);
 assert.match(s,/gi_broad_uncertain_clear\(item.point/);
 assert.match(s,/gi_broad_medium\(item.point,item.point\+item.vector\*hit.t\)/);
 assert.match(s,/if !source.valid\{append_broad_fallback\(item\);return;\}/);
 assert.match(s,/raySamples\[item.rayIndex\]=gi_probe_pack_ray_sample/);
 assert.match(GI_SCREEN_PROBE_BROAD_FINALIZE_WGSL,/counts\[0\]=owed;counts\[3\]=original/);
 assert.doesNotMatch(GI_SCREEN_PROBE_BROAD_FINALIZE_WGSL,/args\[4\]=/);
});

test("local exact interface and broad current continuation select independent world and Native work",()=>{
 const s=giSecondaryBroadTraceWgsl(true,"fog",true,true);
 assert.match(s,/if route==1u\{atomicAdd\(&selected\[3\],1u\);material_owed\(lane\);return;\}/);
 assert.match(s,/header.x!=0u\|\|header.z!=1u/);
 assert.match(s,/p.w>=.25&&beta.w==1.0/);
 assert.match(s,/outgoing\[i\]=vec4f\(color,3.0\)/);
 assert.match(s,/paths\[base\].x=2u/);
 assert.match(GI_SECONDARY_LOCAL_BROAD_ARGS_WGSL,/let n=world\[0\];let m=materials\[0\]/);
 assert.match(GI_SECONDARY_LOCAL_BROAD_ARGS_WGSL,/materialArgs\[3\]=m/);
 const source=readFileSync(new URL("../../src/render/gi/SecondaryTransport.ts",import.meta.url),"utf8");
 assert.match(source,/s.exact.traceCompact\(command,input.query,rays,s.hits,input.count,exactArgs,16,dielectric,undefined,sharedPass,false,selected\)/);
 assert.match(source,/usedBroad\?materialArgs!:args/);
 assert.match(source,/const broadArgs = aux\.broadArgs;/);
 assert.match(source,/const materialArgs = routeLocal \? aux\.broadMaterialArgs : broadArgs;/);
 assert.doesNotMatch(source,/broadArgs\s*=\s*terminalEvents\?\.ordinaryArgs/);
 assert.doesNotMatch(source,/materialArgs\s*=\s*routeLocal\s*\?\s*terminalEvents\?\.complexArgs/);
 const seed=giForwardSecondarySeedWgsl(true,true,true,true,true,false,"all",true,true,false);
 assert.match(seed,/vec4f\(point,next.cone\)/);
 assert.match(seed,/let cone=select\(select\(rawAlpha,0.0,delta\),1.0,chooseDiffuse&&!glossy\)/);
});

test("spatial scene field uses one complete current support walk, never a colliding hash-slot winner or repeated interpolation lookups",()=>{
 const s=giCurrentLightingFieldWgsl("actual");
 const a=s.indexOf("fn gi_scene_surface_lookup("),b=s.indexOf("// Internal iterative field producer",a);
 const body=s.slice(a,b);
 assert.match(body,/gi_clf_spatial_pick\(p,n,n,footprint,h,level,1u\)/);
 assert.doesNotMatch(body,/for\(var |gi_clf_spatial_slot|gi_clf_spatial_current_slot/);
 assert.match(s,/entry=actual\[links\+node\];examined\+\+/);
 assert.match(s,/if node>=2u\*GI_CLF_CAPACITY\|\|examined>=64u\{return gi_clf_empty_pick\(\);\}/);
 assert.match(s,/!gi_clf_spatial_same_source\(out.anchor,slot\)/);
});

test("homogeneous RGB simultaneous gas and Air integral preserves source and transmittance, not serial doubling",()=>{
 const ds=3.7;
 for(const [s1,j1,s2,j2] of [[.0014,.0012,.0008,.0003],[.3,.4,.07,.08],[0,.01,.0003,.0001]]){
  const Tgas=Math.exp(-s1*ds);
  const gasS=s1===0?j1*ds:j1*(1-Tgas)/s1;
  const gs=-Math.log(Tgas)/ds;
  const gi=gs===0?ds:(1-Tgas)/gs;
  const sigma=s2+gs,j=j2+gasS/gi,T=Math.exp(-sigma*ds);
  const result=sigma===0?j*ds:j*(1-T)/sigma;
  assert.ok(Math.abs(result-(j1+j2)*(1-Math.exp(-(s1+s2)*ds))/(s1+s2))<1e-12);
 }
});
