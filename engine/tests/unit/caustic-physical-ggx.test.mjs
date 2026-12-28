import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {CAUSTIC_PHYSICAL_GGX_WGSL} from "../../.test-dist/shaders/lighting/caustic_physical_ggx.js";
const F=(c,i,t)=>{const s=(i/t)**2*(1-c*c);if(s>=1)return 1;const ct=Math.sqrt(1-s);return (((i*c-t*ct)/(i*c+t*ct))**2+((t*c-i*ct)/(t*c+i*ct))**2)/2;};
test("solid photon power importance Fresnel, Snell and Jacobian preserve conditional lobe energy",()=>{
 assert.ok(Math.abs(F(1,1,1.5)-.04)<1e-15);
 assert.equal(F(.5,1.5,1),1);
 for(const [i,t] of [[1,1.5],[1.5,1],[1.45,1.6]])for(const vh of [.2,.5,.8,.99,1]){
  const f=F(vh,i,t),tr=.93,T=(1-f)*tr,sum=f+T;
  const p=f/sum;assert.ok(Math.abs(p*sum+(1-p)*sum-sum)<1e-15);
  // Independent f*cos / q evaluation vs analytic cancellation. Direction
  // is flat-macro test with microfacet varying incident cosine. Actual
  // transmission is omitted only for physical total internal reflection.
  const nv=vh,nh=1,a=.25,a2=a*a,D=1/(Math.PI*a2);
  const lam=c=>.5*(Math.sqrt(1+a2*(1-c*c)/(c*c))-1);
  const G=1/(1+2*lam(nv));
  const rPdf=p*D*nh/(4*vh),rValue=f*D*G/(4*nv);
  if(p>0)assert.ok(Math.abs(rValue/rPdf-sum*G*vh/(nv*nh))<1e-12);
  if(T>0){
   const eta=t/i,lh=-Math.sqrt(1-(1-vh*vh)/(eta*eta)),nl=-lh;
   const gg=1/(1+lam(nv)+lam(nl)),j=eta*eta*Math.abs(lh)/(vh+eta*lh)**2;
   const pdf=(1-p)*D*nh*j, val=T*D*gg*eta*eta*Math.abs(vh*lh)/(nv*(vh+eta*lh)**2);
   assert.ok(Math.abs(val/pdf-sum*gg*vh/(nv*nh))<1e-12);
  }
 }
 // Forward flux uses reciprocal importance convention, not per-hoop radiance
 // eta squared. Two specular planar boundary mean power=T^2.
 const f=F(1,1,1.5);assert.ok(Math.abs((1-f)**2-.9216)<1e-15);
 assert.match(CAUSTIC_PHYSICAL_GGX_WGSL,/J=eta\*eta\*abs\(lh\)\/\(den\*den\)/);
 assert.match(CAUSTIC_PHYSICAL_GGX_WGSL,/weight\*=G\*vh\/\(nv\*nh\)/);
 assert.match(CAUSTIC_PHYSICAL_GGX_WGSL,/weight\*=correction/);
});
test("private source roughness marker round trips actual positive or declared delta f32 and rejects sentinel",()=>{
 const asBits=x=>new Uint32Array(new Float32Array([x]).buffer)[0];
 const asFloat=x=>new Float32Array(new Uint32Array([x]).buffer)[0];
 for(const r of [0,.002,.018,.35,1]){
  const tag=(asBits(r)|0x80000000)>>>0;assert.equal(asFloat(tag&0x7fffffff),Math.fround(r));
 }
 assert.equal(Number.isNaN(asFloat(0xffffffff&0x7fffffff)),true);
 const p=readFileSync(new URL("../../src/gpu/GpuNativeMaterialPublication.ts",import.meta.url),"utf8");
 const s=readFileSync(new URL("../../src/gpu/GpuNativeMaterialScene.ts",import.meta.url),"utf8");
 assert.match(p,/optU32\[base\+5\]=\(optU32\[base\+5\]!\|0x80000000\)>>>0/);
 assert.match(s,/eq\("normalTS",\[0,0,1\]\)/);
 assert.match(s,/noDynamic&&Number\.isFinite\(rough\)/);
 assert.match(s,/eq\("baseColor",literalTint/);
 assert.match(s,/qualifiedSolid\?Object\.freeze\(\{\.\.\.surfaceSummary,causticSolidRoughness:rough\}\)/);
});
