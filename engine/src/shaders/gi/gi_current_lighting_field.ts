import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
import {GI_SURFACE_ATTACHMENT} from "./gi_surface_attachment.js";
/** Compact read-side projection of the existing Surface Cache, not a second
 * lighting solver. Rows share its actual geometry/source identity planes.
 * Appended after optional chart storage, located from the real arena footer. */
export const GI_CURRENT_LIGHTING_FIELD_WORDS=32;
export const GI_CURRENT_LIGHTING_FIELD_HEADER_WORDS=16;
/** Optional current scene caustics bank: E_RGB, world directional mean,
 * current frame stamp, actual support/ownership flags. Allocated only for
 * a real optical scene under its actual resource budget. */
export const GI_CLF_CAUSTIC_WORDS=12;
export const GI_CLF_CAUSTIC_BYTES=GI_CLF_CAUSTIC_WORDS*(1<<18)*4;
export const GI_CURRENT_LIGHTING_FIELD_MAGIC=0x47494632;
export const GI_CURRENT_LIGHTING_FIELD_CAPACITY=1<<18;
export const GI_CLF_SPATIAL_MAP_CAPACITY=1<<19;
export const GI_CLF_SPATIAL_BYTES=GI_CLF_SPATIAL_MAP_CAPACITY*4*4;
export const GI_CURRENT_LIGHTING_FIELD_BYTES=(GI_CURRENT_LIGHTING_FIELD_CAPACITY*GI_CURRENT_LIGHTING_FIELD_WORDS+GI_CURRENT_LIGHTING_FIELD_HEADER_WORDS)*4+GI_CLF_SPATIAL_BYTES;

export function giCurrentLightingFieldWgsl(bufferName:string):string{
 if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(bufferName))throw new RangeError("Invalid current lighting field name");
 return /* wgsl */`
const GI_CLF_CAPACITY=${GI_CURRENT_LIGHTING_FIELD_CAPACITY}u;
const GI_CLF_WORDS=${GI_CURRENT_LIGHTING_FIELD_WORDS}u;
const GI_CLF_CAUSTIC_WORDS=${GI_CLF_CAUSTIC_WORDS}u;
const GI_CLF_HEADER=${GI_CURRENT_LIGHTING_FIELD_HEADER_WORDS}u;
const GI_CLF_MAP_CAPACITY=${GI_CLF_SPATIAL_MAP_CAPACITY}u;
const GI_CLF_MAP_WORDS=GI_CLF_MAP_CAPACITY*4u;
const GI_CLF_MAGIC=${GI_CURRENT_LIGHTING_FIELD_MAGIC}u;
const GI_CLF_VALID=1u;
const GI_CLF_INDIRECT_MEDIUM=2u;
const GI_CLF_OUTGOING_VALID=4u;
const GI_CLF_SOURCE_SUPPORT=8u;
const GI_CLF_SOURCE_SIMPLE=16u;
const GI_CLF_DIRECT_READY=64u;
const GI_CLF_DIRECT_MEDIUM=128u;
const GI_CLF_BOOTSTRAP_VALID=256u;
const GI_CLF_BRICK_EDGE=512u;
const GI_CLF_BRICK_DIRECT=1024u;
const GI_CLF_RASTER_SOLAR=2048u;
const GI_CLF_PROJECTED_SOLAR=4096u;
// Actual broad *outgoing* support is independent of incident support.
const GI_CLF_OUTGOING_SUPPORT=8192u;
// Independently paid current cosine-edge irradiance and RGB first moments.
// No local/Sun samples enter these moments, even before direct is available.
const GI_CLF_INDEPENDENT_INDIRECT=16384u;
struct GiCurrentLightingField {
 valid:bool,
 visibleIncident:bool,
 irradianceNormal:vec3f,
 nonSolarIrradiance:vec3f,
 localIrradiance:vec3f,
 localDirectionMean:vec3f,
 indirectIrradiance:vec3f,
 sunVisibility:f32,
 sunDirection:vec3f,
 sunIrradiance:vec3f,
 sunProjected:bool,
 sunTanRadius:f32,
 sunSourceActive:bool,
 directionMomentX:vec3f,
 directionMomentY:vec3f,
 directionMomentZ:vec3f,
 indirectMomentX:vec3f,
 indirectMomentY:vec3f,
 indirectMomentZ:vec3f,
 indirectValid:bool,
 indirectMomentsQualified:bool,
 // Distinct forward-only singular source energy, never part of the
 // temporal/recursive backward edge irradiance or its moment history.
 singularIrradiance:vec3f,
 singularDirection:vec3f,
 singularNormal:vec3f,
 singularValid:bool,
 singularPending:bool,
 momentCount:u32,
 varianceRatio:f32,
 age:u32,
 mediumQualified:bool,
 indirectMediumQualified:bool,
 outgoingRadiance:vec3f,
 outgoingValid:bool,
 slot:u32,
}
fn gi_clf_header()->u32{
 let n=arrayLength(&${bufferName});
 if n<GI_CLF_CAPACITY*(23u+GI_CLF_WORDS)+GI_CLF_HEADER+GI_CLF_MAP_WORDS{return 0u;}
 let h=n-GI_CLF_HEADER;
 if ${bufferName}[h]!=GI_CLF_MAGIC||${bufferName}[h+1u]!=GI_CLF_CAPACITY{return 0u;}
 return h;
}
fn gi_clf_base(slot:u32)->u32{
 let h=gi_clf_header();
 if h==0u||slot>=GI_CLF_CAPACITY{return 0u;}
 return h-GI_CLF_MAP_WORDS-GI_CLF_CAPACITY*GI_CLF_WORDS+slot*GI_CLF_WORDS;
}
fn gi_clf_caustic_base(slot:u32,h:u32)->u32{
 if h==0u||slot>=GI_CLF_CAPACITY||(${bufferName}[h+15u]&4u)==0u{return 0u;}
 let field=h-GI_CLF_MAP_WORDS-GI_CLF_CAPACITY*GI_CLF_WORDS;
 if field<GI_CLF_CAPACITY*GI_CLF_CAUSTIC_WORDS{return 0u;}
 return field-GI_CLF_CAPACITY*GI_CLF_CAUSTIC_WORDS+slot*GI_CLF_CAUSTIC_WORDS;
}
fn gi_current_lighting_field_may_have_singular()->bool{
 let h=gi_clf_header();return h!=0u&&(${bufferName}[h+15u]&8u)!=0u;
}
fn gi_current_lighting_field_lease()->u32{
 let h=gi_clf_header();if h==0u{return 0u;}return ${bufferName}[h+2u];
}
fn gi_clf_rgb(b:u32)->vec3f{return bitcast<vec3f>(vec3u(${bufferName}[b],${bufferName}[b+1u],${bufferName}[b+2u]));}
fn gi_clf_finite_rgb(v:vec3f)->bool{return all(v>=vec3f(0.0))&&all(v<=vec3f(3.402823466e38));}
struct GiClfSingular {irradiance:vec3f,direction:vec3f,Lo:vec3f,ready:bool,pending:bool,broad:bool}
fn gi_clf_singular(slot:u32,h:u32)->GiClfSingular{
 var out:GiClfSingular;
 if h==0u||(${bufferName}[h+15u]&8u)==0u{return out;}
 let c=gi_clf_caustic_base(slot,h);if c==0u||${bufferName}[c+4u]!=${bufferName}[h+3u]+1u{return out;}
 let status=${bufferName}[c+5u];out.pending=(status&2u)!=0u;
 if (status&1u)==0u{return out;}
 let E=gi_clf_rgb(c);let mean=unpack4x8snorm(${bufferName}[c+3u]).xyz;
 if !gi_clf_finite_rgb(E)||!all(abs(mean)<=vec3f(1.0))||dot(mean,mean)>1.04{out.pending=true;return out;}
 out.irradiance=E;out.direction=mean;out.ready=true;
 out.Lo=gi_clf_rgb(c+8u);out.broad=${bufferName}[c+11u]==1u&&gi_clf_finite_rgb(out.Lo);
 return out;
}
fn gi_clf_outgoing_with_singular(slot:u32,h:u32,L:vec3f)->vec4f{
 let C=gi_clf_singular(slot,h);
 if C.pending||(C.ready&&any(C.irradiance>vec3f(0.0))&&!C.broad){return vec4f(0.0);}
 let Lo=L+select(vec3f(0.0),C.Lo,C.ready&&C.broad);
 return vec4f(Lo,select(0.0,1.0,gi_clf_finite_rgb(Lo)));
}
fn gi_clf_unpack_solar_rgb9e5(word:u32)->vec3f{
 if word==0u{return vec3f(0.0);}
 let scale=exp2(f32(i32((word>>27u)&31u)-24))*16.0;
 return vec3f(f32(word&511u),f32((word>>9u)&511u),f32((word>>18u)&511u))*scale;
}

fn gi_clf_mix(v:u32)->u32{var x=v;x=(x^(x>>16u))*0x7feb352du;x=(x^(x>>15u))*0x846ca68bu;return x^(x>>16u);}
fn gi_clf_combine(seed:u32,v:u32)->u32{return gi_clf_mix(seed^gi_clf_mix(v));}
fn gi_clf_seed(cell:vec3i,axis:u32,lod:u32)->u32{
 var x=gi_clf_mix(bitcast<u32>(cell.x));x=gi_clf_combine(x,bitcast<u32>(cell.y));x=gi_clf_combine(x,bitcast<u32>(cell.z));
 x=gi_clf_combine(x,axis*2654435761u);return gi_clf_combine(x,lod*2246822519u);
}
fn gi_clf_axis(n:vec3f)->u32{let a=abs(n);if a.x>=a.y&&a.x>=a.z{return select(1u,0u,n.x>=0.0);}if a.y>=a.z{return select(3u,2u,n.y>=0.0);}return select(5u,4u,n.z>=0.0);}
fn gi_clf_oct(word:u32)->vec3f{
 let e=unpack2x16snorm(word);var n=vec3f(e,1.0-abs(e.x)-abs(e.y));let t=max(-n.z,0.0);
 n.x+=select(t,-t,n.x>=0.0);n.y+=select(t,-t,n.y>=0.0);return normalize(n);
}
fn gi_clf_solar_current(b:u32,h:u32,flags:u32)->bool{
 return (flags&(GI_CLF_RASTER_SOLAR|GI_CLF_PROJECTED_SOLAR))==0u||(${bufferName}[b+27u]>>16u)==(${bufferName}[h+13u]&65535u);
}
fn gi_clf_moment(b:u32,k:u32)->f32{let v=unpack2x16float(${bufferName}[b+12u+(k>>1u)]);return v[k&1u];}
fn gi_clf_indirect_current(slot:u32,h:u32)->bool{
 let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];let frame=${bufferName}[h+3u];let stamp=${bufferName}[b];
 return (flags&(GI_CLF_INDEPENDENT_INDIRECT|GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|GI_CLF_INDIRECT_MEDIUM))==
        (GI_CLF_INDEPENDENT_INDIRECT|GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|GI_CLF_INDIRECT_MEDIUM)&&
    ${bufferName}[b+25u]==${bufferName}[h+14u]&&stamp>0u&&stamp<=frame+1u&&
    ${bufferName}[b+11u]>0u&&gi_clf_row_geometry_current(slot,h,${bufferName}[b+10u])&&
    gi_clf_finite_rgb(gi_clf_rgb(b+5u));
}
// An attached rigid row has a persistent local surface identity, but only
// its actual current transformed pose is spatial support. The writer revokes
// missing/changed rows before indexing; the read-side checks the same stamp.
fn gi_clf_attachment_meta(slot:u32)->u32{return ${bufferName}[(GI_CLF_CAPACITY+slot)*4u+3u];}
fn gi_clf_attached(slot:u32)->bool{return (gi_clf_attachment_meta(slot)&${GI_SURFACE_ATTACHMENT.attached}u)!=0u;}
fn gi_clf_row_geometry_current(slot:u32,h:u32,actual:u32)->bool{
 if (actual&${GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u{return false;}
 let attachmentMeta=gi_clf_attachment_meta(slot);
 if (attachmentMeta&${GI_SURFACE_ATTACHMENT.attached}u)!=0u{
   return (attachmentMeta&${GI_SURFACE_ATTACHMENT.retained}u)!=0u&&((attachmentMeta>>${GI_SURFACE_ATTACHMENT.frameShift}u)&${GI_SURFACE_ATTACHMENT.frameMask}u)==(${bufferName}[h+3u]&${GI_SURFACE_ATTACHMENT.frameMask}u);
 }
 return (actual&${GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)==0u;
}
// Current field products are published into the complete source index.
// Do not search the former anonymous SHaRC hash after a current-source miss:
// that reintroduces old alternate ownership and its redundant per-hit probes.
fn gi_current_lighting_field(p:vec3f,n:vec3f,identity:vec4u,geometry:vec4u,lease:u32)->GiCurrentLightingField{
 var out:GiCurrentLightingField;let h=gi_clf_header();
 if h==0u||lease==0u||lease!=${bufferName}[h+2u]||identity.x!=1u||
    (identity.w&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u||
    !all(abs(p)<vec3f(1.0e8))||!all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999{return out;}
 out=gi_clf_known_source_spatial(p,n,identity,geometry,h);
 // The independent singular source cannot be hidden by a fully ready
 // regular row. Only scenes with actual possible singular source jobs
 // pay a second same-source oriented lookup, and only when a regular row
 // won (since mode 4 already ranks singular-only donors on misses).
 if (out.valid||out.indirectValid)&&(${bufferName}[h+15u]&8u)!=0u&&!out.singularValid&&!out.singularPending{
   for(var level=0u;level<2u;level++){
     let slot=gi_clf_known_oriented_slot(p,n,level,h,identity,geometry,5u);if slot>=GI_CLF_CAPACITY{continue;}
     let C=gi_clf_singular(slot,h);if !C.ready&&!C.pending{continue;}
     out.singularIrradiance=C.irradiance;out.singularDirection=C.direction;out.singularNormal=gi_clf_oct(${bufferName}[slot*4u+3u]);out.singularValid=C.ready;out.singularPending=C.pending;
     // A different supporting row's direction-dependent source is not
     // already represented in the regular precomputed outgoing Lo.
     if C.pending||(C.ready&&any(C.irradiance>vec3f(0.0))){out.outgoingValid=false;}
     break;
   }
 }
 return out;
}
// Known exact receiver and Native material remain the authority. A retained
// low-frequency current incident field may serve the same authored source
// across adjacent source primitives on the same oriented plane. Never treat
// this as a hit certificate or use the donor's material response.
fn gi_clf_known_source_spatial(p:vec3f,n:vec3f,identity:vec4u,geometry:vec4u,h:u32)->GiCurrentLightingField{
 var out:GiCurrentLightingField;var partial:GiCurrentLightingField;
 for(var level=0u;level<2u;level++){
  let slot=gi_clf_known_oriented_slot(p,n,level,h,identity,geometry,4u);
  if slot>=GI_CLF_CAPACITY{continue;}
  let b=gi_clf_base(slot);
  let stamp=${bufferName}[b];let frame=${bufferName}[h+3u];
  let independent=gi_clf_indirect_current(slot,h);
  let singular=gi_clf_singular(slot,h);
  if !independent&&!singular.ready&&!singular.pending&&!gi_clf_solar_current(b,h,${bufferName}[b+1u]){continue;}
  let regular=(independent||(${bufferName}[b+1u]&(GI_CLF_VALID|GI_CLF_SOURCE_SUPPORT))==(GI_CLF_VALID|GI_CLF_SOURCE_SUPPORT))&&
     ${bufferName}[b+25u]==${bufferName}[h+14u]&&stamp>0u&&stamp<=frame+1u&&((${bufferName}[b+1u]&GI_CLF_BRICK_EDGE)!=0u||frame+1u-stamp<=select(32u,16u,(${bufferName}[h+15u]&2u)!=0u));
  if !regular&&!singular.ready&&!singular.pending{continue;}
  let pos=gi_clf_rgb(slot*4u);let dn=gi_clf_oct(${bufferName}[slot*4u+3u]);let d=pos-p;
  let sourceLod=(${bufferName}[(GI_CLF_CAPACITY+slot)*4u+3u]>>3u)&7u;
  let size=.125*exp2(f32(min(sourceLod,4u)));
  // Bound tangent extrapolation by the producer's actual solved cell
  // support (and map half-cell); 1.5*size covers the full sqrt(2) cell diagonal,
  // and 0.965 (15 deg) admits smooth same-source arches/columns without crossing corners.
  let radius=min(.5*gi_clf_spatial_size(level),1.5*size);
  if dot(dn,n)<.965||abs(dot(d,n))>min(.22*size,.045)||dot(d,d)>=radius*radius{continue;}
  out=gi_clf_read_field(slot,p,n,geometry,h,0.0);
  // New actual low-frequency brick outgoing is spatial support, not a
  // primitive-exact transport receipt. Receiver source identity and current
  // oriented plane were proven above; broad geometry can consume this w3.
  if out.valid&&(${bufferName}[b+1u]&(GI_CLF_BRICK_EDGE|GI_CLF_OUTGOING_VALID|GI_CLF_OUTGOING_SUPPORT))==(GI_CLF_BRICK_EDGE|GI_CLF_OUTGOING_VALID|GI_CLF_OUTGOING_SUPPORT){
    out.outgoingValid=gi_clf_outgoing_with_singular(slot,h,gi_clf_rgb(b+17u)).w==1.0&&gi_clf_finite_rgb(out.outgoingRadiance);
  }
  if out.valid{return out;}
  if (out.indirectValid&&!partial.indirectValid)||(!partial.indirectValid&&!partial.singularValid&&!partial.singularPending&&(out.singularValid||out.singularPending)){partial=out;}
 }
 return partial;
}
fn gi_clf_read_field(slot:u32,p:vec3f,n:vec3f,geometry:vec4u,h:u32,spatialFootprint:f32)->GiCurrentLightingField{
 var out:GiCurrentLightingField;let b=gi_clf_base(slot);
 let flags=${bufferName}[b+1u];
 if !gi_clf_row_geometry_current(slot,h,${bufferName}[b+10u]){return out;}
 out.irradianceNormal=gi_clf_oct(${bufferName}[slot*4u+3u]);
 let C=gi_clf_singular(slot,h);out.singularIrradiance=C.irradiance;out.singularDirection=C.direction;out.singularNormal=out.irradianceNormal;out.singularValid=C.ready;out.singularPending=C.pending;
 let independent=gi_clf_indirect_current(slot,h);
 if independent{
   out.indirectIrradiance=gi_clf_rgb(b+5u);
   out.indirectMomentX=vec3f(gi_clf_moment(b,0u),gi_clf_moment(b,1u),gi_clf_moment(b,2u));
   out.indirectMomentY=vec3f(gi_clf_moment(b,3u),gi_clf_moment(b,4u),gi_clf_moment(b,5u));
   out.indirectMomentZ=vec3f(gi_clf_moment(b,6u),gi_clf_moment(b,7u),gi_clf_moment(b,8u));
   out.momentCount=${bufferName}[b+11u];out.varianceRatio=bitcast<f32>(${bufferName}[b+9u]);
   out.indirectMediumQualified=true;out.indirectMomentsQualified=true;
   out.indirectValid=out.varianceRatio>=0.0&&out.varianceRatio<3.402823466e38&&
      all(abs(out.indirectMomentX)<=vec3f(1.001))&&all(abs(out.indirectMomentY)<=vec3f(1.001))&&all(abs(out.indirectMomentZ)<=vec3f(1.001));
   out.slot=slot;out.age=${bufferName}[h+3u]+1u-${bufferName}[b];
 }
 if gi_clf_source_rank(slot,h)!=3u||
    ((${bufferName}[h+15u]&1u)==0u&&(flags&(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM))!=(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM)){return out;}
 out.visibleIncident=(flags&GI_CLF_RASTER_SOLAR)!=0u;
 out.localIrradiance=gi_clf_rgb(b+2u);out.indirectIrradiance=gi_clf_rgb(b+5u);
 out.nonSolarIrradiance=out.localIrradiance+out.indirectIrradiance;
 out.sunVisibility=bitcast<f32>(${bufferName}[b+8u]);
 out.sunDirection=gi_clf_rgb(h+7u);out.sunIrradiance=gi_clf_rgb(h+10u);
 out.sunSourceActive=any(out.sunIrradiance>vec3f(0.0));out.sunTanRadius=unpack2x16float(${bufferName}[h+15u]).y;
 out.sunProjected=(flags&GI_CLF_PROJECTED_SOLAR)!=0u;
 // Direct source producer has actually integrated the finite spectral
 // solar medium; transport the quantized per-source RGB transmittance.
 let ds=${bufferName}[b+28u];let frame=${bufferName}[h+3u];
 if (flags&(GI_CLF_RASTER_SOLAR|GI_CLF_PROJECTED_SOLAR))!=0u{
  // Current spectral direct receipt already contains actual spectral solar
  // irradiance including source/visibility/medium. Projected solar also
  // contains the actual source cosine; consumers must not multiply it twice.
  // Never interpret RGB9E5 as a legacy scalar visibility.
  out.sunVisibility=1.0;
  out.sunIrradiance=gi_clf_unpack_solar_rgb9e5(${bufferName}[b+8u]);
 }else if (flags&GI_CLF_DIRECT_MEDIUM)!=0u&&ds>0u&&ds<=frame+1u&&((flags&GI_CLF_BRICK_DIRECT)!=0u||frame+1u-ds<=select(32u,16u,(${bufferName}[h+15u]&2u)!=0u))&&${bufferName}[b+25u]==${bufferName}[h+14u]{
  let t=${bufferName}[b+27u]>>16u;
  out.sunIrradiance*=vec3f(f32(t&31u)/31.0,f32((t>>5u)&63u)/63.0,f32((t>>11u)&31u)/31.0);
 }
 let dl=gi_clf_oct(${bufferName}[b+24u])*(f32((${bufferName}[b+27u]>>3u)&31u)/31.0);
 out.localDirectionMean=dl;
 out.directionMomentX=vec3f(gi_clf_moment(b,0u),gi_clf_moment(b,1u),gi_clf_moment(b,2u));
 out.directionMomentY=vec3f(gi_clf_moment(b,3u),gi_clf_moment(b,4u),gi_clf_moment(b,5u));
 out.directionMomentZ=vec3f(gi_clf_moment(b,6u),gi_clf_moment(b,7u),gi_clf_moment(b,8u));
 if independent{
   let inv=vec3f(1.0)/max(out.nonSolarIrradiance,vec3f(1.0e-20));
   out.directionMomentX=(out.indirectMomentX*out.indirectIrradiance+out.localIrradiance*dl.x)*inv;
   out.directionMomentY=(out.indirectMomentY*out.indirectIrradiance+out.localIrradiance*dl.y)*inv;
   out.directionMomentZ=(out.indirectMomentZ*out.indirectIrradiance+out.localIrradiance*dl.z)*inv;
 }
 out.momentCount=${bufferName}[b+11u];out.varianceRatio=bitcast<f32>(${bufferName}[b+9u]);
 out.age=${bufferName}[h+3u]+1u-${bufferName}[b];out.slot=slot;
 out.mediumQualified=(${bufferName}[h+15u]&1u)!=0u;
 // A source endpoint in participating media needs both actual incident-edge
 // and actual source-direct transport; an integrated camera fog is not either.
 out.indirectMediumQualified=out.indirectValid||out.mediumQualified||(flags&(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM))==(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM);
 let singularLo=gi_clf_outgoing_with_singular(slot,h,gi_clf_rgb(b+17u));out.outgoingRadiance=singularLo.xyz;
 let src=GI_CLF_CAPACITY*9u+slot*7u;let donorPos=gi_clf_rgb(slot*4u);
 out.outgoingValid=(flags&(GI_CLF_OUTGOING_VALID|GI_CLF_OUTGOING_SUPPORT))==(GI_CLF_OUTGOING_VALID|GI_CLF_OUTGOING_SUPPORT)&&(spatialFootprint>0.0||(${bufferName}[src+5u]==geometry.z&&${bufferName}[src+6u]==geometry.w&&length(donorPos-p)<=.035))&&singularLo.w==1.0&&gi_clf_finite_rgb(out.outgoingRadiance);
 out.valid=gi_clf_finite_rgb(out.nonSolarIrradiance)&&gi_clf_finite_rgb(out.sunIrradiance)&&out.sunVisibility>=0.0&&out.sunVisibility<=1.0&&out.momentCount>=select(2u,1u,(flags&GI_CLF_BRICK_EDGE)!=0u)&&out.varianceRatio>=0.0&&out.varianceRatio<3.402823466e38;
 return out;
}
/** One shared actual surface-field lookup for broad SDF endpoints.
 * This is bounded ordinary radiance support, NOT an exact closest-hit fact.
 * All compatible current retained donors in the queried spatial footprint
 * must belong to one physical source; unresolved/complex/competing rows
 * cannot be promoted into a precise field hit. Caller separately qualifies
 * the traversed geometry and the actual finite medium segment. */
struct GiSceneSurfaceLookup{
 valid:bool,Lo:vec3f,position:vec3f,normal:vec3f,
 identity:vec4u,geometry:vec4u,age:u32,slot:u32,
 mediumQualified:bool,indirectMediumQualified:bool,
}
fn gi_clf_spatial_size(level:u32)->f32{return select(.25,1.0,level==1u);}
fn gi_clf_spatial_key(cell:vec3i,axis:u32,level:u32)->u32{return gi_clf_seed(cell,axis,level)%GI_CLF_MAP_CAPACITY;}
// One node per actual row and level, not eight expanded single-slot
// writes. Hash collisions are a directory fact, never a geometry ambiguity.
// Both indices occupy the same original two-map arena each.
// The former two anonymous current maps are repurposed into a complete
// source-keyed index: MAP bucket heads, followed by 2*CAP next pointers.
// Each source has one node per actual level, so every retained source is
// represented once without duplicate registration, fixed hash probes or a
// collision-based winner. Full source tuple and cell/side are checked below.
fn gi_clf_source_key(cell:vec3i,axis:u32,level:u32,source:vec4u)->u32{
 var x=gi_clf_seed(cell,axis,level);
 for(var i=0u;i<4u;i++){x=gi_clf_combine(x,source[i]);}
 return x%GI_CLF_MAP_CAPACITY;
}
fn gi_clf_source_rank(slot:u32,h:u32)->u32{
 let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];let frame=${bufferName}[h+3u];
 if ${bufferName}[b+25u]!=${bufferName}[h+14u]||!gi_clf_solar_current(b,h,flags)||!gi_clf_row_geometry_current(slot,h,${bufferName}[b+10u]){return 0u;}
 let maxAge=select(32u,16u,(${bufferName}[h+15u]&2u)!=0u);let stamp=${bufferName}[b];
 if (flags&GI_CLF_VALID)!=0u&&stamp>0u&&stamp<=frame+1u&&((flags&GI_CLF_BRICK_EDGE)!=0u||frame+1u-stamp<=maxAge){return 3u;}
 if (flags&GI_CLF_BOOTSTRAP_VALID)!=0u&&stamp>0u&&stamp<=frame+1u&&((flags&GI_CLF_BRICK_EDGE)!=0u||frame+1u-stamp<=maxAge){return 2u;}
 let direct=${bufferName}[b+28u];
 if (flags&GI_CLF_DIRECT_READY)!=0u&&direct>0u&&direct<=frame+1u&&((flags&GI_CLF_BRICK_DIRECT)!=0u||frame+1u-direct<=maxAge){return 1u;}
 return 0u;
}
// The same physically current rank is used by each spatial level and
// the cross-axis winner; a stale full bit cannot outrank a valid partial.
fn gi_clf_known_rank(slot:u32,h:u32)->u32{
 let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];let vacuum=(${bufferName}[h+15u]&1u)!=0u;
 let full=gi_clf_source_rank(slot,h)==3u&&(vacuum||(flags&(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM))==(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM));
 let C=gi_clf_singular(slot,h);
 return select(select(select(0u,1u,C.ready||C.pending),2u,gi_clf_indirect_current(slot,h)),3u,full);
}
fn gi_clf_source_slot(p:vec3f,n:vec3f,axis:u32,level:u32,h:u32,identity:vec4u,geom:vec4u,mode:u32)->u32{
 if !all(abs(p)<vec3f(1.0e8))||!all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999{return 0xffffffffu;}
 let source=vec4u(identity.yz,geom.xy);
 let size=gi_clf_spatial_size(level);let scaled=p/size;let lo=vec3i(floor(scaled-vec3f(.5)));
 let near=vec3u(vec3i(floor(scaled))-lo);let first=near.x|(near.y<<1u)|(near.z<<2u);
 let indexBase=h-2u*GI_CLF_MAP_CAPACITY;let links=indexBase+GI_CLF_MAP_CAPACITY;
 var best=0xffffffffu;var priority=0u;var distance2=3.402823466e38;
 for(var k=0u;k<8u;k++){
  let q=k^first;let cell=lo+vec3i(i32(q&1u),i32((q>>1u)&1u),i32(q>>2u));
  let cellMin=vec3f(cell)*size;let cellMax=cellMin+vec3f(size);
  let dmin=max(max(cellMin-p,p-cellMax),vec3f(0.0));let lower=dot(dmin,dmin);
  if lower>=.25*size*size||(priority==select(3u,1u,mode==0u)&&lower>distance2){continue;}
  var entry=${bufferName}[indexBase+gi_clf_source_key(cell,axis,level,source)];
  if entry==0u{continue;}
  // Bounded pathological bucket: do not claim an incomplete selection.
  // No source was dropped from publication; the exact fallback owns it.
  var examined=0u;
  while (entry&0x3fffffffu)!=0u{
   let nodeReadable=(entry&0x40000000u)!=0u;
   let node=(entry&0x3fffffffu)-1u;if node>=2u*GI_CLF_CAPACITY||examined>=64u{return 0xffffffffu;}
   entry=${bufferName}[links+node];examined++;
   if (mode>=3u&&!nodeReadable)||node/GI_CLF_CAPACITY!=level{continue;}
   let slot=node%GI_CLF_CAPACITY;let src=GI_CLF_CAPACITY*9u+slot*7u;let b=gi_clf_base(slot);
   if (${bufferName}[b+1u]&GI_CLF_SOURCE_SUPPORT)==0u||${bufferName}[src]!=${bufferName}[h+2u]||any(vec4u(${bufferName}[src+1u],${bufferName}[src+2u],${bufferName}[src+3u],${bufferName}[src+4u])!=source)||${bufferName}[b+10u]!=identity.w||!gi_clf_row_geometry_current(slot,h,identity.w){continue;}
   let pos=gi_clf_rgb(slot*4u);let sn=gi_clf_oct(${bufferName}[slot*4u+3u]);let delta=pos-p;
   if gi_clf_axis(sn)!=axis||any(vec3i(floor(pos/size))!=cell){continue;}
   if mode==0u&&!gi_clf_structural_row(slot,p,n,n,.5*size,h,level){continue;}
   if mode==1u&&(dot(sn,n)<.965||dot(delta,delta)>=.25*size*size||abs(dot(delta,n))>.30*size){continue;}
   // Known actual Native response uses the producer's exact original
   // solved footprint and original same-normal/plane contract.
   if mode==3u||mode==4u||mode==5u{
    let flags=${bufferName}[b+1u];let vacuum=(${bufferName}[h+15u]&1u)!=0u;
    let C=gi_clf_singular(slot,h);
    if !((mode==4u&&gi_clf_indirect_current(slot,h))||((mode==4u||mode==5u)&&(C.ready||C.pending)))&&!vacuum&&(flags&(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM))!=(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM){continue;}
    let sourceLod=(${bufferName}[(GI_CLF_CAPACITY+slot)*4u+3u]>>3u)&7u;
    let solved=.125*exp2(f32(min(sourceLod,4u)));let radius=min(.5*size,select(1.5,1.25,mode==5u)*solved);
    let minNormalCos=select(.965,.999,mode==5u);let maxPlane=select(min(.22*solved,.045),min(.12*solved,.035),mode==5u);
    if dot(sn,n)<minNormalCos||abs(dot(delta,n))>maxPlane||dot(delta,delta)>=radius*radius{continue;}
   }
   var rank=1u;if mode!=0u{rank=gi_clf_source_rank(slot,h);}
   if mode==4u{rank=gi_clf_known_rank(slot,h);}
   if mode==5u{let C=gi_clf_singular(slot,h);rank=select(0u,1u,C.ready||C.pending);}
   if rank==0u||(mode==3u&&rank!=3u){continue;}
   let d2=dot(delta,delta);
   if rank>priority||(rank==priority&&(d2<distance2||(d2==distance2&&slot<best))){best=slot;priority=rank;distance2=d2;}
  }
 }
 return best;
}
// Dominant-axis bins are only an index, not a physical normal boundary.
 // If source normal dot >= d, its axis can differ only when the primary
 // magnitude gap is <= 2*sqrt(1-d). The actual normal gate remains intact.
fn gi_clf_known_oriented_slot(p:vec3f,n:vec3f,level:u32,h:u32,identity:vec4u,geom:vec4u,mode:u32)->u32{
 let a=abs(n);let primary=gi_clf_axis(n)>>1u;
 let gap=2.0*sqrt(1.0-select(.965,.999,mode==5u));
 var best=0xffffffffu;var dist=3.402823466e38;var priority=0u;
 for(var k=0u;k<3u;k++){
  if k!=primary&&a[primary]-a[k]>gap{continue;}
  let side=k*2u+select(1u,0u,n[k]>=0.0);
  let slot=gi_clf_source_slot(p,n,side,level,h,identity,geom,mode);
  if slot>=GI_CLF_CAPACITY{continue;}
  let delta=gi_clf_rgb(slot*4u)-p;let d=dot(delta,delta);
  var priorityNow=1u;if mode==4u{priorityNow=gi_clf_known_rank(slot,h);}
  if priorityNow>priority||(priorityNow==priority&&(d<dist||(d==dist&&slot<best))){best=slot;dist=d;priority=priorityNow;}
 }
 return best;
}
// Structural ownership is independent of current radiance. A non-simple
// actual row overlapping the requested oriented support is unresolved, not
// silently absent. Only a real same-plane/source neighborhood may terminate.
fn gi_clf_structural_row(slot:u32,p:vec3f,n:vec3f,wo:vec3f,footprint:f32,h:u32,level:u32)->bool{
 if slot>=GI_CLF_CAPACITY{return false;}
 let b=gi_clf_base(slot);let src=GI_CLF_CAPACITY*9u+slot*7u;let flags=${bufferName}[b+1u];let actual=${bufferName}[b+10u];
 if (flags&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE))!=(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE)||
    ${bufferName}[src]!=${bufferName}[h+2u]||(actual&${GPU_INSTANCE_FLAGS.Active}u)==0u||
    (actual&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u||!gi_clf_row_geometry_current(slot,h,actual){return false;}
 let donor=gi_clf_rgb(slot*4u);let dn=gi_clf_oct(${bufferName}[slot*4u+3u]);let delta=donor-p;
 return dot(dn,n)>=.965&&dot(dn,wo)>.15&&dot(delta,delta)<footprint*footprint&&abs(dot(delta,n))<=min(.12*gi_clf_spatial_size(level),.035);
}
fn gi_current_lighting_field_spatial_support(p:vec3f,n:vec3f,wo:vec3f,footprint:f32,lease:u32)->u32{
 let h=gi_clf_header();
 if h==0u||lease==0u||lease!=${bufferName}[h+2u]||!(footprint>0.0&&footprint<=.5)||
    !all(abs(p)<vec3f(1.0e8))||dot(n,n)<.999||dot(wo,wo)<.999{return 0xffffffffu;}
 let pick=gi_clf_spatial_pick(p,n,wo,footprint,h,select(0u,1u,footprint>.125),0u);
 return pick.anchor;
}
// A primary winner carries exact instance/material/asset generation. Probe
// injection therefore selects same-source structural data without demanding
// an already completed outgoing estimate or an arbitrary propagation depth.
fn gi_clf_probe_source_slot(p:vec3f,n:vec3f,identity:vec4u,geometry:vec4u,lease:u32)->u32{
 let h=gi_clf_header();if h==0u||lease==0u||lease!=${bufferName}[h+2u]{return 0xffffffffu;}
 var best=0xffffffffu;var dist=3.402823466e38;
 for(var level=0u;level<2u;level++){
  let slot=gi_clf_known_oriented_slot(p,n,level,h,identity,geometry,0u);
  if slot>=GI_CLF_CAPACITY{continue;}
  let d=distance(gi_clf_rgb(slot*4u),p);if d<dist{best=slot;dist=d;}
 }
 return best;
}
fn gi_clf_spatial_row(slot:u32,p:vec3f,n:vec3f,footprint:f32,h:u32,level:u32)->GiSceneSurfaceLookup{
 var out:GiSceneSurfaceLookup;if slot>=GI_CLF_CAPACITY{return out;}
 let b=h-GI_CLF_MAP_WORDS-GI_CLF_CAPACITY*GI_CLF_WORDS+slot*GI_CLF_WORDS;
 let flags=${bufferName}[b+1u];let stamp=${bufferName}[b];let frame=${bufferName}[h+3u];
 let required=GI_CLF_VALID|GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT|GI_CLF_OUTGOING_VALID;
 let actualFlags=${bufferName}[b+10u];
 let src=GI_CLF_CAPACITY*9u+slot*7u;
 if (flags&required)!=required||gi_clf_attached(slot)||!gi_clf_solar_current(b,h,flags)||${bufferName}[src]!=${bufferName}[h+2u]||${bufferName}[b+25u]!=${bufferName}[h+14u]||
   stamp==0u||stamp>frame+1u||((flags&GI_CLF_BRICK_EDGE)==0u&&frame+1u-stamp>select(32u,16u,(${bufferName}[h+15u]&2u)!=0u))||
   (actualFlags&${GPU_INSTANCE_FLAGS.Active}u)==0u||
   (actualFlags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)!=0u{return out;}
 let pos=gi_clf_rgb(slot*4u);let normal=gi_clf_oct(${bufferName}[slot*4u+3u]);let delta=pos-p;
 if dot(delta,delta)>=footprint*footprint||dot(normal,n)<.965||abs(dot(delta,n))>min(.30*gi_clf_spatial_size(level),footprint){return out;}
 let L=gi_clf_outgoing_with_singular(slot,h,gi_clf_rgb(b+17u));if L.w!=1.0{return out;}let lo=L.xyz;
 out.position=pos;out.normal=normal;
 out.identity=vec4u(1u,${bufferName}[src+1u],${bufferName}[src+2u],actualFlags);
 out.geometry=vec4u(${bufferName}[src+3u],${bufferName}[src+4u],${bufferName}[src+5u],${bufferName}[src+6u]);
 out.Lo=lo;out.age=frame+1u-stamp;out.slot=slot;
 out.mediumQualified=(${bufferName}[h+15u]&1u)!=0u;
 // A source endpoint in participating media needs both actual incident-edge
 // and actual source-direct transport; an integrated camera fog is not either.
 out.indirectMediumQualified=out.mediumQualified||(flags&(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM))==(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM);
 out.valid=true;return out;
}
fn gi_clf_spatial_same_source(a:u32,b:u32)->bool{
 if a>=GI_CLF_CAPACITY||b>=GI_CLF_CAPACITY{return false;}
 let x=GI_CLF_CAPACITY*9u+a*7u;let y=GI_CLF_CAPACITY*9u+b*7u;
 return all(vec4u(${bufferName}[x+1u],${bufferName}[x+2u],${bufferName}[x+3u],${bufferName}[x+4u])==
 vec4u(${bufferName}[y+1u],${bufferName}[y+2u],${bufferName}[y+3u],${bufferName}[y+4u]));
}
// A single support walk handles ambiguity, nearest structural row, current
// outgoing and optional bootstrap. Each cell contributes at most one valid
// current donor, avoiding density-weighted interpolation and repeated
// risk/hash walks. Actual same-source support excludes all other surfaces;
// absent/colliding hash cells never turn a known light value into black.
struct GiClfSpatialPick{anchor:u32,current:u32,bootstrap:u32,Lo:vec3f,weight:f32,mediumQualified:bool,indirectMediumQualified:bool}
fn gi_clf_empty_pick()->GiClfSpatialPick{return GiClfSpatialPick(0xffffffffu,0xffffffffu,0xffffffffu,vec3f(0.0),0.0,false,false);}
fn gi_clf_spatial_pick(p:vec3f,n:vec3f,wo:vec3f,footprint:f32,h:u32,level:u32,mode:u32)->GiClfSpatialPick{
 var out=gi_clf_empty_pick();let size=gi_clf_spatial_size(level);
 let lo=vec3i(floor(p/size-vec3f(.5)));let radius2=footprint*footprint;
 let base=h-GI_CLF_MAP_WORDS;let links=base+GI_CLF_MAP_CAPACITY;
 let an=abs(n);let primary=gi_clf_axis(n)>>1u;let gap=2.0*sqrt(1.0-.965);
 var anchorD=3.402823466e38;var currentD=anchorD;var bootD=anchorD;var bootLevel=0u;
 var sum=vec3f(0.0);var weight=0.0;var allMedia=true;var allFullMedia=true;
 var planeLo=3.402823466e38;var planeHi=-3.402823466e38;let vacuum=(${bufferName}[h+15u]&1u)!=0u;
 for(var axis=0u;axis<3u;axis++){
  if axis!=primary&&an[primary]-an[axis]>gap{continue;}
  let side=axis*2u+select(1u,0u,n[axis]>=0.0);
  for(var k=0u;k<8u;k++){
   let cell=lo+vec3i(i32(k&1u),i32((k>>1u)&1u),i32(k>>2u));
   let cmin=vec3f(cell)*size;let dmin=max(max(cmin-p,p-cmin-vec3f(size)),vec3f(0.0));
   if dot(dmin,dmin)>=radius2{continue;}
   var entry=${bufferName}[base+gi_clf_spatial_key(cell,side,level)];var examined=0u;
   var cellSlot=0xffffffffu;var cellD=3.402823466e38;
   while entry!=0u{
    let node=entry-1u;if node>=2u*GI_CLF_CAPACITY||examined>=64u{return gi_clf_empty_pick();}
    entry=${bufferName}[links+node];examined++;
    if node/GI_CLF_CAPACITY!=level{continue;}
    let slot=node%GI_CLF_CAPACITY;let b=gi_clf_base(slot);let source=GI_CLF_CAPACITY*9u+slot*7u;
    let flags=${bufferName}[b+1u];if (flags&GI_CLF_SOURCE_SUPPORT)==0u||${bufferName}[source]!=${bufferName}[h+2u]||gi_clf_attached(slot){continue;}
    let pos=gi_clf_rgb(slot*4u);let dn=gi_clf_oct(${bufferName}[slot*4u+3u]);let delta=pos-p;let d2=dot(delta,delta);
    // A colliding actual cell or side says nothing about the hit geometry.
    if gi_clf_axis(dn)!=side||any(vec3i(floor(pos/size))!=cell)||d2>=radius2||dot(dn,n)<.965||dot(dn,wo)<=.15||abs(dot(delta,n))>min(.12*size,.035){continue;}
    if !gi_clf_structural_row(slot,p,n,wo,footprint,h,level)||(flags&GI_CLF_OUTGOING_SUPPORT)==0u{return gi_clf_empty_pick();}
    let plane=dot(delta,n);planeLo=min(planeLo,plane);planeHi=max(planeHi,plane);
    if planeHi-planeLo>min(.12*size,.035){return gi_clf_empty_pick();}
    if out.anchor<GI_CLF_CAPACITY{
      let q=gi_clf_rgb(out.anchor*4u);let m=gi_clf_oct(${bufferName}[out.anchor*4u+3u]);
      if !gi_clf_spatial_same_source(out.anchor,slot)||dot(m,dn)<.965||abs(dot(pos-q,n))>min(.12*size,.035){return gi_clf_empty_pick();}
    }
    if d2<anchorD||(d2==anchorD&&slot<out.anchor){out.anchor=slot;anchorD=d2;}
    if mode==1u&&gi_clf_source_rank(slot,h)==3u&&(flags&GI_CLF_OUTGOING_VALID)!=0u&&
       (vacuum||(flags&(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM))==(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM))&&gi_clf_outgoing_with_singular(slot,h,gi_clf_rgb(b+17u)).w==1.0{
      if d2<cellD||(d2==cellD&&slot<cellSlot){cellSlot=slot;cellD=d2;}
    }
    if mode==2u{
      let q=gi_clf_bootstrap_row(slot,p,n,wo,footprint,h,level);
      if q.valid&&(out.bootstrap>=GI_CLF_CAPACITY||q.level>bootLevel||(q.level==bootLevel&&(d2<bootD||(d2==bootD&&slot<out.bootstrap)))){
        out.bootstrap=slot;bootD=d2;bootLevel=q.level;
      }
    }
   }
   if mode==1u&&cellSlot<GI_CLF_CAPACITY{
    if cellD<currentD||(cellD==currentD&&cellSlot<out.current){out.current=cellSlot;currentD=cellD;}
    let b=gi_clf_base(cellSlot);let flags=${bufferName}[b+1u];
    // Radial positive support of the actual selected cell point. Missing
    // cells have no weight, constant radiance reproduces exactly. A query
    // never sums two independent duplicate estimates of the same cell.
    let w=max(0.0,1.0-cellD/radius2);sum+=gi_clf_outgoing_with_singular(cellSlot,h,gi_clf_rgb(b+17u)).xyz*w;weight+=w;
    allMedia=allMedia&&vacuum;
    allFullMedia=allFullMedia&&(vacuum||(flags&(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM))==(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM));
   }
  }
 }
 if weight>0.0{let L=sum/weight;if gi_clf_finite_rgb(L){out.Lo=L;out.weight=weight;out.mediumQualified=allMedia;out.indirectMediumQualified=allFullMedia;}}
 return out;
}
fn gi_scene_surface_lookup(p:vec3f,n:vec3f,footprint:f32,lease:u32)->GiSceneSurfaceLookup{
 var out:GiSceneSurfaceLookup;let h=gi_clf_header();
 if h==0u||lease==0u||lease!=${bufferName}[h+2u]||!(footprint>0.0&&footprint<=.5)||
    !all(abs(p)<vec3f(1.0e8))||!all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999{return out;}
 let level=select(0u,1u,footprint>.125);let pick=gi_clf_spatial_pick(p,n,n,footprint,h,level,1u);
 if pick.current>=GI_CLF_CAPACITY||pick.weight<=0.0{return out;}
 out=gi_clf_spatial_row(pick.current,p,n,footprint,h,level);
 if out.valid{out.Lo=pick.Lo;out.mediumQualified=pick.mediumQualified;out.indirectMediumQualified=pick.indirectMediumQualified;}
 return out;
}
// Internal iterative field producer only. Actual direct-only seed is never
// a complete outgoing field for a camera/secondary receiver. Propagation
// level denotes the actual completed indirect source depth, not elapsed
// frames or an assumed convergence count.
struct GiLightingBootstrap{
 rgb:vec3f,valid:bool,level:u32,position:vec3f,normal:vec3f,identity:vec4u,geometry:vec4u,
 mediumQualified:bool,indirectMediumQualified:bool,
}
fn gi_clf_bootstrap_row(slot:u32,p:vec3f,n:vec3f,wo:vec3f,footprint:f32,h:u32,level:u32)->GiLightingBootstrap{
 var out:GiLightingBootstrap;if slot>=GI_CLF_CAPACITY{return out;}
 let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];let frame=${bufferName}[h+3u];
 let directStamp=${bufferName}[b+28u];let src=GI_CLF_CAPACITY*9u+slot*7u;let actualFlags=${bufferName}[b+10u];
 if (flags&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT))!=(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT)||!gi_clf_solar_current(b,h,flags)||
    ${bufferName}[src]!=${bufferName}[h+2u]||${bufferName}[b+25u]!=${bufferName}[h+14u]||
    (actualFlags&${GPU_INSTANCE_FLAGS.Active}u)==0u||
    (actualFlags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)!=0u{return out;}
 let pos=gi_clf_rgb(slot*4u);let normal=gi_clf_oct(${bufferName}[slot*4u+3u]);let delta=pos-p;
 if dot(delta,delta)>=footprint*footprint||dot(normal,n)<.965||dot(normal,wo)<=.15||abs(dot(delta,n))>min(.30*gi_clf_spatial_size(level),footprint){return out;}
 let complete=gi_clf_spatial_row(slot,p,n,footprint,h,level);
 let propagation=(${bufferName}[b+27u]>>8u)&255u;
 let vacuum=(${bufferName}[h+15u]&1u)!=0u;
 let stamp=${bufferName}[b];
 let brick=(flags&GI_CLF_BRICK_EDGE)!=0u;
 let partial=(flags&GI_CLF_BOOTSTRAP_VALID)!=0u&&(propagation>0u||brick)&&stamp>0u&&stamp<=frame+1u&&
   (brick||frame+1u-stamp<=select(32u,16u,(${bufferName}[h+15u]&2u)!=0u))&&(vacuum||(flags&GI_CLF_INDIRECT_MEDIUM)!=0u);
 if complete.valid&&(propagation>0u||brick)&&complete.indirectMediumQualified{
    out.rgb=complete.Lo;out.level=propagation;out.mediumQualified=complete.mediumQualified;out.indirectMediumQualified=true;
 }else if partial{
    let L=gi_clf_outgoing_with_singular(slot,h,gi_clf_rgb(b+17u));if L.w!=1.0{return out;}out.rgb=L.xyz;
    out.level=propagation;out.mediumQualified=vacuum;out.indirectMediumQualified=true;
 }else{
    if (flags&GI_CLF_DIRECT_READY)==0u||directStamp==0u||directStamp>frame+1u||
       ((flags&GI_CLF_BRICK_DIRECT)==0u&&!brick&&frame+1u-directStamp>select(32u,16u,(${bufferName}[h+15u]&2u)!=0u))||
       (!vacuum&&(flags&GI_CLF_DIRECT_MEDIUM)==0u){return out;}
    let L=gi_clf_outgoing_with_singular(slot,h,gi_clf_rgb(b+29u));if L.w!=1.0{return out;}out.rgb=L.xyz;
    out.mediumQualified=vacuum||(flags&GI_CLF_DIRECT_MEDIUM)!=0u;out.indirectMediumQualified=out.mediumQualified;
 }
 out.position=pos;out.normal=normal;out.identity=vec4u(1u,${bufferName}[src+1u],${bufferName}[src+2u],actualFlags);
 out.geometry=vec4u(${bufferName}[src+3u],${bufferName}[src+4u],${bufferName}[src+5u],${bufferName}[src+6u]);
 out.valid=true;return out;
}
fn gi_current_lighting_field_spatial_bootstrap(p:vec3f,n:vec3f,wo:vec3f,footprint:f32,lease:u32)->GiLightingBootstrap{
 var out:GiLightingBootstrap;let h=gi_clf_header();
 if h==0u||lease==0u||lease!=${bufferName}[h+2u]||!(footprint>0.0&&footprint<=.5)||!all(abs(p)<vec3f(1e8))||
   !all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999||!all(abs(wo)<=vec3f(1.0001))||dot(wo,wo)<.999{return out;}
 let level=select(0u,1u,footprint>.125);let pick=gi_clf_spatial_pick(p,n,wo,footprint,h,level,2u);
 if pick.bootstrap<GI_CLF_CAPACITY{return gi_clf_bootstrap_row(pick.bootstrap,p,n,wo,footprint,h,level);}

 return out;
}
fn gi_current_lighting_field_spatial(p:vec3f,n:vec3f,footprint:f32,lease:u32)->GiCurrentLightingField{
 var invalid:GiCurrentLightingField;let s=gi_scene_surface_lookup(p,n,footprint,lease);if !s.valid{return invalid;}
 return gi_clf_read_field(s.slot,p,s.normal,s.geometry,gi_clf_header(),footprint);
}
struct GiSpatialLightingOutgoing{
 rgb:vec3f,valid:bool,position:vec3f,normal:vec3f,identity:vec4u,geometry:vec4u,
 mediumQualified:bool,indirectMediumQualified:bool,
}
fn gi_current_lighting_field_spatial_outgoing(p:vec3f,n:vec3f,wo:vec3f,footprint:f32,lease:u32)->GiSpatialLightingOutgoing{
 var out:GiSpatialLightingOutgoing;let s=gi_scene_surface_lookup(p,n,footprint,lease);
 if !s.valid||dot(wo,s.normal)<=0.15||dot(n,s.normal)<.965{return out;}
 out.rgb=s.Lo;out.valid=true;out.position=s.position;out.normal=s.normal;out.identity=s.identity;out.geometry=s.geometry;
 out.mediumQualified=s.mediumQualified;out.indirectMediumQualified=s.indirectMediumQualified;return out;
}
`;
}
/** Two read-side indices in the original fixed arena: anonymous spatial and source-keyed intrusive chains (real geometric
 * ambiguity fails closed). No
 * radiance/material copy. Only actual active source rows are visited. The
 * host clears the index and rebuilds after source mutation. */
export const GI_CLF_SPATIAL_INDEX_WGSL=/* wgsl */`
const CAP=${GI_CURRENT_LIGHTING_FIELD_CAPACITY}u;
const MAP=${GI_CLF_SPATIAL_MAP_CAPACITY}u;
const WORDS=${GI_CURRENT_LIGHTING_FIELD_WORDS}u;
@group(0) @binding(0) var<storage,read_write> geometry:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read> keys:array<u32>;
fn g(i:u32)->u32{return atomicLoad(&geometry[i]);}
fn rgb(i:u32)->vec3f{return bitcast<vec3f>(vec3u(g(i),g(i+1u),g(i+2u)));}
fn hash(v:u32)->u32{var x=v;x=(x^(x>>16u))*0x7feb352du;x=(x^(x>>15u))*0x846ca68bu;return x^(x>>16u);}
fn combine(a:u32,b:u32)->u32{return hash(a^hash(b));}
fn key(c:vec3i,axis:u32,level:u32)->u32{
 var x=hash(bitcast<u32>(c.x));x=combine(x,bitcast<u32>(c.y));x=combine(x,bitcast<u32>(c.z));
 x=combine(x,axis*2654435761u);return combine(x,level*2246822519u)%MAP;
}
fn normal(slot:u32)->vec3f{
 let e=unpack2x16snorm(g(slot*4u+3u));var n=vec3f(e,1.0-abs(e.x)-abs(e.y));let t=max(-n.z,0.0);
 n.x+=select(t,-t,n.x>=0.0);n.y+=select(t,-t,n.y>=0.0);return normalize(n);
}
fn axis(n:vec3f)->u32{let a=abs(n);if a.x>=a.y&&a.x>=a.z{return select(1u,0u,n.x>=0.0);}if a.y>=a.z{return select(3u,2u,n.y>=0.0);}return select(5u,4u,n.z>=0.0);}
fn src(slot:u32)->vec4u{let s=CAP*9u+slot*7u;return vec4u(g(s+1u),g(s+2u),g(s+3u),g(s+4u));}
fn slot_readable(slot:u32,h:u32)->bool{
 let fieldBase=h-4u*MAP-CAP*WORDS;
 let flags=g(fieldBase+slot*WORDS+1u);
 if (flags&(1u|16384u))!=0u{return true;}
 if (g(h+15u)&12u)==12u&&fieldBase>=CAP*12u{
  let c=fieldBase-CAP*12u+slot*12u;
  return g(c+4u)==g(h+3u)+1u&&(g(c+5u)&3u)!=0u;
 }
 return false;
}
fn insert_spatial(slot:u32,p:vec3f,side:u32,l:u32,size:f32,h:u32){
 let node=l*CAP+slot;let base=h-4u*MAP;let cell=vec3i(floor(p/size));
 let head=base+key(cell,side,l);let old=atomicExchange(&geometry[head],node+1u);
 atomicStore(&geometry[base+MAP+node],old);
}
// Source-keyed index uses the existing two former anonymous current maps.
fn source_key(c:vec3i,side:u32,l:u32,source:vec4u)->u32{
 var x=hash(bitcast<u32>(c.x));x=combine(x,bitcast<u32>(c.y));x=combine(x,bitcast<u32>(c.z));
 x=combine(x,side*2654435761u);x=combine(x,l*2246822519u);
 for(var k=0u;k<4u;k++){x=combine(x,source[k]);}
 return x%MAP;
}
fn insert_source(slot:u32,p:vec3f,side:u32,l:u32,size:f32,h:u32){
 let node=l*CAP+slot;let base=h-2u*MAP;let cell=vec3i(floor(p/size));
 let head=base+source_key(cell,side,l,src(slot));
 let tagged=(node+1u)|select(0u,0x40000000u,slot_readable(slot,h));
 let old=atomicExchange(&geometry[head],tagged);
 // Unique actual slot+level; no concurrent writer to this link. Readers
 // execute only in later ordered dispatches, never during construction.
 atomicStore(&geometry[base+MAP+node],old);
}
@compute @workgroup_size(64)
fn cs_gi_clf_spatial_index(@builtin(global_invocation_id) id:vec3u){
 let len=arrayLength(&geometry);if len<CAP*(23u+WORDS)+16u+4u*MAP||id.x>=CAP/32u||arrayLength(&keys)<CAP+CAP/32u{return;}
 let h=len-16u;if g(h)!=${GI_CURRENT_LIGHTING_FIELD_MAGIC}u||g(h+1u)!=CAP{return;}
 let fieldBase=h-4u*MAP-CAP*WORDS;
 var bits=keys[CAP+id.x];
 while bits!=0u{
  let bit=firstTrailingBit(bits);bits&=bits-1u;let slot=id.x*32u+bit;
  let b=fieldBase+slot*WORDS;let source=CAP*9u+slot*7u;
  let flags=g(b+1u);
  if (flags&8u)==0u||g(source)!=g(h+2u){continue;}
  let attachmentMeta=g((CAP+slot)*4u+3u);let actual=g(b+10u);
  let attached=(attachmentMeta&${GI_SURFACE_ATTACHMENT.attached}u)!=0u;
  if (actual&${GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u{continue;}
  if attached{
    if (attachmentMeta&${GI_SURFACE_ATTACHMENT.retained}u)==0u||((attachmentMeta>>${GI_SURFACE_ATTACHMENT.frameShift}u)&${GI_SURFACE_ATTACHMENT.frameMask}u)!=(g(h+3u)&${GI_SURFACE_ATTACHMENT.frameMask}u){continue;}
  }else if (actual&${GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)!=0u{continue;}
  let p=rgb(slot*4u);let n=normal(slot);if !all(abs(p)<vec3f(1.0e8))||!all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999{continue;}
  let side=axis(n);
  for(var l=0u;l<2u;l++){
   let size=select(.25,1.0,l==1u);
   if !attached{insert_spatial(slot,p,side,l,size,h);}
   insert_source(slot,p,side,l,size,h);
  }
 }
}
`;
