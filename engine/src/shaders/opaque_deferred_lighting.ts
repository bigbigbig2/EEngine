/**
 * Wave 1 G-Buffer-First Compact Deferred Lighting Shaders.
 *
 * Splits opaque shading by actual local and environment visibility:
 *   - Pass 1 (`NativeSurface/GBuffer`): VisBuffer + VT + Weather/Foliage -> writes
 *     `deferred_gbuf` (`2 x rgba32uint` 2d-array, Layer 0 = 16 B/px fast path, Layer 1 sparse)
 *     using the single shared codec in `deferred_surface_read.ts` (Wave 2 swaps to Split MRT).
 *   - Pass 2A (`opaqueDeferredLocalLightWgsl`): Clustered Local Lights + Hardware LTC Texture LUT +
 *     Hardware Local VSM Compare -> writes 8 B/px `rgba16float` `local_direct`.
 *   - Pass 2B (`opaqueDeferredEnvironmentWgsl`): Physical Sun Direct (conditional Sun Shadow/Clouds), authored IBL, VBAO and real material closures.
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
  LIGHTING_GGX_WGSL,
  LIGHTING_BRDF_TYPES_WGSL,
  OPENPBR_CLOSURE_MATH_WGSL,
  AUTHORED_INDEPENDENT_CLOSURE_WGSL
} from "./lighting_brdf.js";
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
import { WORLD_INCIDENT_FIELD_WGSL,worldProbeBindingsWgsl } from "./transport/incident_directional_field.js";
import { INCIDENT_BASE_PROJECTED_KERNEL_WGSL,INCIDENT_HEMISPHERE_TRANSFER_WGSL } from "./transport/incident_hemisphere_transfer.js";
import { PRIMARY_INCIDENT_DISPLAY_WGSL } from "./transport/primary_incident_display.js";
import { primaryProbeReconstructWgsl } from "./transport/primary_probe_reconstruct.js";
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
/** R0.19 sparse closure wave-spill control buffer binding inside Group 0 of the env-gi pass (disjoint from refl_secondary=17). */
export const OPAQUE_DEFERRED_ENV_CLOSURE_CTRL_BINDING = 18;
export const OPAQUE_DEFERRED_INCIDENT_BINDING=19;
export const OPAQUE_DEFERRED_EXACT_OPTICAL_BINDING=17;
export const OPAQUE_DEFERRED_INCIDENT_FIELD_BINDING=23;
export const OPAQUE_DEFERRED_WORLD_INCIDENT_BINDING=26;
export const OPAQUE_DEFERRED_INCIDENT_VISIBILITY_BINDING=24;
export const OPAQUE_DEFERRED_OPTICAL_RADIANCE_BINDING=25;
export const OPAQUE_DEFERRED_PRIMARY_REQUEST_BINDING=8;
export const OPAQUE_DEFERRED_PRIMARY_RESULT_BINDING=20;
/** Phase 6 Wave 6L sparse extended-tile indirect jobs buffer binding inside Group 0 of EnvGiFast/EnvGiExt. */
export const OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING = 21;
/** Wave 4.8D per-8x8-tile local-light active mask binding inside Group 0 of EnvGiFast/EnvGiExt. */
export const OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING = 22;
/** Wave 4.8H-3 inline opaque aerial perspective LUT bindings inside Group 1 (strictly disjoint from terms & clouds). */
export const OPAQUE_DEFERRED_AERIAL_TRANSMITTANCE_BINDING = 28;
export const OPAQUE_DEFERRED_AERIAL_PERSPECTIVE_BINDING = 29;
/** Wave 4.8H-6B inline precomputed analytic height fog bindings inside Group 1 (0 extra storage buffers, <= 16 textures). */
export const OPAQUE_DEFERRED_FOG_INSCATTER_BINDING = 30;
export const OPAQUE_DEFERRED_FOG_HORIZON_BINDING = 31;
export const OPAQUE_DEFERRED_FOG_PARAMS_BINDING = 32;
export const OPAQUE_DEFERRED_FOG_FRAME_BINDING = 33;
/** Lighting-term record: 14 x u32 (28 x f16) per pixel: 5 closure terms, attributed flag, total, local_diff, sun_diff_lum, local_spec. */
export const OPAQUE_DEFERRED_LIGHTING_TERMS_WORDS = 14;
export const OPAQUE_DEFERRED_LIGHTING_TERMS_BYTES = OPAQUE_DEFERRED_LIGHTING_TERMS_WORDS * 4;
/** Extended RGB lighting terms: six u32 (12 f16) per pixel: sun diffuse/specular and environment diffuse/specular. */
export const OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_WORDS = 6;
export const OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_BYTES = OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_WORDS * 4;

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
  directLoad = false
): string {
  const mathWgsl = aoMode !== "off" ? INLINE_VBAO_MATH_WGSL : "";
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
@group(0) @binding(6) var<storage, read> deferred_closure_pool: array<vec4u>;${profile.primaryVisibility?`\n@group(0) @binding(${OPAQUE_DEFERRED_PRIMARY_REQUEST_BINDING}) var<storage,read_write> primary_visibility_requests:array<vec4u>;`:""}${terms ? "\n@group(0) @binding(7) var local_terms_out: texture_storage_2d<rgba32uint, write>;" : ""}${includeWaveCtrl ? "\n@group(0) @binding(11) var<storage, read> deferred_closure_ctrl: array<u32>;\noverride CLOSURE_WAVE_SPILL: bool = false;" : ""}

// Group 1: Local lighting (read-only lighting_directory -> Turing L1 RO cache) and AO
@group(1) @binding(0) var<storage, read> node: array<u32>;
${localLighting.declarations}
${directoryDecl}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${profile.localShadows ? `@group(1) @binding(10) var local_shadow_mask: texture_2d<u32>;` : ""}
${deferredLocalOcclusionFunctionWgsl(profile.ambientOcclusion)}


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
  ${profile.primaryVisibility?`let selected=native_primary_visibility_demand;
  let primary_index=pixel.y*dims.x+pixel.x;
  if selected.valid==1u {
    let weighted=(selected.diffuse+selected.specular)*local_sample.a*pre_exp;
    primary_visibility_requests[primary_index]=vec4u(selected.tuple+1u,bitcast<vec3u>(weighted));
  } else if selected.valid==2u {primary_visibility_requests[primary_index]=vec4u(0xffffffffu,0u,0u,0u);}`:""}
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
  const { hasShadowedRect, hasInd, hasAuthoredRect, hasScratchHdr, useSubgroups = false } = opts;
  const needRanges = hasShadowedRect;
  const needMeta = hasAuthoredRect;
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
${localLightConsumerHelpersWgsl("local_data", "local_light")}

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
                      ""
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
  const { hasShadowedRect, hasInd, hasAuthoredRect, hasScratchHdr } = opts;
  const needRanges = hasShadowedRect;
  const needMeta = hasAuthoredRect;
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
${localLightConsumerHelpersWgsl("local_data", "local_light")}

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
      ""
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
  const { localShadows, hasInd, hasPrevRectHdr } = opts;
  const needRanges = localShadows;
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
${localLightConsumerHelpersWgsl("local_data", "local_light")}

// 1.5 KiB LDS active punctual light cache (zero depth/AABB/culling scratch, zero LDS atomic contention).
var<workgroup> wg_p_pos_invd: array<vec4f, 24>; // xyz=pos, w=inv_cutoff (0 if unbounded)
var<workgroup> wg_p_col_rad: array<vec4f, 24>;  // xyz=color, w=max(radius, 0)
var<workgroup> wg_p_dir_cone: array<vec4f, 24>; // xyz=dir, w=coneCos
var<workgroup> wg_p_info: array<vec4u, 24>;     // x=kind|(flags<<2)|(shid<<18), y=bitcast(bnd2), z=penumbraCos, w=smooth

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
    let tuple = local_light_all_tuple(lid);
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
        ""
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
                    ""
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
  readonly hasPrevRectHdr: boolean;
}

/**
 * Pass 2A-2b (Wave 4.8H-3): Ultra-lean (~30 VGPR, 0 spill) indirect punctual kernel dedicated to
 * independent source closures (`legacy-diffuse-glossy`). Compiled and dispatched ONLY when
 * `hasIndependentSourceClosures === true` (0 B / 0 dispatches on OpenPBR scenes like Atrium/Barcelona/Lone Monk).
 */
export function opaqueDeferredLocalPunctualIndFastWgsl(opts: LocalPunctualIndFastOptions): string {
  const { localShadows, hasPrevRectHdr } = opts;
  const needRanges = localShadows;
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
${localLightConsumerHelpersWgsl("local_data", "local_light")}

var<workgroup> wg_p_pos_invd: array<vec4f, 24>;
var<workgroup> wg_p_col_rad: array<vec4f, 24>;
var<workgroup> wg_p_dir_cone: array<vec4f, 24>;
var<workgroup> wg_p_info: array<vec4u, 24>;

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
    let tuple = local_light_all_tuple(lid);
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
      ""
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
  const { localShadows, hasRectAreaLights, hasAuthoredRect, hasPrevRectHdr, hasInd = false } = opts;
  const needRanges = localShadows;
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
${localLightConsumerHelpersWgsl("local_data", "local_light")}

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
      ""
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
          ""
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

/** Direct solar and environment evaluation; actual directional incident irradiance replaces diffuse sky when requested. */
export function opaqueDeferredEnvironmentWgsl(
  profile: OpaqueDeferredLightingDescriptorProfile,
  useF16 = false,
  envSplitMode: "none" | "fast" | "ext" = "none",
  useSubgroups = false
): string {
  const fastSplit = envSplitMode === "fast";
  const extSplit = envSplitMode === "ext";
  const useFastSubgroups = false;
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
${DEFERRED_SETTINGS_AND_VIEW_WGSL}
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
${profile.incidentTransport?WORLD_INCIDENT_FIELD_WGSL+PRIMARY_INCIDENT_DISPLAY_WGSL+LIGHTING_BRDF_TYPES_WGSL+LIGHTING_GGX_WGSL+INCIDENT_BASE_PROJECTED_KERNEL_WGSL+INCIDENT_HEMISPHERE_TRANSFER_WGSL:""}
${independentSource||profile.incidentTransport?AUTHORED_INDEPENDENT_CLOSURE_WGSL:""}
${independentSource?AUTHORED_INDEPENDENT_DIRECTIONAL_ENERGY_WGSL:""}
${ENVIRONMENT_BRDF_WGSL}
${SPECULAR_AMBIENT_OCCLUSION_WGSL}
${NATIVE_DIFFUSE_AO_WGSL}
${LINEAR_REC709_TO_REC2020_WGSL}

${DEFERRED_CODEC_WGSL}
${SPARSE_CLOSURE_POOL_READ_WGSL}
${DEFERRED_RECONSTRUCT_POSITION_WGSL}

// Group 0: Split Unified MRT G-Buffer (RT0/RT1/RT2/RT3), depth, HDR, temporal response, optional inline Reflections, local direct
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var deferred_rt0: texture_2d<f32>;
@group(0) @binding(2) var scene_depth: texture_depth_2d;
@group(0) @binding(3) var hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var temporal_response: texture_storage_2d<rgba8unorm, write>;${T(`
// Lighting terms, 14 x u32 (28 x f16) per pixel, linear Rec.709 x pre-exposure:
// [0..3]:   [emit.rg][emit.b sun.r][sun.gb][local.rg]
// [4..7]:   [local.b diff.r][diff.gb][spec.rg][spec.b attributed]
// [8..11]:  [total.rg][total.b local_diff.r][local_diff.gb][sun_diff_lum 0]
// [12..13]: [local_spec.rg][local_spec.b padding]
// All local sub-terms (local_diff, local_spec) are direct RGB writers across Direct + MegaLights.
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
  sun_diff: vec3f,
  sun_spec: vec3f,
  env_diff: vec3f,
  env_spec: vec3f,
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
  let sd = lighting_terms_finite(sun_diff, s);
  let ss = lighting_terms_finite(sun_spec, s);
  let ed = lighting_terms_finite(env_diff, s);
  let es = lighting_terms_finite(env_spec, s);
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
  lighting_terms[i + 13u] = pack2x16float(vec2f(ls.z, 0.0));
  let j = (pixel.y * dims.x + pixel.x) * ${OPAQUE_DEFERRED_LIGHTING_TERMS_EXT_WORDS}u;
  lighting_terms_ext[j + 0u] = pack2x16float(sd.xy);
  lighting_terms_ext[j + 1u] = pack2x16float(vec2f(sd.z, ss.x));
  lighting_terms_ext[j + 2u] = pack2x16float(ss.yz);
  lighting_terms_ext[j + 3u] = pack2x16float(ed.xy);
  lighting_terms_ext[j + 4u] = pack2x16float(vec2f(ed.z, es.x));
  lighting_terms_ext[j + 5u] = pack2x16float(es.yz);
}`)}
${
  inlineAerial || inlineAnalyticFog
    ? `var<workgroup> wg_cam_b: vec3f;`
    : ""
}
${
  ""
}
@group(0) @binding(7) var local_direct_in: texture_2d<f32>;
@group(0) @binding(8) var deferred_rt1: texture_2d<f32>;
@group(0) @binding(9) var deferred_rt2: texture_2d<u32>;
@group(0) @binding(10) var<storage, read> deferred_closure_pool: array<vec4u>;
@group(0) @binding(${OPAQUE_DEFERRED_ENV_CLOSURE_CTRL_BINDING}) var<storage, read> deferred_closure_ctrl: array<u32>;
${profile.incidentTransport?`
@group(0) @binding(${OPAQUE_DEFERRED_INCIDENT_BINDING}) var current_incident_representative:texture_2d<u32>;
@group(0) @binding(${OPAQUE_DEFERRED_INCIDENT_FIELD_BINDING}) var<storage,read> current_incident_field:array<PrimaryIncidentDisplay>;
@group(0) @binding(${OPAQUE_DEFERRED_INCIDENT_VISIBILITY_BINDING}) var current_incident_visibility:texture_2d<u32>;
${primaryProbeReconstructWgsl(false)}
${worldProbeBindingsWgsl(0,OPAQUE_DEFERRED_WORLD_INCIDENT_BINDING,true,!extSplit)}
${!extSplit?`// Share a real representative base kernel, not representative RGB. Every
// receiver still uses its own exact geometry weights, and the selected
// actual angular observation supplies the compensated material difference.
var<workgroup> world_ref_material:array<StandardMaterial,2>;
var<workgroup> world_ref_geometry:array<SurfaceGeometry,2>;
var<workgroup> world_ref_projection:array<IncidentHemisphereTransferResult,2>;
var<workgroup> world_ref_kernel:array<vec3f,8>;
fn world_reference_prefetch(pixel:vec2u,point:vec3f,ng:vec3f,lane:u32){
 let first=atomicLoad(&wp_tile_first);let second=atomicLoad(&wp_tile_second);
 let representative=lane==first||lane==second;
 if representative{
  let tile=select(0u,1u,lane==second);let rt2=textureLoad(deferred_rt2,vec2i(pixel),0).xy;let f0r=textureLoad(deferred_rt1,vec2i(pixel),0);
  let diff=textureLoad(deferred_rt0,vec2i(pixel),0);let normal=deferred_oct_decode(unpack2x16snorm(rt2.x));
  var m:StandardMaterial;m.diffuse=diff.rgb*diff.rgb;m.specularF0=f0r.rgb*f0r.rgb;m.specularF90=deferred_base_f90(f0r.a);m.roughness=deferred_decode_base_roughness(f0r.a);
  m.energyCompensation=vec3f(1.0);m.opacity=1.0;m.f82Tint=vec3f(1.0);m.independentGlossyNormal=normal;
  if closure_pool_active(){let s1=closure_pool_load_slab1(pixel);m.specularF90=closure_slab1_f90(s1,m.specularF90);${independentSource?`m.independentKind=closure_slab1_independent_kind(s1);m.independentGlossyNormal=closure_slab1_independent_normal(s1,normal);`:""}}
  // The shared control may omit complicated sublobes, because the actual
  // per-pixel kernel correction below restores their contribution. It is
  // never substituted for the actual Native material response.
  let g=SurfaceGeometry(normal,ng,point,normalize(settings.camera_position_exposure.xyz-point));
  world_ref_material[tile]=m;world_ref_geometry[tile]=g;
  var dummy:WorldIncidentField;dummy.coeff[0].w=1.0;dummy.coeff[8].w=-1.0;
  world_ref_projection[tile]=incident_hemisphere_transfer(dummy,m,g,world_incident_transfer,environment_sampler);
 }
 workgroupBarrier();
 if lane<8u{let tile=lane/4u;let draw=wp_tile_draws[lane];var value=vec3f(0.0);
  if draw.factor>0.0&&iht_unit(draw.sample.directionState.xyz){value=incident_base_projected_kernel(world_ref_material[tile],world_ref_geometry[tile],draw.sample.directionState.xyz);}
  world_ref_kernel[lane]=value;
 }
 workgroupBarrier();
}`:""}

${profile.exactOptical?`@group(0) @binding(${OPAQUE_DEFERRED_EXACT_OPTICAL_BINDING}) var exact_optical_map:texture_2d<u32>;
@group(0) @binding(${OPAQUE_DEFERRED_OPTICAL_RADIANCE_BINDING}) var<storage,read> exact_optical_radiance:array<vec4f>;`:""}
`:""}
${profile.primaryVisibility?`@group(0) @binding(${OPAQUE_DEFERRED_PRIMARY_RESULT_BINDING}) var<storage,read> primary_visibility_result:array<vec4u>;`:""}
${fastSplit ? `@group(0) @binding(${OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING}) var<storage, read_write> env_ext_jobs: array<atomic<u32>>;\n@group(0) @binding(${OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING}) var<storage, read> local_tile_active: array<u32>;` : extSplit ? `@group(0) @binding(${OPAQUE_DEFERRED_ENV_EXT_JOBS_BINDING}) var<storage, read> env_ext_jobs: array<u32>;\n@group(0) @binding(${OPAQUE_DEFERRED_LOCAL_TILE_ACTIVE_BINDING}) var<storage, read> local_tile_active: array<u32>;` : ""}

${fastSplit || extSplit ? "const CLOSURE_WAVE_SPILL: bool = false;" : "override CLOSURE_WAVE_SPILL: bool = false;"}${
  ""
}${
  !fastSplit&&!profile.incidentTransport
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

// Group 1: Environment IBL and 1-tap Hybrid Sun Shadow Mask (zero standalone AO texture)
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${!profile.incidentTransport||hasDebugView?"@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;":""}
${!profile.incidentTransport?"@group(1) @binding(6) var environment_specular: texture_2d<f32>;":"@group(1) @binding(6) var world_incident_transfer: texture_2d_array<f32>;"}
@group(1) @binding(7) var environment_dfg: texture_2d<f32>;
${deferredEnvOcclusionFunctionWgsl(profile.ambientOcclusion, extSplit)}
${
  sunShadows
    ? `@group(1) @binding(${DEFERRED_SUN_SHADOW_MASK_BINDING}) var sun_shadow_mask: texture_2d<f32>;`
    : ""
}
@group(1) @binding(15) var environment_sampler: sampler;
${
  ""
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
      inlineAerial || inlineAnalyticFog
        ? `let vm_wg = settings.view_matrix;
    let cam_b_wg = vec3f(vm_wg[0].z, vm_wg[1].z, vm_wg[2].z);
    wg_cam_b = cam_b_wg;${
      ""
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
      inlineAerial || inlineAnalyticFog
        ? `let vm_wg = settings.view_matrix;
    let cam_b_wg = vec3f(vm_wg[0].z, vm_wg[1].z, vm_wg[2].z);
    wg_cam_b = cam_b_wg;${
      ""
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
    hasAo
      ? `${
          hasAo
            ? `if (lid < 36u) {
    let lx = i32(lid % 6u);
    let ly = i32(lid / 6u);
    let half_hi = vec2i((dims + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
    let gcoord = clamp(wg_half_origin + vec2i(lx, ly), vec2i(0), half_hi);${
      hasAo
        ? `


    let need_vbao_tile = ${
      "true"
    };
    if (need_vbao_tile) {
      wg_vbao_half[lid] = textureLoad(vbao_half_in, gcoord, 0).xy;
    }`
        : ""
    }${
      ""
    }
  }`
            : ""
        }${
          ""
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
  ${independentSource ? "var fast_ind_kind = 0u;\n  var fast_ind_delta = false;\n  var fast_ind_n_oct = 0u;" : ""}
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
                ${independentSource ? "fast_ind_kind = closure_slab1_independent_kind(env_s1_chk);\n                fast_ind_delta = closure_slab1_independent_delta(env_s1_chk);\n                fast_ind_n_oct = env_s1_chk.slab1.w;" : ""}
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
  ${profile.incidentTransport&&!extSplit?`var worldCachePoint=vec3f(1.0e35);var worldCacheNg=vec3f(0.0,1.0,0.0);
  if all(pixel<dims){let z=textureLoad(scene_depth,vec2i(pixel),0);let flags=textureLoad(deferred_rt2,vec2i(pixel),0).y;
   if z>0.0&&z<=1.0&&deferred_is_valid_pixel(flags,shading_view.frame_index){worldCachePoint=deferred_reconstruct_position(pixel,dims,z,settings.inverse_view_projection);worldCacheNg=deferred_unpack_oct8((flags>>8u)&0xffffu);}}
  wp_tile_prefetch(worldCachePoint,worldCacheNg,lid,incident_sample_hash(tile_xy.x^incident_sample_hash(tile_xy.y)^incident_sample_hash(shading_view.frame_index)));
  world_reference_prefetch(pixel,worldCachePoint,worldCacheNg,lid);`:""}
  ${
    !extSplit && !fastSplit && (hasAo || inlineAerial || inlineAnalyticFog)
      ? `{
    let wg_half_origin = vec2i(tile_xy * 4u) - vec2i(1);
    let lx = i32(lid % 6u);
    let ly = i32(lid / 6u);
    ${
      hasAo
        ? `let sp_vbao_t = settings.source_payload.x;

    let need_vbao_tile = ${
      "true"
    };
    if (need_vbao_tile && lid < 36u) {
      let v_half_hi = vec2i((dims + vec2u(1u)) >> vec2u(1u)) - vec2i(1);
      let vcoord = clamp(wg_half_origin + vec2i(lx, ly), vec2i(0), v_half_hi);
      wg_vbao_half[lid] = textureLoad(vbao_half_in, vcoord, 0).xy;
    }`
        : ""
    }
    ${
      inlineAerial || inlineAnalyticFog
        ? `if (lid == 0u) {
      let vm_wg = settings.view_matrix;
      let cam_b_wg = vec3f(vm_wg[0].z, vm_wg[1].z, vm_wg[2].z);
      wg_cam_b = cam_b_wg;${
        ""
      }
    }`
        : ""
    }
    ${
      ""
    }
    ${
      ""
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
  ${independentSource ? "let independent_kind = fast_ind_kind;\n  let independent_delta = fast_ind_delta;\n  let independent_glossy_n = select(normal, deferred_oct_decode(unpack2x16snorm(fast_ind_n_oct)), independent_kind != 0u && fast_ind_n_oct != rt2.x);" : ""}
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
    lighting_terms_store(pixel, dims, vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), 0.0);`)}
    return;
  }
  let rt2 = textureLoad(deferred_rt2, vec2i(pixel), 0).xy;
  let flags = rt2.y;
  if (!deferred_is_valid_pixel(flags, shading_view.frame_index)) {
    // Valid-depth pixels absent from deferred RT2 belong to direct/unlit Pass 1 bins. Preserve them!${T(`
    lighting_terms_store(pixel, dims, vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), 0.0);`)}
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
  let independent_delta = closure_slab1_independent_delta(env_s1);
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
  var incident_complete=true;
  var incident_reactivity=0.0;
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
  var t_diff = vec3f(0.0);
  var t_env_diff = vec3f(0.0);
  var t_env_spec = vec3f(0.0);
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
      ${profile.primaryVisibility?`let vis_result=primary_visibility_result[pixel.y*dims.x+pixel.x];
      local_visibility_complete=vis_result.x==0u;
      let local_rad=(local_product.rgb+select(vec3f(0.0),bitcast<vec3f>(vis_result.yzw),local_visibility_complete))*inv_pre_exp;`:`let local_rad = local_product.rgb * inv_pre_exp;`}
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
      ? `${hasDebugView ? "var vsm_debug_active = false;\n  var vsm_debug_rgb = vec3f(0.0);" : ""}`
      : ""
  }
  let position = deferred_reconstruct_position(pixel, dims, reverse_z, settings.inverse_view_projection);
  {
    view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
    direction = native_safe_normal(settings.camera_position_exposure.xyz - position, normal);
    ${
      profile.physicalSun
        ? /* wgsl */ `let direct_enabled = (lighting_mode == 0u) || (lighting_mode == 4u);
    let sun_active = (native_physical_sun.solar_disabled == 0u) &&
      any(native_physical_sun.sun_irradiance > vec3f(0.0)) &&
      (native_physical_sun.ground_sun_transmittance.w>0.5||native_physical_sun.sun_direction_world.y > -0.15);
    let moon_active = native_physical_sun.ground_sun_transmittance.w<=0.5 && (native_physical_sun.moon_intensity > 0.0) &&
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
            select(g_ind * g_ind,vec3f(0.0),independent_delta),
            mat_roughness,
            normal,
            independent_glossy_n,
            direction,
            sun_dir,
            native_physical_sun.sun_angular_radius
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
        ${hasDebugView ? " dbg_sun_vis = max(vd.r, max(vd.g, vd.b));" : ""}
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
            let coat_a = sqrt(coat_a_raw * coat_a_raw + (0.0625*native_physical_sun.sun_angular_radius*native_physical_sun.sun_angular_radius));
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
        let coat_a = sqrt(coat_a_raw * coat_a_raw + (0.0625*native_physical_sun.sun_angular_radius*native_physical_sun.sun_angular_radius));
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
        let vis = max(vis_rgb.r, max(vis_rgb.g, vis_rgb.b));${hasDebugView ? "\n        dbg_sun_vis = vis;" : ""}
        let receives_shadow = (flags & ${OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW}u) != 0u;
        if (!(${sunShadows ? "receives_shadow && vis == 0.0" : "false"})) {
          var incident = wg_sun_base_irr;
          if (view_depth >= 500.0) {
            incident = atmosphere_sun_irradiance_uniform(position, native_physical_sun);
          }
          ${clouds ? "incident *= cloud_solar_world(position);" : ""}
          incident *= select(vec3f(1.0), vis_rgb / max(vis, 1.0e-4), vis > 1.0e-4);
          let base_a_raw = mat_roughness * mat_roughness;
          let alpha2_s_base = base_a_raw * base_a_raw + (0.0625*native_physical_sun.sun_angular_radius*native_physical_sun.sun_angular_radius);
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

  // Phase 2: Base/Coat/Translucency Environment IBL.
  // Fold diffuse * base_attenuation into direct BEFORE Phase 3 reflections and pack coat_rad_baseline into rgb9e5.
  var radiance = vec3f(0.0);
  ${profile.incidentTransport?"var incident_specular=vec3f(0.0);":""}
  var coat_rad_packed = 0u;
  var base_attenuation = vec3f(1.0);
  var coat_fresnel_val = 0.0;
  var coat_specular_ao = 1.0;
  var base_micro_spec=1.0;
  var fuzz_atten_p3 = 1.0;
  var aniso_s_p3 = 0.0;
  var aniso_t_p3 = vec3f(0.0);

  ${fastSplit && !independentSource ? "var cached_spec_weight = vec3f(0.0);\n  var has_cached_spec_weight = false;" : ""}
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


    ${
      `${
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
      `var diffuse_direction = normal;
    ${
      hasAo
        ? `if (ao_screen < 1.0) {
      diffuse_direction = native_safe_normal(normal + select(normal, vbao_unpack_oct8(bent_packed), bent_packed != 0xffffffffu), normal);
    }`
        : ""
    }
    ${profile.incidentTransport?`
    // The display bank owns the actual shared directional estimate already
    // integrated against each representative kernel, including observed
    // higher-order remainder. One mass-weighted actual stratum angle corrects
    // to the pixel Native BRDF; matching materials need no high-band
    // resampling. No per-pixel LUT, SH rotation, or new physical ray.
    // Unknown angular work stays incomplete; this is not a claim of
    // complete high-frequency radiance or exact spatial visibility.
    let rv=(vec2f(pixel)+0.5)/vec2f(dims);let inv=settings.inverse_view_projection;
    let hw=(inv*vec4f(rv.x*2.0-1.0,1.0-rv.y*2.0,reverse_z,1.0)).w;
    let mx=inv[0]*(2.0/f32(dims.x));let my=-inv[1]*(2.0/f32(dims.y));
    let dx=(mx.xyz-position*mx.w)/(hw+mx.w);let dy=(my.xyz-position*my.w)/(hw+my.w);
    let currentNg=deferred_unpack_oct8((flags>>8u)&0xffffu);
    let rawSlot=textureLoad(current_incident_visibility,vec2i(pixel),0).x;
    let wants_diffuse=any(mat_diffuse>vec3f(0.0))${independentSource?"&&(independent_kind==0u||n_dot_v>0.0)":""};
    let wants_specular=${independentSource?"select(base_f90>0.0,any(mat_f0>vec3f(0.0))&&dot(independent_glossy_n,direction)>0.0,independent_kind!=0u)":"base_f90>0.0"};
    let wants_continuous_specular=wants_specular${independentSource?"&&!independent_delta":""};

    if wants_diffuse||wants_continuous_specular {
      // Direct consumption of the one scene-owned physical field. The same
      // measured world-to-receiver weights and true four stratum estimators
      // used by secondary transport are shared in the tile; no world-derived
      // screen representative, radiance history or duplicated transfer pass.
      var m:StandardMaterial;
          m.diffuse=mat_diffuse;m.roughness=mat_roughness;m.specularF0=mat_f0;m.specularF90=base_f90;
          m.energyCompensation=vec3f(1.0);m.opacity=1.0;m.f82Tint=vec3f(1.0);
          m.independentKind=${independentSource?"independent_kind":"0u"};m.independentGlossyNormal=${independentSource?"independent_glossy_n":"normal"};
          ${fastSplit?"":`m.coatFactor=select(0.0,1.0,has_coat);
          if HAS_SLAB2&&env_s2.valid{
           m.f82Tint=closure_slab2_f82_tint(env_s2);m.anisotropyStrength=aniso_s_p3;m.anisoTangent=aniso_t_p3;
           m.thinFilmWeight=closure_slab2_thin_film_weight(env_s1,env_s2);
           m.thinFilmThicknessNm=closure_slab1_thin_film_nm(env_s1);m.thinFilmIor=closure_slab2_thin_film_ior(env_s1,env_s2);
           m.fuzzWeight=closure_slab2_fuzz_weight(env_s2);m.translucencyWeight=select(0.0,closure_slab2_translucency_weight(env_s2),has_translucent);
          }`}
          let g=SurfaceGeometry(normal,currentNg,position,direction);
      var world:ViewIncidentField;var sharedTile=2u;
      ${!extSplit?`sharedTile=wp_tile_index(wp_cell(position));if sharedTile<2u{world=wp_tile_sample(sharedTile,lid);if !world_field_available(world.field){sharedTile=2u;}}`:""}
      if sharedTile>=2u{world=worldProbeSample(position,currentNg);}
      if world_field_available(world.field){
        incident_complete=world_field_known(world.field);
        let n=clamp(world.field.coeff[0].w,0.0,32.0);
        incident_reactivity=1.0-n/(1.0+n);
        var irradiance=world_field_irradiance_signed(world.field,normal);
        var projection:IncidentHemisphereTransferResult;
        if wants_continuous_specular{
          ${!extSplit?`if sharedTile<2u{projection=world_ref_projection[sharedTile];incident_specular=iht_apply_projection(world.field,projection);}else{projection=incident_hemisphere_transfer(world.field,m,g,world_incident_transfer,environment_sampler);incident_specular=projection.radiance;}`:`projection=incident_hemisphere_transfer(world.field,m,g,world_incident_transfer,environment_sampler);incident_specular=projection.radiance;`}
        }
        var massSum=0.0;
        let actualGroup=incident_sample_hash((pixel.y*dims.x+pixel.x)^incident_sample_hash(shading_view.frame_index+0x71239u))&3u;
        for(var angle=0u;angle<4u;angle++){
          let sample=world.samples[angle];let mass=sample.weightedLi.w;let wi=sample.directionState.xyz;
          if !(mass>=0.0&&mass<3.402823466e38){incident_complete=false;continue;}massSum+=mass;
          if mass<=0.0{continue;}
          if !iht_unit(wi)||!iht_finite(sample.weightedLi.xyz){incident_complete=false;continue;}
          if sample.directionState.w!=1.0{incident_complete=false;}
          // For a shared tile the compensated sample mass need not sum to
          // one on a particular draw. Never renormalize away its probability.
          if wants_diffuse{let cosine=select(0.0,max(dot(normal,wi),0.0),dot(currentNg,wi)>0.0);
            irradiance+=sample.weightedLi.xyz*(cosine-world_irradiance_kernel_projected(normal,wi))*mass;}
          if wants_continuous_specular{
            ${!extSplit?`if sharedTile<2u{
              let referenceKernel=world_ref_kernel[sharedTile*4u+angle];
              incident_specular+=sample.weightedLi.xyz*(referenceKernel-iht_kernel_projected(projection,wi))*mass;
              // One exactly uniform group supplies the genuine difference
              // between this pixel and the shared reference kernel. All four
              // physical strata have positive probability; pay its exact 4x PDF.
              if angle==actualGroup{let k=incident_base_projected_kernel(m,g,wi);incident_specular+=sample.weightedLi.xyz*(k-referenceKernel)*(4.0*mass);}
            }else{let k=incident_base_projected_kernel(m,g,wi);incident_specular+=sample.weightedLi.xyz*(k-iht_kernel_projected(projection,wi))*mass;}`:`let k=incident_base_projected_kernel(m,g,wi);incident_specular+=sample.weightedLi.xyz*(k-iht_kernel_projected(projection,wi))*mass;`}
          }
        }
        if sharedTile>=2u{incident_complete=incident_complete&&abs(massSum-1.0)<=0.002;}
        if wants_diffuse{
          diffuse=irradiance*mat_diffuse*RECIPROCAL_PI*environment_eon_diffuse_ratio(mat_diffuse,n_dot_v,cached_eon_rough)*native_diffuse_multi_bounce(mat_occ,mat_diffuse);
          if !deferred_finite_vec3(diffuse){diffuse=vec3f(0.0);incident_complete=false;}
        }
        if !deferred_finite_vec3(incident_specular){incident_specular=vec3f(0.0);incident_complete=false;}
      }else{
      // The independent view product contains ONLY genuinely uncovered
      // current receivers. A known world result cannot consume it again.
      let gather=primary_probe_reconstruct(pixel,dims,position,currentNg,max(length(dx),length(dy)),rawSlot+1u);
      incident_complete=false;
      var diffuseBaseline=vec3f(0.0);var specularBaseline=vec3f(0.0);var sampledProbe=0u;
      var represented=0.0;var completeWeight=0.0;var geometricWeight=0.0;var temporalSupport=0.0;
      // Actual geometry-adaptive screen probe support, not previous camera color.
      // Each packed tap owns an actual surface incident probe and quantized
      // physical spatial weight. Missing or unresolved taps are distinct from
      // completed black and produce only a qualified partial reconstruction.
      for(var tap=0u;tap<4u;tap++){
        let packed=gather[tap];let key=packed&0x3ffffu;let weight=f32(packed>>18u)*(1.0/16383.0);
        if key==0u||weight<=0.0{continue;}
        geometricWeight+=weight;if key-1u>=pp_count(){continue;}
        let index=key-1u;
        let specProbe=primary_probe_specular(index);let diffuseProbe=primary_probe_diffuse(index);
        let count=specProbe.w;
        let lowSpec=specProbe.rgb;let lowDiffuse=diffuseProbe.rgb;
        if !(count>0.0&&count<=16777214.0)||!deferred_finite_vec3(lowSpec)||!deferred_finite_vec3(lowDiffuse){continue;}
        // Weighted mixture of the per-probe response integrals and one
        // mass-selected actual historical angle from precisely the
        // same directional estimator. Subtract the representative actual
        // response, NOT just its low-band projection.
        let nextWeight=represented+weight;
        let random=incident_sample_rand((pixel.y*dims.x+pixel.x)^incident_sample_hash(shading_view.frame_index)^incident_sample_hash(tap));
        if represented==0.0||random<weight/nextWeight{sampledProbe=index;}
        represented=nextWeight;temporalSupport+=weight*clamp(bitcast<f32>(primary_probe_identity(index).z),0.0,1.0);
        if diffuseProbe.w==1.0{completeWeight+=weight;}
        diffuseBaseline+=weight*lowDiffuse;specularBaseline+=weight*lowSpec;
      }
      // Actual support and the display field's compatible physical history
      // control temporal reconstruction, independently of unresolved lobes.
      // Completion remains the real angular/optical receipt below.
      incident_reactivity=1.0-clamp(temporalSupport,0.0,1.0);
      if represented>0.0{
        incident_complete=geometricWeight>=0.9998&&completeWeight>=geometricWeight-0.0002;
        let angular=primary_probe_sample(sampledProbe);
        // The same actual draw corrects the representative diffuse and
        // specular kernels to this pixel's real material, normals and view.
        var irradiance=diffuseBaseline/represented;
        if wants_diffuse&&angular.weightedLi.w==1.0{
          let wi=angular.directionState.xyz;
          let actualCosine=select(0.0,max(dot(normal,wi),0.0),dot(currentNg,wi)>0.0);
          let representativeCosine=primary_probe_kernel(sampledProbe).w;
          irradiance+=angular.weightedLi.xyz*(actualCosine-representativeCosine);
          if angular.directionState.w!=1.0{incident_complete=false;}
        }else if wants_diffuse{incident_complete=false;}
        if wants_diffuse{
          diffuse=irradiance*mat_diffuse*RECIPROCAL_PI;
          diffuse*=environment_eon_diffuse_ratio(mat_diffuse,n_dot_v,cached_eon_rough);
          diffuse*=native_diffuse_multi_bounce(mat_occ,mat_diffuse);
          if !deferred_finite_vec3(diffuse){diffuse=vec3f(0.0);incident_complete=false;}
        }
        if wants_continuous_specular{
          incident_specular=specularBaseline/represented;
          if angular.weightedLi.w==1.0{
            let wi=angular.directionState.xyz;
            // Exactly the same actual direction and Li/q account for the
            // high-band kernel remainder. No second light path or duplicate
            // finite reflection history, and no roughness-based omission.
            let physical=incident_base_projected_kernel(m,g,wi);
            incident_specular+=angular.weightedLi.xyz*(physical-primary_probe_kernel(sampledProbe).rgb);
            if angular.directionState.w!=1.0{incident_complete=false;}
          }else{incident_complete=false;}
          // The residual is intentionally signed until physical composition;
          // unresolved/high-variance lobes are not claimed product-qualified.
          if !deferred_finite_vec3(incident_specular){incident_specular=vec3f(0.0);incident_complete=false;}

        }
      }
      }
    }

    ${independentSource?`    if independent_delta&&wants_specular{
            ${profile.exactOptical?`let lane=textureLoad(exact_optical_map,vec2i(pixel),0).x;
            if lane>=0xfffffffeu||lane>=arrayLength(&exact_optical_radiance){incident_complete=false;incident_reactivity=1.0;}
            else {
              let result=exact_optical_radiance[lane];
              if (result.a==1.0||result.a==4.0)&&deferred_finite_vec3(result.rgb)&&all(result.rgb>=vec3f(0.0)) {incident_specular+=result.rgb;if result.a==4.0{incident_complete=false;incident_reactivity=1.0;}}else{incident_complete=false;incident_reactivity=1.0;}
            }
            // The actual solar disk is now owned by a true delta escape.
            // Other virtual analytic emitters still need their precise delta
            // geometry and visibility, not a finite-lobe approximation.
            if all(textureDimensions(local_direct_in)==dims){incident_complete=false;}
            ${profile.physicalSun?`if native_physical_sun.ground_sun_transmittance.w<=0.5&&native_physical_sun.moon_intensity>0.0{incident_complete=false;}`:""}`:"incident_complete=false;"}
          }`:""}
    ${T("diffuse_env=diffuse;")}
    `:`let irradiance = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, diffuse_direction, 0u);
    let diffuse_ao = native_diffuse_multi_bounce(ao, mat_diffuse);
    diffuse = irradiance * mat_diffuse * RECIPROCAL_PI * diffuse_ao;
    ${fastSplit?`radiance = sample_native_environment_atlas(environment_specular, environment_sampler, reflect(-direction, normal), mat_roughness);`:`if (HAS_SLAB2 && aniso_s_p3 > 1.0e-3) {
      radiance = env_eval_aniso_ibl(normal, direction, aniso_t_p3, mat_roughness, aniso_s_p3, false, vec3f(0.0), 1.0);
    } else {
      radiance = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, mat_roughness);
    }`}
    radiance*=base_screen_spec;${T("diffuse_env=diffuse; t_rad_env=radiance;")}`}`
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
      ${profile.incidentTransport?"":`if (cached_eon_rough > 1.0e-4) {
        diff_energy_p2 *= environment_eon_diffuse_ratio(mat_diffuse, n_dot_v, cached_eon_rough);
      }`}
    }
    diffuse *= diff_energy_p2;${T("\n    diffuse_env *= diff_energy_p2;")}

    ${
      profile.incidentTransport
        ? `let fuzz_ibl_p2=vec3f(0.0);
        ${fastSplit?"":`if has_coat||has_translucent||aniso_s_p3>1.0e-3||(env_s1.valid&&(env_s1.pixel_flags & ${CLOSURE_PIXEL_FLAG_THIN_FILM}u)!=0u)||(env_s2.valid&&(closure_slab2_fuzz_weight(env_s2)>0.0||any(closure_slab2_f82_tint(env_s2)<vec3f(0.999)))){incident_complete=false;}`}`
        : fastSplit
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
          `let coat_env_only = sample_native_environment_atlas(environment_specular, environment_sampler, coat_refl, coat_roughness);
        coat_rad_packed = deferred_pack_rgb9e5(coat_env_only*coat_screen_spec);${T("\n        t_coat_rad_env = coat_env_only*coat_screen_spec;")}`
        }
      }
      if (HAS_TRANSLUCENCY && has_translucent && env_s2.valid) {
        let trans_w = closure_slab2_translucency_weight(env_s2);
        if (trans_w > 0.0) {
          let trans_rgb = closure_slab2_translucency_color(env_s2);
          let sub_thick = closure_slab2_subsurface_thickness(env_s2);
          ${
            `let back_irradiance = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -normal, 0u);${T("\n          let back_irradiance_env = back_irradiance;")}`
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
        ${profile.incidentTransport?"incident_complete=false;":""}
      let fuzz_irr_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, normal, 0u) * RECIPROCAL_PI;
        let fuzz_env_rad = ${"fuzz_irr_env * native_diffuse_multi_bounce(ao, fc_p2)"};
        fuzz_ibl_p2 = fc_p2 * (fw_p2 * e_fz_p2) * fuzz_env_rad;
      }
    }`
    }
    if (lighting_mode == 2u) {
      let diff_total_p2 = diffuse * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2;
      direct = diff_total_p2;${hasDebugView ? " dbg_indirect_diff = max(diff_total_p2, vec3f(0.0)); dbg_emit = vec3f(0.0); dbg_sun = vec3f(0.0); dbg_local = vec3f(0.0);" : ""}${T(` t_emit = vec3f(0.0); t_sun = vec3f(0.0); t_sun_diff = vec3f(0.0); t_sun_spec = vec3f(0.0); t_local = vec3f(0.0); t_local_diff = vec3f(0.0); t_local_spec = vec3f(0.0); t_diff = direct;
      t_env_diff = clamp(diffuse_env * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2, vec3f(0.0), max(t_diff, vec3f(0.0)));
      t_env_diff = t_diff;`)}
    } else if (lighting_mode != 3u && lighting_mode != 6u && lighting_mode != 7u) {
      let diff_total_p2 = diffuse * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2;
      direct += diff_total_p2;${hasDebugView ? " dbg_indirect_diff = max(diff_total_p2, vec3f(0.0));" : ""}${T(` t_diff = diff_total_p2;
      t_env_diff = clamp(diffuse_env * base_attenuation * fuzz_atten_p3 + fuzz_ibl_p2, vec3f(0.0), max(t_diff, vec3f(0.0)));
      t_env_diff = t_diff;`)}
    }
  }

  let seed_meta = (flags >> 3u) & 7u;

  // Phase 3: Physical environment closure composition and HDR store.
  var env = vec3f(0.0);
  if (eval_env) {
  ${profile.incidentTransport?`if lighting_mode!=2u&&lighting_mode!=7u {env=incident_specular*base_micro_spec;}
    ${T("t_env_spec=env;")}`:`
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
      t_env_spec = env;
    }`)}
    // All Rect contributions now come from the unified actual local-light product.
  `}
  }

  var color = direct + env;
  // An unresolved local visibility result must not be accumulated as current.
  {
    let final_reactive=select(1.0,${profile.incidentTransport?"incident_reactivity":"0.0"},local_visibility_complete${profile.incidentTransport?"":"&&incident_complete"});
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
  // Keep the actual known direct/low-frequency terms even if the full
  // incident field or its high-frequency residual is unresolved. Geometric
  // temporal reconstruction may stabilize actual current supported terms,
  // but actual lighting-term completion remains invalid and independent.
  // Preserve the existing explicit marker for unresolved local visibility.
  if !local_visibility_complete {output_radiance=vec3f(1.0,0.0,1.0);}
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
      ? `// Lazy-compiled deferred NativeSurface & Lighting diagnostic variant (excluded from production Pass 2B to avoid VGPR spill).
  if (${nativeSurfaceRgbDebugModeWgsl("settings.source_payload.z")}) {
    let dbg_n_dot_v = saturate(dot(normal, direction));
    let dbg_shade = 0.35 + 0.65 * dbg_n_dot_v;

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
${T(`  lighting_terms_store(pixel, dims, t_emit, t_sun, t_local, t_diff, env, color, t_local_diff, t_local_spec, t_sun_diff, t_sun_spec, t_env_diff, t_env_spec, select(0.0,1.0,local_visibility_complete&&incident_complete));
`)}  // Display HDR is not an incident-lighting cache. Alpha retains opaque coverage.
  textureStore(hdr, vec2i(pixel), vec4f(output_radiance, 1.0));
  ${fastSplit ? "}" : ""}
}
`;
}

/** Assemble current low-frequency source support from the already encoded
 * real GI half receiver and local light source integrals. No new ray, light
 * sample, material evaluation or camera outgoing radiance is consumed. */
