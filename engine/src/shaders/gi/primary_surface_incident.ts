import {
  DIRECTIONAL_LIGHT_DESCRIPTOR, POINT_LIGHT_DESCRIPTOR, SPOT_LIGHT_DESCRIPTOR, RECT_AREA_LIGHT_DESCRIPTOR,
  LIGHT_DATABASE_READ_WGSL, LIGHT_FLAG_CASTS_SHADOW, LIGHT_FLAG_SOURCE_SHADOW, LIGHT_FLAG_TWO_SIDED
} from "../../gpu/LightDatabase.js";
import { LOCAL_LIGHT_TYPES_WGSL, localLightConsumerHelpersWgsl } from "../../gpu/GpuLocalLightWorkAbi.js";
import { FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL } from "../../gpu/FinalPixelAbi.js";
import { LOCAL_VSM_LIGHT_HEADER_WORDS } from "../../gpu/GpuLocalVsmAbi.js";
import {
  DEFERRED_OCT_CODEC_WGSL, DEFERRED_RECONSTRUCT_POSITION_WGSL,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW
} from "../deferred_surface_read.js";
import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { atmosphereUniformSunWgsl } from "../atmosphere/runtime.js";
import { ltcGgxWgsl } from "../ltc_ggx.js";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "../surface_occlusion.js";

// The existing analytic LTC horizon integration is independent of the glossy
// LUT. Import its exact production function bodies, not a second rectangle law.
function primaryDiffuseLtcWgsl(): string {
  const ltc = ltcGgxWgsl(false);
  const cap = ltc.indexOf("fn ltc_fast_acos(");
  const tail = ltc.indexOf("// Ultra-compact 7-VGPR packed LTC context", cap);
  const edges = ltc.indexOf("fn ltc_edge_factor_x(", tail);
  const end = ltc.indexOf("// LDS-precomputed diffuse LTC evaluator", edges);
  if (!(cap >= 0 && tail > cap && edges > tail && end > edges)) throw new Error("PrimarySurfaceIncident: shared diffuse LTC source changed");
  return `const LTC_RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;\n${ltc.slice(cap, tail)}\n${ltc.slice(edges, end)}`;
}

/** Current primary receiver, not view-dependent outgoing HDR. The direction
 * integral is E/pi in scene-linear Rec709, including current source visibility
 * and authored receiver micro-aperture, excluding diffuse albedo and emission.
 * RGB is logarithmically encoded for compact HDR; alpha 0 invalid, -1 partial
 * (known contributions only), +1 every possible direct source has support.
 * The packed VSM mask carries the existing primary PCF approximation, not exact
 * direction-resolved finite-emitter visibility. */
export function primarySurfaceIncidentWgsl(physical: boolean): string {
  const localDirectory = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!;
  return /* wgsl */ `
${PACKED_CAMERA_TYPE.wgsl_declaration}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${localDirectory}
${localLightConsumerHelpersWgsl("local_data", "local_light")}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${primaryDiffuseLtcWgsl()}
${physical ? atmosphereUniformSunWgsl() : ""}
struct PrimarySurfaceIncidentParams {
  dims: vec4u, // full width, height, actual GBuffer frame index, source flags
  sun_dir: vec4f,
  sun_irr: vec4f,
}
@group(0) @binding(0) var<uniform> params: PrimarySurfaceIncidentParams;
@group(0) @binding(1) var<uniform> camera: ${PACKED_CAMERA_TYPE.wgsl_ref};
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var rt0_tex: texture_2d<f32>;
@group(0) @binding(4) var rt2_tex: texture_2d<u32>;
@group(0) @binding(5) var local_shadow_mask: texture_2d<u32>;
@group(0) @binding(6) var sun_shadow_mask: texture_2d<f32>;
@group(0) @binding(7) var out_incident: texture_storage_2d<rgba16float, write>;
@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
${physical ? "@group(1) @binding(12) var<uniform> physical_environment: PhysicalEnvironmentParameters;" : ""}
const INCIDENT_INV_PI: f32 = 0.31830988618379067154;
struct PrimaryIncidentAccum { rgb: vec3f, complete: bool }
struct PrimaryReceiver {
  position: vec3f,
  normal: vec3f,
  material_visibility: f32,
  receives_shadow: bool,
  pixel: vec2u,
  local_shadow: vec4u,
  local_mask_current: bool,
}
fn incident_add(acc:ptr<function,PrimaryIncidentAccum>, rgb:vec3f) {
  let sum=(*acc).rgb+rgb;
  if all(rgb>=vec3f(0.0)) && all(sum<=vec3f(3.402823e38)) { (*acc).rgb=sum; }
  else { (*acc).complete=false; }
}
// Shadow id is a VSM channel, not an all-list source ordinal. A source that
// participates in shadows without a current slot is unknown, not visible.
fn primary_local_visibility(receiver:PrimaryReceiver, flags:u32, shadow_id:u32)->f32 {
  if !receiver.receives_shadow || (flags & ${LIGHT_FLAG_CASTS_SHADOW | LIGHT_FLAG_SOURCE_SHADOW}u)==0u { return 1.0; }
  if !receiver.local_mask_current || (flags & ${LIGHT_FLAG_CASTS_SHADOW}u)==0u ||
      shadow_id>=16u || shadow_id>=lighting_ranges.local_shadow_meta.y { return -1.0; }
  let at=lighting_ranges.local_shadow_meta.x+shadow_id*${LOCAL_VSM_LIGHT_HEADER_WORDS}u;
  if at+${LOCAL_VSM_LIGHT_HEADER_WORDS-1}u>=arrayLength(&lighting_directory) { return -1.0; }
  let first_face=lighting_directory[at];
  let faces=lighting_directory[at+1u];
  if faces==0u || first_face>=lighting_ranges.local_shadow_meta.w ||
      faces>lighting_ranges.local_shadow_meta.w-first_face { return -1.0; }
  let word=receiver.local_shadow[shadow_id>>2u];
  return f32((word>>((shadow_id&3u)*8u))&255u)*(1.0/255.0);
}
fn primary_incident_sample(receiver:PrimaryReceiver, color:vec3f, direction:vec3f,
  shadow:f32, weight:f32, acc:ptr<function,PrimaryIncidentAccum>) {
  let ndl=max(dot(receiver.normal,direction),0.0);
  if ndl<=0.0 || !any(color>vec3f(0.0)) { return; }
  if !(shadow>=0.0) { (*acc).complete=false; return; }
  let vis=native_light_visibility(shadow,native_micro_aperture(ndl,receiver.material_visibility));
  incident_add(acc,color*(ndl*vis*weight*INCIDENT_INV_PI));
}
fn primary_sample_stratum(pixel:vec2u, tuple:u32, i:u32)->vec2f {
  // Four unbiased strata over the complete emitter domain. Actual frame
  // identity controls the sample, not a selected/source-center direction.
  let j=authored_light_sample_xi(pixel,params.dims.z,tuple ^ (i*0x9e3779b9u));
  return (vec2f(f32(i&1u),f32(i>>1u))+j)*0.5;
}
fn primary_add_local(receiver:PrimaryReceiver, tuple:u32, acc:ptr<function,PrimaryIncidentAccum>) {
  let kind=tuple>>24u;
  let slot=tuple&0xffffffu;
  if kind==2u {
    let src=${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
    if !any(src.color>vec3f(0.0)) && !authored_rect_needs_sample(src) {return;}
    let d=src.position-receiver.position;
    if (src.flags&${LIGHT_FLAG_TWO_SIDED}u)==0u && dot(-d,src.direction)<=0.0 {return;}
    let cz=dot(d,receiver.normal);
    let span=abs(dot(src.right_half,receiver.normal))+abs(dot(src.up_half,receiver.normal));
    if cz+span<=0.0 {return;}
    let ru=dot(src.right_half,src.right_half);
    let uu=dot(src.up_half,src.up_half);
    if ru<=0.0 || uu<=0.0 {(*acc).complete=false;return;}
    let closest=d-src.right_half*clamp(dot(d,src.right_half)/ru,-1.0,1.0)
      -src.up_half*clamp(dot(d,src.up_half)/uu,-1.0,1.0);
    let dist2=dot(closest,closest);
    var range_window=1.0;
    if src.distance>0.0 && src.distance<1.0e18 {
      let r2=dist2/(src.distance*src.distance);
      if r2>=1.0{return;}
      let w=max(1.0-r2*r2,0.0); range_window=w*w;
    }
    let vis=primary_local_visibility(receiver,src.flags,src.shadow_id);
    if !(vis>=0.0){(*acc).complete=false;return;}
    if authored_rect_needs_sample(src) {
      // Existing finite-area, direction-dependent authored Le and Smooth
      // estimator; no center Le approximation. The current scalar PCF mask
      // does not express direction-dependent visibility across an emitter.
      for(var i=0u;i<4u;i++) {
        let inc=authored_rect_sample_incident(&node,slot,src,receiver.position,primary_sample_stratum(receiver.pixel,tuple,i));
        primary_incident_sample(receiver,inc.color,inc.direction,vis,0.25,acc);
      }
      if receiver.receives_shadow && (src.flags&${LIGHT_FLAG_CASTS_SHADOW | LIGHT_FLAG_SOURCE_SHADOW}u)!=0u && vis>0.0 && vis<1.0 {(*acc).complete=false;}
      return;
    }
    let f=ltc_eval_rect_diff_z(d,src.right_half,src.up_half,receiver.normal,cz,span,
      dot(d,cross(src.right_half,src.up_half))<0.0);
    let closest_dir=select(-src.direction,closest*inverseSqrt(max(dist2,1e-20)),dist2>0.0);
    let shadow=native_light_visibility(vis,native_micro_aperture(dot(receiver.normal,closest_dir),receiver.material_visibility));
    // LTC f is already the cosine-weighted solid angle divided by pi.
    incident_add(acc,src.color*(f*shadow*range_window*light_quadratic_smooth_factor(dist2,src.quadratic_smooth)));
    return;
  }
  if kind==0u {
    let src=${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
    let center=get_point_light_info(src,receiver.position);
    if !any(center.color>vec3f(0.0)) ||
      dot(receiver.normal,src.position-receiver.position)+max(src.radius,0.0)<=0.0 {return;}
    let vis=primary_local_visibility(receiver,src.flags,src.shadow_id);
    if src.radius>0.0 || src.quadratic_smooth>0.0 {
      // Actual finite sphere support can cross the receiver horizon even
      // when its center does not. Do not use a center-NdotL early out.
      if !(vis>=0.0) {(*acc).complete=false;return;}
      for(var i=0u;i<4u;i++) {
        let inc=sample_finite_point_incident(src,receiver.position,primary_sample_stratum(receiver.pixel,tuple,i));
        primary_incident_sample(receiver,inc.color,inc.direction,vis,0.25,acc);
      }
    } else { primary_incident_sample(receiver,center.color,center.direction,vis,1.0,acc); }
    return;
  }
  if kind==1u {
    let src=${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
    if !any(src.color>vec3f(0.0)) ||
      dot(receiver.normal,src.position-receiver.position)+max(src.radius,0.0)<=0.0 {return;}
    let center=get_spot_light_info(src,receiver.position);
    let vis=primary_local_visibility(receiver,src.flags,src.shadow_id);
    if src.radius>0.0 || src.quadratic_smooth>0.0 {
      let dist=length(src.position-receiver.position);
      if src.distance>0.0 && src.distance<1.0e18 && dist>=src.distance+src.radius {return;}
      if !(vis>=0.0) {(*acc).complete=false;return;}
      for(var i=0u;i<4u;i++) {
        let inc=sample_finite_spot_incident(src,receiver.position,primary_sample_stratum(receiver.pixel,tuple,i));
        primary_incident_sample(receiver,inc.color,inc.direction,vis,0.25,acc);
      }
    } else { primary_incident_sample(receiver,center.color,center.direction,vis,1.0,acc); }
    return;
  }
  (*acc).complete=false;
}
// A disk source stores irradiance normal to its axis. Fully above the
// receiver horizon it has exactly the central cosine integral; only the
// geometric horizon crossing needs actual finite-disk integration.
fn primary_add_directional_disk(receiver:PrimaryReceiver, direction:vec3f, irr:vec3f, radius:f32,
  shadow:f32, tuple:u32, acc:ptr<function,PrimaryIncidentAccum>) {
  if !any(irr>vec3f(0.0)) {return;}
  let ndl=dot(receiver.normal,direction);
  let angle=clamp(radius,0.0,1.57079632679);
  let sr=sin(angle);
  if ndl<=-sr {return;}
  if !(shadow>=0.0) {(*acc).complete=false;return;}
  if ndl>=sr || sr<=0.0 {primary_incident_sample(receiver,irr,direction,shadow,1.0,acc);return;}
  // Integrate the actual visible angular disk independently of its projected
  // center. Stable 1-cos(radius) form preserves the finite narrow horizon.
  let q=sr*sr;
  let cr=sqrt(max(1.0-q,0.0));
  let dcos=q/(1.0+cr);
  let up=select(vec3f(0.0,0.0,1.0),vec3f(0.0,1.0,0.0),abs(direction.z)>0.99);
  let tangent=normalize(cross(up,direction));
  let bitangent=cross(direction,tangent);
  for(var i=0u;i<4u;i++) {
    let xi=primary_sample_stratum(receiver.pixel,tuple,i);
    let step=xi.x*dcos;
    let z=1.0-step;
    let r=sqrt(max(step*(2.0-step),0.0));
    let a=6.28318530718*xi.y;
    let wi=direction*z+r*(tangent*cos(a)+bitangent*sin(a));
    // uniform solid-angle weighting: Omega/(pi sin^2(radius))
    primary_incident_sample(receiver,irr,wi,shadow,0.5/(1.0+cr),acc);
  }
}
fn primary_add_solar(receiver:PrimaryReceiver, direction:vec3f, irr:vec3f, radius:f32,
  mask_matches:bool, acc:ptr<function,PrimaryIncidentAccum>) {
  if !any(irr>vec3f(0.0)) {return;}
  let ndl=dot(receiver.normal,direction);
  if ndl<=-sin(clamp(radius,0.0,1.57079632679)){return;}
  var vis=1.0;
  if receiver.receives_shadow && (params.dims.w&8u)!=0u {
    if (params.dims.w&2u)!=0u && mask_matches && all(receiver.pixel<textureDimensions(sun_shadow_mask)) {
      // Actual SunShadow mask R is scalar visibility; GBA are NOT RGB filters.
      vis=textureLoad(sun_shadow_mask,vec2i(receiver.pixel),0).r;
    } else { vis=-1.0; }
  }
  primary_add_directional_disk(receiver,direction,irr,radius,vis,0xffffffffu,acc);
}
@compute @workgroup_size(8,8,1)
fn main(@builtin(global_invocation_id) gid:vec3u) {
  let dims=params.dims.xy;
  let hdim=(dims+vec2u(1u))>>vec2u(1u);
  if any(gid.xy>=hdim){return;}
  let pixel=gid.xy*2u;
  let z=textureLoad(scene_depth,vec2i(pixel),0);
  let rt2=textureLoad(rt2_tex,vec2i(pixel),0).xy;
  if !(z>0.0 && z<=1.0 && deferred_is_valid_pixel(rt2.y,params.dims.z)) {
    textureStore(out_incident,vec2i(gid.xy),vec4f(0.0));return;
  }
  let pos=deferred_reconstruct_position(pixel,dims,z,camera.view_projection_matrix_inverse);
  let view_depth=-(camera.view_matrix*vec4f(pos,1.0)).z;
  if !all(abs(pos)<=vec3f(3.402823e38)) || !(view_depth>0.0) {
    textureStore(out_incident,vec2i(gid.xy),vec4f(0.0));return;
  }
  let n=deferred_oct_decode(unpack2x16snorm(rt2.x));
  let vis=textureLoad(rt0_tex,vec2i(pixel),0).a;
  let mask_current=(params.dims.w&1u)!=0u && all(textureDimensions(local_shadow_mask)==hdim);
  var packed=vec4u(0u);
  if mask_current {packed=textureLoad(local_shadow_mask,vec2i(gid.xy),0);}
  let recv=PrimaryReceiver(pos,n,vis,(rt2.y&${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u)!=0u,pixel,packed,mask_current);
  var sum=PrimaryIncidentAccum(vec3f(0.0),true);
  // Directional records are a different current source population from local
  // cluster/global tuples. They do not own a local VSM channel.
  if (params.dims.w&4u)!=0u {
    var directional=directional_lights_iteration_mask(&node);
    while directional!=0u {
      let slot=countTrailingZeros(directional); directional&=~(1u<<slot);
      let src=${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node,slot);
      let inc=get_directional_light_info(src);
      let shadow=select(1.0,-1.0,recv.receives_shadow && (src.flags&${LIGHT_FLAG_CASTS_SHADOW | LIGHT_FLAG_SOURCE_SHADOW}u)!=0u);
      primary_add_directional_disk(recv,inc.direction,inc.color,inc.radius,shadow,0x03000000u|slot,&sum);
    }
    let local_valid=local_data.abi==1u && local_data.epoch==local_parameters.context.x &&
      local_data.frame==local_parameters.context.y && local_data.frame==params.dims.z &&
      local_data.publication==local_parameters.context.z && local_data.admitted==local_parameters.context.w &&
      all(local_parameters.grid.xy==dims) && (local_data.flags&12u)==0u;
    if local_valid {
      var range=LocalLightLookup(0u,0u);
      if local_data.mode==2u {
        let index=local_light_cluster(pixel,view_depth,local_parameters);
        if index>=lighting_ranges.local_vsm.y || lighting_ranges.local_vsm.x+index*2u+1u>=arrayLength(&lighting_directory) {sum.complete=false;}
        else {range=final_pixel_receiver_lookup(index);}
      } else if local_data.mode!=1u && local_data.admitted!=0u {sum.complete=false;}
      let count=local_light_receiver_count(range.count);
      for(var i=0u;i<count;i++) {primary_add_local(recv,local_light_receiver_tuple(i,range.offset,range.count),&sum);}
    } else {sum.complete=false;}
  } else {sum.complete=false;}
  ${physical ? `
    var solar_env=physical_environment;
    solar_env.moon_intensity=0.0;
    let si=atmosphere_sun_irradiance_uniform(pos,solar_env);
    let sd=normalize(physical_environment.sun_direction_world);
    primary_add_solar(recv,sd,si,0.00465,dot(sd,params.sun_dir.xyz)>0.9999,&sum);
    if physical_environment.moon_intensity>0.0 {
      var lunar_env=physical_environment;
      lunar_env.solar_disabled=1u;
      let mi=atmosphere_sun_irradiance_uniform(pos,lunar_env);
      let md=normalize(physical_environment.moon_direction_world);
      if physical_environment.ground_sun_transmittance.w>0.5 {sum.complete=false;}
      else {primary_add_solar(recv,md,mi,0.00455,dot(md,params.sun_dir.xyz)>0.9999,&sum);}
    }
  ` : `
    primary_add_solar(recv,params.sun_dir.xyz,params.sun_irr.rgb,params.sun_dir.w,true,&sum);
  `}
  textureStore(out_incident,vec2i(gid.xy),vec4f(log2(vec3f(1.0)+sum.rgb),select(-1.0,1.0,sum.complete)));
}
`;
}
