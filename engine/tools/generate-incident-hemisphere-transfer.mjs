/** Offline finite-lobe hemisphere transfer table, generated from the actual
 * Native isotropic GGX / Maxwell Fresnel and independent GGX / Beckmann
 * equations in engine/src/shaders/lighting_brdf.ts. CPU only; no scene/GPU
 * dependent artifacts and no runtime precomputation.
 *
 * Usage from repo root: node engine/tools/generate-incident-hemisphere-transfer.mjs
 * The binary is little-endian rgba16f layers, with two layers per curve.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
const PI=Math.PI, R=48,V=48, RMIN=.03, VMIN=.05, MAX_CURVE=.18;
const DIELECTRIC_SLICES=10, CURVES=3+DIELECTRIC_SLICES;
const curveValues=Array.from({length:DIELECTRIC_SLICES},(_,i)=>i*MAX_CURVE/(DIELECTRIC_SLICES-1));
const clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x));
const DOT=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
const weights=[1/Math.sqrt(2*PI),Math.sqrt(3/(2*PI)),Math.sqrt(3/(2*PI)),Math.sqrt(5/(2*PI)),Math.sqrt(480/(19*PI)),Math.sqrt(15/(8*PI))];
function hemBasis(x,y,z){return [weights[0],weights[1]*(2*z-1),weights[2]*x,weights[3]*(6*z*z-6*z+1),weights[4]*x*(z-3/8),weights[5]*(x*x-y*y)];}
function gaussLegendre(n){const out=[];for(let i=0;i<Math.ceil(n/2);i++){let z=Math.cos(PI*(i+.75)/(n+.5)),pp=0;for(let j=0;j<64;j++){let p1=1,p2=0;for(let k=1;k<=n;k++){const t=p2;p2=p1;p1=((2*k-1)*z*p2-(k-1)*t)/k;}pp=n*(z*p1-p2)/(z*z-1);const z2=z-p1/pp;if(Math.abs(z2-z)<1e-15){z=z2;break;}z=z2;}const w=1/((1-z*z)*pp*pp);out.push([(1-z)/2,w]);if(i!==n-1-i)out.push([(1+z)/2,w]);}return out.sort((a,b)=>a[0]-b[0]);}
function lambdaB(a2,n){const t=a2*Math.max(1/(n*n)-1,0);if(t<.39)return 0;const a=1/Math.sqrt(t);return ((.396*a-1.259)*a+1)/((2.181*a+3.535)*a);}
function curveParams(x){const f0=clamp(x,1e-5,.99);return {f0,ior:Math.abs(f0-.04)<1e-3?1.5:(1+Math.sqrt(f0))/(1-Math.sqrt(f0)),inv:Math.abs(f0-.04)<1e-3?1.0416667:1/(1-f0)};}
function dielectric(c,p){
 const ct=Math.sqrt(Math.max(0,1-(1-c*c)/(p.ior*p.ior)));
 const ds=Math.max(c+p.ior*ct,1e-6),dp=Math.max(p.ior*c+ct,1e-6);
 const rs=(c-p.ior*ct)/ds,rp=(p.ior*c-ct)/dp;
 return clamp((clamp(.5*(rs*rs+rp*rp))-p.f0)*p.inv);
}
const make=()=>new Float64Array(8);
function integrate(r,nv,nodes,nphi,peaks=curveValues,phiOffset=.137){
 const result=Array.from({length:3+peaks.length},make),params=peaks.map(curveParams),vx=Math.sqrt(1-nv*nv),a=Math.max(r*r,1e-4),a2=a*a;
 const lv=Math.sqrt(nv*nv*(1-a2)+a2),lbv=lambdaB(a2,nv);
 const cs=Array.from({length:nphi},(_,i)=>Math.cos(2*PI*(i+phiOffset)/nphi)),ss=Array.from({length:nphi},(_,i)=>Math.sin(2*PI*(i+phiOffset)/nphi));
 for(let kind=0;kind<2;kind++)for(const [u,wu] of nodes){const tan2=kind===0?a2*u/(1-u):-a2*Math.log1p(-u),hz=1/Math.sqrt(1+tan2),hxy=Math.sqrt(Math.max(0,1-hz*hz)),hz2=hz*hz;const cw=wu/nphi;
  const D=kind===0?a2/(PI*(hxy*hxy+a2*hz2)**2):Math.exp(-hxy*hxy/(a2*hz2))/(PI*a2*hz2*hz2);
  for(let j=0;j<nphi;j++){
   const hx=hxy*cs[j],hy=hxy*ss[j],vh=vx*hx+nv*hz;if(!(vh>0))continue;
   const x=2*vh*hx-vx,y=2*vh*hy,z=2*vh*hz-nv;if(!(z>0))continue;
   const pdf=D*hz/(4*vh);if(!(pdf>0))continue;
   const K=kind===0?D*.5*z/Math.max(z*lv+nv*Math.sqrt(z*z*(1-a2)+a2),1e-6):D/(4*nv*(1+lbv+lambdaB(a2,z)));
   const kcw=cw*K/pdf,k2=kcw*K,b=hemBasis(x,y,z);
   function add(index,F){const target=result[index],w=kcw*F;for(let k=0;k<6;k++)target[k]+=w*b[k];target[6]+=k2*F*F;}
   if(kind===1){add(2,1);continue;}
   add(0,1);add(1,(1-clamp(vh))**5);
   for(let k=0;k<params.length;k++)add(k+3,dielectric(vh,params[k]));
  }
 }
 for(const c of result){const projected=c.slice(0,6).reduce((s,x)=>s+x*x,0),total=c[6];c[6]=Math.sqrt(total);c[7]=Math.sqrt(Math.max(0,total-projected));}
 return result;
}
const gridNodes=gaussLegendre(64),refNodes=gaussLegendre(160);
const data=new Float16Array(R*V*CURVES*8);
function idx(curve,k,r,v){return ((curve*2+(k>>2))*R*V+v*R+r)*4+(k&3);}
for(let v=0;v<V;v++){const nv=VMIN+(1-VMIN)*(v/(V-1))**2;for(let r=0;r<R;r++){const rough=RMIN+(1-RMIN)*(r/(R-1))**2,cell=integrate(rough,nv,gridNodes,128);for(let c=0;c<CURVES;c++)for(let k=0;k<8;k++)data[idx(c,k,r,v)]=cell[c][k];}}
const output=fileURLToPath(new URL("../src/shaders/transport/incident_hemisphere_transfer.rgba16f.bin",import.meta.url));
fs.writeFileSync(output,Buffer.from(data.buffer));
function bilinear(r,nv,curve){const xr=Math.sqrt(clamp((r-RMIN)/(1-RMIN)))*(R-1),yv=Math.sqrt(clamp((nv-VMIN)/(1-VMIN)))*(V-1),i=Math.floor(xr),j=Math.floor(yv),i1=Math.min(i+1,R-1),j1=Math.min(j+1,V-1),a=xr-i,b=yv-j;return Array.from({length:8},(_,k)=>(1-b)*((1-a)*data[idx(curve,k,i,j)]+a*data[idx(curve,k,i1,j)])+b*((1-a)*data[idx(curve,k,i,j1)]+a*data[idx(curve,k,i1,j1)]));}
function curveLookup(r,nv,f){const vf=clamp(f/MAX_CURVE)*(DIELECTRIC_SLICES-1),base=Math.floor(vf),t=vf-base,A=bilinear(r,nv,base+3),B=bilinear(r,nv,Math.min(base+1,DIELECTRIC_SLICES-1)+3);return A.map((x,i)=>x+(B[i]-x)*t);}
function mixK(a,b,f0,f90,weight=1){return Array.from({length:6},(_,k)=>weight*(f0*a[k]+(f90-f0)*b[k]));}
function ms(r,nv,f){const p=clamp(r,.002,1),p2=p*p,e=clamp(1-p2*(.39976+.24150*nv+.09411*p+1.26988*nv*p-.82848*nv*nv-.46991*p2),.28,1);return 1+f*(1/e-1);}
function nativeTransfer(r,nv,f0,f90,f0Peak,table){let A,B,C;if(table){A=bilinear(r,nv,0);B=bilinear(r,nv,1);C=curveLookup(r,nv,f0Peak);}else{const a=integrate(r,nv,refNodes,320,[f0Peak],.381);A=a[0];B=a[1];C=a[3];}
 const t=clamp((f0Peak-.08)/.1),d=f0===0&&f90>0?0:1-t*t*(3-2*t);const Q=B.map((x,i)=>x+(C[i]-x)*d);return mixK(A,Q,f0,f90,ms(r,nv,f0));}
function nativeTransferFromCell(r,nv,f0,f90,f0Peak,A,B,C){const t=clamp((f0Peak-.08)/.1),d=f0===0&&f90>0?0:1-t*t*(3-2*t);return mixK(A,B.map((x,i)=>x+(C[i]-x)*d),f0,f90,ms(r,nv,f0));}
function harmonicMoments(T){const c0=.2820947918,c1=.4886025119,c2=1.0925484306,c20=.31539156525252,c22=.54627421529604;const m0=T[0]/c0,mz=T[2]/c1,mx=T[3]/c1,qzz=(T[6]/c20+m0)/3,qxz=T[7]/c2,diff=T[8]/c22;return [weights[0]*m0,weights[1]*(2*mz-m0),weights[2]*mx,weights[3]*(6*qzz-6*mz+m0),weights[4]*(qxz-3/8*mx),weights[5]*diff];}
const proof=".local/diagnostics/phase2-transport-8bbb28338/native-sh2-transfer-feasibility.json";
const checks=[];
function compare(name,r,nv,exact,approx,origin){
 const d=approx.map((x,k)=>x-exact[k]),norm=Math.sqrt(DOT(exact,exact));
 const relL2=Math.sqrt(DOT(d,d))/Math.max(1e-12,norm),whiteRelative=Math.abs(d[0])/Math.max(1e-12,Math.abs(exact[0]));
 checks.push({name,r,nv,origin,relL2,whiteRelative,exact:[...exact],approx:[...approx]});
}
if(fs.existsSync(proof)){
 const old=JSON.parse(fs.readFileSync(proof,"utf8"));
 for(const row of old.rows.filter(x=>x.NgTiltDegrees===0))for(let j=0;j<3;j++){
  const r=row.roughness,nv=row.NdotV,ex=harmonicMoments(row.chans[j].transfer);
  let ap;
  if(row.material==="native_dielectric")ap=nativeTransfer(r,nv,.04,1,.04,true);
  else if(row.material==="native_metal")ap=nativeTransfer(r,nv,[.85,.55,.25][j],1,.85,true);
  else ap=bilinear(r,nv,row.material==="authored_independent_beckmann"?2:0).slice(0,6).map(v=>v*.8);
  compare(row.material+" channel"+j,r,nv,ex,ap,"independent prior raw");
 }
}
for(const r of [.03,.038,.065,.105,.21,.475,.635,.76,.915])for(const nv of [.05,.062,.113,.27,.63,.91]){
 const peaks=[.025,.065,.11,.17];
 const c=integrate(r,nv,refNodes,320,peaks,.381);
 for(let i=0;i<peaks.length;i++){
  const f=peaks[i],ex=nativeTransferFromCell(r,nv,f,1,f,c[0],c[1],c[3+i]),ap=nativeTransfer(r,nv,f,1,f,true);
  compare("off-grid Native dielectric f0="+f,r,nv,ex,ap,"independent high resolution quadrature");
 }
 for(const kind of [0,2])compare(kind===0?"off-grid independent GGX":"off-grid independent Beckmann",r,nv,c[kind].slice(0,6),bilinear(r,nv,kind).slice(0,6),"independent high resolution quadrature");
}
const report={qualification:"CPU offline physical transfer table; signed hemisphere orthogonal coefficients, no GPU/scene performance or high-frequency completeness claim",dimension:[R,V,CURVES*2],roughnessDomain:[RMIN,1],NoVDomain:[VMIN,1],curveValues,gridQuadrature:"NDF GL64 x phi128, squared-axis grid",referenceQuadrature:"prior independent NDF/VNDF proof plus off-grid GL160 x phi320",bytes:data.byteLength,sha256:createHash("sha256").update(Buffer.from(data.buffer)).digest("hex"),checks};
const dir=".local/diagnostics/phase2-transport-8bbb28338";
if(fs.existsSync(dir))fs.writeFileSync(dir+"/native-hemisphere-transfer-table.json",JSON.stringify(report,null,2));
const max=a=>Math.max(...a);
console.log(JSON.stringify({bytes:report.bytes,sha256:report.sha256,checks:checks.length,maxRelL2:max(checks.map(c=>c.relL2)),maxWhiteRelative:max(checks.map(c=>c.whiteRelative)),worst:checks.slice().sort((a,b)=>b.relL2-a.relL2).slice(0,5).map(c=>({name:c.name,r:c.r,nv:c.nv,error:c.relL2,white:c.whiteRelative}))},null,2));
