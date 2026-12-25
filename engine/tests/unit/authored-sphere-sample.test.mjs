import test from "node:test";
import assert from "node:assert/strict";
import {sampleAuthoredSphere} from "../../src/shaders/authored_sphere_sample.ts";
const near=(a,b,tol=1e-10)=>assert.ok(Math.abs(a-b)<=tol*Math.max(1,Math.abs(b)),`${a} != ${b}`);
const delta=(a,b)=>a.map((x,i)=>x-b[i]);
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
function surface(p,c,r,u){
  const s=sampleAuthoredSphere(p,c,r,u);assert.ok(s.valid&&!s.delta);
  near(Math.hypot(...delta(s.position,c)),r);
  near(Math.hypot(...s.direction),1);
  near(Math.hypot(...delta(s.position,p))**2,s.distanceSq);
  near(dot(delta(s.position,p),s.direction),Math.sqrt(s.distanceSq));
  return s;
}
test("outside full spherical cap includes center and tangent boundary; actual first hit and uniform PDF",()=>{
  const p=[0,0,0],c=[0,0,5],r=.18;
  const cap=(r/5)**2/(1+Math.sqrt(1-(r/5)**2));
  near(surface(p,c,r,[0,0]).distanceSq,(5-r)**2);
  near(surface(p,c,r,[1,0]).distanceSq,25-r*r,1e-7);
  for(const x of [0,.01,.5,.99,1])for(const y of [0,.125,.5,.9,1]){
    const s=surface(p,c,r,[x,y]);near(s.pdfOmega*2*Math.PI*cap,1);
    near(dot(s.direction,[0,0,1]),1-x*cap);
    assert.ok(dot(delta(s.position,c),s.direction)<=1e-8,"must be near sphere surface");
    assert.deepEqual(s,sampleAuthoredSphere(p,c,r,[x,y]),"both consumers replay exact same xi");
  }
});
test("inside samples the full sphere and selects positive far hit",()=>{
  for(const p of [[0,0,0],[0,0,.15]])for(const x of [0,.25,.5,.75,1]){
    const s=surface(p,[0,0,0],.18,[x,.1]);
    near(s.pdfOmega*4*Math.PI,1);
    assert.ok(dot(s.position,s.direction)>0);
  }
});
test("zero radius is discrete; invalid radius, xi, coincident delta and zero hit are rejected",()=>{
  const s=sampleAuthoredSphere([0,0,0],[0,3,0],0,[.5,.3]);
  assert.deepEqual(s,{position:[0,3,0],direction:[0,1,0],distanceSq:9,pdfOmega:0,valid:true,delta:true});
  for(const [p,c,r,u] of [[[0,0,0],[0,0,0],0,[0,0]],[[0,0,0],[0,0,1],-1,[0,0]],[[0,0,0],[0,0,1],1,[1.1,0]],[[0,0,1],[0,0,0],1,[1,0]]]){
    assert.equal(sampleAuthoredSphere(p,c,r,u).valid,false);
  }
  near(surface([0,0,1],[0,0,0],1,[0,0]).distanceSq,4);
});
test("off-axis and distant cap retain actual source endpoint",()=>{
  surface([3,1,-9],[-2,8,14],.18,[.77,.34]);
  const s=surface([0,0,-1e5],[0,0,0],.18,[.77,.34]);
  assert.ok(s.pdfOmega>1e9);
});
