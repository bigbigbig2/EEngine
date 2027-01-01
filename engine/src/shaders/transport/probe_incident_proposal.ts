import { GGX_VISIBLE_NORMAL_WGSL } from "../ggx_visible_normal.js";

/** Heitz GGX visible-normal guide, folded across the true geometric horizon.
 * It is only a directional proposal: the receiving Native BRDF still defines
 * the physical response, including closures not represented by this guide. */
export const PROBE_INCIDENT_PROPOSAL_WGSL=/* wgsl */`
${GGX_VISIBLE_NORMAL_WGSL}
const PP_PI=3.14159265358979323846;
struct ProbeProposal{direction:vec3f,inversePdf:f32}
fn pp_basis(n:vec3f)->mat3x3f{
 let t=normalize(cross(select(vec3f(0,0,1),vec3f(0,1,0),abs(n.z)>0.9),n));
 return mat3x3f(t,cross(n,t),n);
}
fn pp_vndf(v:vec3f,alpha:f32,u:vec2f)->vec3f{
 return normalize(reflect(-v,ggx_visible_normal(v,alpha,u)));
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
