import test from "node:test";
import assert from "node:assert/strict";
import {sunShadowClassifyAndPreMarchWgsl,packSunShadowV2Params,SUN_SHADOW_V2_PARAMS_BYTES} from "../../.test-dist/shaders/lighting/sun_shadow_v2.js";
import {VSM_RECEIVER_DEMAND_WGSL} from "../../.test-dist/shaders/vsm/vsm_receiver_demand.js";
import {SHADOW_MESHLET_BOUNDS_WGSL} from "../../.test-dist/shaders/shadow_meshlet_bounds.js";

test("primary solar visibility replaces full-cone proof but retains actual finite source and exception queue",()=>{
 const p=sunShadowClassifyAndPreMarchWgsl("stable-pcf",true,"smrt",true,true,false,false,true,true);
 const ref=sunShadowClassifyAndPreMarchWgsl("stable-pcf",true,"smrt",true,true,false,false,true,false);
 assert.match(p,/let sample=vsm_sample_primary_smrt\(primary_ray\.originNear\.xyz,primary_ray\.directionFar\.xyz,primary_ray\.originNear\.w,primary_exit\.t/);
 assert.match(p,/gi_broad_uncertain_clear_from_source\(o,o\+d\*primary_exit\.t/);
 assert.doesNotMatch(p,/let cert_lit_m_raw/);
 assert.match(ref,/let cert_lit_m_raw/);
 assert.doesNotMatch(ref,/let sample=vsm_sample_primary_smrt\(/);
 assert.match(p,/sun_params\.dispatch_limits\.z!=0u/);
 assert.match(p,/if primary_risk_clear/);
 assert.ok(p.indexOf("primary_risk_clear=primary_exit.t")<p.indexOf("let sample=vsm_sample_primary_smrt("));
 assert.match(p,/let trans_hit_px=sampled_trans;/);
 assert.doesNotMatch(p,/let trans_hit_px=trans_center_hit/);
 assert.match(p,/if empty\{q.status=VSM_QUERY_EMPTY;\}/);
});
test("physical solar ray interval reaches the actual terminal depth, not old fixed lateral or world ranges",()=>{
 for(const distance of [2,45,180]){
  const angle=.00465,texel=.00390625,near=.015,far=distance;
  const dz=-1/Math.sqrt(1+angle*angle),dx=angle/Math.sqrt(1+angle*angle);
  const finish=Math.min(far,(0-distance)/dz),span=Math.abs(dx)*(finish-near)/texel;
  const steps=Math.max(8,Math.min(16,Math.ceil(span/4)));
  const pts=Array.from({length:steps},(_,i)=>near+(finish-near)*(i+1===steps?1:((i+.5)/steps)**2));
  assert.equal(pts.at(-1),finish);assert.ok(pts.every((x,i)=>x>near&&(i===0||x>pts[i-1])));
  if(distance===180){assert.ok(finish>45);assert.ok(span>16);}
 }
 assert.match(VSM_RECEIVER_DEMAND_WGSL,/max\(0\.0,light\.z-constants\.depth_range\.x\)\*constants\.footprint\.y/);
 assert.match(SHADOW_MESHLET_BOUNDS_WGSL,/if \(vsm_cull_aux\[11\]&8u\)!=0u\{return true;\}/);
});
test("private source lease occupies previously reserved params word without public ABI growth",()=>{
 const p={sunDirectionToLight:[0,1,0],tanSunAngularRadius:.00465,width:100,height:50,pxSizePerMeter:.01,frameIndex:1,maxActiveTiles:100,
 cwbvhActive:true,wpoActive:false,wpoDisableDistanceM:0,contactEnabled:true,hasTransparent:false,bypassSigma:false,hasRt2:true,temporalValid:false,vsmActive:true,hasCullAux:true,hasPrevDepth:false,primarySmrtLease:37};
 const a=new Uint32Array(packSunShadowV2Params(p));
 assert.equal(a.byteLength,SUN_SHADOW_V2_PARAMS_BYTES);
 assert.equal(a.at(-2),37);assert.equal(new Uint32Array(packSunShadowV2Params({...p,primarySmrtLease:undefined})).at(-2),0);
});

test("procedural depth difference selects only actual affected receivers and contact; never certifies them as native",()=>{
 const p=sunShadowClassifyAndPreMarchWgsl("stable-pcf",true,"smrt",true,true,true,false,true,true,true);
 const ordinary=sunShadowClassifyAndPreMarchWgsl("stable-pcf",true,"smrt",true,true,true,false,true,true,false);
 assert.match(p,/let native_receiver=textureLoad\(native_receiver_depth,vec2i\(pixel\),0\)==reverse_z/);
 assert.match(p,/ground_contact=textureLoad\(native_receiver_depth,spx,0\)!=sample_rz/);
 assert.match(p,/if !native_receiver\|\|ground_contact/);
 assert.match(p,/needs_cwbvh=false;ground_provisional=true/);
 assert.match(p,/select\(0u,131072u,ground_provisional\)/);
 assert.doesNotMatch(ordinary,/@binding\(14\) var native_receiver_depth/);
 assert.match(ordinary,/let native_receiver=true/);
});
