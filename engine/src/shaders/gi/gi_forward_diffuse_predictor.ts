import {GI_SCENE_RAY_WGSL,giCompactFactArenaWgsl} from "./gi_scene_query.js";
import {GI_SECONDARY_MATERIAL_WGSL,giCompactMaterialArenaWgsl} from "./gi_scene_material.js";
import {giForwardPathWgsl} from "./gi_forward_incident.js";
import {GI_SECONDARY_NUMERIC_WGSL,GI_SECONDARY_BRDF_WGSL} from "./gi_forward_secondary.js";
import {GI_SURFACE_CACHE_LOOKUP_WGSL} from "./gi_surface_cache.js";
import {GPU_INSTANCE_FLAGS} from "../../gpu/GpuInstanceAbi.js";

/** Current SOURCE-chart predictor, NOT an incident qualification or material
 * replacement. It can only predict a continuation's diffuse outgoing mean.
 * The caller still solves the complete residual with independent roulette and
 * its real inverse probability. In particular raw world tuples may contain
 * recursive approximations and lack the actual incoming medium; the output
 * is not strict Li, and .w is an empirical uncertainty proxy, never a bound.
 * Invalid history means no predictor, not a known-zero physical contribution. */
export function giForwardDiffusePredictorWgsl(dielectric:boolean,medium:boolean,compactHits=true,compactMaterials=true):string{return /* wgsl */`
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${giForwardPathWgsl(dielectric,medium,false)}
${GI_SECONDARY_NUMERIC_WGSL}
${GI_SECONDARY_BRDF_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
@group(0) @binding(0) var<uniform> actual:vec4u;
@group(0) @binding(1) var<uniform> wave:vec4u;
@group(0) @binding(2) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(3) var<storage,read> hits:array<${compactHits?"u32":"GiSceneHit"}>;
${compactHits?giCompactFactArenaWgsl("hits"):""}
@group(0) @binding(4) var<storage,read> exactMaterials:array<${compactMaterials?"u32":"GiSecondaryMaterial"}>;
${compactMaterials?giCompactMaterialArenaWgsl("exactMaterials",false):""}
@group(0) @binding(5) var<storage,read> paths:array<vec4u>;
@group(0) @binding(6) var<storage,read> lanes:array<vec2u>;
@group(0) @binding(7) var<storage,read_write> predictor:array<vec4f>;
const PRED_LUMA:vec3f=vec3f(0.2126,0.7152,0.0722);
struct GuideDonor {irr:vec3f,r:f32,d2:f32,valid:bool}
fn guide_donor(slot:u32,p:vec3f,n:vec3f,h:GiSceneHit,s:GiSecondaryMaterial,cellSize:f32,diffuseLum:f32)->GuideDonor{
 var out:GuideDonor;
 if slot>=GI_SURFACE_CACHE_CAPACITY{return out;}
 let life=atomicLoad(&gi_surface_cache_life[slot]);
 if ((life>>16u)&3u)!=GI_SURFACE_CACHE_STATE_READY||(life&(GI_SURFACE_CACHE_DIRTY_DEBT_BIT|GI_SURFACE_CACHE_STALE_DIRECT))!=0u||
    (life&GI_SC_SOURCE_SUPPORT)==0u || (life&0xffffu)<GI_SURFACE_CACHE_LIFE-16u{return out;}
 if !gi_surface_cache_key_is_live(atomicLoad(&gi_surface_cache_keys[slot])){return out;}
 let b=gi_surface_cache_source_base(slot);
 if b+6u>=arrayLength(&gi_surface_cache_geometry)||wave.z==0u||gi_surface_cache_geometry[b]!=wave.z||
    gi_surface_cache_geometry[b+1u]!=h.identity.y||gi_surface_cache_geometry[b+2u]!=h.identity.z||
    gi_surface_cache_geometry[b+3u]!=h.geometry.x||gi_surface_cache_geometry[b+4u]!=h.geometry.y||
    gi_surface_cache_geometry[b+6u]!=h.geometry.w{return out;}
 // Same immutable instance/material/chart asset. Different adjacent source
 // triangles may predict each other, but only with the local plane support
 // and stronger uncertainty below; this is NOT the exact chart API.
 let samePrimitive=gi_surface_cache_geometry[b+5u]==h.geometry.z;
 let service=gi_sc_service_read(slot);if (service&255u)<8u||((service>>8u)&255u)>4u{return out;}
 let ind=gi_surface_cache_source_incident_raw(slot);if ind.w<4.0{return out;}
 let g=gi_surface_cache_read_geometry(slot);let delta=g.position-p;let d2=dot(delta,delta);
 let span=min(cellSize*0.75,0.5);
 if !fgi_finite_normal(g.normal)||dot(g.normal,n)<0.995||abs(dot(delta,n))>max(0.001,cellSize*0.005)||d2>span*span{return out;}
 let m=gi_surface_cache_read_material(slot);
 // Point vs footprint texture response can differ. Do not use such a
 // donor's low-variance declaration for a different actual material value.
 let albedoDelta=abs(m.albedo-s.diffuse.rgb);
 if any(albedoDelta>0.1*max(s.diffuse.rgb,vec3f(0.05))+vec3f(2.0/255.0)){return out;}
 let stats=gi_surface_cache_read_indirect_stats(slot);
 if !(stats.y>=4.0&&stats.x>=0.0&&stats.z>=0.0&&stats.z<65000.0&&stats.w==0.0){return out;}
 let lum=dot(ind.rgb,PRED_LUMA);
 if !(lum>1.0e-5&&lum<65000.0&&diffuseLum>1.0e-5){return out;}
 // Stats.z is the existing genuine slow per-ray sigma proxy; stats.x is
 // the fast actual tuple luminance, not a second independent truth.
 let relativeSigma=max(0.25,stats.z/lum);
 let drift=abs(stats.x-lum)/lum;
 if relativeSigma>0.60||drift>0.25{return out;}
 let spatial=sqrt(d2)/max(span,1.0e-5);
 let footprintPenalty=max(albedoDelta.r,max(albedoDelta.g,albedoDelta.b))/max(diffuseLum,0.05);
 // Extrapolation uncertainty is deliberately explicit. This is an empirical
 // residual standard-deviation proxy, NOT a measured RGB residual guarantee.
 let spatialPenalty=0.30*spatial+select(0.20,0.0,samePrimitive);
 let sigma2=relativeSigma*relativeSigma+drift*drift+spatialPenalty*spatialPenalty+footprintPenalty*footprintPenalty;
 let r=clamp(sqrt(sigma2/(1.0+relativeSigma*relativeSigma)),0.35,1.0);
 if r>=1.0{return out;}
 return GuideDonor(ind.rgb,r,d2,true);
}
fn guide_lookup(p:vec3f,n:vec3f,h:GiSceneHit,s:GiSecondaryMaterial,diffuseLum:f32)->GuideDonor{
 var best:GuideDonor;
 let distance=length(p-gi_surface_cache_world.referenceCamera.xyz);
 let lod=u32(clamp(floor(log2(max(distance,GI_SURFACE_CACHE_D0)/GI_SURFACE_CACHE_D0)),0.0,4.0));
 let size=GI_SURFACE_CACHE_S0*exp2(f32(lod));let axis=gi_surface_cache_axis(n);let na=axis>>1u;
 // Center exact chart key is the cheapest broad case (all interior points
 // of a large wall/plane share its current cell support). Track actual
 // neighboring source points only if that lookup is absent or unqualified.
 let centered=gi_surface_cache_lookup_existing(p,n);
 if centered.found{let c=guide_donor(centered.slot,p,n,h,s,size,diffuseLum);if c.valid{return c;}}
 let shifted=gi_surface_cache_lookup_existing(p+n*0.001,n);
 if shifted.found&&(!centered.found||shifted.slot!=centered.slot){let c=guide_donor(shifted.slot,p,n,h,s,size,diffuseLum);if c.valid{return c;}}
 // Bounded 2x2 real tangent-cell candidates, the actual closest plane slice
 // (no broad nearest-coordinate fallback through walls/ unrelated instances).
 let coord=p/size;let base=vec3i(floor(coord));let ua=select(0u,1u,na==0u);let va=select(2u,1u,na==2u);
 let uv=vec2i(floor(vec2f(coord[ua],coord[va])-vec2f(0.5)));
 for(var k=0u;k<4u;k++){
  var cell=base;cell[ua]=uv.x+i32(k&1u);cell[va]=uv.y+i32(k>>1u);
  let slot=gi_surface_cache_find_ready_readonly_cell(cell,axis,lod);if slot<0{continue;}
  let cand=guide_donor(u32(slot),p,n,h,s,size,diffuseLum);
  if cand.valid&&(!best.valid||cand.r<best.r||(cand.r==best.r&&cand.d2<best.d2)){best=cand;}
 }
 return best;
}
@compute @workgroup_size(32) fn main(@builtin(global_invocation_id) id:vec3u){
 let job=id.x;if job>=actual.w||job>=wave.y||job>=arrayLength(&lanes){return;}
 let entry=lanes[job];let i=entry.x;let index=entry.y;
 if i>=arrayLength(&predictor){return;}
 predictor[i]=vec4f(0.0);
 if i>=wave.y||index>=wave.y||index>=fgi_path_capacity()||i>=arrayLength(&rays)||
    fgi_state(index).x!=1u||i>=${compactHits?"gi_compact_hit_capacity()":"arrayLength(&hits)"}||
    i>=${compactMaterials?"gi_compact_material_capacity()":"arrayLength(&exactMaterials)"}{return;}
 ${dielectric?`let header=fgi_medium_header(index);if header.x!=0u||header.z!=1u||!(bitcast<f32>(header.w)>0.0){return;}`:""}
 ${medium?`let tag=fgi_sky_source(index).z;if tag!=1.0&&tag!=2.0{return;}`:""}
 let ray=rays[i];let hit=${compactHits?"gi_compact_hit_load(i,gi_compact_hit_capacity(),ray)":"hits[i]"};
 let s=${compactMaterials?"gi_compact_material_load(i)":"exactMaterials[i]"};let kind=bitcast<u32>(s.glossy.w);
 if !sec_supported(hit,s,ray,false,false)||kind>2u||(hit.identity.w&${GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.Unlit}u)!=0u{return;}
 let n=hit.attributes.geometric.xyz;
 if dot(n,s.normal.xyz)<0.995||s.emission.w<0.99||any(s.emission.rgb>vec3f(0.0))||s.diffuse.w<0.0||s.diffuse.w>0.5{return;}
 let noV=dot(s.normal.xyz,-ray.directionFar.xyz);
 let diffLum=dot(s.diffuse.rgb,PRED_LUMA);let glossLum=dot(s.specular.rgb,PRED_LUMA);
 // No sharp/dominant glossy closure. An ordinary weak dielectric coat
 // remains eligible with its real outgoing diffuse transmission factor.
 if noV<0.2||diffLum<=1.0e-4||glossLum>0.33*diffLum||
    (any(s.specular>vec4f(0.0))&&(s.normal.w<0.45||dot(s.glossy.xyz,n)<0.98)){return;}
 let p=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
 if !all(abs(p)<=vec3f(3.402823466e38))||wave.z!=bitcast<u32>(gi_surface_cache_world.sunIrradiance.w){return;}
 let donor=guide_lookup(p,n,hit,s,diffLum);if !donor.valid{return;}
 var diffuse=s.diffuse.rgb;
 if kind==0u&&(s.specular.w>0.0||any(s.specular.rgb>vec3f(0.0))){diffuse*=openpbr_dielectric_diffuse_trans(s.specular.rgb,vec3f(0.0),noV,s.normal.w,false,false,s.specular.w);}
 let c=diffuse*RECIPROCAL_PI*donor.irr;
 if !fgi_rgb_valid(c)||!any(c>vec3f(0.0)){return;}
 // Angular EON/gloss and (when present) unresolved incoming gas are not
 // represented by source irradiance. Widen the uncertainty instead of lying
 // about a measured residual. Current complete path still supplies all of Y.
 let materialPenalty=0.25*s.diffuse.w+0.5*glossLum/max(diffLum,1e-5);
 let r=clamp(donor.r+materialPenalty,${medium?"0.60":"0.35"},1.0);
 if r<1.0{predictor[i]=vec4f(c,r);}
}
`;}
