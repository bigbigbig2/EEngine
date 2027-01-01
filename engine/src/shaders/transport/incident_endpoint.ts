import {
  LIGHT_DATABASE_READ_WGSL,
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  POINT_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  LIGHT_FLAG_SOURCE_SHADOW
} from "../../gpu/LightDatabase.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GI_SCENE_RAY_WGSL } from "../gi/gi_scene_query.js";
import { GI_SECONDARY_MATERIAL_WGSL } from "../gi/gi_secondary_material.js";
import { LIGHTING_BRDF_TYPES_WGSL, LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";
import { atmosphereUniformSunWgsl } from "../atmosphere/runtime.js";
import { PRIMARY_VISIBILITY_INCIDENT_WGSL } from "./primary_visibility.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { SHARED_WORLD_SUN_VISIBILITY_WGSL } from "../lighting/sun_shadow_v2.js";

export const INCIDENT_ENDPOINT_PARAMS_BYTES = 80;
export const INCIDENT_ENDPOINT_STATE_BYTES = 32;
export const INCIDENT_ENDPOINT_RESULT_BYTES = 16;
export const INCIDENT_ENDPOINT_WORKGROUP = 64;

/** Actual radiance at a sampled path endpoint; state is distinct from RGB.
 * The source proposal samples one member of the complete current light domain.
 * The selected item's solid-angle estimator already accounts for its source PDF;
 * only the discrete selection probability remains to be compensated here.
 * Extended native material tails follow the actual secondary publication layout:
 * [count primary records][count extension records], not an interleaved stride.
 */
const PARAMS_AND_STATE_WGSL = /* wgsl */ `
struct IncidentEndpointParams {
  control: vec4u, // count, active local tuple count, random frame seed, flags (bit0 physical Sun request)
  sunDirCos: vec4f,
  sunIrradiance: vec4f, // unused for physical Sun; actual atmosphere parameters own the radiometry
  reserved0: vec4f,
  reserved1: vec4f,
}
struct IncidentEndpointState {
  base: vec4f, // actual emission/escape; w = 0 unknown, 1 resolves now, 2 requires visibility
  direct: vec4f, // unoccluded, discrete source-PDF compensated reflected radiance
}
fn endpoint_finite(v:vec3f)->bool {
  return all(v >= vec3f(0.0)) && all(v <= vec3f(3.402823466e38));
}
`;

export const INCIDENT_BRDF_CONSTANTS_WGSL = /* wgsl */ `
const PI: f32 = 3.14159265358979323846;
const RECIPROCAL_PI: f32 = 0.31830988618379067154;
const EPSILON: f32 = 1e-6;
fn saturate(x: f32)->f32 {return clamp(x,0.0,1.0);}
`;

/** Shared exact authored source closure and complete-domain light selection. */
export const INCIDENT_SOURCE_CHOOSE_WGSL=/* wgsl */ `
// Unbiased discrete selection by rejection over the full 32-bit domain. A
// pathological bounded rejection failure is unresolved, never a zero sample.
fn ep_choose(count:u32, seed:u32)->u32 {
  if count==0u {return 0xffffffffu;}
  let threshold=(0u-count)%count;
  var h=seed;
  for(var j=0u;j<8u;j++){
    h=authored_light_hash(h^((j+1u)*0x9e3779b9u));
    if h>=threshold {return h%count;}
  }
  return 0xffffffffu;
}
`;
export const INCIDENT_SOURCE_MATERIAL_WGSL=/* wgsl */ `
fn ep_material(s:GiSecondaryMaterial,kind:u32)->StandardMaterial {
  var m:StandardMaterial;
  m.diffuse=s.diffuse.xyz;
  m.roughness=s.normal.w;
  m.occlusion=s.emission.w;
  m.specularF0=s.specular.xyz;
  m.specularF90=s.specular.w;
  m.energyCompensation=s.energy.xyz;
  m.emissive=s.emission.xyz;
  m.opacity=1.0;
  m.coatRoughness=1.0;
  m.coatNormal=s.normal.xyz;
  m.diffuseRoughness=s.diffuse.w;
  m.f82Tint=vec3f(1.0);
  m.coatTint=vec3f(1.0);
  m.coatIor=1.5;
  m.coatDarkening=1.0;
  m.thinFilmIor=1.3;
  m.fuzzRoughness=0.5;
  m.fuzzColor=vec3f(1.0);
  m.independentKind=select(0u,kind,kind==1u||kind==2u);
  m.independentGlossyNormal=s.glossy.xyz;
  return m;
}
`;

export const INCIDENT_SOURCE_BRDF_WGSL=INCIDENT_SOURCE_CHOOSE_WGSL+INCIDENT_SOURCE_MATERIAL_WGSL;

export function incidentEndpointWgsl(hasExtended=false, physicalSun=false, ordinarySunVisibility=false): string {
  return /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_SECONDARY_MATERIAL_WGSL}
${PARAMS_AND_STATE_WGSL}
${INCIDENT_BRDF_CONSTANTS_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${PRIMARY_VISIBILITY_INCIDENT_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${physicalSun ? atmosphereUniformSunWgsl() : ""}
${ordinarySunVisibility?VSM_SAMPLING_TYPES_WGSL+SHARED_WORLD_SUN_VISIBILITY_WGSL:""}
@group(0) @binding(0) var<uniform> p:IncidentEndpointParams;
@group(0) @binding(1) var<storage,read> rays:array<GiSceneRay>;
@group(0) @binding(2) var<storage,read> hits:array<GiSceneHit>;
@group(0) @binding(3) var<storage,read> materials:array<GiSecondaryMaterial>;
@group(0) @binding(4) var<storage,read> node:array<u32>;
@group(0) @binding(5) var<storage,read> active_local:array<u32>;
@group(0) @binding(6) var<storage,read_write> visibility_rays:array<GiSceneRay>;
@group(0) @binding(7) var<storage,read_write> states:array<IncidentEndpointState>;
@group(0) @binding(8) var sky:texture_2d<f32>;
@group(0) @binding(9) var sky_sampler:sampler;
@group(0) @binding(11) var<storage,read> actual_dispatch:array<u32>;
${physicalSun ? "@group(0) @binding(10) var<uniform> physical_environment:PhysicalEnvironmentParameters;" : ""}
${ordinarySunVisibility?"@group(0) @binding(12) var<uniform> vsm_constants:VsmSamplingConstants; @group(0) @binding(13) var shadow_atlas:texture_depth_2d; @group(0) @binding(14) var shadow_compare_sampler:sampler_comparison;":""}

fn ep_unit(v:vec3f)->bool {
  let d=dot(v,v);
  return d>0.999 && d<1.001;
}
fn ep_no_ray()->GiSceneRay {
  // No consumption is permitted for status 0/1. This sentinel is a degenerate interval.
  return GiSceneRay(vec4f(0.0,0.0,0.0,1.0),vec4f(0.0,1.0,0.0,0.0),vec4u(0u));
}
fn ep_done(rgb:vec3f)->IncidentEndpointState {
  if !endpoint_finite(rgb) { return IncidentEndpointState(vec4f(0.0),vec4f(0.0)); }
  return IncidentEndpointState(vec4f(rgb,1.0),vec4f(0.0));
}

${INCIDENT_SOURCE_BRDF_WGSL}
@compute @workgroup_size(${INCIDENT_ENDPOINT_WORKGROUP})
fn main(@builtin(global_invocation_id) id:vec3u){
  let lane=id.x;
  if lane>=p.control.x {return;}
  states[lane]=IncidentEndpointState(vec4f(0.0),vec4f(0.0));
  visibility_rays[lane]=ep_no_ray();
  // Rounded indirect workgroups clear, but never evaluate, unadmitted lanes.
  if lane>=actual_dispatch[bitcast<u32>(p.reserved0.x)]{return;}
  let ray=rays[lane];
  let hit=hits[lane];
  if !ep_unit(ray.directionFar.xyz) {return;}
  if hit.identity.x==0u {
    // Only the whole physical closest route has an authoritative escape. A
    // finite segment miss, missing subtree, or query-unknown is not sky.
    if (ray.rules.y&15u)==11u {
      states[lane]=ep_done(sample_native_environment_atlas_mip(sky,sky_sampler,ray.directionFar.xyz,0u));
    }
    return;
  }
  if hit.identity.x!=1u || (hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u {return;}
  let s=materials[lane];
  if s.energy.w==2.0 {
    states[lane]=ep_done(s.emission.xyz);return;
  }
  if s.energy.w!=1.0 {return;}
  if hit.attributes.geometric.w==0.0 {return;}
  let kind=bitcast<u32>(s.glossy.w);
  if kind>2u && kind!=5u {return;}
  if kind==5u && !${hasExtended ? "true" : "false"} {return;}
  // A perfect independently authored mirror is a delta-continuation problem,
  // not a valid zero from a continuous direct-light proposal.
  if (kind==1u||kind==2u)&&s.normal.w<=0.0 {return;}
  if !endpoint_finite(s.diffuse.xyz)||!endpoint_finite(s.specular.xyz)||
     !endpoint_finite(s.emission.xyz)||!endpoint_finite(s.energy.xyz)||
     !ep_unit(s.normal.xyz)||!ep_unit(s.glossy.xyz)||
     !(s.normal.w>=0.0&&s.normal.w<=1.0) {return;}

  let pos=ray.originNear.xyz+ray.directionFar.xyz*hit.surface.x;
  let wo=-ray.directionFar.xyz;
  let raw_g=hit.attributes.geometric.xyz;
  if !ep_unit(raw_g) || !all(abs(pos)<vec3f(1.0e20)) {return;}
  let geom=select(raw_g,-raw_g,dot(raw_g,wo)<0.0);
  var material=ep_material(s,kind);
  ${hasExtended ? `if kind==5u {
    let ext=materials[p.control.x+lane];
    if !ep_unit(ext.diffuse.xyz)||!(ext.diffuse.w>=0.0&&ext.diffuse.w<=1.0)||
      !endpoint_finite(ext.specular.xyz)||!(ext.specular.w>=0.002&&ext.specular.w<=1.0)||
      !(ext.normal.w>=0.0&&ext.normal.w<=1.0)||
      !endpoint_finite(ext.glossy.xyz)||!(ext.glossy.w>=1.0&&ext.glossy.w<=2.5)||
      !(ext.emission.x>=0.0&&ext.emission.x<=1.0) {return;}
    material.coatNormal=ext.diffuse.xyz; material.coatFactor=ext.diffuse.w;
    material.coatTint=ext.specular.xyz; material.coatRoughness=ext.specular.w;
    material.anisoTangent=ext.normal.xyz; material.anisotropyStrength=ext.normal.w;
    material.f82Tint=ext.glossy.xyz; material.coatIor=ext.glossy.w;
    material.coatDarkening=ext.emission.x;
  }` : ""}
  let g=SurfaceGeometry(s.normal.xyz,geom,pos,wo);
  if dot(g.geometric_normal,wo)<=0.0 {return;}

  let dir_mask=directional_lights_iteration_mask(&node);
  let n_dir=countOneBits(dir_mask);
  let n_local=p.control.y;
  if n_local>arrayLength(&active_local) {return;}
  ${physicalSun ? `
  let has_sun=(p.control.w&1u)!=0u&&physical_environment.solar_disabled==0u;
  let has_moon=physical_environment.moon_intensity>0.0;
  ` : "let has_sun=false; let has_moon=false;"}
  let celestial=select(0u,1u,has_sun)+select(0u,1u,has_moon);
  let n_sources=n_dir+n_local+celestial;
  if n_sources==0u {states[lane]=ep_done(s.emission.xyz);return;}
  let seed=authored_light_hash(lane^authored_light_hash(p.control.z)^0xf94a2c85u);
  var pick=ep_choose(n_sources,seed);
  if pick>=n_sources {return;}
  let xi=authored_light_sample_xi(vec2u(lane,0x514cd2u),p.control.z,pick);
  var incident:GpuPrimitiveTypeTable;
  var infinite=false;
  var shadow=false;
  ${ordinarySunVisibility?"var selected_sun=false;":""}
  ${physicalSun ? `
  if pick<celestial {
    let is_sun=has_sun&&pick==0u;
    ${ordinarySunVisibility?"selected_sun=is_sun;":""}
    // The reusable atmosphere helper computes both celestial irradiances;
    // isolate exactly the selected source before sampling its own direction.
    var e=physical_environment;
    var axis=normalize(e.sun_direction_world);
    var cr=clamp(p.sunDirCos.w,0.0,1.0);
    if is_sun {e.moon_intensity=0.0;}
    else {
      e.solar_disabled=1u;
      axis=normalize(e.moon_direction_world);
      cr=cos(0.00455);
      if e.ground_sun_transmittance.w>0.5 {return;}
    }
    if !ep_unit(axis) {return;}
    incident=transport_directional_disc(axis,cr,atmosphere_sun_irradiance_uniform(pos,e),xi);
    infinite=true;shadow=true;
  } else {
    pick-=celestial;
  ` : ""}
  if pick<n_dir {
    var remain=dir_mask;
    for(var j=0u;j<pick;j++){remain=remain&(remain-1u);}
    let slot=countTrailingZeros(remain);
    let src=${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
    incident=transport_sample_light(&node,(3u<<24u)|slot,pos,xi);
    infinite=true;
    shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;
  } else {
    let tuple=active_local[pick-n_dir];
    let kind_l=tuple>>24u;
    let slot=tuple&0xffffffu;
    if kind_l==0u {
      let src=${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
      incident=transport_sample_light(&node,tuple,pos,xi);
      shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;
    } else if kind_l==1u {
      let src=${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
      incident=transport_sample_light(&node,tuple,pos,xi);
      shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;
    } else if kind_l==2u {
      let src=${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
      incident=transport_sample_light(&node,tuple,pos,xi);
      shadow=(src.flags&${LIGHT_FLAG_SOURCE_SHADOW}u)!=0u;
    } else {return;}
  }
  ${physicalSun ? "}" : ""}
  if !endpoint_finite(incident.color) {return;}
  if all(incident.color==vec3f(0.0)) {states[lane]=ep_done(s.emission.xyz);return;}
  let l=incident.direction;
  if !ep_unit(l) {return;}
  if dot(g.geometric_normal,l)<=0.0 {states[lane]=ep_done(s.emission.xyz);return;}
  let response=prepare_direct_physical(l,g,material);
  var reflected:ReflectedLight;
  apply_direct_physical(incident.color,response,&reflected);
  let weighted=(reflected.diffuse+reflected.specular)*f32(n_sources);
  if !endpoint_finite(weighted) {return;}
  if all(weighted==vec3f(0.0)) || !shadow ||
     (hit.identity.w&${GPU_INSTANCE_FLAGS.ReceivesShadow}u)==0u {
    states[lane]=ep_done(s.emission.xyz+weighted);return;
  }
  ${ordinarySunVisibility?`if selected_sun {
    // Same current raster CSM/PCSS physical Sun visibility product as the
    // ordinary source lighting. Only a genuinely supported atlas footprint
    // may avoid a repeated exact shadow query; other sources and the true
    // high-frequency/Glass endpoint variant keep their physical query.
    let visible=world_sun_visibility(pos,geom,normalize(p.sunDirCos.xyz),p.reserved0.y,vec2f(f32(lane&65535u),f32(lane>>16u)),f32(p.control.z));
    if visible.y==1.0 {states[lane]=ep_done(s.emission.xyz+weighted*visible.x);return;}
  }`:""}
  // Only a numerical open interval at the sampled source; no broad geometric
  // offset that can remove real thin near-field blockers.
  let near_t=0.0001;
  let far_t=select(incident.distance-near_t,1.0e20,infinite);
  if !(far_t>near_t) {return;}
  visibility_rays[lane]=GiSceneRay(vec4f(pos,near_t),vec4f(l,far_t),
    vec4u(0u,select(9u,11u,infinite),bitcast<u32>(-1.0),0u));
  states[lane]=IncidentEndpointState(vec4f(s.emission.xyz,2.0),vec4f(weighted,0.0));
}
`;
}
