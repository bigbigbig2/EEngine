import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";
import {GI_SURFACE_ATTACHMENT,GI_SURFACE_CACHE_PRIVATE_LAYOUT,GI_COARSE_SURFACE_ATLAS,GI_COARSE_SURFACE_ATLAS_WGSL,GI_SOURCE_CARD_DESCRIPTOR_WORDS} from "./gi_surface_attachment.js";
/** Compact read-side projection of the existing Surface Cache, not a second
 * lighting solver. Rows share its actual geometry/source identity planes.
 * Appended after source state, located from the real arena footer. */
export const GI_CURRENT_LIGHTING_FIELD_WORDS=48;
export const GI_CURRENT_LIGHTING_FIELD_HEADER_WORDS=16;
/** Optional current scene caustics bank: E_RGB, world directional mean,
 * current frame stamp, actual support/ownership flags. Allocated only for
 * a real optical scene under its actual resource budget. */
export const GI_CLF_CAUSTIC_WORDS=12;
export const GI_CLF_CAUSTIC_BYTES=GI_CLF_CAUSTIC_WORDS*(1<<18)*4;
export const GI_CURRENT_LIGHTING_FIELD_MAGIC=0x47494632;
export const GI_CURRENT_LIGHTING_FIELD_CAPACITY=1<<18;
export const GI_CLF_PRECISE_CAPACITY=GI_CURRENT_LIGHTING_FIELD_CAPACITY-GI_COARSE_SURFACE_ATLAS.slots;
export const GI_CLF_SPATIAL_MAP_CAPACITY=2*GI_CLF_PRECISE_CAPACITY;
export const GI_CLF_SPATIAL_BYTES=GI_CLF_SPATIAL_MAP_CAPACITY*2*4;
export const GI_CURRENT_LIGHTING_FIELD_BYTES=(GI_CURRENT_LIGHTING_FIELD_CAPACITY*GI_CURRENT_LIGHTING_FIELD_WORDS+GI_CURRENT_LIGHTING_FIELD_HEADER_WORDS)*4+GI_CLF_SPATIAL_BYTES;

/** Transient input to the same retained source producer. No radiance, source
 * candidate cache or geometry owner is created here. Size matches the actual
 * maximum source birth quantum; overflow affects only future prefetch, never
 * the current physical continuation. Full source affine/lifetime validation
 * prevents an old ray from nominating moved/replaced source geometry. */
export const GI_SOURCE_RAY_DEMAND_CAPACITY=2048;
export const GI_SOURCE_RAY_DEMAND_MASK_WORDS=GI_COARSE_SURFACE_ATLAS.slots/32;
export const GI_SOURCE_RAY_DEMAND_BYTES=16+GI_SOURCE_RAY_DEMAND_MASK_WORDS*4+GI_SOURCE_RAY_DEMAND_CAPACITY*144;
export const GI_SOURCE_RAY_DEMAND_RECORD_WGSL=/*wgsl*/`
struct GiSourceRayDemandRecord{
 positionLease:vec4u,normalLifetime:vec4u,identity:vec4u,geometry:vec4u,
 barycentric:vec4f,address:vec4u,affine0:vec4u,affine1:vec4u,affine2:vec4u,
}
`;
// One source-addressed directory. Normals are a physical support test,
// not a hash dimension. Both writers and all consumers use these tagged links.
export const GI_CLF_SOURCE_INDEX_WGSL=/* wgsl */`
const GI_CLF_SOURCE_NODE_MASK:u32=0x3fffffffu;
fn gi_clf_index_mix(v:u32)->u32{var x=v;x=(x^(x>>16u))*0x7feb352du;x=(x^(x>>15u))*0x846ca68bu;return x^(x>>16u);}
fn gi_clf_index_combine(a:u32,b:u32)->u32{return gi_clf_index_mix(a^gi_clf_index_mix(b));}
fn gi_clf_source_key(cell:vec3i,level:u32,source:vec4u)->u32{
 var x=gi_clf_index_mix(bitcast<u32>(cell.x));x=gi_clf_index_combine(x,bitcast<u32>(cell.y));x=gi_clf_index_combine(x,bitcast<u32>(cell.z));
 x=gi_clf_index_combine(x,level*2246822519u);
 for(var i=0u;i<4u;i++){x=gi_clf_index_combine(x,source[i]);}
 return x%GI_CLF_MAP_CAPACITY;
}
fn gi_clf_source_link_index(entry:u32)->u32{return (entry&GI_CLF_SOURCE_NODE_MASK)-1u;}
`;
export function giCurrentLightingFieldWgsl(bufferName:string):string{
 if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(bufferName))throw new RangeError("Invalid current lighting field name");
 return /* wgsl */`
${GI_COARSE_SURFACE_ATLAS_WGSL}
const GI_CLF_CAPACITY=${GI_CURRENT_LIGHTING_FIELD_CAPACITY}u;
const GI_CLF_WORDS=${GI_CURRENT_LIGHTING_FIELD_WORDS}u;
const GI_CLF_CAUSTIC_WORDS=${GI_CLF_CAUSTIC_WORDS}u;
const GI_CLF_HEADER=${GI_CURRENT_LIGHTING_FIELD_HEADER_WORDS}u;
const GI_CLF_MAP_CAPACITY=${GI_CLF_SPATIAL_MAP_CAPACITY}u;
const GI_CLF_MAP_WORDS=GI_CLF_MAP_CAPACITY*2u;
const GI_CLF_PRECISE_CAPACITY=${GI_CLF_PRECISE_CAPACITY}u;
${GI_CLF_SOURCE_INDEX_WGSL}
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
// EON-only source owns these row words as sampled material, NEVER cached Lo.
const GI_CLF_SOURCE_EON=32768u;
// Retained historical I may seed a current world recurrence ONLY; never
// a screen/reference/secondary current radiance observation.
const GI_CLF_INDIRECT_DIRTY=65536u;
struct GiCurrentLightingField {
 valid:bool,
 visibleIncident:bool,
 atlasDirectValid:bool,
 propagation:u32,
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
 if n<GI_CLF_CAPACITY*(${GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords}u+GI_CLF_WORDS)+GI_CLF_HEADER+GI_CLF_MAP_WORDS{return 0u;}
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
 if !gi_clf_finite_rgb(L){return vec4f(0.0);}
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

fn gi_clf_axis(n:vec3f)->u32{let a=abs(n);if a.x>=a.y&&a.x>=a.z{return select(1u,0u,n.x>=0.0);}if a.y>=a.z{return select(3u,2u,n.y>=0.0);}return select(5u,4u,n.z>=0.0);}
fn gi_clf_oct(word:u32)->vec3f{
 let e=unpack2x16snorm(word);var n=vec3f(e,1.0-abs(e.x)-abs(e.y));let t=max(-n.z,0.0);
 n.x+=select(t,-t,n.x>=0.0);n.y+=select(t,-t,n.y>=0.0);return normalize(n);
}
fn gi_clf_solar_current(b:u32,h:u32,flags:u32)->bool{
 return (flags&(GI_CLF_RASTER_SOLAR|GI_CLF_PROJECTED_SOLAR))==0u||(${bufferName}[b+27u]>>16u)==(${bufferName}[h+13u]&65535u);
}
fn gi_clf_moment(b:u32,k:u32)->f32{let v=unpack2x16float(${bufferName}[b+12u+(k>>1u)]);return v[k&1u];}
fn gi_clf_indirect_predictor(slot:u32,h:u32)->bool{
 let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];let frame=${bufferName}[h+3u];let stamp=${bufferName}[b];
 return (flags&(GI_CLF_INDEPENDENT_INDIRECT|GI_CLF_SOURCE_SUPPORT|GI_CLF_INDIRECT_MEDIUM))==
        (GI_CLF_INDEPENDENT_INDIRECT|GI_CLF_SOURCE_SUPPORT|GI_CLF_INDIRECT_MEDIUM)&&
    ${bufferName}[b+25u]==${bufferName}[h+14u]&&stamp>0u&&stamp<=frame+1u&&
    ${bufferName}[b+11u]>0u&&gi_clf_row_geometry_current(slot,h,${bufferName}[b+10u])&&
    gi_clf_finite_rgb(gi_clf_rgb(b+5u));
}
fn gi_clf_indirect_current(slot:u32,h:u32)->bool{
 return (${bufferName}[gi_clf_base(slot)+1u]&GI_CLF_INDIRECT_DIRTY)==0u&&gi_clf_indirect_predictor(slot,h);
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
// The ordinary atlas supplies only current low-frequency incident light.
// Actual material, direct visibility and sharp source directions remain the
// consumer's physical products, never a copied donor BRDF or camera RGB.
fn gi_clf_coarse_atlas_enabled()->bool{let h=gi_clf_header();return h!=0u&&(${bufferName}[h+15u]&16u)!=0u;}
// Incident illumination is geometric. A black representative surface
// does not remove photons available to another actual material on this plane.
fn gi_clf_incident_receiver_active(slot:u32,materialActive:bool)->bool{
 return materialActive||(gi_clf_coarse_atlas_enabled()&&gi_atlas_is_static(gi_clf_attachment_meta(slot)));
}
fn gi_clf_coarse_surface_eligible(identity:vec4u)->bool{
 return identity.x==1u&&(identity.w&${GPU_INSTANCE_FLAGS.Active}u)!=0u&&
   (identity.w&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster|GPU_INSTANCE_FLAGS.AuthoredSourceHeight}u)==0u;
}
fn gi_clf_card_context(p:vec3f,n:vec3f,id:vec4u,geo:vec4u,h:u32)->GiSourceCardContext{
 var c:GiSourceCardContext;if h==0u||!gi_clf_coarse_surface_eligible(id){return c;}
 let begin=GI_CLF_CAPACITY*${GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords}u;
 let field=h-GI_CLF_MAP_WORDS-GI_CLF_CAPACITY*GI_CLF_WORDS;
 let cb=select(0u,GI_CLF_CAPACITY*GI_CLF_CAUSTIC_WORDS,(${bufferName}[h+15u]&4u)!=0u);if field<begin+cb{return c;}let end=field-cb;
 if id.y>=(end-begin)/${GI_SOURCE_CARD_DESCRIPTOR_WORDS}u{return c;}
 let at=begin+id.y*${GI_SOURCE_CARD_DESCRIPTOR_WORDS}u;let mask=${bufferName}[at+1u];let base=${bufferName}[at];
 if mask<31u||mask>=GI_ATLAS_SLOTS||base>=GI_ATLAS_SLOTS-mask||((mask+1u)&mask)!=0u||any(vec2u(${bufferName}[at+2u],${bufferName}[at+3u])!=geo.xy){return c;}
 let x=vec4f(gi_clf_rgb(at+4u),bitcast<f32>(${bufferName}[at+7u]));let y=vec4f(gi_clf_rgb(at+8u),bitcast<f32>(${bufferName}[at+11u]));let z=vec4f(gi_clf_rgb(at+12u),bitcast<f32>(${bufferName}[at+15u]));
 c.q=vec3f(dot(x,vec4f(p,1.0)),dot(y,vec4f(p,1.0)),dot(z,vec4f(p,1.0)));let cn=vec3f(dot(x.xyz,n),dot(y.xyz,n),dot(z.xyz,n));
 if !all(abs(c.q)<vec3f(1e7))||!all(abs(cn)<=vec3f(1.001))||dot(cn,cn)<.999{return c;}
 c.n=normalize(cn);c.base=base;c.mask=mask;c.valid=true;return c;
}
// Metadata in the true geometry arena is the exact key. Never consume a
// source-block occupant by a checksum alone. A zero metadata row has never
// been occupied since this block's ordered reset; tombstones retain metadata.
fn gi_clf_card_key_match(slot:u32,cell:vec3i,side:u32,lod:u32)->bool{
 let at=(GI_CLF_CAPACITY+slot)*4u;let keyMeta=${bufferName}[at+3u];
 return gi_atlas_is_static(keyMeta)&&(keyMeta&63u)==(side|(lod<<3u))&&all(bitcast<vec3i>(vec3u(${bufferName}[at],${bufferName}[at+1u],${bufferName}[at+2u]))==cell);
}
fn gi_clf_atlas_support(slot:u32,cell:vec3i,p:vec3f,n:vec3f,id:vec4u,geo:vec4u,h:u32,span:f32)->f32{
 let at=(GI_CLF_CAPACITY+slot)*4u;
 let keyMeta=${bufferName}[at+3u];if !gi_atlas_is_static(keyMeta)||any(bitcast<vec3i>(vec3u(${bufferName}[at],${bufferName}[at+1u],${bufferName}[at+2u]))!=cell){return 0.0;}
 let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];
 if (flags&GI_CLF_SOURCE_SUPPORT)==0u{return 0.0;}
 let src=GI_CLF_CAPACITY*9u+slot*7u;
 // Geometry compatibility, not donor material or hit primitive equality.
 // A thin wall, another object, or a stale generation cannot lend support.
 if ${bufferName}[src]!=${bufferName}[h+2u]||${bufferName}[src+1u]!=id.y||
    any(vec2u(${bufferName}[src+3u],${bufferName}[src+4u])!=geo.xy)||
    !gi_clf_row_geometry_current(slot,h,${bufferName}[b+10u]){return 0.0;}
 let dn=gi_clf_oct(${bufferName}[slot*4u+3u]);let delta=gi_clf_rgb(slot*4u)-p;
 let normalCos=dot(dn,n);let plane=abs(dot(delta,n));
 let radius=1.5*span;
 if normalCos<.965||plane>gi_card_plane_tolerance(p)||dot(delta,delta)>=radius*radius{return 0.0;}
 let tangent2=max(0.0,dot(delta,delta)-plane*plane);
 let w=max(0.0,1.0-tangent2/(radius*radius));
 return w*w*normalCos*normalCos;
}
struct GiCardPick{slot:u32,w:f32}
fn gi_clf_card_pick(card:GiSourceCardContext,cell:vec3i,side:u32,lod:u32,p:vec3f,n:vec3f,id:vec4u,geo:vec4u,h:u32,span:f32)->GiCardPick{
 var best=GiCardPick(0xffffffffu,0.0);
 // Same physical plane first. One neighbouring depth quantization on each
 // side is an address seam, never permission to transfer across a thin wall.
 for(var k=0u;k<3u;k++){
   var key=cell;key.z+=select(select(-1,1,k==2u),0,k==0u);
   let a=side>>1u;let depthFraction=fract(card.q[a]/span);
   if k>0u&&abs(card.n[a])>.999999&&select(depthFraction,1.0-depthFraction,k==2u)*span>gi_card_plane_tolerance(p){continue;}
   let home=gi_card_home(card,key,side,lod);
   for(var i=0u;i<8u;i++){
     let slot=gi_card_probe(card,home,i);let at=(GI_CLF_CAPACITY+slot)*4u;
     if ${bufferName}[at+3u]==0u{break;}
     if !gi_clf_card_key_match(slot,key,side,lod){continue;}
     let w=gi_clf_atlas_support(slot,key,p,n,id,geo,h,span);if w>best.w{best=GiCardPick(slot,w);}
   }
   if best.w>0.0{break;}
 }
 return best;
}
// Actual source-centred direct irradiance is a separate smooth field
// component. Raster-injected material micro-aperture cannot be lent to a
// different Native material. Nor can a stale/unknown shadow become black.
struct GiAtlasDirect{localE:vec3f,solarE:vec3f,localMean:vec3f,valid:bool}
fn gi_clf_atlas_direct(slot:u32,h:u32)->GiAtlasDirect{
 var out:GiAtlasDirect;let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];let stamp=${bufferName}[b+28u];let frame=${bufferName}[h+3u];
 if (flags&(GI_CLF_DIRECT_READY|GI_CLF_DIRECT_MEDIUM|GI_CLF_BRICK_DIRECT|GI_CLF_RASTER_SOLAR))!=(GI_CLF_DIRECT_READY|GI_CLF_DIRECT_MEDIUM|GI_CLF_BRICK_DIRECT)||
    ${bufferName}[b+25u]!=${bufferName}[h+14u]||stamp==0u||stamp>frame+1u||!gi_clf_solar_current(b,h,flags){return out;}
 // Actual dirty source/direct invalidation revokes these flags; a stable
 // source does not pay new visibility merely for unrelated scene motion.
 out.localE=gi_clf_rgb(b+2u);
 if (flags&GI_CLF_PROJECTED_SOLAR)!=0u{out.solarE=gi_clf_unpack_solar_rgb9e5(${bufferName}[b+8u]);}
 else{
   let vis=bitcast<f32>(${bufferName}[b+8u]);if !(vis>=0.0&&vis<=1.0){return out;}
   let sn=gi_clf_oct(${bufferName}[slot*4u+3u]);let t=${bufferName}[b+27u]>>16u;
   let T=vec3f(f32(t&31u)/31.0,f32((t>>5u)&63u)/63.0,f32((t>>11u)&31u)/31.0);
   out.solarE=gi_clf_rgb(h+10u)*T*vis*max(0.0,dot(sn,gi_clf_rgb(h+7u)));
 }
 out.localMean=gi_clf_oct(${bufferName}[b+24u])*(f32((${bufferName}[b+27u]>>3u)&31u)/31.0);
 out.valid=gi_clf_finite_rgb(out.localE)&&gi_clf_finite_rgb(out.solarE)&&all(abs(out.localMean)<=vec3f(1.001));
 return out;
}
fn gi_clf_card_material_support(slot:u32,p:vec3f,id:vec4u,geo:vec4u,footprint:f32)->bool{
 let b=gi_clf_base(slot);if b==0u||(${bufferName}[b+1u]&GI_CLF_SOURCE_EON)==0u||${bufferName}[b+47u]!=1u{return false;}
 let src=GI_CLF_CAPACITY*9u+slot*7u;if ${bufferName}[src+2u]!=id.z{return false;}
 if ${bufferName}[b+46u]==bitcast<u32>(1.0){return true;}
 let capture=bitcast<f32>(${bufferName}[b+45u]);
 return all(vec2u(${bufferName}[src+5u],${bufferName}[src+6u])==geo.zw)&&capture>0.0&&capture<=4.0&&distance(p,gi_clf_rgb(slot*4u))+capture<=footprint;
}
// The coarse geometry producer supplies an actual addressed source row and
// its bounded material/geometry support. This reads the row once; no source
// directory, neighbor hash, closest-hit material or path solver is involved.
// A cold historical I can seed only the internal world recurrence. External
// receivers still require paid current indirect and real direct support.
fn gi_current_addressed_card(slot:u32,lease:u32,internalWorld:bool)->GiCurrentLightingField{
 var out:GiCurrentLightingField; let h=gi_clf_header();
 if h==0u||lease==0u||${bufferName}[h+2u]!=lease||slot>=GI_ATLAS_SLOTS{return out;}
 let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];let src=GI_CLF_CAPACITY*9u+slot*7u;
 let identity=vec4u(1u,${bufferName}[src+1u],${bufferName}[src+2u],${bufferName}[b+10u]);
 if !gi_atlas_is_static(gi_clf_attachment_meta(slot))||!gi_clf_coarse_surface_eligible(identity)||
    (${bufferName}[src]!=lease)||(flags&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_EON))!=(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_EON)||
    ${bufferName}[b+47u]!=1u{return out;}
 let D=gi_clf_atlas_direct(slot,h);if !D.valid{return out;}
 let n=gi_clf_oct(${bufferName}[slot*4u+3u]);
 let validI=select(gi_clf_indirect_current(slot,h),gi_clf_indirect_predictor(slot,h),internalWorld);
 let depth=(${bufferName}[b+27u]>>8u)&255u;
 if !internalWorld&&(!validI||depth<2u){return out;}
 out.irradianceNormal=n;out.slot=slot;out.atlasDirectValid=true;
 out.localIrradiance=D.localE;out.localDirectionMean=D.localMean;
 out.sunDirection=gi_clf_rgb(h+7u);out.sunIrradiance=D.solarE;
 out.sunTanRadius=unpack2x16float(${bufferName}[h+15u]).y;
 out.sunSourceActive=any(gi_clf_rgb(h+10u)>vec3f(0));out.sunProjected=true;out.sunVisibility=1.0;
 out.indirectMediumQualified=true;out.mediumQualified=true;out.momentCount=1u;
 if validI{
   let e=gi_clf_rgb(b+5u);
   let mx=vec3f(gi_clf_moment(b,0u),gi_clf_moment(b,1u),gi_clf_moment(b,2u));
   let my=vec3f(gi_clf_moment(b,3u),gi_clf_moment(b,4u),gi_clf_moment(b,5u));
   let mz=vec3f(gi_clf_moment(b,6u),gi_clf_moment(b,7u),gi_clf_moment(b,8u));
   let variance=bitcast<f32>(${bufferName}[b+9u]);
   if !gi_clf_finite_rgb(e)||!all(abs(mx)<=vec3f(1.001))||!all(abs(my)<=vec3f(1.001))||!all(abs(mz)<=vec3f(1.001))||!(variance>=0.0&&variance<3.402823466e38){return GiCurrentLightingField();}
   out.indirectIrradiance=e;out.indirectMomentX=mx;out.indirectMomentY=my;out.indirectMomentZ=mz;
   out.indirectValid=true;out.indirectMomentsQualified=true;out.propagation=depth;
   out.momentCount=max(1u,${bufferName}[b+11u]);out.varianceRatio=variance;
   out.age=${bufferName}[h+3u]+1u-${bufferName}[b];
 }
 out.nonSolarIrradiance=out.localIrradiance+out.indirectIrradiance;
 let inv=vec3f(1)/max(out.nonSolarIrradiance,vec3f(1e-20));
 out.directionMomentX=(out.indirectIrradiance*out.indirectMomentX+out.localIrradiance*out.localDirectionMean.x)*inv;
 out.directionMomentY=(out.indirectIrradiance*out.indirectMomentY+out.localIrradiance*out.localDirectionMean.y)*inv;
 out.directionMomentZ=(out.indirectIrradiance*out.indirectMomentZ+out.localIrradiance*out.localDirectionMean.z)*inv;
 // The grid's actual singular support marker routes that footprint to the
 // existing exact source owner. Also check the selected live row itself.
 let C=gi_clf_singular(slot,h);if C.ready||C.pending{return GiCurrentLightingField();}
 out.valid=true;return out;
}
fn gi_current_coarse_field_mode(p:vec3f,n:vec3f,id:vec4u,geo:vec4u,lease:u32,internalWorld:bool,captureProduct:bool,footprint:f32)->GiCurrentLightingField{
 var out:GiCurrentLightingField;let h=gi_clf_header();
 if h==0u||lease==0u||lease!=${bufferName}[h+2u]||(${bufferName}[h+15u]&16u)==0u||!gi_clf_coarse_surface_eligible(id)||
    !all(abs(p)<vec3f(1.0e8))||!all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999{return out;}
 let card=gi_clf_card_context(p,n,id,geo,h);if !card.valid{return out;}
 let camera=gi_clf_rgb(h+4u);let base=gi_atlas_lod(p,camera);let side=gi_clf_axis(card.n);let axis=side>>1u;
 let u=(axis+1u)%3u;let v=(axis+2u)%3u;
 // Four source-local tangent neighbours with actual plane/depth support.
 // No world-ring competition or per-exact-hit allocation.
 for(var tierIter=0u;tierIter<2u;tierIter++){
   let lod=min(base+tierIter,GI_ATLAS_LEVELS-1u);if tierIter>0u&&lod==base{break;}
   let span=gi_atlas_size(lod);
   let lo=vec2i(floor(vec2f(card.q[u],card.q[v])/span-vec2f(.5)));
   var E=vec3f(0);var mx=vec3f(0);var my=vec3f(0);var mz=vec3f(0);var normal=vec3f(0);
   var weight=0.0;var variance=0.0;var ownCount=0.0;var oldest=0u;var minDepth=255u;var anchor=0xffffffffu;var anchorWeight=0.0;
   var structuralWeight=0.0;var directWeight=0.0;var directCount=0u;var directLocal=vec3f(0);var directSolar=vec3f(0);var directDir=vec3f(0);
   var localLow=vec3f(3.402823466e38);var localHigh=vec3f(0);var solarLow=localLow;var solarHigh=localHigh;
   var directionLow=vec3f(1);var directionHigh=vec3f(-1);
   var nearDirect=false;
   // Choose the physical material donor while walking the same four geometry
   // neighbours, BEFORE loading expensive lighting/moments. Unsupported
   // sources do not pay both a field solve and the real exact remainder.
   var picks:array<GiCardPick,4>;
   for(var corner=0u;corner<4u;corner++){
     let cell=gi_card_project(card,lo+vec2i(i32(corner&1u),i32(corner>>1u)),side,lod);
     let pick=gi_clf_card_pick(card,cell,side,lod,p,n,id,geo,h,span);picks[corner]=pick;
     if pick.w>anchorWeight&&(!captureProduct||gi_clf_card_material_support(pick.slot,p,id,geo,footprint)){anchorWeight=pick.w;anchor=pick.slot;}
   }
   if anchor>=GI_ATLAS_SLOTS{continue;}
   for(var corner=0u;corner<4u;corner++){
     let pick=picks[corner];let slot=pick.slot;let w=pick.w;if !(w>0.0){continue;}
     structuralWeight+=w;
     let b=gi_clf_base(slot);
     if select(gi_clf_indirect_current(slot,h),gi_clf_indirect_predictor(slot,h),internalWorld){
       let q=gi_clf_rgb(b+5u);
       let x=vec3f(gi_clf_moment(b,0u),gi_clf_moment(b,1u),gi_clf_moment(b,2u));
       let y=vec3f(gi_clf_moment(b,3u),gi_clf_moment(b,4u),gi_clf_moment(b,5u));
       let z=vec3f(gi_clf_moment(b,6u),gi_clf_moment(b,7u),gi_clf_moment(b,8u));
       let varRatio=bitcast<f32>(${bufferName}[b+9u]);
       if gi_clf_finite_rgb(q)&&all(abs(x)<=vec3f(1.001))&&all(abs(y)<=vec3f(1.001))&&all(abs(z)<=vec3f(1.001))&&varRatio>=0.0&&varRatio<3.402823466e38{
         E+=w*q;mx+=w*q*x;my+=w*q*y;mz+=w*q*z;
         weight+=w;variance+=w*varRatio;
         minDepth=min(minDepth,(${bufferName}[b+27u]>>8u)&255u);ownCount+=w*f32(${bufferName}[b+11u]);oldest=max(oldest,${bufferName}[h+3u]+1u-${bufferName}[b]);
       }
     }
     normal+=w*gi_clf_oct(${bufferName}[slot*4u+3u]);
     let D=gi_clf_atlas_direct(slot,h);
     if D.valid{
       directWeight+=w;directCount++;directLocal+=w*D.localE;directSolar+=w*D.solarE;
       directDir+=w*D.localMean*dot(D.localE,vec3f(.2126,.7152,.0722));
       localLow=min(localLow,D.localE);localHigh=max(localHigh,D.localE);solarLow=min(solarLow,D.solarE);solarHigh=max(solarHigh,D.solarE);
       if any(D.localE>vec3f(0)){directionLow=min(directionLow,D.localMean);directionHigh=max(directionHigh,D.localMean);}
       // An actual identical primitive at the solved point needs no
       // neighbourhood estimate. Other points require coherent neighbours.
       let src=GI_CLF_CAPACITY*9u+slot*7u;
       nearDirect=nearDirect||(all(geo.zw!=vec2u(0xffffffffu))&&all(vec2u(${bufferName}[src+5u],${bufferName}[src+6u])==geo.zw)&&distance(gi_clf_rgb(slot*4u),p)<=.015);
     }
   }
   if structuralWeight>0.0&&anchor<GI_ATLAS_SLOTS&&dot(normal,normal)>0.0{
     out.irradianceNormal=normalize(normal);out.slot=anchor;out.momentCount=1u;
     if weight>0.0{
     let rgb=E/weight;let inv=vec3f(1.0)/max(E,vec3f(1.0e-20));
     out.irradianceNormal=normalize(normal);
     out.indirectIrradiance=rgb;out.nonSolarIrradiance=rgb;
     out.indirectMomentX=clamp(mx*inv,vec3f(-1),vec3f(1));out.indirectMomentY=clamp(my*inv,vec3f(-1),vec3f(1));out.indirectMomentZ=clamp(mz*inv,vec3f(-1),vec3f(1));
     out.directionMomentX=out.indirectMomentX;out.directionMomentY=out.indirectMomentY;out.directionMomentZ=out.indirectMomentZ;
     out.indirectValid=true;out.indirectMomentsQualified=true;out.indirectMediumQualified=true;out.mediumQualified=true;
     out.momentCount=max(1u,u32(round(ownCount/weight)));out.varianceRatio=variance/weight;out.age=oldest;out.slot=anchor;out.propagation=minDepth;
     // This valid estimate owns INDIRECT ONLY. Direct lighting must still
     // be paid at the current physical material/receiver by its actual NEE.
     out.valid=true;out.visibleIncident=false;
     }
     // A coherent broad direct field is paid once by the actual world
     // visibility owner. Never infer visibility across an unsampled sharp
     // border: incomplete or disagreeing neighbours retain actual NEE.
     // This is a spatial reconstruction candidate, not an exact point proof.
     let smoothDirect=all(localHigh-localLow<=.10*max(localHigh,vec3f(.01)))&&
       all(solarHigh-solarLow<=.10*max(solarHigh,vec3f(.01)))&&all(directionHigh-directionLow<=vec3f(.15));
     if directWeight>0.0&&directWeight>=.999*structuralWeight&&((directCount>=2u&&smoothDirect)||(directCount==1u&&nearDirect)){
       out.localIrradiance=directLocal/directWeight;out.sunIrradiance=directSolar/directWeight;
       out.localDirectionMean=directDir/max(dot(directLocal,vec3f(.2126,.7152,.0722)),1.0e-20);
       out.sunDirection=gi_clf_rgb(h+7u);out.sunTanRadius=unpack2x16float(${bufferName}[h+15u]).y;
       out.sunSourceActive=any(gi_clf_rgb(h+10u)>vec3f(0));out.sunProjected=true;out.sunVisibility=1.0;
       out.nonSolarIrradiance=out.indirectIrradiance+out.localIrradiance;
       let invTotal=vec3f(1)/max(out.nonSolarIrradiance,vec3f(1.0e-20));
       out.directionMomentX=(out.indirectIrradiance*out.indirectMomentX+out.localIrradiance*out.localDirectionMean.x)*invTotal;
       out.directionMomentY=(out.indirectIrradiance*out.indirectMomentY+out.localIrradiance*out.localDirectionMean.y)*invTotal;
       out.directionMomentZ=(out.indirectIrradiance*out.indirectMomentZ+out.localIrradiance*out.localDirectionMean.z)*invTotal;
       out.atlasDirectValid=true;
     }
     if out.indirectValid||out.atlasDirectValid{return gi_clf_complete_incident_singular(out,p,n,id,geo,h);}
   }
 }
 // A cold ordinary field cannot suppress an independently represented
 // forward-only photon source at this actual physical receiver.
 if captureProduct{return out;}
 return gi_clf_complete_incident_singular(out,p,n,id,geo,h);
}
fn gi_current_coarse_field(p:vec3f,n:vec3f,id:vec4u,geo:vec4u,lease:u32,internalWorld:bool)->GiCurrentLightingField{
 return gi_current_coarse_field_mode(p,n,id,geo,lease,internalWorld,false,0.0);
}
fn gi_current_coarse_indirect_field(p:vec3f,n:vec3f,id:vec4u,geo:vec4u,lease:u32)->GiCurrentLightingField{
 return gi_current_coarse_field(p,n,id,geo,lease,false);
}
fn gi_clf_atlas_indirect_only(value:GiCurrentLightingField)->GiCurrentLightingField{
 var out=value;out.localIrradiance=vec3f(0);out.sunIrradiance=vec3f(0);out.sunSourceActive=false;out.sunProjected=false;out.atlasDirectValid=false;
 out.nonSolarIrradiance=out.indirectIrradiance;out.directionMomentX=out.indirectMomentX;out.directionMomentY=out.indirectMomentY;out.directionMomentZ=out.indirectMomentZ;
 return out;
}
fn gi_current_lighting_field(p:vec3f,n:vec3f,identity:vec4u,geometry:vec4u,lease:u32)->GiCurrentLightingField{
 return gi_current_lighting_field_impl(p,n,n,identity,geometry,lease,false,0.0,false);
}
fn gi_current_lighting_field_impl(p:vec3f,n:vec3f,wo:vec3f,identity:vec4u,geometry:vec4u,lease:u32,preferOutgoing:bool,footprint:f32,onlyOutgoing:bool)->GiCurrentLightingField{
 var out:GiCurrentLightingField;let h=gi_clf_header();
 if h==0u||lease==0u||lease!=${bufferName}[h+2u]||identity.x!=1u||
    (identity.w&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u||
    !all(abs(p)<vec3f(1.0e8))||!all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999{return out;}
 if (${bufferName}[h+15u]&16u)!=0u&&gi_clf_coarse_surface_eligible(identity)&&!onlyOutgoing{
   out=gi_current_coarse_indirect_field(p,n,identity,geometry,lease);
   // Consumers expecting full source Lo must have both actual products.
   out.valid=out.valid&&out.atlasDirectValid&&out.propagation>=2u;
   if out.propagation<2u{out.indirectValid=false;}
   return out;
 }
 out=gi_clf_known_source_spatial(p,n,wo,identity,geometry,h,preferOutgoing,footprint,onlyOutgoing);
 return gi_clf_complete_incident_singular(out,p,n,identity,geometry,h);
}
fn gi_clf_complete_incident_singular(value:GiCurrentLightingField,p:vec3f,n:vec3f,identity:vec4u,geometry:vec4u,h:u32)->GiCurrentLightingField{
 var out=value;
 // Cheap ready Lo consumed its singular ownership already; no second field
 // or Native response. A full incident row still performs that check below.
 if !out.valid&&out.outgoingValid{return out;}
 // The independent singular source cannot be hidden by a fully ready
 // regular row. Only scenes with actual possible singular source jobs
 // pay a second same-source oriented lookup, and only when a regular row
 // won (since mode 4 already ranks singular-only donors on misses).
 if (${bufferName}[h+15u]&8u)!=0u&&!out.singularValid&&!out.singularPending{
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
fn gi_clf_known_source_spatial(p:vec3f,n:vec3f,wo:vec3f,identity:vec4u,geometry:vec4u,h:u32,preferOutgoing:bool,footprint:f32,onlyOutgoing:bool)->GiCurrentLightingField{
 var out:GiCurrentLightingField;var partial:GiCurrentLightingField;
 for(var level=0u;level<2u;level++){
  let slot=gi_clf_known_oriented_slot(p,n,level,h,identity,geometry,select(4u,3u,onlyOutgoing));
  if slot>=GI_CLF_CAPACITY{continue;}
  let b=gi_clf_base(slot);
  // For a current raster endpoint choose the Lo/incident product at the
  // source row which we just found. No second spatial lookup or camera RGB.
  if preferOutgoing{
    let Lo=gi_clf_known_outgoing_at(slot,p,n,wo,identity,geometry,h,footprint);
    if Lo.w==1.0{out.outgoingRadiance=Lo.xyz;out.outgoingValid=true;out.slot=slot;return out;}
  }
  if onlyOutgoing{continue;}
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
 let singularLo=gi_clf_outgoing_with_singular(slot,h,gi_clf_rgb(b+17u));out.outgoingRadiance=select(singularLo.xyz,vec3f(0),(flags&GI_CLF_SOURCE_EON)!=0u);
 let src=GI_CLF_CAPACITY*9u+slot*7u;let donorPos=gi_clf_rgb(slot*4u);
 out.outgoingValid=(flags&(GI_CLF_OUTGOING_VALID|GI_CLF_OUTGOING_SUPPORT))==(GI_CLF_OUTGOING_VALID|GI_CLF_OUTGOING_SUPPORT)&&(spatialFootprint>0.0||(${bufferName}[src+5u]==geometry.z&&${bufferName}[src+6u]==geometry.w&&length(donorPos-p)<=.035))&&singularLo.w==1.0&&gi_clf_finite_rgb(out.outgoingRadiance);
 out.valid=gi_clf_finite_rgb(out.nonSolarIrradiance)&&gi_clf_finite_rgb(out.sunIrradiance)&&out.sunVisibility>=0.0&&out.sunVisibility<=1.0&&out.momentCount>=select(2u,1u,(flags&GI_CLF_BRICK_EDGE)!=0u)&&out.varianceRatio>=0.0&&out.varianceRatio<3.402823466e38;
 return out;
}
fn gi_clf_outgoing_ready(slot:u32,h:u32)->bool{
 let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];
 let required=GI_CLF_VALID|GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT|GI_CLF_OUTGOING_VALID;
 if (flags&required)!=required||gi_clf_source_rank(slot,h)!=3u{return false;}
 let vacuum=(${bufferName}[h+15u]&1u)!=0u;
 if !vacuum&&(flags&(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM))!=(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM){return false;}
 let projected=(flags&(GI_CLF_RASTER_SOLAR|GI_CLF_PROJECTED_SOLAR))!=0u;
 let sunVisibility=select(bitcast<f32>(${bufferName}[b+8u]),1.0,projected);
 let solar=select(gi_clf_rgb(h+10u),gi_clf_unpack_solar_rgb9e5(${bufferName}[b+8u]),projected);
 let variance=bitcast<f32>(${bufferName}[b+9u]);
 if !gi_clf_finite_rgb(gi_clf_rgb(b+2u)+gi_clf_rgb(b+5u))||!gi_clf_finite_rgb(solar)||!(sunVisibility>=0.0&&sunVisibility<=1.0)||
    ${bufferName}[b+11u]<select(2u,1u,(flags&GI_CLF_BRICK_EDGE)!=0u)||!(variance>=0.0&&variance<3.402823466e38)||
    gi_clf_outgoing_with_singular(slot,h,gi_clf_rgb(b+17u)).w!=1.0{return false;}
 return true;
}
fn gi_clf_finish_outgoing(best:u32,p:vec3f,identity:vec4u,geometry:vec4u,h:u32)->vec4f{
 let b=gi_clf_base(best);let C=gi_clf_singular(best,h);
 if (${bufferName}[h+15u]&8u)!=0u&&!C.ready&&!C.pending{
   let n=gi_clf_oct(${bufferName}[best*4u+3u]);
   for(var l=0u;l<2u;l++){let other=gi_clf_known_oriented_slot(p,n,l,h,identity,geometry,5u);if other>=GI_CLF_CAPACITY{continue;}let separate=gi_clf_singular(other,h);if separate.pending||(separate.ready&&any(separate.irradiance>vec3f(0.0))){return vec4f(0.0);}}
 }
 return gi_clf_outgoing_with_singular(best,h,gi_clf_rgb(b+17u));
}
// Same single-source completion predicate for the known receiver path.
// Exact first-hit identity may use its own local texel; only a supported
// continuous brick may serve a broad integration footprint. Zero footprint
// is the established diffuse world-probe integration, never a sharp lobe.
fn gi_clf_known_outgoing_at(slot:u32,p:vec3f,n:vec3f,wo:vec3f,identity:vec4u,geometry:vec4u,h:u32,footprint:f32)->vec4f{
 let b=gi_clf_base(slot);let src=GI_CLF_CAPACITY*9u+slot*7u;
 let lod=(${bufferName}[(GI_CLF_CAPACITY+slot)*4u+3u]>>3u)&7u;let support=.125*exp2(f32(min(lod,4u)));
 let donorN=gi_clf_oct(${bufferName}[slot*4u+3u]);
 let broad=!gi_atlas_is_static(gi_clf_attachment_meta(slot))&&(${bufferName}[b+1u]&GI_CLF_BRICK_EDGE)!=0u&&(footprint==0.0||footprint>=support);
 let exact=all(geometry.zw!=vec2u(0xffffffffu))&&all(vec2u(${bufferName}[src+5u],${bufferName}[src+6u])==geometry.zw)&&distance(gi_clf_rgb(slot*4u),p)<=.035;
 if !(broad||exact)||dot(n,wo)<=.15||dot(donorN,wo)<=.15||!gi_clf_outgoing_ready(slot,h){return vec4f(0.0);}
 return gi_clf_finish_outgoing(slot,p,identity,geometry,h);
}
// Actual source-aware diffuse screen probe after canonical visibility. No
// full incident struct, hidden local/material resolve or second source map.
fn gi_current_source_known_outgoing(p:vec3f,n:vec3f,wo:vec3f,identity:vec4u,geometry:vec4u,lease:u32,footprint:f32,requireVacuum:bool)->vec4f{
 let h=gi_clf_header();if h==0u||lease==0u||lease!=${bufferName}[h+2u]||identity.x!=1u||
   (requireVacuum&&(${bufferName}[h+15u]&1u)==0u)||(identity.w&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u||
   !all(abs(p)<vec3f(1.0e8))||!all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999||!all(abs(wo)<=vec3f(1.0001))||dot(wo,wo)<.999||!(footprint>=0.0&&footprint<1.0e8){return vec4f(0.0);}
 var incompatible=false;
 for(var l=0u;l<2u;l++){
   // Include material-qualified but not yet published rows in this same
   // source traversal; an incompatible known row is not another birth debt.
   let slot=gi_clf_known_oriented_slot(p,n,l,h,identity,geometry,7u);if slot>=GI_CLF_CAPACITY{continue;}
   let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];
   if (flags&(GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT))!=(GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT){incompatible=true;continue;}
   let q=gi_clf_known_outgoing_at(slot,p,n,wo,identity,geometry,h,footprint);if q.w==1.0{return q;}
 }
 return vec4f(0.0,0.0,0.0,select(0.0,-1.0,incompatible));
}
// A visible raster source has its actual material, world generation and normal,
// but NOT necessarily the exact world primitive address. Only the published
// continuous broad brick product may answer that query. Never pass placeholder
// triangle zero as a physical hit. Same source support and singular ownership
// are the same as canonical exact-source endpoints.
fn gi_current_source_plane_field(p:vec3f,n:vec3f,wo:vec3f,identity:vec4u,geometry:vec4u,lease:u32,footprint:f32,preferOutgoing:bool,onlyOutgoing:bool)->GiCurrentLightingField{
 var out:GiCurrentLightingField;
 if any(geometry.zw!=vec2u(0xffffffffu))||!all(abs(wo)<=vec3f(1.0001))||dot(wo,wo)<.999||dot(n,wo)<=0.0||!(footprint>=0.0&&footprint<1.0e8){return out;}
 return gi_current_lighting_field_impl(p,n,wo,identity,geometry,lease,preferOutgoing,footprint,onlyOutgoing);
}
fn gi_current_source_plane_endpoint(p:vec3f,n:vec3f,wo:vec3f,identity:vec4u,geometry:vec4u,lease:u32,footprint:f32)->vec4f{
 let f=gi_current_source_plane_field(p,n,wo,identity,geometry,lease,footprint,true,true);
 return vec4f(f.outgoingRadiance,select(0.0,1.0,f.outgoingValid));
}
// Direct canonical source endpoint: use the existing source directory and

/** One shared actual surface-field lookup for broad SDF endpoints.
 * This is bounded ordinary radiance support, NOT an exact closest-hit fact.
 * All compatible current retained donors in the queried spatial footprint
 * must belong to one physical source; unresolved/complex/competing rows
 * cannot be promoted into a precise field hit. Caller separately qualifies
 * the traversed geometry and the actual finite medium segment. */
fn gi_clf_spatial_size(level:u32)->f32{return select(.25,1.0,level==1u);}
// One node per actual row and level, not eight expanded single-slot
// writes. Hash collisions are a directory fact, never a geometry ambiguity.
// Both indices occupy the same original two-map arena each.
// Source-keyed chains retain each row once per level. Exact source tuple
// and cell disambiguate hash collisions. No extra index plane or replicated
// normal-axis search.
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
// Source-specific outgoing, raster injection and singular light require a
// much tighter support than the material-independent irradiance atlas.
// Both use the same physical direct address, not another source hash.
// A directional singular product has the original finite physical photon
// support, not the ordinary cell's coarse interpolation radius.
fn gi_clf_atlas_singular_slot(p:vec3f,n:vec3f,level:u32,h:u32,id:vec4u,geo:vec4u)->u32{
 let card=gi_clf_card_context(p,n,id,geo,h);if !card.valid{return 0xffffffffu;}
 let camera=gi_clf_rgb(h+4u);let lod=min(gi_atlas_lod(p,camera)+level,GI_ATLAS_LEVELS-1u);
 let radius=min(.5,.5*.125*exp2(f32(lod)));let span=gi_atlas_size(lod);
 let a=abs(card.n);let major=max(a.x,max(a.y,a.z));var best=0xffffffffu;var bestD=radius*radius;
 for(var axis=0u;axis<3u;axis++){
   if major-a[axis]>2.0*sqrt(1.0-.999){continue;}
   let side=axis*2u+select(1u,0u,card.n[axis]>=0.0);let u=(axis+1u)%3u;let v=(axis+2u)%3u;
   let low=gi_card_cell(card.q-vec3f(radius),side,lod);let high=gi_card_cell(card.q+vec3f(radius),side,lod);
   for(var y=low.y;y<=high.y;y++){for(var x=low.x;x<=high.x;x++){for(var z=low.z;z<=high.z;z++){
     let cell=vec3i(x,y,z);let home=gi_card_home(card,cell,side,lod);
     for(var j=0u;j<8u;j++){
       let slot=gi_card_probe(card,home,j);let at=(GI_CLF_CAPACITY+slot)*4u;if ${bufferName}[at+3u]==0u{break;}
       if !gi_clf_card_key_match(slot,cell,side,lod){continue;}
       let b=gi_clf_base(slot);let src=GI_CLF_CAPACITY*9u+slot*7u;
       if (${bufferName}[b+1u]&GI_CLF_SOURCE_SUPPORT)==0u||${bufferName}[src]!=${bufferName}[h+2u]||
         any(vec4u(${bufferName}[src+1u],${bufferName}[src+2u],${bufferName}[src+3u],${bufferName}[src+4u])!=vec4u(id.yz,geo.xy))||!gi_clf_row_geometry_current(slot,h,id.w){continue;}
       let dn=gi_clf_oct(${bufferName}[slot*4u+3u]);let d=gi_clf_rgb(slot*4u)-p;let d2=dot(d,d);
       if dot(dn,n)<.999||abs(dot(d,dn))>min(.035,.12*radius)||d2>=bestD{continue;}
       let C=gi_clf_singular(slot,h);if !C.ready&&!C.pending{continue;}best=slot;bestD=d2;
     }
   }}}
 }
 return best;
}
fn gi_clf_atlas_known_slot(p:vec3f,n:vec3f,level:u32,h:u32,id:vec4u,geo:vec4u,mode:u32)->u32{
 let card=gi_clf_card_context(p,n,id,geo,h);if !card.valid{return 0xffffffffu;}
 let camera=gi_clf_rgb(h+4u);let lod=min(gi_atlas_lod(p,camera)+level,GI_ATLAS_LEVELS-1u);
 let side=gi_clf_axis(card.n);let axis=side>>1u;let u=(axis+1u)%3u;let v=(axis+2u)%3u;
 let span=gi_atlas_size(lod);let lo=vec2i(floor(vec2f(card.q[u],card.q[v])/span-vec2f(.5)));
 var best=0xffffffffu;var bestD=3.402823466e38;var pri=0u;
 let radius=select(min(.5*gi_clf_spatial_size(level),.125),max(.125,min(.5*span,.5)),mode==6u);
 for(var k=0u;k<4u;k++){
   let center=gi_card_project(card,lo+vec2i(i32(k&1u),i32(k>>1u)),side,lod);
   for(var layer=-1i;layer<=1;layer++){
     let cell=center+vec3i(0,0,layer);let home=gi_card_home(card,cell,side,lod);
     for(var bank=0u;bank<8u;bank++){
       let slot=gi_card_probe(card,home,bank);let at=(GI_CLF_CAPACITY+slot)*4u;if ${bufferName}[at+3u]==0u{break;}
       if !gi_clf_card_key_match(slot,cell,side,lod){continue;}
       let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];let src=GI_CLF_CAPACITY*9u+slot*7u;
       if (flags&GI_CLF_SOURCE_SUPPORT)==0u||${bufferName}[src]!=${bufferName}[h+2u]||
         any(vec4u(${bufferName}[src+1u],${bufferName}[src+2u],${bufferName}[src+3u],${bufferName}[src+4u])!=vec4u(id.yz,geo.xy))||
         ${bufferName}[b+10u]!=id.w||!gi_clf_row_geometry_current(slot,h,id.w){continue;}
       let dn=gi_clf_oct(${bufferName}[slot*4u+3u]);let d=gi_clf_rgb(slot*4u)-p;let d2=dot(d,d);
       if dot(dn,n)<select(.965,.999,mode==5u)||abs(dot(d,n))>gi_card_plane_tolerance(p)||d2>=radius*radius{continue;}
       var rank=1u;
       if mode!=0u{rank=gi_clf_source_rank(slot,h);}
       if mode==4u{rank=gi_clf_known_rank(slot,h);}
       if mode==5u{let C=gi_clf_singular(slot,h);rank=select(0u,1u,C.ready||C.pending);}
       if mode==6u||mode==7u{rank=max(rank,1u);if (flags&(GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT))==(GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT){rank+=3u;}}
       if rank==0u||(mode==3u&&rank!=3u){continue;}
       if rank>pri||(rank==pri&&d2<bestD){best=slot;bestD=d2;pri=rank;}
     }
   }
 }
 return best;
}
fn gi_clf_known_oriented_slot(p:vec3f,n:vec3f,level:u32,h:u32,identity:vec4u,geom:vec4u,mode:u32)->u32{
 if !all(abs(p)<vec3f(1.0e8))||!all(abs(n)<=vec3f(1.0001))||dot(n,n)<.999{return 0xffffffffu;}
 if (${bufferName}[h+15u]&16u)!=0u&&gi_clf_coarse_surface_eligible(identity){if mode==5u{return gi_clf_atlas_singular_slot(p,n,level,h,identity,geom);}return gi_clf_atlas_known_slot(p,n,level,h,identity,geom,mode);}
 let source=vec4u(identity.yz,geom.xy);let an=abs(n);let primary=gi_clf_axis(n)>>1u;let gap=2.0*sqrt(1.0-select(.965,.999,mode==5u));
 let size=gi_clf_spatial_size(level);let scaled=p/size;let lo=vec3i(floor(scaled-vec3f(.5)));
 let near=vec3u(vec3i(floor(scaled))-lo);let first=near.x|(near.y<<1u)|(near.z<<2u);
 let indexBase=h-2u*GI_CLF_MAP_CAPACITY;let links=indexBase+GI_CLF_MAP_CAPACITY;
 var best=0xffffffffu;var priority=0u;var distance2=3.402823466e38;
 for(var k=0u;k<8u;k++){
  let q=k^first;let cell=lo+vec3i(i32(q&1u),i32((q>>1u)&1u),i32(q>>2u));
  let cellMin=vec3f(cell)*size;let cellMax=cellMin+vec3f(size);
  let dmin=max(max(cellMin-p,p-cellMax),vec3f(0.0));let lower=dot(dmin,dmin);
  if lower>=.25*size*size||(priority==select(select(3u,1u,mode==0u),6u,mode==6u||mode==7u)&&lower>distance2){continue;}
  var entry=${bufferName}[indexBase+gi_clf_source_key(cell,level,source)];
  if entry==0u{continue;}
  // Complete actual chain. Only a corrupt cycle can exceed its capacity.
  var examined=0u;
  while (entry&GI_CLF_SOURCE_NODE_MASK)!=0u{
   let node=gi_clf_source_link_index(entry);if node>=2u*GI_CLF_PRECISE_CAPACITY||examined>=2u*GI_CLF_PRECISE_CAPACITY{return 0xffffffffu;}
   entry=${bufferName}[links+node];examined++;
   if node/GI_CLF_PRECISE_CAPACITY!=level{continue;}
   // Structural directory predates this frame's source service. Read actual
   // row readiness below; copying a cold bit into a link hides current paid
   // indirect/direct/singular results from later optical consumers.
   let slot=GI_ATLAS_SLOTS+node%GI_CLF_PRECISE_CAPACITY;let src=GI_CLF_CAPACITY*9u+slot*7u;let b=gi_clf_base(slot);
   let liveFlags=${bufferName}[b+1u];
   if mode==3u&&(liveFlags&GI_CLF_VALID)==0u{continue;}
   if mode==4u&&(liveFlags&(GI_CLF_VALID|GI_CLF_INDEPENDENT_INDIRECT))==0u&&(${bufferName}[h+15u]&8u)==0u{continue;}
   if mode==5u&&(${bufferName}[h+15u]&8u)==0u{continue;}

   if (${bufferName}[b+1u]&GI_CLF_SOURCE_SUPPORT)==0u||${bufferName}[src]!=${bufferName}[h+2u]||any(vec4u(${bufferName}[src+1u],${bufferName}[src+2u],${bufferName}[src+3u],${bufferName}[src+4u])!=source)||${bufferName}[b+10u]!=identity.w||!gi_clf_row_geometry_current(slot,h,identity.w){continue;}
   let pos=gi_clf_rgb(slot*4u);let sn=gi_clf_oct(${bufferName}[slot*4u+3u]);let delta=pos-p;
   if any(vec3i(floor(pos/size))!=cell){continue;}
   // Same normal-side set as before, without three index reads.
   let donorSide=gi_clf_axis(sn);let axis=donorSide>>1u;
   if (axis!=primary&&an[primary]-an[axis]>gap)||donorSide!=axis*2u+select(1u,0u,n[axis]>=0.0){continue;}
   if (mode==0u||mode==6u)&&!gi_clf_structural_row(slot,p,n,n,.5*size,h,level){continue;}
   if mode==1u&&(dot(sn,n)<.965||dot(delta,delta)>=.25*size*size||abs(dot(delta,n))>.30*size){continue;}
   // Known actual Native response uses the producer's exact original
   // solved footprint and original same-normal/plane contract.
   if mode==3u||mode==4u||mode==5u||mode==7u{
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
   if mode==6u||mode==7u{rank=max(rank,1u); // actual material-support fact may exist before direct
     if (${bufferName}[b+1u]&(GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT))==(GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT){rank+=3u;}
   }
   if rank==0u||(mode==3u&&rank!=3u){continue;}
   let d2=dot(delta,delta);
   if rank>priority||(rank==priority&&(d2<distance2||(d2==distance2&&slot<best))){best=slot;priority=rank;distance2=d2;}
  }
 }
 return best;
}
// Structural receiver ownership is independent of its BRDF. Known-source
// incident observations may use complex opaque material rows. Anonymous
// outgoing reuse separately requires real outgoing support and never treats
// an incident-only row as a terminal source.
fn gi_clf_structural_row(slot:u32,p:vec3f,n:vec3f,wo:vec3f,footprint:f32,h:u32,level:u32)->bool{
 if slot>=GI_CLF_CAPACITY{return false;}
 let b=gi_clf_base(slot);let src=GI_CLF_CAPACITY*9u+slot*7u;let flags=${bufferName}[b+1u];let actual=${bufferName}[b+10u];
 if (flags&GI_CLF_SOURCE_SUPPORT)==0u||
    ${bufferName}[src]!=${bufferName}[h+2u]||(actual&${GPU_INSTANCE_FLAGS.Active}u)==0u||
    (actual&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u||!gi_clf_row_geometry_current(slot,h,actual){return false;}
 let donor=gi_clf_rgb(slot*4u);let dn=gi_clf_oct(${bufferName}[slot*4u+3u]);let delta=donor-p;
 return dot(dn,n)>=.965&&dot(dn,wo)>.15&&dot(delta,delta)<footprint*footprint&&abs(dot(delta,n))<=min(.12*gi_clf_spatial_size(level),.035);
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
// Internal iterative field producer only. Actual direct-only seed is never
// a complete outgoing field for a camera/secondary receiver. Propagation
// level denotes the actual completed indirect source depth, not elapsed
// frames or an assumed convergence count.
struct GiLightingBootstrap{
 rgb:vec3f,valid:bool,level:u32,dependency:u32,position:vec3f,normal:vec3f,identity:vec4u,geometry:vec4u,
 mediumQualified:bool,indirectMediumQualified:bool,
}
fn gi_clf_bootstrap_row(slot:u32,p:vec3f,n:vec3f,wo:vec3f,footprint:f32,h:u32,level:u32)->GiLightingBootstrap{
 var out:GiLightingBootstrap;out.dependency=0xffffffffu;if slot>=GI_CLF_CAPACITY{return out;}
 let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];let frame=${bufferName}[h+3u];
 let directStamp=${bufferName}[b+28u];let src=GI_CLF_CAPACITY*9u+slot*7u;let actualFlags=${bufferName}[b+10u];
 if (flags&(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT))!=(GI_CLF_SOURCE_SUPPORT|GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT)||!gi_clf_solar_current(b,h,flags)||
    ${bufferName}[src]!=${bufferName}[h+2u]||${bufferName}[b+25u]!=${bufferName}[h+14u]||
    (actualFlags&${GPU_INSTANCE_FLAGS.Active}u)==0u||
    (actualFlags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)!=0u{return out;}
 let pos=gi_clf_rgb(slot*4u);let normal=gi_clf_oct(${bufferName}[slot*4u+3u]);let delta=pos-p;
 if dot(delta,delta)>=footprint*footprint||dot(normal,n)<.965||dot(normal,wo)<=.15||abs(dot(delta,n))>min(.30*gi_clf_spatial_size(level),footprint){return out;}
 let propagation=(${bufferName}[b+27u]>>8u)&255u;
 let vacuum=(${bufferName}[h+15u]&1u)!=0u;
 let stamp=${bufferName}[b];
 let brick=(flags&GI_CLF_BRICK_EDGE)!=0u;
 let fresh=(propagation>0u||brick)&&stamp>0u&&stamp<=frame+1u&&(brick||frame+1u-stamp<=select(32u,16u,(${bufferName}[h+15u]&2u)!=0u));
 let complete=!gi_clf_attached(slot)&&fresh&&(flags&(GI_CLF_VALID|GI_CLF_OUTGOING_VALID))==(GI_CLF_VALID|GI_CLF_OUTGOING_VALID)&&
    (vacuum||(flags&(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM))==(GI_CLF_INDIRECT_MEDIUM|GI_CLF_DIRECT_MEDIUM));
 let partial=fresh&&(flags&GI_CLF_BOOTSTRAP_VALID)!=0u&&(vacuum||(flags&GI_CLF_INDIRECT_MEDIUM)!=0u);
 var seed=false;
 if complete||partial{
    let L=gi_clf_outgoing_with_singular(slot,h,gi_clf_rgb(b+17u));
    if L.w==1.0{out.rgb=L.xyz;out.level=propagation;out.mediumQualified=vacuum;out.indirectMediumQualified=true;seed=true;}
    else if partial{return out;}
 }
 if !seed{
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
// Internal world iteration after an ACTUAL canonical geometry hit. Unlike
// the anonymous distance-field solver, the current source identity, material,
// geometry generation and shading side are available. The direct/partial
// seed can advance this producer only; no external Lo can consume it.
// w=actual propagated source depth+1, zero means unresolved.
fn gi_current_source_solver_seed(p:vec3f,n:vec3f,wo:vec3f,identity:vec4u,geometry:vec4u,lease:u32,footprint:f32)->vec4f{
 let h=gi_clf_header();if h==0u||lease==0u||lease!=${bufferName}[h+2u]||identity.x!=1u||!(footprint>0.0&&footprint<=.5)||dot(n,wo)<=0.0{return vec4f(0.0);}
 let first=select(0u,1u,footprint>.125);var incompatible=false;
 for(var j=0u;j<2u;j++){
   let level=first^j;let slot=gi_clf_known_oriented_slot(p,n,level,h,identity,geometry,6u);
   if slot>=GI_CLF_CAPACITY||!gi_clf_structural_row(slot,p,n,wo,footprint,h,level){continue;}
   let b=gi_clf_base(slot);let flags=${bufferName}[b+1u];
   if (flags&(GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT))!=(GI_CLF_SOURCE_SIMPLE|GI_CLF_OUTGOING_SUPPORT){incompatible=true;continue;}
   let Lo=gi_clf_known_outgoing_at(slot,p,n,wo,identity,geometry,h,footprint);
   if Lo.w==1.0{return vec4f(Lo.xyz,f32(min(8u,1u+((${bufferName}[b+27u]>>8u)&255u))));}
   // Internal partial/direct seed keeps the actual iterative depth, never
   // pretends to be a complete source. Actual unknown/complex remains debt.
   let seed=gi_clf_bootstrap_row(slot,p,n,wo,footprint,h,level);if !seed.valid{continue;}
   let C=gi_clf_singular(slot,h);var separate=false;
   if (${bufferName}[h+15u]&8u)!=0u&&!C.ready&&!C.pending{
     for(var l=0u;l<2u;l++){
       let k=gi_clf_known_oriented_slot(p,n,l,h,identity,geometry,5u);if k>=GI_CLF_CAPACITY{continue;}
       let c=gi_clf_singular(k,h);if c.pending||(c.ready&&any(c.irradiance>vec3f(0.0))){separate=true;break;}
     }
   }
   if !separate{return vec4f(seed.rgb,f32(min(seed.level+1u,8u)));}
 }
 // A material actually observed to be incompatible with low-frequency Lo
 // cannot be nominated indefinitely; keep its existing directional/exact route.
 // -1 is a physical capability miss, not radiance; 0 is an unpublished source.
 return vec4f(0.0,0.0,0.0,select(0.0,-1.0,incompatible));
}
`;
}
/** Only the retained precise tail needs a small source directory. Ordinary
 * surface support is directly addressed; no anonymous linked index remains.
 * No radiance/material copy or per-row readiness snapshot. */
export const GI_CLF_SPATIAL_INDEX_WGSL=/* wgsl */`
const CAP=${GI_CURRENT_LIGHTING_FIELD_CAPACITY}u;
const ATLAS=${GI_COARSE_SURFACE_ATLAS.slots}u;
const PRECISE=${GI_CLF_PRECISE_CAPACITY}u;
const MAP=${GI_CLF_SPATIAL_MAP_CAPACITY}u;
const GI_CLF_MAP_CAPACITY=MAP;
${GI_CLF_SOURCE_INDEX_WGSL}
const WORDS=${GI_CURRENT_LIGHTING_FIELD_WORDS}u;
@group(0) @binding(0) var<storage,read_write> geometry:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read> keys:array<u32>;
fn g(i:u32)->u32{return atomicLoad(&geometry[i]);}
fn rgb(i:u32)->vec3f{return bitcast<vec3f>(vec3u(g(i),g(i+1u),g(i+2u)));}
fn src(slot:u32)->vec4u{let s=CAP*9u+slot*7u;return vec4u(g(s+1u),g(s+2u),g(s+3u),g(s+4u));}
fn insert_source(slot:u32,p:vec3f,l:u32,size:f32,h:u32){
 let node=l*PRECISE+slot-ATLAS;let base=h-2u*MAP;let cell=vec3i(floor(p/size));
 let head=base+gi_clf_source_key(cell,l,src(slot));
 let old=atomicExchange(&geometry[head],node+1u);
 // Unique actual slot+level; no concurrent writer to this link. Readers
 // execute only in later ordered dispatches, never during construction.
 atomicStore(&geometry[base+MAP+node],old);
}
@compute @workgroup_size(64)
fn cs_gi_clf_spatial_index(@builtin(global_invocation_id) id:vec3u){
 let len=arrayLength(&geometry);if len<CAP*(${GI_SURFACE_CACHE_PRIVATE_LAYOUT.baseWords}u+WORDS)+16u+2u*MAP||id.x>=PRECISE/32u||arrayLength(&keys)<CAP+CAP/32u{return;}
 let h=len-16u;if g(h)!=${GI_CURRENT_LIGHTING_FIELD_MAGIC}u||g(h+1u)!=CAP{return;}
 let fieldBase=h-2u*MAP-CAP*WORDS;
 var bits=keys[CAP+ATLAS/32u+id.x];
 while bits!=0u{
  let bit=firstTrailingBit(bits);bits&=bits-1u;let slot=ATLAS+id.x*32u+bit;
  let b=fieldBase+slot*WORDS;let source=CAP*9u+slot*7u;
  let flags=g(b+1u);
  if (flags&8u)==0u||g(source)!=g(h+2u){continue;}
  let attachmentMeta=g((CAP+slot)*4u+3u);let actual=g(b+10u);
  let attached=(attachmentMeta&${GI_SURFACE_ATTACHMENT.attached}u)!=0u;
  if (actual&${GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u{continue;}
  if attached{
    if (attachmentMeta&${GI_SURFACE_ATTACHMENT.retained}u)==0u||((attachmentMeta>>${GI_SURFACE_ATTACHMENT.frameShift}u)&${GI_SURFACE_ATTACHMENT.frameMask}u)!=(g(h+3u)&${GI_SURFACE_ATTACHMENT.frameMask}u){continue;}
  }else if (actual&${GPU_INSTANCE_FLAGS.MotionNonIdentity|GPU_INSTANCE_FLAGS.DynamicShadowCaster}u)!=0u{continue;}
  let p=rgb(slot*4u);if !all(abs(p)<vec3f(1.0e8)){continue;}
  for(var l=0u;l<2u;l++){insert_source(slot,p,l,select(.25,1.0,l==1u),h);}
 }
}
`;
