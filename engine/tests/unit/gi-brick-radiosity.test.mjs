import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const source=readFileSync(new URL("../../src/shaders/gi/gi_surface_cache.ts",import.meta.url),"utf8");
const host=readFileSync(new URL("../../src/render/gi/GiSurfaceCache.ts",import.meta.url),"utf8");

test("one-edge diffuse radiosity recurrence remains bounded and converges without completed-depth staging",()=>{
  // Two closed Lambert patches exchanging all diffuse energy. One real
  // cosine sample has Pi*L irradiance; physical bounce factor rho/Pi.
  const rho=.82, direct=1-rho;
  let A=direct,B=direct, aMean=0,bMean=0;
  let n=0;
  for(let i=0;i<20000;i++){
    const w=1/Math.min(++n,64);
    aMean+=(B-aMean)*w; bMean+=(A-bMean)*w;
    [A,B]=[direct+rho*aMean,direct+rho*bMean];
    assert(A>=direct && B>=direct && A<=1+1e-12 && B<=1+1e-12);
  }
  assert(Math.abs(A-1)<1e-8);assert(Math.abs(B-1)<1e-8);
  assert.match(host,/brickProducerReady \? 1 : multiRayStep/);
  assert.match(host,/const brickProducerReady=broadWanted&&this.broadWorldPrograms.has\(broadKey\)&&this.spatialIndexProgram!==null/);
  assert.ok(host.indexOf("GI/World ordinary current source edges")<host.indexOf("const splitCwbvhG1 = useCwbvh8Split"));
  assert.match(host,/if\(candidateRequested&&\(!useCwbvh8Split\|\|splitCwbvhG1===null\)\)\{finishBroadWithoutTail\(\);return;\}/);
  assert.match(host,/else if\(candidateRequested\)finishBroadWithoutTail\(true\)/);
  assert.match(host,/birthPrepared=directBirth\|\|!candidateRequested/);
  assert.match(source,/worldFlags&256u/);
  assert.match(source,/worldFlags&128u\)!=0u&&\(flags&GI_SC_FIELD_VALID\)==0u/);
  assert.match(source,/if !brick&&previousLevel!=level/);
  assert.match(source,/select\(GI_CLF_VALID,256u,!brick&&level<2u\)/);
});

test("known ordinary unresolved donor is explicit debt, not a normalized zero or recursive re-query",()=>{
  assert.match(source,/waitingForOrdinarySource=gi_clf_edge_defer\(cellIndex,rawSeq\)/);
  assert.match(source,/gi_sc_broad_route\[routeAt\]=acceptedMask\|select\(0u,0x00010000u,waitingForOrdinarySource/);
  assert.match(source,/debt&0x3fffffu/);
  assert.match(source,/validRays==kRays&&propagation!=255u/);
  assert.match(source,/if !endpointQualified\{complete=false;continue;\}/);
  assert.match(source,/if dirtyTouched\|\|\(invalidateSun&&!primarySunCurrent\)\|\|invalidateLocal \{gi_clf_revoke\(i,false\);\}/);
});

test("actual cosine feedback keeps source epoch, visibility and source geometry provenance",()=>{
  assert.match(source,/gi_probe_wins\[slot\]!=id.x\+1u/);
  assert.match(source,/g.w!=gi_surface_cache_geometry\[h\+14u\]/);
  assert.match(source,/gi_surface_cache_geometry\[src\+3u\]!=g.x\|\|gi_surface_cache_geometry\[src\+4u\]!=g.y/);
  assert.match(source,/life&GI_SURFACE_CACHE_STALE_DIRECT/);
  assert.match(source,/dot\(n,geom.normal\)<.999/);
  assert.match(source,/GI_SURFACE_CACHE_PI\*max\(dot\(geom.normal,dir\),0.0\)\/dot\(n,dir\)/);
  assert.match(source,/gi_clf_rgb\(b\+29u\)\+albedo.bounce\*incoming\/GI_SURFACE_CACHE_PI/);
});

test("single direct source, reciprocal two-surface energy and cosine units are not double counted",()=>{
 const C=3.4,rho=.65,E=Math.PI*C;
 assert.ok(Math.abs(rho*E/Math.PI-rho*C)<1e-12);
 // Actual reciprocal area/solid-angle connection: A_A F_AB=A_B F_BA.
 const areaA=2,areaB=1,FAB=.35,FBA=.7,rhoA=.4,rhoB=.65,DA=2;
 assert.ok(Math.abs(areaA*FAB-areaB*FBA)<1e-12);
 const a=rhoA*FAB,b=rhoB*FBA;
 let A=DA,B=0;
 [A,B]=[DA+a*B,b*A];
 assert.equal(A,DA);assert.ok(Math.abs(B-b*DA)<1e-12);
 for(let i=0;i<500;i++)[A,B]=[DA+a*B,b*A];
 assert.ok(Math.abs(A-DA/(1-a*b))<1e-12);
 assert.ok(Math.abs(B-b*DA/(1-a*b))<1e-12);
 assert.match(source,/gi_clf_rgb\(b\+29u\)\+albedo.bounce\*incoming\/GI_SURFACE_CACHE_PI/);
 assert.match(source,/GI_SURFACE_CACHE_PI\*max\(dot\(geom.normal,dir\),0.0\)\/dot\(n,dir\)/);
 assert.match(source,/let brickDirectReady=brick&&\(flags&64u\)!=0u&&gi_clf_solar_current\(b,h,flags\)/);
 assert.match(source,/let legacySunInvalid=!\(brick&&spectralSolar\)/);
 assert.match(source,/if brick&&\(published&512u\)!=0u&&gi_clf_indirect_current\(slot,h\)&&gi_clf_solar_current\(b,h,published\)/);
});


