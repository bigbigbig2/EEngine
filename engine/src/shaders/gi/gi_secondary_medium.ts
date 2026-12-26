/** Private actual solid dielectric path state. No binding or allocation
 * for ordinary paths. Each stack boundary is the actual current world source
 * instance/material/product generation in the current lease, not camera tags. */
export const GI_SECONDARY_MEDIUM_DEPTH=4;
export const GI_SECONDARY_MEDIUM_BYTES=16+32*GI_SECONDARY_MEDIUM_DEPTH;
export const GI_SECONDARY_MEDIUM_WGSL=/* wgsl */ `
const GI_MEDIUM_MAX_DEPTH:u32=${GI_SECONDARY_MEDIUM_DEPTH}u;
struct GiMediumBoundary {identity:vec4u,optics:vec4f}
struct GiPathMedium {header:vec4u,boundaries:array<GiMediumBoundary,${GI_SECONDARY_MEDIUM_DEPTH}>}
struct GiMediumInterface {etaI:f32,etaT:f32,entering:bool,thin:bool,valid:bool}
fn gi_medium_vacuum(lease:u32)->GiPathMedium{
 var m:GiPathMedium;m.header=vec4u(0u,lease,1u,bitcast<u32>(1.0));return m;
}
fn gi_medium_identity(hit:GiSceneHit)->vec4u{
 return vec4u(hit.identity.y,hit.identity.z,hit.geometry.x,hit.geometry.y);
}
fn gi_medium_valid(m:GiPathMedium,lease:u32)->bool{
 if m.header.z!=1u||m.header.x>GI_MEDIUM_MAX_DEPTH||(m.header.x>0u&&m.header.y!=lease){return false;}
 let etaScale=bitcast<f32>(m.header.w);
 if !(etaScale>0.0&&etaScale<=3.402823466e38){return false;}
 for(var i=0u;i<m.header.x;i++){let q=m.boundaries[i].optics;
   if !fgi_rgb_valid(q.rgb)||!(q.w>=1.0&&q.w<100.0){return false;}
 }
 return true;
}
fn gi_medium_eta(m:GiPathMedium)->f32{
 if m.header.x==0u||m.header.x>GI_MEDIUM_MAX_DEPTH{return 1.0;}return m.boundaries[m.header.x-1u].optics.w;
}
fn gi_medium_beer(m:GiPathMedium,distance:f32,lease:u32)->vec4f{
 if !gi_medium_valid(m,lease)||!(distance>=0.0&&distance<1.0e20){return vec4f(0.0);}
 if m.header.x==0u{return vec4f(1.0);}
 let sigma=m.boundaries[m.header.x-1u].optics.rgb;
 // Multiplication may overflow positive optical depth, which has a known
 // zero exponential. No arbitrary optical-depth or thickness floor.
 let tr=exp(-sigma*distance);
 return vec4f(tr,1.0);
}
fn gi_medium_interface(m:GiPathMedium,hit:GiSceneHit,tail:GiSecondaryMaterial,lease:u32,thin:bool)->GiMediumInterface{
 let etaI=gi_medium_eta(m);let eta=tail.specular.w;
 if !gi_medium_valid(m,lease)||hit.identity.x!=1u||hit.attributes.geometric.w==0.0||!(eta>=1.0&&eta<100.0)||
    !fgi_rgb_valid(tail.specular.rgb){return GiMediumInterface(etaI,etaI,false,thin,false);}
 let entering=hit.surface.w!=0.0;
 if thin{return GiMediumInterface(etaI,eta,entering,true,true);}
 let depth=m.header.x;
 if entering{
   if depth>=GI_MEDIUM_MAX_DEPTH{return GiMediumInterface(etaI,etaI,true,false,false);}
   return GiMediumInterface(etaI,eta,true,false,true);
 }
 // Without a true actual pair, a back face is not evidence of camera-inside
 // or slab thickness. An explicitly authenticated initial stack is required.
 if depth==0u||any(m.boundaries[depth-1u].identity!=gi_medium_identity(hit))||
    abs(m.boundaries[depth-1u].optics.w-eta)>1.0e-5*eta{return GiMediumInterface(etaI,etaI,false,false,false);}
 var etaT=1.0;if depth>1u{etaT=m.boundaries[depth-2u].optics.w;}
 return GiMediumInterface(etaI,etaT,false,false,true);
}
fn gi_medium_transition(inoutState:ptr<function,GiPathMedium>,hit:GiSceneHit,tail:GiSecondaryMaterial,event:GiMediumInterface,changesMedium:bool,lease:u32)->bool{
 if !event.valid{return false;}
 if !changesMedium||event.thin{return true;}
 var m=*inoutState;
 if !gi_medium_valid(m,lease){return false;}
 let depth=m.header.x;
 if event.entering{
   if depth>=GI_MEDIUM_MAX_DEPTH{return false;}
   m.boundaries[depth]=GiMediumBoundary(gi_medium_identity(hit),vec4f(tail.specular.rgb,event.etaT));
   m.header.x=depth+1u;m.header.y=lease;
 }else{
   if depth==0u||any(m.boundaries[depth-1u].identity!=gi_medium_identity(hit)){return false;}
   var zero:GiMediumBoundary;m.boundaries[depth-1u]=zero;m.header.x=depth-1u;
 }
 // Roulette importance bookkeeping only. Physical radiance throughput uses
 // the actual BSDF radiance eta factor; do not multiply this scale into Lo.
 let ratio=event.etaT/event.etaI;
 let importance=bitcast<f32>(m.header.w)*ratio*ratio;
 if !(importance>0.0&&importance<=3.402823466e38){return false;}
 m.header.w=bitcast<u32>(importance);
 *inoutState=m;return true;
}
`;

