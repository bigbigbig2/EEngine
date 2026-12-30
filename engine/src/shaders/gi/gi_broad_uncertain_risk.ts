/** Shared actual per-source uncertain-geometry risk tree. Header is explicit
 * so a caller can append it to an existing private arena without rebinding.
 * No stack, fixed prefix or lossy union. A missing/malformed packet is unsafe. */
export function giBroadUncertainRiskWgsl(bufferName:string):string{return /* wgsl */`
// The only origin-source exemption is a proven outward separation from the
// original outward-rounded physical box, not from its lobe uncertainty pad.
// The actual spawned origin must already lie strictly outside this box and
// move farther away along the separating axis for the entire positive segment.
// No t epsilon is guessed here; inside, tangent, returning and unknown sources
// retain normal conservative rejection.
fn gi_broad_uncertain_source_exited(a:vec3f,ray:vec3f,lo:vec3f,hi:vec3f)->bool{
 for(var x=0u;x<3u;x++){
   let pad=max(0.0001,1.907348633e-6*max(abs(a[x]),max(abs(lo[x]),abs(hi[x]))));
   if (a[x]>hi[x]+pad&&ray[x]>0.0)||(a[x]<lo[x]-pad&&ray[x]<0.0){return true;}
 }
 return false;
}
// The actual current TLAS projection uses a complete binary heap. A
// stackless next-sibling walk skips any nonintersecting or non-risk subtree.
// This is shared by normal diffuse/broad queries and exact local interface
// competitor checks over *all* active sources.
fn gi_broad_heap_next(n:u32)->u32{
 var j=n;
 while j>1u{if (j&1u)==0u{return j+1u;}j>>=1u;}
 return 0u;
}
fn gi_broad_risk_segment(a:vec3f,b:vec3f,lo:vec3f,hi:vec3f,u:f32)->bool{
 var t0=0.0;var t1=1.0;let ray=b-a;
 for(var x=0u;x<3u;x++){
   let pad=u+max(0.0001,1.907348633e-6*max(abs(a[x]),max(abs(b[x]),max(abs(lo[x]),abs(hi[x])))));
   if abs(ray[x])<1e-9{if a[x]<lo[x]-pad||a[x]>hi[x]+pad{return false;}}
   else{let v0=(lo[x]-pad-a[x])/ray[x];let v1=(hi[x]+pad-a[x])/ray[x];t0=max(t0,min(v0,v1));t1=min(t1,max(v0,v1));if t0>t1{return false;}}
 }
 return t0<=t1;
}
struct GiBroadSceneExit { valid:bool, t:f32 }
// The *actual* current complete TLAS root provides the only scene-exit
// interval. A finite atlas window alone never implies environment. An
// unbounded/missing root is deliberately not a known exit. t=0 means
// the entire positive ray misses the actual source bounds.
fn gi_broad_scene_exit(o:vec3f,d:vec3f,tMax:f32,riskHeader:u32,lease:u32)->GiBroadSceneExit{
 var out:GiBroadSceneExit;
 if !(tMax>0.0&&tMax<=3.402823466e38)||!all(abs(o)<=vec3f(1e25))||
  !all(abs(d)<=vec3f(3.402823466e38))||!(dot(d,d)>0.0)||riskHeader>arrayLength(&${bufferName})||arrayLength(&${bufferName})-riskHeader<20u{return out;}
 let c=${bufferName}[riskHeader];let lim=${bufferName}[riskHeader+3u];
 if ${bufferName}[riskHeader+1u]!=2u||${bufferName}[riskHeader+2u]!=lease||lease==0u||lim==0u||lim>262144u||(lim&(lim-1u))!=0u||c!=lim*2u||c>(arrayLength(&${bufferName})-riskHeader-4u)/8u{return out;}
 let k=riskHeader+12u;
 if (${bufferName}[k+7u]&1u)==0u{return GiBroadSceneExit(true,0.0);}
 let round=bitcast<vec3f>(vec3u(${bufferName}[riskHeader+4u],${bufferName}[riskHeader+5u],${bufferName}[riskHeader+6u]));
 let lo=bitcast<vec3f>(vec3u(${bufferName}[k],${bufferName}[k+1u],${bufferName}[k+2u]))-round;
 let hi=bitcast<vec3f>(vec3u(${bufferName}[k+4u],${bufferName}[k+5u],${bufferName}[k+6u]))+round;
 if !all(round>=vec3f(0.0))||!all(lo<=hi)||!all(abs(lo)<=vec3f(1.0e25))||!all(abs(hi)<=vec3f(1.0e25)){return out;}
 var enter=0.0;var leave=3.402823466e38;
 for(var axis=0u;axis<3u;axis++){
  let pad=max(.0001,3.814697266e-6*max(abs(o[axis]),max(abs(lo[axis]),abs(hi[axis]))));
  let mn=lo[axis]-pad;let mx=hi[axis]+pad;
  if d[axis]==0.0{if o[axis]<mn||o[axis]>mx{return GiBroadSceneExit(true,0.0);}}
  else{let x=(mn-o[axis])/d[axis];let y=(mx-o[axis])/d[axis];enter=max(enter,min(x,y));leave=min(leave,max(x,y));if enter>leave{return GiBroadSceneExit(true,0.0);}}
 }
 // Include the upper distance's rounding so an equal-boundary source may
 // never be mistaken for outside. Do not shorten a ray from guessed range.
 let end=leave+max(.0001,abs(leave)*3.814697266e-6);
 if !(end>0.0&&end<tMax&&end<=3.402823466e38){return out;}
 return GiBroadSceneExit(true,end);
}
fn gi_broad_uncertain_heap_clear(a:vec3f,b:vec3f,uncertainty:f32,riskHeader:u32,lease:u32,originOrdinal:u32,ownSolved:bool,omittedShadow:bool)->bool{
 let start=riskHeader+4u;let count=${bufferName}[riskHeader];let limit=${bufferName}[riskHeader+3u];
 if limit==0u||limit>262144u||(limit&(limit-1u))!=0u||count!=limit*2u||count>(arrayLength(&${bufferName})-start)/8u||${bufferName}[riskHeader+2u]!=lease{return false;}
 let ray=b-a;let activeMask=select(select(2u,1u,ownSolved),4u,omittedShadow);
 let effMask=select(select(activeMask,8u,originOrdinal==0xfffffffcu),16u,originOrdinal==0xfffffffeu);
 let round=bitcast<vec3f>(vec3u(${bufferName}[riskHeader+4u],${bufferName}[riskHeader+5u],${bufferName}[riskHeader+6u]));
 if !all(round>=vec3f(0.0))||!all(round<=vec3f(3e30)){return false;}
 var node=1u;
 loop{
  if node==0u{break;}if node>=count{return false;}
  let k=start+node*8u;let flags=${bufferName}[k+7u];
  if (flags&effMask)==0u{node=gi_broad_heap_next(node);continue;}
  let lo=bitcast<vec3f>(vec3u(${bufferName}[k],${bufferName}[k+1u],${bufferName}[k+2u]))-round;
  let hi=bitcast<vec3f>(vec3u(${bufferName}[k+4u],${bufferName}[k+5u],${bufferName}[k+6u]))+round;
  if !all(lo<=hi)||!all(abs(lo)<=vec3f(3.402823466e38))||!all(abs(hi)<=vec3f(3.402823466e38)){return false;}
  if !gi_broad_risk_segment(a,b,lo,hi,uncertainty){node=gi_broad_heap_next(node);continue;}
  if node>=limit{
   let ordinal=${bufferName}[k+3u];
   if originOrdinal<0x7fffffffu&&ordinal==originOrdinal&&(ownSolved||gi_broad_uncertain_source_exited(a,ray,lo,hi)){node=gi_broad_heap_next(node);continue;}
   return false;
  }
  node*=2u;
 }
 return true;
}
fn gi_broad_uncertain_clear_impl(a:vec3f,b:vec3f,uncertainty:f32,riskHeader:u32,lease:u32,originOrdinal:u32,ownSolved:bool,omittedShadow:bool)->bool{
 if !all(abs(a)<=vec3f(1.0e25))||!all(abs(b)<=vec3f(1.0e25))||!(uncertainty>=0.0&&uncertainty<=1.0e12)||lease==0u||riskHeader>arrayLength(&${bufferName})||arrayLength(&${bufferName})-riskHeader<4u{return false;}
 if ${bufferName}[riskHeader+1u]==2u{return gi_broad_uncertain_heap_clear(a,b,uncertainty,riskHeader,lease,originOrdinal,ownSolved,omittedShadow||originOrdinal==0xfffffffdu);}
 let count=${bufferName}[riskHeader];let start=riskHeader+4u;let ray=b-a;
 let leafCount=${bufferName}[riskHeader+3u];
 if ${bufferName}[riskHeader+1u]!=1u||${bufferName}[riskHeader+2u]!=lease||count>(arrayLength(&${bufferName})-start)/8u||count!=select(0u,2u*leafCount-1u,leafCount>0u){return false;}
 var j=0u;loop{if j>=count{break;}
   let k=start+j*8u;let escape=${bufferName}[k+3u];if escape<=j||escape>count{return false;}let tag=${bufferName}[k+7u];let leaf=(tag&0x80000000u)!=0u;let lo=bitcast<vec3f>(vec3u(${bufferName}[k],${bufferName}[k+1u],${bufferName}[k+2u]));let hi=bitcast<vec3f>(vec3u(${bufferName}[k+4u],${bufferName}[k+5u],${bufferName}[k+6u]));
   if !all(lo<=hi)||!all(abs(lo)<=vec3f(3.402823466e38))||!all(abs(hi)<=vec3f(3.402823466e38)){return false;}
   var t0=0.0;var t1=1.0;
   for(var x=0u;x<3u;x++){
     let pad=uncertainty+max(0.0001,1.907348633e-6*max(abs(a[x]),max(abs(b[x]),max(abs(lo[x]),abs(hi[x])))));
     if abs(ray[x])<1e-9{if a[x]<lo[x]-pad||a[x]>hi[x]+pad{t0=2.0;break;}}
     else{let u=(lo[x]-pad-a[x])/ray[x];let v=(hi[x]+pad-a[x])/ray[x];t0=max(t0,min(u,v));t1=min(t1,max(u,v));}
   }
   if t0<=t1{
     if leaf{
       if originOrdinal<0x7fffffffu&&(tag&0x7fffffffu)==originOrdinal&&(ownSolved||gi_broad_uncertain_source_exited(a,ray,lo,hi)){j=escape;continue;}
       return false;
     }
     j++;
   }else{j=escape;}
 }
 return true;
}
fn gi_broad_uncertain_clear_from_source(a:vec3f,b:vec3f,uncertainty:f32,riskHeader:u32,lease:u32,originOrdinal:u32)->bool{
 return gi_broad_uncertain_clear_impl(a,b,uncertainty,riskHeader,lease,originOrdinal,false,false);
}
// Only a fully solved *same* single-component physical source can select
// this variant. It tests every other actual active source AABB, including
// unknown, transparent, opaque, moving and thin geometry.
fn gi_broad_uncertain_clear_except_solved_source(a:vec3f,b:vec3f,riskHeader:u32,lease:u32,solvedOrdinal:u32)->bool{
 if solvedOrdinal>=0x7fffffffu{return false;}
 return gi_broad_uncertain_clear_impl(a,b,0.0,riskHeader,lease,solvedOrdinal,true,false);
}
// Only call after the original authoritative opaque|Alpha query resolves.
 // No same-source exclusion. Legacy v1 has no omitted-shadow distinction, so
 // the original full risk traversal remains conservative.
fn gi_broad_exact_shadow_omitted_clear(a:vec3f,b:vec3f,uncertainty:f32,riskHeader:u32,lease:u32)->bool{
 return gi_broad_uncertain_clear_impl(a,b,uncertainty,riskHeader,lease,0xffffffffu,false,true);
}
fn gi_broad_uncertain_clear(a:vec3f,b:vec3f,uncertainty:f32,riskHeader:u32,lease:u32)->bool{
 return gi_broad_uncertain_clear_from_source(a,b,uncertainty,riskHeader,lease,0xffffffffu);
}
`;}
