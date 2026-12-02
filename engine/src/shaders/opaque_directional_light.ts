import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL } from "../gpu/FinalPixelAbi.js";
import { nativeSurfaceSetupWgsl } from "./native/native_surface_frontend.js";
import { PRIMARY_SURFACE_POSITION_WGSL } from "./native/native_resolved_position.js";
import { vsmSamplingWgsl } from "./vsm/vsm_sampling.js";
import { atmosphereRuntimeWgsl } from "./atmosphere/runtime.js";
import { cloudBindingsWgsl } from "./clouds.js";
import type { VsmFilterMode } from "../gpu/GpuVsmFilterAbi.js";
import { LOCAL_LIGHT_TYPES_WGSL } from "../gpu/GpuLocalLightWorkAbi.js";
import { foliageWindConsumerWgsl } from "./foliage/foliage_wind.js";

export const OPAQUE_DIRECTIONAL_VIEW_BYTES = 160;

export function opaqueDirectionalLightWgsl(
  filter: VsmFilterMode,
  clouds: boolean,
  wind = false,
  bendSss = false
): string {
  return /* wgsl */ `
${wind ? foliageWindConsumerWgsl(2, 0, 1, 2) : ""}
${nativeSurfaceSetupWgsl({ wind, viewProjectionExpr: "view.view_projection" })}
${PRIMARY_SURFACE_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL}
struct GpuPrimitiveTypeTable {
  direction: vec3f,
  color: vec3f,
  radius: f32,
  distance: f32,
}
${vsmSamplingWgsl(true, filter)}
${atmosphereRuntimeWgsl()}
${clouds ? cloudBindingsWgsl(1, 21, true) : ""}
struct OpaqueDirectionalView {
  dimensions: vec4u,
  camera: vec4f,
  inverse_view_projection: mat4x4f,
  view_projection: mat4x4f,
}
@group(0) @binding(0) var<uniform> view: OpaqueDirectionalView;
@group(0) @binding(1) var<storage, read> geometry_frame: ViewClusterQueueRead;
@group(0) @binding(2) var<storage, read> source_heap: array<u32>;
@group(0) @binding(4) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var visibility: texture_2d<u32>;
@group(0) @binding(7) var output: texture_storage_2d<rgba16float, write>;
${Array.from({ length: 4 }, (_, index) => `@group(0) @binding(${11 + index}) var<storage, read> product_bank_${index}: array<u32>;`).join("\n")}
@group(1) @binding(8) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(16) var vsm_atlas_sampler: sampler;
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
@group(1) @binding(14) var solar_transmittance: texture_2d<f32>;
@group(1) @binding(20) var solar_sampler: sampler;
${bendSss ? `@group(1) @binding(23) var bend_sss_mask: texture_2d<f32>;` : ""}

struct DirectionalPlaneSetup {
  world_plane: vec4f,
  flags: u32,
  valid: bool,
}

fn opaque_directional_plane(
  decoded: EEngineVisibilityKeyResolveResult,
  instance: EEngineFrameInstanceRecord
) -> DirectionalPlaneSetup {
  var result: DirectionalPlaneSetup;
  result.flags = instance.source.flags;
  if (vsm_constants.identity.z == 0u && (result.flags & ${GPU_INSTANCE_FLAGS.Unlit}u) != 0u) {
    result.valid = true;
    return result;
  }
  let work = geometry_resolve_work(decoded, instance);
  let count = surface_source_load(work);
  if (decoded.local_primitive >= count.y) {
    return result;
  }
  let vertices = surface_source_triangle(decoded.local_primitive);
  if (any(vertices >= vec3u(count.x))) {
    return result;
  }
  let transform = eengine_instance_current_object_to_world(instance.source);
  let position0 = surface_source_vertex_position(vertices.x);
  let position1 = surface_source_vertex_position(vertices.y);
  let position2 = surface_source_vertex_position(vertices.z);
  var p0 = (transform * vec4f(position0, 1.0)).xyz;
  var p1 = (transform * vec4f(position1, 1.0)).xyz;
  var p2 = (transform * vec4f(position2, 1.0)).xyz;
  ${
    wind
      ? `if ((instance.source.flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active()) {
    let has_vc = surface_source_has_vertex_color();
    let wind_bits = eengine_instance_wind_params_bits(instance.source);
    let pivot = transform[3].xyz;
    let bmin = instance.source.bounds_min.xyz;
    let bmax = instance.source.bounds_max.xyz;
    p0 += foliage_wind_displace(position0, surface_source_vertex_normal(vertices.x).xyz, p0, pivot, bmin, bmax, has_vc, select(vec4f(1.0), surface_source_vertex_color(vertices.x), has_vc), wind_bits, false);
    p1 += foliage_wind_displace(position1, surface_source_vertex_normal(vertices.y).xyz, p1, pivot, bmin, bmax, has_vc, select(vec4f(1.0), surface_source_vertex_color(vertices.y), has_vc), wind_bits, false);
    p2 += foliage_wind_displace(position2, surface_source_vertex_normal(vertices.z).xyz, p2, pivot, bmin, bmax, has_vc, select(vec4f(1.0), surface_source_vertex_color(vertices.z), has_vc), wind_bits, false);
  }`
      : ""
  }
  let raw = cross(p1 - p0, p2 - p0);
  let length2 = dot(raw, raw);
  var normal = vec3f(0.0, 0.0, 1.0);
  if (length2 > 1e-20) {
    normal = raw * inverseSqrt(length2);
  }
  result.world_plane = vec4f(normal, -dot(normal, p0));
  result.valid = true;
  return result;
}

var<workgroup> wg_keys: array<vec2u, 64>;
var<workgroup> wg_mixed: atomic<u32>;
var<workgroup> wg_plane: vec4f;
var<workgroup> wg_flags: u32;
var<workgroup> wg_valid: u32;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let pixel = id.xy;
  let in_bounds = all(pixel < view.dimensions.xy);
  let frame_ok = geometry_frame.control.status == 0u;
  var raw_key = EENGINE_VISIBILITY_KEY_EMPTY;
  if (in_bounds && frame_ok) {
    raw_key = textureLoad(visibility, vec2i(pixel), 0).xy;
  }
  wg_keys[lane] = raw_key;
  if (lane == 0u) {
    wg_valid = 0u;
    atomicStore(&wg_mixed, 0u);
  }
  workgroupBarrier();
  if (!in_bounds || !frame_ok || all(raw_key == EENGINE_VISIBILITY_KEY_EMPTY) || any(raw_key != wg_keys[0])) {
    atomicOr(&wg_mixed, 1u);
  }
  workgroupBarrier();
  if (lane == 0u && atomicLoad(&wg_mixed) == 0u) {
    let rep_decoded = eengine_visibility_key_decode(raw_key);
    if (geometry_key_in_range(rep_decoded)) {
      let rep_instance = frame_instances[rep_decoded.instance_slot];
      if (rep_instance.generation == geometry_frame.control.generation) {
        let rep_plane = opaque_directional_plane(rep_decoded, rep_instance);
        if (rep_plane.valid) {
          wg_plane = rep_plane.world_plane;
          wg_flags = rep_plane.flags;
          wg_valid = 1u;
        }
      }
    }
  }
  let tile_broadcast = workgroupUniformLoad(&wg_valid) != 0u;
  if (!in_bounds) {
    return;
  }
  if (!frame_ok || all(raw_key == EENGINE_VISIBILITY_KEY_EMPTY)) {
    textureStore(output, vec2i(pixel), vec4f(0.0, 0.0, 0.0, 1.0));
    return;
  }
  var world_plane = vec4f(0.0);
  var flags = 0u;
  if (tile_broadcast) {
    world_plane = wg_plane;
    flags = wg_flags;
  } else {
    let decoded = eengine_visibility_key_decode(raw_key);
    if (!geometry_key_in_range(decoded)) {
      textureStore(output, vec2i(pixel), vec4f(0.0, 0.0, 0.0, 1.0));
      return;
    }
    let instance = frame_instances[decoded.instance_slot];
    if (instance.generation != geometry_frame.control.generation) {
      textureStore(output, vec2i(pixel), vec4f(0.0, 0.0, 0.0, 1.0));
      return;
    }
    let plane_setup = opaque_directional_plane(decoded, instance);
    if (!plane_setup.valid) {
      textureStore(output, vec2i(pixel), vec4f(0.0, 0.0, 0.0, 1.0));
      return;
    }
    world_plane = plane_setup.world_plane;
    flags = plane_setup.flags;
  }
  if (vsm_constants.identity.z == 0u && (flags & ${GPU_INSTANCE_FLAGS.Unlit}u) != 0u) {
    textureStore(output, vec2i(pixel), vec4f(0.0, 0.0, 0.0, 1.0));
    return;
  }
  let ndc = (vec2f(pixel) + vec2f(0.5)) / vec2f(view.dimensions.xy) * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let base = view.inverse_view_projection * vec4f(ndc, 0.0, 1.0);
  let direction = view.inverse_view_projection[2];
  let denominator = dot(world_plane, direction);
  var position = vec3f(0.0);
  var resolved_fast = false;
  if (denominator != 0.0) {
    let homogeneous = base - direction * (dot(world_plane, base) / denominator);
    if (homogeneous.w != 0.0) {
      let candidate = homogeneous.xyz / homogeneous.w;
      if (winner_finite3(candidate)) {
        position = candidate;
        resolved_fast = true;
      }
    }
  }
  if (!resolved_fast) {
    let decoded = eengine_visibility_key_decode(raw_key);
    let instance = frame_instances[decoded.instance_slot];
    let work = geometry_resolve_work(decoded, instance);
    let fallback_setup = native_geometry_setup(decoded, work, instance);
    let interpolation = winner_interpolate(
      fallback_setup.coefficients,
      vec2f(pixel) + vec2f(0.5),
      vec2f(view.dimensions.xy)
    );
    if ((interpolation.flags & WINNER_VALUE_VALID) == 0u) {
      textureStore(output, vec2i(pixel), vec4f(0.0, 0.0, 0.0, 1.0));
      return;
    }
    position = (fallback_setup.position.p0 * interpolation.weights.x +
      fallback_setup.position.p1 * interpolation.weights.y +
      fallback_setup.position.p2 * interpolation.weights.z).xyz;
  }
  let receives = (flags & ${GPU_INSTANCE_FLAGS.ReceivesShadow}u) != 0u;
  var shadow = 1.0;
  let direct = view.dimensions.w == 0u || view.dimensions.w == 4u;
  if ((direct || vsm_constants.identity.z == 1u) && receives) {
    let raw_face = native_safe_normal(world_plane.xyz, vec3f(0.0, 0.0, 1.0));
    let face = select(raw_face, -raw_face, dot(raw_face, view.camera.xyz - position) < 0.0);
    var incident: GpuPrimitiveTypeTable;
    incident.direction = normalize(native_physical_sun.sun_direction_world);
    incident.color = vec3f(1.0);
    shadow = vsm_sample_directional(position, face, incident, pixel);
    ${bendSss ? `if (vsm_constants.identity.z == 0u) { shadow = min(shadow, textureLoad(bend_sss_mask, vec2i(pixel), 0).r); }` : ""}
  }
  if (vsm_constants.identity.z != 0u) {
    textureStore(output, vec2i(pixel), vec4f(vsm_debug_color(position, receives, shadow), -1.0));
    return;
  }
  var irradiance = vec3f(0.0);
  if (direct && shadow != 0.0) {
    irradiance = atmosphere_sun_irradiance(position, native_physical_sun, solar_transmittance, solar_sampler);
    ${clouds ? "irradiance *= cloud_solar_world(position);" : ""}
  }
  textureStore(output, vec2i(pixel), vec4f(clamp(irradiance, vec3f(-65504.0), vec3f(65504.0)), shadow));
}
`;
}
