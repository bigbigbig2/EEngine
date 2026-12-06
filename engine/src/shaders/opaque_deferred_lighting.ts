/**
 * P1-M1: 2D-Texture Dual-Layer Compact G-Buffer & Decoupled Deferred Lighting Shaders.
 *
 * Splits opaque shading into three hardware-tiled, high-occupancy stages:
 *   - Pass 1 (NativeSurface material bins): VisBuffer + VT + optional Weather/Foliage -> writes
 *     a 2D `texture_storage_2d_array<rgba32uint, write>` G-Buffer (`2` layers, 1 storage slot):
 *       - Layer 0 (16 B/px, hardware tiled + DCC): sqrt-encoded diffuse+AO, sqrt-encoded F0+roughness,
 *         full 32-bit oct mapped_normal, 16-bit oct geometry_normal + flags + 8-bit frame tag.
 *       - Layer 1 (16 B/px, sparse extended payload): WRITTEN AND READ ONLY when the pixel has
 *         clearcoat, translucency, emissive, or canopy AO (~5-15% of pixels). ~90% of standard PBR
 *         pixels read/write ONLY Layer 0 (16 B/px vs legacy 48 B/px linear storage buffer = 3x cut).
 *   - Pass 2A (opaqueDeferredLocalLightWgsl): Clustered Local Lights + Hardware LTC Texture LUT +
 *     Hardware Local VSM Compare -> writes 8 B/px `rgba16float` `local_direct` 2D texture
 *     (0 B allocated and 0.00 ms when no local lights are active; zero software RGB9E5 SFU overhead).
 *   - Pass 2B (opaqueDeferredEnvGiWgsl): Physical Sun direct product + GI + IBL + XeGTAO +
 *     Clearcoat/Subsurface IBL + compact SSSR receiver write + single HDR & Temporal response store.
 */
import type { OpaqueDeferredLightingDescriptorProfile } from "../gpu/AppearanceProgramRegistry.js";
import { FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL } from "../gpu/FinalPixelAbi.js";
import { XE_GTAO_DIRECTIONAL_WGSL } from "../render/ao/XeGtaoDirectionalAbi.js";
import { sssrReceiverWriteWgsl } from "../render/reflections/SssrAbi.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "./ambient_occlusion_composition.js";
import { ENVIRONMENT_BRDF_WGSL } from "./native/native_environment_brdf.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "./native/native_environment_sample.js";
import { nativeLightingCoreWgsl, nativeLocalLighting } from "./native/native_local_lighting.js";
import { nativeSurfacePhysicalSunWgsl } from "./native/native_surface_lighting.js";
import {
  DIRECTIONAL_SPECULAR_AMBIENT_OCCLUSION_WGSL,
  SPECULAR_AMBIENT_OCCLUSION_WGSL
} from "./specular_ambient_occlusion.js";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "./surface_occlusion.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "./working_color.js";

/** Compact 2D-array G-Buffer total footprint: 2 x rgba32uint = 32 B/px (16 B/px active fast path). */
export const OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES = 32;
export const OPAQUE_DEFERRED_GBUF_LAYERS = 2;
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

export const OPAQUE_DEFERRED_FLAG_VALID = 1;
export const OPAQUE_DEFERRED_FLAG_TRANSLUCENT = 2;
export const OPAQUE_DEFERRED_FLAG_COAT = 4;
export const OPAQUE_DEFERRED_FLAG_EMISSIVE = 64;
export const OPAQUE_DEFERRED_FLAG_CANOPY = 128;
/** Layer 1 extended payload presence bitmask (only ~5-15% of pixels touch Layer 1). */
export const OPAQUE_DEFERRED_EXT_MASK =
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT |
  OPAQUE_DEFERRED_FLAG_COAT |
  OPAQUE_DEFERRED_FLAG_EMISSIVE |
  OPAQUE_DEFERRED_FLAG_CANOPY;
/** Layer 1 mask required by Pass 2A (omits EMISSIVE which is only consumed by Pass 2B). */
const OPAQUE_DEFERRED_LOCAL_EXT_MASK =
  OPAQUE_DEFERRED_FLAG_TRANSLUCENT |
  OPAQUE_DEFERRED_FLAG_COAT |
  OPAQUE_DEFERRED_FLAG_CANOPY;

const DEFERRED_OCT_CODEC_WGSL = /* wgsl */ `
fn deferred_oct_encode(n: vec3f) -> vec2f {
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-20);
  if (n.z < 0.0) {
    let signs = select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
    p = (vec2f(1.0) - abs(p.yx)) * signs;
  }
  return clamp(p, vec2f(-1.0), vec2f(1.0));
}

fn deferred_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) {
    let signs = select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0));
    n = vec3f((vec2f(1.0) - abs(n.yx)) * signs, n.z);
  }
  let len2 = dot(n, n);
  return select(vec3f(0.0, 0.0, 1.0), n * inverseSqrt(max(len2, 1.0e-20)), len2 > 1.0e-20);
}

// Signed 8-bit x 2 octahedral packing for geometry_normal (exact 0 on axis-aligned faces, ~0.4 deg step).
fn deferred_pack_oct8(n: vec3f) -> u32 {
  let e = clamp(deferred_oct_encode(n), vec2f(-1.0), vec2f(1.0));
  let q = vec2u(vec2i(round(e * 127.0)) + vec2i(127));
  return (q.x & 255u) | ((q.y & 255u) << 8u);
}

fn deferred_unpack_oct8(packed16: u32) -> vec3f {
  let e = (vec2f(f32(packed16 & 255u), f32((packed16 >> 8u) & 255u)) - vec2f(127.0)) * (1.0 / 127.0);
  return deferred_oct_decode(e);
}
`;

const DEFERRED_RGB9E5_CODEC_WGSL = /* wgsl */ `
// IEEE / DXGI shared-exponent RGB9E5 HDR codec ([0, 65408] in 1 u32 = 4 B/px) for sparse Layer 1 emissive.
fn deferred_pack_rgb9e5(rgb_in: vec3f) -> u32 {
  let rgb = clamp(rgb_in, vec3f(0.0), vec3f(65408.0));
  let max_c = max(rgb.x, max(rgb.y, rgb.z));
  if (!(max_c > 1.0e-7)) {
    return 0u;
  }
  let exp_shared = clamp(i32(floor(log2(max_c))) + 16, 0, 31);
  let denom = exp2(f32(exp_shared - 24));
  let max_m = i32(floor(max_c / denom + 0.5));
  let exp_final = select(exp_shared, min(exp_shared + 1, 31), max_m == 512);
  let inv_scale = exp2(f32(24 - exp_final));
  let r = min(u32(floor(rgb.x * inv_scale + 0.5)), 511u);
  let g = min(u32(floor(rgb.y * inv_scale + 0.5)), 511u);
  let b = min(u32(floor(rgb.z * inv_scale + 0.5)), 511u);
  return r | (g << 9u) | (b << 18u) | (u32(exp_final) << 27u);
}

fn deferred_unpack_rgb9e5(packed: u32) -> vec3f {
  if (packed == 0u) {
    return vec3f(0.0);
  }
  let scale = exp2(f32(i32(packed >> 27u) - 24));
  let r = f32(packed & 511u);
  let g = f32((packed >> 9u) & 511u);
  let b = f32((packed >> 18u) & 511u);
  return vec3f(r, g, b) * scale;
}
`;

const DEFERRED_CODEC_WGSL = `${DEFERRED_OCT_CODEC_WGSL}\n${DEFERRED_RGB9E5_CODEC_WGSL}`;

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
  seed_meta: u32
) {
  let diff_enc = sqrt(clamp(material.diffuse, vec3f(0.0), vec3f(1.0)));
  let f0_enc = sqrt(clamp(material.specularF0, vec3f(0.0), vec3f(1.0)));
  let has_translucency = material.translucencyWeight > 0.0;
  let has_coat = material.coatFactor > 0.0;
  let has_emissive = any(base_radiance > vec3f(1.0e-6));
  let has_canopy = canopy_atten < 0.999;
  let frame_tag = (shading_view.frame_index & 0xffu) << 24u;
  let geom_oct8 = deferred_pack_oct8(geometry_normal);
  let flags = ${OPAQUE_DEFERRED_FLAG_VALID}u |
    frame_tag |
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

const DEFERRED_LOCAL_UNPACK_WGSL = /* wgsl */ `
${DEFERRED_OCT_CODEC_WGSL}

struct DeferredLocalSurfaceUnpacked {
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  canopy_atten: f32,
}

fn deferred_surface_unpack_local(pixel: vec2u, g0: vec4u) -> DeferredLocalSurfaceUnpacked {
  var out: DeferredLocalSurfaceUnpacked;
  let diff_occ = unpack4x8unorm(g0.x);
  let f0_r = unpack4x8unorm(g0.y);
  let mapped = deferred_oct_decode(unpack2x16snorm(g0.z));
  let flags = g0.w;
  let geom = deferred_unpack_oct8((flags >> 8u) & 0xffffu);

  var mat: StandardMaterial;
  mat.diffuse = diff_occ.rgb * diff_occ.rgb;
  mat.roughness = max(f0_r.a, 0.04);
  mat.occlusion = diff_occ.a;
  mat.specularF0 = f0_r.rgb * f0_r.rgb;
  mat.specularF90 = 1.0;
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  mat.translucency = vec3f(0.0);
  mat.translucencyWeight = 0.0;
  mat.subsurfaceThickness = 0.35;
  mat.subsurfacePower = 12.0;
  mat.coatFactor = 0.0;
  mat.coatRoughness = 1.0;
  mat.coatNormal = mapped;

  var canopy_atten = 1.0;
  if ((flags & ${OPAQUE_DEFERRED_LOCAL_EXT_MASK}u) != 0u) {
    let g1 = textureLoad(deferred_gbuf, vec2i(pixel), 1, 0);
    let ext_w = unpack4x8unorm(g1.w);
    if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
      canopy_atten = ext_w.z;
    }
    let has_coat = (flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
    if (has_coat) {
      mat.coatFactor = ext_w.x;
      mat.coatRoughness = max(ext_w.y, 0.04);
      mat.coatNormal = deferred_oct_decode(unpack2x16snorm(g1.y));
    }
    if ((flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u) {
      let trans = unpack4x8unorm(g1.z);
      mat.translucency = trans.rgb;
      mat.translucencyWeight = trans.a;
      if (!has_coat) {
        let sub_p = unpack4x8unorm(g1.y);
        mat.subsurfaceThickness = sub_p.x;
        mat.subsurfacePower = 0.5 + sub_p.y * 63.5;
      } else {
        mat.subsurfaceThickness = ext_w.w;
      }
    }
  }

  out.material = mat;
  out.mapped_normal = mapped;
  out.geometry_normal = geom;
  out.canopy_atten = canopy_atten;
  return out;
}

fn deferred_reconstruct_position(pixel: vec2u, dims: vec2u, reverse_z: f32, inv_vp: mat4x4f) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let h = inv_vp * vec4f(ndc, reverse_z, 1.0);
  return h.xyz / max(abs(h.w), 1.0e-6) * select(1.0, -1.0, h.w < 0.0);
}
`;

const DEFERRED_UNPACK_WGSL = /* wgsl */ `
${DEFERRED_CODEC_WGSL}

struct DeferredSurfaceUnpacked {
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  base_radiance: vec3f,
  canopy_atten: f32,
  seed_meta: u32,
  flags: u32,
}

fn deferred_surface_unpack_at(pixel: vec2u, g0: vec4u) -> DeferredSurfaceUnpacked {
  var out: DeferredSurfaceUnpacked;
  let diff_occ = unpack4x8unorm(g0.x);
  let f0_r = unpack4x8unorm(g0.y);
  let mapped = deferred_oct_decode(unpack2x16snorm(g0.z));
  let flags = g0.w;
  let geom = deferred_unpack_oct8((flags >> 8u) & 0xffffu);

  var mat: StandardMaterial;
  mat.diffuse = diff_occ.rgb * diff_occ.rgb;
  mat.roughness = max(f0_r.a, 0.04);
  mat.occlusion = diff_occ.a;
  mat.specularF0 = f0_r.rgb * f0_r.rgb;
  mat.specularF90 = 1.0;
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  mat.translucency = vec3f(0.0);
  mat.translucencyWeight = 0.0;
  mat.subsurfaceThickness = 0.35;
  mat.subsurfacePower = 12.0;
  mat.coatFactor = 0.0;
  mat.coatRoughness = 1.0;
  mat.coatNormal = mapped;

  var base_radiance = vec3f(0.0);
  var canopy_atten = 1.0;

  if ((flags & ${OPAQUE_DEFERRED_EXT_MASK}u) != 0u) {
    let g1 = textureLoad(deferred_gbuf, vec2i(pixel), 1, 0);
    let ext_w = unpack4x8unorm(g1.w);
    if ((flags & ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u) != 0u) {
      base_radiance = deferred_unpack_rgb9e5(g1.x);
    }
    if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
      canopy_atten = ext_w.z;
    }
    let has_coat = (flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
    if (has_coat) {
      mat.coatFactor = ext_w.x;
      mat.coatRoughness = max(ext_w.y, 0.04);
      mat.coatNormal = deferred_oct_decode(unpack2x16snorm(g1.y));
    }
    if ((flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u) {
      let trans = unpack4x8unorm(g1.z);
      mat.translucency = trans.rgb;
      mat.translucencyWeight = trans.a;
      if (!has_coat) {
        let sub_p = unpack4x8unorm(g1.y);
        mat.subsurfaceThickness = sub_p.x;
        mat.subsurfacePower = 0.5 + sub_p.y * 63.5;
      } else {
        mat.subsurfaceThickness = ext_w.w;
      }
    }
  }

  out.material = mat;
  out.mapped_normal = mapped;
  out.geometry_normal = geom;
  out.base_radiance = base_radiance;
  out.canopy_atten = canopy_atten;
  out.seed_meta = (flags >> 3u) & 7u;
  out.flags = flags;
  return out;
}

fn deferred_reconstruct_position(pixel: vec2u, dims: vec2u, reverse_z: f32, inv_vp: mat4x4f) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let h = inv_vp * vec4f(ndc, reverse_z, 1.0);
  return h.xyz / max(abs(h.w), 1.0e-6) * select(1.0, -1.0, h.w < 0.0);
}
`;

function deferredOcclusionFunctionWgsl(aoMode: "off" | "scalar" | "directional"): string {
  if (aoMode === "off") {
    return /* wgsl */ `
fn native_surface_occlusion(pixel: vec2u, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  return NativeSurfaceOcclusion(1.0, material_visibility, material_visibility, normal, normal);
}
`;
  }
  if (aoMode === "scalar") {
    return /* wgsl */ `
@group(1) @binding(11) var ambient_occlusion: texture_2d<f32>;
fn native_surface_occlusion(pixel: vec2u, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  let at = vec2i(min(pixel, textureDimensions(ambient_occlusion) - vec2u(1u)));
  let visibility = textureLoad(ambient_occlusion, at, 0).x;
  return NativeSurfaceOcclusion(visibility, material_visibility, min(visibility, material_visibility), normal, normal);
}
`;
  }
  return /* wgsl */ `
@group(1) @binding(11) var ambient_occlusion: texture_2d<u32>;
fn native_surface_occlusion(pixel: vec2u, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  let at = vec2i(min(pixel, textureDimensions(ambient_occlusion) - vec2u(1u)));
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
 * Pass 2A: Dedicated high-occupancy Clustered Local Lights + Hardware LTC Texture LUT +
 * Hardware Local VSM Compare. Reads 16 B/px Layer 0 (Layer 1 only on coat/foliage pixels) and
 * writes 4 B/px r32uint RGB9E5 local direct radiance.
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
${deferredOcclusionFunctionWgsl(profile.ambientOcclusion)}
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
  let expected_flags = ${OPAQUE_DEFERRED_FLAG_VALID}u | ((shading_view.frame_index & 0xffu) << 24u);
  if ((g0.w & 0xff000001u) != expected_flags) {
    return;
  }

  let surface = deferred_surface_unpack_local(pixel, g0);
  let direction = native_safe_normal(settings.camera_position_exposure.xyz - position, surface.mapped_normal);
  let geometry = SurfaceGeometry(surface.mapped_normal, surface.geometry_normal, position, direction);
  let occlusion = native_surface_occlusion(pixel, surface.mapped_normal, surface.material.occlusion);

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
 * Pass 2B: Dedicated high-occupancy Physical Sun Direct + GI + IBL + XeGTAO + SSSR Resolve.
 * Reads 16 B/px Layer 0 (Layer 1 only on coat/emissive/foliage pixels) + 4 B/px RGB9E5 local direct,
 * and executes the single HDR and Temporal response store for every lit opaque pixel.
 */
export function opaqueDeferredEnvGiWgsl(
  profile: OpaqueDeferredLightingDescriptorProfile,
  giDiffuseWgsl: string,
  useF16 = false
): string {
  const gi = profile.globalIllumination;
  const reflections = profile.reflections !== "off";
  const hasCoatSssr = profile.reflections === "base-coat";
  return /* wgsl */ `${useF16 ? "enable f16;\n" : ""}
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${nativeLightingCoreWgsl()}
${profile.physicalSun ? nativeSurfacePhysicalSunWgsl(true, false, true) : ""}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${ENVIRONMENT_BRDF_WGSL}
${SPECULAR_AMBIENT_OCCLUSION_WGSL}
${profile.ambientOcclusion === "directional" ? DIRECTIONAL_SPECULAR_AMBIENT_OCCLUSION_WGSL : ""}
${XE_GTAO_DIRECTIONAL_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${NATIVE_DIFFUSE_AO_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${DEFERRED_UNPACK_WGSL}

// Group 0: Compact 2D-array G-Buffer, depth, HDR, temporal response, optional SSSR, and local direct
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

// Group 1: Environment IBL, directional sun product, XeGTAO, and GI
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(7) var environment_dfg: texture_2d<f32>;
${deferredOcclusionFunctionWgsl(profile.ambientOcclusion)}
${profile.physicalSun ? "@group(1) @binding(13) var opaque_directional: texture_2d<f32>;" : ""}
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

/** Modular Lumen Step 3: zero-loop 1-probe IGN-dithered + 1-tap hardware bilinear octahedral
 * directional specular lookup in the probe's Duff 2017 tangent frame (1 buffer load + 1 filtered
 * textureSampleLevel total; falls back seamlessly to SH-L1 on silhouette edges or r >= 0.68). */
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
  // Anchor single-frame spatially-filtered oct radiance to the temporally-converged,
  // Brixelizer-stabilized SH-L1 energy envelope so 4-SPP dark-corridor spikes never flash
  // 16x16 probe squares while preserving crisp directional specular contrast (0..2.2x).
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
  let expected_flags = ${OPAQUE_DEFERRED_FLAG_VALID}u | ((shading_view.frame_index & 0xffu) << 24u);
  if ((g0.w & 0xff000001u) != expected_flags) {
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
  let occlusion = native_surface_occlusion(pixel, normal, material.occlusion);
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
      ? `let directional_product = textureLoad(opaque_directional, vec2i(pixel), 0);
  if (lighting_mode == 0u || lighting_mode == 4u) {
    direct += native_surface_product_sun(directional_product, geometry, material, occlusion) * surface.canopy_atten;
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
      ? `if (directional_product.a < 0.0) {
    output_radiance = eengine_linear_rec709_to_rec2020(directional_product.rgb);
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
