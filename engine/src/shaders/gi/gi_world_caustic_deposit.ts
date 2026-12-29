import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
import { CAUSTIC_WORLD_EVENT_WGSL,CAUSTIC_WORLD_PATH_SOLID_CHAIN,CAUSTIC_WORLD_PHYSICAL_EVENT,CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA } from "../lighting/caustic_world_product.js";
import { GI_CURRENT_LIGHTING_FIELD_CAPACITY,giCurrentLightingFieldWgsl } from "./gi_current_lighting_field.js";

/** Scratch only: 16 receipt words, 12 atomic words per actual retained row,
 * one touched row ID per retained slot. No second persistent radiance field. */
export const GI_WORLD_CAUSTIC_SCRATCH_WORDS=16+GI_CURRENT_LIGHTING_FIELD_CAPACITY*13;
export const GI_WORLD_CAUSTIC_RECEIPT=Object.freeze({
 touched:0,attempted:1,served:2,unserved:3,invalid:4,accumulationFailed:5,published:6,pendingRows:7,sourceUnknown:8,sourceOverflow:9,sourceProvisional:10,sourceLease:11,singularAttempted:12,regularAttempted:13,singularPublished:14,guidePublished:15,
});
export const GI_WORLD_CAUSTIC_DEPOSIT_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read_write> geometry:array<u32>;
${giCurrentLightingFieldWgsl("geometry")}
${CAUSTIC_WORLD_EVENT_WGSL}
@group(0) @binding(1) var<storage,read> photonHeader:array<u32>;
@group(0) @binding(4) var<storage,read> photonEvents:array<CausticWorldEvent>;
@group(0) @binding(2) var<storage,read_write> scratch:array<atomic<u32>>;
@group(0) @binding(3) var<storage,read_write> publishArgs:array<u32>;
@group(0) @binding(5) var<storage,read> material:array<u32>;
const PHOTON_ROW_WORDS=12u;
// Singular RGB+moment+weight (0..6), ordinary guide moment+weight (7..10),
// shared touched bit and per-class attempted/failure bits (11).
const PHOTON_TOUCHED=1u;
const PHOTON_SINGULAR=2u;
const PHOTON_GUIDE=4u;
const PHOTON_SINGULAR_FAILED=8u;
const PHOTON_GUIDE_FAILED=16u;
const PHOTON_SCRATCH_HEADER=16u;
fn photon_row(slot:u32)->u32{return PHOTON_SCRATCH_HEADER+slot*PHOTON_ROW_WORDS;}
fn photon_touched(index:u32)->u32{return PHOTON_SCRATCH_HEADER+GI_CLF_CAPACITY*PHOTON_ROW_WORDS+index;}
fn photon_finite(x:f32)->bool{return abs(x)<=3.402823466e38;}
fn photon_add(at:u32,x:f32)->bool{
 if !photon_finite(x){return false;}
 var old=atomicLoad(&scratch[at]);
 loop{
  let sum=bitcast<f32>(old)+x;
  if !photon_finite(sum){return false;}
  let c=atomicCompareExchangeWeak(&scratch[at],old,bitcast<u32>(sum));
  if c.exchanged{return true;}old=c.old_value;
 }
 return false;
}
fn photon_accumulate(slot:u32,E:vec3f,wi:vec3f,singular:bool)->bool{
 let b=photon_row(slot);
 let cls=select(PHOTON_GUIDE,PHOTON_SINGULAR,singular);
 let failure=select(PHOTON_GUIDE_FAILED,PHOTON_SINGULAR_FAILED,singular);
 let prior=atomicOr(&scratch[b+11u],PHOTON_TOUCHED|cls);
 if (prior&PHOTON_TOUCHED)==0u{
  let at=atomicAdd(&scratch[0],1u);if at>=GI_CLF_CAPACITY{atomicOr(&scratch[b+11u],failure);return false;}
  atomicStore(&scratch[photon_touched(at)],slot);
 }
 let weight=dot(E,vec3f(.2126,.7152,.0722));let moment=wi*weight;
 var ok=gi_clf_finite_rgb(E)&&photon_finite(weight)&&weight>=0.0;
 // Failure of either independently observed class must not poison or
 // promote the other. Regular photons never enter singular RGB.
 if singular{
  ok=photon_add(b,E.x)&&ok;ok=photon_add(b+1u,E.y)&&ok;ok=photon_add(b+2u,E.z)&&ok;
 }
 let at=b+select(7u,3u,singular);
 ok=photon_add(at,moment.x)&&ok;ok=photon_add(at+1u,moment.y)&&ok;ok=photon_add(at+2u,moment.z)&&ok;ok=photon_add(at+3u,weight)&&ok;
 if !ok{atomicOr(&scratch[b+11u],failure);atomicAdd(&scratch[5],1u);}
 return ok;
}
fn photon_radius(slot:u32)->f32{
 let lod=(geometry[(GI_CLF_CAPACITY+slot)*4u+3u]>>3u)&7u;
 return min(.5,.5*.125*exp2(f32(min(lod,4u))));
}
// Photon kernel radius, source and geometric constraints are unchanged.
// A coarse ordinary lighting cell never broadens a real singular path.
fn actual_photon_row(slot:u32,e:CausticWorldEvent,h:u32)->u32{
 let src=GI_CLF_CAPACITY*9u+slot*7u;let b=gi_clf_base(slot);let actual=geometry[b+10u];
 if (geometry[b+1u]&GI_CLF_SOURCE_SUPPORT)==0u||geometry[src]!=geometry[h+2u]||
   any(vec4u(geometry[src+1u],geometry[src+2u],geometry[src+3u],geometry[src+4u])!=e.identity)||!gi_clf_row_geometry_current(slot,h,actual){return 0u;}
 let p=e.p_baryU.xyz;let n=e.Ng_baryV.xyz;let wi=e.wi_footprint.xyz;
 let pos=gi_clf_rgb(slot*4u);let sn=gi_clf_oct(geometry[slot*4u+3u]);let d=pos-p;
 let radius=photon_radius(slot);let plane=dot(d,sn);let r2=radius*radius;
 if dot(sn,n)<.965||dot(sn,wi)<=0.0||abs(plane)>min(.035,.12*radius){return 0u;}
 let tangent=d-sn*plane;let d2=dot(tangent,tangent);if d2>=r2{return 0u;}
 let kernel=2.0/(3.141592653589793*r2)*(1.0-d2/r2);
 if gi_clf_caustic_base(slot,h)==0u{return 2u;}
 return select(2u,1u,photon_accumulate(slot,e.flux_measure.rgb*kernel,wi,(e.source.w&${CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA}u)!=0u));
}
@compute @workgroup_size(64)
fn scatter(@builtin(global_invocation_id) id:vec3u){
 let count=min(min(photonHeader[3],photonHeader[4]),arrayLength(&photonEvents));
 if id.x>=count{return;}
 atomicAdd(&scratch[1],1u);
 let h=gi_clf_header();let e=photonEvents[id.x];
 let p=e.p_baryU.xyz;let n=e.Ng_baryV.xyz;let wi=e.wi_footprint.xyz;let flux=e.flux_measure.rgb;
 if GI_CLF_CAUSTIC_WORDS!=12u||h==0u||geometry[h+2u]!=atomicLoad(&scratch[11])||(e.source.w&${CAUSTIC_WORLD_PATH_SOLID_CHAIN|CAUSTIC_WORLD_PHYSICAL_EVENT}u)!=${CAUSTIC_WORLD_PATH_SOLID_CHAIN|CAUSTIC_WORLD_PHYSICAL_EVENT}u||
   !all(abs(p)<vec3f(1.0e8))||abs(dot(n,n)-1.0)>.005||abs(dot(wi,wi)-1.0)>.005||
   !gi_clf_finite_rgb(flux)||dot(n,wi)<=0.0{atomicAdd(&scratch[4],1u);atomicAdd(&scratch[3],1u);return;}
 // Actual source-adjacent delta evidence is authored by the physical path
 // emitter; all other positive paths remain proposal-only.
 let singular=(e.source.w&${CAUSTIC_WORLD_SINGULAR_SOURCE_ADJACENT_DELTA}u)!=0u;
 atomicAdd(&scratch[select(13u,12u,singular)],1u);
 let indexBase=h-2u*GI_CLF_MAP_CAPACITY;let links=indexBase+GI_CLF_MAP_CAPACITY;
 var accepted=0u;var failed=false;
 // Ordinary static rows have no linked index. Deposit only into actual
 // same-source, same-side fine-kernel support; an unrepresented positive
 // photon remains explicitly unserved, never invented black or broadened.
 if (geometry[h+15u]&16u)!=0u{
   // Photon identity is (source ordinal, material, product, generation),
   // not the compact-hit ABI. The current source card directory itself
   // authorizes static geometry; actual_photon_row verifies the material.
   let card=gi_clf_card_context(p,n,vec4u(1u,e.identity.xy,${GPU_INSTANCE_FLAGS.Active}u),vec4u(e.identity.zw,0u,0u),h);
   if card.valid{
     let camera=gi_clf_rgb(h+4u);let baseLod=gi_atlas_lod(p,camera);let an=abs(card.n);let major=max(an.x,max(an.y,an.z));
     for(var lod=0u;lod<GI_ATLAS_LEVELS;lod++){
       if lod+1u<baseLod||lod>baseLod+1u{continue;}
       let radius=min(.5,.5*.125*exp2(f32(lod)));
       for(var axis=0u;axis<3u;axis++){
         if major-an[axis]>2.0*sqrt(1.0-.965){continue;}
         let side=axis*2u+select(1u,0u,card.n[axis]>=0.0);
         let low=gi_card_cell(card.q-vec3f(radius*1.008),side,lod);let high=gi_card_cell(card.q+vec3f(radius*1.008),side,lod);
         for(var z=low.z;z<=high.z;z++){for(var y=low.y;y<=high.y;y++){for(var x=low.x;x<=high.x;x++){
           let cell=vec3i(x,y,z);let home=gi_card_home(card,cell,side,lod);
           for(var j=0u;j<8u;j++){
             let slot=gi_card_probe(card,home,j);let at=(GI_CLF_CAPACITY+slot)*4u;if geometry[at+3u]==0u{break;}
             if !gi_clf_card_key_match(slot,cell,side,lod){continue;}
             let v=actual_photon_row(slot,e,h);accepted+=u32(v==1u);failed=failed||v==2u;
           }
         }}}
       }
     }
   }
 }
 // A precise row is inserted once per spatial level. Its physical kernel radius
 // selects exactly one canonical level, so no row is counted twice.
 for(var level=0u;level<2u;level++){
   let cellSize=gi_clf_spatial_size(level);let maxR=.5*cellSize*1.008;
   let low=vec3i(floor((p-vec3f(maxR))/cellSize));let high=vec3i(floor((p+vec3f(maxR))/cellSize));
   for(var z=low.z;z<=high.z;z++){for(var y=low.y;y<=high.y;y++){for(var x=low.x;x<=high.x;x++){
     let cell=vec3i(x,y,z);let cellMin=vec3f(cell)*cellSize;let lower=max(max(cellMin-p,p-(cellMin+vec3f(cellSize))),vec3f(0));
     if dot(lower,lower)>=maxR*maxR{continue;}
     {
       var entry=geometry[indexBase+gi_clf_source_key(cell,level,e.identity)];
       var examined=0u;
       // Complete actual chain; a corrupt cycle is an explicit event failure.
       while (entry&GI_CLF_SOURCE_NODE_MASK)!=0u{
         let node=gi_clf_source_link_index(entry);if node>=2u*GI_CLF_PRECISE_CAPACITY||examined>=2u*GI_CLF_PRECISE_CAPACITY{failed=true;break;}
         entry=geometry[links+node];examined++;
         if node/GI_CLF_PRECISE_CAPACITY!=level{continue;}
         let slot=GI_ATLAS_SLOTS+node%GI_CLF_PRECISE_CAPACITY;
         let radius=photon_radius(slot);if level!=select(0u,1u,radius>.125){continue;}
         if any(vec3i(floor(gi_clf_rgb(slot*4u)/cellSize))!=cell){continue;}
         let v=actual_photon_row(slot,e,h);accepted+=u32(v==1u);failed=failed||v==2u;
       }
     }
   }}}
 }
 if accepted>0u&&!failed{atomicAdd(&scratch[2],1u);}else{atomicAdd(&scratch[3],1u);}
}
@compute @workgroup_size(1)
fn args(){
 let count=min(atomicLoad(&scratch[0]),GI_CLF_CAPACITY);
 publishArgs[0]=(count+63u)/64u;publishArgs[1]=1u;publishArgs[2]=1u;publishArgs[3]=count;
 atomicStore(&scratch[8],photonHeader[5]);atomicStore(&scratch[9],photonHeader[6]);atomicStore(&scratch[10],photonHeader[7]);
}
fn publish_row(id:vec3u){
 if id.x>=min(atomicLoad(&scratch[0]),GI_CLF_CAPACITY){return;}
 let slot=atomicLoad(&scratch[photon_touched(id.x)]);if slot>=GI_CLF_CAPACITY{return;}
 let h=gi_clf_header();if GI_CLF_CAUSTIC_WORDS!=12u||h==0u||geometry[h+2u]!=atomicLoad(&scratch[11]){return;}
 let b=gi_clf_caustic_base(slot,h);if b==0u{return;}
 let a=photon_row(slot);let status=atomicLoad(&scratch[a+11u]);
 // Clear both classes on every touched current row; no stale class can leak
 // when only the other class is observed this frame.
 for(var i=0u;i<12u;i++){geometry[b+i]=0u;}
 var published=0u;
 let E=bitcast<vec3f>(vec3u(atomicLoad(&scratch[a]),atomicLoad(&scratch[a+1u]),atomicLoad(&scratch[a+2u])));
 let moment=bitcast<vec3f>(vec3u(atomicLoad(&scratch[a+3u]),atomicLoad(&scratch[a+4u]),atomicLoad(&scratch[a+5u])));
 let w=bitcast<f32>(atomicLoad(&scratch[a+6u]));
 if (status&PHOTON_SINGULAR)!=0u{
  let mean=moment/max(w,1.0e-20);
  if (status&PHOTON_SINGULAR_FAILED)!=0u||!gi_clf_finite_rgb(E)||!photon_finite(w)||w<0.0||!all(abs(mean)<=vec3f(1.001)){
   published|=2u;
  }else{
   geometry[b]=bitcast<u32>(E.x);geometry[b+1u]=bitcast<u32>(E.y);geometry[b+2u]=bitcast<u32>(E.z);
   geometry[b+3u]=pack4x8snorm(vec4f(mean/max(1.0,length(mean)),1.0));published|=1u;atomicAdd(&scratch[14],1u);
  }
 }
 if (status&PHOTON_GUIDE)!=0u{
  let gm=bitcast<vec3f>(vec3u(atomicLoad(&scratch[a+7u]),atomicLoad(&scratch[a+8u]),atomicLoad(&scratch[a+9u])));
  let gw=bitcast<f32>(atomicLoad(&scratch[a+10u]));let mean=gm/max(gw,1.0e-20);
  if (status&PHOTON_GUIDE_FAILED)!=0u||!photon_finite(gw)||gw<0.0||!all(abs(mean)<=vec3f(1.001)){
   published|=8u;
  }else if gw>0.0{
   geometry[b+6u]=pack4x8snorm(vec4f(mean/max(1.0,length(mean)),1.0));geometry[b+7u]=bitcast<u32>(gw);
   published|=4u;atomicAdd(&scratch[15],1u);
  }
 }
 geometry[b+4u]=geometry[h+3u]+1u;geometry[b+5u]=published;
 if (published&5u)!=0u{atomicAdd(&scratch[6],1u);}
 if (published&10u)!=0u{atomicAdd(&scratch[7],1u);}
}
@compute @workgroup_size(64)
fn publish(@builtin(global_invocation_id) id:vec3u){publish_row(id);}
@compute @workgroup_size(64)
fn publish_with_material(@builtin(global_invocation_id) id:vec3u){
 publish_row(id);
 if id.x>=min(atomicLoad(&scratch[0]),GI_CLF_CAPACITY){return;}
 let slot=atomicLoad(&scratch[photon_touched(id.x)]);if slot>=GI_CLF_CAPACITY{return;}
 let h=gi_clf_header();if GI_CLF_CAUSTIC_WORDS!=12u||h==0u||geometry[h+2u]!=atomicLoad(&scratch[11]){return;}
 let c=gi_clf_caustic_base(slot,h);if c==0u||(geometry[c+5u]&1u)==0u{return;}
 let b=gi_clf_base(slot);let m=slot*3u;
 if m+2u>=arrayLength(&material)||(geometry[b+1u]&GI_CLF_SOURCE_SIMPLE)==0u{return;}
 // Same compact material ABI as gi_surface_cache_read_material: real
 // baseDisabled requires albedo roughness byte=0, F0=0, independentKind=0.
 // A broad terminal may not drop a still-positive native glossy response.
 let w0=unpack4x8unorm(material[m]);let w2=material[m+2u];
 let independentKind=u32(max(-unpack2x16float(w2&65535u).x,0.0));
 if w0.a!=0.0||(w2>>16u)!=0u||independentKind!=0u{return;}
 let Lo=w0.rgb*gi_clf_rgb(c)*(1.0/3.141592653589793);
 if !gi_clf_finite_rgb(Lo){return;}
 geometry[c+8u]=bitcast<u32>(Lo.x);geometry[c+9u]=bitcast<u32>(Lo.y);
 geometry[c+10u]=bitcast<u32>(Lo.z);geometry[c+11u]=1u;
}

`;
