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

/** Exact isotropic GGX visible-normal sampling (Heitz 2018). The returned
 * microfacet normal is shared by both reflection and dielectric transmission. */
export const GGX_VISIBLE_NORMAL_WGSL=/* wgsl */`
fn ggx_visible_normal(v:vec3f,alpha:f32,u:vec2f)->vec3f{
 let vh=normalize(vec3f(v.xy*alpha,v.z));
 let lensq=dot(vh.xy,vh.xy);
 var t1=vec3f(1,0,0);
 if lensq>0.0{t1=vec3f(-vh.y,vh.x,0.0)*inverseSqrt(lensq);}
 let t2=cross(vh,t1);let radius=sqrt(u.x);let phi=6.283185307179586*u.y;
 let p1=radius*cos(phi);var p2=radius*sin(phi);let s=0.5*(1.0+vh.z);
 p2=(1.0-s)*sqrt(max(0.0,1.0-p1*p1))+s*p2;
 let nh=p1*t1+p2*t2+sqrt(max(0.0,1.0-p1*p1-p2*p2))*vh;
 return normalize(vec3f(nh.xy*alpha,max(0.0,nh.z)));
}

// Heitz visible-normal density p(h)=D(h)*G1(v)*dot(v,h)/dot(n,v).
// It is shared with the direction-dependent Jacobian in each consumer.
fn ggx_visible_projected_density(d:f32,nv:f32,vh:f32,alpha:f32)->f32{
 if !(nv>0.0&&vh>0.0){return 0.0;}
 return 2.0*d*vh/(nv+sqrt(nv*nv+alpha*alpha*max(0.0,1.0-nv*nv)));
}
`;
