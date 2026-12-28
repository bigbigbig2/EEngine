import test from "node:test";
import assert from "node:assert/strict";
import {REFL_COARSE_ARGS_OFFSET,REFL_COARSE_ATTEMPT_OFFSET,REFL_COARSE_ACCEPT_OFFSET,REFL_COARSE_FALLBACK_OFFSET,SSSR_COUNT_BYTES,REFL_PRIMARY_META_WGSL} from "../../.test-dist/render/reflections/SssrAbi.js";
import {reflPrepareCoarseArgsWgsl,reflTraceCoarseSceneWgsl,reflTraceHizGeomWgsl} from "../../.test-dist/shaders/sssr/sssr_intersect.js";

test("ordinary coarse selection captures actual demand and preserves independent exact output",()=>{
 assert.equal(REFL_COARSE_ARGS_OFFSET,96);
 assert.deepEqual([REFL_COARSE_ATTEMPT_OFFSET,REFL_COARSE_ACCEPT_OFFSET,REFL_COARSE_FALLBACK_OFFSET],[1624,1628,1632]);
 assert.equal(SSSR_COUNT_BYTES,1636);
 const hiz=reflTraceHizGeomWgsl(false,false,false,false,true,true),prep=reflPrepareCoarseArgsWgsl(),trace=reflTraceCoarseSceneWgsl();
 assert.match(hiz,/coarseOrdinary=\(world_flags&4u\)!=0u/);
 assert.match(hiz,/hit_work_unsorted\[cap-1u-j\]=queued/);
 assert.match(prep,/counts\[1\]=exact;counts\[2\]=0u/);
 assert.match(trace,/original_queue:array<vec2u>/);
 assert.match(trace,/ray_miss_buf\[i\]=original_queue\[i\]/);
 assert.match(trace,/atomicAdd\(&counts\[1\],1u\)/);
 assert.match(trace,/hit.kind!=0u/);
 assert.match(trace,/gi_current_lighting_field_spatial_outgoing/);
 assert.match(trace,/atomicAdd\(&counts\[407u\],1u\)/);
 assert.match(trace,/0xffffffu,donor.identity.y,7u,current_exposure\[0\]/);
 assert.match(trace,/gi_broad_uncertain_clear_from_source\(origin,endpoint,uncertainty\+lateral\+windPad,0u,gi_current_lighting_field_lease\(\),receiverOrdinal\)/);
 assert.match(hiz,/if coarseOrdinary \{[\s\S]*else if \(cwbvh_eligible\)/);
});

test("two-ended original queue can fill entire capacity without residual write/read alias",()=>{
 for(const cap of [1,7,64,65,129])for(let exact=0;exact<=cap;exact++){
  const coarse=cap-exact;
  const src=Array.from({length:cap},(_,i)=>i),dst=Array(cap).fill(-1);
  const accepted=[];let tail=exact;
  // Arbitrary coarse scheduling completes before exact-front copies.
  for(let j=coarse-1;j>=0;j--){const original=src[cap-1-j];if((j&3)===0)accepted.push(original);else dst[tail++]=original;}
  for(let j=0;j<exact;j++)dst[j]=src[j];
  assert.equal(tail+accepted.length,cap);
  assert.equal(new Set([...dst.slice(0,tail),...accepted]).size,cap);
  assert.deepEqual(dst.slice(0,exact),src.slice(0,exact));
 }
});

import {packBroadUncertainRiskTree,packBroadUncertainRisk} from "../../.test-dist/render/gi/GiBroadUncertainRisk.js";
test("shared actual risk tree keeps all boxes, rounds outward, rejects incomplete lease",()=>{
 const boxes=Array.from({length:129},(_,i)=>({min:[i*2+.123456789,-.0000000001,.25],max:[i*2+.54321,.875,1.5],ordinal:i,reason:16}));
 const tree=packBroadUncertainRiskTree(boxes);assert(tree);assert.equal(tree.length,(boxes.length*2-1)*8);
 const f=new Float32Array(tree.buffer);let leaves=0;
 for(let i=0;i<tree.length/8;i++){const o=i*8;assert(tree[o+3]>i&&tree[o+3]<=tree.length/8);if((tree[o+7]&0x80000000)!==0){leaves++;const b=boxes[tree[o+7]&0x7fffffff];assert(b);for(let a=0;a<3;a++){assert(f[o+a]<=b.min[a]);assert(f[o+4+a]>=b.max[a]);}}}
 assert.equal(leaves,boxes.length);
 const risk={active:true,complete:true,boxes,candidateCount:boxes.length,unboundedCount:0};
 assert.equal(packBroadUncertainRisk({...risk,complete:false},7),null);assert.equal(packBroadUncertainRisk(risk,0),null);
 const packet=packBroadUncertainRisk(risk,7);assert.deepEqual(Array.from(packet.slice(0,4)),[257,1,7,129]);
 function overlaps(lo,hi,a,b){let t0=0,t1=1;for(let k=0;k<3;k++){const d=b[k]-a[k];if(d===0){if(a[k]<lo[k]||a[k]>hi[k])return false;}else{const u=(lo[k]-a[k])/d,v=(hi[k]-a[k])/d;t0=Math.max(t0,Math.min(u,v));t1=Math.min(t1,Math.max(u,v));}}return t0<=t1;}
 function treeHit(a,b){for(let i=0;i<tree.length/8;){const o=i*8;if(!overlaps(f.slice(o,o+3),f.slice(o+4,o+7),a,b)){i=tree[o+3];continue;}if((tree[o+7]&0x80000000)!==0)return true;i++;}return false;}
 for(let j=0;j<400;j++){const a=[j*.71-.1,-1,.5],b=[j*.71+.1,1,.5];if(boxes.some(x=>overlaps(x.min,x.max,a,b)))assert.equal(treeHit(a,b),true);}
});

import {giBroadUncertainRiskWgsl} from "../../.test-dist/shaders/gi/gi_broad_uncertain_risk.js";
test("only actual already-exited origin source may bypass its expanded risk box",()=>{
 const boxes=[{min:[-1,-1,-1],max:[1,1,1],ordinal:0},{min:[1.3,-1,-1],max:[1.5,1,1],ordinal:18}];
 const tree=packBroadUncertainRiskTree(boxes);assert(tree);
 assert.equal(packBroadUncertainRiskTree([{...boxes[0],ordinal:0x7fffffff}]),null);
 const source=giBroadUncertainRiskWgsl("risk");
 assert.match(source,/originOrdinal<0x7fffffffu&&\(tag&0x7fffffffu\)==originOrdinal&&\(ownSolved\|\|gi_broad_uncertain_source_exited/);
 assert.match(source,/gi_broad_uncertain_clear_impl\(a,b,uncertainty,riskHeader,lease,originOrdinal,false,false\)/);
 assert.match(source,/a\[x\]>hi\[x\]\+pad&&ray\[x\]>0.0/);
 assert.match(source,/riskHeader,lease,0xffffffffu/);
 function exited(a,b,lo,hi){return a.some((v,k)=>{const d=b[k]-v,pad=Math.max(.0001,1.907348633e-6*Math.max(Math.abs(v),Math.abs(lo[k]),Math.abs(hi[k])));return v>hi[k]+pad&&d>0||v<lo[k]-pad&&d<0;});}
 assert(exited([1.004,0,0],[2,0,0],boxes[0].min,boxes[0].max));
 assert(!exited([1.004,0,0],[0,0,0],boxes[0].min,boxes[0].max));
 assert(!exited([.999,0,0],[2,0,0],boxes[0].min,boxes[0].max));
 assert(!exited([1.00001,0,0],[2,0,0],boxes[0].min,boxes[0].max));
 assert(!exited([1.004,0,0],[1.004,1,0],boxes[0].min,boxes[0].max));
 assert(!exited([1.004,0,0],[2,0,0],boxes[1].min,boxes[1].max));
});

import {SSSR_TEMPORAL_WGSL} from "../../.test-dist/shaders/sssr/sssr_temporal.js";
test("current directional incident is display history only, with receiver conditions and no exact motion claims",()=>{
 const trace=reflTraceCoarseSceneWgsl(),hiz=reflTraceHizGeomWgsl(false,false,false,false,true,true);
 assert.match(trace,/display_identity\|0x80000000u/);
 assert.match(hiz,/currentDisplaySource=!is_secondary&&r.w>1.5/);
 assert.match(REFL_PRIMARY_META_WGSL,/source&0x83ffffffu/);
 assert.match(SSSR_TEMPORAL_WGSL,/displayHistory=refl_source_is_display\(curr_source\)&&curr_alpha>=0.04/);
 assert.match(SSSR_TEMPORAL_WGSL,/!displayHistory && !skip_virt_probe/);
 assert.match(SSSR_TEMPORAL_WGSL,/history_weight=min\(history_weight,0.75\)\*no_disocc_jump/);
 assert.match(SSSR_TEMPORAL_WGSL,/frame.work.z&16384u\)!=0u&&!refl_source_is_provisional\(curr_source\)/);
 assert.match(SSSR_TEMPORAL_WGSL,/if refl_source_is_provisional\(curr_source\)\{out_vmotion=vec4f\(0.0,0.0,0.0,1.0\)/);
 for(const kind of [2,3])for(const ordinal of [0,1,0x3ffe,0xfffffe]){
  const known=(ordinal|(kind<<24))>>>0,display=(known|0x80000000)>>>0;
  for(let sub=0;sub<4;sub++)for(let lobe=0;lobe<2;lobe++){
   const packed=(display&0x83ffffff)|(sub<<26)|(lobe<<28)|(1<<29);
   assert.equal((packed&0x83ffffff)>>>0,display);assert.notEqual((packed&0x83ffffff)>>>0,known);
   assert.equal(packed&0x40000000,0,"display identity must not become independent sample aggregate");
   assert.equal((packed>>>26)&3,sub);assert.equal((packed>>>28)&1,lobe);
  }
 }
});


import {readFileSync} from "node:fs";
test("known screen field uses same actual TLAS risk per finite segment, not global alpha/wind/missing gates",()=>{
 const host=readFileSync(new URL("../../src/render/reflections/HybridReflectionsRuntime.ts",import.meta.url),"utf8");
 const publish=host.slice(host.indexOf("private publishSceneSupport"),host.indexOf("private prepareScreenField"));
 assert.doesNotMatch(publish,/boundary\.complete|boundary\.boxes/);
 assert.match(publish,/risk\.commandId!==command.id\|\|risk\.lease!==world\.epochs.leaseSerial/);
 assert.match(publish,/world\.windQualification\?\.activeMaxDisplacement/);
 assert.match(publish,/new Uint32Array\(4\+count\)/);
 const support=host.slice(host.indexOf("const screenRisk="),host.indexOf("const coarseWorld="));
 assert.doesNotMatch(support,/!shadowQuery\.hasMissingSubtrees|!shadowQuery\.hasWindGeometry/);
 assert.match(support,/coarseRisk\?\.commandId===sceneCommand.id/);
 assert.match(support,/sceneField\.lease===screenRisk\?\.lease/);
 const bind=host.slice(host.indexOf("let screenFieldGroup:"),host.indexOf("recordNativeFact(encoder,\"refl.currentScreenFieldReady\""));
 assert.doesNotMatch(bind,/hasQualifiedZeroAlphaGeometry/);
 assert.match(bind,/binding:4,resource:\{buffer:screenRisk.buffer,size:screenRisk.size/);
 assert.match(bind,/cloud-incident"\?13:12/);
 for(const [a,f,r,d] of [[false,false,false,false],[true,false,false,false],[true,true,false,false],[true,true,true,false],[true,true,false,true]]){
  const shader=reflTraceHizGeomWgsl(a,f,r,d,true,false),reference=reflTraceHizGeomWgsl(a,f,r,d,false,false);
  assert.match(shader,/@group\(1\) @binding\(4\) var<storage,read> refl_screen_risk/);
  assert.match(shader,/gi_broad_uncertain_clear_from_source\(origin,endpoint,lateral\+windPad,0u,refl_support\[3\],originOrdinal\)/);
  assert.match(shader,/!refl_clear_current_segment\(origin,origin\+rd\*t,lateral,refl_screen_source_ordinal\(originPx\)\)/);
  assert.match(shader,/refl_current_screen_radiance\(hit_px,vec2i\(chosen_pixel\),world_origin,p,world_dir,t,residual\)/);
  assert.doesNotMatch(reference,/refl_screen_risk/);
  assert.doesNotMatch(shader,/refl_clear_optical_segment/);
  assert.match(shader,/if r.w>0.5 \{let med=refl_apply_current_medium/);
  assert.match(shader,/if \(!queued_world&&\(screenCurrent/);
 }
 // Finite segment only: an unrelated distant uncertain object behind the
 // endpoint is not a blocker; a thin obstacle exactly on the interval is.
 const segment=(a,b,lo,hi,pad)=>{let t0=0,t1=1;for(let i=0;i<3;i++){
  const d=b[i]-a[i],x=lo[i]-pad,y=hi[i]+pad;
  if(d===0){if(a[i]<x||a[i]>y)return false;}
  else{const u=(x-a[i])/d,v=(y-a[i])/d;t0=Math.max(t0,Math.min(u,v));t1=Math.min(t1,Math.max(u,v));}
 }return t0<=t1;};
 const a=[0,0,0],b=[2,0,0];
 assert(!segment(a,b,[3,-1,-1],[4,1,1],.1));
 assert(segment(a,b,[1,-.02,-.02],[1.001,.02,.02],.01));
 assert(!segment(a,b,[1,.3,-.2],[1.2,.4,.2],.1));
 assert(segment(a,b,[1,.3,-.2],[1.2,.4,.2],.31)); // actual wind+residual
 assert(segment(a,b,[-3e30,-3e30,-3e30],[3e30,3e30,3e30],0)); // missing unbounded
});

test("current reflection locally integrates actual Air or detached physical gas segment before accepting Lo",()=>{
 const air=reflTraceHizGeomWgsl(true,true,false,false,true,false);
 assert.match(air,/gi_broad_medium_segment\(a,b,gas,atmosphere,transmittance,currentIrr,currentMulti,atmosphere_sampler\)/);
 assert.match(air,/refl_apply_current_medium\(world_origin,world_origin\+world_dir\*t,r.rgb\)/);
 const gas=reflTraceHizGeomWgsl(false,false,false,false,true,false,true);
 assert.match(gas,/gi_broad_medium_segment\(a,b,currentGas,currentMediumEnv,currentMediumTrans,currentMediumIrr,currentMediumMulti,currentMediumSampler/);
 const coarse=reflTraceCoarseSceneWgsl(true,true,false,false);
 assert.match(coarse,/!donor.indirectMediumQualified/);
 assert.match(coarse,/gi_broad_medium_segment\(world,endpoint,currentFog,broadEnv,broadTrans,broadIrr,broadMulti,broadSampler/);
 assert.match(coarse,/outgoing=media.inscattering\+media.transmittance\*outgoing/);
 assert.doesNotMatch(reflTraceHizGeomWgsl(true,true,false,false,false,false),/refl_apply_current_medium/);
});

test("known dynamic or risk-blocked reflection bypasses field/BRDF and coarse retry, not exact visibility",()=>{
 const shader=reflTraceHizGeomWgsl(false,false,false,false,true,false);
 const fn=shader.slice(shader.indexOf("fn refl_current_screen_radiance"),shader.indexOf("var<workgroup> wg_miss_hist"));
 assert.match(fn,/inst.dynamic_revision!=0u/);
 assert.match(fn,/!refl_clear_current_segment[\s\S]*?return vec4f\(0,0,0,-1\)/);
 assert.ok(fn.indexOf("!refl_clear_current_segment")<fn.indexOf("let slot=inst.material_handle"));
 assert.ok(fn.indexOf("!refl_clear_current_segment")<fn.indexOf("gi_current_lighting_field(point"));
 assert.ok(fn.indexOf("!refl_clear_current_segment")<fn.indexOf("gi_current_lighting_response(m"));
 assert.match(shader,/currentExactFirst=r.w<0.0/);
 assert.match(shader,/coarseOrdinary=\(world_flags&4u\)!=0u&&!currentExactFirst/);
 assert.match(shader,/else if \(cwbvh_eligible\)/);
 assert.match(shader,/refl_entry_with_screen_hint/);
});
