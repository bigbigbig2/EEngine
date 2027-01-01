// This file is part of the FidelityFX SDK.
//
// Copyright (C) 2024 Advanced Micro Devices, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files(the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and /or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions :
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

// SampleGGXVNDF adapted from FidelityFX SDK v1.1.4, ffx_sssr_intersect.h.
// Heitz, Sampling the GGX Distribution of Visible Normals, JCGT 7(4), 2018.
// http://jcgt.org/published/0007/04/01/paper.pdf
//
// Consumers include LIGHTING_BRDF_TYPES_WGSL and LIGHTING_BRDF_MATH_WGSL
// (including independent/OpenPBR mathematics and existing constants).
// This kernel only estimates one finite specular reflection closure. No
// delta, layered coat, film, fuzz, participating medium or BTDF is implied.
export const FINITE_SPECULAR_SAMPLING_WGSL = /* wgsl */ `
struct FiniteSpecularSample {
  direction: vec3f,
  pdf: f32,
  weight: vec3f, // actual BRDF * shading cosine / solid-angle proposal density
  status: u32, // 0 unresolved/unsupported, 1 physical zero (keep sample count), 2 actual ray
}
struct FiniteSpecularFrame {
  n: vec3f,
  t: vec3f,
  b: vec3f,
  a: vec2f,
  v: vec3f,
  kind:u32,
  valid:bool,
}
fn fs_unit(v:vec3f)->bool {
  let q=dot(v,v);return q>0.999&&q<1.001;
}
fn fs_nonnegative(v:vec3f)->bool {
  return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));
}
fn fs_local(f:FiniteSpecularFrame,w:vec3f)->vec3f {
  return vec3f(dot(f.t,w),dot(f.b,w),dot(f.n,w));
}
fn fs_world(f:FiniteSpecularFrame,w:vec3f)->vec3f {
  return f.t*w.x+f.b*w.y+f.n*w.z;
}
fn fs_unknown()->FiniteSpecularSample {
  return FiniteSpecularSample(vec3f(0.0),0.0,vec3f(0.0),0u);
}
fn fs_zero(w:vec3f,pdf:f32)->FiniteSpecularSample {
  return FiniteSpecularSample(w,pdf,vec3f(0.0),1u);
}
fn fs_frame(m:StandardMaterial,g:SurfaceGeometry)->FiniteSpecularFrame {
  var f:FiniteSpecularFrame;
  // Unsupported optical mixtures cannot claim a fully represented lobe.
  if !(m.roughness>0.0&&m.roughness<=1.0)||
    (m.independentKind>2u)||m.coatFactor!=0.0||m.thinFilmWeight!=0.0||
    m.fuzzWeight!=0.0||m.translucencyWeight!=0.0||m.opacity!=1.0||
    !fs_unit(g.geometric_normal)||!fs_unit(g.view_direction)||
    !fs_nonnegative(m.specularF0) {
    return f;
  }
  f.kind=m.independentKind;
  f.n=select(g.shading_normal,m.independentGlossyNormal,f.kind!=0u);
  if !fs_unit(f.n){return f;}
  let alpha=m.roughness*m.roughness;
  if !(alpha>0.0){return f;}
  // Ordinary OpenPBR uses the same documented alpha floor as its actual
  // evaluator; the independently authored finite distribution uses r^2.
  if f.kind==0u {
    if !fs_nonnegative(m.energyCompensation)||!fs_nonnegative(m.f82Tint)||
      !(m.specularF90>=0.0&&m.specularF90<=3.402823466e38)||
      !(m.anisotropyStrength>=0.0&&m.anisotropyStrength<=1.0){return f;}
    f.a=vec2f(max(alpha,1e-4));
    if m.anisotropyStrength>1e-3 {
      let projected=m.anisoTangent-f.n*dot(m.anisoTangent,f.n);
      if !(dot(projected,projected)>1e-8){return f;}
      f.a=openpbr_aniso_alphas(f.a.x,m.anisotropyStrength);
      f.t=normalize(projected);
    } else {
      f.t=openpbr_orthonormal_tangent(f.n,vec3f(0.0));
    }
  } else {
    if m.anisotropyStrength!=0.0{return f;}
    f.a=vec2f(alpha);
    f.t=openpbr_orthonormal_tangent(f.n,vec3f(0.0));
  }
  f.b=cross(f.n,f.t);
  f.v=fs_local(f,g.view_direction);
  f.valid=fs_unit(f.t)&&fs_unit(f.b)&&fs_unit(f.v)&&all(f.a>vec2f(0.0));
  return f;
}
// AMD SampleGGXVNDF; expressions follow Heitz's four sections, adapting
// scalar/vector names only and guarding sqrt at floating-point roundoff.
fn fs_sample_ggx_vndf(ve:vec3f,a:vec2f,u:vec2f)->vec3f {
  let vh=normalize(vec3f(a*ve.xy,ve.z));
  let lensq=vh.x*vh.x+vh.y*vh.y;
  var t1=vec3f(1.0,0.0,0.0);
  if lensq>0.0 {t1=vec3f(-vh.y,vh.x,0.0)*inverseSqrt(lensq);}
  let t2=cross(vh,t1);
  let r=sqrt(u.x);
  let phi=2.0*PI*u.y;
  let p1=r*cos(phi);
  var p2=r*sin(phi);
  let s=0.5*(1.0+vh.z);
  p2=(1.0-s)*sqrt(max(0.0,1.0-p1*p1))+s*p2;
  let nh=p1*t1+p2*t2+sqrt(max(0.0,1.0-p1*p1-p2*p2))*vh;
  return normalize(vec3f(a*nh.xy,max(0.0,nh.z)));
}
// Isotropic Beckmann NDF D(h)*cos(theta_h).  Inverse radial CDF:
// tan^2(theta_h)=-alpha^2*ln(1-u). No rejection/renormalization of invisible
// microfacets: those are genuine zero samples of this NDF proposal.
fn fs_sample_beckmann_ndf(alpha:f32,u:vec2f)->vec3f {
  let radius=alpha*sqrt(-log(1.0-u.x));
  let phi=2.0*PI*u.y;
  return normalize(vec3f(radius*cos(phi),radius*sin(phi),1.0));
}
fn fs_ggx_pdf(f:FiniteSpecularFrame,h:vec3f)->f32 {
  // p_vndf(h)=D(h) G1(v) dot(v,h)/v.z; reflection Jacobian 4*dot(v,h).
  // Cancel before dividing to avoid spurious grazing singularities:
  // G1(v)/v.z=2/(v.z+length(vec3(ax*vx,ay*vy,vz))).
  let s=h.xy/f.a;
  let q=dot(s,s)+h.z*h.z;
  let d=1.0/(PI*f.a.x*f.a.y*q*q);
  let z=length(vec3f(f.a*f.v.xy,f.v.z));
  return d/(2.0*(f.v.z+z));
}
fn fs_beckmann_pdf(f:FiniteSpecularFrame,h:vec3f,vh:f32)->f32 {
  let nh2=h.z*h.z;
  let a2=f.a.x*f.a.x;
  let d=exp(-dot(h.xy,h.xy)/(a2*nh2))/(PI*a2*nh2*nh2);
  return d*h.z/(4.0*vh);
}
fn fs_evaluate_half(m:StandardMaterial,g:SurfaceGeometry,f:FiniteSpecularFrame,wi:vec3f,h:vec3f)->FiniteSpecularSample {
  if !f.valid||!fs_unit(wi)||!fs_unit(h){return fs_unknown();}
  if !(dot(g.geometric_normal,g.view_direction)>0.0&&f.v.z>0.0){return fs_zero(wi,0.0);}
  let l=fs_local(f,wi);
  let vh=dot(f.v,h);
  if !(h.z>0.0&&vh>0.0){return fs_zero(wi,0.0);}
  var pdf=0.0;
  if f.kind==2u {pdf=fs_beckmann_pdf(f,h,vh);}
  else {pdf=fs_ggx_pdf(f,h);}
  if !(pdf>=0.0&&pdf<=3.402823466e38){return fs_unknown();}
  // Do not condition the proposal on either shading or true geometric
  // hemisphere. A generated back-face ray contributes exactly zero.
  if !(dot(g.geometric_normal,wi)>0.0&&l.z>0.0){return fs_zero(wi,pdf);}
  if !(pdf>0.0){return fs_unknown();}
  var projected:vec3f;
  if f.kind!=0u {
    // Cycles-authored independent glossy closure has constant spectral
    // weight, NOT an OpenPBR F0 or a dielectric Schlick law.
    projected=authored_independent_specular_a2(f.kind,m.specularF0,f.a.x*f.a.x,
      f.n,f.v.z,g.view_direction,wi);
  } else {
    // Exactly the existing directional Native reflection lobe, including its
    // actual Fresnel, correlated Smith, energy compensation and multiscatter.
    // No copied physical formula or alternate closure interpretation.
    let response=prepare_direct_physical(wi,g,m);
    projected=response.specular*response.no_l*response.base_attenuation;
  }
  let w=projected/pdf;
  if !fs_nonnegative(w){return fs_unknown();}
  if !any(w>vec3f(0.0)){return fs_zero(wi,pdf);}
  return FiniteSpecularSample(wi,pdf,w,2u);
}
// An arbitrary incident direction can be reevaluated for a receiver's
// current distribution. The caller retains the *generating* PDF separately
// when reusing a sample from a different receiver.
fn finite_specular_evaluate(m:StandardMaterial,g:SurfaceGeometry,wi:vec3f)->FiniteSpecularSample {
  let f=fs_frame(m,g);
  if !f.valid||!fs_unit(wi){return fs_unknown();}
  let half_vector=f.v+fs_local(f,wi);
  let h2=dot(half_vector,half_vector);
  if !(h2>0.0){return fs_zero(wi,0.0);}
  return fs_evaluate_half(m,g,f,wi,half_vector*inverseSqrt(h2));
}
// u must be uniform in [0,1)^2. Never resample a physical zero event.
fn finite_specular_sample(m:StandardMaterial,g:SurfaceGeometry,u:vec2f)->FiniteSpecularSample {
  let f=fs_frame(m,g);
  if !f.valid||!all(u>=vec2f(0.0))||!all(u<vec2f(1.0)){return fs_unknown();}
  if !(dot(g.geometric_normal,g.view_direction)>0.0&&f.v.z>0.0){return fs_zero(f.n,0.0);}
  var h:vec3f;
  if f.kind==2u {h=fs_sample_beckmann_ndf(f.a.x,u);}
  else {h=fs_sample_ggx_vndf(f.v,f.a,u);}
  if !fs_unit(h){return fs_unknown();}
  let vh=dot(f.v,h);
  let wi=fs_world(f,reflect(-f.v,h));
  if !fs_unit(wi){return fs_unknown();}
  if !(vh>0.0){return fs_zero(wi,0.0);}
  // Retain the actual sampled half-vector for the generating PDF, especially at narrow lobes.
  return fs_evaluate_half(m,g,f,wi,h);
}
`;