import test from "node:test";import assert from "node:assert/strict";import {readFileSync} from "node:fs";
const r=p=>readFileSync(new URL("../../src/"+p,import.meta.url),"utf8");
const s=r("shaders/gi/gi_world_caustic_deposit.ts"),h=r("render/gi/GiWorldCausticDeposit.ts");
test("world Epanechnikov photon density integrates to actual incident flux independent of radius",()=>{
 for(const R of [.0625,.125,.25,.5]){
  let mass=0;const n=100000,dr=R/n;
  for(let j=0;j<n;j++){const x=(j+.5)*dr;mass+=2*Math.PI*x*dr*(2/(Math.PI*R*R)*(1-x*x/(R*R)));}
  assert.ok(Math.abs(mass-1)<1e-8);
 }
 assert.match(s,/kernel=2.0\/\(3.141592653589793\*r2\)\*\(1.0-d2\/r2\)/);
 assert.match(s,/photon_accumulate\(slot,flux\*kernel,wi,singular\)/);
 assert.doesNotMatch(s,/view_proj|wi_footprint\.w/);
});
test("complete actual-source chain, canonical level dedup and sparse current publication",()=>{
 assert.match(s,/node\/GI_CLF_CAPACITY!=level/);
 assert.match(s,/level!=select\(0u,1u,radius>.125\)/);
 assert.match(s,/!gi_clf_row_geometry_current\(slot,h,actual\)/);
 assert.match(s,/geometry\[h\+2u\]!=atomicLoad\(&scratch\[11\]\)/);
 assert.match(s,/atomicCompareExchangeWeak/);
 assert.match(s,/geometry\[b\+5u\]=published/);
 assert.match(s,/geometry\[b\+4u\]=geometry\[h\+3u\]\+1u/);
 assert.match(h,/product.commandId!==command.id/);
 assert.match(h,/pass.dispatchWorkgroupsIndirect\(args,0\)/);
 assert.match(h,/budget.currentBytes\+required>budget.ceiling/);
});

test("same row independent singular energy and continuous proposal; current stamp retires absent class",()=>{
 const sample=(events)=>{let E=[0,0,0],m=[0,0,0],g=[0,0,0],sw=0,gw=0;
 for(const e of events){const w=e.E[0]*.2126+e.E[1]*.7152+e.E[2]*.0722;
 if(e.singular){E=E.map((x,i)=>x+e.E[i]);m=m.map((x,i)=>x+w*e.wi[i]);sw+=w;}
 else{g=g.map((x,i)=>x+w*e.wi[i]);gw+=w;}}
 return {E,m:m.map(x=>sw?x/sw:0),g:g.map(x=>gw?x/gw:0),gw};};
 const delta={singular:true,E:[3,2,1],wi:[0,0,1]},ordinary={singular:false,E:[100,100,100],wi:[0,1,0]};
 assert.deepEqual(sample([delta,ordinary]).E,delta.E);assert.deepEqual(sample([delta,ordinary]).m,[0,0,1]);assert.deepEqual(sample([delta,ordinary]).g,[0,1,0]);assert.deepEqual(sample([ordinary]).E,[0,0,0]);assert.equal(sample([delta]).gw,0);
 assert.match(s,/CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA/);
 assert.match(s,/if singular\s*\{\s*ok=photon_add\(b,E.x\)/);
 assert.match(s,/select\(7u,3u,singular\)/);
 assert.match(s,/for\(var i=0u;i<12u;i\+\+\)\{geometry\[b\+i\]=0u;\}/);
 assert.match(s,/PHOTON_SINGULAR_FAILED[^}]+published\|=2u/);
 assert.match(s,/PHOTON_GUIDE_FAILED[^}]+published\|=8u/);
 assert.match(s,/geometry\[b\+7u\]=bitcast<u32>\(gw\);\s*published\|=4u/);
});

test("only actual pure diffuse compact material qualifies broad singular outgoing",()=>{
 const allowed=(words,sourceSimple)=>sourceSimple&&(words[0]>>>24)===0&&(words[2]>>>16)===0&&(words[2]&0x8000)===0;
 assert.equal(allowed([0x00ffffff,0,0],true),true);
 assert.equal(allowed([0xabffffff,0,0],true),false);
 assert.equal(allowed([0x00ffffff,0,0xabcd0000],true),false);
 assert.equal(allowed([0x00ffffff,0,0xbc00],true),false);
 assert.equal(allowed([0x00ffffff,0,0],false),false);
 assert.match(s,/w0.a!=0.0\|\|\(w2>>16u\)!=0u\|\|independentKind!=0u/);
 assert.match(s,/Lo=w0.rgb\*gi_clf_rgb\(c\)/);
 assert.match(s,/geometry\[c\+11u\]=1u/);
 assert.match(h,/actualMaterial\?p.publishMaterial:p.publish/);
});
