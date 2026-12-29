import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const source=p=>readFileSync(new URL("../../src/"+p,import.meta.url),"utf8");
const world=source("shaders/gi/gi_surface_cache.ts"),split=source("shaders/gi/gi_surface_cache_cwbvh8.ts");
const field=source("shaders/gi/gi_current_lighting_field.ts"),host=source("render/gi/GiSurfaceCache.ts");
const incident=source("shaders/gi/gi_forward_incident.ts"),forward=source("shaders/gi/gi_forward_secondary.ts"), residual=source("shaders/gi/gi_field_diffuse_residual.ts");
const pi=Math.PI;
const dot=(a,b)=>a.reduce((s,v,i)=>s+v*b[i],0);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const scale=(a,s)=>a.map(v=>v*s);
const norm=a=>scale(a,1/Math.hypot(...a));
const basis=n=>{const t=norm(cross(Math.abs(n[2])<.999?[0,0,1]:[1,0,0],n));return [t,cross(n,t)];};
function polar(n,z,phi){const [t,b]=basis(n),r=Math.sqrt(Math.max(0,1-z*z));return norm(n.map((v,i)=>v*z+r*(t[i]*Math.cos(phi)+b[i]*Math.sin(phi))));}
function guide(axis,L,u,v){
 const n=[0,0,1],horizon=Math.sqrt(1-axis[2]**2),cosHalf=Math.min(.9999,Math.max(.5,2*L-1,horizon+.0005)),q=.75*L;
 if(axis[2]<=.04||cosHalf<=horizon)return [polar(n,Math.sqrt(1-u),2*pi*v),1];
 const d=u<q?polar(axis,1-(1-cosHalf)*u/q,2*pi*v):polar(n,Math.sqrt(1-(u-q)/(1-q)),2*pi*v);
 const cosN=Math.max(d[2],0),p=(1-q)*cosN/pi+q*(dot(d,axis)>=cosHalf?1/(2*pi*(1-cosHalf)):0);
 return [d,cosN/(pi*p)];
}
test("world photon guide changes proposals, not the physical backward integral or support",()=>{
 // Constant and nonuniform angular polynomials have analytic cosine
 // integrals: E[z]=2/3, E[x]=0, E[x^2]=1/4 and E[z^2]=1/2.
 const expected=[1,3+1/4+2*(2/3),.5],tol=.012,N=256;
 const cases=[[norm([0,0,1]),.9],[norm([.8,0,.6]),.65],[norm([.99,0,.05]),.95],[norm([1,0,.001]),.8]];
 for(const [axis,L] of cases){
  const value=[0,0,0]; let maxWeight=0;
  const q=.75*L;
  for(const [offset,mass] of [[0,q],[q,1-q]])for(let i=0;i<N;i++)for(let j=0;j<N;j++){
   const [d,w]=guide(axis,L,offset+mass*(i+.5)/N,(j+.5)/N);
   assert.ok(d[2]>=-1e-10&&w>=0&&w<=4+1e-12);
   const Li=[1,3+d[0]*d[0]+2*d[2],d[2]*d[2]];
   for(let k=0;k<3;k++)value[k]+=Li[k]*w*mass/(N*N);
   maxWeight=Math.max(maxWeight,w);
  }
  for(let k=0;k<3;k++)assert.ok(Math.abs(value[k]-expected[k])<tol,[axis,L,k,value[k],expected[k],maxWeight].join());
 }
 assert.match(world,/\(gi_surface_cache_geometry\[c\+5u\]&4u\)==0u/);
 assert.match(world,/gi_surface_cache_geometry\[c\+4u\]!=gi_surface_cache_geometry\[h\+3u\]\+1u/);
 assert.match(world,/cosN\/\(GI_SURFACE_CACHE_PI\*pdf\)/);
 assert.match(world,/rayRadiance\*=edgeProposal\.weight/);
 assert.match(world,/\(Li-sample\.xyz\)\*edgeProposal\.weight/);
 assert.match(world,/kRays==1u&&!edgeProposal\.guided/);
 assert.match(split,/broadMode&&\(paidDirect\|\|partialDirect\).*gi_clf_edge_proposal/);
 assert.match(split,/weightedLo=sampleLo\*sampleWeight/);
 assert.match(host,/spatialIndexed&&broadGroup&&broadProgram\)this\.publishWorldCausticProduct/);
 assert.match(host,/caustic\.leaseSerial!==lease/);
});
test("independent diffuse field never needs unknown local direct and cannot consume it twice",()=>{
 // Cosine-weighted constant radiance: E_ind=pi*L, diffuse Lo=rho*L.
 const C=[.2,1,3],rho=[.8,.4,.6],E=C.map(x=>pi*x),Lo=E.map((x,i)=>rho[i]*x/pi);
 for(let i=0;i<3;i++)assert.ok(Math.abs(Lo[i]-rho[i]*C[i])<1e-12);
 assert.match(field,/GI_CLF_INDEPENDENT_INDIRECT=16384u/);
 assert.match(field,/fn gi_clf_known_rank/);
 assert.match(world,/select\(indirect\+local,indirect,brick\)/);
 assert.match(world,/u32\(z\.w\)\|1024u/);
 assert.match(world,/\(u32\(z\.w\)&1024u\)==0u/);
 assert.match(incident,/FgiIncident\(diffuse\.xyz\+C\.xyz,false,true,16u\)/);
 assert.match(forward,/sampled\.diffuse=vec4f\(0\.0,0\.0,0\.0,s\.diffuse\.w\)/);
 assert.match(forward,/knownIndirect/);
 assert.match(residual,/0x80000000u/);
 // Distinct angular distributions can have identical first moments.
 // Explicitly verify a nonzero EON azimuth contribution is not encoded
 // in that same low-order product: no claim of arbitrary angular exactness.
 const x=[[Math.sqrt(.75),0,.5],[-Math.sqrt(.75),0,.5]],y=[[0,Math.sqrt(.75),.5],[0,-Math.sqrt(.75),.5]];
 const mean=a=>a[0].map((v,i)=>(v+a[1][i])/2);
 assert.deepEqual(mean(x),mean(y));
 const azimuth=a=>a.reduce((s,d)=>s+Math.max(0,d[0]*Math.sqrt(.75)),0)/2;
 assert.ok(Math.abs(azimuth(x)-.375)<1e-12&&azimuth(y)===0);
});

test("same oriented support rotates only the low-frequency angular model and preserves its cosine mass",()=>{
 const normal=[0,0,1],a=[.4,.2,.3],L=1-.3*2/3;
 for(const angle of [0,.015,.035,.044]){
  const target=[Math.sin(angle),0,Math.cos(angle)],k=cross(normal,target),c=dot(normal,target);
  assert.ok(c>=.999);
  const rotate=v=>{const t=cross(k,v),u=cross(k,t);return v.map((x,i)=>x+t[i]+u[i]/(1+c));};
  const moved=rotate(a);
  assert.ok(Math.abs(L+2/3*dot(moved,target)-1)<1e-12);
  for(let j=0;j<32;j++){
   const d=polar(normal,(j+.5)/32,j*2.399963229728653),nd=rotate(d);
   assert.ok(dot(nd,target)>0);
   assert.ok(Math.abs(dot(a,d)-dot(moved,nd))<1e-12);
  }
 }
 const helper=source("shaders/gi/gi_independent_diffuse_response.ts");
 assert.match(helper,/supportCos<.999/);
 assert.match(helper,/gi_idf_rotate/);
 assert.match(incident,/let field=gi_current_lighting_field\(p,hitGeometric.xyz,hit.identity,hit.geometry,wave.z\)/);
 assert.match(incident,/if diffuseSupported&&field.indirectValid\{/);
 assert.doesNotMatch(incident,/gi_secondary_visible_lighting/);
});

test("current singular path is separate from regular guide/edge history and preserves lobe ownership",()=>{
 const E=[.25,2,7],regular=[3,4,5],direct=[1,1,1],rho=.6;
 // Forward-only source enters the actual local response once. A distinct
 // downstream diffuse edge legitimately consumes that endpoint Lo.
 const C=E.map(x=>rho*x/pi),D=direct.map(x=>rho*x/pi),B=regular.map(x=>rho*x/pi);
 const output=C.map((x,i)=>x+D[i]+B[i]);
 for(let i=0;i<3;i++)assert.ok(Math.abs(output[i]-rho*(E[i]+regular[i]+direct[i])/pi)<1e-12);
 assert.match(field,/GI_CLF_CAUSTIC_WORDS=12/);
 assert.match(field,/gi_clf_outgoing_with_singular/);
 assert.match(field,/C\.pending\|\|\(C\.ready&&any\(C\.irradiance>vec3f\(0.0\)\)&&!C\.broad\)/);
 const observe=world.slice(world.indexOf("fn gi_clf_observe("),world.indexOf("fn gi_clf_edge_seq("));
 assert.doesNotMatch(observe,/gi_clf_singular|CAUSTIC/);
 const response=source("shaders/gi/gi_current_lighting_response.ts");
 assert.match(response,/let C=gi_field_singular_response\(m,g,field\)/);
 assert.match(response,/rgb\+=C\.xyz/);
 assert.match(incident,/FgiIncident\(C\.xyz,false,true,32u\)/);
 assert.match(forward,/if residual\.w==1\.0\{sampled\.diffuse=vec4f\(0\.0,0\.0,0\.0,s\.diffuse\.w\)/);
 assert.match(forward,/if residual\.w==3\.0\{sec_seed_pending/);
 const flags=new Uint32Array(new Float32Array([0,.123,456]).buffer);
 for(const covered of [false,true]){
   const r=flags[0]|0x80000000,g=flags[1]|(covered?0x80000000:0),b=flags[2];
   assert.equal((r>>>31),1);assert.equal(Boolean(g>>>31),covered);assert.equal(b>>>31,0);
   assert.deepEqual([...new Float32Array(new Uint32Array([r&0x7fffffff,g&0x7fffffff,b]).buffer)],[...new Float32Array([0,.123,456])]);
 }
 // Singular-only residual adds actual C but does not delete a diffuse lobe;
 // pending residue is never an apparently black complete sample.
 assert.match(residual,/select\(2\.0,1\.0,\(g&0x80000000u\)!=0u\)/);
 assert.match(residual,/vec4f\(0\.0,0\.0,0\.0,3\.0\)/);
});
