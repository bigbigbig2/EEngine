import {giWorldCardGridAtomicWgsl,giWorldCardGridWgsl,giWorldCardGridRiskWgsl,GI_WORLD_CARD_GRID_REJECT} from "./gi_world_card_grid.js";
import {GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_WGSL} from "../../gpu/GpuInstanceAbi.js";
import {giCurrentLightingFieldWgsl} from "./gi_current_lighting_field.js";
import {GI_BROAD_MEDIUM_MATH_WGSL} from "./gi_broad_medium.js";
import {giBroadUncertainRiskWgsl} from "./gi_broad_uncertain_risk.js";
import {GI_CURRENT_LIGHTING_RESPONSE_WGSL} from "./gi_current_lighting_response.js";
import {LIGHTING_BRDF_TYPES_WGSL,LIGHTING_BRDF_MATH_WGSL} from "../lighting_brdf.js";
import {ATMOSPHERE_RUNTIME_WGSL} from "../atmosphere/runtime.js";
import {FOG_TYPES_AND_SAMPLING_WGSL} from "../atmosphere/height_fog.js";
import {GI_CURRENT_FIELD_OUTGOING_TAG} from "./gi_source_exact_tags.js";

/** Original lane, actual source ordinal, finite low/high, unique actual cache triangle (or invalid). */
export const GI_WORLD_CARD_RESIDUAL_WORDS=5;

/** Static source admission writes its actual backing row directly into
 * the world cell. Only the separate transient singular support mask needs
 * publishing: no per-frame rebuild of ordinary radiance addresses. */
export const GI_WORLD_CARD_ADDRESS_WGSL=/*wgsl*/`
@group(0) @binding(0) var<storage,read_write> gridRows:array<atomic<u32>>;
@group(0) @binding(1) var<storage,read> fieldRows:array<u32>;
@group(0) @binding(2) var<storage,read> activeRows:array<u32>;
${giWorldCardGridAtomicWgsl("gridRows")}
${giCurrentLightingFieldWgsl("fieldRows")}
@compute @workgroup_size(64) fn clear_addresses(@builtin(global_invocation_id) id:vec3u){
  if id.x<GI_WCG_LEVELS*GI_WCG_LEVEL_CELLS{
    atomicStore(&gridRows[GI_WCG_HEADER+id.x*GI_WCG_ROW+14u],0u);
  }
}
fn visit_slots(slot:u32,h:u32){
  let b=gi_clf_base(slot); let source=GI_CLF_CAPACITY*9u+slot*7u;
  if b==0u||fieldRows[source]!=fieldRows[h+2u]{return;}
  let pos=gi_clf_rgb(slot*4u);
  if !all(abs(pos)<vec3f(1e20)){return;}
  let C=gi_clf_singular(slot,h);
  if !C.ready&&!C.pending{return;}
  // Reject only the locally supported singular contribution, not every ray
  // in a scene which happens to have caustics. This covers all radii of
  // the existing precise singular lookup (maximum .5 m).
  let extent=.5;
  for(var l=0u;l<GI_WCG_LEVELS;l++){
    let lo=max(gi_wcg_coord(pos-vec3f(extent),l),vec3i(0));
    let hi=min(gi_wcg_coord(pos+vec3f(extent),l),vec3i(i32(GI_WCG_DIM)-1));
    if any(lo>hi){continue;}
    for(var z=lo.z;z<=hi.z;z++){for(var y=lo.y;y<=hi.y;y++){for(var x=lo.x;x<=hi.x;x++){
      let at=gi_wcg_address(vec3i(x,y,z),l);
      if at==GI_WCG_INVALID||gi_wcg_word(at)==0u{continue;}
      atomicOr(&gridRows[at+14u],1u);
    }}}
  }
}
@compute @workgroup_size(64) fn publish_addresses(@builtin(global_invocation_id) id:vec3u){
  let h=gi_clf_header();
  if h==0u||!gi_wcg_valid(fieldRows[h+2u])||id.x>=GI_CLF_CAPACITY/32u||
    GI_CLF_CAPACITY+id.x>=arrayLength(&activeRows){return;}
  var bits=activeRows[GI_CLF_CAPACITY+id.x];
  while bits!=0u{
    let bit=firstTrailingBit(bits);bits&=bits-1u;
    visit_slots(id.x*32u+bit,h);
  }
}
`;

/** Current source plane and conservative nearest triangle support, shared by actual geometry and radiance consumers. */
export function giAddressedWorldGeometryWgsl(leaseExpression:string):string{return /*wgsl*/ `
// Shared proven physical interval for both ordinary and sharp exact work.
// The microtile support and actual uncovered-source competition are geometry
// facts, independent of material bandwidth or current lighting availability.
struct CoveredWorldHit{valid:bool,t:f32,bounds:vec2f,sourceKey:u32,triangle:u32}
// A near-face rounding extension is a geometry proof, not a looser hit
// tolerance. Inspect every cell touching the padded extension segment at
// the SAME level. Only complete empty occupancy or the exact same uniquely
// represented triangle may allow the additional interval. Adjacent merged
// triangles, another owner, unknown occupancy or out-of-domain all fail.
fn covered_world_high_extension(ray:Ray,q:GiWorldCardGridHit,high:f32,expanded:f32,margin:f32,source:u32,merged:u32)->bool{
 if source==0u||merged==0u||!(expanded>high)||!gi_wcg_coverage(q.owner-1u){return false;}
 let a=ray.origin+ray.direction*high;let b=ray.origin+ray.direction*expanded;
 let gridMin=gi_wcg_min(q.level);let span=gi_world_card_grid_size(q.level);
 let magnitude=max(abs(ray.origin),max(abs(gridMin),max(abs(a),abs(b))));
 let pad=max(margin,1.907348633e-6*max(magnitude.x,max(magnitude.y,magnitude.z)));
 let lo=min(a,b)-vec3f(pad);let hi=max(a,b)+vec3f(pad);
 if gi_wcg_word(10u)!=0u{
   let domainLo=bitcast<vec3f>(vec3u(gi_wcg_word(12u),gi_wcg_word(13u),gi_wcg_word(14u)));
   let domainHi=bitcast<vec3f>(vec3u(gi_wcg_word(16u),gi_wcg_word(17u),gi_wcg_word(18u)));
   if !all(lo>=domainLo)||!all(hi<=domainHi){return false;}
 }
 let r0=(lo-gridMin)/span;let r1=(hi-gridMin)/span;
 if !all(r0>=vec3f(0))||!all(r1<vec3f(f32(GI_WCG_DIM))){return false;}
 let first=vec3i(floor(r0));let last=vec3i(floor(r1));let count=last-first+vec3i(1);
 if any(count<=vec3i(0))||any(count>vec3i(2)){return false;}
 for(var z=first.z;z<=last.z;z++){for(var y=first.y;y<=last.y;y++){for(var x=first.x;x<=last.x;x++){
   let cell=gi_wcg_address(vec3i(x,y,z),q.level);
   if cell==GI_WCG_INVALID{return false;}
   if gi_wcg_word(cell)==0u{continue;}
   if gi_world_card_grid_owner(cell)!=q.owner||gi_wcg_word(cell+9u)!=GI_WCG_PLANE_READY||
      gi_wcg_word(cell+12u)!=source||gi_wcg_word(cell+15u)!=merged{return false;}
 }}}
 return true;
}
fn covered_world_hit(ray:Ray,q:GiWorldCardGridHit,near:f32,limit:f32,margin:f32)->CoveredWorldHit{
 var out:CoveredWorldHit;let plane=gi_world_card_grid_exact_plane(q.cell,q.level);let nd=dot(plane.xyz,ray.direction);
 if q.kind!=1u||q.owner==0u||!gi_field_unit(plane.xyz)||abs(nd)<=1e-6{return out;}
 let t=(plane.w-dot(plane.xyz,ray.origin-gi_wcg_cell_center(q.cell,q.level)))/nd;
 let low=max(near,q.tEnter);var high=min(limit,q.tExit);
 let source=gi_wcg_word(q.cell+12u);let merged=gi_wcg_word(q.cell+15u);
 if !(t>=low&&high>=low){return out;}
 // Only the exact-address proof supplies a nonzero margin. An ordinary
 // broad-radiance query keeps its original strictly clipped interval.
 var riskProven=false;
 if margin>0.0&&abs(t-high)<=margin&&high==q.tExit{
   let expanded=min(limit,high+margin);
   if covered_world_high_extension(ray,q,high,expanded,margin,source,merged)&&
      gi_world_card_grid_unrepresented_clear(ray.origin,ray.direction,near,expanded,${leaseExpression}){high=expanded;riskProven=true;}
 }
 if !(t<=high)||!gi_world_card_grid_geometry_covered(q.cell,q.level,ray.origin+t*ray.direction,margin/abs(nd))||
   (!riskProven&&!gi_world_card_grid_unrepresented_clear(ray.origin,ray.direction,near,high,${leaseExpression})){return out;}
 out.valid=true;out.t=t;out.bounds=vec2f(low,high);out.sourceKey=select(0xffffffffu,source-1u,source>0u);out.triangle=select(0xffffffffu,merged-1u,merged>0u);return out;
}
`;}

/** Shared physical surface-card consumer, independent of the receiver's
 * ordinary GI or optical path scheduler. The caller supplies actual spatial
 * footprint, original Ray, field/grid/risk bindings and true participation. */
export function giAddressedWorldCardFunctionsWgsl(physical:boolean,internalWorld:boolean,leaseExpression="cfg.x",localExpression="(cfg.z&1u)!=0u",sunExpression="(cfg.z&2u)!=0u"):string{return /*wgsl*/`
fn card_outgoing(slot:u32,p:vec3f,n:vec3f,wo:vec3f)->vec4f{
 let I=gi_current_addressed_card(slot,${leaseExpression},${internalWorld});
 if !I.valid{return vec4f(0);}
 let b=gi_clf_base(slot);let mapped=gi_clf_rgb(b+40u);
 var m:StandardMaterial;
 m.diffuse=gi_clf_rgb(b+32u);m.diffuseRoughness=bitcast<f32>(fieldRows[b+35u]);
 m.specularF0=gi_clf_rgb(b+36u);m.specularF90=bitcast<f32>(fieldRows[b+39u]);
 m.roughness=bitcast<f32>(fieldRows[b+43u]);m.occlusion=bitcast<f32>(fieldRows[b+44u]);
 m.energyCompensation=vec3f(1);m.independentGlossyNormal=mapped;m.f82Tint=vec3f(1);
 ${physical?`if ${sunExpression}&&mediumEnv.ground_sun_transmittance.w<=.5&&mediumEnv.moon_intensity>0.0&&any(atmosphere_moon_direct_irradiance(p,mediumEnv,mediumTrans,mediumSampler)>vec3f(0)){return vec4f(0);}`:""}
 let q=gi_current_lighting_response(m,SurfaceGeometry(mapped,n,p,wo),I,${localExpression},${sunExpression},${physical?"select(.004675,0.0,mediumEnv.ground_sun_transmittance.w>.5)":"0.0"});
 return select(vec4f(0),vec4f(q.rgb,f32(min(8u,1u+I.propagation))),q.valid);
}
${giAddressedWorldGeometryWgsl(leaseExpression)}
struct ActualCardHit{valid:bool,t:f32,slot:u32,n:vec3f}
fn find_address(ray:Ray,candidate:GiWorldCardGridHit)->ActualCardHit{
 var out:ActualCardHit;
 let plane=gi_world_card_grid_exact_plane(candidate.cell,candidate.level);
 if !gi_field_unit(plane.xyz)||gi_wcg_word(candidate.cell+14u)!=0u{return out;}
 let nd=dot(plane.xyz,ray.direction);if abs(nd)<=1e-6{return out;}
 let t=(plane.w-dot(plane.xyz,ray.origin-gi_wcg_cell_center(candidate.cell,candidate.level)))/nd;
 if !(t>=candidate.tEnter&&t<=candidate.tExit){return out;}
 let p0=ray.origin+ray.direction*t;
 // First occupied geometry cell defines the conservative closest interval.
 // A coarser address may serve the same current source plane, but can never
 // move the selected actual disk outside that interval.
 for(var l=candidate.level;l<GI_WCG_LEVELS;l++){
   // Candidate already proves the actual first cell. A rounded plane
   // point on its face must not silently select an adjacent empty cell
   // before reading that real acquired source row. Coarser support still
   // explicitly resolves the point at its own level.
   var at=candidate.cell;if l!=candidate.level{at=gi_world_card_grid_cell(p0,l);}
   if at==GI_WCG_INVALID||gi_world_card_grid_owner(at)!=candidate.owner{continue;}
   if gi_wcg_word(at+14u)!=0u{return out;}
   let entry=gi_wcg_word(at+select(13u,4u,nd<0.0));
   if entry==0u{continue;}
   if entry==0xffffffffu{continue;}
   let slot=(entry-1u)&0x3ffffu;let b=gi_clf_base(slot);let src=GI_CLF_CAPACITY*9u+slot*7u;
   if b==0u||slot>=GI_ATLAS_SLOTS||fieldRows[src]!=${leaseExpression}||fieldRows[src+1u]+1u!=candidate.owner{continue;}
   let n=gi_clf_oct(fieldRows[slot*4u+3u]);let c=gi_clf_rgb(slot*4u);
   let realN=select(-plane.xyz,plane.xyz,nd<0.0);
   let numericalPad=max(.00001,1.907348633e-6*max(abs(c.x),max(abs(c.y),abs(c.z))));
   if dot(realN,n)<.99999||abs(dot(plane.xyz,c-gi_wcg_cell_center(candidate.cell,candidate.level))-plane.w)>numericalPad{continue;}
   let r=bitcast<f32>(fieldRows[b+45u]);
   let dist=distance(p0,c);
   if !(r>0.0&&r<=4.0){continue;}
   let footprint=source_footprint(ray,t);
   // Outside the original triangle disk, only a genuinely broad receiving
   // footprint and independently proven continuous, actual coplanar surface
   // can consume this representative radiance. This remains a broad field
   // estimate, not an exact high-frequency material observation.
   if !(dist<r)&&(!(footprint>=dist+r)||!gi_world_card_grid_geometry_covered(at,l,(p0+c)*.5,dist*.5)){continue;}
   if fieldRows[b+46u]!=bitcast<u32>(1.0)&&!(footprint>=r+dist){continue;}
   out.valid=true;out.t=t;out.slot=slot;out.n=realN;return out;
 }
 return out;
}
`;}
/** The first and only ordinary world solve. A successful direct cell lookup
 * produces the real current outgoing estimate before any Core8 query or
 * hit-material record exists. Unsupported cells, direction or source data
 * append the original lane, without changing the ray or its estimator PDF. */
export function giWorldCardRadianceWgsl(screen:boolean,physical:boolean):string{return /*wgsl*/`
struct Ray {origin:vec3f,owner:u32,direction:vec3f,last:f32}
struct Hit {info:vec4u,surf:vec4u}
@group(0) @binding(0) var<storage,read> rays:array<Ray>;
@group(0) @binding(1) var<storage,read> counts:array<u32>;
@group(0) @binding(2) var<storage,read_write> hits:array<Hit>;
@group(0) @binding(3) var<storage,read> gridRows:array<u32>;
@group(0) @binding(4) var<storage,read_write> residual:array<atomic<u32>>;
@group(0) @binding(5) var<storage,read> fieldRows:array<u32>;
@group(0) @binding(6) var<storage,read> riskRows:array<u32>;
@group(0) @binding(7) var<uniform> cfg:vec4u;
@group(0) @binding(10) var<storage,read_write> lifeRows:array<atomic<u32>>;
${screen?`
struct Probe {positionDepth:vec4f,normalValid:vec4f}
@group(0) @binding(8) var<storage,read> receiverDirections:array<u32>;
@group(0) @binding(9) var<storage,read> receiverProbes:array<Probe>;
`:`@group(0) @binding(8) var<storage,read> receiverSlots:array<u32>;
${GPU_INSTANCE_RECORD_WGSL}
@group(0) @binding(11) var<storage,read> sources:array<EEngineInstanceRecord>;`}
${giWorldCardGridWgsl("gridRows")}
${giWorldCardGridRiskWgsl("gridRows","riskRows")}
${giBroadUncertainRiskWgsl("riskRows")}
${giCurrentLightingFieldWgsl("fieldRows")}
const PI:f32=3.141592653589793;
const RECIPROCAL_PI:f32=1.0/PI;
const EPSILON:f32=1e-6;
fn saturate(x:f32)->f32{return clamp(x,0.0,1.0);}
struct GpuPrimitiveTypeTable {direction:vec3f,color:vec3f,radius:f32,distance:f32}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${GI_CURRENT_LIGHTING_RESPONSE_WGSL}
${physical?`
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${GI_BROAD_MEDIUM_MATH_WGSL}
@group(1) @binding(0) var<uniform> mediumEnv:PhysicalEnvironmentParameters;
@group(1) @binding(1) var mediumTrans:texture_2d<f32>;
@group(1) @binding(2) var mediumIrr:texture_2d<f32>;
@group(1) @binding(3) var mediumMulti:texture_2d<f32>;
@group(1) @binding(4) var mediumSampler:sampler;
@group(1) @binding(5) var<uniform> mediumFog:FogParameters;
`:""}
${screen?`
fn local_hemi(e:vec2f)->vec3f{
 let t=vec2f(e.x+e.y,e.x-e.y)*.5;
 return normalize(vec3f(t,max(0.0,1.0-abs(t.x)-abs(t.y))));
}
fn source_footprint(ray:Ray,t:f32)->f32{
 let spp=cfg.y&255u;let oct=(cfg.y>>8u)&255u;
 if spp==0u||(oct!=4u&&oct!=8u)||ray.owner>=arrayLength(&receiverDirections)||ray.owner/spp>=arrayLength(&receiverProbes){return 0.0;}
 let word=receiverDirections[ray.owner];let cell=word&63u;
 if (word&64u)==0u||cell>=oct*oct{return 0.0;}
 let n=receiverProbes[ray.owner/spp].normalValid.xyz;if !gi_field_unit(n){return 0.0;}
 let s=select(-1.0,1.0,n.z>=0.0);let a=-1.0/(s+n.z);let b=n.x*n.y*a;
 let x=vec3f(1.0+s*n.x*n.x*a,s*b,-s*n.x);let y=vec3f(b,s+n.y*n.y*a,-n.y);
 let d=vec3f(dot(x,ray.direction),dot(y,ray.direction),dot(n,ray.direction));
 let span=2.0/f32(oct);let lo=vec2f(f32(cell%oct),f32(cell/oct))*span-vec2f(1);
 let center=local_hemi(lo+vec2f(span*.5));var radius=1.0;
 let C=array<vec2f,4>(lo,lo+vec2f(span,0),lo+vec2f(span,span),lo+vec2f(0,span));
 for(var k=0u;k<4u;k++){
   let p=C[k];let q=C[(k+1u)&3u];let m=(p+q)*.5;
   let v0=local_hemi(p);let v1=local_hemi(m);let v2=local_hemi(q);
   let e=array<vec3f,2>(cross(v0,v1),cross(v1,v2));
   for(var seg=0u;seg<2u;seg++){
     let edge=e[seg];if dot(edge,edge)<1e-12{return 0.0;}
     let plane=normalize(edge)*select(-1.0,1.0,dot(edge,center)>0.0);
     radius=min(radius,dot(plane,d));
   }
 }
 if !(radius>0.0&&radius<1.0){return 0.0;}
 return t*radius/sqrt(max(1.0-radius*radius,1e-6));
}
`:`
fn source_footprint(ray:Ray,t:f32)->f32{
 let i=(ray.owner>>8u)&8191u;if i>=arrayLength(&receiverSlots){return 0.0;}
 let slot=receiverSlots[i];let b=gi_clf_base(slot);
 if b==0u||(fieldRows[b+1u]&GI_CLF_SOURCE_EON)==0u{return 0.0;}
 let radius=bitcast<f32>(fieldRows[b+45u]);let n=gi_clf_oct(fieldRows[slot*4u+3u]);
 return select(0.0,radius*abs(dot(n,ray.direction)),radius>0.0&&radius<=4.0&&gi_field_unit(n));
}
`}
${giAddressedWorldCardFunctionsWgsl(physical,!screen)}
struct CardSolve{complete:bool,ordinal:u32,bounds:vec2f,triangle:u32}
fn unresolved()->CardSolve{return CardSolve(false,0xffffffffu,vec2f(0),0xffffffffu);}
fn finished()->CardSolve{return CardSolve(true,0xffffffffu,vec2f(0),0xffffffffu);}
fn bounded_refinement(ray:Ray,q:GiWorldCardGridHit,near:f32,limit:f32)->CardSolve{
 let hit=covered_world_hit(ray,q,near,limit,0.0);if !hit.valid{return unresolved();}
 return CardSolve(false,q.owner-1u,hit.bounds,hit.triangle);
}
fn solve(lane:u32)->CardSolve{
 let ray=rays[lane];let shadow=${screen?"false":"(ray.owner&3u)!=0u"};
 let limit=${screen?"512.0":"ray.last"};let near=select(0.0,.004,shadow);
 if !(limit>near)||!gi_wcg_valid(cfg.x){return unresolved();}
 // The authoritative world root bounds may shorten a genuine sky segment.
 // An atlas boundary alone never proves empty space.
 let ex=gi_broad_scene_exit(ray.origin,ray.direction,limit,0u,cfg.x);
 let end=select(limit,ex.t,ex.valid&&ex.t>near);
 let q=gi_world_card_grid_query(ray.origin,ray.direction,near,end,cfg.x);
 if q.kind==0u{return unresolved();}
 if q.kind==2u{
   if !gi_world_card_grid_unrepresented_clear(ray.origin,ray.direction,near,end,cfg.x){return unresolved();}
   hits[lane]=Hit(vec4u(3u,0u,0u,0u),vec4u(0));return finished();
 }
 // Actual opaque shadow blockers do not need a closest-hit material or BVH
 // solve. Only a complete true plane interior and its current source
 // shadow participation authorize an any-hit. Unknown/other geometry stays
 // the original exact ray, never an inferred lit/unlit result.
 ${screen?"":`if shadow{
   let ordinal=q.owner-1u;
   if ordinal>=arrayLength(&sources){return unresolved();}
   let source=sources[ordinal];
   if !eengine_instance_active(source)||(source.flags&${GPU_INSTANCE_FLAGS.CastsShadow}u)==0u||
     (source.flags&${GI_WORLD_CARD_GRID_REJECT}u)!=0u||source.dynamic_revision!=0u{return unresolved();}
   let plane=gi_world_card_grid_exact_plane(q.cell,q.level);let nd=dot(plane.xyz,ray.direction);
   if !gi_field_unit(plane.xyz)||abs(nd)<=1e-6{return unresolved();}
   let t=(plane.w-dot(plane.xyz,ray.origin-gi_wcg_cell_center(q.cell,q.level)))/nd;
   let pad=max(.0001,1.907348633e-6*max(abs(t),length(ray.origin)));
   if !(t>near+pad&&t<limit-pad&&t>=q.tEnter&&t<=q.tExit)||
     !gi_world_card_grid_geometry_covered(q.cell,q.level,ray.origin+t*ray.direction,pad/abs(nd))||
     !gi_world_card_grid_unrepresented_clear(ray.origin,ray.direction,near,t+pad,cfg.x){return unresolved();}
   hits[lane]=Hit(vec4u(1u,0u,0u,0u),vec4u(0));return finished();
 }`}
 // A genuine co-planar occupied microcell plus all-source competition
 // qualifies an independently bounded single-instance refinement. A
 // failed/mismatched exact local query still repeats the whole true ray.
 let hit=find_address(ray,q);if !hit.valid{return bounded_refinement(ray,q,near,limit);}
 if !gi_world_card_grid_unrepresented_clear(ray.origin,ray.direction,near,hit.t,cfg.x){return unresolved();}
 if hit.slot>=arrayLength(&lifeRows){return bounded_refinement(ray,q,near,limit);}
 // The actual receiving path refreshes this one physical surface row's
 // existing demand bit, including a currently cold direct/I estimate.
 atomicOr(&lifeRows[hit.slot],1u<<18u);
 let p=ray.origin+ray.direction*hit.t;
 let value=card_outgoing(hit.slot,p,hit.n,-ray.direction);
 if !(value.w>0.0){return bounded_refinement(ray,q,near,limit);}var rgb=value.xyz;
 ${physical?`let m=gi_broad_medium_segment(ray.origin,p,mediumFog,mediumEnv,mediumTrans,mediumIrr,mediumMulti,mediumSampler);if !m.valid{return bounded_refinement(ray,q,near,limit);}rgb=m.inscattering+m.transmittance*rgb;`:""}
 if !gi_field_rgb_valid(rgb)||${screen?"any(rgb>=vec3f(65000))":"false"}{return bounded_refinement(ray,q,near,limit);}
 let src=GI_CLF_CAPACITY*9u+hit.slot*7u;
 hits[lane]=Hit(vec4u(1u|(fieldRows[src+2u]<<2u),0u,bitcast<u32>(hit.t),u32(value.w)),
 vec4u(bitcast<vec3u>(rgb),${GI_CURRENT_FIELD_OUTGOING_TAG}u));
 return finished();
}
var<workgroup> groupCount:atomic<u32>;
var<workgroup> groupBase:u32;
@compute @workgroup_size(64) fn route_world_cards(@builtin(global_invocation_id) id:vec3u,@builtin(local_invocation_index) lid:u32){
 if lid==0u{atomicStore(&groupCount,0u);}
 workgroupBarrier();
 let lane=id.x;let actual=lane<min(min(counts[0],cfg.w),min(arrayLength(&rays),arrayLength(&hits)));
 var pending=false;var offset=0u;var card=unresolved();
 if actual{card=solve(lane);if !card.complete{pending=true;offset=atomicAdd(&groupCount,1u);}}
 workgroupBarrier();
 if lid==0u{groupBase=atomicAdd(&residual[3],atomicLoad(&groupCount));}
 workgroupBarrier();
 let at=4u+${GI_WORLD_CARD_RESIDUAL_WORDS}u*(groupBase+offset);
 if pending&&at+4u<arrayLength(&residual){
   atomicStore(&residual[at],lane);atomicStore(&residual[at+1u],card.ordinal);
   atomicStore(&residual[at+2u],bitcast<u32>(card.bounds.x));atomicStore(&residual[at+3u],bitcast<u32>(card.bounds.y));
   atomicStore(&residual[at+4u],card.triangle);
 }
}
@compute @workgroup_size(1) fn finish_world_cards(){
 let count=atomicLoad(&residual[3]);
 atomicStore(&residual[0],(count+63u)/64u);atomicStore(&residual[1],1u);atomicStore(&residual[2],1u);
}
`;}
