import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {GLASS_LOCAL_INTERFACE_WGSL} from "../../.test-dist/shaders/lighting/glass_local_interface.js";
import {giSecondaryEventResetWgsl,giSecondaryEventTailWgsl} from "../../.test-dist/shaders/gi/gi_secondary_events.js";
import {giForwardSecondarySeedWgsl} from "../../.test-dist/shaders/gi/gi_forward_secondary.js";
import {giCompactMaterialPacketClassifyWgsl} from "../../.test-dist/shaders/gi/gi_scene_material.js";
import {giForwardShadeWgsl} from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import {giCurrentLightingFieldWgsl} from "../../.test-dist/shaders/gi/gi_current_lighting_field.js";

test("retired secondary/screen/reflection SDF candidates have no production owners",()=>{
 for(const p of ["../../src/render/gi/GiScreenProbes.ts","../../src/render/reflections/HybridReflectionsRuntime.ts","../../src/render/gi/SecondaryTransport.ts"]){const s=readFileSync(new URL(p,import.meta.url),"utf8");assert.doesNotMatch(s,/candidate.transport-(?:screen-broad|refl-coarse|secondary-broad)-sdf|giScreenProbeBroadWorldWgsl|reflTraceCoarseSceneWgsl/);}
});

test("retired secondary raw lookup is not an extra production owner; physical source field follows actual Native",()=>{
 const source=readFileSync(new URL("../../src/render/gi/SecondaryTransport.ts",import.meta.url),"utf8");
 const materials=readFileSync(new URL("../../src/render/gi/GiSceneMaterials.ts",import.meta.url),"utf8");
 const packet=giCompactMaterialPacketClassifyWgsl(4,false),selected=giCompactMaterialPacketClassifyWgsl(4,true);
 for(const code of [packet,selected])assert.doesNotMatch(code,/gi_current_lighting_field|gi_eon_cached_response|gi_source_endpoint_complete/);
 assert.doesNotMatch(materials,/compactEndpointProfiles|giSecondaryCanonicalEndpointWgsl/);
 assert.match(source,/s.exact.traceCompact\(command,input.query,rays,s.hits,input.count,exactArgs,16,dielectric,undefined,sharedPass,false,selected\)/);
 assert.ok(source.indexOf("input.materials.encodeCompactExact(command,input.query,rays")<source.indexOf("runCurrentField(field,rays,s.hits,s.exactMaterials,args,map)"));
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/atomicAdd\(&worldSelected\[3\],w\)/);
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/atomicAdd\(&materialSelected\[3\],m\)/);
 for(const m of [giSecondaryEventResetWgsl(true,true,true),giSecondaryEventTailWgsl(true,true)])assert.match(m,/worldSelected\[lane\]=v;materialSelected\[lane\]=v/);
});

test("actual recursive field retains its structural dependency in the same support walk",()=>{
 const s=giCurrentLightingFieldWgsl("actual");
 const a=s.indexOf("fn gi_current_lighting_field_spatial_bootstrap("), b=s.indexOf("return out;\n}",a);
 const body=s.slice(a,b);
 assert.match(body,/gi_clf_spatial_pick\(p,n,wo,footprint,h,level,2u\)/);
 assert.match(body,/out.dependency=pick.anchor/);
 assert.match(s,/entry=actual\[links\+node\];examined\+\+/);
 assert.match(s,/if node>=2u\*GI_CLF_PRECISE_CAPACITY\|\|examined>=2u\*GI_CLF_PRECISE_CAPACITY\{return 0xffffffffu;\}/);
 const atlas=s.slice(s.indexOf("fn gi_clf_spatial_pick("),s.indexOf("struct GiLightingBootstrap"));
 assert.match(atlas,/gi_atlas_slot\(cell,side,lod,plane\)/);assert.doesNotMatch(atlas,/links\+node|examined/);
 assert.match(s,/!gi_clf_spatial_same_source\(out.anchor,slot\)/);
 assert.doesNotMatch(s,/GiSceneSurfaceLookup|gi_scene_surface_lookup|gi_current_lighting_field_spatial_outgoing|mode==1u&&cellSlot/);
 const world=readFileSync(new URL("../../src/shaders/gi/gi_surface_cache.ts",import.meta.url),"utf8");
 assert.match(world,/let donor=gi_current_lighting_field_spatial_bootstrap\(p,n,-dir/);
 assert.match(world,/if donor.valid&&donor.identity.z==data.y/);
 assert.doesNotMatch(world,/let dependency=gi_current_lighting_field_spatial_support/);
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

test("ordinary primary and continuation keep actual source geometry and no separate raw-field material bypass",()=>{
 const host=readFileSync(new URL("../../src/render/reflections/HybridReflectionsRuntime.ts",import.meta.url),"utf8");
 const shader=giForwardShadeWgsl(true,true,"generic-primary",true,true,false,"all",true,true,false,true,false);
 assert.doesNotMatch(host,/primaryEndpointLobes/);assert.doesNotMatch(shader,/GI_SECONDARY_FIELD_ENDPOINT_STATUS/);
 assert.match(shader,/let hitGeometric=/);
 const s=giCurrentLightingFieldWgsl("sourceField");assert.match(s,/fn gi_current_lighting_field\(/);assert.doesNotMatch(s,/fn gi_current_source_endpoint\(/);
});

test("current incident owner is material-independent but outgoing owner retains actual closure proof",()=>{
 const field=giCurrentLightingFieldWgsl("rows");
 const incident=field.slice(field.indexOf("fn gi_clf_indirect_predictor("),field.indexOf("// An attached rigid row"));
 assert.ok(incident.includes("GI_CLF_INDEPENDENT_INDIRECT|GI_CLF_SOURCE_SUPPORT|GI_CLF_INDIRECT_MEDIUM"));
 assert.ok(!incident.includes("GI_CLF_SOURCE_SIMPLE"));
 assert.match(incident,/GI_CLF_INDIRECT_DIRTY\)==0u&&gi_clf_indirect_predictor/);
 const direct=field.slice(field.indexOf("fn gi_clf_outgoing_ready("),field.indexOf("fn gi_clf_finish_outgoing("));
 assert.ok(direct.includes("GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT|GI_CLF_OUTGOING_VALID"));
 const source=readFileSync(new URL("../../src/shaders/gi/gi_surface_cache.ts",import.meta.url),"utf8");
 const producer=source.slice(source.indexOf("fn gi_clf_publish_direct_sample("),source.indexOf("fn gi_clf_publish(slot"));
 assert.ok(producer.includes("if (flags&GI_CLF_SOURCE_SUPPORT)==0u"));
 assert.match(producer,/if ownsOutgoing\{let old=gi_clf_rgb\(b\+29u\).*gi_clf_write_rgb\(b\+29u/);
 assert.ok(!source.includes("gi_clf_incident_material("));
});

 test("one actual current screen source query chooses qualified cheap Lo or complete incident response",()=>{
 const f=giCurrentLightingFieldWgsl("rows");
 const a=f.slice(f.indexOf("fn gi_clf_known_source_spatial("),f.indexOf("fn gi_clf_read_field("));
 assert.equal(a.match(/gi_clf_known_oriented_slot\(/g)?.length,1);
 assert.match(a,/gi_clf_known_outgoing_at\(slot,p,n,wo,identity,geometry,h,footprint\)/);
 const endpoint=f.slice(f.indexOf("fn gi_clf_known_outgoing_at("),f.indexOf("fn gi_current_source_known_outgoing("));
 assert.match(endpoint,/dot\(n,wo\)<=.15\|\|dot\(donorN,wo\)<=.15\|\|!gi_clf_outgoing_ready/);
 assert.match(a,/if Lo.w==1.0\{out.outgoingRadiance=Lo.xyz;out.outgoingValid=true;out.slot=slot;return out;\}/);
 assert.match(a,/if onlyOutgoing\{continue;\}/);
 assert.match(a,/out=gi_clf_read_field\(slot,p,n,geometry,h,0.0\)/);
 const screen=readFileSync(new URL("../../src/shaders/sssr/sssr_intersect.ts",import.meta.url),"utf8");
 const body=screen.slice(screen.indexOf("fn refl_current_screen_radiance("),screen.indexOf("var<workgroup> wg_miss_hist",screen.indexOf("fn refl_current_screen_radiance(")));
 assert.equal(body.match(/gi_current_source_plane_field\(/g)?.length,1);
 assert.match(body,/if bulk&&field.outgoingValid&&!field.valid/);
 assert.match(body,/gi_current_lighting_response\(m/);
 assert.doesNotMatch(body,/gi_visible_lighting_field|gi_current_source_plane_endpoint|gi_current_lighting_field\(point/);
 });
