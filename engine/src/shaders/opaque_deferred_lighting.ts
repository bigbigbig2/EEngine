import { giReceiverCurrentOnlyWgsl } from "./gi/gi_receiver_current.js";
import { SSSR_SURFACE_LOBES_WGSL } from "./sssr/sssr_surface_lobes.js";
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
import { GPU_INSTANCE_FLAGS,GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import {VIEW_GEOMETRY_WGSL} from "../gpu/ViewGeometryAbi.js";
import {GI_SURFACE_CACHE_LOOKUP_WGSL,GI_SURFACE_CACHE_PRIMARY_DIRECT_FEEDBACK_WGSL} from "./gi/gi_surface_cache.js";
import {
  FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL,
  FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL
} from "../gpu/FinalPixelAbi.js";
import { LOCAL_LIGHT_TYPES_WGSL, localLightConsumerHelpersWgsl } from "../gpu/GpuLocalLightWorkAbi.js";
import {
  DIRECTIONAL_LIGHT_DESCRIPTOR,
  LIGHT_DATABASE_READ_WGSL,
  LIGHT_FLAG_CASTS_SHADOW,
  POINT_LIGHT_DESCRIPTOR,
  SPOT_LIGHT_DESCRIPTOR
} from "../gpu/LightDatabase.js";
import { VSM_LOCAL_SAMPLING_WGSL } from "./vsm/vsm_local_sampling.js";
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
  CLOSURE_PIXEL_FLAG_SLAB2,
  CLOSURE_PIXEL_FLAG_THIN_FILM,
  SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET,
  SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS,
  SPARSE_CLOSURE_DISPATCH_X_STRIDE,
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
import { nativeLocalLighting, DEFERRED_LOCAL_DIRECT_CLASSIFICATION_WGSL, DEFERRED_LOCAL_BASE_BRDF_WGSL } from "./native/native_local_lighting.js";
import { cloudBindingsWgsl } from "./clouds.js";
import {
  DIRECTIONAL_SPECULAR_AMBIENT_OCCLUSION_WGSL,
  SPECULAR_AMBIENT_OCCLUSION_WGSL
} from "./specular_ambient_occlusion.js";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "./surface_occlusion.js";
import { vsmSamplingWgsl } from "./vsm/vsm_sampling.js";
import { atmosphereRuntimeWgsl, atmosphereUniformSunWgsl } from "./atmosphere/runtime.js";
import {FOG_CORE_TYPES_WGSL} from "./atmosphere/height_fog.js";
import {FOG_ANALYTIC_EXTINCTION_WGSL,FOG_LIGHT_AIR_TRANSMITTANCE_WGSL} from "./atmosphere/fog_analytic_extinction.js";
import {NATIVE_DIRECT_SOURCE_PIXEL_WGSL} from "./lighting/native_direct_source.js";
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
/** Capture-only half-res GI EnvDirect diffuse/specular split textures inside Group 1 of the env-gi pass (Card E). */
export const OPAQUE_DEFERRED_HALF_GI_ENV_DIFF_BINDING = 27;
export const OPAQUE_DEFERRED_GI_GAP_STATS_BINDING = 26;
export const OPAQUE_DEFERRED_GI_GAP_STATS_BYTES = 16;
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
    profile.localShadows,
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
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;${terms ? "\n@group(0) @binding(7) var local_terms_out: texture_storage_2d<rgba32uint, write>;" : ""}${profile.localShadows ? "\n@group(0) @binding(8) var<storage, read> local_vsm_vis_mask: array<u32>;" : ""}${includeWaveCtrl ? "\n@group(0) @binding(11) var<storage, read> deferred_closure_ctrl: array<u32>;\noverride CLOSURE_WAVE_SPILL: bool = false;" : ""}

// Group 1: Local lighting (read-only lighting_directory -> Turing L1 RO cache) and AO
@group(1) @binding(0) var<storage, read> node: array<u32>;
${localLighting.declarations}
${directoryDecl}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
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

/**
 * M2 Roofline Fast Punctual Local Light Shading Kernel (ZERO re_direct_physical, ~32 VGPRs, 100% occupancy):
 *   - Caches up to 16 punctual lights ONCE per 8x8 tile in 1.0 KiB LDS when local_data.mode == 1
 *     (64x fewer LightDatabase reads, 0 integer div per pixel).
 *   - Hoists precomputed 8x8-bit `local_vsm_vis_mask` read ONCE per pixel outside the light loop.
 *   - Any 8x8 tile containing an extended-closure pixel (coat/fuzz/aniso/thin-film/SSS) appends itself
 *     to `local_ext_tiles` for zero-cost Compact-Indirect full OpenPBR 1.1 evaluation (`0 WG / 0.00 ms`
 *     when no extended-closure pixel is visible).
 */
export function opaqueDeferredLocalLightFastWgsl(
  localShadows: boolean,
  localContactShadows: boolean
): string {
  const directoryDecl = FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!;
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
${DEFERRED_LOCAL_UNPACK_WGSL}
${DEFERRED_LOCAL_DIRECT_CLASSIFICATION_WGSL}
${DEFERRED_LOCAL_BASE_BRDF_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var local_direct_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(5) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;${localShadows ? "\n@group(0) @binding(8) var<storage, read> local_vsm_vis_mask: array<u32>;" : ""}
@group(0) @binding(9) var<storage, read_write> local_ext_tiles: array<u32>;
@group(0) @binding(10) var<storage, read_write> local_ext_indirect: array<atomic<u32>>;
@group(0) @binding(11) var<storage, read> deferred_closure_ctrl: array<u32>;

@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
${directoryDecl}
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${localLightConsumerHelpersWgsl("local_data", "local_light")}${localContactShadows ? `\n@group(1) @binding(${DEFERRED_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}

struct CachedDirectLight {
  pos_dist: vec4f,
  col_rad: vec4f,
  dir_cone: vec4f,
  info: vec4u, // x=kind, y=flags, z=shadow_id, w=bitcast<u32>(penumbraCos)
}

var<workgroup> wg_d_lights: array<CachedDirectLight, 16>;
var<workgroup> wg_d_tuples: array<u32, 16>;
var<workgroup> wg_d_abi_ok_u: u32;
var<workgroup> wg_d_use_lds_u: u32;
var<workgroup> wg_d_cnt_u: u32;
var<workgroup> wg_d_dir_mask_u: u32;
var<workgroup> wg_d_ext_lo: atomic<u32>;
var<workgroup> wg_d_ext_hi: atomic<u32>;
var<workgroup> wg_d_spill_lo: u32;
var<workgroup> wg_d_spill_hi: u32;

fn accumulate_fast_punctual(inc_dir:vec3f,inc_col:vec3f,inc_rad:f32,n:vec3f,v:vec3f,diffuse:vec3f,f0:vec3f,f90:f32,roughness:f32,base_alpha:f32,ms_comp:vec3f,no_v:f32,eon:f32,reflected:ptr<function,ReflectedLight>) {
  var inc:GpuPrimitiveTypeTable;
  inc.direction=inc_dir;inc.color=inc_col;inc.radius=inc_rad;inc.distance=0.0;
  re_direct_base_eon(inc,n,v,diffuse,f0,f90,roughness,base_alpha,ms_comp,no_v,eon,reflected);
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) group_id: vec3u
) {
  let dims = settings.dimensions.xy;
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode != 0u && lighting_mode != 4u) {
    return;
  }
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
    let dm = directional_lights_iteration_mask(&node);
    wg_d_abi_ok_u = select(0u, 1u, ok);
    wg_d_dir_mask_u = dm;
    wg_d_use_lds_u = select(0u, 1u, ok && local_data.mode == 1u && local_data.admitted <= 16u);
    wg_d_cnt_u = select(0u, min(local_data.admitted, 16u), ok);
    atomicStore(&wg_d_ext_lo, 0u);
    atomicStore(&wg_d_ext_hi, 0u);
    var s_lo = 0u;
    var s_hi = 0u;
    let tiles_x = deferred_closure_pool[0u].x;
    if (tiles_x != 0u) {
      let tile_idx = group_id.y * tiles_x + group_id.x;
      if (tile_idx < deferred_closure_ctrl[6u]) {
        let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
        if (deferred_closure_ctrl[st] == 2u) {
          s_lo = deferred_closure_ctrl[st + 1u];
          s_hi = deferred_closure_ctrl[st + 2u];
        }
      }
    }
    wg_d_spill_lo = s_lo;
    wg_d_spill_hi = s_hi;
  }
  let spill_lo = workgroupUniformLoad(&wg_d_spill_lo);
  let spill_hi = workgroupUniformLoad(&wg_d_spill_hi);
  if (spill_lo == 0xffffffffu && spill_hi == 0xffffffffu) {
    return;
  }
  let abi_ok = workgroupUniformLoad(&wg_d_abi_ok_u) != 0u;
  let dir_mask_init = workgroupUniformLoad(&wg_d_dir_mask_u);
  let use_lds = workgroupUniformLoad(&wg_d_use_lds_u) != 0u;
  let lds_cnt = workgroupUniformLoad(&wg_d_cnt_u);

  if (abi_ok && lds_cnt == 0u && dir_mask_init == 0u) {
    if (all(id.xy < dims)) {
      textureStore(local_direct_out, vec2i(id.xy), vec4f(0.0));
    }
    return;
  }

  if (use_lds && lid < lds_cnt) {
    let tuple = local_light_all_tuple(lid);
    wg_d_tuples[lid] = tuple;
    let kind = tuple >> 24u;
    let slot = tuple & 0xffffffu;
    if (kind == 0u) {
      let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      wg_d_lights[lid] = CachedDirectLight(
        vec4f(s.position, s.distance),
        vec4f(s.color, s.radius),
        vec4f(0.0, -1.0, 0.0, -2.0),
        vec4u(0u, s.flags, s.shadow_id, bitcast<u32>(-2.0))
      );
    } else if (kind == 1u) {
      let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      wg_d_lights[lid] = CachedDirectLight(
        vec4f(s.position, s.distance),
        vec4f(s.color, s.radius),
        vec4f(s.direction, s.coneCos),
        vec4u(1u, s.flags, s.shadow_id, bitcast<u32>(s.penumbraCos))
      );
    } else {
      wg_d_lights[lid] = CachedDirectLight(vec4f(0.0), vec4f(0.0), vec4f(0.0), vec4u(2u, 0u, 0u, 0u));
    }
  }
  workgroupBarrier();

  if (all(id.xy < dims)) {
    let pixel = id.xy;
    let tile_bit = ((pixel.y & 7u) << 3u) | (pixel.x & 7u);
    let is_spilled = (spill_lo | spill_hi) != 0u && closure_mask_has_bit(spill_lo, spill_hi, tile_bit);
    var reverse_z = 0.0;
    if (!is_spilled) {
      reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
    }
    if (reverse_z > 0.0 && reverse_z <= 1.0) {
      let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
      if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
        let is_ext = deferred_local_requires_extended(pixel,rt2.y);
        if (is_ext) {
          if (tile_bit < 32u) { atomicOr(&wg_d_ext_lo,1u << tile_bit); }
          else { atomicOr(&wg_d_ext_hi,1u << (tile_bit - 32u)); }
        } else if (!abi_ok) {
          textureStore(local_direct_out, vec2i(pixel), vec4f(65504.0, 65504.0, 65504.0, 0.0));
        } else {
          let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
          let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
          let view_dir = native_safe_normal(settings.camera_position_exposure.xyz - position, mapped_normal);
          let rt0 = textureLoad(deferred_rt0, vec2i(pixel), 0);
          let rt1 = textureLoad(deferred_rt1, vec2i(pixel), 0);
          let diffuse = rt0.rgb * rt0.rgb;
          let f0 = rt1.rgb * rt1.rgb;
          let f90 = deferred_base_f90(rt1.a);
          let roughness = deferred_decode_base_roughness(rt1.a);
          let base_alpha = max(roughness * roughness, 1.0e-4);
          let no_v = saturate(dot(mapped_normal, view_dir));
          let ms_p = clamp(roughness, 0.002, 1.0);
          let ms_p2 = ms_p * ms_p;
          let ms_e = clamp(
            1.0 - ms_p2 * (0.39976 + 0.24150 * no_v + 0.09411 * ms_p + 1.26988 * no_v * ms_p - 0.82848 * no_v * no_v - 0.46991 * ms_p2),
            0.28,
            1.0
          );
          let ms_comp = vec3f(1.0) + f0 * (1.0 / ms_e - 1.0);
          let occ_vis = rt0.a;
          ${localShadows ? "let pi=pixel.y*dims.x+pixel.x;\n          let vsm_mask=vec2u(local_vsm_vis_mask[2u*pi],local_vsm_vis_mask[2u*pi+1u]);\n          let vsm_valid=(local_vsm_vis_mask[2u*dims.x*dims.y+(pi>>2u)]>>((pi&3u)*8u))&255u;\n          var local_pending=false;\n          let has_vsm = lighting_ranges.local_shadow_meta.w > 0u && (rt2.y & "+OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW+"u) != 0u;" : ""}
          let eon = closure_pool_eon_roughness(pixel);
          var total: ReflectedLight;

          var d_mask = dir_mask_init;
          while (d_mask != 0u) {
            let slot = countTrailingZeros(d_mask);
            d_mask &= ~(1u << slot);
            let ds = ${DIRECTIONAL_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
            let di = get_directional_light_info(ds);
            let col = di.color * native_light_visibility(1.0, native_micro_aperture(dot(mapped_normal, di.direction), occ_vis));
            accumulate_fast_punctual(di.direction, col, di.radius, mapped_normal, view_dir, diffuse, f0, f90, roughness, base_alpha, ms_comp, no_v,eon,&total);
          }

          if (use_lds) {
            for (var i = 0u; i < lds_cnt; i++) {
              let ld = wg_d_lights[i];
              let kind = ld.info.x;
              if (kind >= 2u) {
                continue;
              }
              var shadow = 1.0;
              let to_l = ld.pos_dist.xyz - position;
              let dist2 = dot(to_l, to_l);
              let l_dist = ld.pos_dist.w;
              let l_rad = ld.col_rad.w;
              if (l_dist > 0.0 && l_dist < 1.0e18) {
                let bnd = l_rad + l_dist;
                if (dist2 >= bnd * bnd) {
                  continue;
                }
              }
              // Same sender/receiver arithmetic as LightDatabase get_point/spot_light_info.
              let center_d = sqrt(dist2);
              let l_dir = to_l / max(center_d, 1.0e-7);
              if (dot(mapped_normal, l_dir) <= 0.0) {
                continue;
              }
              let inc_rad = l_rad / max(center_d, max(l_rad, 1.0e-2));
              var inc_col: vec3f;
              if (kind == 1u) {
                let ang_cos = dot(l_dir, -ld.dir_cone.xyz);
                let spot_attenuation = light_get_sphere_spot_attenuation(ld.dir_cone.w, bitcast<f32>(ld.info.w), ang_cos, inc_rad);
                if (!(spot_attenuation > 0.0)) { continue; }
                inc_col = ld.col_rad.xyz * spot_attenuation;
                inc_col *= light_sphere_distance_attenuation(center_d, l_rad, l_dist);
              } else {
                inc_col = ld.col_rad.xyz * light_sphere_distance_attenuation(center_d, l_rad, l_dist);
              }
              if (!any(inc_col != vec3f(0.0))) {
                continue;
              }${localShadows ? `
              if (has_vsm && (ld.info.y & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u) {
                if(ld.info.z>=8u||(vsm_valid&(1u<<(ld.info.z&7u)))==0u){local_pending=true;continue;}
                let vw = select(vsm_mask.x, vsm_mask.y, ld.info.z >= 4u);
                let vq = (vw >> ((ld.info.z & 3u) * 8u)) & 0xffu;
                if (vq == 0u) {
                  continue;
                }
                shadow = f32(vq) * (1.0 / 255.0);
              }` : ""}${localContactShadows ? `
              let tuple_c = wg_d_tuples[i];
              let cs_ch = select(select(select(select(-1, 3, tuple_c == lighting_ranges.local_contact_tuples.w), 2, tuple_c == lighting_ranges.local_contact_tuples.z), 1, tuple_c == lighting_ranges.local_contact_tuples.y), 0, tuple_c == lighting_ranges.local_contact_tuples.x);
              if ((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u && cs_ch >= 0 && cs_ch < i32(textureNumLayers(local_contact_shadow_mask))) {
                let cs_dims = vec2i(textureDimensions(local_contact_shadow_mask));
                let cs_coord = clamp(vec2i(pixel) >> vec2u(1u), vec2i(0), cs_dims - vec2i(1));
                shadow = min(shadow, textureLoad(local_contact_shadow_mask, cs_coord, cs_ch, 0).r);
                if (shadow <= 0.0) {
                  continue;
                }
              }` : ""}
              let vis_col = inc_col * native_light_visibility(shadow, native_micro_aperture(dot(mapped_normal, l_dir), occ_vis));
              accumulate_fast_punctual(l_dir, vis_col, inc_rad, mapped_normal, view_dir, diffuse, f0, f90, roughness, base_alpha, ms_comp, no_v,eon,&total);
            }
          } else {
            let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
            var range = LocalLightLookup(0u, 0u);
            if (local_data.mode == 2u) {
              range = final_pixel_receiver_lookup(local_light_cluster(pixel, view_depth, local_parameters));
            }
            let total_local = local_light_receiver_count(range.count);
            for (var i = 0u; i < total_local; i++) {
              let tuple = local_light_receiver_tuple(i, range.offset, range.count);
              let kind = tuple >> 24u;
              if (kind >= 2u) {
                continue;
              }
              let slot = tuple & 0xffffffu;
              var l_flags = 0u;
              var l_shid = 0u;
              var inc: GpuPrimitiveTypeTable;
              if (kind == 0u) {
                let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
                l_flags = s.flags;
                l_shid = s.shadow_id;
                inc = get_point_light_info(s, position);
              } else {
                let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
                l_flags = s.flags;
                l_shid = s.shadow_id;
                inc = get_spot_light_info(s, position);
              }
              if (!any(inc.color != vec3f(0.0)) || dot(mapped_normal, inc.direction) <= 0.0) {
                continue;
              }
              var shadow = 1.0;${localShadows ? `
              if (has_vsm && (l_flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u ) {
                if(l_shid>=8u||(vsm_valid&(1u<<(l_shid&7u)))==0u){local_pending=true;continue;}
                let vw = select(vsm_mask.x, vsm_mask.y, l_shid >= 4u);
                shadow = min(shadow, f32((vw >> ((l_shid & 3u) * 8u)) & 0xffu) * (1.0 / 255.0));
              }` : ""}
              ${localContactShadows ? `
              let cs_ch = select(select(select(select(-1, 3, tuple == lighting_ranges.local_contact_tuples.w), 2, tuple == lighting_ranges.local_contact_tuples.z), 1, tuple == lighting_ranges.local_contact_tuples.y), 0, tuple == lighting_ranges.local_contact_tuples.x);
              if ((rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u && cs_ch >= 0 && cs_ch < i32(textureNumLayers(local_contact_shadow_mask))) {
                let cs_dims=vec2i(textureDimensions(local_contact_shadow_mask));
                let cs_coord=clamp(vec2i(pixel)>>vec2u(1u),vec2i(0),cs_dims-vec2i(1));
                shadow=min(shadow,textureLoad(local_contact_shadow_mask,cs_coord,cs_ch,0).r);
              }` : ""}
              if (shadow <= 0.0) {
                continue;
              }
              let vis_col = inc.color * native_light_visibility(shadow, native_micro_aperture(dot(mapped_normal, inc.direction), occ_vis));
              accumulate_fast_punctual(inc.direction, vis_col, inc.radius, mapped_normal, view_dir, diffuse, f0, f90, roughness, base_alpha, ms_comp, no_v,eon,&total);
            }
          }

          let pre_exp = max(settings.camera_position_exposure.w, 1.0e-6);
          let out_rgb = clamp((total.diffuse+total.specular) * pre_exp, vec3f(0.0), vec3f(65504.0));
          textureStore(local_direct_out, vec2i(pixel), vec4f(out_rgb, ${localShadows ? "select(0.0,-1.0,local_pending)" : "0.0"}));
        }
      }
    }
  }
  workgroupBarrier();
  if (lid == 0u) {
    let ext_lo=atomicLoad(&wg_d_ext_lo);let ext_hi=atomicLoad(&wg_d_ext_hi);
    if ((ext_lo|ext_hi) != 0u) {
      let slot_idx = atomicAdd(&local_ext_indirect[3], 1u);
      let base=slot_idx*3u;
      // A job owns the exact 64-bit receiver set; extension shading never reclassifies.
      if (base+2u < arrayLength(&local_ext_tiles)) {
        local_ext_tiles[base] = (group_id.x & 0xffffu) | ((group_id.y & 0xffffu) << 16u);
        local_ext_tiles[base+1u]=ext_lo;local_ext_tiles[base+2u]=ext_hi;
        // Legal dispatch for full-resolution and high DPI mixed closure tiles.
        atomicMax(&local_ext_indirect[0],min(slot_idx+1u,${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u));
        atomicMax(&local_ext_indirect[1],slot_idx/${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u+1u);
      }
    }
  }
}
`;
}

/** Rect-capable base Direct PSO. Classify each real receiver once and append the
 * exact non-spill extended mask to the existing three-word tile queue. The
 * base shading function cannot reach full closure unpack or re_direct_physical.
 * Unlike a second full-screen invocation, all base work uses this single pass.
 */
export function opaqueDeferredLocalRectFastWgsl(profile: OpaqueDeferredLightingDescriptorProfile): string {
  if (profile.hasRectAreaLights === false || profile.lightingTerms === true) {
    throw new Error("Rect Fast requires ordinary Rect direct profile");
  }
  const src=opaqueDeferredLocalLightWgsl({...profile,lightingTerms:false},true,true);
  const entry="@compute @workgroup_size(8, 8)\nfn main(";
  const begin=src.indexOf(entry);
  const body=src.indexOf("  let lighting_mode = shading_view.lighting_mode;",begin);
  if(begin<0||body<0) throw new Error("Rect Direct base entry anchor missing");
  const tail=src.slice(body).trimEnd();
  if(!tail.endsWith("}"))throw new Error("Rect Direct base tail anchor missing");
  const classifyAnchor="  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));";
  if(tail.split(classifyAnchor).length!==2)throw new Error("Rect Direct receiver anchor missing");
  // Reuse the actual generic entry's finalized local ABI, empty-cluster,
  // depth/frame-tag, projection, pre-exposure and output rules unchanged.
  const classify=tail.slice(0,-1).replaceAll("return;","return false;")
    .replace(classifyAnchor,"  if (deferred_local_requires_extended(pixel,rt2.y)) { return true; }\n"+classifyAnchor);
  return src.slice(0,begin)+/* wgsl */ `
@group(0) @binding(9) var<storage,read_write> local_ext_tiles:array<u32>;
@group(0) @binding(10) var<storage,read_write> local_ext_indirect:array<atomic<u32>>;
var<workgroup> rect_ext_lo:atomic<u32>;
var<workgroup> rect_ext_hi:atomic<u32>;

fn shade_classified_base(pixel:vec2u,wg_id:vec3u,local_id:vec3u)->bool {
  let dims=settings.dimensions.xy;
  if (any(pixel>=dims)) { return false; }
  let tiles_x=deferred_closure_pool[0u].x;
  if tiles_x!=0u {
    let tile_idx=wg_id.y*tiles_x+wg_id.x;
    if tile_idx<deferred_closure_ctrl[6u] {
      let st=${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u+tile_idx*${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
      if deferred_closure_ctrl[st]==2u {
        let tbit=(local_id.y<<3u)|local_id.x;
        // Existing same-frame closure replay is the sole owner of pending pixels.
        if closure_mask_has_bit(deferred_closure_ctrl[st+1u],deferred_closure_ctrl[st+2u],tbit) { return false; }
      }
    }
  }
${classify}
  return false;
}
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id:vec3u,@builtin(workgroup_id) group_id:vec3u,
    @builtin(local_invocation_id) local_id:vec3u,@builtin(local_invocation_index) lid:u32) {
  if lid==0u {atomicStore(&rect_ext_lo,0u);atomicStore(&rect_ext_hi,0u);}
  workgroupBarrier();
  if shade_classified_base(id.xy,group_id,local_id) {
    let bit=(local_id.y<<3u)|local_id.x;
    if bit<32u {atomicOr(&rect_ext_lo,1u<<bit);} else {atomicOr(&rect_ext_hi,1u<<(bit-32u));}
  }
  workgroupBarrier();
  if lid==0u {
    let lo=atomicLoad(&rect_ext_lo);let hi=atomicLoad(&rect_ext_hi);
    if (lo|hi)!=0u {
      let slot_idx=atomicAdd(&local_ext_indirect[3u],1u);
      let base=slot_idx*3u;
      // CPU queue capacity is one entry per screen tile. The only append per
      // tile writes its own complete, disjoint receiver mask.
      if base+2u<arrayLength(&local_ext_tiles) {
        local_ext_tiles[base]=(group_id.x&0xffffu)|((group_id.y&0xffffu)<<16u);
        local_ext_tiles[base+1u]=lo;local_ext_tiles[base+2u]=hi;
        atomicMax(&local_ext_indirect[0u],min(slot_idx+1u,${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u));
        atomicMax(&local_ext_indirect[1u],slot_idx/${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u+1u);
      }
    }
  }
}
`;
}

/**
 * Compact-Indirect Extended-Closure Fallback (0 WG / 0.00 ms when no coat/fuzz/aniso/thin-film/SSS pixel
 * is visible; runs exact full OpenPBR 1.1 `re_direct_physical` only on tiles emitted by Fast pass).
 */
export function opaqueDeferredLocalLightExtWgsl(profile: OpaqueDeferredLightingDescriptorProfile): string {
  const base = opaqueDeferredLocalLightWgsl({ ...profile, lightingTerms: false }, false);
  return base
    .replace(
      "@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;",
      "@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;\n@group(0) @binding(9) var<storage, read> local_ext_tiles: array<u32>;\n@group(0) @binding(10) var<storage, read> local_ext_indirect: array<u32>;"
    )
    .replace(
      "fn main(@builtin(global_invocation_id) id: vec3u) {\n  let dims = settings.dimensions.xy;\n  if (any(id.xy >= dims)) {\n    return;\n  }\n  let pixel = id.xy;",
      `fn main(@builtin(workgroup_id) group_id: vec3u, @builtin(local_invocation_id) local_id: vec3u) {
  let dims = settings.dimensions.xy;
  let job=group_id.y*${SPARSE_CLOSURE_DISPATCH_X_STRIDE}u+group_id.x;
  if (job >= local_ext_indirect[3u] || job*3u+2u >= arrayLength(&local_ext_tiles)) { return; }
  let bit=local_id.y*8u+local_id.x;
  let base=job*3u;
  if (!closure_mask_has_bit(local_ext_tiles[base+1u],local_ext_tiles[base+2u],bit)) { return; }
  let packed_tile = local_ext_tiles[base];
  let pixel = vec2u((packed_tile & 0xffffu) * 8u + local_id.x, (packed_tile >> 16u) * 8u + local_id.y);
  if (any(pixel >= dims)) { return; }`
    );
}

/**
 * M2 Roofline 3-Stage Screen-Space Dilated Compact-Indirect Direct Local VSM:
 *   Stage 1 (`opaqueDeferredLocalVsmClassifyWgsl`, @workgroup_size(8,8), ~28 VGPRs, ZERO cross-tap / PCSS):
 *     Evaluates active lights in 8x8 light-major lockstep with ONLY 1 center HW bilinear compare per pixel.
 *     Writes fast 0/255 visibility into `local_vsm_vis_mask` and a 16-bit per-tile polarity mask
 *     (2 bits per shadow_id 0..7: bit0 = any occluded, bit1 = any lit) into `local_vsm_tile_flags`.
 *   Stage 2 (`opaqueDeferredLocalVsmDilateWgsl`, 1 thread per 8x8 tile, ~0.005 ms):
 *     ORs the 3x3 screen-space tile neighborhood (covers +-8..16 px / +-12..24 shadow texels with ZERO
 *     false slope self-shadowing and ZERO extra VSM reads!), appending only true shadow-edge (tile, sid)
 *     jobs to `local_vsm_penumbra_tiles` and incrementing `local_vsm_indirect[0]` directly.
 *   Stage 3 (`opaqueDeferredLocalVsmRefineWgsl`, @workgroup_size(8,8), Indirect):
 *     1 workgroup = 1 (8x8 tile, single light sid). Calls exact single-source `vsm_sample_local_shadow`
 *     4+4 seamless cross-face PCSS and updates byte `sid` race-free via `atomicAnd` + `atomicOr`.
 */
export function opaqueDeferredLocalVsmClassifyWgsl(): string {
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_WGSL}

// Group 0: Depth + Normal G-Buffer + packed 8x8-bit Local VSM visibility mask + 16-bit tile flags + indirect/tuples
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var<storage, read_write> local_vsm_vis_mask: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> local_vsm_tile_flags: array<u32>;
@group(0) @binding(5) var<storage, read_write> local_vsm_indirect: array<atomic<u32>>;

// Group 1: Local light work + read-only lighting_directory (Turing L1 RO cache) + VSM atlas
@group(1) @binding(0) var<storage, read> node: array<u32>;
@group(1) @binding(1) var<uniform> local_parameters: LocalLightParameters;
${FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!}
@group(1) @binding(3) var<storage, read> local_data: LocalLightData;
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
${localLightConsumerHelpersWgsl()}
${VSM_LOCAL_SAMPLING_WGSL}

// 1.3 KiB workgroup LDS cache: loads <= 8 shadowed lights + SpotLight proj matrices ONCE per 8x8 tile
// (64x fewer LightDatabase / lighting_directory reads, 0 integer div per pixel!).
struct CachedClassifyLight {
  pos_dist: vec4f,     // xyz = position, w = distance
  dir_cone: vec4f,     // xyz = direction, w = coneCos
  rad_near_far_bias: vec4f, // x = radius, y = near_p, z = far_p, w = bias_scale
  info: vec4u,         // x = kind, y = first_face, z = face_count, w = filter_mode
  tuple: u32,
  valid: u32,
  focal_scale_bits: u32,
  penumbra_cos_bits: u32,
}
var<workgroup> wg_c_lights: array<CachedClassifyLight, 8>;
var<workgroup> wg_c_spot_proj: array<mat4x4f, 8>;
var<workgroup> wg_active_mask: atomic<u32>;
var<workgroup> wg_active_u: u32;
var<workgroup> wg_abi_ok_u: u32;
var<workgroup> wg_use_linear_u: u32;
var<workgroup> wg_admitted_u: u32;
var<workgroup> wg_light_tuples: array<atomic<u32>, 8>;
var<workgroup> wg_vis_flags: atomic<u32>;
var<workgroup> wg_max_rad: array<atomic<u32>, 8>;

fn local_vsm_load_proj_mat4(face_index: u32) -> mat4x4f {
  let base = lighting_ranges.local_shadow_meta.z + face_index * LOCAL_VSM_FACE_PROJ_WORDS;
  return mat4x4f(
    vec4f(bitcast<f32>(lighting_directory[base + 0u]), bitcast<f32>(lighting_directory[base + 1u]), bitcast<f32>(lighting_directory[base + 2u]), bitcast<f32>(lighting_directory[base + 3u])),
    vec4f(bitcast<f32>(lighting_directory[base + 4u]), bitcast<f32>(lighting_directory[base + 5u]), bitcast<f32>(lighting_directory[base + 6u]), bitcast<f32>(lighting_directory[base + 7u])),
    vec4f(bitcast<f32>(lighting_directory[base + 8u]), bitcast<f32>(lighting_directory[base + 9u]), bitcast<f32>(lighting_directory[base + 10u]), bitcast<f32>(lighting_directory[base + 11u])),
    vec4f(bitcast<f32>(lighting_directory[base + 12u]), bitcast<f32>(lighting_directory[base + 13u]), bitcast<f32>(lighting_directory[base + 14u]), bitcast<f32>(lighting_directory[base + 15u]))
  );
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lid: u32,
  @builtin(workgroup_id) group_id: vec3u
) {
  let dims = settings.dimensions.xy;
  let tiles_x = (dims.x + 7u) >> 3u;
  let tile_idx = group_id.y * tiles_x + group_id.x;
  let lighting_mode = shading_view.lighting_mode;
  if ((lighting_mode != 0u && lighting_mode != 4u) || lighting_ranges.local_shadow_meta.w == 0u) {
    if (lid == 0u) {
      local_vsm_tile_flags[tile_idx] = 0u;
    }
    return;
  }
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
    let ok = abi_diff == 0u && local_data.admitted != 0u;
    wg_abi_ok_u = select(0u, 1u, ok);
    wg_use_linear_u = select(0u, 1u, ok && local_data.mode == 1u && local_data.admitted <= 16u);
    wg_admitted_u = select(0u, min(local_data.admitted, 16u), ok);
    atomicStore(&wg_active_mask, 0u);
  }
  if (lid < 8u) {
    wg_c_lights[lid].valid = 0u;
  }
  if (workgroupUniformLoad(&wg_abi_ok_u) == 0u) {
    if (lid == 0u) {
      local_vsm_tile_flags[tile_idx] = 0u;
    }
    return;
  }

  let use_linear = workgroupUniformLoad(&wg_use_linear_u) != 0u;
  let admitted_n = workgroupUniformLoad(&wg_admitted_u);
  let face_total = lighting_ranges.local_shadow_meta.w;

  let pixel = id.xy;
  var px_valid = false;
  var position = vec3f(0.0);
  var mapped_normal = vec3f(0.0, 1.0, 0.0);
  var geom_n_vsm = vec3f(0.0, 1.0, 0.0);
  var has_extra_n = false;
  var my_light_mask = 0u;

  if (use_linear) {
    // Fast linear path (<= 16 lights): load each shadowed light ONCE into LDS (64x fewer DB/header/proj loads!).
    if (lid < admitted_n) {
      let tuple = local_light_all_tuple(lid);
      let kind = tuple >> 24u;
      if (kind < 2u) {
        let slot = tuple & 0xffffffu;
        if (kind == 0u) {
          let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
          if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 8u && any(s.color != vec3f(0.0))) {
            let sid = s.shadow_id;
            let h0 = local_vsm_read_header(sid);
            if (h0.info.y > 0u && h0.info.x < face_total) {
              wg_c_lights[sid] = CachedClassifyLight(
                vec4f(s.position, s.distance),
                vec4f(0.0, -1.0, 0.0, -2.0),
                vec4f(s.radius, h0.params.x, h0.params.y, h0.params.w),
                vec4u(0u, h0.info.x, h0.info.y, h0.info.z),
                tuple, 1u, bitcast<u32>(1.0), 0u
              );
              atomicOr(&wg_active_mask, 1u << sid);
            }
          }
        } else {
          let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
          if ((s.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && s.shadow_id < 8u && any(s.color != vec3f(0.0))) {
            let sid = s.shadow_id;
            let h0 = local_vsm_read_header(sid);
            if (h0.info.y > 0u && h0.info.x < face_total) {
              let proj = local_vsm_load_proj_mat4(h0.info.x);
              let fscale = max(length(vec3f(proj[0].x, proj[1].x, proj[2].x)), 1e-4);
              wg_c_spot_proj[sid] = proj;
              wg_c_lights[sid] = CachedClassifyLight(
                vec4f(s.position, s.distance),
                vec4f(s.direction, s.coneCos),
                vec4f(s.radius, h0.params.x, h0.params.y, h0.params.w),
                vec4u(1u, h0.info.x, h0.info.y, h0.info.z),
                tuple, 1u, bitcast<u32>(fscale), bitcast<u32>(s.penumbraCos)
              );
              atomicOr(&wg_active_mask, 1u << sid);
            }
          }
        }
      }
    }
    if (all(pixel < dims)) {
      let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
      if (reverse_z > 0.0 && reverse_z <= 1.0) {
        let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
        if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index) && (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u) {
          px_valid = true;
          position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
          mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
          geom_n_vsm = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
          has_extra_n = (rt2.y & (${OPAQUE_DEFERRED_FLAG_COAT}u | ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u)) != 0u;
        }
      }
    }
  } else {
    // Clustered fallback (when fog forces mode == 2).
    if (all(pixel < dims)) {
      let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
      if (reverse_z > 0.0 && reverse_z <= 1.0) {
        position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
        let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
        var range = LocalLightLookup(0u, 0u);
        if (local_data.mode == 2u) {
          range = final_pixel_receiver_lookup(local_light_cluster(pixel, view_depth, local_parameters));
        }
        let total_local = local_light_receiver_count(range.count);
        if (total_local > 0u) {
          let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
          if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index) && (rt2.y & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u) {
            px_valid = true;
            mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
            geom_n_vsm = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
            has_extra_n = (rt2.y & (${OPAQUE_DEFERRED_FLAG_COAT}u | ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u)) != 0u;
            for (var i = 0u; i < total_local; i++) {
              let tuple = local_light_receiver_tuple(i, range.offset, range.count);
              let kind = tuple >> 24u;
              if (kind >= 2u) {
                continue;
              }
              let slot = tuple & 0xffffffu;
              var light_shadow_id = 8u;
              var light_active = false;
              if (kind == 0u) {
                let source = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
                if ((source.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && source.shadow_id < 8u && any(source.color != vec3f(0.0))) {
                  let to_l = source.position - position;
                  let dist2 = dot(to_l, to_l);
                  let in_range = !(source.distance > 0.0 && source.distance < 1.0e18) || dist2 < (source.radius + source.distance) * (source.radius + source.distance);
                  if (in_range) {
                    let l_dir = to_l * inverseSqrt(max(dist2, 1.0e-12));
                    light_active = has_extra_n || dot(mapped_normal, l_dir) > 0.0;
                    light_shadow_id = source.shadow_id;
                  }
                }
              } else {
                let source = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
                if ((source.flags & ${LIGHT_FLAG_CASTS_SHADOW}u) != 0u && source.shadow_id < 8u && any(source.color != vec3f(0.0))) {
                  let to_l = source.position - position;
                  let dist2 = dot(to_l, to_l);
                  let in_range = !(source.distance > 0.0 && source.distance < 1.0e18) || dist2 < (source.radius + source.distance) * (source.radius + source.distance);
                  if (in_range) {
                    let incident=get_spot_light_info(source,position);
                    light_active=any(incident.color!=vec3f(0.0))&&(has_extra_n||dot(mapped_normal,incident.direction)>0.0);
                    light_shadow_id = source.shadow_id;
                  }
                }
              }
              if (light_active) {
                my_light_mask |= (1u << light_shadow_id);
                atomicStore(&wg_light_tuples[light_shadow_id], tuple);
              }
            }
            if (my_light_mask != 0u) {
              atomicOr(&wg_active_mask, my_light_mask);
            }
          }
        }
      }
    }
  }
  workgroupBarrier();
  if (lid == 0u) {
    wg_active_u = atomicLoad(&wg_active_mask);
  }
  let active_mask = workgroupUniformLoad(&wg_active_u);
  if (active_mask == 0u) {
    if (lid == 0u) {
      local_vsm_tile_flags[tile_idx] = 0u;
    }
    if (px_valid) {
      let pair=vec2u(0xffffffffu);let pi=pixel.y*dims.x+pixel.x;
    atomicStore(&local_vsm_vis_mask[2u*pi],pair.x);
    atomicStore(&local_vsm_vis_mask[2u*pi+1u],pair.y);
    atomicOr(&local_vsm_vis_mask[2u*dims.x*dims.y+(pi>>2u)],(0u&255u)<<((pi&3u)*8u));
    }
    return;
  }

  // Clustered mode: load discovered light descriptors once per tile into wg_c_lights[sid].
  if (!use_linear && lid < 8u && ((active_mask & (1u << lid)) != 0u)) {
    let tuple = atomicLoad(&wg_light_tuples[lid]);
    let kind = tuple >> 24u;
    let slot = tuple & 0xffffffu;
    let h0 = local_vsm_read_header(lid);
    if (kind == 0u) {
      let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      wg_c_lights[lid] = CachedClassifyLight(
        vec4f(s.position, s.distance), vec4f(0.0, -1.0, 0.0, -2.0),
        vec4f(s.radius, h0.params.x, h0.params.y, h0.params.w),
        vec4u(0u, h0.info.x, h0.info.y, h0.info.z), tuple, 1u, bitcast<u32>(1.0), 0u
      );
    } else {
      let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      let proj = local_vsm_load_proj_mat4(h0.info.x);
      let fscale = max(length(vec3f(proj[0].x, proj[1].x, proj[2].x)), 1e-4);
      wg_c_spot_proj[lid] = proj;
      wg_c_lights[lid] = CachedClassifyLight(
        vec4f(s.position, s.distance), vec4f(s.direction, s.coneCos),
        vec4f(s.radius, h0.params.x, h0.params.y, h0.params.w),
        vec4u(1u, h0.info.x, h0.info.y, h0.info.z), tuple, 1u, bitcast<u32>(fscale), bitcast<u32>(s.penumbraCos)
      );
    }
  }
  workgroupBarrier();

  // 1-barrier loop across all active lights (0 per-light workgroupBarriers, 1 projection + 1 cascade resolve!).
  if (lid == 0u) {
    atomicStore(&wg_vis_flags, 0u);
  }
  if (lid < 8u) {
    atomicStore(&wg_max_rad[lid], 1u);
  }
  workgroupBarrier();

  let atlas_inv_size = vec2f(1.0) / max(vec2f(textureDimensions(vsm_atlas_depth)), vec2f(1.0));
  let local_flags = (lighting_ranges.local_shadow_desc.w >> 16u) & 0xffffu;
  let revert_normal_bias = (local_flags & 1u) != 0u;
  let revert_terminator = (local_flags & 8u) != 0u;
  let revert_m2_seam = (local_flags & 16u) != 0u;
  let revert_dilation = (local_flags & 32u) != 0u;
  let revert_pcss_quality = (local_flags & 64u) != 0u;
  if (lid == 0u) {
    atomicStore(&local_vsm_indirect[20u], local_flags);
  }
  let vp = settings.view_projection;
  let p11 = max(length(vec3f(vp[0].y, vp[1].y, vp[2].y)), 0.1);
  let cam_clip_w = select(1.0, max(vp[0].w * position.x + vp[1].w * position.y + vp[2].w * position.z + vp[3].w, 0.05), px_valid);
  let px_size_m = (2.0 * cam_clip_w) / max(p11 * f32(dims.y), 1.0);
  let stride = f32(LOCAL_VSM_SLOT_STRIDE);
  let border = f32(LOCAL_VSM_BORDER);
  let page_size = f32(LOCAL_VSM_PAGE_SIZE);

  var vis_lo = 0xffffffffu;
  var vis_hi = 0xffffffffu;
  var my_tile_flags = 0u;
  var valid_mask=0u;

  for (var sid = 0u; sid < 8u; sid++) {
    if ((active_mask & (1u << sid)) == 0u) {
      continue;
    }
    let lc = wg_c_lights[sid];
    let light_pos = lc.pos_dist.xyz;
    let light_dist = lc.pos_dist.w;
    let light_rad = lc.rad_near_far_bias.x;
    let near_p = lc.rad_near_far_bias.y;
    let far_p = lc.rad_near_far_bias.z;
    let bias_scale = lc.rad_near_far_bias.w;
    let kind = lc.info.x;
    let first_face = lc.info.y;
    let face_count = lc.info.z;
    let filter_mode = lc.info.w;
    let tuple = lc.tuple;

    if (lid == 0u && filter_mode != 0u) {
      atomicStore(&local_vsm_indirect[4u + sid], tuple);
    }

    var want_px = false;
    var px_vis = 1.0;

    if (px_valid) {
      if (use_linear) {
        let to_l = light_pos - position;
        let dist2 = dot(to_l, to_l);
        let in_range = !(light_dist > 0.0 && light_dist < 1.0e18) || dist2 < (light_rad + light_dist) * (light_rad + light_dist);
        if (in_range) {
          let center_distance=sqrt(dist2);
          let l_dir=to_l/max(center_distance,1.0e-7);
          let inc_rad=light_rad/max(center_distance,max(light_rad,1.0e-2));
          let cone_ok=kind==0u||light_get_sphere_spot_attenuation(lc.dir_cone.w,bitcast<f32>(lc.penumbra_cos_bits),dot(l_dir,-lc.dir_cone.xyz),inc_rad)>0.0;
          want_px=cone_ok&&(has_extra_n||dot(mapped_normal,l_dir)>0.0);
        }
      } else {
        want_px = (my_light_mask & (1u << sid)) != 0u;
      }
    }

    if (want_px) {
      // Qualification follows the physical receiver and current demand, including each evaluated tap.
      let qv=vsm_sample_local_shadow_qualified(sid,light_pos,position,geom_n_vsm,mapped_normal,vec2f(pixel)+vec2f(0.5),false,
          local_vsm_primary_world_pixel(position,settings.camera_position_exposure.xyz));
      px_vis=qv.visibility;
      // The typed sampler already proves every actual tap; conservative proposal
      // envelope rejection is not a valid reason to discard this evaluated result.
      let qualified=qv.valid;
      if (qualified) {valid_mask|=1u<<sid;}
      if (filter_mode!=0u) {
        let pf=select(0u,1u,px_vis<0.999)|select(0u,2u,px_vis>0.001);
        my_tile_flags|=select(3u,pf,qualified)<<(sid*2u);
        let dist=max(length(position-light_pos),1.0e-4);
        let approx_texel=(2.0*dist/max(bitcast<f32>(lc.focal_scale_bits),1.0e-4))/f32(LOCAL_VSM_VIRTUAL_RESOLUTION);
        let max_pen_w=select(2.5*approx_texel,min(light_rad*2.5,56.0*approx_texel),filter_mode==2u);
        if (!revert_dilation) {atomicMax(&wg_max_rad[sid],clamp(u32(ceil(max_pen_w/max(px_size_m*8.0,1.0e-4)))+1u,1u,10u));}
      }
    }

    if (want_px) {
      // Visibility keeps all 256 values; validity is independent of its numerical value.
      let q_scale=255.0;
      let q = u32(clamp(px_vis, 0.0, 1.0) * q_scale + 0.5);
      let shift = (sid & 3u) * 8u;
      let mask = ~(0xffu << shift);
      if (sid < 4u) {
        vis_lo = (vis_lo & mask) | (q << shift);
      } else {
        vis_hi = (vis_hi & mask) | (q << shift);
      }
    }
  }

  if (my_tile_flags != 0u) {
    atomicOr(&wg_vis_flags, my_tile_flags);
  }
  workgroupBarrier();
  if (lid == 0u) {
    local_vsm_tile_flags[tile_idx] = atomicLoad(&wg_vis_flags);
  }
  if (lid < 8u && ((active_mask & (1u << lid)) != 0u)) {
    // Only tiles that actually contain shadow pixels commit their screen-space penumbra radius:
    // prevents close-up fully-lit foreground pixels from inflating distant shadows across the whole screen.
    let vis_flags_u = atomicLoad(&wg_vis_flags);
    let rad = atomicLoad(&wg_max_rad[lid]);
    if (rad > 0u && (((vis_flags_u >> (lid * 2u)) & 1u) != 0u)) {
      atomicMax(&local_vsm_indirect[12u + lid], rad);
    }
  }
  if (px_valid) {
    let pair=vec2u(vis_lo,vis_hi);let pi=pixel.y*dims.x+pixel.x;
    atomicStore(&local_vsm_vis_mask[2u*pi],pair.x);
    atomicStore(&local_vsm_vis_mask[2u*pi+1u],pair.y);
    atomicOr(&local_vsm_vis_mask[2u*dims.x*dims.y+(pi>>2u)],(valid_mask&255u)<<((pi&3u)*8u));
  }
}
`;
}

export function opaqueDeferredLocalVsmDilateHWgsl(): string {
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var<storage, read> local_vsm_tile_flags: array<u32>;
@group(0) @binding(2) var<storage, read_write> local_vsm_tile_flags_h: array<u32>;
@group(0) @binding(3) var<storage, read> local_vsm_indirect: array<u32>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  let tiles_x = (dims.x + 7u) >> 3u;
  let tiles_y = (dims.y + 7u) >> 3u;
  if (id.x >= tiles_x || id.y >= tiles_y) {
    return;
  }
  let row = id.y * tiles_x;
  let tx_i = i32(id.x);
  let max_tx = i32(tiles_x) - 1;
  let local_flags = local_vsm_indirect[20u];
  let revert_dilation = (local_flags & 32u) != 0u;
  var out_flags = local_vsm_tile_flags[row + id.x];
  for (var sid = 0u; sid < 8u; sid++) {
    let rad_raw = local_vsm_indirect[12u + sid];
    if (rad_raw == 0u) {
      continue;
    }
    let rad = i32(select(clamp(rad_raw, 1u, 10u), 1u, revert_dilation));
    let shift = sid * 2u;
    var bits = (out_flags >> shift) & 3u;
    if (bits == 3u) {
      continue;
    }
    let x0 = max(tx_i - rad, 0);
    let x1 = min(tx_i + rad, max_tx);
    for (var nx = x0; nx <= x1; nx++) {
      bits |= (local_vsm_tile_flags[row + u32(nx)] >> shift) & 3u;
      if (bits == 3u) {
        break;
      }
    }
    out_flags |= (bits << shift);
  }
  local_vsm_tile_flags_h[row + id.x] = out_flags;
}
`;
}

export function opaqueDeferredLocalVsmDilateWgsl(): string {
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}

@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var<storage, read> local_vsm_tile_flags: array<u32>;
@group(0) @binding(2) var<storage, read> local_vsm_tile_flags_h: array<u32>;
@group(0) @binding(3) var<storage, read_write> local_vsm_penumbra_tiles: array<vec2u>;
@group(0) @binding(4) var<storage, read_write> local_vsm_tile_penumbra_mask: array<u32>;
@group(0) @binding(5) var<storage, read_write> local_vsm_indirect: array<atomic<u32>>;

@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = settings.dimensions.xy;
  let tiles_x = (dims.x + 7u) >> 3u;
  let tiles_y = (dims.y + 7u) >> 3u;
  if (id.x >= tiles_x || id.y >= tiles_y) {
    return;
  }
  let tile_idx = id.y * tiles_x + id.x;
  let center_flags = local_vsm_tile_flags[tile_idx];
  if (center_flags == 0u) {
    local_vsm_tile_penumbra_mask[tile_idx] = 0u;
    return;
  }
  let ty_i = i32(id.y);
  let max_ty = i32(tiles_y) - 1;
  let local_flags = atomicLoad(&local_vsm_indirect[20u]);
  let revert_dilation = (local_flags & 32u) != 0u;
  let revert_pcss_quality = (local_flags & 64u) != 0u;
  let max_jobs = arrayLength(&local_vsm_penumbra_tiles);
  let tile_xy_bits = (id.x & 0x1ffu) | ((id.y & 0x1ffu) << 9u);
  var pmask = 0u;
  for (var sid = 0u; sid < 8u; sid++) {
    let shift = sid * 2u;
    let cf = (center_flags >> shift) & 3u;
    if (cf == 0u) {
      continue;
    }
    let rad_raw = atomicLoad(&local_vsm_indirect[12u + sid]);
    let rad = i32(select(clamp(max(rad_raw, 1u), 1u, 10u), 1u, revert_dilation));
    var bits = (local_vsm_tile_flags_h[tile_idx] >> shift) & 3u;
    if (bits != 3u) {
      let y0 = max(ty_i - rad, 0);
      let y1 = min(ty_i + rad, max_ty);
      for (var ny = y0; ny <= y1; ny++) {
        bits |= (local_vsm_tile_flags_h[u32(ny) * tiles_x + id.x] >> shift) & 3u;
        if (bits == 3u) {
          break;
        }
      }
    }
    if (bits == 3u) {
      pmask |= (1u << sid);
      let tuple = atomicLoad(&local_vsm_indirect[4u + sid]);
      let slot_idx = atomicAdd(&local_vsm_indirect[0], 1u);
      if (slot_idx < max_jobs) {
        let wide_bit = select(0u, 1u << 21u, !revert_pcss_quality && rad >= 3);
        let pcss_flag_bit = select(1u << 22u, 0u, revert_pcss_quality);
        local_vsm_penumbra_tiles[slot_idx] = vec2u(tile_xy_bits | (sid << 18u) | wide_bit | pcss_flag_bit, tuple);
      }
    }
  }
  local_vsm_tile_penumbra_mask[tile_idx] = pmask;
}
`;
}

export function opaqueDeferredLocalVsmDenoiseWgsl(): string {
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}

// Stage 4 (M2f): Active-tile depth+normal-guided LDS bilateral filter over Local VSM visibility mask.
// Runs inside the same compute pass (Scope 344) right after Refine:
//   - Non-penumbra tiles (~75% of screen): 1-instruction vec2u passthrough copy (0 texture reads, 0 barriers!).
//   - Penumbra tiles: 12x12 LDS patch (2.3 KiB), deterministic radius from physical light tile_rad
//     (3x3 for tile_rad <= 2, 5x5 for tile_rad >= 3), strict geometric-normal & linear-depth crease guard.
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var<storage, read> local_vsm_vis_raw: array<u32>;
@group(0) @binding(4) var<storage, read_write> local_vsm_vis_out: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read> local_vsm_tile_penumbra_mask: array<u32>;
@group(0) @binding(6) var<storage, read> local_vsm_indirect: array<u32>;

var<workgroup> wg_dn_pmask: u32;
var<workgroup> wg_dn_m2f: u32;
var<workgroup> wg_dn_z: array<f32, 144>;
var<workgroup> wg_dn_n: array<u32, 144>;
var<workgroup> wg_dn_lo: array<u32, 144>;
var<workgroup> wg_dn_hi: array<u32, 144>;
var<workgroup> wg_dn_valid: array<u32,144>;
fn local_vis_raw_pair(pi:u32)->vec2u{return vec2u(local_vsm_vis_raw[2u*pi],local_vsm_vis_raw[2u*pi+1u]);}
fn local_vis_raw_valid(pi:u32,np:u32)->u32{return (local_vsm_vis_raw[2u*np+(pi>>2u)]>>((pi&3u)*8u))&255u;}
fn local_vis_write(pi:u32,np:u32,v:vec2u,valid:u32){atomicStore(&local_vsm_vis_out[2u*pi],v.x);atomicStore(&local_vsm_vis_out[2u*pi+1u],v.y);atomicOr(&local_vsm_vis_out[2u*np+(pi>>2u)],(valid&255u)<<((pi&3u)*8u));}

fn local_vsm_remap_254_u32(w: u32) -> u32 {
  let b0 = w & 0xffu;
  let b1 = (w >> 8u) & 0xffu;
  let b2 = (w >> 16u) & 0xffu;
  let b3 = (w >> 24u) & 0xffu;
  return select(b0, 255u, b0 >= 254u) |
    (select(b1, 255u, b1 >= 254u) << 8u) |
    (select(b2, 255u, b2 >= 254u) << 16u) |
    (select(b3, 255u, b3 >= 254u) << 24u);
}

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let tiles_x = (dims.x + 7u) >> 3u;
  if (lid == 0u) {
    let local_flags = local_vsm_indirect[20u];
    let revert_pcss = (local_flags & 64u) != 0u;
    let raw_pmask = local_vsm_tile_penumbra_mask[wg_id.y * tiles_x + wg_id.x];
    wg_dn_pmask = select(raw_pmask, 0u, revert_pcss);
    wg_dn_m2f = select(1u, 0u, revert_pcss);
  }
  let pmask = workgroupUniformLoad(&wg_dn_pmask);
  let m2f_active = workgroupUniformLoad(&wg_dn_m2f) != 0u;
  let pixel = wg_id.xy * 8u + local_id.xy;
  let in_bounds = all(pixel < dims);
  if (pmask == 0u) {
    if (in_bounds) {
      let px_idx = pixel.y * dims.x + pixel.x;
      let raw_v=local_vis_raw_pair(px_idx);
      local_vis_write(px_idx,dims.x*dims.y,select(
        raw_v,
        raw_v,
        m2f_active
      ),local_vis_raw_valid(px_idx,dims.x*dims.y));
    }
    return;
  }

  let dims_i = vec2i(dims);
  let max_px = max(dims_i - vec2i(1), vec2i(0));
  let base_px = vec2i(wg_id.xy * 8u) - vec2i(2, 2);
  let inv_w2 = settings.inverse_view_projection[2].w;
  let inv_w3 = settings.inverse_view_projection[3].w;

  for (var i = lid; i < 144u; i += 64u) {
    let lx = i32(i % 12u);
    let ly = i32(i / 12u);
    let sp = clamp(base_px + vec2i(lx, ly), vec2i(0), max_px);
    let rz = textureLoad(scene_depth, sp, 0);
    if (rz > 0.0 && rz <= 1.0) {
      wg_dn_z[i] = 1.0 / max(inv_w2 * rz + inv_w3, 1.0e-7);
      let rt2_y = textureLoad(deferred_rt2, sp, 0).y;
      wg_dn_n[i] = (rt2_y >> 8u) & 0xffffu;
      let pi=u32(sp.y)*dims.x+u32(sp.x);
      let v=local_vis_raw_pair(pi);
      wg_dn_valid[i]=local_vis_raw_valid(pi,dims.x*dims.y);
      wg_dn_lo[i] = v.x;
      wg_dn_hi[i] = v.y;
    } else {
      wg_dn_z[i] = -1.0;
      wg_dn_n[i] = 0u;
      wg_dn_lo[i] = 0xffffffffu;
      wg_dn_hi[i] = 0xffffffffu;
      wg_dn_valid[i]=0u;
    }
  }
  workgroupBarrier();

  if (!in_bounds) {
    return;
  }
  let px_idx = pixel.y * dims.x + pixel.x;
  let cx = i32(local_id.x) + 2;
  let cy = i32(local_id.y) + 2;
  let cidx = u32(cy * 12 + cx);
  let cz = wg_dn_z[cidx];
  var out_lo=wg_dn_lo[cidx];
  var out_hi=wg_dn_hi[cidx];
  if (!(cz > 0.0)) {
    local_vis_write(px_idx,dims.x*dims.y,vec2u(out_lo,out_hi),wg_dn_valid[cidx]);
    return;
  }

  let cn = deferred_unpack_oct8(wg_dn_n[cidx]);
  let inv_z_tol = 1.0 / max(0.03, 0.025 * cz);
  let w5 = array<f32, 5>(0.25, 0.68, 1.0, 0.68, 0.25);
  let w3 = array<f32, 3>(0.50, 1.0, 0.50);
  let out_scale=1.0;

  for (var sid = 0u; sid < 8u; sid++) {
    if ((pmask & (1u << sid)) == 0u || (wg_dn_valid[cidx]&(1u<<sid))==0u) {
      continue;
    }
    let rad_tiles = local_vsm_indirect[12u + sid];
    let use_5x5 = rad_tiles >= 3u;
    let r = select(1, 2, use_5x5);
    let shift = (sid & 3u) * 8u;
    let is_hi = sid >= 4u;
    let c_raw = (select(wg_dn_lo[cidx], wg_dn_hi[cidx], is_hi) >> shift) & 0xffu;
    let c_is_hole=false;
    var acc = select(f32(c_raw), 0.0, c_is_hole);
    var wsum = select(1.0, 0.0, c_is_hole);

    for (var dy = -r; dy <= r; dy++) {
      let wy = select(w3[u32(clamp(dy + 1, 0, 2))], w5[u32(clamp(dy + 2, 0, 4))], use_5x5);
      let row_off = u32((cy + dy) * 12);
      for (var dx = -r; dx <= r; dx++) {
        if (dx == 0 && dy == 0) {
          continue;
        }
        let nidx = row_off + u32(cx + dx);
        if ((wg_dn_valid[nidx]&(1u<<sid))==0u) {continue;}
        let nw = select(wg_dn_lo[nidx], wg_dn_hi[nidx], is_hi);
        let nb = (nw >> shift) & 0xffu;

        let nz = wg_dn_z[nidx];
        if (!(nz > 0.0)) {
          continue;
        }
        let dz = abs(nz - cz) * inv_z_tol;
        if (dz > select(2.2, 4.0, c_is_hole)) {
          continue;
        }
        let nn = deferred_unpack_oct8(wg_dn_n[nidx]);
        let nd = dot(cn, nn);
        if (nd < select(0.85, 0.55, c_is_hole)) {
          continue;
        }
        let wx = select(w3[u32(clamp(dx + 1, 0, 2))], w5[u32(clamp(dx + 2, 0, 4))], use_5x5);
        let nd2 = nd * nd;
        let w = (wx * wy) * (nd2 * nd2) / (1.0 + dz * dz * 1.5);
        acc += f32(nb) * w;
        wsum += w;
      }
    }
    let q = select(
      u32(clamp((acc / max(wsum, 1.0e-5)) * out_scale + 0.5, 0.0, 255.0)),
      255u,
      wsum <= 1.0e-5
    );
    let mask = ~(0xffu << shift);
    if (!is_hi) {
      out_lo = (out_lo & mask) | (q << shift);
    } else {
      out_hi = (out_hi & mask) | (q << shift);
    }
  }
  local_vis_write(px_idx,dims.x*dims.y,vec2u(out_lo,out_hi),wg_dn_valid[cidx]);
}
`;
}

export function opaqueDeferredLocalVsmRefineWgsl(): string {
  return /* wgsl */ `
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_OCT_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${LOCAL_LIGHT_TYPES_WGSL}
${LIGHT_DATABASE_READ_WGSL}

// Group 0: Depth + Normal G-Buffer + atomic 8x8-bit Local VSM visibility mask + compact penumbra jobs
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var scene_depth: texture_depth_2d;
@group(0) @binding(2) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(3) var<storage, read_write> local_vsm_vis_mask: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read> local_vsm_penumbra_tiles: array<vec2u>;

// Group 1: Light DB + read-only lighting_directory (Turing L1 RO cache) + VSM atlas (0 PBR VGPRs!)
@group(1) @binding(0) var<storage, read> node: array<u32>;
${FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
${VSM_LOCAL_SAMPLING_WGSL}

var<workgroup> wg_ref_pos_dist: vec4f;
var<workgroup> wg_ref_dir_cone: vec4f;
var<workgroup> wg_ref_rad_kind: vec3u;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  let job = local_vsm_penumbra_tiles[group_id.x];
  let tile_x = job.x & 0x1ffu;
  let tile_y = (job.x >> 9u) & 0x1ffu;
  let sid = (job.x >> 18u) & 7u;
  let is_wide = (job.x & (1u << 21u)) != 0u;
  let m2f_quant = (job.x & (1u << 22u)) != 0u;
  let tuple = job.y;
  if (lid == 0u) {
    let kind = tuple >> 24u;
    let slot = tuple & 0xffffffu;
    if (kind == 0u) {
      let s = ${POINT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      wg_ref_pos_dist = vec4f(s.position, s.distance);
      wg_ref_dir_cone = vec4f(0.0, -1.0, 0.0, -2.0);
      wg_ref_rad_kind = vec3u(bitcast<u32>(s.radius), 0u,0u);
    } else {
      let s = ${SPOT_LIGHT_DESCRIPTOR.marshalling_method_read}(&node, slot);
      wg_ref_pos_dist = vec4f(s.position, s.distance);
      wg_ref_dir_cone = vec4f(s.direction, s.coneCos);
      wg_ref_rad_kind = vec3u(bitcast<u32>(s.radius), 1u,bitcast<u32>(s.penumbraCos));
    }
  }
  workgroupBarrier();

  // Each receiver must own an independently qualified center sample.
  let lx=local_id.x;
  let ly=local_id.y;
  let pixel = vec2u(tile_x * 8u + lx, tile_y * 8u + ly);
  if (any(pixel >= dims)) {
    return;
  }
  let shift = (sid & 3u) * 8u;
  let word_idx = (pixel.y * dims.x + pixel.x) * 2u + (sid >> 2u);
  let reverse_z = textureLoad(scene_depth, vec2i(pixel), 0);
  if (!(reverse_z > 0.0 && reverse_z <= 1.0)) {
    return;
  }
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  if (!deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
    return;
  }

  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  let mapped_normal = deferred_oct_decode(unpack2x16snorm(rt2.x));
  let geom_n_vsm = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
  let has_extra_n = (rt2.y & (${OPAQUE_DEFERRED_FLAG_COAT}u | ${OPAQUE_DEFERRED_FLAG_TRANSLUCENT}u)) != 0u;

  let light_pos = wg_ref_pos_dist.xyz;
  let light_dist = wg_ref_pos_dist.w;
  let light_rad = bitcast<f32>(wg_ref_rad_kind.x);
  let kind = wg_ref_rad_kind.y;
  let to_l = light_pos - position;
  let dist2 = dot(to_l, to_l);
  var light_active = false;
  let in_range = !(light_dist > 0.0 && light_dist < 1.0e18) || dist2 < (light_rad + light_dist) * (light_rad + light_dist);
  if (in_range) {
    let center_distance=sqrt(dist2);
    let l_dir=to_l/max(center_distance,1.0e-7);
    let inc_rad=light_rad/max(center_distance,max(light_rad,1.0e-2));
    let in_cone=kind==0u||light_get_sphere_spot_attenuation(wg_ref_dir_cone.w,bitcast<f32>(wg_ref_rad_kind.z),dot(l_dir,-wg_ref_dir_cone.xyz),inc_rad)>0.0;
    light_active=in_cone&&(has_extra_n||dot(mapped_normal,l_dir)>0.0);
  }

  if (!light_active) {return;}
  let qv=vsm_sample_local_shadow_qualified(sid,light_pos,position,geom_n_vsm,mapped_normal,vec2f(pixel)+vec2f(0.5),false,local_vsm_primary_world_pixel(position,settings.camera_position_exposure.xyz));
  let pi=pixel.y*dims.x+pixel.x;
  let vi=2u*dims.x*dims.y+(pi>>2u);
  let vb=1u<<(((pi&3u)*8u)+sid);
  if(!qv.valid){atomicAnd(&local_vsm_vis_mask[vi],~vb);return;}
  atomicOr(&local_vsm_vis_mask[vi],vb);
  let vis=qv.visibility;
  let q_scale=255.0;
  let q = u32(clamp(vis, 0.0, 1.0) * q_scale + 0.5);
  atomicAnd(&local_vsm_vis_mask[word_idx], ~(0xffu << shift));
  atomicOr(&local_vsm_vis_mask[word_idx], q << shift);
}
`;
}

export const opaqueDeferredLocalVsmMaskWgsl = opaqueDeferredLocalVsmRefineWgsl;

/**
 * Design §4.2 Contingency (activated on Turing after measured +2.575 ms Pass 2B VGPR spill):
 * Ultra-lean, zero-V5-decode Sun Shadow Pass (`rgba8unorm`, 4 B/px, 0 B / 0.00 ms when Sun VSM
 * is off). Reads ONLY G-Buffer Layer 0 (`geometry_normal`, `receives_shadow`, `frame_tag`) and
 * `scene_depth` to evaluate Castano 13-tap Sun VSM at full Turing occupancy
 * (< 32 VGPRs), isolating Pass 2B from VSM register pressure while preserving lossless VSM debug.
 */
export function opaqueDeferredSunShadowWgsl(
  vsmFilter: "point" | "stable-pcf" | "soft-pcss"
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
  if ((direct_enabled || vsm_constants.identity.z == 1u) && receives_shadow) {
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
      sun_shadow = vsm_sample_qualified_directional(position, -sun_face, incident, pixel).visibility;
    } else {
      let sun_term_gap = max(dot(shading_normal, incident.direction) - sun_ndl_g, 0.0);
      let sun_bias_n_raw = mix(sun_face, shading_normal, saturate(sun_term_gap * 2.5) * 0.5);
      let sun_bias_n = select(sun_face, normalize(sun_bias_n_raw), dot(sun_bias_n_raw, sun_bias_n_raw) > 1e-6);
      sun_shadow = vsm_sample_qualified_directional(position, sun_bias_n, incident, pixel).visibility;
      if (!vsm_debug_mode && !is_translucent && sun_ndl_g < 0.06) {
        sun_shadow *= smoothstep(-sun_back_tol, max(sun_back_tol * 0.5, 0.03), sun_ndl_g);
      }
    }
  }
  if (vsm_debug_mode) {
    let dbg = select(vec3f(1.0,0.0,1.0),clamp(vsm_debug_color(position, receives_shadow, sun_shadow), vec3f(0.0), vec3f(1.0)),sun_shadow>=0.0);
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(dbg, 1.0));
  } else {
    textureStore(sun_shadow_out, vec2i(pixel), vec4f(saturate(sun_shadow), 0.0, 0.0, select(0.25,0.0,sun_shadow>=0.0)));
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
  unqualified:1<<28,
  /** status value when no VSM query ran (not a receiver, VSM inactive, or invalid pixel). */
  statusNotQueried: 7,
  /** selected-level value when the distance selector returned VSM_INVALID_SLOT. */
  selectedInvalid: 0xff
});

/**
 * Diagnostic decomposition of the sun-shadow mask (devtools capture only, never in a production frame).
 * Derived textually from `opaqueDeferredSunShadowWgsl` so declarations, VSM directory and filter code are the
 * production bytes; only the output binding and the entry point differ. Per pixel, vec4u:
 *   x = bitcast f32: production-filtered VSM visibility (vsm_sample_directional)
 *   y = bitcast f32: unfiltered visibility = what production computes with filterMode "point" (single nearest
 *       texel per endpoint, same query/reference/bias, same clip-transition blend)
 *   z = bitcast f32: reserved auxiliary shadow multiplier (1.0)
 *   w = SUN_SHADOW_PROBE_FLAGS word (query status, used level/mip, distance-selected level, flags)
 * Contract: x reproduces the VSM production mask for evaluated receivers (outside VSM debug views).
 */
export function opaqueDeferredSunShadowProbeWgsl(
  vsmFilter: "point" | "stable-pcf" | "soft-pcss"
): string {
  const production = opaqueDeferredSunShadowWgsl(vsmFilter);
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
    vis_filtered = vsm_sample_qualified_directional(position, sun_face, incident, pixel).visibility;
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
  let aux_vis = 1.0;
  var flags = (query_status & ${F.statusMask}u) |
    ((used_level & ${F.levelMask}u) << ${F.levelShift}u) |
    ((used_mip & ${F.mipMask}u) << ${F.mipShift}u) |
    ((selected_level & ${F.selectedMask}u) << ${F.selectedShift}u) |
    ${F.evaluated >>> 0}u;
  if (receives_shadow) { flags = flags | ${F.receivesShadow >>> 0}u; }
  if (vsm_active) { flags = flags | ${F.vsmActive >>> 0}u; }
  if (blended) { flags = flags | ${F.transitionBlend >>> 0}u; }
  if vis_filtered<0.0 {flags|=${F.unqualified>>>0}u;}
  probe_out[out_index] = vec4u(bitcast<u32>(vis_filtered), bitcast<u32>(vis_unfiltered), bitcast<u32>(aux_vis), flags);
}
`;
}

/**
 * V2-W2 (W2-A, Scope 372): Half-Resolution GI Pre-Resolve Pass (`ceil(W/2) x ceil(H/2)`).
 * Evicts `native_gi_sample` (4-tap + 9-tap `ring9` warp divergence) and 17-VGPR `NativeGiProbe` SH-L1
 * Geomerics evaluation out of full-res Pass 2B into an ultra-lean ~32-VGPR half-res pass (1/4 pixels,
 * hardware `f16` SH-L1), writing albedo-free diffuse & specular GI irradiance + bilateral guide meta.
 */
/** Half-res receiver gather shares immutable actual 241 records once per
 * logical 8x8 consumer workgroup. The original weighted C0/C1 reconstruction
 * remains exactly the same; only its texture reads change. */
function halfGiReceiverResolvedGatherWgsl(source:string):string {
  if (!source.includes("fn native_gi_sample(")) return source;
  // One exact logical address per C0/C1 tap. Keep all physical pruning,
  // weights and arithmetic (including raw1 before raw0) in the original gather.
  const replacements=[
    ["let logical = select(textureDimensions(native_gi_meta),(settings.dimensions.xy+vec2u(1u))/2u,gi_receiver_is_atlas(native_gi_sh0,native_gi_meta));","let receiverIsAtlas=gi_receiver_is_atlas(native_gi_sh0,native_gi_meta);\n  let receiverResolveOnce=receiverIsAtlas&&(gi_px_params.prevGrid.w&32u)==0u;\n  let logical=select(textureDimensions(native_gi_meta),(settings.dimensions.xy+vec2u(1u))/2u,receiverIsAtlas);",1],
    ["let probe_meta = gi_receiver_load_meta(native_gi_sh0,native_gi_meta,logical,at);","let receiverAddress = gi_receiver_address(native_gi_sh0,native_gi_meta,logical,at);\n    let probe_meta = half_gi_receiver_meta(receiverAddress);",1],
    ["let pm = gi_receiver_load_meta(native_gi_sh0,native_gi_meta,logical,at);","let receiverAddress = gi_receiver_address(native_gi_sh0,native_gi_meta,logical,at);\n      let pm = half_gi_receiver_meta(receiverAddress);",1],
    ["gi_receiver_load_sh1(native_gi_sh0,native_gi_sh1,native_gi_meta,logical,at)","half_gi_receiver_sh1(logical,at,receiverAddress,receiverResolveOnce)",3],
    ["gi_receiver_load_sh0(native_gi_sh0,native_gi_meta,logical,at)","half_gi_receiver_sh0(logical,at,receiverAddress,receiverResolveOnce)",3],
  ] as const;
  for(const [before,after,count] of replacements){
    if(source.split(before).length-1!==count)throw new Error("GI receiver gather source contract changed: "+before);
    source=source.replaceAll(before,after);
  }
  return source;
}

const HALF_GI_RECEIVER_RESOLVED_WGSL=/* wgsl */ `
fn half_gi_receiver_meta(addr:vec2u)->vec4f{
  if addr.x==0u {return vec4f(0.0,0.0,1.0,-1.0);}
  if addr.x==2u {return vec4f(0.0,0.0,1.0,-2.0);}
  if addr.x==3u {return vec4f(0.0);}
  return textureLoad(native_gi_meta,gi_receiver_coord(addr.y,textureDimensions(native_gi_meta).x),0);
}
fn half_gi_receiver_sh1(logical:vec2u,at:vec2i,addr:vec2u,resolveOnce:bool)->vec4u{
  if !resolveOnce {
    return gi_receiver_load_sh1(native_gi_sh0,native_gi_sh1,native_gi_meta,logical,at);
  }
  if addr.x!=1u{return vec4u(0u);}
  return textureLoad(native_gi_sh1,gi_receiver_coord(addr.y,textureDimensions(native_gi_sh1).x),0);
}
fn half_gi_receiver_sh0(logical:vec2u,at:vec2i,addr:vec2u,resolveOnce:bool)->vec4u{
  if !resolveOnce {
    return gi_receiver_load_sh0(native_gi_sh0,native_gi_meta,logical,at);
  }
  if addr.x!=1u{return vec4u(0u);}
  return textureLoad(native_gi_sh0,gi_receiver_coord(addr.y+gi_receiver_directory_texels(logical),textureDimensions(native_gi_sh0).x),0);
}
// The current-only spill owner has the status and provenance in the same
// directory word. Never decode the address and then reload that same word.
fn half_gi_receiver_spill_info(logical:vec2u,at:vec2u)->vec2u{
  if (gi_px_params.prevGrid.w&32u)!=0u{return gi_receiver_spill_info(native_gi_sh0,native_gi_meta,logical,at);}
  if !gi_receiver_is_atlas(native_gi_sh0,native_gi_meta)||any(at>=logical){return vec2u(0u);}
  let child=(at.x&1u)+2u*(at.y&1u);
  if child==0u{return vec2u(0u);}
  let p=at>>vec2u(1u);let grid=gi_receiver_parent_grid(logical);
  let word=textureLoad(native_gi_sh0,gi_receiver_coord(p.y*((grid.x+3u)/4u)+p.x/4u,textureDimensions(native_gi_sh0).x),0)[p.x&3u];
  if ((word>>(17u+2u*(child-1u)))&3u)!=2u{return vec2u(0u);}
  return vec2u(1u,(word>>(23u+(child-1u)*3u))&7u);
}
// R5.07 compact receiver execution order only. Four aligned parent rows
// cover the exact 8x8 logical footprint; no extra global queue or output.
// Grouping actual spill owners can delete complete physical wave work rather
// than leave every mixed wave executing the dead ordinary representative path.
var<workgroup> half_receiver_parent_words:array<vec4u,4>;
var<workgroup> half_receiver_spill_rows:array<u32,4>;
struct HalfGiReceiverLane {at:vec2u,spillInfo:vec2u,permuted:bool,groupHasSpills:bool}
fn half_gi_select_receiver_bit(bits:u32,rankIn:u32)->u32{
  var mask=bits;var rank=rankIn;var index=0u;
  for(var span=16u;span>0u;span>>=1u){
    let n=countOneBits(mask&((1u<<span)-1u));
    let skip=select(0u,span,rank>=n);
    rank-=select(0u,n,skip!=0u);mask>>=skip;index+=skip;
  }
  return index;
}
fn half_gi_receiver_lane(wg:vec2u,lid:u32,logical:vec2u)->HalfGiReceiverLane{
  let origin=wg*8u;
  // A and dense execution retain the original lane order and original reads.
  let permute=(gi_px_params.prevGrid.w&16u)==0u&&(settings.source_payload.x&2u)!=0u&&gi_receiver_is_atlas(native_gi_sh0,native_gi_meta)&&all(gi_px_params.pixelGrid.xy==logical);
  if !permute{return HalfGiReceiverLane(origin+vec2u(lid&7u,lid>>3u),vec2u(0u),false,false);}
  let pg=gi_receiver_parent_grid(logical);
  if lid<4u{
    let parent=wg*4u+vec2u(0u,lid);
    var words=vec4u(0u);var mask=0u;
    if all(parent<pg){
      let dir=parent.y*((pg.x+3u)/4u)+parent.x/4u;
      words=textureLoad(native_gi_sh0,gi_receiver_coord(dir,textureDimensions(native_gi_sh0).x),0);
      for(var p=0u;p<4u;p++){
        for(var child=1u;child<4u;child++){
          let x=2u*p+(child&1u);let y=child>>1u;
          let at=origin+vec2u(x,2u*lid+y);
          if all(at<logical)&&((words[p]>>(17u+2u*(child-1u)))&3u)==2u{mask|=1u<<(8u*y+x);}
        }
      }
    }
    half_receiver_parent_words[lid]=words;half_receiver_spill_rows[lid]=mask;
  }
  // All 64 lanes participate, including the odd-size partial boundary.
  workgroupBarrier();
  let spillsLo=half_receiver_spill_rows[0]|(half_receiver_spill_rows[1]<<16u);
  let spillsHi=half_receiver_spill_rows[2]|(half_receiver_spill_rows[3]<<16u);
  let ordinaryCount=64u-countOneBits(spillsLo)-countOneBits(spillsHi);
  let spill=lid>=ordinaryCount;let rank=lid-select(0u,ordinaryCount,spill);
  var lane=lid;
  // The full compact pattern (exactly 48 spill children, all 16 parents
  // retained) dominates actual native tiles. Derive its bijection directly.
  if ordinaryCount==16u{
    if spill{
      let row=rank/12u;let slot=rank%12u;
      lane=row*16u+select(2u*slot+1u,slot+4u,slot>=4u);
    }else{lane=(lid>>2u)*16u+(lid&3u)*2u;}
  }else if ordinaryCount!=64u{
    let lo=select(~spillsLo,spillsLo,spill);let hi=select(~spillsHi,spillsHi,spill);
    let countLo=countOneBits(lo);let upper=rank>=countLo;
    lane=select(0u,32u,upper)+half_gi_select_receiver_bit(select(lo,hi,upper),rank-select(0u,countLo,upper));
  }
  let cell=vec2u(lane&7u,lane>>3u);let at=origin+cell;
  var info=vec2u(0u);
  if spill{
    // Same chosen directory record, exact representative xy and dyn bit.
    let word=half_receiver_parent_words[cell.y>>1u][cell.x>>1u];
    let child=(cell.x&1u)+2u*(cell.y&1u);
    info=vec2u(1u,(word>>(23u+(child-1u)*3u))&7u);
  }
  return HalfGiReceiverLane(at,info,true,ordinaryCount!=64u);
}

`;

export function opaqueDeferredHalfResGiWgsl(
  giDiffuseWgsl: string,
  useF16 = false,
  lightingTerms = false,
  visibleMeta = false
): string {
  const H4 = useF16 ? "vec4<f16>" : "vec4f";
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
@group(0) @binding(5) var out_half_meta: texture_storage_2d<${visibleMeta?"rgba32uint":"rg32uint"}, write>;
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
@group(0) @binding(13) var reflection_lobes: texture_2d<u32>;
${SSSR_SURFACE_LOBES_WGSL}

@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(15) var environment_sampler: sampler;
${halfGiReceiverResolvedGatherWgsl(giDiffuseWgsl)}
${giReceiverCurrentOnlyWgsl(true)}
${HALF_GI_RECEIVER_RESOLVED_WGSL}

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

// Directional support is discrete. Hardware filtering of -1 Unknown with
// valid sky can return alpha >= 0 and fabricate support. Check each positive
// contributing tap before evaluating exactly the existing filtered value.
fn half_gi_supported_oct_sample(at: vec2i, oct_size_f: f32, sample_px: vec2f, inv_oct_dims: vec2f) -> vec4f {
  let f = sample_px - vec2f(0.5);
  let floor_f = floor(f);
  let base = vec2i(floor_f);
  let frac = f - floor_f;
  let hi = vec2i(i32(oct_size_f) - 1);
  let tile = at * i32(oct_size_f);
  for (var dy=0; dy<2; dy++) {
    for (var dx=0; dx<2; dx++) {
      let w = select(1.0-frac.x,frac.x,dx==1)*select(1.0-frac.y,frac.y,dy==1);
      if w > 0.0 {
        let tap = textureLoad(gi_oct_filtered, tile+clamp(base+vec2i(dx,dy),vec2i(0),hi),0);
        if !(tap.a >= 0.0 && tap.a <= 1.0) { return vec4f(0.0,0.0,0.0,-1.0); }
      }
    }
  }
  return textureSampleLevel(gi_oct_filtered, gi_oct_sampler, (vec2f(tile)+sample_px)*inv_oct_dims,0.0);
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
  let revert_roofline_oct = (settings.source_payload.x & 32768u) != 0u;
  // M3 Roofline: on an 8x8 oct hemisphere (22.5 deg/texel), a single hardware-bilinear sample already integrates
  // a 2x2 (45 deg) footprint covering GGX specular lobes up to r <= 0.63 (cone_spread <= 0.85) with 5x fewer
  // texture fetches and exact 1.0000 White Furnace; wider cones (r > 0.63) use a symmetric 4-tap diagonal disk.
  if (!revert_roofline_oct && cone_spread <= 0.85) {
    let oct_val = half_gi_supported_oct_sample(at,oct_size_f,center_px,inv_oct_dims);
    if oct_val.a < 0.0 {
      return vec4f(0.0, 0.0, 0.0, -1.0);
    }
    let rad = clamp(max(oct_val.rgb, vec3f(0.0)) * inv_scale, vec3f(0.0), vec3f(65000.0));
    if !all(abs(rad) <= vec3f(3.402823466e38)) {
      return vec4f(0.0, 0.0, 0.0, -1.0);
    }
    return vec4f(rad, saturate(oct_val.a));
  }
  let tap_cnt = select(
    4u,
    select(1u, select(5u, 9u, cone_spread > 0.55), cone_spread > 1.0e-3),
    revert_roofline_oct
  );
  let diag_off = cone_spread * 0.70710678;
  var rad_sum = vec3f(0.0);
  var sky_sum = 0.0;
  var w_sum = 0.0;
  for (var k = 0u; k < tap_cnt; k++) {
    var off = vec2f(0.0);
    var tw = select(1.0, select(0.40, 0.24, tap_cnt > 5u), tap_cnt > 1u);
    let card_w = select(0.15, 0.11, tap_cnt > 5u);
    if (!revert_roofline_oct && tap_cnt == 4u) {
      let sx = select(-diag_off, diag_off, (k & 1u) != 0u);
      let sy = select(-diag_off, diag_off, (k & 2u) != 0u);
      off = vec2f(sx, sy);
      tw = 0.25;
    } else if k == 1u {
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
    let oct_val = half_gi_supported_oct_sample(at,oct_size_f,sample_px,inv_oct_dims);
    if oct_val.a < 0.0 && tw > 0.0 { return vec4f(0.0,0.0,0.0,-1.0); }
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
  let revert_m3_ptol = (settings.source_payload.x & 16384u) != 0u;
  // M3 GGX-proportional oct cone spread: at r=0.30 (17 deg lobe) spans ~0.58 oct texels on 8x8 oct instead of
  // 0.12 point-sampled cells, eliminating cloudy 8x8 blockiness on curved clearcoat spheres while staying exact 1.0 in White Furnace.
  let cone_spread = select(
    clamp(roughness * (oct_size_f * 0.24), 0.15, oct_size_f * 0.32),
    clamp((roughness * roughness - 0.04) * 2.4, 0.0, min(1.65, oct_size_f * 0.30)),
    revert_m3_ptol
  );
  let p_grid = (vec2f(full_pixel) - vec2f(8.0)) * (1.0 / 16.0);
  let p0 = vec2i(floor(p_grid));
  let pf = clamp(p_grid - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let max_probe = vec2i(probe_dims) - vec2i(1);
  let plane_tol = select(max(0.05, view_depth * 0.014), max(0.18, view_depth * 0.04), revert_m3_ptol);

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
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  return vec4f(rad_acc / w_acc, saturate(sky_acc / w_acc));
}

// USGRF Pillar 2: 0-frame spatial-only directional EnvDirect SH-L1 gather over coplanar screen probes
// (zero temporal EMA -> immediate f0 lightning/cloud response & mathematically 0.000 ghost on f3+).
// Kept disjoint from half_gi_sample_oct_cone to hold live VGPRs <= 72 on Turing.
fn half_gi_sample_env_sh(
  full_pixel: vec2u,
  world_pos: vec3f,
  view_depth: f32,
  surface_normal: vec3f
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
  let revert_roofline_env = (settings.source_payload.x & 32768u) != 0u;
  // M3 Roofline: skip redundant 9-tap fallback in half_gi_sample_env_sh (cuts 18 loads & ~20 live VGPRs on edge warps);
  // main() already falls back cleanly to environment_diffuse * gi_probe.visibility.r for the ~2% edge pixels.
  if w_acc <= 1.0e-5 && revert_roofline_env {
    let center_p = vec2i(round(p_grid));
    let wide_plane_tol = select(max(0.12, view_depth * 0.025), max(0.45, view_depth * 0.08), revert_m3_ptol);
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
  if w_acc <= 1.0e-5 && !revert_roofline_env {
    // M3 loop-free 1-tap nearest-probe fallback: recovers probe_near_vis & directional env_sh on curved sphere,
    // pedestal, rib, and louver edges without the 9-tap loop's ~20-VGPR register spill (prevents probe_near_vis=1.0
    // uncompensated VBAO double-darkening on contact rims).
    let at = clamp(vec2i(round(p_grid)), vec2i(0), max_probe);
    let geom = gi_probe_geom[u32(at.y) * probe_dims.x + u32(at.x)];
    if geom.normalValid.w > 0.5 {
      let p_n = geom.normalValid.xyz;
      let n_dot = dot(p_n, surface_normal);
      let rel_d = abs(geom.positionDepth.w - view_depth) / max(view_depth, 0.1);
      let plane_d = abs(dot(world_pos - geom.positionDepth.xyz, surface_normal));
      let wide_plane_tol = select(max(0.12, view_depth * 0.025), max(0.45, view_depth * 0.08), revert_m3_ptol);
      if n_dot >= 0.25 && rel_d <= 0.35 && plane_d <= wide_plane_tol {
        let raw1 = textureLoad(gi_env_sh1, at, 0);
        let sc = unpack2x16float(raw1.z);
        if sc.y > 1.0e-4 {
          if sc.x > 1.0e-4 {
            let raw0 = textureLoad(gi_env_sh0, at, 0);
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
}

fn half_gi_eval_diff_exact(probe: NativeGiProbe, smooth_n: vec3f, geo_n: vec3f) -> vec3f {
  var val = max(native_gi_eval_sh_l1(probe, smooth_n), vec3f(0.0));
  if ((settings.source_payload.x & 4u) == 0u) {
    let exact = max(
      vec3f(
        4.0 * dot(vec3f(probe.sh_r.yzw), geo_n),
        4.0 * dot(vec3f(probe.sh_g.yzw), geo_n),
        4.0 * dot(vec3f(probe.sh_b.yzw), geo_n)
      ),
      vec3f(0.0)
    );
    let at_geo = max(native_gi_eval_sh_l1(probe, geo_n), vec3f(0.0));
    if ((settings.source_payload.x & 16384u) == 0u) {
      // M3 per-channel exact cosine ratio: preserves colored bounce hue on strong chromatic walls
      // (red/blue bleed with distinct SH dipoles) and reconstructs exact 4*dot(sh.yzw, geo_n) when smooth_n == geo_n.
      let ratio = vec3f(
        select(1.0, clamp(exact.r / at_geo.r, 0.5, 2.0), at_geo.r > 1.0e-7),
        select(1.0, clamp(exact.g / at_geo.g, 0.5, 2.0), at_geo.g > 1.0e-7),
        select(1.0, clamp(exact.b / at_geo.b, 0.5, 2.0), at_geo.b > 1.0e-7)
      );
      val *= ratio;
    } else {
      let lum_w = vec3f(0.2126, 0.7152, 0.0722);
      let l_geo = dot(at_geo, lum_w);
      if (l_geo > 1.0e-8) {
        val *= clamp(dot(exact, lum_w) / l_geo, 0.5, 2.0);
      }
    }
  }
  return max(val, vec3f(0.0));
}

fn half_gi_eval_sh_spec(
  probe: NativeGiProbe,
  smooth_n: vec3f,
  geo_n: vec3f,
  spec_dir: vec3f,
  refl_dir: vec3f,
  dipole_atten: f32,
  cos_spec: vec3f,
  rough_sq_sq: f32,
  blend_cos: bool
) -> vec3f {
  let sh_r = vec4f(probe.sh_r);
  let sh_g = vec4f(probe.sh_g);
  let sh_b = vec4f(probe.sh_b);
  let revert_m3_sh_spec = (settings.source_payload.x & 16384u) != 0u;
  var spec_eval: vec3f;
  if (!revert_m3_sh_spec) {
    // M3 exact linear-in-cos(theta) SH-L1 grazing rough-GGX reconstruction:
    // H = 2*sh.x = int_0^1 L(c) dc (centroid c=1/2) and C = cos_spec = 2*int_0^1 L(c)*c dc (centroid c=2/3)
    // uniquely determine L(c) = H*(4 - 6c) + C*(6c - 3) with exact 1.0000 White Furnace for all c.
    // Both H and C must be evaluated over the probe's own geo_n carrier hemisphere so curved-mesh
    // facet-to-smooth normal differences (geo_n != smooth_n) never bias C < H or inject a fake facet dipole.
    let cos_view = saturate(dot(refl_dir, smooth_n));
    let c_eff = mix(0.40, 0.70, cos_view);
    let hemi_base = vec3f(sh_r.x, sh_g.x, sh_b.x) * 2.0;
    let cos_carrier = select(
      cos_spec,
      max(
        vec3f(
          4.0 * dot(sh_r.yzw, geo_n),
          4.0 * dot(sh_g.yzw, geo_n),
          4.0 * dot(sh_b.yzw, geo_n)
        ),
        vec3f(0.0)
      ),
      (settings.source_payload.x & 4u) == 0u
    );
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
fn main(@builtin(workgroup_id) wg:vec3u,@builtin(local_invocation_index) lid:u32) {
  let dims = settings.dimensions.xy;
  let half_dims = (dims + vec2u(1u)) >> vec2u(1u);
  let receiverLane=half_gi_receiver_lane(wg.xy,lid,half_dims);
  // Collective probe facts are read only for actual compact spill work.
  // All lanes (also partial-edge and disabled lanes) reach the barrier.
  gi_receiver_current_preload(wg.xy,lid,receiverLane.groupHasSpills);
  let half_px = receiverLane.at;
  if (any(half_px >= half_dims)) {
    return;
  }
  let hp = vec2i(half_px);
  if ((settings.source_payload.x & 2u) == 0u) {
    textureStore(out_half_diff, hp, vec4f(0.0, 0.0, 0.0, 0.0));
    textureStore(out_half_spec, hp, vec4f(0.0, 0.0, 0.0, 1.0));
    textureStore(out_half_meta, hp, vec4u(0u, 0u, 0u, 0u));${T(`
    let env_idx = half_px.y * half_dims.x + half_px.x;
    if (env_idx < arrayLength(&out_half_env)) { out_half_env[env_idx] = vec4u(0u); }`)}
    return;
  }

  let base = half_px * 2u;
  var spillInfo=receiverLane.spillInfo;
  if !receiverLane.permuted {spillInfo=half_gi_receiver_spill_info(half_dims,half_px);}
  let plane_up_on = (settings.source_payload.x & 128u) == 0u;
  var rep_pixel = min(base, dims - vec2u(1u));
  var rep_z = 0.0;
  var rep_rt2 = vec2u(0u);
  var rep_geo_n = vec3f(0.0, 1.0, 0.0);
  var smooth_n_acc = vec3f(0.0);
  var found = false;
  // An actual compact spill already carries the exact selected receiver.
  // Repeating the ordinary representative search has no live result: the
  // owner read below replaces every field (including found and smooth normal).
  // Bit 16 is the capture-only R5.07 control and retains the original work.
  if (spillInfo.x==0u || (gi_px_params.prevGrid.w&16u)!=0u) {
    // M3 Roofline: diagonal fast-path check on (0,0) and (1,1) matching 8-bit geometric normal & flags (rt2.y)
    // catches ~98% of flat walls AND smooth curved spheres without entering the 4-tap full G-Buffer loop.
    let p00 = base;
    let p11 = base + vec2u(1u, 1u);
    let has_p11 = p11.x < dims.x && p11.y < dims.y;
    let rz00 = textureLoad(scene_depth, vec2i(p00), 0);
    var rt2_00 = vec2u(0u);
    let valid00 = rz00 > 0.0 && rz00 <= 1.0;
    var ok00 = false;
    if (valid00) {
      rt2_00 = textureLoad(deferred_rt2, vec2i(p00), 0).xy;
      ok00 = deferred_is_valid_pixel(rt2_00.y, shading_view.frame_index);
    }
    var fast_quad = false;
    if (ok00 && has_p11) {
      let rz11 = textureLoad(scene_depth, vec2i(p11), 0);
      if (rz11 > 0.0 && abs(rz11 - rz00) <= rz00 * 0.02) {
        let rt2_11 = textureLoad(deferred_rt2, vec2i(p11), 0).xy;
        if (rt2_11.y == rt2_00.y) {
          rep_pixel = p00;
          rep_z = rz00;
          rep_rt2 = rt2_00;
          rep_geo_n = deferred_unpack_oct8((rt2_00.y >> 8u) & 0xffffu);
          let n00 = deferred_oct_decode(unpack2x16snorm(rt2_00.x));
          smooth_n_acc = select(n00 + deferred_oct_decode(unpack2x16snorm(rt2_11.x)), n00, rt2_11.x == rt2_00.x);
          found = true;
          fast_quad = true;
        }
      }
    }
    if (!fast_quad) {
      for (var k = 0u; k < 4u; k++) {
        let cand = base + vec2u(k & 1u, k >> 1u);
        if (cand.x >= dims.x || cand.y >= dims.y) {
          continue;
        }
        var rz = rz00;
        if (k != 0u) {
          rz = textureLoad(scene_depth, vec2i(cand), 0);
        }
        if (rz > 0.0 && rz <= 1.0) {
          var rt2 = rt2_00;
          if (k != 0u) {
            rt2 = textureLoad(deferred_rt2, vec2i(cand), 0).xy;
          }
          if (deferred_is_valid_pixel(rt2.y, shading_view.frame_index)) {
            let cand_n = deferred_oct_decode(unpack2x16snorm(rt2.x));
            let cand_geo = deferred_unpack_oct8((rt2.y >> 8u) & 0xffffu);
            if (!found || (plane_up_on && rz > rep_z * 1.04)) {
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
    }
  }

  // The compact directory preserves the actual selected fine receiver. A
  // capacity spill is still evaluated this frame, with explicit current-only
  // history, not black and not a different receiver's coarse mean.
  if spillInfo.x!=0u {
    let owner=base+vec2u(spillInfo.y&1u,(spillInfo.y>>1u)&1u);
    let ownerZ=textureLoad(scene_depth,vec2i(owner),0);
    let ownerRt2=textureLoad(deferred_rt2,vec2i(owner),0).xy;
    found=all(owner<dims)&&ownerZ>0.0&&ownerZ<=1.0&&deferred_is_valid_pixel(ownerRt2.y,shading_view.frame_index);
    if found {
      rep_pixel=owner;rep_z=ownerZ;rep_rt2=ownerRt2;
      rep_geo_n=deferred_unpack_oct8((ownerRt2.y>>8u)&0xffffu);
      smooth_n_acc=deferred_oct_decode(unpack2x16snorm(ownerRt2.x));
    }
  }
  if (!found) {
    textureStore(out_half_diff, hp, vec4f(0.0));
    textureStore(out_half_spec, hp, vec4f(0.0));
    textureStore(out_half_meta, hp, vec4u(0u));${T(`
    let env_idx = half_px.y * half_dims.x + half_px.x;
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

  var gi_probe: NativeGiProbe;
  var direct_receiver = false;
  if spillInfo.x!=0u {
    let delta=gi_view_camera.view_matrix_inverse[3].xyz-position;
    let n=select(geometry_normal,-geometry_normal,dot(delta,delta)>1e-8&&dot(geometry_normal,delta)<-.04*length(delta));
    let spill=gi_receiver_current_only(rep_pixel,position,view_depth,n,(spillInfo.y&4u)!=0u);
    gi_probe.sh_r=${H4}(spill.r);gi_probe.sh_g=${H4}(spill.g);gi_probe.sh_b=${H4}(spill.b);
    gi_probe.visibility=spill.vis;gi_probe.valid=spill.valid;
    direct_receiver=true;
  }
  if !direct_receiver { gi_probe = native_gi_sample(rep_pixel, view_depth, geometry_normal); }
  var gi_diff = vec3f(0.0);
  var gi_spec = vec3f(0.0);
  var gi_env_diff = vec3f(0.0);
  var gi_env_spec = vec3f(0.0);
  var probe_near_vis = 1.0;
  ${visibleMeta?"var visible_gi_mean=vec3f(0);":""}
  if (gi_probe.valid > 0.0) {
    // USGRF Pillar 2: evaluate temporally stabilized local bounce (gi_probe) and 0-frame directional
    // sky/cloud/lightning (env_probe / 128^2 SkyCloudIBL x V_oct_sky) separately and sum cleanly.
    let diff_local = half_gi_eval_diff_exact(gi_probe, smooth_normal, geometry_normal);
    let env_probe = half_gi_sample_env_sh(rep_pixel, position, view_depth, geometry_normal);
    if (env_probe.valid > 0.0) {
      probe_near_vis = saturate(env_probe.visibility.z);
    }
    var diff_env_scaled = vec3f(0.0);
    var diff_env = vec3f(0.0);
    if (env_probe.valid > 0.0) {
      diff_env_scaled = half_gi_eval_diff_exact(env_probe, smooth_normal, geometry_normal);
      diff_env = diff_env_scaled * inv_half_gi_scale;
    } else if (gi_probe.visibility.r > 1.0e-4) {
      diff_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, smooth_normal, 0u) *
        (RECIPROCAL_PI * saturate(gi_probe.visibility.r));
    }
    let diff_total = diff_local + diff_env;
${visibleMeta?`    let sl=vec4f(gi_probe.sh_r)*0.2126+vec4f(gi_probe.sh_g)*0.7152+vec4f(gi_probe.sh_b)*0.0722;
    let se=(vec4f(env_probe.sh_r)*0.2126+vec4f(env_probe.sh_g)*0.7152+vec4f(env_probe.sh_b)*0.0722)*inv_half_gi_scale;
    let sh=sl+select(vec4f(0),se,env_probe.valid>0.0);
    let raw=sh.yzw/max(sh.x,1e-20);
    // Transfer the actual hemispherical linear moment to cosine measure. A
    // uniform field has exactly 2/3*n; tangential and normal slopes retain
    // actual source support rather than the previous camera reflection.
    let rN=dot(raw,geometry_normal);let tangent=raw-rN*geometry_normal;
    let mean=geometry_normal*clamp((2.0/3.0)+(rN-0.5)*0.5,0.0,1.0)+tangent*0.75;
    visible_gi_mean=mean/max(length(mean),1.0);

`:""}
    gi_diff = clamp(diff_total * half_gi_scale, vec3f(0.0), vec3f(65000.0));
    gi_env_diff = clamp(diff_env * half_gi_scale, vec3f(0.0), vec3f(65000.0));

    var spec_dir = reflection;
    var dipole_atten = 1.0;
    let single_spec_half = (settings.source_payload.x & 64u) == 0u;
    let revert_m3_half = (settings.source_payload.x & 16384u) != 0u;
    let rep_has_coat = (rep_rt2.y & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u;
    var rep_r = 0.5;
    var eff_spec_r = 0.5;
    var rep_a = 0.25;
    if (single_spec_half) {
      rep_r = deferred_decode_base_roughness(textureLoad(deferred_rt1, vec2i(rep_pixel), 0).a);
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
    var spec_local = half_gi_eval_sh_spec(gi_probe, smooth_normal, geometry_normal, spec_dir, reflection, dipole_atten, diff_local, rep_a2, single_spec_half);
    var spec_env = vec3f(0.0);
    if (env_probe.valid > 0.0) {
      spec_env = half_gi_eval_sh_spec(env_probe, smooth_normal, geometry_normal, spec_dir, reflection, dipole_atten, diff_env_scaled, rep_a2, single_spec_half) * inv_half_gi_scale;
    } else if (gi_probe.visibility.r > 1.0e-4) {
      spec_env = sample_native_environment_atlas(environment_specular, environment_sampler, spec_dir, eff_spec_r) *
        saturate(gi_probe.visibility.r);
    }
    if (single_spec_half && eff_spec_r < 0.86) {
      let oct_eff_r = select(eff_spec_r, min(rep_r, 0.36), rep_has_coat && rep_r < 0.85 && revert_m3_half);
      let oct_spec = half_gi_sample_oct_cone(rep_pixel, position, view_depth, smooth_normal, spec_dir, oct_eff_r, inv_half_gi_scale);
      if (oct_spec.a >= 0.0) {
        let p_dims_oct = max((settings.dimensions.xy + vec2u(15u)) / 16u, vec2u(1u));
        let is_4x4_oct = (textureDimensions(gi_oct_filtered, 0).x / p_dims_oct.x) <= 4u;
        // 4x4 performance oct cells span ~40 deg per texel; blend smoothly into temporally stabilized
        // SH specular over r = 0.32..0.64 instead of projecting 100% raw 4x4 blocks onto r = 0.50 floors/spheres.
        let oct_w = select(
          select(1.0 - smoothstep(0.62, 0.86, oct_eff_r), 1.0, rep_has_coat && rep_r < 0.85 && revert_m3_half),
          (1.0 - smoothstep(0.32, 0.64, oct_eff_r)) * 0.65,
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
    gi_env_spec = clamp(spec_env * half_gi_scale, vec3f(0.0), vec3f(65000.0));
  }
  let oct_g = clamp(deferred_oct_encode(smooth_normal), vec2f(-1.0), vec2f(1.0)) * 0.5 + vec2f(0.5);
  let meta_x = pack4x8unorm(vec4f(oct_g, saturate(gi_probe.visibility.a), saturate(gi_probe.visibility.g)));
  // Card H/M5 zero-VRAM transport: pack (view_depth, probe_near_vis) as 2x fp16 into out_half_meta.y (0 B extra VRAM).
  let meta_y = pack2x16float(vec2f(clamp(view_depth, 1.0e-4, 65000.0), probe_near_vis));
  textureStore(out_half_diff, hp, vec4f(gi_diff, gi_probe.valid));
  textureStore(out_half_spec, hp, vec4f(gi_spec, saturate(gi_probe.visibility.r)));
  textureStore(out_half_meta, hp, vec4u(meta_x, meta_y, ${visibleMeta?"pack4x8snorm(vec4f(visible_gi_mean,f32(gi_probe.valid>0.0))), (rep_pixel.x&65535u)|(rep_pixel.y<<16u)":"0u,0u"}));${T(`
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
  useF16 = false
): string {
  const gi = profile.globalIllumination;
  const reflections = profile.reflections !== "off";
  const independentSource = profile.hasIndependentSourceClosures === true;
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
  reflections
    ? /* wgsl */ `struct DeferredReflectionParams {
  settings: vec4f,    // x = max_alpha, y = strength, z = work_w, w = work_h
  layout_info: vec4u, // x = flags (b0=coat, b1=revC1, b2..3=traceMode, b4=secondary history bank, b5=spatial product, b6=revSec), y = rate, z/w = work size
}
${SSSR_ROUGHNESS_ROUTING_WGSL}
${reflSecondaryPoolWgsl("refl_secondary_base")}
${REFL_PRIMARY_META_WGSL}
${SSSR_SURFACE_LOBES_WGSL}
${SSSR_RECEIVER_LOBES_WGSL}
@group(0) @binding(19) var reflection_lobes:texture_2d<u32>;
@group(0) @binding(20) var<storage,read> refl_statistics:array<u32>;
fn deferred_reflection_meta(p:vec2u)->u32{
 let w=refl_primary_history_meta_word(p,deferred_refl.layout_info.zw,arrayLength(&refl_statistics));
 if(w>=arrayLength(&refl_statistics)){return 0u;}
 return refl_statistics[w];
}
${OPAQUE_DEFERRED_SECONDARY_COMPOSITE_WGSL}
@group(0) @binding(5) var refl_resolved: texture_2d<u32>;
@group(0) @binding(6) var<uniform> deferred_refl: DeferredReflectionParams;
@group(0) @binding(${OPAQUE_DEFERRED_REFL_SECONDARY_BINDING}) var<storage, read> refl_secondary_base: array<u32>;

// Compact 6x6 half-res LDS strictly for rate == 2 (4 GB low-rate / revert): 36 x 16 B = 576 B, 0 work_surface buffer!
var<workgroup> wg_refl_z: array<f32, 36>;
var<workgroup> wg_refl_n: array<u32, 36>;
var<workgroup> wg_refl_a: array<f32, 36>;
var<workgroup> wg_refl_lobe:array<u32,36>;
var<workgroup> wg_refl_sub:array<u32,36>;
var<workgroup> wg_refl_rad: array<u32, 36>;

fn deferred_secondary_qualified(work_coord:vec2u,trace_mode:u32,bank:u32,filtered:bool,nearest:bool,target_n:vec3f,target_a:f32,target_z:f32)->vec4f{
 let td=vec2u(refl_secondary_base[0],refl_secondary_base[1]);
 if(any(td==vec2u(0u))){return vec4f(0.0);}
 let step_xy=vec2u(select(1u,2u,trace_mode>=1u),select(1u,2u,trace_mode==2u));
 let tp=(vec2f(work_coord)+vec2f(0.5))/vec2f(step_xy)-vec2f(0.5);
 var lo=vec2i(floor(tp));
 var frac=fract(tp);
 if(nearest || trace_mode==0u){
   lo=vec2i(work_coord/step_xy);
   frac=vec2f(0.0);
 }
 let dims=textureDimensions(scene_depth);
 let rate=max(deferred_refl.layout_info.y,1u);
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
}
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
  let rate_u = max(deferred_refl.layout_info.y, 1u);
  if (rate_u == 1u) {
    // M4 full-rate 1-tap exact read (zero upsample blur -> ~100% MTF50, zero LDS overhead!).
    let packed = textureLoad(refl_resolved, vec2i(min(pixel, work_dims - vec2u(1u))), 0).x;
    let pm=deferred_reflection_meta(min(pixel,work_dims-vec2u(1u)));
    if (packed == 0u || !refl_primary_meta_valid(pm) || refl_primary_meta_lobe(pm)!=target_lobe) {
      return vec4f(0.0);
    }
    return vec4f(deferred_unpack_rgb9e5(packed), 1.0);
  }
  if (rate_u == 2u) {
    let lbase = vec2i((local_xy + vec2u(1u)) >> vec2u(1u));
    let frac = vec2f(select(0.75, 0.25, (local_xy.x & 1u) != 0u), select(0.75, 0.25, (local_xy.y & 1u) != 0u));
    let plane_up_on = (settings.source_payload.x & 128u) == 0u;
    let wg_half_origin = vec2i((pixel - local_xy) >> vec2u(1u)) - vec2i(1);
    let r_hi = vec2i(work_dims) - vec2i(1);
    let pixel_f = vec2f(pixel) + vec2f(0.5);
    let plane_tol = max(0.04, view_depth * 0.018);
    let plane_hard = plane_tol * 2.5;
    var accum = vec3f(0.0);
    var wsum = 0.0;

    for (var t = 0u; t < 4u; t++) {
      let tx = t & 1u;
      let ty = t >> 1u;
      let slot = u32(lbase.y + i32(ty)) * 6u + u32(lbase.x + i32(tx));
      let r_packed = wg_refl_rad[slot];
      let wz = wg_refl_z[slot];
      if (r_packed == 0u || !(wz > 0.0) || wg_refl_lobe[slot]!=target_lobe) {
        continue;
      }
      let rel_z = abs(reverse_z - wz) / max(max(reverse_z, wz), 1.0e-6);
      if (plane_up_on && rel_z > 0.30) {
        continue;
      }
      let ws_n = deferred_oct_decode(unpack2x16snorm(wg_refl_n[slot]));
      let n_dot = dot(ws_n, target_normal);
      var d_plane = 0.0;
      if (plane_up_on) {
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
          let hz = (view_depth * (reverse_z + p22)) / max(wz + p22, 1.0e-6);
          let tap_hc = clamp(wg_half_origin + lbase + vec2i(i32(tx), i32(ty)), vec2i(0), r_hi);
          let tap_sub=wg_refl_sub[slot];
          let dpx=(vec2f(tap_hc)*2.0+vec2f(f32(tap_sub&1u),f32((tap_sub>>1u)&1u))+vec2f(0.5))-pixel_f;
          let dp = view_dir * ((view_depth - hz) * inv_vz) + (d_ray_dx * dpx.x + d_ray_dy * dpx.y) * hz;
          d_plane = max(abs(dot(dp, geom_normal)), abs(dot(dp, ws_n)));
          if (d_plane > plane_hard || rel_z > 0.30) {
            continue;
          }
        } else {
          d_plane = rel_z * view_depth * 0.35;
        }
      }
      let r_rgb = deferred_unpack_rgb9e5(r_packed);
      if (n_dot < 0.52 || rel_z > 0.30) {
        continue;
      }
      let sw_t = select(1.0 - frac.x, frac.x, tx != 0u) * select(1.0 - frac.y, frac.y, ty != 0u);
      let nd2 = n_dot * n_dot;
      let nd4 = nd2 * nd2;
      let pd = d_plane / plane_tol;
      let w_depth = 1.0 / (1.0 + pd * pd * 4.0);
      let w_edge = smoothstep(0.52, 0.74, n_dot) * (1.0 - smoothstep(plane_hard * 0.72, plane_hard, d_plane));
      let w_rough = 1.0 / (1.0 + abs(wg_refl_a[slot] - target_alpha) * 16.0);
      let w = sw_t * w_edge * w_rough * w_depth * (nd4 * nd4);
      accum += r_rgb * w;
      wsum += w;
    }
    if (wsum > 1.0e-5) {
      return vec4f(accum / wsum, clamp(wsum,0.0,1.0));
    }

    return vec4f(0.0);
  }
  let rate_f = f32(rate_u);
  let coord = clamp(vec2i((vec2f(pixel) + vec2f(0.5)) / rate_f), vec2i(0), vec2i(work_dims) - vec2i(1));
  let packed = textureLoad(refl_resolved, coord, 0).x;
  let pm=deferred_reflection_meta(vec2u(coord));
  if (packed == 0u || !refl_primary_meta_valid(pm) || refl_primary_meta_lobe(pm)!=target_lobe) {
    return vec4f(0.0);
  }
  return vec4f(deferred_unpack_rgb9e5(packed), 1.0);
}`
    : ""
}
@group(0) @binding(7) var local_direct_in: texture_2d<f32>;
@group(0) @binding(8) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(9) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(10) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(${OPAQUE_DEFERRED_ENV_CLOSURE_CTRL_BINDING}) var<storage, read> deferred_closure_ctrl: array<u32>;

override CLOSURE_WAVE_SPILL: bool = false;

// Group 1: Environment IBL, 1-tap Hybrid Sun Shadow Mask, and GI SH-L1 (zero standalone AO texture)
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(7) var environment_dfg: texture_2d<f32>;
${deferredEnvOcclusionFunctionWgsl(profile.ambientOcclusion, gi)}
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
@group(1) @binding(17) var half_gi_diff: texture_2d<f32>;
@group(1) @binding(18) var half_gi_spec: texture_2d<f32>;
@group(1) @binding(19) var half_gi_meta: texture_2d<u32>;
@group(1) @binding(${OPAQUE_DEFERRED_GI_GAP_STATS_BINDING}) var<storage, read_write> gi_gap_stats: array<atomic<u32>>;${T(`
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
  let vbao_cb = vec2u((settings.source_payload.x >> 11u) & 1u, (settings.source_payload.x >> 12u) & 1u);
  let revert_vbao = (settings.source_payload.x & 8192u) != 0u;
  // Exact 2x2 checkerboard bilinear weights on the SAME lbase+(tx,ty) LDS slots (0 extra LDS reads):
  // when (local_xy & 1) == vbao_cb, weight locks 1.0 onto the exact own half-res sample; otherwise 0.5/0.5.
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
  // Symmetric 3x3 depth+normal Gaussian bilateral filter directly over the already-loaded 6x6 wg_vbao_half
  // LDS tile (0 extra texture fetches, 0 B extra VRAM): erases the 2x2 half-res checkerboard noise grid
  // while keeping depth/normal corners razor-sharp.
  if (!revert_vbao) {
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
          let vp_sw = exp(-(dx * dx + dy * dy) * 0.65);
          // The bent and fallback packet must be a member of the very same supported AO taps.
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
      if (revert_vbao && vp_z > 1.0e-4 && abs(vp_z - view_depth) <= vbao_z_tol) {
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
    if (!revert_vbao) {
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
    out.conf_reactive = best_cr;
    out.probe_near_vis = best_near_vis;${
      hasAo
        ? `
    if (!revert_vbao) {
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
      );`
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
  // AO's physical receiver support is independent of whether the GI product was resolved.
  // Use the already validated taps; absent support remains neutral, never borrow a GI winner.
  out.vbao_packed0 = select(0x00ffffffu,
    select(select(0x00ffffffu, vbao_best_pkt.x & 0x00ffffffu, vbao_best_w > 0.0),
      pack4x8unorm(vec4f(acc_vbao * (1.0 / max(vbao_wsum, 1.0e-4)), 0.0)), vbao_wsum > 1.0e-4),
    !revert_vbao);
  out.bent_packed = select(0xffffffffu, vbao_best_pkt.y & 0xffffu, !revert_vbao && vbao_best_w > 0.0);`
      : ""
  }${T(`
  out.env_diff = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));
  out.env_spec = ${H4}(${H}(0.0), ${H}(0.0), ${H}(0.0), ${H}(0.0));`)}
  return out;
}`
    : ""
}

var<workgroup> wg_env_spill_lo: u32;
var<workgroup> wg_env_spill_hi: u32;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = settings.dimensions.xy;
  var tile_xy = wg_id.xy;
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
      var s_lo = 0u;
      var s_hi = 0u;
      let tiles_x = deferred_closure_pool[0u].x;
      if (tiles_x != 0u) {
        let tile_idx = wg_id.y * tiles_x + wg_id.x;
        if (tile_idx < deferred_closure_ctrl[6u]) {
          let st = ${SPARSE_CLOSURE_CTRL_TILE_STATE_OFFSET}u + tile_idx * ${SPARSE_CLOSURE_CTRL_TILE_STATE_WORDS}u;
          if (deferred_closure_ctrl[st] == 2u) {
            s_lo = deferred_closure_ctrl[st + 1u];
            s_hi = deferred_closure_ctrl[st + 2u];
          }
        }
      }
      wg_env_spill_lo = s_lo;
      wg_env_spill_hi = s_hi;
    }
    spill_lo = workgroupUniformLoad(&wg_env_spill_lo);
    spill_hi = workgroupUniformLoad(&wg_env_spill_hi);
    if (spill_lo == 0xffffffffu && spill_hi == 0xffffffffu) {
      return;
    }
  }
  ${
    gi || reflections || hasAo
      ? `{
    let wg_half_origin = vec2i(tile_xy * 4u) - vec2i(1);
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
      let r_packed = textureLoad(refl_resolved, rcoord, 0).x;
      let pm=deferred_reflection_meta(vec2u(rcoord));
      wg_refl_rad[lid]=0u;
      wg_refl_lobe[lid]=2u;
      wg_refl_sub[lid]=refl_primary_meta_sub(pm);
      wg_refl_z[lid]=0.0;
      wg_refl_n[lid]=0u;
      wg_refl_a[lid]=1.0;
      if (r_packed!=0u && refl_primary_meta_valid(pm)) {
        let sub=refl_primary_meta_sub(pm);
        let rep_px=clamp(rcoord*2+vec2i(i32(sub&1u),i32((sub>>1u)&1u)),vec2i(0),vec2i(dims)-vec2i(1));
        let rt=textureLoad(deferred_rt2,rep_px,0).xy;
        let rr=deferred_decode_base_roughness(textureLoad(deferred_rt1,rep_px,0).a);
        let lobes=refl_receiver_lobes(vec2u(rep_px),rt.y,deferred_oct_decode(unpack2x16snorm(rt.x)),rr*rr,(deferred_refl.layout_info.x&1u)!=0u,deferred_refl.settings.x);
        let coat=refl_primary_meta_lobe(pm)==1u;
        if (select(lobes.base_eligible,lobes.coat_eligible,coat)) {
          wg_refl_rad[lid]=r_packed;
          wg_refl_lobe[lid]=refl_primary_meta_lobe(pm);
          wg_refl_z[lid]=textureLoad(scene_depth,rep_px,0);
          wg_refl_n[lid]=pack2x16snorm(deferred_oct_encode(select(lobes.base_normal,lobes.coat_normal,coat)));
          wg_refl_a[lid]=select(lobes.base_alpha,lobes.coat_alpha,coat);
        }
      }
    }`
        : ""
    }
  }
  workgroupBarrier();`
      : ""
  }
  let pixel = select(id.xy, tile_xy * 8u + local_id.xy, CLOSURE_WAVE_SPILL);
  if (!wave_active || any(pixel >= dims)) {
    return;
  }
  if (!CLOSURE_WAVE_SPILL && (spill_lo | spill_hi) != 0u) {
    let tbit = (local_id.y << 3u) | local_id.x;
    if (closure_mask_has_bit(spill_lo, spill_hi, tbit)) {
      return;
    }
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
  let revert_m1_openpbr = (settings.source_payload.x & 256u) != 0u;
  let pool_active = closure_pool_active();
  var env_s1 = ClosureSlab1Load(false, vec4u(0u), 0u, 0u, 0u);
  if (pool_active) {
    env_s1 = closure_pool_load_slab1(pixel);
  }
  if (CLOSURE_WAVE_SPILL && !env_s1.valid) {
    return;
  }
  base_f90=closure_slab1_f90(env_s1,base_f90);
  let has_ext = env_s1.valid;
  ${independentSource ? `let independent_kind = closure_slab1_independent_kind(env_s1);
  let independent_glossy_n=closure_slab1_independent_normal(env_s1,normal);` : ""}
  let has_coat = HAS_COAT && (flags & ${OPAQUE_DEFERRED_FLAG_COAT}u) != 0u &&
    (env_s1.valid || deferred_is_water_coat(flags));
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
  var local_visibility_complete=true;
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
      let local_product=textureLoad(local_direct_in,vec2i(pixel),0);
      local_visibility_complete=local_product.a>=0.0;
      direct += local_product.rgb * inv_pre_exp;${T(`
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
    } else if (shadow_sample.a > 0.0) {
      // Explicit unresolved visibility, not a valid transmission sample.
      run_sun = false;
    } else {
      sun_shadow_rgb = shadow_sample.rgb;
    }`
        : ""
    }
    ${independentSource ? `if (run_sun && independent_kind!=0u) {
      let sun_dir=normalize(native_physical_sun.sun_direction_world);
      // Both authored lobes already include their own cosine, independent weight
      // and normal. A weighted Glossy color is never an OpenPBR dielectric F0.
      let q=authored_independent_directional_disk(independent_kind,diff_occ.rgb*diff_occ.rgb,
        f0_r.rgb*f0_r.rgb,mat_roughness,normal,independent_glossy_n,direction,sun_dir,0.00465);
      let vd=min(clamp(sun_shadow_rgb,vec3f(0.0),vec3f(1.0)),vec3f(deferred_micro_aperture(dot(normal,sun_dir),mat_occ)));
      let vs=min(clamp(sun_shadow_rgb,vec3f(0.0),vec3f(1.0)),vec3f(deferred_micro_aperture(dot(independent_glossy_n,sun_dir),mat_occ)));
      var incident=atmosphere_sun_irradiance_uniform(position,native_physical_sun);
      ${clouds ? "incident *= cloud_solar_world(position);" : ""}
      let d=incident*q.diffuse*vd;
      let sp=incident*q.specular*vs;
      if deferred_finite_vec3(d+sp) {
        direct+=d+sp;
        view_spec+=sp;${T(" t_sun += d+sp; t_sun_diff += d; t_sun_spec += sp;")}
      }
      ${gi ? "sunlit_vis = max(vd.r,max(vd.g,vd.b));" : ""}
    } else` : ""} if (run_sun) {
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
      let eon_rough_sun = select(closure_pool_eon_roughness(pixel), 0.0, revert_m1_openpbr);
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
      }
      if (no_l != 0.0 || (has_sub && sub_val != 0.0) || (has_coat && coat_no_l != 0.0 && coat_brdf != 0.0)) {
        let mat_micro = deferred_micro_aperture(no_l_raw, mat_occ);
        ${
          hasAo && !sunShadows
            ? `let sun_vp = wg_vbao_half[((local_id.y >> 1u) + 1u) * 6u + ((local_id.x >> 1u) + 1u)];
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
          var sun_f = F_OpenPBR_Direct(mat_f0_s, f82_tint_sun, base_f90, vo_h, revert_m1_openpbr);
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
          let sun_coat_tir_alb = clamp(mat_diffuse_s + max(mat_f0_s - vec3f(0.04), vec3f(0.0)) * (1.0 / 0.96), vec3f(0.0), vec3f(1.0));
          let sun_coat_tir = environment_coat_tir_ratio_ex(sun_coat_tir_alb, coat_factor_sun, coat_ior_sun, coat_dark_sun);
          let eon_diff_s = openpbr_eon_diffuse_brdf_pi(mat_diffuse_s, eon_rough_sun, no_l, no_v, dot(sun_dir, direction));
          // OpenPBR 1.1 / Cycles Principled v2 rough-dielectric diffuse transmittance using the already-sampled
          // height-correlated Smith GGX sun_dfg LUT (0 extra texture reads, matches Phase 2 IBL & Cycles main.glossCol
          // to <0.0015 across grazing rough dielectrics; partial metals cap dielectric F0 at 0.04).
          let f0_max_s = max(mat_f0_s.r, max(mat_f0_s.g, mat_f0_s.b));
          let diff_f0_s = mix(mat_f0_s, min(mat_f0_s, vec3f(0.04)), smoothstep(0.08, 0.12, f0_max_s));
          var sun_diff_spec_e = select(vec3f(0.0),environment_dfg_multi_scatter_f90(sun_dfg, diff_f0_s,base_f90),base_f90>0.0);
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
  var base_micro_spec=1.0;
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
    var reflection = reflect(-direction, ${independentSource ? "independent_glossy_n" : "normal"});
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
    let ao = min(ao_screen, mat_occ);
    base_micro_spec=eengine_specular_ao_lagarde(saturate(dot(${independentSource ? "independent_glossy_n" : "normal"},direction)),mat_occ,mat_roughness);
    let base_screen_vis=${hasAo ? "unpack4x8unorm(vbao_packed0).y" : "1.0"};
    var base_screen_spec=1.0;
    if base_micro_spec>0.0 && base_screen_vis<base_micro_spec {base_screen_spec=base_screen_vis/base_micro_spec;}`
        : `${
            hasAo
              ? `let vbao_u = vbao_upsample_half(
      pixel,
      local_id.xy,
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
    let ao = min(ao_screen, mat_occ);
    base_micro_spec=eengine_specular_ao_lagarde(saturate(dot(${independentSource ? "independent_glossy_n" : "normal"},direction)),mat_occ,mat_roughness);
    let base_screen_vis=${hasAo ? "unpack4x8unorm(vbao_packed0).y" : "1.0"};
    var base_screen_spec=1.0;
    if base_micro_spec>0.0 && base_screen_vis<base_micro_spec {base_screen_spec=base_screen_vis/base_micro_spec;}`
    }
    ${
      gi
        ? `let gi_valid = f32(half_gi.diff_valid.a);
    let gi_sky = f32(half_gi.spec_sky.a);
    let gi_active = (settings.source_payload.x & 2u) != 0u;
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
      if (!CLOSURE_WAVE_SPILL && gi_active && single_diff && gi_valid <= 1.0e-4) {
        atomicAdd(&gi_gap_stats[0], 1u);
        if (allow_provisional_gap_fill && unresolved_gap_sky > 0.0) {
          atomicAdd(&gi_gap_stats[1], 1u);
        }
      }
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
          radiance = mix(env_rad*base_screen_spec, radiance, gi_fade);${T("\n          t_rad_env = mix(env_rad*base_screen_spec, t_rad_env, gi_fade);")}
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
          radiance = (aniso_acc / max(aniso_w, 1.0e-4)) * select(base_screen_spec, max(gi_spec_vis-(1.0-base_screen_spec)*(1.0-gi_fade),0.0), gi_active);${T("\n          t_rad_env = radiance;")}
        } else {
          let env_rad = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, mat_roughness);
          radiance = env_rad * select(base_screen_spec, max(gi_spec_vis-(1.0-base_screen_spec)*(1.0-gi_fade),0.0), gi_active);${T("\n          t_rad_env = radiance;")}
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
    }
    radiance*=base_screen_spec;${T(`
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
    var diff_spec_e_p2 = select(vec3f(0.0),environment_dfg_multi_scatter_f90(dfg_p2, diff_f0,base_f90),base_f90>0.0);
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
    if (!revert_m1_openpbr) {
      let eon_r_p2 = closure_pool_eon_roughness(pixel);
      if (eon_r_p2 > 1.0e-4) {
        diff_energy_p2 *= environment_eon_diffuse_ratio(mat_diffuse, n_dot_v, eon_r_p2);
      }
    }
    ${independentSource ? "if (independent_kind!=0u) {diff_energy_p2=vec3f(1.0);}" : ""}
    diffuse *= diff_energy_p2;${T("\n    diffuse_env *= diff_energy_p2;")}

    if ((HAS_COAT && has_coat) || (HAS_TRANSLUCENCY && has_translucent && env_s1.valid)) {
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
            if (gi_fade < 0.9999) {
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
        // Same geometry visibility ownership as the base diffuse lobe: screen AO
        // only unconditioned analytic environment; sampled incident GI remains unmodified by screen AO.
        let fuzz_irr_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, normal, 0u) * RECIPROCAL_PI;
        let fuzz_env_rad = ${gi ? "mix(fuzz_irr_env * (ao_fallback_unconditioned*native_diffuse_multi_bounce(ao,fc_p2)+ao_fallback_conditioned*native_diffuse_multi_bounce(mat_occ,fc_p2)), gi_diffuse_rgb * native_diffuse_multi_bounce(mat_occ,fc_p2), gi_weight)" : "fuzz_irr_env * native_diffuse_multi_bounce(ao, fc_p2)"};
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
    if (HAS_COAT && has_coat) {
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
        let geom_n_p3 = deferred_unpack_oct8((flags >> 8u) & 0xffffu);
        let gather = deferred_sample_reflection(pixel, dims, local_id.xy, reverse_z, view_depth, direction, target_n, geom_n_p3, select(0u, 1u, select_coat), target_a);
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
          if(lighting_mode!=6u){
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
    let n_dot_v_p3 = saturate(dot(${independentSource ? "independent_glossy_n" : "normal"}, direction));
    var dfg = unpack2x16float(cached_dfg_u);
    if (!has_cached_dfg) {
      dfg = sample_environment_dfg(environment_dfg, environment_sampler, n_dot_v_p3, mat_roughness);
    }
    let f0_p3_lin = unpack4x8unorm(rt1_packed).rgb;
    let mat_f0_p3 = f0_p3_lin * f0_p3_lin;
    // Geometry AO was consumed only on unconditioned analytical environment
    // radiance before GI/SSSR mixing. Material micro is applied here once.
    let base_spec_ao_rgb=vec3f(base_micro_spec);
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
    var spec_weight_p3 = select(vec3f(0.0),environment_dfg_f82_multi_scatter_f90(dfg, mat_f0_p3, f82_p3, n_dot_v_p3, mat_roughness,base_f90),base_f90>0.0);
    if (tf_w_p3 > 0.0 && tf_nm_p3 > 0.5) {
      spec_weight_p3 = F_ThinFilm_Airy(n_dot_v_p3, tf_ior_p3, tf_nm_p3, spec_weight_p3, mat_f0_p3, tf_w_p3);
    }
    ${independentSource ? `if (independent_kind!=0u) {
      // True single-scatter no-Fresnel directional albedo for the original
      // independently weighted Glossy closure. Directional incident reconstruction
      // remains the existing R4/R5 product, not an exact source integral claim.
      spec_weight_p3 = mat_f0_p3 * select(0.0,authored_independent_directional_energy(independent_kind,mat_roughness,n_dot_v_p3),n_dot_v_p3>0.0);
    }` : ""}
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

  let color = direct + env;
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
        var eff_dbg_r = mat_roughness;
        if (deferred_is_water_coat(flags)) {
          let dbg_wc = deferred_decode_water_coat(flags);
          eff_dbg_r = mix(mat_roughness, dbg_wc.y, dbg_wc.x);
        }
        dbg_rgb = vec3f(eff_dbg_r);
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
${T(`  lighting_terms_store(pixel, dims, t_emit, t_sun, t_local, t_diff, env, color, t_local_diff, t_local_spec, t_ambient_fill, t_sun_diff, t_sun_spec, t_env_diff, t_gi_diff, t_env_spec, t_gi_spec, select(0.0,1.0,local_visibility_complete));
`)}  // Alpha = view-independent luminance fraction of 'color' (1 - (view-dependent env + sun specular) / color;
  // local-light and ambient-fill specular stay in). M3 energy conservation preserves the quasi-isotropic
  // hemispherical fraction smoothstep(0.35, 0.75, r) of rough non-coated specular (matching gi_surface_cache_eval_albedos
  // directBounce) so matte r=0.88..0.92 walls conserve 100% in PrevLitHistory while glossy mirrors/coats strip 100%.
  let vi_total = dot(max(color, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
  let rough_iso_vi = select(
    select(smoothstep(0.35, 0.75, mat_roughness), 0.0, has_coat),
    0.0,
    (settings.source_payload.x & 16384u) != 0u
  );
  let vi_spec = dot(max(env, vec3f(0.0)) * (1.0 - rough_iso_vi) + max(view_spec, vec3f(0.0)) * (1.0 - rough_iso_vi), vec3f(0.2126, 0.7152, 0.0722));
  let view_independent = select(1.0, saturate(1.0 - vi_spec / vi_total), vi_total > 1.0e-8);
  textureStore(hdr, vec2i(pixel), vec4f(output_radiance, view_independent));
}
`;
}

/** Assemble current low-frequency source support from the already encoded
 * real GI half receiver and local light source integrals. No new ray, light
 * sample, material evaluation or camera outgoing radiance is consumed. */
/** Sparse current primary surface radiation insertion, adapted to the
 * actual Brixelizer-GI primary radiance injection scheme (AMD FidelityFX
 * SDK v1.1.4, MIT, © Advanced Micro Devices, Inc.). EEngine reuses its
 * independently produced Native direct irradiance and actual source
 * identity, rather than camera outgoing RGB. One real source pixel per
 * 4x4 phase and one winner per existing oriented surface row. No new
 * screen-sized incident texture and no second indirect gather. */
export function opaqueDeferredPrimaryDirectFeedbackWgsl(mega:boolean,physical:boolean,sunShadows:boolean,clouds:boolean):string{return /* wgsl */`
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
${DEFERRED_CODEC_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${VIEW_GEOMETRY_WGSL}
${physical?atmosphereRuntimeWgsl()+NATIVE_SURFACE_OCCLUSION_WGSL:""}
${FOG_CORE_TYPES_WGSL}
${FOG_ANALYTIC_EXTINCTION_WGSL}
${physical&&mega?FOG_LIGHT_AIR_TRANSMITTANCE_WGSL:""}
${NATIVE_DIRECT_SOURCE_PIXEL_WGSL}
${GI_SURFACE_CACHE_LOOKUP_WGSL}
${GI_SURFACE_CACHE_PRIMARY_DIRECT_FEEDBACK_WGSL}
@group(0) @binding(0) var<uniform> settings:NativeSurfaceSettings;
@group(0) @binding(1) var<uniform> shading_view:NativeShadingView;
@group(0) @binding(2) var depth:texture_depth_2d;
@group(0) @binding(3) var rt2:texture_2d<u32>;
@group(0) @binding(4) var native_winner:texture_2d<u32>;
@group(0) @binding(5) var<storage,read> source_instances:array<EEngineInstanceRecord>;
@group(0) @binding(6) var<storage,read> source_ordinals:array<u32>;
struct PrimaryDirectControl {flags:vec4u}
@group(0) @binding(7) var<uniform> primary_control:PrimaryDirectControl;
@group(0) @binding(8) var<storage,read_write> field_winners:array<atomic<u32>>;
@group(0) @binding(15) var<uniform> primary_fog:FogParameters;
${physical&&mega?`@group(0) @binding(16) var primary_air_trans:texture_2d<f32>;@group(0) @binding(17) var primary_air_sampler:sampler;`:""}
${mega?`@group(0) @binding(10) var<storage,read> local_det:array<u32>;@group(0) @binding(11) var<storage,read> local_req:array<vec4u>;`:""}
${physical?`@group(0) @binding(12) var<uniform> native_physical_sun:PhysicalEnvironmentParameters;@group(0) @binding(14) var visible_rt0:texture_2d<f32>;`:""}
${physical&&sunShadows?`@group(0) @binding(13) var solar_mask:texture_2d<f32>;`:""}
${physical&&clouds?cloudBindingsWgsl(2,21,true):""}
struct PrimarySource {
 valid:bool, slot:u32, identity:vec4u, geometry:vec4u, p:vec3f, n:vec3f, mapped:vec3f, z:f32, pixel:vec2u,
}
fn primary_lum(e:vec3f)->f32{return dot(e,vec3f(.2126,.7152,.0722));}
fn primary_e(w:u32)->vec3f{return deferred_unpack_rgb9e5(w)*16.0;}
fn primary_valid(e:vec3f)->bool{return all(e>=vec3f(0.0))&&all(e<=vec3f(1046528.0));}
fn primary_source(id:vec2u)->PrimarySource{
 var s:PrimarySource;
 let pixel=${mega?"native_direct_source_pixel(id,primary_control.flags.x,primary_control.flags.y!=0u)":"id*4u+vec2u(primary_control.flags.x&3u,(primary_control.flags.x>>2u)&3u)"};let dims=settings.dimensions.xy;
 if any(pixel>=dims){return s;}
 let at=vec2i(pixel);let z=textureLoad(depth,at,0);let rt=textureLoad(rt2,at,0);
 if !(z>0.0&&z<=1.0)||!deferred_is_valid_pixel(rt.y,shading_view.frame_index)||(rt.y&${OPAQUE_DEFERRED_FLAG_COAT|OPAQUE_DEFERRED_FLAG_TRANSLUCENT|OPAQUE_DEFERRED_FLAG_EMISSIVE|OPAQUE_DEFERRED_FLAG_CANOPY}u)!=0u{return s;}
 let key=view_geometry_key_decode(textureLoad(native_winner,at,0).xy);
 if !key.valid||key.instance_slot>=arrayLength(&source_instances)||key.instance_slot>=arrayLength(&source_ordinals){return s;}
 let instance=source_instances[key.instance_slot];let ordinal=source_ordinals[key.instance_slot];
 if ordinal==0xffffffffu||(instance.flags&${GPU_INSTANCE_FLAGS.Active}u)==0u||(instance.flags&${GPU_INSTANCE_FLAGS.Transparent|GPU_INSTANCE_FLAGS.AlphaTested|GPU_INSTANCE_FLAGS.Unlit|GPU_INSTANCE_FLAGS.WindAnimated|GPU_INSTANCE_FLAGS.GeometryPending|GPU_INSTANCE_FLAGS.MotionInvalid}u)!=0u{return s;}
 let h=gi_clf_header();if h==0u{return s;}
 let n=deferred_unpack_oct8((rt.y>>8u)&0xffffu);let mapped=deferred_oct_decode(unpack2x16snorm(rt.x));
 if dot(n,mapped)<.98{return s;}
 let p=deferred_reconstruct_position(pixel,dims,z,settings.inverse_view_projection);
 let identity=vec4u(1u,ordinal,instance.material_handle,instance.flags);
 let geometry=vec4u(eengine_instance_product_table_slot(instance),eengine_instance_geometry_generation(instance),0u,0u);
 let slot=gi_surface_cache_primary_direct_slot(p,n,identity,geometry,gi_surface_cache_geometry[h+2u],gi_surface_cache_geometry[h+14u]);
 if slot>=arrayLength(&field_winners){return s;}
 return PrimarySource(true,slot,identity,geometry,p,n,mapped,z,pixel);
}
fn primary_winner(pixel:vec2u)->u32{return 0xffffffffu-(pixel.y*settings.dimensions.x+pixel.x);}
struct PrimaryObservation {valid:bool,e:vec3f,m:vec3f}
fn primary_observation(raw:vec4u,p:vec3f)->PrimaryObservation{
 var out:PrimaryObservation;if (raw.y&0x80000000u)==0u{return out;}
 let e=primary_e(raw.x);if !primary_valid(e){return out;}
 if !any(e>vec3f(0)){out.valid=true;return out;}
 let direction=deferred_oct_decode(bitcast<vec2f>(raw.zw));
 let distance=bitcast<f32>(raw.y&0x7fffffffu);
 let trans=${physical&&mega?"fog_light_source_transmittance(p,direction,distance,primary_fog,native_physical_sun,primary_air_trans,primary_air_sampler)":"fog_light_analytic_transmittance(p,direction,distance,false,primary_fog)"};
 if trans.w!=1.0{return out;}
 out.e=e*trans.rgb;out.m=direction*primary_lum(out.e);out.valid=primary_valid(out.e);
 return out;
}
@compute @workgroup_size(8,8) fn claim(@builtin(global_invocation_id) id:vec3u){
 let s=primary_source(id.xy);if s.valid{atomicMax(&field_winners[s.slot],primary_winner(s.pixel));}
}
@compute @workgroup_size(8,8) fn apply(@builtin(global_invocation_id) id:vec3u){
 let s=primary_source(id.xy);if !s.valid{return;}
 if atomicLoad(&field_winners[s.slot])!=primary_winner(s.pixel)||(primary_control.flags.w&4u)==0u{return;}
 let dims=settings.dimensions.xy;let p=vec2i(s.pixel);
 var le=vec3f(0.0);var lm=vec3f(0.0);var localOk=(primary_control.flags.w&2u)!=0u;
 ${mega?`
 let np=dims.x*dims.y;let detBase=2u*np+((np+1u)>>1u)+((np+31u)>>5u);
 let tile=native_direct_source_tile_index(id.xy,dims.x);
 let at=detBase+4u*tile;
 var detOk=primary_control.flags.z==0u;var need=(primary_control.flags.w&1u)!=0u||primary_control.flags.z==0u;
 if primary_control.flags.z!=0u&&at+3u<arrayLength(&local_det){
   let raw=vec4u(local_det[at],local_det[at+1u],local_det[at+2u],local_det[at+3u]);
   let d=primary_observation(raw,s.p);if d.valid{le=d.e;lm=d.m;detOk=true;}
   let idx=s.pixel.y*dims.x+s.pixel.x;let wi=2u*np+((np+1u)>>1u)+(idx>>5u);
   need=need||((local_det[wi]>>(idx&31u))&1u)!=0u;
 }
 if detOk&&!need{localOk=true;}
 if detOk&&need{
   let compact=primary_control.flags.y!=0u;let sw=(dims.x+1u)>>1u;let sh=select(dims.y,(dims.y+1u)>>1u,compact);let nc=sw*sh;
   let q=vec2u(s.pixel.x>>1u,select(s.pixel.y,s.pixel.y>>1u,compact));let ri=q.y*sw+q.x;
   if nc+tile<arrayLength(&local_req)&&ri<nc{
     let req=local_req[ri];
     // The actual same-pixel stochastic proposal is complete or pending.
     // No neighbouring positive-subset normalization or camera history.
     if (req.y&(1u<<22u))==0u&&(req.y&(1u<<17u))!=0u&&(req.y&(1u<<16u))!=0u{
       if req.x==0u{localOk=true;}else{
         let d=primary_observation(local_req[nc+tile],s.p);
         if d.valid{le+=d.e;lm+=d.m;localOk=true;}
       }
     }
   }
 }
 `:""}
 if !localOk||!primary_valid(le){return;}
 var solar=vec3f(0.0);var solarOk=true;
 ${physical?`
 if native_physical_sun.moon_intensity>0.0&&native_physical_sun.moon_direction_world.y>-.15{solarOk=false;}
 if native_physical_sun.solar_disabled==0u&&any(native_physical_sun.sun_irradiance>vec3f(0.0))&&native_physical_sun.sun_direction_world.y>-.15{
   var vis=vec3f(1.0);
   let flags=textureLoad(rt2,p,0).y;
   ${sunShadows?`if (flags&${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u)!=0u{let sv=textureLoad(solar_mask,p,0);if sv.a>0.0{solarOk=false;}else{vis=clamp(sv.rgb,vec3f(0.0),vec3f(1.0));}}`:""}
   let micro=native_micro_aperture(dot(s.mapped,normalize(native_physical_sun.sun_direction_world)),textureLoad(visible_rt0,p,0).a);
   let gas=fog_light_solar_transmittance(s.p,normalize(native_physical_sun.sun_direction_world),primary_fog);
   if gas.w!=1.0{solarOk=false;}else{
     solar=atmosphere_sun_irradiance_uniform(s.p,native_physical_sun)*min(vis,vec3f(micro))*gas.rgb;
   }
   ${clouds?"solar*=cloud_solar_world(s.p);":""}
 }
 `:""}
 if !solarOk||!primary_valid(solar){return;}
 let h=gi_clf_header();if h==0u{return;}
 // Direct injection uses the actual selected source position/interval and
 // the shared physical gas/Air result. Unknown samples never commit a cell.
 let _committed=gi_surface_cache_primary_direct_apply(s.slot,s.p,s.n,s.identity,s.geometry,gi_surface_cache_geometry[h+2u],gi_surface_cache_geometry[h+14u],gi_surface_cache_geometry[h+3u],le,lm,solar,true,${physical?"true":"false"});
}
`;}
