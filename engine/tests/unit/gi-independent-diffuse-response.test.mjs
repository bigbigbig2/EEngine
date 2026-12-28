import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../../src/shaders/gi/gi_independent_diffuse_response.ts',import.meta.url),'utf8');
const PI=Math.PI;
const gx=[.0694318442,.3300094782,.6699905218,.9305681558],gw=[.1739274226,.3260725774,.3260725774,.1739274226];
const clamp=(x)=>Math.min(1,Math.max(0,x));
const g=(mu)=>{const x=1-clamp(mu);return x*(.0571085289+x*(.491881867+x*(-.332181442+x*.0714429953)));};
const aperture=(mu,ao)=>ao===1?1:clamp((mu+.1)/Math.sqrt(1.0000001-ao));
function interval(a,b,c,l,h){
 const s0=Math.sin(l),s1=Math.sin(h),c0=Math.cos(l),c1=Math.cos(h),d=h-l,cs=s1-s0;
 return [a*d+b*cs+c*(c0-c1),a*cs+b*(d+s1*c1-s0*c0)/2+c*(s1*s1-s0*s0)/2];
}
function azimuth(a,b,c,mu,gc,gs,center){
 const r=Math.sqrt(1-mu*mu);if(mu*gc>=r*gs)return [2*PI*a,PI*b,2*a+PI*b/2];
 const hw=Math.acos(-mu*gc/(r*gs)),l=center-hw,h=center+hw,q=interval(a,b,c,l,h);
 let p=0;for(let k=-1;k<=1;k++){const lo=Math.max(l,2*PI*k-PI/2),hi=Math.min(h,2*PI*k+PI/2);if(hi>lo)p+=interval(a,b,c,lo,hi)[1];}
 return [...q,p];
}
function fast({rho,r,nv,gc,center,ao,slope}){
 const gs=Math.sqrt(1-gc*gc),vt=Math.sqrt(1-nv*nv);
 const [sx,sy,sz]=slope,a=1-2/3*(sx*gs*Math.cos(center)+sy*gs*Math.sin(center)+sz*gc);
 const af=1/(1+.2877934092*r),bf=r*af,ea=af+bf*.0725007729,ev=af+bf*g(nv);
 const ms=rho*rho*ea/Math.max(1-rho*(1-ea),1e-4)*(1-ev)/Math.max(1-ea,1e-5);
 const edges=[0,gs,nv,ao===1?0:clamp(Math.sqrt(1.0000001-ao)-.1),1].sort((a,b)=>a-b);
 let sum=0;for(let k=0;k<4;k++){const lo=edges[k],width=edges[k+1]-lo;if(width===0)continue;for(let i=0;i<4;i++){
 const mu=lo+width*gx[i],rad=Math.sqrt(1-mu*mu),[total,cosine,pos]=azimuth(a+sz*mu,sx*rad,sy*rad,mu,gc,gs,center);
 sum+=( (rho*af+ms*(1-af-bf*g(mu)))*total+rho*bf*rad*vt*(cosine+pos*(1/Math.max(mu,nv)-1)) )*width*gw[i]*mu*aperture(mu,ao)/PI;
 }}
 return sum;
}
// Independently integrate the un-factored production BRDF pointwise over
// actual visible azimuth. No analytical azimuth or split polar quadrature.
function reference({rho,r,nv,gc,center,ao,slope},nm=512,np=256){
 const gs=Math.sqrt(1-gc*gc),vt=Math.sqrt(1-nv*nv);
 const [sx,sy,sz]=slope,a=1-2/3*(sx*gs*Math.cos(center)+sy*gs*Math.sin(center)+sz*gc);
 const af=1/(1+.2877934092*r),bf=r*af,ea=af+bf*.0725007729,ev=af+bf*g(nv);
 let sum=0;for(let i=0;i<nm;i++){
 const mu=(i+.5)/nm,rad=Math.sqrt(1-mu*mu),hw=mu*gc>=rad*gs?PI:Math.acos(-mu*gc/(rad*gs));
 for(let j=0;j<np;j++){
 const phi=center-hw+2*hw*(j+.5)/np, x=rad*Math.cos(phi), y=rad*Math.sin(phi);
 const s=x*vt, ss=af+bf*s/(s>0?Math.max(mu,nv):1),el=af+bf*g(mu);
 const ms=(rho*rho*ea)/Math.max(1-rho*(1-ea),1e-4)*(1-el)*(1-ev)/Math.max(1-ea,1e-5);
 sum+=Math.max(0,rho*ss+ms)*Math.max(0,a+sx*x+sy*y+sz*mu)*mu*aperture(mu,ao)*2*hw/(PI*nm*np);
 }}
 return sum;
}
test('independent indirect only: genuine EON and no direct bank access',()=>{
 assert.match(source,/GI_INDEPENDENT_DIFFUSE_RESPONSE_WGSL/);
 assert.doesNotMatch(source,/field\.(?:localIrradiance|sunIrradiance|nonSolarIrradiance|directionMoment)/);
 assert.match(source,/field\.indirectMomentX/);
 assert.match(source,/openpbr_dielectric_diffuse_trans\(/);
 assert.match(source,/independentKind!=0u/);
 assert.match(source,/fn gi_idf_eon_albedo\(/);
 assert.match(source,/fn gi_idf_micro_mean\(/);
 assert.doesNotMatch(source,/array<f32,5>|gi_idf_azimuth/);
});
test('uniform white furnace, Lambert and EON; real mapped hemisphere and AO never amplifies',()=>{
 for(const r of [0,.25,.38,.48,1])for(const nv of [.05,.2,.6,1]){
 const q={rho:1,r,nv,gc:1,center:0,ao:1,slope:[0,0,0]};
 assert.ok(Math.abs(fast(q)-1)<.003,JSON.stringify(q)+' -> '+fast(q));
 for(const gc of [.25,.6,.9])for(const ao of [.45,.65,1]){
 const x=fast({...q,gc,ao});
 assert.ok(x>=0&&x<=1.003);assert.ok(x<=fast({...q,gc})+1e-12);
 }
 }
});
test('analytic angular product and small polar rule against independent high-resolution real EON quadrature',()=>{
 let maxAbs=0,maxRelative=0,worst=null,n=0;
 for(const r of [0,.25,.38,.48,.8])for(const nv of [.08,.4,.85])for(const gc of [.35,.75,1])for(const ao of [.45,.65,1]){
 const center=(n%5)*.77-1.6;
 // Real positive diffuse field: slope bound guarantees no negative anywhere.
 const slope=n%3===0?[.35,-.2,.1]:n%3===1?[-.28,.22,-.25]:[0,0,0];
 const q={rho:n%2?.45:.9,r,nv,gc,center,ao,slope};
 const a=fast(q),b=reference(q),e=Math.abs(a-b),rel=e/Math.max(b,.05);
 if(e>maxAbs){maxAbs=e;worst=q;}maxRelative=Math.max(maxRelative,rel);n++;
 }
 console.log({n,maxAbs,maxRelative,worst});
 assert.ok(maxAbs<.008);assert.ok(maxRelative<.02);
});

test('closed-form mapped Lambert branch integrates actual linear incident moment',()=>{
 for(const gc of [.25,.35,.6,.9,1])for(const center of [-1.4,.5,2.4]){
 const gs=Math.sqrt(1-gc*gc),ng=[gs*Math.cos(center),gs*Math.sin(center),gc],slope=[.35,-.2,.1];
 const q={rho:.8,r:0,nv:.5,gc,center,ao:1,slope};
 const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
 const a=1-2/3*dot(ng,slope),beta=(PI-Math.acos(gc))/2;
 const moment=ng.map((x,i)=>(2*gs*x+(i===2?4*beta:0))/(3*PI));
 const analytic=q.rho*(a*.5*(1+gc)+dot(moment,slope));
 assert.ok(Math.abs(analytic-reference(q,1024,512))<.0002,JSON.stringify({gc,center,analytic,ref:reference(q,1024,512)}));
 }
});
