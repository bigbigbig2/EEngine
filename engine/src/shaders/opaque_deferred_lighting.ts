/**
 * Wave 1 G-Buffer-First Compact Deferred Lighting Shaders.
 *
 * Splits opaque shading into high-occupancy stages separated by ContactAO / GI / BendSSS:
 *   - Pass 1 (`NativeSurface/GBuffer`): VisBuffer + VT + Weather/Foliage -> writes
 *     `deferred_gbuf` (`2 x rgba32uint` 2d-array, Layer 0 = 16 B/px fast path, Layer 1 sparse)
 *     using the single shared codec in `deferred_surface_read.ts` (Wave 2 swaps to Split MRT).
 *   - Pass 2A (`opaqueDeferredLocalLightWgsl`): Clustered Local Lights + Hardware LTC Texture LUT +
 *     Hardware Local VSM Compare -> writes 8 B/px `rgba16float` `local_direct`.
 *   - Pass 2B (`opaqueDeferredEnvGiWgsl`): Physical Sun Direct (+ conditional Sun VSM, Cloud BSM,
 *     Sun BendSSS — retiring `OpaqueDirectionalLightPass`) + GI + IBL + 4-tap depth-weighted
 *     bilateral half-res ContactAO upsample + Clearcoat/SSS + SSSR receiver + HDR/temporal write.
 */
import type { OpaqueDeferredLightingDescriptorProfile } from "../gpu/AppearanceProgramRegistry.js";
import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import {
  FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL,
  FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL
} from "../gpu/FinalPixelAbi.js";
import { XE_GTAO_DIRECTIONAL_WGSL } from "../render/ao/XeGtaoDirectionalAbi.js";
import {
  SSSR_ROUGHNESS_ROUTING_WGSL,
  SSSR_WORK_SURFACE_WGSL
} from "../render/reflections/SssrAbi.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "./ambient_occlusion_composition.js";
import {
  DEFERRED_CODEC_WGSL,
  DEFERRED_LOCAL_UNPACK_WGSL,
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_PACK_MRT_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
  DEFERRED_UNPACK_WGSL,
  OPAQUE_DEFERRED_EXT_MASK,
  OPAQUE_DEFERRED_EXT_STRIDE_BYTES,
  OPAQUE_DEFERRED_FAST_STRIDE_BYTES,
  OPAQUE_DEFERRED_FLAG_CANOPY,
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_EMISSIVE,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT,
  OPAQUE_DEFERRED_FLAG_VALID,
  OPAQUE_DEFERRED_RT0_BINDING,
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_BINDING,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_BINDING,
  OPAQUE_DEFERRED_RT2_FORMAT,
  OPAQUE_DEFERRED_RT3_BINDING,
  OPAQUE_DEFERRED_RT3_FORMAT,
  OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES
} from "./deferred_surface_read.js";
import { ENVIRONMENT_BRDF_WGSL } from "./native/native_environment_brdf.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "./native/native_environment_sample.js";
import { nativeLightingCoreWgsl, nativeLocalLighting } from "./native/native_local_lighting.js";
import { nativeSurfacePhysicalSunWgsl } from "./native/native_surface_lighting.js";
import {
  DIRECTIONAL_SPECULAR_AMBIENT_OCCLUSION_WGSL,
  SPECULAR_AMBIENT_OCCLUSION_WGSL
} from "./specular_ambient_occlusion.js";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "./surface_occlusion.js";
import { vsmSamplingWgsl } from "./vsm/vsm_sampling.js";
import { atmosphereRuntimeWgsl } from "./atmosphere/runtime.js";
import {
  LINEAR_REC2020_TO_REC709_WGSL,
  LINEAR_REC709_TO_REC2020_WGSL
} from "./working_color.js";

export {
  OPAQUE_DEFERRED_EXT_MASK,
  OPAQUE_DEFERRED_EXT_STRIDE_BYTES,
  OPAQUE_DEFERRED_FAST_STRIDE_BYTES,
  OPAQUE_DEFERRED_FLAG_CANOPY,
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_EMISSIVE,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT,
  OPAQUE_DEFERRED_FLAG_VALID,
  OPAQUE_DEFERRED_RT0_BINDING,
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_BINDING,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_BINDING,
  OPAQUE_DEFERRED_RT2_FORMAT,
  OPAQUE_DEFERRED_RT3_BINDING,
  OPAQUE_DEFERRED_RT3_FORMAT,
  OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES
};

/** 8 B/px rgba16float hardware FP16 local direct radiance texture stride (0 B when no local lights). */
export const OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES = 8;
/** Local contact shadow texture array binding inside Group 1 (shared with NativeSurface). */
const DEFERRED_LOCAL_CONTACT_SHADOW_BINDING = 26;
/** Sun BendSSS screen-space shadow mask binding inside Group 1 (reuses retired opaque_directional slot 13). */
export const DEFERRED_SUN_BEND_SSS_BINDING = 13;

const DEFERRED_SETTINGS_AND_VIEW_WGSL = /* wgsl */ `
struct NativeSurfaceSettings {
  source: vec4u,
  source_payload: vec4u,
  dimensions: vec4u,
  camera_position_exposure: vec4f,
  view_matrix: mat4x4f,
  background: vec4f,
  inverse_view_projection: mat4x4f,
  view_projection: mat4x4f,
}

struct NativeShadingView {
  width: u32,
  height: u32,
  frame_index: u32,
  lighting_mode: u32,
}

fn native_safe_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let length2 = dot(value, value);
  if (length2 > 1e-20) {
    return value * inverseSqrt(length2);
  }
  return fallback;
}
`;

/** Emitted into Pass 1 (NativeSurface deferred material bins) to write Split Unified MRT (RT0/RT1/RT2[/RT3]). */
export const OPAQUE_DEFERRED_PACK_WGSL = /* wgsl */ `
${DEFERRED_PACK_MRT_WGSL}

fn deferred_surface_write(
  pixel: vec2u,
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  base_radiance: vec3f,
  canopy_atten: f32,
  seed_meta: u32,
  receives_shadow: bool
) {
  let packed = deferred_pack_mrt(
    material,
    mapped_normal,
    geometry_normal,
    base_radiance,
    canopy_atten,
    seed_meta,
    receives_shadow,
    shading_view.frame_index
  );
  textureStore(deferred_rt0, vec2i(pixel), packed.rt0);
  textureStore(deferred_rt1, vec2i(pixel), packed.rt1);
  textureStore(deferred_rt2, vec2i(pixel), vec4u(packed.rt2, 0u, 0u));
  if (packed.has_ext && all(pixel < textureDimensions(deferred_rt3))) {
    textureStore(deferred_rt3, vec2i(pixel), packed.rt3);
  }
}
`;

function deferredLocalOcclusionFunctionWgsl(aoMode: "off" | "scalar" | "directional"): string {
  if (aoMode === "off") {
    return /* wgsl */ `
fn native_surface_occlusion(pixel: vec2u, dims: vec2u, reverse_z: f32, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  return NativeSurfaceOcclusion(1.0, material_visibility, material_visibility, normal, normal);
}
`;
  }
  if (aoMode === "scalar") {
    return /* wgsl */ `
@group(1) @binding(11) var ambient_occlusion: texture_2d<f32>;
fn native_surface_occlusion(pixel: vec2u, dims: vec2u, reverse_z: f32, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  let ao_dims = textureDimensions(ambient_occlusion, 0);
  let scaled = vec2i((vec2f(pixel) + vec2f(0.5)) * (vec2f(ao_dims) / max(vec2f(dims), vec2f(1.0))));
  let at = clamp(scaled, vec2i(0), vec2i(ao_dims) - vec2i(1));
  let visibility = textureLoad(ambient_occlusion, at, 0).x;
  return NativeSurfaceOcclusion(visibility, material_visibility, min(visibility, material_visibility), normal, normal);
}
`;
  }
  return /* wgsl */ `
@group(1) @binding(11) var ambient_occlusion: texture_2d<u32>;
fn native_surface_occlusion(pixel: vec2u, dims: vec2u, reverse_z: f32, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  let ao_dims = textureDimensions(ambient_occlusion, 0);
  let scaled = vec2i((vec2f(pixel) + vec2f(0.5)) * (vec2f(ao_dims) / max(vec2f(dims), vec2f(1.0))));
  let at = clamp(scaled, vec2i(0), vec2i(ao_dims) - vec2i(1));
  let decoded = xe_decode_directional(textureLoad(ambient_occlusion, at, 0).x);
  var bent_normal = normal;
  if (decoded.w < 1.0) {
    let camera_bent = vec3f(decoded.xy, -decoded.z);
    let rotation = mat3x3f(settings.view_matrix[0].xyz, settings.view_matrix[1].xyz, settings.view_matrix[2].xyz);
    bent_normal = native_safe_normal(transpose(rotation) * camera_bent, normal);
  }
  return NativeSurfaceOcclusion(decoded.w, material_visibility, min(decoded.w, material_visibility), bent_normal, normal);
}
`;
}

/**
 * Pass 2B AO consumer with inline 4-tap depth-weighted bilateral upsample for half-res ContactAO
 * (and zero-overhead 1:1 fast path when `ao_dims == dims`, e.g. `reference` mode).
 */
function deferredEnvOcclusionFunctionWgsl(aoMode: "off" | "scalar" | "directional"): string {
  if (aoMode === "off") {
    return /* wgsl */ `
fn native_surface_occlusion(pixel: vec2u, dims: vec2u, reverse_z: f32, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  return NativeSurfaceOcclusion(1.0, material_visibility, material_visibility, normal, normal);
}
`;
  }
  if (aoMode === "scalar") {
    return /* wgsl */ `
@group(1) @binding(11) var ambient_occlusion: texture_2d<f32>;
fn native_surface_occlusion(pixel: vec2u, dims: vec2u, reverse_z: f32, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  let ao_dims = textureDimensions(ambient_occlusion, 0);
  if (all(ao_dims == dims)) {
    let visibility = textureLoad(ambient_occlusion, vec2i(pixel), 0).x;
    return NativeSurfaceOcclusion(visibility, material_visibility, min(visibility, material_visibility), normal, normal);
  }
  // ContactAoPass packs [ao, center_reverse_z] into rg16float so 4-tap depth-weighted bilateral
  // upsample touches ONLY 4 coalesced 32-bit texels (0 depth_pyramid reads, L2-resident).
  let half_pos = (vec2f(pixel) + vec2f(0.5)) * (vec2f(ao_dims) / max(vec2f(dims), vec2f(1.0))) - vec2f(0.5);
  let base = vec2i(floor(half_pos));
  let f = clamp(half_pos - vec2f(base), vec2f(0.0), vec2f(1.0));
  let hi = vec2i(ao_dims) - vec2i(1);
  let sw = vec4f(
    (1.0 - f.x) * (1.0 - f.y),
    f.x * (1.0 - f.y),
    (1.0 - f.x) * f.y,
    f.x * f.y
  );
  let c0 = clamp(base, vec2i(0), hi);
  let c1 = clamp(base + vec2i(1, 0), vec2i(0), hi);
  let c2 = clamp(base + vec2i(0, 1), vec2i(0), hi);
  let c3 = clamp(base + vec2i(1, 1), vec2i(0), hi);
  let s0 = textureLoad(ambient_occlusion, c0, 0).xy;
  let s1 = textureLoad(ambient_occlusion, c1, 0).xy;
  let s2 = textureLoad(ambient_occlusion, c2, 0).xy;
  let s3 = textureLoad(ambient_occlusion, c3, 0).xy;
  let r0 = abs(reverse_z - s0.y) / max(max(reverse_z, s0.y), 1.0e-6);
  let r1 = abs(reverse_z - s1.y) / max(max(reverse_z, s1.y), 1.0e-6);
  let r2 = abs(reverse_z - s2.y) / max(max(reverse_z, s2.y), 1.0e-6);
  let r3 = abs(reverse_z - s3.y) / max(max(reverse_z, s3.y), 1.0e-6);
  let w0 = sw.x * select(0.0, 1.0 / (1.0 + (r0 * 20.0) * (r0 * 20.0)), s0.y > 0.0);
  let w1 = sw.y * select(0.0, 1.0 / (1.0 + (r1 * 20.0) * (r1 * 20.0)), s1.y > 0.0);
  let w2 = sw.z * select(0.0, 1.0 / (1.0 + (r2 * 20.0) * (r2 * 20.0)), s2.y > 0.0);
  let w3 = sw.w * select(0.0, 1.0 / (1.0 + (r3 * 20.0) * (r3 * 20.0)), s3.y > 0.0);
  let wsum = w0 + w1 + w2 + w3;
  var visibility = s0.x * sw.x + s1.x * sw.y + s2.x * sw.z + s3.x * sw.w;
  if (wsum > 1.0e-5) {
    visibility = (s0.x * w0 + s1.x * w1 + s2.x * w2 + s3.x * w3) / wsum;
  }
  return NativeSurfaceOcclusion(visibility, material_visibility, min(visibility, material_visibility), normal, normal);
}
`;
  }
  return /* wgsl */ `
@group(1) @binding(11) var ambient_occlusion: texture_2d<u32>;
fn native_surface_occlusion(pixel: vec2u, dims: vec2u, reverse_z: f32, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  let ao_dims = textureDimensions(ambient_occlusion, 0);
  var decoded = vec4f(0.0, 0.0, -1.0, 1.0);
  if (all(ao_dims == dims)) {
    decoded = xe_decode_directional(textureLoad(ambient_occlusion, vec2i(pixel), 0).x);
  } else {
    // Directional ContactAO packs [xe_encode_directional(bent, ao), bitcast<u32>(center_reverse_z)]
    // in rg32uint -> 4 coalesced reads, 0 depth_pyramid texture slot!
    let half_pos = (vec2f(pixel) + vec2f(0.5)) * (vec2f(ao_dims) / max(vec2f(dims), vec2f(1.0))) - vec2f(0.5);
    let base = vec2i(floor(half_pos));
    let f = clamp(half_pos - vec2f(base), vec2f(0.0), vec2f(1.0));
    let hi = vec2i(ao_dims) - vec2i(1);
    let sw = vec4f(
      (1.0 - f.x) * (1.0 - f.y),
      f.x * (1.0 - f.y),
      (1.0 - f.x) * f.y,
      f.x * f.y
    );
    let c0 = clamp(base, vec2i(0), hi);
    let c1 = clamp(base + vec2i(1, 0), vec2i(0), hi);
    let c2 = clamp(base + vec2i(0, 1), vec2i(0), hi);
    let c3 = clamp(base + vec2i(1, 1), vec2i(0), hi);
    let s0 = textureLoad(ambient_occlusion, c0, 0).xy;
    let s1 = textureLoad(ambient_occlusion, c1, 0).xy;
    let s2 = textureLoad(ambient_occlusion, c2, 0).xy;
    let s3 = textureLoad(ambient_occlusion, c3, 0).xy;
    let d0 = xe_decode_directional(s0.x);
    let d1 = xe_decode_directional(s1.x);
    let d2 = xe_decode_directional(s2.x);
    let d3 = xe_decode_directional(s3.x);
    let z0 = bitcast<f32>(s0.y);
    let z1 = bitcast<f32>(s1.y);
    let z2 = bitcast<f32>(s2.y);
    let z3 = bitcast<f32>(s3.y);
    let r0 = abs(reverse_z - z0) / max(max(reverse_z, z0), 1.0e-6);
    let r1 = abs(reverse_z - z1) / max(max(reverse_z, z1), 1.0e-6);
    let r2 = abs(reverse_z - z2) / max(max(reverse_z, z2), 1.0e-6);
    let r3 = abs(reverse_z - z3) / max(max(reverse_z, z3), 1.0e-6);
    let w = vec4f(
      sw.x * select(0.0, 1.0 / (1.0 + (r0 * 20.0) * (r0 * 20.0)), z0 > 0.0),
      sw.y * select(0.0, 1.0 / (1.0 + (r1 * 20.0) * (r1 * 20.0)), z1 > 0.0),
      sw.z * select(0.0, 1.0 / (1.0 + (r2 * 20.0) * (r2 * 20.0)), z2 > 0.0),
      sw.w * select(0.0, 1.0 / (1.0 + (r3 * 20.0) * (r3 * 20.0)), z3 > 0.0)
    );
    let wsum = w.x + w.y + w.z + w.w;
    if (wsum > 1.0e-5) {
      decoded = (d0 * w.x + d1 * w.y + d2 * w.z + d3 * w.w) / wsum;
    } else {
      let nearest = clamp(vec2i(round(half_pos)), vec2i(0), hi);
      decoded = xe_decode_directional(textureLoad(ambient_occlusion, nearest, 0).x);
    }
  }
  var bent_normal = normal;
  if (decoded.w < 1.0) {
    let camera_bent = vec3f(decoded.xy, -decoded.z);
    let rotation = mat3x3f(settings.view_matrix[0].xyz, settings.view_matrix[1].xyz, settings.view_matrix[2].xyz);
    bent_normal = native_safe_normal(transpose(rotation) * camera_bent, normal);
  }
  return NativeSurfaceOcclusion(decoded.w, material_visibility, min(decoded.w, material_visibility), bent_normal, normal);
}
`;
}

/**
 * Pass 2A: Dedicated high-occupancy Clustered Local Lights + Hardware LTC Texture LUT +
 * Hardware Local VSM Compare. Reads 16 B/px Layer 0 (Layer 1 only on coat/foliage pixels) and
 * writes 8 B/px rgba16float local direct radiance.
 */
export function opaqueDeferredLocalLightWgsl(profile: OpaqueDeferredLightingDescriptorProfile): string {
  const localLighting = nativeLocalLighting(true, profile.localShadows, profile.localContactShadows, true);
  const directoryDecl = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!.replace(
    "var<storage, read> lighting_directory",
    "var<storage, read_write> lighting_directory"
  );
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${localLighting.source}
${XE_GTAO_DIRECTIONAL_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_LOCAL_UNPACK_WGSL}

// Group 0: Split Unified MRT G-Buffer (RT0/RT1/RT2/RT3), depth, and 8 B/px FP16 local-direct output
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var deferred_rt3: texture_2d<u32>;

// Group 1: Local lighting, Local VSM, and AO
@group(1) @binding(0) var<storage, read> node: array<u32>;
${localLighting.declarations}
${directoryDecl}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${profile.localShadows ? "@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;" : ""}
${deferredLocalOcclusionFunctionWgsl(profile.ambientOcclusion)}
${profile.localContactShadows ? `@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = id.xy;
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }
  // Coherent scalar early-out when no direct point/spot/authored-directional lights are active (daytime).
  let abi_ok =
    local_data.abi == 1u &&
    local_data.epoch == local_parameters.context.x &&
    local_data.frame == local_parameters.context.y &&
    local_data.frame == shading_view.frame_index &&
    local_parameters.grid.x == shading_view.width &&
    local_parameters.grid.y == shading_view.height &&
    local_data.publication == local_parameters.context.z &&
    local_data.admitted == local_parameters.context.w &&
    (local_data.flags & 12u) == 0u;
  if (abi_ok && local_data.admitted == 0u && directional_lights_iteration_mask(&node) == 0u) {
    textureStore(local_direct_out, vec2i(pixel), vec4f(0.0));
    return;
  }

  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    return;
  }
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
  // Pre-unpack 3D cluster early-out: skip G-Buffer + AO reads completely when the 32x32x24 cluster is empty.
  if (
    abi_ok &&
    local_data.mode == 2u &&
    local_data.global_count == 0u &&
    directional_lights_iteration_mask(&node) == 0u
  ) {
    let pre_range = final_pixel_receiver_lookup(local_light_cluster(pixel, view_depth, local_parameters));
    if (pre_range.count == 0u) {
      textureStore(local_direct_out, vec2i(pixel), vec4f(0.0));
      return;
    }
  }
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
    return;
  }

  let surface = deferred_surface_unpack_local(pixel, rt2);
  let direction = native_safe_normal(settings.camera_position_exposure.xyz - position, surface.mapped_normal);
  let geometry = SurfaceGeometry(surface.mapped_normal, surface.geometry_normal, position, direction);
  let occlusion = native_surface_occlusion(pixel, dims, reverse_z, surface.mapped_normal, surface.material.occlusion);

  let local_direct = shade_standard_material_direct(
    surface.material,
    geometry,
    vec2f(pixel) + vec2f(0.5),
    view_depth,
    occlusion
  ) * surface.canopy_atten;

  textureStore(local_direct_out, vec2i(pixel), vec4f(clamp(local_direct, vec3f(0.0), vec3f(65504.0)), 0.0));
}
`;
}

/**
 * Design §4.2 Contingency (activated on Turing after measured +2.575 ms Pass 2B VGPR spill):
 * Ultra-lean, zero-V5-decode Sun Shadow Pass (`rgba8unorm`, 4 B/px, 0 B / 0.00 ms when Sun VSM
 * is off). Reads ONLY G-Buffer Layer 0 (`geometry_normal`, `receives_shadow`, `frame_tag`) and
 * `scene_depth` to evaluate Castano 13-tap Sun VSM + optional Sun BendSSS at full Turing occupancy
 * (< 32 VGPRs), isolating Pass 2B from VSM register pressure while preserving lossless VSM debug.
 */
export function opaqueDeferredSunShadowWgsl(
  vsmFilter: "point" | "stable-pcf" | "soft-pcss",
  bendSss: boolean
): string {
  const vsmDirectoryWgsl = /* wgsl */ `
${FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL}
fn final_pixel_vsm_descriptor_count() -> u32 {
  return lighting_ranges.local_vsm.w;
}
fn final_pixel_vsm_descriptor(index: u32) -> VsmSamplingDescriptor {
  let at = lighting_ranges.local_vsm.z + index * 4u;
  if (index >= lighting_ranges.local_vsm.w || at + 3u >= arrayLength(&lighting_directory)) {
    return VsmSamplingDescriptor(0u, 0u, VSM_QUERY_MISSING, 0u);
  }
  return VsmSamplingDescriptor(lighting_directory[at], lighting_directory[at + 1u],
    lighting_directory[at + 2u], lighting_directory[at + 3u]);
}
`;
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
struct GpuPrimitiveTypeTable {
  direction: vec3f,
  color: vec3f,
  radius: f32,
  distance: f32,
}
${vsmDirectoryWgsl}
${vsmSamplingWgsl(true, vsmFilter)}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${atmosphereRuntimeWgsl().split("fn atmosphere_sqrt_safe")[0]}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var sun_shadow_out: texture_storage_2d<rgba8unorm, write>;

@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(8) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
${bendSss ? `@group(1) @binding(${DEFERRED_SUN_BEND_SSS_BINDING}) var bend_sss_mask: texture_2d<f32>;` : ""}
@group(1) @binding(16) var vsm_atlas_sampler: sampler;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = id.xy;
  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }

  let lighting_mode = shading_view.lighting_mode;
  let direct_enabled = (lighting_mode == 0u) || (lighting_mode == 4u);
  let vsm_debug_mode = vsm_constants.identity.z != 0u;
  let sun_active = (native_physical_sun.solar_disabled == 0u) &&
    any(native_physical_sun.sun_irradiance > vec3f(0.0)) &&
    (native_physical_sun.sun_direction_world.y > -0.15);
  let moon_active = (native_physical_sun.moon_intensity > 0.0) &&
    (native_physical_sun.moon_direction_world.y > -0.15);

  if (!((direct_enabled && (sun_active || moon_active)) || vsm_debug_mode)) {
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(1.0, 0.0, 0.0, 0.0));
    return;
  }

  let receives_shadow = (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  var sun_shadow = 1.0;
  if ((direct_enabled || vsm_constants.identity.z == 1u) && receives_shadow && (vsm_debug_mode || vsm_constants.depth_range.w != 0.0)) {
    let geometry_normal = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
    let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - position, geometry_normal);
    let sun_face = select(geometry_normal, -geometry_normal, dot(geometry_normal, view_dir) < 0.0);
    var incident: GpuPrimitiveTypeTable;
    incident.direction = normalize(native_physical_sun.sun_direction_world);
    incident.color = vec3f(1.0);
    sun_shadow = vsm_sample_directional(position, sun_face, incident, pixel);
  }
  ${bendSss ? `if (!vsm_debug_mode && receives_shadow) { sun_shadow = min(sun_shadow, textureLoad(bend_sss_mask, vec2i(pixel), 0).r); }` : ""}
  if (vsm_debug_mode) {
    let dbg = clamp(vsm_debug_color(position, receives_shadow, sun_shadow), vec3f(0.0), vec3f(1.0));
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(dbg, 1.0));
  } else {
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(saturate(sun_shadow), 0.0, 0.0, 0.0));
  }
}
`;
}

/**
 * Pass 2B: Dedicated high-occupancy Physical Sun Direct (consuming precomputed Sun Shadow Mask
 * when Sun VSM is active — zero VSM VGPR pressure inside Pass 2B) + GI + IBL + 4-tap bilateral
 * ContactAO + SSSR Resolve.
 */
export function opaqueDeferredEnvGiWgsl(
  profile: OpaqueDeferredLightingDescriptorProfile,
  giDiffuseWgsl: string,
  useF16 = false
): string {
  const gi = profile.globalIllumination;
  const reflections = profile.reflections !== "off";
  const hasCoatSssr = profile.reflections === "base-coat";
  const sunShadows = profile.physicalSun && profile.sunShadows === true;
  const clouds = profile.physicalSun && profile.clouds === true;
  const bendSss = profile.physicalSun && !sunShadows && profile.bendSss === true;

  return /* wgsl */ `${useF16 ? "enable f16;\n" : ""}
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${nativeLightingCoreWgsl()}
${profile.physicalSun ? nativeSurfacePhysicalSunWgsl(sunShadows || bendSss, clouds, false, true) : ""}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${ENVIRONMENT_BRDF_WGSL}
${SPECULAR_AMBIENT_OCCLUSION_WGSL}
${profile.ambientOcclusion === "directional" ? DIRECTIONAL_SPECULAR_AMBIENT_OCCLUSION_WGSL : ""}
${XE_GTAO_DIRECTIONAL_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${NATIVE_DIFFUSE_AO_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${reflections ? LINEAR_REC2020_TO_REC709_WGSL : ""}
${DEFERRED_UNPACK_WGSL}

// Group 0: Split Unified MRT G-Buffer (RT0/RT1/RT2/RT3), depth, HDR, temporal response, optional inline Reflections, local direct
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var temporal_response: texture_storage_2d<rgba8unorm, write>;
${
  reflections
    ? /* wgsl */ `struct DeferredReflectionParams {
  settings: vec4f,    // x = max_alpha, y = strength, z = work_w, w = work_h
  layout_info: vec4u, // x = allow_coat, y = rate, z = work_w_u, w = work_h_u
}
${SSSR_ROUGHNESS_ROUTING_WGSL}
${SSSR_WORK_SURFACE_WGSL.replace(DEFERRED_OCT_CODEC_WGSL, "")}
@group(0) @binding(5) var refl_resolved: texture_2d<f32>;
@group(0) @binding(6) var<uniform> deferred_refl: DeferredReflectionParams;
@group(0) @binding(11) var<storage, read> refl_work_surface: array<SssrWorkSurface>;

fn deferred_sample_reflection(
  pixel: vec2u,
  reverse_z: f32,
  target_normal: vec3f,
  target_lobe: u32
) -> vec4f {
  let work_dims = deferred_refl.layout_info.zw;
  if (work_dims.x == 0u || work_dims.y == 0u) {
    return vec4f(0.0);
  }
  let rate_f = f32(max(deferred_refl.layout_info.y, 1u));
  let work_pos = (vec2f(pixel) + vec2f(0.5)) / rate_f - vec2f(0.5);
  let base = vec2i(floor(work_pos));
  let frac = clamp(work_pos - vec2f(base), vec2f(0.0), vec2f(1.0));
  let hi = vec2i(work_dims) - vec2i(1);
  let sw = array<f32, 4>(
    (1.0 - frac.x) * (1.0 - frac.y),
    frac.x * (1.0 - frac.y),
    (1.0 - frac.x) * frac.y,
    frac.x * frac.y
  );
  var accum = vec4f(0.0);
  var wsum = 0.0;
  for (var t = 0u; t < 4u; t++) {
    let coord = clamp(base + vec2i(i32(t & 1u), i32(t >> 1u)), vec2i(0), hi);
    let ws = refl_work_surface[u32(coord.y) * work_dims.x + u32(coord.x)];
    if (!sssr_work_eligible(ws) || sssr_work_lobe(ws) != target_lobe || !(ws.z > 0.0)) {
      continue;
    }
    let rel_z = abs(reverse_z - ws.z) / max(max(reverse_z, ws.z), 1.0e-6);
    if (rel_z > 0.08) {
      continue;
    }
    let n_dot = dot(sssr_work_normal(ws), target_normal);
    if (n_dot < 0.75) {
      continue;
    }
    let w = sw[t] * (1.0 / (1.0 + (rel_z * 25.0) * (rel_z * 25.0))) * pow(max(n_dot, 0.0), 8.0);
    accum += textureLoad(refl_resolved, coord, 0) * w;
    wsum += w;
  }
  if (wsum > 1.0e-5) {
    return accum / wsum;
  }
  return vec4f(0.0);
}`
    : ""
}
@group(0) @binding(7) var local_direct_in: texture_2d<f32>;
@group(0) @binding(8) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(9) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(10) var deferred_rt3: texture_2d<u32>;

// Group 1: Environment IBL, 1-tap Sun Shadow Mask (or BendSSS), ContactAO, and GI SH-L1 (zero VSM/Oct VGPRs)
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(7) var environment_dfg: texture_2d<f32>;
${deferredEnvOcclusionFunctionWgsl(profile.ambientOcclusion)}
${
  sunShadows
    ? `@group(1) @binding(${DEFERRED_SUN_BEND_SSS_BINDING}) var sun_shadow_mask: texture_2d<f32>;`
    : bendSss
      ? `@group(1) @binding(${DEFERRED_SUN_BEND_SSS_BINDING}) var bend_sss_mask: texture_2d<f32>;`
      : ""
}
@group(1) @binding(15) var environment_sampler: sampler;
${gi ? giDiffuseWgsl : ""}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = id.xy;
  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    textureStore(temporal_response, vec2i(pixel), vec4f(0.0, 1.0, 0.0, 0.0));
    return;
  }
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
    // Valid-depth pixels absent from deferred RT2 belong to direct/unlit Pass 1 bins. Preserve them!
    return;
  }

  let surface = deferred_surface_unpack_at(pixel, rt2);
  let material = surface.material;
  let normal = surface.mapped_normal;
  let geometry_normal = surface.geometry_normal;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
  let direction = native_safe_normal(settings.camera_position_exposure.xyz - position, normal);
  let geometry = SurfaceGeometry(normal, geometry_normal, position, direction);
  let occlusion = native_surface_occlusion(pixel, dims, reverse_z, normal, material.occlusion);
  let lighting_mode = shading_view.lighting_mode;

  var direct = surface.base_radiance;
  if (lighting_mode == 0u || lighting_mode == 4u) {
    let local_dims = textureDimensions(local_direct_in);
    if (all(local_dims == dims)) {
      direct += textureLoad(local_direct_in, vec2i(pixel), 0).rgb;
    }
  }
  ${
    profile.physicalSun
      ? /* wgsl */ `
  var vsm_debug_active = false;
  var vsm_debug_rgb = vec3f(0.0);
  {
    let direct_enabled = (lighting_mode == 0u) || (lighting_mode == 4u);
    let sun_active = (native_physical_sun.solar_disabled == 0u) &&
      any(native_physical_sun.sun_irradiance > vec3f(0.0)) &&
      (native_physical_sun.sun_direction_world.y > -0.15);
    let moon_active = (native_physical_sun.moon_intensity > 0.0) &&
      (native_physical_sun.moon_direction_world.y > -0.15);
    let sun_dir = normalize(native_physical_sun.sun_direction_world);
    var sun_shadow = 1.0;
    ${
      sunShadows
        ? `let shadow_sample = textureLoad(sun_shadow_mask, vec2i(pixel), 0);
    if (shadow_sample.a > 0.5) {
      vsm_debug_active = true;
      vsm_debug_rgb = shadow_sample.rgb;
    } else if (direct_enabled && (sun_active || moon_active)) {
      sun_shadow = shadow_sample.r;
      let sun_response = prepare_direct_physical(sun_dir, geometry, material);
      if (direct_physical_can_contribute(sun_response)) {
        let micro_vis = native_micro_visibility(sun_dir, occlusion);
        let sun_vis = native_light_visibility(sun_shadow, micro_vis);
        let sun_flags = select(0u, ${GPU_INSTANCE_FLAGS.ReceivesShadow}u, surface.receives_shadow);
        direct += native_surface_physical_sun(sun_response, position, sun_flags, sun_vis) * surface.canopy_atten;
      }
    }`
        : `if (direct_enabled && (sun_active || moon_active)) {
      ${bendSss ? `if (surface.receives_shadow) { sun_shadow = min(sun_shadow, textureLoad(bend_sss_mask, vec2i(pixel), 0).r); }` : ""}
      let sun_response = prepare_direct_physical(sun_dir, geometry, material);
      if (direct_physical_can_contribute(sun_response)) {
        let micro_vis = native_micro_visibility(sun_dir, occlusion);
        let sun_vis = native_light_visibility(sun_shadow, micro_vis);
        let sun_flags = select(0u, ${GPU_INSTANCE_FLAGS.ReceivesShadow}u, surface.receives_shadow);
        direct += native_surface_physical_sun(sun_response, position, sun_flags, sun_vis) * surface.canopy_atten;
      }
    }`
    }
  }`
      : ""
  }

  var env = vec3f(0.0);
  var gi_reactive_val = 0.0;
  if (lighting_mode != 1u && lighting_mode != 4u && lighting_mode != 5u && lighting_mode != 8u) {
    let ao = occlusion.effective_visibility;
    let n_dot_v = saturate(dot(normal, direction));
    let reflection = reflect(-direction, normal);
    let dfg = sample_environment_dfg(environment_dfg, environment_sampler, n_dot_v, material.roughness);
    let base_specular_ao = ${profile.ambientOcclusion === "directional" ? "eengine_specular_ao_cones(reflection, occlusion.bent_normal, ao, material.roughness)" : "eengine_specular_ao_lagarde(dot(normal, direction), ao, material.roughness)"};

    ${
      gi
        ? `let gi_probe = native_gi_sample(pixel, view_depth, geometry_normal);
    let gi_sky = f32(gi_probe.visibility.r);
    let gi_far_fade = smoothstep(34.0, 40.0, view_depth);
    let gi_weight = gi_probe.valid * (1.0 - gi_far_fade);
    let gi_far_sky = select(1.0, max(gi_sky, 0.20), gi_probe.valid > 0.0 && gi_sky < 0.15);
    let gi_fallback_sky = mix(gi_sky, gi_far_sky, gi_far_fade);
    gi_reactive_val = NATIVE_GI_REACTIVE * f32(gi_probe.visibility.g);

    var diffuse = vec3f(0.0);
    if (gi_weight < 0.9999) {
      var diffuse_direction = normal;
      ${
        profile.ambientOcclusion === "directional"
          ? `if (occlusion.screen_visibility < 1.0) {
        diffuse_direction = native_safe_normal(normal + occlusion.bent_normal, normal);
      }`
          : ""
      }
      let irradiance = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, diffuse_direction, 0u);
      let diffuse_ao = native_diffuse_multi_bounce(ao, material.diffuse);
      diffuse = irradiance * material.diffuse * RECIPROCAL_PI * diffuse_ao * gi_fallback_sky;
    }
    if (gi_weight > 0.0) {
      let gi_diffuse_rgb = native_gi_eval_sh_l1(gi_probe, normal);
      let contact_strength = saturate(bitcast<f32>(settings.source_payload.y));
      let gi_contact = select(
        vec3f(1.0),
        mix(vec3f(1.0), native_diffuse_multi_bounce(occlusion.screen_visibility, material.diffuse), contact_strength),
        contact_strength > 0.0
      );
      let gi_diffuse = gi_diffuse_rgb * material.diffuse * occlusion.material_visibility * gi_contact;
      diffuse = select(mix(diffuse, gi_diffuse, gi_weight), gi_diffuse, gi_weight >= 0.9999);
    }

    let gi_spec_conf = smoothstep(0.25, 0.70, saturate(gi_probe.visibility.a));
    let gi_spec_raw_vis = saturate(gi_probe.visibility.r) * select(1.0, gi_spec_conf, gi_probe.valid > 0.0);
    let gi_spec_vis = smoothstep(0.06, 0.30, gi_spec_raw_vis) * gi_spec_raw_vis;
    let base_spec_occ = select(
      gi_spec_vis,
      saturate(pow(n_dot_v + gi_spec_vis, exp2(-16.0 * material.roughness - 1.0)) - 1.0 + gi_spec_vis),
      gi_probe.valid > 0.0
    );
    var environment_radiance = vec3f(0.0);
    if (gi_far_fade > 1.0e-4 || base_spec_occ > 1.0e-4) {
      environment_radiance = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, material.roughness);
    }
    var radiance = environment_radiance * gi_far_sky;
    if (gi_far_fade < 0.9999) {
      if (gi_probe.valid <= 0.0) {
        radiance = mix(environment_radiance * gi_spec_vis, environment_radiance * gi_far_sky, gi_far_fade);
      } else if (base_spec_occ < 0.999) {
        let local_spec = native_gi_eval_sh_l1(gi_probe, reflection);
        radiance = mix(mix(local_spec, environment_radiance, base_spec_occ), environment_radiance * gi_far_sky, gi_far_fade);
      }
    }`
        : `var diffuse_direction = normal;
    ${
      profile.ambientOcclusion === "directional"
        ? `if (occlusion.screen_visibility < 1.0) {
      diffuse_direction = native_safe_normal(normal + occlusion.bent_normal, normal);
    }`
        : ""
    }
    let irradiance = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, diffuse_direction, 0u);
    let diffuse_ao = native_diffuse_multi_bounce(ao, material.diffuse);
    var diffuse = irradiance * material.diffuse * RECIPROCAL_PI * diffuse_ao;
    var radiance = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, material.roughness);`
    }

    var base_attenuation = 1.0;
    var coat_radiance = vec3f(0.0);
    var coat_specular_ao = 1.0;
    var coat_rad_baseline = vec3f(0.0);
    var coat_fresnel_val = 0.0;
    if (material.coatFactor > 0.0) {
      let coat_n_dot_v = dot(material.coatNormal, direction);
      let coat_fresnel = environment_clearcoat_fresnel(coat_n_dot_v, material.coatFactor);
      base_attenuation = 1.0 - coat_fresnel;
      coat_fresnel_val = coat_fresnel;
      let coat_refl = reflect(-direction, material.coatNormal);
      ${
        gi
          ? `let coat_spec_occ = select(
        gi_spec_vis,
        saturate(pow(saturate(coat_n_dot_v) + gi_spec_vis, exp2(-16.0 * material.coatRoughness - 1.0)) - 1.0 + gi_spec_vis),
        gi_probe.valid > 0.0
      );
      var coat_env = vec3f(0.0);
      if (gi_far_fade > 1.0e-4 || coat_spec_occ > 1.0e-4) {
        coat_env = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, material.coatRoughness);
      }
      var coat_rad = coat_env * gi_far_sky;
      if (gi_far_fade < 0.9999) {
        if (gi_probe.valid <= 0.0) {
          coat_rad = mix(coat_env * gi_spec_vis, coat_env * gi_far_sky, gi_far_fade);
        } else if (coat_spec_occ < 0.999) {
          let coat_local = native_gi_eval_sh_l1(gi_probe, coat_refl);
          coat_rad = mix(mix(coat_local, coat_env, coat_spec_occ), coat_env * gi_far_sky, gi_far_fade);
        }
      }
      coat_rad_baseline = coat_rad;`
          : `coat_rad_baseline = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, material.coatRoughness);`
      }
      coat_specular_ao = ${profile.ambientOcclusion === "directional" ? "eengine_specular_ao_cones(coat_refl, occlusion.bent_normal, ao, material.coatRoughness)" : "eengine_specular_ao_lagarde(coat_n_dot_v, ao, material.coatRoughness)"};
    }

    ${
      reflections
        ? `// Wave 3 Option A: inline 4-tap joint-bilateral half-res reflection composite (zero reflection_receivers, zero HDR copy).
    if (lighting_mode != 2u && deferred_refl.settings.y > 0.0) {
      let max_alpha = deferred_refl.settings.x;
      let refl_strength = deferred_refl.settings.y;
      let allow_coat = ${hasCoatSssr ? "deferred_refl.layout_info.x != 0u" : "false"};
      let base_alpha = material.roughness * material.roughness;
      let coat_alpha = material.coatRoughness * material.coatRoughness;
      let select_coat = allow_coat && material.coatFactor > 0.02 && coat_alpha < max_alpha && lighting_mode != 6u;
      let select_base = !select_coat && base_alpha < max_alpha && lighting_mode != 7u;
      let inv_exp = 1.0 / max(settings.camera_position_exposure.w, 1.0e-20);
      if (select_coat) {
        let gather = deferred_sample_reflection(pixel, reverse_z, material.coatNormal, 1u);
        let route_w = sssr_roughness_weight(coat_alpha, max_alpha) * refl_strength;
        let refl_709 = max(eengine_linear_rec2020_to_rec709(gather.rgb) * inv_exp, vec3f(0.0));
        coat_rad_baseline = coat_rad_baseline * (1.0 - saturate(gather.a) * route_w) + refl_709 * route_w;
      } else if (select_base) {
        let gather = deferred_sample_reflection(pixel, reverse_z, normal, 0u);
        let route_w = sssr_roughness_weight(base_alpha, max_alpha) * refl_strength;
        let refl_709 = max(eengine_linear_rec2020_to_rec709(gather.rgb) * inv_exp, vec3f(0.0));
        radiance = radiance * (1.0 - saturate(gather.a) * route_w) + refl_709 * route_w;
      }
    }`
        : ""
    }
    coat_radiance = coat_rad_baseline * coat_fresnel_val;

    if (material.translucencyWeight > 0.0) {
      ${
        gi
          ? `var back_env = vec3f(0.0);
      if (gi_weight < 0.9999) {
        back_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -normal, 0u);
      }
      let back_irradiance = mix(
        back_env * gi_fallback_sky,
        select(vec3f(0.0), native_gi_eval_sh_l1(gi_probe, -normal) * PI, gi_probe.valid > 0.0),
        gi_weight
      );`
          : `let back_irradiance = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -normal, 0u);`
      }
      let back_roughness = saturate(material.roughness + saturate(material.subsurfaceThickness) * 0.5);
      let view_dependent = sample_native_environment_atlas(environment_specular, environment_sampler, -direction, back_roughness);
      let sss_attenuation = (1.0 - saturate(material.subsurfaceThickness)) * (0.5 * RECIPROCAL_PI);
      diffuse += material.translucency * material.translucencyWeight *
        (back_irradiance + view_dependent) * sss_attenuation * occlusion.material_visibility;
    }
    let specular = radiance * environment_dfg_single_scatter(dfg, material.specularF0) * base_specular_ao;
    if (lighting_mode == 2u) {
      env = diffuse * base_attenuation;
    } else if (lighting_mode == 3u) {
      env = specular * base_attenuation + coat_radiance * coat_specular_ao;
    } else if (lighting_mode == 6u) {
      env = specular * base_attenuation;
    } else if (lighting_mode == 7u) {
      env = coat_radiance * coat_specular_ao;
    } else {
      env = (diffuse + specular) * base_attenuation + coat_radiance * coat_specular_ao;
    }
  }

  let color = direct + env;
  var output_radiance = eengine_linear_rec709_to_rec2020(color) * settings.camera_position_exposure.w;
  ${
    profile.physicalSun
      ? `if (vsm_debug_active) {
    output_radiance = eengine_linear_rec709_to_rec2020(vsm_debug_rgb);
  }`
      : ""
  }
  textureStore(hdr, vec2i(pixel), vec4f(output_radiance, 1.0));

  let motion_valid = (surface.seed_meta & 1u) != 0u;
  let cov_code = (surface.seed_meta >> 1u) & 3u;
  let coverage_kind = select(select(0.0, 0.5, cov_code == 1u), 1.0, cov_code >= 2u);
  textureStore(
    temporal_response,
    vec2i(pixel),
    vec4f(clamp(gi_reactive_val, 0.0, 1.0), select(0.0, 1.0, motion_valid), coverage_kind, select(16.0 / 255.0, 0.0, motion_valid))
  );
}
`;
}
