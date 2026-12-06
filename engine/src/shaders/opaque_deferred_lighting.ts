/**
 * Stage C: UE5 Nanite / Frostbite Compact Deferred Lighting & GI Composition Shaders.
 *
 * Splits the monolithic NativeSurface compute kernel into three high-occupancy stages:
 *   - Pass 1 (NativeSurface material bins): VisBuffer + VT + Weather + Foliage -> packs a
 *     compact 48 B/px (3 x vec4u) lossless FP16/SNORM16 deferred surface record.
 *   - Pass 2A (opaqueDeferredLocalLightWgsl): Clustered Local Lights + Local VSM + Local
 *     Contact Shadows in a dedicated low-VGPR pass (0.02 ms coherent early-out when no local
 *     lights are active, e.g. daytime).
 *   - Pass 2B (opaqueDeferredEnvGiWgsl): Physical Sun direct product + GI + IBL + XeGTAO +
 *     Clearcoat/Subsurface IBL + SSSR receiver write + single HDR & Temporal response store.
 *
 * Compliant with docs/architecture/native-shading.md §3 (bounded compact deferred owned by
 * NativeSurface, strictly one HDR writer per opaque winner, zero extra storage textures).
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

/** Compact deferred surface stride: 3 x vec4u = 12 u32 words = 48 bytes per pixel. */
export const OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES = 48;
export const OPAQUE_DEFERRED_SURFACE_VEC4_STRIDE = 3;
/** Group 0 binding slot for the deferred surface storage buffer inside Pass 1 NativeSurface. */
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
export const OPAQUE_DEFERRED_FLAG_VSM_DEBUG = 64;

const DEFERRED_OCT_WGSL = /* wgsl */ `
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
`;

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

/** Emitted into Pass 1 (NativeSurface deferred material bins) to pack the 48 B surface record. */
export const OPAQUE_DEFERRED_PACK_WGSL = /* wgsl */ `
${DEFERRED_OCT_WGSL}

fn deferred_surface_write(
  pixel: vec2u,
  width: u32,
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  base_radiance: vec3f,
  canopy_atten: f32,
  seed_meta: u32
) {
  let base = (pixel.y * width + pixel.x) * ${OPAQUE_DEFERRED_SURFACE_VEC4_STRIDE}u;
  let clamped_rad = clamp(base_radiance, vec3f(0.0), vec3f(65000.0));
  let rec0 = vec4u(
    pack2x16float(clamp(material.diffuse.rg, vec2f(0.0), vec2f(65000.0))),
    pack2x16float(vec2f(clamp(material.diffuse.b, 0.0, 65000.0), clamp(material.roughness, 0.04, 1.0))),
    pack2x16float(clamp(material.specularF0.rg, vec2f(0.0), vec2f(65000.0))),
    pack2x16float(vec2f(clamp(material.specularF0.b, 0.0, 65000.0), clamp(material.occlusion, 0.0, 1.0)))
  );
  let rec1 = vec4u(
    pack2x16snorm(deferred_oct_encode(mapped_normal)),
    pack2x16snorm(deferred_oct_encode(geometry_normal)),
    pack2x16float(clamped_rad.rg),
    pack2x16float(vec2f(clamped_rad.b, clamp(material.coatFactor, 0.0, 1.0)))
  );
  let has_translucency = material.translucencyWeight > 0.0;
  let has_coat = material.coatFactor > 0.0;
  let thick_u8 = u32(round(clamp(material.subsurfaceThickness, 0.0, 1.0) * 255.0));
  let power_u8 = u32(round(clamp((material.subsurfacePower - 0.5) * (1.0 / 63.5), 0.0, 1.0) * 255.0));
  let frame_tag = (shading_view.frame_index & 0xffu) << 24u;
  let flags = ${OPAQUE_DEFERRED_FLAG_VALID}u |
    frame_tag |
    select(0u, ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u, has_translucency) |
    select(0u, ${OPAQUE_DEFERRED_FLAG_COAT}u, has_coat) |
    ((seed_meta & 7u) << 3u) |
    (thick_u8 << 8u) |
    (power_u8 << 16u);
  let rec2 = vec4u(
    pack4x8unorm(vec4f(clamp(material.translucency, vec3f(0.0), vec3f(1.0)), clamp(material.translucencyWeight, 0.0, 1.0))),
    pack2x16snorm(deferred_oct_encode(material.coatNormal)),
    pack2x16float(vec2f(clamp(material.coatRoughness, 0.04, 1.0), clamp(canopy_atten, 0.0, 1.0))),
    flags
  );
  deferred_surface[base + 0u] = rec0;
  deferred_surface[base + 1u] = rec1;
  deferred_surface[base + 2u] = rec2;
}
`;

const DEFERRED_UNPACK_WGSL = /* wgsl */ `
${DEFERRED_OCT_WGSL}

struct DeferredSurfaceUnpacked {
  material: StandardMaterial,
  mapped_normal: vec3f,
  geometry_normal: vec3f,
  base_radiance: vec3f,
  canopy_atten: f32,
  seed_meta: u32,
  flags: u32,
}

fn deferred_surface_unpack(rec0: vec4u, rec1: vec4u, rec2: vec4u) -> DeferredSurfaceUnpacked {
  var out: DeferredSurfaceUnpacked;
  let diff_rg = unpack2x16float(rec0.x);
  let diff_b_r = unpack2x16float(rec0.y);
  let f0_rg = unpack2x16float(rec0.z);
  let f0_b_occ = unpack2x16float(rec0.w);
  let rad_rg = unpack2x16float(rec1.z);
  let rad_b_coat = unpack2x16float(rec1.w);
  let trans = unpack4x8unorm(rec2.x);
  let coat_r_canopy = unpack2x16float(rec2.z);
  let flags = rec2.w;

  var mat: StandardMaterial;
  mat.diffuse = vec3f(diff_rg, diff_b_r.x);
  mat.roughness = diff_b_r.y;
  mat.occlusion = f0_b_occ.y;
  mat.specularF0 = vec3f(f0_rg, f0_b_occ.x);
  mat.specularF90 = 1.0;
  mat.energyCompensation = vec3f(1.0);
  mat.emissive = vec3f(0.0);
  mat.translucency = trans.rgb;
  mat.translucencyWeight = select(0.0, trans.a, (flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u);
  mat.subsurfaceThickness = f32((flags >> 8u) & 255u) * (1.0 / 255.0);
  mat.subsurfacePower = 0.5 + f32((flags >> 16u) & 255u) * (63.5 / 255.0);
  mat.coatFactor = select(0.0, rad_b_coat.y, (flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u);
  mat.coatRoughness = coat_r_canopy.x;
  let mapped = deferred_oct_decode(unpack2x16snorm(rec1.x));
  let geom = deferred_oct_decode(unpack2x16snorm(rec1.y));
  var coat_normal = mapped;
  if ((flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u) {
    coat_normal = deferred_oct_decode(unpack2x16snorm(rec2.y));
  }
  mat.coatNormal = coat_normal;

  out.material = mat;
  out.mapped_normal = mapped;
  out.geometry_normal = geom;
  out.base_radiance = vec3f(rad_rg, rad_b_coat.x);
  out.canopy_atten = coat_r_canopy.y;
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
 * Pass 2A: Dedicated high-occupancy Clustered / Direct Local Lights + Local VSM + Local
 * Contact Shadows. Zero VisBuffer, zero VT, zero Weather, zero GI, zero IBL. Accumulates
 * directly into deferred_surface[base + 1].zw, early-outs in ~0.02 ms when no local lights
 * are active (daytime), and skips global DRAM writes when local_direct is zero.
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
${DEFERRED_UNPACK_WGSL}

// Group 0: Deferred surface and frame state
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var<storage, read_write> deferred_surface: array<vec4u>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;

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
    return;
  }

  let pixel = id.xy;
  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    return;
  }
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
  // Pre-unpack 3D cluster early-out: skip 48 B deferred_surface + 4 B AO DRAM reads and
  // octahedral normal decoding completely when the pixel's 32x32x24 cluster has zero lights.
  if (
    abi_ok &&
    local_data.mode == 2u &&
    local_data.global_count == 0u &&
    directional_lights_iteration_mask(&node) == 0u
  ) {
    let pre_range = final_pixel_receiver_lookup(local_light_cluster(pixel, view_depth, local_parameters));
    if (pre_range.count == 0u) {
      return;
    }
  }
  let base = (pixel.y * dims.x + pixel.x) * ${OPAQUE_DEFERRED_SURFACE_VEC4_STRIDE}u;
  let rec2 = deferred_surface[base + 2u];
  let expected_flags = ${OPAQUE_DEFERRED_FLAG_VALID}u | ((shading_view.frame_index & 0xffu) << 24u);
  if ((rec2.w & 0xff000001u) != expected_flags) {
    return;
  }

  let rec0 = deferred_surface[base + 0u];
  let rec1 = deferred_surface[base + 1u];
  let surface = deferred_surface_unpack(rec0, rec1, rec2);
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

  if (any(local_direct != vec3f(0.0))) {
    let combined = clamp(surface.base_radiance + local_direct, vec3f(0.0), vec3f(65000.0));
    let coat_factor = unpack2x16float(rec1.w).y;
    deferred_surface[base + 1u] = vec4u(
      rec1.x,
      rec1.y,
      pack2x16float(combined.rg),
      pack2x16float(vec2f(combined.b, coat_factor))
    );
  }
}
`;
}

/**
 * Pass 2B: Dedicated high-occupancy Physical Sun Direct + GI + IBL + XeGTAO + SSSR Resolve.
 * Zero VisBuffer, zero VT, zero Weather, zero LightDatabase, zero LocalVSM. Executes the single
 * HDR and Temporal response store for every lit opaque pixel.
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

// Group 0: Deferred surface, depth, HDR, temporal response, and optional SSSR receiver
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var<storage, read> deferred_surface: array<vec4u>;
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
  let base = (pixel.y * dims.x + pixel.x) * ${OPAQUE_DEFERRED_SURFACE_VEC4_STRIDE}u;
  let rec2 = deferred_surface[base + 2u];
  let expected_flags = ${OPAQUE_DEFERRED_FLAG_VALID}u | ((shading_view.frame_index & 0xffu) << 24u);
  if ((rec2.w & 0xff000001u) != expected_flags) {
    ${reflections ? "sssr_clear_receiver_flags(pixel.y * dims.x + pixel.x);" : ""}
    return;
  }

  let rec0 = deferred_surface[base + 0u];
  let rec1 = deferred_surface[base + 1u];
  let surface = deferred_surface_unpack(rec0, rec1, rec2);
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

    // Zero-loss dead-IBL elimination: when gi_weight == 1.0 (>90% of pixels inside GI range),
    // environment_diffuse and diffuse_ao are multiplied by 0.0 in the mix and skipped entirely.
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

    // Zero-loss specular IBL / SH-L1 skip: evaluate Lagarde specular occlusion first so
    // occluded pixels skip environment_specular (2 mip fetches) and unoccluded/far pixels skip SH-L1.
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
