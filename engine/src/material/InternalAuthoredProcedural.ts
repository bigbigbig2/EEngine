/* Derived from Blender Cycles source commit 02f0899d78e374b63e7181d9061e1f7ab03419cc,
 * intern/cycles/kernel/svm/noise.h, noisetex.h, fractal_noise.h and util/hash.h.
 * SPDX-FileCopyrightText: 2009-2010 Sony Pictures Imageworks Inc., et al.
 * SPDX-FileCopyrightText: 2011-2022 Blender Foundation
 * SPDX-License-Identifier: Apache-2.0
 * Private exact supported source profile: normalized 3D FBM, no distortion, integral detail.
 */
export const AUTHORED_NOISE_WGSL=/* wgsl */`
fn ee_source_rot(v:u32,n:u32)->u32{return (v<<n)|(v>>(32u-n));}
fn ee_source_hashfinal(a0:u32,b0:u32,c0:u32)->u32{
 var a=a0;var b=b0;var c=c0;
 c=(c^b)-ee_source_rot(b,14u);a=(a^c)-ee_source_rot(c,11u);b=(b^a)-ee_source_rot(a,25u);
 c=(c^b)-ee_source_rot(b,16u);a=(a^c)-ee_source_rot(c,4u);b=(b^a)-ee_source_rot(a,14u);
 return (c^b)-ee_source_rot(b,24u);
}
fn ee_source_hash_finish(a0:u32,b0:u32,c1:u32)->u32{
 var a=a0;var b=b0;var c=c1;
 a=(a^c)-ee_source_rot(c,11u);b=(b^a)-ee_source_rot(a,25u);
 c=(c^b)-ee_source_rot(b,16u);a=(a^c)-ee_source_rot(c,4u);b=(b^a)-ee_source_rot(a,14u);
 return (c^b)-ee_source_rot(b,24u);
}
fn ee_source_hash3(p:vec3i)->u32{
 let k=0xdeadbeefu+25u;let v=bitcast<vec3u>(p)+vec3u(k);return ee_source_hashfinal(v.x,v.y,v.z);
}
fn ee_source_offset(seed:f32,axis:f32)->f32{
 let k=0xdeadbeefu+21u;
 return 100.0+(f32(ee_source_hashfinal(k+bitcast<u32>(seed),k+bitcast<u32>(axis),k))*(1.0/4294967296.0))*100.0;
}
fn ee_source_grad(h0:u32,p:vec3f)->f32{
 let h=h0&15u;let u=select(p.y,p.x,h<8u);let v=select(select(p.z,p.x,h==12u||h==14u),p.y,h<4u);
 return select(u,-u,(h&1u)!=0u)+select(v,-v,(h&2u)!=0u);
}
fn ee_source_grad_vec(h0:u32)->vec3f{
 let h=h0&15u;
 let su=select(1.0,-1.0,(h&1u)!=0u);
 let sv=select(1.0,-1.0,(h&2u)!=0u);
 let gx=select(select(0.0,sv,h==12u||h==14u),su,h<8u);
 let gy=select(su,select(0.0,sv,h<4u),h<8u);
 let gz=select(0.0,sv,h>=4u&&h!=12u&&h!=14u);
 return vec3f(gx,gy,gz);
}
fn ee_source_gradient(i:vec3i,p:vec3f,a:vec3i)->f32{return ee_source_grad(ee_source_hash3(i+a),p-vec3f(a));}
fn ee_source_mix(a:f32,b:f32,t:f32)->f32{return a*(1.0-t)+b*t;}
fn ee_source_noise3(p0:vec3f)->f32{
 var p=p0;
 if(any(abs(p0)>=vec3f(100000.0))){
  p=p0 % vec3f(100000.0)+select(vec3f(0.0),vec3f(0.5),abs(p0)>=vec3f(1000000.0));
 }
 let i=vec3i(floor(p));let q=p-vec3f(i);
 let u=q*q*q*(q*(q*6.0-15.0)+10.0);
 let k=0xdeadbeefu+25u;
 let x0=bitcast<u32>(i.x)+k;let x1=x0+1u;
 let y0=bitcast<u32>(i.y)+k;let y1=y0+1u;
 let z0=bitcast<u32>(i.z)+k;let z1=z0+1u;
 let q1=q-vec3f(1.0);
 let c00=(z0^y0)-ee_source_rot(y0,14u);
 let a=ee_source_grad(ee_source_hash_finish(x0,y0,c00),q);
 let b=ee_source_grad(ee_source_hash_finish(x1,y0,c00),vec3f(q1.x,q.y,q.z));
 let c10=(z0^y1)-ee_source_rot(y1,14u);
 let c=ee_source_grad(ee_source_hash_finish(x0,y1,c10),vec3f(q.x,q1.y,q.z));
 let d=ee_source_grad(ee_source_hash_finish(x1,y1,c10),vec3f(q1.x,q1.y,q.z));
 let c01=(z1^y0)-ee_source_rot(y0,14u);
 let e=ee_source_grad(ee_source_hash_finish(x0,y0,c01),vec3f(q.x,q.y,q1.z));
 let f=ee_source_grad(ee_source_hash_finish(x1,y0,c01),vec3f(q1.x,q.y,q1.z));
 let c11=(z1^y1)-ee_source_rot(y1,14u);
 let g=ee_source_grad(ee_source_hash_finish(x0,y1,c11),vec3f(q.x,q1.y,q1.z));
 let h=ee_source_grad(ee_source_hash_finish(x1,y1,c11),q1);
 return 0.982*ee_source_mix(ee_source_mix(ee_source_mix(a,b,u.x),ee_source_mix(c,d,u.x),u.y),ee_source_mix(ee_source_mix(e,f,u.x),ee_source_mix(g,h,u.x),u.y),u.z);
}
fn ee_source_noise_fbm(co:vec3f,scale:f32,detail:f32,rough:f32,lac:f32,channel:f32)->f32{
 var p=co*scale;
 if(channel!=0.0){let seed=channel+2.0;p+=vec3f(ee_source_offset(seed,0.0),ee_source_offset(seed,1.0),ee_source_offset(seed,2.0));}
 var frequency=1.0;var amplitude=1.0;var sum=0.0;var norm=0.0;
 for(var i=0u;i<=u32(clamp(detail,0.0,15.0));i++){sum+=ee_source_noise3(frequency*p)*amplitude;norm+=amplitude;amplitude*=rough;frequency*=lac;}
 return 0.5*sum/norm+0.5;
}
`;
/** Point-height profile only; requires AUTHORED_NOISE_WGSL. */
export const AUTHORED_NOISE_GRADIENT_WGSL=/* wgsl */`
// Analytic derivative of the exact existing normalized integral FBM profile.
// x = scalar source, yzw = d/d input coordinate; nonqualified branches carry
// a reserved finite derivative sentinel, never a fabricated zero/baked normal. No derivative
// with respect to the constant source parameters is asserted here.
// Largest finite f32 is reserved in derivative lanes; even a physically
// unrepresentable extreme derivative fails closed, rather than aliasing valid.
const EE_SOURCE_NOISE_GRADIENT_SENTINEL:f32=3.402823466e38;
fn ee_source_noise_gradient_valid(g:vec4f)->bool{
 return abs(g.x)<=EE_SOURCE_NOISE_GRADIENT_SENTINEL&&all(abs(g.yzw)<vec3f(EE_SOURCE_NOISE_GRADIENT_SENTINEL));
}
fn ee_source_noise_invalid_gradient(value:f32)->vec4f{return vec4f(value,vec3f(EE_SOURCE_NOISE_GRADIENT_SENTINEL));}
fn ee_source_corner_gradient_h(h:u32,d:vec3f)->vec4f{
 let gv=ee_source_grad_vec(h);
 return vec4f(dot(gv,d),gv);
}
fn ee_source_corner_gradient(i:vec3i,p:vec3f,a:vec3i)->vec4f{
 return ee_source_corner_gradient_h(ee_source_hash3(i+a),p-vec3f(a));
}
fn ee_source_mix_gradient(a:vec4f,b:vec4f,t:f32,dt:vec3f)->vec4f{
 return vec4f(ee_source_mix(a.x,b.x,t),a.yzw*(1.0-t)+b.yzw*t+(b.x-a.x)*dt);
}
fn ee_source_noise3_gradient(p0:vec3f)->vec4f{
 // Signed remainder has unit derivative except nonzero wrap boundaries.
 // Large-coordinate offset/numerical wrapping is intentionally unqualified.
 var p=p0;
 if(any(abs(p0)>=vec3f(100000.0))){
  if !all(abs(p0)<vec3f(1000000.0)){return ee_source_noise_invalid_gradient(ee_source_noise3(p0));}
  p=p0 % vec3f(100000.0);
  if any(select(vec3<bool>(false),p0!=vec3f(0),p==vec3f(0))){return ee_source_noise_invalid_gradient(ee_source_noise3(p0));}
 }
 let i=vec3i(floor(p));let q=p-vec3f(i);
 let u=q*q*q*(q*(q*6.0-15.0)+10.0);let one=q-vec3f(1.0);let du=30.0*q*q*one*one;
 let k=0xdeadbeefu+25u;
 let x0=bitcast<u32>(i.x)+k;let x1=x0+1u;
 let y0=bitcast<u32>(i.y)+k;let y1=y0+1u;
 let z0=bitcast<u32>(i.z)+k;let z1=z0+1u;
 let c00=(z0^y0)-ee_source_rot(y0,14u);
 let a=ee_source_corner_gradient_h(ee_source_hash_finish(x0,y0,c00),q);
 let b=ee_source_corner_gradient_h(ee_source_hash_finish(x1,y0,c00),vec3f(one.x,q.y,q.z));
 let c10=(z0^y1)-ee_source_rot(y1,14u);
 let c=ee_source_corner_gradient_h(ee_source_hash_finish(x0,y1,c10),vec3f(q.x,one.y,q.z));
 let d=ee_source_corner_gradient_h(ee_source_hash_finish(x1,y1,c10),vec3f(one.x,one.y,q.z));
 let c01=(z1^y0)-ee_source_rot(y0,14u);
 let e=ee_source_corner_gradient_h(ee_source_hash_finish(x0,y0,c01),vec3f(q.x,q.y,one.z));
 let f=ee_source_corner_gradient_h(ee_source_hash_finish(x1,y0,c01),vec3f(one.x,q.y,one.z));
 let c11=(z1^y1)-ee_source_rot(y1,14u);
 let g=ee_source_corner_gradient_h(ee_source_hash_finish(x0,y1,c11),vec3f(q.x,one.y,one.z));
 let h=ee_source_corner_gradient_h(ee_source_hash_finish(x1,y1,c11),one);
 let ab_v=ee_source_mix(a.x,b.x,u.x);let cd_v=ee_source_mix(c.x,d.x,u.x);
 let ef_v=ee_source_mix(e.x,f.x,u.x);let gh_v=ee_source_mix(g.x,h.x,u.x);
 let abcd_v=ee_source_mix(ab_v,cd_v,u.y);let efgh_v=ee_source_mix(ef_v,gh_v,u.y);
 let val=ee_source_mix(abcd_v,efgh_v,u.z);
 let d_x=ee_source_mix(ee_source_mix(b.x-a.x,d.x-c.x,u.y),ee_source_mix(f.x-e.x,h.x-g.x,u.y),u.z)*du.x;
 let d_y=ee_source_mix(cd_v-ab_v,gh_v-ef_v,u.z)*du.y;
 let d_z=(efgh_v-abcd_v)*du.z;
 let g_xyz=mix(
  mix(mix(a.yzw,b.yzw,u.x),mix(c.yzw,d.yzw,u.x),u.y),
  mix(mix(e.yzw,f.yzw,u.x),mix(g.yzw,h.yzw,u.x),u.y),
  u.z
 );
 return 0.982*vec4f(val,g_xyz+vec3f(d_x,d_y,d_z));
}
fn ee_source_noise_fbm_gradient(co:vec3f,scale:f32,detail:f32,rough:f32,lac:f32,channel:f32)->vec4f{

 if !(detail>=0.0&&detail<=15.0&&floor(detail)==detail&&rough>=0.0&&rough<=1.0&&lac>=0.0)||!all(abs(vec4f(co,scale))<=vec4f(3.402823466e38))||!(lac<=3.402823466e38){return ee_source_noise_invalid_gradient(ee_source_noise_fbm(co,scale,detail,rough,lac,channel));}
 var p=co*scale;
 if(channel!=0.0){let seed=channel+2.0;p+=vec3f(ee_source_offset(seed,0.0),ee_source_offset(seed,1.0),ee_source_offset(seed,2.0));}
 var frequency=1.0;var amplitude=1.0;var derivative=vec3f(0);var norm=0.0;var sum=0.0;
 for(var i=0u;i<=u32(detail);i++){
   if !all(abs(frequency*p)<vec3f(1000000.0)){return ee_source_noise_invalid_gradient(ee_source_noise_fbm(co,scale,detail,rough,lac,channel));}
   if amplitude>0.0{
    let q=ee_source_noise3_gradient(frequency*p);
    if !ee_source_noise_gradient_valid(q){return ee_source_noise_invalid_gradient(ee_source_noise_fbm(co,scale,detail,rough,lac,channel));}
    sum+=q.x*amplitude;derivative+=q.yzw*(frequency*scale)*amplitude;
   }
   norm+=amplitude;amplitude*=rough;frequency*=lac;
 }
 let result=0.5*derivative/norm;
 if !all(abs(result)<vec3f(EE_SOURCE_NOISE_GRADIENT_SENTINEL)){return ee_source_noise_invalid_gradient(ee_source_noise_fbm(co,scale,detail,rough,lac,channel));}
 return vec4f(0.5*sum/norm+0.5,result);
}

`;
/** Neutral hue/value (the actual source profile): exact chroma rescale preserving hue. */
export const AUTHORED_SATURATION_WGSL=/* wgsl */`
fn ee_source_saturation(c:vec3f,s:f32,ch:u32)->f32{
 let mx=max(c.x,max(c.y,c.z));let mn=min(c.x,min(c.y,c.z));let d=mx-mn;
 if(d==0.0||mx==0.0){return c[ch];}
 let old=d/mx;let sat=clamp(old*s,0.0,1.0);
 return max(0.0,mx-(mx-c[ch])*(sat/old));
}
`;
