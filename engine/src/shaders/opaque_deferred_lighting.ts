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
import { NATIVE_SURFACE_DEBUG_MODE, nativeSurfaceRgbDebugModeWgsl } from "../debug/NativeSurfaceDebug.js";
import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import {
  FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL,
  FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL,
  NATIVE_AMBIENT_FILL_BINDING,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL
} from "../gpu/FinalPixelAbi.js";
import {
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  LIGHT_DATABASE_READ_WGSL,
  LIGHT_FLAG_CASTS_SHADOW,
  POINT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../gpu/LightDatabase.js";
import { LOCAL_LIGHT_TYPES_WGSL, localLightConsumerHelpersWgsl } from "../gpu/GpuLocalLightWorkAbi.js";
import { AMBIENT_FILL_WGSL } from "./ambient_fill.js";
import {
  LIGHTING_BRDF_MATH_WGSL,
  LIGHTING_BRDF_TYPES_WGSL,
  OPENPBR_CLOSURE_MATH_WGSL
} from "./lighting_brdf.js";
import { ltcGgxWgsl } from "./ltc_ggx.js";
import {
  RESTIR_DI_CORE_WGSL,
  RESTIR_WG_CACHE_HELPERS_WGSL,
  restirWgCacheHelpersWgsl,
  restirShadeHelpersWgsl
} from "./restir_di.js";
import { vsmLocalSamplingWgsl } from "./vsm/vsm_local_sampling.js";
import { XE_GTAO_DIRECTIONAL_WGSL } from "../render/ao/XeGtaoDirectionalAbi.js";
import {
  REFL_SECONDARY_POOL_WGSL,
  SSSR_ROUGHNESS_ROUTING_WGSL,
  SSSR_WORK_SURFACE_WGSL
} from "../render/reflections/SssrAbi.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "./ambient_occlusion_composition.js";
import { INLINE_VBAO_MATH_WGSL, inlineVbaoPass2BWgsl } from "./ao/inline_vbao.js";
import {
  CLOSURE_PIXEL_FLAG_SLAB2,
  CLOSURE_PIXEL_FLAG_THIN_FILM,
  SPARSE_CLOSURE_POOL_READ_WGSL
} from "../gpu/SparseTileClosurePoolAbi.js";
import {
  DEFERRED_CODEC_WGSL,
  DEFERRED_LOCAL_UNPACK_WGSL,
  DEFERRED_OCT_CODEC_WGSL,
  DEFERRED_PACK_MRT_WGSL,
  DEFERRED_RECONSTRUCT_POSITION_WGSL,
  OPAQUE_DEFERRED_CLOSURE_POOL_BINDING,
  OPAQUE_DEFERRED_EXT_MASK,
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
  OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES
} from "./deferred_surface_read.js";
import { ENVIRONMENT_BRDF_WGSL } from "./native/native_environment_brdf.js";
import { NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL } from "./native/native_environment_sample.js";
import { nativeLocalLighting } from "./native/native_local_lighting.js";
import { cloudBindingsWgsl } from "./clouds.js";
import {
  DIRECTIONAL_SPECULAR_AMBIENT_OCCLUSION_WGSL,
  SPECULAR_AMBIENT_OCCLUSION_WGSL
} from "./specular_ambient_occlusion.js";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "./surface_occlusion.js";
import { vsmSamplingWgsl } from "./vsm/vsm_sampling.js";
import { atmosphereRuntimeWgsl, atmosphereUniformSunWgsl } from "./atmosphere/runtime.js";
import {
  LINEAR_REC2020_TO_REC709_WGSL,
  LINEAR_REC709_TO_REC2020_WGSL
} from "./working_color.js";

export {
  OPAQUE_DEFERRED_CLOSURE_POOL_BINDING,
  OPAQUE_DEFERRED_EXT_MASK,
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
  OPAQUE_DEFERRED_SURFACE_STRIDE_BYTES
};

/** 8 B/px rgba16float hardware FP16 local direct radiance texture stride (0 B when no local lights). */
export const OPAQUE_DEFERRED_LOCAL_DIRECT_BYTES = 8;
/** Local contact shadow texture array binding inside Group 1 (shared with NativeSurface). */
const DEFERRED_LOCAL_CONTACT_SHADOW_BINDING = 26;
/** Sun BendSSS screen-space shadow mask binding inside Group 1 (reuses retired opaque_directional slot 13). */
export const DEFERRED_SUN_BEND_SSS_BINDING = 13;
/** Capture-only lighting-term storage buffer binding inside Group 0 of the env-gi pass (M0 / C0). */
export const OPAQUE_DEFERRED_LIGHTING_TERMS_BINDING = 12;
/** Capture-only local diffuse/specular packed split texture binding inside Group 0 of the env-gi pass (B). */
export const OPAQUE_DEFERRED_LOCAL_TERMS_BINDING = 13;
/** Capture-only extended RGB sub-term storage buffer binding inside Group 0 of the env-gi pass (Card E). */
export const OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_BINDING = 14;
/** Card H/M5 inline 32-bit VBAO bindings inside Group 0 of the env-gi pass (only bound when AO != off). */
export const OPAQUE_DEFERRED_VBAO_PYRAMID_BINDING = 15;
export const OPAQUE_DEFERRED_VBAO_HALF_BINDING = 15;
export const OPAQUE_DEFERRED_VBAO_PARAMS_BINDING = 16;
/** Card H/M7 sparse dual-sharp clearcoat base pool + packed sky_frac binding inside Group 0 (only when reflections != off). */
export const OPAQUE_DEFERRED_REFL_SECONDARY_BINDING = 17;
/** Capture-only half-res GI EnvDirect diffuse/specular split textures inside Group 1 of the env-gi pass (Card E). */
export const OPAQUE_DEFERRED_HALF_GI_ENV_DIFF_BINDING = 27;
export const OPAQUE_DEFERRED_HALF_GI_ENV_SPEC_BINDING = 28;
/** Lighting-term record: 15 x u32 (30 x f16) per pixel: 5 closure terms, attributed flag, total, local_diff, sun_diff_lum, local_spec, ambient_fill. */
export const OPAQUE_DEFERRED_LIGHTING_TERMS_WORDS = 15;
export const OPAQUE_DEFERRED_LIGHTING_TERMS_BYTES = OPAQUE_DEFERRED_LIGHTING_TERMS_WORDS * 4;
/** Extended RGB sub-term record (Card E): 9 x u32 (18 x f16) per pixel: sun_diff, sun_spec, env_diff, gi_diff, env_spec, gi_spec. */
export const OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_WORDS = 9;
export const OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_BYTES = OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_WORDS * 4;

/**
 * Pure CPU mirror of Card F6 3D point-to-plane bilateral upsample weight used by
 * `deferred_upsample_half_gi` and `deferred_sample_reflection`.
 * Grazing flat surfaces (`dPlane ~ 0`, large `relZ`) retain weight near `1.0`, while
 * foreground dark pillars in front of bright parallel background walls (`dPlane >> planeTol`)
 * are hard-rejected (`weight = 0`, `accepted = false`).
 */
export function evaluateHalfGiPlaneBilateralWeight(input: {
  readonly viewDepth: number;
  readonly tapDepth: number;
  readonly dp: readonly [number, number, number];
  readonly geomNormal: readonly [number, number, number];
  readonly shadingNormal: readonly [number, number, number];
  readonly tapNormal: readonly [number, number, number];
  readonly maxRelZ?: number;
}): {
  readonly accepted: boolean;
  readonly dPlane: number;
  readonly planeTol: number;
  readonly planeHard: number;
  readonly relZ: number;
  readonly depthWeight: number;
  readonly weight: number;
} {
  const vz = Math.max(input.viewDepth, 0.05);
  const relZ = Math.abs(input.tapDepth - input.viewDepth) / vz;
  const maxRelZ = input.maxRelZ ?? 0.3;
  const dotG =
    input.dp[0] * input.geomNormal[0] +
    input.dp[1] * input.geomNormal[1] +
    input.dp[2] * input.geomNormal[2];
  const dotH =
    input.dp[0] * input.tapNormal[0] +
    input.dp[1] * input.tapNormal[1] +
    input.dp[2] * input.tapNormal[2];
  const dPlane = Math.max(Math.abs(dotG), Math.abs(dotH));
  const planeTol = Math.max(0.04, input.viewDepth * 0.018);
  const planeHard = planeTol * 2.5;
  const nd = Math.max(
    0,
    Math.min(
      1,
      input.shadingNormal[0] * input.tapNormal[0] +
        input.shadingNormal[1] * input.tapNormal[1] +
        input.shadingNormal[2] * input.tapNormal[2]
    )
  );
  if (dPlane > planeHard || relZ > maxRelZ) {
    return { accepted: false, dPlane, planeTol, planeHard, relZ, depthWeight: 0, weight: 0 };
  }
  const pd = dPlane / planeTol;
  const t = Math.max(0, Math.min(1, (dPlane - planeHard * 0.72) / (planeHard * 0.28)));
  const edgeFade = 1 - t * t * (3 - 2 * t);
  const depthWeight = (1 / (1 + pd * pd * 4)) * edgeFade;
  const nd2 = nd * nd;
  const nw = nd2 * nd2;
  return {
    accepted: true,
    dPlane,
    planeTol,
    planeHard,
    relZ,
    depthWeight,
    weight: depthWeight * nw,
  };
}

export const DEFERRED_SETTINGS_AND_VIEW_WGSL = /* wgsl */ `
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

/** Emitted into Pass 1 (NativeSurface deferred material bins) to write Split Unified MRT (`RT0..RT2`)
 * and return optional Sparse Tile Closure Pool slabs (`Slab 1 / Slab 2`) for uniform workgroup emit. */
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
) -> DeferredPackedMrt {
  let packed = deferred_pack_mrt(
    pixel,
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
  return packed;
}
`;

function deferredLocalOcclusionFunctionWgsl(_aoMode: "off" | "scalar" | "directional"): string {
  // Card H/M5: ContactAoPass is retired (0 standalone AO texture). Local direct lights use
  // material-baked micro-aperture occlusion only; indirect diffuse & specular micro-occlusion
  // runs inline via 32-bit VBAO + Bitmask-GGX inside Pass 2B.
  return /* wgsl */ `
fn native_surface_occlusion(pixel: vec2u, dims: vec2u, reverse_z: f32, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  return NativeSurfaceOcclusion(1.0, material_visibility, material_visibility, normal, normal);
}
fn deferred_surface_occlusion_packed(pixel: vec2u, dims: vec2u, reverse_z: f32, normal: vec3f, material_visibility: f32) -> vec2u {
  return vec2u(pack2x16float(vec2f(1.0, material_visibility)), 0u);
}
fn deferred_micro_visibility_packed(light_direction: vec3f, occ_packed: vec2u, shading_normal: vec3f) -> f32 {
  let vis = unpack2x16float(occ_packed.x);
  return native_micro_aperture(dot(shading_normal, light_direction), vis.y);
}
fn deferred_unpack_occlusion_packed(occ_packed: vec2u, shading_normal: vec3f) -> NativeSurfaceOcclusion {
  let vis = unpack2x16float(occ_packed.x);
  return NativeSurfaceOcclusion(1.0, vis.y, vis.y, shading_normal, shading_normal);
}
`;
}

/**
 * Card H/M5 Option 3B zero-barrier `6x6` LDS (`288 B`) depth+normal bilateral upsampler consuming
 * the ultra-lean half-resolution `32-bit VBAO + Bitmask-GGX` compute pass (`vbaoHalfResComputeWgsl`).
 * Emits 0 bindings and 0 LDS when `aoMode === "off"`.
 */
function deferredEnvOcclusionFunctionWgsl(aoMode: "off" | "scalar" | "directional", gi: boolean): string {
  const mathWgsl = gi || aoMode !== "off" ? INLINE_VBAO_MATH_WGSL : "";
  if (aoMode === "off") {
    return mathWgsl;
  }
  return /* wgsl */ `
${mathWgsl}
${inlineVbaoPass2BWgsl(OPAQUE_DEFERRED_VBAO_HALF_BINDING)}
`;
}

/**
 * Pass 2A: Dedicated high-occupancy Clustered Local Lights + Hardware LTC Texture LUT +
 * Hardware Local VSM Compare. Reads 16 B/px Layer 0 (Layer 1 only on coat/foliage pixels) and
 * writes 8 B/px rgba16float local direct radiance.
 */
export function opaqueDeferredLocalLightWgsl(profile: OpaqueDeferredLightingDescriptorProfile): string {
  const lighting = nativeLocalLighting(true, profile.localShadows, profile.localContactShadows, true, true);
  // Capture-only (lighting terms, M1 measurement fix 2026-12-10): the local pass also hands the composition the
  // luminance of its DIFFUSE part in local_direct_out.a (production writes 0 there and nothing reads it), so the
  // surface-cache comparison can match diffuse against diffuse. Production WGSL stays byte-identical.
  const terms = profile.lightingTerms === true && profile.debugView !== true;
  const DIFFUSE_RETURN = "  return reflected.diffuse + reflected.specular;";
  if (terms && !lighting.source.includes(DIFFUSE_RETURN)) {
    throw new Error("opaqueDeferredLocalLightWgsl: lighting-terms hook lost its anchor in nativeLocalLighting");
  }
  const localLighting = terms
    ? {
        ...lighting,
        source: lighting.source.replace(
          DIFFUSE_RETURN,
          `  lighting_terms_local_diffuse = reflected.diffuse;\n  lighting_terms_local_specular = reflected.specular;\n${DIFFUSE_RETURN}`
        )
      }
    : lighting;
  const directoryDecl = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!.replace(
    "var<storage, read> lighting_directory",
    "var<storage, read_write> lighting_directory"
  );
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${ENVIRONMENT_BRDF_WGSL}${terms ? "\nvar<private> lighting_terms_local_diffuse: vec3f;\nvar<private> lighting_terms_local_specular: vec3f;" : ""}
${localLighting.source}
${XE_GTAO_DIRECTIONAL_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_LOCAL_UNPACK_WGSL}

// Group 0: Split Unified MRT G-Buffer (RT0..RT2 + Sparse Closure Pool), depth, and 8 B/px FP16 local-direct output
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;${terms ? "\n@group(0) @binding(7) var local_terms_out: texture_storage_2d<rgba32uint, write>;" : ""}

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
  if (lighting_mode != 0u && lighting_mode != 4u) {${terms ? "\n    textureStore(local_terms_out, vec2i(pixel), vec4u(0u));" : ""}
    return;
  }
  // Coherent scalar early-out when no direct point/spot/authored-directional lights are active (daytime).
  let abi_diff =
    (local_data.abi ^ 1u) |
    (local_data.epoch ^ local_parameters.context.x) |
    (local_data.frame ^ local_parameters.context.y) |
    (local_data.frame ^ shading_view.frame_index) |
    (local_parameters.grid.x ^ shading_view.width) |
    (local_parameters.grid.y ^ shading_view.height) |
    (local_data.publication ^ local_parameters.context.z) |
    (local_data.admitted ^ local_parameters.context.w) |
    (local_data.flags & 12u);
  let abi_ok = abi_diff == 0u;
  if (abi_ok && local_data.admitted == 0u && directional_lights_iteration_mask(&node) == 0u) {
    textureStore(local_direct_out, vec2i(pixel), vec4f(0.0));${terms ? "\n    textureStore(local_terms_out, vec2i(pixel), vec4u(0u));" : ""}
    return;
  }

  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {${terms ? "\n    textureStore(local_terms_out, vec2i(pixel), vec4u(0u));" : ""}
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
      textureStore(local_direct_out, vec2i(pixel), vec4f(0.0));${terms ? "\n      textureStore(local_terms_out, vec2i(pixel), vec4u(0u));" : ""}
      return;
    }
  }
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {${terms ? "\n    textureStore(local_terms_out, vec2i(pixel), vec4u(0u));" : ""}
    return;
  }

  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let direction = native_safe_normal(settings.camera_position_exposure.xyz - position, mapped_normal);

  // M3 Cost Card: defer RT0.a + XeGTAO ao_visibility unpack lazily inside shade_standard_material_direct
  // until at least one light passes backface culling and shadow > 0 (0 ULP difference; skips ~85% of
  // RT0/AO bandwidth on occluded hall pixels).
  let local_direct = shade_standard_material_direct(
    pixel,
    dims,
    reverse_z,
    rt2,
    position,
    mapped_normal,
    direction,
    view_depth
  ) * deferred_read_canopy_atten(pixel, rt2.y);

  let pre_exp = max(settings.camera_position_exposure.w, 1.0e-6);
  textureStore(local_direct_out, vec2i(pixel), vec4f(clamp(local_direct * pre_exp, vec3f(0.0), vec3f(65504.0)), 0.0));${
    terms
      ? `
  let can_terms = deferred_read_canopy_atten(pixel, rt2.y);
  let ld_terms = clamp(lighting_terms_local_diffuse * can_terms * pre_exp, vec3f(0.0), vec3f(65504.0));
  let ls_terms = clamp(lighting_terms_local_specular * can_terms * pre_exp, vec3f(0.0), vec3f(65504.0));
  textureStore(local_terms_out, vec2i(pixel), vec4u(
    pack2x16float(ld_terms.rg),
    pack2x16float(vec2f(ld_terms.b, ls_terms.r)),
    pack2x16float(ls_terms.gb),
    1u
  ));`
      : ""
  }
}
`;
}

function restirClusterListHelpersWgsl(): string {
  return /* wgsl */ `
${localLightConsumerHelpersWgsl("local_data", "local_light")}
fn restir_pixel_light_count(range_count: u32) -> u32 {
  return local_light_receiver_count(range_count);
}

fn restir_pixel_light_tuple(index: u32, range_offset: u32, range_count: u32) -> u32 {
  return local_light_receiver_tuple(index, range_offset, range_count);
}

fn restir_unique_all_tuple(index: u32) -> u32 {
  let t = local_light_all_tuple(index);
  for (var k = 0u; k < index; k++) {
    if (local_light_all_tuple(k) == t) {
      return RESTIR_NULL_LIGHT;
    }
  }
  return t;
}
`;
}

function restirAuthoredDirectionalsWgsl(): string {
  return /* wgsl */ `
fn restir_shade_authored_directionals_split(
  geometry: SurfaceGeometry,
  material: StandardMaterial,
  occlusion: NativeSurfaceOcclusion
) -> ReflectedLight {
  var reflected: ReflectedLight;
  var directional_mask = directional_lights_iteration_mask(&node);
  while (directional_mask != 0u) {
    let slot = countTrailingZeros(directional_mask);
    directional_mask &= ~(1u << slot);
    let source = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    var incident = get_directional_light_info(source);
    incident.color *= native_light_visibility(1.0, native_micro_visibility(incident.direction, occlusion));
    re_direct_physical(incident, geometry, material, &reflected);
  }
  return reflected;
}

fn restir_shade_authored_directionals(
  geometry: SurfaceGeometry,
  material: StandardMaterial,
  occlusion: NativeSurfaceOcclusion
) -> vec3f {
  let reflected = restir_shade_authored_directionals_split(geometry, material, occlusion);
  return reflected.diffuse + reflected.specular;
}
`;
}

function restirShadingPreludeWgsl(localShadows: boolean, singleTapLocalVsm = false): string {
  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${LIGHT_DATABASE_READ_WGSL}
${ENVIRONMENT_BRDF_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${ltcGgxWgsl(true)}
${localShadows ? vsmLocalSamplingWgsl(singleTapLocalVsm) : ""}
`;
}

/**
 * V2-W2 (W2-B, Dispatch 1/3): Ultra-low-VGPR (~16 VGPR) 2x2 Quad Classifier for Split Compute Software VRS.
 * Runs at half-res (1 thread per 2x2 quad, @workgroup_size(8, 8)) and compacts active quads into one shared
 * `vrs_quads` u32 buffer: Coarse matte/coherent quads grow from index 0 up; Fine glossy/coat/edge quads grow
 * from `max_quads - 1` down; sky-only quads are discarded completely (0 work items).
 */
export function opaqueDeferredRestirModeAVrsClassifyWgsl(useSubgroups = false): string {
  return /* wgsl */ `${useSubgroups ? "enable subgroups;\n" : ""}
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(3) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(4) var mega_diff_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var<storage, read_write> vrs_quads: array<u32>;
@group(0) @binding(6) var<storage, read_write> vrs_meta: array<atomic<u32>>;
@group(0) @binding(7) var mega_spec_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var<storage, read> deferred_closure_pool: array<vec4u>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
${LOCAL_LIGHT_TYPES_WGSL}
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;

var<workgroup> wg_c_cnt: atomic<u32>;
var<workgroup> wg_f_cnt: atomic<u32>;
var<workgroup> wg_cc_cnt: atomic<u32>;
var<workgroup> wg_c_base: u32;
var<workgroup> wg_f_base: u32;
var<workgroup> wg_cc_base: u32;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  let base = id.xy * 2u;
  let in_quad = id.x < half_dims.x && id.y < half_dims.y;

  // Uniform early exits BEFORE any workgroupBarrier.
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }
  let abi_diff =
    (local_data.abi ^ 1u) |
    (local_data.epoch ^ local_parameters.context.x) |
    (local_data.frame ^ local_parameters.context.y) |
    (local_data.frame ^ shading_view.frame_index) |
    (local_parameters.grid.x ^ shading_view.width) |
    (local_parameters.grid.y ^ shading_view.height) |
    (local_data.publication ^ local_parameters.context.z) |
    (local_data.admitted ^ local_parameters.context.w) |
    (local_data.flags & 12u);
  let abi_ok = abi_diff == 0u;
  if (!abi_ok) {
    if (in_quad) {
      for (var q = 0u; q < 4u; q++) {
        let p = base + vec2u(q & 1u, q >> 1u);
        if (p.x < dims.x && p.y < dims.y) {
          textureStore(mega_diff_out, vec2i(p), vec4f(0.0));
          textureStore(mega_spec_out, vec2i(p), vec4f(vec3f(65504.0), 0.0));
        }
      }
    }
    return;
  }
  let dir_mask = directional_lights_iteration_mask(&node);
  if (local_data.admitted == 0u && dir_mask == 0u) {
    if (in_quad) {
      for (var q = 0u; q < 4u; q++) {
        let p = base + vec2u(q & 1u, q >> 1u);
        if (p.x < dims.x && p.y < dims.y) {
          textureStore(mega_diff_out, vec2i(p), vec4f(0.0));
          textureStore(mega_spec_out, vec2i(p), vec4f(0.0));
        }
      }
    }
    return;
  }

  if (lid == 0u) {
    atomicStore(&wg_c_cnt, 0u);
    atomicStore(&wg_f_cnt, 0u);
    atomicStore(&wg_cc_cnt, 0u);
  }
  workgroupBarrier();

  var kind = 0u; // 0 = sky/empty, 1 = coarse 2x2 matte, 2 = fine 1x1, 3 = coarse 2x2 planar clearcoat
  if (in_quad) {
    let full_quad = (base.x + 1u) < dims.x && (base.y + 1u) < dims.y;
    let is_subres = dims.x < 1600u;
    let vrs_r_min = 0.26;
    let vrs_z_tol = 0.065;
    var valid_count = 0u;
    var z0 = 0.0;
    var dz_max = 0.0;
    var r_min = 1.0;
    var r_max = 0.0;
    var f0_max = 0.0;
    var special_flags = 0u;
    var rt2_q = array<vec2u, 4>(vec2u(0u), vec2u(0u), vec2u(0u), vec2u(0u));

    for (var q = 0u; q < 4u; q++) {
      let p = base + vec2u(q & 1u, q >> 1u);
      if (p.x >= dims.x || p.y >= dims.y) {
        continue;
      }
      let rz = textureLoad(scene_depth, vec2i(p), 0);
      if (rz > 0.0 && rz <= 1.0) {
        let rt2 = textureLoad(deferred_rt2, vec2i(p), 0).xy;
        if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
          let rt1 = textureLoad(deferred_rt1, vec2i(p), 0);
          let r = deferred_decode_roughness(rt1.a);
          if (valid_count == 0u) {
            z0 = rz;
          } else {
            dz_max = max(dz_max, abs(rz - z0));
          }
          r_min = min(r_min, r);
          r_max = max(r_max, r);
          f0_max = max(f0_max, max(rt1.r, max(rt1.g, rt1.b)));
          special_flags |= rt2.y & (${OPAQUE_DEFERRED_FLAG_COAT}u | ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u | ${OPAQUE_DEFERRED_FLAG_CANOPY}u);
          rt2_q[q] = rt2;
          valid_count += 1u;
        }
      }
    }

    if (valid_count > 0u) {
      kind = 2u;
      let vrs_r_span = select(0.18, 0.40, r_min >= 0.45);
      // Fast reject before octahedral normal decoding on glossy, metallic-glossy, translucency, silhouette, or depth-edge quads!
      if (
        full_quad &&
        valid_count == 4u &&
        special_flags == 0u &&
        (f0_max <= 0.35 || r_min >= 0.42) &&
        r_min >= vrs_r_min &&
        (r_max - r_min) <= vrs_r_span &&
        dz_max <= z0 * vrs_z_tol
      ) {
        let vrs_gn_min = select(0.95, 0.96, is_subres);
        let vrs_mn_min = select(
          select(0.68, 0.55, r_min >= 0.48),
          select(0.70, 0.58, r_min >= 0.48),
          is_subres
        );
        let gn0 = deferred_unpack_oct8((rt2_q[0].y >> 8u) & 0xffffu);
        let gnd1 = dot(gn0, deferred_unpack_oct8((rt2_q[1].y >> 8u) & 0xffffu));
        let gnd2 = dot(gn0, deferred_unpack_oct8((rt2_q[2].y >> 8u) & 0xffffu));
        let gnd3 = dot(gn0, deferred_unpack_oct8((rt2_q[3].y >> 8u) & 0xffffu));
        if (min(gnd1, min(gnd2, gnd3)) >= vrs_gn_min) {
          let n0 = deferred_oct_decode(unpack2x16snorm(rt2_q[0].x));
          let nd1 = dot(n0, deferred_oct_decode(unpack2x16snorm(rt2_q[1].x)));
          let nd2 = dot(n0, deferred_oct_decode(unpack2x16snorm(rt2_q[2].x)));
          let nd3 = dot(n0, deferred_oct_decode(unpack2x16snorm(rt2_q[3].x)));
          if (min(nd1, min(nd2, nd3)) >= vrs_mn_min) {
            kind = 1u;
          }
        }
      } else if (
        full_quad &&
        valid_count == 4u &&
        special_flags == ${OPAQUE_DEFERRED_FLAG_COAT}u &&
        f0_max <= 0.35 &&
        r_min >= 0.18 &&
        (r_max - r_min) <= 0.26 &&
        dz_max <= z0 * 0.075 &&
        closure_pool_active()
      ) {
        // Planar smooth clearcoat (e.g. sealed epoxy floor reflecting wide overhead bay lights):
        // verify geometric normal, shading normal, coat roughness >= 0.06, and smooth coat normal before 2x2 VRS.
        let gn0 = deferred_unpack_oct8((rt2_q[0].y >> 8u) & 0xffffu);
        let gnd1 = dot(gn0, deferred_unpack_oct8((rt2_q[1].y >> 8u) & 0xffffu));
        let gnd2 = dot(gn0, deferred_unpack_oct8((rt2_q[2].y >> 8u) & 0xffffu));
        let gnd3 = dot(gn0, deferred_unpack_oct8((rt2_q[3].y >> 8u) & 0xffffu));
        if (min(gnd1, min(gnd2, gnd3)) >= 0.985) {
          let n0 = deferred_oct_decode(unpack2x16snorm(rt2_q[0].x));
          let n1 = deferred_oct_decode(unpack2x16snorm(rt2_q[1].x));
          let n2 = deferred_oct_decode(unpack2x16snorm(rt2_q[2].x));
          let n3 = deferred_oct_decode(unpack2x16snorm(rt2_q[3].x));
          if (min(dot(n0, n1), min(dot(n0, n2), dot(n0, n3))) >= 0.92) {
            let s1_0 = closure_pool_load_slab1(base);
            let s1_1 = closure_pool_load_slab1(base + vec2u(1u, 0u));
            let s1_2 = closure_pool_load_slab1(base + vec2u(0u, 1u));
            let s1_3 = closure_pool_load_slab1(base + vec2u(1u, 1u));
            if (s1_0.valid && s1_1.valid && s1_2.valid && s1_3.valid) {
              let cr0 = closure_slab1_coat_roughness(s1_0);
              let cr1 = closure_slab1_coat_roughness(s1_1);
              let cr2 = closure_slab1_coat_roughness(s1_2);
              let cr3 = closure_slab1_coat_roughness(s1_3);
              let cr_min = min(min(cr0, cr1), min(cr2, cr3));
              let cr_max = max(max(cr0, cr1), max(cr2, cr3));
              if (cr_min >= 0.06 && (cr_max - cr_min) <= 0.16) {
                let cn0 = closure_slab1_coat_normal(s1_0, n0);
                let cnd1 = dot(cn0, closure_slab1_coat_normal(s1_1, n1));
                let cnd2 = dot(cn0, closure_slab1_coat_normal(s1_2, n2));
                let cnd3 = dot(cn0, closure_slab1_coat_normal(s1_3, n3));
                if (min(cnd1, min(cnd2, cnd3)) >= 0.92) {
                  kind = 3u;
                }
              }
            }
          }
        }
      }
    }
  }

  ${
    useSubgroups
      ? `let is_c = select(0u, 1u, kind == 1u);
  let is_f = select(0u, 1u, kind == 2u);
  let is_cc = select(0u, 1u, kind == 3u);
  let sg_c_tot = subgroupAdd(is_c);
  let sg_c_off = subgroupExclusiveAdd(is_c);
  let sg_f_tot = subgroupAdd(is_f);
  let sg_f_off = subgroupExclusiveAdd(is_f);
  let sg_cc_tot = subgroupAdd(is_cc);
  let sg_cc_off = subgroupExclusiveAdd(is_cc);
  var sg_c_base = 0u;
  var sg_f_base = 0u;
  var sg_cc_base = 0u;
  if (subgroupElect()) {
    if (sg_c_tot > 0u) { sg_c_base = atomicAdd(&wg_c_cnt, sg_c_tot); }
    if (sg_f_tot > 0u) { sg_f_base = atomicAdd(&wg_f_cnt, sg_f_tot); }
    if (sg_cc_tot > 0u) { sg_cc_base = atomicAdd(&wg_cc_cnt, sg_cc_tot); }
  }
  let local_off = select(
    select(
      subgroupBroadcastFirst(sg_cc_base) + sg_cc_off,
      subgroupBroadcastFirst(sg_f_base) + sg_f_off,
      kind == 2u
    ),
    subgroupBroadcastFirst(sg_c_base) + sg_c_off,
    kind == 1u
  );`
      : `var local_off = 0u;
  if (kind == 1u) {
    local_off = atomicAdd(&wg_c_cnt, 1u);
  } else if (kind == 2u) {
    local_off = atomicAdd(&wg_f_cnt, 1u);
  } else if (kind == 3u) {
    local_off = atomicAdd(&wg_cc_cnt, 1u);
  }`
  }
  workgroupBarrier();

  if (lid == 0u) {
    let c_n = atomicLoad(&wg_c_cnt);
    if (c_n > 0u) {
      let c_b = atomicAdd(&vrs_meta[3], c_n);
      wg_c_base = c_b;
      atomicMax(&vrs_meta[0], (c_b + c_n + 63u) >> 6u);
    }
    let f_n = atomicLoad(&wg_f_cnt);
    if (f_n > 0u) {
      let f_b = atomicAdd(&vrs_meta[7], f_n);
      wg_f_base = f_b;
      atomicMax(&vrs_meta[4], (f_b + f_n + 15u) >> 4u);
    }
    let cc_n = atomicLoad(&wg_cc_cnt);
    if (cc_n > 0u) {
      let cc_b = atomicAdd(&vrs_meta[11], cc_n);
      wg_cc_base = cc_b;
      atomicMax(&vrs_meta[8], (cc_b + cc_n + 63u) >> 6u);
    }
  }
  workgroupBarrier();

  let max_quads = half_dims.x * half_dims.y;
  if (kind == 1u) {
    vrs_quads[wg_c_base + local_off] = (id.x & 0xffffu) | (id.y << 16u);
  } else if (kind == 3u) {
    vrs_quads[max_quads + wg_cc_base + local_off] = (id.x & 0xffffu) | (id.y << 16u);
  } else if (kind == 2u) {
    vrs_quads[max_quads * 2u - 1u - (wg_f_base + local_off)] = (id.x & 0xffffu) | (id.y << 16u);
  }
}
`;
}

/**
 * V2-W2 (W2-B, Dispatch 2/3): Lean ~44-VGPR Coarse 2x2 Quad Shader (`@workgroup_size(64)`).
 * Statically omits clearcoat, translucency, canopy, RT3, and Top-2 glossy MRP (all coarse quads have
 * r >= 0.32 and zero special flags). Evaluates 1 RIS light with demodulated diffuse = 1.0 and writes all
 * 4 pixels of the 2x2 quad multiplying by full-res per-pixel RT0 albedo (4x fewer threads & 2x SM occupancy).
 */
export function opaqueDeferredRestirModeACoarseWgsl(profile: OpaqueDeferredLightingDescriptorProfile): string {
  const directoryDecl = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!;
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${restirShadingPreludeWgsl(false)}
${XE_GTAO_DIRECTIONAL_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_LOCAL_UNPACK_WGSL}
${RESTIR_DI_CORE_WGSL}
${restirWgCacheHelpersWgsl(16)}
${restirShadeHelpersWgsl(false, profile.localContactShadows, true, 16, true)}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var mega_diff_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(7) var<storage, read> vrs_quads: array<u32>;
@group(0) @binding(8) var<storage, read> vrs_meta: array<u32>;
@group(0) @binding(9) var mega_spec_out: texture_storage_2d<rgba16float, write>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
${LOCAL_LIGHT_TYPES_WGSL}
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
${directoryDecl}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${deferredLocalOcclusionFunctionWgsl(profile.ambientOcclusion)}
${profile.localContactShadows ? `@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

${restirClusterListHelpersWgsl()}
${restirAuthoredDirectionalsWgsl()}

// Bank-conflict-free per-lane phat scratch (16 lights x 64 lanes = 4 KiB LDS, 0 barriers):
// enables exact single-U blue-noise Inverse-CDF sampling with 0 inter-step correlation and 0 frame-global bias.
var<workgroup> wg_phat: array<f32, 1024>;

@compute @workgroup_size(64)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let wg_admitted = select(0u, local_data.admitted, local_data.abi == 1u && local_data.admitted <= 16u);
  if (lid < wg_admitted) {
    wg_lights[lid] = restir_load_cached_light(restir_unique_all_tuple(lid));
  }
  workgroupBarrier();

  let gid = id.x;
  if (gid >= vrs_meta[3]) {
    return;
  }
  let dims = settings.dimensions.xy;
  let packed = vrs_quads[gid];
  let qx = packed & 0xffffu;
  let qy = packed >> 16u;
  let base = vec2u(qx, qy) * 2u;
  let anchor_sel = (qx ^ qy) & 3u;
  let pixel = base + vec2u(anchor_sel & 1u, anchor_sel >> 1u);

  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let dir_mask = directional_lights_iteration_mask(&node);

  var cluster_empty = false;
  if (local_data.mode == 2u) {
    let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
    let range = final_pixel_receiver_lookup(local_light_cluster(pixel, view_depth, local_parameters));
    cluster_empty = range.count == 0u && local_data.global_count == 0u;
    if (cluster_empty && dir_mask == 0u) {
      for (var q = 0u; q < 4u; q++) {
        let p = base + vec2u(q & 1u, q >> 1u);
        textureStore(mega_diff_out, vec2i(p), vec4f(0.0));
        textureStore(mega_spec_out, vec2i(p), vec4f(0.0));
      }
      return;
    }
  }

  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - position, mapped_normal);

  var s0_idx = 0xffu;
  var s1_idx = 0xffu;
  var s0_dw = 0.0;
  var s1_dw = 0.0;
  var shade_count = 0u;
  if (!cluster_empty && wg_admitted == 1u) {
    s0_idx = 0u;
    s0_dw = 1.0;
    shade_count = 1u;
  } else if (!cluster_empty && wg_admitted >= 2u) {
    // Lean 2-slot Top-1 Deterministic + Unbiased Residual RIS (running-max demotion) using restir_wg_phat:
    // Coarse quads are exclusively non-coat, low-F0 (<= 0.35), matte dielectrics fed into ReBLUR-lite
    // denoise, so sharing exact unbiased (top_d + res_d) weights for diffuse and broad specular eliminates
    // 16x MRP evals and halves contact shadows, LTC evals, and live VGPRs with zero white-dot snow.
    var top_d_idx = 0xffu;
    var top_d_ev = 0.0;
    var res_d_idx = 0xffu;
    var res_d_ev = 0.0;
    var total_w = 0.0;
    for (var i = 0u; i < wg_admitted; i++) {
      let phat = restir_wg_phat(i, position, mapped_normal, settings.camera_position_exposure.xyz, false);
      wg_phat[i * 64u + lid] = phat;
      if (phat > 0.0) {
        total_w += phat;
        if (phat > top_d_ev) {
          top_d_idx = i;
          top_d_ev = phat;
        }
      }
    }
    let res_d_wsum = max(total_w - top_d_ev, 0.0);
    if (res_d_wsum > 0.0) {
      // Exact single-U Inverse-CDF with spatial Jimenez IGN + exact 24-bit Weyl golden-ratio temporal rotation.
      let phi_t = f32((shading_view.frame_index * 2654435769u) >> 8u) * (1.0 / 16777216.0);
      let ign_c = fract(fract(52.9829189 * fract(0.06711056 * f32(qx) + 0.00583715 * f32(qy))) + phi_t);
      let cdf_target = ign_c * res_d_wsum;
      var cdf = 0.0;
      for (var i = 0u; i < wg_admitted; i++) {
        if (i == top_d_idx) {
          continue;
        }
        let w = wg_phat[i * 64u + lid];
        if (w > 0.0) {
          res_d_idx = i;
          res_d_ev = w;
          cdf += w;
          if (cdf >= cdf_target) {
            break;
          }
        }
      }
    }
    if (top_d_idx != 0xffu) {
      s0_idx = top_d_idx;
      s0_dw = 1.0;
      shade_count = 1u;
    }
    if (res_d_idx != 0xffu && res_d_ev > 0.0) {
      let dw = res_d_wsum / res_d_ev;
      if (shade_count == 0u) {
        s0_idx = res_d_idx;
        s0_dw = dw;
        shade_count = 1u;
      } else {
        s1_idx = res_d_idx;
        s1_dw = dw;
        shade_count = 2u;
      }
    }
  }

  if (shade_count == 0u && dir_mask == 0u) {
    for (var q = 0u; q < 4u; q++) {
      let p = base + vec2u(q & 1u, q >> 1u);
      textureStore(mega_diff_out, vec2i(p), vec4f(0.0));
      textureStore(mega_spec_out, vec2i(p), vec4f(0.0));
    }
    return;
  }

  var s0_sh = 1.0;
  var s1_sh = 1.0;
  ${
    profile.localContactShadows
      ? `let geom_n_cs = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  for (var si = 0u; si < shade_count; si++) {
    let idx = select(s1_idx, s0_idx, si == 0u);
    let sh = restir_eval_local_shadow_for_light(wg_lights[idx].light_info.x, idx, position, geom_n_cs, mapped_normal, vec2f(pixel) + vec2f(0.5), false);
    if (si == 0u) { s0_sh = sh; } else { s1_sh = sh; }
  }`
      : ""
  }

  let mat_occ_anchor = textureLoad(deferred_rt0, vec2i(pixel), 0).a;
  let occ_packed = deferred_surface_occlusion_packed(pixel, dims, reverse_z, mapped_normal, mat_occ_anchor);

  var acc_diff = vec3f(0.0);
  var acc_spec = vec3f(0.0);
  if (dir_mask != 0u) {
    let mat_d = deferred_unpack_local_fast(pixel, mapped_normal);
    let geom_d = SurfaceGeometry(mapped_normal, deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu), position, view_dir);
    let dir_r = restir_shade_authored_directionals_split(geom_d, mat_d, deferred_unpack_occlusion_packed(occ_packed, mapped_normal));
    acc_diff += dir_r.diffuse;
    acc_spec += dir_r.specular;
  }
  var ltc_ctx: LtcPixelContext;
  ltc_ctx.flags_coat_f = 0u;
  for (var si = 0u; si < shade_count; si++) {
    let sh = select(s1_sh, s0_sh, si == 0u);
    if (sh <= 0.0) {
      continue;
    }
    let idx = select(s1_idx, s0_idx, si == 0u);
    let dw = select(s1_dw, s0_dw, si == 0u);
    restir_shade_preshadowed_split(
      RESTIR_NULL_LIGHT,
      idx,
      sh,
      pixel,
      rt2,
      position,
      mapped_normal,
      view_dir,
      occ_packed,
      &ltc_ctx,
      dw,
      pack2x16float(vec2f(dw, 0.0)),
      false,
      &acc_diff,
      &acc_spec
    );
  }

  let out_diff = vec4f(clamp(acc_diff, vec3f(0.0), vec3f(65504.0)), 1.0);
  let out_spec = vec4f(clamp(acc_spec, vec3f(0.0), vec3f(65504.0)), 1.0);
  for (var q = 0u; q < 4u; q++) {
    let p = base + vec2u(q & 1u, q >> 1u);
    textureStore(mega_diff_out, vec2i(p), out_diff);
    textureStore(mega_spec_out, vec2i(p), out_spec);
  }
}
`;
}

/**
 * V2-W2 (W2-B, Dispatch 3/3): Lean 64-Thread Fine 1x1 Mode A Shader (`@workgroup_size(64)`).
 * Runs ONLY on fine quads (glossy epoxy, clearcoat, translucency, depth/normal edges) with zero VRS LDS
 * overhead, keeping exact 64-thread Turing occupancy and 100% 1x1 visual parity.
 */
export function opaqueDeferredRestirModeAWgsl(
  profile: OpaqueDeferredLightingDescriptorProfile,
  coarseQuad = false
): string {
  const directoryDecl = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!;
  const storeZero = coarseQuad
    ? `for (var q = 0u; q < 4u; q++) {
        let p = base + vec2u(q & 1u, q >> 1u);
        textureStore(mega_diff_out, vec2i(p), vec4f(0.0));
        textureStore(mega_spec_out, vec2i(p), vec4f(0.0));
      }`
    : `textureStore(mega_diff_out, vec2i(pixel), vec4f(0.0));
      textureStore(mega_spec_out, vec2i(pixel), vec4f(0.0));`;
  const storeResult = coarseQuad
    ? `let out_diff = vec4f(clamp(demod_diff * canopy_atten, vec3f(0.0), vec3f(65504.0)), 1.0);
  let out_spec = vec4f(clamp(spec_and_dir * canopy_atten, vec3f(0.0), vec3f(65504.0)), 1.0);
  for (var q = 0u; q < 4u; q++) {
    let p = base + vec2u(q & 1u, q >> 1u);
    textureStore(mega_diff_out, vec2i(p), out_diff);
    textureStore(mega_spec_out, vec2i(p), out_spec);
  }`
    : `textureStore(mega_diff_out, vec2i(pixel), vec4f(clamp(demod_diff * canopy_atten, vec3f(0.0), vec3f(65504.0)), 1.0));
  textureStore(mega_spec_out, vec2i(pixel), vec4f(clamp(spec_and_dir * canopy_atten, vec3f(0.0), vec3f(65504.0)), 1.0));`;
  const quadDecode = coarseQuad
    ? `let gid = id.x;
  if (gid >= vrs_meta[11]) {
    return;
  }
  let dims = settings.dimensions.xy;
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  let max_quads = half_dims.x * half_dims.y;
  let packed = vrs_quads[max_quads + gid];
  let qx = packed & 0xffffu;
  let qy = packed >> 16u;
  let base = vec2u(qx, qy) * 2u;
  let anchor_sel = (qx ^ qy) & 3u;
  let pixel = base + vec2u(anchor_sel & 1u, anchor_sel >> 1u);`
    : `let q_idx = id.x >> 2u;
  if (q_idx >= vrs_meta[7]) {
    return;
  }
  let dims = settings.dimensions.xy;
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  let max_quads = half_dims.x * half_dims.y;
  let packed = vrs_quads[max_quads * 2u - 1u - q_idx];
  let lane_q = id.x & 3u;
  let pixel = vec2u(packed & 0xffffu, packed >> 16u) * 2u + vec2u(lane_q & 1u, lane_q >> 1u);
  if (pixel.x >= dims.x || pixel.y >= dims.y) {
    return;
  }`;
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${restirShadingPreludeWgsl(false)}
${XE_GTAO_DIRECTIONAL_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_LOCAL_UNPACK_WGSL}
${RESTIR_DI_CORE_WGSL}
${restirWgCacheHelpersWgsl(16)}
${restirShadeHelpersWgsl(false, profile.localContactShadows, true, 16)}

// Group 0: Split Unified MRT G-Buffer (RT0/RT1/RT2/RT3), depth, local-direct output, and VRS quad queue
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var mega_diff_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(7) var<storage, read> vrs_quads: array<u32>;
@group(0) @binding(8) var<storage, read> vrs_meta: array<u32>;
@group(0) @binding(9) var mega_spec_out: texture_storage_2d<rgba16float, write>;

// Group 1: Local lighting and AO (read-only lighting_directory)
@group(1) @binding(0) var<storage, read> node: array<u32>;
${LOCAL_LIGHT_TYPES_WGSL}
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
${directoryDecl}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${deferredLocalOcclusionFunctionWgsl(profile.ambientOcclusion)}
${profile.localContactShadows ? `@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

${restirClusterListHelpersWgsl()}
${restirAuthoredDirectionalsWgsl()}

// Bank-conflict-free per-lane phat scratch (16 lights x 64 lanes = 4 KiB LDS, 0 barriers):
// enables exact single-U blue-noise Inverse-CDF sampling with 0 inter-step correlation and 0 frame-global bias.
var<workgroup> wg_phat: array<f32, 1024>;

@compute @workgroup_size(64)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let wg_admitted = select(0u, local_data.admitted, local_data.abi == 1u && local_data.admitted <= 16u);
  if (lid < wg_admitted) {
    wg_lights[lid] = restir_load_cached_light(restir_unique_all_tuple(lid));
  }
  workgroupBarrier();

  ${quadDecode}

  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    return;
  }
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let dir_mask = directional_lights_iteration_mask(&node);

  var cluster_empty = false;
  if (local_data.mode == 2u) {
    let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
    let range = final_pixel_receiver_lookup(local_light_cluster(pixel, view_depth, local_parameters));
    cluster_empty = range.count == 0u && local_data.global_count == 0u;
    if (cluster_empty && dir_mask == 0u) {
      ${storeZero}
      return;
    }
  }

  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
    return;
  }

  // Phase 1: Ultra-low-VGPR Candidate RIS + Top-3 MRP + Contact Shadow.
  // Pack slot indices + (bw, cw) pairs and keep rt3/f0/coat_normal strictly scoped to Phase 1
  // so peak VGPRs drop below 96 (2x Turing warp occupancy on Warehouse epoxy floor).
  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - position, mapped_normal);
  let has_coat = (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;

  var s0_idx = 0xffu;
  var s1_idx = 0xffu;
  var s2_idx = 0xffu;
  var s3_idx = 0xffu;
  var has_top_d = false;
  var s1_dw = 0.0;
  var s0_bcw = 0u;
  var s1_bcw = 0u;
  var s2_bcw = 0u;
  var s3_bcw = 0u;
  var shade_count = 0u;

  {
    let rt1_p1 = textureLoad(deferred_rt1, vec2i(pixel), 0);
    let r_p1 = deferred_decode_roughness(rt1_p1.a);
    let spec_luma_p1 = restir_luma(rt1_p1.rgb * rt1_p1.rgb);
    var coat_factor_p1 = 0.0;
    var coat_rough_p1 = 1.0;
    var coat_normal_p1 = mapped_normal;
    if (has_coat && closure_pool_active()) {
      let s1_p1 = closure_pool_load_slab1(pixel);
      coat_factor_p1 = closure_slab1_coat_weight(s1_p1);
      if (coat_factor_p1 > 0.0) {
        coat_rough_p1 = closure_slab1_coat_roughness(s1_p1);
        coat_normal_p1 = closure_slab1_coat_normal(s1_p1, mapped_normal);
      }
    }

    if (!cluster_empty && wg_admitted == 1u) {
      s0_idx = 0u;
      has_top_d = true;
      s0_bcw = pack2x16float(vec2f(1.0, select(0.0, 1.0, coat_factor_p1 > 0.0)));
      shade_count = 1u;
    } else if (!cluster_empty && wg_admitted >= 2u) {
      let relaxed_hemi = (rt2.y & (${OPAQUE_DEFERRED_FLAG_COAT}u | ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u)) != 0u;
      let glossy_w_base = restir_glossy_weight(r_p1);
      var glossy_w_coat = 0.0;
      if (coat_factor_p1 > 0.0) {
        glossy_w_coat = restir_glossy_weight(coat_rough_p1);
      }
      let need_top2 = glossy_w_base > 0.0 || glossy_w_coat > 0.0;
      let use_coat_refl = coat_factor_p1 > 0.0 && glossy_w_coat > glossy_w_base;
      let refl_n = select(mapped_normal, coat_normal_p1, use_coat_refl);
      let distinct_refl_n = use_coat_refl && dot(coat_normal_p1, mapped_normal) < 0.999;
      let refl_dir = reflect(-view_dir, refl_n);
      let rough_min = select(r_p1, min(r_p1, coat_rough_p1), coat_factor_p1 > 0.0);
      let alpha_min = rough_min * rough_min;
      let dom_dir = restir_ggx_dom_dir(refl_n, refl_dir, clamp(alpha_min, 0.004, 1.0));
      let spec_boost_w =
        (1.0 - glossy_w_base) *
        clamp(spec_luma_p1 * 3.0, 0.12, 2.5) *
        select(0.0, 1.0, r_p1 < 0.72 && (r_p1 < 0.55 || spec_luma_p1 > 0.08));

      var top_d_idx = 0xffu;
      var top_d_ev = 0.0;
      var diff_idx = 0xffu;
      var diff_phat = 0.0;
      var total_w_d = 0.0;
      var top0_idx = 0xffu;
      var top0_score = 0.0;
      var top1_idx = 0xffu;
      var top1_score = 0.0;
      var top2_idx = 0xffu;
      var top2_score = 0.0;

      for (var i = 0u; i < wg_admitted; i++) {
        let ev = restir_wg_eval_mode_a(
          i,
          position,
          view_dir,
          mapped_normal,
          refl_n,
          dom_dir,
          alpha_min,
          spec_boost_w,
          relaxed_hemi,
          need_top2,
          distinct_refl_n,
          top2_score
        );
        wg_phat[i * 64u + lid] = ev.x;
        if (ev.x > 0.0) {
          total_w_d += ev.x;
          if (ev.x > top_d_ev) {
            top_d_idx = i;
            top_d_ev = ev.x;
          }
        }
        if (need_top2 && ev.y > 0.0) {
          if (ev.y > top0_score) {
            top2_score = top1_score;
            top2_idx = top1_idx;
            top1_score = top0_score;
            top1_idx = top0_idx;
            top0_score = ev.y;
            top0_idx = i;
          } else if (ev.y > top1_score) {
            top2_score = top1_score;
            top2_idx = top1_idx;
            top1_score = ev.y;
            top1_idx = i;
          } else if (ev.y > top2_score) {
            top2_score = ev.y;
            top2_idx = i;
          }
        }
      }

      let w_sum_d = max(total_w_d - top_d_ev, 0.0);
      if (w_sum_d > 0.0) {
        // Exact single-U Inverse-CDF with spatial Jimenez IGN + exact 24-bit Weyl golden-ratio temporal rotation:
        // P(pick k) == w_k / w_sum_d on EVERY frame with 0 inter-step correlation and 0 frame-global flicker.
        let phi_t = f32((shading_view.frame_index * 2654435769u) >> 8u) * (1.0 / 16777216.0);
        let ign_u = fract(fract(52.9829189 * fract(0.06711056 * f32(pixel.x) + 0.00583715 * f32(pixel.y))) + phi_t);
        let cdf_target = ign_u * w_sum_d;
        var cdf = 0.0;
        for (var i = 0u; i < wg_admitted; i++) {
          if (i == top_d_idx) {
            continue;
          }
          let w = wg_phat[i * 64u + lid];
          if (w > 0.0) {
            diff_idx = i;
            diff_phat = w;
            cdf += w;
            if (cdf >= cdf_target) {
              break;
            }
          }
        }
      }

      let inv_top0 = 1.0 / max(top0_score, 1.0e-8);
      let has_t0 = need_top2 && top0_idx != 0xffu;
      let top1_fade = select(
        0.0,
        smoothstep(0.030, 0.100, top1_score * inv_top0),
        has_t0 && top1_idx != 0xffu && top1_idx != top0_idx
      );
      let raw_top2_fade = select(
        0.0,
        smoothstep(0.160, 0.300, top2_score * inv_top0),
        has_t0 && top2_idx != 0xffu && top2_idx != top0_idx && top2_idx != top1_idx
      );
      // Count how many of the 4 shading slots are occupied before top2 so top2 only claims deterministic
      // weight when it fits in s0..s3 (guaranteeing 100% unbiased control-variate residual 1 - det(idx)).
      let base_slots =
        select(0u, 1u, top_d_idx != 0xffu) +
        select(0u, 1u, diff_idx != 0xffu && diff_phat > 0.0);
      let t0_new = select(0u, 1u, has_t0 && top0_idx != top_d_idx && top0_idx != diff_idx);
      let t1_new = select(0u, 1u, top1_fade > 0.0 && top1_idx != top_d_idx && top1_idx != diff_idx);
      let t2_fits =
        top2_idx == top_d_idx ||
        top2_idx == diff_idx ||
        (base_slots + t0_new + t1_new) < 4u;
      let top2_fade = select(0.0, raw_top2_fade, t2_fits);

      let coat_on = coat_factor_p1 > 0.0;
      let eff_gc = select(0.0, glossy_w_coat, coat_on);
      let full_cw = select(0.0, 1.0, coat_on);
      var b0 = 0.0; var c0 = 0.0;
      var b1 = 0.0; var c1 = 0.0;
      var b2 = 0.0; var c2 = 0.0;
      var b3 = 0.0; var c3 = 0.0;

      if (top_d_idx != 0xffu) {
        let td_f = select(
          select(0.0, top2_fade, top2_fade > 0.0 && top_d_idx == top2_idx),
          select(top1_fade, 1.0, top_d_idx == top0_idx),
          has_t0 && (top_d_idx == top0_idx || (top1_fade > 0.0 && top_d_idx == top1_idx))
        );
        s0_idx = top_d_idx;
        has_top_d = true;
        b0 = 1.0 - glossy_w_base * td_f;
        c0 = full_cw - eff_gc * td_f;
        shade_count = 1u;
      }
      if (diff_idx != 0xffu && diff_phat > 0.0) {
        let df_f = select(
          select(0.0, top2_fade, top2_fade > 0.0 && diff_idx == top2_idx),
          select(top1_fade, 1.0, diff_idx == top0_idx),
          has_t0 && (diff_idx == top0_idx || (top1_fade > 0.0 && diff_idx == top1_idx))
        );
        let dw = w_sum_d / diff_phat;
        s1_idx = diff_idx;
        s1_dw = dw;
        b1 = dw * (1.0 - glossy_w_base * df_f);
        c1 = dw * (full_cw - eff_gc * df_f);
        shade_count = 2u;
      }
      if (has_t0) {
        if (shade_count >= 1u && top0_idx == s0_idx) {
          b0 += glossy_w_base;
          c0 += eff_gc;
        } else if (shade_count >= 2u && top0_idx == s1_idx) {
          b1 += glossy_w_base;
          c1 += eff_gc;
        } else if (shade_count == 0u) {
          s0_idx = top0_idx;
          b0 = glossy_w_base;
          c0 = eff_gc;
          shade_count = 1u;
        } else if (shade_count == 1u) {
          s1_idx = top0_idx;
          b1 = glossy_w_base;
          c1 = eff_gc;
          shade_count = 2u;
        } else {
          s2_idx = top0_idx;
          b2 = glossy_w_base;
          c2 = eff_gc;
          shade_count = 3u;
        }
      }
      if (top1_fade > 0.0) {
        let t1_bw = glossy_w_base * top1_fade;
        let t1_cw = eff_gc * top1_fade;
        if (shade_count >= 1u && top1_idx == s0_idx) {
          b0 += t1_bw;
          c0 += t1_cw;
        } else if (shade_count >= 2u && top1_idx == s1_idx) {
          b1 += t1_bw;
          c1 += t1_cw;
        } else if (shade_count >= 3u && top1_idx == s2_idx) {
          b2 += t1_bw;
          c2 += t1_cw;
        } else if (shade_count == 0u) {
          s0_idx = top1_idx;
          b0 = t1_bw;
          c0 = t1_cw;
          shade_count = 1u;
        } else if (shade_count == 1u) {
          s1_idx = top1_idx;
          b1 = t1_bw;
          c1 = t1_cw;
          shade_count = 2u;
        } else if (shade_count == 2u) {
          s2_idx = top1_idx;
          b2 = t1_bw;
          c2 = t1_cw;
          shade_count = 3u;
        } else {
          s3_idx = top1_idx;
          b3 = t1_bw;
          c3 = t1_cw;
          shade_count = 4u;
        }
      }
      if (top2_fade > 0.0) {
        let t2_bw = glossy_w_base * top2_fade;
        let t2_cw = eff_gc * top2_fade;
        if (shade_count >= 1u && top2_idx == s0_idx) {
          b0 += t2_bw;
          c0 += t2_cw;
        } else if (shade_count >= 2u && top2_idx == s1_idx) {
          b1 += t2_bw;
          c1 += t2_cw;
        } else if (shade_count >= 3u && top2_idx == s2_idx) {
          b2 += t2_bw;
          c2 += t2_cw;
        } else if (shade_count >= 4u && top2_idx == s3_idx) {
          b3 += t2_bw;
          c3 += t2_cw;
        } else if (shade_count == 0u) {
          s0_idx = top2_idx;
          b0 = t2_bw;
          c0 = t2_cw;
          shade_count = 1u;
        } else if (shade_count == 1u) {
          s1_idx = top2_idx;
          b1 = t2_bw;
          c1 = t2_cw;
          shade_count = 2u;
        } else if (shade_count == 2u) {
          s2_idx = top2_idx;
          b2 = t2_bw;
          c2 = t2_cw;
          shade_count = 3u;
        } else if (shade_count == 3u) {
          s3_idx = top2_idx;
          b3 = t2_bw;
          c3 = t2_cw;
          shade_count = 4u;
        }
      }
      s0_bcw = pack2x16float(vec2f(b0, c0));
      s1_bcw = pack2x16float(vec2f(b1, c1));
      s2_bcw = pack2x16float(vec2f(b2, c2));
      s3_bcw = pack2x16float(vec2f(b3, c3));
    }
  }

  let slots_idx03 = (s0_idx & 0xffu) | ((s1_idx & 0xffu) << 8u) | ((s2_idx & 0xffu) << 16u) | ((s3_idx & 0xffu) << 24u);

  if (shade_count == 0u && dir_mask == 0u) {
    ${storeZero}
    return;
  }

  var sh_pack03 = 0xffffffffu;
  ${
    profile.localContactShadows
      ? `let pixel_center = vec2f(pixel) + vec2f(0.5);
  let geom_n_cs = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  var sh_v = vec4f(1.0);
  for (var si = 0u; si < shade_count; si++) {
    let idx = (slots_idx03 >> (si * 8u)) & 0xffu;
    let sh = restir_eval_local_shadow_for_light(wg_lights[idx].light_info.x, idx, position, geom_n_cs, mapped_normal, pixel_center, false);
    if (si == 0u) {
      sh_v.x = sh;
    } else if (si == 1u) {
      sh_v.y = sh;
    } else if (si == 2u) {
      sh_v.z = sh;
    } else {
      sh_v.w = sh;
    }
  }
  sh_pack03 = pack4x8unorm(sh_v);`
      : ""
  }

  // Phase 2: Ultra-low-VGPR Single-Call-Site Shading Loop (unpack StandardMaterial lazily inside LTC/PS).
  let mat_occ_s2 = textureLoad(deferred_rt0, vec2i(pixel), 0).a;
  let occ_packed = deferred_surface_occlusion_packed(pixel, dims, reverse_z, mapped_normal, mat_occ_s2);

  var demod_diff = vec3f(0.0);
  var spec_and_dir = vec3f(0.0);
  if (dir_mask != 0u) {
    var surf_d = deferred_surface_unpack_local(pixel, rt2);
    let coat_tir_d = openpbr_coat_tir_ratio(surf_d.material.diffuse, surf_d.material.coatFactor);
    surf_d.material.diffuse = vec3f(1.0);
    let geom_d = SurfaceGeometry(mapped_normal, surf_d.geometry_normal, position, view_dir);
    let dir_r = restir_shade_authored_directionals_split(geom_d, surf_d.material, deferred_unpack_occlusion_packed(occ_packed, mapped_normal));
    demod_diff += dir_r.diffuse * coat_tir_d;
    spec_and_dir += dir_r.specular;
  }

  var ltc_ctx: LtcPixelContext;
  ltc_ctx.flags_coat_f = 0u;
  for (var si = 0u; si < shade_count; si++) {
    let sh03 = unpack4x8unorm(sh_pack03);
    let sh = select(select(select(sh03.w, sh03.z, si == 2u), sh03.y, si == 1u), sh03.x, si == 0u);
    if (sh <= 0.0) {
      continue;
    }
    let idx = (slots_idx03 >> (si * 8u)) & 0xffu;
    let dw = select(select(0.0, s1_dw, si == 1u), select(0.0, 1.0, has_top_d), si == 0u);
    let bcw_u = select(select(select(s3_bcw, s2_bcw, si == 2u), s1_bcw, si == 1u), s0_bcw, si == 0u);
    restir_shade_preshadowed_split(
      RESTIR_NULL_LIGHT,
      idx,
      sh,
      pixel,
      rt2,
      position,
      mapped_normal,
      view_dir,
      occ_packed,
      &ltc_ctx,
      dw,
      bcw_u,
      has_coat,
      &demod_diff,
      &spec_and_dir
    );
  }

  let canopy_atten = deferred_read_canopy_atten(pixel, rt2.y);
  ${storeResult}
}
`;
}

/**
 * Wave 5.2 Mode B Pass 2A-1: Initial Candidates (K<=16 direct-LDS exact / K>16 16-cand RIS) +
 * Temporal Reuse (`M <= 20`, triple rejection via `id_tag10` + `< 10%` reprojected linear depth +
 * `dot(N) >= 0.90`, GRIS balance-heuristic merge). Reads ONLY RT2 + Depth + InstanceID + PrevReservoir.
 */
export function opaqueDeferredRestirModeBInitialWgsl(): string {
  const directoryDecl = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!;
  return /* wgsl */ `
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${RESTIR_DI_CORE_WGSL}
${RESTIR_WG_CACHE_HELPERS_WGSL}

// Group 0: Ultra-lean RT2 + Depth + InstanceID + Temporal Reservoir Ping-Pong
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var out_reservoir: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(4) var prev_reservoir: texture_2d<u32>;
@group(0) @binding(5) var instance_id_tex: texture_2d<u32>;
@group(0) @binding(6) var<uniform> seed_view: NativeTemporalSeedView;
@group(0) @binding(7) var<uniform> restir_params: RestirDiParams;

// Group 1: Local light database & cluster lookup (read-only)
@group(1) @binding(0) var<storage, read> node: array<u32>;
${LOCAL_LIGHT_TYPES_WGSL}
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
${directoryDecl}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;

${restirClusterListHelpersWgsl()}

struct RestirTemporalReproj {
  prev_pixel: vec2i,
  prev_uv: vec2f,
  expected_lin_z: f32,
  valid: bool,
}

fn restir_reproject_prev(pixel: vec2u, dims: vec2u, reverse_z: f32) -> RestirTemporalReproj {
  var out = RestirTemporalReproj(vec2i(0), vec2f(0.0), 0.0, false);
  if (seed_view.control.z == 0u) {
    return out;
  }
  let uv = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
  let ndc = uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let ndc4 = vec4f(ndc, reverse_z, 1.0);
  let w_cv = dot(seed_view.curr_inv_proj_row3, ndc4);
  let inv_w = select(0.0, 1.0 / w_cv, abs(w_cv) > 1.0e-12);
  let clip = (seed_view.prev_clip_from_curr_ndc * ndc4) * inv_w;
  let expected_z = max(dot(seed_view.prev_neg_z_from_curr_ndc, ndc4) * inv_w, 0.0);
  if (
    all(abs(clip) < vec4f(3.402823466e38)) &&
    clip.w > 1.0e-6 &&
    clip.z >= 0.0 &&
    clip.z <= clip.w &&
    expected_z > 0.0
  ) {
    let prev_uv = clip.xy / clip.w * vec2f(0.5, -0.5) + vec2f(0.5);
    if (all(prev_uv >= vec2f(0.0)) && all(prev_uv < vec2f(1.0))) {
      let prev_px = clamp(vec2i(floor(prev_uv * vec2f(dims))), vec2i(0), vec2i(dims) - vec2i(1));
      out.prev_pixel = prev_px;
      out.prev_uv = prev_uv;
      out.expected_lin_z = expected_z;
      out.valid = true;
    }
  }
  return out;
}

var<workgroup> wg_slice_mask: atomic<u32>;
var<workgroup> wg_tile_tuples: array<u32, 64>;
var<workgroup> wg_tile_cnt: u32;
var<workgroup> wg_tile_overflow: u32;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let in_bounds = all(id.xy < dims);
  let pixel = id.xy;
  let empty_word = vec4u(RESTIR_NULL_LIGHT, 0u, 0u, 0u);
  let lighting_mode = shading_view.lighting_mode;
  let abi_diff =
    (local_data.abi ^ 1u) |
    (local_data.epoch ^ local_parameters.context.x) |
    (local_data.frame ^ local_parameters.context.y) |
    (local_data.frame ^ shading_view.frame_index) |
    (local_parameters.grid.x ^ shading_view.width) |
    (local_parameters.grid.y ^ shading_view.height) |
    (local_data.publication ^ local_parameters.context.z) |
    (local_data.admitted ^ local_parameters.context.w) |
    (local_data.flags & 12u);
  let abi_ok = abi_diff == 0u;

  // Uniform early exits BEFORE any workgroupBarrier (prevents DXC/driver predicate clobbering across barriers).
  if (lighting_mode != 0u && lighting_mode != 4u) {
    if (in_bounds) {
      textureStore(out_reservoir, vec2i(pixel), empty_word);
    }
    return;
  }
  if (!abi_ok || local_data.admitted == 0u) {
    if (in_bounds) {
      textureStore(out_reservoir, vec2i(pixel), empty_word);
    }
    return;
  }

  var reverse_z = 0.0;
  var rt2 = vec2u(0u);
  var pixel_valid = false;
  var position = vec3f(0.0);
  var view_depth = 1.0;
  if (in_bounds) {
    reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
    if (reverse_z > 0.0 && reverse_z <= 1.0) {
      rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
      if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
        position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
        view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
        pixel_valid = true;
      }
    }
  }

  // V2-W3 Soft MegaLights: Cooperative tile-local wg_lights[64] cache (6.1 KiB <= 16 KiB LDS,
  // 1 coalesced load per thread in 8x8 WG -> exact 100%-light RIS up to 64 lights with 0 M=1 snow!).
  var wg_admitted = 0u;
  var wg_exact_tile = false;
  if (local_data.admitted <= 64u) {
    wg_admitted = local_data.admitted;
    wg_exact_tile = true;
    if (lid < wg_admitted) {
      wg_lights[lid] = restir_load_cached_light(restir_unique_all_tuple(lid));
    }
    workgroupBarrier();
  } else if (local_data.mode == 2u) {
    if (lid == 0u) {
      atomicStore(&wg_slice_mask, 0u);
      wg_tile_cnt = 0u;
      wg_tile_overflow = 0u;
    }
    workgroupBarrier();
    if (pixel_valid) {
      let s = local_light_slice(view_depth, local_parameters);
      atomicOr(&wg_slice_mask, 1u << s);
    }
    workgroupBarrier();
    if (lid == 0u) {
      var slice_mask = atomicLoad(&wg_slice_mask) & 0x00ffffffu;
      var cnt = 0u;
      var ovf = 0u;
      if (slice_mask != 0u) {
        let g_cnt = local_data.global_count;
        for (var gi = 0u; gi < g_cnt; gi++) {
          let t = local_light_global_tuple(gi);
          var dup = false;
          for (var k = 0u; k < cnt; k++) {
            if (wg_tile_tuples[k] == t) {
              dup = true;
              break;
            }
          }
          if (!dup) {
            if (cnt < 64u) {
              wg_tile_tuples[cnt] = t;
              cnt += 1u;
            } else {
              ovf = 1u;
              break;
            }
          }
        }
        let tile = min((wg_id.xy * 8u) / 32u, local_parameters.grid.zw - vec2u(1u));
        while (slice_mask != 0u && ovf == 0u) {
          let s = countTrailingZeros(slice_mask);
          slice_mask &= slice_mask - 1u;
          let cluster = tile.x + (tile.y + s * local_parameters.grid.w) * local_parameters.grid.z;
          let r = final_pixel_receiver_lookup(cluster);
          for (var ci = 0u; ci < r.count; ci++) {
            let t = local_light_cluster_tuple(r.offset, ci);
            var dup = false;
            for (var k = 0u; k < cnt; k++) {
              if (wg_tile_tuples[k] == t) {
                dup = true;
                break;
              }
            }
            if (!dup) {
              if (cnt < 64u) {
                wg_tile_tuples[cnt] = t;
                cnt += 1u;
              } else {
                ovf = 1u;
                break;
              }
            }
          }
        }
      }
      wg_tile_cnt = cnt;
      wg_tile_overflow = ovf;
    }
    workgroupBarrier();
    wg_admitted = wg_tile_cnt;
    wg_exact_tile = wg_tile_overflow == 0u;
    if (lid < wg_admitted) {
      wg_lights[lid] = restir_load_cached_light(wg_tile_tuples[lid]);
    }
    workgroupBarrier();
  }

  if (!in_bounds) {
    return;
  }
  if (!pixel_valid) {
    textureStore(out_reservoir, vec2i(pixel), empty_word);
    return;
  }

  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  // Align Pass 2A-1 evaluation normal with the reservoir's oct8-packed normal so Spatial Pass 2A-2
  // evaluates canonical & neighbor target PDFs on the exact same normal domain.
  let r_normal = deferred_unpack_oct8(deferred_pack_oct8(mapped_normal));
  let cam_pos = settings.camera_position_exposure.xyz;
  let relaxed_hemi = (rt2.y & (${OPAQUE_DEFERRED_FLAG_COAT}u | ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u)) != 0u;
  let instance_id = textureLoad(instance_id_tex, vec2i(pixel), 0).x;
  let id_tag10 = restir_id_tag10(instance_id);

  var range = LocalLightLookup(0u, 0u);
  if (local_data.mode == 2u) {
    range = final_pixel_receiver_lookup(local_light_cluster(pixel, view_depth, local_parameters));
  }
  let k_pix = restir_pixel_light_count(range.count);

  var rng = restir_rng_init(pixel, restir_params.control.y, 1337u);
  var r_c = RestirReservoir(RESTIR_NULL_LIGHT, 0.0, 0.0, view_depth, 0u, true, id_tag10, r_normal);

  if (k_pix > 0u) {
    var w_sum = 0.0;
    var chosen = RESTIR_NULL_LIGHT;
    var chosen_phat = 0.0;
    if (wg_exact_tile && wg_admitted > 0u) {
      for (var i = 0u; i < wg_admitted; i++) {
        let phat = restir_wg_phat(i, position, r_normal, cam_pos, relaxed_hemi);
        if (phat > 0.0) {
          w_sum += phat;
          if (chosen == RESTIR_NULL_LIGHT || restir_rand_f32(&rng) * w_sum < phat) {
            chosen = wg_lights[i].light_info.x;
            chosen_phat = phat;
          }
        }
      }
      r_c.m = 1u;
      if (chosen != RESTIR_NULL_LIGHT && chosen_phat > 0.0) {
        r_c.light_tuple = chosen;
        r_c.target_pdf = chosen_phat;
        r_c.weight_w = w_sum / chosen_phat;
      }
    } else {
      // C4 unbiased half-open stratified draw S = min(K, 32): [floor(sK/S), floor((s+1)K/S)),
      // weighting each stratum draw by its exact width n_s (deterministic n_s = 1 for K <= 32,
      // unbiased W = sum(n_s * phat_i) / phat_selected with zero K * 2.5 tail truncation).
      let strata = min(k_pix, 32u);
      for (var s = 0u; s < strata; s++) {
        let draw = restir_stratified_draw(s, strata, k_pix, &rng);
        let tuple = restir_pixel_light_tuple(draw.x, range.offset, range.count);
        var dup = false;
        if (k_pix <= 32u) {
          for (var k = 0u; k < draw.x; k++) {
            if (restir_pixel_light_tuple(k, range.offset, range.count) == tuple) {
              dup = true;
              break;
            }
          }
        }
        if (!dup) {
          let phat = restir_cached_phat(restir_load_cached_light(tuple), position, r_normal, cam_pos, relaxed_hemi);
          let w_s = phat * f32(draw.y);
          if (w_s > 0.0) {
            w_sum += w_s;
            if (chosen == RESTIR_NULL_LIGHT || restir_rand_f32(&rng) * w_sum < w_s) {
              chosen = tuple;
              chosen_phat = phat;
            }
          }
        }
      }
      r_c.m = 1u;
      if (chosen != RESTIR_NULL_LIGHT && chosen_phat > 0.0) {
        r_c.light_tuple = chosen;
        r_c.target_pdf = chosen_phat;
        r_c.weight_w = w_sum / chosen_phat;
      }
    }
  }

  // Temporal reuse (Capsaicin M <= 20 + bevy_solari GRIS balance-heuristic MIS, |J| === 1.0).
  // Search 2x2 footprint around subpixel prev_uv with relaxed normal tolerance (0.78) so bumped/corrugated
  // walls do not suffer false M->1 temporal resets on 1-pixel motion jitter.
  var out_r = r_c;
  if (restir_params.control.x == 0u && k_pix > 0u) {
    let reproj = restir_reproject_prev(pixel, dims, reverse_z);
    if (reproj.valid) {
      let prev_f = reproj.prev_uv * vec2f(dims) - vec2f(0.5);
      let base_px = vec2i(floor(prev_f));
      let max_px = vec2i(dims) - vec2i(1);
      var prev_r = restir_unpack_reservoir(
        textureLoad(prev_reservoir, reproj.prev_pixel, 0),
        restir_params.exposure_and_radius.y
      );
      var matched =
        prev_r.m > 0u &&
        abs(prev_r.linear_depth - reproj.expected_lin_z) <= 0.12 * max(reproj.expected_lin_z, 0.05) &&
        dot(prev_r.normal, mapped_normal) >= 0.78 &&
        prev_r.id_tag10 == id_tag10 &&
        id_tag10 != 0u;
      if (!matched) {
        var best_score = -1.0;
        for (var dy = 0; dy <= 1; dy++) {
          for (var dx = 0; dx <= 1; dx++) {
            let cand_px = clamp(base_px + vec2i(dx, dy), vec2i(0), max_px);
            if (all(cand_px == reproj.prev_pixel)) {
              continue;
            }
            let cand_r = restir_unpack_reservoir(
              textureLoad(prev_reservoir, cand_px, 0),
              restir_params.exposure_and_radius.y
            );
            let nd = dot(cand_r.normal, mapped_normal);
            let dz = abs(cand_r.linear_depth - reproj.expected_lin_z);
            if (
              cand_r.m > 0u &&
              cand_r.id_tag10 == id_tag10 &&
              id_tag10 != 0u &&
              dz <= 0.12 * max(reproj.expected_lin_z, 0.05) &&
              nd >= 0.78
            ) {
              let score = nd - dz / max(reproj.expected_lin_z, 0.05);
              if (score > best_score) {
                best_score = score;
                prev_r = cand_r;
                matched = true;
              }
            }
          }
        }
      }
      if (matched) {
        let m_c = f32(r_c.m);
        let m_p_raw = min(f32(prev_r.m), f32(RESTIR_MAX_TEMPORAL_M));
        let p_c_at_c = r_c.target_pdf;
        let raw_p_p = select(
          0.0,
          restir_eval_phat(prev_r.light_tuple, position, r_normal, cam_pos, relaxed_hemi, wg_admitted),
          prev_r.light_tuple != RESTIR_NULL_LIGHT
        );
        let prev_deleted_or_off =
          prev_r.light_tuple != RESTIR_NULL_LIGHT &&
          prev_r.target_pdf > 0.0 &&
          !(raw_p_p > 0.0);
        let dark_woke_up =
          (restir_params.control.w & 1u) != 0u &&
          prev_r.light_tuple == RESTIR_NULL_LIGHT &&
          p_c_at_c > 0.0;
        if (!prev_deleted_or_off && !dark_woke_up) {
          // When a dynamic local light moves/rotates, raw_p_p diverges from prev_r.target_pdf on static
          // receivers; cap M_prev to 4 so moving lights shed stale 20-frame weights ~5x faster.
          // Keep M_prev strictly independent of prev_r.vis_ok so shadowed draws never induce positive M-clamp bias!
          let light_shifted =
            prev_r.light_tuple != RESTIR_NULL_LIGHT &&
            abs(raw_p_p - prev_r.target_pdf) > 0.25 * max(max(raw_p_p, prev_r.target_pdf), 1.0e-5);
          let m_p = select(m_p_raw, min(m_p_raw, 4.0), light_shifted);
          let p_p_at_c = select(0.0, raw_p_p, prev_r.vis_ok && prev_r.weight_w > 0.0);
          // Same surface point after triple rejection: p_c_at_p === p_c_at_c, p_p_at_p === prev_r.target_pdf.
          let denom_c = m_c * p_c_at_c + m_p * p_c_at_c;
          let mis_c = select(select(0.0, 1.0, p_c_at_c > 0.0), (m_c * p_c_at_c) / denom_c, denom_c > 0.0);
          let denom_p = m_p * prev_r.target_pdf + m_c * raw_p_p;
          let mis_p = select(0.0, (m_p * prev_r.target_pdf) / denom_p, denom_p > 0.0);

          let w_c = mis_c * p_c_at_c * r_c.weight_w;
          let w_p = mis_p * p_p_at_c * prev_r.weight_w;
          let w_sum_m = w_c + w_p;

          var merged_tuple = r_c.light_tuple;
          var merged_phat = p_c_at_c;
          if (w_p > 0.0 && restir_rand_f32(&rng) * w_sum_m < w_p) {
            merged_tuple = prev_r.light_tuple;
            merged_phat = p_p_at_c;
          }
          out_r.light_tuple = select(RESTIR_NULL_LIGHT, merged_tuple, merged_phat > 0.0 && w_sum_m > 0.0);
          out_r.target_pdf = merged_phat;
          out_r.weight_w = select(0.0, w_sum_m / merged_phat, merged_phat > 0.0 && w_sum_m > 0.0);
          out_r.m = min(u32(m_c + m_p), RESTIR_MAX_TEMPORAL_M);
          out_r.vis_ok = true;
        }
      }
    }
  }

  textureStore(out_reservoir, vec2i(pixel), restir_pack_reservoir(out_r, restir_params.exposure_and_radius.x));
}
`;
}

/**
 * Wave 5.2 Mode B Pass 2A-2: Strict 2-Phase Disjoint-VGPR Spatial Reuse + Shadow Eval + Shading:
 *   - Phase 1: 3-Neighbor Vogel-Disk Defensive GRIS Pairwise MIS (`M <= 30`, zero arrays) +
 *     Top-2 MRP glossy selection + Local Contact Shadow & Local VSM PCSS + Visibility Feedback +
 *     History Reservoir store (ALL spatial & VSM `mat4x4f` VGPRs die BEFORE Phase 2!).
 *   - Phase 2: Disjoint-VGPR pre-shadowed Heitz LTC / Sphere BRDF loop (ZERO VSM code, ZERO arrays!).
 */
export function opaqueDeferredRestirModeBSpatialWgsl(profile: OpaqueDeferredLightingDescriptorProfile): string {
  const directoryDecl = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!;
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${restirShadingPreludeWgsl(profile.localShadows, true)}
${XE_GTAO_DIRECTIONAL_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_LOCAL_UNPACK_WGSL}
${RESTIR_DI_CORE_WGSL}
${RESTIR_WG_CACHE_HELPERS_WGSL}
${restirShadeHelpersWgsl(profile.localShadows, profile.localContactShadows, false)}

// Group 0: Split MRT G-Buffer, Depth, Demodulated Diffuse/Spec Out, Reservoirs, Params, Depth Pyramid
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var mega_diff_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(7) var in_reservoir: texture_2d<u32>;
@group(0) @binding(8) var out_history_reservoir: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(9) var<uniform> restir_params: RestirDiParams;
@group(0) @binding(10) var depth_pyramid: texture_2d<f32>;
@group(0) @binding(11) var mega_spec_out: texture_storage_2d<rgba16float, write>;

// Group 1: Local lighting, Local VSM, AO, Local Contact Shadows (read-only lighting_directory)
@group(1) @binding(0) var<storage, read> node: array<u32>;
${LOCAL_LIGHT_TYPES_WGSL}
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
${directoryDecl}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${profile.localShadows ? "@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;" : ""}
${deferredLocalOcclusionFunctionWgsl(profile.ambientOcclusion)}
${profile.localContactShadows ? `@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

${restirClusterListHelpersWgsl()}
${restirAuthoredDirectionalsWgsl()}

var<workgroup> wg_slice_mask: atomic<u32>;
// First 64 entries hold tile-gather tuples before Phase 1; after Phase 1B, all 256 entries
// store bank-conflict-free SOA per-thread shading slot tuples (si * 64u + lid, 0 barriers).
var<workgroup> wg_tile_tuples: array<u32, 256>;
// SOA per-thread Phase 2 slot weights (0..255: bcw, 256..319: sh_pack03, 320..383: s0_dw).
var<workgroup> wg_slot_bcw: array<u32, 384>;
var<workgroup> wg_tile_cnt: u32;
var<workgroup> wg_tile_overflow: u32;

// V2-W3 Soft MegaLights: Screen Hi-Z First short-range local contact shadow (early-outs Local VSM on occluded pixels).
fn mega_screen_hiz_contact_shadow(
  world_pos: vec3f,
  geom_normal: vec3f,
  view_depth: f32,
  light_pos: vec3f,
  dims: vec2u,
  ign: f32
) -> f32 {
  let pyr_dims = textureDimensions(depth_pyramid, 0);
  if (pyr_dims.x <= 1u || pyr_dims.y <= 1u) {
    return 1.0;
  }
  let to_light = light_pos - world_pos;
  let dist = length(to_light);
  if (dist <= 0.35) {
    return 1.0;
  }
  let l_dir = to_light / dist;
  if (dot(geom_normal, l_dir) <= 0.12) {
    return 1.0;
  }
  let max_dist = min(dist * 0.72, max(0.30, view_depth * 0.10));
  let start_world = world_pos + geom_normal * max(0.025, view_depth * 0.004);
  let end_world = start_world + l_dir * max_dist;
  let c0 = settings.view_projection * vec4f(start_world, 1.0);
  let c1 = settings.view_projection * vec4f(end_world, 1.0);
  if (c0.w <= 1e-4 || c1.w <= 1e-4) {
    return 1.0;
  }
  let s0 = vec3f(c0.xy / c0.w * vec2f(0.5, -0.5) + vec2f(0.5), c0.z / c0.w);
  let s1 = vec3f(c1.xy / c1.w * vec2f(0.5, -0.5) + vec2f(0.5), c1.z / c1.w);
  let delta = s1 - s0;
  if (length(delta.xy * vec2f(dims)) < 2.0) {
    return 1.0;
  }
  let thickness_z = max(0.035, view_depth * 0.012);
  let inv_dims = 1.0 / max(vec2f(dims), vec2f(1.0));
  for (var step = 0u; step < 8u; step++) {
    let t = (f32(step) + 0.35 + ign * 0.5) * (1.0 / 8.0);
    let p = s0 + delta * t;
    if (any(p.xy <= vec2f(0.0)) || any(p.xy >= vec2f(1.0)) || p.z <= 0.0 || p.z >= 1.0) {
      break;
    }
    let px = vec2i(clamp(p.xy * vec2f(dims), vec2f(0.0), vec2f(dims) - vec2f(1.0)));
    let scene_z = textureLoad(scene_depth, px, 0);
    if (scene_z > p.z && scene_z <= 1.0) {
      let lin_ray = view_depth * (s0.z / max(p.z, 1e-6));
      let lin_scene = view_depth * (s0.z / max(scene_z, 1e-6));
      let dz = lin_ray - lin_scene;
      if (dz > 0.015 && dz < thickness_z && length((p.xy - s0.xy) / inv_dims) >= 2.0) {
        return 0.0;
      }
    }
  }
  return 1.0;
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let in_bounds = all(id.xy < dims);
  let pixel = id.xy;
  let empty_word = vec4u(RESTIR_NULL_LIGHT, 0u, 0u, 0u);
  let lighting_mode = shading_view.lighting_mode;
  let abi_diff =
    (local_data.abi ^ 1u) |
    (local_data.epoch ^ local_parameters.context.x) |
    (local_data.frame ^ local_parameters.context.y) |
    (local_data.frame ^ shading_view.frame_index) |
    (local_parameters.grid.x ^ shading_view.width) |
    (local_parameters.grid.y ^ shading_view.height) |
    (local_data.publication ^ local_parameters.context.z) |
    (local_data.admitted ^ local_parameters.context.w) |
    (local_data.flags & 12u);
  let abi_ok = abi_diff == 0u;
  let dir_mask = directional_lights_iteration_mask(&node);

  // Uniform early exits BEFORE any workgroupBarrier (matches Mode A and prevents DXC/driver
  // from clobbering the abi_ok predicate across workgroup barriers in Turing/D3D12).
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }
  if (!abi_ok) {
    if (in_bounds) {
      textureStore(mega_diff_out, vec2i(pixel), vec4f(0.0));
      textureStore(mega_spec_out, vec2i(pixel), vec4f(vec3f(65504.0), 0.0));
      textureStore(out_history_reservoir, vec2i(pixel), empty_word);
    }
    return;
  }
  if (local_data.admitted == 0u && dir_mask == 0u) {
    if (in_bounds) {
      textureStore(mega_diff_out, vec2i(pixel), vec4f(0.0));
      textureStore(mega_spec_out, vec2i(pixel), vec4f(0.0));
      textureStore(out_history_reservoir, vec2i(pixel), empty_word);
    }
    return;
  }

  var reverse_z = 0.0;
  var rt2 = vec2u(0u);
  var pixel_valid = false;
  var position = vec3f(0.0);
  var view_depth = 1.0;
  if (in_bounds) {
    reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
    if (reverse_z > 0.0 && reverse_z <= 1.0) {
      rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
      if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
        position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
        view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
        pixel_valid = true;
      }
    }
  }

  var wg_admitted = 0u;
  var wg_exact_tile = false;
  if (local_data.admitted > 0u && local_data.admitted <= 64u) {
    wg_admitted = local_data.admitted;
    wg_exact_tile = true;
    if (lid < wg_admitted) {
      wg_lights[lid] = restir_load_cached_light(restir_unique_all_tuple(lid));
    }
    workgroupBarrier();
  } else if (local_data.admitted > 64u && local_data.mode == 2u) {
    if (lid == 0u) {
      atomicStore(&wg_slice_mask, 0u);
      wg_tile_cnt = 0u;
      wg_tile_overflow = 0u;
    }
    workgroupBarrier();
    if (pixel_valid) {
      let s = local_light_slice(view_depth, local_parameters);
      atomicOr(&wg_slice_mask, 1u << s);
    }
    workgroupBarrier();
    if (lid == 0u) {
      var slice_mask = atomicLoad(&wg_slice_mask) & 0x00ffffffu;
      var cnt = 0u;
      var ovf = 0u;
      if (slice_mask != 0u) {
        let g_cnt = local_data.global_count;
        for (var gi = 0u; gi < g_cnt; gi++) {
          let t = local_light_global_tuple(gi);
          var dup = false;
          for (var k = 0u; k < cnt; k++) {
            if (wg_tile_tuples[k] == t) {
              dup = true;
              break;
            }
          }
          if (!dup) {
            if (cnt >= 64u) {
              ovf = 1u;
              break;
            }
            wg_tile_tuples[cnt] = t;
            cnt += 1u;
          }
        }
        let tile = min((wg_id.xy * 8u) / 32u, local_parameters.grid.zw - vec2u(1u));
        while (slice_mask != 0u && ovf == 0u) {
          let s = countTrailingZeros(slice_mask);
          slice_mask &= slice_mask - 1u;
          let cluster = tile.x + (tile.y + s * local_parameters.grid.w) * local_parameters.grid.z;
          let r = final_pixel_receiver_lookup(cluster);
          for (var ci = 0u; ci < r.count; ci++) {
            let t = local_light_cluster_tuple(r.offset, ci);
            var dup = false;
            for (var k = 0u; k < cnt; k++) {
              if (wg_tile_tuples[k] == t) {
                dup = true;
                break;
              }
            }
            if (!dup) {
              if (cnt >= 64u) {
                ovf = 1u;
                break;
              }
              wg_tile_tuples[cnt] = t;
              cnt += 1u;
            }
          }
        }
      }
      wg_tile_cnt = cnt;
      wg_tile_overflow = ovf;
    }
    workgroupBarrier();
    wg_admitted = wg_tile_cnt;
    wg_exact_tile = wg_tile_overflow == 0u;
    if (lid < wg_admitted) {
      wg_lights[lid] = restir_load_cached_light(wg_tile_tuples[lid]);
    }
    workgroupBarrier();
  }

  if (!in_bounds) {
    return;
  }
  if (!pixel_valid) {
    textureStore(mega_diff_out, vec2i(pixel), vec4f(0.0));
    textureStore(mega_spec_out, vec2i(pixel), vec4f(0.0));
    textureStore(out_history_reservoir, vec2i(pixel), empty_word);
    return;
  }

  let pre_exp = restir_params.exposure_and_radius.x;

  // =========================================================================
  // Phase 1: Spatial GRIS Pairwise MIS + Top-2 MRP + Local VSM/Contact Shadow
  //          (Scoped blocks + packed out_r_packed keep peak VGPRs <= 96!)
  // =========================================================================
  var out_r_packed = empty_word;
  {
    let r_c = restir_unpack_reservoir(textureLoad(in_reservoir, vec2i(pixel), 0), pre_exp);
    let relaxed_hemi = (rt2.y & (${OPAQUE_DEFERRED_FLAG_COAT}u | ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u)) != 0u;
    let radius_px = restir_params.exposure_and_radius.z;
    let base_angle = restir_ign_step(pixel, 97u, restir_params.control.y) * 6.28318530718;
    var rng = restir_rng_init(pixel, restir_params.control.y, 7919u);

    // Store only packed neighbor pixel coords (3 u32 vs 15 u32); reload raw_n from L1 in loop 2.
    var n0_px = 0u;
    var n1_px = 0u;
    var n2_px = 0u;
    var n_mask = 0u;
    var m_neighbors = 0.0;
    let dims_i = vec2i(dims);
    if (r_c.m > 0u && r_c.id_tag10 != 0u) {
      for (var s = 0u; s < 3u; s++) {
        let r_norm = sqrt((f32(s) + 0.5) * (1.0 / 3.0));
        let angle = base_angle + f32(s) * 2.39996322973;
        let offset = vec2i(round(vec2f(cos(angle), sin(angle)) * (radius_px * r_norm)));
        let cand_i = vec2i(pixel) + offset;
        if (any(cand_i < vec2i(0)) || any(cand_i >= dims_i) || all(cand_i == vec2i(pixel))) {
          continue;
        }
        let cand_r = restir_unpack_reservoir(textureLoad(in_reservoir, cand_i, 0), pre_exp);
        let depth_ok = abs(cand_r.linear_depth - r_c.linear_depth) <= 0.10 * max(r_c.linear_depth, 0.05);
        let normal_ok = dot(cand_r.normal, r_c.normal) >= 0.90;
        let id_ok = cand_r.id_tag10 == r_c.id_tag10;
        if (cand_r.m > 0u && depth_ok && normal_ok && id_ok) {
          m_neighbors += f32(cand_r.m);
          n_mask |= (1u << s);
          let packed_px = (u32(cand_i.x) & 0xffffu) | ((u32(cand_i.y) & 0xffffu) << 16u);
          if (s == 0u) {
            n0_px = packed_px;
          } else if (s == 1u) {
            n1_px = packed_px;
          } else {
            n2_px = packed_px;
          }
        }
      }
    }

    let m_c = f32(r_c.m);
    let m_total = m_c + m_neighbors;
    let p_c_yc = r_c.target_pdf;
    var out_r = r_c;

    if (m_neighbors > 0.0 && m_total > 0.0) {
      let cam_pos = settings.camera_position_exposure.xyz;
      let c_wg_idx = select(0xffu, restir_find_wg_index(r_c.light_tuple, wg_admitted), wg_admitted > 0u);
      var mis_c_acc = m_c / m_total;
      var w_sum = 0.0;
      var chosen = RESTIR_NULL_LIGHT;
      var chosen_phat = 0.0;

      for (var s = 0u; s < 3u; s++) {
        if ((n_mask & (1u << s)) == 0u) {
          continue;
        }
        let px_packed = select(select(n2_px, n1_px, s == 1u), n0_px, s == 0u);
        let px_s = vec2u(px_packed & 0xffffu, px_packed >> 16u);
        let nr = restir_unpack_reservoir(textureLoad(in_reservoir, vec2i(px_s), 0), pre_exp);
        let wi = f32(nr.m) / m_total;
        let p_c_ni = restir_eval_phat(nr.light_tuple, position, r_c.normal, cam_pos, relaxed_hemi, wg_admitted);
        let pos_i = restir_reconstruct_view_pos(px_s, dims, nr.linear_depth, settings.inverse_view_projection, settings.view_matrix, cam_pos);
        var p_i_yc = 0.0;
        if (c_wg_idx < 64u) {
          p_i_yc = restir_wg_phat(c_wg_idx, pos_i, nr.normal, cam_pos, relaxed_hemi);
        } else {
          p_i_yc = restir_eval_phat(r_c.light_tuple, pos_i, nr.normal, cam_pos, relaxed_hemi, 0u);
        }

        let denom_i = m_neighbors * nr.target_pdf + m_c * p_c_ni;
        let mis_i = select(0.0, wi * ((m_neighbors * nr.target_pdf) / denom_i), denom_i > 0.0);
        let w_ni = mis_i * p_c_ni * nr.weight_w;
        if (w_ni > 0.0) {
          w_sum += w_ni;
          if (chosen == RESTIR_NULL_LIGHT || restir_rand_f32(&rng) * w_sum < w_ni) {
            chosen = nr.light_tuple;
            chosen_phat = p_c_ni;
          }
        }

        let denom_c = m_neighbors * p_i_yc + m_c * p_c_yc;
        mis_c_acc += wi * select(select(0.0, 1.0, p_c_yc > 0.0), (m_c * p_c_yc) / denom_c, denom_c > 0.0);
      }

      let w_c = mis_c_acc * p_c_yc * r_c.weight_w;
      if (w_c > 0.0) {
        w_sum += w_c;
        if (chosen == RESTIR_NULL_LIGHT || restir_rand_f32(&rng) * w_sum < w_c) {
          chosen = r_c.light_tuple;
          chosen_phat = p_c_yc;
        }
      }

      out_r.light_tuple = select(RESTIR_NULL_LIGHT, chosen, chosen_phat > 0.0 && w_sum > 0.0);
      out_r.target_pdf = chosen_phat;
      out_r.weight_w = select(0.0, w_sum / chosen_phat, chosen_phat > 0.0 && w_sum > 0.0);
      out_r.m = min(u32(m_total), RESTIR_MAX_SPATIAL_M);
      out_r.vis_ok = true;
    }
    out_r_packed = restir_pack_reservoir(out_r, pre_exp);
  }

  // Lightweight roughness/coat probe for Top-2 MRP BEFORE unpacking full StandardMaterial.
  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - position, mapped_normal);
  let has_coat = (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;

  var s0_tuple = RESTIR_NULL_LIGHT;
  var s1_tuple = RESTIR_NULL_LIGHT;
  var s2_tuple = RESTIR_NULL_LIGHT;
  var s3_tuple = RESTIR_NULL_LIGHT;
  var s0_dw = 0.0;
  var s0_bcw = 0u;
  var s1_bcw = 0u;
  var s2_bcw = 0u;
  var s3_bcw = 0u;
  var shade_count = 0u;
  var has_chosen = false;

  {
    let roughness = deferred_decode_roughness(textureLoad(deferred_rt1, vec2i(pixel), 0).a);
    let glossy_w_base = restir_glossy_weight(roughness);
    var coat_rough = 1.0;
    var coat_normal = mapped_normal;
    var glossy_w_coat = 0.0;
    if (has_coat && closure_pool_active()) {
      let s1_m = closure_pool_load_slab1(pixel);
      if (closure_slab1_coat_weight(s1_m) > 0.0) {
        coat_rough = closure_slab1_coat_roughness(s1_m);
        coat_normal = closure_slab1_coat_normal(s1_m, mapped_normal);
        glossy_w_coat = restir_glossy_weight(coat_rough);
      }
    }
    let need_top2 = glossy_w_base > 0.0 || glossy_w_coat > 0.0;

    var top0_tuple = RESTIR_NULL_LIGHT;
    var top0_score = 0.0;
    var top1_tuple = RESTIR_NULL_LIGHT;
    var top1_score = 0.0;
    var top2_tuple = RESTIR_NULL_LIGHT;
    var top2_score = 0.0;

    if (need_top2) {
      let refl_n = select(mapped_normal, coat_normal, has_coat && glossy_w_coat > glossy_w_base);
      let refl_dir = reflect(-view_dir, refl_n);
      let rough_min = select(roughness, min(roughness, coat_rough), has_coat);
      let alpha_min = rough_min * rough_min;
      if (wg_exact_tile && wg_admitted > 0u) {
        for (var i = 0u; i < wg_admitted; i++) {
          let score = restir_wg_mrp_score(i, position, view_dir, refl_n, refl_dir, alpha_min);
          if (score > top0_score) {
            top2_score = top1_score;
            top2_tuple = top1_tuple;
            top1_score = top0_score;
            top1_tuple = top0_tuple;
            top0_score = score;
            top0_tuple = wg_lights[i].light_info.x;
          } else if (score > top1_score) {
            top2_score = top1_score;
            top2_tuple = top1_tuple;
            top1_score = score;
            top1_tuple = wg_lights[i].light_info.x;
          } else if (score > top2_score) {
            top2_score = score;
            top2_tuple = wg_lights[i].light_info.x;
          }
        }
      } else {
        var range = LocalLightLookup(0u, 0u);
        if (local_data.mode == 2u) {
          range = final_pixel_receiver_lookup(local_light_cluster(pixel, view_depth, local_parameters));
        }
        let k_pix = restir_pixel_light_count(range.count);
        let scan_n = min(k_pix, 32u);
        var mrp_rng = restir_rng_init(pixel, restir_params.control.y, 6151u);
        for (var i = 0u; i < scan_n; i++) {
          let draw = restir_stratified_draw(i, scan_n, k_pix, &mrp_rng);
          let tuple = restir_pixel_light_tuple(draw.x, range.offset, range.count);
          let score = restir_cached_mrp_score(restir_load_cached_light(tuple), position, view_dir, refl_n, refl_dir, alpha_min);
          if (score > top0_score) {
            top2_score = top1_score;
            top2_tuple = top1_tuple;
            top1_score = top0_score;
            top1_tuple = top0_tuple;
            top0_score = score;
            top0_tuple = tuple;
          } else if (score > top1_score) {
            top2_score = top1_score;
            top2_tuple = top1_tuple;
            top1_score = score;
            top1_tuple = tuple;
          } else if (score > top2_score) {
            top2_score = score;
            top2_tuple = tuple;
          }
        }
      }
    }

    let top2_fade = select(
      0.0,
      smoothstep(0.001, 0.006, top2_score / max(top0_score, 1.0e-8)),
      need_top2 && top2_tuple != RESTIR_NULL_LIGHT && top2_tuple != top0_tuple && top2_tuple != top1_tuple
    );

    let out_tuple = out_r_packed.x;
    let out_w = bitcast<f32>(out_r_packed.y);
    if (out_tuple != RESTIR_NULL_LIGHT && out_w > 0.0) {
      let chosen_is_top01 =
        need_top2 &&
        ((top0_tuple != RESTIR_NULL_LIGHT && out_tuple == top0_tuple) ||
          (top1_tuple != RESTIR_NULL_LIGHT && top1_tuple != top0_tuple && out_tuple == top1_tuple));
      let chosen_top_w = select(
        select(0.0, top2_fade, out_tuple == top2_tuple && top2_fade > 0.0),
        1.0,
        chosen_is_top01
      );
      let det_b = glossy_w_base * chosen_top_w;
      let det_c = glossy_w_coat * chosen_top_w;
      has_chosen = true;
      s0_tuple = out_tuple;
      s0_dw = out_w;
      // Unbiased control-variate specular weight: det(Y) + W * (1 - det(Y)) integrates to 1.0 for every light!
      s0_bcw = pack2x16float(vec2f(
        det_b + out_w * (1.0 - det_b),
        det_c + out_w * (1.0 - det_c)
      ));
      shade_count = 1u;
    }
    if (need_top2) {
      let top_bcw = pack2x16float(vec2f(glossy_w_base, glossy_w_coat));
      if (top0_tuple != RESTIR_NULL_LIGHT && top0_tuple != out_tuple) {
        if (shade_count == 0u) {
          s0_tuple = top0_tuple;
          s0_bcw = top_bcw;
        } else {
          s1_tuple = top0_tuple;
          s1_bcw = top_bcw;
        }
        shade_count += 1u;
      }
      if (top1_tuple != RESTIR_NULL_LIGHT && top1_tuple != out_tuple && top1_tuple != top0_tuple) {
        if (shade_count == 0u) {
          s0_tuple = top1_tuple;
          s0_bcw = top_bcw;
        } else if (shade_count == 1u) {
          s1_tuple = top1_tuple;
          s1_bcw = top_bcw;
        } else {
          s2_tuple = top1_tuple;
          s2_bcw = top_bcw;
        }
        shade_count += 1u;
      }
      if (top2_fade > 0.0 && top2_tuple != out_tuple) {
        let t2_bcw = pack2x16float(vec2f(glossy_w_base * top2_fade, glossy_w_coat * top2_fade));
        if (shade_count == 0u) {
          s0_tuple = top2_tuple;
          s0_bcw = t2_bcw;
        } else if (shade_count == 1u) {
          s1_tuple = top2_tuple;
          s1_bcw = t2_bcw;
        } else if (shade_count == 2u) {
          s2_tuple = top2_tuple;
          s2_bcw = t2_bcw;
        } else {
          s3_tuple = top2_tuple;
          s3_bcw = t2_bcw;
        }
        shade_count += 1u;
      }
    }
  }

  // Park per-thread slot payloads in bank-conflict-free SOA LDS (8,192 B total <= 8 KiB)
  // so Phase 1 VSM and Phase 2 LTC never hold 10 extra slot VGPRs live across loops.
  wg_tile_tuples[lid] = s0_tuple;
  wg_tile_tuples[64u + lid] = s1_tuple;
  wg_tile_tuples[128u + lid] = s2_tuple;
  wg_tile_tuples[192u + lid] = s3_tuple;
  wg_slot_bcw[lid] = s0_bcw;
  wg_slot_bcw[64u + lid] = s1_bcw;
  wg_slot_bcw[128u + lid] = s2_bcw;
  wg_slot_bcw[192u + lid] = s3_bcw;
  wg_slot_bcw[320u + lid] = bitcast<u32>(s0_dw);

  // Evaluate Screen Hi-Z Contact Shadow FIRST (early-outs Local VSM on occluded pixels) + Coherent 1-tap Local VSM!
  let pixel_center = vec2f(pixel) + vec2f(0.5);
  let geom_normal = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  let hiz_ign = restir_ign_step(pixel, 43u, restir_params.control.y);
  var sh_v = vec4f(1.0);
  for (var si = 0u; si < shade_count; si++) {
    let cur_tuple = wg_tile_tuples[si * 64u + lid];
    let cur_wg = select(0xffu, restir_find_wg_index(cur_tuple, wg_admitted), wg_admitted > 0u);
    var sh = 1.0;
    ${
      profile.localShadows
        ? `var cur_flags = 0u;
    var cur_lpos = vec3f(0.0);
    if (cur_wg < 64u) {
      cur_flags = wg_lights[cur_wg].light_info.y;
      cur_lpos = wg_lights[cur_wg].pos_inv_cut.xyz;
    } else if (cur_tuple != RESTIR_NULL_LIGHT) {
      let cur_kind = cur_tuple >> 24u;
      let cur_slot = cur_tuple & 0xffffffu;
      if (cur_kind == 2u) {
        let ls = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, cur_slot);
        cur_flags = ls.flags;
        cur_lpos = ls.position;
      } else if (cur_kind == 0u) {
        let ls = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, cur_slot);
        cur_flags = ls.flags;
        cur_lpos = ls.position;
      } else {
        let ls = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, cur_slot);
        cur_flags = ls.flags;
        cur_lpos = ls.position;
      }
    }
    if ((cur_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u) {
      sh = mega_screen_hiz_contact_shadow(position, geom_normal, view_depth, cur_lpos, dims, hiz_ign);
    }`
        : ""
    }
    if (sh > 0.0) {
      sh = min(sh, restir_eval_local_shadow_for_light(cur_tuple, cur_wg, position, geom_normal, mapped_normal, pixel_center, true));
    }
    if (si == 0u) {
      sh_v.x = sh;
    } else if (si == 1u) {
      sh_v.y = sh;
    } else if (si == 2u) {
      sh_v.z = sh;
    } else {
      sh_v.w = sh;
    }
  }
  let s0_sh = sh_v.x;
  wg_slot_bcw[256u + lid] = pack4x8unorm(sh_v);

  // Visibility feedback: zero occluded sample weight across temporal history while keeping M outcome-independent!
  if (has_chosen && s0_sh <= 0.01) {
    out_r_packed.y = 0u;
    out_r_packed.w = out_r_packed.w & ~(1u << 5u);
  }
  textureStore(out_history_reservoir, vec2i(pixel), out_r_packed);

  // Skip RT0/AO/LTC completely if all selected lights are shadowed and no authored directionals exist.
  let any_lit =
    (shade_count >= 1u && sh_v.x > 0.0) ||
    (shade_count >= 2u && sh_v.y > 0.0) ||
    (shade_count >= 3u && sh_v.z > 0.0) ||
    (shade_count >= 4u && sh_v.w > 0.0);
  if (!any_lit && dir_mask == 0u) {
    textureStore(mega_diff_out, vec2i(pixel), vec4f(0.0));
    textureStore(mega_spec_out, vec2i(pixel), vec4f(0.0));
    return;
  }

  // =========================================================================
  // Phase 2: Disjoint-VGPR Pre-Shadowed Heitz LTC / Sphere Shading Loop
  //          Outputs DEMODULATED diffuse (albedo = 1.0) + specular separately for ReBLUR-lite denoise!
  // =========================================================================
  let mat_occ_b2 = textureLoad(deferred_rt0, vec2i(pixel), 0).a;
  let occ_packed = deferred_surface_occlusion_packed(pixel, dims, reverse_z, mapped_normal, mat_occ_b2);

  var demod_diff = vec3f(0.0);
  var spec_and_dir = vec3f(0.0);
  if (dir_mask != 0u) {
    var surf_d = deferred_surface_unpack_local(pixel, rt2);
    let coat_tir_d = openpbr_coat_tir_ratio(surf_d.material.diffuse, surf_d.material.coatFactor);
    surf_d.material.diffuse = vec3f(1.0);
    let geom_d = SurfaceGeometry(mapped_normal, surf_d.geometry_normal, position, view_dir);
    let dir_r = restir_shade_authored_directionals_split(geom_d, surf_d.material, deferred_unpack_occlusion_packed(occ_packed, mapped_normal));
    demod_diff += dir_r.diffuse * coat_tir_d;
    spec_and_dir += dir_r.specular;
  }

  var ltc_ctx: LtcPixelContext;
  ltc_ctx.flags_coat_f = 0u;
  for (var si = 0u; si < shade_count; si++) {
    let sh03 = unpack4x8unorm(wg_slot_bcw[256u + lid]);
    let sh = select(select(select(sh03.w, sh03.z, si == 2u), sh03.y, si == 1u), sh03.x, si == 0u);
    if (sh <= 0.0) {
      continue;
    }
    let cur_tuple = wg_tile_tuples[si * 64u + lid];
    let cur_wg = select(0xffu, restir_find_wg_index(cur_tuple, wg_admitted), wg_admitted > 0u);
    let dw = select(0.0, bitcast<f32>(wg_slot_bcw[320u + lid]), si == 0u);
    let bcw_u = wg_slot_bcw[si * 64u + lid];
    restir_shade_preshadowed_split(
      cur_tuple,
      cur_wg,
      sh,
      pixel,
      rt2,
      position,
      mapped_normal,
      view_dir,
      occ_packed,
      &ltc_ctx,
      dw,
      bcw_u,
      has_coat,
      &demod_diff,
      &spec_and_dir
    );
  }

  let can_att = deferred_read_canopy_atten(pixel, rt2.y);
  textureStore(mega_diff_out, vec2i(pixel), vec4f(clamp(demod_diff * can_att, vec3f(0.0), vec3f(65504.0)), 1.0));
  textureStore(mega_spec_out, vec2i(pixel), vec4f(clamp(spec_and_dir * can_att, vec3f(0.0), vec3f(65504.0)), 1.0));
}
`;
}

/**
 * V2-W3 Soft MegaLights (Scope 374): 1-Pass Demodulated ReBLUR-Lite Edge-Stopping Denoiser.
 * Filters demodulated diffuse + roughness-adaptive specular with 3x3 depth/normal stopping, then
 * re-modulates full-res RT0 albedo into `local_direct_out` (0 Pass 2B ABI change, razor-sharp albedo/mirrors).
 */
export function opaqueDeferredMegaLightsDenoiseWgsl(lightingTerms = false): string {
  const T = (wgsl: string): string => (lightingTerms ? wgsl : "");
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var mega_diff_in: texture_2d<f32>;
@group(0) @binding(7) var mega_spec_in: texture_2d<f32>;
@group(0) @binding(8) var<uniform> shading_view: NativeShadingView;${T("\n@group(0) @binding(9) var local_terms_out: texture_storage_2d<rgba32uint, write>;")}

// 10x10 workgroup halo (3,600 B LDS, 100% bit-exact with rgba16float inputs):
// decodes oct16 normals and luma ONCE per halo pixel (5.8x fewer SFU ops in the 3x3 bilateral loop).
var<workgroup> wg_ml_z: array<f32, 100>;
var<workgroup> wg_ml_nr: array<vec4f, 100>;
var<workgroup> wg_ml_diff: array<vec2u, 100>;
var<workgroup> wg_ml_spec: array<vec2u, 100>;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) group_id: vec3u
) {
  let lighting_mode = shading_view.lighting_mode;
  let dims = settings.dimensions.xy;
  if (lighting_mode != 0u && lighting_mode != 4u) {${T("\n    if (all(id.xy < dims)) {\n      textureStore(local_terms_out, vec2i(id.xy), vec4u(0u));\n    }")}
    return;
  }

  let dims_i = vec2i(dims);
  let tile_origin = vec2i(group_id.xy * 8u) - vec2i(1);
  for (var idx = lid; idx < 100u; idx += 64u) {
    let lx = i32(idx % 10u);
    let ly = i32(idx / 10u);
    let p = tile_origin + vec2i(lx, ly);
    var z_val = 0.0;
    var nr_val = vec4f(0.0);
    var diff_val = vec2u(0u);
    var spec_val = vec2u(0u);
    if (all(p >= vec2i(0)) && all(p < dims_i)) {
      let z_raw = textureLoad(scene_depth, p, 0);
      if (z_raw > 0.0 && z_raw <= 1.0) {
        let rt2_raw = textureLoad(deferred_rt2, p, 0).xy;
        if (deferred_is_valid_pixel(rt2_raw.y, shading_view.frame_index)) {
          z_val = z_raw;
          let r_raw = deferred_decode_roughness(textureLoad(deferred_rt1, p, 0).a);
          let has_coat_b = (rt2_raw.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
          let n_dec = deferred_oct_decode(unpack2x16snorm(rt2_raw.x));
          nr_val = vec4f(n_dec, select(r_raw, -r_raw - 1.0, has_coat_b));
          let d_raw = clamp(textureLoad(mega_diff_in, p, 0).rgb, vec3f(0.0), vec3f(65504.0));
          let s_raw = clamp(textureLoad(mega_spec_in, p, 0).rgb, vec3f(0.0), vec3f(65504.0));
          let d_l = clamp(dot(d_raw, vec3f(0.2126, 0.7152, 0.0722)), 0.0, 65504.0);
          let s_l = clamp(dot(s_raw, vec3f(0.2126, 0.7152, 0.0722)), 0.0, 65504.0);
          diff_val = vec2u(pack2x16float(d_raw.rg), pack2x16float(vec2f(d_raw.b, d_l)));
          spec_val = vec2u(pack2x16float(s_raw.rg), pack2x16float(vec2f(s_raw.b, s_l)));
        }
      }
    }
    wg_ml_z[idx] = z_val;
    wg_ml_nr[idx] = nr_val;
    wg_ml_diff[idx] = diff_val;
    wg_ml_spec[idx] = spec_val;
  }
  workgroupBarrier();

  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = vec2i(id.xy);
  let cx = i32(local_id.x) + 1;
  let cy = i32(local_id.y) + 1;
  let cidx = u32(cy * 10 + cx);
  let rz = wg_ml_z[cidx];
  if (!(rz > 0.0)) {
    textureStore(local_direct_out, pixel, vec4f(0.0));${T("\n    textureStore(local_terms_out, pixel, vec4u(0u));")}
    return;
  }

  let rt0 = textureLoad(deferred_rt0, pixel, 0);
  let albedo = rt0.rgb * rt0.rgb;
  let c_nr = wg_ml_nr[cidx];
  let normal = c_nr.xyz;
  let has_coat = c_nr.w < 0.0;
  let roughness = select(c_nr.w, -c_nr.w - 1.0, has_coat);
  let c_dp = wg_ml_diff[cidx];
  let c_sp = wg_ml_spec[cidx];
  let c_dp_y = unpack2x16float(c_dp.y);
  let c_sp_y = unpack2x16float(c_sp.y);
  let c_diff = vec3f(unpack2x16float(c_dp.x), c_dp_y.x);
  let c_spec = vec3f(unpack2x16float(c_sp.x), c_sp_y.x);
  let cur_dl_pre = c_dp_y.y;
  let cur_sl_pre = c_sp_y.y;

  // Keep razor-sharp mirrors AND dual-lobe clearcoat specular (e.g. epoxy floors) unfiltered
  // while filtering demodulated diffuse + rough base specular with 3x3 edge-stopping & firefly clamping.
  let spec_blur_w = select(smoothstep(0.12, 0.35, roughness) * 0.85, 0.0, has_coat);
  // Relaxed depth tolerance avoids 1x1 collapse on grazing floors/corrugated metal walls while
  // normal stopping (nd >= 0.86) preserves sharp crease edges.
  let z_tol = max(rz * 0.08, 2e-5);
  let inv_z_tol = 1.0 / z_tol;

  var nbr_diff = vec3f(0.0);
  var nbr_diff_w = 0.0;
  var nbr_diff_cnt = 0u;
  var nbr_diff_max_l = 0.0;
  var nbr_diff_max_rgb = vec3f(0.0);
  var nbr_diff_max_w = 0.0;
  var nbr_spec = vec3f(0.0);
  var nbr_spec_w = 0.0;
  var nbr_spec_cnt = 0u;
  var nbr_spec_max_l = 0.0;
  var nbr_spec_max_rgb = vec3f(0.0);
  var nbr_spec_max_w = 0.0;

  for (var dy = -1; dy <= 1; dy++) {
    let row_base = (cy + dy) * 10 + cx;
    for (var dx = -1; dx <= 1; dx++) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let nidx = u32(row_base + dx);
      let nz = wg_ml_z[nidx];
      let dz = abs(nz - rz);
      if (!(nz > 0.0) || dz > z_tol) {
        continue;
      }
      let n_nr = wg_ml_nr[nidx];
      let nd = dot(normal, n_nr.xyz);
      if (nd < 0.86) {
        continue;
      }
      let k = select(0.25, 0.50, dx == 0 || dy == 0);
      let nd2 = nd * nd;
      let nd4 = nd2 * nd2;
      let nd12 = nd4 * nd4 * nd4;
      let ew = k * nd12 * (1.0 - dz * inv_z_tol);
      let ndp = wg_ml_diff[nidx];
      let ndp_y = unpack2x16float(ndp.y);
      let ndiff = vec3f(unpack2x16float(ndp.x), ndp_y.x);
      let ndiff_l = ndp_y.y;
      nbr_diff += ndiff * ew;
      nbr_diff_w += ew;
      nbr_diff_cnt += 1u;
      if (ndiff_l > nbr_diff_max_l) {
        nbr_diff_max_l = ndiff_l;
        nbr_diff_max_rgb = ndiff;
        nbr_diff_max_w = ew;
      }
      if (spec_blur_w > 1e-3) {
        let nr = select(n_nr.w, -n_nr.w - 1.0, n_nr.w < 0.0);
        if (abs(nr - roughness) <= 0.14) {
          let nsp = wg_ml_spec[nidx];
          let nsp_y = unpack2x16float(nsp.y);
          let nspec = vec3f(unpack2x16float(nsp.x), nsp_y.x);
          let nspec_l = nsp_y.y;
          let sw = ew * spec_blur_w;
          nbr_spec += nspec * sw;
          nbr_spec_w += sw;
          nbr_spec_cnt += 1u;
          if (nspec_l > nbr_spec_max_l) {
            nbr_spec_max_l = nspec_l;
            nbr_spec_max_rgb = nspec;
            nbr_spec_max_w = sw;
          }
        }
      }
    }
  }

  // Drop a single outlier neighbor before averaging so a 1-px firefly cannot smear into a 3x3 snow dot.
  if (nbr_diff_cnt >= 2u && nbr_diff_w > nbr_diff_max_w + 1e-4) {
    let rem_w = nbr_diff_w - nbr_diff_max_w;
    let rem_l = dot((nbr_diff - nbr_diff_max_rgb * nbr_diff_max_w) / rem_w, vec3f(0.2126, 0.7152, 0.0722));
    if (nbr_diff_max_l > rem_l * 3.5 + 0.12) {
      nbr_diff -= nbr_diff_max_rgb * nbr_diff_max_w;
      nbr_diff_w = rem_w;
    }
  }
  if (nbr_spec_cnt >= 2u && nbr_spec_w > nbr_spec_max_w + 1e-4) {
    let rem_w = nbr_spec_w - nbr_spec_max_w;
    let rem_l = dot((nbr_spec - nbr_spec_max_rgb * nbr_spec_max_w) / rem_w, vec3f(0.2126, 0.7152, 0.0722));
    if (nbr_spec_max_l > rem_l * 3.0 + 0.08) {
      nbr_spec -= nbr_spec_max_rgb * nbr_spec_max_w;
      nbr_spec_w = rem_w;
    }
  }

  // Center outlier firefly guard against trimmed neighbor mean (active down to 1 valid neighbor
  // so 1-2 px thin warehouse rack struts never strobe at 60 Hz).
  var safe_diff = c_diff;
  if (nbr_diff_cnt >= 1u && nbr_diff_w > 1e-4) {
    let mean_dl = dot(nbr_diff / nbr_diff_w, vec3f(0.2126, 0.7152, 0.0722));
    let diff_mul = select(2.5, 3.5, nbr_diff_cnt >= 3u);
    let cap_dl = mean_dl * diff_mul + 0.12;
    if (cur_dl_pre > cap_dl && cur_dl_pre > 1e-4) {
      safe_diff = c_diff * (cap_dl / cur_dl_pre);
    }
  }
  var safe_spec = c_spec;
  if (!has_coat && roughness >= 0.14 && nbr_spec_cnt >= 1u && nbr_spec_w > 1e-4) {
    let mean_sl = dot(nbr_spec / nbr_spec_w, vec3f(0.2126, 0.7152, 0.0722));
    let spec_mul = select(2.5, 3.0, nbr_spec_cnt >= 3u);
    let cap_sl = mean_sl * spec_mul + 0.08;
    if (cur_sl_pre > cap_sl && cur_sl_pre > 1e-4) {
      safe_spec = c_spec * (cap_sl / cur_sl_pre);
    }
  }

  let final_local =
    ((safe_diff + nbr_diff) / (1.0 + nbr_diff_w)) * albedo +
    ((safe_spec + nbr_spec) / (1.0 + nbr_spec_w));
  let pre_exp_ml = max(settings.camera_position_exposure.w, 1.0e-6);
  textureStore(local_direct_out, pixel, vec4f(clamp(final_local * pre_exp_ml, vec3f(0.0), vec3f(65504.0)), 0.0));${T(`
  let ml_diff_terms = clamp((((safe_diff + nbr_diff) / (1.0 + nbr_diff_w)) * albedo) * pre_exp_ml, vec3f(0.0), vec3f(65504.0));
  let ml_spec_terms = clamp(((safe_spec + nbr_spec) / (1.0 + nbr_spec_w)) * pre_exp_ml, vec3f(0.0), vec3f(65504.0));
  textureStore(local_terms_out, pixel, vec4u(
    pack2x16float(ml_diff_terms.rg),
    pack2x16float(vec2f(ml_diff_terms.b, ml_spec_terms.r)),
    pack2x16float(ml_spec_terms.gb),
    1u
  ));`)}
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
    let is_translucent = (rt2.y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
    let geometry_normal = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
    let shading_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
    let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - position, geometry_normal);
    let sun_face = select(geometry_normal, -geometry_normal, dot(geometry_normal, view_dir) < 0.0);
    var incident: GpuPrimitiveTypeTable;
    incident.direction = normalize(native_physical_sun.sun_direction_world);
    incident.color = vec3f(1.0);
    let sun_ndl_g = dot(sun_face, incident.direction);
    let sun_cos_gs = clamp(dot(sun_face, shading_normal), 0.0, 1.0);
    let sun_sin_gs = sqrt(max(1.0 - sun_cos_gs * sun_cos_gs, 0.0));
    let sun_back_tol = clamp(sun_sin_gs * 0.55, 0.0, 0.12);
    if (!vsm_debug_mode && !is_translucent && sun_ndl_g <= -sun_back_tol) {
      sun_shadow = 0.0;
    } else if (is_translucent && sun_ndl_g < 0.0) {
      // Backlit translucent foliage: bias VSM lookup toward the sun-facing back of the thin leaf
      // so the leaf never self-shadows while opaque blockers behind it still cast full shadow (0 cave glow).
      sun_shadow = vsm_sample_directional(position, -sun_face, incident, pixel);
    } else {
      let sun_term_gap = max(dot(shading_normal, incident.direction) - sun_ndl_g, 0.0);
      let sun_bias_n_raw = mix(sun_face, shading_normal, saturate(sun_term_gap * 2.5) * 0.5);
      let sun_bias_n = select(sun_face, normalize(sun_bias_n_raw), dot(sun_bias_n_raw, sun_bias_n_raw) > 1e-6);
      sun_shadow = vsm_sample_directional(position, sun_bias_n, incident, pixel);
      if (!vsm_debug_mode && !is_translucent && sun_ndl_g < 0.06) {
        sun_shadow *= smoothstep(-sun_back_tol, max(sun_back_tol * 0.5, 0.03), sun_ndl_g);
      }
    }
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

/** Status word layout of `opaqueDeferredSunShadowProbeWgsl` (w component). */
export const SUN_SHADOW_PROBE_FLAGS = Object.freeze({
  statusMask: 0xf,
  levelShift: 4,
  levelMask: 0xff,
  mipShift: 12,
  mipMask: 0xf,
  selectedShift: 16,
  selectedMask: 0xff,
  receivesShadow: 1 << 24,
  vsmActive: 1 << 25,
  evaluated: 1 << 26,
  transitionBlend: 1 << 27,
  /** status value when no VSM query ran (not a receiver, VSM inactive, or invalid pixel). */
  statusNotQueried: 7,
  /** selected-level value when the distance selector returned VSM_INVALID_SLOT. */
  selectedInvalid: 0xff
});

/**
 * Diagnostic decomposition of the sun-shadow mask (devtools capture only, never in a production frame).
 * Derived textually from `opaqueDeferredSunShadowWgsl` so declarations, VSM directory and filter code are the
 * production bytes; only the output binding and the entry point differ. Per pixel, vec4u:
 *   x = bitcast f32: production-filtered VSM visibility (vsm_sample_directional, Bend SSS NOT applied)
 *   y = bitcast f32: unfiltered visibility = what production computes with filterMode "point" (single nearest
 *       texel per endpoint, same query/reference/bias, same clip-transition blend)
 *   z = bitcast f32: Bend SSS mask (1 when Bend SSS is off or the pixel does not receive shadows)
 *   w = SUN_SHADOW_PROBE_FLAGS word (query status, used level/mip, distance-selected level, flags)
 * Contract: min(x, z) reproduces the production mask for evaluated receivers (outside VSM debug views).
 */
export function opaqueDeferredSunShadowProbeWgsl(
  vsmFilter: "point" | "stable-pcf" | "soft-pcss",
  bendSss: boolean
): string {
  const production = opaqueDeferredSunShadowWgsl(vsmFilter, bendSss);
  const outputDecl = "@group(0) @binding(3) var sun_shadow_out: texture_storage_2d<rgba8unorm, write>;";
  const entry = "@compute @workgroup_size(8, 8)\nfn main(";
  const at = production.indexOf(entry);
  if (production.split(outputDecl).length !== 2 || at < 0) {
    throw new Error("opaqueDeferredSunShadowWgsl changed shape; update opaqueDeferredSunShadowProbeWgsl");
  }
  const F = SUN_SHADOW_PROBE_FLAGS;
  const prelude = production
    .slice(0, at)
    .replace(outputDecl, "@group(0) @binding(3) var<storage, read_write> probe_out: array<vec4u>;");
  return /* wgsl */ `${prelude}
fn probe_point_visibility(query: VsmPageQuery, light: vec3f, normal_ws: vec3f, incident_dir: vec3f) -> f32 {
  if (query.status != VSM_QUERY_FINE && query.status != VSM_QUERY_COARSE) {
    return 1.0;
  }
  // Same reference construction as vsm_sample_directional / vsm_sample_query; one texel, no filter.
  let receiver_cosine = clamp(dot(normal_ws, incident_dir), 1e-3, 1.0);
  let angular_bias = vsm_constants.filter_params.x * (1.0 - receiver_cosine);
  let reference_depth = (vsm_constants.depth_range.y - light.z) * vsm_constants.depth_range.z;
  let extent = vsm_constants.clip_origin_extent[query.level].z;
  let texel_size = extent / f32(vsm_constants.dimensions.x * vsm_constants.dimensions.y) *
    exp2(f32(query.mip));
  let depth_per_texel = texel_size * vsm_constants.depth_range.z;
  let plane_gradient = vsm_receiver_plane_gradient(normal_ws, depth_per_texel);
  let reference = reference_depth + (vsm_constants.filter_params.y + angular_bias) * depth_per_texel;
  return vsm_sample_point(query, light.xy, reference, plane_gradient);
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = id.xy;
  let out_index = pixel.y * dims.x + pixel.x;
  let one = bitcast<u32>(1.0);
  let not_queried = ${F.statusNotQueried}u | (${F.selectedInvalid}u << ${F.selectedShift}u);
  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    probe_out[out_index] = vec4u(one, one, one, not_queried);
    return;
  }
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
    probe_out[out_index] = vec4u(one, one, one, not_queried);
    return;
  }
  let receives_shadow = (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
  let vsm_active = vsm_constants.depth_range.w != 0.0;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let geometry_normal = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - position, geometry_normal);
  let sun_face = select(geometry_normal, -geometry_normal, dot(geometry_normal, view_dir) < 0.0);
  var incident: GpuPrimitiveTypeTable;
  incident.direction = normalize(native_physical_sun.sun_direction_world);
  incident.color = vec3f(1.0);

  var vis_filtered = 1.0;
  var vis_unfiltered = 1.0;
  var query_status = ${F.statusNotQueried}u;
  var used_level = 0u;
  var used_mip = 0u;
  var selected_level = ${F.selectedInvalid}u;
  var blended = false;
  if (receives_shadow && vsm_active) {
    vis_filtered = vsm_sample_directional(position, sun_face, incident, pixel);
    let light = (vsm_constants.light_view * vec4f(position, 1.0)).xyz;
    let distance = length(position - vsm_constants.selector.xyz);
    let selected = vsm_clip_level(distance);
    if (selected != VSM_INVALID_SLOT) {
      selected_level = selected;
    }
    let query = vsm_query_directional(light.xy, distance);
    query_status = query.status;
    used_level = query.level;
    used_mip = query.mip;
    vis_unfiltered = probe_point_visibility(query, light, sun_face, incident.direction);
    // Mirror vsm_sample_directional's clip-transition blend so y equals the production point-mode result.
    if (query.status == VSM_QUERY_FINE && query.level == selected) {
      let weight = vsm_clip_transition_weight(distance, query.level);
      if (weight > 0.0) {
        let adjacent = vsm_lookup(query.level + 1u, light.xy, 0u);
        if (adjacent.status == VSM_QUERY_FINE || adjacent.status == VSM_QUERY_EMPTY) {
          blended = true;
          let adjacent_vis = select(probe_point_visibility(adjacent, light, sun_face, incident.direction), 1.0,
            adjacent.status == VSM_QUERY_EMPTY);
          vis_unfiltered = mix(vis_unfiltered, adjacent_vis, weight);
        }
      }
    }
  }
  var bend_value = 1.0;
  ${bendSss ? "if (receives_shadow) { bend_value = textureLoad(bend_sss_mask, vec2i(pixel), 0).r; }" : ""}
  var flags = (query_status & ${F.statusMask}u) |
    ((used_level & ${F.levelMask}u) << ${F.levelShift}u) |
    ((used_mip & ${F.mipMask}u) << ${F.mipShift}u) |
    ((selected_level & ${F.selectedMask}u) << ${F.selectedShift}u) |
    ${F.evaluated >>> 0}u;
  if (receives_shadow) { flags = flags | ${F.receivesShadow >>> 0}u; }
  if (vsm_active) { flags = flags | ${F.vsmActive >>> 0}u; }
  if (blended) { flags = flags | ${F.transitionBlend >>> 0}u; }
  probe_out[out_index] = vec4u(bitcast<u32>(vis_filtered), bitcast<u32>(vis_unfiltered), bitcast<u32>(bend_value), flags);
}
`;
}

/**
 * V2-W2 (W2-A, Scope 372): Half-Resolution GI Pre-Resolve Pass (`ceil(W/2) x ceil(H/2)`).
 * Evicts `native_gi_sample` (4-tap + 9-tap `ring9` warp divergence) and 17-VGPR `NativeGiProbe` SH-L1
 * Geomerics evaluation out of full-res Pass 2B into an ultra-lean ~32-VGPR half-res pass (1/4 pixels,
 * hardware `f16` SH-L1), writing albedo-free diffuse & specular GI irradiance + bilateral guide meta.
 */
export function opaqueDeferredHalfResGiWgsl(
  giDiffuseWgsl: string,
  useF16 = false,
  lightingTerms = false
): string {
  const T = (wgsl: string): string => (lightingTerms ? wgsl : "");
  return /* wgsl */ `${useF16 ? "enable f16;\n" : ""}
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var out_half_diff: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var out_half_spec: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var out_half_meta: texture_storage_2d<rg32uint, write>;
@group(0) @binding(6) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(7) var gi_oct_filtered: texture_2d<f32>;

struct HalfGiProbeGeom {
  positionDepth: vec4f,
  normalValid: vec4f,
}

@group(0) @binding(8) var<storage, read> gi_probe_geom: array<HalfGiProbeGeom>;
@group(0) @binding(9) var gi_oct_sampler: sampler;
@group(0) @binding(10) var gi_env_sh0: texture_2d<u32>;
@group(0) @binding(11) var gi_env_sh1: texture_2d<u32>;${T(`
// Capture-only storage buffer (16 B/half-res px, 0 B in production) keeps HalfResGi strictly at 3 storage textures <= 4.
@group(0) @binding(12) var<storage, read_write> out_half_env: array<vec4u>;`)}

@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(15) var environment_sampler: sampler;
${giDiffuseWgsl}

fn half_gi_encode_scale() -> f32 {
  return clamp(settings.camera_position_exposure.w, 1.0e-4, 1.0e4);
}

fn half_gi_probe_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (s + n.z);
  let b = n.x * n.y * a;
  let t = vec3f(1.0 + s * n.x * n.x * a, s * b, -s * n.x);
  let bit = vec3f(b, s + n.y * n.y * a, -n.y);
  return mat3x3f(t, bit, n);
}

fn half_gi_hemi_oct_encode(v: vec3f) -> vec2f {
  let vz = max(v.z, 0.0);
  let p = v.xy / max(abs(v.x) + abs(v.y) + vz, 1.0e-7);
  return vec2f(p.x + p.y, p.x - p.y);
}

fn half_gi_eval_probe_oct(
  at: vec2i,
  oct_size_f: f32,
  inv_oct_dims: vec2f,
  p_n: vec3f,
  spec_dir: vec3f,
  cone_spread: f32,
  inv_scale: f32
) -> vec4f {
  let basis = half_gi_probe_basis(p_n);
  let local_raw = vec3f(
    dot(spec_dir, basis[0]),
    dot(spec_dir, basis[1]),
    max(dot(spec_dir, p_n), 0.05)
  );
  let local_len2 = dot(local_raw, local_raw);
  if !(local_len2 > 1.0e-8) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let local_dir = local_raw * inverseSqrt(local_len2);
  let oct_uv = half_gi_hemi_oct_encode(local_dir) * 0.5 + vec2f(0.5);
  let hi_px = vec2f(oct_size_f - 0.5);
  let center_px = clamp(oct_uv * oct_size_f, vec2f(0.5), hi_px);
  let tile_base = vec2f(at) * oct_size_f;
  let tap_cnt = select(1u, select(5u, 9u, cone_spread > 0.55), cone_spread > 1.0e-3);
  let diag_off = cone_spread * 0.70710678;
  var rad_sum = vec3f(0.0);
  var sky_sum = 0.0;
  var w_sum = 0.0;
  for (var k = 0u; k < tap_cnt; k++) {
    var off = vec2f(0.0);
    var tw = select(1.0, select(0.40, 0.24, tap_cnt > 5u), tap_cnt > 1u);
    let card_w = select(0.15, 0.11, tap_cnt > 5u);
    if k == 1u {
      off = vec2f(-cone_spread, 0.0);
      tw = card_w;
    } else if k == 2u {
      off = vec2f(cone_spread, 0.0);
      tw = card_w;
    } else if k == 3u {
      off = vec2f(0.0, -cone_spread);
      tw = card_w;
    } else if k == 4u {
      off = vec2f(0.0, cone_spread);
      tw = card_w;
    } else if k == 5u {
      off = vec2f(-diag_off, -diag_off);
      tw = 0.08;
    } else if k == 6u {
      off = vec2f(diag_off, -diag_off);
      tw = 0.08;
    } else if k == 7u {
      off = vec2f(-diag_off, diag_off);
      tw = 0.08;
    } else if k == 8u {
      off = vec2f(diag_off, diag_off);
      tw = 0.08;
    }
    let sample_px = clamp(center_px + off, vec2f(0.5), hi_px);
    let oct_val = textureSampleLevel(gi_oct_filtered, gi_oct_sampler, (tile_base + sample_px) * inv_oct_dims, 0.0);
    if oct_val.a >= 0.0 {
      let rad = clamp(max(oct_val.rgb, vec3f(0.0)) * inv_scale, vec3f(0.0), vec3f(65000.0));
      if all(abs(rad) <= vec3f(3.402823466e38)) {
        rad_sum += rad * tw;
        sky_sum += saturate(oct_val.a) * tw;
        w_sum += tw;
      }
    }
  }
  if w_sum <= 1.0e-4 {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  return vec4f(rad_sum / w_sum, saturate(sky_sum / w_sum));
}

fn half_gi_sample_oct_cone(
  full_pixel: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  surface_normal: vec3f,
  spec_dir: vec3f,
  roughness: f32,
  inv_scale: f32
) -> vec4f {
  let dims = settings.dimensions.xy;
  let probe_dims = (dims + vec2u(15u)) / 16u;
  let oct_dims = textureDimensions(gi_oct_filtered, 0);
  let probe_count = probe_dims.x * probe_dims.y;
  if (
    oct_dims.x <= 1u ||
    probe_dims.x == 0u ||
    probe_dims.y == 0u ||
    oct_dims.x < probe_dims.x * 4u ||
    arrayLength(&gi_probe_geom) < probe_count
  ) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let oct_size_f = f32(oct_dims.x / probe_dims.x);
  let inv_oct_dims = vec2f(1.0) / vec2f(oct_dims);
  let cone_spread = clamp((roughness * roughness - 0.04) * 2.4, 0.0, min(1.65, oct_size_f * 0.30));
  let p_grid = (vec2f(full_pixel) - vec2f(8.0)) * (1.0 / 16.0);
  let p0 = vec2i(floor(p_grid));
  // Smooth bilinear weights (avoid cubic Hermite 3t^2-2t^3 flat shelves that stamp 16x16 square blocks on r=0.50).
  let pf = clamp(p_grid - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let max_probe = vec2i(probe_dims) - vec2i(1);
  let plane_tol = max(0.18, view_depth * 0.04);

  var rad_acc = vec3f(0.0);
  var sky_acc = 0.0;
  var w_acc = 0.0;
  for (var dy = 0; dy <= 1; dy++) {
    for (var dx = 0; dx <= 1; dx++) {
      let at = clamp(p0 + vec2i(dx, dy), vec2i(0), max_probe);
      let geom = gi_probe_geom[u32(at.y) * probe_dims.x + u32(at.x)];
      if geom.normalValid.w <= 0.5 {
        continue;
      }
      let p_n = geom.normalValid.xyz;
      let n_dot = dot(p_n, surface_normal);
      let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
      let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, surface_normal));
      // Smooth grazing depth-tolerance ramp (no hard cliff at plane_d == 0.14 that snaps bilinear to nearest probe).
      let coplanar_t = smoothstep(0.80, 0.96, n_dot) * (1.0 - smoothstep(0.08, 0.24, plane_d));
      let rel_lim = mix(0.18, 0.42, coplanar_t);
      if n_dot < 0.52 || rel_d > rel_lim || plane_d > plane_tol {
        continue;
      }
      let oct_val = half_gi_eval_probe_oct(at, oct_size_f, inv_oct_dims, p_n, spec_dir, cone_spread, inv_scale);
      if oct_val.a < 0.0 {
        continue;
      }
      let bx = select(1.0 - pf.x, pf.x, dx == 1);
      let by = select(1.0 - pf.y, pf.y, dy == 1);
      let w_geom = smoothstep(0.52, 0.76, n_dot) *
        (1.0 - smoothstep(rel_lim * 0.65, rel_lim, rel_d)) *
        (1.0 - smoothstep(plane_tol * 0.65, plane_tol, plane_d));
      let nd2 = n_dot * n_dot;
      let w = (bx * by) * w_geom * (nd2 * nd2);
      if w <= 1.0e-6 {
        continue;
      }
      rad_acc += oct_val.rgb * w;
      sky_acc += oct_val.a * w;
      w_acc += w;
    }
  }
  if w_acc <= 1.0e-5 {
    let center_p = vec2i(round(p_grid));
    let wide_plane_tol = max(0.45, view_depth * 0.08);
    for (var wy = -1; wy <= 1; wy++) {
      for (var wx = -1; wx <= 1; wx++) {
        let at = clamp(center_p + vec2i(wx, wy), vec2i(0), max_probe);
        let geom = gi_probe_geom[u32(at.y) * probe_dims.x + u32(at.x)];
        if geom.normalValid.w <= 0.5 {
          continue;
        }
        let p_n = geom.normalValid.xyz;
        let n_dot = dot(p_n, surface_normal);
        let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
        let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, surface_normal));
        if n_dot < 0.20 || rel_d > 0.38 || plane_d > wide_plane_tol {
          continue;
        }
        let dp = vec2f(at) - p_grid;
        let k_spat = smoothstep(1.5, 0.35, max(abs(dp.x), abs(dp.y))) / (1.0 + dot(dp, dp));
        let w_geom = smoothstep(0.20, 0.45, n_dot) *
          (1.0 - smoothstep(0.24, 0.38, rel_d)) *
          (1.0 - smoothstep(wide_plane_tol * 0.65, wide_plane_tol, plane_d));
        let nd_pos = max(n_dot, 0.05);
        let w = k_spat * w_geom * (nd_pos * nd_pos) / (1.0 + rel_d * 12.0);
        if w <= 1.0e-6 {
          continue;
        }
        let oct_val = half_gi_eval_probe_oct(at, oct_size_f, inv_oct_dims, p_n, spec_dir, cone_spread, inv_scale);
        if oct_val.a < 0.0 {
          continue;
        }
        rad_acc += oct_val.rgb * w;
        sky_acc += oct_val.a * w;
        w_acc += w;
      }
    }
  }
  if w_acc <= 1.0e-5 {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  return vec4f(rad_acc / w_acc, saturate(sky_acc / w_acc));
}

// USGRF Pillar 2: 0-frame spatial-only directional EnvDirect SH-L1 gather over coplanar screen probes
// (zero temporal EMA -> immediate f0 lightning/cloud response & mathematically 0.000 ghost on f3+).
// Kept disjoint from half_gi_sample_oct_cone to hold live VGPRs <= 88 on Turing.
fn half_gi_sample_env_sh(
  full_pixel: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  surface_normal: vec3f,
  inv_scale: f32
) -> NativeGiProbe {
  var result: NativeGiProbe;
  result.visibility = vec4f(0.0);
  result.valid = 0.0;
  let dims = settings.dimensions.xy;
  let probe_dims = (dims + vec2u(15u)) / 16u;
  let env_dims = textureDimensions(gi_env_sh0, 0);
  let probe_count = probe_dims.x * probe_dims.y;
  if (
    env_dims.x < probe_dims.x ||
    env_dims.y < probe_dims.y ||
    probe_dims.x == 0u ||
    probe_dims.y == 0u ||
    arrayLength(&gi_probe_geom) < probe_count
  ) {
    return result;
  }
  let p_grid = (vec2f(full_pixel) - vec2f(8.0)) * (1.0 / 16.0);
  let p0 = vec2i(floor(p_grid));
  let pf_lin = clamp(p_grid - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let pf = pf_lin * pf_lin * (vec2f(3.0) - 2.0 * pf_lin);
  let max_probe = vec2i(probe_dims) - vec2i(1);
  let plane_tol = max(0.18, view_depth * 0.04);

  var sh_r = vec4f(0.0);
  var sh_g = vec4f(0.0);
  var sh_b = vec4f(0.0);
  var near_vis_acc = 0.0;
  var w_acc = 0.0;
  for (var dy = 0; dy <= 1; dy++) {
    for (var dx = 0; dx <= 1; dx++) {
      let at = clamp(p0 + vec2i(dx, dy), vec2i(0), max_probe);
      let geom = gi_probe_geom[u32(at.y) * probe_dims.x + u32(at.x)];
      if geom.normalValid.w <= 0.5 {
        continue;
      }
      let p_n = geom.normalValid.xyz;
      let n_dot = dot(p_n, surface_normal);
      let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
      let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, surface_normal));
      let rel_lim = select(0.16, 0.38, n_dot >= 0.92 && plane_d <= 0.14);
      if n_dot < 0.52 || rel_d > rel_lim || plane_d > plane_tol {
        continue;
      }
      let raw1 = textureLoad(gi_env_sh1, at, 0);
      let sc = unpack2x16float(raw1.z);
      if sc.y <= 1.0e-4 {
        continue;
      }
      let bx = select(1.0 - pf.x, pf.x, dx == 1);
      let by = select(1.0 - pf.y, pf.y, dy == 1);
      let w_geom = smoothstep(0.52, 0.76, n_dot) *
        (1.0 - smoothstep(rel_lim * 0.65, rel_lim, rel_d)) *
        (1.0 - smoothstep(plane_tol * 0.65, plane_tol, plane_d));
      let nd2 = n_dot * n_dot;
      let w = (bx * by) * w_geom * (nd2 * nd2);
      if w <= 1.0e-6 {
        continue;
      }
      if sc.x > 1.0e-4 {
        let raw0 = textureLoad(gi_env_sh0, at, 0);
        let er = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
        let eg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
        let eb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
        let dn = surface_normal - p_n;
        sh_r += vec4f(er.x, er.yzw + (0.5 * er.x) * dn) * w;
        sh_g += vec4f(eg.x, eg.yzw + (0.5 * eg.x) * dn) * w;
        sh_b += vec4f(eb.x, eb.yzw + (0.5 * eb.x) * dn) * w;
      }
      near_vis_acc += saturate(unpack2x16float(raw1.w).x) * w;
      w_acc += w;
    }
  }
  if w_acc <= 1.0e-5 {
    let center_p = vec2i(round(p_grid));
    let wide_plane_tol = max(0.45, view_depth * 0.08);
    for (var wy = -1; wy <= 1; wy++) {
      for (var wx = -1; wx <= 1; wx++) {
        let at = clamp(center_p + vec2i(wx, wy), vec2i(0), max_probe);
        let geom = gi_probe_geom[u32(at.y) * probe_dims.x + u32(at.x)];
        if geom.normalValid.w <= 0.5 {
          continue;
        }
        let p_n = geom.normalValid.xyz;
        let n_dot = dot(p_n, surface_normal);
        let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
        let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, surface_normal));
        if n_dot < 0.20 || rel_d > 0.38 || plane_d > wide_plane_tol {
          continue;
        }
        let raw1 = textureLoad(gi_env_sh1, at, 0);
        let sc = unpack2x16float(raw1.z);
        if sc.y <= 1.0e-4 {
          continue;
        }
        let dp = vec2f(at) - p_grid;
        let k_spat = smoothstep(1.5, 0.35, max(abs(dp.x), abs(dp.y))) / (1.0 + dot(dp, dp));
        let w_geom = smoothstep(0.20, 0.45, n_dot) *
          (1.0 - smoothstep(0.24, 0.38, rel_d)) *
          (1.0 - smoothstep(wide_plane_tol * 0.65, wide_plane_tol, plane_d));
        let nd_pos = max(n_dot, 0.05);
        let w = k_spat * w_geom * (nd_pos * nd_pos) / (1.0 + rel_d * 12.0);
        if w <= 1.0e-6 {
          continue;
        }
        if sc.x > 1.0e-4 {
          let raw0 = textureLoad(gi_env_sh0, at, 0);
          let er = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
          let eg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
          let eb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
          let dn = surface_normal - p_n;
          sh_r += vec4f(er.x, er.yzw + (0.5 * er.x) * dn) * w;
          sh_g += vec4f(eg.x, eg.yzw + (0.5 * eg.x) * dn) * w;
          sh_b += vec4f(eb.x, eb.yzw + (0.5 * eb.x) * dn) * w;
        }
        near_vis_acc += saturate(unpack2x16float(raw1.w).x) * w;
        w_acc += w;
      }
    }
  }
  if w_acc <= 1.0e-5 {
    result.visibility.z = 1.0;
    return result;
  }
  let inv = inv_scale / w_acc;
  result.sh_r = sh_r * inv;
  result.sh_g = sh_g * inv;
  result.sh_b = sh_b * inv;
  result.visibility.z = saturate(near_vis_acc / w_acc);
  result.valid = 1.0;
  return result;
}

fn half_gi_eval_diff_exact(probe: NativeGiProbe, smooth_n: vec3f, geo_n: vec3f) -> vec3f {
  var val = max(native_gi_eval_sh_l1(probe, smooth_n), vec3f(0.0));
  if ((settings.source_payload.x & 4u) == 0u) {
    let exact = vec3f(
      4.0 * dot(vec3f(probe.sh_r.yzw), geo_n),
      4.0 * dot(vec3f(probe.sh_g.yzw), geo_n),
      4.0 * dot(vec3f(probe.sh_b.yzw), geo_n)
    );
    let at_geo = native_gi_eval_sh_l1(probe, geo_n);
    let lum_w = vec3f(0.2126, 0.7152, 0.0722);
    let l_geo = dot(max(at_geo, vec3f(0.0)), lum_w);
    if (l_geo > 1.0e-8) {
      val *= clamp(dot(max(exact, vec3f(0.0)), lum_w) / l_geo, 0.5, 2.0);
    }
  }
  return max(val, vec3f(0.0));
}

fn half_gi_eval_sh_spec(
  probe: NativeGiProbe,
  smooth_n: vec3f,
  spec_dir: vec3f,
  dipole_atten: f32,
  cos_spec: vec3f,
  rough_sq_sq: f32,
  blend_cos: bool
) -> vec3f {
  let sh_r = vec4f(probe.sh_r);
  let sh_g = vec4f(probe.sh_g);
  let sh_b = vec4f(probe.sh_b);
  let base_r = sh_r.x * 2.0;
  let base_g = sh_g.x * 2.0;
  let base_b = sh_b.x * 2.0;
  let dr = sh_r.yzw - sh_r.x * 0.5 * smooth_n;
  let dg = sh_g.yzw - sh_g.x * 0.5 * smooth_n;
  let db = sh_b.yzw - sh_b.x * 0.5 * smooth_n;
  var spec_eval = vec3f(
    max(base_r + 3.0 * dipole_atten * dot(dr, spec_dir), base_r * 0.25),
    max(base_g + 3.0 * dipole_atten * dot(dg, spec_dir), base_g * 0.25),
    max(base_b + 3.0 * dipole_atten * dot(db, spec_dir), base_b * 0.25)
  );
  if (blend_cos) {
    spec_eval = mix(spec_eval, cos_spec, rough_sq_sq);
  }
  return max(spec_eval, vec3f(0.0));
}

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  if (any(id.xy >= half_dims)) {
    return;
  }
  let hp = vec2i(id.xy);
  if ((settings.source_payload.x & 2u) == 0u) {
    textureStore(out_half_diff, hp, vec4f(0.0, 0.0, 0.0, 0.0));
    textureStore(out_half_spec, hp, vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(out_half_meta, hp, vec4u(0u, 0u, 0u, 0u));${T(`
    let env_idx = id.y * half_dims.x + id.x;
    if (env_idx < arrayLength(&out_half_env)) { out_half_env[env_idx] = vec4u(0u); }`)}
    return;
  }

  let base = id.xy * 2u;
  let plane_up_on = (settings.source_payload.x & 128u) == 0u;
  var rep_pixel = min(base, dims - vec2u(1u));
  var rep_z = 0.0;
  var rep_rt2 = vec2u(0u);
  var rep_geo_n = vec3f(0.0, 1.0, 0.0);
  var smooth_n_acc = vec3f(0.0);
  var found = false;
  for (var k = 0u; k < 4u; k++) {
    let cand = base + vec2u(k & 1u, k >> 1u);
    if (cand.x >= dims.x || cand.y >= dims.y) {
      continue;
    }
    let rz = textureLoad(scene_depth, vec2i(cand), 0);
    if (rz > 0.0 && rz <= 1.0) {
      let rt2 = textureLoad(deferred_rt2, vec2i(cand), 0).xy;
      if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
        let cand_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
        let cand_geo = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
        if (!found || (plane_up_on && rz > rep_z * 1.04)) {
          // Card F6: on depth-discontinuity 2x2 quads (foreground dark pillar over bright courtyard),
          // select the closest foreground pixel (largest Reverse-Z) so thin foreground silhouettes
          // always have an adjacent same-depth half-res tap instead of falling back to Sky IBL.
          rep_pixel = cand;
          rep_z = rz;
          rep_rt2 = rt2;
          rep_geo_n = cand_geo;
          smooth_n_acc = cand_n;
          found = true;
        } else if (abs(rz - rep_z) <= rep_z * 0.04 && dot(cand_geo, rep_geo_n) >= 0.75) {
          smooth_n_acc += cand_n;
        }
      }
    }
  }

  if (!found) {
    textureStore(out_half_diff, hp, vec4f(0.0));
    textureStore(out_half_spec, hp, vec4f(0.0));
    textureStore(out_half_meta, hp, vec4u(0u));${T(`
    let env_idx = id.y * half_dims.x + id.x;
    if (env_idx < arrayLength(&out_half_env)) { out_half_env[env_idx] = vec4u(0u); }`)}
    return;
  }

  let half_gi_scale = half_gi_encode_scale();
  let inv_half_gi_scale = 1.0 / half_gi_scale;
  let position = deferred_reconstruct_position(rep_pixel, dims, rep_z, settings.inverse_view_projection);
  let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
  let normal = deferred_oct_decode(unpack2x16snorm(rep_rt2.x));
  let geometry_normal = rep_geo_n;
  let smooth_len2 = dot(smooth_n_acc, smooth_n_acc);
  let smooth_normal = select(normal, smooth_n_acc * inverseSqrt(smooth_len2), smooth_len2 > 1e-6);
  let direction = native_safe_normal(settings.camera_position_exposure.xyz - position, smooth_normal);
  let reflection = reflect(-direction, smooth_normal);

  let gi_probe = native_gi_sample(rep_pixel, view_depth, geometry_normal);
  var gi_diff = vec3f(0.0);
  var gi_spec = vec3f(0.0);
  var gi_env_diff = vec3f(0.0);
  var gi_env_spec = vec3f(0.0);
  var probe_near_vis = 1.0;
  if (gi_probe.valid > 0.0) {
    // USGRF Pillar 2: evaluate temporally stabilized local bounce (gi_probe) and 0-frame directional
    // sky/cloud/lightning (env_probe / 128^2 SkyCloudIBL x V_oct_sky) separately and sum cleanly.
    let diff_local = half_gi_eval_diff_exact(gi_probe, smooth_normal, geometry_normal);
    let env_probe = half_gi_sample_env_sh(rep_pixel, position, view_depth, geometry_normal, inv_half_gi_scale);
    if (env_probe.valid > 0.0) {
      probe_near_vis = saturate(env_probe.visibility.z);
    }
    var diff_env = vec3f(0.0);
    if (env_probe.valid > 0.0) {
      diff_env = half_gi_eval_diff_exact(env_probe, smooth_normal, geometry_normal);
    } else if (gi_probe.visibility.r > 1.0e-4) {
      diff_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, smooth_normal, 0u) *
        (RECIPROCAL_PI * saturate(gi_probe.visibility.r));
    }
    let diff_total = diff_local + diff_env;
    gi_diff = clamp(diff_total * half_gi_scale, vec3f(0.0), vec3f(65000.0));
    gi_env_diff = clamp(diff_env * half_gi_scale, vec3f(0.0), vec3f(65000.0));

    var spec_dir = reflection;
    var dipole_atten = 1.0;
    let single_spec_half = (settings.source_payload.x & 64u) == 0u;
    var rep_r = 0.5;
    var rep_a = 0.25;
    if (single_spec_half) {
      rep_r = deferred_decode_roughness(textureLoad(deferred_rt1, vec2i(rep_pixel), 0).a);
      rep_a = rep_r * rep_r;
      let dom_f = (1.0 - rep_a) * (sqrt(max(1.0 - rep_a, 0.0)) + rep_a);
      spec_dir = native_safe_normal(mix(smooth_normal, reflection, dom_f), smooth_normal);
      dipole_atten = 1.0 - 0.35 * rep_a;
    }
    let rep_a2 = rep_a * rep_a;
    var spec_local = half_gi_eval_sh_spec(gi_probe, smooth_normal, spec_dir, dipole_atten, diff_local, rep_a2, single_spec_half);
    var spec_env = vec3f(0.0);
    if (env_probe.valid > 0.0) {
      spec_env = half_gi_eval_sh_spec(env_probe, smooth_normal, spec_dir, dipole_atten, diff_env, rep_a2, single_spec_half);
    } else if (gi_probe.visibility.r > 1.0e-4) {
      spec_env = sample_native_environment_atlas(environment_specular, environment_sampler, spec_dir, rep_r) *
        saturate(gi_probe.visibility.r);
    }
    if (single_spec_half && rep_r < 0.86) {
      let oct_spec = half_gi_sample_oct_cone(rep_pixel, position, view_depth, smooth_normal, spec_dir, rep_r, inv_half_gi_scale);
      if (oct_spec.a >= 0.0) {
        let p_dims_oct = max((settings.dimensions.xy + vec2u(15u)) / 16u, vec2u(1u));
        let is_4x4_oct = (textureDimensions(gi_oct_filtered, 0).x / p_dims_oct.x) <= 4u;
        // 4x4 performance oct cells span ~40 deg per texel; blend smoothly into temporally stabilized
        // SH specular over r = 0.32..0.64 instead of projecting 100% raw 4x4 blocks onto r = 0.50 floors/spheres.
        let oct_w = select(
          1.0 - smoothstep(0.62, 0.86, rep_r),
          (1.0 - smoothstep(0.32, 0.64, rep_r)) * 0.65,
          is_4x4_oct
        );
        var oct_sky_rad = vec3f(0.0);
        if (oct_spec.a > 1.0e-4) {
          oct_sky_rad = sample_native_environment_atlas(environment_specular, environment_sampler, spec_dir, rep_r) * saturate(oct_spec.a);
        }
        spec_local = mix(spec_local, oct_spec.rgb, oct_w);
        spec_env = mix(spec_env, oct_sky_rad, oct_w);
      }
    }
    let spec_total = spec_local + spec_env;
    gi_spec = clamp(spec_total * half_gi_scale, vec3f(0.0), vec3f(65000.0));
    gi_env_spec = clamp(spec_env * half_gi_scale, vec3f(0.0), vec3f(65000.0));
  }
  let oct_g = clamp(deferred_oct_encode(smooth_normal), vec2f(-1.0), vec2f(1.0)) * 0.5 + vec2f(0.5);
  let meta_x = pack4x8unorm(vec4f(oct_g, saturate(gi_probe.visibility.a), saturate(gi_probe.visibility.g)));
  // Card H/M5 zero-VRAM transport: pack (view_depth, probe_near_vis) as 2x fp16 into out_half_meta.y (0 B extra VRAM).
  let meta_y = pack2x16float(vec2f(clamp(view_depth, 1.0e-4, 65000.0), probe_near_vis));
  textureStore(out_half_diff, hp, vec4f(gi_diff, gi_probe.valid));
  textureStore(out_half_spec, hp, vec4f(gi_spec, saturate(gi_probe.visibility.r)));
  textureStore(out_half_meta, hp, vec4u(meta_x, meta_y, 0u, 0u));${T(`
  let env_idx = id.y * half_dims.x + id.x;
  if (env_idx < arrayLength(&out_half_env)) {
    out_half_env[env_idx] = vec4u(
      pack2x16float(gi_env_diff.rg),
      pack2x16float(vec2f(gi_env_diff.b, gi_env_spec.r)),
      pack2x16float(gi_env_spec.gb),
      bitcast<u32>(gi_probe.valid)
    );
  }`)}
}
`;
}

/**
 * Pass 2B: Dedicated low-VGPR Physical Sun Direct (consuming precomputed Sun Shadow Mask
 * when Sun VSM is active — zero VSM VGPR pressure inside Pass 2B) + Half-Res GI 4-tap
 * Joint-Bilateral Upsample + IBL + 4-tap bilateral ContactAO + Option A Inline Reflections + HDR.
 */
export function opaqueDeferredEnvGiWgsl(
  profile: OpaqueDeferredLightingDescriptorProfile,
  _giDiffuseWgsl = "",
  useF16 = false
): string {
  const gi = profile.globalIllumination;
  const reflections = profile.reflections !== "off";
  const allowAmbientFill = profile.ambientFill !== false;
  const hasDebugView = profile.debugView === true;
  const sunShadows = profile.physicalSun && profile.sunShadows === true;
  const clouds = profile.physicalSun && profile.clouds === true;
  const hasAo = profile.ambientOcclusion !== "off";
  const H = useF16 ? "f16" : "f32";
  const H4 = useF16 ? "vec4<f16>" : "vec4f";
  // Capture-only lighting terms (M0 / C0, `LightingTermsCapture`). Every insertion goes through T(), which is ""
  // for production profiles, so production WGSL stays byte-identical (guarded by a hash dump of the profile matrix).
  // Terms are taken from the same statements that build `direct` / `env`, so the terms sum to the HDR pixel by
  // construction; the folded rect-light ambient fill belongs to `local` (composition contract §6).
  const terms = profile.lightingTerms === true && !hasDebugView;
  const T = (wgsl: string): string => (terms ? wgsl : "");

  return /* wgsl */ `${useF16 ? "enable f16;\n" : ""}
override HAS_COAT: bool = true;
override HAS_TRANSLUCENCY: bool = true;
${reflections ? "override HAS_COAT_SSSR: bool = false;\n" : ""}${DEFERRED_SETTINGS_AND_VIEW_WGSL}
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${
  profile.physicalSun
    ? /* wgsl */ `fn deferred_micro_aperture(no_l: f32, input_visibility: f32) -> f32 {
  let visibility = clamp(input_visibility, 0.0, 1.0);
  if (visibility == 1.0) {
    return 1.0;
  }
  return clamp((clamp(no_l, 0.0, 1.0) + 0.1) * inverseSqrt(1.0000001 - visibility), 0.0, 1.0);
}
fn deferred_brdf_ggx(no_l: f32, no_v: f32, no_h: f32, vo_h: f32, f0: vec3f, alpha: f32) -> vec3f {
  let alpha2 = alpha * alpha;
  let denom = no_h * no_h * (alpha2 - 1.0) + 1.0;
  let d = alpha2 / (PI * denom * denom);
  let lv = no_l * sqrt(fma(no_v * no_v, 1.0 - alpha2, alpha2));
  let ll = no_v * sqrt(fma(no_l * no_l, 1.0 - alpha2, alpha2));
  let v = 0.5 / max(lv + ll, EPSILON);
  let om = 1.0 - saturate(vo_h);
  let om2 = om * om;
  let f = f0 + (vec3f(1.0) - f0) * (om2 * om2 * om);
  return f * (v * d);
}
${atmosphereUniformSunWgsl()}
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
${clouds ? cloudBindingsWgsl(1, 21, true) : ""}`
    : ""
}
fn deferred_finite_vec3(v: vec3f) -> bool {
  return all(v == v) && all(abs(v) <= vec3f(3.402823e38));
}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${OPENPBR_CLOSURE_MATH_WGSL}
${ENVIRONMENT_BRDF_WGSL}
${SPECULAR_AMBIENT_OCCLUSION_WGSL}
${NATIVE_DIFFUSE_AO_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${reflections ? LINEAR_REC2020_TO_REC709_WGSL : ""}
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${allowAmbientFill ? AMBIENT_FILL_WGSL : ""}

// Group 0: Split Unified MRT G-Buffer (RT0/RT1/RT2/RT3), depth, HDR, temporal response, optional inline Reflections, local direct
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var temporal_response: texture_storage_2d<rgba8unorm, write>;${T(`
// Lighting terms, 15 x u32 (30 x f16) per pixel, linear Rec.709 x pre-exposure:
// [0..3]:   [emit.rg][emit.b sun.r][sun.gb][local.rg]
// [4..7]:   [local.b diff.r][diff.gb][spec.rg][spec.b attributed]
// [8..11]:  [total.rg][total.b local_diff.r][local_diff.gb][sun_diff_lum 0]
// [12..14]: [local_spec.rg][local_spec.b ambient_fill.r][ambient_fill.gb]
// All local sub-terms (local_diff, local_spec, ambient_fill) are direct RGB writers across Direct + MegaLights.
@group(0) @binding(${OPAQUE_DEFERRED_LIGHTING_TERMS_BINDING}) var<storage, read_write> lighting_terms: array<u32>;
@group(0) @binding(${OPAQUE_DEFERRED_LOCAL_TERMS_BINDING}) var local_terms_in: texture_2d<u32>;
// Extended RGB sub-terms (Card E): 9 x u32 (18 x f16) per pixel, linear Rec.709 x pre-exposure:
// [0..2]: [sun_diff.rg][sun_diff.b sun_spec.r][sun_spec.gb]
// [3..5]: [env_diff.rg][env_diff.b gi_diff.r][gi_diff.gb]
// [6..8]: [env_spec.rg][env_spec.b gi_spec.r][gi_spec.gb]
@group(0) @binding(${OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_BINDING}) var<storage, read_write> lighting_terms_ext: array<u32>;
fn lighting_terms_finite(v: vec3f, scale: f32) -> vec3f {
  let s = v * scale;
  return select(vec3f(0.0), clamp(s, vec3f(-65504.0), vec3f(65504.0)), all(s == s) && all(abs(s) <= vec3f(3.0e38)));
}
fn lighting_terms_store(
  pixel: vec2u,
  dims: vec2u,
  emit: vec3f,
  sun: vec3f,
  local: vec3f,
  diff: vec3f,
  spec: vec3f,
  total: vec3f,
  local_diff: vec3f,
  local_spec: vec3f,
  ambient_fill_term: vec3f,
  sun_diff: vec3f,
  sun_spec: vec3f,
  env_diff: vec3f,
  gi_diff: vec3f,
  env_spec: vec3f,
  gi_spec: vec3f,
  attributed: f32
) {
  let s = settings.camera_position_exposure.w;
  let e = lighting_terms_finite(emit, s);
  let su = lighting_terms_finite(sun, s);
  let lo = lighting_terms_finite(local, s);
  let di = lighting_terms_finite(diff, s);
  let sp = lighting_terms_finite(spec, s);
  let to = lighting_terms_finite(total, s);
  let ld = lighting_terms_finite(local_diff, s);
  let ls = lighting_terms_finite(local_spec, s);
  let af = lighting_terms_finite(ambient_fill_term, s);
  let sd = lighting_terms_finite(sun_diff, s);
  let ss = lighting_terms_finite(sun_spec, s);
  let ed = lighting_terms_finite(env_diff, s);
  let gd = lighting_terms_finite(gi_diff, s);
  let es = lighting_terms_finite(env_spec, s);
  let gs = lighting_terms_finite(gi_spec, s);
  let i = (pixel.y * dims.x + pixel.x) * ${OPAQUE_DEFERRED_LIGHTING_TERMS_WORDS}u;
  lighting_terms[i + 0u] = pack2x16float(e.xy);
  lighting_terms[i + 1u] = pack2x16float(vec2f(e.z, su.x));
  lighting_terms[i + 2u] = pack2x16float(su.yz);
  lighting_terms[i + 3u] = pack2x16float(lo.xy);
  lighting_terms[i + 4u] = pack2x16float(vec2f(lo.z, di.x));
  lighting_terms[i + 5u] = pack2x16float(di.yz);
  lighting_terms[i + 6u] = pack2x16float(sp.xy);
  lighting_terms[i + 7u] = pack2x16float(vec2f(sp.z, attributed));
  lighting_terms[i + 8u] = pack2x16float(to.xy);
  lighting_terms[i + 9u] = pack2x16float(vec2f(to.z, ld.x));
  lighting_terms[i + 10u] = pack2x16float(ld.yz);
  lighting_terms[i + 11u] = pack2x16float(vec2f(dot(sd, vec3f(0.2126, 0.7152, 0.0722)), 0.0));
  lighting_terms[i + 12u] = pack2x16float(ls.xy);
  lighting_terms[i + 13u] = pack2x16float(vec2f(ls.z, af.x));
  lighting_terms[i + 14u] = pack2x16float(af.yz);
  let j = (pixel.y * dims.x + pixel.x) * ${OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_WORDS}u;
  lighting_terms_ext[j + 0u] = pack2x16float(sd.xy);
  lighting_terms_ext[j + 1u] = pack2x16float(vec2f(sd.z, ss.x));
  lighting_terms_ext[j + 2u] = pack2x16float(ss.yz);
  lighting_terms_ext[j + 3u] = pack2x16float(ed.xy);
  lighting_terms_ext[j + 4u] = pack2x16float(vec2f(ed.z, gd.x));
  lighting_terms_ext[j + 5u] = pack2x16float(gd.yz);
  lighting_terms_ext[j + 6u] = pack2x16float(es.xy);
  lighting_terms_ext[j + 7u] = pack2x16float(vec2f(es.z, gs.x));
  lighting_terms_ext[j + 8u] = pack2x16float(gs.yz);
}`)}
${
  reflections
    ? /* wgsl */ `struct DeferredReflectionParams {
  settings: vec4f,    // x = max_alpha, y = strength, z = work_w, w = work_h
  layout_info: vec4u, // x = allow_coat, y = rate, z = work_w_u, w = work_h_u
}
${SSSR_ROUGHNESS_ROUTING_WGSL}
${SSSR_WORK_SURFACE_WGSL.replace(DEFERRED_OCT_CODEC_WGSL, "")}
${REFL_SECONDARY_POOL_WGSL}
@group(0) @binding(5) var refl_resolved: texture_2d<f32>;
@group(0) @binding(6) var<uniform> deferred_refl: DeferredReflectionParams;
@group(0) @binding(11) var<storage, read> refl_work_surface: array<SssrWorkSurface>;
@group(0) @binding(${OPAQUE_DEFERRED_REFL_SECONDARY_BINDING}) var<storage, read> refl_secondary_base: array<u32>;

// 6x6 half-res SSSR tile LDS (36 x (16 + 8) = 864 B): cuts 8x8 workgroup global reads by 7.1x when rate == 2!
var<workgroup> wg_refl_ws: array<SssrWorkSurface, 36>;
var<workgroup> wg_refl_rad: array<${H4}, 36>;

fn deferred_sample_reflection(
  pixel: vec2u,
  dims: vec2u,
  local_xy: vec2u,
  reverse_z: f32,
  view_depth: f32,
  view_dir: vec3f,
  target_normal: vec3f,
  geom_normal: vec3f,
  target_lobe: u32,
  target_alpha: f32
) -> vec4f {
  let work_dims = deferred_refl.layout_info.zw;
  if (work_dims.x == 0u || work_dims.y == 0u) {
    return vec4f(0.0);
  }
  let refl_tag = (deferred_refl.layout_info.x >> 16u) & 0xfffu;
  let rate_u = max(deferred_refl.layout_info.y, 1u);
  if (rate_u == 2u) {
    let lbase = vec2i((local_xy + vec2u(1u)) >> vec2u(1u));
    let frac = vec2f(select(0.75, 0.25, (local_xy.x & 1u) != 0u), select(0.75, 0.25, (local_xy.y & 1u) != 0u));
    let plane_up_on = (settings.source_payload.x & 128u) == 0u;
    let wg_half_origin = vec2i((pixel - local_xy) >> vec2u(1u)) - vec2i(1);
    let r_hi = vec2i(work_dims) - vec2i(1);
    let pixel_f = vec2f(pixel) + vec2f(0.5);
    let plane_tol = max(0.04, view_depth * 0.018);
    let plane_hard = plane_tol * 2.5;
    var accum = vec4f(0.0);
    var wsum = 0.0;
    var fb_val = vec4f(0.0);
    var fb_rel = 1.0e9;
    for (var t = 0u; t < 4u; t++) {
      let tx = t & 1u;
      let ty = t >> 1u;
      let slot = u32(lbase.y + i32(ty)) * 6u + u32(lbase.x + i32(tx));
      let ws = wg_refl_ws[slot];
      if (!sssr_work_eligible_tagged(ws, refl_tag) || sssr_work_lobe(ws) != target_lobe || !(ws.z > 0.0)) {
        continue;
      }
      let rel_z = abs(reverse_z - ws.z) / max(max(reverse_z, ws.z), 1.0e-6);
      if (plane_up_on && rel_z > 0.30) {
        continue;
      }
      let ws_n = sssr_work_normal(ws);
      let n_dot = dot(ws_n, target_normal);
      let single_spec_up = (settings.source_payload.x & 64u) == 0u;
      var d_plane = 0.0;
      if (plane_up_on) {
        // Cauchy-Schwarz fast path: for half-res tap (|dx_perp| <= 0.0016*z), rel_z <= 0.015 guarantees
        // d_plane <= |dp| < 0.018*z <= plane_tol on ~92% of flat interior pixels with zero ray-deriv ALU/VGPRs.
        if (rel_z > 0.015) {
          let vm = settings.view_matrix;
          let vp = settings.view_projection;
          let cam_r = vec3f(vm[0].x, vm[1].x, vm[2].x);
          let cam_u = vec3f(vm[0].y, vm[1].y, vm[2].y);
          let cam_b = vec3f(vm[0].z, vm[1].z, vm[2].z);
          let p00_raw = dot(vec3f(vp[0].x, vp[1].x, vp[2].x), cam_r);
          let p11_raw = dot(vec3f(vp[0].y, vp[1].y, vp[2].y), cam_u);
          let p22 = dot(vec3f(vp[0].z, vp[1].z, vp[2].z), cam_b);
          let dims_f = max(vec2f(dims), vec2f(1.0));
          let d_ray_dx = cam_r * (2.0 / (select(1.0, p00_raw, abs(p00_raw) > 1.0e-4) * dims_f.x));
          let d_ray_dy = -cam_u * (2.0 / (select(1.0, p11_raw, abs(p11_raw) > 1.0e-4) * dims_f.y));
          let inv_vz = 1.0 / max(dot(view_dir, cam_b), 0.1);
          let hz = (view_depth * (reverse_z + p22)) / max(ws.z + p22, 1.0e-6);
          let tap_hc = clamp(wg_half_origin + lbase + vec2i(i32(tx), i32(ty)), vec2i(0), r_hi);
          let dpx = (vec2f(tap_hc) * 2.0 + vec2f(1.0)) - pixel_f;
          let dp = view_dir * ((view_depth - hz) * inv_vz) + (d_ray_dx * dpx.x + d_ray_dy * dpx.y) * hz;
          d_plane = max(abs(dot(dp, geom_normal)), abs(dot(dp, ws_n)));
          if (d_plane > plane_hard || rel_z > 0.30) {
            continue;
          }
        } else {
          d_plane = rel_z * view_depth * 0.35;
        }
      }
      let fb_min_ndot = select(0.75, 0.30, single_spec_up);
      let fb_max_rel = select(select(0.28, 0.44, single_spec_up && n_dot > 0.95), 0.30, plane_up_on);
      if (n_dot >= fb_min_ndot && rel_z < fb_rel && rel_z < fb_max_rel) {
        fb_rel = rel_z;
        fb_val = vec4f(wg_refl_rad[slot]);
      }
      let min_ndot = select(0.75, 0.52, single_spec_up);
      if (n_dot < min_ndot) {
        continue;
      }
      let max_rel_z = select(select(0.08, select(0.15, 0.42, n_dot > 0.95), single_spec_up), 0.30, plane_up_on);
      if (rel_z > max_rel_z) {
        continue;
      }
      let sw_t = select(1.0 - frac.x, frac.x, tx != 0u) * select(1.0 - frac.y, frac.y, ty != 0u);
      let nd2 = n_dot * n_dot;
      let nd4 = nd2 * nd2;
      var w_depth: f32;
      var w_edge: f32;
      if (plane_up_on) {
        let pd = d_plane / plane_tol;
        w_depth = 1.0 / (1.0 + pd * pd * 4.0);
        w_edge = select(1.0, smoothstep(0.52, 0.74, n_dot), single_spec_up) *
          (1.0 - smoothstep(plane_hard * 0.72, plane_hard, d_plane));
      } else {
        let rz_s = rel_z * select(25.0, select(16.0, 3.5, n_dot > 0.95), single_spec_up);
        w_depth = 1.0 / (1.0 + rz_s * rz_s);
        w_edge = select(1.0, smoothstep(0.52, 0.74, n_dot) * (1.0 - smoothstep(max_rel_z * 0.72, max_rel_z, rel_z)), single_spec_up);
      }
      let w_rough = select(1.0, 1.0 / (1.0 + abs(sssr_work_alpha(ws) - target_alpha) * 16.0), single_spec_up);
      let w = sw_t * w_edge * w_rough * w_depth * (nd4 * nd4);
      accum += vec4f(wg_refl_rad[slot]) * w;
      wsum += w;
    }
    if (wsum > 1.0e-5) {
      return accum / wsum;
    }
    if (fb_rel < select(0.44, 0.30, plane_up_on)) {
      return fb_val;
    }
    return vec4f(0.0);
  }
  let rate_f = f32(rate_u);
  let work_pos = (vec2f(pixel) + vec2f(0.5)) / rate_f - vec2f(0.5);
  let base = vec2i(floor(work_pos));
  let frac = clamp(work_pos - vec2f(base), vec2f(0.0), vec2f(1.0));
  let hi = vec2i(work_dims) - vec2i(1);
  var accum = vec4f(0.0);
  var wsum = 0.0;
  for (var t = 0u; t < 4u; t++) {
    let tx = t & 1u;
    let ty = t >> 1u;
    let coord = clamp(base + vec2i(i32(tx), i32(ty)), vec2i(0), hi);
    let ws = refl_work_surface[u32(coord.y) * work_dims.x + u32(coord.x)];
    if (!sssr_work_eligible_tagged(ws, refl_tag) || sssr_work_lobe(ws) != target_lobe || !(ws.z > 0.0)) {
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
    let sw_t = select(1.0 - frac.x, frac.x, tx != 0u) * select(1.0 - frac.y, frac.y, ty != 0u);
    let nd2 = n_dot * n_dot;
    let nd4 = nd2 * nd2;
    let rz25 = rel_z * 25.0;
    let w = sw_t * (1.0 / (1.0 + rz25 * rz25)) * (nd4 * nd4);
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
@group(0) @binding(10) var<storage, read> deferred_closure_pool: array<vec4u>;

// Group 1: Environment IBL, 1-tap Sun Shadow Mask (or BendSSS), and GI SH-L1 (zero standalone AO texture)
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(7) var environment_dfg: texture_2d<f32>;
${deferredEnvOcclusionFunctionWgsl(profile.ambientOcclusion, gi)}
${
  sunShadows
    ? `@group(1) @binding(${DEFERRED_SUN_BEND_SSS_BINDING}) var sun_shadow_mask: texture_2d<f32>;`
    : ""
}
@group(1) @binding(15) var environment_sampler: sampler;
${allowAmbientFill ? `@group(1) @binding(${NATIVE_AMBIENT_FILL_BINDING}) var<uniform> ambient_fill: AmbientFillUniform;` : ""}
${
  gi
    ? /* wgsl */ `const NATIVE_GI_REACTIVE: f32 = 0.16;
const NATIVE_GI_UNRESOLVED_SKY: f32 = 0.002;
@group(1) @binding(17) var half_gi_diff: texture_2d<f32>;
@group(1) @binding(18) var half_gi_spec: texture_2d<f32>;
@group(1) @binding(19) var half_gi_meta: texture_2d<u32>;${T(`
@group(1) @binding(${OPAQUE_DEFERRED_HALF_GI_ENV_DIFF_BINDING}) var<storage, read> half_gi_env: array<vec4u>;`)}

// 6x6 half-res GI tile LDS (36 x (8 + 8 + 8) = 864 B in half-precision): cuts 8x8 workgroup global reads by 7.1x!
var<workgroup> wg_gi_diff: array<${H4}, 36>;
var<workgroup> wg_gi_spec: array<${H4}, 36>;
var<workgroup> wg_gi_meta: array<vec2u, 36>;${T(`
var<workgroup> wg_gi_env_diff: array<${H4}, 36>;
var<workgroup> wg_gi_env_spec: array<${H4}, 36>;`)}

struct HalfGiSample {
  diff_valid: ${H4},
  spec_sky: ${H4},
  conf_reactive: vec2f,
  probe_near_vis: f32,${hasAo ? "\n  vbao_packed0: u32,\n  bent_packed: u32," : ""}${T(`
  env_diff: ${H4},
  env_spec: ${H4},`)}
}

fn deferred_upsample_half_gi(
  pixel: vec2u,
  dims: vec2u,
  local_xy: vec2u,
  view_depth: f32,
  view_dir: vec3f,
  shading_normal: vec3f,
  geom_normal: vec3f
) -> HalfGiSample {
  var out: HalfGiSample;
  if ((settings.source_payload.x & 2u) == 0u) {
    out.diff_valid = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
    out.spec_sky = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(1.0));
    out.conf_reactive = vec2f(0.0, 0.0);
    out.probe_near_vis = 1.0;${
      hasAo
        ? `
    let vu_off = vbao_upsample_half(pixel, local_xy, view_depth, shading_normal);
    out.vbao_packed0 = vu_off.x;
    out.bent_packed = vu_off.y;`
        : ""
    }${T(`
    out.env_diff = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
    out.env_spec = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));`)}
    return out;
  }
  let lbase = vec2i((local_xy + vec2u(1u)) >> vec2u(1u));
  let hfrac = vec2f(select(0.75, 0.25, (local_xy.x & 1u) != 0u), select(0.75, 0.25, (local_xy.y & 1u) != 0u));
  let plane_up_on = (settings.source_payload.x & 128u) == 0u;
  let wg_half_origin = vec2i((pixel - local_xy) >> vec2u(1u)) - vec2i(1);
  let half_hi = vec2i((dims + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
  let pixel_f = vec2f(pixel) + vec2f(0.5);
  let plane_tol = max(0.04, view_depth * 0.018);
  let plane_hard = plane_tol * 2.5;
  var acc_diff = vec4f(0.0);
  var acc_spec = vec4f(0.0);
  var acc_cr = vec2f(0.0);
  var acc_near_vis = 0.0;${
    hasAo
      ? `
  var acc_vbao = vec3f(0.0);
  var vbao_wsum = 0.0;
  let vbao_z_tol = max(0.08, 0.06 * view_depth);`
      : ""
  }${T(`
  var acc_env_diff = vec4f(0.0);
  var acc_env_spec = vec4f(0.0);`)}
  var wsum = 0.0;
  var best_tier = 0u;
  var best_rel = 1.0e9;
  var best_slot = 0u;
  var best_cr = vec2f(0.0);
  var best_near_vis = 1.0;
  let inv_z = 1.0 / max(view_depth, 0.05);
  for (var t = 0u; t < 4u; t++) {
    let tx = t & 1u;
    let ty = t >> 1u;
    let slot = u32(lbase.y + i32(ty)) * 6u + u32(lbase.x + i32(tx));
    let h_meta = wg_gi_meta[slot];
    if (h_meta.y == 0u || f32(wg_gi_diff[slot].a) <= 0.0) {
      continue;
    }
    let h_zv = unpack2x16float(h_meta.y);
    let hz = h_zv.x;
    let h_near_vis = saturate(h_zv.y);
    let rel_z = abs(hz - view_depth) * inv_z;
    if (plane_up_on && rel_z > 0.30) {
      continue;
    }
    let m4 = unpack4x8unorm(h_meta.x);
    let hn = deferred_oct_decode(m4.xy * 2.0 - vec2f(1.0));
    let nd = saturate(dot(shading_normal, hn));
    let single_spec_gi = (settings.source_payload.x & 64u) == 0u;
    let nd2 = nd * nd;
    let nw = nd2 * nd2;
    let bw = select(1.0 - hfrac.x, hfrac.x, tx != 0u) * select(1.0 - hfrac.y, hfrac.y, ty != 0u);
    var dw: f32;
    var tier = 0u;
    var metric = rel_z;
    if (plane_up_on) {
      // Cauchy-Schwarz flat-interior fast path: rel_z <= 0.015 guarantees d_plane < plane_tol < plane_hard
      // on ~92% of pixels without keeping ray-derivative VGPRs live across the 4-tap LDS loop.
      var d_plane = rel_z * view_depth * 0.35;
      if (rel_z > 0.015) {
        let vm = settings.view_matrix;
        let vp = settings.view_projection;
        let cam_r = vec3f(vm[0].x, vm[1].x, vm[2].x);
        let cam_u = vec3f(vm[0].y, vm[1].y, vm[2].y);
        let cam_b = vec3f(vm[0].z, vm[1].z, vm[2].z);
        let p00_raw = dot(vec3f(vp[0].x, vp[1].x, vp[2].x), cam_r);
        let p11_raw = dot(vec3f(vp[0].y, vp[1].y, vp[2].y), cam_u);
        let dims_f = max(vec2f(dims), vec2f(1.0));
        let d_ray_dx = cam_r * (2.0 / (select(1.0, p00_raw, abs(p00_raw) > 1.0e-4) * dims_f.x));
        let d_ray_dy = -cam_u * (2.0 / (select(1.0, p11_raw, abs(p11_raw) > 1.0e-4) * dims_f.y));
        let inv_vz = 1.0 / max(dot(view_dir, cam_b), 0.1);
        let tap_hc = clamp(wg_half_origin + lbase + vec2i(i32(tx), i32(ty)), vec2i(0), half_hi);
        let dpx = (vec2f(tap_hc) * 2.0 + vec2f(1.0)) - pixel_f;
        let dp = view_dir * ((view_depth - hz) * inv_vz) + (d_ray_dx * dpx.x + d_ray_dy * dpx.y) * hz;
        d_plane = max(abs(dot(dp, geom_normal)), abs(dot(dp, hn)));
        if (d_plane > plane_hard || rel_z > 0.30) {
          continue;
        }
      }
      if (d_plane <= plane_tol * 1.5 && nd > 0.35) {
        tier = 3u;
      } else if (nd > 0.10) {
        tier = 2u;
      } else {
        tier = 1u;
      }
      metric = d_plane;
      let pd = d_plane / plane_tol;
      dw = (1.0 / (1.0 + pd * pd * 4.0)) * (1.0 - smoothstep(plane_hard * 0.72, plane_hard, d_plane));
    } else {
      let tier3_rel = select(0.30, 0.45, single_spec_gi && nd > 0.95);
      if (rel_z < tier3_rel && nd > 0.35) {
        tier = 3u;
      } else if (rel_z < 0.15 && nd > 0.10) {
        tier = 2u;
      } else if (rel_z < 0.05) {
        tier = 1u;
      }
      let rz18 = rel_z * select(18.0, 5.0, single_spec_gi && nd > 0.95);
      dw = 1.0 / (1.0 + rz18 * rz18);
    }
    if (tier > best_tier || (tier == best_tier && tier > 0u && metric < best_rel)) {
      best_tier = tier;
      best_rel = metric;
      best_slot = slot;
      best_cr = m4.zw;
      best_near_vis = h_near_vis;
    }
    let w = bw * dw * nw;
    if (w > 1.0e-4) {
      acc_diff += vec4f(wg_gi_diff[slot]) * w;
      acc_spec += vec4f(wg_gi_spec[slot]) * w;
      acc_cr += m4.zw * w;
      acc_near_vis += h_near_vis * w;${
        hasAo
          ? `
      let vp = wg_vbao_half[slot];
      let vp_z = unpack2x16float(vp.y).y;
      if (vp_z > 1.0e-4 && abs(vp_z - view_depth) <= vbao_z_tol) {
        acc_vbao += unpack4x8unorm(vp.x).xyz * w;
        vbao_wsum += w;
      }`
          : ""
      }${T(`
      acc_env_diff += vec4f(wg_gi_env_diff[slot]) * w;
      acc_env_spec += vec4f(wg_gi_env_spec[slot]) * w;`)}
      wsum += w;
    }
  }
  if (wsum > 1.0e-4) {
    let inv_w = 1.0 / wsum;
    out.diff_valid = ${H4}(clamp(acc_diff * inv_w, vec4f(0.0), vec4f(65000.0)));
    out.spec_sky = ${H4}(clamp(acc_spec * inv_w, vec4f(0.0), vec4f(65000.0)));
    out.conf_reactive = acc_cr * inv_w;
    out.probe_near_vis = saturate(acc_near_vis * inv_w);${
      hasAo
        ? `
    let bvp = wg_vbao_half[best_slot];
    let bvp_z = unpack2x16float(bvp.y).y;
    let bvp_ok = best_tier > 0u && bvp_z > 1.0e-4 && abs(bvp_z - view_depth) <= vbao_z_tol * 1.5;
    out.bent_packed = select(0xffffffffu, bvp.y & 0xffffu, bvp_ok);
    out.vbao_packed0 = select(
      select(0x00ffffffu, bvp.x & 0x00ffffffu, bvp_ok),
      pack4x8unorm(vec4f(acc_vbao * (1.0 / vbao_wsum), 0.0)),
      vbao_wsum > 1.0e-4
    );`
        : ""
    }${T(`
    out.env_diff = ${H4}(clamp(acc_env_diff * inv_w, vec4f(0.0), vec4f(65000.0)));
    out.env_spec = ${H4}(clamp(acc_env_spec * inv_w, vec4f(0.0), vec4f(65000.0)));`)}
    return out;
  }
  if (best_tier > 0u) {
    out.diff_valid = wg_gi_diff[best_slot];
    out.spec_sky = wg_gi_spec[best_slot];
    out.conf_reactive = best_cr;
    out.probe_near_vis = best_near_vis;${
      hasAo
        ? `
    let bvp2 = wg_vbao_half[best_slot];
    let bvp2_z = unpack2x16float(bvp2.y).y;
    let bvp2_ok = bvp2_z > 1.0e-4 && abs(bvp2_z - view_depth) <= vbao_z_tol * 1.5;
    out.vbao_packed0 = select(0x00ffffffu, bvp2.x & 0x00ffffffu, bvp2_ok);
    out.bent_packed = select(0xffffffffu, bvp2.y & 0xffffu, bvp2_ok);`
        : ""
    }${T(`
    out.env_diff = wg_gi_env_diff[best_slot];
    out.env_spec = wg_gi_env_spec[best_slot];`)}
    return out;
  }
  // M2 C3 + Card F6: when single-source diffInd is active ((source_payload.x & 16u) == 0u), scan the
  // already-loaded 6x6 half-res workgroup LDS tile (zero extra global reads) using the same 3D plane-distance
  // guard so 1-px dark foreground pillars never pull bright background courtyard taps from 6x6 LDS.
  if ((settings.source_payload.x & 16u) == 0u) {
    let vm_lds = settings.view_matrix;
    let vp_lds = settings.view_projection;
    let cam_r_lds = vec3f(vm_lds[0].x, vm_lds[1].x, vm_lds[2].x);
    let cam_u_lds = vec3f(vm_lds[0].y, vm_lds[1].y, vm_lds[2].y);
    let cam_b_lds = vec3f(vm_lds[0].z, vm_lds[1].z, vm_lds[2].z);
    let p00_lds = dot(vec3f(vp_lds[0].x, vp_lds[1].x, vp_lds[2].x), cam_r_lds);
    let p11_lds = dot(vec3f(vp_lds[0].y, vp_lds[1].y, vp_lds[2].y), cam_u_lds);
    let dims_lds = max(vec2f(dims), vec2f(1.0));
    let d_ray_dx = cam_r_lds * (2.0 / (select(1.0, p00_lds, abs(p00_lds) > 1.0e-4) * dims_lds.x));
    let d_ray_dy = -cam_u_lds * (2.0 / (select(1.0, p11_lds, abs(p11_lds) > 1.0e-4) * dims_lds.y));
    let inv_vz = 1.0 / max(dot(view_dir, cam_b_lds), 0.1);
    var lds_best_score = 1.0e9;
    var lds_slot = 0u;
    var lds_found = false;
    var lds_cr = vec2f(0.0);
    var lds_near_vis = 1.0;
    // Narrow 1-3 px bevels / chamfers (e.g. tile side edges whose normal is orthogonal to front-face probes)
    // share the exact same 3D object depth as their adjacent valid half-res tap; preserve same-object GI
    // (strictly gated by s_rel <= 0.06 & 3D proximity <= 0.18 m so Card F6 foreground pillars never pull
    // distant bright background courtyards) instead of stamping pitch-black NATIVE_GI_UNRESOLVED_SKY.
    let bevel_max_dist2 = max(0.18, 0.025 * view_depth) * max(0.18, 0.025 * view_depth);
    var lds_bevel_dist2 = bevel_max_dist2;
    var lds_bevel_slot = 0xffffffffu;
    for (var s = 0u; s < 36u; s++) {
      let sm = wg_gi_meta[s];
      if (sm.y == 0u || f32(wg_gi_diff[s].a) <= 0.0) {
        continue;
      }
      let s_zv = unpack2x16float(sm.y);
      let s_hz = s_zv.x;
      let s_rel = abs(s_hz - view_depth) * inv_z;
      let sm4 = unpack4x8unorm(sm.x);
      let s_hn = deferred_oct_decode(sm4.xy * 2.0 - vec2f(1.0));
      let s_nd = saturate(dot(shading_normal, s_hn));
      var score: f32;
      if (plane_up_on) {
        if (s_rel > 0.35) {
          continue;
        }
        let s_hc = clamp(wg_half_origin + vec2i(i32(s % 6u), i32(s / 6u)), vec2i(0), half_hi);
        let s_dpx = (vec2f(s_hc) * 2.0 + vec2f(1.0)) - pixel_f;
        let s_dp = view_dir * ((view_depth - s_hz) * inv_vz) + (d_ray_dx * s_dpx.x + d_ray_dy * s_dpx.y) * s_hz;
        if (s_rel <= 0.06) {
          let s_dist2 = dot(s_dp, s_dp);
          if (s_dist2 < lds_bevel_dist2) {
            lds_bevel_dist2 = s_dist2;
            lds_bevel_slot = s;
          }
        }
        if (s_nd < 0.25) {
          continue;
        }
        let s_d_plane = max(abs(dot(s_dp, geom_normal)), abs(dot(s_dp, s_hn)));
        if (s_d_plane > plane_hard * 1.5) {
          continue;
        }
        score = s_d_plane / plane_tol + (1.0 - s_nd) * 1.2 + s_rel * 0.5;
      } else {
        if (s_rel > 0.65) {
          continue;
        }
        score = s_rel + (1.0 - s_nd) * 0.35;
      }
      if (score < lds_best_score) {
        lds_best_score = score;
        lds_slot = s;
        lds_cr = sm4.zw;
        lds_near_vis = saturate(s_zv.y);
        lds_found = true;
      }
    }
    if (!lds_found && lds_bevel_slot < 36u) {
      lds_found = true;
      lds_slot = lds_bevel_slot;
      let bm = wg_gi_meta[lds_bevel_slot];
      lds_cr = unpack4x8unorm(bm.x).zw;
      lds_near_vis = saturate(unpack2x16float(bm.y).y);
    }
    if (lds_found) {
      out.diff_valid = wg_gi_diff[lds_slot];
      out.spec_sky = wg_gi_spec[lds_slot];
      out.conf_reactive = lds_cr;
      out.probe_near_vis = lds_near_vis;${
        hasAo
          ? `
      let lvp = wg_vbao_half[lds_slot];
      let lvp_z = unpack2x16float(lvp.y).y;
      let lvp_ok = lvp_z > 1.0e-4 && abs(lvp_z - view_depth) <= vbao_z_tol * 2.0;
      out.vbao_packed0 = select(0x00ffffffu, lvp.x & 0x00ffffffu, lvp_ok);
      out.bent_packed = select(0xffffffffu, lvp.y & 0xffffu, lvp_ok);`
          : ""
      }${T(`
      out.env_diff = wg_gi_env_diff[lds_slot];
      out.env_spec = wg_gi_env_spec[lds_slot];`)}
      return out;
    }
  }
  out.diff_valid = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
  out.spec_sky = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(NATIVE_GI_UNRESOLVED_SKY));
  out.conf_reactive = vec2f(0.0, 0.0);
  out.probe_near_vis = 1.0;${
    hasAo
      ? `
  out.vbao_packed0 = 0x00ffffffu;
  out.bent_packed = 0xffffffffu;`
      : ""
  }${T(`
  out.env_diff = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
  out.env_spec = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));`)}
  return out;
}`
    : ""
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  ${
    gi || reflections || hasAo
      ? `{
    let wg_half_origin = vec2i(wg_id.xy * 4u) - vec2i(1);
    let lx = i32(lid % 6u);
    let ly = i32(lid / 6u);
    ${
      hasAo
        ? `if (lid < 36u) {
      let v_half_hi = vec2i((dims + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
      let vcoord = clamp(wg_half_origin + vec2i(lx, ly), vec2i(0), v_half_hi);
      wg_vbao_half[lid] = textureLoad(vbao_half_in, vcoord, 0).xy;
    }`
        : ""
    }
    ${
      gi
        ? `if ((settings.source_payload.x & 2u) != 0u && lid < 36u) {
      let half_hi = vec2i((dims + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
      let gcoord = clamp(wg_half_origin + vec2i(lx, ly), vec2i(0), half_hi);
      let gm = textureLoad(half_gi_meta, gcoord, 0).xy;
      wg_gi_meta[lid] = gm;
      if (gm.y != 0u) {
        wg_gi_diff[lid] = ${H4}(clamp(textureLoad(half_gi_diff, gcoord, 0), vec4f(0.0), vec4f(65000.0)));
        wg_gi_spec[lid] = ${H4}(clamp(textureLoad(half_gi_spec, gcoord, 0), vec4f(0.0), vec4f(65000.0)));${T(`
        let half_w_u = (dims.x + 1u) >> 1u;
        let he_idx = u32(gcoord.y) * half_w_u + u32(gcoord.x);
        let he_w = select(vec4u(0u), half_gi_env[he_idx], he_idx < arrayLength(&half_gi_env));
        let he_rg = unpack2x16float(he_w.x);
        let he_bs = unpack2x16float(he_w.y);
        let he_gb = unpack2x16float(he_w.z);
        let he_v = bitcast<f32>(he_w.w);
        wg_gi_env_diff[lid] = ${H4}(clamp(vec4f(he_rg, he_bs.x, he_v), vec4f(0.0), vec4f(65000.0)));
        wg_gi_env_spec[lid] = ${H4}(clamp(vec4f(he_bs.y, he_gb, he_v), vec4f(0.0), vec4f(65000.0)));`)}
      } else {
        wg_gi_diff[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
        wg_gi_spec[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));${T(`
        wg_gi_env_diff[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
        wg_gi_env_spec[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));`)}
      }
    }`
        : ""
    }
    ${
      reflections
        ? `if (deferred_refl.settings.y > 0.0 && deferred_refl.layout_info.y == 2u && deferred_refl.layout_info.z > 0u && deferred_refl.layout_info.w > 0u && lid < 36u) {
      let rdims = deferred_refl.layout_info.zw;
      let rcoord = clamp(wg_half_origin + vec2i(lx, ly), vec2i(0), vec2i(rdims) - vec2i(1));
      let ws = refl_work_surface[u32(rcoord.y) * rdims.x + u32(rcoord.x)];
      wg_refl_ws[lid] = ws;
      if (sssr_work_eligible(ws) && ws.z > 0.0) {
        wg_refl_rad[lid] = ${H4}(clamp(textureLoad(refl_resolved, rcoord, 0), vec4f(0.0), vec4f(65000.0)));
      } else {
        wg_refl_rad[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
      }
    }`
        : ""
    }
  }
  workgroupBarrier();`
      : ""
  }
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = id.xy;
  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    textureStore(hdr, vec2i(pixel), vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(temporal_response, vec2i(pixel), vec4f(0.0, 1.0, 0.0, 0.0));${T(`
    lighting_terms_store(pixel, dims, vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), 0.0);`)}
    return;
  }
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let flags = rt2.y;
  if (!deferred_is_valid_pixel(flags, shading_view.frame_index)) {
    // Valid-depth pixels absent from deferred RT2 belong to direct/unlit Pass 1 bins. Preserve them!${T(`
    lighting_terms_store(pixel, dims, vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), 0.0);`)}
    return;
  }

  let diff_occ = textureLoad(deferred_rt0, vec2i(pixel), 0);
  let f0_r = textureLoad(deferred_rt1, vec2i(pixel), 0);
  let rt0_packed = pack4x8unorm(diff_occ);
  let rt1_packed = pack4x8unorm(f0_r);
  let mat_occ = diff_occ.a;
  let mat_roughness = deferred_decode_roughness(f0_r.a);
  let normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let revert_m1_openpbr = (settings.source_payload.x & 256u) != 0u;
  let pool_active = closure_pool_active();
  var env_s1 = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  if (pool_active) {
    env_s1 = closure_pool_load_slab1(pixel);
  }
  let has_ext = env_s1.valid;
  let has_coat = HAS_COAT && (flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u && has_ext;
  let has_translucent = HAS_TRANSLUCENCY && (flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u && has_ext;
  let lighting_mode = shading_view.lighting_mode;
  ${
    hasAo
      ? `var vbao_packed0 = 0x00ffffffu;
  var bent_packed = 0xffffffffu;`
      : ""
  }
  // Phase 1: Reconstruct position -> Direct (Emissive + LocalDirect + Physical Sun).
  // Load RT3 locally inside rare ext branches so 4-VGPR rt3 + 6-VGPR diffuse/f0 never overlap Phases 1..3.
  var direct = vec3f(0.0);
  // View-dependent sun specular (GGX + coat) inside 'direct'. With 'env' (specular indirect) it is the part of
  // the shaded colour that points at the CAMERA; HDR alpha carries the remaining (view-independent) luminance
  // fraction for GI screen hits (M1 2026-12-11, PrevLitHistory / gi_screen_probe screen resolve).
  var view_spec = vec3f(0.0);${T(`
  var t_emit = vec3f(0.0);
  var t_sun = vec3f(0.0);
  var t_sun_diff = vec3f(0.0);
  var t_sun_spec = vec3f(0.0);
  var t_local = vec3f(0.0);
  var t_local_diff = vec3f(0.0);
  var t_local_spec = vec3f(0.0);
  var t_ambient_fill = vec3f(0.0);
  var t_diff = vec3f(0.0);
  var t_env_diff = vec3f(0.0);
  var t_gi_diff = vec3f(0.0);
  var t_env_spec = vec3f(0.0);
  var t_gi_spec = vec3f(0.0);
  var t_rad_env = vec3f(0.0);
  var t_coat_rad_env = vec3f(0.0);`)}
  if ((flags & ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u) != 0u && env_s1.valid) {
    direct = closure_slab1_emissive(env_s1);${T(" t_emit = direct;")}
  }
  if (lighting_mode == 0u || lighting_mode == 4u) {
    if (all(textureDimensions(local_direct_in) == dims)) {
      let inv_pre_exp = 1.0 / max(settings.camera_position_exposure.w, 1.0e-6);
      direct += textureLoad(local_direct_in, vec2i(pixel), 0).rgb * inv_pre_exp;${T(`
      t_local = direct - t_emit;
      if (all(textureDimensions(local_terms_in) == dims)) {
        let lt_u = textureLoad(local_terms_in, vec2i(pixel), 0);
        if (lt_u.w != 0u) {
          let lt_rg = unpack2x16float(lt_u.x);
          let lt_bs = unpack2x16float(lt_u.y);
          let lt_sgb = unpack2x16float(lt_u.z);
          t_local_diff = vec3f(lt_rg, lt_bs.x) * inv_pre_exp;
          t_local_spec = vec3f(lt_bs.y, lt_sgb) * inv_pre_exp;
        }
      }`)}
    }
  }
  var direction = normal;
  var view_depth = 1.0;
  var cached_dfg_u = 0u;
  var has_cached_dfg = false;
  ${
    profile.physicalSun
      ? `var vsm_debug_active = false;
  var vsm_debug_rgb = vec3f(0.0);${gi ? "\n  var sunlit_vis = 0.0;" : ""}`
      : ""
  }
  {
    let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
    view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
    direction = native_safe_normal(settings.camera_position_exposure.xyz - position, normal);
    ${
      profile.physicalSun
        ? /* wgsl */ `let direct_enabled = (lighting_mode == 0u) || (lighting_mode == 4u);
    let sun_active = (native_physical_sun.solar_disabled == 0u) &&
      any(native_physical_sun.sun_irradiance > vec3f(0.0)) &&
      (native_physical_sun.sun_direction_world.y > -0.15);
    let moon_active = (native_physical_sun.moon_intensity > 0.0) &&
      (native_physical_sun.moon_direction_world.y > -0.15);
    var sun_shadow_rgb = vec3f(1.0);
    var run_sun = direct_enabled && (sun_active || moon_active);
    ${
      sunShadows
        ? `let shadow_sample = textureLoad(sun_shadow_mask, vec2i(pixel), 0);
    if (shadow_sample.a > 0.5) {
      vsm_debug_active = true;
      vsm_debug_rgb = shadow_sample.rgb;
      run_sun = false;
    } else {
      sun_shadow_rgb = shadow_sample.rgb;
    }`
        : ""
    }
    if (run_sun) {
      let sun_dir = normalize(native_physical_sun.sun_direction_world);
      let no_l_raw = dot(normal, sun_dir);
      let no_l = saturate(no_l_raw);
      let no_v = saturate(dot(normal, direction));
      let h = normalize(sun_dir + direction);
      let vo_h = saturate(dot(direction, h));
      let no_h = saturate(dot(normal, h));
      var base_atten_sun = vec3f(1.0);
      var coat_factor_sun = 0.0;
      var coat_ior_sun = 1.5;
      var coat_dark_sun = 1.0;
      var coat_no_l = 0.0;
      var coat_brdf = 0.0;
      var coat_fuzz_atten_sun = 1.0;
      var fuzz_brdf_sun = vec3f(0.0);
      var eon_rough_sun = 0.0;
      var f82_tint_sun = vec3f(1.0);
      var tf_weight_sun = 0.0;
      var tf_nm_sun = 0.0;
      var tf_ior_sun = 1.3;
      var aniso_str_sun = 0.0;
      var aniso_tan_sun = vec3f(0.0);
      var has_sub = false;
      var sub_val = 0.0;
      var sub_thick = 0.35;
      var sub_tint = vec3f(0.0);
      var canopy_sun = 1.0;
      if (env_s1.valid) {
        let s1_s = env_s1;
        if ((flags & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u) {
          canopy_sun = closure_slab1_canopy_atten(s1_s);
        }
        if (!revert_m1_openpbr) {
          eon_rough_sun = closure_slab1_eon_roughness(s1_s);
          tf_nm_sun = closure_slab1_thin_film_nm(s1_s);
        }
        if (HAS_COAT && has_coat) {
          let cf = closure_slab1_coat_weight(s1_s);
          coat_factor_sun = cf;
          if (cf > 0.0) {
            let cr = closure_slab1_coat_roughness(s1_s);
            let cn = closure_slab1_coat_normal(s1_s, normal);
            coat_ior_sun = select(closure_slab1_coat_ior(s1_s), 1.5, revert_m1_openpbr);
            coat_dark_sun = select(closure_slab1_coat_darkening(s1_s), 1.0, revert_m1_openpbr);
            let coat_tint_s = select(closure_slab1_coat_tint(s1_s), vec3f(1.0), revert_m1_openpbr);
            let coat_no_h = saturate(dot(cn, h));
            coat_no_l = saturate(dot(cn, sun_dir));
            // Exact 1D half-vector variance of uniform 0.53 deg solar disk (theta_r = 0.00465 rad):
            // (1/4) * (theta_r / 2)^2 = (theta_r / 4)^2 = 1.35140625e-6; prevents r=0.002 Inf/NaN and matches Cycles.
            let coat_a_raw = cr * cr;
            let coat_a = sqrt(coat_a_raw * coat_a_raw + 1.35140625e-6);
            let coat_a2 = coat_a * coat_a;
            let om = 1.0 - vo_h;
            let om2 = om * om;
            let c_f0 = openpbr_coat_f0(coat_ior_sun);
            let c_fres = select(F_Dielectric_Exact(coat_ior_sun, vo_h), c_f0 + (1.0 - c_f0) * (om2 * om2 * om), revert_m1_openpbr) * cf;
            let cd = coat_no_h * coat_no_h * (coat_a2 - 1.0) + 1.0;
            coat_brdf = (coat_a2 / (PI * cd * cd)) * (0.25 / max(vo_h * vo_h, 0.0000039)) * c_fres;
            // OpenPBR 1.1 / Cycles Principled v2 outgoing coat transmission: base layer beneath clearcoat is
            // attenuated by 1 - coat_weight * E_coat(NoV, cr) along the view exit angle (not half-vector VoH).
            let coat_no_v = saturate(dot(cn, direction));
            let coat_base_f = select(F_Dielectric_Exact(coat_ior_sun, mix(max(coat_no_v, 0.001), 0.5, cr * cr)) * cf, c_fres, revert_m1_openpbr);
            base_atten_sun = vec3f(1.0 - coat_base_f) * mix(vec3f(1.0), coat_tint_s, cf);
          }
        }
        let s2_s = closure_pool_load_slab2(s1_s);
        if (!revert_m1_openpbr) {
          tf_weight_sun = closure_slab2_thin_film_weight(s1_s, s2_s);
          tf_ior_sun = closure_slab2_thin_film_ior(s1_s, s2_s);
          if (s2_s.valid) {
            f82_tint_sun = closure_slab2_f82_tint(s2_s);
            aniso_str_sun = closure_slab2_anisotropy_strength(s2_s);
            aniso_tan_sun = closure_slab2_aniso_tangent(s2_s, vec3f(0.0));
            let fw_s = closure_slab2_fuzz_weight(s2_s);
            if (fw_s > 1.0e-4) {
              let fr_s = clamp(closure_slab2_fuzz_roughness(s2_s), 0.01, 1.0);
              let fc_s = closure_slab2_fuzz_color(s2_s);
              let e_fuzz_s = openpbr_fuzz_directional_albedo(no_v, fr_s);
              let fuzz_max_s = max(fc_s.r, max(fc_s.g, fc_s.b));
              coat_fuzz_atten_sun = clamp(1.0 - fw_s * fuzz_max_s * e_fuzz_s, 0.0, 1.0);
              base_atten_sun *= coat_fuzz_atten_sun;
              fuzz_brdf_sun = fc_s * (fw_s * e_fuzz_s * openpbr_fuzz_brdf(sun_dir, direction, normal, no_v, fr_s));
            }
          }
        }
        if (HAS_TRANSLUCENCY && has_translucent && s2_s.valid) {
          let tw = closure_slab2_translucency_weight(s2_s);
          sub_tint = closure_slab2_translucency_color(s2_s) * tw;
          has_sub = tw > 0.0 && any(sub_tint > vec3f(0.0));
          if (has_sub) {
            sub_thick = saturate(closure_slab2_subsurface_thickness(s2_s));
            let sub_pow = max(closure_slab2_subsurface_power(s2_s), 0.5);
            let fwd = exp2(saturate(dot(direction, -sun_dir)) * sub_pow - sub_pow);
            let back = saturate(no_l_raw * sub_thick + (1.0 - sub_thick)) * 0.5;
            sub_val = mix(back, 1.0, fwd) * (1.0 - sub_thick);
          }
        }
      }
      if (no_l != 0.0 || (has_sub && sub_val != 0.0) || (has_coat && coat_no_l != 0.0 && coat_brdf != 0.0)) {
        let mat_micro = deferred_micro_aperture(no_l_raw, mat_occ);
        ${
          hasAo && !sunShadows
            ? `let sun_vp = wg_vbao_half[((local_id.y >> 1u) + 1u) * 6u + ((local_id.x >> 1u) + 1u)];
        let sun_vp_z = unpack2x16float(sun_vp.y).y;
        let sun_vp_ok = sun_vp_z > 1.0e-4 && abs(sun_vp_z - view_depth) <= max(0.08, 0.06 * view_depth);
        let scr_micro = deferred_micro_aperture(dot(select(normal, vbao_unpack_oct8(sun_vp.y & 0xffffu), sun_vp_ok), sun_dir), select(1.0, unpack4x8unorm(sun_vp.x).x, sun_vp_ok));`
            : `let scr_micro = 1.0;`
        }
        // When ray-traced CWBVH-8 + screen-depth contact sunShadows is active, do not double-shadow
        // sunlit rims with 1.0 m-radius half-res VBAO scr_micro; preserve baked material micro-cavity mat_micro.
        let vis_rgb = min(clamp(sun_shadow_rgb, vec3f(0.0), vec3f(1.0)), vec3f(min(mat_micro, scr_micro)));
        let vis = max(vis_rgb.r, max(vis_rgb.g, vis_rgb.b));${gi ? "\n        if (no_l > 0.01) { sunlit_vis = vis; }" : ""}
        let receives_shadow = (flags & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
        if (!(${sunShadows ? "receives_shadow && vis == 0.0" : "false"})) {
          var incident = atmosphere_sun_irradiance_uniform(position, native_physical_sun);
          ${clouds ? "incident *= cloud_solar_world(position);" : ""}
          incident *= select(vec3f(1.0), vis_rgb / max(vis, 1.0e-4), vis > 1.0e-4);
          let base_a_raw = mat_roughness * mat_roughness;
          let base_a = sqrt(base_a_raw * base_a_raw + 1.35140625e-6);
          let sun_dfg = sample_environment_dfg(environment_dfg, environment_sampler, no_v, mat_roughness);
          cached_dfg_u = pack2x16float(sun_dfg);
          has_cached_dfg = true;
          let d_sun = unpack4x8unorm(rt0_packed).rgb;
          let f0_sun = unpack4x8unorm(rt1_packed).rgb;
          let mat_diffuse_s = d_sun * d_sun;
          let mat_f0_s = f0_sun * f0_sun;
          var sun_f = F_OpenPBR_Direct(mat_f0_s, f82_tint_sun, 1.0, vo_h, revert_m1_openpbr);
          if (tf_weight_sun > 0.0 && tf_nm_sun > 0.5) {
            sun_f = F_ThinFilm_Airy(vo_h, tf_ior_sun, tf_nm_sun, sun_f, mat_f0_s, tf_weight_sun);
          }
          var dv_sun = 0.0;
          if (aniso_str_sun > 1.0e-3) {
            let t_s = openpbr_orthonormal_tangent(normal, aniso_tan_sun);
            let b_s = cross(normal, t_s);
            let aa_s = openpbr_aniso_alphas(base_a, aniso_str_sun);
            dv_sun = V_GGX_SmithCorrelated_Aniso(
              aa_s.x, aa_s.y, dot(t_s, direction), dot(b_s, direction), dot(t_s, sun_dir), dot(b_s, sun_dir), no_v, no_l
            ) * D_GGX_Aniso(aa_s.x, aa_s.y, no_h, dot(t_s, h), dot(b_s, h));
          } else {
            let alpha2_s = base_a * base_a;
            let denom_s = no_h * no_h * (alpha2_s - 1.0) + 1.0;
            let d_ggx_s = alpha2_s / (PI * denom_s * denom_s);
            let lv_s = no_l * sqrt(fma(no_v * no_v, 1.0 - alpha2_s, alpha2_s));
            let ll_s = no_v * sqrt(fma(no_l * no_l, 1.0 - alpha2_s, alpha2_s));
            dv_sun = (0.5 / max(lv_s + ll_s, EPSILON)) * d_ggx_s;
          }
          let spec_b = sun_f * dv_sun * environment_dfg_energy_compensation(sun_dfg, mat_f0_s);
          let sun_coat_tir = environment_coat_tir_ratio_ex(mat_diffuse_s, coat_factor_sun, coat_ior_sun, coat_dark_sun);
          let eon_diff_s = openpbr_eon_diffuse_brdf_pi(mat_diffuse_s, eon_rough_sun, no_l, no_v, dot(sun_dir, direction));
          // OpenPBR 1.1 / Cycles Principled v2 rough-dielectric diffuse transmittance using the already-sampled
          // height-correlated Smith GGX sun_dfg LUT (0 extra texture reads, matches Phase 2 IBL & Cycles main.glossCol
          // to <0.0015 across grazing rough dielectrics; partial metals cap dielectric F0 at 0.04).
          let f0_max_s = max(mat_f0_s.r, max(mat_f0_s.g, mat_f0_s.b));
          let diff_f0_s = mix(mat_f0_s, min(mat_f0_s, vec3f(0.04)), smoothstep(0.08, 0.12, f0_max_s));
          var sun_diff_spec_e = environment_dfg_multi_scatter(sun_dfg, diff_f0_s);
          if (tf_weight_sun > 0.0 && tf_nm_sun > 0.5 && f0_max_s <= 0.12) {
            sun_diff_spec_e = F_ThinFilm_Airy(no_v, tf_ior_sun, tf_nm_sun, sun_diff_spec_e, diff_f0_s, tf_weight_sun);
          }
          let sun_diff_trans = select(
            environment_ibl_diffuse_energy(sun_diff_spec_e),
            clamp(vec3f(1.0) - sun_f, vec3f(0.0), vec3f(1.0)),
            revert_m1_openpbr
          );
          let diff_brdf = eon_diff_s * sun_coat_tir * sun_diff_trans * RECIPROCAL_PI;
          var diff_term = diff_brdf * (no_l * vis);
          var transmitted = vec3f(0.0);
          if (has_sub && vis > 0.0) {
            let scattered = sub_tint * (sub_val * RECIPROCAL_PI);
            let v2 = vis * vis;
            diff_term = mix(scattered, diff_brdf, v2 * v2) * (no_l * vis);
            transmitted = incident * scattered * mix(vis, 1.0, 0.15 * (1.0 - sub_thick)) * base_atten_sun;
          }
          let fuzz_sun_rad = incident * (no_l * vis) * fuzz_brdf_sun;
          let coat_sun_rad = select(vec3f(0.0), incident * (coat_no_l * vis * coat_fuzz_atten_sun) * coat_brdf, has_coat);
          let contrib = (incident * diff_term + incident * (no_l * vis) * spec_b) * base_atten_sun +
            transmitted + fuzz_sun_rad + coat_sun_rad;
          if (deferred_finite_vec3(contrib)) {
            direct += contrib * canopy_sun;
            let sun_spec_contrib = (incident * (no_l * vis) * spec_b * base_atten_sun + coat_sun_rad) * canopy_sun;
            view_spec += sun_spec_contrib;${T(" t_sun += contrib * canopy_sun; t_sun_diff += (incident * diff_term * base_atten_sun + transmitted + fuzz_sun_rad) * canopy_sun; t_sun_spec += sun_spec_contrib;")}
          }
        }
      }
    }`
        : ""
    }
  }

  // Phase 2: GI + Immediate temporal_response + Base/Coat/Translucency Environment IBL.
  // Fold diffuse * base_attenuation into direct BEFORE Phase 3 reflections and pack coat_rad_baseline into rgb9e5.
  var radiance = vec3f(0.0);
  var coat_rad_packed = 0u;
  var base_attenuation = vec3f(1.0);
  var coat_fresnel_val = 0.0;
  var coat_specular_ao = 1.0;
  var fuzz_atten_p3 = 1.0;
  var aniso_s_p3 = 0.0;
  var aniso_t_p3 = vec3f(0.0);
  var gi_reactive_val = 0.0;
  ${
    hasDebugView
      ? `var dbg_gi_diff = vec3f(0.0);
  var dbg_gi_valid = 0.0;
  var dbg_gi_sky = 1.0;
  var dbg_gi_far_fade = 0.0;
  var dbg_gi_conf = 0.0;
  var dbg_gi_reject = 0.0;
  var dbg_gi_scale = vec3f(1.0);`
      : ""
  }
  let eval_env = lighting_mode != 1u && lighting_mode != 4u && lighting_mode != 5u && lighting_mode != 8u;
  if (eval_env) {
    let d_p2 = unpack4x8unorm(rt0_packed).rgb;
    let f0_p2 = unpack4x8unorm(rt1_packed).rgb;
    let mat_diffuse = d_p2 * d_p2;
    let mat_f0 = f0_p2 * f0_p2;
    var diffuse = vec3f(0.0);${T("\n    var diffuse_env = vec3f(0.0);")}
    let n_dot_v = saturate(dot(normal, direction));
    var reflection = reflect(-direction, normal);
    if (!revert_m1_openpbr && env_s1.valid && (env_s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_SLAB2}u) != 0u) {
      let s2_aniso = closure_pool_load_slab2(env_s1);
      let aniso_s = closure_slab2_anisotropy_strength(s2_aniso);
      if (aniso_s > 1.0e-3) {
        aniso_s_p3 = aniso_s;
        aniso_t_p3 = openpbr_orthonormal_tangent(normal, closure_slab2_aniso_tangent(s2_aniso, vec3f(0.0)));
      }
    }
    let inv_half_gi_scale = 1.0 / clamp(settings.camera_position_exposure.w, 1.0e-4, 1.0e4);

    ${
      gi
        ? `let geom_n_p2 = deferred_unpack_oct8((flags >> 8u) & 0xffffu);
    let half_gi = deferred_upsample_half_gi(pixel, dims, local_id.xy, view_depth, direction, normal, geom_n_p2);${
      hasAo
        ? `
    vbao_packed0 = half_gi.vbao_packed0;
    bent_packed = half_gi.bent_packed;`
        : ""
    }
    let ao_screen = ${hasAo ? "unpack4x8unorm(vbao_packed0).x" : "1.0"};
    let ao = min(ao_screen, mat_occ);`
        : `${
            hasAo
              ? `let vbao_u = vbao_upsample_half(pixel, local_id.xy, view_depth, normal);
    vbao_packed0 = vbao_u.x;
    bent_packed = vbao_u.y;`
              : ""
          }
    let ao_screen = ${hasAo ? "unpack4x8unorm(vbao_packed0).x" : "1.0"};
    let ao = min(ao_screen, mat_occ);`
    }
    ${
      gi
        ? `let gi_valid = f32(half_gi.diff_valid.a);
    let gi_sky = f32(half_gi.spec_sky.a);
    let gi_active = (settings.source_payload.x & 2u) != 0u;
    let single_ao = (settings.source_payload.x & 8u) == 0u;
    let single_diff = (settings.source_payload.x & 16u) == 0u;
    let plane_up_on_p2 = (settings.source_payload.x & 128u) == 0u;
    let raw_far_fade = smoothstep(34.0, 40.0, view_depth);
    let indoor_proven = gi_valid > 0.5 && gi_sky < 0.55;
    let gi_far_fade = select(raw_far_fade, raw_far_fade * smoothstep(0.35, 0.60, gi_sky), indoor_proven);
    let gi_fade_u = settings.source_payload.x >> 16u;
    let gi_fade = select(f32(gi_fade_u) * (1.0 / 65535.0), 1.0, gi_fade_u == 0u);
    // M2 C3 (2026-12-11) + Card F6: active GI is the single diffInd owner. If a 1-px silhouette pixel
    // remains unresolved after 4-tap + 6x6 LDS plane-distance upsampling, honor NATIVE_GI_UNRESOLVED_SKY
    // (gi_sky = 0.002) instead of injecting 100% unoccluded Sky IBL (1.0) as a white 1-px halo.
    let gi_weight = select(
      gi_valid * (1.0 - gi_far_fade) * gi_fade,
      select(0.0, 1.0, gi_active && gi_valid > 1.0e-4),
      single_diff
    );
    let gi_far_sky = select(1.0, gi_sky, indoor_proven);
    // Unresolved sub-probe gaps (e.g. distant sunlit ground seen through <16 px foreground slits) lack a
    // depth-matching screen probe (gi_valid == 0, gi_sky == 0.002). Directly sunlit upward faces have
    // unobstructed line of sight to the open sky (sunlit_vis == 0 in all rooms & shadows -> 0% indoor leak).
    let unresolved_gap_sky = ${
      profile.physicalSun
        ? "select(gi_sky, max(gi_sky, sunlit_vis * smoothstep(0.05, 0.65, normal.y) * 0.95), gi_valid <= 1.0e-4 && sunlit_vis > 0.05)"
        : "gi_sky"
    };
    let gi_fallback_sky = select(
      mix(1.0, mix(gi_sky, gi_far_sky, gi_far_fade), gi_fade),
      select(1.0, unresolved_gap_sky, gi_active && plane_up_on_p2),
      single_diff
    );
    let gi_diffuse_rgb = vec3f(half_gi.diff_valid.rgb) * inv_half_gi_scale;
    gi_reactive_val = NATIVE_GI_REACTIVE * half_gi.conf_reactive.y;
    ${
      hasDebugView
        ? `dbg_gi_diff = gi_diffuse_rgb;
    dbg_gi_valid = gi_valid;
    dbg_gi_sky = gi_sky;
    dbg_gi_far_fade = select(gi_far_fade, 0.0, single_diff);
    dbg_gi_conf = saturate(half_gi.conf_reactive.x);
    dbg_gi_reject = saturate(half_gi.conf_reactive.y);`
        : ""
    }

    if (gi_weight < 0.9999) {
      var diffuse_direction = normal;
      ${
        hasAo
          ? `if (ao_screen < 1.0) {
        diffuse_direction = native_safe_normal(normal + select(normal, vbao_unpack_oct8(bent_packed), bent_packed != 0xffffffffu), normal);
      }`
          : ""
      }
      let irradiance = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, diffuse_direction, 0u);
      let diffuse_ao = native_diffuse_multi_bounce(ao, mat_diffuse);
      diffuse = irradiance * mat_diffuse * RECIPROCAL_PI * diffuse_ao * gi_fallback_sky;${T("\n      diffuse_env = diffuse;")}
    }
    if (gi_weight > 0.0) {
      let contact_strength = saturate(bitcast<f32>(settings.source_payload.y));
      // Card H/M5 zero-overlap conditional range-split multi-bounce ratio W_micro(rho):
      // - Preserves < 10 cm micro-crevices missed by 16x16 probes (probe_near_vis ~ 1.0).
      // - Cancels [0.15, 0.35 m] probe/VBAO overlap (probe_near_vis ~ v_micro -> W_micro -> 1.0).
      // - Applies mat_occ at most once via min(AO_mb(mat_occ, rho), W_micro(rho)) (never multiplied twice).
      var gi_ao: vec3f;
      if (single_ao) {
        // ao_screen already incorporates ambientOcclusion.strength; W_micro(rho) cancels [0.15, 0.35 m]
        // overlap against half_gi.probe_near_vis while preserving < 10 cm micro-crevices at full strength.
        let w_micro = vbao_conditional_range_split_ratio(ao_screen, half_gi.probe_near_vis, mat_diffuse);
        gi_ao = min(native_diffuse_multi_bounce(mat_occ, mat_diffuse), w_micro);
      } else {
        let gi_contact = select(
          vec3f(1.0),
          mix(vec3f(1.0), native_diffuse_multi_bounce(ao_screen, mat_diffuse), contact_strength),
          contact_strength > 0.0
        );
        gi_ao = native_diffuse_multi_bounce(mat_occ, mat_diffuse) * gi_contact;
      }
      ${hasDebugView ? "dbg_gi_scale = gi_ao;" : ""}
      let gi_diffuse = gi_diffuse_rgb * mat_diffuse * gi_ao;
      diffuse = select(mix(diffuse, gi_diffuse, gi_weight), gi_diffuse, gi_weight >= 0.9999);${T(`
      let gi_env_rgb = min(vec3f(half_gi.env_diff.rgb) * inv_half_gi_scale, gi_diffuse_rgb);
      let gi_diffuse_env = gi_env_rgb * mat_diffuse * gi_ao;
      diffuse_env = select(mix(diffuse_env, gi_diffuse_env, gi_weight), gi_diffuse_env, gi_weight >= 0.9999);`)}
    }

    let single_spec = (settings.source_payload.x & 64u) == 0u;
    let gi_spec_conf = smoothstep(0.25, 0.70, saturate(half_gi.conf_reactive.x));
    let gi_spec_raw_vis = saturate(gi_sky) * select(1.0, gi_spec_conf, gi_valid > 0.0);
    // Smoothly ramp GI specular occlusion and local SH-L1 specular with gi_fade so cold-start
    // activation crossfades cleanly from IBL to converged GI without a single-frame dark drop.
    let gi_spec_vis = mix(1.0, smoothstep(0.20, 0.55, gi_spec_raw_vis) * gi_spec_raw_vis, gi_fade);
    if (single_spec) {
      // M4 C2 (2026-12-11): active GI probe is the single non-SSSR specInd owner (screen probes already
      // evaluate physical sky on escaped rays); deletes indoor sky-IBL base_spec_occ / gi_far_fade double-mixing
      // and deletes mix(raw_local_spec, gi_diffuse_rgb, r^2) diffuse-masquerading-as-specular.
      let gi_has_spec = gi_active && gi_valid > 1.0e-4;
      if (gi_has_spec) {
        radiance = vec3f(half_gi.spec_sky.rgb) * inv_half_gi_scale;${T("\n        t_rad_env = min(vec3f(half_gi.env_spec.rgb) * inv_half_gi_scale, radiance);")}
        if (aniso_s_p3 > 1.0e-3) {
          // 5-tap Cauchy-quantile anisotropic GGX IBL streak along major rough tangent T at minor roughness sqrt(alpha_y):
          // replaces distorted 1-tap bent_n retro-reflection while fusing sky taps (r.y >= 0) with GI bounce (r.y < 0).
          let aa_aniso = openpbr_aniso_alphas(mat_roughness * mat_roughness, aniso_s_p3);
          let sigma_t = sqrt(max(aa_aniso.x * aa_aniso.x - aa_aniso.y * aa_aniso.y, 0.0));
          let r_minor = clamp(sqrt(aa_aniso.y), 0.02, 1.0);
          let offsets = array<f32, 5>(-1.3763819, -0.5095254, 0.0, 0.5095254, 1.3763819);
          var aniso_acc = vec3f(0.0);
          var aniso_w = 0.0;
          let ground_ref = radiance;
          let aniso_sky_vis = smoothstep(0.0, 0.25, saturate(gi_sky));
          for (var tap = 0u; tap < 5u; tap = tap + 1u) {
            let hk = normalize(normal + aniso_t_p3 * (sigma_t * offsets[tap]));
            let rk = reflect(-direction, hk);
            let wk = clamp(dot(rk, normal), 0.05, 1.0);
            let sky_tap = sample_native_environment_atlas(environment_specular, environment_sampler, rk, r_minor);
            let sky_m = smoothstep(-0.04, 0.04, rk.y) * aniso_sky_vis;
            aniso_acc += mix(ground_ref, sky_tap, sky_m) * wk;
            aniso_w += wk;
          }
          let env_aniso_rad = aniso_acc / max(aniso_w, 1.0e-4);
          let aniso_blend = clamp(aniso_s_p3 * 0.92, 0.0, 0.95);
          radiance = mix(radiance, env_aniso_rad, aniso_blend);${T("\n          t_rad_env = mix(t_rad_env, env_aniso_rad, aniso_blend);")}
        }
        if (gi_fade < 0.9999) {
          let env_rad = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, mat_roughness);
          radiance = mix(env_rad, radiance, gi_fade);${T("\n          t_rad_env = mix(env_rad, t_rad_env, gi_fade);")}
        }
      } else {
        if (aniso_s_p3 > 1.0e-3) {
          let aa_aniso = openpbr_aniso_alphas(mat_roughness * mat_roughness, aniso_s_p3);
          let sigma_t = sqrt(max(aa_aniso.x * aa_aniso.x - aa_aniso.y * aa_aniso.y, 0.0));
          let r_minor = clamp(sqrt(aa_aniso.y), 0.02, 1.0);
          let offsets = array<f32, 5>(-1.3763819, -0.5095254, 0.0, 0.5095254, 1.3763819);
          var aniso_acc = vec3f(0.0);
          var aniso_w = 0.0;
          for (var tap = 0u; tap < 5u; tap = tap + 1u) {
            let hk = normalize(normal + aniso_t_p3 * (sigma_t * offsets[tap]));
            let rk = reflect(-direction, hk);
            let wk = clamp(dot(rk, normal), 0.05, 1.0);
            aniso_acc += sample_native_environment_atlas(environment_specular, environment_sampler, rk, r_minor) * wk;
            aniso_w += wk;
          }
          radiance = (aniso_acc / max(aniso_w, 1.0e-4)) * select(1.0, gi_spec_vis, gi_active);${T("\n          t_rad_env = radiance;")}
        } else {
          let env_rad = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, mat_roughness);
          radiance = env_rad * select(1.0, gi_spec_vis, gi_active);${T("\n          t_rad_env = radiance;")}
        }
      }
    } else {
      let base_spec_occ = select(
        gi_spec_vis,
        saturate(pow(n_dot_v + gi_spec_vis, exp2(-16.0 * (mat_roughness * mat_roughness) - 1.0)) - 1.0 + gi_spec_vis),
        gi_valid > 0.0
      );
      var environment_radiance = vec3f(0.0);
      if (gi_fade < 0.9999 || gi_far_fade > 1.0e-4 || base_spec_occ > 1.0e-4) {
        environment_radiance = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, mat_roughness);
      }
      radiance = environment_radiance * gi_far_sky;${T("\n      t_rad_env = radiance;")}
      if (gi_far_fade < 0.9999) {
        if (gi_valid <= 0.0) {
          radiance = mix(environment_radiance * gi_spec_vis, environment_radiance * gi_far_sky, gi_far_fade);${T("\n          t_rad_env = radiance;")}
        } else if (base_spec_occ < 0.999) {
          let raw_local_spec = vec3f(half_gi.spec_sky.rgb) * inv_half_gi_scale;
          let local_spec = mix(raw_local_spec, gi_diffuse_rgb, mat_roughness * mat_roughness);
          radiance = mix(mix(local_spec, environment_radiance, base_spec_occ), environment_radiance * gi_far_sky, gi_far_fade);${T(`
          let raw_env_spec = min(vec3f(half_gi.env_spec.rgb) * inv_half_gi_scale, raw_local_spec);
          let raw_env_diff = min(vec3f(half_gi.env_diff.rgb) * inv_half_gi_scale, gi_diffuse_rgb);
          let local_env_spec = mix(raw_env_spec, raw_env_diff, mat_roughness * mat_roughness);
          t_rad_env = mix(mix(local_env_spec, environment_radiance, base_spec_occ), environment_radiance * gi_far_sky, gi_far_fade);`)}
        }
      }
      if (gi_fade < 0.9999) {
        radiance = mix(environment_radiance, radiance, gi_fade);${T("\n        t_rad_env = mix(environment_radiance, t_rad_env, gi_fade);")}
      }
    }`
        : `var diffuse_direction = normal;
    ${
      hasAo
        ? `if (ao_screen < 1.0) {
      diffuse_direction = native_safe_normal(normal + select(normal, vbao_unpack_oct8(bent_packed), bent_packed != 0xffffffffu), normal);
    }`
        : ""
    }
    let irradiance = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, diffuse_direction, 0u);
    let diffuse_ao = native_diffuse_multi_bounce(ao, mat_diffuse);
    diffuse = irradiance * mat_diffuse * RECIPROCAL_PI * diffuse_ao;
    if (aniso_s_p3 > 1.0e-3) {
      let aa_aniso = openpbr_aniso_alphas(mat_roughness * mat_roughness, aniso_s_p3);
      let sigma_t = sqrt(max(aa_aniso.x * aa_aniso.x - aa_aniso.y * aa_aniso.y, 0.0));
      let r_minor = clamp(sqrt(aa_aniso.y), 0.02, 1.0);
      let offsets = array<f32, 5>(-1.3763819, -0.5095254, 0.0, 0.5095254, 1.3763819);
      var aniso_acc = vec3f(0.0);
      var aniso_w = 0.0;
      for (var tap = 0u; tap < 5u; tap = tap + 1u) {
        let hk = normalize(normal + aniso_t_p3 * (sigma_t * offsets[tap]));
        let rk = reflect(-direction, hk);
        let wk = clamp(dot(rk, normal), 0.05, 1.0);
        aniso_acc += sample_native_environment_atlas(environment_specular, environment_sampler, rk, r_minor) * wk;
        aniso_w += wk;
      }
      radiance = aniso_acc / max(aniso_w, 1.0e-4);
    } else {
      radiance = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, mat_roughness);
    }${T(`
    diffuse_env = diffuse;
    t_rad_env = radiance;`)}`
    }

    var dfg_p2 = unpack2x16float(cached_dfg_u);
    if (!has_cached_dfg) {
      dfg_p2 = sample_environment_dfg(environment_dfg, environment_sampler, n_dot_v, mat_roughness);
      cached_dfg_u = pack2x16float(dfg_p2);
      has_cached_dfg = true;
    }
    // M2 C1 (2026-12-11): mat_diffuse = base * (1 - metallic) already excludes the metallic conductor fraction;
    // attenuate the dielectric diffuse sub-layer only by its overlying dielectric interface F0 (<= 0.04),
    // matching Cycles Principled BSDF without double-subtracting metallic reflectance (revert bit 5 = old mat_f0).
    let diff_f0 = select(min(mat_f0, vec3f(0.04)), mat_f0, (settings.source_payload.x & 32u) != 0u);
    var diff_spec_e_p2 = environment_dfg_multi_scatter(dfg_p2, diff_f0);
    if (!revert_m1_openpbr && env_s1.valid && (env_s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM}u) != 0u) {
      let tf_nm_p2 = closure_slab1_thin_film_nm(env_s1);
      if (tf_nm_p2 > 0.5) {
        let s2_tf_p2 = closure_pool_load_slab2(env_s1);
        let tf_w_p2 = closure_slab2_thin_film_weight(env_s1, s2_tf_p2);
        let tf_ior_p2 = closure_slab2_thin_film_ior(env_s1, s2_tf_p2);
        if (tf_w_p2 > 0.0) {
          diff_spec_e_p2 = F_ThinFilm_Airy(n_dot_v, tf_ior_p2, tf_nm_p2, diff_spec_e_p2, diff_f0, tf_w_p2);
        }
      }
    }
    var diff_energy_p2 = environment_ibl_diffuse_energy(diff_spec_e_p2);
    if (!revert_m1_openpbr && env_s1.valid) {
      let eon_r_p2 = closure_slab1_eon_roughness(env_s1);
      if (eon_r_p2 > 1.0e-4) {
        diff_energy_p2 *= environment_eon_diffuse_ratio(mat_diffuse, n_dot_v, eon_r_p2);
      }
    }
    diffuse *= diff_energy_p2;${T("\n    diffuse_env *= diff_energy_p2;")}

    if ((HAS_COAT || HAS_TRANSLUCENCY) && (has_coat || has_translucent) && env_s1.valid) {
      let s1_p2 = env_s1;
      if (HAS_COAT && has_coat && s1_p2.valid) {
        let coat_factor = closure_slab1_coat_weight(s1_p2);
        let coat_roughness = closure_slab1_coat_roughness(s1_p2);
        let coat_normal = closure_slab1_coat_normal(s1_p2, normal);
        let coat_ior_p2 = select(closure_slab1_coat_ior(s1_p2), 1.5, revert_m1_openpbr);
        let coat_dark_p2 = select(closure_slab1_coat_darkening(s1_p2), 1.0, revert_m1_openpbr);
        let coat_tint_p2 = select(closure_slab1_coat_tint(s1_p2), vec3f(1.0), revert_m1_openpbr);
        let coat_n_dot_v = dot(coat_normal, direction);
        let coat_fresnel = environment_clearcoat_dfg_fresnel_ior(
          environment_dfg,
          environment_sampler,
          coat_n_dot_v,
          coat_roughness,
          coat_factor,
          coat_ior_p2
        );
        let coat_tir_p2 = environment_coat_tir_ratio_ex(mat_diffuse, coat_factor, coat_ior_p2, coat_dark_p2);
        diffuse *= coat_tir_p2;${T("\n        diffuse_env *= coat_tir_p2;")}
        base_attenuation = vec3f(1.0 - coat_fresnel) * mix(vec3f(1.0), coat_tint_p2, coat_factor);
        coat_fresnel_val = coat_fresnel;
        let coat_refl = reflect(-direction, coat_normal);
        ${
          gi
            ? `var coat_rad = vec3f(0.0);
        if (single_spec) {
          let gi_has_coat_spec = gi_active && gi_valid > 1.0e-4;
          if (gi_has_coat_spec) {
            coat_rad = vec3f(half_gi.spec_sky.rgb) * inv_half_gi_scale;${T("\n            t_coat_rad_env = min(vec3f(half_gi.env_spec.rgb) * inv_half_gi_scale, coat_rad);")}
            if (gi_fade < 0.9999) {
              let coat_env_cf = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, coat_roughness);
              coat_rad = mix(coat_env_cf, coat_rad, gi_fade);${T("\n              t_coat_rad_env = mix(coat_env_cf, t_coat_rad_env, gi_fade);")}
            }
          } else {
            let coat_env_fb = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, coat_roughness);
            coat_rad = coat_env_fb * select(1.0, gi_spec_vis, gi_active);${T("\n            t_coat_rad_env = coat_rad;")}
          }
        } else {
          let coat_spec_occ = select(
            gi_spec_vis,
            saturate(pow(saturate(coat_n_dot_v) + gi_spec_vis, exp2(-16.0 * (coat_roughness * coat_roughness) - 1.0)) - 1.0 + gi_spec_vis),
            gi_valid > 0.0
          );
          var coat_env = vec3f(0.0);
          if (gi_fade < 0.9999 || gi_far_fade > 1.0e-4 || coat_spec_occ > 1.0e-4) {
            coat_env = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, coat_roughness);
          }
          coat_rad = coat_env * gi_far_sky;${T("\n          t_coat_rad_env = coat_rad;")}
          if (gi_far_fade < 0.9999) {
            if (gi_valid <= 0.0) {
              coat_rad = mix(coat_env * gi_spec_vis, coat_env * gi_far_sky, gi_far_fade);${T("\n              t_coat_rad_env = coat_rad;")}
            } else if (coat_spec_occ < 0.999) {
              let coat_local = vec3f(half_gi.spec_sky.rgb) * inv_half_gi_scale;
              coat_rad = mix(mix(coat_local, coat_env, coat_spec_occ), coat_env * gi_far_sky, gi_far_fade);${T(`
              let coat_local_env = min(vec3f(half_gi.env_spec.rgb) * inv_half_gi_scale, coat_local);
              t_coat_rad_env = mix(mix(coat_local_env, coat_env, coat_spec_occ), coat_env * gi_far_sky, gi_far_fade);`)}
            }
          }
          if (gi_fade < 0.9999) {
            coat_rad = mix(coat_env, coat_rad, gi_fade);${T("\n            t_coat_rad_env = mix(coat_env, t_coat_rad_env, gi_fade);")}
          }
        }
        coat_rad_packed = deferred_pack_rgb9e5(coat_rad);`
            : `let coat_env_only = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, coat_roughness);
        coat_rad_packed = deferred_pack_rgb9e5(coat_env_only);${T("\n        t_coat_rad_env = coat_env_only;")}`
        }
      }
      if (HAS_TRANSLUCENCY && has_translucent && s1_p2.valid) {
        let s2_p2 = closure_pool_load_slab2(s1_p2);
        let trans_w = closure_slab2_translucency_weight(s2_p2);
        if (trans_w > 0.0) {
          let trans_rgb = closure_slab2_translucency_color(s2_p2);
          let sub_thick = closure_slab2_subsurface_thickness(s2_p2);
          ${
            gi
              ? `var back_env = vec3f(0.0);
          if (gi_weight < 0.9999) {
            back_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -normal, 0u);
          }
          let back_irradiance = mix(
            back_env * gi_fallback_sky,
            select(vec3f(0.0), vec3f(half_gi.diff_valid.rgb) * (inv_half_gi_scale * PI), gi_valid > 0.0),
            gi_weight
          );${T(`
          let back_irradiance_env = mix(
            back_env * gi_fallback_sky,
            select(vec3f(0.0), min(vec3f(half_gi.env_diff.rgb), vec3f(half_gi.diff_valid.rgb)) * (inv_half_gi_scale * PI), gi_valid > 0.0),
            gi_weight
          );`)}`
              : `let back_irradiance = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -normal, 0u);${T("\n          let back_irradiance_env = back_irradiance;")}`
          }
          let back_roughness = saturate(mat_roughness + saturate(sub_thick) * 0.5);
          let view_dependent = sample_native_environment_atlas(environment_specular, environment_sampler, -direction, back_roughness);
          let sss_attenuation = (1.0 - saturate(sub_thick)) * (0.5 * RECIPROCAL_PI);
          diffuse += trans_rgb * trans_w * (back_irradiance + view_dependent) * sss_attenuation * mat_occ;${T("\n          diffuse_env += trans_rgb * trans_w * (back_irradiance_env + view_dependent) * sss_attenuation * mat_occ;")}
        }
      }
    }
    var fuzz_ibl_p2 = vec3f(0.0);
    if (!revert_m1_openpbr && env_s1.valid && (env_s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_SLAB2}u) != 0u) {
      let s2_fz = closure_pool_load_slab2(env_s1);
      let fw_p2 = closure_slab2_fuzz_weight(s2_fz);
      if (fw_p2 > 1.0e-4) {
        let fr_p2 = clamp(closure_slab2_fuzz_roughness(s2_fz), 0.01, 1.0);
        let fc_p2 = closure_slab2_fuzz_color(s2_fz);
        let e_fz_p2 = openpbr_fuzz_directional_albedo(n_dot_v, fr_p2);
        let fz_max_p2 = max(fc_p2.r, max(fc_p2.g, fc_p2.b));
        fuzz_atten_p3 = clamp(1.0 - fw_p2 * fz_max_p2 * e_fz_p2, 0.0, 1.0);
        // Zeltner et al. (SIGGRAPH 2022) / OpenPBR 1.1 microfiber sheen hemispherical IBL:
        // preserves exact 1.000 White Furnace while attenuating base by reduce_max(weight * color * R).
        // When GI is active, use zero-overlap range-split AO (matching base diffuse) instead of raw ao
        // so VBAO never double-occludes screen-probe floor bounce on lower hemispheres of fuzz spheres.
        let fuzz_irr_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, normal, 0u) * RECIPROCAL_PI;
        let fuzz_env_rad = ${gi ? "mix(fuzz_irr_env * gi_fallback_sky * native_diffuse_multi_bounce(ao, fc_p2), gi_diffuse_rgb * select(native_diffuse_multi_bounce(mat_occ, fc_p2), min(native_diffuse_multi_bounce(mat_occ, fc_p2), vbao_conditional_range_split_ratio(ao_screen, half_gi.probe_near_vis, fc_p2)), single_ao), gi_weight)" : "fuzz_irr_env * native_diffuse_multi_bounce(ao, fc_p2)"};
        fuzz_ibl_p2 = fc_p2 * (fw_p2 * e_fz_p2) * fuzz_env_rad;
      }
    }
    if (lighting_mode == 2u) {
      direct = diffuse * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2;${T(` t_emit = vec3f(0.0); t_sun = vec3f(0.0); t_sun_diff = vec3f(0.0); t_sun_spec = vec3f(0.0); t_local = vec3f(0.0); t_local_diff = vec3f(0.0); t_local_spec = vec3f(0.0); t_ambient_fill = vec3f(0.0); t_diff = direct;
      t_env_diff = clamp(diffuse_env * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2, vec3f(0.0), max(t_diff, vec3f(0.0)));
      t_gi_diff = max(t_diff - t_env_diff, vec3f(0.0));`)}
    } else if (lighting_mode != 3u && lighting_mode != 6u && lighting_mode != 7u) {
      direct += diffuse * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2;${T(` t_diff = diffuse * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2;
      t_env_diff = clamp(diffuse_env * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2, vec3f(0.0), max(t_diff, vec3f(0.0)));
      t_gi_diff = max(t_diff - t_env_diff, vec3f(0.0));`)}
    }
  }

  // Pack seed_meta (3 bits) + GI reactive (8 bits) into 1 u32 VGPR so flags & gi_reactive_val
  // die before Phase 3 while allowing Phase 3 SSSR/glossy reactivity to fold into temporal_response.
  let packed_temp_meta = (((flags >> 3u) & 7u) << 8u) | u32(round(clamp(gi_reactive_val, 0.0, 1.0) * 255.0));

  // Phase 3: Unified single-site Option A inline 4-tap joint-bilateral reflection composite + HDR store.
  var env = vec3f(0.0);
  if (eval_env) {
    var af_coat_n = normal;
    var af_coat_r = 0.04;
    var p3_coat_factor = 0.0;
    if (HAS_COAT && has_coat && env_s1.valid) {
      let s1_p3 = env_s1;
      if (s1_p3.valid) {
        p3_coat_factor = closure_slab1_coat_weight(s1_p3);
        af_coat_r = closure_slab1_coat_roughness(s1_p3);
        af_coat_n = closure_slab1_coat_normal(s1_p3, normal);
      }
    }
    var sssr_base_conf = 0.0;
    var sssr_coat_conf = 0.0;
    ${
      reflections
        ? `if (lighting_mode != 2u && deferred_refl.settings.y > 0.0) {
      let max_alpha = deferred_refl.settings.x;
      let refl_strength = deferred_refl.settings.y;
      let allow_coat = HAS_COAT_SSSR && ((deferred_refl.layout_info.x & 1u) != 0u);
      let base_alpha = mat_roughness * mat_roughness;
      let coat_alpha = af_coat_r * af_coat_r;
      let select_coat = allow_coat && has_coat && p3_coat_factor > 0.02 && coat_alpha < max_alpha && lighting_mode != 6u;
      let select_base = !select_coat && base_alpha < max_alpha && lighting_mode != 7u;
      if (select_coat || select_base) {
        let target_n = select(normal, af_coat_n, select_coat);
        let target_a = select(base_alpha, coat_alpha, select_coat);
        let geom_n_p3 = deferred_unpack_oct8((flags >> 8u) & 0xffffu);
        let gather = deferred_sample_reflection(pixel, dims, local_id.xy, reverse_z, view_depth, direction, target_n, geom_n_p3, select(0u, 1u, select_coat), target_a);
        let route_w = sssr_roughness_weight(target_a, max_alpha) * refl_strength;
        let inv_exp = 1.0 / max(settings.camera_position_exposure.w, 1.0e-20);
        let refl_709 = max(eengine_linear_rec2020_to_rec709(gather.rgb) * inv_exp, vec3f(0.0));
        let eff_conf = saturate(gather.a) * route_w;
        let keep = 1.0 - eff_conf;
        let refl_work_coord = pixel / max(deferred_refl.layout_info.y, 1u);${T("\n        let refl_sky_f = refl_secondary_read_sky_frac(&refl_secondary_base, refl_work_coord);")}
        if (select_coat) {
          sssr_coat_conf = eff_conf;
          coat_rad_packed = deferred_pack_rgb9e5(deferred_unpack_rgb9e5(coat_rad_packed) * keep + refl_709 * route_w);${T("\n          t_coat_rad_env = t_coat_rad_env * keep + refl_709 * (refl_sky_f * route_w);")}
          // Card H/M7 Split-Regime Dual-Lobe Clearcoat:
          // - Regime 1 (r_b' >= 0.22): base lobe keeps its noise-free decoupled Pillar 2 octFiltered + Bitmask-GGX SO
          //   (deletes legacy 3x3 coat-blur highlight stealing that caused +780% energy & 46.5% chroma errors).
          // - Regime 2 (r_c < 0.22 && r_b' < 0.22): O(1) sparse tile pool lookup for independent sharp base trace.
          if (HAS_COAT_SSSR && lighting_mode != 7u && mat_roughness < 0.22) {
            let sec_base = refl_secondary_read_base(&refl_secondary_base, refl_work_coord);
            if (sec_base.a > 1.0e-3) {
              let base_route_w = sssr_roughness_weight(base_alpha, max_alpha) * refl_strength;
              let base_refl_709 = max(eengine_linear_rec2020_to_rec709(sec_base.rgb) * inv_exp, vec3f(0.0));
              let base_eff_conf = saturate(sec_base.a) * base_route_w;
              let base_keep = 1.0 - base_eff_conf;
              sssr_base_conf = base_eff_conf;
              radiance = radiance * base_keep + base_refl_709 * base_route_w;${T("\n              t_rad_env *= base_keep;")}
            }
          }
        } else {
          sssr_base_conf = eff_conf;
          radiance = radiance * keep + refl_709 * route_w;${T("\n          t_rad_env = t_rad_env * keep + refl_709 * (refl_sky_f * route_w);")}
        }
      }
    }`
        : ""
    }
    let coat_radiance = select(vec3f(0.0), deferred_unpack_rgb9e5(coat_rad_packed) * coat_fresnel_val, coat_fresnel_val > 0.0);
    let n_dot_v_p3 = saturate(dot(normal, direction));
    var dfg = unpack2x16float(cached_dfg_u);
    if (!has_cached_dfg) {
      dfg = sample_environment_dfg(environment_dfg, environment_sampler, n_dot_v_p3, mat_roughness);
    }
    // Card H/M5 Bitmask-GGX directional specular cone occlusion: attenuates untraced far-field IBL only
    // (1 - sssr_conf), never double-occluding SSSR-traced near-field geometry hits (Hi-Z + CWBVH-8 already
    // resolve nearby occluders as real radiance), while preserving material baked occlusion via min().
    ${
      hasAo
        ? `let vbao_so = unpack4x8unorm(vbao_packed0);
    let base_vbao_so = mix(vbao_so.y, 1.0, sssr_base_conf);
    let base_specular_ao = min(base_vbao_so, eengine_specular_ao_lagarde(dot(normal, direction), mat_occ, mat_roughness));
    if (HAS_COAT && has_coat) {
      let coat_vbao_so = mix(vbao_so.z, 1.0, sssr_coat_conf);
      coat_specular_ao = min(coat_vbao_so, eengine_specular_ao_lagarde(dot(af_coat_n, direction), mat_occ, af_coat_r));
    }`
        : `let base_specular_ao = eengine_specular_ao_lagarde(dot(normal, direction), mat_occ, mat_roughness);
    if (HAS_COAT && has_coat) {
      coat_specular_ao = eengine_specular_ao_lagarde(dot(af_coat_n, direction), mat_occ, af_coat_r);
    }`
    }
    let f0_p3_lin = unpack4x8unorm(rt1_packed).rgb;
    let mat_f0_p3 = f0_p3_lin * f0_p3_lin;
    var f82_p3 = vec3f(1.0);
    var tf_w_p3 = 0.0;
    var tf_nm_p3 = 0.0;
    var tf_ior_p3 = 1.3;
    if (!revert_m1_openpbr && env_s1.valid) {
      tf_nm_p3 = closure_slab1_thin_film_nm(env_s1);
      let s2_p3 = closure_pool_load_slab2(env_s1);
      tf_w_p3 = closure_slab2_thin_film_weight(env_s1, s2_p3);
      tf_ior_p3 = closure_slab2_thin_film_ior(env_s1, s2_p3);
      if (s2_p3.valid) {
        f82_p3 = closure_slab2_f82_tint(s2_p3);
      }
    }
    var spec_weight_p3 = environment_dfg_f82_multi_scatter(dfg, mat_f0_p3, f82_p3, n_dot_v_p3, mat_roughness);
    if (tf_w_p3 > 0.0 && tf_nm_p3 > 0.5) {
      spec_weight_p3 = F_ThinFilm_Airy(n_dot_v_p3, tf_ior_p3, tf_nm_p3, spec_weight_p3, mat_f0_p3, tf_w_p3);
    }
    let specular = radiance * spec_weight_p3 * base_specular_ao;
    if (lighting_mode == 2u) {
      env = vec3f(0.0);
    } else if (lighting_mode == 3u) {
      env = (specular * base_attenuation + coat_radiance * coat_specular_ao) * fuzz_atten_p3;
    } else if (lighting_mode == 6u) {
      env = specular * base_attenuation * fuzz_atten_p3;
    } else if (lighting_mode == 7u) {
      env = coat_radiance * coat_specular_ao * fuzz_atten_p3;
    } else {
      env = (specular * base_attenuation + coat_radiance * coat_specular_ao) * fuzz_atten_p3;
    }${T(`
    {
      let spec_env_base = t_rad_env * spec_weight_p3 * base_specular_ao;
      let spec_env_coat = select(vec3f(0.0), t_coat_rad_env * coat_fresnel_val, coat_fresnel_val > 0.0) * coat_specular_ao;
      var raw_env_spec = vec3f(0.0);
      if (lighting_mode == 2u) {
        raw_env_spec = vec3f(0.0);
      } else if (lighting_mode == 6u) {
        raw_env_spec = spec_env_base * base_attenuation * fuzz_atten_p3;
      } else if (lighting_mode == 7u) {
        raw_env_spec = spec_env_coat * fuzz_atten_p3;
      } else {
        raw_env_spec = (spec_env_base * base_attenuation + spec_env_coat) * fuzz_atten_p3;
      }
      t_env_spec = clamp(raw_env_spec, vec3f(0.0), max(env, vec3f(0.0)));
      t_gi_spec = max(env - t_env_spec, vec3f(0.0));
    }`)}
    ${
      allowAmbientFill
        ? `// Phase 3B: Single-call-site Folded Macro Bounce Ambient Fill reusing Phase 3 DFG/SpecAO/CoatFresnel
    // (0 duplicate textureSampleLevel, 0 duplicate eengine_specular_ao_cones, 0 GI VGPR overlap!).
    if (ambient_fill.header.x != 0u) {
      let d_p3 = unpack4x8unorm(rt0_packed).rgb;
      let mat_diff_p3 = d_p3 * d_p3;
      let af_pos = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
      let af_ao_raw = ${hasAo ? "min(mat_occ, vbao_so.x)" : "mat_occ"};
      let af_diff_ao = native_diffuse_multi_bounce(af_ao_raw, mat_diff_p3);
${T(`      let t_pre_fill = direct;
`)}      direct += eval_ambient_fill_lighting(
        af_pos,
        normal,
        direction,
        mat_diff_p3,
        spec_weight_p3,
        mat_roughness,
        af_diff_ao,
        base_specular_ao,
        has_coat,
        af_coat_n,
        coat_fresnel_val,
        af_coat_r,
        coat_specular_ao,
        lighting_mode
      );${T(`
      let af_added = direct - t_pre_fill;
      t_ambient_fill += af_added;
      t_local += af_added;
      if (lighting_mode == 0u || lighting_mode == 4u || lighting_mode == 2u) {
        t_local_diff += eval_ambient_fill_lighting(af_pos, normal, direction, mat_diff_p3, spec_weight_p3, mat_roughness,
          af_diff_ao, base_specular_ao, has_coat, af_coat_n, coat_fresnel_val, af_coat_r, coat_specular_ao, 2u);
      }
      if (lighting_mode == 0u || lighting_mode == 4u || lighting_mode == 3u || lighting_mode == 6u || lighting_mode == 7u) {
        let af_spec_mode = select(lighting_mode, 3u, lighting_mode == 0u || lighting_mode == 4u);
        t_local_spec += eval_ambient_fill_lighting(af_pos, normal, direction, mat_diff_p3, spec_weight_p3, mat_roughness,
          af_diff_ao, base_specular_ao, has_coat, af_coat_n, coat_fresnel_val, af_coat_r, coat_specular_ao, af_spec_mode);
      }`)}
    }`
        : ""
    }
  }

  let color = direct + env;
  // Write temporal_response: GI reactivity only (Card I/TSR-b closes R4 by retiring the blind static
  // 0.45 glossy/SSSR reactive floor; variance- & virtual-motion-driven reflection reactivity flows
  // directly from HybridReflectionsRuntime.virtualMotion.w into NativeTaaRuntime).
  {
    let seed_meta = (packed_temp_meta >> 8u) & 7u;
    let final_reactive = f32(packed_temp_meta & 0xffu) * (1.0 / 255.0);
    let motion_valid = (seed_meta & 1u) != 0u;
    let cov_code = (seed_meta >> 1u) & 3u;
    let coverage_kind = select(select(0.0, 0.5, cov_code == 1u), 1.0, cov_code >= 2u);
    textureStore(
      temporal_response,
      vec2i(pixel),
      vec4f(clamp(final_reactive, 0.0, 1.0), select(0.0, 1.0, motion_valid), coverage_kind, select(16.0 / 255.0, 0.0, motion_valid))
    );
  }
  var output_radiance = max(eengine_linear_rec709_to_rec2020_fp16_safe(color) * settings.camera_position_exposure.w, vec3f(0.0));
  ${
    profile.physicalSun
      ? `if (vsm_debug_active) {
    output_radiance = eengine_linear_rec709_to_rec2020(vsm_debug_rgb);
  }`
      : ""
  }
  if (!deferred_finite_vec3(output_radiance)) {
    output_radiance = vec3f(0.0);
  }
  let peak_rad = max(output_radiance.r, max(output_radiance.g, output_radiance.b));
  if (peak_rad > 65000.0) {
    output_radiance *= 65000.0 / peak_rad;
  }
  ${
    hasDebugView
      ? `// Lazy-compiled deferred NativeSurface & GI diagnostic variant (excluded from production Pass 2B to avoid VGPR spill).
  if (${nativeSurfaceRgbDebugModeWgsl("settings.source_payload.z")}) {
    let dbg_n_dot_v = saturate(dot(normal, direction));
    let dbg_shade = 0.35 + 0.65 * dbg_n_dot_v;
    let dbg_valid = dbg_gi_valid > 0.0;
    let dbg_exp = settings.camera_position_exposure.w;
    var dbg_rgb = vec3f(0.0);
    switch settings.source_payload.z {
      case ${NATIVE_SURFACE_DEBUG_MODE.baseColor}u: {
        let dbg_d = unpack4x8unorm(rt0_packed).rgb;
        dbg_rgb = dbg_d * dbg_d;
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.normal}u: {
        dbg_rgb = normal * 0.5 + vec3f(0.5);
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.roughness}u: {
        dbg_rgb = vec3f(mat_roughness);
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.giDiffuse}u: {
        let e = max(dbg_gi_diff * dbg_exp, vec3f(0.0));
        dbg_rgb = select(vec3f(0.45, 0.0, 0.45), pow(e / (vec3f(1.0) + e), vec3f(1.0 / 2.2)), dbg_valid);
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.giValidity}u: {
        dbg_rgb = select(vec3f(0.95, 0.15, 0.1), vec3f(0.15, 0.85, 0.3), dbg_valid) * dbg_shade;
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.giSkyVisibility}u: {
        let dbg_far_sky = select(1.0, dbg_gi_sky, dbg_gi_valid > 0.5 && dbg_gi_sky < 0.55);
        dbg_rgb = vec3f(saturate(mix(dbg_gi_sky, dbg_far_sky, dbg_gi_far_fade)));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.giIndirectUsed}u: {
        let ibl_inc = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, normal, 0u) * RECIPROCAL_PI;
        let dbg_single = (settings.source_payload.x & 16u) == 0u;
        let dbg_far_sky = select(1.0, dbg_gi_sky, dbg_gi_valid > 0.5 && dbg_gi_sky < 0.55);
        let fb_sky = select(mix(dbg_gi_sky, dbg_far_sky, dbg_gi_far_fade), 1.0, dbg_single);
        let gi_w = select(dbg_gi_valid * (1.0 - dbg_gi_far_fade), select(0.0, 1.0, (settings.source_payload.x & 2u) != 0u && dbg_gi_valid > 1.0e-4), dbg_single);
        let used = mix(ibl_inc * fb_sky, dbg_gi_diff * dbg_gi_scale, gi_w);
        let e = max(used * dbg_exp, vec3f(0.0));
        dbg_rgb = pow(e / (vec3f(1.0) + e), vec3f(1.0 / 2.2));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.giSkyIblDiffuse}u: {
        let ibl_inc = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, normal, 0u) * RECIPROCAL_PI;
        let e = max(ibl_inc * dbg_exp, vec3f(0.0));
        dbg_rgb = pow(e / (vec3f(1.0) + e), vec3f(1.0 / 2.2));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.giHistoryReject}u: {
        dbg_rgb = mix(vec3f(0.2) * dbg_shade, vec3f(1.0, 0.15, 0.05), dbg_gi_reject);
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.giCachedRays}u: {
        // Deferred half-res GI path shows GI short-range contact AO attenuation mask (white = 1.0, red = occluded).
        dbg_rgb = mix(vec3f(1.0, 0.15, 0.05), vec3f(0.95) * dbg_shade, saturate(${hasAo ? "unpack4x8unorm(vbao_packed0).x" : "1.0"}));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.giProbeConfidence}u: {
        let fresh = mix(vec3f(1.0, 0.1, 0.05), vec3f(1.0, 0.75, 0.1), smoothstep(0.0, 0.5, dbg_gi_conf));
        dbg_rgb = mix(fresh, vec3f(0.15, 0.8, 0.3), smoothstep(0.5, 1.0, dbg_gi_conf)) * dbg_shade;
      }
      default: {}
    }
    output_radiance = dbg_rgb;
  }`
      : ""
  }
${T(`  lighting_terms_store(pixel, dims, t_emit, t_sun, t_local, t_diff, env, color, t_local_diff, t_local_spec, t_ambient_fill, t_sun_diff, t_sun_spec, t_env_diff, t_gi_diff, t_env_spec, t_gi_spec, 1.0);
`)}  // Alpha = view-independent luminance fraction of 'color' (1 - (env + sun specular) / color; local-light and
  // ambient-fill specular are not separable here and stay in). Only PrevLitHistory reads it (GI screen hits);
  // every other HDR consumer reads .rgb or passes .a through (EnvironmentResolve, FSR3 inputs).
  let vi_total = dot(max(color, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
  let vi_spec = dot(max(env, vec3f(0.0)) + max(view_spec, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
  let view_independent = select(1.0, saturate(1.0 - vi_spec / vi_total), vi_total > 1.0e-8);
  textureStore(hdr, vec2i(pixel), vec4f(output_radiance, view_independent));
}
`;
}
