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
import { sssrReceiverWriteWgsl } from "../render/reflections/SssrAbi.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "./ambient_occlusion_composition.js";
import {
  DEFERRED_CODEC_WGSL,
  DEFERRED_LOCAL_UNPACK_WGSL,
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
  DEFERRED_UNPACK_WGSL,
  OPAQUE_DEFERRED_EXT_MASK,
  OPAQUE_DEFERRED_FLAG_CANOPY,
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_EMISSIVE,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT,
  OPAQUE_DEFERRED_FLAG_VALID,
  OPAQUE_DEFERRED_FRAME_TAG_MASK,
  OPAQUE_DEFERRED_FRAME_TAG_SHIFT,
  OPAQUE_DEFERRED_GBUF_LAYERS,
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
import { LINEAR_REC709_TO_REC2020_WGSL } from "./working_color.js";

export {
  OPAQUE_DEFERRED_EXT_MASK,
  OPAQUE_DEFERRED_FLAG_CANOPY,
  OPAQUE_DEFERRED_FLAG_COAT,
  OPAQUE_DEFERRED_FLAG_EMISSIVE,
  OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW,
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT,
  OPAQUE_DEFERRED_FLAG_VALID,
  OPAQUE_DEFERRED_GBUF_LAYERS,
  OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES
};

/** 8 B/px rgba16float hardware FP16 local direct radiance texture stride (0 B when no local lights). */
export const OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES = 8;
/** Group 0 binding slot for the 2D-array G-Buffer inside Pass 1 NativeSurface. */
export const OPAQUE_DEFERRED_SURFACE_BINDING = 10;
/** Local contact shadow texture array binding inside Group 1 (shared with NativeSurface). */
const DEFERRED_LOCAL_CONTACT_SHADOW_BINDING = 26;
/** Spatially-filtered GI screen-probe octahedral radiance atlas binding inside Group 1 (deferred Pass 2B only). */
export const NATIVE_GI_OCT_BINDING = 27;
/** GI screen-probe geometry storage buffer binding inside Group 1 (deferred Pass 2B only). */
export const NATIVE_GI_PROBE_GEOM_BINDING = 28;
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

/** Emitted into Pass 1 (NativeSurface deferred material bins) to write the 2D-array compact G-Buffer. */
export const OPAQUE_DEFERRED_PACK_WGSL = /* wgsl */ `
${DEFERRED_CODEC_WGSL}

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
  let diff_enc = sqrt(clamp(material.diffuse, vec3f(0.0), vec3f(1.0)));
  let f0_enc = sqrt(clamp(material.specularF0, vec3f(0.0), vec3f(1.0)));
  let has_translucency = material.translucencyWeight > 0.0;
  let has_coat = material.coatFactor > 0.0;
  let has_emissive = any(base_radiance > vec3f(1.0e-6));
  let has_canopy = canopy_atten < 0.999;
  let frame_tag = (shading_view.frame_index & ${OPAQUE_DEFERRED_FRAME_TAG_MASK}u) << ${OPAQUE_DEFERRED_FRAME_TAG_SHIFT}u;
  let geom_oct8 = deferred_pack_oct8(geometry_normal);
  let flags = ${OPAQUE_DEFERRED_FLAG_VALID}u |
    frame_tag |
    select(0u, ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u, receives_shadow) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u, has_translucency) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_COAT}u, has_coat) |
    ((seed_meta & 7u) << 3u) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u, has_emissive) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_CANOPY}u, has_canopy) |
    (geom_oct8 << 8u);

  let g0 = vec4u(
    pack4x8unorm(vec4f(diff_enc, clamp(material.occlusion, 0.0, 1.0))),
    pack4x8unorm(vec4f(f0_enc, clamp(material.roughness, 0.04, 1.0))),
    pack2x16snorm(deferred_oct_encode(mapped_normal)),
    flags
  );
  textureStore(deferred_gbuf, vec2i(pixel), 0, g0);

  if ((flags & ${OPAQUE_DEFERRED_EXT_MASK}u) != 0u) {
    let packed_emissive = select(0u, deferred_pack_rgb9e5(base_radiance), has_emissive);
    let sub_thick = clamp(material.subsurfaceThickness, 0.0, 1.0);
    let sub_power_norm = clamp((material.subsurfacePower - 0.5) * (1.0 / 63.5), 0.0, 1.0);
    let ext_y = select(
      pack4x8unorm(vec4f(sub_thick, sub_power_norm, clamp(canopy_atten, 0.0, 1.0), 0.0)),
      pack2x16snorm(deferred_oct_encode(material.coatNormal)),
      has_coat
    );
    let ext_z = pack4x8unorm(vec4f(
      clamp(material.translucency, vec3f(0.0), vec3f(1.0)),
      clamp(material.translucencyWeight, 0.0, 1.0)
    ));
    let ext_w = pack4x8unorm(vec4f(
      clamp(material.coatFactor, 0.0, 1.0),
      clamp(material.coatRoughness, 0.04, 1.0),
      clamp(canopy_atten, 0.0, 1.0),
      sub_thick
    ));
    textureStore(deferred_gbuf, vec2i(pixel), 1, vec4u(packed_emissive, ext_y, ext_z, ext_w));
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
    let pyr_dims = textureDimensions(depth_pyramid, 0);
    let has_pyr = all(pyr_dims == ao_dims);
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
    let d0 = xe_decode_directional(textureLoad(ambient_occlusion, c0, 0).x);
    let d1 = xe_decode_directional(textureLoad(ambient_occlusion, c1, 0).x);
    let d2 = xe_decode_directional(textureLoad(ambient_occlusion, c2, 0).x);
    let d3 = xe_decode_directional(textureLoad(ambient_occlusion, c3, 0).x);
    var w = sw;
    if (has_pyr) {
      let z0 = textureLoad(depth_pyramid, c0, 0).y;
      let z1 = textureLoad(depth_pyramid, c1, 0).y;
      let z2 = textureLoad(depth_pyramid, c2, 0).y;
      let z3 = textureLoad(depth_pyramid, c3, 0).y;
      let r0 = abs(reverse_z - z0) / max(max(reverse_z, z0), 1.0e-6);
      let r1 = abs(reverse_z - z1) / max(max(reverse_z, z1), 1.0e-6);
      let r2 = abs(reverse_z - z2) / max(max(reverse_z, z2), 1.0e-6);
      let r3 = abs(reverse_z - z3) / max(max(reverse_z, z3), 1.0e-6);
      w = vec4f(
        sw.x * select(0.0, 1.0 / (1.0 + (r0 * 20.0) * (r0 * 20.0)), z0 > 0.0),
        sw.y * select(0.0, 1.0 / (1.0 + (r1 * 20.0) * (r1 * 20.0)), z1 > 0.0),
        sw.z * select(0.0, 1.0 / (1.0 + (r2 * 20.0) * (r2 * 20.0)), z2 > 0.0),
        sw.w * select(0.0, 1.0 / (1.0 + (r3 * 20.0) * (r3 * 20.0)), z3 > 0.0)
      );
    }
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

// Group 0: Compact 2D-array G-Buffer, depth, and 8 B/px hardware FP16 local-direct output
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_gbuf: texture_2d_array<u32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;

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
  let g0 = textureLoad(deferred_gbuf, vec2i(pixel), 0, 0);
  if (!deferred_is_valid_pixel(g0.w, shading_view.frame_index)) {
    return;
  }

  let surface = deferred_surface_unpack_local(pixel, g0);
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
@group(0) @binding(1) var deferred_gbuf: texture_2d_array<u32>;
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
  let g0 = textureLoad(deferred_gbuf, vec2i(pixel), 0, 0);
  if (!deferred_is_valid_pixel(g0.w, shading_view.frame_index)) {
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

  let receives_shadow = (g0.w & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  var sun_shadow = 1.0;
  if ((direct_enabled || vsm_constants.identity.z == 1u) && receives_shadow && (vsm_debug_mode || vsm_constants.depth_range.w != 0.0)) {
    let geometry_normal = deferred_unpack_oct8((g0.w >> 8u) & 0xffffu);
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
  const needsDepthPyramid = profile.ambientOcclusion === "directional";

  return /* wgsl */ `${useF16 ? "enable f16;\n" : ""}
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${nativeLightingCoreWgsl()}
${profile.physicalSun ? nativeSurfacePhysicalSunWgsl(sunShadows || bendSss, clouds, false) : ""}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${ENVIRONMENT_BRDF_WGSL}
${SPECULAR_AMBIENT_OCCLUSION_WGSL}
${profile.ambientOcclusion === "directional" ? DIRECTIONAL_SPECULAR_AMBIENT_OCCLUSION_WGSL : ""}
${XE_GTAO_DIRECTIONAL_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${NATIVE_DIFFUSE_AO_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${DEFERRED_UNPACK_WGSL}

// Group 0: Compact 2D-array G-Buffer, depth, HDR, temporal response, optional SSSR, local direct, and depth pyramid
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_gbuf: texture_2d_array<u32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var temporal_response: texture_storage_2d<rgba8unorm, write>;
${
  reflections
    ? `@group(0) @binding(5) var<storage, read_write> reflection_receivers: array<u32>;
@group(0) @binding(6) var<uniform> deferred_params: vec4f;
${sssrReceiverWriteWgsl(hasCoatSssr ? 2 : 1)}`
    : ""
}
@group(0) @binding(7) var local_direct_in: texture_2d<f32>;
${needsDepthPyramid ? "@group(0) @binding(8) var depth_pyramid: texture_2d<f32>;" : ""}

// Group 1: Environment IBL, 1-tap Sun Shadow Mask (or BendSSS), ContactAO, and GI (zero VSM VGPRs)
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
${
  gi
    ? /* wgsl */ `
struct DeferredGiProbeGeom {
  positionDepth: vec4f,
  normalValid: vec4f,
}

@group(1) @binding(${NATIVE_GI_OCT_BINDING}) var native_gi_oct: texture_2d<f32>;
@group(1) @binding(${NATIVE_GI_PROBE_GEOM_BINDING}) var<storage, read> native_gi_probe_geom: array<DeferredGiProbeGeom>;

fn deferred_gi_probe_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bit, n);
}

fn deferred_gi_hemi_oct_encode(v: vec3f) -> vec2f {
  let vz = max(v.z, 0.0);
  let p = v.xy / max(abs(v.x) + abs(v.y) + vz, 1e-7);
  return vec2f(p.x + p.y, p.x - p.y);
}

fn deferred_gi_eval_specular(
  gi_probe: NativeGiProbe,
  pixel: vec2u,
  dims: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  geometry_normal: vec3f,
  reflection_dir: vec3f,
  roughness: f32
) -> vec3f {
  let sh_spec = native_gi_eval_sh_l1(gi_probe, reflection_dir);
  let oct_blend = 1.0 - smoothstep(0.40, 0.68, roughness);
  if (oct_blend <= 1e-3) {
    return sh_spec;
  }
  let probe_dims = (dims + vec2u(15u)) / 16u;
  let oct_dims = textureDimensions(native_gi_oct, 0);
  let probe_count = probe_dims.x * probe_dims.y;
  if (
    oct_dims.x <= 1u ||
    probe_dims.x == 0u ||
    probe_dims.y == 0u ||
    oct_dims.x < probe_dims.x * 4u ||
    arrayLength(&native_gi_probe_geom) < probe_count
  ) {
    return sh_spec;
  }

  let oct_size_f = f32(oct_dims.x / probe_dims.x);
  let p_grid = (vec2f(pixel) - vec2f(8.0)) * (1.0 / 16.0);
  let ign = fract(52.9829189 * fract(dot(vec2f(pixel) + vec2f(f32(shading_view.frame_index & 63u) * 5.588238), vec2f(0.06711056, 0.00583715))));
  let jitter = vec2f(ign, fract(ign * 1.6180339));
  let at = clamp(vec2i(floor(p_grid + jitter)), vec2i(0), vec2i(probe_dims) - vec2i(1));

  let geom = native_gi_probe_geom[u32(at.y) * probe_dims.x + u32(at.x)];
  if (geom.normalValid.w <= 0.5) {
    return sh_spec;
  }
  let p_n = geom.normalValid.xyz;
  let n_dot = dot(p_n, geometry_normal);
  let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
  let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, geometry_normal));
  if (n_dot < 0.65 || rel_d > 0.12 || plane_d > max(0.15, view_depth * 0.03)) {
    return sh_spec;
  }

  let basis = deferred_gi_probe_basis(p_n);
  let local_raw = vec3f(
    dot(reflection_dir, basis[0]),
    dot(reflection_dir, basis[1]),
    max(dot(reflection_dir, p_n), 0.05)
  );
  let local_len2 = dot(local_raw, local_raw);
  if (!(local_len2 > 1e-8)) {
    return sh_spec;
  }
  let local_dir = local_raw * inverseSqrt(local_len2);
  let oct_uv = deferred_gi_hemi_oct_encode(local_dir) * 0.5 + vec2f(0.5);
  let cell_px = clamp(oct_uv * oct_size_f, vec2f(0.5), vec2f(oct_size_f - 0.5));
  let atlas_uv = (vec2f(at) * oct_size_f + cell_px) / vec2f(oct_dims);
  let oct_val = textureSampleLevel(native_gi_oct, environment_sampler, atlas_uv, 0.0);
  if (oct_val.a < 0.0) {
    return sh_spec;
  }
  let oct_rad = clamp(max(oct_val.rgb, vec3f(0.0)) * (1.0 / 1024.0), vec3f(0.0), vec3f(65000.0));
  if (!all(oct_rad == oct_rad)) {
    return sh_spec;
  }
  let sh_lum = dot(max(sh_spec, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
  let oct_lum = dot(oct_rad, vec3f(0.2126, 0.7152, 0.0722));
  let env_cap = max(sh_lum * 2.2, 1.0e-5);
  var stable_oct = oct_rad;
  if (oct_lum > env_cap) {
    stable_oct *= env_cap / max(oct_lum, 1.0e-8);
  }
  let conv_w = smoothstep(0.35, 0.80, saturate(gi_probe.visibility.a));
  return mix(sh_spec, stable_oct, oct_blend * conv_w);
}
`
    : ""
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = id.xy;
  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    ${reflections ? "sssr_clear_receiver_flags(pixel.y * dims.x + pixel.x);" : ""}
    return;
  }
  let g0 = textureLoad(deferred_gbuf, vec2i(pixel), 0, 0);
  if (!deferred_is_valid_pixel(g0.w, shading_view.frame_index)) {
    // Valid-depth pixels absent from deferred_gbuf belong to direct/unlit Pass 1 bins,
    // which already wrote their own HDR and SSSR receiver flags (flags = 1u). Preserve them!
    return;
  }

  let surface = deferred_surface_unpack_at(pixel, g0);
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
  ${
    reflections
      ? `var reflection_response = vec4f(0.0);
  var reflection_baseline = vec3f(0.0);
  var reflection_flags = 1u;`
      : ""
  }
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
    let gi_far_fade = smoothstep(26.0, 31.0, view_depth);
    let gi_weight = gi_probe.valid * (1.0 - gi_far_fade);
    let gi_fallback_sky = mix(gi_sky, 1.0, gi_far_fade);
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
    var radiance = environment_radiance;
    if (gi_far_fade < 0.9999) {
      if (gi_probe.valid <= 0.0) {
        radiance = mix(environment_radiance * gi_spec_vis, environment_radiance, gi_far_fade);
      } else if (base_spec_occ < 0.999) {
        let local_spec = deferred_gi_eval_specular(
          gi_probe, pixel, dims, position, view_depth, geometry_normal, reflection, material.roughness
        );
        radiance = mix(mix(local_spec, environment_radiance, base_spec_occ), environment_radiance, gi_far_fade);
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
    let radiance = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, material.roughness);`
    }

    var base_attenuation = 1.0;
    var coat_radiance = vec3f(0.0);
    var coat_response = 0.0;
    var coat_specular_ao = 1.0;
    if (material.coatFactor > 0.0) {
      let coat_n_dot_v = dot(material.coatNormal, direction);
      let coat_fresnel = environment_clearcoat_fresnel(coat_n_dot_v, material.coatFactor);
      base_attenuation = 1.0 - coat_fresnel;
      coat_response = coat_fresnel;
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
      var coat_rad = coat_env;
      if (gi_far_fade < 0.9999) {
        if (gi_probe.valid <= 0.0) {
          coat_rad = mix(coat_env * gi_spec_vis, coat_env, gi_far_fade);
        } else if (coat_spec_occ < 0.999) {
          let coat_local = native_gi_eval_sh_l1(gi_probe, coat_refl);
          coat_rad = mix(mix(coat_local, coat_env, coat_spec_occ), coat_env, gi_far_fade);
        }
      }
      coat_radiance = coat_rad * coat_fresnel;`
          : `let coat_env = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, material.coatRoughness);
      coat_radiance = coat_env * coat_fresnel;`
      }
      coat_specular_ao = ${profile.ambientOcclusion === "directional" ? "eengine_specular_ao_cones(coat_refl, occlusion.bent_normal, ao, material.coatRoughness)" : "eengine_specular_ao_lagarde(coat_n_dot_v, ao, material.coatRoughness)"};
    }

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
    ${
      reflections
        ? `let max_alpha = deferred_params.x;
    let alpha = unpack2x16float(pack2x16float(vec2f(material.roughness * material.roughness, material.coatRoughness * material.coatRoughness)));
    let selected_base = alpha.x < max_alpha && lighting_mode != 7u;
    let selected_coat = ${hasCoatSssr ? "true" : "false"} && alpha.y < max_alpha && material.coatFactor > 0.0 && lighting_mode != 6u;
    let base_response = environment_dfg_single_scatter(dfg, material.specularF0) * base_attenuation * base_specular_ao;
    let coat_response_ao = coat_response * coat_specular_ao;
    let coat_radiance_ao = coat_radiance * coat_specular_ao;
    let base_route_weight = sssr_roughness_weight(alpha.x, max_alpha);
    let coat_route_weight = sssr_roughness_weight(alpha.y, max_alpha);
    reflection_response = vec4f(
      select(vec3f(0.0), base_response * base_route_weight, selected_base),
      select(0.0, coat_response_ao * coat_route_weight, selected_coat)
    );
    reflection_baseline = select(vec3f(0.0), radiance * base_response * base_route_weight, selected_base) +
      select(vec3f(0.0), coat_radiance_ao * coat_route_weight, selected_coat);
    reflection_flags = 1u | select(0u, 2u, selected_base) | select(0u, 4u, selected_coat);
    if (lighting_mode == 2u) {
      reflection_response = vec4f(0.0);
      reflection_baseline = vec3f(0.0);
      reflection_flags = 1u;
    }`
        : ""
    }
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
  ${
    reflections
      ? `let reflection_alpha = unpack2x16float(pack2x16float(vec2f(material.roughness * material.roughness, material.coatRoughness * material.coatRoughness)));
  sssr_write_receiver(
    pixel.y * dims.x + pixel.x,
    vec4f(normal, reflection_alpha.x),
    vec4f(material.coatNormal, reflection_alpha.y),
    reflection_response,
    vec4f(eengine_linear_rec709_to_rec2020(reflection_baseline) * settings.camera_position_exposure.w, f32(reflection_flags))
  );`
      : ""
  }
}
`;
}
