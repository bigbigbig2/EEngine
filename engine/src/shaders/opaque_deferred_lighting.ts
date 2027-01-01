import { SSSR_SURFACE_LOBES_WGSL } from "./reflections/refl_surface_lobes.js";
/**
 * Wave 1 G-Buffer-First Compact Deferred Lighting Shaders.
 *
 * Splits opaque shading into high-occupancy stages separated by 32-bit VBAO / GI / Hybrid Sun Shadow:
 *   - Pass 1 (`NativeSurface/GBuffer`): VisBuffer + VT + Weather/Foliage -> writes
 *     `deferred_gbuf` (`2 x rgba32uint` 2d-array, Layer 0 = 16 B/px fast path, Layer 1 sparse)
 *     using the single shared codec in `deferred_surface_read.ts` (Wave 2 swaps to Split MRT).
 *   - Pass 2A (`opaqueDeferredLocalLightWgsl`): Clustered Local Lights + Hardware LTC Texture LUT +
 *     Hardware Local VSM Compare -> writes 8 B/px `rgba16float` `local_direct`.
 *   - Pass 2B (`opaqueDeferredEnvGiWgsl`): Physical Sun Direct (+ conditional Hybrid Sun Shadow, Cloud BSM)
 *     + GI + IBL + 4-tap depth+normal bilateral half-res 32-bit VBAO upsample + Clearcoat/SSS + SSSR + HDR.
 */
import type { OpaqueDeferredLightingDescriptorProfile } from "../gpu/AppearanceProgramRegistry.js";
import { NATIVE_SURFACE_DEBUG_MODE, nativeSurfaceRgbDebugModeWgsl } from "../debug/NativeSurfaceDebug.js";
import {
  FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL,
  FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL
} from "../gpu/FinalPixelAbi.js";
import { LOCAL_LIGHT_TYPES_WGSL, localLightConsumerHelpersWgsl } from "../gpu/GpuLocalLightWorkAbi.js";
import {
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  LIGHT_DATABASE_READ_WGSL,
  LIGHT_FLAG_AUTHORED_DIRECTIONAL,
  LIGHT_FLAG_CASTS_SHADOW,
  LIGHT_FLAG_TWO_SIDED,
  POINT_LIGHT_DESCRIPTOR,
  RECT_AREA_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../gpu/LightDatabase.js";
import { ltcGgxWgsl } from "./ltc_ggx.js";
import {
  NATIVE_LOCAL_VSM_SAMPLER_BINDING,
  VSM_LOCAL_SAMPLING_WGSL
} from "./vsm/vsm_local_sampling.js";
import {
  LIGHTING_BRDF_MATH_WGSL,
  LIGHTING_BRDF_TYPES_WGSL,
  OPENPBR_CLOSURE_MATH_WGSL,
  AUTHORED_INDEPENDENT_CLOSURE_WGSL
} from "./lighting_brdf.js";
import {
  reflSecondaryPoolWgsl,
  REFL_PRIMARY_META_WGSL,
  REFL_COMPOSITE_DIAGNOSTICS,
  SSSR_ROUGHNESS_ROUTING_WGSL,
  SSSR_RECEIVER_LOBES_WGSL
} from "../render/reflections/SssrAbi.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "./ambient_occlusion_composition.js";
import { AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL } from "./authored_independent_directional_energy.js";
import { INLINE_VBAO_MATH_WGSL, inlineVbaoPass2BWgsl } from "./ao/inline_vbao.js";
import {
  CLOSURE_PIXEL_FLAG_EMISSIVE,
  CLOSURE_PIXEL_FLAG_INDEPENDENT,
  CLOSURE_PIXEL_FLAG_SLAB2,
  CLOSURE_PIXEL_FLAG_THIN_FILM,
  CLOSURE_TILE_FLAG_INDEPENDENT,
  CLOSURE_TILE_FLAG_SLAB2,
  CLOSURE_TILE_FLAG_THIN_FILM,
  SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET,
  SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS,
  SPARSE_CLOSURE_DISPATCH_X_STRIDE,
  SPARSE_CLOSURE_POOL_META_V4,
  SPARSE_CLOSURE_POOL_READ_WGSL,
  SPARSE_CLOSURE_TILE_HEADER_V4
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
import { nativeLocalLighting, DEFERRED_LOCAL_DIRECT_CLASSIFICATION_WGSL, DEFERRED_LOCAL_BASE_BRDF_WGSL } from "./native/native_local_lighting.js";
import { cloudBindingsWgsl } from "./clouds.js";
import {
  DIRECTIONAL_SPECULAR_AMBIENT_OCCLUSION_WGSL,
  SPECULAR_AMBIENT_OCCLUSION_WGSL
} from "./specular_ambient_occlusion.js";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "./surface_occlusion.js";
import { vsmSamplingWgsl } from "./vsm/vsm_sampling.js";
import {
  atmosphereAerialLookupWgsl,
  atmosphereRuntimeWgsl,
  atmosphereUniformSunWgsl
} from "./atmosphere/runtime.js";
import { FOG_CORE_TYPES_WGSL } from "./atmosphere/height_fog.js";
import {
  LINEAR_REC2020_TO_REC709_WGSL,
  LINEAR_REC709_TO_REC2020_WGSL
} from "./working_color.js";

/**
 * 1D-first X dispatch stride for indirect deferred lighting queues (<= WebGPU Core 65535 limit).
 * Eliminates up to 255 empty overshoot workgroups per dispatch vs the 256 closure-wave stride.
 */
const DEFERRED_DISPATCH_X_STRIDE = 32768;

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
/** Sun shadow mask binding inside Group 1 (reuses retired opaque_directional slot 13). */
export const DEFERRED_SUN_SHADOW_MASK_BINDING = 13;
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
/** R0.19 sparse closure wave-spill control buffer binding inside Group 0 of the env-gi pass (disjoint from refl_secondary=17). */
export const OPAQUE_DEFERRED_ENV_CLOSURE_CTRL_BINDING = 18;
/** Phase 6 Wave 6L sparse extended-tile indirect jobs buffer binding inside Group 0 of EnvGiFast/EnvGiExt. */
export const OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING = 21;
/** Wave 4.8D per-8x8-tile local-light active mask binding inside Group 0 of EnvGiFast/EnvGiExt. */
export const OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING = 22;
/** Capture-only half-res GI EnvDirect diffuse/specular split textures inside Group 1 of the env-gi pass (Card E). */
export const OPAQUE_DEFERRED_HALF_GI_ENV_DIFF_BINDING = 27;
export const OPAQUE_DEFERRED_GI_GAP_STATS_BINDING = 26;
export const OPAQUE_DEFERRED_GI_GAP_STATS_BYTES = 16;
export const OPAQUE_DEFERRED_HALF_GI_ENV_SPEC_BINDING = 28;
/** Wave 4.8H-3 inline opaque aerial perspective LUT bindings inside Group 1 (strictly disjoint from terms & clouds). */
export const OPAQUE_DEFERRED_AERIAL_TRANSMITTANCE_BINDING = 28;
export const OPAQUE_DEFERRED_AERIAL_PERSPECTIVE_BINDING = 29;
/** Wave 4.8H-6B inline precomputed analytic height fog bindings inside Group 1 (0 extra storage buffers, <= 16 textures). */
export const OPAQUE_DEFERRED_FOG_INSCATTER_BINDING = 30;
export const OPAQUE_DEFERRED_FOG_HORIZON_BINDING = 31;
export const OPAQUE_DEFERRED_FOG_PARAMS_BINDING = 32;
export const OPAQUE_DEFERRED_FOG_FRAME_BINDING = 33;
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
    shading_view.frame_index,
    select(0u, shading_view.frame_index, (settings.source.w & 1u) != 0u)
  );
  if (route.w == 0u) {
    textureStore(deferred_rt0, vec2i(pixel), packed.rt0);
    textureStore(deferred_rt1, vec2i(pixel), packed.rt1);
    textureStore(deferred_rt2, vec2i(pixel), vec4u(packed.rt2, 0u, 0u));
  }
  return packed;
}
`;

function deferredLocalOcclusionFunctionWgsl(_aoMode: "off" | "scalar" | "directional"): string {
  // Local direct lights use material-baked micro-aperture occlusion only; indirect diffuse &
  // specular micro-occlusion runs via half-res 32-bit VBAO + Bitmask-GGX upsampled in Pass 2B.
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
function deferredEnvOcclusionFunctionWgsl(
  aoMode: "off" | "scalar" | "directional",
  gi: boolean,
  directLoad = false
): string {
  const mathWgsl = gi || aoMode !== "off" ? INLINE_VBAO_MATH_WGSL : "";
  if (aoMode === "off") {
    return mathWgsl;
  }
  return /* wgsl */ `
${mathWgsl}
${inlineVbaoPass2BWgsl(OPAQUE_DEFERRED_VBAO_HALF_BINDING, directLoad)}
`;
}

/**
 * Pass 2A: Dedicated high-occupancy Clustered Local Lights + Hardware LTC Texture LUT +
 * Hardware Local VSM Compare. Reads 16 B/px Layer 0 (Layer 1 only on coat/foliage pixels) and
 * writes 8 B/px rgba16float local direct radiance.
 */
export function opaqueDeferredLocalLightWgsl(
  profile: OpaqueDeferredLightingDescriptorProfile,
  includeWaveCtrl = true,
  assumeBaseRoute = false
): string {
  const includeRect = profile.hasRectAreaLights !== false;
  // A real spill receiver already has to prove its actual Slab1 payload valid.
  // Pass that same payload through classification and full lighting, not a second read.
  const usePreloadedWaveSlab1 = includeWaveCtrl && !assumeBaseRoute;
  const lighting = nativeLocalLighting(
    true,
    profile.localShadows,
    profile.localContactShadows,
    true,
    true,
    includeRect,
    false,
    !includeWaveCtrl,
    assumeBaseRoute,
    usePreloadedWaveSlab1
  );
  // Capture-only (lighting terms, M1 measurement fix 2026-12-10): the local pass also hands the composition the
  // luminance of its DIFFUSE part in local_direct_out.a (production writes 0 there and nothing reads it), so the
  // surface-cache comparison can match diffuse against diffuse. Production WGSL stays byte-identical.
  const terms = profile.lightingTerms === true && profile.debugView !== true;
  const DIFFUSE_RETURN = "  return vec4f(reflected.diffuse + reflected.specular,canopy_atten);";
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
  const directoryDecl = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!;
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${ENVIRONMENT_BRDF_WGSL}${terms ? "\nvar<private> lighting_terms_local_diffuse: vec3f;\nvar<private> lighting_terms_local_specular: vec3f;" : ""}
${localLighting.source}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_LOCAL_UNPACK_WGSL}

// Group 0: Split Unified MRT G-Buffer (RT0..RT2 + Sparse Closure Pool), depth, and 8 B/px FP16 local-direct output
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;${terms ? "\n@group(0) @binding(7) var local_terms_out: texture_storage_2d<rgba32uint, write>;" : ""}${includeWaveCtrl ? "\n@group(0) @binding(11) var<storage, read> deferred_closure_ctrl: array<u32>;\noverride CLOSURE_WAVE_SPILL: bool = false;" : ""}

// Group 1: Local lighting (read-only lighting_directory -> Turing L1 RO cache) and AO
@group(1) @binding(0) var<storage, read> node: array<u32>;
${localLighting.declarations}
${directoryDecl}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${profile.localShadows ? `@group(1) @binding(10) var local_shadow_mask: texture_2d<u32>;` : ""}
${deferredLocalOcclusionFunctionWgsl(profile.ambientOcclusion)}
${profile.localContactShadows ? `@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

@compute @workgroup_size(8, 8)
${
  includeWaveCtrl
    ? `fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u
) {
  let dims = settings.dimensions.xy;
  var pixel = id.xy;
  ${usePreloadedWaveSlab1 ? "var wave_s1 = ClosureSlab1Load(false,vec4u(0u),0u,0u,0u);" : ""}
  if (CLOSURE_WAVE_SPILL) {
    let tiles_x = deferred_closure_pool[0u].x;
    let wave_count = deferred_closure_ctrl[3u];
    let linear_wg = wg_id.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + wg_id.x;
    if (linear_wg >= wave_count || tiles_x == 0u) {
      return;
    }
    let wt_base = deferred_closure_ctrl[7u];
    let tile_idx = deferred_closure_ctrl[wt_base + linear_wg];
    pixel = vec2u((tile_idx % tiles_x) * 8u + local_id.x, (tile_idx / tiles_x) * 8u + local_id.y);
    if (any(pixel >= dims) || !closure_pool_active()) { return; }
    ${usePreloadedWaveSlab1 ? "wave_s1=closure_pool_load_slab1(pixel); if (!wave_s1.valid) { return; }" : "if (!closure_pool_load_slab1(pixel).valid) { return; }"}
  } else {
    if (any(pixel >= dims)) {
      return;
    }
    let tiles_x = deferred_closure_pool[0u].x;
    if (tiles_x != 0u) {
      let tile_idx = wg_id.y * tiles_x + wg_id.x;
      if (tile_idx < deferred_closure_ctrl[6u]) {
        let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
        if (deferred_closure_ctrl[st] == 2u) {
          let tbit = (local_id.y << 3u) | local_id.x;
          if (closure_mask_has_bit(deferred_closure_ctrl[st + 1u], deferred_closure_ctrl[st + 2u], tbit)) {
            return;
          }
        }
      }
    }
  }`
    : `fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  if (any(id.xy >= dims)) {
    return;
  }
  let pixel = id.xy;`
}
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
  ${profile.localShadows ? "native_local_visibility_pending=false;" : ""}
  let local_sample = shade_standard_material_direct(
    pixel,
    dims,
    reverse_z,
    rt2,
    position,
    mapped_normal,
    direction,
    view_depth${usePreloadedWaveSlab1 ? ", wave_s1, CLOSURE_WAVE_SPILL" : ""}
  );
  let local_direct = local_sample.rgb * local_sample.a;

  let pre_exp = max(settings.camera_position_exposure.w, 1.0e-6);
  textureStore(local_direct_out, vec2i(pixel), vec4f(clamp(local_direct * pre_exp, vec3f(0.0), vec3f(65504.0)), ${profile.localShadows ? "select(0.0,-1.0,native_local_visibility_pending)" : "0.0"}));${
    terms
      ? `
  let can_terms = local_sample.a;
  let ld_terms = clamp(lighting_terms_local_diffuse * can_terms * pre_exp, vec3f(0.0), vec3f(65504.0));
  let ls_terms = clamp(lighting_terms_local_specular * can_terms * pre_exp, vec3f(0.0), vec3f(65504.0));
  textureStore(local_terms_out, vec2i(pixel), vec4u(
    pack2x16float(ld_terms.rg),
    pack2x16float(vec2f(ld_terms.b, ls_terms.r)),
    pack2x16float(ls_terms.gb),
    ${profile.localShadows ? "select(1u,0u,native_local_visibility_pending)" : "1u"}
  ));`
      : ""
  }
}
`;
}

// Shared single-load closure-pool and bilateral half-res local shadow helpers for Pass 2A.
function localFastCommonHelpersWgsl(includeShadowMask: boolean, includeSlab1 = true): string {
  return /* wgsl */ `
const MAX_LDS_LOCAL_LIGHTS: u32 = 24u;
${
  includeSlab1
    ? `
fn local_load_slab1_fast(h0: vec4u, s1_base: u32, s1_cap: u32, bit: u32) -> ClosureSlab1Load {
  if (h0.w == 0u || !closure_mask_has_bit(h0.x, h0.y, bit)) {
    return ClosureSlab1Load(false, vec4u(0u), 0u, bit, 0u);
  }
  let idx1 = h0.z + closure_popc_before(h0.x, h0.y, bit);
  if (idx1 >= s1_cap) {
    return ClosureSlab1Load(false, vec4u(0u), 0u, bit, 0u);
  }
  let s1 = deferred_closure_pool[s1_base + idx1];
  let pflags = (s1.z >> 24u) & 255u;
  return ClosureSlab1Load(pflags != 0u, s1, 0u, bit, pflags);
}

fn local_load_eon_fast(eon_base: u32, tile_idx: u32, bit: u32) -> f32 {
  if (eon_base == 0u) {
    return 0.0;
  }
  let word = eon_base + tile_idx * 16u + (bit >> 2u);
  let v4 = deferred_closure_pool[word >> 2u];
  return f32((v4[word & 3u] >> ((bit & 3u) * 8u)) & 255u) * (1.0 / 255.0);
}`
    : ""
}
${
  includeShadowMask
    ? `
fn local_sample_half_shadow_mask(pixel_u: vec2u, dims: vec2u, rz: f32) -> vec4u {
  let hdims = textureDimensions(local_shadow_mask);
  let hc = min(pixel_u >> vec2u(1u), hdims - vec2u(1u));
  if (((pixel_u.x | pixel_u.y) & 1u) == 0u) {
    return textureLoad(local_shadow_mask, vec2i(hc), 0);
  }
  let dmax = vec2i(dims) - vec2i(1);
  let z_c = textureLoad(scene_depth, clamp(vec2i(hc * 2u), vec2i(0), dmax), 0);
  if (abs(rz - z_c) <= max(rz, z_c) * 0.04) {
    return textureLoad(local_shadow_mask, vec2i(hc), 0);
  }
  var best_hc = hc;
  var best_dz = abs(rz - z_c);
  let sx = select(-1, 1, (pixel_u.x & 1u) != 0u);
  let sy = select(-1, 1, (pixel_u.y & 1u) != 0u);
  let hmax = vec2i(hdims) - vec2i(1);
  let c1 = vec2u(clamp(vec2i(hc) + vec2i(sx, 0), vec2i(0), hmax));
  let dz1 = abs(rz - textureLoad(scene_depth, clamp(vec2i(c1 * 2u), vec2i(0), dmax), 0));
  if (dz1 < best_dz) {
    best_dz = dz1;
    best_hc = c1;
  }
  let c2 = vec2u(clamp(vec2i(hc) + vec2i(0, sy), vec2i(0), hmax));
  let dz2 = abs(rz - textureLoad(scene_depth, clamp(vec2i(c2 * 2u), vec2i(0), dmax), 0));
  if (dz2 < best_dz) {
    best_dz = dz2;
    best_hc = c2;
  }
  let c3 = vec2u(clamp(vec2i(hc) + vec2i(sx, sy), vec2i(0), hmax));
  let dz3 = abs(rz - textureLoad(scene_depth, clamp(vec2i(c3 * 2u), vec2i(0), dmax), 0));
  if (dz3 < best_dz) {
    best_hc = c3;
  }
  return textureLoad(local_shadow_mask, vec2i(best_hc), 0);
}`
    : ""
}
`;
}

function localLightingRangesDecl(): string {
  const r0 = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.indexOf("struct FinalPixelLightingRanges");
  const r1 = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.indexOf("@group(1) @binding(9)", r0);
  return `${FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.slice(r0, r1)}@group(1) @binding(9) var<uniform> lighting_ranges: FinalPixelLightingRanges;`;
}

export interface LocalLightTileCullOptions {
  readonly hasRectLights: boolean;
  readonly hasPunctualOrDir: boolean;
  readonly hasInd: boolean;
  readonly directIndRoute?: boolean;
  readonly hasLocalShadows: boolean;
  readonly skipEmptyTiles: boolean;
}

/**
 * Pass 2A-0: Ultra-lean HZB-Mip2 Tile Culler (`@workgroup_size(8, 8)` = 1 thread per 8x8 pixel tile,
 * ~510 workgroups total at 1080p). Tests exact oriented-rect capsule bounds + 3x3 dilated shadow-mask
 * visibility, writes `local_tile_active[tile_idx]`, routes pure-independent tiles directly into the
 * `LocalPunctualIndFast` queue, and compacts ONLY genuinely lit tiles.
 */
export function opaqueDeferredLocalLightTileCullWgsl(opts: LocalLightTileCullOptions): string {
  const { hasRectLights, hasPunctualOrDir, hasLocalShadows, skipEmptyTiles } = opts;
  const directIndRoute = opts.directIndRoute === true && opts.hasInd && hasPunctualOrDir;
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(2) var depth_pyramid: texture_2d<f32>;${
  directIndRoute ? "\n@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;" : ""
}
@group(0) @binding(9) var<storage, read_write> local_jobs: array<u32>;
@group(0) @binding(10) var<storage, read_write> local_indirect: array<atomic<u32>>;
@group(0) @binding(11) var<storage, read> deferred_closure_ctrl: array<u32>;
@group(0) @binding(12) var<storage, read_write> local_tile_active: array<u32>;${
  hasLocalShadows ? "\n@group(0) @binding(13) var<storage, read> tile_shadow_lit_mask: array<u32>;" : ""
}

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${localLightConsumerHelpersWgsl("local_data", "local_light")}

const MAX_LDS_LOCAL_LIGHTS: u32 = 24u;

// Light culling cache loaded ONCE per 64 tiles (~510x total at 1080p!).
var<workgroup> wg_c_pos_r: array<vec4f, 24>;
var<workgroup> wg_c_dir_cone: array<vec4f, 24>;${
  hasRectLights
    ? "\nvar<workgroup> wg_c_right: array<vec4f, 24>;\nvar<workgroup> wg_c_up: array<vec4f, 24>;"
    : ""
}
var<workgroup> wg_c_meta: array<vec4u, 24>; // x=kind, y=twoSided/radBits, z=shadowId (0xffffffff=unshadowed)
var<workgroup> wg_ctrl: u32;
var<workgroup> wg_dir_mask: u32;
var<workgroup> wg_all_rect: atomic<u32>;
var<workgroup> wg_all_punc: atomic<u32>;
var<workgroup> wg_ctrl_cap: u32;${
  directIndRoute ? "\nvar<workgroup> wg_s1_tiles_x: u32;\nvar<workgroup> wg_s1_cap: u32;" : ""
}

// Batched workgroup job staging (1 global atomicAdd per 64 tiles -> ~510 atomics total!).
var<workgroup> wg_r_jobs: array<vec2u, 64>;
var<workgroup> wg_p_jobs: array<vec4u, 64>;
var<workgroup> wg_r_cnt: atomic<u32>;
var<workgroup> wg_p_cnt: atomic<u32>;
var<workgroup> wg_r_base: u32;
var<workgroup> wg_p_base: u32;${
  directIndRoute
    ? "\nvar<workgroup> wg_i_jobs: array<vec2u, 64>;\nvar<workgroup> wg_i_cnt: atomic<u32>;\nvar<workgroup> wg_i_base: u32;"
    : ""
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }

  let admitted_clamped = min(local_data.admitted, MAX_LDS_LOCAL_LIGHTS);
  if (lid == 0u) {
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
    let ok = abi_diff == 0u;
    wg_dir_mask = ${hasPunctualOrDir ? "directional_lights_iteration_mask(&node)" : "0u"};
    wg_ctrl_cap = deferred_closure_ctrl[6u];${
      directIndRoute
        ? "\n    wg_s1_tiles_x = deferred_closure_pool[0u].x;\n    wg_s1_cap = deferred_closure_pool[1u].x;"
        : ""
    }
    wg_ctrl = select(0u, 1u, ok) | (admitted_clamped << 8u);
  }

  if (lid < admitted_clamped) {
    let tuple = local_light_all_tuple(lid);
    let kind = tuple >> 24u;
    let slot = tuple & 0xffffffu;
    var c_meta = vec4u(3u, 0u, 0xffffffffu, 0u);${
      hasRectLights
        ? `
    if (kind == 2u) {
      let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      let is_auth = (s.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u;
      if (any(s.color != vec3f(0.0)) || is_auth) {
        let rx = max(dot(s.right_half, s.right_half), 1.0e-8);
        let ry = max(dot(s.up_half, s.up_half), 1.0e-8);
        let has_range = s.distance > 0.0 && s.distance < 1.0e18;
        let dist_cap = select(1.0e30, s.distance, has_range);
        let sh_id = select(0xffffffffu, s.shadow_id, (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u);
        wg_c_pos_r[lid] = vec4f(s.position, dist_cap);
        wg_c_dir_cone[lid] = vec4f(s.direction, 0.0);
        wg_c_right[lid] = vec4f(s.right_half, 1.0 / rx);
        wg_c_up[lid] = vec4f(s.up_half, 1.0 / ry);
        c_meta = vec4u(2u, select(0u, 1u, (s.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u), sh_id, 0u);
        atomicOr(&wg_all_rect, 1u << lid);
      }
    }`
        : ""
    }${
      hasPunctualOrDir
        ? `
    if (kind == 0u) {
      let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      if (any(s.color != vec3f(0.0))) {
        let r_bound = select(1.0e30, s.distance + s.radius, s.distance > 0.0 && s.distance < 1.0e18);
        let sh_id = select(0xffffffffu, s.shadow_id, (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u);
        wg_c_pos_r[lid] = vec4f(s.position, r_bound);
        wg_c_dir_cone[lid] = vec4f(0.0, -1.0, 0.0, -2.0);
        c_meta = vec4u(0u, bitcast<u32>(s.radius), sh_id, 0u);
        atomicOr(&wg_all_punc, 1u << lid);
      }
    } else if (kind == 1u) {
      let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      if (any(s.color != vec3f(0.0))) {
        let r_bound = select(1.0e30, s.distance + s.radius, s.distance > 0.0 && s.distance < 1.0e18);
        let sh_id = select(0xffffffffu, s.shadow_id, (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u);
        wg_c_pos_r[lid] = vec4f(s.position, r_bound);
        wg_c_dir_cone[lid] = vec4f(s.direction, s.coneCos);
        c_meta = vec4u(1u, bitcast<u32>(s.radius), sh_id, 0u);
        atomicOr(&wg_all_punc, 1u << lid);
      }
    }`
        : ""
    }
    wg_c_meta[lid] = c_meta;
  }

  let ctrl = workgroupUniformLoad(&wg_ctrl);
  let abi_ok = (ctrl & 1u) != 0u;
  let lds_cnt = (ctrl >> 8u) & 0xffu;
  let dir_mask = wg_dir_mask;
  let all_rect_mask = ${hasRectLights ? "atomicLoad(&wg_all_rect)" : "0u"};
  let all_punc_mask = ${hasPunctualOrDir ? "atomicLoad(&wg_all_punc)" : "0u"};

  let tiles_x = (dims.x + 7u) >> 3u;
  let tiles_y = (dims.y + 7u) >> 3u;
  let tx = id.x;
  let ty = id.y;

  if (tx < tiles_x && ty < tiles_y) {
    let tile_idx = ty * tiles_x + tx;
    var tile_has_local = 0u;
    var all_spilled = false;
    var tile_spilled = false;
    if (tile_idx < wg_ctrl_cap) {
      let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
      if (deferred_closure_ctrl[st] == 2u) {
        tile_spilled = true;
        all_spilled = (deferred_closure_ctrl[st + 1u] == 0xffffffffu) && (deferred_closure_ctrl[st + 2u] == 0xffffffffu);
      }
    }
    if (!all_spilled) {
      // Exact 1-texel HZB mip-2 lookup (mip 0 = 2x2, mip 1 = 4x4, mip 2 = 8x8 -> 240x135 at 1080p!).
      let max_mip = max(textureNumLevels(depth_pyramid), 1u) - 1u;
      let hzb_mip = min(2u, max_mip);
      let m_dims = max(textureDimensions(depth_pyramid, i32(hzb_mip)), vec2u(1u));
      let px0 = tx * 8u;
      let py0 = ty * 8u;
      let px1 = min(px0 + 7u, dims.x - 1u);
      let py1 = min(py0 + 7u, dims.y - 1u);
      var zmin: f32;
      var zmax: f32;
      if (hzb_mip == 2u && m_dims.x == tiles_x && m_dims.y == tiles_y) {
        let rg = textureLoad(depth_pyramid, vec2i(i32(tx), i32(ty)), 2).rg;
        zmin = rg.x;
        zmax = rg.y;
      } else {
        let hx0 = min((px0 * m_dims.x) / dims.x, m_dims.x - 1u);
        let hy0 = min((py0 * m_dims.y) / dims.y, m_dims.y - 1u);
        let hx1 = min((px1 * m_dims.x) / dims.x, m_dims.x - 1u);
        let hy1 = min((py1 * m_dims.y) / dims.y, m_dims.y - 1u);
        let r00 = textureLoad(depth_pyramid, vec2i(i32(hx0), i32(hy0)), i32(hzb_mip)).rg;
        let r10 = textureLoad(depth_pyramid, vec2i(i32(hx1), i32(hy0)), i32(hzb_mip)).rg;
        let r01 = textureLoad(depth_pyramid, vec2i(i32(hx0), i32(hy1)), i32(hzb_mip)).rg;
        let r11 = textureLoad(depth_pyramid, vec2i(i32(hx1), i32(hy1)), i32(hzb_mip)).rg;
        zmin = min(min(r00.x, r10.x), min(r01.x, r11.x));
        zmax = max(max(r00.y, r10.y), max(r01.y, r11.y));
      }

      if (zmax > 0.0) {
        let packed_tile = (tx & 0xffffu) | ((ty & 0xffffu) << 16u);
        if (!abi_ok) {
          tile_has_local = 1u;${
          hasPunctualOrDir
            ? `
          let s = atomicAdd(&wg_p_cnt, 1u);
          wg_p_jobs[s] = vec4u(packed_tile, 0x40000000u, 0u, 0u);`
            : `
          let s = atomicAdd(&wg_r_cnt, 1u);
          wg_r_jobs[s] = vec2u(packed_tile, 0x40000000u);`
        }
        } else {${
          hasLocalShadows
            ? `
          // 3x3 dilated shadow-lit bitmask: exact conservative match for +-1 half-res bilateral shadow taps.
          var tile_lit_sh = 0u;
          let sh_len = arrayLength(&tile_shadow_lit_mask);
          let ty_min = select(ty - 1u, 0u, ty == 0u);
          let ty_max = min(ty + 1u, tiles_y - 1u);
          let tx_min = select(tx - 1u, 0u, tx == 0u);
          let tx_max = min(tx + 1u, tiles_x - 1u);
          for (var sy = ty_min; sy <= ty_max; sy++) {
            let row_off = sy * tiles_x;
            for (var sx = tx_min; sx <= tx_max; sx++) {
              let idx_s = row_off + sx;
              if (idx_s < sh_len) {
                tile_lit_sh |= tile_shadow_lit_mask[idx_s];
              } else {
                tile_lit_sh = 0xffffu;
              }
            }
          }`
            : ""
        }
          var tile_rect_mask = 0u;
          var tile_punc_mask = 0u;
          if (!(zmin > 0.0)) {
            // Sky+geometry silhouette tile (zmin == 0): conservatively keep all active lights (filtered by 3x3 shadow mask).
            for (var li = 0u; li < lds_cnt; li++) {
              let c_meta = wg_c_meta[li];
              if (c_meta.x >= 3u) {
                continue;
              }${
                hasLocalShadows
                  ? `
              if (c_meta.z < 16u && (tile_lit_sh & (1u << c_meta.z)) == 0u) {
                continue;
              }`
                  : ""
              }
              if (c_meta.x == 2u) {
                tile_rect_mask |= 1u << li;
              } else {
                tile_punc_mask |= 1u << li;
              }
            }
          } else {
            let c0 = deferred_reconstruct_position(vec2u(px0, py0), dims, zmin, settings.inverse_view_projection);
            let c1 = deferred_reconstruct_position(vec2u(px1, py0), dims, zmin, settings.inverse_view_projection);
            let c2 = deferred_reconstruct_position(vec2u(px0, py1), dims, zmin, settings.inverse_view_projection);
            let c3 = deferred_reconstruct_position(vec2u(px1, py1), dims, zmin, settings.inverse_view_projection);
            let c4 = deferred_reconstruct_position(vec2u(px0, py0), dims, zmax, settings.inverse_view_projection);
            let c5 = deferred_reconstruct_position(vec2u(px1, py0), dims, zmax, settings.inverse_view_projection);
            let c6 = deferred_reconstruct_position(vec2u(px0, py1), dims, zmax, settings.inverse_view_projection);
            let c7 = deferred_reconstruct_position(vec2u(px1, py1), dims, zmax, settings.inverse_view_projection);
            let tmin = min(min(min(c0, c1), min(c2, c3)), min(min(c4, c5), min(c6, c7)));
            let tmax = max(max(max(c0, c1), max(c2, c3)), max(max(c4, c5), max(c6, c7)));
            let t_center = 0.5 * (tmin + tmax);
            let t_half_ext = tmax - t_center;
            let t_half_rad = length(t_half_ext);

            for (var li = 0u; li < lds_cnt; li++) {
              let c_meta = wg_c_meta[li];
              if (c_meta.x >= 3u) {
                continue;
              }${
                hasLocalShadows
                  ? `
              if (c_meta.z < 16u && (tile_lit_sh & (1u << c_meta.z)) == 0u) {
                continue;
              }`
                  : ""
              }
              let pos_r = wg_c_pos_r[li];
              var alive = true;${
                hasRectLights
                  ? `
              if (c_meta.x == 2u) {
                let ldir = wg_c_dir_cone[li].xyz;
                if (c_meta.y == 0u) {
                  let far_corner = select(tmin, tmax, ldir > vec3f(0.0));
                  if (dot(far_corner - pos_r.xyz, ldir) <= 0.0) {
                    alive = false;
                  }
                }
                if (alive && pos_r.w < 1.0e18) {
                  // Exact conservative directional AABB support bound: min_{p in AABB, q in Q} ||p - q|| >= R
                  // whenever |d_q|^2 - dot(|d_q|, t_half_ext) >= R * |d_q| (0 divs, up to 1.73x tighter on grazing tiles).
                  let r_v = wg_c_right[li];
                  let u_v = wg_c_up[li];
                  let rel_c = t_center - pos_r.xyz;
                  let ru = clamp(dot(rel_c, r_v.xyz) * r_v.w, -1.0, 1.0);
                  let rv = clamp(dot(rel_c, u_v.xyz) * u_v.w, -1.0, 1.0);
                  let d_q = rel_c - r_v.xyz * ru - u_v.xyz * rv;
                  let dq2 = dot(d_q, d_q);
                  let supp = dot(abs(d_q), t_half_ext);
                  if (dq2 > supp && (dq2 - supp) * (dq2 - supp) >= pos_r.w * pos_r.w * dq2) {
                    alive = false;
                  }
                }
                if (alive) {
                  tile_rect_mask |= 1u << li;
                }
                continue;
              }`
                  : ""
              }
              if (pos_r.w < 1.0e18) {
                let nearest_pt = clamp(pos_r.xyz, tmin, tmax);
                let d_vec = nearest_pt - pos_r.xyz;
                if (dot(d_vec, d_vec) >= pos_r.w * pos_r.w) {
                  alive = false;
                }
              }
              if (alive && c_meta.x == 1u) {
                let dir_cone = wg_c_dir_cone[li];
                let t_rad = t_half_rad + bitcast<f32>(c_meta.y);
                let v_tile = t_center - pos_r.xyz;
                let axis_proj = dot(v_tile, dir_cone.xyz);
                if (axis_proj < -t_rad) {
                  alive = false;
                } else if (dir_cone.w > 0.0) {
                  let sin_c = sqrt(max(1.0 - dir_cone.w * dir_cone.w, 0.0));
                  let perp = sqrt(max(dot(v_tile, v_tile) - axis_proj * axis_proj, 0.0));
                  if (perp * dir_cone.w - axis_proj * sin_c > t_rad) {
                    alive = false;
                  }
                }
              }
              if (alive) {
                tile_punc_mask |= 1u << li;
              }
            }
          }

          let has_rect = tile_rect_mask != 0u;
          let has_punc = (tile_punc_mask != 0u) || (dir_mask != 0u);
          tile_has_local = select(0u, 1u, has_rect || has_punc);${
            hasRectLights
              ? `
          if (has_rect${skipEmptyTiles || hasPunctualOrDir ? "" : " || !has_punc"}) {
            let s = atomicAdd(&wg_r_cnt, 1u);
            wg_r_jobs[s] = vec2u(packed_tile, tile_rect_mask | select(0u, 0x80000000u, has_punc));
          }`
              : ""
          }${
            hasPunctualOrDir
              ? `
          if (has_punc${skipEmptyTiles ? "" : " || !has_rect"}) {${
            directIndRoute
              ? `
            var routed_ind = false;
            if (has_punc && !tile_spilled && zmin > 0.0 && wg_s1_tiles_x != 0u && wg_s1_cap != 0u) {
              let s1_hi = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
              let s1_hdr = deferred_closure_pool[s1_hi];
              if (s1_hdr.x == 0xffffffffu && s1_hdr.y == 0xffffffffu && s1_hdr.w == ${CLOSURE_TILE_FLAG_INDEPENDENT}u) {
                let is = atomicAdd(&wg_i_cnt, 1u);
                wg_i_jobs[is] = vec2u(packed_tile, tile_punc_mask | select(0u, 0x80000000u, has_rect));
                routed_ind = true;
              }
            }
            if (!routed_ind) {
              let s = atomicAdd(&wg_p_cnt, 1u);
              wg_p_jobs[s] = vec4u(packed_tile, tile_punc_mask | select(0u, 0x80000000u, has_rect), tile_rect_mask, 0u);
            }`
              : `
            let s = atomicAdd(&wg_p_cnt, 1u);
            wg_p_jobs[s] = vec4u(packed_tile, tile_punc_mask | select(0u, 0x80000000u, has_rect), tile_rect_mask, 0u);`
          }
          }`
              : ""
          }
        }
      }
    }
    if (tile_idx < arrayLength(&local_tile_active)) {
      local_tile_active[tile_idx] = tile_has_local;
    }
  }

  workgroupBarrier();
  let r_cnt = atomicLoad(&wg_r_cnt);
  let p_cnt = atomicLoad(&wg_p_cnt);${directIndRoute ? "\n  let i_cnt = atomicLoad(&wg_i_cnt);" : ""}
  if (lid == 0u) {
    if (r_cnt > 0u) {
      wg_r_base = atomicAdd(&local_indirect[3u], r_cnt);
    }
    if (p_cnt > 0u) {
      wg_p_base = atomicAdd(&local_indirect[19u], p_cnt);
    }${
      directIndRoute
        ? `
    if (i_cnt > 0u) {
      wg_i_base = atomicAdd(&local_indirect[35u], i_cnt);
    }`
        : ""
    }
  }
  workgroupBarrier();

  let tile_stride = tiles_x * tiles_y * 4u;
  if (lid < r_cnt) {
    let base = (wg_r_base + lid) * 4u;
    if (base + 3u < tile_stride) {
      let j = wg_r_jobs[lid];
      local_jobs[base] = j.x;
      local_jobs[base + 1u] = j.y;
    }
  }
  if (lid < p_cnt) {
    let base = tile_stride + (wg_p_base + lid) * 4u;
    if (base + 3u < tile_stride * 2u) {
      let j = wg_p_jobs[lid];
      local_jobs[base] = j.x;
      local_jobs[base + 1u] = j.y;
      local_jobs[base + 2u] = j.z;
    }
  }${
    directIndRoute
      ? `
  if (lid < i_cnt) {
    let base = tile_stride * 3u + (wg_i_base + lid) * 4u;
    if (base + 3u < tile_stride * 4u) {
      let j = wg_i_jobs[lid];
      local_jobs[base] = j.x;
      local_jobs[base + 1u] = 0xffffffffu;
      local_jobs[base + 2u] = 0xffffffffu;
      local_jobs[base + 3u] = j.y;
    }
  }`
      : ""
  }
}
`;
}

/**
 * Pass 2A-0b: 1-thread indirect dispatch argument builder for Rect ([0..3]), Punctual ([16..19]),
 * and pre-routed pure-independent Punctual ([35] -> extIndirect[16..19]).
 */
export function opaqueDeferredLocalIndirectFinalizeWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> local_indirect: array<u32>;
@group(0) @binding(1) var<storage, read_write> local_ext_indirect: array<u32>;

@compute @workgroup_size(1)
fn main() {
  let stride = ${DEFERRED_DISPATCH_X_STRIDE}u;
  for (var i = 0u; i < 2u; i++) {
    let base = i * 16u;
    let count = local_indirect[base + 3u];
    local_indirect[base + 0u] = min(count, stride);
    local_indirect[base + 1u] = select(1u, (count + stride - 1u) / stride, count > 0u);
    local_indirect[base + 2u] = 1u;
  }
  let ind_count = local_indirect[35u];
  if (ind_count > 0u) {
    local_ext_indirect[16u] = min(ind_count, stride);
    local_ext_indirect[17u] = (ind_count + stride - 1u) / stride;
    local_ext_indirect[18u] = 1u;
    local_ext_indirect[19u] = ind_count;
  }
}
`;
}

export interface LocalRectOnlyFastOptions {
  readonly hasShadowedRect: boolean;
  readonly localContactShadows: boolean;
  readonly hasInd: boolean;
  readonly hasAuthoredRect: boolean;
  readonly hasScratchHdr: boolean;
  readonly useSubgroups?: boolean;
}

/**
 * Pass 2A-1: Indirect Ultra-Lean RectAreaLight-Only Kernel (1 barrier, 1.9 KiB LDS, zero depth/AABB/
 * culling/closure_ctrl/ext-atomic boilerplate, direct `inv_dist2` falloff, zero `s_f0/s_rough/s_f90`
 * live VGPRs in loop). Writes directly to `deferredLocalDirect` on rect-only tiles (~80% Atrium) and
 * to `frame.hdr` scratch ONLY on tiles overlapping punctual lights (zero full-screen copy!).
 */
export function opaqueDeferredLocalRectOnlyFastWgsl(opts: LocalRectOnlyFastOptions): string {
  const { hasShadowedRect, localContactShadows, hasInd, hasAuthoredRect, hasScratchHdr, useSubgroups = false } = opts;
  const needRanges = hasShadowedRect || localContactShadows;
  const needMeta = hasAuthoredRect || localContactShadows;
  return /* wgsl */ `${useSubgroups ? "enable subgroups;\n" : ""}
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
fn finite_f32(value: f32) -> bool {
  return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u;
}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${ltcGgxWgsl(true)}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${localFastCommonHelpersWgsl(hasShadowedRect)}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;${
  hasScratchHdr ? "\n@group(0) @binding(8) var rect_scratch_out: texture_storage_2d<rgba16float, write>;" : ""
}
@group(0) @binding(9) var<storage, read_write> local_jobs: array<u32>;
@group(0) @binding(10) var<storage, read> local_indirect: array<u32>;
@group(0) @binding(11) var<storage, read> deferred_closure_ctrl: array<u32>;
@group(0) @binding(12) var<storage, read_write> local_ext_indirect: array<atomic<u32>>;
@group(0) @binding(13) var<storage, read_write> rect_spec_jobs: array<atomic<u32>>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;${needRanges ? `\n${localLightingRangesDecl()}` : ""}${
  hasShadowedRect ? "\n@group(1) @binding(10) var local_shadow_mask: texture_2d<u32>;" : ""
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}${localContactShadows ? `\n@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

// 2.5 KiB LDS active rect light cache + precomputed per-light (cross(r,u), rr+uu, rr-uu, 2*dot(r,u)).
var<workgroup> wg_rc_pos_invd2: array<vec4f, 24>;
var<workgroup> wg_rc_col_sm: array<vec4f, 24>;
var<workgroup> wg_rc_dir_info: array<vec4f, 24>;
var<workgroup> wg_rc_right: array<vec4f, 24>;
var<workgroup> wg_rc_up: array<vec4f, 24>;
var<workgroup> wg_rc_ru_sum: array<vec4f, 24>;  // xyz = cross(r, u), w = rr + uu
var<workgroup> wg_rc_ru_diff: array<vec2f, 24>; // x = rr - uu, y = 2 * dot(r, u)${needMeta ? "\nvar<workgroup> wg_rc_meta: array<vec2u, 24>;" : ""}${
  hasAuthoredRect ? "\nvar<workgroup> wg_rc_auth_sun: array<vec3f, 24>;" : ""
}
var<workgroup> wg_spill: vec2u;
var<workgroup> wg_s1_hdr: vec4u;
var<workgroup> wg_s1_meta: vec2u;${useSubgroups ? "" : "\nvar<workgroup> wg_ext_cnt: atomic<u32>;\nvar<workgroup> wg_ext_base: u32;\nvar<workgroup> wg_spec_cnt: atomic<u32>;\nvar<workgroup> wg_spec_base: u32;"}${hasShadowedRect ? "\nvar<workgroup> wg_any_shadowed: atomic<u32>;" : ""}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }

  let job = group_id.y * ${DEFERRED_DISPATCH_X_STRIDE}u + group_id.x;
  let base = job * 4u;
  let valid_j = job < local_indirect[3u] && base + 1u < arrayLength(&local_jobs);
  var packed_tile = 0u;
  var raw_mask = 0u;
  if (valid_j) {
    packed_tile = local_jobs[base];
    raw_mask = local_jobs[base + 1u];
  }
  let rect_mask = raw_mask & 0x00ffffffu;
  let lds_cnt = min(local_data.admitted, MAX_LDS_LOCAL_LIGHTS);

  // WGSL §13.3.1 zero-initializes wg_ext_cnt automatically.
  if (lid == 0u && valid_j) {
    let meta0 = deferred_closure_pool[0u];
    let tiles_x = meta0.x;
    var s_lo = 0u;
    var s_hi = 0u;
    var s1_hdr = vec4u(0u);
    var s1_base = 0u;
    var s1_cap = 0u;
    if (tiles_x != 0u) {
      let tx = packed_tile & 0xffffu;
      let ty = packed_tile >> 16u;
      let tile_idx = ty * tiles_x + tx;
      if (tile_idx < deferred_closure_ctrl[6u]) {
        let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
        if (deferred_closure_ctrl[st] == 2u) {
          s_lo = deferred_closure_ctrl[st + 1u];
          s_hi = deferred_closure_ctrl[st + 2u];
        }
      }
      s1_cap = deferred_closure_pool[1u].x;
      if (s1_cap != 0u) {
        s1_base = meta0.w >> 2u;
        let hi = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        s1_hdr = deferred_closure_pool[hi];
      }
    }
    wg_spill = vec2u(s_lo, s_hi);
    wg_s1_hdr = s1_hdr;
    wg_s1_meta = vec2u(s1_base, s1_cap);
  }

  if (valid_j && lid < lds_cnt && ((rect_mask & (1u << lid)) != 0u)) {
    let tuple = local_light_all_tuple(lid);
    let slot = tuple & 0xffffffu;
    let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    let rx = max(dot(s.right_half, s.right_half), 1.0e-8);
    let ry = max(dot(s.up_half, s.up_half), 1.0e-8);
    let is_auth = (s.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u;
    let ru_cross = cross(s.right_half, s.up_half);
    let cross_same_dir = dot(ru_cross, s.direction) >= 0.0;
    let packed_info =
      select(0u, 1u, (s.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u) |
      select(0u, 2u, (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u) |
      select(0u, 4u, is_auth) |
      select(0u, 8u, cross_same_dir) |
      ((s.shadow_id & 0xffu) << 8u);${
        hasShadowedRect
          ? `
    if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u) {
      atomicOr(&wg_any_shadowed, 1u);
    }`
          : ""
      }
    let has_range = s.distance > 0.0 && s.distance < 1.0e18;
    let inv_d = select(0.0, 1.0 / s.distance, has_range);
    var lut_base = 0xffffffffu;${
      hasAuthoredRect
        ? `
    var sun_v = vec3f(0.0, 0.0, 1.0);
    if (is_auth) {
      lut_base = authored_rect_lut_base(&node, slot);
      if (lut_base != 0xffffffffu) {
        sun_v = vec3f(bitcast<f32>(node[lut_base]), bitcast<f32>(node[lut_base + 1u]), bitcast<f32>(node[lut_base + 2u]));
      }
    }
    wg_rc_auth_sun[lid] = sun_v;`
        : ""
    }
    wg_rc_pos_invd2[lid] = vec4f(s.position, inv_d * inv_d);
    wg_rc_col_sm[lid] = vec4f(s.color, s.quadratic_smooth);
    wg_rc_dir_info[lid] = vec4f(s.direction, bitcast<f32>(packed_info));
    wg_rc_right[lid] = vec4f(s.right_half, 1.0 / rx);
    wg_rc_up[lid] = vec4f(s.up_half, 1.0 / ry);
    wg_rc_ru_sum[lid] = vec4f(ru_cross, rx + ry);
    wg_rc_ru_diff[lid] = vec2f(rx - ry, 2.0 * dot(s.right_half, s.up_half));${needMeta ? "\n    wg_rc_meta[lid] = vec2u(tuple, lut_base);" : ""}
  }

  workgroupBarrier();
${hasShadowedRect ? "  let tile_has_shadowed = atomicLoad(&wg_any_shadowed) != 0u;\n" : ""}
  let write_to_scratch = ${hasScratchHdr ? "(raw_mask & 0x80000000u) != 0u" : "false"};
  let abi_fail = (raw_mask & 0x40000000u) != 0u;
  ${useSubgroups ? "var need_ext = false;\n  var need_spec_px = false;" : "var my_ext_slot = 0xffffffffu;\n  var my_spec_slot = 0xffffffffu;"}
  let pixel = vec2u((packed_tile & 0xffffu) * 8u + local_id.x, (packed_tile >> 16u) * 8u + local_id.y);
  if (valid_j) {
    let tile_bit = (local_id.y << 3u) | local_id.x;
    var ran_pixel = false;
    if (all(pixel < dims)) {
      let spill = wg_spill;
      let is_spilled = (spill.x | spill.y) != 0u && closure_mask_has_bit(spill.x, spill.y, tile_bit);
      if (!is_spilled) {
        let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
        if (reverse_z > 0.0 && reverse_z <= 1.0) {
          let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
          if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
            if (abi_fail) {
              textureStore(local_direct_out, vec2i(pixel), vec4f(65504.0, 65504.0, 65504.0, 0.0));
              ran_pixel = true;
            } else if (rect_mask == 0u) {
              textureStore(local_direct_out, vec2i(pixel), vec4f(0.0));
              ran_pixel = true;
            } else {
              let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
              let receives_shadow_bit = (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
              var is_rect_ext = (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT | OPAQUE_DEFERRED_FLAG_TRANSLUCENT | OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u;${
                hasInd ? "\n              var ind_kind = 0u;\n              var same_gloss_n = true;" : ""
              }
              if (!is_rect_ext) {
                let s1_hdr = wg_s1_hdr;
                if ((s1_hdr.w & ${CLOSURE_TILE_FLAG_THIN_FILM | CLOSURE_TILE_FLAG_INDEPENDENT | CLOSURE_TILE_FLAG_SLAB2}u) != 0u) {
                  let s1 = local_load_slab1_fast(s1_hdr, wg_s1_meta.x, wg_s1_meta.y, tile_bit);
                  if (s1.valid) {
                    if ((s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM}u) != 0u || closure_slab1_f90_source(s1) != 0u${hasInd ? "" : ` || (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_INDEPENDENT}u) != 0u`}) {
                      is_rect_ext = true;
                    }${
                      hasInd
                        ? ` else if ((s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_INDEPENDENT}u) != 0u) {
                      ind_kind = closure_slab1_independent_kind(s1);
                      if (ind_kind != 0u && s1.slab1.w != rt2.x) {
                        let ng_chk = closure_slab1_independent_normal(s1, mapped_normal);
                        same_gloss_n = dot(ng_chk, mapped_normal) >= 0.995;
                      }
                    }`
                        : ""
                    }
                  }
                }
              }
              if (is_rect_ext) {
                if (!write_to_scratch) {
                  ${useSubgroups ? "need_ext = true;" : "my_ext_slot = atomicAdd(&wg_ext_cnt, 1u);"}
                }
              } else {
                ran_pixel = true;
                // Exact conservative matte-vs-glossy classification (0 specular LTC VGPRs in DiffFast!):
                // When !is_spec_px, ltc_prepare_base_fast/ind_fast mathematically guarantee need_spec == false
                // so f_spec === f_diff and total_rgb = eff_radiance * (s_diff + spec_f) * f_diff (100% bit-exact!).
                let rt1 = textureLoad(deferred_rt1, vec2i(pixel), 0);
                let f0_c = rt1.rgb * rt1.rgb;
                let f0_max = max(f0_c.r, max(f0_c.g, f0_c.b));
                let rough_c = deferred_decode_base_roughness(rt1.a);
                var is_spec_px = false;
                var world_pos = vec3f(0.0);
                var pos_ready = false;
                var no_v_cached = -1.0;${
                  hasInd
                    ? `
                if (ind_kind != 0u) {
                  is_spec_px = f0_max > 1.0e-4 && (!same_gloss_n || rough_c < 0.52 || f0_max > 0.06);
                } else`
                    : ""
                } {
                  if (rough_c < 0.52 || f0_max > 0.05) {
                    is_spec_px = true;
                  } else if (rough_c < 0.76) {
                    world_pos = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
                    pos_ready = true;
                    let vd_chk = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, mapped_normal);
                    no_v_cached = clamp(dot(mapped_normal, vd_chk), 0.001, 1.0);
                    if (no_v_cached < 0.38) {
                      is_spec_px = true;
                    }
                  }
                }
                if (is_spec_px) {
                  ${useSubgroups ? "need_spec_px = true;" : "my_spec_slot = atomicAdd(&wg_spec_cnt, 1u);"}
                } else {
                  if (!pos_ready) {
                    world_pos = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
                  }${
                    hasShadowedRect
                      ? `
                  let has_vsm = tile_has_shadowed && lighting_ranges.local_shadow_meta.y > 0u && receives_shadow_bit;
                  var local_sh_mask = vec4u(0xffffffffu);
                  if (has_vsm) {
                    local_sh_mask = local_sample_half_shadow_mask(pixel, dims, reverse_z);
                  }`
                      : ""
                  }
                  var surf_ready = false;
                  var s_brdf = vec3f(0.0);
                  var s_inv_micro = 0.0;
                  var s_micro_thr2 = 0.0;
                  var total_rgb = vec3f(0.0);

                  var rmask = rect_mask;
                  while (rmask != 0u) {
                    let li = countTrailingZeros(rmask);
                    rmask &= ~(1u << li);
                    let dir_info = wg_rc_dir_info[li];
                    let info = bitcast<u32>(dir_info.w);
                    var shadow = 1.0;${
                      hasShadowedRect
                        ? `
                    let sh_id = (info >> 8u) & 0xffu;
                    if (has_vsm && (info & 2u) != 0u && sh_id < 16u) {
                      let sh_w = local_sh_mask[sh_id >> 2u];
                      shadow = f32((sh_w >> ((sh_id & 3u) * 8u)) & 0xffu) * (1.0 / 255.0);
                      if (shadow <= 0.0) {
                        continue;
                      }
                    }`
                        : ""
                    }
                    let pos_invd2 = wg_rc_pos_invd2[li];
                    let d_center = pos_invd2.xyz - world_pos;
                    let front_dot = -dot(d_center, dir_info.xyz);
                    if ((info & 1u) == 0u && front_dot <= 0.0) {
                      continue;
                    }
                    let cz = dot(d_center, mapped_normal);
                    let rz = dot(wg_rc_right[li].xyz, mapped_normal);
                    let uz = dot(wg_rc_up[li].xyz, mapped_normal);
                    let n_span = abs(rz) + abs(uz);
                    if (cz + n_span <= 0.0) {
                      continue;
                    }
                    let r_lds = wg_rc_right[li];
                    let u_lds = wg_rc_up[li];
                    let dr_c = dot(d_center, r_lds.xyz);
                    let du_c = dot(d_center, u_lds.xyz);
                    let u = clamp(-dr_c * r_lds.w, -1.0, 1.0);
                    let v = clamp(-du_c * u_lds.w, -1.0, 1.0);
                    let to_closest_vec = d_center + r_lds.xyz * u + u_lds.xyz * v;
                    let dist2 = dot(to_closest_vec, to_closest_vec);
                    let r2 = dist2 * pos_invd2.w;
                    if (r2 >= 1.0) {
                      continue;
                    }${
                      localContactShadows
                        ? `
                    if (receives_shadow_bit) {
                      let tup = wg_rc_meta[li].x;
                      let cs_ch = select(select(select(select(-1, 3, tup == lighting_ranges.local_contact_tuples.w), 2, tup == lighting_ranges.local_contact_tuples.z), 1, tup == lighting_ranges.local_contact_tuples.y), 0, tup == lighting_ranges.local_contact_tuples.x);
                      if (cs_ch >= 0 && cs_ch < i32(textureNumLayers(local_contact_shadow_mask))) {
                        let cs_dims = vec2i(textureDimensions(local_contact_shadow_mask));
                        let cs_coord = clamp(vec2i(pixel) >> vec2u(1u), vec2i(0), cs_dims - vec2i(1));
                        shadow = min(shadow, textureLoad(local_contact_shadow_mask, cs_coord, cs_ch, 0).r);
                        if (shadow <= 0.0) {
                          continue;
                        }
                      }
                    }`
                        : ""
                    }
                    if (!surf_ready) {
                      let rt0 = textureLoad(deferred_rt0, vec2i(pixel), 0);
                      let s_diff = rt0.rgb * rt0.rgb;
                      let occ_c = clamp(rt0.a, 0.0, 1.0);
                      s_inv_micro = select(inverseSqrt(1.0000001 - occ_c), 0.0, occ_c >= 0.9900001);
                      let m_thr = max(sqrt(max(1.0000001 - occ_c, 0.0)) - 0.1, 0.0);
                      s_micro_thr2 = m_thr * m_thr;${
                        hasInd
                          ? `
                      if (ind_kind != 0u) {
                        s_brdf = s_diff + select(vec3f(0.0), f0_c, f0_max > 1.0e-4);
                      } else`
                          : ""
                      } {
                        let f90_init = deferred_base_f90(rt1.a);
                        var no_v = no_v_cached;
                        if (no_v < 0.0) {
                          let vd = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, mapped_normal);
                          no_v = clamp(dot(mapped_normal, vd), 0.001, 1.0);
                        }
                        let norm = ltc_sample_norm_uv(ltc_lut_uv(rough_c, no_v));
                        let ltc_e = max(norm.x + norm.y, 1.0e-4);
                        let ltc_ms = vec3f(1.0) + f0_c * (1.0 / ltc_e - 1.0);
                        let spec_f = (f0_c * norm.x + vec3f(f90_init * norm.y)) * ltc_ms;
                        s_brdf = s_diff + spec_f;
                      }
                      surf_ready = true;
                    }
                    let w_rng = saturate(1.0 - r2 * r2);
                    let range_window = w_rng * w_rng;
                    var micro_vis = 1.0;
                    if (s_inv_micro != 0.0) {
                      var ndl_closest = dot(mapped_normal, -dir_info.xyz);
                      if (dist2 > 1.0e-10) {
                        let ndc = dot(mapped_normal, to_closest_vec);
                        if (ndc >= 0.0 && ndc * ndc >= s_micro_thr2 * dist2) {
                          ndl_closest = 1.0;
                        } else {
                          ndl_closest = ndc * inverseSqrt(dist2);
                        }
                      }
                      if (ndl_closest < 1.0) {
                        micro_vis = clamp((clamp(ndl_closest, 0.0, 1.0) + 0.1) * s_inv_micro, 0.0, 1.0);
                      }
                    }
                    let visibility = native_light_visibility(shadow, micro_vis);
                    let col_sm = wg_rc_col_sm[li];
                    var rect_le = col_sm.xyz;${
                      hasAuthoredRect
                        ? `
                    if ((info & 4u) != 0u) {
                      let wo = (-d_center) * inverseSqrt(max(dot(d_center, d_center), 1.0e-12));
                      rect_le = ee_authored_sky_lut_le_cached(
                        &node,
                        wg_rc_meta[li].y,
                        wg_rc_auth_sun[li],
                        wo,
                        -dir_info.xyz,
                        select(1.0, 0.0, front_dot > 0.0)
                      );
                    }`
                        : ""
                    }
                    let eff_radiance = rect_le * (visibility * range_window * light_quadratic_smooth_factor(dist2, col_sm.w));
                    let behind = (front_dot > 0.0) == ((info & 8u) != 0u);
                    let ru_sum = wg_rc_ru_sum[li];
                    let ru_diff = wg_rc_ru_diff[li];
                    let f_diff = ltc_eval_rect_diff_lds(
                      d_center, r_lds.xyz, u_lds.xyz, mapped_normal, cz, n_span,
                      dr_c, du_c, ru_sum.xyz, ru_sum.w, ru_diff.x, ru_diff.y, behind
                    );
                    let contrib = eff_radiance * (s_brdf * f_diff);
                    if (all(vec3<bool>(finite_f32(contrib.x), finite_f32(contrib.y), finite_f32(contrib.z)))) {
                      total_rgb += contrib;
                    }
                  }
                  let pre_exp = max(settings.camera_position_exposure.w, 1.0e-6);
                  let out_rgb = clamp(total_rgb * pre_exp, vec3f(0.0), vec3f(65504.0));${
                    hasScratchHdr
                      ? `
                  if (write_to_scratch) {
                    textureStore(rect_scratch_out, vec2i(pixel), vec4f(out_rgb, 1.0));
                  } else {
                    textureStore(local_direct_out, vec2i(pixel), vec4f(out_rgb, 0.0));
                  }`
                      : `
                  textureStore(local_direct_out, vec2i(pixel), vec4f(out_rgb, 0.0));`
                  }
                }
              }
            }
          }
        }
      }${
        hasScratchHdr
          ? `
      if (!ran_pixel && write_to_scratch) {
        textureStore(rect_scratch_out, vec2i(pixel), vec4f(0.0));
      }`
          : ""
      }
    }
  }

  ${
    useSubgroups
      ? `let tiles_x_out = (dims.x + 7u) >> 3u;
  let num_tiles_out = tiles_x_out * ((dims.y + 7u) >> 3u);
  let tile_stride = num_tiles_out * 4u;
  let ext_pix_base = tile_stride * ${hasInd ? "4u" : "3u"};
  let is_elect = subgroupElect();
  let ext_ballot = subgroupBallot(need_ext);
  let warp_ext_cnt = countOneBits(ext_ballot.x) + countOneBits(ext_ballot.y) + countOneBits(ext_ballot.z) + countOneBits(ext_ballot.w);
  let my_ext_off = subgroupExclusiveAdd(select(0u, 1u, need_ext));
  var warp_ext_base = 0u;
  if (warp_ext_cnt > 0u && is_elect) {
    let tile_idx = (packed_tile >> 16u) * tiles_x_out + (packed_tile & 0xffffu);
    if (tile_stride * 2u + tile_idx < arrayLength(&local_jobs)) {
      local_jobs[tile_stride * 2u + tile_idx] = rect_mask;
    }
    warp_ext_base = atomicAdd(&local_ext_indirect[3u], warp_ext_cnt);
    let max_ext_px = select(0u, arrayLength(&local_jobs) - ext_pix_base, arrayLength(&local_jobs) > ext_pix_base);
    let end_px = min(warp_ext_base + warp_ext_cnt, max_ext_px);
    let wgs = (end_px + 63u) >> 6u;
    if (wgs > 0u) {
      atomicMax(&local_ext_indirect[0u], min(wgs, ${DEFERRED_DISPATCH_X_STRIDE}u));
      atomicMax(&local_ext_indirect[1u], (wgs - 1u) / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
    }
  }
  let base_px = subgroupBroadcastFirst(warp_ext_base);
  if (need_ext) {
    let dst = ext_pix_base + base_px + my_ext_off;
    if (dst < arrayLength(&local_jobs)) {
      local_jobs[dst] = (pixel.x & 0xffffu) | ((pixel.y & 0xffffu) << 16u);
    }
  }
  let spec_ballot = subgroupBallot(need_spec_px);
  let warp_spec_cnt = countOneBits(spec_ballot.x) + countOneBits(spec_ballot.y) + countOneBits(spec_ballot.z) + countOneBits(spec_ballot.w);
  let my_spec_off = subgroupExclusiveAdd(select(0u, 1u, need_spec_px));
  let spec_pix_base = 4u + num_tiles_out;
  var warp_spec_base = 0u;
  if (warp_spec_cnt > 0u && is_elect) {
    let tile_idx = (packed_tile >> 16u) * tiles_x_out + (packed_tile & 0xffffu);
    if (4u + tile_idx < spec_pix_base) {
      atomicStore(&rect_spec_jobs[4u + tile_idx], raw_mask);
    }
    warp_spec_base = atomicAdd(&rect_spec_jobs[3u], warp_spec_cnt);
    let max_spec_px = select(0u, arrayLength(&rect_spec_jobs) - spec_pix_base, arrayLength(&rect_spec_jobs) > spec_pix_base);
    let end_sp = min(warp_spec_base + warp_spec_cnt, max_spec_px);
    let wgs_sp = (end_sp + 63u) >> 6u;
    if (wgs_sp > 0u) {
      atomicMax(&rect_spec_jobs[0u], min(wgs_sp, ${DEFERRED_DISPATCH_X_STRIDE}u));
      atomicMax(&rect_spec_jobs[1u], (wgs_sp - 1u) / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
    }
  }
  let spec_base = subgroupBroadcastFirst(warp_spec_base);
  if (need_spec_px) {
    let dst = spec_pix_base + spec_base + my_spec_off;
    if (dst < arrayLength(&rect_spec_jobs)) {
      atomicStore(&rect_spec_jobs[dst], (pixel.x & 0xffffu) | ((pixel.y & 0xffffu) << 16u));
    }
  }`
      : `workgroupBarrier();
  let tiles_x_out = (dims.x + 7u) >> 3u;
  let num_tiles_out = tiles_x_out * ((dims.y + 7u) >> 3u);
  let tile_stride = num_tiles_out * 4u;
  let spec_pix_base = 4u + num_tiles_out;
  if (lid == 0u) {
    let tile_idx = (packed_tile >> 16u) * tiles_x_out + (packed_tile & 0xffffu);
    let ext_cnt = select(0u, atomicLoad(&wg_ext_cnt), valid_j && !write_to_scratch);
    if (ext_cnt > 0u) {
      if (tile_stride * 2u + tile_idx < arrayLength(&local_jobs)) {
        local_jobs[tile_stride * 2u + tile_idx] = rect_mask;
      }
      let base_px = atomicAdd(&local_ext_indirect[3u], ext_cnt);
      wg_ext_base = base_px;
      let ext_pix_base = tile_stride * ${hasInd ? "4u" : "3u"};
      let max_ext_px = select(0u, arrayLength(&local_jobs) - ext_pix_base, arrayLength(&local_jobs) > ext_pix_base);
      let end_px = min(base_px + ext_cnt, max_ext_px);
      let wgs = (end_px + 63u) >> 6u;
      if (wgs > 0u) {
        atomicMax(&local_ext_indirect[0u], min(wgs, ${DEFERRED_DISPATCH_X_STRIDE}u));
        atomicMax(&local_ext_indirect[1u], (wgs - 1u) / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
      }
    }
    let spec_cnt = select(0u, atomicLoad(&wg_spec_cnt), valid_j);
    if (spec_cnt > 0u) {
      if (4u + tile_idx < spec_pix_base) {
        atomicStore(&rect_spec_jobs[4u + tile_idx], raw_mask);
      }
      let b_sp = atomicAdd(&rect_spec_jobs[3u], spec_cnt);
      wg_spec_base = b_sp;
      let max_spec_px = select(0u, arrayLength(&rect_spec_jobs) - spec_pix_base, arrayLength(&rect_spec_jobs) > spec_pix_base);
      let end_sp = min(b_sp + spec_cnt, max_spec_px);
      let wgs_sp = (end_sp + 63u) >> 6u;
      if (wgs_sp > 0u) {
        atomicMax(&rect_spec_jobs[0u], min(wgs_sp, ${DEFERRED_DISPATCH_X_STRIDE}u));
        atomicMax(&rect_spec_jobs[1u], (wgs_sp - 1u) / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
      }
    }
  }
  workgroupBarrier();
  if (my_ext_slot != 0xffffffffu) {
    let ext_pix_base = tile_stride * ${hasInd ? "4u" : "3u"};
    let dst = ext_pix_base + wg_ext_base + my_ext_slot;
    if (dst < arrayLength(&local_jobs)) {
      local_jobs[dst] = (pixel.x & 0xffffu) | ((pixel.y & 0xffffu) << 16u);
    }
  }
  if (my_spec_slot != 0xffffffffu) {
    let dst = spec_pix_base + wg_spec_base + my_spec_slot;
    if (dst < arrayLength(&rect_spec_jobs)) {
      atomicStore(&rect_spec_jobs[dst], (pixel.x & 0xffffu) | ((pixel.y & 0xffffu) << 16u));
    }
  }`
  }
}
`;
}

/**
 * Pass 2A-1b: Compacted 100%-Dense Glossy RectAreaLight Kernel (`@workgroup_size(64)`).
 * Dispatched indirectly strictly on glossy pixels (`need_spec == true`, ~35-40% of Atrium) compacted by
 * `LocalRectDiffFast` -> zero matte lanes stalling in specular LTC warps, 100% bit-exact LTC evaluation!
 * Storage buffers: 3 (or 4 when hasInd) <= 8 WebGPU Core.
 */
export function opaqueDeferredLocalRectSpecFastWgsl(opts: LocalRectOnlyFastOptions): string {
  const { hasShadowedRect, localContactShadows, hasInd, hasAuthoredRect, hasScratchHdr } = opts;
  const needRanges = hasShadowedRect || localContactShadows;
  const needMeta = hasAuthoredRect || localContactShadows;
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
fn finite_f32(value: f32) -> bool {
  return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u;
}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${ltcGgxWgsl(true)}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${hasInd ? SPARSE_CLOSURE_POOL_READ_WGSL : ""}
${localFastCommonHelpersWgsl(hasShadowedRect, hasInd)}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;${
  hasInd ? "\n@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;" : ""
}${
  hasScratchHdr ? "\n@group(0) @binding(8) var rect_scratch_out: texture_storage_2d<rgba16float, write>;" : ""
}
@group(0) @binding(13) var<storage, read> rect_spec_jobs: array<u32>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;${needRanges ? `\n${localLightingRangesDecl()}` : ""}${
  hasShadowedRect ? "\n@group(1) @binding(10) var local_shadow_mask: texture_2d<u32>;" : ""
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}${localContactShadows ? `\n@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

var<workgroup> wg_rc_pos_invd2: array<vec4f, 24>;
var<workgroup> wg_rc_col_sm: array<vec4f, 24>;
var<workgroup> wg_rc_dir_info: array<vec4f, 24>;
var<workgroup> wg_rc_right: array<vec4f, 24>;
var<workgroup> wg_rc_up: array<vec4f, 24>;
var<workgroup> wg_rc_ru_sum: array<vec4f, 24>;
var<workgroup> wg_rc_ru_diff: array<vec2f, 24>;${needMeta ? "\nvar<workgroup> wg_rc_meta: array<vec2u, 24>;" : ""}${
  hasAuthoredRect ? "\nvar<workgroup> wg_rc_auth_sun: array<vec3f, 24>;" : ""
}${hasShadowedRect ? "\nvar<workgroup> wg_any_shadowed: atomic<u32>;" : ""}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }
  let lds_cnt = min(local_data.admitted, MAX_LDS_LOCAL_LIGHTS);
  if (lid < lds_cnt) {
    let tuple = local_light_all_tuple(lid);
    if ((tuple >> 24u) == 2u) {
      let slot = tuple & 0xffffffu;
      let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      let rx = max(dot(s.right_half, s.right_half), 1.0e-8);
      let ry = max(dot(s.up_half, s.up_half), 1.0e-8);
      let is_auth = (s.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u;
      let ru_cross = cross(s.right_half, s.up_half);
      let cross_same_dir = dot(ru_cross, s.direction) >= 0.0;
      let packed_info =
        select(0u, 1u, (s.flags & ${LIGHT_FLAG_TWO_SIDED}u) != 0u) |
        select(0u, 2u, (s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u) |
        select(0u, 4u, is_auth) |
        select(0u, 8u, cross_same_dir) |
        ((s.shadow_id & 0xffu) << 8u);${
          hasShadowedRect
            ? `
      if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u) {
        atomicOr(&wg_any_shadowed, 1u);
      }`
            : ""
        }
      let has_range = s.distance > 0.0 && s.distance < 1.0e18;
      let inv_d = select(0.0, 1.0 / s.distance, has_range);
      var lut_base = 0xffffffffu;${
        hasAuthoredRect
          ? `
      var sun_v = vec3f(0.0, 0.0, 1.0);
      if (is_auth) {
        lut_base = authored_rect_lut_base(&node, slot);
        if (lut_base != 0xffffffffu) {
          sun_v = vec3f(bitcast<f32>(node[lut_base]), bitcast<f32>(node[lut_base + 1u]), bitcast<f32>(node[lut_base + 2u]));
        }
      }
      wg_rc_auth_sun[lid] = sun_v;`
          : ""
      }
      wg_rc_pos_invd2[lid] = vec4f(s.position, inv_d * inv_d);
      wg_rc_col_sm[lid] = vec4f(s.color, s.quadratic_smooth);
      wg_rc_dir_info[lid] = vec4f(s.direction, bitcast<f32>(packed_info));
      wg_rc_right[lid] = vec4f(s.right_half, 1.0 / rx);
      wg_rc_up[lid] = vec4f(s.up_half, 1.0 / ry);
      wg_rc_ru_sum[lid] = vec4f(ru_cross, rx + ry);
      wg_rc_ru_diff[lid] = vec2f(rx - ry, 2.0 * dot(s.right_half, s.up_half));${needMeta ? "\n      wg_rc_meta[lid] = vec2u(tuple, lut_base);" : ""}
    }
  }
  workgroupBarrier();
${hasShadowedRect ? "  let tile_has_shadowed = atomicLoad(&wg_any_shadowed) != 0u;\n" : ""}
  let tiles_x = (dims.x + 7u) >> 3u;
  let num_tiles = tiles_x * ((dims.y + 7u) >> 3u);
  let spec_pix_base = 4u + num_tiles;
  let idx = (group_id.y * ${DEFERRED_DISPATCH_X_STRIDE}u + group_id.x) * 64u + lid;
  let total_spec = rect_spec_jobs[3u];
  if (idx >= total_spec || spec_pix_base + idx >= arrayLength(&rect_spec_jobs)) {
    return;
  }
  let packed_xy = rect_spec_jobs[spec_pix_base + idx];
  let pixel = vec2u(packed_xy & 0xffffu, packed_xy >> 16u);
  if (any(pixel >= dims)) {
    return;
  }
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let raw_mask = rect_spec_jobs[4u + tile_idx];
  let rect_mask = raw_mask & 0x00ffffffu;
  let write_to_scratch = ${hasScratchHdr ? "(raw_mask & 0x80000000u) != 0u" : "false"};

  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let receives_shadow_bit = (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;${
    hasInd
      ? `
  var ind_kind = 0u;
  var same_gloss_n = true;
  var n_gloss = mapped_normal;
  let meta0 = deferred_closure_pool[0u];
  if (meta0.x != 0u) {
    let s1_cap = deferred_closure_pool[1u].x;
    if (s1_cap != 0u) {
      let hi = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
      if (hi < arrayLength(&deferred_closure_pool)) {
        let s1_hdr = deferred_closure_pool[hi];
        if ((s1_hdr.w & ${CLOSURE_TILE_FLAG_INDEPENDENT}u) != 0u) {
          let tbit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
          let s1 = local_load_slab1_fast(s1_hdr, meta0.w >> 2u, s1_cap, tbit);
          if (s1.valid && (s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_INDEPENDENT}u) != 0u) {
            ind_kind = closure_slab1_independent_kind(s1);
            if (ind_kind != 0u && s1.slab1.w != rt2.x) {
              n_gloss = closure_slab1_independent_normal(s1, mapped_normal);
              same_gloss_n = dot(n_gloss, mapped_normal) >= 0.995;
            }
          }
        }
      }
    }
  }`
      : ""
  }
  let world_pos = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);${
    hasShadowedRect
      ? `
  let has_vsm = tile_has_shadowed && lighting_ranges.local_shadow_meta.y > 0u && receives_shadow_bit;
  var local_sh_mask = vec4u(0xffffffffu);
  if (has_vsm) {
    local_sh_mask = local_sample_half_shadow_mask(pixel, dims, reverse_z);
  }`
      : ""
  }
  var surf_ready = false;
  var s_diff = vec3f(0.0);
  var s_inv_micro = 0.0;
  var s_micro_thr2 = 0.0;
  var ltc_ctx = LtcBaseCtx(0u, 0u, 0u, 0u);
  var spec_t1 = vec3f(0.0);
  var total_rgb = vec3f(0.0);

  var rmask = rect_mask;
  while (rmask != 0u) {
    let li = countTrailingZeros(rmask);
    rmask &= ~(1u << li);
    let dir_info = wg_rc_dir_info[li];
    let info = bitcast<u32>(dir_info.w);
    var shadow = 1.0;${
      hasShadowedRect
        ? `
    let sh_id = (info >> 8u) & 0xffu;
    if (has_vsm && (info & 2u) != 0u && sh_id < 16u) {
      let sh_w = local_sh_mask[sh_id >> 2u];
      shadow = f32((sh_w >> ((sh_id & 3u) * 8u)) & 0xffu) * (1.0 / 255.0);
      if (shadow <= 0.0) {
        continue;
      }
    }`
        : ""
    }
    let pos_invd2 = wg_rc_pos_invd2[li];
    let d_center = pos_invd2.xyz - world_pos;
    let front_dot = -dot(d_center, dir_info.xyz);
    if ((info & 1u) == 0u && front_dot <= 0.0) {
      continue;
    }
    let cz = dot(d_center, mapped_normal);
    let rz = dot(wg_rc_right[li].xyz, mapped_normal);
    let uz = dot(wg_rc_up[li].xyz, mapped_normal);
    let n_span = abs(rz) + abs(uz);
    let max_z_n = cz + n_span;${
      hasInd
        ? `
    var cz_g = cz;
    var rz_g = rz;
    var uz_g = uz;
    var max_z_g = max_z_n;
    if (!same_gloss_n) {
      cz_g = dot(d_center, n_gloss);
      rz_g = dot(wg_rc_right[li].xyz, n_gloss);
      uz_g = dot(wg_rc_up[li].xyz, n_gloss);
      max_z_g = cz_g + abs(rz_g) + abs(uz_g);
      if (max_z_n <= 0.0 && max_z_g <= 0.0) {
        continue;
      }
    } else if (max_z_n <= 0.0) {
      continue;
    }`
        : `
    if (max_z_n <= 0.0) {
      continue;
    }`
    }
    let r_lds = wg_rc_right[li];
    let u_lds = wg_rc_up[li];
    let dr_c = dot(d_center, r_lds.xyz);
    let du_c = dot(d_center, u_lds.xyz);
    let u = clamp(-dr_c * r_lds.w, -1.0, 1.0);
    let v = clamp(-du_c * u_lds.w, -1.0, 1.0);
    let to_closest_vec = d_center + r_lds.xyz * u + u_lds.xyz * v;
    let dist2 = dot(to_closest_vec, to_closest_vec);
    let r2 = dist2 * pos_invd2.w;
    if (r2 >= 1.0) {
      continue;
    }${
      localContactShadows
        ? `
    if (receives_shadow_bit) {
      let tup = wg_rc_meta[li].x;
      let cs_ch = select(select(select(select(-1, 3, tup == lighting_ranges.local_contact_tuples.w), 2, tup == lighting_ranges.local_contact_tuples.z), 1, tup == lighting_ranges.local_contact_tuples.y), 0, tup == lighting_ranges.local_contact_tuples.x);
      if (cs_ch >= 0 && cs_ch < i32(textureNumLayers(local_contact_shadow_mask))) {
        let cs_dims = vec2i(textureDimensions(local_contact_shadow_mask));
        let cs_coord = clamp(vec2i(pixel) >> vec2u(1u), vec2i(0), cs_dims - vec2i(1));
        shadow = min(shadow, textureLoad(local_contact_shadow_mask, cs_coord, cs_ch, 0).r);
        if (shadow <= 0.0) {
          continue;
        }
      }
    }`
        : ""
    }
    if (!surf_ready) {
      let rt0 = textureLoad(deferred_rt0, vec2i(pixel), 0);
      let rt1 = textureLoad(deferred_rt1, vec2i(pixel), 0);
      s_diff = rt0.rgb * rt0.rgb;
      let occ_c = clamp(rt0.a, 0.0, 1.0);
      s_inv_micro = select(inverseSqrt(1.0000001 - occ_c), 0.0, occ_c >= 0.9900001);
      let m_thr = max(sqrt(max(1.0000001 - occ_c, 0.0)) - 0.1, 0.0);
      s_micro_thr2 = m_thr * m_thr;
      let f0_init = rt1.rgb * rt1.rgb;
      let f90_init = deferred_base_f90(rt1.a);
      let rough_init = deferred_decode_base_roughness(rt1.a);
      let sn = ${hasInd ? "select(mapped_normal, n_gloss, !same_gloss_n)" : "mapped_normal"};
      let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, mapped_normal);${
        hasInd
          ? `
      if (ind_kind != 0u) {
        ltc_ctx = ltc_prepare_ind_fast(sn, view_dir, rough_init, f0_init, !same_gloss_n || !any(rt0.rgb > vec3f(3.2e-3)));
      } else {
        ltc_ctx = ltc_prepare_base_fast(sn, view_dir, rough_init, f0_init, f90_init);
      }`
          : `
      ltc_ctx = ltc_prepare_base_fast(sn, view_dir, rough_init, f0_init, f90_init);`
      }
      if (ltc_base_need_spec_full(ltc_ctx)) {
        spec_t1 = ltc_build_view_tangent(sn, view_dir);
      }
      surf_ready = true;
    }
    let w_rng = saturate(1.0 - r2 * r2);
    let range_window = w_rng * w_rng;
    var micro_vis = 1.0;
    if (s_inv_micro != 0.0) {
      var ndl_closest = dot(mapped_normal, -dir_info.xyz);
      if (dist2 > 1.0e-10) {
        let ndc = dot(mapped_normal, to_closest_vec);
        if (ndc >= 0.0 && ndc * ndc >= s_micro_thr2 * dist2) {
          ndl_closest = 1.0;
        } else {
          ndl_closest = ndc * inverseSqrt(dist2);
        }
      }
      if (ndl_closest < 1.0) {
        micro_vis = clamp((clamp(ndl_closest, 0.0, 1.0) + 0.1) * s_inv_micro, 0.0, 1.0);
      }
    }
    let visibility = native_light_visibility(shadow, micro_vis);
    let col_sm = wg_rc_col_sm[li];
    var rect_le = col_sm.xyz;${
      hasAuthoredRect
        ? `
    if ((info & 4u) != 0u) {
      let wo = (-d_center) * inverseSqrt(max(dot(d_center, d_center), 1.0e-12));
      rect_le = ee_authored_sky_lut_le_cached(
        &node,
        wg_rc_meta[li].y,
        wg_rc_auth_sun[li],
        wo,
        -dir_info.xyz,
        select(1.0, 0.0, front_dot > 0.0)
      );
    }`
        : ""
    }
    let eff_radiance = rect_le * (visibility * range_window * light_quadratic_smooth_factor(dist2, col_sm.w));
    let behind = (front_dot > 0.0) == ((info & 8u) != 0u);
    let need_spec = ltc_base_need_spec_full(ltc_ctx);
    var f_diff = 0.0;
    if (max_z_n > 0.0 && (!need_spec || any(s_diff > vec3f(1.0e-5)))) {
      let ru_sum = wg_rc_ru_sum[li];
      let ru_diff = wg_rc_ru_diff[li];
      f_diff = ltc_eval_rect_diff_lds(
        d_center, r_lds.xyz, u_lds.xyz, mapped_normal, cz, n_span,
        dr_c, du_c, ru_sum.xyz, ru_sum.w, ru_diff.x, ru_diff.y, behind
      );
    }
    var f_spec = f_diff;
    if (need_spec && ${hasInd ? "max_z_g > 0.0" : "true"}) {
      let sn_spec = ${hasInd ? "select(mapped_normal, n_gloss, !same_gloss_n)" : "mapped_normal"};
      let spec_t2 = cross(sn_spec, spec_t1);
      f_spec = ltc_eval_rect_spec_basis(d_center, r_lds.xyz, u_lds.xyz, ${hasInd ? "cz_g, rz_g, uz_g" : "cz, rz, uz"}, spec_t1, spec_t2, ltc_base_inv_m(ltc_ctx), behind);
    }
    let contrib = eff_radiance * (s_diff * f_diff + ltc_base_spec_fresnel(ltc_ctx) * f_spec);
    if (all(vec3<bool>(finite_f32(contrib.x), finite_f32(contrib.y), finite_f32(contrib.z)))) {
      total_rgb += contrib;
    }
  }
  let pre_exp = max(settings.camera_position_exposure.w, 1.0e-6);
  let out_rgb = clamp(total_rgb * pre_exp, vec3f(0.0), vec3f(65504.0));${
    hasScratchHdr
      ? `
  if (write_to_scratch) {
    textureStore(rect_scratch_out, vec2i(pixel), vec4f(out_rgb, 1.0));
  } else {
    textureStore(local_direct_out, vec2i(pixel), vec4f(out_rgb, 0.0));
  }`
      : `
  textureStore(local_direct_out, vec2i(pixel), vec4f(out_rgb, 0.0));`
  }
}
`;
}

export interface LocalPunctualFastOptions {
  readonly localShadows: boolean;
  readonly localContactShadows: boolean;
  readonly hasInd: boolean;
  readonly hasPrevRectHdr: boolean;
}

/**
 * Pass 2A-2: Indirect LDS-Cached Punctual-Only (Point/Spot/Directional) Fast Kernel.
 * Dispatched strictly on active punctual tiles (skips ~80% of Atrium, 100% LDS-cached on Classroom!),
 * 1 barrier, zero depth/AABB/culling/closure_ctrl/ext-atomic boilerplate, reads `prev_rect_hdr` ONLY
 * on tiles that overlap both Rect and Punctual lights.
 */
export function opaqueDeferredLocalPunctualFastWgsl(opts: LocalPunctualFastOptions): string {
  const { localShadows, localContactShadows, hasInd, hasPrevRectHdr } = opts;
  const needRanges = localShadows || localContactShadows;
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${DEFERRED_LOCAL_BASE_BRDF_WGSL}
${localFastCommonHelpersWgsl(localShadows)}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;${hasPrevRectHdr ? "\n@group(0) @binding(8) var prev_rect_hdr: texture_2d<f32>;" : ""}
@group(0) @binding(9) var<storage, read_write> local_jobs: array<u32>;
@group(0) @binding(10) var<storage, read> local_indirect: array<u32>;
@group(0) @binding(11) var<storage, read> deferred_closure_ctrl: array<u32>;
@group(0) @binding(12) var<storage, read_write> local_ext_indirect: array<atomic<u32>>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;${needRanges ? `\n${localLightingRangesDecl()}` : ""}${
  localShadows ? "\n@group(1) @binding(10) var local_shadow_mask: texture_2d<u32>;" : ""
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}${localContactShadows ? `\n@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

// 1.5 KiB LDS active punctual light cache (zero depth/AABB/culling scratch, zero LDS atomic contention).
var<workgroup> wg_p_pos_invd: array<vec4f, 24>; // xyz=pos, w=inv_cutoff (0 if unbounded)
var<workgroup> wg_p_col_rad: array<vec4f, 24>;  // xyz=color, w=max(radius, 0)
var<workgroup> wg_p_dir_cone: array<vec4f, 24>; // xyz=dir, w=coneCos
var<workgroup> wg_p_info: array<vec4u, 24>;     // x=kind|(flags<<2)|(shid<<18), y=bitcast(bnd2), z=penumbraCos, w=smooth
${localContactShadows ? "var<workgroup> wg_p_tuples: array<u32, 24>;" : ""}
var<workgroup> wg_dir_mask: u32;
var<workgroup> wg_spill: vec2u;
var<workgroup> wg_s1_hdr: vec4u;
var<workgroup> wg_s1_meta: vec4u; // x=s1_base, y=s1_cap, z=eon_base, w=tile_idx
var<workgroup> wg_ext_cnt: atomic<u32>;
var<workgroup> wg_ext_base: u32;${hasInd ? "" : "\nvar<workgroup> wg_ext_cnt_u: u32;"}${localShadows ? "\nvar<workgroup> wg_any_shadowed: atomic<u32>;" : ""}${
  hasInd
    ? "\nvar<workgroup> wg_ind_lo: atomic<u32>;\nvar<workgroup> wg_ind_hi: atomic<u32>;\nvar<workgroup> wg_base_any: atomic<u32>;\nvar<workgroup> wg_base_any_u: u32;"
    : ""
}

// Plain FP32 hoisted base+EON surface state (19 VGPRs vs 28 VGPRs, zero FP16 unpack in per-light loop).
// Precomputes diff_pi, f0_ms, df_ms, lv_coeff, inv_eta2, and eon_ms_pi ONCE per pixel.
struct PuncFastSurf {
  diff_pi: vec3f,
  occ: f32,
  f0_ms: vec3f,
  nov: f32,
  df_ms: vec3f,
  diel_w: f32,
  alpha: f32,
  lv_coeff: f32,
  f0_s: f32,
  ior_eff: f32,
  inv_eta2: f32,
  inv_om: f32,
  eon_af: f32,
  eon_bf: f32,
  eon_ms_pi: vec3f,
  flags: u32, // bit 0 = ready, bit 1 = has_eon
}

fn punc_ensure_surf(
  pixel: vec2u,
  mapped_normal: vec3f,
  view_dir: vec3f,
  eon_base: u32,
  tile_idx: u32,
  tile_bit: u32,
  s: ptr<function, PuncFastSurf>
) {
  if (((*s).flags & 1u) != 0u) {
    return;
  }
  let rt0 = textureLoad(deferred_rt0, vec2i(pixel), 0);
  let rt1 = textureLoad(deferred_rt1, vec2i(pixel), 0);
  let diff = rt0.rgb * rt0.rgb;
  let f0 = rt1.rgb * rt1.rgb;
  let f90 = deferred_base_f90(rt1.a);
  let rough = deferred_decode_base_roughness(rt1.a);
  let nov = saturate(dot(mapped_normal, view_dir));
  let alpha = max(rough * rough, 1.0e-4);
  let a2 = alpha * alpha;
  let ms_p = clamp(rough, 0.002, 1.0);
  let ms_p2 = ms_p * ms_p;
  let ms_e = clamp(1.0 - ms_p2 * (0.39976 + 0.24150 * nov + 0.09411 * ms_p + 1.26988 * nov * ms_p - 0.82848 * nov * nov - 0.46991 * ms_p2), 0.28, 1.0);
  let ms = vec3f(1.0) + f0 * (1.0 / ms_e - 1.0);
  let eon = local_load_eon_fast(eon_base, tile_idx, tile_bit);
  let pre = openpbr_direct_precompute(diff, f0, f90, rough, nov, eon);

  (*s).diff_pi = diff * pre.diff_trans_pi;
  (*s).occ = rt0.a;
  (*s).f0_ms = f0 * ms;
  (*s).nov = nov;
  (*s).df_ms = (vec3f(f90) - f0) * ms;
  (*s).diel_w = pre.diel_w;
  (*s).alpha = alpha;
  (*s).lv_coeff = sqrt(fma(nov * nov, 1.0 - a2, a2));
  (*s).f0_s = pre.f0_s;
  (*s).ior_eff = pre.ior_eff;
  (*s).inv_eta2 = 1.0 / (pre.ior_eff * pre.ior_eff);
  (*s).inv_om = pre.inv_one_minus_f0s;
  (*s).eon_af = pre.eon_af;
  (*s).eon_bf = pre.eon_bf;
  (*s).eon_ms_pi = pre.eon_ms_coeff * pre.diff_trans_pi;
  (*s).flags = 1u | select(0u, 2u, pre.has_eon != 0u);
}

// Algebraically identical to re_direct_base_eon_precomp_rgb with precomputed diff_pi, f0_ms,
// df_ms, lv_coeff, inv_eta2, scalar Fresnel curve, and already-computed no_l (zero FP16 unpack).
fn re_direct_punc_fast_rgb(
  inc_dir: vec3f,
  inc_col: vec3f,
  inc_rad: f32,
  no_l: f32,
  n: vec3f,
  v: vec3f,
  s: PuncFastSurf
) -> vec3f {
  let base_alpha = s.alpha;
  let no_v = s.nov;
  let hv = inc_dir + v;
  var h_spec = hv * inverseSqrt(max(dot(hv, hv), 1.0e-12));
  var no_h_spec = saturate(dot(n, h_spec));
  var vo_h_spec = saturate(dot(v, h_spec));
  var a2_spec = base_alpha * base_alpha;
  var mrp_norm_spec = 1.0;
  var lv_coeff = s.lv_coeff;
  let radius_clamped = clamp(inc_rad, 0.0, 0.95);
  if (radius_clamped > 1.0e-4) {
    let rho_h = 0.5 * radius_clamped;
    let mrp_t = smoothstep(0.35 * base_alpha, 1.15 * base_alpha, rho_h);
    let a2 = a2_spec;
    if (mrp_t > 1.0e-4) {
      let sin_r = sin(radius_clamped * mrp_t);
      let r_vec = reflect(-v, n);
      let c2r = max(dot(inc_dir, r_vec), 0.0) * r_vec - inc_dir;
      let inv_c2r = inverseSqrt(max(dot(c2r, c2r), 1.0e-12));
      let l_cand = inc_dir + c2r * clamp(sin_r * inv_c2r, 0.0, 1.0);
      let l_len2 = dot(l_cand, l_cand);
      if (l_len2 > 1.0e-12) {
        let hs_raw = l_cand * inverseSqrt(l_len2) + v;
        let hs_len2 = dot(hs_raw, hs_raw);
        if (hs_len2 > 1.0e-12) {
          h_spec = hs_raw * inverseSqrt(hs_len2);
          no_h_spec = saturate(dot(n, h_spec));
          vo_h_spec = saturate(dot(v, h_spec));
        }
      }
      mrp_norm_spec = a2 / max(a2 + mrp_t * (rho_h * rho_h) / max(vo_h_spec, 0.05), 1.0e-8);
    }
    a2_spec = clamp(a2 + (1.0 - mrp_t) * 0.0625 * radius_clamped * radius_clamped, 1.0e-8, 1.0);
    lv_coeff = sqrt(fma(no_v * no_v, 1.0 - a2_spec, a2_spec));
  }

  var f_curve = 0.0;
  if (s.diel_w <= 1.0e-4) {
    let om = 1.0 - vo_h_spec;
    let om2 = om * om;
    f_curve = om2 * om2 * om;
  } else {
    let sin2_t = max(1.0 - vo_h_spec * vo_h_spec, 0.0) * s.inv_eta2;
    var f_exact = 1.0;
    if (sin2_t < 1.0) {
      let cos_t = sqrt(max(1.0 - sin2_t, 0.0));
      let d_s = max(vo_h_spec + s.ior_eff * cos_t, 1.0e-6);
      let d_p = max(s.ior_eff * vo_h_spec + cos_t, 1.0e-6);
      let inv_sp = 1.0 / (d_s * d_p);
      let rs = (vo_h_spec - s.ior_eff * cos_t) * (d_p * inv_sp);
      let rp = (s.ior_eff * vo_h_spec - cos_t) * (d_s * inv_sp);
      f_exact = clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
    }
    let d_curve = saturate((f_exact - s.f0_s) * s.inv_om);
    if (s.diel_w >= 0.999) {
      f_curve = d_curve;
    } else {
      let om = 1.0 - vo_h_spec;
      let om2 = om * om;
      f_curve = mix(om2 * om2 * om, d_curve, s.diel_w);
    }
  }

  let lambda_v = no_l * lv_coeff;
  let lambda_l = no_v * sqrt(fma(no_l * no_l, 1.0 - a2_spec, a2_spec));
  let v_ggx = 0.5 / max(lambda_v + lambda_l, EPSILON);
  let d_ggx = D_GGX_Projected(a2_spec, n, h_spec, no_h_spec);
  let spec_term = (s.f0_ms + s.df_ms * f_curve) * (v_ggx * d_ggx * mrp_norm_spec);

  var diff_term = s.diff_pi;
  if ((s.flags & 2u) != 0u) {
    let s_eon = dot(inc_dir, v) - no_l * no_v;
    let t_eon = select(1.0, max(max(no_l, no_v), 1.0e-5), s_eon > 0.0);
    let ss = s.eon_af + s.eon_bf * (s_eon / t_eon);
    let e_l = s.eon_af + s.eon_bf * openpbr_eon_g(no_l);
    diff_term = max(diff_term * ss + s.eon_ms_pi * (1.0 - e_l), vec3f(0.0));
  }

  let contrib = inc_col * (no_l * (diff_term + spec_term));
  return select(vec3f(0.0), contrib, all(vec3<bool>(finite_f32(contrib.x), finite_f32(contrib.y), finite_f32(contrib.z))));
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }

  let tile_stride = ((dims.x + 7u) >> 3u) * ((dims.y + 7u) >> 3u) * 4u;
  let job = group_id.y * ${DEFERRED_DISPATCH_X_STRIDE}u + group_id.x;
  let base = tile_stride + job * 4u;
  let valid_j = job < local_indirect[19u] && base + 2u < tile_stride * 2u;
  var packed_tile = 0u;
  var raw_mask = 0u;
  var tile_rect_mask = 0u;
  if (valid_j) {
    packed_tile = local_jobs[base];
    raw_mask = local_jobs[base + 1u];
    tile_rect_mask = local_jobs[base + 2u];
  }
  let tile_punc_mask = raw_mask & 0x00ffffffu;
  let lds_cnt = min(local_data.admitted, MAX_LDS_LOCAL_LIGHTS);

  if (lid == 0u && valid_j) {
    wg_dir_mask = directional_lights_iteration_mask(&node);
    let meta0 = deferred_closure_pool[0u];
    let tiles_x = meta0.x;
    var s_lo = 0u;
    var s_hi = 0u;
    var s1_hdr = vec4u(0u);
    var s1_base = 0u;
    var s1_cap = 0u;
    var eon_base = 0u;
    var tile_idx = 0u;
    if (tiles_x != 0u) {
      let tx = packed_tile & 0xffffu;
      let ty = packed_tile >> 16u;
      tile_idx = ty * tiles_x + tx;
      if (tile_idx < deferred_closure_ctrl[6u]) {
        let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
        if (deferred_closure_ctrl[st] == 2u) {
          s_lo = deferred_closure_ctrl[st + 1u];
          s_hi = deferred_closure_ctrl[st + 2u];
        }
      }
      eon_base = deferred_closure_pool[2u].x;
      s1_cap = deferred_closure_pool[1u].x;
      if (s1_cap != 0u) {
        s1_base = meta0.w >> 2u;
        let hi = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        s1_hdr = deferred_closure_pool[hi];
      }
    }
    wg_spill = vec2u(s_lo, s_hi);
    wg_s1_hdr = s1_hdr;
    wg_s1_meta = vec4u(s1_base, s1_cap, eon_base, tile_idx);
  }

  let has_prev_rect = ${hasPrevRectHdr ? "(raw_mask & 0x80000000u) != 0u" : "false"};
  let abi_fail = (raw_mask & 0x40000000u) != 0u;${
    hasInd
      ? `
  // Wave 4.8H-3: Classify pixels first so 100%-independent tiles emit compact indirect jobs for
  // LocalPunctualIndFast and exit immediately without loading a single light into LDS.
  workgroupBarrier();
  let pixel = vec2u((packed_tile & 0xffffu) * 8u + local_id.x, (packed_tile >> 16u) * 8u + local_id.y);
  let tile_bit = (local_id.y << 3u) | local_id.x;
  var run_base_px = false;
  var my_ext_slot = 0xffffffffu;
  var reverse_z = 0.0;
  var rt2 = vec2u(0u);
  if (valid_j && all(pixel < dims)) {
    let spill = wg_spill;
    let is_spilled = (spill.x | spill.y) != 0u && closure_mask_has_bit(spill.x, spill.y, tile_bit);
    if (!is_spilled) {
      reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
      if (reverse_z > 0.0 && reverse_z <= 1.0) {
        rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
        if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
          if (abi_fail) {
            textureStore(local_direct_out, vec2i(pixel), vec4f(65504.0, 65504.0, 65504.0, 0.0));
          } else if (tile_punc_mask == 0u && wg_dir_mask == 0u && !has_prev_rect) {
            textureStore(local_direct_out, vec2i(pixel), vec4f(0.0));
          } else {
            let s1_meta = wg_s1_meta;
            var is_punc_ext = (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT | OPAQUE_DEFERRED_FLAG_TRANSLUCENT | OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u;
            var is_ind_px = false;
            if (!is_punc_ext) {
              let s1_hdr = wg_s1_hdr;
              if ((s1_hdr.w & ${CLOSURE_TILE_FLAG_SLAB2 | CLOSURE_TILE_FLAG_THIN_FILM | CLOSURE_TILE_FLAG_INDEPENDENT}u) != 0u) {
                let s1 = local_load_slab1_fast(s1_hdr, s1_meta.x, s1_meta.y, tile_bit);
                if (s1.valid) {
                  if ((s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM | CLOSURE_PIXEL_FLAG_SLAB2}u) != 0u || closure_slab1_f90_source(s1) != 0u) {
                    is_punc_ext = true;
                  } else if ((s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_INDEPENDENT}u) != 0u && closure_slab1_independent_kind(s1) != 0u) {
                    is_ind_px = true;
                  }
                }
              }
            }
            if (is_punc_ext) {
              my_ext_slot = atomicAdd(&wg_ext_cnt, 1u);
            } else if (is_ind_px) {
              if (tile_bit < 32u) {
                atomicOr(&wg_ind_lo, 1u << tile_bit);
              } else {
                atomicOr(&wg_ind_hi, 1u << (tile_bit - 32u));
              }
            } else {
              run_base_px = true;
              atomicOr(&wg_base_any, 1u);
            }
          }
        }
      }
    }
  }
  workgroupBarrier();
  if (valid_j && lid == 0u) {
    let ext_cnt = atomicLoad(&wg_ext_cnt);
    if (ext_cnt > 0u) {
      let tiles_x_out = (dims.x + 7u) >> 3u;
      let tile_idx_out = (packed_tile >> 16u) * tiles_x_out + (packed_tile & 0xffffu);
      if (tile_stride * 2u + tile_idx_out < tile_stride * 3u) {
        local_jobs[tile_stride * 2u + tile_idx_out] = (tile_rect_mask | tile_punc_mask) | select(0u, 0x80000000u, has_prev_rect);
      }
      let base_px = atomicAdd(&local_ext_indirect[3u], ext_cnt);
      wg_ext_base = base_px;
      let ext_pix_base = tile_stride * 4u;
      let max_ext_px = select(0u, arrayLength(&local_jobs) - ext_pix_base, arrayLength(&local_jobs) > ext_pix_base);
      let end_px = min(base_px + ext_cnt, max_ext_px);
      let wgs = (end_px + 63u) >> 6u;
      if (wgs > 0u) {
        atomicMax(&local_ext_indirect[0u], min(wgs, ${DEFERRED_DISPATCH_X_STRIDE}u));
        atomicMax(&local_ext_indirect[1u], (wgs - 1u) / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
      }
    }
    let ilo = atomicLoad(&wg_ind_lo);
    let ihi = atomicLoad(&wg_ind_hi);
    if ((ilo | ihi) != 0u) {
      let islot = atomicAdd(&local_ext_indirect[19u], 1u);
      let i_base = tile_stride * 3u + islot * 4u;
      if (i_base + 3u < tile_stride * 4u) {
        local_jobs[i_base] = packed_tile;
        local_jobs[i_base + 1u] = ilo;
        local_jobs[i_base + 2u] = ihi;
        local_jobs[i_base + 3u] = tile_punc_mask | select(0u, 0x80000000u, has_prev_rect);
        atomicMax(&local_ext_indirect[16u], min(islot + 1u, ${DEFERRED_DISPATCH_X_STRIDE}u));
        atomicMax(&local_ext_indirect[17u], islot / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
      }
    }
    wg_base_any_u = atomicLoad(&wg_base_any);
  }
  let base_any_u = workgroupUniformLoad(&wg_base_any_u);
  if (my_ext_slot != 0xffffffffu) {
    let dst = tile_stride * 4u + wg_ext_base + my_ext_slot;
    if (dst < arrayLength(&local_jobs)) {
      local_jobs[dst] = (pixel.x & 0xffffu) | ((pixel.y & 0xffffu) << 16u);
    }
  }
  if (base_any_u == 0u) {
    return;
  }`
      : ""
  }

  if (valid_j && lid < lds_cnt && ((tile_punc_mask & (1u << lid)) != 0u)) {
    let tuple = local_light_all_tuple(lid);${localContactShadows ? "\n    wg_p_tuples[lid] = tuple;" : ""}
    let kind = tuple >> 24u;
    let slot = tuple & 0xffffffu;
    if (kind == 0u) {
      let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      let l_rad = max(s.radius, 0.0);
      let has_cut = s.distance > 0.0 && s.distance < 1.0e18;
      let inv_cut = select(0.0, 1.0 / s.distance, has_cut);
      let bnd = l_rad + s.distance;
      let bnd2 = select(1.0e38, bnd * bnd, has_cut);${
        localShadows
          ? `
      if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u) {
        atomicOr(&wg_any_shadowed, 1u);
      }`
          : ""
      }
      wg_p_pos_invd[lid] = vec4f(s.position, inv_cut);
      wg_p_col_rad[lid] = vec4f(s.color, l_rad);
      wg_p_dir_cone[lid] = vec4f(0.0, -1.0, 0.0, -2.0);
      wg_p_info[lid] = vec4u(
        0u | ((s.flags & 0xffffu) << 2u) | ((s.shadow_id & 0xffu) << 18u),
        bitcast<u32>(bnd2),
        bitcast<u32>(-2.0),
        bitcast<u32>(s.quadratic_smooth)
      );
    } else if (kind == 1u) {
      let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      let l_rad = max(s.radius, 0.0);
      let has_cut = s.distance > 0.0 && s.distance < 1.0e18;
      let inv_cut = select(0.0, 1.0 / s.distance, has_cut);
      let bnd = l_rad + s.distance;
      let bnd2 = select(1.0e38, bnd * bnd, has_cut);${
        localShadows
          ? `
      if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u) {
        atomicOr(&wg_any_shadowed, 1u);
      }`
          : ""
      }
      wg_p_pos_invd[lid] = vec4f(s.position, inv_cut);
      wg_p_col_rad[lid] = vec4f(s.color, l_rad);
      wg_p_dir_cone[lid] = vec4f(s.direction, s.coneCos);
      wg_p_info[lid] = vec4u(
        1u | ((s.flags & 0xffffu) << 2u) | ((s.shadow_id & 0xffu) << 18u),
        bitcast<u32>(bnd2),
        bitcast<u32>(s.penumbraCos),
        bitcast<u32>(s.quadratic_smooth)
      );
    } else {
      wg_p_info[lid] = vec4u(2u, bitcast<u32>(0.0), 0u, 0u);
    }
  }

  workgroupBarrier();
${localShadows ? "  let tile_has_shadowed = atomicLoad(&wg_any_shadowed) != 0u;\n" : ""}${
  hasInd
    ? `
  if (run_base_px) {
    let s1_meta = wg_s1_meta;
    let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
    let world_pos = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
    var view_dir = vec3f(0.0, 0.0, 1.0);
    var view_ready = false;${
      localShadows
        ? `
    let has_vsm = tile_has_shadowed && lighting_ranges.local_shadow_meta.y > 0u && (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
    var local_sh_mask = vec4u(0xffffffffu);
    if (has_vsm) {
      local_sh_mask = local_sample_half_shadow_mask(pixel, dims, reverse_z);
    }`
        : ""
    }
    var surf = PuncFastSurf(
      vec3f(0.0), 1.0, vec3f(0.04), 0.5, vec3f(0.96), 0.0, 0.25, 0.5, 0.04, 1.5, 0.444444, 1.041667, 1.0, 0.0, vec3f(0.0), 0u
    );
    var total_rgb = vec3f(0.0);

    var d_mask = wg_dir_mask;
    while (d_mask != 0u) {
      let slot = countTrailingZeros(d_mask);
      d_mask &= ~(1u << slot);
      let ds = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      let di = get_directional_light_info(ds);
      let ndl_d = dot(mapped_normal, di.direction);
      if (ndl_d <= 0.0) {
        continue;
      }
      if (!view_ready) {
        view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, mapped_normal);
        view_ready = true;
      }
      punc_ensure_surf(pixel, mapped_normal, view_dir, s1_meta.z, s1_meta.w, tile_bit, &surf);
      let col = di.color * native_light_visibility(1.0, native_micro_aperture(ndl_d, surf.occ));
      total_rgb += re_direct_punc_fast_rgb(di.direction, col, di.radius, saturate(ndl_d), mapped_normal, view_dir, surf);
    }

    var pmask = tile_punc_mask;
    while (pmask != 0u) {
      let li = countTrailingZeros(pmask);
      pmask &= ~(1u << li);
      let info = wg_p_info[li];
      let l_kind = info.x & 3u;
      if (l_kind >= 2u) {
        continue;
      }
      let l_flags = (info.x >> 2u) & 0xffffu;
      let l_shid = (info.x >> 18u) & 0xffu;
      var shadow = 1.0;${
        localShadows
          ? `
      if (has_vsm && (l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && l_shid < 16u) {
        let sh_w = local_sh_mask[l_shid >> 2u];
        shadow = f32((sh_w >> ((l_shid & 3u) * 8u)) & 0xffu) * (1.0 / 255.0);
        if (shadow <= 0.0) {
          continue;
        }
      }`
          : ""
      }
      let pos_invd = wg_p_pos_invd[li];
      let to_l = pos_invd.xyz - world_pos;
      let dist2 = dot(to_l, to_l);
      if (dist2 >= bitcast<f32>(info.y)) {
        continue;
      }
      let ndl_raw = dot(mapped_normal, to_l);
      if (ndl_raw <= 0.0) {
        continue;
      }
      let inv_d = inverseSqrt(max(dist2, 1.0e-14));
      let l_dir = to_l * inv_d;
      let ndl = ndl_raw * inv_d;
      let center_d = dist2 * inv_d;
      let col_rad = wg_p_col_rad[li];
      let l_rad = col_rad.w;
      let r_eff = max(l_rad, 1.0e-2);
      let outside_r = center_d >= r_eff;
      let inc_rad = select(0.0, select(l_rad / r_eff, l_rad * inv_d, outside_r), l_rad > 1.0e-5);
      var atten = select(1.0 / (r_eff * r_eff), inv_d * inv_d, outside_r);
      if (pos_invd.w > 0.0) {
        let ratio = max(0.0, center_d - l_rad) * pos_invd.w;
        let r2 = ratio * ratio;
        let w = max(0.0, 1.0 - r2 * r2);
        atten *= w * w;
      }
      let smooth_m2 = bitcast<f32>(info.w);
      if (smooth_m2 > 0.0) {
        atten *= dist2 / (dist2 + smooth_m2);
      }
      if (l_kind == 1u) {
        let dir_cone = wg_p_dir_cone[li];
        let ang_cos = dot(l_dir, -dir_cone.xyz);
        let spot_att = light_get_sphere_spot_attenuation(dir_cone.w, bitcast<f32>(info.z), ang_cos, inc_rad);
        if (!(spot_att > 0.0)) {
          continue;
        }
        atten *= spot_att;
      }
      let inc_col = col_rad.xyz * atten;
      if (!any(inc_col != vec3f(0.0))) {
        continue;
      }${
        localContactShadows
          ? `
      if ((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u) {
        let tup = wg_p_tuples[li];
        let cs_ch = select(select(select(select(-1, 3, tup == lighting_ranges.local_contact_tuples.w), 2, tup == lighting_ranges.local_contact_tuples.z), 1, tup == lighting_ranges.local_contact_tuples.y), 0, tup == lighting_ranges.local_contact_tuples.x);
        if (cs_ch >= 0 && cs_ch < i32(textureNumLayers(local_contact_shadow_mask))) {
          let cs_dims = vec2i(textureDimensions(local_contact_shadow_mask));
          let cs_coord = clamp(vec2i(pixel) >> vec2u(1u), vec2i(0), cs_dims - vec2i(1));
          shadow = min(shadow, textureLoad(local_contact_shadow_mask, cs_coord, cs_ch, 0).r);
          if (shadow <= 0.0) {
            continue;
          }
        }
      }`
          : ""
      }
      if (!view_ready) {
        view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, mapped_normal);
        view_ready = true;
      }
      punc_ensure_surf(pixel, mapped_normal, view_dir, s1_meta.z, s1_meta.w, tile_bit, &surf);
      let vis_col = inc_col * native_light_visibility(shadow, native_micro_aperture(ndl, surf.occ));
      total_rgb += re_direct_punc_fast_rgb(l_dir, vis_col, inc_rad, saturate(ndl), mapped_normal, view_dir, surf);
    }

    let pre_exp = max(settings.camera_position_exposure.w, 1.0e-6);
    var out_rgb = total_rgb * pre_exp;${
      hasPrevRectHdr
        ? `
    if (has_prev_rect) {
      out_rgb += textureLoad(prev_rect_hdr, vec2i(pixel), 0).rgb;
    }`
        : ""
    }
    textureStore(local_direct_out, vec2i(pixel), vec4f(clamp(out_rgb, vec3f(0.0), vec3f(65504.0)), 0.0));
  }`
    : `
  let pixel = vec2u((packed_tile & 0xffffu) * 8u + local_id.x, (packed_tile >> 16u) * 8u + local_id.y);
  var my_ext_slot = 0xffffffffu;
  if (valid_j) {
    let tile_bit = (local_id.y << 3u) | local_id.x;
    if (all(pixel < dims)) {
      let spill = wg_spill;
      let is_spilled = (spill.x | spill.y) != 0u && closure_mask_has_bit(spill.x, spill.y, tile_bit);
      if (!is_spilled) {
        let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
        if (reverse_z > 0.0 && reverse_z <= 1.0) {
          let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
          if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
            if (abi_fail) {
              textureStore(local_direct_out, vec2i(pixel), vec4f(65504.0, 65504.0, 65504.0, 0.0));
            } else if (tile_punc_mask == 0u && wg_dir_mask == 0u && !has_prev_rect) {
              textureStore(local_direct_out, vec2i(pixel), vec4f(0.0));
            } else {
              let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
              let s1_meta = wg_s1_meta;
              var is_punc_ext = (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT | OPAQUE_DEFERRED_FLAG_TRANSLUCENT | OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u;
              if (!is_punc_ext) {
                let s1_hdr = wg_s1_hdr;
                if ((s1_hdr.w & ${CLOSURE_TILE_FLAG_SLAB2 | CLOSURE_TILE_FLAG_THIN_FILM | CLOSURE_TILE_FLAG_INDEPENDENT}u) != 0u) {
                  let s1 = local_load_slab1_fast(s1_hdr, s1_meta.x, s1_meta.y, tile_bit);
                  if (s1.valid) {
                    if ((s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM | CLOSURE_PIXEL_FLAG_SLAB2 | CLOSURE_PIXEL_FLAG_INDEPENDENT}u) != 0u || closure_slab1_f90_source(s1) != 0u) {
                      is_punc_ext = true;
                    }
                  }
                }
              }
              if (is_punc_ext) {
                my_ext_slot = atomicAdd(&wg_ext_cnt, 1u);
              } else {
                let world_pos = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
                var view_dir = vec3f(0.0, 0.0, 1.0);
                var view_ready = false;${
                  localShadows
                    ? `
                let has_vsm = tile_has_shadowed && lighting_ranges.local_shadow_meta.y > 0u && (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
                var local_sh_mask = vec4u(0xffffffffu);
                if (has_vsm) {
                  local_sh_mask = local_sample_half_shadow_mask(pixel, dims, reverse_z);
                }`
                    : ""
                }
                var surf = PuncFastSurf(
                  vec3f(0.0), 1.0, vec3f(0.04), 0.5, vec3f(0.96), 0.0, 0.25, 0.5, 0.04, 1.5, 0.444444, 1.041667, 1.0, 0.0, vec3f(0.0), 0u
                );
                var total_rgb = vec3f(0.0);

                var d_mask = wg_dir_mask;
                while (d_mask != 0u) {
                  let slot = countTrailingZeros(d_mask);
                  d_mask &= ~(1u << slot);
                  let ds = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
                  let di = get_directional_light_info(ds);
                  let ndl_d = dot(mapped_normal, di.direction);
                  if (ndl_d <= 0.0) {
                    continue;
                  }
                  if (!view_ready) {
                    view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, mapped_normal);
                    view_ready = true;
                  }
                  punc_ensure_surf(pixel, mapped_normal, view_dir, s1_meta.z, s1_meta.w, tile_bit, &surf);
                  let col = di.color * native_light_visibility(1.0, native_micro_aperture(ndl_d, surf.occ));
                  total_rgb += re_direct_punc_fast_rgb(di.direction, col, di.radius, saturate(ndl_d), mapped_normal, view_dir, surf);
                }

                var pmask = tile_punc_mask;
                while (pmask != 0u) {
                  let li = countTrailingZeros(pmask);
                  pmask &= ~(1u << li);
                  let info = wg_p_info[li];
                  let l_kind = info.x & 3u;
                  if (l_kind >= 2u) {
                    continue;
                  }
                  let l_flags = (info.x >> 2u) & 0xffffu;
                  let l_shid = (info.x >> 18u) & 0xffu;
                  var shadow = 1.0;${
                    localShadows
                      ? `
                  if (has_vsm && (l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && l_shid < 16u) {
                    let sh_w = local_sh_mask[l_shid >> 2u];
                    shadow = f32((sh_w >> ((l_shid & 3u) * 8u)) & 0xffu) * (1.0 / 255.0);
                    if (shadow <= 0.0) {
                      continue;
                    }
                  }`
                      : ""
                  }
                  let pos_invd = wg_p_pos_invd[li];
                  let to_l = pos_invd.xyz - world_pos;
                  let dist2 = dot(to_l, to_l);
                  if (dist2 >= bitcast<f32>(info.y)) {
                    continue;
                  }
                  let ndl_raw = dot(mapped_normal, to_l);
                  if (ndl_raw <= 0.0) {
                    continue;
                  }
                  let inv_d = inverseSqrt(max(dist2, 1.0e-14));
                  let l_dir = to_l * inv_d;
                  let ndl = ndl_raw * inv_d;
                  let center_d = dist2 * inv_d;
                  let col_rad = wg_p_col_rad[li];
                  let l_rad = col_rad.w;
                  let r_eff = max(l_rad, 1.0e-2);
                  let outside_r = center_d >= r_eff;
                  let inc_rad = select(0.0, select(l_rad / r_eff, l_rad * inv_d, outside_r), l_rad > 1.0e-5);
                  var atten = select(1.0 / (r_eff * r_eff), inv_d * inv_d, outside_r);
                  if (pos_invd.w > 0.0) {
                    let ratio = max(0.0, center_d - l_rad) * pos_invd.w;
                    let r2 = ratio * ratio;
                    let w = max(0.0, 1.0 - r2 * r2);
                    atten *= w * w;
                  }
                  let smooth_m2 = bitcast<f32>(info.w);
                  if (smooth_m2 > 0.0) {
                    atten *= dist2 / (dist2 + smooth_m2);
                  }
                  if (l_kind == 1u) {
                    let dir_cone = wg_p_dir_cone[li];
                    let ang_cos = dot(l_dir, -dir_cone.xyz);
                    let spot_att = light_get_sphere_spot_attenuation(dir_cone.w, bitcast<f32>(info.z), ang_cos, inc_rad);
                    if (!(spot_att > 0.0)) {
                      continue;
                    }
                    atten *= spot_att;
                  }
                  let inc_col = col_rad.xyz * atten;
                  if (!any(inc_col != vec3f(0.0))) {
                    continue;
                  }${
                    localContactShadows
                      ? `
                  if ((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u) {
                    let tup = wg_p_tuples[li];
                    let cs_ch = select(select(select(select(-1, 3, tup == lighting_ranges.local_contact_tuples.w), 2, tup == lighting_ranges.local_contact_tuples.z), 1, tup == lighting_ranges.local_contact_tuples.y), 0, tup == lighting_ranges.local_contact_tuples.x);
                    if (cs_ch >= 0 && cs_ch < i32(textureNumLayers(local_contact_shadow_mask))) {
                      let cs_dims = vec2i(textureDimensions(local_contact_shadow_mask));
                      let cs_coord = clamp(vec2i(pixel) >> vec2u(1u), vec2i(0), cs_dims - vec2i(1));
                      shadow = min(shadow, textureLoad(local_contact_shadow_mask, cs_coord, cs_ch, 0).r);
                      if (shadow <= 0.0) {
                        continue;
                      }
                    }
                  }`
                      : ""
                  }
                  if (!view_ready) {
                    view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, mapped_normal);
                    view_ready = true;
                  }
                  punc_ensure_surf(pixel, mapped_normal, view_dir, s1_meta.z, s1_meta.w, tile_bit, &surf);
                  let vis_col = inc_col * native_light_visibility(shadow, native_micro_aperture(ndl, surf.occ));
                  total_rgb += re_direct_punc_fast_rgb(l_dir, vis_col, inc_rad, saturate(ndl), mapped_normal, view_dir, surf);
                }

                let pre_exp = max(settings.camera_position_exposure.w, 1.0e-6);
                var out_rgb = total_rgb * pre_exp;${
                  hasPrevRectHdr
                    ? `
                if (has_prev_rect) {
                  out_rgb += textureLoad(prev_rect_hdr, vec2i(pixel), 0).rgb;
                }`
                    : ""
                }
                textureStore(local_direct_out, vec2i(pixel), vec4f(clamp(out_rgb, vec3f(0.0), vec3f(65504.0)), 0.0));
              }
            }
          }
        }
      }
    }
  }

  workgroupBarrier();
  if (lid == 0u) {
    let ext_cnt = select(0u, atomicLoad(&wg_ext_cnt), valid_j);
    wg_ext_cnt_u = ext_cnt;
    if (ext_cnt > 0u) {
      let tiles_x_out = (dims.x + 7u) >> 3u;
      let tile_idx_out = (packed_tile >> 16u) * tiles_x_out + (packed_tile & 0xffffu);
      if (tile_stride * 2u + tile_idx_out < tile_stride * 3u) {
        local_jobs[tile_stride * 2u + tile_idx_out] = (tile_rect_mask | tile_punc_mask) | select(0u, 0x80000000u, has_prev_rect);
      }
      let base_px = atomicAdd(&local_ext_indirect[3u], ext_cnt);
      wg_ext_base = base_px;
      let ext_pix_base = tile_stride * 3u;
      let max_ext_px = select(0u, arrayLength(&local_jobs) - ext_pix_base, arrayLength(&local_jobs) > ext_pix_base);
      let end_px = min(base_px + ext_cnt, max_ext_px);
      let wgs = (end_px + 63u) >> 6u;
      if (wgs > 0u) {
        atomicMax(&local_ext_indirect[0u], min(wgs, ${DEFERRED_DISPATCH_X_STRIDE}u));
        atomicMax(&local_ext_indirect[1u], (wgs - 1u) / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
      }
    }
  }
  if (workgroupUniformLoad(&wg_ext_cnt_u) > 0u && my_ext_slot != 0xffffffffu) {
    let dst = tile_stride * 3u + wg_ext_base + my_ext_slot;
    if (dst < arrayLength(&local_jobs)) {
      local_jobs[dst] = (pixel.x & 0xffffu) | ((pixel.y & 0xffffu) << 16u);
    }
  }`
}
}
`;
}

export interface LocalPunctualIndFastOptions {
  readonly localShadows: boolean;
  readonly localContactShadows: boolean;
  readonly hasPrevRectHdr: boolean;
}

/**
 * Pass 2A-2b (Wave 4.8H-3): Ultra-lean (~30 VGPR, 0 spill) indirect punctual kernel dedicated to
 * independent source closures (`legacy-diffuse-glossy`). Compiled and dispatched ONLY when
 * `hasIndependentSourceClosures === true` (0 B / 0 dispatches on OpenPBR scenes like Atrium/Barcelona/Lone Monk).
 */
export function opaqueDeferredLocalPunctualIndFastWgsl(opts: LocalPunctualIndFastOptions): string {
  const { localShadows, localContactShadows, hasPrevRectHdr } = opts;
  const needRanges = localShadows || localContactShadows;
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
fn finite_f32(value: f32) -> bool {
  return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u;
}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${AUTHORED_INDEPENDENT_CLOSURE_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${localFastCommonHelpersWgsl(localShadows)}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;${hasPrevRectHdr ? "\n@group(0) @binding(8) var prev_rect_hdr: texture_2d<f32>;" : ""}
@group(0) @binding(9) var<storage, read> local_jobs: array<u32>;
@group(0) @binding(10) var<storage, read> local_indirect: array<u32>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;${needRanges ? `\n${localLightingRangesDecl()}` : ""}${
  localShadows ? "\n@group(1) @binding(10) var local_shadow_mask: texture_2d<u32>;" : ""
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}${localContactShadows ? `\n@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

var<workgroup> wg_p_pos_invd: array<vec4f, 24>;
var<workgroup> wg_p_col_rad: array<vec4f, 24>;
var<workgroup> wg_p_dir_cone: array<vec4f, 24>;
var<workgroup> wg_p_info: array<vec4u, 24>;
${localContactShadows ? "var<workgroup> wg_p_tuples: array<u32, 24>;" : ""}
var<workgroup> wg_dir_mask: u32;
var<workgroup> wg_s1_hdr: vec4u;
var<workgroup> wg_s1_meta: vec2u;${localShadows ? "\nvar<workgroup> wg_any_shadowed: atomic<u32>;" : ""}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }

  let tile_stride = ((dims.x + 7u) >> 3u) * ((dims.y + 7u) >> 3u) * 4u;
  let job = group_id.y * ${DEFERRED_DISPATCH_X_STRIDE}u + group_id.x;
  let base = tile_stride * 3u + job * 4u;
  let valid_j = job < local_indirect[19u] && base + 3u < arrayLength(&local_jobs);
  var job_v = vec4u(0u);
  if (valid_j) {
    job_v = vec4u(local_jobs[base], local_jobs[base + 1u], local_jobs[base + 2u], local_jobs[base + 3u]);
  }
  let tile_punc_mask = job_v.w & 0x00ffffffu;
  let lds_cnt = min(local_data.admitted, MAX_LDS_LOCAL_LIGHTS);

  if (lid == 0u && valid_j) {
    wg_dir_mask = directional_lights_iteration_mask(&node);
    let meta0 = deferred_closure_pool[0u];
    let tiles_x = meta0.x;
    var s1_hdr = vec4u(0u);
    var s1_base = 0u;
    var s1_cap = 0u;
    if (tiles_x != 0u) {
      let tx = job_v.x & 0xffffu;
      let ty = job_v.x >> 16u;
      let tile_idx = ty * tiles_x + tx;
      s1_cap = deferred_closure_pool[1u].x;
      if (s1_cap != 0u) {
        s1_base = meta0.w >> 2u;
        let hi = ${SPARSE_CLOSURE_POOL_META_V4}u + tile_idx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        s1_hdr = deferred_closure_pool[hi];
      }
    }
    wg_s1_hdr = s1_hdr;
    wg_s1_meta = vec2u(s1_base, s1_cap);
  }

  if (valid_j && lid < lds_cnt && ((tile_punc_mask & (1u << lid)) != 0u)) {
    let tuple = local_light_all_tuple(lid);${localContactShadows ? "\n    wg_p_tuples[lid] = tuple;" : ""}
    let kind = tuple >> 24u;
    let slot = tuple & 0xffffffu;
    if (kind == 0u) {
      let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      let l_rad = max(s.radius, 0.0);
      let has_cut = s.distance > 0.0 && s.distance < 1.0e18;
      let inv_cut = select(0.0, 1.0 / s.distance, has_cut);
      let bnd = l_rad + s.distance;
      let bnd2 = select(1.0e38, bnd * bnd, has_cut);${
        localShadows
          ? `
      if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u) {
        atomicOr(&wg_any_shadowed, 1u);
      }`
          : ""
      }
      wg_p_pos_invd[lid] = vec4f(s.position, inv_cut);
      wg_p_col_rad[lid] = vec4f(s.color, l_rad);
      wg_p_dir_cone[lid] = vec4f(0.0, -1.0, 0.0, -2.0);
      wg_p_info[lid] = vec4u(
        0u | ((s.flags & 0xffffu) << 2u) | ((s.shadow_id & 0xffu) << 18u),
        bitcast<u32>(bnd2),
        bitcast<u32>(-2.0),
        bitcast<u32>(s.quadratic_smooth)
      );
    } else if (kind == 1u) {
      let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      let l_rad = max(s.radius, 0.0);
      let has_cut = s.distance > 0.0 && s.distance < 1.0e18;
      let inv_cut = select(0.0, 1.0 / s.distance, has_cut);
      let bnd = l_rad + s.distance;
      let bnd2 = select(1.0e38, bnd * bnd, has_cut);${
        localShadows
          ? `
      if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u) {
        atomicOr(&wg_any_shadowed, 1u);
      }`
          : ""
      }
      wg_p_pos_invd[lid] = vec4f(s.position, inv_cut);
      wg_p_col_rad[lid] = vec4f(s.color, l_rad);
      wg_p_dir_cone[lid] = vec4f(s.direction, s.coneCos);
      wg_p_info[lid] = vec4u(
        1u | ((s.flags & 0xffffu) << 2u) | ((s.shadow_id & 0xffu) << 18u),
        bitcast<u32>(bnd2),
        bitcast<u32>(s.penumbraCos),
        bitcast<u32>(s.quadratic_smooth)
      );
    } else {
      wg_p_info[lid] = vec4u(2u, bitcast<u32>(0.0), 0u, 0u);
    }
  }

  workgroupBarrier();
  if (!valid_j) {
    return;
  }
  let tile_bit = (local_id.y << 3u) | local_id.x;
  if (!closure_mask_has_bit(job_v.y, job_v.z, tile_bit)) {
    return;
  }
${localShadows ? "  let tile_has_shadowed = atomicLoad(&wg_any_shadowed) != 0u;\n" : ""}  let packed_tile = job_v.x;
  let pixel = vec2u((packed_tile & 0xffffu) * 8u + local_id.x, (packed_tile >> 16u) * 8u + local_id.y);
  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let s1 = local_load_slab1_fast(wg_s1_hdr, wg_s1_meta.x, wg_s1_meta.y, tile_bit);
  let ind_kind = closure_slab1_independent_kind(s1);
  let same_gloss_n = s1.slab1.w == rt2.x;
  let n_gloss = select(closure_slab1_independent_normal(s1, mapped_normal), mapped_normal, same_gloss_n);
  let world_pos = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);${
    localShadows
      ? `
  let has_vsm = tile_has_shadowed && lighting_ranges.local_shadow_meta.y > 0u && (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
  var local_sh_mask = vec4u(0xffffffffu);
  if (has_vsm) {
    local_sh_mask = local_sample_half_shadow_mask(pixel, dims, reverse_z);
  }`
      : ""
  }
  var surf_ready = false;
  var view_dir = vec3f(0.0, 0.0, 1.0);
  var s_inv_micro = 0.0;
  var ind_ctx = AuthoredIndPixelCtx(vec3f(0.0), 0.25, vec3f(0.0), 0.0625, mapped_normal, 0.0, 0.0, 0u);
  var total_rgb = vec3f(0.0);

  var d_mask = wg_dir_mask;
  while (d_mask != 0u) {
    let slot = countTrailingZeros(d_mask);
    d_mask &= ~(1u << slot);
    let ds = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    let di = get_directional_light_info(ds);
    let ndl_d = dot(mapped_normal, di.direction);
    let nlg_d = select(dot(n_gloss, di.direction), ndl_d, same_gloss_n);
    if (ndl_d <= 0.0 && nlg_d <= 0.0) {
      continue;
    }
    if (!surf_ready) {
      let rt0 = textureLoad(deferred_rt0, vec2i(pixel), 0);
      let rt1 = textureLoad(deferred_rt1, vec2i(pixel), 0);
      let occ_c = clamp(rt0.a, 0.0, 1.0);
      s_inv_micro = select(inverseSqrt(1.0000001 - occ_c), 0.0, occ_c >= 0.999999);
      view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, mapped_normal);
      ind_ctx = authored_ind_prepare_pixel(
        ind_kind,
        rt0.rgb * rt0.rgb,
        rt1.rgb * rt1.rgb,
        deferred_decode_base_roughness(rt1.a),
        mapped_normal,
        n_gloss,
        view_dir
      );
      surf_ready = true;
    }
    let micro_d = select(clamp((clamp(ndl_d, 0.0, 1.0) + 0.1) * s_inv_micro, 0.0, 1.0), 1.0, s_inv_micro == 0.0);
    let col = di.color * native_light_visibility(1.0, micro_d);
    let c = col * authored_independent_directional_disk_ctx(ind_kind, ind_ctx, mapped_normal, n_gloss, view_dir, di.direction, ndl_d, nlg_d, di.radius);
    if (all(vec3<bool>(finite_f32(c.x), finite_f32(c.y), finite_f32(c.z)))) {
      total_rgb += c;
    }
  }

  var pmask = tile_punc_mask;
  while (pmask != 0u) {
    let li = countTrailingZeros(pmask);
    pmask &= ~(1u << li);
    let info = wg_p_info[li];
    let l_kind = info.x & 3u;
    if (l_kind >= 2u) {
      continue;
    }
    let l_flags = (info.x >> 2u) & 0xffffu;
    let l_shid = (info.x >> 18u) & 0xffu;
    var shadow = 1.0;${
      localShadows
        ? `
    if (has_vsm && (l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && l_shid < 16u) {
      let sh_w = local_sh_mask[l_shid >> 2u];
      shadow = f32((sh_w >> ((l_shid & 3u) * 8u)) & 0xffu) * (1.0 / 255.0);
      if (shadow <= 0.0) {
        continue;
      }
    }`
        : ""
    }
    let pos_invd = wg_p_pos_invd[li];
    let to_l = pos_invd.xyz - world_pos;
    let dist2 = dot(to_l, to_l);
    if (dist2 >= bitcast<f32>(info.y)) {
      continue;
    }
    let ndl_raw = dot(mapped_normal, to_l);
    let nlg_raw = select(dot(n_gloss, to_l), ndl_raw, same_gloss_n);
    if (ndl_raw <= 0.0 && nlg_raw <= 0.0) {
      continue;
    }
    let inv_d = inverseSqrt(max(dist2, 1.0e-14));
    let l_dir = to_l * inv_d;
    let ndl = ndl_raw * inv_d;
    let nlg = nlg_raw * inv_d;
    let center_d = dist2 * inv_d;
    let col_rad = wg_p_col_rad[li];
    let l_rad = col_rad.w;
    let r_eff = max(l_rad, 1.0e-2);
    let outside_r = center_d >= r_eff;
    let inc_rad = select(0.0, select(l_rad / r_eff, l_rad * inv_d, outside_r), l_rad > 1.0e-5);
    var atten = select(1.0 / (r_eff * r_eff), inv_d * inv_d, outside_r);
    if (pos_invd.w > 0.0) {
      let ratio = max(0.0, center_d - l_rad) * pos_invd.w;
      let r2 = ratio * ratio;
      let w = max(0.0, 1.0 - r2 * r2);
      atten *= w * w;
    }
    let smooth_m2 = bitcast<f32>(info.w);
    if (smooth_m2 > 0.0) {
      atten *= dist2 / (dist2 + smooth_m2);
    }
    if (l_kind == 1u) {
      let dir_cone = wg_p_dir_cone[li];
      let ang_cos = dot(l_dir, -dir_cone.xyz);
      let spot_att = light_get_sphere_spot_attenuation(dir_cone.w, bitcast<f32>(info.z), ang_cos, inc_rad);
      if (!(spot_att > 0.0)) {
        continue;
      }
      atten *= spot_att;
    }
    let inc_col = col_rad.xyz * atten;
    if (!any(inc_col != vec3f(0.0))) {
      continue;
    }${
      localContactShadows
        ? `
    if ((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u) {
      let tup = wg_p_tuples[li];
      let cs_ch = select(select(select(select(-1, 3, tup == lighting_ranges.local_contact_tuples.w), 2, tup == lighting_ranges.local_contact_tuples.z), 1, tup == lighting_ranges.local_contact_tuples.y), 0, tup == lighting_ranges.local_contact_tuples.x);
      if (cs_ch >= 0 && cs_ch < i32(textureNumLayers(local_contact_shadow_mask))) {
        let cs_dims = vec2i(textureDimensions(local_contact_shadow_mask));
        let cs_coord = clamp(vec2i(pixel) >> vec2u(1u), vec2i(0), cs_dims - vec2i(1));
        shadow = min(shadow, textureLoad(local_contact_shadow_mask, cs_coord, cs_ch, 0).r);
        if (shadow <= 0.0) {
          continue;
        }
      }
    }`
        : ""
    }
    if (!surf_ready) {
      let rt0 = textureLoad(deferred_rt0, vec2i(pixel), 0);
      let rt1 = textureLoad(deferred_rt1, vec2i(pixel), 0);
      let occ_c = clamp(rt0.a, 0.0, 1.0);
      s_inv_micro = select(inverseSqrt(1.0000001 - occ_c), 0.0, occ_c >= 0.999999);
      view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, mapped_normal);
      ind_ctx = authored_ind_prepare_pixel(
        ind_kind,
        rt0.rgb * rt0.rgb,
        rt1.rgb * rt1.rgb,
        deferred_decode_base_roughness(rt1.a),
        mapped_normal,
        n_gloss,
        view_dir
      );
      surf_ready = true;
    }
    let micro_p = select(clamp((clamp(ndl, 0.0, 1.0) + 0.1) * s_inv_micro, 0.0, 1.0), 1.0, s_inv_micro == 0.0);
    let vis_col = inc_col * native_light_visibility(shadow, micro_p);
    let c = vis_col * authored_independent_directional_disk_ctx(ind_kind, ind_ctx, mapped_normal, n_gloss, view_dir, l_dir, ndl, nlg, inc_rad);
    if (all(vec3<bool>(finite_f32(c.x), finite_f32(c.y), finite_f32(c.z)))) {
      total_rgb += c;
    }
  }

  let pre_exp = max(settings.camera_position_exposure.w, 1.0e-6);
  var out_rgb = total_rgb * pre_exp;${
    hasPrevRectHdr
      ? `
  if ((job_v.w & 0x80000000u) != 0u) {
    out_rgb += textureLoad(prev_rect_hdr, vec2i(pixel), 0).rgb;
  }`
      : ""
  }
  textureStore(local_direct_out, vec2i(pixel), vec4f(clamp(out_rgb, vec3f(0.0), vec3f(65504.0)), 0.0));
}
`;
}

export interface LocalLightExtOptions {
  readonly localShadows: boolean;
  readonly localContactShadows: boolean;
  readonly hasRectAreaLights: boolean;
  readonly hasAuthoredRect: boolean;
  readonly hasPrevRectHdr: boolean;
  readonly hasInd?: boolean;
}

/**
 * Pass 2A-3: Indirect 1D-Compacted Extended-Closure Kernel (100% active lanes, 1 barrier).
 * Consumes compacted pixel coordinates at `local_jobs[ext_pix_base + linear_idx]` and per-tile
 * culled light masks at `local_jobs[2*tile_stride + tile_idx]`, loading admitted scene lights
 * into LDS ONCE per 64-pixel workgroup.
 */
export function opaqueDeferredLocalLightExtWgsl(opts: LocalLightExtOptions): string {
  const { localShadows, localContactShadows, hasRectAreaLights, hasAuthoredRect, hasPrevRectHdr, hasInd = false } = opts;
  const needRanges = localShadows || localContactShadows;
  const extPixStrideMul = hasInd ? 4 : 3;
  return /* wgsl */ `
override HAS_COAT: bool = true;
override HAS_TRANSLUCENCY: bool = true;
override HAS_SLAB2: bool = true;
override HAS_THIN_FILM: bool = true;
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
const EPSILON: f32 = 1e-6;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_WGSL}
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}${hasRectAreaLights ? `\n${ltcGgxWgsl(true)}` : ""}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${DEFERRED_LOCAL_UNPACK_WGSL}
${localFastCommonHelpersWgsl(localShadows)}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;${hasPrevRectHdr ? "\n@group(0) @binding(8) var prev_rect_hdr: texture_2d<f32>;" : ""}
@group(0) @binding(9) var<storage, read> local_jobs: array<u32>;
@group(0) @binding(10) var<storage, read> local_indirect: array<u32>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;${needRanges ? `\n${localLightingRangesDecl()}` : ""}${
  localShadows ? "\n@group(1) @binding(10) var local_shadow_mask: texture_2d<u32>;" : ""
}
${localLightConsumerHelpersWgsl("local_data", "local_light")}${localContactShadows ? `\n@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

var<workgroup> wg_e_pos_dist: array<vec4f, 24>;
var<workgroup> wg_e_col_rad: array<vec4f, 24>;
var<workgroup> wg_e_dir_cone: array<vec4f, 24>;
var<workgroup> wg_e_right_pen: array<vec4f, 24>;
var<workgroup> wg_e_up_sm: array<vec4f, 24>;
var<workgroup> wg_e_info: array<vec4u, 24>;${hasAuthoredRect ? "\nvar<workgroup> wg_e_auth_sun: array<vec3f, 24>;" : ""}
var<workgroup> wg_e_punc_mask: atomic<u32>;
var<workgroup> wg_e_rect_mask: atomic<u32>;${localShadows ? "\nvar<workgroup> wg_e_any_shadowed: atomic<u32>;" : ""}

@compute @workgroup_size(64, 1, 1)
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }

  let tiles_x = (dims.x + 7u) >> 3u;
  let tile_stride = tiles_x * ((dims.y + 7u) >> 3u) * 4u;
  let ext_pix_base = tile_stride * ${extPixStrideMul}u;
  let total_ext_px = local_indirect[3u];
  let wg_base_px = (group_id.y * ${DEFERRED_DISPATCH_X_STRIDE}u + group_id.x) * 64u;
  let lds_cnt = min(local_data.admitted, MAX_LDS_LOCAL_LIGHTS);

  // Stage 1: Load admitted scene lights into LDS ONCE per 64-pixel workgroup (1 barrier total).
  if (wg_base_px < total_ext_px && lid < lds_cnt) {
    let tuple = local_light_all_tuple(lid);
    let kind = tuple >> 24u;
    let slot = tuple & 0xffffffu;
    if (kind == 0u) {
      let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      wg_e_pos_dist[lid] = vec4f(s.position, s.distance);
      wg_e_col_rad[lid] = vec4f(s.color, s.radius);
      wg_e_dir_cone[lid] = vec4f(0.0, -1.0, 0.0, -2.0);
      wg_e_right_pen[lid] = vec4f(0.0, 0.0, 0.0, -2.0);
      wg_e_up_sm[lid] = vec4f(0.0, 0.0, 0.0, s.quadratic_smooth);
      wg_e_info[lid] = vec4u(0u, (s.flags & 0xffffu) | ((s.shadow_id & 0xffffu) << 16u), tuple, 0xffffffffu);
      atomicOr(&wg_e_punc_mask, 1u << lid);${
        localShadows
          ? `
      if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u) {
        atomicOr(&wg_e_any_shadowed, 1u);
      }`
          : ""
      }
    } else if (kind == 1u) {
      let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      wg_e_pos_dist[lid] = vec4f(s.position, s.distance);
      wg_e_col_rad[lid] = vec4f(s.color, s.radius);
      wg_e_dir_cone[lid] = vec4f(s.direction, s.coneCos);
      wg_e_right_pen[lid] = vec4f(0.0, 0.0, 0.0, s.penumbraCos);
      wg_e_up_sm[lid] = vec4f(0.0, 0.0, 0.0, s.quadratic_smooth);
      wg_e_info[lid] = vec4u(1u, (s.flags & 0xffffu) | ((s.shadow_id & 0xffffu) << 16u), tuple, 0xffffffffu);
      atomicOr(&wg_e_punc_mask, 1u << lid);${
        localShadows
          ? `
      if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u) {
        atomicOr(&wg_e_any_shadowed, 1u);
      }`
          : ""
      }
    }${
      hasRectAreaLights
        ? ` else {
      let s = ${RECT_AREA_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      let is_auth = (s.flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u;
      var lut_base = 0xffffffffu;${
        hasAuthoredRect
          ? `
      var sun_v = vec3f(0.0, 0.0, 1.0);
      if (is_auth) {
        lut_base = authored_rect_lut_base(&node, slot);
        if (lut_base != 0xffffffffu) {
          sun_v = vec3f(bitcast<f32>(node[lut_base]), bitcast<f32>(node[lut_base + 1u]), bitcast<f32>(node[lut_base + 2u]));
        }
      }
      wg_e_auth_sun[lid] = sun_v;`
          : ""
      }
      let inv_rx = 1.0 / max(dot(s.right_half, s.right_half), 1.0e-8);
      let inv_ry = 1.0 / max(dot(s.up_half, s.up_half), 1.0e-8);
      let has_range = s.distance > 0.0 && s.distance < 1.0e18;
      let inv_d = select(0.0, 1.0 / s.distance, has_range);
      let ru_cross = cross(s.right_half, s.up_half);
    let cross_same_dir = dot(ru_cross, s.direction) >= 0.0;
      let rect_flags = (s.flags & 0x7fffu) | select(0u, 0x8000u, cross_same_dir);
      wg_e_pos_dist[lid] = vec4f(s.position, inv_d * inv_d);
      wg_e_col_rad[lid] = vec4f(s.color, inv_ry);
      wg_e_dir_cone[lid] = vec4f(s.direction, 0.0);
      wg_e_right_pen[lid] = vec4f(s.right_half, inv_rx);
      wg_e_up_sm[lid] = vec4f(s.up_half, s.quadratic_smooth);
      wg_e_info[lid] = vec4u(2u, rect_flags | ((s.shadow_id & 0xffffu) << 16u), tuple, lut_base);
      atomicOr(&wg_e_rect_mask, 1u << lid);${
        localShadows
          ? `
      if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 16u) {
        atomicOr(&wg_e_any_shadowed, 1u);
      }`
          : ""
      }
    }`
        : ""
    }
  }
  workgroupBarrier();
  let linear_idx = wg_base_px + lid;
  if (linear_idx >= total_ext_px || ext_pix_base + linear_idx >= arrayLength(&local_jobs)) {
    return;
  }
  let packed_px = local_jobs[ext_pix_base + linear_idx];
  let pixel = vec2u(packed_px & 0xffffu, packed_px >> 16u);
  if (any(pixel >= dims)) {
    return;
  }
  let tile_idx = (pixel.y >> 3u) * tiles_x + (pixel.x >> 3u);
  let raw_job_mask = select(0x00ffffffu, local_jobs[tile_stride * 2u + tile_idx], tile_stride * 2u + tile_idx < tile_stride * 3u);
  let tile_light_mask = raw_job_mask & 0x00ffffffu;
  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;

  let world_pos = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - world_pos, mapped_normal);
  let local_s1 = closure_pool_load_slab1(pixel);
  var surf_ext = deferred_surface_unpack_local_with_s1(pixel, rt2, local_s1);
  if (!HAS_COAT) {
    surf_ext.material.coatFactor = 0.0;
  }
  if (!HAS_TRANSLUCENCY) {
    surf_ext.material.translucencyWeight = 0.0;
  }
  if (!HAS_THIN_FILM) {
    surf_ext.material.thinFilmWeight = 0.0;
  }
  if (!HAS_SLAB2) {
    surf_ext.material.fuzzWeight = 0.0;
    surf_ext.material.anisotropyStrength = 0.0;
    surf_ext.material.f82Tint = vec3f(1.0);
  }
  let occ_vis = surf_ext.material.occlusion;
  let geom_ps = SurfaceGeometry(mapped_normal, surf_ext.geometry_normal, world_pos, view_dir);${
    localShadows
      ? `
  let has_vsm = atomicLoad(&wg_e_any_shadowed) != 0u && lighting_ranges.local_shadow_meta.y > 0u && (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
  var local_sh_mask = vec4u(0xffffffffu);
  if (has_vsm) {
    local_sh_mask = local_sample_half_shadow_mask(pixel, dims, reverse_z);
  }`
      : ""
  }
  var prev_rect = vec4f(0.0);${
    hasPrevRectHdr
      ? `
  if ((raw_job_mask & 0x80000000u) != 0u) {
    prev_rect = textureLoad(prev_rect_hdr, vec2i(pixel), 0);
  }`
      : ""
  }
  let rect_done = prev_rect.a > 0.5;

  var reflected = ReflectedLight(vec3f(0.0), vec3f(0.0));

  // Directional lights (if any).
  var d_mask = directional_lights_iteration_mask(&node);
  while (d_mask != 0u) {
    let slot = countTrailingZeros(d_mask);
    d_mask &= ~(1u << slot);
    let ds = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
    var inc_d = get_directional_light_info(ds);
    inc_d.color *= native_light_visibility(1.0, native_micro_aperture(dot(mapped_normal, inc_d.direction), occ_vis));
    re_direct_physical(inc_d, geom_ps, surf_ext.material, &reflected);
  }

  // Punctual lights from LDS (strictly culled by wg_e_punc_mask & per-tile light mask).
  var pmask = atomicLoad(&wg_e_punc_mask) & tile_light_mask;
  while (pmask != 0u) {
    let li = countTrailingZeros(pmask);
    pmask &= ~(1u << li);
    let info = wg_e_info[li];
    if (info.x >= 2u) {
      continue;
    }
    let l_flags = info.y & 0xffffu;
    let l_shid = info.y >> 16u;
    var shadow = 1.0;${
      localShadows
        ? `
    if (has_vsm && (l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && l_shid < 16u) {
      let sh_w = local_sh_mask[l_shid >> 2u];
      shadow = f32((sh_w >> ((l_shid & 3u) * 8u)) & 0xffu) * (1.0 / 255.0);
      if (shadow <= 0.0) {
        continue;
      }
    }`
        : ""
    }
    let pos_dist = wg_e_pos_dist[li];
    let col_rad = wg_e_col_rad[li];
    let to_l = pos_dist.xyz - world_pos;
    let dist2 = dot(to_l, to_l);
    let l_dist = pos_dist.w;
    let l_rad = col_rad.w;
    if (l_dist > 0.0 && l_dist < 1.0e18) {
      let bnd = l_rad + l_dist;
      if (dist2 >= bnd * bnd) {
        continue;
      }
    }
    let center_d = sqrt(dist2);
    let l_dir = to_l / max(center_d, 1.0e-7);
    let has_trans = HAS_TRANSLUCENCY && (rt2.y & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u;
    let has_coat = HAS_COAT && (rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
    if (dot(mapped_normal, l_dir) <= 0.0 && !has_trans && !(has_coat && dot(surf_ext.material.coatNormal, l_dir) > 0.0)) {
      continue;
    }
    let inc_rad = l_rad / max(center_d, max(l_rad, 1.0e-2));
    let smooth_atten = light_quadratic_smooth_factor(dist2, wg_e_up_sm[li].w);
    var inc_col: vec3f;
    if (info.x == 1u) {
      let dir_cone = wg_e_dir_cone[li];
      let spot_att = light_get_sphere_spot_attenuation(dir_cone.w, wg_e_right_pen[li].w, dot(l_dir, -dir_cone.xyz), inc_rad);
      if (!(spot_att > 0.0)) {
        continue;
      }
      inc_col = col_rad.xyz * (spot_att * light_sphere_distance_attenuation(center_d, l_rad, l_dist) * smooth_atten);
    } else {
      inc_col = col_rad.xyz * (light_sphere_distance_attenuation(center_d, l_rad, l_dist) * smooth_atten);
    }
    if (!any(inc_col != vec3f(0.0))) {
      continue;
    }${
      localContactShadows
        ? `
    if ((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u) {
      let tup = info.z;
      let cs_ch = select(select(select(select(-1, 3, tup == lighting_ranges.local_contact_tuples.w), 2, tup == lighting_ranges.local_contact_tuples.z), 1, tup == lighting_ranges.local_contact_tuples.y), 0, tup == lighting_ranges.local_contact_tuples.x);
      if (cs_ch >= 0 && cs_ch < i32(textureNumLayers(local_contact_shadow_mask))) {
        let cs_dims = vec2i(textureDimensions(local_contact_shadow_mask));
        let cs_coord = clamp(vec2i(pixel) >> vec2u(1u), vec2i(0), cs_dims - vec2i(1));
        shadow = min(shadow, textureLoad(local_contact_shadow_mask, cs_coord, cs_ch, 0).r);
        if (shadow <= 0.0) {
          continue;
        }
      }
    }`
        : ""
    }
    var inc_p: GpuPrimitiveTypeTable;
    inc_p.direction = l_dir;
    inc_p.color = inc_col * native_light_visibility(shadow, native_micro_aperture(dot(mapped_normal, l_dir), occ_vis));
    inc_p.radius = inc_rad;
    inc_p.distance = center_d;
    re_direct_physical(inc_p, geom_ps, surf_ext.material, &reflected);
  }${
    hasRectAreaLights
      ? `

  // RectAreaLights from LDS (strictly culled by wg_e_rect_mask & per-tile light mask).
  if (!rect_done) {
    var rmask = atomicLoad(&wg_e_rect_mask) & tile_light_mask;
    if (rmask != 0u) {
      let ctx = ltc_prepare_pixel(SurfaceGeometry(mapped_normal, mapped_normal, world_pos, view_dir), surf_ext.material);
      let has_coat_ctx = HAS_COAT && ltc_ctx_has_coat(ctx);
      let same_coat = ltc_ctx_same_coat_normal(ctx);
      let spec_fresnel = ltc_ctx_spec_fresnel(ctx, surf_ext.material.specularF90);
      let base_atten = ltc_ctx_base_attenuation(ctx);
      let coat_fresnel = ltc_ctx_coat_fresnel(ctx);
      let inv_m_base = ltc_ctx_inv_m(ctx);
      let inv_m_coat = ltc_ctx_coat_inv_m(ctx);
      let need_spec_full = ltc_ctx_need_spec_full(ctx);
      let t1_base = ltc_build_view_tangent(mapped_normal, view_dir);
      let t2_base = cross(mapped_normal, t1_base);
      while (rmask != 0u) {
        let li = countTrailingZeros(rmask);
        rmask &= ~(1u << li);
        let info = wg_e_info[li];
        if (info.x != 2u) {
          continue;
        }
        let l_flags = info.y & 0x7fffu;
        let cross_same_dir = (info.y & 0x8000u) != 0u;
        let l_shid = info.y >> 16u;
        let pos_invd2 = wg_e_pos_dist[li];
        let ldir = wg_e_dir_cone[li].xyz;
        let to_point = world_pos - pos_invd2.xyz;
        let front_dot = dot(to_point, ldir);
        if ((l_flags & ${LIGHT_FLAG_TWO_SIDED}u) == 0u && front_dot <= 0.0) {
          continue;
        }
        let right_rx = wg_e_right_pen[li];
        let up_sm = wg_e_up_sm[li];
        let d_center = -to_point;
        let cz = dot(d_center, mapped_normal);
        let rz = dot(right_rx.xyz, mapped_normal);
        let uz = dot(up_sm.xyz, mapped_normal);
        let n_span = abs(rz) + abs(uz);
        let base_above = (cz + n_span) > 0.0;
        if (!base_above && (!has_coat_ctx || same_coat)) {
          continue;
        }
        var shadow = 1.0;${
          localShadows
            ? `
        if (has_vsm && (l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && l_shid < 16u) {
          let sh_w = local_sh_mask[l_shid >> 2u];
          shadow = f32((sh_w >> ((l_shid & 3u) * 8u)) & 0xffu) * (1.0 / 255.0);
          if (shadow <= 0.0) {
            continue;
          }
        }`
            : ""
        }
        let col_invry = wg_e_col_rad[li];
        let u = clamp(dot(to_point, right_rx.xyz) * right_rx.w, -1.0, 1.0);
        let v = clamp(dot(to_point, up_sm.xyz) * col_invry.w, -1.0, 1.0);
        let to_closest_vec = (pos_invd2.xyz + right_rx.xyz * u + up_sm.xyz * v) - world_pos;
        let dist2 = dot(to_closest_vec, to_closest_vec);
        let r2 = dist2 * pos_invd2.w;
        if (r2 >= 1.0) {
          continue;
        }${
          localContactShadows
            ? `
        if ((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u) {
          let tup = info.z;
          let cs_ch = select(select(select(select(-1, 3, tup == lighting_ranges.local_contact_tuples.w), 2, tup == lighting_ranges.local_contact_tuples.z), 1, tup == lighting_ranges.local_contact_tuples.y), 0, tup == lighting_ranges.local_contact_tuples.x);
          if (cs_ch >= 0 && cs_ch < i32(textureNumLayers(local_contact_shadow_mask))) {
            let cs_dims = vec2i(textureDimensions(local_contact_shadow_mask));
            let cs_coord = clamp(vec2i(pixel) >> vec2u(1u), vec2i(0), cs_dims - vec2i(1));
            shadow = min(shadow, textureLoad(local_contact_shadow_mask, cs_coord, cs_ch, 0).r);
            if (shadow <= 0.0) {
              continue;
            }
          }
        }`
            : ""
        }
        let w_rng = saturate(1.0 - r2 * r2);
        let range_window = w_rng * w_rng;
        let inv_dist = inverseSqrt(max(dist2, 1.0e-10));
        let to_closest_dir = select(-ldir, to_closest_vec * inv_dist, dist2 > 1.0e-10);
        let visibility = native_light_visibility(shadow, native_micro_aperture(dot(mapped_normal, to_closest_dir), occ_vis));
        var rect_le = col_invry.xyz;${
          hasAuthoredRect
            ? `
        if ((l_flags & ${LIGHT_FLAG_AUTHORED_DIRECTIONAL}u) != 0u) {
          let wo = to_point * inverseSqrt(max(dot(to_point, to_point), 1.0e-12));
          rect_le = ee_authored_sky_lut_le_cached(&node, info.w, wg_e_auth_sun[li], wo, -ldir, select(1.0, 0.0, front_dot > 0.0));
        }`
            : ""
        }
        let eff_radiance = rect_le * (visibility * range_window * light_quadratic_smooth_factor(dist2, up_sm.w));
        let behind = (front_dot > 0.0) == cross_same_dir;
        var f_diff = 0.0;
        var f_spec = 0.0;
        if (base_above) {
          f_diff = ltc_eval_rect_diff_z(d_center, right_rx.xyz, up_sm.xyz, mapped_normal, cz, n_span, behind);
          f_spec = f_diff;
          if (need_spec_full) {
            f_spec = ltc_eval_rect_spec_basis(d_center, right_rx.xyz, up_sm.xyz, cz, rz, uz, t1_base, t2_base, inv_m_base, behind);
          }
        }
        var coat_f = 0.0;
        if (has_coat_ctx) {
          if (same_coat) {
            coat_f = ltc_eval_rect_spec_basis(d_center, right_rx.xyz, up_sm.xyz, cz, rz, uz, t1_base, t2_base, inv_m_coat, behind);
          } else {
            coat_f = ltc_eval_rect_world(d_center, right_rx.xyz, up_sm.xyz, surf_ext.material.coatNormal, view_dir, inv_m_coat, behind, false);
          }
        }
        let total_diff = eff_radiance * surf_ext.material.diffuse * (f_diff * base_atten);
        let total_spec = eff_radiance * spec_fresnel * (f_spec * base_atten) + select(vec3f(0.0), eff_radiance * (coat_fresnel * coat_f), has_coat_ctx);
        let contrib = total_diff + total_spec;
        if (all(vec3<bool>(finite_f32(contrib.x), finite_f32(contrib.y), finite_f32(contrib.z)))) {
          reflected.diffuse += total_diff;
          reflected.specular += total_spec;
        }
      }
    }
  }`
      : ""
  }

  let pre_exp = max(settings.camera_position_exposure.w, 1.0e-6);
  let canopy_atten = select(1.0, closure_slab1_canopy_atten(local_s1), local_s1.valid && (rt2.y & ${OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u);
  let ext_rgb = (reflected.diffuse + reflected.specular) * canopy_atten * pre_exp;
  let final_rgb = select(ext_rgb, prev_rect.rgb + ext_rgb, rect_done);
  textureStore(local_direct_out, vec2i(pixel), vec4f(clamp(final_rgb, vec3f(0.0), vec3f(65504.0)), 0.0));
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
  unqualified: 1 << 28,
  statusNotQueried: 7,
  selectedInvalid: 0xff
});

export function opaqueDeferredSunShadowProbeWgsl(vsmFilter: "point" | "stable-pcf" | "soft-pcss"): string {
  const F = SUN_SHADOW_PROBE_FLAGS;
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
fn saturate(value: f32) -> f32 { return clamp(value, 0.0, 1.0); }
struct GpuPrimitiveTypeTable { direction: vec3f, color: vec3f, radius: f32, distance: f32, }
${vsmSamplingWgsl(true, vsmFilter)}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${atmosphereRuntimeWgsl().split("fn atmosphere_sqrt_safe")[0]}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var<storage, read_write> probe_out: array<vec4u>;

@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(8) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
@group(1) @binding(16) var vsm_atlas_sampler: sampler;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  if (any(id.xy >= dims)) { return; }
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
  let vsm_active = vsm_constants.atlas_and_control.z >= 0.5;
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let geometry_normal = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - position, geometry_normal);
  let sun_face = select(geometry_normal, -geometry_normal, dot(geometry_normal, view_dir) < 0.0);
  var incident: GpuPrimitiveTypeTable;
  incident.direction = normalize(native_physical_sun.sun_direction_world);
  incident.color = vec3f(1.0);
  var vis = 1.0;
  if (receives_shadow && vsm_active) {
    vis = vsm_sample_qualified_directional(position, sun_face, incident, pixel).visibility;
  }
  var flags = ${F.evaluated >>> 0}u;
  if (receives_shadow) { flags |= ${F.receivesShadow >>> 0}u; }
  if (vsm_active) { flags |= ${F.vsmActive >>> 0}u; }
  probe_out[out_index] = vec4u(bitcast<u32>(vis), bitcast<u32>(vis), one, flags);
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
  lightingTerms = false,
  visibleMeta = false,
  skipSmoothOct = false,
  useSubgroups = false
): string {
  const H = useF16 ? "f16" : "f32";
  const H3 = useF16 ? "vec3<f16>" : "vec3f";
  const H4 = useF16 ? "vec4<f16>" : "vec4f";
  const T = (wgsl: string): string => (lightingTerms ? wgsl : "");
  const fusedEnv = !lightingTerms;
  return /* wgsl */ `${useF16 ? "enable f16;\n" : ""}${useSubgroups && fusedEnv ? "enable subgroups;\n" : ""}
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${fusedEnv ? "" : NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var out_half_gi: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(7) var gi_oct_filtered: texture_2d<f32>;

struct HalfGiProbeGeom {
  positionDepth: vec4f,
  normalValid: vec4f,
}

@group(0) @binding(8) var<storage, read> gi_probe_geom: array<HalfGiProbeGeom>;
@group(0) @binding(9) var gi_oct_sampler: sampler;${
    fusedEnv
      ? skipSmoothOct
        ? `
struct HalfGiReflCtrl {
  frame_seq: u32,
  max_alpha: f32,
  allow_coat: u32,
  half_tiles_x: u32,
}
@group(0) @binding(10) var<uniform> half_gi_refl_ctrl: HalfGiReflCtrl;
@group(0) @binding(11) var<storage, read_write> refl_tile_state: array<u32>;
@group(0) @binding(12) var<storage, read_write> refl_tile_list: array<u32>;
@group(0) @binding(14) var<storage, read_write> refl_tile_args: array<atomic<u32>>;`
        : ""
      : `
@group(0) @binding(10) var gi_env_sh0: texture_2d<u32>;
@group(0) @binding(11) var gi_env_sh1: texture_2d<u32>;`
  }${T(`
// Capture-only storage buffer (16 B/half-res px, 0 B in production) keeps HalfResGi strictly at 3 storage textures <= 4.
@group(0) @binding(12) var<storage, read_write> out_half_env: array<vec4u>;`)}
@group(0) @binding(13) var reflection_lobes: texture_2d<u32>;${
    fusedEnv
      ? `\n@group(0) @binding(15) var<storage, read_write> half_gi_fb_jobs: array<atomic<u32>>;`
      : ""
  }
${SSSR_SURFACE_LOBES_WGSL}

@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;${
    fusedEnv
      ? ""
      : `
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(15) var environment_sampler: sampler;`
  }
${giDiffuseWgsl}

fn half_gi_encode_scale() -> f32 {
  return clamp(settings.camera_position_exposure.w, 1.0e-4, 1.0e4);
}

fn half_gi_probe_basis(n: vec3f) -> mat3x3f {
  let s = select(-1.0, 1.0, n.z >= -0.05);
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

// The angular product contains actual observations plus explicitly unsampled
// cells. Only complete interpolation support takes the hardware fast path.
// A missing/unknown cell cannot blend into a valid dark or sky radiance tap.
fn half_gi_supported_oct_sample(at:vec2i,oct_size_f:f32,sample_px:vec2f,inv_oct_dims:vec2f)->vec4f{
  let local_px=clamp(sample_px,vec2f(.5),vec2f(oct_size_f-.5));
  let tile=at*i32(oct_size_f);let uv=(vec2f(tile)+local_px)*inv_oct_dims;
  let support=textureGather(3,gi_oct_filtered,gi_oct_sampler,uv);
  if all(support>=vec4f(0.0))&&all(support<=vec4f(1.0)){return textureSampleLevel(gi_oct_filtered,gi_oct_sampler,uv,0.0);}
  let p=local_px-vec2f(.5);let b=vec2i(floor(p));let f=fract(p);let maxP=vec2i(i32(oct_size_f)-1);
  var sum=vec4f(0.0);var w=0.0;
  for(var i=0u;i<4u;i++){
    let off=vec2i(i32(i&1u),i32(i>>1u));let c=clamp(b+off,vec2i(0),maxP);
    let t=textureLoad(gi_oct_filtered,tile+c,0);
    if t.a<0.0||t.a>1.0{continue;}
    let wi=select(1.0-f.x,f.x,off.x!=0)*select(1.0-f.y,f.y,off.y!=0);sum+=t*wi;w+=wi;
  }
  if w<=0.0{return vec4f(0.0,0.0,0.0,-1.0);}
  return sum/w;
}

var<workgroup> wg_half_probe_pos: array<vec4f, 9>;
var<workgroup> wg_half_probe_nrm: array<vec4f, 9>;
var<workgroup> wg_half_probe_t: array<vec3f, 9>;
var<workgroup> wg_half_probe_b: array<vec3f, 9>;
var<workgroup> wg_half_loc_meta: array<vec4f, 9>;
${
  fusedEnv
    ? `var<workgroup> wg_half_tot_sh_r: array<vec4f, 9>;
var<workgroup> wg_half_tot_sh_g: array<vec4f, 9>;
var<workgroup> wg_half_tot_sh_b: array<vec4f, 9>;
var<workgroup> wg_half_tot_vis: array<vec4f, 9>;
var<private> priv_half_oct_w: vec4f = vec4f(0.0);`
    : `var<workgroup> wg_half_env_sh0: array<vec4u, 9>;
var<workgroup> wg_half_env_sh1: array<vec4u, 9>;
var<workgroup> wg_half_loc_sh0: array<vec4u, 9>;
var<workgroup> wg_half_loc_sh1: array<vec4u, 9>;`
}
var<workgroup> wg_half_loc_ready: u32;
var<workgroup> wg_half_oct_size_f: f32;
var<workgroup> wg_half_inv_oct_dims: vec2f;${fusedEnv && skipSmoothOct ? "\nvar<workgroup> wg_tile_refl: atomic<u32>;" : ""}${
    fusedEnv && !useSubgroups
      ? "\nvar<workgroup> wg_fb_cnt: atomic<u32>;\nvar<workgroup> wg_fb_base: u32;"
      : ""
  }

fn half_gi_sample_local_lds(
  pixel: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  view_dir: vec3f,
  guide_normal: vec3f,
  wg_probe_base: vec2i,
  probe_dims: vec2i
) -> NativeGiProbe {
  var result: NativeGiProbe;
  result.visibility = vec4f(NATIVE_GI_UNRESOLVED_SKY, 0.0, 0.0, 0.0);
  result.valid = 0.0;
  let has_normal = dot(guide_normal, guide_normal) > 0.5;
  let dim = vec2f(settings.dimensions.xy);
  let grid = (vec2f(pixel) - vec2f(8.0)) * (1.0 / 16.0);
  let base = vec2i(floor(grid));
  let fraction = clamp(grid - vec2f(base), vec2f(0.0), vec2f(1.0));
  let plane_guard_on = ${fusedEnv ? "has_normal" : "has_normal && (settings.source_payload.x & 16384u) == 0u"};
  let cos_view_gi = select(1.0, abs(dot(guide_normal, view_dir)), has_normal);
  let coplanar_max_rel_gi = clamp(0.14 / max(cos_view_gi, 0.25), 0.14, 0.48);
  let rel_prefilter_gi = max(0.22, coplanar_max_rel_gi);
  let max_plane_gi = max(0.04, view_depth * 0.013);
  let inv_p11_approx = abs(settings.inverse_view_projection[1].y);
  let px_world_gi = 2.0 * view_depth * max(inv_p11_approx / max(dim.y, 1.0), 1.0e-4);
  let grazing_plane_gi = max_plane_gi + 16.0 * px_world_gi * (1.0 - cos_view_gi);

  let fx = fraction.x;
  let fy = fraction.y;
  var sh_r = ${H4}(0.0);
  var sh_g = ${H4}(0.0);
  var sh_b = ${H4}(0.0);
  var vis = vec4f(0.0);
  ${fusedEnv ? "priv_half_oct_w = vec4f(0.0);" : ""}
  var total = 0.0;
  let max_probe = probe_dims - vec2i(1);
  let inv_view_depth = 1.0 / max(view_depth, 1e-3);
  for (var c = 0u; c < 4u; c++) {
    let dx = i32(c & 1u);
    let dy = i32(c >> 1u);
    let at = clamp(base + vec2i(dx, dy), vec2i(0), max_probe);
    let rel_at = at - wg_probe_base;
    if (any(rel_at < vec2i(0)) || any(rel_at > vec2i(2))) {
      continue;
    }
    let lds_idx = u32(rel_at.y * 3 + rel_at.x);
    let probe_meta = wg_half_loc_meta[lds_idx];
    if (!(probe_meta.a > 0.0 && probe_meta.b > 0.0)) {
      continue;
    }
    let rel_c = abs(probe_meta.b - view_depth) * inv_view_depth;
    if (rel_c > rel_prefilter_gi) {
      continue;
    }
    let p_nrm_v = wg_half_probe_nrm[lds_idx];
    let has_geom = p_nrm_v.w > 0.5;
    var tap_n = guide_normal;
    var normal_weight = 1.0;
    var normal_dot = 1.0;
    if (has_normal) {
      tap_n = p_nrm_v.xyz;
      normal_dot = dot(tap_n, guide_normal);
      if (normal_dot < 0.70) {
        continue;
      }
      let n_taper = saturate((normal_dot - 0.70) * (1.0 / 0.30));
      let nd2 = normal_dot * normal_dot;
      normal_weight = n_taper * n_taper * nd2 * nd2;
    }
    let coplanar_grazing_gi = has_normal && normal_dot >= 0.92;
    let eff_rel_gi = select(0.14, coplanar_max_rel_gi, coplanar_grazing_gi);
    if (rel_c >= eff_rel_gi) {
      continue;
    }
    let bw = max(select(1.0 - fx, fx, dx != 0) * select(1.0 - fy, fy, dy != 0), 0.01);
    let inv_rc = 1.0 / (1.0 + rel_c * select(7.0, 2.5, coplanar_grazing_gi));
    var weight = bw * smoothstep(eff_rel_gi, 0.015, rel_c) * (inv_rc * inv_rc) * normal_weight;
    if (weight < 1e-5) {
      continue;
    }
    if (plane_guard_on && has_geom && abs(probe_meta.b - view_depth) > view_depth * 0.006) {
      let dp_w = world_pos - wg_half_probe_pos[lds_idx].xyz;
      let d_plane = max(abs(dot(dp_w, guide_normal)), abs(dot(dp_w, tap_n)));
      let eff_plane_gi = select(max_plane_gi, grazing_plane_gi, coplanar_grazing_gi);
      if (d_plane >= eff_plane_gi) {
        continue;
      }
      weight *= 1.0 - smoothstep(eff_plane_gi * 0.5, eff_plane_gi, d_plane);
      if (weight < 1e-5) {
        continue;
      }
    }
${
  fusedEnv
    ? `    let v_tap = wg_half_tot_vis[lds_idx];
    if (v_tap.w <= 1e-4) {
      continue;
    }
    let pr = wg_half_tot_sh_r[lds_idx];
    let pg = wg_half_tot_sh_g[lds_idx];
    let pb = wg_half_tot_sh_b[lds_idx];
    let dn = select(vec3f(0.0), guide_normal - tap_n, has_normal);
    sh_r += ${H4}(vec4f(pr.x, pr.yzw + (0.5 * pr.x) * dn) * weight);
    sh_g += ${H4}(vec4f(pg.x, pg.yzw + (0.5 * pg.x) * dn) * weight);
    sh_b += ${H4}(vec4f(pb.x, pb.yzw + (0.5 * pb.x) * dn) * weight);
    vis += v_tap * weight;
    priv_half_oct_w[c] = weight;
    total += weight;`
    : `    let raw1 = wg_half_loc_sh1[lds_idx];
    let sky_conf = unpack2x16float(raw1.z);
    if (sky_conf.y <= 1e-4) {
      continue;
    }
    let raw0 = wg_half_loc_sh0[lds_idx];
    let pr = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
    let pg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
    let pb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
    let dn = select(vec3f(0.0), guide_normal - tap_n, has_normal);
    sh_r += ${H4}(vec4f(pr.x, pr.yzw + (0.5 * pr.x) * dn) * weight);
    sh_g += ${H4}(vec4f(pg.x, pg.yzw + (0.5 * pg.x) * dn) * weight);
    sh_b += ${H4}(vec4f(pb.x, pb.yzw + (0.5 * pb.x) * dn) * weight);
    let react_flags = unpack2x16float(raw1.w);
    vis += vec4f(sky_conf.x, react_flags.x, react_flags.y, sky_conf.y) * weight;
    total += weight;`
}
  }
  if (total >= 0.008) {
    let inv_f = 1.0 / total;
    result.sh_r = ${H4}(clamp(vec4f(sh_r) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.sh_g = ${H4}(clamp(vec4f(sh_g) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.sh_b = ${H4}(clamp(vec4f(sh_b) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.visibility = vis * inv_f;
    result.valid = 1.0;
    return result;
  }
${
  fusedEnv
    ? `  // Evict 143-line 9-tap 2-tier fallback loop out of full-grid HalfResGI (~20-24 VGPR spill cut!):
  // rare <2% silhouette/edge pixels where total < 0.008 are compacted to indirect HalfResGI/fallback (100% bit-exact!).
  priv_half_oct_w = vec4f(0.0);
  return result;`
    : `  let has_c0 = total >= 1e-5;
  if (has_c0) {
    let inv_f = 1.0 / total;
    result.sh_r = ${H4}(clamp(vec4f(sh_r) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.sh_g = ${H4}(clamp(vec4f(sh_g) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.sh_b = ${H4}(clamp(vec4f(sh_b) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.visibility = vis * inv_f;
    result.valid = 1.0;
  }
  // Lean 2-tier 3x3 LDS fallback (tier 2 = coplanar ring with rational depth weight, zero exp();
  // tier 1 = nearest valid DC fallback). Cuts ~16 VGPRs and edge warp stall vs 4-tier exp() ladder.
  sh_r = ${H4}(0.0);
  sh_g = ${H4}(0.0);
  sh_b = ${H4}(0.0);
  vis = vec4f(0.0);
  var fb_w = 0.0;
  var fb_tier = 0u;
  var sky_empty_cnt = 0u;
  for (var k = 0u; k < 9u; k++) {
    let at = wg_probe_base + vec2i(i32(k % 3u), i32(k / 3u));
    if (any(at < vec2i(0)) || any(at >= probe_dims)) {
      continue;
    }
    let pm = wg_half_loc_meta[k];
    if (!(pm.a > 0.0 && pm.b > 0.0)) {
      if (pm.b <= 0.0) {
        sky_empty_cnt += 1u;
      }
      continue;
    }
    let d_grid = abs(vec2f(at) - grid) * (1.0 / 1.56);
    if (any(d_grid >= vec2f(1.0))) {
      continue;
    }
    let t_grid = vec2f(1.0) - d_grid;
    let ring_w = t_grid.x * t_grid.x * t_grid.y * t_grid.y;
    let rel = abs(pm.b - view_depth) * inv_view_depth;
    if (rel > 0.65) {
      continue;
    }
    let p_nrm_v = wg_half_probe_nrm[k];
    let has_geom = p_nrm_v.w > 0.5;
    let tap_n = p_nrm_v.xyz;
    let raw_nd = select(1.0, dot(tap_n, guide_normal), has_normal);
    var tap_d_plane = 0.0;
    if (plane_guard_on && has_geom && abs(pm.b - view_depth) > view_depth * 0.006) {
      let dp_w = world_pos - wg_half_probe_pos[k].xyz;
      tap_d_plane = max(abs(dot(dp_w, guide_normal)), abs(dot(dp_w, tap_n)));
    }
    var tier = 0u;
    var weight = 0.0;
    let coplanar_g = has_normal && raw_nd >= 0.92;
    let eff_rel = select(0.16, coplanar_max_rel_gi, coplanar_g);
    if (rel < eff_rel && raw_nd >= 0.65) {
      let ring_plane_gi = select(max_plane_gi, grazing_plane_gi, coplanar_g);
      if (!plane_guard_on || tap_d_plane < ring_plane_gi) {
        let nd2 = raw_nd * raw_nd;
        let inv_r = 1.0 / (1.0 + rel * select(14.0, 5.0, coplanar_g));
        weight = ring_w * inv_r * inv_r * (nd2 * nd2);
        if (plane_guard_on && tap_d_plane > 0.0) {
          weight *= saturate(1.0 - tap_d_plane / max(ring_plane_gi, 1.0e-4));
        }
        if (weight > 1.0e-5) {
          tier = 2u;
        }
      }
    }
    if (tier == 0u) {
      if (fb_tier == 2u || (plane_guard_on && raw_nd > 0.80 && tap_d_plane > max_plane_gi * 1.25)) {
        continue;
      }
      if ((rel <= 0.28 && raw_nd >= 0.15) || (!has_c0 && rel <= 0.32 && raw_nd >= -0.35)) {
        tier = 1u;
        weight = ring_w * (1.0 / (1.0 + rel * 6.0)) * (0.20 + 0.80 * saturate(raw_nd));
      } else {
        continue;
      }
    }
    let raw1 = wg_half_loc_sh1[k];
    let sky_conf = unpack2x16float(raw1.z);
    if (sky_conf.y <= 1e-4) {
      continue;
    }
    let react_flags = unpack2x16float(raw1.w);
    if (tier == 1u) {
      weight *= max(sky_conf.y, 0.05);
    }
    if (weight <= 1e-7) {
      continue;
    }
    if (tier > fb_tier) {
      sh_r = ${H4}(0.0);
      sh_g = ${H4}(0.0);
      sh_b = ${H4}(0.0);
      vis = vec4f(0.0);
      fb_w = 0.0;
      fb_tier = tier;
    }
    if (tier == 2u) {
      let raw0 = wg_half_loc_sh0[k];
      let pr = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
      let pg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
      let pb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
      let dn = select(vec3f(0.0), guide_normal - tap_n, has_normal);
      sh_r += ${H4}(vec4f(pr.x, pr.yzw + (0.5 * pr.x) * dn) * weight);
      sh_g += ${H4}(vec4f(pg.x, pg.yzw + (0.5 * pg.x) * dn) * weight);
      sh_b += ${H4}(vec4f(pb.x, pb.yzw + (0.5 * pb.x) * dn) * weight);
      vis += vec4f(sky_conf.x, react_flags.x, react_flags.y, sky_conf.y) * weight;
    } else {
      let raw0 = wg_half_loc_sh0[k];
      let dc = max(vec3f(unpack2x16float(raw0.x).x, unpack2x16float(raw0.z).x, unpack2x16float(raw1.x).x), vec3f(0.0));
      sh_r.x += ${H}(dc.r * weight);
      sh_g.x += ${H}(dc.g * weight);
      sh_b.x += ${H}(dc.b * weight);
      vis += vec4f(sky_conf.x * 0.5, react_flags.x, react_flags.y, max(sky_conf.y, 0.35)) * weight;
    }
    fb_w += weight;
  }
  if (fb_tier > 0u && fb_w > 1e-7) {
    let inv_fb = 1.0 / fb_w;
    if (fb_tier == 2u) {
      sh_r = ${H4}(clamp(vec4f(sh_r) * inv_fb, vec4f(-65000.0), vec4f(65000.0)));
      sh_g = ${H4}(clamp(vec4f(sh_g) * inv_fb, vec4f(-65000.0), vec4f(65000.0)));
      sh_b = ${H4}(clamp(vec4f(sh_b) * inv_fb, vec4f(-65000.0), vec4f(65000.0)));
      vis *= inv_fb;
    } else {
      let fb_l1 = select(vec3f(0.0), guide_normal * 0.5, has_normal);
      let dc = vec3f(f32(sh_r.x), f32(sh_g.x), f32(sh_b.x)) * inv_fb;
      sh_r = ${H4}(vec4f(dc.r, dc.r * fb_l1));
      sh_g = ${H4}(vec4f(dc.g, dc.g * fb_l1));
      sh_b = ${H4}(vec4f(dc.b, dc.b * fb_l1));
      vis *= inv_fb;
    }
    if (has_c0) {
      let c0_f = smoothstep(0.0, 0.008, total);
      let c0 = ${H}(c0_f);
      result.sh_r = mix(sh_r, result.sh_r, c0);
      result.sh_g = mix(sh_g, result.sh_g, c0);
      result.sh_b = mix(sh_b, result.sh_b, c0);
      result.visibility = mix(vis, result.visibility, c0_f);
    } else {
      result.sh_r = sh_r;
      result.sh_g = sh_g;
      result.sh_b = sh_b;
      result.visibility = vis;
      result.valid = 1.0;
    }
  } else if (!has_c0 && sky_empty_cnt >= 3u) {
    result.visibility.r = mix(NATIVE_GI_UNRESOLVED_SKY, 1.0, smoothstep(2.0, 5.0, f32(sky_empty_cnt)));
  }
  return result;`
}
}

fn half_gi_cached_probe_geom(at: vec2i, wg_probe_base: vec2i) -> HalfGiProbeGeom {
  let rel = clamp(at - wg_probe_base, vec2i(0), vec2i(2));
  let idx = u32(rel.y * 3 + rel.x);
  return HalfGiProbeGeom(wg_half_probe_pos[idx], wg_half_probe_nrm[idx]);
}

${
  fusedEnv
    ? ""
    : `fn half_gi_cached_env_sh0(at: vec2i, wg_probe_base: vec2i) -> vec4u {
  let rel = clamp(at - wg_probe_base, vec2i(0), vec2i(2));
  return wg_half_env_sh0[u32(rel.y * 3 + rel.x)];
}

fn half_gi_cached_env_sh1(at: vec2i, wg_probe_base: vec2i) -> vec4u {
  let rel = clamp(at - wg_probe_base, vec2i(0), vec2i(2));
  return wg_half_env_sh1[u32(rel.y * 3 + rel.x)];
}`
}

fn half_gi_eval_probe_oct(
  at: vec2i,
  lds_idx: u32,
  oct_size_f: f32,
  inv_oct_dims: vec2f,
  p_n: vec3f,
  spec_dir: vec3f,
  inv_scale: f32
) -> vec4f {
  let local_raw = vec3f(
    dot(spec_dir, wg_half_probe_t[lds_idx]),
    dot(spec_dir, wg_half_probe_b[lds_idx]),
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
  let oct_val = half_gi_supported_oct_sample(at, oct_size_f, center_px, inv_oct_dims);
  if (oct_val.a < 0.0) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let rad = clamp(max(oct_val.rgb, vec3f(0.0)) * inv_scale, vec3f(0.0), vec3f(65000.0));
  if (!all(abs(rad) <= vec3f(3.402823466e38))) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  return vec4f(rad, saturate(oct_val.a));
}

fn half_gi_sample_oct_cone(
  full_pixel: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  surface_normal: vec3f,
  spec_dir: vec3f,
  roughness: f32,
  inv_scale: f32,
  wg_probe_base: vec2i
) -> vec4f {
  if (roughness >= 0.72) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let dims = settings.dimensions.xy;
  let probe_dims = (dims + vec2u(15u)) / 16u;
  let oct_size_f = wg_half_oct_size_f;
  let inv_oct_dims = wg_half_inv_oct_dims;
  if (
    probe_dims.x == 0u ||
    probe_dims.y == 0u ||
    oct_size_f < 4.0
  ) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let p_grid = (vec2f(full_pixel) - vec2f(8.0)) * (1.0 / 16.0);
  let p0 = vec2i(floor(p_grid));
  let max_probe = vec2i(probe_dims) - vec2i(1);
${
  fusedEnv
    ? `  // Reuse the 4 bilinear geometry weights already computed by half_gi_sample_local_lds (0 duplicate plane/depth math,
  // skips <4% negligible probe taps, and gi_oct_filtered.rgb already contains fused local + sky radiance!).
  let w_max = max(max(priv_half_oct_w.x, priv_half_oct_w.y), max(priv_half_oct_w.z, priv_half_oct_w.w));
  if (w_max <= 1.0e-5) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let w_cut = w_max * 0.04;
  var rad_acc = vec3f(0.0);
  var w_acc = 0.0;
  for (var c = 0u; c < 4u; c++) {
    let w = priv_half_oct_w[c];
    if (w <= w_cut) {
      continue;
    }
    let dx = i32(c & 1u);
    let dy = i32(c >> 1u);
    let at = clamp(p0 + vec2i(dx, dy), vec2i(0), max_probe);
    let rel_at = clamp(at - wg_probe_base, vec2i(0), vec2i(2));
    let lds_idx = u32(rel_at.y * 3 + rel_at.x);
    let p_nrm_v = wg_half_probe_nrm[lds_idx];
    if (p_nrm_v.w <= 0.5) {
      continue;
    }
    let oct_val = half_gi_eval_probe_oct(at, lds_idx, oct_size_f, inv_oct_dims, p_nrm_v.xyz, spec_dir, inv_scale);
    if (oct_val.a < 0.0) {
      continue;
    }
    rad_acc += oct_val.rgb * w;
    w_acc += w;
  }
  if (w_acc <= 1.0e-5) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  return vec4f(rad_acc / w_acc, 1.0);`
    : `  let pf = clamp(p_grid - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let plane_tol = select(max(0.05, view_depth * 0.014), max(0.18, view_depth * 0.04), (settings.source_payload.x & 16384u) != 0u);
  let inv_vd = 1.0 / max(view_depth, 0.1);

  var rad_acc = vec3f(0.0);
  var sky_acc = 0.0;
  var w_acc = 0.0;
  for (var c = 0u; c < 4u; c++) {
    let dx = i32(c & 1u);
    let dy = i32(c >> 1u);
    let at = clamp(p0 + vec2i(dx, dy), vec2i(0), max_probe);
    let rel_at = clamp(at - wg_probe_base, vec2i(0), vec2i(2));
    let lds_idx = u32(rel_at.y * 3 + rel_at.x);
    let p_nrm_v = wg_half_probe_nrm[lds_idx];
    if (p_nrm_v.w <= 0.5) {
      continue;
    }
    let p_pos = wg_half_probe_pos[lds_idx];
    let p_n = p_nrm_v.xyz;
    let n_dot = dot(p_n, surface_normal);
    let rel_d = abs(p_pos.w - view_depth) * inv_vd;
    let plane_d = abs(dot(world_pos - p_pos.xyz, surface_normal));
    let coplanar_t = smoothstep(0.80, 0.96, n_dot) * (1.0 - smoothstep(0.08, 0.24, plane_d));
    let rel_lim = mix(0.18, 0.42, coplanar_t);
    if (n_dot < 0.52 || rel_d > rel_lim || plane_d > plane_tol) {
      continue;
    }
    let bx = select(1.0 - pf.x, pf.x, dx != 0);
    let by = select(1.0 - pf.y, pf.y, dy != 0);
    let w_geom = smoothstep(0.52, 0.76, n_dot) *
      (1.0 - smoothstep(rel_lim * 0.65, rel_lim, rel_d)) *
      (1.0 - smoothstep(plane_tol * 0.65, plane_tol, plane_d));
    let nd2 = n_dot * n_dot;
    let w = (bx * by) * w_geom * (nd2 * nd2);
    if (w <= 1.0e-6) {
      continue;
    }
    let oct_val = half_gi_eval_probe_oct(at, lds_idx, oct_size_f, inv_oct_dims, p_n, spec_dir, inv_scale);
    if (oct_val.a < 0.0) {
      continue;
    }
    rad_acc += oct_val.rgb * w;
    sky_acc += oct_val.a * w;
    w_acc += w;
  }
  if (w_acc <= 1.0e-5) {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  return vec4f(rad_acc / w_acc, saturate(sky_acc / w_acc));`
}
}

${
  fusedEnv
    ? ""
    : `// USGRF Pillar 2: 0-frame spatial-only directional EnvDirect SH-L1 gather over coplanar screen probes
// (zero temporal EMA -> immediate f0 lightning/cloud response & mathematically 0.000 ghost on f3+).
// Kept disjoint from half_gi_sample_oct_cone to hold live VGPRs <= 72 on Turing.
fn half_gi_sample_env_sh(
  full_pixel: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  surface_normal: vec3f,
  wg_probe_base: vec2i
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
  let revert_m3_ptol = (settings.source_payload.x & 16384u) != 0u;
  let plane_tol = select(max(0.05, view_depth * 0.014), max(0.18, view_depth * 0.04), revert_m3_ptol);

  var sh_r = vec4f(0.0);
  var sh_g = vec4f(0.0);
  var sh_b = vec4f(0.0);
  var near_vis_acc = 0.0;
  var w_acc = 0.0;
  for (var dy = 0; dy <= 1; dy++) {
    for (var dx = 0; dx <= 1; dx++) {
      let at = clamp(p0 + vec2i(dx, dy), vec2i(0), max_probe);
      let geom = half_gi_cached_probe_geom(at, wg_probe_base);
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
      let raw1 = half_gi_cached_env_sh1(at, wg_probe_base);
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
        let raw0 = half_gi_cached_env_sh0(at, wg_probe_base);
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
    // Loop-free 1-tap cached nearest-probe fallback: recovers probe_near_vis & directional env_sh on curved sphere,
    // pedestal, rib, and louver edges without the dead 9-tap loop's ~20-VGPR register spill.
    let at = clamp(vec2i(round(p_grid)), vec2i(0), max_probe);
    let geom = half_gi_cached_probe_geom(at, wg_probe_base);
    if geom.normalValid.w > 0.5 {
      let p_n = geom.normalValid.xyz;
      let n_dot = dot(p_n, surface_normal);
      let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
      let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, surface_normal));
      let wide_plane_tol = select(max(0.12, view_depth * 0.025), max(0.45, view_depth * 0.08), revert_m3_ptol);
      if n_dot >= 0.25 && rel_d <= 0.35 && plane_d <= wide_plane_tol {
        let raw1 = half_gi_cached_env_sh1(at, wg_probe_base);
        let sc = unpack2x16float(raw1.z);
        if sc.y > 1.0e-4 {
          if sc.x > 1.0e-4 {
            let raw0 = half_gi_cached_env_sh0(at, wg_probe_base);
            let er = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
            let eg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
            let eb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
            let dn = surface_normal - p_n;
            sh_r = vec4f(er.x, er.yzw + (0.5 * er.x) * dn);
            sh_g = vec4f(eg.x, eg.yzw + (0.5 * eg.x) * dn);
            sh_b = vec4f(eb.x, eb.yzw + (0.5 * eb.x) * dn);
          }
          near_vis_acc = saturate(unpack2x16float(raw1.w).x);
          w_acc = 1.0;
        }
      }
    }
  }
  if w_acc <= 1.0e-5 {
    result.visibility.z = 1.0;
    return result;
  }
  // Keep env_probe SH in E_pre-scaled fp16 space (zero daylight overflow in fp16); unscale in f32 after eval.
  let inv = 1.0 / w_acc;
  result.sh_r = ${H4}(clamp(sh_r * inv, vec4f(-65000.0), vec4f(65000.0)));
  result.sh_g = ${H4}(clamp(sh_g * inv, vec4f(-65000.0), vec4f(65000.0)));
  result.sh_b = ${H4}(clamp(sh_b * inv, vec4f(-65000.0), vec4f(65000.0)));
  result.visibility.z = saturate(near_vis_acc / w_acc);
  result.valid = 1.0;
  return result;
}`
}

struct HalfGiDiffEval {
  diff: vec3f,
  exact_geo: vec3f,
}

fn half_gi_eval_diff_exact(probe: NativeGiProbe, smooth_n: vec3f, geo_n: vec3f) -> HalfGiDiffEval {
  let exact_cos = ${fusedEnv ? "true" : "(settings.source_payload.x & 4u) == 0u"};
  if (!exact_cos) {
    let val = max(native_gi_eval_sh_l1(probe, smooth_n), vec3f(0.0));
    return HalfGiDiffEval(val, val);
  }
  let exact = max(
    vec3f(
      4.0 * dot(vec3f(probe.sh_r.yzw), geo_n),
      4.0 * dot(vec3f(probe.sh_g.yzw), geo_n),
      4.0 * dot(vec3f(probe.sh_b.yzw), geo_n)
    ),
    vec3f(0.0)
  );
  if (dot(smooth_n, geo_n) > 0.995) {
    return HalfGiDiffEval(exact, exact);
  }
  let sn_h = ${H3}(smooth_n);
  let gn_h = ${H3}(geo_n);
  let pr = native_gi_eval_sh_l1_pair_channel(probe.sh_r, sn_h, gn_h);
  let pg = native_gi_eval_sh_l1_pair_channel(probe.sh_g, sn_h, gn_h);
  let pb = native_gi_eval_sh_l1_pair_channel(probe.sh_b, sn_h, gn_h);
  let val = max(vec3f(f32(pr.x), f32(pg.x), f32(pb.x)), vec3f(0.0));
  let at_geo = max(vec3f(f32(pr.y), f32(pg.y), f32(pb.y)), vec3f(0.0));
  let ratio = vec3f(
    select(1.0, clamp(exact.r / at_geo.r, 0.5, 2.0), at_geo.r > 1.0e-7),
    select(1.0, clamp(exact.g / at_geo.g, 0.5, 2.0), at_geo.g > 1.0e-7),
    select(1.0, clamp(exact.b / at_geo.b, 0.5, 2.0), at_geo.b > 1.0e-7)
  );
  return HalfGiDiffEval(max(val * ratio, vec3f(0.0)), exact);
}

fn half_gi_eval_sh_spec(
  probe: NativeGiProbe,
  smooth_n: vec3f,
  geo_n: vec3f,
  spec_dir: vec3f,
  refl_dir: vec3f,
  dipole_atten: f32,
  cos_spec: vec3f,
  exact_geo: vec3f,
  rough_sq_sq: f32,
  blend_cos: bool
) -> vec3f {
  let sh_r = vec4f(probe.sh_r);
  let sh_g = vec4f(probe.sh_g);
  let sh_b = vec4f(probe.sh_b);
  let revert_m3_sh_spec = ${fusedEnv ? "false" : "(settings.source_payload.x & 16384u) != 0u"};
  var spec_eval: vec3f;
  if (!revert_m3_sh_spec) {
    // M3 exact linear-in-cos(theta) SH-L1 grazing rough-GGX reconstruction:
    // reuses precomputed exact_geo = max(4 * dot(sh.yzw, geo_n), 0) from half_gi_eval_diff_exact.
    let cos_view = saturate(dot(refl_dir, smooth_n));
    let c_eff = mix(0.40, 0.70, cos_view);
    let hemi_base = vec3f(sh_r.x, sh_g.x, sh_b.x) * 2.0;
    let cos_carrier = ${fusedEnv ? "exact_geo" : "select(cos_spec, exact_geo, (settings.source_payload.x & 4u) == 0u)"};
    let base_spec = clamp(
      hemi_base * (4.0 - 6.0 * c_eff) + cos_carrier * (6.0 * c_eff - 3.0),
      hemi_base * 0.25,
      hemi_base * 1.85
    );
    let dr_aniso = sh_r.yzw - (0.5 * sh_r.x) * geo_n;
    let dg_aniso = sh_g.yzw - (0.5 * sh_g.x) * geo_n;
    let db_aniso = sh_b.yzw - (0.5 * sh_b.x) * geo_n;
    let dr_tan = dr_aniso - dot(dr_aniso, smooth_n) * smooth_n;
    let dg_tan = dg_aniso - dot(dg_aniso, smooth_n) * smooth_n;
    let db_tan = db_aniso - dot(db_aniso, smooth_n) * smooth_n;
    let dipole_dir = native_safe_normal(mix(spec_dir, refl_dir, 0.50), spec_dir);
    spec_eval = vec3f(
      max(base_spec.r + 3.0 * dipole_atten * dot(dr_tan, dipole_dir), base_spec.r * 0.25),
      max(base_spec.g + 3.0 * dipole_atten * dot(dg_tan, dipole_dir), base_spec.g * 0.25),
      max(base_spec.b + 3.0 * dipole_atten * dot(db_tan, dipole_dir), base_spec.b * 0.25)
    );
  } else {
    let base_r = sh_r.x * 2.0;
    let base_g = sh_g.x * 2.0;
    let base_b = sh_b.x * 2.0;
    let dr = sh_r.yzw - sh_r.x * 0.5 * smooth_n;
    let dg = sh_g.yzw - sh_g.x * 0.5 * smooth_n;
    let db = sh_b.yzw - sh_b.x * 0.5 * smooth_n;
    spec_eval = vec3f(
      max(base_r + 3.0 * dipole_atten * dot(dr, spec_dir), base_r * 0.25),
      max(base_g + 3.0 * dipole_atten * dot(dg, spec_dir), base_g * 0.25),
      max(base_b + 3.0 * dipole_atten * dot(db, spec_dir), base_b * 0.25)
    );
  }
  if (blend_cos && revert_m3_sh_spec) {
    spec_eval = mix(spec_eval, cos_spec, rough_sq_sq);
  }
  return max(spec_eval, vec3f(0.0));
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  let wg_probe_base = vec2i(wg_id.xy) - vec2i(1);
  let probe_dims_all = (dims + vec2u(15u)) / 16u;
  // Parallel 18-thread LDS preload: lanes 0..8 load fused SH textures while lanes 9..17 load
  // gi_probe_geom + build orthonormal probe bases concurrently in Warp 0.
  if ((settings.source_payload.x & 2u) != 0u && lid < 18u) {
    let probe_dims = probe_dims_all;
    let p_idx = select(lid - 9u, lid, lid < 9u);
    let pc = wg_probe_base + vec2i(i32(p_idx % 3u), i32(p_idx / 3u));
    let pc_in_bounds = all(pc >= vec2i(0)) && all(pc < vec2i(probe_dims));
    if (lid < 9u) {
      let loc_dims = textureDimensions(native_gi_meta);
      let loc_tile16 = !gi_receiver_is_atlas(native_gi_sh0, native_gi_meta) &&
        all(loc_dims == probe_dims) &&
        probe_dims.x > 0u &&
        probe_dims.y > 0u;
      if (lid == 0u) {
        wg_half_loc_ready = select(0u, 1u, loc_tile16);
        let oct_dims_wg = textureDimensions(gi_oct_filtered, 0);
        wg_half_oct_size_f = select(0.0, f32(oct_dims_wg.x / probe_dims.x), probe_dims.x > 0u && oct_dims_wg.x > 1u);
        wg_half_inv_oct_dims = vec2f(1.0) / vec2f(max(oct_dims_wg, vec2u(1u)));
      }
${
  fusedEnv
    ? `      if (loc_tile16 && pc_in_bounds) {
        wg_half_loc_meta[lid] = textureLoad(native_gi_meta, pc, 0);
        let raw0 = textureLoad(native_gi_sh0, pc, 0);
        let raw1 = textureLoad(native_gi_sh1, pc, 0);
        let sky_conf = unpack2x16float(raw1.z);
        let react_flags = unpack2x16float(raw1.w);
        wg_half_tot_sh_r[lid] = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
        wg_half_tot_sh_g[lid] = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
        wg_half_tot_sh_b[lid] = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
        wg_half_tot_vis[lid] = vec4f(sky_conf.x, react_flags.x, react_flags.y, sky_conf.y);
      } else {
        wg_half_loc_meta[lid] = vec4f(0.0);
        wg_half_tot_sh_r[lid] = vec4f(0.0);
        wg_half_tot_sh_g[lid] = vec4f(0.0);
        wg_half_tot_sh_b[lid] = vec4f(0.0);
        wg_half_tot_vis[lid] = vec4f(0.0);
      }`
    : `      let env_dims = textureDimensions(gi_env_sh0, 0);
      let has_env_tex = env_dims.x >= probe_dims.x && env_dims.y >= probe_dims.y;
      if (loc_tile16 && pc_in_bounds) {
        wg_half_loc_meta[lid] = textureLoad(native_gi_meta, pc, 0);
        wg_half_loc_sh0[lid] = textureLoad(native_gi_sh0, pc, 0);
        wg_half_loc_sh1[lid] = textureLoad(native_gi_sh1, pc, 0);
      } else {
        wg_half_loc_meta[lid] = vec4f(0.0);
        wg_half_loc_sh0[lid] = vec4u(0u);
        wg_half_loc_sh1[lid] = vec4u(0u);
      }
      if (has_env_tex && pc_in_bounds) {
        wg_half_env_sh0[lid] = textureLoad(gi_env_sh0, pc, 0);
        wg_half_env_sh1[lid] = textureLoad(gi_env_sh1, pc, 0);
      } else {
        wg_half_env_sh0[lid] = vec4u(0u);
        wg_half_env_sh1[lid] = vec4u(0u);
      }`
}
    } else {
      let probe_count = probe_dims.x * probe_dims.y;
      if (
        probe_dims.x > 0u &&
        probe_dims.y > 0u &&
        arrayLength(&gi_probe_geom) >= probe_count &&
        pc_in_bounds
      ) {
        let g = gi_probe_geom[u32(pc.y) * probe_dims.x + u32(pc.x)];
        wg_half_probe_pos[p_idx] = g.positionDepth;
        if (g.normalValid.w > 0.5) {
          wg_half_probe_nrm[p_idx] = g.normalValid;
          let pb = half_gi_probe_basis(g.normalValid.xyz);
          wg_half_probe_t[p_idx] = pb[0];
          wg_half_probe_b[p_idx] = pb[1];
        } else {
          let pm_fb = textureLoad(native_gi_meta, pc, 0);
          wg_half_probe_nrm[p_idx] = vec4f(native_gi_oct_decode(pm_fb.xy), 0.0);
          wg_half_probe_t[p_idx] = vec3f(1.0, 0.0, 0.0);
          wg_half_probe_b[p_idx] = vec3f(0.0, 1.0, 0.0);
        }
      } else {
        wg_half_probe_pos[p_idx] = vec4f(0.0);
        wg_half_probe_nrm[p_idx] = vec4f(0.0);
        wg_half_probe_t[p_idx] = vec3f(1.0, 0.0, 0.0);
        wg_half_probe_b[p_idx] = vec3f(0.0, 1.0, 0.0);
      }
    }
  } else if (lid == 0u) {
    wg_half_loc_ready = 0u;
  }
  workgroupBarrier();

  let half_px = gid.xy;
  let in_half_bounds = all(half_px < half_dims);
  let hp = vec2i(half_px);${fusedEnv && skipSmoothOct && useSubgroups ? "\n  var lane_refl = false;" : ""}${
    fusedEnv
      ? useSubgroups
        ? "\n  var need_fb_px = false;"
        : "\n  var my_fb_slot = 0xffffffffu;"
      : ""
  }
  if (in_half_bounds) {
    let gi_enabled = (settings.source_payload.x & 2u) != 0u;
    let base = half_px * 2u;
    var rep_pixel = min(base, dims - vec2u(1u));
    var rep_z = textureLoad(scene_depth, vec2i(rep_pixel), 0);
    var rep_rt2 = vec2u(0u);
    var rep_rt1_a = 0.0;
    var found = false;
    if (rep_z > 0.0 && rep_z <= 1.0) {
      rep_rt2 = textureLoad(deferred_rt2, vec2i(rep_pixel), 0).xy;
      found = deferred_is_valid_pixel(rep_rt2.y, shading_view.frame_index);
      if (found) {
        rep_rt1_a = textureLoad(deferred_rt1, vec2i(rep_pixel), 0).a;${
          fusedEnv && skipSmoothOct
            ? `
        if (half_gi_refl_ctrl.frame_seq != 0u) {
          let rr_refl = deferred_decode_base_roughness(rep_rt1_a);
          let has_coat_refl = (half_gi_refl_ctrl.allow_coat != 0u) && ((rep_rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u);
          if (rr_refl * rr_refl < half_gi_refl_ctrl.max_alpha || has_coat_refl) {
            ${useSubgroups ? "lane_refl = true;" : "atomicStore(&wg_tile_refl, 1u);"}
          }
        }`
            : ""
        }
      }
    }
    if (!gi_enabled) {
      textureStore(out_half_gi, hp, vec4u(0u));${T(`
      let env_idx = half_px.y * half_dims.x + half_px.x;
      if (env_idx < arrayLength(&out_half_env)) { out_half_env[env_idx] = vec4u(0u); }`)}
    } else {
      if (!found) {
        for (var k = 1u; k < 4u; k++) {
          let cand = base + vec2u(k & 1u, k >> 1u);
          if (cand.x >= dims.x || cand.y >= dims.y) {
            continue;
          }
          let rz = textureLoad(scene_depth, vec2i(cand), 0);
          if (rz > 0.0 && rz <= 1.0) {
            let rt2 = textureLoad(deferred_rt2, vec2i(cand), 0).xy;
            if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
              rep_pixel = cand;
              rep_z = rz;
              rep_rt2 = rt2;
              rep_rt1_a = textureLoad(deferred_rt1, vec2i(cand), 0).a;
              found = true;
              break;
            }
          }
        }
      }
      if (!found) {
        textureStore(out_half_gi, hp, vec4u(0u));${T(`
        let env_idx = half_px.y * half_dims.x + half_px.x;
        if (env_idx < arrayLength(&out_half_env)) { out_half_env[env_idx] = vec4u(0u); }`)}
      } else {
        let half_gi_scale = half_gi_encode_scale();
        let inv_half_gi_scale = 1.0 / half_gi_scale;
        let position = deferred_reconstruct_position(rep_pixel, dims, rep_z, settings.inverse_view_projection);
        let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
        let smooth_normal = deferred_oct_decode(unpack2x16snorm(rep_rt2.x));
        let geometry_normal = deferred_unpack_oct8((rep_rt2.y >> 8u) & 0xffffu);
        let direction = native_safe_normal(settings.camera_position_exposure.xyz - position, smooth_normal);

        var gi_probe: NativeGiProbe;
        gi_probe.visibility = vec4f(NATIVE_GI_UNRESOLVED_SKY, 0.0, 0.0, 0.0);
        gi_probe.valid = 0.0;
        if (wg_half_loc_ready != 0u) {
          gi_probe = half_gi_sample_local_lds(
            rep_pixel,
            position,
            view_depth,
            direction,
            geometry_normal,
            wg_probe_base,
            vec2i(probe_dims_all)
          );
        }
        if (gi_probe.valid <= 0.0) {
${
  fusedEnv
    ? `          if (wg_half_loc_ready != 0u) {
            ${useSubgroups ? "need_fb_px = true;" : "my_fb_slot = atomicAdd(&wg_fb_cnt, 1u);"}
          } else {
            textureStore(out_half_gi, hp, vec4u(0u));
          }`
    : `          textureStore(out_half_gi, hp, vec4u(0u));${T(`
          let env_idx = half_px.y * half_dims.x + half_px.x;
          if (env_idx < arrayLength(&out_half_env)) { out_half_env[env_idx] = vec4u(0u); }`)}`
}
        } else {
          var gi_diff = vec3f(0.0);
          var gi_spec = vec3f(0.0);
          var gi_env_diff = vec3f(0.0);
          var gi_env_spec = vec3f(0.0);
          {
${
  fusedEnv
    ? `            // Production fused GI path: ScreenProbeGi already folded sky env into SH-L1 and gi_oct_filtered!
            // Zero gi_env_sh loads and ZERO sample_native_environment_atlas fetches in HalfResGI!
            let diff_ev = half_gi_eval_diff_exact(gi_probe, smooth_normal, geometry_normal);
            let diff_total = diff_ev.diff;
            gi_diff = clamp(diff_total * half_gi_scale, vec3f(0.0), vec3f(65000.0));

            let rep_has_coat = (rep_rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
            // Skip GI specular evaluation completely when base_f90 == 0 and no clearcoat (100% dead in envFast).
            if (rep_has_coat || rep_rt1_a > 0.0) {
              let reflection = reflect(-direction, smooth_normal);
              var rep_r = deferred_decode_base_roughness(rep_rt1_a);
              var eff_spec_r = rep_r;
              if (rep_has_coat) {
                let coat = sssr_read_coat_lobe(rep_pixel, rep_rt2.y, smooth_normal);
                if (!coat.pending && coat.weight > 0.0) {
                  eff_spec_r = min(rep_r, coat.roughness);
                }
              }
              let rep_a = eff_spec_r * eff_spec_r;
              let dom_f = (1.0 - rep_a) * (sqrt(max(1.0 - rep_a, 0.0)) + rep_a);
              let spec_dir = native_safe_normal(mix(smooth_normal, reflection, dom_f), smooth_normal);
              let dipole_atten = 1.0 - 0.35 * rep_a;
              let rep_a2 = rep_a * rep_a;
              var oct_w = 0.0;
              var oct_rad_total = vec3f(0.0);
              if (${skipSmoothOct ? "rep_a >= max(0.0576, half_gi_refl_ctrl.max_alpha * 0.45) && eff_spec_r < 0.56" : "eff_spec_r < 0.56"}) {
                let oct_spec = half_gi_sample_oct_cone(rep_pixel, position, view_depth, smooth_normal, spec_dir, eff_spec_r, inv_half_gi_scale, wg_probe_base);
                if (oct_spec.a >= 0.0) {
                  let is_4x4_oct = wg_half_oct_size_f <= 4.5;
                  oct_w = select(
                    1.0 - smoothstep(0.42, 0.56, eff_spec_r),
                    (1.0 - smoothstep(0.28, 0.50, eff_spec_r)) * 0.65,
                    is_4x4_oct
                  );
                  oct_rad_total = oct_spec.rgb;
                }
              }
              var spec_total = oct_rad_total;
              if (oct_w < 0.999) {
                let sh_spec = half_gi_eval_sh_spec(gi_probe, smooth_normal, geometry_normal, spec_dir, reflection, dipole_atten, diff_total, diff_ev.exact_geo, rep_a2, true);
                spec_total = select(sh_spec, mix(sh_spec, oct_rad_total, oct_w), oct_w > 0.0);
              }
              gi_spec = clamp(spec_total * half_gi_scale, vec3f(0.0), vec3f(65000.0));
            }`
    : `            // USGRF Pillar 2 (terms capture): evaluate local bounce and env separately.
            let diff_local_ev = half_gi_eval_diff_exact(gi_probe, smooth_normal, geometry_normal);
            let diff_local = diff_local_ev.diff;
            let env_probe = half_gi_sample_env_sh(rep_pixel, position, view_depth, geometry_normal, wg_probe_base);
            var diff_env_scaled = vec3f(0.0);
            var diff_env_exact = vec3f(0.0);
            var diff_env = vec3f(0.0);
            if (env_probe.valid > 0.0) {
              let diff_env_ev = half_gi_eval_diff_exact(env_probe, smooth_normal, geometry_normal);
              diff_env_scaled = diff_env_ev.diff;
              diff_env_exact = diff_env_ev.exact_geo;
              diff_env = diff_env_scaled * inv_half_gi_scale;
            } else if (gi_probe.visibility.r > 1.0e-4) {
              diff_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, smooth_normal, 0u) *
                (RECIPROCAL_PI * saturate(gi_probe.visibility.r));
            }
            let diff_total = diff_local + diff_env;
            gi_diff = clamp(diff_total * half_gi_scale, vec3f(0.0), vec3f(65000.0));
            gi_env_diff = clamp(diff_env * half_gi_scale, vec3f(0.0), vec3f(65000.0));

            let reflection = reflect(-direction, smooth_normal);
            var spec_dir = reflection;
            var dipole_atten = 1.0;
            let single_spec_half = (settings.source_payload.x & 64u) == 0u;
            let revert_m3_half = (settings.source_payload.x & 16384u) != 0u;
            let rep_has_coat = (rep_rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
            var rep_r = 0.5;
            var eff_spec_r = 0.5;
            var rep_a = 0.25;
            if (single_spec_half) {
              rep_r = deferred_decode_base_roughness(rep_rt1_a);
              eff_spec_r = rep_r;
              if (rep_has_coat && !revert_m3_half) {
                let coat = sssr_read_coat_lobe(rep_pixel, rep_rt2.y, smooth_normal);
                if (!coat.pending && coat.weight > 0.0) {
                  eff_spec_r = min(rep_r, coat.roughness);
                }
              }
              rep_a = eff_spec_r * eff_spec_r;
              let dom_f = (1.0 - rep_a) * (sqrt(max(1.0 - rep_a, 0.0)) + rep_a);
              spec_dir = native_safe_normal(mix(smooth_normal, reflection, dom_f), smooth_normal);
              dipole_atten = 1.0 - 0.35 * rep_a;
            }
            let rep_a2 = rep_a * rep_a;
            var spec_local = half_gi_eval_sh_spec(gi_probe, smooth_normal, geometry_normal, spec_dir, reflection, dipole_atten, diff_local, diff_local_ev.exact_geo, rep_a2, single_spec_half);
            var spec_env = vec3f(0.0);
            if (env_probe.valid > 0.0) {
              spec_env = half_gi_eval_sh_spec(env_probe, smooth_normal, geometry_normal, spec_dir, reflection, dipole_atten, diff_env_scaled, diff_env_exact, rep_a2, single_spec_half) * inv_half_gi_scale;
            } else if (gi_probe.visibility.r > 1.0e-4) {
              spec_env = sample_native_environment_atlas(environment_specular, environment_sampler, spec_dir, eff_spec_r) *
                saturate(gi_probe.visibility.r);
            }
            if (single_spec_half && eff_spec_r < 0.56) {
              let oct_eff_r = select(eff_spec_r, min(rep_r, 0.36), rep_has_coat && rep_r < 0.85 && revert_m3_half);
              let oct_spec = half_gi_sample_oct_cone(rep_pixel, position, view_depth, smooth_normal, spec_dir, oct_eff_r, inv_half_gi_scale, wg_probe_base);
              if (oct_spec.a >= 0.0) {
                let p_dims_oct = max((settings.dimensions.xy + vec2u(15u)) / 16u, vec2u(1u));
                let is_4x4_oct = (textureDimensions(gi_oct_filtered, 0).x / p_dims_oct.x) <= 4u;
                let oct_w = select(
                  select(1.0 - smoothstep(0.42, 0.56, oct_eff_r), 1.0, rep_has_coat && rep_r < 0.85 && revert_m3_half),
                  (1.0 - smoothstep(0.28, 0.50, oct_eff_r)) * 0.65,
                  is_4x4_oct
                );
                var oct_sky_rad = vec3f(0.0);
                if (oct_spec.a > 1.0e-4) {
                  oct_sky_rad = sample_native_environment_atlas(environment_specular, environment_sampler, spec_dir, oct_eff_r) * saturate(oct_spec.a);
                }
                spec_local = mix(spec_local, oct_spec.rgb, oct_w);
                spec_env = mix(spec_env, oct_sky_rad, oct_w);
              }
            }
            let spec_total = spec_local + spec_env;
            gi_spec = clamp(spec_total * half_gi_scale, vec3f(0.0), vec3f(65000.0));
            gi_env_spec = clamp(spec_env * half_gi_scale, vec3f(0.0), vec3f(65000.0));`
}
          }
          let oct_g = clamp(deferred_oct_encode(smooth_normal), vec2f(-1.0), vec2f(1.0)) * 0.5 + vec2f(0.5);
          let pkt_z = pack4x8unorm(vec4f(oct_g, saturate(gi_probe.visibility.r), saturate(gi_probe.visibility.g)));
          let pkt_w = pack2x16float(vec2f(clamp(view_depth, 1.0e-4, 65000.0), saturate(gi_probe.visibility.a)));
          textureStore(out_half_gi, hp, vec4u(deferred_pack_rgb9e5(gi_diff), deferred_pack_rgb9e5(gi_spec), pkt_z, pkt_w));${T(`
          let env_idx = half_px.y * half_dims.x + half_px.x;
          if (env_idx < arrayLength(&out_half_env)) {
            out_half_env[env_idx] = vec4u(
              pack2x16float(gi_env_diff.rg),
              pack2x16float(vec2f(gi_env_diff.b, gi_env_spec.r)),
              pack2x16float(gi_env_spec.gb),
              bitcast<u32>(gi_probe.valid)
            );
          }`)}
        }
      }
    }
  }${
    fusedEnv
      ? useSubgroups
        ? `
  let is_elect = subgroupElect();
  ${skipSmoothOct ? "let warp_refl = subgroupAny(lane_refl);" : ""}
  let fb_ballot = subgroupBallot(need_fb_px);
  let warp_fb_cnt = countOneBits(fb_ballot.x) + countOneBits(fb_ballot.y) + countOneBits(fb_ballot.z) + countOneBits(fb_ballot.w);
  let my_fb_off = subgroupExclusiveAdd(select(0u, 1u, need_fb_px));
  var warp_fb_base = 0u;
  if (warp_fb_cnt > 0u && is_elect) {
    warp_fb_base = atomicAdd(&half_gi_fb_jobs[3u], warp_fb_cnt);
    let max_fb = select(0u, arrayLength(&half_gi_fb_jobs) - 4u, arrayLength(&half_gi_fb_jobs) > 4u);
    let end_fb = min(warp_fb_base + warp_fb_cnt, max_fb);
    let wgs = (end_fb + 63u) >> 6u;
    if (wgs > 0u) {
      atomicMax(&half_gi_fb_jobs[0u], min(wgs, ${DEFERRED_DISPATCH_X_STRIDE}u));
      atomicMax(&half_gi_fb_jobs[1u], (wgs - 1u) / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
    }
  }
  let fb_base = subgroupBroadcastFirst(warp_fb_base);
  if (need_fb_px) {
    let dst = 4u + fb_base + my_fb_off;
    if (dst < arrayLength(&half_gi_fb_jobs)) {
      atomicStore(&half_gi_fb_jobs[dst], (half_px.x & 0xffffu) | ((half_px.y & 0xffffu) << 16u));
    }
  }${
    skipSmoothOct
      ? `
  if (half_gi_refl_ctrl.frame_seq != 0u) {
    if (warp_refl && is_elect) {
      atomicStore(&wg_tile_refl, 1u);
    }
    workgroupBarrier();
    if (lid == 0u) {
      let half_tx = half_gi_refl_ctrl.half_tiles_x;
      let tile_idx = wg_id.y * half_tx + wg_id.x;
      let curr_seq = half_gi_refl_ctrl.frame_seq;
      let curr_active = atomicLoad(&wg_tile_refl) != 0u;
      if (tile_idx < arrayLength(&refl_tile_state)) {
        let prev_seq = refl_tile_state[tile_idx];
        if (curr_active) {
          refl_tile_state[tile_idx] = curr_seq;
        }
        if (curr_active || (prev_seq != 0u && (curr_seq - prev_seq) <= 2u)) {
          let slot = atomicAdd(&refl_tile_args[0u], 1u);
          if (slot < arrayLength(&refl_tile_list)) {
            refl_tile_list[slot] = (wg_id.x & 0xffffu) | ((wg_id.y & 0xffffu) << 16u);
          }
        }
      }
    }
  }`
      : ""
  }`
        : `
  workgroupBarrier();
  if (lid == 0u) {
    let fb_cnt = atomicLoad(&wg_fb_cnt);
    if (fb_cnt > 0u) {
      let b_fb = atomicAdd(&half_gi_fb_jobs[3u], fb_cnt);
      wg_fb_base = b_fb;
      let max_fb = select(0u, arrayLength(&half_gi_fb_jobs) - 4u, arrayLength(&half_gi_fb_jobs) > 4u);
      let end_fb = min(b_fb + fb_cnt, max_fb);
      let wgs = (end_fb + 63u) >> 6u;
      if (wgs > 0u) {
        atomicMax(&half_gi_fb_jobs[0u], min(wgs, ${DEFERRED_DISPATCH_X_STRIDE}u));
        atomicMax(&half_gi_fb_jobs[1u], (wgs - 1u) / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
      }
    }${
      skipSmoothOct
        ? `
    if (half_gi_refl_ctrl.frame_seq != 0u) {
      let half_tx = half_gi_refl_ctrl.half_tiles_x;
      let tile_idx = wg_id.y * half_tx + wg_id.x;
      let curr_seq = half_gi_refl_ctrl.frame_seq;
      let curr_active = atomicLoad(&wg_tile_refl) != 0u;
      if (tile_idx < arrayLength(&refl_tile_state)) {
        let prev_seq = refl_tile_state[tile_idx];
        if (curr_active) {
          refl_tile_state[tile_idx] = curr_seq;
        }
        if (curr_active || (prev_seq != 0u && (curr_seq - prev_seq) <= 2u)) {
          let slot = atomicAdd(&refl_tile_args[0u], 1u);
          if (slot < arrayLength(&refl_tile_list)) {
            refl_tile_list[slot] = (wg_id.x & 0xffffu) | ((wg_id.y & 0xffffu) << 16u);
          }
        }
      }
    }`
        : ""
    }
  }
  workgroupBarrier();
  if (my_fb_slot != 0xffffffffu) {
    let dst = 4u + wg_fb_base + my_fb_slot;
    if (dst < arrayLength(&half_gi_fb_jobs)) {
      atomicStore(&half_gi_fb_jobs[dst], (half_px.x & 0xffffu) | ((half_px.y & 0xffffu) << 16u));
    }
  }`
      : ""
  }
}
`;
}

/**
 * Sparse Indirect 9-tap 2-Tier Fallback Pass for Half-Res GI (`<2%` silhouette/edge pixels where
 * the fast 4-tap bilinear probe gather had `total < 0.008`). Bit-exact with the evicted inline loop!
 */
export function opaqueDeferredHalfResGiFallbackWgsl(
  giDiffuseWgsl: string,
  useF16 = false
): string {
  const H = useF16 ? "f16" : "f32";
  const H3 = useF16 ? "vec3<f16>" : "vec3f";
  const H4 = useF16 ? "vec4<f16>" : "vec4f";
  return /* wgsl */ `${useF16 ? "enable f16;\n" : ""}
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
const PI: f32 = 3.1415926535897932384626433832795;
const RECIPROCAL_PI: f32 = 0.318309886183790671537767526745028724;
fn saturate(value: f32) -> f32 {
  return clamp(value, 0.0, 1.0);
}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var out_half_gi: texture_storage_2d<rgba32uint, write>;
@group(0) @binding(6) var deferred_rt1: texture_2d<f32>;

struct HalfGiProbeGeom {
  positionDepth: vec4f,
  normalValid: vec4f,
}

@group(0) @binding(8) var<storage, read> gi_probe_geom: array<HalfGiProbeGeom>;
@group(0) @binding(13) var reflection_lobes: texture_2d<u32>;
@group(0) @binding(15) var<storage, read> half_gi_fb_jobs: array<u32>;
${SSSR_SURFACE_LOBES_WGSL}

@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${giDiffuseWgsl}

fn half_gi_encode_scale() -> f32 {
  return clamp(settings.camera_position_exposure.w, 1.0e-4, 1.0e4);
}

fn half_gi_load_probe_sh(at: vec2i) -> array<vec4f, 4> {
  let raw0 = textureLoad(native_gi_sh0, at, 0);
  let raw1 = textureLoad(native_gi_sh1, at, 0);
  let sky_conf = unpack2x16float(raw1.z);
  let react_flags = unpack2x16float(raw1.w);
  return array<vec4f, 4>(
    vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y)),
    vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w)),
    vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y)),
    vec4f(sky_conf.x, react_flags.x, react_flags.y, sky_conf.y)
  );
}

fn half_gi_sample_local_fallback(
  pixel: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  view_dir: vec3f,
  guide_normal: vec3f,
  probe_dims: vec2i
) -> NativeGiProbe {
  var result: NativeGiProbe;
  result.visibility = vec4f(NATIVE_GI_UNRESOLVED_SKY, 0.0, 0.0, 0.0);
  result.valid = 0.0;
  let has_normal = dot(guide_normal, guide_normal) > 0.5;
  let dim = vec2f(settings.dimensions.xy);
  let grid = (vec2f(pixel) - vec2f(8.0)) * (1.0 / 16.0);
  let base = vec2i(floor(grid));
  let fraction = clamp(grid - vec2f(base), vec2f(0.0), vec2f(1.0));
  let plane_guard_on = has_normal;
  let cos_view_gi = select(1.0, abs(dot(guide_normal, view_dir)), has_normal);
  let coplanar_max_rel_gi = clamp(0.14 / max(cos_view_gi, 0.25), 0.14, 0.48);
  let rel_prefilter_gi = max(0.22, coplanar_max_rel_gi);
  let max_plane_gi = max(0.04, view_depth * 0.013);
  let inv_p11_approx = abs(settings.inverse_view_projection[1].y);
  let px_world_gi = 2.0 * view_depth * max(inv_p11_approx / max(dim.y, 1.0), 1.0e-4);
  let grazing_plane_gi = max_plane_gi + 16.0 * px_world_gi * (1.0 - cos_view_gi);
  let probe_count = u32(probe_dims.x * probe_dims.y);
  let has_geom_buf = arrayLength(&gi_probe_geom) >= probe_count;

  let fx = fraction.x;
  let fy = fraction.y;
  var sh_r = ${H4}(0.0);
  var sh_g = ${H4}(0.0);
  var sh_b = ${H4}(0.0);
  var vis = vec4f(0.0);
  var total = 0.0;
  let max_probe = probe_dims - vec2i(1);
  let inv_view_depth = 1.0 / max(view_depth, 1e-3);
  for (var c = 0u; c < 4u; c++) {
    let dx = i32(c & 1u);
    let dy = i32(c >> 1u);
    let at = clamp(base + vec2i(dx, dy), vec2i(0), max_probe);
    let probe_meta = textureLoad(native_gi_meta, at, 0);
    if (!(probe_meta.a > 0.0 && probe_meta.b > 0.0)) {
      continue;
    }
    let rel_c = abs(probe_meta.b - view_depth) * inv_view_depth;
    if (rel_c > rel_prefilter_gi) {
      continue;
    }
    var p_pos = vec4f(0.0);
    var tap_n = native_gi_oct_decode(probe_meta.xy);
    var has_geom = false;
    if (has_geom_buf) {
      let g = gi_probe_geom[u32(at.y) * u32(probe_dims.x) + u32(at.x)];
      p_pos = g.positionDepth;
      if (g.normalValid.w > 0.5) {
        tap_n = g.normalValid.xyz;
        has_geom = true;
      }
    }
    var normal_weight = 1.0;
    var normal_dot = 1.0;
    if (has_normal) {
      normal_dot = dot(tap_n, guide_normal);
      if (normal_dot < 0.70) {
        continue;
      }
      let n_taper = saturate((normal_dot - 0.70) * (1.0 / 0.30));
      let nd2 = normal_dot * normal_dot;
      normal_weight = n_taper * n_taper * nd2 * nd2;
    }
    let coplanar_grazing_gi = has_normal && normal_dot >= 0.92;
    let eff_rel_gi = select(0.14, coplanar_max_rel_gi, coplanar_grazing_gi);
    if (rel_c >= eff_rel_gi) {
      continue;
    }
    let bw = max(select(1.0 - fx, fx, dx != 0) * select(1.0 - fy, fy, dy != 0), 0.01);
    let inv_rc = 1.0 / (1.0 + rel_c * select(7.0, 2.5, coplanar_grazing_gi));
    var weight = bw * smoothstep(eff_rel_gi, 0.015, rel_c) * (inv_rc * inv_rc) * normal_weight;
    if (weight < 1e-5) {
      continue;
    }
    if (plane_guard_on && has_geom && abs(probe_meta.b - view_depth) > view_depth * 0.006) {
      let dp_w = world_pos - p_pos.xyz;
      let d_plane = max(abs(dot(dp_w, guide_normal)), abs(dot(dp_w, tap_n)));
      let eff_plane_gi = select(max_plane_gi, grazing_plane_gi, coplanar_grazing_gi);
      if (d_plane >= eff_plane_gi) {
        continue;
      }
      weight *= 1.0 - smoothstep(eff_plane_gi * 0.5, eff_plane_gi, d_plane);
      if (weight < 1e-5) {
        continue;
      }
    }
    let sh = half_gi_load_probe_sh(at);
    let v_tap = sh[3];
    if (v_tap.w <= 1e-4) {
      continue;
    }
    let dn = select(vec3f(0.0), guide_normal - tap_n, has_normal);
    sh_r += ${H4}(vec4f(sh[0].x, sh[0].yzw + (0.5 * sh[0].x) * dn) * weight);
    sh_g += ${H4}(vec4f(sh[1].x, sh[1].yzw + (0.5 * sh[1].x) * dn) * weight);
    sh_b += ${H4}(vec4f(sh[2].x, sh[2].yzw + (0.5 * sh[2].x) * dn) * weight);
    vis += v_tap * weight;
    total += weight;
  }
  let has_c0 = total >= 1e-5;
  if (has_c0) {
    let inv_f = 1.0 / total;
    result.sh_r = ${H4}(clamp(vec4f(sh_r) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.sh_g = ${H4}(clamp(vec4f(sh_g) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.sh_b = ${H4}(clamp(vec4f(sh_b) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.visibility = vis * inv_f;
    result.valid = 1.0;
  }

  // Exact same 3x3 ring centered on the tile's probe neighborhood (wg_probe_base = half_tile - 1).
  let wg_probe_base = vec2i((pixel >> vec2u(4u))) - vec2i(1);
  sh_r = ${H4}(0.0);
  sh_g = ${H4}(0.0);
  sh_b = ${H4}(0.0);
  vis = vec4f(0.0);
  var fb_w = 0.0;
  var fb_tier = 0u;
  var sky_empty_cnt = 0u;
  for (var k = 0u; k < 9u; k++) {
    let at = wg_probe_base + vec2i(i32(k % 3u), i32(k / 3u));
    if (any(at < vec2i(0)) || any(at >= probe_dims)) {
      continue;
    }
    let pm = textureLoad(native_gi_meta, at, 0);
    if (!(pm.a > 0.0 && pm.b > 0.0)) {
      if (pm.b <= 0.0) {
        sky_empty_cnt += 1u;
      }
      continue;
    }
    let d_grid = abs(vec2f(at) - grid) * (1.0 / 1.56);
    if (any(d_grid >= vec2f(1.0))) {
      continue;
    }
    let t_grid = vec2f(1.0) - d_grid;
    let ring_w = t_grid.x * t_grid.x * t_grid.y * t_grid.y;
    let rel = abs(pm.b - view_depth) * inv_view_depth;
    if (rel > 0.65) {
      continue;
    }
    var p_pos = vec4f(0.0);
    var tap_n = native_gi_oct_decode(pm.xy);
    var has_geom = false;
    if (has_geom_buf) {
      let g = gi_probe_geom[u32(at.y) * u32(probe_dims.x) + u32(at.x)];
      p_pos = g.positionDepth;
      if (g.normalValid.w > 0.5) {
        tap_n = g.normalValid.xyz;
        has_geom = true;
      }
    }
    let raw_nd = select(1.0, dot(tap_n, guide_normal), has_normal);
    var tap_d_plane = 0.0;
    if (plane_guard_on && has_geom && abs(pm.b - view_depth) > view_depth * 0.006) {
      let dp_w = world_pos - p_pos.xyz;
      tap_d_plane = max(abs(dot(dp_w, guide_normal)), abs(dot(dp_w, tap_n)));
    }
    var tier = 0u;
    var weight = 0.0;
    let coplanar_g = has_normal && raw_nd >= 0.92;
    let eff_rel = select(0.16, coplanar_max_rel_gi, coplanar_g);
    if (rel < eff_rel && raw_nd >= 0.65) {
      let ring_plane_gi = select(max_plane_gi, grazing_plane_gi, coplanar_g);
      if (!plane_guard_on || tap_d_plane < ring_plane_gi) {
        let nd2 = raw_nd * raw_nd;
        let inv_r = 1.0 / (1.0 + rel * select(14.0, 5.0, coplanar_g));
        weight = ring_w * inv_r * inv_r * (nd2 * nd2);
        if (plane_guard_on && tap_d_plane > 0.0) {
          weight *= saturate(1.0 - tap_d_plane / max(ring_plane_gi, 1.0e-4));
        }
        if (weight > 1.0e-5) {
          tier = 2u;
        }
      }
    }
    if (tier == 0u) {
      if (fb_tier == 2u || (plane_guard_on && raw_nd > 0.80 && tap_d_plane > max_plane_gi * 1.25)) {
        continue;
      }
      if ((rel <= 0.28 && raw_nd >= 0.15) || (!has_c0 && rel <= 0.32 && raw_nd >= -0.35)) {
        tier = 1u;
        weight = ring_w * (1.0 / (1.0 + rel * 6.0)) * (0.20 + 0.80 * saturate(raw_nd));
      } else {
        continue;
      }
    }
    let sh = half_gi_load_probe_sh(at);
    let v_k = sh[3];
    if (v_k.w <= 1e-4) {
      continue;
    }
    let sky_conf = vec2f(v_k.x, v_k.w);
    let react_flags = v_k.yz;
    if (tier == 1u) {
      weight *= max(sky_conf.y, 0.05);
    }
    if (weight <= 1e-7) {
      continue;
    }
    if (tier > fb_tier) {
      sh_r = ${H4}(0.0);
      sh_g = ${H4}(0.0);
      sh_b = ${H4}(0.0);
      vis = vec4f(0.0);
      fb_w = 0.0;
      fb_tier = tier;
    }
    if (tier == 2u) {
      let dn = select(vec3f(0.0), guide_normal - tap_n, has_normal);
      sh_r += ${H4}(vec4f(sh[0].x, sh[0].yzw + (0.5 * sh[0].x) * dn) * weight);
      sh_g += ${H4}(vec4f(sh[1].x, sh[1].yzw + (0.5 * sh[1].x) * dn) * weight);
      sh_b += ${H4}(vec4f(sh[2].x, sh[2].yzw + (0.5 * sh[2].x) * dn) * weight);
      vis += vec4f(sky_conf.x, react_flags.x, react_flags.y, sky_conf.y) * weight;
    } else {
      let dc = max(vec3f(sh[0].x, sh[1].x, sh[2].x), vec3f(0.0));
      sh_r.x += ${H}(dc.r * weight);
      sh_g.x += ${H}(dc.g * weight);
      sh_b.x += ${H}(dc.b * weight);
      vis += vec4f(sky_conf.x * 0.5, react_flags.x, react_flags.y, max(sky_conf.y, 0.35)) * weight;
    }
    fb_w += weight;
  }
  if (fb_tier > 0u && fb_w > 1e-7) {
    let inv_fb = 1.0 / fb_w;
    if (fb_tier == 2u) {
      sh_r = ${H4}(clamp(vec4f(sh_r) * inv_fb, vec4f(-65000.0), vec4f(65000.0)));
      sh_g = ${H4}(clamp(vec4f(sh_g) * inv_fb, vec4f(-65000.0), vec4f(65000.0)));
      sh_b = ${H4}(clamp(vec4f(sh_b) * inv_fb, vec4f(-65000.0), vec4f(65000.0)));
      vis *= inv_fb;
    } else {
      let fb_l1 = select(vec3f(0.0), guide_normal * 0.5, has_normal);
      let dc = vec3f(f32(sh_r.x), f32(sh_g.x), f32(sh_b.x)) * inv_fb;
      sh_r = ${H4}(vec4f(dc.r, dc.r * fb_l1));
      sh_g = ${H4}(vec4f(dc.g, dc.g * fb_l1));
      sh_b = ${H4}(vec4f(dc.b, dc.b * fb_l1));
      vis *= inv_fb;
    }
    if (has_c0) {
      let c0_f = smoothstep(0.0, 0.008, total);
      let c0 = ${H}(c0_f);
      result.sh_r = mix(sh_r, result.sh_r, c0);
      result.sh_g = mix(sh_g, result.sh_g, c0);
      result.sh_b = mix(sh_b, result.sh_b, c0);
      result.visibility = mix(vis, result.visibility, c0_f);
    } else {
      result.sh_r = sh_r;
      result.sh_g = sh_g;
      result.sh_b = sh_b;
      result.visibility = vis;
      result.valid = 1.0;
    }
  } else if (!has_c0 && sky_empty_cnt >= 3u) {
    result.visibility.r = mix(NATIVE_GI_UNRESOLVED_SKY, 1.0, smoothstep(2.0, 5.0, f32(sky_empty_cnt)));
  }
  return result;
}

struct HalfGiDiffEval {
  diff: vec3f,
  exact_geo: vec3f,
}

fn half_gi_eval_diff_exact(probe: NativeGiProbe, smooth_n: vec3f, geo_n: vec3f) -> HalfGiDiffEval {
  let exact = max(
    vec3f(
      4.0 * dot(vec3f(probe.sh_r.yzw), geo_n),
      4.0 * dot(vec3f(probe.sh_g.yzw), geo_n),
      4.0 * dot(vec3f(probe.sh_b.yzw), geo_n)
    ),
    vec3f(0.0)
  );
  if (dot(smooth_n, geo_n) > 0.995) {
    return HalfGiDiffEval(exact, exact);
  }
  let sn_h = ${H3}(smooth_n);
  let gn_h = ${H3}(geo_n);
  let pr = native_gi_eval_sh_l1_pair_channel(probe.sh_r, sn_h, gn_h);
  let pg = native_gi_eval_sh_l1_pair_channel(probe.sh_g, sn_h, gn_h);
  let pb = native_gi_eval_sh_l1_pair_channel(probe.sh_b, sn_h, gn_h);
  let val = max(vec3f(f32(pr.x), f32(pg.x), f32(pb.x)), vec3f(0.0));
  let at_geo = max(vec3f(f32(pr.y), f32(pg.y), f32(pb.y)), vec3f(0.0));
  let ratio = vec3f(
    select(1.0, clamp(exact.r / at_geo.r, 0.5, 2.0), at_geo.r > 1.0e-7),
    select(1.0, clamp(exact.g / at_geo.g, 0.5, 2.0), at_geo.g > 1.0e-7),
    select(1.0, clamp(exact.b / at_geo.b, 0.5, 2.0), at_geo.b > 1.0e-7)
  );
  return HalfGiDiffEval(max(val * ratio, vec3f(0.0)), exact);
}

fn half_gi_eval_sh_spec(
  probe: NativeGiProbe,
  smooth_n: vec3f,
  geo_n: vec3f,
  spec_dir: vec3f,
  refl_dir: vec3f,
  dipole_atten: f32,
  exact_geo: vec3f
) -> vec3f {
  let sh_r = vec4f(probe.sh_r);
  let sh_g = vec4f(probe.sh_g);
  let sh_b = vec4f(probe.sh_b);
  let cos_view = saturate(dot(refl_dir, smooth_n));
  let c_eff = mix(0.40, 0.70, cos_view);
  let hemi_base = vec3f(sh_r.x, sh_g.x, sh_b.x) * 2.0;
  let base_spec = clamp(
    hemi_base * (4.0 - 6.0 * c_eff) + exact_geo * (6.0 * c_eff - 3.0),
    hemi_base * 0.25,
    hemi_base * 1.85
  );
  let dr_aniso = sh_r.yzw - (0.5 * sh_r.x) * geo_n;
  let dg_aniso = sh_g.yzw - (0.5 * sh_g.x) * geo_n;
  let db_aniso = sh_b.yzw - (0.5 * sh_b.x) * geo_n;
  let dr_tan = dr_aniso - dot(dr_aniso, smooth_n) * smooth_n;
  let dg_tan = dg_aniso - dot(dg_aniso, smooth_n) * smooth_n;
  let db_tan = db_aniso - dot(db_aniso, smooth_n) * smooth_n;
  let dipole_dir = native_safe_normal(mix(spec_dir, refl_dir, 0.50), spec_dir);
  let spec_eval = vec3f(
    max(base_spec.r + 3.0 * dipole_atten * dot(dr_tan, dipole_dir), base_spec.r * 0.25),
    max(base_spec.g + 3.0 * dipole_atten * dot(dg_tan, dipole_dir), base_spec.g * 0.25),
    max(base_spec.b + 3.0 * dipole_atten * dot(db_tan, dipole_dir), base_spec.b * 0.25)
  );
  return max(spec_eval, vec3f(0.0));
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let idx = (wg_id.y * ${DEFERRED_DISPATCH_X_STRIDE}u + wg_id.x) * 64u + lid;
  let total_fb = half_gi_fb_jobs[3u];
  if (idx >= total_fb || 4u + idx >= arrayLength(&half_gi_fb_jobs)) {
    return;
  }
  let packed_hp = half_gi_fb_jobs[4u + idx];
  let half_px = vec2u(packed_hp & 0xffffu, packed_hp >> 16u);
  let dims = settings.dimensions.xy;
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  if (any(half_px >= half_dims)) {
    return;
  }
  let hp = vec2i(half_px);
  let base = half_px * 2u;
  var rep_pixel = min(base, dims - vec2u(1u));
  var rep_z = textureLoad(scene_depth, vec2i(rep_pixel), 0);
  var rep_rt2 = vec2u(0u);
  var rep_rt1_a = 0.0;
  var found = false;
  if (rep_z > 0.0 && rep_z <= 1.0) {
    rep_rt2 = textureLoad(deferred_rt2, vec2i(rep_pixel), 0).xy;
    found = deferred_is_valid_pixel(rep_rt2.y, shading_view.frame_index);
    if (found) {
      rep_rt1_a = textureLoad(deferred_rt1, vec2i(rep_pixel), 0).a;
    }
  }
  if (!found) {
    for (var k = 1u; k < 4u; k++) {
      let cand = base + vec2u(k & 1u, k >> 1u);
      if (cand.x >= dims.x || cand.y >= dims.y) {
        continue;
      }
      let rz = textureLoad(scene_depth, vec2i(cand), 0);
      if (rz > 0.0 && rz <= 1.0) {
        let rt2 = textureLoad(deferred_rt2, vec2i(cand), 0).xy;
        if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
          rep_pixel = cand;
          rep_z = rz;
          rep_rt2 = rt2;
          rep_rt1_a = textureLoad(deferred_rt1, vec2i(cand), 0).a;
          found = true;
          break;
        }
      }
    }
  }
  if (!found) {
    textureStore(out_half_gi, hp, vec4u(0u));
    return;
  }
  let probe_dims = vec2i((dims + vec2u(15u)) / 16u);
  let half_gi_scale = half_gi_encode_scale();
  let position = deferred_reconstruct_position(rep_pixel, dims, rep_z, settings.inverse_view_projection);
  let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
  let smooth_normal = deferred_oct_decode(unpack2x16snorm(rep_rt2.x));
  let geometry_normal = deferred_unpack_oct8((rep_rt2.y >> 8u) & 0xffffu);
  let direction = native_safe_normal(settings.camera_position_exposure.xyz - position, smooth_normal);
  let gi_probe = half_gi_sample_local_fallback(rep_pixel, position, view_depth, direction, geometry_normal, probe_dims);
  if (gi_probe.valid <= 0.0) {
    textureStore(out_half_gi, hp, vec4u(0u));
    return;
  }
  let diff_ev = half_gi_eval_diff_exact(gi_probe, smooth_normal, geometry_normal);
  let gi_diff = clamp(diff_ev.diff * half_gi_scale, vec3f(0.0), vec3f(65000.0));
  var gi_spec = vec3f(0.0);
  let rep_has_coat = (rep_rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
  if (rep_has_coat || rep_rt1_a > 0.0) {
    let reflection = reflect(-direction, smooth_normal);
    var rep_r = deferred_decode_base_roughness(rep_rt1_a);
    var eff_spec_r = rep_r;
    if (rep_has_coat) {
      let coat = sssr_read_coat_lobe(rep_pixel, rep_rt2.y, smooth_normal);
      if (!coat.pending && coat.weight > 0.0) {
        eff_spec_r = min(rep_r, coat.roughness);
      }
    }
    let rep_a = eff_spec_r * eff_spec_r;
    let dom_f = (1.0 - rep_a) * (sqrt(max(1.0 - rep_a, 0.0)) + rep_a);
    let spec_dir = native_safe_normal(mix(smooth_normal, reflection, dom_f), smooth_normal);
    let dipole_atten = 1.0 - 0.35 * rep_a;
    let sh_spec = half_gi_eval_sh_spec(gi_probe, smooth_normal, geometry_normal, spec_dir, reflection, dipole_atten, diff_ev.exact_geo);
    gi_spec = clamp(sh_spec * half_gi_scale, vec3f(0.0), vec3f(65000.0));
  }
  let oct_g = clamp(deferred_oct_encode(smooth_normal), vec2f(-1.0), vec2f(1.0)) * 0.5 + vec2f(0.5);
  let pkt_z = pack4x8unorm(vec4f(oct_g, saturate(gi_probe.visibility.r), saturate(gi_probe.visibility.g)));
  let pkt_w = pack2x16float(vec2f(clamp(view_depth, 1.0e-4, 65000.0), saturate(gi_probe.visibility.a)));
  textureStore(out_half_gi, hp, vec4u(deferred_pack_rgb9e5(gi_diff), deferred_pack_rgb9e5(gi_spec), pkt_z, pkt_w));
}
`;
}

/**
 * Pass 2B: Dedicated low-VGPR Physical Sun Direct (consuming precomputed Sun Shadow Mask
 * when Sun VSM is active — zero VSM VGPR pressure inside Pass 2B) + Half-Res GI 4-tap
 * Joint-Bilateral Upsample + IBL + 4-tap bilateral ContactAO + Option A Inline Reflections + HDR.
 */
// Shared by Pass 2B and the capacity-cliff oracle. The fourth component is
// the reflection weight; a negative value identifies a missing secondary.
export const OPAQUE_DEFERRED_SECONDARY_COMPOSITE_WGSL = /* wgsl */ `
fn deferred_composite_secondary(
  work_coord: vec2u,
  trace_coord: vec2u,
  trace_mode: u32,
  history_bank: u32,
  filtered: bool,
  nearest: bool,
  revert_confidence: bool,
  route_w: f32,
  inv_exposure: f32,
  background: vec3f
) -> vec4f {
  var signal: vec4f;
  if (nearest) {
    signal = refl_secondary_read_base(trace_coord, history_bank, filtered);
  } else {
    signal = refl_secondary_read_base_bilinear(work_coord, trace_mode, history_bank, filtered);
  }
  if (signal.a <= 1.0e-3) {
    return vec4f(background, -1.0);
  }
  let weight = clamp(signal.a, 0.0, 1.0) * route_w;
  let reflection = max(eengine_linear_rec2020_to_rec709(signal.rgb) * inv_exposure, vec3f(0.0));
  return vec4f(background * (1.0 - weight) + reflection * select(weight, route_w, revert_confidence), weight);
}
`;

export function opaqueDeferredEnvGiWgsl(
  profile: OpaqueDeferredLightingDescriptorProfile,
  _giDiffuseWgsl = "",
  useF16 = false,
  envSplitMode: "none" | "fast" | "ext" = "none",
  useSubgroups = false
): string {
  const fastSplit = envSplitMode === "fast";
  const extSplit = envSplitMode === "ext";
  const useFastSubgroups = false;
  const gi = profile.globalIllumination;
  const reflections = profile.reflections !== "off";
  const reflHalfRate = reflections && profile.reflHalfRate === true;
  const independentSource = profile.hasIndependentSourceClosures === true;
  const hasDebugView = !fastSplit && profile.debugView === true;
  const sunShadows = profile.physicalSun && profile.sunShadows === true;
  const clouds = profile.physicalSun && profile.clouds === true;
  const hasAo = profile.ambientOcclusion !== "off";
  const H = useF16 ? "f16" : "f32";
  const H3 = useF16 ? "vec3<f16>" : "vec3f";
  const H4 = useF16 ? "vec4<f16>" : "vec4f";
  // Capture-only lighting terms (M0 / C0, `LightingTermsCapture`). Every insertion goes through T(), which is ""
  // for production profiles, so production WGSL stays byte-identical (guarded by a hash dump of the profile matrix).
  // Terms are taken from the same statements that build `direct` / `env`, so the terms sum to the HDR pixel by
  // construction; the folded rect-light ambient fill belongs to `local` (composition contract §6).
  const terms = !fastSplit && profile.lightingTerms === true && !hasDebugView;
  const inlineAerial =
    profile.physicalSun &&
    profile.inlineAerial === true &&
    !hasAo &&
    !clouds &&
    !hasDebugView &&
    !terms;
  const inlineAnalyticFog =
    profile.physicalSun &&
    profile.inlineAnalyticFog === true &&
    !hasAo &&
    !clouds &&
    !hasDebugView &&
    !terms;
  const prodConstFlags = !hasDebugView && !terms;
  const T = (wgsl: string): string => (terms ? wgsl : "");

  return /* wgsl */ `${useF16 ? "enable f16;\n" : ""}${useFastSubgroups ? "enable subgroups;\n" : ""}
${fastSplit ? "const HAS_COAT: bool = false;\nconst HAS_TRANSLUCENCY: bool = false;\nconst HAS_SLAB2: bool = false;\nconst HAS_THIN_FILM: bool = false;" : "override HAS_COAT: bool = true;\noverride HAS_TRANSLUCENCY: bool = true;\noverride HAS_SLAB2: bool = true;\noverride HAS_THIN_FILM: bool = true;"}
${reflections ? (fastSplit ? "const HAS_COAT_SSSR: bool = false;\n" : "override HAS_COAT_SSSR: bool = false;\n") : ""}${DEFERRED_SETTINGS_AND_VIEW_WGSL}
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
${atmosphereUniformSunWgsl()}${inlineAerial ? `\n${atmosphereAerialLookupWgsl()}` : ""}
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
${clouds ? cloudBindingsWgsl(1, 21, true) : ""}${
  inlineAerial
    ? `\n@group(1) @binding(${OPAQUE_DEFERRED_AERIAL_TRANSMITTANCE_BINDING}) var aerial_transmittance: texture_2d<f32>;
@group(1) @binding(${OPAQUE_DEFERRED_AERIAL_PERSPECTIVE_BINDING}) var aerial_perspective: texture_3d<f32>;`
    : ""
}${
  inlineAnalyticFog
    ? `\n${FOG_CORE_TYPES_WGSL}
struct EnvFogFrameData {
  flags_and_h1: vec4f,
  extra: vec4f,
}
@group(1) @binding(${OPAQUE_DEFERRED_FOG_INSCATTER_BINDING}) var fog_inscatter_tex: texture_2d<f32>;
@group(1) @binding(${OPAQUE_DEFERRED_FOG_HORIZON_BINDING}) var fog_horizon_tex: texture_2d<f32>;
@group(1) @binding(${OPAQUE_DEFERRED_FOG_PARAMS_BINDING}) var<uniform> fog_params: FogParameters;
@group(1) @binding(${OPAQUE_DEFERRED_FOG_FRAME_BINDING}) var<uniform> fog_frame: EnvFogFrameData;`
    : ""
}`
    : ""
}
fn deferred_finite_vec3(v: vec3f) -> bool {
  return all(v == v) && all(abs(v) <= vec3f(3.402823e38));
}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${OPENPBR_CLOSURE_MATH_WGSL}
${independentSource ? AUTHORED_INDEPENDENT_CLOSURE_WGSL + AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL : ""}
${ENVIRONMENT_BRDF_WGSL}
${SPECULAR_AMBIENT_OCCLUSION_WGSL}
${NATIVE_DIFFUSE_AO_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}
${reflections ? LINEAR_REC2020_TO_REC709_WGSL : ""}
${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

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
  gi || reflHalfRate || inlineAerial || inlineAnalyticFog
    ? `${gi || reflHalfRate ? "var<workgroup> wg_d_ray_dx: vec3f;\nvar<workgroup> wg_d_ray_dy: vec3f;\nvar<workgroup> wg_p22: f32;\n" : ""}var<workgroup> wg_cam_b: vec3f;`
    : ""
}
${
  reflections
    ? /* wgsl */ `struct DeferredReflectionParams {
  settings: vec4f,    // x = max_alpha, y = strength, z = work_w, w = work_h
  layout_info: vec4u, // x = flags (b0=coat, b1=revC1, b2..3=traceMode, b4=secondary history bank, b5=spatial product, b6=revSec), y = rate, z/w = work size
}
${SSSR_ROUGHNESS_ROUTING_WGSL}
${
  fastSplit
    ? ""
    : `${reflSecondaryPoolWgsl("refl_secondary_base")}
${REFL_PRIMARY_META_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
@group(0) @binding(19) var reflection_lobes:texture_2d<u32>;
${OPAQUE_DEFERRED_SECONDARY_COMPOSITE_WGSL}
@group(0) @binding(${OPAQUE_DEFERRED_REFL_SECONDARY_BINDING}) var<storage, read> refl_secondary_base: array<u32>;`
}
@group(0) @binding(5) var refl_resolved: texture_2d<u32>;
@group(0) @binding(6) var<uniform> deferred_refl: DeferredReflectionParams;
${
  reflHalfRate && !extSplit
    ? `
// Raw 6x6 half-res reflection LDS for rate == 2 (576 B, 1 array, zero extra unpack work on matte tiles).
var<workgroup> wg_refl_raw: array<vec4u, 36>;`
    : ""
}
${
  fastSplit
    ? ""
    : `
fn deferred_secondary_qualified(work_coord:vec2u,trace_mode:u32,bank:u32,filtered:bool,nearest:bool,target_n:vec3f,target_a:f32,target_z:f32)->vec4f{
 let td=vec2u(refl_secondary_base[0],refl_secondary_base[1]);
 if(any(td==vec2u(0u))){return vec4f(0.0);}
 let step_xy=vec2u(select(1u,2u,trace_mode>=1u),select(1u,2u,trace_mode==2u));
 let dims=textureDimensions(scene_depth);
 let rate=max(deferred_refl.layout_info.y,1u);
 if(nearest || trace_mode==0u){
   let tc=vec2u(clamp(vec2i(work_coord/step_xy),vec2i(0),vec2i(td)-vec2i(1)));
   let m=refl_secondary_meta_read(tc,bank);
   if(refl_secondary_meta_age(m)==0u){return vec4f(0.0);}
   let sub=refl_secondary_meta_sub(m);
   let sub_xy=vec2u(sub&1u,(sub>>1u)&1u);
   let wc=min(tc*step_xy+select(vec2u(0u),sub_xy,step_xy>vec2u(1u)),deferred_refl.layout_info.zw-vec2u(1u));
   let px=min(wc*rate+select(vec2u(0u),sub_xy,rate==2u),dims-vec2u(1u));
   let rt=textureLoad(deferred_rt2,vec2i(px),0).xy;
   let z=textureLoad(scene_depth,vec2i(px),0);
   let rr=deferred_decode_base_roughness(textureLoad(deferred_rt1,vec2i(px),0).a);
   let lobes=refl_receiver_lobes(px,rt.y,deferred_oct_decode(unpack2x16snorm(rt.x)),rr*rr,true,deferred_refl.settings.x);
   let rel=abs(z-target_z)/max(max(z,target_z),1.0e-6);
   let nd=dot(target_n,lobes.base_normal);
   if(!lobes.base_eligible||!lobes.coat_eligible||z<=0.0||rel>0.18||nd<0.72||abs(target_a-lobes.base_alpha)>0.14){return vec4f(0.0);}
   let signal=refl_secondary_read_base(tc,bank,filtered);
   if(signal.a<=1.0e-5){return vec4f(0.0);}
   return vec4f(signal.rgb,clamp(signal.a,0.0,1.0));
 }
 let tp=(vec2f(work_coord)+vec2f(0.5))/vec2f(step_xy)-vec2f(0.5);
 let lo=vec2i(floor(tp));
 let frac=fract(tp);
 var sum=vec3f(0.0);
 var sw=0.0;
 for(var i=0u;i<4u;i++){
   let delta=vec2i(i32(i&1u),i32(i>>1u));
   let w=select(1.0-frac.x,frac.x,delta.x!=0)*select(1.0-frac.y,frac.y,delta.y!=0);
   if(w<=0.0){continue;}
   let tc=vec2u(clamp(lo+delta,vec2i(0),vec2i(td)-vec2i(1)));
   let m=refl_secondary_meta_read(tc,bank);
   if(refl_secondary_meta_age(m)==0u){continue;}
   let sub=refl_secondary_meta_sub(m);
   let sub_xy=vec2u(sub&1u,(sub>>1u)&1u);
   let wc=min(tc*step_xy+select(vec2u(0u),sub_xy,step_xy>vec2u(1u)),deferred_refl.layout_info.zw-vec2u(1u));
   let px=min(wc*rate+select(vec2u(0u),sub_xy,rate==2u),dims-vec2u(1u));
   let rt=textureLoad(deferred_rt2,vec2i(px),0).xy;
   let z=textureLoad(scene_depth,vec2i(px),0);
   let rr=deferred_decode_base_roughness(textureLoad(deferred_rt1,vec2i(px),0).a);
   let lobes=refl_receiver_lobes(px,rt.y,deferred_oct_decode(unpack2x16snorm(rt.x)),rr*rr,true,deferred_refl.settings.x);
   let rel=abs(z-target_z)/max(max(z,target_z),1.0e-6);
   let nd=dot(target_n,lobes.base_normal);
   if(!lobes.base_eligible||!lobes.coat_eligible||z<=0.0||rel>0.18||nd<0.72||abs(target_a-lobes.base_alpha)>0.14){continue;}
   let signal=refl_secondary_read_base(tc,bank,filtered);
   let tw=w*signal.a;
   sum+=signal.rgb*tw;
   sw+=tw;
 }
 if(sw<=1.0e-5){return vec4f(0.0);}
 return vec4f(sum/sw,clamp(sw,0.0,1.0));
}`
}
fn deferred_sample_reflection(
  pixel: vec2u,
  dims: vec2u,
  local_xy: vec2u,
  reverse_z: f32,
  view_depth: f32,
  view_dir: vec3f,
  target_normal: vec3f,
  geom_oct_packed: u32,
  target_lobe: u32,
  target_alpha: f32
) -> vec4f {
  let work_dims = deferred_refl.layout_info.zw;
  if (work_dims.x == 0u || work_dims.y == 0u) {
    return vec4f(0.0);
  }${
  reflHalfRate
    ? extSplit
      ? `
  let half_base = vec2i((pixel + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
  let frac = vec2f(select(0.75, 0.25, (pixel.x & 1u) != 0u), select(0.75, 0.25, (pixel.y & 1u) != 0u));
  let plane_up_on = ${prodConstFlags ? "true" : "(settings.source_payload.x & 128u) == 0u"};
  let r_hi = vec2i(work_dims) - vec2i(1);
  let pixel_f = vec2f(pixel) + vec2f(0.5);
  let plane_tol = max(0.04, view_depth * 0.018);
  let inv_plane_tol = 1.0 / plane_tol;
  let plane_hard = plane_tol * 2.5;
  let rz_lo = reverse_z * 0.70;
  let geom_normal = deferred_unpack_oct8(geom_oct_packed);
  let inv_vz = 1.0 / max(dot(view_dir, wg_cam_b), 0.1);
  var accum = vec3f(0.0);
  var wsum = 0.0;

  for (var t = 0u; t < 4u; t++) {
    let tx = t & 1u;
    let ty = t >> 1u;
    let tap_hc = clamp(half_base + vec2i(i32(tx), i32(ty)), vec2i(0), r_hi);
    let r_tex = textureLoad(refl_resolved, tap_hc, 0);
    let r_raw = select(vec4u(0u), r_tex, r_tex.x != 0u && (r_tex.w & 1u) != 0u);
    let r_packed = r_raw.x;
    let wz = bitcast<f32>(r_raw.z);
    if (r_packed == 0u || !(wz > 0.0) || ((r_raw.w >> 2u) & 3u) != target_lobe) {
      continue;
    }
    if (wz < rz_lo || reverse_z < wz * 0.70) {
      continue;
    }
    let ws_n = deferred_oct_decode(unpack2x16snorm(r_raw.y));
    let n_dot = dot(ws_n, target_normal);
    if (n_dot < 0.52) {
      continue;
    }
    var d_plane = 0.0;
    if (plane_up_on) {
      let hz = (view_depth * (reverse_z + wg_p22)) / max(wz + wg_p22, 1.0e-6);
      let tap_sub = (r_raw.w >> 4u) & 3u;
      let dpx=(vec2f(tap_hc)*2.0+vec2f(f32(tap_sub&1u),f32((tap_sub>>1u)&1u))+vec2f(0.5))-pixel_f;
      let dp = view_dir * ((view_depth - hz) * inv_vz) + (wg_d_ray_dx * dpx.x + wg_d_ray_dy * dpx.y) * hz;
      d_plane = max(abs(dot(dp, geom_normal)), abs(dot(dp, ws_n)));
      if (d_plane > plane_hard) {
        continue;
      }
    }
    let r_rgb = deferred_unpack_rgb9e5(r_packed);
    let sw_t = select(1.0 - frac.x, frac.x, tx != 0u) * select(1.0 - frac.y, frac.y, ty != 0u);
    let nd2 = n_dot * n_dot;
    let nd4 = nd2 * nd2;
    let pd = d_plane * inv_plane_tol;
    let w_edge = select(smoothstep(0.52, 0.74, n_dot), 1.0, n_dot >= 0.74) * select(1.0, 1.0 - smoothstep(plane_hard * 0.72, plane_hard, d_plane), plane_up_on);
    let w_dr = 1.0 / ((1.0 + pd * pd * 4.0) * (1.0 + abs(unpack2x16float(r_raw.w).y - target_alpha) * 16.0));
    let w = sw_t * w_edge * w_dr * (nd4 * nd4);
    accum += r_rgb * w;
    wsum += w;
  }
  if (wsum > 1.0e-5) {
    return vec4f(accum / wsum, clamp(wsum, 0.0, 1.0));
  }
  return vec4f(0.0);`
      : `
  let lbase = vec2i((local_xy + vec2u(1u)) >> vec2u(1u));
  let frac = vec2f(select(0.75, 0.25, (local_xy.x & 1u) != 0u), select(0.75, 0.25, (local_xy.y & 1u) != 0u));
  let plane_up_on = ${prodConstFlags ? "true" : "(settings.source_payload.x & 128u) == 0u"};
  let wg_half_origin = vec2i((pixel - local_xy) >> vec2u(1u)) - vec2i(1);
  let r_hi = vec2i(work_dims) - vec2i(1);
  let pixel_f = vec2f(pixel) + vec2f(0.5);
  let plane_tol = max(0.04, view_depth * 0.018);
  let inv_plane_tol = 1.0 / plane_tol;
  let plane_hard = plane_tol * 2.5;
  let rz_lo = reverse_z * 0.70;
  let geom_normal = deferred_unpack_oct8(geom_oct_packed);
  let inv_vz = 1.0 / max(dot(view_dir, wg_cam_b), 0.1);
  var accum = vec3f(0.0);
  var wsum = 0.0;

  for (var t = 0u; t < 4u; t++) {
    let tx = t & 1u;
    let ty = t >> 1u;
    let slot = u32(lbase.y + i32(ty)) * 6u + u32(lbase.x + i32(tx));
    let r_raw = wg_refl_raw[slot];
    let r_packed = r_raw.x;
    let wz = bitcast<f32>(r_raw.z);
    if (r_packed == 0u || !(wz > 0.0) || ((r_raw.w >> 2u) & 3u) != target_lobe) {
      continue;
    }
    if (plane_up_on && (wz < rz_lo || reverse_z < wz * 0.70)) {
      continue;
    }
    let ws_n = deferred_oct_decode(unpack2x16snorm(r_raw.y));
    let n_dot = dot(ws_n, target_normal);
    if (n_dot < 0.52) {
      continue;
    }
    var d_plane = 0.0;
    if (plane_up_on) {
      let hz = (view_depth * (reverse_z + wg_p22)) / max(wz + wg_p22, 1.0e-6);
      let tap_hc = clamp(wg_half_origin + lbase + vec2i(i32(tx), i32(ty)), vec2i(0), r_hi);
      let tap_sub = (r_raw.w >> 4u) & 3u;
      let dpx=(vec2f(tap_hc)*2.0+vec2f(f32(tap_sub&1u),f32((tap_sub>>1u)&1u))+vec2f(0.5))-pixel_f;
      let dp = view_dir * ((view_depth - hz) * inv_vz) + (wg_d_ray_dx * dpx.x + wg_d_ray_dy * dpx.y) * hz;
      d_plane = max(abs(dot(dp, geom_normal)), abs(dot(dp, ws_n)));
      if (d_plane > plane_hard) {
        continue;
      }
    }
    let r_rgb = deferred_unpack_rgb9e5(r_packed);
    let sw_t = select(1.0 - frac.x, frac.x, tx != 0u) * select(1.0 - frac.y, frac.y, ty != 0u);
    let nd2 = n_dot * n_dot;
    let nd4 = nd2 * nd2;
    let pd = d_plane * inv_plane_tol;
    let w_edge = select(smoothstep(0.52, 0.74, n_dot), 1.0, n_dot >= 0.74) * select(1.0, 1.0 - smoothstep(plane_hard * 0.72, plane_hard, d_plane), plane_up_on);
    let w_dr = 1.0 / ((1.0 + pd * pd * 4.0) * (1.0 + abs(unpack2x16float(r_raw.w).y - target_alpha) * 16.0));
    let w = sw_t * w_edge * w_dr * (nd4 * nd4);
    accum += r_rgb * w;
    wsum += w;
  }
  if (wsum > 1.0e-5) {
    return vec4f(accum / wsum, clamp(wsum, 0.0, 1.0));
  }
  return vec4f(0.0);`
    : `
  let rate_u = max(deferred_refl.layout_info.y, 1u);
  if (rate_u == 1u) {
    let r_coord = min(pixel, work_dims - vec2u(1u));
    let r_tex = textureLoad(refl_resolved, vec2i(r_coord), 0);
    if (r_tex.x == 0u || (r_tex.w & 1u) == 0u || ((r_tex.w >> 2u) & 3u) != target_lobe) {
      return vec4f(0.0);
    }
    return vec4f(deferred_unpack_rgb9e5(r_tex.x), 1.0);
  }
  let rate_f = f32(rate_u);
  let coord = clamp(vec2i((vec2f(pixel) + vec2f(0.5)) / rate_f), vec2i(0), vec2i(work_dims) - vec2i(1));
  let r_tex = textureLoad(refl_resolved, coord, 0);
  if (r_tex.x == 0u || (r_tex.w & 1u) == 0u || ((r_tex.w >> 2u) & 3u) != target_lobe) {
    return vec4f(0.0);
  }
  return vec4f(deferred_unpack_rgb9e5(r_tex.x), 1.0);`
}
}`
    : ""
}
@group(0) @binding(7) var local_direct_in: texture_2d<f32>;
@group(0) @binding(8) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(9) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(10) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(${OPAQUE_DEFERRED_ENV_CLOSURE_CTRL_BINDING}) var<storage, read> deferred_closure_ctrl: array<u32>;
${fastSplit ? `@group(0) @binding(${OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING}) var<storage, read_write> env_ext_jobs: array<atomic<u32>>;\n@group(0) @binding(${OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING}) var<storage, read> local_tile_active: array<u32>;` : extSplit ? `@group(0) @binding(${OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING}) var<storage, read> env_ext_jobs: array<u32>;\n@group(0) @binding(${OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING}) var<storage, read> local_tile_active: array<u32>;` : ""}

${fastSplit || extSplit ? "const CLOSURE_WAVE_SPILL: bool = false;" : "override CLOSURE_WAVE_SPILL: bool = false;"}${
  (fastSplit || extSplit) && gi ? "\noverride GI_STEADY_FADE_ONE: bool = false;" : ""
}${
  !fastSplit
    ? `
fn env_eval_aniso_ibl(
  normal: vec3f,
  direction: vec3f,
  aniso_t: vec3f,
  roughness: f32,
  aniso_s: f32,
  use_ground: bool,
  ground_ref: vec3f,
  sky_vis: f32
) -> vec3f {
  // 3-tap Gauss-Hermite quadrature (exact through degree-5 smooth environment polynomials on prefiltered mipmaps,
  // -40% cubemap atlas fetches on anisotropic brushed metals vs 5-tap!).
  let aa_aniso = openpbr_aniso_alphas(roughness * roughness, aniso_s);
  let sigma_t = sqrt(max(aa_aniso.x * aa_aniso.x - aa_aniso.y * aa_aniso.y, 0.0));
  let r_minor = clamp(sqrt(aa_aniso.y), 0.02, 1.0);
  let offsets = array<f32, 3>(-1.2247449, 0.0, 1.2247449);
  let gh_w = array<f32, 3>(0.1666667, 0.6666667, 0.1666667);
  var aniso_acc = vec3f(0.0);
  var aniso_w = 0.0;
  for (var tap = 0u; tap < 3u; tap = tap + 1u) {
    let hk = normalize(normal + aniso_t * (sigma_t * offsets[tap]));
    let rk = reflect(-direction, hk);
    let wk = clamp(dot(rk, normal), 0.05, 1.0) * gh_w[tap];
    let sky_tap = sample_native_environment_atlas(environment_specular, environment_sampler, rk, r_minor);
    let tap_rad = select(sky_tap, mix(ground_ref, sky_tap, smoothstep(-0.04, 0.04, rk.y) * sky_vis), use_ground);
    aniso_acc += tap_rad * wk;
    aniso_w += wk;
  }
  return aniso_acc / max(aniso_w, 1.0e-4);
}`
    : ""
}

// Group 1: Environment IBL, 1-tap Hybrid Sun Shadow Mask, and GI SH-L1 (zero standalone AO texture)
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(7) var environment_dfg: texture_2d<f32>;
${deferredEnvOcclusionFunctionWgsl(profile.ambientOcclusion, gi, extSplit)}
${
  sunShadows
    ? `@group(1) @binding(${DEFERRED_SUN_SHADOW_MASK_BINDING}) var sun_shadow_mask: texture_2d<f32>;`
    : ""
}
@group(1) @binding(15) var environment_sampler: sampler;
${
  gi
    ? /* wgsl */ `const NATIVE_GI_REACTIVE: f32 = 0.16;
const NATIVE_GI_UNRESOLVED_SKY: f32 = 0.002;
@group(1) @binding(17) var half_gi_packed: texture_2d<u32>;
@group(1) @binding(${OPAQUE_DEFERRED_GI_GAP_STATS_BINDING}) var<storage, read_write> gi_gap_stats: array<atomic<u32>>;${T(`
@group(1) @binding(${OPAQUE_DEFERRED_HALF_GI_ENV_DIFF_BINDING}) var<storage, read> half_gi_env: array<vec4u>;`)}

${
  extSplit
    ? ""
    : `// Single fused 6x6 half-res GI tile LDS: 1 textureLoad per texel (36 vs 108), unpacked ONCE into f16
// during lid < 36 preload so the 4-tap pixel upsample loop executes ZERO rgb9e5/bit/I2F unpacks!
var<workgroup> wg_gi_diff: array<${H4}, 36>; // rgb = diff, a = valid (0 or 1)
var<workgroup> wg_gi_spec: array<${H4}, 36>; // rgb = spec, a = sky
var<workgroup> wg_gi_z_cr: array<${H4}, 36>; // x = view_depth, y = conf, z = reactive, w = 0
var<workgroup> wg_gi_nrm: array<${H4}, 36>;${T(`
var<workgroup> wg_gi_env_diff: array<${H4}, 36>;
var<workgroup> wg_gi_env_spec: array<${H4}, 36>;`)}`
}

struct HalfGiSample {
  diff_valid: ${H4},
  spec_sky: ${H4},
  conf_reactive: vec2f,${hasAo ? "\n  vbao_packed0: u32,\n  bent_packed: u32," : ""}${T(`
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
  geom_oct_packed: u32
) -> HalfGiSample {
  var out: HalfGiSample;
  if ((settings.source_payload.x & 2u) == 0u) {
    out.diff_valid = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
    out.spec_sky = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(1.0));
    out.conf_reactive = vec2f(0.0, 0.0);${
      hasAo
        ? `
    let vu_off = vbao_upsample_half(
      pixel,
      local_xy,
      view_depth,
      shading_normal,
      vec2u((settings.source_payload.x >> 11u) & 1u, (settings.source_payload.x >> 12u) & 1u),
      (settings.source_payload.x & 8192u) != 0u
    );
    out.vbao_packed0 = vu_off.x;
    out.bent_packed = vu_off.y;`
        : ""
    }${T(`
    out.env_diff = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
    out.env_spec = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));`)}
    return out;
  }${
    extSplit
      ? `
  let half_base = vec2i((pixel + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
  let hfrac = vec2f(select(0.75, 0.25, (pixel.x & 1u) != 0u), select(0.75, 0.25, (pixel.y & 1u) != 0u));
  let plane_up_on = ${prodConstFlags ? "true" : "(settings.source_payload.x & 128u) == 0u"};
  let half_hi = vec2i((dims + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
  let pixel_f = vec2f(pixel) + vec2f(0.5);
  let plane_tol = max(0.04, view_depth * 0.018);
  let inv_plane_tol = 1.0 / plane_tol;
  let plane_hard = plane_tol * 2.5;
  var acc_diff = vec3f(0.0);
  var acc_spec = vec4f(0.0);
  var acc_cr = vec2f(0.0);${
    hasAo
      ? `
  let revert_vbao = (settings.source_payload.x & 8192u) != 0u;
  let vbao_c_oct = deferred_oct_encode(shading_normal);
  let vbao_z_tol = max(0.08, 0.06 * view_depth);
  let vbao_inv_z_tol = 1.0 / max(0.10, 0.085 * view_depth);
  var acc_vbao = vec3f(0.0);
  var vbao_wsum = 0.0;
  var vbao_best_w = -1.0;
  var vbao_best_pkt = vec2u(0x00ffffffu, 0xffffffffu);
  let sp_vbao = settings.source_payload.x;
  let gi_fade_u_vbao = sp_vbao >> 16u;
  let need_vbao = ${
    hasDebugView
      ? "true"
      : "((sp_vbao & (16u | 64u | 128u)) != 0u) || (gi_fade_u_vbao != 0u && gi_fade_u_vbao < 65535u)"
  };
  if (need_vbao && !revert_vbao) {
    let v_center = vec2i(pixel >> vec2u(1u));
    let v_sub = vec2f(f32(pixel.x & 1u) - 0.5, f32(pixel.y & 1u) - 0.5) * 0.5;
    for (var voy = -1; voy <= 1; voy++) {
      let dy = f32(voy) - v_sub.y;
      for (var vox = -1; vox <= 1; vox++) {
        let dx = f32(vox) - v_sub.x;
        let vp = textureLoad(vbao_half_in, clamp(v_center + vec2i(vox, voy), vec2i(0), half_hi), 0).xy;
        let vp_z = unpack2x16float(vp.y).y;
        if (vp_z > 1.0e-4) {
          let vp_wz = clamp(1.0 - abs(vp_z - view_depth) * vbao_inv_z_tol, 0.0, 1.0);
          let vp_oct = (vec2f(f32((vp.x >> 24u) & 15u), f32((vp.x >> 28u) & 15u)) - vec2f(7.0)) * (1.0 / 7.0);
          let vp_wn_l = clamp(1.0 - (abs(vbao_c_oct.x - vp_oct.x) + abs(vbao_c_oct.y - vp_oct.y)) * 1.35, 0.0, 1.0);
          let vp_wn = vp_wn_l * vp_wn_l;
          let d2 = dx * dx + dy * dy;
          let vp_sw = 1.0 / (1.0 + d2 * (0.65 + 0.21 * d2));
          let vp_w = vp_sw * vp_wz * vp_wn;
          if (vp_w > 0.0) {
            if (vp_w > vbao_best_w) {
              vbao_best_w = vp_w;
              vbao_best_pkt = vp;
            }
            acc_vbao += unpack4x8unorm(vp.x).xyz * vp_w;
            vbao_wsum += vp_w;
          }
        }
      }
    }
  }`
      : ""
  }
  var wsum = 0.0;
  var best_tier = 0u;
  var best_rel = 1.0e9;
  var best_gp = vec4u(0u);
  var best_hc = vec2i(0);
  let inv_z = 1.0 / max(view_depth, 0.05);
  let single_spec_gi = ${prodConstFlags ? "true" : "(settings.source_payload.x & 64u) == 0u"};
  var geom_ready = false;
  var geom_normal = shading_normal;
  var inv_vz = 1.0;
  for (var t = 0u; t < 4u; t++) {
    let tx = t & 1u;
    let ty = t >> 1u;
    let tap_hc = clamp(half_base + vec2i(i32(tx), i32(ty)), vec2i(0), half_hi);
    let gp = textureLoad(half_gi_packed, tap_hc, 0);
    if (gp.w == 0u) {
      continue;
    }
    let zw = unpack2x16float(gp.w);
    let hz = zw.x;
    if (hz <= 0.0) {
      continue;
    }
    let rel_z = abs(hz - view_depth) * inv_z;
    if (plane_up_on && rel_z > 0.30) {
      continue;
    }
    let z4 = unpack4x8unorm(gp.z);
    let hn = deferred_oct_decode(z4.xy * 2.0 - vec2f(1.0));
    let nd = saturate(dot(shading_normal, hn));
    let nd2 = nd * nd;
    let nw = nd2 * nd2;
    let bw = select(1.0 - hfrac.x, hfrac.x, tx != 0u) * select(1.0 - hfrac.y, hfrac.y, ty != 0u);
    var dw: f32;
    var tier = 0u;
    var metric = rel_z;
    if (plane_up_on) {
      var d_plane = rel_z * view_depth * 0.35;
      var plane_fade = 1.0;
      if (rel_z > 0.015) {
        if (!geom_ready) {
          geom_normal = deferred_unpack_oct8(geom_oct_packed);
          inv_vz = 1.0 / max(dot(view_dir, wg_cam_b), 0.1);
          geom_ready = true;
        }
        let dpx = (vec2f(tap_hc) * 2.0 + vec2f(1.0)) - pixel_f;
        let dp = view_dir * ((view_depth - hz) * inv_vz) + (wg_d_ray_dx * dpx.x + wg_d_ray_dy * dpx.y) * hz;
        d_plane = max(abs(dot(dp, geom_normal)), abs(dot(dp, hn)));
        if (d_plane > plane_hard || rel_z > 0.30) {
          continue;
        }
        plane_fade = 1.0 - smoothstep(plane_hard * 0.72, plane_hard, d_plane);
      }
      if (d_plane <= plane_tol * 1.5 && nd > 0.35) {
        tier = 3u;
      } else if (nd > 0.10) {
        tier = 2u;
      } else {
        tier = 1u;
      }
      metric = d_plane;
      let pd = d_plane * inv_plane_tol;
      dw = (1.0 / (1.0 + pd * pd * 4.0)) * plane_fade;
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
      best_gp = gp;
      best_hc = tap_hc;
    }
    let w = bw * dw * nw;
    if (w > 1.0e-4) {
      acc_diff += deferred_unpack_rgb9e5(gp.x) * w;
      acc_spec += vec4f(deferred_unpack_rgb9e5(gp.y), z4.z) * w;
      acc_cr += vec2f(zw.y, z4.w) * w;${
        hasAo
          ? `
      if (need_vbao && revert_vbao) {
        let vp = textureLoad(vbao_half_in, tap_hc, 0).xy;
        let vp_z = unpack2x16float(vp.y).y;
        if (vp_z > 1.0e-4 && abs(vp_z - view_depth) <= vbao_z_tol) {
          acc_vbao += unpack4x8unorm(vp.x).xyz * w;
          vbao_wsum += w;
        }
      }`
          : ""
      }
      wsum += w;
    }
  }
  if (wsum > 1.0e-4) {
    let inv_w = 1.0 / wsum;
    out.diff_valid = ${H4}(vec4f(clamp(acc_diff * inv_w, vec3f(0.0), vec3f(65000.0)), 1.0));
    out.spec_sky = ${H4}(clamp(acc_spec * inv_w, vec4f(0.0), vec4f(65000.0)));
    out.conf_reactive = acc_cr * inv_w;${
      hasAo
        ? `
    if (!need_vbao) {
      out.vbao_packed0 = 0x00ffffffu;
      out.bent_packed = 0xffffffffu;
    } else if (!revert_vbao) {
      out.bent_packed = select(0xffffffffu, vbao_best_pkt.y & 0xffffu, vbao_best_w > 0.0);
      out.vbao_packed0 = select(
        select(0x00ffffffu, vbao_best_pkt.x & 0x00ffffffu, vbao_best_w > 0.0),
        pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)),
        vbao_wsum > 1.0e-4
      );
    } else {
      let bvp = textureLoad(vbao_half_in, best_hc, 0).xy;
      let bvp_z = unpack2x16float(bvp.y).y;
      let bvp_ok = best_tier > 0u && bvp_z > 1.0e-4 && abs(bvp_z - view_depth) <= vbao_z_tol * 1.5;
      out.bent_packed = select(0xffffffffu, bvp.y & 0xffffu, bvp_ok);
      out.vbao_packed0 = select(
        select(0x00ffffffu, bvp.x & 0x00ffffffu, bvp_ok),
        pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)),
        vbao_wsum > 1.0e-4
      );
    }`
        : ""
    }
    return out;
  }
  if (best_tier > 0u) {
    let bz4 = unpack4x8unorm(best_gp.z);
    let bzw = unpack2x16float(best_gp.w);
    out.diff_valid = ${H4}(vec4f(deferred_unpack_rgb9e5(best_gp.x), 1.0));
    out.spec_sky = ${H4}(vec4f(deferred_unpack_rgb9e5(best_gp.y), bz4.z));
    out.conf_reactive = vec2f(bzw.y, bz4.w);${
      hasAo
        ? `
    if (!need_vbao) {
      out.vbao_packed0 = 0x00ffffffu;
      out.bent_packed = 0xffffffffu;
    } else if (!revert_vbao) {
      out.bent_packed = select(0xffffffffu, vbao_best_pkt.y & 0xffffu, vbao_best_w > 0.0);
      out.vbao_packed0 = select(
        select(0x00ffffffu, vbao_best_pkt.x & 0x00ffffffu, vbao_best_w > 0.0),
        pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)),
        vbao_wsum > 1.0e-4
      );
    } else {
      let bvp2 = textureLoad(vbao_half_in, best_hc, 0).xy;
      let bvp2_z = unpack2x16float(bvp2.y).y;
      let bvp2_ok = bvp2_z > 1.0e-4 && abs(bvp2_z - view_depth) <= vbao_z_tol * 1.5;
      out.vbao_packed0 = select(0x00ffffffu, bvp2.x & 0x00ffffffu, bvp2_ok);
      out.bent_packed = select(0xffffffffu, bvp2.y & 0xffffu, bvp2_ok);
    }`
        : ""
    }
    return out;
  }
  if ((settings.source_payload.x & 16u) == 0u) {
    // Lean 4-neighbor cross fallback for rare <0.5% EnvExt silhouette edges (cuts ~14 live VGPRs vs 9-tap dual-bucket loop).
    if (!geom_ready) {
      geom_normal = deferred_unpack_oct8(geom_oct_packed);
      inv_vz = 1.0 / max(dot(view_dir, wg_cam_b), 0.1);
    }
    var lds_best_score = 1.0e9;
    var lds_best_gp = vec4u(0u);
    var lds_best_hc = vec2i(0);
    var lds_found = false;
    let offs = array<vec2i, 4>(vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1));
    for (var k = 0u; k < 4u; k++) {
      let s_hc = clamp(half_base + offs[k], vec2i(0), half_hi);
      let s_gp = textureLoad(half_gi_packed, s_hc, 0);
      if (s_gp.w == 0u) {
        continue;
      }
      let s_zw = unpack2x16float(s_gp.w);
      let s_hz = s_zw.x;
      if (s_hz <= 0.0) {
        continue;
      }
      let s_rel = abs(s_hz - view_depth) * inv_z;
      if (s_rel > 0.35) {
        continue;
      }
      let s_z4 = unpack4x8unorm(s_gp.z);
      let s_hn = deferred_oct_decode(s_z4.xy * 2.0 - vec2f(1.0));
      let s_nd = saturate(dot(shading_normal, s_hn));
      if (s_nd < 0.25 && s_rel > 0.06) {
        continue;
      }
      let s_dpx = (vec2f(s_hc) * 2.0 + vec2f(1.0)) - pixel_f;
      let s_dp = view_dir * ((view_depth - s_hz) * inv_vz) + (wg_d_ray_dx * s_dpx.x + wg_d_ray_dy * s_dpx.y) * s_hz;
      let s_d_plane = max(abs(dot(s_dp, geom_normal)), abs(dot(s_dp, s_hn)));
      if (s_nd >= 0.25 && s_d_plane > plane_hard * 1.5) {
        continue;
      }
      let score = s_d_plane * inv_plane_tol + (1.0 - s_nd) * 1.2 + s_rel * 0.5;
      if (score < lds_best_score) {
        lds_best_score = score;
        lds_best_gp = s_gp;
        lds_best_hc = s_hc;
        lds_found = true;
      }
    }
    if (lds_found) {
      let lz4 = unpack4x8unorm(lds_best_gp.z);
      let lzw = unpack2x16float(lds_best_gp.w);
      out.diff_valid = ${H4}(vec4f(deferred_unpack_rgb9e5(lds_best_gp.x), 1.0));
      out.spec_sky = ${H4}(vec4f(deferred_unpack_rgb9e5(lds_best_gp.y), lz4.z));
      out.conf_reactive = vec2f(lzw.y, lz4.w);${
        hasAo
          ? `
      if (!need_vbao) {
        out.vbao_packed0 = 0x00ffffffu;
        out.bent_packed = 0xffffffffu;
      } else {
        let lvp = textureLoad(vbao_half_in, lds_best_hc, 0).xy;
        let lvp_z = unpack2x16float(lvp.y).y;
        let lvp_oct = (vec2f(f32((lvp.x >> 24u) & 15u), f32((lvp.x >> 28u) & 15u)) - vec2f(7.0)) * (1.0 / 7.0);
        let lvp_n_ok = revert_vbao || (abs(vbao_c_oct.x - lvp_oct.x) + abs(vbao_c_oct.y - lvp_oct.y)) < 0.75;
        let lvp_ok = lvp_z > 1.0e-4 && abs(lvp_z - view_depth) <= vbao_z_tol * 2.0 && lvp_n_ok;
        out.vbao_packed0 = select(
          select(0x00ffffffu, lvp.x & 0x00ffffffu, lvp_ok),
          select(select(0x00ffffffu, vbao_best_pkt.x & 0x00ffffffu, vbao_best_w > 0.0), pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)), vbao_wsum > 1.0e-4),
          !revert_vbao
        );
        out.bent_packed = select(
          select(0xffffffffu, lvp.y & 0xffffu, lvp_ok),
          select(0xffffffffu, vbao_best_pkt.y & 0xffffu, vbao_best_w > 0.0),
          !revert_vbao
        );
      }`
          : ""
      }
      return out;
    }
  }
  out.diff_valid = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
  out.spec_sky = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(NATIVE_GI_UNRESOLVED_SKY));
  out.conf_reactive = vec2f(0.0, 0.0);${
    hasAo
      ? `
  out.vbao_packed0 = select(0x00ffffffu,
    select(select(0x00ffffffu, vbao_best_pkt.x & 0x00ffffffu, vbao_best_w > 0.0),
      pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)), vbao_wsum > 1.0e-4),
    need_vbao && !revert_vbao);
  out.bent_packed = select(0xffffffffu, vbao_best_pkt.y & 0xffffu, need_vbao && !revert_vbao && vbao_best_w > 0.0);`
      : ""
  }
  return out;`
      : `
  let lbase = vec2i((local_xy + vec2u(1u)) >> vec2u(1u));
  let hfrac = vec2f(select(0.75, 0.25, (local_xy.x & 1u) != 0u), select(0.75, 0.25, (local_xy.y & 1u) != 0u));
  let plane_up_on = ${prodConstFlags ? "true" : "(settings.source_payload.x & 128u) == 0u"};
  let wg_half_origin = vec2i((pixel - local_xy) >> vec2u(1u)) - vec2i(1);
  let half_hi = vec2i((dims + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
  let pixel_f = vec2f(pixel) + vec2f(0.5);
  let plane_tol = max(0.04, view_depth * 0.018);
  let inv_plane_tol = 1.0 / plane_tol;
  let plane_hard = plane_tol * 2.5;
  var acc_diff = vec3f(0.0);
  var acc_spec = vec4f(0.0);
  var acc_cr = vec2f(0.0);${
    hasAo
      ? `
  let vbao_cb = vec2u((settings.source_payload.x >> 11u) & 1u, (settings.source_payload.x >> 12u) & 1u);
  let revert_vbao = (settings.source_payload.x & 8192u) != 0u;
  let vbao_hfrac = vec2f(
    f32(1u - (local_xy.x & 1u) + (1u - vbao_cb.x)) * 0.5,
    f32(1u - (local_xy.y & 1u) + (1u - vbao_cb.y)) * 0.5
  );
  let vbao_c_oct = deferred_oct_encode(shading_normal);
  let vbao_z_tol = max(0.08, 0.06 * view_depth);
  let vbao_inv_z_tol = 1.0 / max(0.10, 0.085 * view_depth);
  var acc_vbao = vec3f(0.0);
  var vbao_wsum = 0.0;
  var vbao_best_w = -1.0;
  var vbao_best_pkt = vec2u(0x00ffffffu, 0xffffffffu);
  let sp_vbao = settings.source_payload.x;
  let gi_fade_u_vbao = sp_vbao >> 16u;
  let need_vbao = ${
    hasDebugView
      ? "true"
      : "((sp_vbao & (16u | 64u | 128u)) != 0u) || (gi_fade_u_vbao != 0u && gi_fade_u_vbao < 65535u)"
  };
  if (need_vbao && !revert_vbao) {
    let v_center = vec2i(local_xy >> vec2u(1u)) + vec2i(1);
    let v_sub = vec2f(f32(local_xy.x & 1u) - 0.5, f32(local_xy.y & 1u) - 0.5) * 0.5;
    for (var voy = -1; voy <= 1; voy++) {
      let sy = clamp(v_center.y + voy, 0, 5);
      let dy = f32(voy) - v_sub.y;
      for (var vox = -1; vox <= 1; vox++) {
        let sx = clamp(v_center.x + vox, 0, 5);
        let dx = f32(vox) - v_sub.x;
        let v_slot = u32(sy) * 6u + u32(sx);
        let vp = wg_vbao_half[v_slot];
        let vp_z = unpack2x16float(vp.y).y;
        if (vp_z > 1.0e-4) {
          let vp_wz = clamp(1.0 - abs(vp_z - view_depth) * vbao_inv_z_tol, 0.0, 1.0);
          let vp_oct = (vec2f(f32((vp.x >> 24u) & 15u), f32((vp.x >> 28u) & 15u)) - vec2f(7.0)) * (1.0 / 7.0);
          let vp_wn_l = clamp(1.0 - (abs(vbao_c_oct.x - vp_oct.x) + abs(vbao_c_oct.y - vp_oct.y)) * 1.35, 0.0, 1.0);
          let vp_wn = vp_wn_l * vp_wn_l;
          let d2 = dx * dx + dy * dy;
          let vp_sw = 1.0 / (1.0 + d2 * (0.65 + 0.21 * d2));
          let vp_w = vp_sw * vp_wz * vp_wn;
          if (vp_w > 0.0) {
            if (vp_w > vbao_best_w) {
              vbao_best_w = vp_w;
              vbao_best_pkt = vp;
            }
            acc_vbao += unpack4x8unorm(vp.x).xyz * vp_w;
            vbao_wsum += vp_w;
          }
        }
      }
    }
  }`
      : ""
  }${T(`
  var acc_env_diff = vec4f(0.0);
  var acc_env_spec = vec4f(0.0);`)}
  var wsum = 0.0;
  var best_tier = 0u;
  var best_rel = 1.0e9;
  var best_slot = 0u;
  let inv_z = 1.0 / max(view_depth, 0.05);
  let single_spec_gi = ${prodConstFlags ? "true" : "(settings.source_payload.x & 64u) == 0u"};
  var geom_ready = false;
  var geom_normal = shading_normal;
  var inv_vz = 1.0;
  for (var t = 0u; t < 4u; t++) {
    let tx = t & 1u;
    let ty = t >> 1u;
    let slot = u32(lbase.y + i32(ty)) * 6u + u32(lbase.x + i32(tx));
    let zcr = vec4f(wg_gi_z_cr[slot]);
    if (zcr.x <= 0.0) {
      continue;
    }
    let hz = zcr.x;
    let rel_z = abs(hz - view_depth) * inv_z;
    if (plane_up_on && rel_z > 0.30) {
      continue;
    }
    let hn = vec3f(wg_gi_nrm[slot].xyz);
    let nd = saturate(dot(shading_normal, hn));
    let nd2 = nd * nd;
    let nw = nd2 * nd2;
    let bw = select(1.0 - hfrac.x, hfrac.x, tx != 0u) * select(1.0 - hfrac.y, hfrac.y, ty != 0u);
    var dw: f32;
    var tier = 0u;
    var metric = rel_z;
    if (plane_up_on) {
      // Cauchy-Schwarz flat-interior fast path: skips geom_normal oct-decode, inv_vz div, AND smoothstep on ~92% of pixels!
      var d_plane = rel_z * view_depth * 0.35;
      var plane_fade = 1.0;
      if (rel_z > 0.015) {
        if (!geom_ready) {
          geom_normal = deferred_unpack_oct8(geom_oct_packed);
          inv_vz = 1.0 / max(dot(view_dir, wg_cam_b), 0.1);
          geom_ready = true;
        }
        let tap_hc = clamp(wg_half_origin + lbase + vec2i(i32(tx), i32(ty)), vec2i(0), half_hi);
        let dpx = (vec2f(tap_hc) * 2.0 + vec2f(1.0)) - pixel_f;
        let dp = view_dir * ((view_depth - hz) * inv_vz) + (wg_d_ray_dx * dpx.x + wg_d_ray_dy * dpx.y) * hz;
        d_plane = max(abs(dot(dp, geom_normal)), abs(dot(dp, hn)));
        if (d_plane > plane_hard || rel_z > 0.30) {
          continue;
        }
        plane_fade = 1.0 - smoothstep(plane_hard * 0.72, plane_hard, d_plane);
      }
      if (d_plane <= plane_tol * 1.5 && nd > 0.35) {
        tier = 3u;
      } else if (nd > 0.10) {
        tier = 2u;
      } else {
        tier = 1u;
      }
      metric = d_plane;
      let pd = d_plane * inv_plane_tol;
      dw = (1.0 / (1.0 + pd * pd * 4.0)) * plane_fade;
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
    }
    let w = bw * dw * nw;
    if (w > 1.0e-4) {
      acc_diff += vec3f(wg_gi_diff[slot].rgb) * w;
      acc_spec += vec4f(wg_gi_spec[slot]) * w;
      acc_cr += zcr.yz * w;${
        hasAo
          ? `
      if (need_vbao && revert_vbao) {
        let vp = wg_vbao_half[slot];
        let vp_z = unpack2x16float(vp.y).y;
        if (vp_z > 1.0e-4 && abs(vp_z - view_depth) <= vbao_z_tol) {
          acc_vbao += unpack4x8unorm(vp.x).xyz * w;
          vbao_wsum += w;
        }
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
    out.diff_valid = ${H4}(vec4f(clamp(acc_diff * inv_w, vec3f(0.0), vec3f(65000.0)), 1.0));
    out.spec_sky = ${H4}(clamp(acc_spec * inv_w, vec4f(0.0), vec4f(65000.0)));
    out.conf_reactive = acc_cr * inv_w;${
      hasAo
        ? `
    if (!need_vbao) {
      out.vbao_packed0 = 0x00ffffffu;
      out.bent_packed = 0xffffffffu;
    } else if (!revert_vbao) {
      out.bent_packed = select(0xffffffffu, vbao_best_pkt.y & 0xffffu, vbao_best_w > 0.0);
      out.vbao_packed0 = select(
        select(0x00ffffffu, vbao_best_pkt.x & 0x00ffffffu, vbao_best_w > 0.0),
        pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)),
        vbao_wsum > 1.0e-4
      );
    } else {
      let bvp = wg_vbao_half[best_slot];
      let bvp_z = unpack2x16float(bvp.y).y;
      let bvp_ok = best_tier > 0u && bvp_z > 1.0e-4 && abs(bvp_z - view_depth) <= vbao_z_tol * 1.5;
      out.bent_packed = select(0xffffffffu, bvp.y & 0xffffu, bvp_ok);
      out.vbao_packed0 = select(
        select(0x00ffffffu, bvp.x & 0x00ffffffu, bvp_ok),
        pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)),
        vbao_wsum > 1.0e-4
      );
    }`
        : ""
    }${T(`
    out.env_diff = ${H4}(clamp(acc_env_diff * inv_w, vec4f(0.0), vec4f(65000.0)));
    out.env_spec = ${H4}(clamp(acc_env_spec * inv_w, vec4f(0.0), vec4f(65000.0)));`)}
    return out;
  }
  if (best_tier > 0u) {
    out.diff_valid = wg_gi_diff[best_slot];
    out.spec_sky = wg_gi_spec[best_slot];
    out.conf_reactive = vec2f(wg_gi_z_cr[best_slot].yz);${
      hasAo
        ? `
    if (!need_vbao) {
      out.vbao_packed0 = 0x00ffffffu;
      out.bent_packed = 0xffffffffu;
    } else if (!revert_vbao) {
      out.bent_packed = select(0xffffffffu, vbao_best_pkt.y & 0xffffu, vbao_best_w > 0.0);
      out.vbao_packed0 = select(
        select(0x00ffffffu, vbao_best_pkt.x & 0x00ffffffu, vbao_best_w > 0.0),
        pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)),
        vbao_wsum > 1.0e-4
      );
    } else {
      let bvp2 = wg_vbao_half[best_slot];
      let bvp2_z = unpack2x16float(bvp2.y).y;
      let bvp2_ok = bvp2_z > 1.0e-4 && abs(bvp2_z - view_depth) <= vbao_z_tol * 1.5;
      out.vbao_packed0 = select(0x00ffffffu, bvp2.x & 0x00ffffffu, bvp2_ok);
      out.bent_packed = select(0xffffffffu, bvp2.y & 0xffffu, bvp2_ok);
    }`
        : ""
    }${T(`
    out.env_diff = wg_gi_env_diff[best_slot];
    out.env_spec = wg_gi_env_spec[best_slot];`)}
    return out;
  }
  if ((settings.source_payload.x & 16u) == 0u) {
    let d_ray_dx = wg_d_ray_dx;
    let d_ray_dy = wg_d_ray_dy;
    if (!geom_ready) {
      geom_normal = deferred_unpack_oct8(geom_oct_packed);
      inv_vz = 1.0 / max(dot(view_dir, wg_cam_b), 0.1);
    }
    var lds_best_score = 1.0e9;
    var lds_slot = 0u;
    var lds_found = false;
    let bevel_max_dist2 = max(0.18, 0.025 * view_depth) * max(0.18, 0.025 * view_depth);
    var lds_bevel_dist2 = bevel_max_dist2;
    var lds_bevel_slot = 0xffffffffu;
    let c_x0 = max(lbase.x - 1, 0);
    let c_x1 = min(lbase.x + 1, 5);
    let c_y0 = max(lbase.y - 1, 0);
    let c_y1 = min(lbase.y + 1, 5);
    for (var sy_i = c_y0; sy_i <= c_y1; sy_i++) {
      for (var sx_i = c_x0; sx_i <= c_x1; sx_i++) {
        let s = u32(sy_i * 6 + sx_i);
        let s_hz = f32(wg_gi_z_cr[s].x);
        if (s_hz <= 0.0) {
          continue;
        }
        let s_rel = abs(s_hz - view_depth) * inv_z;
        let s_hn = vec3f(wg_gi_nrm[s].xyz);
        let s_nd = saturate(dot(shading_normal, s_hn));
        var score: f32;
        if (plane_up_on) {
          if (s_rel > 0.35) {
            continue;
          }
          let s_hc = clamp(wg_half_origin + vec2i(sx_i, sy_i), vec2i(0), half_hi);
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
          score = s_d_plane * inv_plane_tol + (1.0 - s_nd) * 1.2 + s_rel * 0.5;
        } else {
          if (s_rel > 0.65) {
            continue;
          }
          score = s_rel + (1.0 - s_nd) * 0.35;
        }
        if (score < lds_best_score) {
          lds_best_score = score;
          lds_slot = s;
          lds_found = true;
        }
      }
    }
    if (!lds_found && lds_bevel_slot < 36u) {
      lds_found = true;
      lds_slot = lds_bevel_slot;
    }
    if (lds_found) {
      out.diff_valid = wg_gi_diff[lds_slot];
      out.spec_sky = wg_gi_spec[lds_slot];
      out.conf_reactive = vec2f(wg_gi_z_cr[lds_slot].yz);${
        hasAo
          ? `
      if (!need_vbao) {
        out.vbao_packed0 = 0x00ffffffu;
        out.bent_packed = 0xffffffffu;
      } else {
        let lvp = wg_vbao_half[lds_slot];
        let lvp_z = unpack2x16float(lvp.y).y;
        let lvp_oct = (vec2f(f32((lvp.x >> 24u) & 15u), f32((lvp.x >> 28u) & 15u)) - vec2f(7.0)) * (1.0 / 7.0);
        let lvp_n_ok = revert_vbao || (abs(vbao_c_oct.x - lvp_oct.x) + abs(vbao_c_oct.y - lvp_oct.y)) < 0.75;
        let lvp_ok = lvp_z > 1.0e-4 && abs(lvp_z - view_depth) <= vbao_z_tol * 2.0 && lvp_n_ok;
        out.vbao_packed0 = select(
          select(0x00ffffffu, lvp.x & 0x00ffffffu, lvp_ok),
          select(select(0x00ffffffu, vbao_best_pkt.x & 0x00ffffffu, vbao_best_w > 0.0), pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)), vbao_wsum > 1.0e-4),
          !revert_vbao
        );
        out.bent_packed = select(
          select(0xffffffffu, lvp.y & 0xffffu, lvp_ok),
          select(0xffffffffu, vbao_best_pkt.y & 0xffffu, vbao_best_w > 0.0),
          !revert_vbao
        );
      }`
          : ""
      }${T(`
      out.env_diff = wg_gi_env_diff[lds_slot];
      out.env_spec = wg_gi_env_spec[lds_slot];`)}
      return out;
    }
  }
  out.diff_valid = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
  out.spec_sky = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(NATIVE_GI_UNRESOLVED_SKY));
  out.conf_reactive = vec2f(0.0, 0.0);${
    hasAo
      ? `
  // AO's physical receiver support is independent of whether the GI product was resolved.
  // Use the already validated taps; absent support remains neutral, never borrow a GI winner.
  out.vbao_packed0 = select(0x00ffffffu,
    select(select(0x00ffffffu, vbao_best_pkt.x & 0x00ffffffu, vbao_best_w > 0.0),
      pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)), vbao_wsum > 1.0e-4),
    need_vbao && !revert_vbao);
  out.bent_packed = select(0xffffffffu, vbao_best_pkt.y & 0xffffu, need_vbao && !revert_vbao && vbao_best_w > 0.0);`
      : ""
  }${T(`
  out.env_diff = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
  out.env_spec = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));`)}
  return out;`
  }
}`
    : ""
}

${
  extSplit
    ? `var<workgroup> wg_ext_pool_meta: vec4u; // x=tiles_x, y=s1_base, z=s1_cap, w=eon_base
var<workgroup> wg_ext_total_px: u32;`
    : fastSplit
      ? `var<workgroup> wg_env_tile_flags: u32;
var<workgroup> wg_env_s1_meta: vec4u; // z=eon_base, w=tile_idx${useFastSubgroups ? "" : "\nvar<workgroup> wg_env_ext_cnt: atomic<u32>;\nvar<workgroup> wg_env_ext_base: u32;"}`
      : `var<workgroup> wg_env_spill_lo: u32;
var<workgroup> wg_env_spill_hi: u32;
var<workgroup> wg_env_tile_flags: u32;
var<workgroup> wg_env_s1_hdr: vec4u;
var<workgroup> wg_env_s1_meta: vec4u; // x=s1_base, y=s1_cap, z=eon_base, w=tile_idx
var<workgroup> wg_env_s1_hv4: u32;`
}
${profile.physicalSun ? "var<workgroup> wg_sun_dir: vec3f;\nvar<workgroup> wg_sun_base_irr: vec3f;" : ""}

fn env_load_slab1_fast(h0: vec4u, s1_base: u32, s1_cap: u32, hv4: u32, bit: u32) -> ClosureSlab1Load {
  if (h0.w == 0u || !closure_mask_has_bit(h0.x, h0.y, bit)) {
    return ClosureSlab1Load(false, vec4u(0u), 0u, bit, 0u);
  }
  let idx1 = h0.z + closure_popc_before(h0.x, h0.y, bit);
  if (idx1 >= s1_cap) {
    return ClosureSlab1Load(false, vec4u(0u), 0u, bit, 0u);
  }
  let s1 = deferred_closure_pool[s1_base + idx1];
  let pflags = (s1.z >> 24u) & 255u;
  return ClosureSlab1Load(pflags != 0u, s1, hv4, bit, pflags);
}

fn env_load_eon_fast(eon_base: u32, tile_idx: u32, bit: u32) -> f32 {
  if (eon_base == 0u) {
    return 0.0;
  }
  let word = eon_base + tile_idx * 16u + (bit >> 2u);
  let v4 = deferred_closure_pool[word >> 2u];
  return f32((v4[word & 3u] >> ((bit & 3u) * 8u)) & 255u) * (1.0 / 255.0);
}

@compute @workgroup_size(${extSplit ? "64, 1, 1" : "8, 8"})
fn main(
  ${extSplit ? "" : "@builtin(global_invocation_id) id: vec3u,\n  "}@builtin(workgroup_id) wg_id: vec3u,
  ${extSplit ? "" : "@builtin(local_invocation_id) local_id: vec3u,\n  "}@builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  ${
    extSplit
      ? `if (lid == 0u) {
    ${profile.physicalSun ? "wg_sun_dir = normalize(native_physical_sun.sun_direction_world);\n    wg_sun_base_irr = atmosphere_sun_irradiance_uniform(settings.camera_position_exposure.xyz, native_physical_sun);" : ""}
    ${
      gi || reflHalfRate || inlineAerial || inlineAnalyticFog
        ? `let vm_wg = settings.view_matrix;
    let cam_b_wg = vec3f(vm_wg[0].z, vm_wg[1].z, vm_wg[2].z);
    wg_cam_b = cam_b_wg;${
      gi || reflHalfRate
        ? `
    let vp_wg = settings.view_projection;
    let cam_r_wg = vec3f(vm_wg[0].x, vm_wg[1].x, vm_wg[2].x);
    let cam_u_wg = vec3f(vm_wg[0].y, vm_wg[1].y, vm_wg[2].y);
    wg_p22 = dot(vec3f(vp_wg[0].z, vp_wg[1].z, vp_wg[2].z), cam_b_wg);
    let p00_wg = dot(vec3f(vp_wg[0].x, vp_wg[1].x, vp_wg[2].x), cam_r_wg);
    let p11_wg = dot(vec3f(vp_wg[0].y, vp_wg[1].y, vp_wg[2].y), cam_u_wg);
    let dims_wg = max(vec2f(dims), vec2f(1.0));
    wg_d_ray_dx = cam_r_wg * (2.0 / (select(1.0, p00_wg, abs(p00_wg) > 1.0e-4) * dims_wg.x));
    wg_d_ray_dy = -cam_u_wg * (2.0 / (select(1.0, p11_wg, abs(p11_wg) > 1.0e-4) * dims_wg.y));`
        : ""
    }`
        : ""
    }
    let meta0_e = deferred_closure_pool[0u];
    let tx_e = meta0_e.x;
    let s1_cap_e = select(0u, deferred_closure_pool[1u].x, tx_e != 0u);
    let s1_base_e = select(0u, meta0_e.w >> 2u, s1_cap_e != 0u);
    let eon_base_e = select(0u, deferred_closure_pool[2u].x, tx_e != 0u);
    wg_ext_pool_meta = vec4u(tx_e, s1_base_e, s1_cap_e, eon_base_e);
    wg_ext_total_px = env_ext_jobs[3u];
  }
  workgroupBarrier();
  let linear_idx = (wg_id.y * ${DEFERRED_DISPATCH_X_STRIDE}u + wg_id.x) * 64u + lid;
  if (linear_idx >= wg_ext_total_px || 4u + linear_idx >= arrayLength(&env_ext_jobs)) {
    return;
  }
  let packed_px = env_ext_jobs[4u + linear_idx];
  let pixel = vec2u(packed_px & 0xffffu, packed_px >> 16u);
  if (any(pixel >= dims)) {
    return;
  }
  let tile_xy = pixel >> vec2u(3u);
  let tbit_env = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
  let ext_meta = wg_ext_pool_meta;
  let pool_tx = ext_meta.x;
  let pool_tidx = tile_xy.y * pool_tx + tile_xy.x;
  let hv4_px = ${SPARSE_CLOSURE_POOL_META_V4}u + pool_tidx * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
  var s1_hdr_px = vec4u(0u);
  if (pool_tx != 0u && ext_meta.z != 0u && hv4_px < arrayLength(&deferred_closure_pool)) {
    s1_hdr_px = deferred_closure_pool[hv4_px];
  }
  let tile_s1_active = s1_hdr_px.w != 0u;
  let tile_eon_active = pool_tx != 0u && ext_meta.w != 0u;
  let loc_tx = (dims.x + 7u) >> 3u;
  let loc_idx = tile_xy.y * loc_tx + tile_xy.x;
  let loc_len = arrayLength(&local_tile_active);
  let tile_flags_u = select(0u, 8u, loc_len <= 1u || (loc_idx < loc_len && local_tile_active[loc_idx] != 0u));`
      : fastSplit
        ? `// Wave 4.8H-7F: 2-barrier EnvFast with dual-warp parallel preload + 0-spill ctrl skip!
  let tile_xy = wg_id.xy;
  let pixel = id.xy;
  let tbit_env = (local_id.y << 3u) | local_id.x;
  let meta0_e = deferred_closure_pool[0u];
  let tiles_x_e = meta0_e.x;
  let tidx_e = select(0u, tile_xy.y * tiles_x_e + tile_xy.x, tiles_x_e != 0u);
  if (lid == 0u) {
    ${profile.physicalSun ? "wg_sun_dir = normalize(native_physical_sun.sun_direction_world);\n    wg_sun_base_irr = atmosphere_sun_irradiance_uniform(settings.camera_position_exposure.xyz, native_physical_sun);" : ""}
    ${
      gi || reflHalfRate || inlineAerial || inlineAnalyticFog
        ? `let vm_wg = settings.view_matrix;
    let cam_b_wg = vec3f(vm_wg[0].z, vm_wg[1].z, vm_wg[2].z);
    wg_cam_b = cam_b_wg;${
      gi || reflHalfRate
        ? `
    let vp_wg = settings.view_projection;
    let cam_r_wg = vec3f(vm_wg[0].x, vm_wg[1].x, vm_wg[2].x);
    let cam_u_wg = vec3f(vm_wg[0].y, vm_wg[1].y, vm_wg[2].y);
    wg_p22 = dot(vec3f(vp_wg[0].z, vp_wg[1].z, vp_wg[2].z), cam_b_wg);
    let p00_wg = dot(vec3f(vp_wg[0].x, vp_wg[1].x, vp_wg[2].x), cam_r_wg);
    let p11_wg = dot(vec3f(vp_wg[0].y, vp_wg[1].y, vp_wg[2].y), cam_u_wg);
    let dims_wg = max(vec2f(dims), vec2f(1.0));
    wg_d_ray_dx = cam_r_wg * (2.0 / (select(1.0, p00_wg, abs(p00_wg) > 1.0e-4) * dims_wg.x));
    wg_d_ray_dy = -cam_u_wg * (2.0 / (select(1.0, p11_wg, abs(p11_wg) > 1.0e-4) * dims_wg.y));`
        : ""
    }`
        : ""
    }
    let eon_base_e = select(0u, deferred_closure_pool[2u].x, tiles_x_e != 0u);
    wg_env_s1_meta = vec4u(0u, 0u, eon_base_e, tidx_e);
    let eon_on = select(0u, 2u, tiles_x_e != 0u && eon_base_e != 0u);
    let loc_tx = (dims.x + 7u) >> 3u;
    let loc_idx = tile_xy.y * loc_tx + tile_xy.x;
    let loc_len = arrayLength(&local_tile_active);
    let loc_on = select(0u, 8u, loc_len <= 1u || (loc_idx < loc_len && local_tile_active[loc_idx] != 0u));
    wg_env_tile_flags = eon_on | loc_on;
  }
  let wg_half_origin = vec2i(tile_xy * 4u) - vec2i(1);
  ${
    hasAo || gi || reflHalfRate
      ? `${
          hasAo || gi
            ? `if (lid < 36u) {
    let lx = i32(lid % 6u);
    let ly = i32(lid / 6u);
    let half_hi = vec2i((dims + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
    let gcoord = clamp(wg_half_origin + vec2i(lx, ly), vec2i(0), half_hi);${
      hasAo
        ? `
    let sp_vbao_t = settings.source_payload.x;
    let gi_fade_u_t = sp_vbao_t >> 16u;
    let need_vbao_tile = ${
      !gi || hasDebugView
        ? "true"
        : "((sp_vbao_t & 2u) == 0u) || ((sp_vbao_t & (16u | 64u | 128u)) != 0u) || (gi_fade_u_t != 0u && gi_fade_u_t < 65535u)"
    };
    if (need_vbao_tile) {
      wg_vbao_half[lid] = textureLoad(vbao_half_in, gcoord, 0).xy;
    }`
        : ""
    }${
      gi
        ? `
    if ((settings.source_payload.x & 2u) != 0u) {
      let gp = textureLoad(half_gi_packed, gcoord, 0);
      if (gp.w != 0u) {
        let z4 = unpack4x8unorm(gp.z);
        let zw = unpack2x16float(gp.w);
        wg_gi_nrm[lid] = ${H4}(vec4f(deferred_oct_decode(z4.xy * 2.0 - vec2f(1.0)), 1.0));
        wg_gi_diff[lid] = ${H4}(vec4f(deferred_unpack_rgb9e5(gp.x), 1.0));
        wg_gi_spec[lid] = ${H4}(vec4f(deferred_unpack_rgb9e5(gp.y), z4.z));
        wg_gi_z_cr[lid] = ${H4}(vec4f(zw.x, zw.y, z4.w, 0.0));
      } else {
        wg_gi_nrm[lid] = ${H4}(${H}(0.0), ${H}(1.0), ${H}(0.0), ${H}(1.0));
        wg_gi_diff[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
        wg_gi_spec[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
        wg_gi_z_cr[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
      }
    }`
        : ""
    }
  }`
            : ""
        }${
          reflHalfRate
            ? `
  // Parallel Warp-1 raw 6x6 refl_resolved LDS preload (overlaps Warp-0 half_gi preload before Barrier #1!).
  if (lid >= 28u && deferred_refl.settings.y > 0.0 && deferred_refl.layout_info.y == 2u && deferred_refl.layout_info.z > 0u && deferred_refl.layout_info.w > 0u) {
    let r_lid = lid - 28u;
    let rx = i32(r_lid % 6u);
    let ry = i32(r_lid / 6u);
    let rdims = deferred_refl.layout_info.zw;
    let rcoord = clamp(wg_half_origin + vec2i(rx, ry), vec2i(0), vec2i(rdims) - vec2i(1));
    let r_tex = textureLoad(refl_resolved, rcoord, 0);
    let r_ok = r_tex.x != 0u && (r_tex.w & 1u) != 0u;
    wg_refl_raw[r_lid] = select(vec4u(0u), r_tex, r_ok);
  }`
            : ""
        }`
      : ""
  }
  var run_env_px = all(pixel < dims);
  if (run_env_px && tiles_x_e != 0u && deferred_closure_ctrl[2u] != 0u && tidx_e < deferred_closure_ctrl[6u]) {
    let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tidx_e * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
    if (deferred_closure_ctrl[st] == 2u) {
      let s_lo = deferred_closure_ctrl[st + 1u];
      let s_hi = deferred_closure_ctrl[st + 2u];
      if ((s_lo | s_hi) != 0u && closure_mask_has_bit(s_lo, s_hi, tbit_env)) {
        run_env_px = false;
      }
    }
  }
  var reverse_z = 0.0;
  if (run_env_px) {
    reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
    if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
      textureStore(hdr, vec2i(pixel), vec4f(0.0, 0.0, 0.0, 1.0));
      textureStore(temporal_response, vec2i(pixel), vec4f(0.0, 1.0, 0.0, 0.0));
      run_env_px = false;
    }
  }
  var rt2 = vec2u(0u);
  if (run_env_px) {
    rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
    if (!deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
      run_env_px = false;
    }
  }
  var fast_s1_f90 = -1.0;
  var fast_emit_packed = 0u;
  ${independentSource ? "var fast_ind_kind = 0u;\n  var fast_ind_n_oct = 0u;" : ""}
  ${useFastSubgroups ? "var need_ext_px = false;" : "var my_ext_slot = 0xffffffffu;"}
  if (run_env_px) {
    let flags_chk = rt2.y;
    var is_ext_px = (flags_chk & ${OPAQUE_DEFERRED_FLAG_COAT | OPAQUE_DEFERRED_FLAG_TRANSLUCENT | OPAQUE_DEFERRED_FLAG_CANOPY}u) != 0u;
    if (!is_ext_px && tiles_x_e != 0u) {
      let s1_cap_e = deferred_closure_pool[1u].x;
      if (s1_cap_e != 0u) {
        let hv_e = ${SPARSE_CLOSURE_POOL_META_V4}u + tidx_e * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
        if (hv_e < arrayLength(&deferred_closure_pool)) {
          let s1_hdr_e = deferred_closure_pool[hv_e];
          if (s1_hdr_e.w != 0u) {
            let env_s1_chk = env_load_slab1_fast(s1_hdr_e, meta0_e.w >> 2u, s1_cap_e, hv_e, tbit_env);
            if (env_s1_chk.valid) {
              if ((env_s1_chk.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM | CLOSURE_PIXEL_FLAG_SLAB2}u) != 0u) {
                is_ext_px = true;
              } else {
                if ((flags_chk & ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u) != 0u && (env_s1_chk.pixel_flags & ${CLOSURE_PIXEL_FLAG_EMISSIVE}u) != 0u) {
                  fast_emit_packed = env_s1_chk.slab1.x;
                }
                fast_s1_f90 = closure_slab1_f90(env_s1_chk, -1.0);
                ${independentSource ? "fast_ind_kind = closure_slab1_independent_kind(env_s1_chk);\n                fast_ind_n_oct = env_s1_chk.slab1.w;" : ""}
              }
            }
          }
        }
      }
    }
    if (is_ext_px) {
      ${useFastSubgroups ? "need_ext_px = true;" : "my_ext_slot = atomicAdd(&wg_env_ext_cnt, 1u);"}
      run_env_px = false;
    }
  }
  ${
    useFastSubgroups
      ? `// Single-barrier EnvFast: compact rare extended-closure pixels per warp via subgroupBallot (0 Barrier #2!).
  let ext_ballot = subgroupBallot(need_ext_px);
  let warp_ext_cnt = countOneBits(ext_ballot.x) + countOneBits(ext_ballot.y) + countOneBits(ext_ballot.z) + countOneBits(ext_ballot.w);
  let my_ext_off = subgroupExclusiveAdd(select(0u, 1u, need_ext_px));
  let is_elect = subgroupElect();
  var warp_ext_base = 0u;
  if (warp_ext_cnt > 0u && is_elect) {
    warp_ext_base = atomicAdd(&env_ext_jobs[3u], warp_ext_cnt);
    let max_ext_px = select(0u, arrayLength(&env_ext_jobs) - 4u, arrayLength(&env_ext_jobs) > 4u);
    let end_px = min(warp_ext_base + warp_ext_cnt, max_ext_px);
    let wgs = (end_px + 63u) >> 6u;
    if (wgs > 0u) {
      atomicMax(&env_ext_jobs[0u], min(wgs, ${DEFERRED_DISPATCH_X_STRIDE}u));
      atomicMax(&env_ext_jobs[1u], (wgs - 1u) / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
    }
  }
  let ext_base_px = subgroupBroadcastFirst(warp_ext_base);
  if (need_ext_px) {
    let dst = 4u + ext_base_px + my_ext_off;
    if (dst < arrayLength(&env_ext_jobs)) {
      atomicStore(&env_ext_jobs[dst], (pixel.x & 0xffffu) | ((pixel.y & 0xffffu) << 16u));
    }
  }
  workgroupBarrier();`
      : `workgroupBarrier();
  if (lid == 0u) {
    let ext_cnt = atomicLoad(&wg_env_ext_cnt);
    if (ext_cnt > 0u) {
      let base_px = atomicAdd(&env_ext_jobs[3u], ext_cnt);
      wg_env_ext_base = base_px;
      let max_ext_px = select(0u, arrayLength(&env_ext_jobs) - 4u, arrayLength(&env_ext_jobs) > 4u);
      let end_px = min(base_px + ext_cnt, max_ext_px);
      let wgs = (end_px + 63u) >> 6u;
      if (wgs > 0u) {
        atomicMax(&env_ext_jobs[0u], min(wgs, ${DEFERRED_DISPATCH_X_STRIDE}u));
        atomicMax(&env_ext_jobs[1u], (wgs - 1u) / ${DEFERRED_DISPATCH_X_STRIDE}u + 1u);
      }
    }
  }
  workgroupBarrier();
  if (my_ext_slot != 0xffffffffu) {
    let dst = 4u + wg_env_ext_base + my_ext_slot;
    if (dst < arrayLength(&env_ext_jobs)) {
      atomicStore(&env_ext_jobs[dst], (pixel.x & 0xffffu) | ((pixel.y & 0xffffu) << 16u));
    }
  }`
  }
  let tile_flags_u = wg_env_tile_flags;
  let tile_eon_active = (tile_flags_u & 2u) != 0u;`
        : `var tile_xy = wg_id.xy;
  var wave_active = true;
  var spill_lo = 0u;
  var spill_hi = 0u;
  if (CLOSURE_WAVE_SPILL) {
    let tiles_x = deferred_closure_pool[0u].x;
    let wave_count = deferred_closure_ctrl[3u];
    let linear_wg = wg_id.y * ${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u + wg_id.x;
    if (linear_wg < wave_count && tiles_x != 0u) {
      let wt_base = deferred_closure_ctrl[7u];
      let tile_idx = deferred_closure_ctrl[wt_base + linear_wg];
      tile_xy = vec2u(tile_idx % tiles_x, tile_idx / tiles_x);
    } else {
      tile_xy = vec2u(0u);
      wave_active = false;
    }
  } else {
    if (lid == 0u) {
      ${profile.physicalSun ? "wg_sun_dir = normalize(native_physical_sun.sun_direction_world);\n      wg_sun_base_irr = atmosphere_sun_irradiance_uniform(settings.camera_position_exposure.xyz, native_physical_sun);" : ""}
      var s_lo = 0u;
      var s_hi = 0u;
      let meta0_e = deferred_closure_pool[0u];
      let tiles_x = meta0_e.x;
      var s1_hdr_e = vec4u(0u);
      var s1_base_e = 0u;
      var s1_cap_e = 0u;
      var eon_base_e = 0u;
      var tidx_e = 0u;
      var hv_e = 0u;
      if (tiles_x != 0u) {
        tidx_e = wg_id.y * tiles_x + wg_id.x;
        if (tidx_e < deferred_closure_ctrl[6u]) {
          let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tidx_e * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
          if (deferred_closure_ctrl[st] == 2u) {
            s_lo = deferred_closure_ctrl[st + 1u];
            s_hi = deferred_closure_ctrl[st + 2u];
          }
        }
        eon_base_e = deferred_closure_pool[2u].x;
        s1_cap_e = deferred_closure_pool[1u].x;
        if (s1_cap_e != 0u) {
          s1_base_e = meta0_e.w >> 2u;
          hv_e = ${SPARSE_CLOSURE_POOL_META_V4}u + tidx_e * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
          if (hv_e < arrayLength(&deferred_closure_pool)) {
            s1_hdr_e = deferred_closure_pool[hv_e];
          }
        }
      }
      wg_env_spill_lo = s_lo;
      wg_env_spill_hi = s_hi;
      wg_env_s1_hdr = s1_hdr_e;
      wg_env_s1_meta = vec4u(s1_base_e, s1_cap_e, eon_base_e, tidx_e);
      wg_env_s1_hv4 = hv_e;
      let s1_on = select(0u, 1u, s1_hdr_e.w != 0u);
      let eon_on = select(0u, 2u, tiles_x != 0u && eon_base_e != 0u);
      let all_spilled = select(0u, 4u, s_lo == 0xffffffffu && s_hi == 0xffffffffu);
      let loc_on = 8u;
      wg_env_tile_flags = s1_on | eon_on | all_spilled | loc_on;
    }
    let init_tile_flags = workgroupUniformLoad(&wg_env_tile_flags);
    spill_lo = wg_env_spill_lo;
    spill_hi = wg_env_spill_hi;
    if ((init_tile_flags & 4u) != 0u) {
      return;
    }
  }
  if (CLOSURE_WAVE_SPILL) {
    if (lid == 0u) {
      ${profile.physicalSun ? "wg_sun_dir = normalize(native_physical_sun.sun_direction_world);\n      wg_sun_base_irr = atmosphere_sun_irradiance_uniform(settings.camera_position_exposure.xyz, native_physical_sun);" : ""}
      let meta0_e = deferred_closure_pool[0u];
      let tx_e = meta0_e.x;
      var s1_hdr_e = vec4u(0u);
      var s1_base_e = 0u;
      var s1_cap_e = 0u;
      var eon_base_e = 0u;
      var tidx_e = 0u;
      var hv_e = 0u;
      if (tx_e != 0u) {
        tidx_e = tile_xy.y * tx_e + tile_xy.x;
        eon_base_e = deferred_closure_pool[2u].x;
        s1_cap_e = deferred_closure_pool[1u].x;
        if (s1_cap_e != 0u) {
          s1_base_e = meta0_e.w >> 2u;
          hv_e = ${SPARSE_CLOSURE_POOL_META_V4}u + tidx_e * ${SPARSE_CLOSURE_TILE_HEADER_V4}u;
          if (hv_e < arrayLength(&deferred_closure_pool)) {
            s1_hdr_e = deferred_closure_pool[hv_e];
          }
        }
      }
      wg_env_s1_hdr = s1_hdr_e;
      wg_env_s1_meta = vec4u(s1_base_e, s1_cap_e, eon_base_e, tidx_e);
      wg_env_s1_hv4 = hv_e;
      let s1_on = select(0u, 1u, s1_hdr_e.w != 0u);
      let loc_on = 8u;
      wg_env_tile_flags = s1_on | select(0u, 2u, tx_e != 0u && eon_base_e != 0u) | loc_on;
    }
    workgroupBarrier();
  }
  let tile_flags_u = wg_env_tile_flags;
  let tile_s1_active = (tile_flags_u & 1u) != 0u;
  let tile_eon_active = (tile_flags_u & 2u) != 0u;
  let pixel = select(id.xy, tile_xy * 8u + local_id.xy, CLOSURE_WAVE_SPILL);
  let tbit_env = (local_id.y << 3u) | local_id.x;`
  }
  ${
    !extSplit && !fastSplit && (gi || reflections || hasAo || inlineAerial || inlineAnalyticFog)
      ? `{
    let wg_half_origin = vec2i(tile_xy * 4u) - vec2i(1);
    let lx = i32(lid % 6u);
    let ly = i32(lid / 6u);
    ${
      hasAo
        ? `let sp_vbao_t = settings.source_payload.x;
    let gi_fade_u_t = sp_vbao_t >> 16u;
    let need_vbao_tile = ${
      !gi || hasDebugView
        ? "true"
        : "((sp_vbao_t & 2u) == 0u) || ((sp_vbao_t & (16u | 64u | 128u)) != 0u) || (gi_fade_u_t != 0u && gi_fade_u_t < 65535u)"
    };
    if (need_vbao_tile && lid < 36u) {
      let v_half_hi = vec2i((dims + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
      let vcoord = clamp(wg_half_origin + vec2i(lx, ly), vec2i(0), v_half_hi);
      wg_vbao_half[lid] = textureLoad(vbao_half_in, vcoord, 0).xy;
    }`
        : ""
    }
    ${
      gi || reflHalfRate || inlineAerial || inlineAnalyticFog
        ? `if (lid == 0u) {
      let vm_wg = settings.view_matrix;
      let cam_b_wg = vec3f(vm_wg[0].z, vm_wg[1].z, vm_wg[2].z);
      wg_cam_b = cam_b_wg;${
        gi || reflHalfRate
          ? `
      let vp_wg = settings.view_projection;
      let cam_r_wg = vec3f(vm_wg[0].x, vm_wg[1].x, vm_wg[2].x);
      let cam_u_wg = vec3f(vm_wg[0].y, vm_wg[1].y, vm_wg[2].y);
      wg_p22 = dot(vec3f(vp_wg[0].z, vp_wg[1].z, vp_wg[2].z), cam_b_wg);
      let p00_wg = dot(vec3f(vp_wg[0].x, vp_wg[1].x, vp_wg[2].x), cam_r_wg);
      let p11_wg = dot(vec3f(vp_wg[0].y, vp_wg[1].y, vp_wg[2].y), cam_u_wg);
      let dims_wg = max(vec2f(dims), vec2f(1.0));
      wg_d_ray_dx = cam_r_wg * (2.0 / (select(1.0, p00_wg, abs(p00_wg) > 1.0e-4) * dims_wg.x));
      wg_d_ray_dy = -cam_u_wg * (2.0 / (select(1.0, p11_wg, abs(p11_wg) > 1.0e-4) * dims_wg.y));`
          : ""
      }
    }`
        : ""
    }
    ${
      gi
        ? `if ((settings.source_payload.x & 2u) != 0u && lid < 36u) {
      let half_hi = vec2i((dims + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
      let gcoord = clamp(wg_half_origin + vec2i(lx, ly), vec2i(0), half_hi);
      let gp = textureLoad(half_gi_packed, gcoord, 0);
      if (gp.w != 0u) {
        let z4 = unpack4x8unorm(gp.z);
        let zw = unpack2x16float(gp.w);
        wg_gi_nrm[lid] = ${H4}(vec4f(deferred_oct_decode(z4.xy * 2.0 - vec2f(1.0)), 1.0));
        wg_gi_diff[lid] = ${H4}(vec4f(deferred_unpack_rgb9e5(gp.x), 1.0));
        wg_gi_spec[lid] = ${H4}(vec4f(deferred_unpack_rgb9e5(gp.y), z4.z));
        wg_gi_z_cr[lid] = ${H4}(vec4f(zw.x, zw.y, z4.w, 0.0));${T(`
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
        wg_gi_nrm[lid] = ${H4}(${H}(0.0), ${H}(1.0), ${H}(0.0), ${H}(1.0));
        wg_gi_diff[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
        wg_gi_spec[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
        wg_gi_z_cr[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));${T(`
        wg_gi_env_diff[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
        wg_gi_env_spec[lid] = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));`)}
      }
    }`
        : ""
    }
    ${
      reflHalfRate
        ? `if (deferred_refl.settings.y > 0.0 && deferred_refl.layout_info.y == 2u && deferred_refl.layout_info.z > 0u && deferred_refl.layout_info.w > 0u && lid < 36u) {
      let rdims = deferred_refl.layout_info.zw;
      let rcoord = clamp(wg_half_origin + vec2i(lx, ly), vec2i(0), vec2i(rdims) - vec2i(1));
      let r_tex = textureLoad(refl_resolved, rcoord, 0);
      let r_ok = r_tex.x != 0u && (r_tex.w & 1u) != 0u;
      wg_refl_raw[lid] = select(vec4u(0u), r_tex, r_ok);
    }`
        : ""
    }
  }
  workgroupBarrier();`
      : ""
  }
  ${
    fastSplit
      ? `if (run_env_px) {
  let flags = rt2.y;
  let diff_occ = textureLoad(deferred_rt0, vec2i(pixel), 0);
  let f0_r = textureLoad(deferred_rt1, vec2i(pixel), 0);
  let rt0_packed = pack4x8unorm(diff_occ);
  let rt1_packed = pack4x8unorm(f0_r);
  let mat_occ = diff_occ.a;
  let mat_roughness = deferred_decode_base_roughness(f0_r.a);
  var base_f90 = select(deferred_base_f90(f0_r.a), fast_s1_f90, fast_s1_f90 >= 0.0);
  let normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  ${independentSource ? "let independent_kind = fast_ind_kind;\n  let independent_glossy_n = select(normal, deferred_oct_decode(unpack2x16snorm(fast_ind_n_oct)), independent_kind != 0u && fast_ind_n_oct != rt2.x);" : ""}
  let revert_m1_openpbr = ${prodConstFlags ? "false" : "(settings.source_payload.x & 256u) != 0u"};
  let has_ext = false;
  let has_coat = false;
  let has_translucent = false;`
      : `${
    extSplit
      ? ""
      : `if (!wave_active || any(pixel >= dims)) {
    return;
  }
  if (!CLOSURE_WAVE_SPILL && (spill_lo | spill_hi) != 0u) {
    if (closure_mask_has_bit(spill_lo, spill_hi, tbit_env)) {
      return;
    }
  }`
  }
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
  let mat_roughness = deferred_decode_base_roughness(f0_r.a);
  var base_f90=deferred_base_f90(f0_r.a);
  let normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let revert_m1_openpbr = ${prodConstFlags ? "false" : "(settings.source_payload.x & 256u) != 0u"};
  var env_s1 = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  if (tile_s1_active) {
    env_s1 = ${extSplit ? "env_load_slab1_fast(s1_hdr_px, ext_meta.y, ext_meta.z, hv4_px, tbit_env)" : "env_load_slab1_fast(wg_env_s1_hdr, wg_env_s1_meta.x, wg_env_s1_meta.y, wg_env_s1_hv4, tbit_env)"};
  }
  if (CLOSURE_WAVE_SPILL && !env_s1.valid) {
    return;
  }
  var env_s2 = ClosureSlab2Load(false, vec4u(0u));
  if ((HAS_SLAB2 || HAS_TRANSLUCENCY) && env_s1.valid && ((HAS_SLAB2 && (env_s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_SLAB2 | CLOSURE_PIXEL_FLAG_THIN_FILM}u) != 0u) || (HAS_TRANSLUCENCY && (flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u))) {
    env_s2 = closure_pool_load_slab2(env_s1);
  }
  base_f90=closure_slab1_f90(env_s1,base_f90);
  let has_ext = env_s1.valid;
  ${independentSource ? `let independent_kind = closure_slab1_independent_kind(env_s1);
  let independent_glossy_n = select(normal, closure_slab1_independent_normal(env_s1, normal), independent_kind != 0u && env_s1.slab1.w != rt2.x);` : ""}
  let has_coat = HAS_COAT && (flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u &&
    (env_s1.valid || deferred_is_water_coat(flags));
  let has_translucent = HAS_TRANSLUCENCY && (flags & ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u) != 0u && has_ext;`
  }
  let lighting_mode = shading_view.lighting_mode;
  let cached_eon_rough = select(0.0, ${extSplit ? "env_load_eon_fast(ext_meta.w, pool_tidx, tbit_env)" : "env_load_eon_fast(wg_env_s1_meta.z, wg_env_s1_meta.w, tbit_env)"}, tile_eon_active && !revert_m1_openpbr);
  ${
    hasAo
      ? `var vbao_packed0 = 0x00ffffffu;
  var bent_packed = 0xffffffffu;`
      : ""
  }
  // Phase 1: Reconstruct position -> Direct (Emissive + LocalDirect + Physical Sun).
  // Load RT3 locally inside rare ext branches so 4-VGPR rt3 + 6-VGPR diffuse/f0 never overlap Phases 1..3.
  var direct = vec3f(0.0);
  var local_visibility_complete=true;
  ${
    hasDebugView
      ? `var dbg_emit = vec3f(0.0);
  var dbg_local = vec3f(0.0);
  var dbg_sun = vec3f(0.0);
  var dbg_sun_vis = 1.0;
  var dbg_sun_ndotl = -1.0;
  var dbg_sun_active = false;
  var dbg_ao = mat_occ;
  var dbg_indirect_diff = vec3f(0.0);`
      : ""
  }
  ${T(`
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
  ${
    fastSplit
      ? `if (fast_emit_packed != 0u) {
    direct = deferred_unpack_rgb9e5(fast_emit_packed);${T(" t_emit = direct;")}${hasDebugView ? " dbg_emit = direct;" : ""}
  }`
      : `if ((flags & ${OPAQUE_DEFERRED_FLAG_EMISSIVE}u) != 0u && env_s1.valid) {
    direct = closure_slab1_emissive(env_s1);${T(" t_emit = direct;")}${hasDebugView ? " dbg_emit = direct;" : ""}
  }`
  }
  if (lighting_mode == 0u || lighting_mode == 4u) {
    if (${fastSplit || extSplit ? "(tile_flags_u & 8u) != 0u && " : ""}all(textureDimensions(local_direct_in) == dims)) {
      let inv_pre_exp = 1.0 / max(settings.camera_position_exposure.w, 1.0e-6);
      let local_product=textureLoad(local_direct_in,vec2i(pixel),0);
      local_visibility_complete=local_product.a>=0.0;
      let local_rad = local_product.rgb * inv_pre_exp;
      direct += local_rad;${hasDebugView ? " dbg_local = max(local_rad, vec3f(0.0));" : ""}${T(`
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
      ? `${hasDebugView ? "var vsm_debug_active = false;\n  var vsm_debug_rgb = vec3f(0.0);" : ""}${gi ? "\n  var sunlit_vis = 0.0;" : ""}`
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
        ? fastSplit
          ? `let sun_need_mask = run_sun && (flags & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u && (dot(normal, wg_sun_dir) > 0.0${independentSource ? " || (independent_kind != 0u && dot(independent_glossy_n, wg_sun_dir) > 0.0)" : ""});
    if (sun_need_mask) {
      sun_shadow_rgb = vec3f(textureLoad(sun_shadow_mask, vec2i(pixel), 0).r);
    }`
          : `if (run_sun) {
      sun_shadow_rgb = vec3f(textureLoad(sun_shadow_mask, vec2i(pixel), 0).r);
    }`
        : ""
    }
    ${
      hasDebugView
        ? `dbg_sun_active = sun_active || moon_active;
    if (dbg_sun_active) {
      let dbg_sdir = normalize(select(native_physical_sun.moon_direction_world, native_physical_sun.sun_direction_world, sun_active));
      dbg_sun_ndotl = dot(normal, dbg_sdir);
      dbg_sun_vis = saturate(max(sun_shadow_rgb.r, max(sun_shadow_rgb.g, sun_shadow_rgb.b)));
    }`
        : ""
    }
    ${independentSource ? `if (run_sun && independent_kind != 0u) {
      let sun_dir = wg_sun_dir;
      let ndl_s = dot(normal, sun_dir);
      let nlg_s = dot(independent_glossy_n, sun_dir);
      if (ndl_s > 0.0 || nlg_s > 0.0) {
        let vd = min(clamp(sun_shadow_rgb, vec3f(0.0), vec3f(1.0)), vec3f(deferred_micro_aperture(ndl_s, mat_occ)));
        let vs = min(clamp(sun_shadow_rgb, vec3f(0.0), vec3f(1.0)), vec3f(deferred_micro_aperture(nlg_s, mat_occ)));
        // Early-out shadowed pixels BEFORE sun-disk BRDF quadrature (saves ~90% work indoors!).
        if (any(vd > vec3f(1.0e-5)) || any(vs > vec3f(1.0e-5))) {
          let d_ind = unpack4x8unorm(rt0_packed).rgb;
          let g_ind = unpack4x8unorm(rt1_packed).rgb;
          let q = authored_independent_directional_disk(
            independent_kind,
            d_ind * d_ind,
            g_ind * g_ind,
            mat_roughness,
            normal,
            independent_glossy_n,
            direction,
            sun_dir,
            0.00465
          );
          var incident = wg_sun_base_irr;
          if (view_depth >= 500.0) {
            incident = atmosphere_sun_irradiance_uniform(position, native_physical_sun);
          }
          ${clouds ? "incident *= cloud_solar_world(position);" : ""}
          let d = incident * q.diffuse * vd;
          let sp = incident * q.specular * vs;
          if (deferred_finite_vec3(d + sp)) {
            direct += d + sp;
            ${hasDebugView ? " dbg_sun += max(d + sp, vec3f(0.0));" : ""}
            ${T(" t_sun += d+sp; t_sun_diff += d; t_sun_spec += sp;")}
          }
        }
        ${gi ? "sunlit_vis = max(vd.r, max(vd.g, vd.b));" : ""}${hasDebugView ? " dbg_sun_vis = max(vd.r, max(vd.g, vd.b));" : ""}
      }
    } else` : ""} if (run_sun) {
      let sun_dir = wg_sun_dir;
      let no_l_raw = dot(normal, sun_dir);
      let receives_shadow_early = (flags & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
      let sun_fully_shadowed = ${sunShadows ? "receives_shadow_early && !has_translucent && all(sun_shadow_rgb <= vec3f(1.0e-5))" : "false"};
      let sun_backfaced = !has_coat && !has_translucent && no_l_raw <= 0.0;
      if (!sun_fully_shadowed && !sun_backfaced) {
      let no_l = saturate(no_l_raw);
      let no_v = saturate(dot(normal, direction));
      let h = normalize(sun_dir + direction);
      let vo_h = saturate(dot(direction, h));
      let no_h = saturate(dot(normal, h));
      let eon_rough_sun = cached_eon_rough;
      ${
        fastSplit
          ? `let base_atten_sun = vec3f(1.0);
      let coat_factor_sun = 0.0;
      let coat_ior_sun = 1.5;
      let coat_dark_sun = 1.0;
      let coat_no_l = 0.0;
      let coat_brdf = 0.0;
      let coat_fuzz_atten_sun = 1.0;
      let fuzz_brdf_sun = vec3f(0.0);
      let f82_tint_sun = vec3f(1.0);
      let tf_weight_sun = 0.0;
      let tf_nm_sun = 0.0;
      let tf_ior_sun = 1.3;
      let aniso_str_sun = 0.0;
      let aniso_tan_sun = vec3f(0.0);
      let has_sub = false;
      let sub_val = 0.0;
      let sub_thick = 0.35;
      let sub_tint = vec3f(0.0);
      let canopy_sun = 1.0;`
          : `var base_atten_sun = vec3f(1.0);
      var coat_factor_sun = 0.0;
      var coat_ior_sun = 1.5;
      var coat_dark_sun = 1.0;
      var coat_no_l = 0.0;
      var coat_brdf = 0.0;
      var coat_fuzz_atten_sun = 1.0;
      var fuzz_brdf_sun = vec3f(0.0);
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
        if (HAS_THIN_FILM && HAS_SLAB2 && !revert_m1_openpbr) {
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
            let coat_a_raw = cr * cr;
            let coat_a = sqrt(coat_a_raw * coat_a_raw + 1.35140625e-6);
            let coat_a2 = coat_a * coat_a;
            let om = 1.0 - vo_h;
            let om2 = om * om;
            let c_f0 = openpbr_coat_f0(coat_ior_sun);
            let c_fres = select(F_Dielectric_Exact(coat_ior_sun, vo_h), c_f0 + (1.0 - c_f0) * (om2 * om2 * om), revert_m1_openpbr) * cf;
            let cd = coat_no_h * coat_no_h * (coat_a2 - 1.0) + 1.0;
            coat_brdf = (coat_a2 / (PI * cd * cd)) * (0.25 / max(vo_h * vo_h, 0.0000039)) * c_fres;
            let coat_no_v = saturate(dot(cn, direction));
            let coat_base_f = select(F_Dielectric_Exact(coat_ior_sun, mix(max(coat_no_v, 0.001), 0.5, cr * cr)) * cf, c_fres, revert_m1_openpbr);
            base_atten_sun = vec3f(1.0 - coat_base_f) * mix(vec3f(1.0), coat_tint_s, cf);
          }
        }
        if ((HAS_SLAB2 && (s1_s.pixel_flags & ${CLOSURE_PIXEL_FLAG_SLAB2 | CLOSURE_PIXEL_FLAG_THIN_FILM}u) != 0u) || (HAS_TRANSLUCENCY && has_translucent)) {
        let s2_s = env_s2;
        if (HAS_SLAB2 && !revert_m1_openpbr) {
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
      } else if (HAS_COAT && has_coat) {
        let wc_s = deferred_decode_water_coat(flags);
        let cf = wc_s.x;
        coat_factor_sun = cf;
        let cr = wc_s.y;
        coat_ior_sun = 1.333;
        coat_dark_sun = 0.0;
        let coat_no_h = saturate(dot(normal, h));
        coat_no_l = no_l;
        let coat_a_raw = cr * cr;
        let coat_a = sqrt(coat_a_raw * coat_a_raw + 1.35140625e-6);
        let coat_a2 = coat_a * coat_a;
        let c_fres = F_Dielectric_Exact(1.333, vo_h) * cf;
        let cd = coat_no_h * coat_no_h * (coat_a2 - 1.0) + 1.0;
        coat_brdf = (coat_a2 / (PI * cd * cd)) * (0.25 / max(vo_h * vo_h, 0.0000039)) * c_fres;
        let coat_base_f = F_Dielectric_Exact(1.333, mix(max(no_v, 0.001), 0.5, cr * cr)) * cf;
        base_atten_sun = vec3f(1.0 - coat_base_f);
      }`
      }
      if (no_l != 0.0 || (has_sub && sub_val != 0.0) || (has_coat && coat_no_l != 0.0 && coat_brdf != 0.0)) {
        let mat_micro = deferred_micro_aperture(no_l_raw, mat_occ);
        ${
          hasAo && !sunShadows
            ? `let sun_vp = ${extSplit ? "textureLoad(vbao_half_in, clamp(vec2i(pixel >> vec2u(1u)), vec2i(0), vec2i(textureDimensions(vbao_half_in)) - vec2i(1)), 0).xy" : "wg_vbao_half[((local_id.y >> 1u) + 1u) * 6u + ((local_id.x >> 1u) + 1u)]"};
        let sun_vp_z = unpack2x16float(sun_vp.y).y;
        let sun_vp_oct = (vec2f(f32((sun_vp.x >> 24u) & 15u), f32((sun_vp.x >> 28u) & 15u)) - vec2f(7.0)) * (1.0 / 7.0);
        let sun_c_oct = deferred_oct_encode(normal);
        let sun_vp_n = max(0.0, 1.0 - (abs(sun_c_oct.x - sun_vp_oct.x) + abs(sun_c_oct.y - sun_vp_oct.y)) * 1.35);
        let sun_vp_ok = sun_vp_z > 1.0e-4 && abs(sun_vp_z - view_depth) <= max(0.08, 0.06 * view_depth) && sun_vp_n > 0.0;
        let scr_micro = deferred_micro_aperture(dot(select(normal, vbao_unpack_oct8(sun_vp.y & 0xffffu), sun_vp_ok), sun_dir), select(1.0, unpack4x8unorm(sun_vp.x).x, sun_vp_ok));`
            : `let scr_micro = 1.0;`
        }
        // When ray-traced CWBVH-8 + screen-depth contact sunShadows is active, do not double-shadow
        // sunlit rims with 1.0 m-radius half-res VBAO scr_micro; preserve baked material micro-cavity mat_micro.
        let vis_rgb = min(clamp(sun_shadow_rgb, vec3f(0.0), vec3f(1.0)), vec3f(min(mat_micro, scr_micro)));
        let vis = max(vis_rgb.r, max(vis_rgb.g, vis_rgb.b));${gi ? "\n        if (no_l > 0.01) { sunlit_vis = vis; }" : ""}${hasDebugView ? "\n        dbg_sun_vis = vis;" : ""}
        let receives_shadow = (flags & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
        if (!(${sunShadows ? "receives_shadow && vis == 0.0" : "false"})) {
          var incident = wg_sun_base_irr;
          if (view_depth >= 500.0) {
            incident = atmosphere_sun_irradiance_uniform(position, native_physical_sun);
          }
          ${clouds ? "incident *= cloud_solar_world(position);" : ""}
          incident *= select(vec3f(1.0), vis_rgb / max(vis, 1.0e-4), vis > 1.0e-4);
          let base_a_raw = mat_roughness * mat_roughness;
          let alpha2_s_base = base_a_raw * base_a_raw + 1.35140625e-6;
          let sun_dfg = sample_environment_dfg(environment_dfg, environment_sampler, no_v, mat_roughness);
          cached_dfg_u = pack2x16float(sun_dfg);
          has_cached_dfg = true;
          let d_sun = unpack4x8unorm(rt0_packed).rgb;
          let f0_sun = unpack4x8unorm(rt1_packed).rgb;
          let mat_diffuse_s = d_sun * d_sun;
          let mat_f0_s = f0_sun * f0_sun;
          var sun_f = F_OpenPBR_Direct(mat_f0_s, f82_tint_sun, base_f90, vo_h, revert_m1_openpbr);
          ${fastSplit ? "" : `if (HAS_THIN_FILM && HAS_SLAB2 && tf_weight_sun > 0.0 && tf_nm_sun > 0.5) {
            sun_f = F_ThinFilm_Airy(vo_h, tf_ior_sun, tf_nm_sun, sun_f, mat_f0_s, tf_weight_sun);
          }`}
          var dv_sun = 0.0;
          ${
            fastSplit
              ? `{
            let alpha2_s = alpha2_s_base;
            let denom_s = no_h * no_h * (alpha2_s - 1.0) + 1.0;
            let lv_s = no_l * sqrt(fma(no_v * no_v, 1.0 - alpha2_s, alpha2_s));
            let ll_s = no_v * sqrt(fma(no_l * no_l, 1.0 - alpha2_s, alpha2_s));
            dv_sun = (0.5 * alpha2_s * RECIPROCAL_PI) / max((denom_s * denom_s) * max(lv_s + ll_s, EPSILON), 1.0e-30);
          }`
              : `if (HAS_SLAB2 && aniso_str_sun > 1.0e-3) {
            let base_a = sqrt(alpha2_s_base);
            let t_s = openpbr_orthonormal_tangent(normal, aniso_tan_sun);
            let b_s = cross(normal, t_s);
            let aa_s = openpbr_aniso_alphas(base_a, aniso_str_sun);
            dv_sun = V_GGX_SmithCorrelated_Aniso(
              aa_s.x, aa_s.y, dot(t_s, direction), dot(b_s, direction), dot(t_s, sun_dir), dot(b_s, sun_dir), no_v, no_l
            ) * D_GGX_Aniso(aa_s.x, aa_s.y, no_h, dot(t_s, h), dot(b_s, h));
          } else {
            let alpha2_s = alpha2_s_base;
            let denom_s = no_h * no_h * (alpha2_s - 1.0) + 1.0;
            let lv_s = no_l * sqrt(fma(no_v * no_v, 1.0 - alpha2_s, alpha2_s));
            let ll_s = no_v * sqrt(fma(no_l * no_l, 1.0 - alpha2_s, alpha2_s));
            dv_sun = (0.5 * alpha2_s * RECIPROCAL_PI) / max((denom_s * denom_s) * max(lv_s + ll_s, EPSILON), 1.0e-30);
          }`
          }
          let spec_b = sun_f * dv_sun * environment_dfg_energy_compensation(sun_dfg, mat_f0_s);
          let sun_coat_tir = ${fastSplit ? "vec3f(1.0)" : "environment_coat_tir_ratio_ex(clamp(mat_diffuse_s + max(mat_f0_s - vec3f(0.04), vec3f(0.0)) * (1.0 / 0.96), vec3f(0.0), vec3f(1.0)), coat_factor_sun, coat_ior_sun, coat_dark_sun)"};
          let eon_diff_s = openpbr_eon_diffuse_brdf_pi(mat_diffuse_s, eon_rough_sun, no_l, no_v, dot(sun_dir, direction));
          let f0_max_s = max(mat_f0_s.r, max(mat_f0_s.g, mat_f0_s.b));
          let diff_f0_s = mix(mat_f0_s, min(mat_f0_s, vec3f(0.04)), smoothstep(0.08, 0.12, f0_max_s));
          var sun_diff_spec_e = select(vec3f(0.0),environment_dfg_multi_scatter_f90(sun_dfg, diff_f0_s,base_f90),base_f90>0.0);
          ${fastSplit ? "" : `if (HAS_THIN_FILM && HAS_SLAB2 && tf_weight_sun > 0.0 && tf_nm_sun > 0.5 && f0_max_s <= 0.12) {
            sun_diff_spec_e = F_ThinFilm_Airy(no_v, tf_ior_sun, tf_nm_sun, sun_diff_spec_e, diff_f0_s, tf_weight_sun);
          }`}
          let sun_diff_trans = select(
            environment_ibl_diffuse_energy(sun_diff_spec_e),
            clamp(vec3f(1.0) - sun_f, vec3f(0.0), vec3f(1.0)),
            revert_m1_openpbr
          );
          let diff_brdf = eon_diff_s * sun_coat_tir * sun_diff_trans * RECIPROCAL_PI;
          var diff_term = diff_brdf * (no_l * vis);
          var transmitted = vec3f(0.0);
          ${fastSplit ? "" : `if (has_sub && vis > 0.0) {
            let scattered = sub_tint * (sub_val * RECIPROCAL_PI);
            let v2 = vis * vis;
            diff_term = mix(scattered, diff_brdf, v2 * v2) * (no_l * vis);
            transmitted = incident * scattered * mix(vis, 1.0, 0.15 * (1.0 - sub_thick)) * base_atten_sun;
          }`}
          let fuzz_sun_rad = incident * (no_l * vis) * fuzz_brdf_sun;
          let coat_sun_rad = select(vec3f(0.0), incident * (coat_no_l * vis * coat_fuzz_atten_sun) * coat_brdf, has_coat);
          let contrib = (incident * diff_term + incident * (no_l * vis) * spec_b) * base_atten_sun +
            transmitted + fuzz_sun_rad + coat_sun_rad;
          if (deferred_finite_vec3(contrib)) {
            direct += contrib * canopy_sun;
            ${hasDebugView ? " dbg_sun += max(contrib * canopy_sun, vec3f(0.0));" : ""}
            ${T(" let sun_spec_contrib = (incident * (no_l * vis) * spec_b * base_atten_sun + coat_sun_rad) * canopy_sun; t_sun += contrib * canopy_sun; t_sun_diff += (incident * diff_term * base_atten_sun + transmitted + fuzz_sun_rad) * canopy_sun; t_sun_spec += sun_spec_contrib;")}
          }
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
  var base_micro_spec=1.0;
  var fuzz_atten_p3 = 1.0;
  var aniso_s_p3 = 0.0;
  var aniso_t_p3 = vec3f(0.0);
  var gi_reactive_val = 0.0;
  ${fastSplit && !independentSource ? "var cached_spec_weight = vec3f(0.0);\n  var has_cached_spec_weight = false;" : ""}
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
    ${fastSplit ? "" : `var reflection = reflect(-direction, ${independentSource ? "independent_glossy_n" : "normal"});`}
    ${
      fastSplit
        ? ""
        : `if (HAS_SLAB2 && !revert_m1_openpbr && env_s2.valid) {
      let aniso_s = closure_slab2_anisotropy_strength(env_s2);
      if (aniso_s > 1.0e-3) {
        aniso_s_p3 = aniso_s;
        aniso_t_p3 = openpbr_orthonormal_tangent(normal, closure_slab2_aniso_tangent(env_s2, vec3f(0.0)));
      }
    }`
    }
    let inv_half_gi_scale = 1.0 / clamp(settings.camera_position_exposure.w, 1.0e-4, 1.0e4);

    ${
      gi
        ? `let half_gi = deferred_upsample_half_gi(pixel, dims, ${extSplit ? "vec2u(0u)" : "local_id.xy"}, view_depth, direction, normal, (flags >> 8u) & 0xffffu);${
      hasAo
        ? `
    vbao_packed0 = half_gi.vbao_packed0;
    bent_packed = half_gi.bent_packed;`
        : ""
    }
    let ao_screen = ${hasAo ? "unpack4x8unorm(vbao_packed0).x" : "1.0"};
    let ao = min(ao_screen, mat_occ);${hasDebugView ? "\n    dbg_ao = ao;" : ""}
    if (mat_occ < 0.999) {
      base_micro_spec = eengine_specular_ao_lagarde(saturate(dot(${independentSource ? "independent_glossy_n" : "normal"}, direction)), mat_occ, mat_roughness);
    }
    let base_screen_vis=${hasAo ? "unpack4x8unorm(vbao_packed0).y" : "1.0"};
    var base_screen_spec=1.0;
    if base_micro_spec>0.0 && base_screen_vis<base_micro_spec {base_screen_spec=base_screen_vis/base_micro_spec;}`
        : `${
            hasAo
              ? `let vbao_u = vbao_upsample_half(
      pixel,
      ${extSplit ? "vec2u(0u)" : "local_id.xy"},
      view_depth,
      normal,
      vec2u((settings.source_payload.x >> 11u) & 1u, (settings.source_payload.x >> 12u) & 1u),
      (settings.source_payload.x & 8192u) != 0u
    );
    vbao_packed0 = vbao_u.x;
    bent_packed = vbao_u.y;`
              : ""
          }
    let ao_screen = ${hasAo ? "unpack4x8unorm(vbao_packed0).x" : "1.0"};
    let ao = min(ao_screen, mat_occ);${hasDebugView ? "\n    dbg_ao = ao;" : ""}
    if (mat_occ < 0.999) {
      base_micro_spec = eengine_specular_ao_lagarde(saturate(dot(${independentSource ? "independent_glossy_n" : "normal"}, direction)), mat_occ, mat_roughness);
    }
    let base_screen_vis=${hasAo ? "unpack4x8unorm(vbao_packed0).y" : "1.0"};
    var base_screen_spec=1.0;
    if base_micro_spec>0.0 && base_screen_vis<base_micro_spec {base_screen_spec=base_screen_vis/base_micro_spec;}`
    }
    ${
      gi
        ? `let gi_valid = f32(half_gi.diff_valid.a);
    let gi_sky = f32(half_gi.spec_sky.a);
    let gi_active = (settings.source_payload.x & 2u) != 0u;
    let single_diff = ${prodConstFlags ? "true" : "(settings.source_payload.x & 16u) == 0u"};
    let plane_up_on_p2 = ${prodConstFlags ? "true" : "(settings.source_payload.x & 128u) == 0u"};
    let raw_far_fade = smoothstep(34.0, 40.0, view_depth);
    let indoor_proven = gi_valid > 0.5 && gi_sky < 0.55;
    let gi_far_fade = select(raw_far_fade, raw_far_fade * smoothstep(0.35, 0.60, gi_sky), indoor_proven);
    let gi_fade_u = settings.source_payload.x >> 16u;
    let gi_fade = ${fastSplit || extSplit ? "select(select(f32(gi_fade_u) * (1.0 / 65535.0), 1.0, gi_fade_u == 0u), 1.0, GI_STEADY_FADE_ONE)" : "select(f32(gi_fade_u) * (1.0 / 65535.0), 1.0, gi_fade_u == 0u)"};
    // M2 C3 (2026-12-11) + Card F6: active GI is the single diffInd owner. If a 1-px silhouette pixel
    // remains unresolved after 4-tap + 6x6 LDS plane-distance upsampling, honor NATIVE_GI_UNRESOLVED_SKY
    // (gi_sky = 0.002) instead of injecting 100% unoccluded Sky IBL (1.0) as a white 1-px halo.
    let gi_weight = select(
      gi_valid * (1.0 - gi_far_fade) * gi_fade,
      select(0.0, 1.0, gi_active && gi_valid > 1.0e-4),
      single_diff
    );
    let gi_far_sky = select(1.0, gi_sky, indoor_proven);
    // Bounded provisional sub-probe gap fill (T-CMU2 qualification boundary):
    // pixels that miss all screen probes after 4-tap + 6x6 LDS plane-distance
    // upsampling (gi_valid <= 1e-4, e.g. distant sunlit ground seen through
    // <16 px slits) keep NATIVE_GI_UNRESOLVED_SKY unless directly sunlit on an
    // upward-facing normal (sunlit_vis == 0 in rooms/shadows -> 0% indoor leak).
    // Strictly separated from true physical qualification: gated by settings.source.w
    // bit 1 (disableProvisionalGiGapFill) and counted in gi_gap_stats[0..1].
    let allow_provisional_gap_fill = (settings.source.w & 2u) == 0u;
    let unresolved_gap_sky = ${
      profile.physicalSun
        ? "select(select(0.0, gi_sky, gi_valid > 1.0e-4 || allow_provisional_gap_fill), max(gi_sky, sunlit_vis * smoothstep(0.05, 0.65, normal.y) * 0.95), allow_provisional_gap_fill && gi_valid <= 1.0e-4 && sunlit_vis > 0.05)"
        : "select(0.0, gi_sky, gi_valid > 1.0e-4 || allow_provisional_gap_fill)"
    };
    let gi_fallback_sky = select(
      mix(1.0, mix(gi_sky, gi_far_sky, gi_far_fade), gi_fade),
      select(1.0, unresolved_gap_sky, gi_active && plane_up_on_p2),
      single_diff
    );
    // Only the explicitly unconditioned analytical environment fraction may
    // consume a screen-space geometry estimate. GI-conditioned sky/incident
    // products already carry visibility, even when probe reuse is provisional.
    let ao_fallback_unconditioned=select(1.0-gi_fade,select(1.0,0.0,gi_active&&plane_up_on_p2),single_diff);
    let ao_fallback_conditioned=max(gi_fallback_sky-ao_fallback_unconditioned,0.0);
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
      ${hasDebugView || terms ? `if (!CLOSURE_WAVE_SPILL && gi_active && single_diff && gi_valid <= 1.0e-4) {
        atomicAdd(&gi_gap_stats[0], 1u);
        if (allow_provisional_gap_fill && unresolved_gap_sky > 0.0) {
          atomicAdd(&gi_gap_stats[1], 1u);
        }
      }` : ""}
      let diffuse_micro=native_diffuse_multi_bounce(mat_occ,mat_diffuse);
      var fallback_diff=vec3f(0.0);
      if ao_fallback_conditioned>0.0 {
        let irr=sample_native_environment_atlas_mip(environment_diffuse,environment_sampler,normal,0u);
        fallback_diff=irr*diffuse_micro*ao_fallback_conditioned;
      }
      if ao_fallback_unconditioned>0.0 {
        var diffuse_direction=normal;
        ${hasAo ? `if ao_screen<1.0 {diffuse_direction=native_safe_normal(normal+select(normal,vbao_unpack_oct8(bent_packed),bent_packed!=0xffffffffu),normal);}` : ""}
        let irr=sample_native_environment_atlas_mip(environment_diffuse,environment_sampler,diffuse_direction,0u);
        fallback_diff+=irr*native_diffuse_multi_bounce(ao,mat_diffuse)*ao_fallback_unconditioned;
      }
      diffuse=fallback_diff*mat_diffuse*RECIPROCAL_PI;${T("\n      diffuse_env = diffuse;")}
    }
    if (gi_weight > 0.0) {
      // Sampled GI local and escaped-environment radiance already consume
      // geometry visibility. A screen scalar and an unrelated probe scalar
      // cannot determine overlapping directional support. Apply authored
      // material micro visibility once, not a second geometric AO factor.
      let gi_ao = native_diffuse_multi_bounce(mat_occ, mat_diffuse);
      ${hasDebugView ? "dbg_gi_scale = gi_ao;" : ""}
      let gi_diffuse = gi_diffuse_rgb * mat_diffuse * gi_ao;
      diffuse = select(mix(diffuse, gi_diffuse, gi_weight), gi_diffuse, gi_weight >= 0.9999);${T(`
      let gi_env_rgb = min(vec3f(half_gi.env_diff.rgb) * inv_half_gi_scale, gi_diffuse_rgb);
      let gi_diffuse_env = gi_env_rgb * mat_diffuse * gi_ao;
      diffuse_env = select(mix(diffuse_env, gi_diffuse_env, gi_weight), gi_diffuse_env, gi_weight >= 0.9999);`)}
    }

    let single_spec = ${prodConstFlags ? "true" : "(settings.source_payload.x & 64u) == 0u"};${
      fastSplit
        ? ""
        : `
    let gi_spec_conf = smoothstep(0.25, 0.70, saturate(half_gi.conf_reactive.x));
    let gi_spec_raw_vis = saturate(gi_sky) * select(1.0, gi_spec_conf, gi_valid > 0.0);
    let gi_spec_vis = mix(1.0, smoothstep(0.20, 0.55, gi_spec_raw_vis) * gi_spec_raw_vis, gi_fade);`
    }
    if (single_spec) {
      // M4 C2 (2026-12-11): active GI probe is the single non-SSSR specInd owner (screen probes already
      // evaluate physical sky on escaped rays); deletes indoor sky-IBL base_spec_occ / gi_far_fade double-mixing
      // and deletes mix(raw_local_spec, gi_diffuse_rgb, r^2) diffuse-masquerading-as-specular.
      let gi_has_spec = gi_active && gi_valid > 1.0e-4;
      if (gi_has_spec) {
        radiance = vec3f(half_gi.spec_sky.rgb) * inv_half_gi_scale;${T("\n        t_rad_env = min(vec3f(half_gi.env_spec.rgb) * inv_half_gi_scale, radiance);")}
        ${
          fastSplit
            ? ""
            : `if (HAS_SLAB2 && aniso_s_p3 > 1.0e-3) {
          let aniso_sky_vis = smoothstep(0.0, 0.25, saturate(gi_sky));
          if (aniso_sky_vis > 1.0e-4) {
            let env_aniso_rad = env_eval_aniso_ibl(normal, direction, aniso_t_p3, mat_roughness, aniso_s_p3, true, radiance, aniso_sky_vis);
            let aniso_blend = clamp(aniso_s_p3 * 0.92, 0.0, 0.95);
            radiance = mix(radiance, env_aniso_rad, aniso_blend);${T("\n            t_rad_env = mix(t_rad_env, env_aniso_rad, aniso_blend);")}
          }
        }`
        }
        if (${fastSplit || extSplit ? "!GI_STEADY_FADE_ONE && " : ""}gi_fade < 0.9999) {
          let env_rad = sample_native_environment_atlas(environment_specular, environment_sampler, ${fastSplit ? (independentSource ? "reflect(-direction, independent_glossy_n)" : "reflect(-direction, normal)") : "reflection"}, mat_roughness);
          radiance = mix(env_rad*base_screen_spec, radiance, gi_fade);${T("\n          t_rad_env = mix(env_rad*base_screen_spec, t_rad_env, gi_fade);")}
        }
      } else {${
        fastSplit
          ? `
        let gi_spec_conf = smoothstep(0.25, 0.70, saturate(half_gi.conf_reactive.x));
        let gi_spec_raw_vis = saturate(gi_sky) * select(1.0, gi_spec_conf, gi_valid > 0.0);
        let gi_spec_vis = mix(1.0, smoothstep(0.20, 0.55, gi_spec_raw_vis) * gi_spec_raw_vis, gi_fade);`
          : ""
      }
        ${
          fastSplit
            ? `let env_rad = sample_native_environment_atlas(environment_specular, environment_sampler, ${independentSource ? "reflect(-direction, independent_glossy_n)" : "reflect(-direction, normal)"}, mat_roughness);
        radiance = env_rad * select(base_screen_spec, max(gi_spec_vis-(1.0-base_screen_spec)*(1.0-gi_fade),0.0), gi_active);`
            : `if (HAS_SLAB2 && aniso_s_p3 > 1.0e-3) {
          radiance = env_eval_aniso_ibl(normal, direction, aniso_t_p3, mat_roughness, aniso_s_p3, false, vec3f(0.0), 1.0) * select(base_screen_spec, max(gi_spec_vis-(1.0-base_screen_spec)*(1.0-gi_fade),0.0), gi_active);${T("\n          t_rad_env = radiance;")}
        } else {
          let env_rad = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, mat_roughness);
          radiance = env_rad * select(base_screen_spec, max(gi_spec_vis-(1.0-base_screen_spec)*(1.0-gi_fade),0.0), gi_active);${T("\n          t_rad_env = radiance;")}
        }`
        }
      }
    } else {${
      fastSplit
        ? `
      let gi_spec_conf = smoothstep(0.25, 0.70, saturate(half_gi.conf_reactive.x));
      let gi_spec_raw_vis = saturate(gi_sky) * select(1.0, gi_spec_conf, gi_valid > 0.0);
      let gi_spec_vis = mix(1.0, smoothstep(0.20, 0.55, gi_spec_raw_vis) * gi_spec_raw_vis, gi_fade);`
        : ""
    }
      let base_spec_occ = select(
        gi_spec_vis,
        saturate(pow(n_dot_v + gi_spec_vis, exp2(-16.0 * (mat_roughness * mat_roughness) - 1.0)) - 1.0 + gi_spec_vis),
        gi_valid > 0.0
      );
      var environment_radiance = vec3f(0.0);
      if (gi_fade < 0.9999 || gi_far_fade > 1.0e-4 || base_spec_occ > 1.0e-4) {
        environment_radiance = sample_native_environment_atlas(environment_specular, environment_sampler, ${fastSplit ? "reflect(-direction, normal)" : "reflection"}, mat_roughness);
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
        radiance = mix(environment_radiance*base_screen_spec, radiance, gi_fade);${T("\n        t_rad_env = mix(environment_radiance*base_screen_spec, t_rad_env, gi_fade);")}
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
    ${
      fastSplit
        ? `radiance = sample_native_environment_atlas(environment_specular, environment_sampler, reflect(-direction, normal), mat_roughness);`
        : `if (HAS_SLAB2 && aniso_s_p3 > 1.0e-3) {
      radiance = env_eval_aniso_ibl(normal, direction, aniso_t_p3, mat_roughness, aniso_s_p3, false, vec3f(0.0), 1.0);
    } else {
      radiance = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, mat_roughness);
    }`
    }
    radiance*=base_screen_spec;${T(`
    diffuse_env = diffuse;
    t_rad_env = radiance;`)}`
    }

    var diff_energy_p2 = vec3f(1.0);
    if (${independentSource ? "independent_kind == 0u" : "true"}) {
      var dfg_p2 = unpack2x16float(cached_dfg_u);
      if (!has_cached_dfg) {
        dfg_p2 = sample_environment_dfg(environment_dfg, environment_sampler, n_dot_v, mat_roughness);
        cached_dfg_u = pack2x16float(dfg_p2);
        has_cached_dfg = true;
      }
      // M2 C1 (2026-12-11): attenuate dielectric diffuse sub-layer only by overlying dielectric interface F0 (<= 0.04).
      let diff_f0 = ${prodConstFlags ? "min(mat_f0, vec3f(0.04))" : "select(min(mat_f0, vec3f(0.04)), mat_f0, (settings.source_payload.x & 32u) != 0u)"};
      var diff_spec_e_p2 = select(vec3f(0.0), environment_dfg_multi_scatter_f90(dfg_p2, diff_f0, base_f90), base_f90 > 0.0);
      ${fastSplit && !independentSource ? "if (all(mat_f0 <= vec3f(0.04))) {\n        cached_spec_weight = diff_spec_e_p2;\n        has_cached_spec_weight = true;\n      }" : ""}
      ${
        fastSplit
          ? ""
          : `if (HAS_THIN_FILM && HAS_SLAB2 && !revert_m1_openpbr && env_s1.valid && (env_s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM}u) != 0u) {
        let tf_nm_p2 = closure_slab1_thin_film_nm(env_s1);
        if (tf_nm_p2 > 0.5) {
          let tf_w_p2 = closure_slab2_thin_film_weight(env_s1, env_s2);
          let tf_ior_p2 = closure_slab2_thin_film_ior(env_s1, env_s2);
          if (tf_w_p2 > 0.0) {
            diff_spec_e_p2 = F_ThinFilm_Airy(n_dot_v, tf_ior_p2, tf_nm_p2, diff_spec_e_p2, diff_f0, tf_w_p2);
          }
        }
      }`
      }
      diff_energy_p2 = environment_ibl_diffuse_energy(diff_spec_e_p2);
      if (cached_eon_rough > 1.0e-4) {
        diff_energy_p2 *= environment_eon_diffuse_ratio(mat_diffuse, n_dot_v, cached_eon_rough);
      }
    }
    diffuse *= diff_energy_p2;${T("\n    diffuse_env *= diff_energy_p2;")}

    ${
      fastSplit
        ? `let fuzz_ibl_p2 = vec3f(0.0);`
        : `if ((HAS_COAT && has_coat) || (HAS_TRANSLUCENCY && has_translucent && env_s1.valid)) {
      let s1_p2 = env_s1;
      if (HAS_COAT && has_coat) {
        let wc_p2 = deferred_decode_water_coat(flags);
        let coat_factor = select(wc_p2.x, closure_slab1_coat_weight(s1_p2), s1_p2.valid);
        let coat_roughness = select(wc_p2.y, closure_slab1_coat_roughness(s1_p2), s1_p2.valid);
        let coat_normal = select(normal, closure_slab1_coat_normal(s1_p2, normal), s1_p2.valid);
        let coat_ior_p2 = select(1.333, select(closure_slab1_coat_ior(s1_p2), 1.5, revert_m1_openpbr), s1_p2.valid);
        let coat_dark_p2 = select(0.0, select(closure_slab1_coat_darkening(s1_p2), 1.0, revert_m1_openpbr), s1_p2.valid);
        let coat_tint_p2 = select(vec3f(1.0), select(closure_slab1_coat_tint(s1_p2), vec3f(1.0), revert_m1_openpbr), s1_p2.valid);
        let coat_n_dot_v = dot(coat_normal, direction);
        let coat_fresnel = environment_clearcoat_dfg_fresnel_ior(
          environment_dfg,
          environment_sampler,
          coat_n_dot_v,
          coat_roughness,
          coat_factor,
          coat_ior_p2
        );
        let coat_tir_alb_p2 = clamp(mat_diffuse + max(mat_f0 - vec3f(0.04), vec3f(0.0)) * (1.0 / 0.96), vec3f(0.0), vec3f(1.0));
        let coat_tir_p2 = environment_coat_tir_ratio_ex(coat_tir_alb_p2, coat_factor, coat_ior_p2, coat_dark_p2);
        diffuse *= coat_tir_p2;${T("\n        diffuse_env *= coat_tir_p2;")}
        base_attenuation = vec3f(1.0 - coat_fresnel) * mix(vec3f(1.0), coat_tint_p2, coat_factor);
        coat_fresnel_val = coat_fresnel;
        let coat_refl = reflect(-direction, coat_normal);
        coat_specular_ao=eengine_specular_ao_lagarde(dot(coat_normal,direction),mat_occ,coat_roughness);
        let coat_micro_spec=coat_specular_ao;
        let coat_screen_vis=${hasAo ? "unpack4x8unorm(vbao_packed0).z" : "1.0"};
        var coat_screen_spec=1.0;
        if coat_micro_spec>0.0 && coat_screen_vis<coat_micro_spec {coat_screen_spec=coat_screen_vis/coat_micro_spec;}
        ${
          gi
            ? `var coat_rad = vec3f(0.0);
        if (single_spec) {
          let gi_has_coat_spec = gi_active && gi_valid > 1.0e-4;
          if (gi_has_coat_spec) {
            coat_rad = vec3f(half_gi.spec_sky.rgb) * inv_half_gi_scale;${T("\n            t_coat_rad_env = min(vec3f(half_gi.env_spec.rgb) * inv_half_gi_scale, coat_rad);")}
            if (${extSplit ? "!GI_STEADY_FADE_ONE && " : ""}gi_fade < 0.9999) {
              let coat_env_cf = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, coat_roughness);
              coat_rad = mix(coat_env_cf*coat_screen_spec, coat_rad, gi_fade);${T("\n              t_coat_rad_env = mix(coat_env_cf*coat_screen_spec, t_coat_rad_env, gi_fade);")}
            }
          } else {
            let coat_env_fb = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, coat_roughness);
            coat_rad = coat_env_fb * select(coat_screen_spec, max(gi_spec_vis-(1.0-coat_screen_spec)*(1.0-gi_fade),0.0), gi_active);${T("\n            t_coat_rad_env = coat_rad;")}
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
            coat_rad = mix(coat_env*coat_screen_spec, coat_rad, gi_fade);${T("\n            t_coat_rad_env = mix(coat_env*coat_screen_spec, t_coat_rad_env, gi_fade);")}
          }
        }
        coat_rad_packed = deferred_pack_rgb9e5(coat_rad);`
            : `let coat_env_only = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, coat_roughness);
        coat_rad_packed = deferred_pack_rgb9e5(coat_env_only*coat_screen_spec);${T("\n        t_coat_rad_env = coat_env_only*coat_screen_spec;")}`
        }
      }
      if (HAS_TRANSLUCENCY && has_translucent && env_s2.valid) {
        let trans_w = closure_slab2_translucency_weight(env_s2);
        if (trans_w > 0.0) {
          let trans_rgb = closure_slab2_translucency_color(env_s2);
          let sub_thick = closure_slab2_subsurface_thickness(env_s2);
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
    if (HAS_SLAB2 && !revert_m1_openpbr && env_s2.valid) {
      let fw_p2 = closure_slab2_fuzz_weight(env_s2);
      if (fw_p2 > 1.0e-4) {
        let fr_p2 = clamp(closure_slab2_fuzz_roughness(env_s2), 0.01, 1.0);
        let fc_p2 = closure_slab2_fuzz_color(env_s2);
        let e_fz_p2 = openpbr_fuzz_directional_albedo(n_dot_v, fr_p2);
        let fz_max_p2 = max(fc_p2.r, max(fc_p2.g, fc_p2.b));
        fuzz_atten_p3 = clamp(1.0 - fw_p2 * fz_max_p2 * e_fz_p2, 0.0, 1.0);
        let fuzz_irr_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, normal, 0u) * RECIPROCAL_PI;
        let fuzz_env_rad = ${gi ? "mix(fuzz_irr_env * (ao_fallback_unconditioned*native_diffuse_multi_bounce(ao,fc_p2)+ao_fallback_conditioned*native_diffuse_multi_bounce(mat_occ,fc_p2)), gi_diffuse_rgb * native_diffuse_multi_bounce(mat_occ,fc_p2), gi_weight)" : "fuzz_irr_env * native_diffuse_multi_bounce(ao, fc_p2)"};
        fuzz_ibl_p2 = fc_p2 * (fw_p2 * e_fz_p2) * fuzz_env_rad;
      }
    }`
    }
    if (lighting_mode == 2u) {
      let diff_total_p2 = diffuse * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2;
      direct = diff_total_p2;${hasDebugView ? " dbg_indirect_diff = max(diff_total_p2, vec3f(0.0)); dbg_emit = vec3f(0.0); dbg_sun = vec3f(0.0); dbg_local = vec3f(0.0);" : ""}${T(` t_emit = vec3f(0.0); t_sun = vec3f(0.0); t_sun_diff = vec3f(0.0); t_sun_spec = vec3f(0.0); t_local = vec3f(0.0); t_local_diff = vec3f(0.0); t_local_spec = vec3f(0.0); t_ambient_fill = vec3f(0.0); t_diff = direct;
      t_env_diff = clamp(diffuse_env * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2, vec3f(0.0), max(t_diff, vec3f(0.0)));
      t_gi_diff = max(t_diff - t_env_diff, vec3f(0.0));`)}
    } else if (lighting_mode != 3u && lighting_mode != 6u && lighting_mode != 7u) {
      let diff_total_p2 = diffuse * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2;
      direct += diff_total_p2;${hasDebugView ? " dbg_indirect_diff = max(diff_total_p2, vec3f(0.0));" : ""}${T(` t_diff = diff_total_p2;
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
    ${
      fastSplit
        ? ""
        : `if (HAS_COAT && has_coat) {
      if (env_s1.valid) {
        let s1_p3 = env_s1;
        p3_coat_factor = closure_slab1_coat_weight(s1_p3);
        af_coat_r = closure_slab1_coat_roughness(s1_p3);
        af_coat_n = closure_slab1_coat_normal(s1_p3, normal);
      } else {
        let wc_p3 = deferred_decode_water_coat(flags);
        p3_coat_factor = wc_p3.x;
        af_coat_r = wc_p3.y;
        af_coat_n = normal;
      }
    }`
    }
    var sssr_base_conf = 0.0;
    var sssr_coat_conf = 0.0;
    ${
      reflections
        ? `if (lighting_mode != 2u && deferred_refl.settings.y > 0.0) {
      let max_alpha = deferred_refl.settings.x;
      let refl_strength = deferred_refl.settings.y;
      let l_flags = deferred_refl.layout_info.x;
      let allow_coat = HAS_COAT_SSSR && ((l_flags & 1u) != 0u);
      let revert_c1 = (l_flags & ${REFL_COMPOSITE_DIAGNOSTICS["revert.m4-confidence-composite"]}u) != 0u;
      let trace_mode = (l_flags >> 2u) & 3u;
      let sec_history_bank = (l_flags >> 4u) & 1u;
      let sec_filtered = ((l_flags >> 5u) & 1u) != 0u;
      let revert_sec_narrow = (l_flags & ${REFL_COMPOSITE_DIAGNOSTICS["revert.m4-secondary-consumer"]}u) != 0u;
      let revert_sec_fallback = (l_flags & ${REFL_COMPOSITE_DIAGNOSTICS["revert.m4-clearcoat-overflow-fallback"]}u) != 0u;
      let base_alpha = mat_roughness * mat_roughness;
      let coat_alpha = af_coat_r * af_coat_r;
      let select_coat = allow_coat && has_coat && p3_coat_factor > 0.0 && coat_alpha < max_alpha;
      let select_base = !select_coat && base_alpha < max_alpha && lighting_mode != 7u;
      if (select_coat || select_base) {
        let target_n = select(${independentSource ? "independent_glossy_n" : "normal"}, af_coat_n, select_coat);
        let target_a = select(base_alpha, coat_alpha, select_coat);
        let gather = deferred_sample_reflection(pixel, dims, ${extSplit ? "vec2u(0u)" : "local_id.xy"}, reverse_z, view_depth, direction, target_n, (flags >> 8u) & 0xffffu, select(0u, 1u, select_coat), target_a);
        let route_w = sssr_roughness_weight(target_a, max_alpha) * refl_strength;
        let inv_exp = 1.0 / max(settings.camera_position_exposure.w, 1.0e-20);
        let refl_709 = max(eengine_linear_rec2020_to_rec709(gather.rgb) * inv_exp, vec3f(0.0));
        let eff_conf = saturate(gather.a) * route_w;
        let keep = 1.0 - eff_conf;
        // Exact convex combination mix(bg, refl, eff_conf) guarantees White Furnace = 1.000000 at all confidences.
        let add_w = select(eff_conf, route_w, revert_c1);
        let refl_work_coord = pixel / max(deferred_refl.layout_info.y, 1u);
        let refl_trace_coord = vec2u(
          refl_work_coord.x >> select(0u, 1u, trace_mode >= 1u),
          refl_work_coord.y >> select(0u, 1u, trace_mode == 2u)
        );${T("\n        let refl_sky_f = refl_secondary_read_sky_frac(refl_trace_coord);")}
        if (select_coat) {
          ${
            fastSplit
              ? ""
              : `if(lighting_mode!=6u){
          sssr_coat_conf = eff_conf;
          coat_rad_packed = deferred_pack_rgb9e5(deferred_unpack_rgb9e5(coat_rad_packed) * keep + refl_709 * add_w);${T("\n          t_coat_rad_env = t_coat_rad_env * keep + refl_709 * (refl_sky_f * add_w);")}
          }
          // M4 dual-lobe clearcoat: consume temporal + 3-level A-Trous denoised secondary_base across full roughness range.
          if (HAS_COAT_SSSR && lighting_mode != 7u && select(base_alpha < max_alpha, mat_roughness < 0.22, revert_sec_narrow)) {
            let sec_signal=deferred_secondary_qualified(refl_work_coord,trace_mode,sec_history_bank,sec_filtered,
              (l_flags & ${REFL_COMPOSITE_DIAGNOSTICS["revert.m4-secondary-bilinear"]}u) != 0u,
              ${independentSource ? "independent_glossy_n" : "normal"},base_alpha,reverse_z);
            if(sec_signal.a>1.0e-3){
              let base_route=sssr_roughness_weight(base_alpha,max_alpha)*refl_strength;
              let base_w=sec_signal.a*base_route;
              let secondary_rad=max(eengine_linear_rec2020_to_rec709(sec_signal.rgb)*inv_exp,vec3f(0.0));
              sssr_base_conf=base_w;
              radiance=radiance*(1.0-base_w)+secondary_rad*select(base_w,base_route,revert_c1);${T("\n              t_rad_env *= 1.0 - base_w;")}

            // A missing base sample remains unresolved. Never borrow the coat radiance.
            }
          }`
          }
        } else {
          sssr_base_conf = eff_conf;
          radiance = radiance * keep + refl_709 * add_w;${T("\n          t_rad_env = t_rad_env * keep + refl_709 * (refl_sky_f * add_w);")}
        }
      }
    }`
        : ""
    }
    let coat_radiance = select(vec3f(0.0), deferred_unpack_rgb9e5(coat_rad_packed) * coat_fresnel_val, coat_fresnel_val > 0.0);
    let base_spec_ao_rgb = vec3f(base_micro_spec);
    var spec_weight_p3 = vec3f(0.0);
    ${
      fastSplit && !independentSource
        ? `if (has_cached_spec_weight) {
      spec_weight_p3 = cached_spec_weight;
    } else {
      let f0_p3_lin = unpack4x8unorm(rt1_packed).rgb;
      let mat_f0_p3 = f0_p3_lin * f0_p3_lin;
      let dfg = unpack2x16float(cached_dfg_u);
      spec_weight_p3 = select(vec3f(0.0), environment_dfg_multi_scatter_f90(dfg, mat_f0_p3, base_f90), base_f90 > 0.0);
    }`
        : `let n_dot_v_p3 = saturate(dot(${independentSource ? "independent_glossy_n" : "normal"}, direction));
    let f0_p3_lin = unpack4x8unorm(rt1_packed).rgb;
    let mat_f0_p3 = f0_p3_lin * f0_p3_lin;
    ${
      independentSource
        ? `if (independent_kind != 0u) {
      // Skip 41-FMA Horner polynomial completely on 0-glossy pixels (walls/ceiling/chalkboard).
      if (any(mat_f0_p3 > vec3f(1.0e-5)) && n_dot_v_p3 > 0.0) {
        spec_weight_p3 = mat_f0_p3 * authored_independent_directional_energy(independent_kind, mat_roughness, n_dot_v_p3);
      }
    } else`
        : ""
    } {
      var dfg = unpack2x16float(cached_dfg_u);
      if (!has_cached_dfg) {
        dfg = sample_environment_dfg(environment_dfg, environment_sampler, n_dot_v_p3, mat_roughness);
      }
      var f82_p3 = vec3f(1.0);
      var tf_w_p3 = 0.0;
      var tf_nm_p3 = 0.0;
      var tf_ior_p3 = 1.3;
      ${
        fastSplit
          ? ""
          : `if (HAS_SLAB2 && !revert_m1_openpbr && env_s1.valid && (env_s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_SLAB2 | CLOSURE_PIXEL_FLAG_THIN_FILM}u) != 0u) {
        if (HAS_THIN_FILM) {
          tf_nm_p3 = closure_slab1_thin_film_nm(env_s1);
          tf_w_p3 = closure_slab2_thin_film_weight(env_s1, env_s2);
          tf_ior_p3 = closure_slab2_thin_film_ior(env_s1, env_s2);
        }
        if (env_s2.valid) {
          f82_p3 = closure_slab2_f82_tint(env_s2);
        }
      }`
      }
      spec_weight_p3 = select(vec3f(0.0), environment_dfg_f82_multi_scatter_f90(dfg, mat_f0_p3, f82_p3, n_dot_v_p3, mat_roughness, base_f90), base_f90 > 0.0);
      ${fastSplit ? "" : `if (HAS_THIN_FILM && HAS_SLAB2 && tf_w_p3 > 0.0 && tf_nm_p3 > 0.5) {
        spec_weight_p3 = F_ThinFilm_Airy(n_dot_v_p3, tf_ior_p3, tf_nm_p3, spec_weight_p3, mat_f0_p3, tf_w_p3);
      }`}
    }`
    }
    let specular = radiance * spec_weight_p3 * base_spec_ao_rgb;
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
      let spec_env_base = t_rad_env * spec_weight_p3 * base_spec_ao_rgb;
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
    // All Rect contributions now come from the unified actual local-light product.

  }

  var color = direct + env;
  // Write temporal_response: GI reactivity only (Card I/TSR-b closes R4 by retiring the blind static
  // 0.45 glossy/SSSR reactive floor; variance- & virtual-motion-driven reflection reactivity flows
  // directly from HybridReflectionsRuntime.virtualMotion.w into NativeTaaRuntime).
  {
    let seed_meta = (packed_temp_meta >> 8u) & 7u;
    let final_reactive=select(1.0,f32(packed_temp_meta&0xffu)*(1.0/255.0),local_visibility_complete);
    let motion_valid = (seed_meta & 1u) != 0u;
    let cov_code = (seed_meta >> 1u) & 3u;
    let coverage_kind = select(select(0.0, 0.5, cov_code == 1u), 1.0, cov_code >= 2u);
    textureStore(
      temporal_response,
      vec2i(pixel),
      vec4f(clamp(final_reactive, 0.0, 1.0), select(0.0, 1.0, motion_valid), coverage_kind, select(16.0 / 255.0, 0.0, motion_valid))
    );
  }${
    inlineAerial || inlineAnalyticFog
      ? `
  if (native_physical_sun.diagnostic_mode == 0u || native_physical_sun.diagnostic_mode == 5u) {
    let cos_view_ap = max(dot(direction, wg_cam_b), 0.1);
    let opaque_ray_dist_ap = view_depth / cos_view_ap;
    let origin_ap = settings.camera_position_exposure.xyz;
    let end_world_ap = origin_ap - direction * opaque_ray_dist_ap;
    let uv_ap = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
    var seg_inscatter = vec3f(0.0);
    var seg_trans = vec3f(1.0);${
      inlineAnalyticFog
        ? `
    if (fog_frame.flags_and_h1.x > 0.5) {
      let eff_start = fog_frame.flags_and_h1.y;
      let t_end = min(opaque_ray_dist_ap, fog_params.height_range_and_flags.y);
      let sigma_t = fog_params.primary_extinction_falloff.rgb;
      if (t_end > eff_start + 1e-4 && any(sigma_t > vec3f(1e-8))) {
        let dir_y = -direction.y;
        var total_path = 0.0;
        if (fog_frame.flags_and_h1.w > 0.5 && end_world_ap.y >= fog_params.height_range_and_flags.x) {
          let k1 = fog_params.primary_extinction_falloff.w * dir_y;
          let x1 = k1 * t_end;
          let base_exp1 = fog_frame.flags_and_h1.z;
          if (abs(x1) <= 0.5) {
            total_path = base_exp1 * t_end * (1.0 - x1 * (0.5 - x1 * (0.16666667 - x1 * (0.04166667 - x1 * 0.00833333))));
          } else {
            total_path = base_exp1 * (1.0 - exp(-clamp(x1, -80.0, 80.0))) / k1;
          }
          total_path = max(total_path, 0.0);
        } else {
          total_path = fog_exponential_layer_integral(
            origin_ap.y, dir_y, eff_start, t_end,
            fog_params.height_range_and_flags.x, fog_params.primary_extinction_falloff.w
          );
        }
        let density2 = fog_params.second_layer_and_noise.x;
        if (density2 > 1e-6) {
          total_path += density2 * fog_exponential_layer_integral(
            origin_ap.y, dir_y, eff_start, t_end,
            fog_params.height_range_and_flags.z, fog_params.height_range_and_flags.w
          );
        }
        if (total_path > 1e-6) {
          let tau = min(sigma_t * total_path, vec3f(60.0));
          let trans_raw = exp(-tau);
          let base_s = textureSampleLevel(fog_inscatter_tex, environment_sampler, uv_ap, 0.0);
          var in_rad = base_s.rgb;
          let sky_weight = fog_frame.extra.x;
          if (base_s.a > 0.5 && sky_weight > 0.0 && (t_end > eff_start + 32.0 || dot(trans_raw, vec3f(0.33333334)) < 0.85)) {
            let far_opacity = clamp(1.0 - dot(trans_raw, vec3f(0.33333334)), 0.0, 1.0);
            let dist_ramp = smoothstep(eff_start, eff_start + 1600.0, t_end);
            let optical_ramp = smoothstep(0.15, 0.78, far_opacity) * smoothstep(eff_start, eff_start + 450.0, t_end);
            let horizon_blend = max(dist_ramp, optical_ramp) * clamp(sky_weight, 0.0, 1.0);
            if (horizon_blend > 1e-4) {
              let horiz_rad = textureSampleLevel(fog_horizon_tex, environment_sampler, uv_ap, 0.0).rgb;
              in_rad = mix(in_rad, horiz_rad, horizon_blend);
            }
          }
          let insc_raw = max(in_rad * (vec3f(1.0) - trans_raw), vec3f(0.0));
          let max_op = clamp(fog_params.inscatter_color_and_max_opacity.w, 0.0, 1.0);
          if (max_op < 0.9999) {
            let raw_op = clamp(vec3f(1.0) - clamp(trans_raw, vec3f(0.0), vec3f(1.0)), vec3f(0.0), vec3f(1.0));
            let clamped_op = min(raw_op, vec3f(max_op));
            let op_scale = select(vec3f(1.0), clamped_op / max(raw_op, vec3f(1e-6)), raw_op > vec3f(1e-6));
            seg_inscatter = max(insc_raw * op_scale, vec3f(0.0));
            seg_trans = clamp(vec3f(1.0) - clamped_op, vec3f(0.0), vec3f(1.0));
          } else {
            seg_inscatter = insc_raw;
            seg_trans = clamp(trans_raw, vec3f(0.0), vec3f(1.0));
          }
        }
      }
    }`
        : ""
    }${
      inlineAerial
        ? `
    if (native_physical_sun.aerial_disabled == 0u) {
      let aerial_start_km_ap = native_physical_sun.aerial_start_distance_km / cos_view_ap;
      if (opaque_ray_dist_ap * native_physical_sun.world_to_unit > aerial_start_km_ap) {
        let transport_ap = atmosphere_aerial_lookup_offset(
          uv_ap,
          atmosphere_world_to_planet_radius(origin_ap, native_physical_sun.world_to_unit, native_physical_sun.bottom_radius),
          atmosphere_world_to_planet_radius(end_world_ap, native_physical_sun.world_to_unit, native_physical_sun.bottom_radius),
          aerial_start_km_ap,
          native_physical_sun,
          aerial_transmittance,
          aerial_perspective,
          environment_sampler
        );
        seg_inscatter += seg_trans * transport_ap.inscattering * native_physical_sun.sky_luminance_scale;
        seg_trans *= transport_ap.transmittance;
      }
    }`
        : ""
    }
    color = max(color, vec3f(0.0)) * seg_trans + seg_inscatter;
  }`
      : ""
  }
  var output_radiance = max(eengine_linear_rec709_to_rec2020_fp16_safe(color) * settings.camera_position_exposure.w, vec3f(0.0));
  ${
    profile.physicalSun && hasDebugView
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
      ? `// Lazy-compiled deferred NativeSurface & GI/Lighting diagnostic variant (excluded from production Pass 2B to avoid VGPR spill).
  if (${nativeSurfaceRgbDebugModeWgsl("settings.source_payload.z")}) {
    let dbg_n_dot_v = saturate(dot(normal, direction));
    let dbg_shade = 0.35 + 0.65 * dbg_n_dot_v;
    let dbg_valid = dbg_gi_valid > 0.0;
    // Calibrate radiance debug exposure across both 1.0-unit indoor scenes and 100k-lux physical daylight scenes:
    // SurfacePresentPass debug mode bypasses adapted_exposure / display_lut, while auto-exposure freezes when
    // render_debug_view != None (leaving pre_exposure at cold-start 1.0 or sunny-16 highlight headroom ~1e-5).
    var dbg_exp = max(settings.camera_position_exposure.w, 1.0e-6);
    if (eval_env) {
      let ref_sky = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, vec3f(0.0, 1.0, 0.0), 0u) * RECIPROCAL_PI;
      let ref_lum = dot(max(ref_sky, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
      if (ref_lum > 8.0) {
        dbg_exp = clamp(dbg_exp, 0.45 / ref_lum, 1.60 / ref_lum);
      }
    }
    var dbg_rad_in = vec3f(-1.0);
    var dbg_rgb = vec3f(0.0);
    switch settings.source_payload.z {
      case ${NATIVE_SURFACE_DEBUG_MODE.baseColor}u: {
        let dbg_d = unpack4x8unorm(rt0_packed).rgb;
        let dbg_f0 = unpack4x8unorm(rt1_packed).rgb;
        dbg_rgb = clamp(dbg_d * dbg_d + max(dbg_f0 * dbg_f0 - vec3f(0.04), vec3f(0.0)), vec3f(0.0), vec3f(1.0));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.normal}u: {
        dbg_rgb = normal * 0.5 + vec3f(0.5);
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.roughness}u: {
        var eff_dbg_r = mat_roughness;
        if (deferred_is_water_coat(flags)) {
          let dbg_wc = deferred_decode_water_coat(flags);
          eff_dbg_r = mix(mat_roughness, dbg_wc.y, dbg_wc.x);
        }
        dbg_rgb = vec3f(eff_dbg_r);
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.metallic}u: {
        let dbg_d = unpack4x8unorm(rt0_packed).rgb;
        let dbg_f0 = unpack4x8unorm(rt1_packed).rgb;
        let lin_d = dbg_d * dbg_d;
        let lin_f0 = dbg_f0 * dbg_f0;
        let f0_max = max(lin_f0.r, max(lin_f0.g, lin_f0.b));
        let diff_max = max(lin_d.r, max(lin_d.g, lin_d.b));
        let derived_m = select(
          0.0,
          saturate((f0_max - 0.04) / max(f0_max + diff_max - 0.04, 1.0e-4)),
          f0_max > 0.045
        );
        dbg_rgb = vec3f(derived_m);
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.occlusion}u: {
        dbg_rgb = vec3f(saturate(dbg_ao));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.emissive}u: {
        dbg_rad_in = max(dbg_emit, vec3f(0.0));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.indirectDiffuse}u: {
        dbg_rad_in = max(dbg_indirect_diff, vec3f(0.0));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.indirectSpecular}u: {
        dbg_rad_in = max(env, vec3f(0.0));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.directSun}u: {
        dbg_rad_in = max(dbg_sun, vec3f(0.0));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.sunShadowVisibility}u: {
        if (!dbg_sun_active) {
          dbg_rgb = vec3f(0.04) * dbg_shade;
        } else if (dbg_sun_ndotl <= 0.0) {
          dbg_rgb = vec3f(0.03, 0.06, 0.20) * dbg_shade;
        } else {
          let v = saturate(dbg_sun_vis);
          dbg_rgb = vec3f(v * 0.90, v, v * 0.90);
        }
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.directLocal}u: {
        dbg_rad_in = max(dbg_local, vec3f(0.0));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.lightingTotalSplit}u: {
        let luma_w = vec3f(0.2126, 0.7152, 0.0722);
        let l_sun = dot(max(dbg_sun, vec3f(0.0)), luma_w);
        let l_loc = dot(max(dbg_local, vec3f(0.0)), luma_w);
        let l_ind = dot(max(dbg_indirect_diff + env, vec3f(0.0)), luma_w);
        let l_sum = l_sun + l_loc + l_ind;
        if (l_sum > 1.0e-6) {
          let weights = vec3f(l_sun, l_loc, l_ind) / l_sum;
          let level = clamp(pow(1.0 - exp(-l_sum * dbg_exp * 2.5), 1.0 / 2.2), 0.14, 1.0);
          dbg_rgb = weights * level;
        }
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.giDiffuse}u: {
        if (!dbg_valid) {
          dbg_rgb = vec3f(0.45, 0.0, 0.45);
        } else {
          dbg_rad_in = max(dbg_gi_diff, vec3f(0.0));
        }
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
        dbg_rad_in = max(mix(ibl_inc * fb_sky, dbg_gi_diff * dbg_gi_scale, gi_w), vec3f(0.0));
      }
      case ${NATIVE_SURFACE_DEBUG_MODE.giSkyIblDiffuse}u: {
        dbg_rad_in = max(sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, normal, 0u) * RECIPROCAL_PI, vec3f(0.0));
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
    if (dbg_rad_in.x >= 0.0) {
      let x_tm = select(vec3f(0.0), max(dbg_rad_in * dbg_exp, vec3f(0.0)), deferred_finite_vec3(dbg_rad_in));
      // Narkowicz ACES filmic shoulder + exact IEC 61966-2-1 sRGB OETF (consistent across all radiance debug views).
      let lin_tm = clamp((x_tm * (2.51 * x_tm + 0.03)) / (x_tm * (2.43 * x_tm + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
      let srgb_lo = lin_tm * 12.92;
      let srgb_hi = 1.055 * pow(max(lin_tm, vec3f(1.0e-5)), vec3f(1.0 / 2.4)) - vec3f(0.055);
      dbg_rgb = select(srgb_lo, srgb_hi, lin_tm > vec3f(0.0031308));
    }
    output_radiance = dbg_rgb;
  }`
      : ""
  }
${T(`  lighting_terms_store(pixel, dims, t_emit, t_sun, t_local, t_diff, env, color, t_local_diff, t_local_spec, t_ambient_fill, t_sun_diff, t_sun_spec, t_env_diff, t_gi_diff, t_env_spec, t_gi_spec, select(0.0,1.0,local_visibility_complete));
`)}  // Display HDR is not an incident-lighting cache. Alpha retains opaque coverage.
  textureStore(hdr, vec2i(pixel), vec4f(output_radiance, 1.0));
  ${fastSplit ? "}" : ""}
}
`;
}

/** Assemble current low-frequency source support from the already encoded
 * real GI half receiver and local light source integrals. No new ray, light
 * sample, material evaluation or camera outgoing radiance is consumed. */
