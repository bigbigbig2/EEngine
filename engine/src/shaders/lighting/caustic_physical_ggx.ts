/** Private photon-flux (importance) transport for one actual solid interface.
 * Matches the Native isotropic GGX NDF and height-correlated Smith G.
 * A Fresnel-selected reflection (including TIR) retains its current medium;
 * transmission changes the medium, and receives authored tint only at entry.
 * No eta^-2 radiance factor on forward photon power. */
export const CAUSTIC_PHYSICAL_GGX_WGSL=/*wgsl*/`
struct CausticPhysicalSample {direction:vec3f,weight:vec3f,pdf:f32,valid:bool,transmitted:bool,delta:bool}
fn caustic_physical_null(d:vec3f,valid:bool)->CausticPhysicalSample {
 return CausticPhysicalSample(d,vec3f(0),0.0,valid,false,false);
}
fn caustic_physical_rand(seed:u32)->f32{
 var h=seed;h=(h^(h>>16u))*0x7feb352du;h=(h^(h>>15u))*0x846ca68bu;h=h^(h>>16u);
 return (f32(h>>9u)+0.5)/8388608.0;
}
fn caustic_physical_fresnel(cosI:f32,etaI:f32,etaT:f32)->f32{
 let ci=clamp(abs(cosI),0.0,1.0);let e=etaI/etaT;let st2=e*e*max(0.0,1.0-ci*ci);
 if st2>=1.0{return 1.0;}
 let ct=sqrt(max(0.0,1.0-st2));let a=etaI*ci;let b=etaT*ct;let c=etaT*ci;let d=etaI*ct;
 if !(a+b>0.0&&c+d>0.0){return 1.0;}
 let rs=(a-b)/(a+b);let rp=(c-d)/(c+d);return clamp((rs*rs+rp*rp)*0.5,0.0,1.0);
}
fn caustic_physical_lambda(a2:f32,c:f32)->f32{
 return 0.5*(sqrt(1.0+a2*max(0.0,1.0-c*c)/(c*c))-1.0);
}
fn caustic_physical_align(ns:vec3f,ng:vec3f,v:vec3f)->vec3f{
 let nv=dot(ns,v);if nv>0.0{return ns;}
 let gv=dot(ng,v);if !(gv>0.0)||dot(ns,ng)<0.0{return ng;}
 let blend=clamp((min(gv,0.001)-nv)/(gv-nv),0.0,1.0);let x=mix(ns,ng,blend);let l2=dot(x,x);
 if !(l2>1e-6){return ng;}let n=x*inverseSqrt(l2);
 if dot(n,v)>0.0&&dot(n,ng)>0.0{return n;}return ng;
}
fn caustic_physical_source_valid(word:u32)->bool{
 let rough=bitcast<f32>(word&0x7fffffffu);
 return (word&0x80000000u)!=0u&&rough>=0.0&&rough<=1.0;
}
fn caustic_physical_source_roughness(word:u32)->f32{return bitcast<f32>(word&0x7fffffffu);}
fn caustic_physical_sample(dirIn:vec3f,Ng:vec3f,Ns:vec3f,etaI:f32,etaT:f32,roughness:f32,transmission:f32,tint:vec3f,seed:u32,entering:bool)->CausticPhysicalSample{
 // Ng and Ns must be actual oriented front-facing geometric/shading normals.
 let v=-dirIn;let gv=dot(Ng,v);
 if !(gv>0.0&&etaI>=1.0&&etaI<100.0&&etaT>=1.0&&etaT<100.0&&roughness>=0.0&&roughness<=1.0&&transmission>0.0&&transmission<=1.0)||
    !all(tint>=vec3f(0))||!all(tint<=vec3f(1))||abs(dot(Ng,Ng)-1.0)>0.002||abs(dot(Ns,Ns)-1.0)>0.002||abs(dot(v,v)-1.0)>0.002{return caustic_physical_null(vec3f(0),false);}
 let n=caustic_physical_align(Ns,Ng,v);let nv=dot(n,v);
 if !(nv>0.0){return caustic_physical_null(vec3f(0),false);}
 let tintEntry=select(vec3f(1),tint,entering);
 if etaI==etaT{return CausticPhysicalSample(dirIn,tintEntry*transmission,1.0,true,true,true);}
 let delta=roughness==0.0;let alpha=roughness*roughness;let a2=alpha*alpha;
 var h=n;
 if !delta{
   let u=caustic_physical_rand(seed^0x91f63a17u);let phi=6.283185307179586*caustic_physical_rand(seed^0xac759e83u);
   // Tangent radius avoids the cancellation of 1-cos² at narrow roughness.
   let r=alpha*sqrt(u/(1.0-u));let axis=select(vec3f(0,0,1),vec3f(0,1,0),abs(n.z)>.99);
   let b=normalize(cross(axis,n));let t=cross(n,b);
   h=normalize(n+r*(b*cos(phi)+t*sin(phi)));
 }
 let vh=dot(v,h);let nh=dot(n,h);if !(vh>0.0&&nh>0.0){return caustic_physical_null(vec3f(0),true);}
 let F=caustic_physical_fresnel(vh,etaI,etaT);let T=(1.0-F)*transmission;let total=F+T;
 if !(total>0.0){return caustic_physical_null(vec3f(0),true);}
 let pR=F/total;let reflection=caustic_physical_rand(seed^0x8c62e29bu)<pR;
 let p=select(1.0-pR,pR,reflection);
 if !(p>0.0){return caustic_physical_null(vec3f(0),false);}
 var l=reflect(dirIn,h);if !reflection{l=refract(dirIn,h,etaI/etaT);}
 let l2=dot(l,l);if !(l2>0.0&&l2<1.01){return caustic_physical_null(vec3f(0),false);}
 l=l*inverseSqrt(l2);let gl=dot(Ng,l);let nl=dot(n,l);let lh=dot(l,h);
 if (reflection&&(gl<=0.0||nl<=0.0||lh<=0.0))||(!reflection&&(gl>=0.0||nl>=0.0||lh>=0.0)){return caustic_physical_null(l,true);}
 // Veach adjoint shading-normal correction: convert Ns transport to the
 // true Ng incoming/outgoing surface measure in forward importance mode.
 let correction=abs(nv*gl/(gv*nl));
 var pdf=p;var weight=select(tintEntry*T,vec3f(F),reflection)/p;
 if !delta{
   let q=h-n*nh;let denom=dot(q,q)+a2*nh*nh;
   let D=a2/(3.141592653589793*denom*denom);
   let G=1.0/(1.0+caustic_physical_lambda(a2,nv)+caustic_physical_lambda(a2,abs(nl)));
   var J=1.0/(4.0*vh);
   if !reflection{let eta=etaT/etaI;let den=vh+eta*lh;J=eta*eta*abs(lh)/(den*den);}
   pdf=p*D*nh*J;
   // Exact importance f*|Ns·l| / pdf with D and J cancelled symbolically.
   // Reflection: f*cos=F*D*G/(4*nv); transmission:
   // f*cos=T*D*G*eta²*|vh*lh|/(nv*(vh+eta*lh)²).
   weight*=G*vh/(nv*nh);
 }
 weight*=correction;
 let valid=pdf>0.0&&pdf<=3.402823466e38&&all(weight>=vec3f(0))&&all(weight<=vec3f(3.402823466e38));
 return CausticPhysicalSample(l,weight,pdf,valid,!reflection,delta);
}
`;
