import assert from "node:assert/strict";
import test from "node:test";
import {GI_DIELECTRIC_TRANSPORT_WGSL as code} from "../.test-dist/shaders/gi/gi_dielectric_transport.js";
const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0),mul=(a,k)=>a.map(v=>v*k),sub=(a,b)=>a.map((v,i)=>v-b[i]);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const normalized=v=>mul(v,1/Math.hypot(...v)),n=[0,0,1];
const h=(theta,phi)=>[Math.sin(theta)*Math.cos(phi),Math.sin(theta)*Math.sin(phi),Math.cos(theta)];
function reflected(v,half){return sub(mul(half,2*dot(v,half)),v);}
function flipped(v){return sub(v,mul(n,2*dot(n,v)));}
function area(fn,t,p){
 const e=1e-6,dx=mul(sub(fn(t+e,p),fn(t-e,p)),1/(2*e)),dy=mul(sub(fn(t,p+e),fn(t,p-e)),1/(2*e));
 return Math.hypot(...cross(dx,dy));
}
test("thin GGX transmission has same actual solid-angle Jacobian as reflection",()=>{
 for(const v of [[0,0,1],normalized([.4,.15,1]),normalized([-.65,.2,1])]){
  for(const [t,p] of [[.1,.3],[.24,1.2],[.31,2.1]]){
   const reflection=(theta,phi)=>reflected(v,h(theta,phi)),transmission=(theta,phi)=>flipped(reflection(theta,phi));
   const jac=4*Math.abs(dot(v,h(t,p))),ar=area(reflection,t,p),at=area(transmission,t,p);
   assert.ok(Math.abs(ar/Math.sin(t)-jac)<1e-7);
   assert.ok(Math.abs(at-ar)<1e-10);
   const r=reflection(t,p),q=transmission(t,p);
   assert.ok(dot(r,n)>0&&dot(q,n)<0,"controls stay in actual reflection/transmission support");
   assert.ok(Math.abs(Math.hypot(...q)-1)<1e-12);
  }
 }
 // Production code uses the exact same reflection Jacobian in the thin
 // branch, not the solid refraction eta-squared measure or stack transition.
 const thin=code.slice(code.indexOf("if thin{\n    // KHR_materials_transmission"),code.indexOf("let hv=v+eta*l"));
 assert.ok(thin.includes("ggx_visible_projected_density(d,nv,vh,a)/(4.0*vh)")&&thin.includes("dielectric_thin_G")&&!thin.includes("eta*eta"));
 assert.ok(code.includes("!reflectBranch&&!thin,false"));
});
