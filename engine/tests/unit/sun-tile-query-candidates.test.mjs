import test from "node:test";
import assert from "node:assert/strict";
import { SUN_TILE_QUERY_CANDIDATE_CAPACITY, giShadowTileCandidatesWgsl } from "../../.test-dist/shaders/gi/gi_shadow_tile_candidates.js";
import { sunShadowCwbvh8ActiveTilesWgsl } from "../../.test-dist/shaders/lighting/sun_shadow_v2.js";

const dot=(a,b)=>a.reduce((n,x,i)=>n+x*b[i],0), plus=(a,b)=>a.map((x,i)=>x+b[i]), mul=(a,s)=>a.map(x=>x*s);
const bounds=(points)=>[[0,1,2].map(i=>Math.min(...points.map(p=>p[i]))),[0,1,2].map(i=>Math.max(...points.map(p=>p[i])))];
const normalize=a=>mul(a,1/Math.hypot(...a)),cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const intersects=(r,b)=> {
  let lo=r.near,hi=r.far;
  for(let i=0;i<3;i++){
    if(Math.abs(r.d[i])<1e-18){if(r.o[i]<b[0][i]||r.o[i]>b[1][i])return false;continue;}
    const a=(b[0][i]-r.o[i])/r.d[i],c=(b[1][i]-r.o[i])/r.d[i];
    lo=Math.max(lo,Math.min(a,c));hi=Math.min(hi,Math.max(a,c));
  }
  return lo<=hi;
};
test("projected tile enclosure is a conservative candidate superset, never a ray result",()=>{
  // Independently check exact segment/AABB intersections against the shared
  // light-axis projection proof. Includes differing depths/directions and
  // negative positions. GPU oracle must still prove actual shader equivalence.
  let state=1234567;
  const rnd=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/2**32;};
  for(let group=0;group<200;group++){
    const z=normalize([rnd()*2-1,0.12+rnd(),rnd()*2-1]),x=normalize(cross(Math.abs(z[1])>.9?[1,0,0]:[0,1,0],z)),y=cross(z,x),axes=[x,y,z];
    const proj=p=>axes.map(a=>dot(a,p));
    const offset=[rnd()*2000-1000,rnd()*2000-1000,rnd()*2000-1000];
    const rays=Array.from({length:64},()=>({o:plus(offset,[rnd()*12,rnd()*7,rnd()*15]),d:normalize(plus(z,[rnd()*.02-.01,rnd()*.02-.01,rnd()*.02-.01])),near:.25,far:1+rnd()*45}));
    const endpoints=rays.flatMap(r=>[proj(plus(r.o,mul(r.d,r.near))),proj(plus(r.o,mul(r.d,r.far)))]);
    const tile=bounds(endpoints);
    for(let j=0;j<80;j++){
      const r=rays[j%64],at=plus(r.o,mul(r.d,r.near+(r.far-r.near)*rnd()));
      const c=plus(at,[rnd()*4-2,rnd()*4-2,rnd()*4-2]),s=[.02+rnd()*2,.02+rnd()*2,.02+rnd()*2],box=[plus(c,mul(s,-1)),plus(c,s)];
      const corners=Array.from({length:8},(_,i)=>proj([box[i&1][0],box[(i>>1)&1][1],box[(i>>2)&1][2]]));
      const pp=bounds(corners),overlap=[0,1,2].every(k=>pp[0][k]<=tile[1][k]+1e-8&&pp[1][k]>=tile[0][k]-1e-8);
      if(rays.some(r=>intersects(r,box)))assert.ok(overlap,"a true intersecting leaf cannot be culled by the common enclosure");
    }
  }
});
test("tile variant uses uniform local bounded list and retains whole exact route on overflow",()=>{
  const src=giShadowTileCandidatesWgsl(64);
  assert.match(src,/SHI_TILE_FALLBACK/);
  assert.match(src,new RegExp("array<u32,"+SUN_TILE_QUERY_CANDIDATE_CAPACITY+">"));
  assert.match(src,/count>=SHI_TILE_CANDIDATE_CAP\)\{exact=false;break;/);
  assert.match(src,/workgroupUniformLoad/);
  assert.doesNotMatch(src,/@group\(/);
  const base=sunShadowCwbvh8ActiveTilesWgsl(false,true,false,false);
  const variant=sunShadowCwbvh8ActiveTilesWgsl(false,true,false,false,false,false,true);
  assert.doesNotMatch(base,/shi_tile_collect|sun_candidate_tile/);
  assert.match(variant,/shi_tile_collect\(prepared.trace/);
  assert.match(variant,/if\(!useTileCandidates\)\{runLoop = shi_tlas_ascend/);
  assert.match(variant,/bestHitDist = min\(bestHitDist, h.x\)/);
  assert.throws(()=>sunShadowCwbvh8ActiveTilesWgsl(true,true,false,false,false,false,true));
});
