/** Shared physical dielectric interface estimator. Consumes the exact Native
 * dielectric tail and actual incident/outgoing medium IOR; no camera proxy,
 * fake slab depth, or conditional rejection sampling. All returned weights
 * use the radiance convention: eta_t/eta_i Jacobian and its reciprocal-square
 * transport factor, with Beer applied separately by the actual path state.
 * Dependencies: GI_SECONDARY_BRDF_WGSL (sec_mat, fgi_rand, fgi_basis,
 * prepare_direct_physical, authored_independent_lambda, SurfaceGeometry).
 */
export const GI_DIELECTRIC_DELTA_WGSL=/* wgsl */ `
struct DielectricEval {value:vec3f,pdf:f32,valid:bool}
struct DielectricDirection {direction:vec3f,weight:vec3f,pdf:f32,valid:bool,transmitted:bool,changesMedium:bool,delta:bool}
fn dielectric_zero(l: vec3f, valid: bool) -> DielectricDirection {
  return DielectricDirection(l, vec3f(0.0), 0.0, valid, false, false, false);
}

// Exact IEEE equality only: approximate tolerances bypass Total Internal
// Reflection and grazing Fresnel when eta_i > eta_t by even a tiny delta.
fn dielectric_index_matched(eta_i: f32, eta_t: f32) -> bool {
  return eta_i == eta_t;
}

// Smooth vertex normals on curved/beveled glass can tilt past the view horizon
// while the geometric face is genuinely incident (gv > 0, nv <= 0). Both eval
// and sample apply this identical deterministic alignment so PDF and BSDF stay
// consistent; non-grazing hits (nv > 0) are returned bit-for-bit unchanged.
fn dielectric_align_normal(shading: vec3f, geometric: vec3f, viewDir: vec3f) -> vec3f {
  let nv = dot(shading, viewDir);
  if (nv > 0.0) {
    return shading;
  }
  let gv = dot(geometric, viewDir);
  if (!(gv > 0.0) || dot(shading, geometric) < 0.0) {
    return geometric;
  }
  let minCos = min(gv, 0.001);
  let denom = gv - nv;
  if (!(denom > 0.0)) {
    return geometric;
  }
  let blend = clamp((minCos - nv) / denom, 0.0, 1.0);
  let blended = shading * (1.0 - blend) + geometric * blend;
  let len2 = dot(blended, blended);
  if (!(len2 > 1.0e-6)) {
    return geometric;
  }
  let aligned = blended * inverseSqrt(len2);
  if (dot(aligned, viewDir) > 0.0 && dot(aligned, geometric) > 0.0) {
    return aligned;
  }
  return geometric;
}
fn dielectric_fresnel_exact(cos_i:f32,eta_i:f32,eta_t:f32)->f32 {
  let ci=clamp(abs(cos_i),0.0,1.0);let eta=eta_i/eta_t;
  let sin_t2=eta*eta*max(0.0,1.0-ci*ci);
  if sin_t2>=1.0{return 1.0;}
  let ct=sqrt(max(0.0,1.0-sin_t2));
  let a=eta_i*ci;let b=eta_t*ct;let c=eta_t*ci;let d=eta_i*ct;
  if !(a+b>0.0&&c+d>0.0){return 1.0;}
  let rs=(a-b)/(a+b);let rp=(c-d)/(c+d);
  return clamp(0.5*(rs*rs+rp*rp),0.0,1.0);
}
fn dielectric_tint(tail:GiSecondaryMaterial,entering:bool,thin:bool)->vec3f{
  // Existing physical source convention: authored surface tint belongs once
  // to a complete solid-medium entry, not every internal Fresnel bounce.
  return select(vec3f(1.0),tail.diffuse.rgb,entering||thin);
}
`;

export const GI_DIELECTRIC_TRANSPORT_WGSL=/* wgsl */ `
${GI_DIELECTRIC_DELTA_WGSL}
fn dielectric_diffuse(base:GiSecondaryMaterial,geom:SurfaceGeometry,l:vec3f)->vec3f {
  if dot(geom.geometric_normal,l)<=0.0{return vec3f(0.0);}
  var m=sec_mat(base);m.independentKind=0u;m.independentGlossyNormal=geom.shading_normal;
  let response=prepare_direct_physical(l,geom,m);
  return response.diffuse*(response.no_l*RECIPROCAL_PI);
}
fn dielectric_proposals(base:GiSecondaryMaterial,tail:GiSecondaryMaterial)->f32{
  let d=max(base.diffuse.r,max(base.diffuse.g,base.diffuse.b));
  let t=max(tail.diffuse.r,max(tail.diffuse.g,tail.diffuse.b))*tail.diffuse.w;
  let s=t+max(base.specular.r,max(base.specular.g,base.specular.b));
  let hasD=d>0.0;let hasS=tail.diffuse.w>0.0||any(base.specular.rgb>vec3f(0.0))||base.specular.w>0.0;
  if !hasD||!hasS{return select(0.0,1.0,hasD);}
  // Full support source-weighted mixture, shared by sample and evaluation.
  let scale=max(d,s);let pd=(d/scale)/(d/scale+s/scale);
  if !(pd>0.0&&pd<1.0){return 0.5;}return pd;
}
fn dielectric_D(n:vec3f,h:vec3f,alpha:f32)->f32{
  let nh=dot(n,h);if !(nh>0.0&&alpha>0.0){return 0.0;}
  let a2=alpha*alpha;let t=h-n*nh;let denom=dot(t,t)+a2*nh*nh;
  return a2/(PI*denom*denom);
}
fn dielectric_G(alpha:f32,nv:f32,nl:f32)->f32{
  if !(nv>0.0&&nl>0.0){return 0.0;}
  let a2=alpha*alpha;
  return 1.0/(1.0+authored_independent_lambda(1u,a2,nv)+authored_independent_lambda(1u,a2,nl));
}
// glTF thin-surface transmission uses separable Smith masking with the
// orientation of the actual (possibly transmitted) vector, not a solid
// refracted half-vector Jacobian.
fn dielectric_thin_G1(alpha:f32,nhdir:f32,ndir:f32)->f32{
  if !(ndir!=0.0&&nhdir/ndir>0.0){return 0.0;}
  return 1.0/(1.0+authored_independent_lambda(1u,alpha*alpha,abs(ndir)));
}
fn dielectric_thin_G(alpha:f32,nv:f32,nl:f32,vh:f32,lh:f32)->f32{
  return dielectric_thin_G1(alpha,vh,nv)*dielectric_thin_G1(alpha,lh,nl);
}
fn dielectric_base_eval(base:GiSecondaryMaterial,tail:GiSecondaryMaterial,geom:SurfaceGeometry,l:vec3f,eta_i:f32,eta_t:f32,entering:bool,thin:bool)->DielectricEval{
  let kind=bitcast<u32>(base.glossy.w);
  let v=geom.view_direction;
  let gv=dot(geom.geometric_normal,v);
  let gl=dot(geom.geometric_normal,l);
  if !(gv>0.0&&eta_i>0.0&&eta_t>0.0)||tail.normal.y>0.0{return DielectricEval(vec3f(0.0),0.0,false);}
  let n=dielectric_align_normal(geom.shading_normal,geom.geometric_normal,v);
  let geomEff=SurfaceGeometry(n,geom.geometric_normal,geom.position,v);
  let nv=dot(n,v);
  let nl=dot(n,l);
  if !(nv>0.0){return DielectricEval(vec3f(0.0),0.0,false);}
  let pd=dielectric_proposals(base,tail);let same=gl>0.0&&nl>0.0;
  let diffuse=select(vec3f(0.0),dielectric_diffuse(base,geomEff,l),same);
  let pdfD=select(0.0,nl*RECIPROCAL_PI,same);
  if kind==7u{return DielectricEval(diffuse,pd*pdfD,true);} // only continuous diffuse at delta
  if kind!=6u{return DielectricEval(vec3f(0.0),0.0,false);}
  if (!thin && dielectric_index_matched(eta_i, eta_t)) {
    return DielectricEval(diffuse, pd * pdfD, true);
  }
  let a=base.normal.w*base.normal.w;
  if !(a>0.0){return DielectricEval(vec3f(0.0),0.0,false);}
  let eta=eta_t/eta_i;let trans=tail.diffuse.w;
  if same{
    let hv=v+l;let h2=dot(hv,hv);
    if !(h2>0.0){return DielectricEval(diffuse,pd*pdfD,true);}
    let h=hv*inverseSqrt(h2);let vh=dot(v,h);let nh=dot(n,h);
    if !(vh>0.0&&nh>0.0){return DielectricEval(diffuse,pd*pdfD,true);}
    let f=dielectric_fresnel_exact(vh,eta_i,eta_t);let den=f+(1.0-f)*trans;
    let pr=select(0.0,f/den,den>0.0);let d=dielectric_D(n,h,a);let g=select(dielectric_G(a,nv,nl),dielectric_thin_G(a,nv,nl,vh,dot(l,h)),thin);
    let value=diffuse+vec3f(f*d*g/(4.0*nv));
    let pdf=pd*pdfD+(1.0-pd)*pr*d*nh/(4.0*vh);
    return DielectricEval(value,pdf,fgi_rgb_valid(value)&&pdf>=0.0&&pdf<=3.402823466e38);
  }
  if !(gl<0.0&&nl<0.0&&trans>0.0){return DielectricEval(vec3f(0.0),0.0,true);}
  if thin{
    // KHR_materials_transmission: reflect L across the macro plane to
    // obtain L', evaluate the same GGX normal proposal as reflection.
    // The plane flip preserves solid angle, no eta^2 transport/Jacobian.
    let reflectedL=l-2.0*nl*n;let hv=v+reflectedL;let h2=dot(hv,hv);
    if !(h2>0.0){return DielectricEval(vec3f(0.0),0.0,true);}
    let h=hv*inverseSqrt(h2);let vh=dot(v,h);let nh=dot(n,h);
    if !(vh>0.0&&nh>0.0){return DielectricEval(vec3f(0.0),0.0,true);}
    let f=dielectric_fresnel_exact(vh,eta_i,eta_t);let total=f+(1.0-f)*trans;
    let pt=select(0.0,(1.0-f)*trans/total,total>0.0);
    let d=dielectric_D(n,h,a);let g=dielectric_thin_G(a,nv,nl,vh,dot(l,h));
    let value=dielectric_tint(tail,entering,true)*((1.0-f)*trans*d*g/(4.0*nv));
    let pdf=(1.0-pd)*pt*d*nh/(4.0*vh);
    return DielectricEval(value,pdf,fgi_rgb_valid(value)&&pdf>=0.0&&pdf<=3.402823466e38);
  }
  let hv=v+eta*l;let h2=dot(hv,hv);
  if !(h2>0.0){return DielectricEval(vec3f(0.0),0.0,true);}
  var h=hv*inverseSqrt(h2);if dot(n,h)<0.0{h=-h;}
  let vh=dot(v,h);let lh=dot(l,h);let nh=dot(n,h);
  if !(vh>0.0&&lh<0.0&&nh>0.0){return DielectricEval(vec3f(0.0),0.0,true);}
  let f=dielectric_fresnel_exact(vh,eta_i,eta_t);let total=f+(1.0-f)*trans;
  let pt=select(0.0,(1.0-f)*trans/total,total>0.0);
  let jacDen=vh+eta*lh;let jac2=jacDen*jacDen;
  if !(jac2>0.0){return DielectricEval(vec3f(0.0),0.0,true);}
  let d=dielectric_D(n,h,a);let g=dielectric_G(a,nv,-nl);
  // Walter/PBRT radiance BTDF: the eta^2 Jacobian in pdf and reciprocal
  // eta^2 transport in f_t do not cancel in throughput.
  let value=dielectric_tint(tail,entering,false)*((1.0-f)*trans*d*g*abs(vh*lh)/(nv*jac2));
  let pdf=(1.0-pd)*pt*d*nh*(eta*eta*abs(lh)/jac2);
  return DielectricEval(value,pdf,fgi_rgb_valid(value)&&pdf>=0.0&&pdf<=3.402823466e38);
}
fn dielectric_base_sample(base:GiSecondaryMaterial,tail:GiSecondaryMaterial,geom:SurfaceGeometry,eta_i:f32,eta_t:f32,seed:u32,entering:bool,thin:bool)->DielectricDirection{
  let kind=bitcast<u32>(base.glossy.w);
  let v=geom.view_direction;
  let gv=dot(geom.geometric_normal,v);
  let trans=tail.diffuse.w;
  if !(gv>0.0&&eta_i>0.0&&eta_t>0.0&&trans>=0.0&&trans<=1.0&&(kind==6u||kind==7u))||tail.normal.y>0.0{return dielectric_zero(vec3f(0.0),false);}
  let n=dielectric_align_normal(geom.shading_normal,geom.geometric_normal,v);
  let geomEff=SurfaceGeometry(n,geom.geometric_normal,geom.position,v);
  let nv=dot(n,v);
  if !(nv>0.0){return dielectric_zero(vec3f(0.0),false);}
  let pd=dielectric_proposals(base,tail);let chooseDiffuse=fgi_rand(seed)<pd;
  let u=fgi_rand(seed^0x91f63a17u);let phi=6.283185307179586*fgi_rand(seed^0xac759e83u);
  if chooseDiffuse{
    let r=sqrt(u);let l=normalize(fgi_basis(n)*vec3f(r*cos(phi),r*sin(phi),sqrt(1.0-u)));
    let eval=dielectric_base_eval(base,tail,geomEff,l,eta_i,eta_t,entering,thin);
    if dot(l,geom.geometric_normal)<=0.0{return dielectric_zero(l,true);}
    if !eval.valid||!(eval.pdf>0.0){return dielectric_zero(l,false);}
    let weight=eval.value/eval.pdf;
    return DielectricDirection(l,weight,eval.pdf,fgi_rgb_valid(weight),false,false,false);
  }
  if (!thin && dielectric_index_matched(eta_i, eta_t)) {
    let pdf = 1.0 - pd;
    if (!(trans > 0.0) || !(pdf > 0.0)) {
      return dielectric_zero(-v, true);
    }
    let weight = dielectric_tint(tail, entering, false) * (trans / pdf);
    return DielectricDirection(-v, weight, pdf, fgi_rgb_valid(weight), true, true, true);
  }
  let delta=kind==7u;
  var h=n;
  if !delta{
    let a=base.normal.w*base.normal.w;
    if !(a>0.0){return dielectric_zero(vec3f(0.0),false);}
    let z=inverseSqrt(1.0+a*a*u/(1.0-u));let r=sqrt(max(1.0-z*z,0.0));
    h=normalize(fgi_basis(n)*vec3f(r*cos(phi),r*sin(phi),z));
  }
  let vh=dot(v,h);if !(vh>0.0){return dielectric_zero(vec3f(0.0),true);}
  let f=dielectric_fresnel_exact(vh,eta_i,eta_t);
  let t=(1.0-f)*trans;let sum=f+t;
  if !(sum>0.0){return dielectric_zero(vec3f(0.0),true);}
  let pr=f/sum;let reflectBranch=fgi_rand(seed^0x8c62e29bu)<pr;
  var l=reflect(-v,h);
  if !reflectBranch{if thin{l-=2.0*dot(n,l)*n;}else{l=refract(-v,h,eta_i/eta_t);}}
  let l2=dot(l,l);if !(l2>0.0&&l2<1.01){return dielectric_zero(vec3f(0.0),false);}
  l=normalize(l);let gl=dot(geom.geometric_normal,l);
  if (reflectBranch&&(gl<=0.0||dot(n,l)<=0.0))||(!reflectBranch&&(gl>=0.0||dot(n,l)>=0.0)){return dielectric_zero(l,true);}
  if delta{
    let branch=select(1.0-pr,pr,reflectBranch);let pdf=(1.0-pd)*branch;
    if !(pdf>0.0){return dielectric_zero(l,false);}
    let etaScale=select((eta_i/eta_t)*(eta_i/eta_t),1.0,thin);
    let value=select(dielectric_tint(tail,entering,thin)*(t*etaScale),vec3f(f),reflectBranch);
    let weight=value/pdf;
    return DielectricDirection(l,weight,pdf,fgi_rgb_valid(weight),!reflectBranch,!reflectBranch&&!thin,true);
  }
  let eval=dielectric_base_eval(base,tail,geomEff,l,eta_i,eta_t,entering,thin);
  if !eval.valid||!(eval.pdf>0.0){return dielectric_zero(l,false);}
  let weight=eval.value/eval.pdf;
  return DielectricDirection(l,weight,eval.pdf,fgi_rgb_valid(weight),!reflectBranch,!reflectBranch&&!thin,false);
}
// KHR_materials_clearcoat source layering: a neutral 1.5 top interface
// weights the base (including thin transmission and emission) by one minus
// the declared Schlick macro-normal layer weight. The top BRDF uses GGX.
// This follows the documented source closure, not a full layered medium.
fn dielectric_coat_weight(tail: GiSecondaryMaterial, v: vec3f) -> f32 {
  let x = 1.0 - clamp(dot(tail.glossy.xyz, v), 0.0, 1.0);
  let f = 0.04 + 0.96 * x * x * x * x * x;
  return tail.glossy.w * f;
}
fn dielectric_coat_weight_geom(tail: GiSecondaryMaterial, geom: SurfaceGeometry) -> f32 {
  let n = dielectric_align_normal(tail.glossy.xyz, geom.geometric_normal, geom.view_direction);
  let x = 1.0 - clamp(dot(n, geom.view_direction), 0.0, 1.0);
  let f = 0.04 + 0.96 * x * x * x * x * x;
  return tail.glossy.w * f;
}
fn dielectric_coat_eval(tail:GiSecondaryMaterial,geom:SurfaceGeometry,l:vec3f)->DielectricEval{
  let v=geom.view_direction;
  let n=dielectric_align_normal(tail.glossy.xyz,geom.geometric_normal,v);
  let nv=dot(n,v);let nl=dot(n,l);
  if !(nv>0.0){return DielectricEval(vec3f(0.0),0.0,false);}
  if !(nl>0.0&&dot(geom.geometric_normal,l)>0.0){return DielectricEval(vec3f(0.0),0.0,true);}
  let hv=v+l;let h2=dot(hv,hv);
  if !(h2>0.0){return DielectricEval(vec3f(0.0),0.0,true);}
  let h=hv*inverseSqrt(h2);let vh=dot(v,h);let nh=dot(n,h);
  if !(vh>0.0&&nh>0.0){return DielectricEval(vec3f(0.0),0.0,true);}
  let a=tail.emission.w*tail.emission.w;let d=dielectric_D(n,h,a);
  let g=dielectric_G(a,nv,nl);
  let value=vec3f(d*g/(4.0*nv));
  let pdf=d*nh/(4.0*vh);
  return DielectricEval(value,pdf,fgi_rgb_valid(value)&&pdf>=0.0&&pdf<=3.402823466e38);
}
fn dielectric_eval(base:GiSecondaryMaterial,tail:GiSecondaryMaterial,geom:SurfaceGeometry,l:vec3f,eta_i:f32,eta_t:f32,entering:bool,thin:bool)->DielectricEval{
  let b=dielectric_base_eval(base,tail,geom,l,eta_i,eta_t,entering,thin);
  if tail.glossy.w==0.0{return b;}
  if !thin||bitcast<u32>(base.glossy.w)!=6u||!b.valid{return DielectricEval(vec3f(0.0),0.0,false);}
  let c=dielectric_coat_eval(tail,geom,l);
  if !c.valid{return DielectricEval(vec3f(0.0),0.0,false);}
  let w = dielectric_coat_weight_geom(tail, geom);
  // Positive coat and base each retain support; use the actual declared
  // layer mixing weight as proposal probability with a representable floor
  // only for proposal support, never for physical contribution.
  let pc=clamp(w,0.0625,0.9375);
  let value=(1.0-w)*b.value+w*c.value;
  let pdf=(1.0-pc)*b.pdf+pc*c.pdf;
  return DielectricEval(value,pdf,fgi_rgb_valid(value)&&pdf>=0.0&&pdf<=3.402823466e38);
}
fn dielectric_sample(base:GiSecondaryMaterial,tail:GiSecondaryMaterial,geom:SurfaceGeometry,eta_i:f32,eta_t:f32,seed:u32,entering:bool,thin:bool)->DielectricDirection{
  if tail.glossy.w==0.0{return dielectric_base_sample(base,tail,geom,eta_i,eta_t,seed,entering,thin);}
  if !thin||bitcast<u32>(base.glossy.w)!=6u{return dielectric_zero(vec3f(0.0),false);}
  let w = dielectric_coat_weight_geom(tail, geom);
  let pc=clamp(w,0.0625,0.9375);
  var l=vec3f(0.0);
  if fgi_rand(seed^0x72d19fa3u)<pc{
    let v=geom.view_direction;
    let n=dielectric_align_normal(tail.glossy.xyz,geom.geometric_normal,v);
    let a=tail.emission.w*tail.emission.w;
    let u=fgi_rand(seed^0xe8a54d71u);let phi=6.283185307179586*fgi_rand(seed^0x13e2c5b7u);
    // Tangent radius form retains true small-angle GGX support.
    let r=a*sqrt(u/max(1.0-u,1.0e-20));
    let h=normalize(fgi_basis(n)*vec3f(r*cos(phi),r*sin(phi),1.0));
    if dot(v,h)<=0.0{return dielectric_zero(vec3f(0.0),true);}
    l=normalize(reflect(-v,h));
    if dot(n,l)<=0.0||dot(geom.geometric_normal,l)<=0.0{return dielectric_zero(l,true);}
  }else{
    let q=dielectric_base_sample(base,tail,geom,eta_i,eta_t,seed,entering,thin);
    if !q.valid||q.pdf==0.0{return q;} // exact base null event, not a drawn coat direction
    l=q.direction;
  }
  let e=dielectric_eval(base,tail,geom,l,eta_i,eta_t,entering,thin);
  if !e.valid||!(e.pdf>0.0){return dielectric_zero(l,false);}
  let weight=e.value/e.pdf;
  return DielectricDirection(l,weight,e.pdf,fgi_rgb_valid(weight),dot(geom.geometric_normal,l)<0.0,false,false);
}

`;
