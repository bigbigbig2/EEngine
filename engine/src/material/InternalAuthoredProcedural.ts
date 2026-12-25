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
fn ee_source_gradient(i:vec3i,p:vec3f,a:vec3i)->f32{return ee_source_grad(ee_source_hash3(i+a),p-vec3f(a));}
fn ee_source_mix(a:f32,b:f32,t:f32)->f32{return a*(1.0-t)+b*t;}
fn ee_source_noise3(p0:vec3f)->f32{
 let p=p0 % vec3f(100000.0)+select(vec3f(0.0),vec3f(0.5),abs(p0)>=vec3f(1000000.0));
 let i=vec3i(floor(p));let q=p-vec3f(i);
 let u=q*q*q*(q*(q*6.0-15.0)+10.0);
 let a=ee_source_gradient(i,q,vec3i(0,0,0));let b=ee_source_gradient(i,q,vec3i(1,0,0));
 let c=ee_source_gradient(i,q,vec3i(0,1,0));let d=ee_source_gradient(i,q,vec3i(1,1,0));
 let e=ee_source_gradient(i,q,vec3i(0,0,1));let f=ee_source_gradient(i,q,vec3i(1,0,1));
 let g=ee_source_gradient(i,q,vec3i(0,1,1));let h=ee_source_gradient(i,q,vec3i(1,1,1));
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
/** Neutral hue/value (the actual source profile): exact chroma rescale preserving hue. */
export const AUTHORED_SATURATION_WGSL=/* wgsl */`
fn ee_source_saturation(c:vec3f,s:f32,ch:u32)->f32{
 let mx=max(c.x,max(c.y,c.z));let mn=min(c.x,min(c.y,c.z));let d=mx-mn;
 if(d==0.0||mx==0.0){return c[ch];}
 let old=d/mx;let sat=clamp(old*s,0.0,1.0);
 return max(0.0,mx-(mx-c[ch])*(sat/old));
}
`;
