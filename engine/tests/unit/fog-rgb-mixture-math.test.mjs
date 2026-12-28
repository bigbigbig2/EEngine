import test from "node:test";
import assert from "node:assert/strict";
const close=(a,b,eps=1e-10)=>assert.ok(Math.abs(a-b)<=eps*Math.max(1,Math.abs(a),Math.abs(b)),`${a} != ${b}`);
const sigma=[.0014,.00135,.00125],hi=Math.max(...sigma),lo=Math.min(...sigma);
const mean=v=>v.reduce((a,b)=>a+b,0)/v.length;
function ratios(H,event){const rel=sigma.map(s=>Math.exp(-(s-lo)*H));const denom=mean(rel.map((r,i)=>r*(event?sigma[i]/hi:1)));return rel.map(r=>r/denom);}
// Independent analytic integration by splitting only at the exact base crossing.
function layer(y,dy,D,base,k){if(k===0)return D;const times=[0,D];if(dy!==0){const z=(base-y)/dy;if(z>0&&z<D)times.splice(1,0,z);}let I=0;for(let i=1;i<times.length;i++){
 const a=times[i-1],b=times[i],L=b-a,h0=y+dy*a-base,h1=y+dy*b-base;
 if((h0+h1)/2<=0)I+=L;else if(dy===0)I+=L*Math.exp(-k*Math.max(h0,0));
 else{const x=k*Math.abs(h1-h0);I+=L*Math.exp(-k*Math.max(Math.min(h0,h1),0))*(-Math.expm1(-x)/x);}
 }return I;}
function inverse(y,dy,D,base,k,rate,target){ // optical-depth quantile oracle, monotonic independent bisection
 if(rate*layer(y,dy,D,base,k)<target)return null;let a=0,b=D;for(let i=0;i<80;i++){const m=(a+b)/2;if(rate*layer(y,dy,m,base,k)<target)a=m;else b=m;}return(a+b)/2;
}
test("analytic two-layer source integral and inverse at real boundary types",()=>{
 for(const [y,dy,D,base,k] of [[-4,1,18,0,.17],[4,-1,18,0,.17],[5,0,1000,0,.001],[5,1,1000,0,.01],[5,-1,1000,0,.01],[5,.5,10,0,0]]){
  const I=layer(y,dy,D,base,k);let numeric=0;const n=100000,ds=D/n;
  for(let j=0;j<n;j++)numeric+=Math.exp(-k*Math.max(y+dy*(j+.5)*ds-base,0))*ds;
  close(I,numeric,2e-7);for(const q of [.01,.25,.8]){const target=I*.0014*q;const t=inverse(y,dy,D,base,k,.0014,target);assert.notEqual(t,null);close(.0014*layer(y,dy,t,base,k),target);}
 }
 const y=-4,dy=.7,D=140,base=0,k=.17,second=.37;
 const both=layer(y,dy,D,base,k)+second*layer(y,dy,D,20,.08);
 // Independent minimum of layer events has this product survival.
 close(Math.exp(-sigma[0]*both),Math.exp(-sigma[0]*layer(y,dy,D,base,k))*Math.exp(-sigma[0]*second*layer(y,dy,D,20,.08)));
});
test("RGB mixture event/none and authored emission exact marginal identities",()=>{
 for(const H of [0,1,10,100,1000,10000,1e5,1e7]){
  const rel=sigma.map(s=>Math.exp(-(s-lo)*H));const q0=mean(rel);const qE=mean(rel.map((v,i)=>v*sigma[i]));const rn=ratios(H,false),re=ratios(H,true);
  for(let i=0;i<3;i++){
   close(q0*rn[i],rel[i]);close(qE*re[i],rel[i]*hi);
   close(qE*re[i]*(sigma[i]/hi),rel[i]*sigma[i]);
   assert.ok(rn[i]>=0&&rn[i]<=3&&re[i]>=0&&re[i]<=3*hi/lo);
  }
 }
});
test("air independent prefix and true escape source ownership are unbiased",()=>{
 const u=137,Hinf=540;const T=sigma.map(s=>Math.exp(-s*u)),Z=sigma.map(s=>Math.exp(-s*Hinf));
 const ratio=ratios(u,false);for(let i=0;i<3;i++)close(mean(T)*ratio[i],T[i]);
 // Full sky/Air source on no-event path and Air prefix on event path use
 // exactly the same actual proposal channel J. Their expectations join.
 for(let i=0;i<3;i++){
  const eventPrefix=mean(T.map((t,j)=>(t-Z[j])*(i===j?3:0)));
  const noEventSky=mean(Z.map((z,j)=>z*(i===j?3:0)));
  close(eventPrefix+noEventSky,T[i]);
  // Incorrect endpoint ratio on the Air prefix demonstrably differs.
  assert.ok(Math.abs(mean(T)*ratios(Hinf,false)[i]-T[i])>1e-4);
 }
});
