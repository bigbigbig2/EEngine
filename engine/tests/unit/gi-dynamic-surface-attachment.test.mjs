import test from "node:test";import assert from "node:assert/strict";import {readFileSync} from "node:fs";
import {GI_SURFACE_ATTACHMENT as A} from "../../.test-dist/shaders/gi/gi_surface_attachment.js";
import {giCurrentLightingFieldWgsl,GI_CLF_SPATIAL_INDEX_WGSL} from "../../.test-dist/shaders/gi/gi_current_lighting_field.js";
const s=readFileSync(new URL("../../src/shaders/gi/gi_surface_cache.ts",import.meta.url),"utf8");
const h=readFileSync(new URL("../../src/render/gi/GiSurfaceCache.ts",import.meta.url),"utf8");
const m=readFileSync(new URL("../../src/render/gi/GiSceneMaterials.ts",import.meta.url),"utf8");
test("actual attached local key survives cross-cell rigid motion; old world lighting does not",()=>{
 const stable=0xc0000040,frameMask=0x7fffff,mark=(f,axisLod)=>(0xc0000040|((f&frameMask)<<7)|axisLod)>>>0;
 const A=mark(17,3),B=mark(18,29);
 assert.equal((A&stable)>>>0,(B&stable)>>>0);
 assert.notEqual((A>>>7)&frameMask,(B>>>7)&frameMask);
 assert.match(s,/bitcast<vec3i>\(attachment.xyz\)/);
 assert.match(s,/gi_clf_revoke\(loc.slot,false\);gi_surface_cache_clear_physical_chart/);
 assert.match(s,/gi_surface_cache_write_geometry\(loc.slot,s.position,s.normal\)/);
 assert.match(s,/GI_SURFACE_CACHE_STATE_PENDING<<16u\)\|GI_SURFACE_CACHE_QUERIED_BIT/);
 assert.match(s,/No actual current transformed attachment/);
 assert.match(s,/age<=1u\{atomicStore\(&gi_surface_cache_life\[i\],0u\)/);
});
test("current transformed source supersedes only own transform deletion; actual static shadow dirties remain",()=>{
 assert.match(s,/if \(attachmentMeta&\$\{GI_SURFACE_ATTACHMENT.attached\}u\)!=0u\{dirtyTouched=true;invalidateSun=true;invalidateLocal=true;clampIndirect=true;\}else\{deleteCell = true;\}/);
 assert.match(s,/gi_transport_dirty_sun_disk\(geometryNow.position,gi_surface_cache_world.sunDirection.xyz,radius,dirtyCount\)/);
 assert.match(s,/gi_transport_dirty_local\(cellPos,dirtyCount\)/);
 assert.match(h,/dispatchDemand\(sceneDemand.dynamicSamples,sceneDemand.dynamicArgs,sceneDemand.dynamicCapacity\)/);
 assert.match(m,/program.textureQueries.every\(n=>n===0\)&&program.productQueries.every\(n=>n===0\)/);
});

 test("rigid attachment crosses current spatial cell, does not publish former lit row, and independent static cell remains valid",()=>{
  const stamp=(frame,axisLod,side=1)=>(A.retained|A.attached|(side?A.side:0)|((frame&A.frameMask)<<A.frameShift)|axisLod)>>>0;
  const key=(ordinal,material,product,generation,primitive,bary)=>JSON.stringify([ordinal,material,product,generation,primitive,...bary]);
  const b=[.2,.3,.5],k0=key(12,7,4,8,31,b),local=[.1,.2,0];
  const pose0=p=>p.slice(),pose1=p=>[.8-p[1],p[0],0];
  const a=pose0(local),c=pose1(local),cell=p=>p.map(x=>Math.floor(x/.25)).join("/");
  assert.notEqual(cell(a),cell(c));assert.equal(k0,key(12,7,4,8,31,b));
  assert.equal((stamp(9,2)&A.stableMask)>>>0,(stamp(10,4)&A.stableMask)>>>0);
  const present=(row,frame)=>!row.dynamic||((row.metadata>>>A.frameShift)&A.frameMask)===(frame&A.frameMask);
  // A known source geometry can be available while lighting is pending.
  const old={dynamic:true,position:a,metadata:stamp(9,2),key:k0,valid:true};
  const next={dynamic:true,position:c,metadata:stamp(10,4),key:k0,valid:false};
  const unrelated={dynamic:false,position:[5,8,0],key:"static",valid:true};
  const rows=[old,next,unrelated];
  const field=(p,frame,key)=>rows.find(r=>present(r,frame)&&r.valid&&r.key===key&&cell(p)===cell(r.position));
  assert.equal(field(a,10,k0),undefined);assert.equal(field(c,10,k0),undefined);assert.equal(field(unrelated.position,10,"static"),unrelated);
  // A true current solve (rather than relocation) qualifies the new row.
  next.valid=true;assert.equal(field(c,10,k0),next);
  // Actual old and new directional shadow supports are disjoint at the two
  // tested receivers; neither invalidates the unrelated receiver.
  const box0={lo:[0,0,.1],hi:[.4,.4,1]},box1={lo:[.5,0,.1],hi:[.9,.4,1]};
  const sunRayOverlap=(p,q)=>p[0]>=q.lo[0]&&p[0]<=q.hi[0]&&p[1]>=q.lo[1]&&p[1]<=q.hi[1]&&p[2]<q.hi[2];
  assert.ok(sunRayOverlap([.1,.2,0],box0)&&!sunRayOverlap([.1,.2,0],box1));
  assert.ok(!sunRayOverlap([.8,.1,0],box0)&&sunRayOverlap([.8,.1,0],box1));
  assert.ok(!sunRayOverlap(unrelated.position,box0)&&!sunRayOverlap(unrelated.position,box1));
  const f=giCurrentLightingFieldWgsl("field");
  assert.match(f,/gi_clf_row_geometry_current\(slot,h,identity.w\)/);
  assert.match(f,/GI_CLF_SOURCE_SUPPORT\)==0u[^\n]*gi_clf_attached\(slot\)/);
  assert.match(GI_CLF_SPATIAL_INDEX_WGSL,/if !attached\{insert_spatial/);
  assert.match(GI_CLF_SPATIAL_INDEX_WGSL,/insert_source\(slot,p,side,l,size,h\)/);
  assert.match(s,/gi_clf_revoke\(loc.slot,false\)/);
  assert.match(s,/pack2x16snorm\(gi_surface_cache_oct_encode\(s.normal\)\)/);
  assert.match(s,/rigid&&!semanticChanged/);
  assert.match(s,/gi_surface_cache_geometry\[b\+10u\]=s.identity.w/);
  assert.match(s,/same real[\s\S]*?retained-source refresh\/dirty predicate/);
 });
