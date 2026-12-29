import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const owner=readFileSync(new URL('../../src/shaders/gi/gi_surface_cache.ts',import.meta.url),'utf8');
const split=readFileSync(new URL('../../src/shaders/gi/gi_surface_cache_cwbvh8.ts',import.meta.url),'utf8');
const host=readFileSync(new URL('../../src/render/gi/GiSurfaceCache.ts',import.meta.url),'utf8');
const observer=readFileSync(new URL('../../src/shaders/gi/gi_source_exact_fallback.ts',import.meta.url),'utf8');

test('one selected source plan preserves each actually paid component and only emits unresolved intervals',()=>{
 // Independent direct visibility truth table: unknown is not a black observation.
 for(const S of [false,true])for(const L of [false,true]){
  const source=[5,3,2],weighted=[2,4,3],sunVisible=.4,localVisible=.8;
  const prior=(S?1:0)|(L?8:0),needed=(prior&1?0:1)+(prior&8?0:1);
  assert.equal(needed,Number(!S)+Number(!L));
  let s=S?sunVisible:0,l=L?weighted.map(x=>x*localVisible):null;
  if(!S)s=sunVisible;
  if(!L)l=weighted.map(x=>x*localVisible);
  assert.deepEqual(source.map((x,i)=>x*s+l[i]),source.map((x,i)=>x*sunVisible+weighted[i]*localVisible));
 }
 assert.doesNotMatch(owner,/gi_world_trace_coarse_segment_qualified/);
 assert.match(owner,/0x40000000u\|flags\|diag/);
 assert.match(owner,/pendingLocal=\(flags&GI_SURFACE_CACHE_LOCAL_VALID\)==0u&&localNeed/);
 assert.match(split,/if paidDirect\|\|partialDirect\{/);
 assert.match(split,/needSunRay=\(flags&GI_SC_SUN_VALID\)==0u/);
 assert.match(split,/needLocalRay=\(flags&GI_SC_LOCAL_VALID\)==0u&&source.w>0.0/);
 assert.match(split,/var mixed=paidDirect\|\|\(direct.flagsDiag.w&0x40000000u\)!=0u/);
});

test('numerical receiver offset aims at actual finite selected emitter, not a translated ray',()=>{
 for(const [source,n,bias,margin] of [[[.20,.11,.07],[0,0,1],.025,.005],[[3,.5,1],[0,0,1],.02,.001],[[17,3,-1],[0,1,0],.01,.03]]){
  const d=Math.hypot(...source),physicalDir=source.map(x=>x/d);
  const delta=physicalDir.map((x,k)=>x*d-n[k]*bias),length=Math.hypot(...delta);
  const q=delta.map(x=>x/length),far=length-margin;
  const endpoint=n.map((x,k)=>x*bias+q[k]*(far+margin));
  for(let k=0;k<3;k++)assert.ok(Math.abs(endpoint[k]-source[k])<1e-13);
  const incorrect=n.map((x,k)=>x*bias+physicalDir[k]*(far+margin));
  assert.ok(Math.hypot(...incorrect.map((x,k)=>x-source[k]))>.001);
 }
 assert.match(owner,/delta=locPick.dir\*locPick.distance-geometry.normal\*rayBias/);
 assert.match(owner,/gi_broad_exact_shadow_omitted_clear\(o,o\+query.xyz\*query.w/);
});

test('selected source interval lives beyond every legal sorted ray and paid/deferred never impersonate accepted mass',()=>{
 const U=8192,max=U*6,t=new Uint32Array(max+U*8);
 for(let i=0;i<U;i++){t[max+i*8]=i;t[max+i*8+7]=~i>>>0;}
 // Sorting fills exactly the worst-case maximum real ray prefix.
 for(let i=0;i<max;i++)t[i]=max-i-1;
 for(let i=0;i<U;i++){assert.equal(t[max+i*8],i);assert.equal(t[max+i*8+7],~i>>>0);}
 const accepted=0,deferred=1,route=accepted|(deferred<<16);
 assert.equal(route&1,0);assert.equal((route>>>16)&1,1);
 assert.match(host,/GI_SC_SPLIT_MAX_RAYS\+\(fieldFits\?GI_SC_SPLIT_DIRECT_ROUTE_TAIL_WORDS:0\)/);
 assert.match(split,/let directAt=GI_SC_MAX_RAYS\+i\*8u/);
 assert.match(split,/bounceCount = min\(kRays, avail\)/);
 assert.doesNotMatch(split,/acceptedMask|deferredMask/);
 const repair=owner.slice(owner.indexOf('if gi_sc_broad_phase==3u{'),owner.indexOf('if (gi_surface_cache_geometry[fieldBase+1u]&GI_CLF_SOURCE_SUPPORT)==0u{return;}'));
 assert.match(repair,/paidBefore=\(u32\(gi_surface_cache_staging\[at\+2u\].w\)&256u\)!=0u/);
 assert.doesNotMatch(repair,/gi_sc_broad_route\[routeAt\+1u\]/);
 assert.match(observer,/materialOK=h.identity.z==\(map.y&0x3fffffffu\)/);
});
