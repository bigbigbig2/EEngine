import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL, FINAL_PIXEL_DIRECTORY_WGSL } from "../gpu/FinalPixelAbi.js";
import { nativePublicationAccessors } from "../gpu/NativePublicationAbi.js";
import { NATIVE_MATERIAL_RECIPE_FEATURE } from "../material/NativeMaterialRecipe.js";
import { NATIVE_SURFACE_SETUP_WGSL } from "./native_surface_frontend.js";
import { PRIMARY_SURFACE_POSITION_WGSL } from "./native_resolved_position.js";
import { vsmSamplingWgsl } from "./vsm_sampling.js";
import { atmosphereRuntimeWgsl } from "./atmosphere/runtime.js";
import { cloudBindingsWgsl } from "./clouds.js";
import type { VsmFilterMode } from "../gpu/GpuVsmFilterAbi.js";
import { LOCAL_LIGHT_TYPES_WGSL } from "../gpu/GpuLocalLightWorkAbi.js";

export function opaqueDirectionalLightWgsl(filter: VsmFilterMode, clouds: boolean): string {
  return /* wgsl */ `
${NATIVE_SURFACE_SETUP_WGSL}
${PRIMARY_SURFACE_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL}
${FINAL_PIXEL_DIRECTORY_WGSL}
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
}
@group(0) @binding(0) var<uniform> view: OpaqueDirectionalView;
@group(0) @binding(1) var<storage, read> geometry_frame: ViewClusterQueueRead;
@group(0) @binding(2) var<storage, read> source_heap: array<u32>;
@group(0) @binding(4) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var visibility: texture_2d<u32>;
@group(0) @binding(7) var output: texture_storage_2d<rgba32float, write>;
@group(0) @binding(15) var<storage, read> native_publication: array<u32>;
${nativePublicationAccessors("native_publication")}
${Array.from({ length: 4 }, (_, index) => `@group(0) @binding(${11 + index}) var<storage, read> product_bank_${index}: array<u32>;`).join("\n")}
@group(1) @binding(8) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(16) var vsm_atlas_sampler: sampler;
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
@group(1) @binding(14) var solar_transmittance: texture_2d<f32>;
@group(1) @binding(20) var solar_sampler: sampler;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let pixel = id.xy;
  if (any(pixel >= view.dimensions.xy)) { return; }
  textureStore(output, vec2i(pixel), vec4f(0.0, 0.0, 0.0, 1.0));
  if (geometry_frame.control.status != 0u) { return; }
  let decoded = eengine_visibility_key_decode(textureLoad(visibility, vec2i(pixel), 0).xy);
  if (!geometry_key_in_range(decoded)) { return; }
  let instance = frame_instances[decoded.instance_slot];
  if (instance.generation != geometry_frame.control.generation) { return; }
  if (instance.source.material_handle >= native_material_count()) { return; }
  let material = native_material_entry(instance.source.material_handle);
  // Unlit has no Sun consumer. Reject before resident descriptor/triangle work,
  // VSM page queries and atmosphere/cloud sampling; output remains neutral.
  if (material.program_index == 0xffffffffu ||
      (material.recipe.y & ${NATIVE_MATERIAL_RECIPE_FEATURE.Unlit}u) != 0u) { return; }
  let work = geometry_resolve_work(decoded, instance);
  let setup = native_geometry_setup(decoded, work, instance);
  let interpolation = winner_interpolate(setup.coefficients, vec2f(pixel) + vec2f(0.5), vec2f(view.dimensions.xy));
  if ((interpolation.flags & WINNER_VALUE_VALID) == 0u) { return; }
  let position = primary_surface_position(setup.world_plane, view.inverse_view_projection,
    pixel, view.dimensions.xy, setup.position.p0, setup.position.p1, setup.position.p2, setup.coefficients);
  let receives = (setup.flags & ${GPU_INSTANCE_FLAGS.ReceivesShadow}u) != 0u;
  var shadow = 1.0;
  let direct = view.dimensions.w == 0u || view.dimensions.w == 4u;
  if ((direct || vsm_constants.identity.z == 1u) && receives) {
    let raw_face = native_safe_normal(setup.world_plane.xyz, vec3f(0.0, 0.0, 1.0));
    let face = select(raw_face, -raw_face, dot(raw_face, view.camera.xyz - position) < 0.0);
    var incident: GpuPrimitiveTypeTable;
    incident.direction = normalize(native_physical_sun.sun_direction_world);
    incident.color = vec3f(1.0);
    shadow = vsm_sample_directional(position, face, incident, pixel);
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
  textureStore(output, vec2i(pixel), vec4f(irradiance, shadow));
}
`;
}
