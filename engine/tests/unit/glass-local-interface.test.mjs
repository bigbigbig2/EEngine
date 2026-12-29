import test from "node:test";
import assert from "node:assert/strict";
import {buildGlassLocalNodes} from "../../.test-dist/render/lighting/GlassLocalInterface.js";
import {createBeveledBoxPart} from "../../.test-dist/procedural/ProceduralGeometrySdk.js";
import {GLASS_LOCAL_INTERFACE_WGSL} from "../../.test-dist/shaders/lighting/glass_local_interface.js";
function triangleSoup(part){
 const out=new Float32Array(part.indices.length*3);
 for(let i=0;i<part.indices.length;i++)out.set(part.positions.subarray(part.indices[i]*3,part.indices[i]*3+3),i*3);
 return out;
}
function boundsHit(a,d,lo,hi,max){let near=0,far=max;for(let k=0;k<3;k++){if(d[k]===0){if(a[k]<lo[k]||a[k]>hi[k])return false;continue;}
 const x=(lo[k]-a[k])/d[k],y=(hi[k]-a[k])/d[k];near=Math.max(near,Math.min(x,y));far=Math.min(far,Math.max(x,y));}return near<=far;}
const sub=(a,b)=>a.map((x,k)=>x-b[k]),cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],dot=(a,b)=>a.reduce((s,x,k)=>s+x*b[k],0);
function intersection(T,i,o,d){
 const a=Array.from(T.slice(i*9,i*9+3)),b=Array.from(T.slice(i*9+3,i*9+6)),c=Array.from(T.slice(i*9+6,i*9+9));
 const x=sub(b,a),y=sub(c,a),p=cross(d,y),det=dot(x,p);if(Math.abs(det)<1e-20)return Infinity;
 const r=sub(o,a),u=dot(r,p)/det;if(u<0||u>1)return Infinity;
 const q=cross(r,x),v=dot(d,q)/det;if(v<0||v+u>1)return Infinity;
 const t=dot(y,q)/det;return t>0?t:Infinity;
}
test("actual beveled architectural glass source: local BVH covers all 108 triangles without geometry simplification",()=>{
 const tris=triangleSoup(createBeveledBoxPart(.028,1.028,3.5,.003,{edgeWear:.1}));
 assert.equal(tris.length/9,108);
 const tree=buildGlassLocalNodes(tris);assert.ok(tree);
 assert.deepEqual(tree.flatMap(n=>n.triangles).sort((a,b)=>a-b),Array.from({length:108},(_,i)=>i));
 assert.equal(tree[0].escape,tree.length);
 for(let i=0;i<tree.length;i++){
  const n=tree[i];assert.ok(n.escape>i&&n.escape<=tree.length);
  for(const t of n.triangles)for(let v=0;v<3;v++)for(let k=0;k<3;k++)assert.ok(tris[t*9+v*3+k]>=n.min[k]&&tris[t*9+v*3+k]<=n.max[k]);
 }
 let seed=17;const rnd=()=>((seed=(seed*1664525+1013904223)>>>0)/2**32);let attempts=0;
 for(let k=0;k<300;k++){
  const o=[(rnd()-.5)*.02,(rnd()-.5)*.8,(rnd()-.5)*2.8],d=[rnd()-.5,rnd()-.5,rnd()-.5];
  const ref=Math.min(...Array.from({length:108},(_,i)=>intersection(tris,i,o,d)));
  let found=Infinity,idx=0;
  while(idx<tree.length){const n=tree[idx];if(!boundsHit(o,d,n.min,n.max,found)){idx=n.escape;continue;}if(!n.triangles.length){idx++;continue;}for(const t of n.triangles){attempts++;found=Math.min(found,intersection(tris,t,o,d));}idx=n.escape;}
  assert.ok(Number.isFinite(ref));assert.ok(Math.abs(found-ref)<1e-10);
 }
 // Actual structural local candidate cost, not GPU performance prediction.
 assert.ok(attempts<300*108*.5);
});
test("local exact producer preserves source spawn and all-scene competitor, no fabricated Native closure",()=>{
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/medium_owner\(index\)/);
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/gi_watertight_intersect\(actual\[0\]/);
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/gi_spawn_plane_relation\(previousPoints,actual\)/);
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/gi_spawn_shared_boundary_same_parity/);
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/gi_broad_uncertain_clear_except_solved_source\(ray.originNear.xyz/);
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/gi_compact_fact_store\(lane,cap,h\);return true;/);
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/solved=try_local\(lane,index\)/);
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/if !solved\{let world=worldBase\+wslot\+16u/);
 assert.match(GLASS_LOCAL_INTERFACE_WGSL,/atomicAdd\(&materialSelected\[3\],m\)/);
 assert.doesNotMatch(GLASS_LOCAL_INTERFACE_WGSL,/localFlags\[lane\]|dielectric_sample\(/);
});
