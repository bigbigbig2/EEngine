import test from "node:test";
import assert from "node:assert/strict";
import {
  selectLocalLightRouting,packMegaLightsV2Params,MEGALIGHTS_V2_FLAGS,
  megaLightsV2StochRayGenWgsl,megaLightsV2DetDirectWgsl,megaLightsV2ShadeLitStochWgsl
} from "../../.test-dist/shaders/lighting/megalights_v2.js";
test("R3 independent source private route/params preserve ordinary and zero-local control",()=>{
  const demand={localLightCount:1,hasDirectionalLights:false,hasShadowedRectAreaLights:false,hasLocalShadows:false};
  assert.equal(selectLocalLightRouting(demand),"direct");
  assert.equal(selectLocalLightRouting({...demand,hasShadowedSpotCoverageRisk:true}),"megaLightsV2");
  assert.equal(selectLocalLightRouting({...demand,localLightCount:0,hasShadowedSpotCoverageRisk:true}),"none");
  assert.equal(selectLocalLightRouting({...demand,hasLocalShadows:true}),"megaLightsV2");
  assert.equal(selectLocalLightRouting({...demand,hasIndependentSourceClosures:true}),"megaLightsV2");
  assert.equal(selectLocalLightRouting({...demand,localLightCount:0,hasIndependentSourceClosures:true}),"none");
  assert.equal(selectLocalLightRouting({...demand,localLightCount:0,hasDirectionalLights:true,hasIndependentSourceClosures:true}),"direct");
  const input={preExposure:1,prevPreExposure:1,frameIndex:7,cwbvhActive:true,localVsmActive:false,temporalValid:false,hasPrevDepth:false,hasTransparent:false,admittedLightCount:1};
  const a=new Uint32Array(packMegaLightsV2Params(input)),b=new Uint32Array(packMegaLightsV2Params({...input,independentSource:true}));
  assert.equal(a[5]^b[5],MEGALIGHTS_V2_FLAGS.independentSource);
  assert.equal(b[5]&MEGALIGHTS_V2_FLAGS.independentSource,1<<10);
});
test("R3 real independent first-winner glossy normal and exact sampled source share candidate, ray, shade and deterministic ownership",()=>{
 for(const compact of [false,true]){
  const ray=megaLightsV2StochRayGenWgsl(compact);
  assert.match(ray,/if \(ml_flags & ML_FLAG_INDEPENDENT_SOURCE\) != 0u/);
  assert.match(ray,/sssr_read_independent_lobe\(pixel, deferred_oct_decode/);
  assert.doesNotMatch(ray,/@group\(0\) @binding\(10\) var<storage, read> deferred_closure_pool/);
  assert.match(ray,/px_n_min = min\(px_n_min, independent_normal\)/);
  assert.match(ray,/px_n_max = max\(px_n_max, independent_normal\)/);
  assert.match(ray,/coat_n = independent_normal/);
  assert.match(ray,/is_glossy && spec_parity && !independent/);
  assert.match(ray,/else if\(smooth_punctual\|\|independent\)/);
  assert.match(ray,/!smooth_punctual && !independent && local_vsm_on/);
  assert.match(ray,/!tile_independent && !authored_rect_needs_sample/);
  assert.match(ray,/if ris_found && !all_stoch && !\(independent && ml_independent_requires_sample\(st_tuple\)\) && !ml_light_is_stochastic\(st_tuple, local_shadow_cnt, world_pos, cam_pos\)/);
  for(const [rect,punctual] of [[true,true],[false,true],[true,false]])for(const wave of [false,true]){
   const shade=megaLightsV2ShadeLitStochWgsl(compact,rect,punctual,wave);
   assert.match(shade,/let independent = closure_slab1_independent_kind\(pixel_s1\) != 0u/);
   assert.match(shade,/if cl.independent_kind != 0u \{[\s\S]*?authored_independent_directional/);
   if(rect){
    assert.match(shade,/independent \|\| is_traced_rect \|\| ml_rect_needs_sample/);
    assert.match(shade,/authored_rect_sample_incident\(&node,slot,src,world_pos,\(vec2f\(qx,qy\)\+u2\)\*0.5\)/);
   }
   if(punctual){assert.match(shade,/if independent \{ return sample_finite_point_incident/);assert.match(shade,/if independent \{ return sample_finite_spot_incident/);}
  }
 }
 const det=megaLightsV2DetDirectWgsl(true,true);
 assert.match(det,/independent && ml_independent_requires_sample\(t\)/);
 assert.match(det,/if independent \{ inc = sample_finite_point_incident\(s,world_pos,vec2f\(0.5\)\)/);
 assert.match(det,/if cl.independent_kind != 0u \{[\s\S]*?authored_independent_directional/);
});

// A real authored light source is independent of the receiving material closure.
test("R3 actual authored emitter routes ordinary receiver through sampled local product",()=>{
  const ordinary={localLightCount:1,hasDirectionalLights:false,hasShadowedRectAreaLights:false,hasLocalShadows:false,hasIndependentSourceClosures:false};
  assert.equal(selectLocalLightRouting(ordinary),"direct");
  assert.equal(selectLocalLightRouting({...ordinary,hasAuthoredSourceRadiometry:true}),"megaLightsV2");
  assert.equal(selectLocalLightRouting({...ordinary,hasAuthoredSourceRadiometry:true,localLightCount:0}),"none");
  assert.equal(selectLocalLightRouting({...ordinary,hasAuthoredSourceRadiometry:true,localLightCount:0,hasDirectionalLights:true}),"direct");
  for(const compact of [false,true]){
    const ray=megaLightsV2StochRayGenWgsl(compact);
    assert.equal((ray.match(/\(independent\|\|smooth_punctual\) && \(s.flags & 8u\)/g)||[]).length,2,"Smooth point and spot use actual source cast-shadow even without slot");
    assert.match(ray,/!smooth_punctual && !independent && local_vsm_on/);
  }
});
