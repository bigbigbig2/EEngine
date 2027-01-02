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
import { GI_SECONDARY_EXTENDED_BRDF_WGSL } from "../gi/gi_secondary_extended.js";
import { GI_DIELECTRIC_TRANSPORT_WGSL } from "../gi/gi_dielectric_transport.js";
import { LIGHTING_BRDF_TYPES_WGSL, LIGHTING_BRDF_MATH_WGSL } from "../lighting_brdf.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "../native/native_environment_sample.js";
import { atmosphereUniformSunWgsl } from "../atmosphere/runtime.js";
import { PRIMARY_VISIBILITY_INCIDENT_WGSL } from "./primary_visibility.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";
import { SHARED_WORLD_SUN_VISIBILITY_WGSL } from "../lighting/world_sun_visibility.js";
import { INCIDENT_BRDF_CONSTANTS_WGSL,INCIDENT_SOURCE_BRDF_WGSL } from "./incident_source_math.js";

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
  base: vec4f, // actual emission/escape; w = 0 unknown, 1 resolves now, 2 requires visibility, 3 known partial now
  direct: vec4f, // unoccluded, discrete source-PDF compensated reflected radiance
}
fn endpoint_finite(v:vec3f)->bool {
  return all(v >= vec3f(0.0)) && all(v <= vec3f(3.402823466e38));
}
`;

export function incidentEndpointWgsl(hasExtended=false, physicalSun=false, ordinarySunVisibility=false, dielectric=false): string {
  if(dielectric&&!hasExtended)throw new Error("Actual dielectric endpoint needs its Native tail");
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
${hasExtended?GI_SECONDARY_EXTENDED_BRDF_WGSL:""}
${dielectric?GI_DIELECTRIC_TRANSPORT_WGSL:""}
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
      var rgb=sample_native_environment_atlas_mip(sky,sky_sampler,ray.directionFar.xyz,0u);
      var partial=false;
      // The authored HDR is explicitly residual, and physical sky IBL also
      // excludes the independent analytic disk. Ordinary angular estimates
      // and finite-lobe BSDF paths already account for direct emitters by NEE;
      // only a genuine delta escape owns the analytic emitter intersection.
      if bitcast<f32>(ray.rules.z)==GI_RAY_DELTA_SKY{
        ${physicalSun?`
        if (p.control.w&1u)!=0u&&physical_environment.solar_disabled==0u{
          let radius=physical_environment.sun_angular_radius;
          let sun=normalize(physical_environment.sun_direction_world);
          let chord=ray.directionFar.xyz-sun;let sh=sin(radius*0.5);
          if dot(chord,chord)<=4.0*sh*sh&&radius>0.0&&ep_unit(sun){
            var only=physical_environment;only.moon_intensity=0.0;
            let sr=sin(radius);
            rgb+=atmosphere_sun_irradiance_uniform(ray.originNear.xyz,only)/(3.141592653589793*sr*sr);
          }
        }
        // The detailed physical lunar disc and local nongeometric emitters are
        // not an arbitrary source RGB. Keep represented radiance, mark debt.
        if physical_environment.ground_sun_transmittance.w<=0.5&&physical_environment.moon_intensity>0.0{
          let chord=ray.directionFar.xyz-normalize(physical_environment.moon_direction_world);
          if dot(chord,chord)<=${4*Math.sin(0.00455/2)**2}{partial=true;}
        }
        `:""}
        partial=partial||p.control.y!=0u||directional_lights_iteration_mask(&node)!=0u;
      }
      if endpoint_finite(rgb){states[lane]=IncidentEndpointState(vec4f(rgb,select(1.0,3.0,partial)),vec4f(0.0));}
    }
    return;
  }
  if hit.identity.x!=1u {return;}
  let transparent=(hit.identity.w&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u;
  ${dielectric?"":"if transparent{return;}"}
  let s=materials[lane];
  if s.energy.w==2.0 {
    if transparent{return;}
    states[lane]=ep_done(s.emission.xyz);return;
  }
  if s.energy.w!=1.0 {return;}
  if hit.attributes.geometric.w==0.0 {return;}
  let kind=bitcast<u32>(s.glossy.w);
  if kind>2u && kind!=5u${dielectric?"&&kind!=6u":""} {return;}
  if kind==5u && !${hasExtended ? "true" : "false"} {return;}
  ${dielectric?`
  if transparent!=(kind==6u){return;}
  var dielectricTail:GiSecondaryMaterial;
  if kind==6u{
    if p.control.x+lane>=arrayLength(&materials){return;}
    dielectricTail=materials[p.control.x+lane];
    // A thin glTF interface may evaluate the finite projected response on
    // either side in surrounding vacuum. Solid medium NEE needs actual
    // path interface/Beer state and is not this estimator.
    if dielectricTail.normal.z!=1.0||dielectricTail.normal.y!=0.0||
       !(dielectricTail.diffuse.w>=0.0&&dielectricTail.diffuse.w<=1.0)||
       !(dielectricTail.specular.w>=1.0&&dielectricTail.specular.w<100.0)||
       !endpoint_finite(dielectricTail.diffuse.xyz){return;}
  }`:""}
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
    if !gi_secondary_extended_valid(ext){return;}
    gi_secondary_apply_extended(&material,ext);
  }` : ""}
  let g=SurfaceGeometry(s.normal.xyz,geom,pos,wo);
  if dot(g.geometric_normal,wo)<=0.0 {return;}

  let dir_mask=directional_lights_iteration_mask(&node);
  let n_dir=countOneBits(dir_mask);
  let n_local=p.control.y;
  if n_local>arrayLength(&active_local) {return;}
  ${physicalSun ? `
  let has_sun=(p.control.w&1u)!=0u&&physical_environment.solar_disabled==0u&&any(physical_environment.sun_irradiance>vec3f(0.0));
  let has_moon=physical_environment.ground_sun_transmittance.w<=0.5&&physical_environment.moon_intensity>0.0;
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
    var cr=cos(physical_environment.sun_angular_radius);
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
  var weighted=vec3f(0.0);
  ${dielectric?`if kind==6u{
    let response=dielectric_eval(s,dielectricTail,g,l,1.0,dielectricTail.specular.w,hit.surface.w!=0.0,true);
    if !response.valid{return;}
    weighted=incident.color*response.value*f32(n_sources);
  }else{`:""}
    if dot(g.geometric_normal,l)<=0.0 {states[lane]=ep_done(s.emission.xyz);return;}
    let response=prepare_direct_physical(l,g,material);
    var reflected:ReflectedLight;
    apply_direct_physical(incident.color,response,&reflected);
    weighted=(reflected.diffuse+reflected.specular)*f32(n_sources);
  ${dielectric?"}":""}
  if !endpoint_finite(weighted) {return;}
  if all(weighted==vec3f(0.0)) || !shadow ||
     (hit.identity.w&${GPU_INSTANCE_FLAGS.ReceivesShadow}u)==0u {
    states[lane]=ep_done(s.emission.xyz+weighted);return;
  }
  ${ordinarySunVisibility?`if selected_sun {
    // Same current raster CSM/PCSS physical Sun visibility product as the
    // primary surface pass. For two-sided thin dielectrics, bias toward the
    // sunlit side of the interface so transmitted sunlight does not self-shadow.
    let csm_normal = ${dielectric ? "select(geom, select(-geom, geom, dot(geom, l) >= 0.0), kind == 6u)" : "geom"};
    let visible=world_sun_visibility(pos,csm_normal,normalize(p.sunDirCos.xyz),p.reserved0.y,vec2f(f32(lane&65535u),f32(lane>>16u)),f32(p.control.z));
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
