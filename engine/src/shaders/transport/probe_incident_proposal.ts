// Adapted from AMD FidelityFX SDK v1.1.4 ffx_sssr_intersect.h,
// SampleGGXVNDF, Copyright (C) 2024 Advanced Micro Devices, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
// THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR
// OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
// ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
// OTHER DEALINGS IN THE SOFTWARE.

/** Heitz GGX visible-normal guide, folded across the true geometric horizon.
 * It is only a directional proposal: the receiving Native BRDF still defines
 * the physical response, including closures not represented by this guide. */
export const PROBE_INCIDENT_PROPOSAL_WGSL=/* wgsl */`
const PP_PI=3.14159265358979323846;
struct ProbeProposal{direction:vec3f,inversePdf:f32}
fn pp_basis(n:vec3f)->mat3x3f{
 let t=normalize(cross(select(vec3f(0,0,1),vec3f(0,1,0),abs(n.z)>0.9),n));
 return mat3x3f(t,cross(n,t),n);
}
fn pp_vndf(v:vec3f,alpha:f32,u:vec2f)->vec3f{
 let vh=normalize(vec3f(v.xy*alpha,v.z));
 let lensq=dot(vh.xy,vh.xy);
 var t1=vec3f(1,0,0);
 if lensq>0.0{t1=vec3f(-vh.y,vh.x,0.0)*inverseSqrt(lensq);}
 let t2=cross(vh,t1);let radius=sqrt(u.x);let phi=2.0*PP_PI*u.y;
 let p1=radius*cos(phi);var p2=radius*sin(phi);let s=0.5*(1.0+vh.z);
 p2=(1.0-s)*sqrt(max(0.0,1.0-p1*p1))+s*p2;
 let nh=p1*t1+p2*t2+sqrt(max(0.0,1.0-p1*p1-p2*p2))*vh;
 let h=normalize(vec3f(nh.xy*alpha,max(0.0,nh.z)));
 return normalize(reflect(-v,h));
}
fn pp_vndf_pdf(v:vec3f,w:vec3f,alpha:f32)->f32{
 let hsum=v+w;let h2=dot(hsum,hsum);
 if !(h2>0.0){return 0.0;}
 let h=hsum*inverseSqrt(h2);
 if !(h.z>0.0&&dot(v,h)>0.0){return 0.0;}
 let a2=alpha*alpha;
 let den=dot(h.xy,h.xy)+a2*h.z*h.z;
 let d=a2/(PP_PI*den*den);
 // Visible normal distribution with reflection Jacobian cancelled before
 // division: D(h) G1(v)/(4 cos(theta_v)); valid on both reflected hemispheres.
 return d/(2.0*(v.z+length(vec3f(v.xy*alpha,v.z))));
}
fn pp_hemisphere(basis:mat3x3f,z:f32,v:f32)->vec3f{
 let r=sqrt(max(0.0,1.0-z*z));let phi=2.0*PP_PI*v;
 return normalize(basis*vec3f(r*cos(phi),r*sin(phi),z));
}
fn probe_incident_proposal(ng:vec3f,ns:vec3f,view:vec3f,roughness:f32,u:f32,v:f32)->ProbeProposal{
 let ground=pp_basis(ng);
 let mapped=pp_basis(ns);
 let localV=transpose(mapped)*view;
 let guide=all(abs(ns)<=vec3f(3.402823466e38))&&
   abs(dot(ns,ns)-1.0)<0.002&&abs(dot(view,view)-1.0)<0.002&&
   localV.z>0.0&&roughness>0.0&&roughness<=1.0;
 if !guide{
  let z=select(2.0*u,sqrt(max(0.0,2.0*u-1.0)),u>=0.5);
  let d=pp_hemisphere(ground,z,v);
  let q=(0.5+max(0.0,dot(ng,d)))/(2.0*PP_PI);
  return ProbeProposal(d,1.0/q);
 }
 let alpha=max(roughness*roughness,1e-4);
 var d=vec3f(0.0);
 if u<0.25{d=pp_hemisphere(ground,4.0*u,v);}
 else if u<0.5{d=pp_hemisphere(ground,sqrt(max(0.0,4.0*u-1.0)),v);}
 else{
  d=normalize(mapped*pp_vndf(localV,alpha,vec2f(2.0*u-1.0,v)));
  if dot(d,ng)<0.0{d=normalize(reflect(d,ng));}
 }
 let counterpart=reflect(d,ng);
 // Folding is area preserving; both preimages contribute the guide PDF.
 let guidePdf=pp_vndf_pdf(localV,transpose(mapped)*d,alpha)+pp_vndf_pdf(localV,transpose(mapped)*counterpart,alpha);
 let q=0.25/(2.0*PP_PI)+0.25*max(0.0,dot(ng,d))/PP_PI+0.5*guidePdf;
 return ProbeProposal(d,1.0/q);
}
`;
