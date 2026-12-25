import test from 'node:test';
import assert from 'node:assert/strict';
import {reflCwbvhDirectEvalWgsl,reflCwbvhDirectShadowWgsl,reflDenseSunWorkWgsl,reflCwbvhMirrorBounceWgsl} from '../../.test-dist/shaders/sssr/refl_hit_light.js';
import {giCwbvh8ShadowInlineWgsl} from '../../.test-dist/shaders/gi/gi_cwbvh8.js';
import {reflPlanSecondaryBatchesWgsl} from '../../.test-dist/shaders/sssr/sssr_intersect.js';

test('R4 ordinary and authored Rect use true near-field area PDF and actual endpoint interval',()=>{
 const source=reflCwbvhDirectEvalWgsl();
 assert.match(source,/let pdfArea = dist2 \/ \(area \* cosL\);/);
 assert.doesNotMatch(source,/pdfArea = select\(max\(dist2, 0\.04\)/);
 assert.match(source,/let endpoint = hit_world \+ chosenDir \* chosenDist;/);
 assert.match(source,/let toEndpoint = endpoint - shadowOrigin;/);
 assert.match(source,/bitcast<f32>\(max\(bitcast<u32>\(sourceFront\),1u\)-1u\)/);
 assert.match(source,/hit_work_u32\[slot_base\+4u\]=vec4u\(bitcast<vec3u>\(localDir\),localSourceOrdinal\)/);
 // A finite 0.1 m patch at 0.05 m normal distance: old .04 floor would
 // undercount by 16x even before BRDF. Check the independent geometric law.
 const area=.01,dist=.05,cos=1,pdf=dist**2/(area*cos),old=Math.max(dist**2,.04)/(area*cos);
 assert.ok(Math.abs(pdf-.25)<1e-12);assert.ok(Math.abs(old/pdf-16)<1e-12);
 // Independent analytic oriented-solid-angle boundary integral for the
 // finite physical patch; compare a converged deterministic area quadrature.
 const corners=[[-.05,-.05,dist],[.05,-.05,dist],[.05,.05,dist],[-.05,.05,dist]].map(v=>v.map(x=>x/Math.hypot(...v)));
 let analytic=0;for(let i=0;i<4;i++){const a=corners[i],b=corners[(i+1)%4],cross=[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],len=Math.hypot(...cross),dot=a.reduce((q,x,k)=>q+x*b[k],0);analytic+=.5*Math.atan2(len,dot)*cross[2]/len;}
 let quadrature=0,bad=0;const n=64,step=.1/n;for(let i=0;i<n;i++)for(let j=0;j<n;j++){const x=(i+.5)*step-.05,y=(j+.5)*step-.05,d2=x*x+y*y+dist*dist;quadrature+=step*step*dist*dist/(d2*d2);bad+=step*step*dist*dist/(d2*Math.max(d2,.04));}
 assert.ok(Math.abs(quadrature-analytic)/analytic<2e-4,`${quadrature} vs analytic ${analytic}`);
 assert.ok(bad<analytic*.15,'old near-field floor loses most physical energy');
});

test('R4 opaque RGB-only witness and exact-ray reuse never merge unknown or near-distance contracts',()=>{
 for(const trans of [false,true]){
  assert.doesNotMatch(giCwbvh8ShadowInlineWgsl(trans,64,1,true,false,false,true),/shi_opaque_witness/);
  assert.throws(()=>giCwbvh8ShadowInlineWgsl(trans,64,1,true,true,false,true,false,undefined,true),/visibility-only exact interval/);
  const code=reflCwbvhDirectShadowWgsl(trans,true,true,true),lead=reflDenseSunWorkWgsl('leader',trans,true),follow=reflDenseSunWorkWgsl('follow',trans,true),debt=reflDenseSunWorkWgsl('debt',trans,true),classify=reflDenseSunWorkWgsl('classify',trans,true);
  assert.match(lead,/shi_opaque_witness=vec2u\(ordinal,triIdx\)/);
  assert.match(follow,/let h=shi_intersect_tri\(v0,e1,e2,ro,rd,near,far\)/);
  assert.match(follow,/h.x>near\+guard&&h.x<far-guard&&h.y>1.0e-4&&h.z>1.0e-4/);
  assert.match(follow,/cert.w>=0.0/);
  assert.match(follow,/else if shi_opaque_witness_zeros/);
  assert.match(follow,/else \{owed=true;\}/);
  assert.match(debt,/sh_trace_shadow_ray\(dense_origin\(slot\),world.sunDirection.xyz,0.015,256.0/);
  assert.match(classify,/atomicMin\(&dense_owner\[hash\],lane\)/);
  assert.doesNotMatch(code,/refl_vis_owner/);
  assert.match(code,/shi_append_alpha_pair_intervals\(sunResult,localResult,origin,gi_world.sunDirection.xyz,localRayDir/);
 }
});

test('R4 mirror geometry path then compact actual terminal sun visibility',()=>{
 for(const replay of [null,false,true]){
  const first=reflCwbvhMirrorBounceWgsl(replay,'initial'),tail=reflCwbvhMirrorBounceWgsl(replay,'continuation');
  assert.match(first,/iter < 4u/);assert.match(tail,/iter < 1u/);
  assert.match(first,/atomicAdd\(&continuation_args\[c_off\+3u\],count\)/);
  assert.match(first,/if state==1u/);assert.match(first,/hit_work_u32\[slot_base\+33u\]=bitcast<u32>\(b2Tp.z\)/);
  assert.match(tail,/b2Kind=1u;state=1u/);
  assert.match(tail,/let mirror_list_base = chunk.info.z \* \(slot_stride_u32\+1u\)/);
  assert.match(first,/hit_work_u32\[nextBase\+dst\]=local_i/);
  assert.doesNotMatch(first,/slot_base\+2[0-4]u\]\s*=/,"real hit identity/audit remains intact");
 }
 assert.match(reflCwbvhMirrorBounceWgsl(),/iter < 6u/);
});

test('R4 secondary batch counts use actual pending demand with empty, tail and full bounds',()=>{
 const source=reflPlanSecondaryBatchesWgsl();assert.match(source,/let requested=min\(counts\[3\],total\)/);
 assert.match(source,/plan\[at\+1u\]=n;/);
 assert.match(source,/plan\[at\+2u\]=select\(0u,1u,n!=0u\)/);
 const counts=(total,max,requested)=>Array.from({length:Math.ceil(total/max)-1},(_,i)=>Math.max(0,Math.min(max,Math.min(requested,total)-(i+1)*max)));
 assert.deepEqual(counts(3601,900,0),[0,0,0,0]);assert.deepEqual(counts(3601,900,900),[0,0,0,0]);assert.deepEqual(counts(3601,900,901),[1,0,0,0]);assert.deepEqual(counts(3601,900,3601),[900,900,900,1]);
 for(const n of [0,1,899,900,901,1799,1800,1801,3600,3601])assert.equal(Math.min(n,900)+counts(3601,900,n).reduce((a,b)=>a+b,0),n);
});
