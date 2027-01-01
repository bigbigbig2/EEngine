import { GI_RECEIVER_ATLAS_ADDRESS_WGSL } from "../gi/gi_receiver_atlas.js";
import { NATIVE_FORWARD_GI_BINDINGS, NATIVE_FORWARD_GI_WGSL, NATIVE_FORWARD_GI_MODE, NATIVE_FORWARD_GI_READY } from "./native_forward_gi.js";
export { NATIVE_FORWARD_GI_BINDINGS } from "./native_forward_gi.js";
import { AUTHORED_SOURCE_CLOSURE_OUTPUTS } from "../../material/InternalAuthoredSourceGraph.js";
import { sourceIndependentHasHeight, sourceIndependentNeedsInstanceScale, sourceIndependentNormalWgsl,sourceIndependentMaterialWgsl } from "./authored_source_closure.js";
import { RAY_MATERIAL_INPUT } from "./native_ray_material_context.js";
import { AUTHORED_HEIGHT_OUTPUTS, AUTHORED_HEIGHT_OUTPUT, AUTHORED_DELTA_GLASS_OUTPUT } from "../../material/InternalAuthoredHeightMaterial.js";
import { SSSR_LOBE_COMPUTE_BINDING, sssrLobeStorageLayout, sssrLobeWriterWgsl } from "../reflections/refl_surface_lobes.js";
import type { AmbientOcclusionConsumer } from "../../render/ao/AmbientOcclusionSettings.js";
import { NATIVE_SURFACE_DEBUG_MODE, NATIVE_SURFACE_DEBUG_SIGNAL, nativeSurfaceRgbDebugModeWgsl } from "../../debug/NativeSurfaceDebug.js";
import { cloudLayoutEntries } from "../../render/environment/CloudResources.js";
import { NATIVE_DIFFUSE_AO_WGSL } from "../ambient_occlusion_composition.js";
import { nativeGeometryInputsWgsl, nativeGeometryUsesSample } from "./native_geometry_inputs.js";
import {
  nativePublicationCachedConstantAccessors,
  NATIVE_MATERIAL_HASHED_ALPHA_FLAG,
  NATIVE_MATERIAL_CONSTANT_EON_FLAG
} from "../../gpu/NativePublicationAbi.js";
import {
  VIRTUAL_TEXTURE_TILE_FEEDBACK_WGSL,
  VIRTUAL_TEXTURE_SAMPLE_WGSL,
  virtualTextureSampleWgsl
} from "../virtual_texture.js";
import type { NativeMaterialProgram } from "./native_material.js";
import { type SssrProfile } from "../../render/reflections/SssrAbi.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_STRIDE, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { MICRO_VIS_ATTR_READ_WGSL } from "./micro_vis_attr.js";
import {
  selectAppearanceProductProgram,
  type CompiledAppearanceGraph
} from "../../material/AppearanceGraphCompiler.js";
import { immutableAppearanceProgramDescriptor, type AppearanceProgramDescriptor } from "../../gpu/AppearanceProgramRegistry.js";
import { NATIVE_MATERIAL_DIRECTORY_WGSL } from "../../gpu/GpuNativeMaterialPublication.js";
import { surfaceGeometryCompletionWgsl } from "../surface_geometry_completion.js";
import {
  NATIVE_SURFACE_SETUP_BYTES,
  nativeSurfaceSetupWgsl,
  nativeSurfaceAttributeWgsl
} from "./native_surface_frontend.js";
import { foliageWindConsumerLayoutEntries, foliageWindConsumerWgsl } from "../foliage/foliage_wind.js";
import {
  NATIVE_RESOLVED_POSITION_WGSL,
  NATIVE_RESOLVED_POSITION_WEIGHTED_WGSL
} from "./native_resolved_position.js";
import { nativeLocalLighting, nativeLightingCoreWgsl } from "./native_local_lighting.js";
import { NATIVE_LTC_LUT_BINDING, NATIVE_LTC_LUT_SAMPLER_BINDING } from "../ltc_ggx.js";
import { NATIVE_LOCAL_VSM_SAMPLER_BINDING } from "../vsm/vsm_local_sampling.js";
import { LIGHTING_BRDF_TYPES_WGSL } from "../lighting_brdf.js";
import {
  OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING,
  SPARSE_CLOSURE_POOL_WRITE_WGSL
} from "../../gpu/SparseTileClosurePoolAbi.js";
import {
  OPAQUE_DEFERRED_CLOSURE_POOL_BINDING,
  OPAQUE_DEFERRED_PACK_WGSL,
  OPAQUE_DEFERRED_RT0_BINDING,
  OPAQUE_DEFERRED_RT0_FORMAT,
  OPAQUE_DEFERRED_RT1_BINDING,
  OPAQUE_DEFERRED_RT1_FORMAT,
  OPAQUE_DEFERRED_RT2_BINDING,
  OPAQUE_DEFERRED_RT2_FORMAT
} from "../opaque_deferred_lighting.js";
import {
  FINAL_PIXEL_DIRECTORY_WGSL,
  FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL,
  FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL
} from "../../gpu/FinalPixelAbi.js";
import { nativeFinalPixelResponseWgsl, nativeResponseWgsl } from "./native_temporal_seed.js";
import {
  nativeSurfaceWeatherLayoutEntries,
  nativeSurfaceWeatherWgsl
} from "./native_surface_weather.js";
import {
  nativeCanopyVolumeLayoutEntries,
  nativeCanopyVolumeWgsl
} from "../foliage/foliage_optics.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import { vsmSamplingWgsl, vsmFilterNoiseWgsl } from "../vsm/vsm_sampling.js";
import { NATIVE_ENVIRONMENT_SAMPLE_WGSL } from "./native_environment_sample.js";
import { ENVIRONMENT_BRDF_WGSL } from "./native_environment_brdf.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";
import {
  SPECULAR_AMBIENT_OCCLUSION_WGSL,
  DIRECTIONAL_SPECULAR_AMBIENT_OCCLUSION_WGSL
} from "../specular_ambient_occlusion.js";
import { NATIVE_SURFACE_OCCLUSION_WGSL } from "../surface_occlusion.js";
import { atmosphereRuntimeWgsl } from "../atmosphere/runtime.js";
import { PRIMARY_SURFACE_MOTION_WGSL } from "../primary_surface_motion.js";

import {
  nativeSurfacePhysicalSunLayoutEntries,
  nativeSurfacePhysicalSunWgsl
} from "./native_surface_lighting.js";

/** Diagnostic shader specialization only; G is byte-for-byte the normal source. */
export type NativeSurfaceCostSlice = "A" | "B0" | "B" | "C" | "D" | "E" | "F" | "G" | "Q0" | "K";

export { NATIVE_SURFACE_VT_PROBES, type NativeSurfaceVtProbe } from "./native_surface_probes.js";
import type { NativeSurfaceVtProbe } from "./native_surface_probes.js";

// Profiles without the pattern (bootstrap, non-fast VT) are left unchanged; the
// contract test pins that each probe rewrites the fast-surface helpers.
function rewriteOnce(source: string, pattern: RegExp, replacement: string, _probe: string): string {
  return source.replace(pattern, replacement);
}

export function nativeSurfaceVtProbeWgsl(source: string, probe: NativeSurfaceVtProbe | undefined): string {
  if (probe === undefined || !source.includes("fn native_vt_lookup(")) {
    return source;
  }
  let out = source;
  if (probe === "V0") {
    out = rewriteOnce(
      out,
      /(?<!fn )\bnative_vt_sample_(data|color)_coord\(/g,
      "native_vt_probe_constant(",
      probe
    );
    out = rewriteOnce(
      out,
      /(?<!fn )\bnative_vt_sample_(data|color)_group\(/g,
      "native_vt_probe_constant_group(",
      probe
    );
    out += `
fn native_vt_probe_constant(table: texture_2d_array<u32>, atlas: texture_2d_array<f32>, filtering: sampler,
    material: u32, metadata: u32, linear: bool, max_aniso: f32, coord: NativeVtCoord) -> vec4f {
  return vec4f(0.5, 0.5, 0.5, 1.0);
}
fn native_vt_probe_constant_group(table: texture_2d_array<u32>, atlas: texture_2d_array<f32>, filtering: sampler,
    material: u32, metadata: u32, linear: bool, max_aniso: f32, coord: NativeVtCoord, grp: ptr<function, NativeVtGroupLookup>) -> vec4f {
  return vec4f(0.5, 0.5, 0.5, 1.0);
}
`;
    return out;
  }
  if (probe === "V1" || probe === "V123") {
    out = rewriteOnce(
      out,
      /native_vt_feedback_active = [^;]+;/,
      "native_vt_feedback_active = ((pixel.x ^ settings.dimensions.z) & 7u) == 0u && ((pixel.y ^ (settings.dimensions.z >> 3u)) & 7u) == 0u;",
      probe
    );
  }
  if (probe === "V6") {
    out = rewriteOnce(
      out,
      /native_vt_feedback_active = [^;]+;/,
      "native_vt_feedback_active = (((pixel.x >> 3u) ^ settings.dimensions.z) & 1u) == 0u && (((pixel.y >> 3u) ^ (settings.dimensions.z >> 1u)) & 1u) == 0u;",
      probe
    );
  }
  if (probe === "V2" || probe === "V123") {
    out = rewriteOnce(out, /two_levels = true;/g, "two_levels = false;", probe);
  }
  if (probe === "V3" || probe === "V123") {
    out = rewriteOnce(out, /\b(true|false), \d+(?:\.\d+)?, footprint\)/g, "$1, 1.0, footprint)", probe);
  }
  if (probe === "V4" || probe === "V45") {
    out = rewriteOnce(out, /(?<!fn )\bnative_vt_record(?:_hit)?\([^;{]*\);/g, "", probe);
  }
  if (probe === "V5" || probe === "V45") {
    out = rewriteOnce(out, /level \+= 1u;\s*if level > tail \|\| level >= levels \{\s*break;\s*\}/g, "break;", probe);
  }
  return out;
}

export interface NativeSurfaceShaderProfile {
  readonly diagnostic?: boolean;
  readonly virtualTextures?: boolean;
  /** Lightweight first-frame Surface. It keeps the complete material ABI and
   * execution bins, but shades BaseColor with the solar direct term only. */
  readonly bootstrap?: boolean;
  /** Hardware forward profile shares eager material/light math without diagnostics. */
  readonly forward?: boolean;
  /**
   * Forward only: indirect outgoing response is keyed by the actual translucent
   * fragment (bindings NATIVE_FORWARD_GI_BINDINGS), never opaque-background probes. Requires `forward`.
   */
  readonly forwardGi?: boolean;
  /** Actual transparent receiver prepass evaluates source closure/direct only; GI is separate. */
  readonly forwardReceiverCapture?: boolean;
  readonly reflections?: SssrProfile;
  readonly reflectionF90?:boolean;
  readonly compact: boolean;
  readonly unlit: boolean;
  readonly reactive: boolean;
  readonly physicalSun?: boolean;
  readonly clouds?: boolean;
  readonly vsmFilter?: VsmFilterMode;
  readonly ambientOcclusion?: AmbientOcclusionConsumer;
  readonly costSlice?: NativeSurfaceCostSlice;
  /** Diagnostic VT cost probe; see nativeSurfaceVtProbeWgsl. */
  readonly vtProbe?: NativeSurfaceVtProbe;
  /** Production Final Pixel profile; smaller profiles serve isolated fixtures. */
  readonly finalPixel?: boolean;
  /** Final Pixel consumes FrameProgram `indirect-diffuse` (scheme S GI D). */
  readonly globalIllumination?: boolean;
  readonly localLights?: boolean;
  readonly localShadows?: boolean;
  readonly localContactShadows?: boolean;
  /** True only for wind-animated material bins; non-wind bins keep zero wind bindings. */
  readonly wind?: boolean;
  /** Decouple LocalLights/LocalVSM/GI/IBL/SSSR into OpaqueDeferredLightingPass (Stage C). */
  readonly deferredLighting?: boolean;
  /** Compile procedural rain/puddle/snow surface weather into Pass 1 (default true when omitted). */
  readonly surfaceWeather?: boolean;
  /** Compile botanical foliage optics & 3D canopy AO into Pass 1 (default true when omitted). */
  readonly foliageOptics?: boolean;
  /** Resident geometry byte-pool bank count (1 unified pool on Desktop, 4 on Mobile fallback). */
  readonly bankCount?: number;
  /** Card G.2: decouple V5 vertex decompression & barycentric interpolation into MicroVisAttrInterpolate. */
  readonly microVisAttr?: boolean;
}

export function canUseMicroVisAttr(
  program: NativeMaterialProgram,
  profile: NativeSurfaceShaderProfile
): boolean {
  if (!isDeferredLightingProfile(profile) || !profile.compact || sourceIndependentNeedsInstanceScale(program)) {
    return false;
  }
  // MicroVisAttr carries center position/normal/tangent/geom/viewDir/viewPos/viewNormal/cameraPos +
  // uv0(center+dx/dy) + uv1(center+dx/dy) + vertexColor(center).
  // Reject only rare custom graphs requiring uv2 or neighbor derivatives on non-UV inputs.
  for (let i = 0; i < program.inputs.length; i++) {
    const input = program.inputs[i]!;
    const pts = program.inputPointCounts[i] ?? 1;
    if (pts === 0 || input.domain === "dynamic" || input.domain === "nonlocal") {
      continue;
    }
    if (input.name === "uv2" || input.name === "_eeSourceObjectPosition") {
      return false;
    }
    if (pts === 3 && input.name !== "uv0" && input.name !== "uv1") {
      return false;
    }
  }
  return true;
}

export function nativeSurfaceNeedsColdInstances(profile: NativeSurfaceShaderProfile): boolean {
  const costSlice = profile.costSlice ?? "G";
  const streamed = !["A", "B0", "B", "C"].includes(costSlice);
  const foliageOptics = profile.foliageOptics !== false && !profile.unlit && !profile.bootstrap;
  if (profile.microVisAttr && isDeferredLightingProfile(profile)) {
    return Boolean(foliageOptics);
  }
  return Boolean(profile.wind || foliageOptics || !streamed);
}

export function isDeferredLightingProfile(profile: NativeSurfaceShaderProfile): boolean {
  return (
    !!profile.deferredLighting &&
    !!profile.finalPixel &&
    !profile.bootstrap &&
    !profile.diagnostic &&
    !profile.unlit &&
    !profile.forward &&
    (profile.costSlice ?? "G") === "G"
  );
}

export const NATIVE_SURFACE_SETTINGS_BYTES = 272;
export const NATIVE_LOCAL_CONTACT_SHADOW_BINDING = 26;

/**
 * GI diagnostics, compiled only into the debug Surface profile. Reads exactly
 * the values native_environment uses for final shading. Radiance views are in
 * incident units (E / pi, no albedo) so GI D and the sky-IBL fallback compare
 * directly; displayed as GPU exposure -> Reinhard -> gamma 2.2.
 */
const NATIVE_GI_DEBUG_WGSL = /* wgsl */ `
fn native_gi_debug_display(radiance: vec3f) -> vec3f {
  let exposed = max(radiance * settings.camera_position_exposure.w, vec3f(0.0));
  return pow(exposed / (vec3f(1.0) + exposed), vec3f(1.0 / 2.2));
}
fn native_gi_debug(ibl_incident: vec3f, gi: vec4f, gi_visibility: vec4f, gi_scale: vec3f, pixel: vec2u, n_dot_v: f32, far_fade: f32) {
  let gi_sky = gi_visibility.r;
  let valid = gi.a > 0.0;
  let shade = 0.35 + 0.65 * n_dot_v;
  switch settings.source_payload.z {
    case ${NATIVE_SURFACE_DEBUG_MODE.giDiffuse}u: {
      native_surface_debug_rgb = select(vec3f(0.45, 0.0, 0.45), native_gi_debug_display(gi.rgb), valid);
    }
    case ${NATIVE_SURFACE_DEBUG_MODE.giValidity}u: {
      native_surface_debug_rgb = select(vec3f(0.95, 0.15, 0.1), vec3f(0.15, 0.85, 0.3), valid) * shade;
    }
    case ${NATIVE_SURFACE_DEBUG_MODE.giSkyVisibility}u: {
      native_surface_debug_rgb = vec3f(saturate(mix(gi_sky, 1.0, far_fade)));
    }
    case ${NATIVE_SURFACE_DEBUG_MODE.giIndirectUsed}u: {
      let fb_sky = mix(gi_sky, 1.0, far_fade);
      let gi_w = gi.a * (1.0 - far_fade);
      native_surface_debug_rgb = native_gi_debug_display(mix(ibl_incident * fb_sky, gi.rgb * gi_scale, gi_w));
    }
    case ${NATIVE_SURFACE_DEBUG_MODE.giSkyIblDiffuse}u: {
      native_surface_debug_rgb = native_gi_debug_display(ibl_incident);
    }
    case ${NATIVE_SURFACE_DEBUG_MODE.giHistoryReject}u: {
      let reject = saturate(gi_visibility.g);
      native_surface_debug_rgb = mix(vec3f(0.2) * shade, vec3f(1.0, 0.15, 0.05), reject);
    }
    case ${NATIVE_SURFACE_DEBUG_MODE.giCachedRays}u: {
      // Red: rays of the nearest probe that read the brick radiance cache (step budget
      // exhausted; 1/3 of them = full red); 3 bits above the 5-bit pixel history (W7 F3).
      let cached = f32(u32(round(gi_visibility.b * 255.0)) >> 5u) / 7.0;
      native_surface_debug_rgb = mix(vec3f(0.25) * shade, vec3f(1.0, 0.1, 0.05), cached);
    }
    case ${NATIVE_SURFACE_DEBUG_MODE.giProbeConfidence}u: {
      // Green: settled probes (full history); orange to red: fresh probes.
      let confidence = saturate(gi_visibility.a);
      let fresh = mix(vec3f(1.0, 0.1, 0.05), vec3f(1.0, 0.75, 0.1), smoothstep(0.0, 0.5, confidence));
      native_surface_debug_rgb = mix(fresh, vec3f(0.15, 0.8, 0.3), smoothstep(0.5, 1.0, confidence)) * shade;
    }
    default: {}
  }
}
`;

/**
 * Consumer of FrameProgram `indirect-diffuse` (design §3.4 / anchor A6):
 *   binding 17 (`rgba32uint`): SH-L1 first 8 f16 coeffs (R: L0,L1x,L1y,L1z; G: L0,L1x,L1y,L1z)
 *   binding 18 (`rgba32uint`): SH-L1 last 4 f16 coeffs (B: L0,L1x,L1y,L1z) + skyVis, confidence, reactivity, flags
 *   binding 19 (`rgba16float`): probe octahedral normal (rg), linear view depth (b), valid bit (a)
 * Single-pass 2x2 gather with binding-19 early pruning (skips 32 B SH reads on rejected
 * probes), cached per-pixel across `seed_surface` and `native_environment`, and evaluated
 * with Geomerics/Sloan non-negative energy-conserving SH-L1 reconstruction (no ringing).
 */
export function nativeGiDiffuseWgsl(useF16 = false, includeSample = true): string {
  const H = useF16 ? "f16" : "f32";
  const H3 = useF16 ? "vec3<f16>" : "vec3f";
  const H4 = useF16 ? "vec4<f16>" : "vec4f";
  const l0Eps = useF16 ? "1e-4" : "1e-6";
  const len2Eps = useF16 ? "1e-4" : "1e-20";
  const rEps = useF16 ? "1e-3" : "1e-5";
  const qEps = useF16 ? "1e-4" : "1e-6";
  return /* wgsl */ `
@group(1) @binding(17) var native_gi_sh0: texture_2d<u32>;
@group(1) @binding(18) var native_gi_sh1: texture_2d<u32>;
@group(1) @binding(19) var native_gi_meta: texture_2d<f32>;
${GI_RECEIVER_ATLAS_ADDRESS_WGSL}

struct NativeGiProbe {
  sh_r: ${H4},
  sh_g: ${H4},
  sh_b: ${H4},
  visibility: vec4f,
  valid: f32,
}

var<private> native_gi_cached_reactive: f32 = 0.0;
var<private> native_gi_probe_ready: bool = false;

// GI history rejection as TAA reactivity.
const NATIVE_GI_REACTIVE: f32 = 0.16;
const NATIVE_GI_UNRESOLVED_SKY: f32 = 0.002;

fn native_gi_oct_decode(e: vec2f) -> vec3f {
  var v = vec3f(e.xy, 1.0 - abs(e.x) - abs(e.y));
  if v.z < 0.0 {
    let s = select(vec2f(-1.0), vec2f(1.0), v.xy >= vec2f(0.0));
    v = vec3f((1.0 - abs(v.yx)) * s, v.z);
  }
  return normalize(v);
}

// Geomerics/Sloan non-negative, energy-conserving SH-L1 irradiance reconstruction:
// eliminates negative-lobe ringing under high-contrast bounce while sharpening normal-map response.
fn native_gi_eval_sh_l1_channel(sh: ${H4}, dir_n: ${H3}) -> ${H} {
  let l0 = sh.x;
  if l0 <= ${H}(${l0Eps}) {
    return ${H}(0.0);
  }
  let l1_rel = sh.yzw / l0;
  let r2 = dot(l1_rel, l1_rel);
  if r2 <= ${H}(${len2Eps}) {
    return l0;
  }
  let inv_r = inverseSqrt(r2);
  let r = min(r2 * inv_r, ${H}(1.0));
  if r <= ${H}(${rEps}) {
    return l0;
  }
  let q = max(${H}(0.5) * (${H}(1.0) + dot(l1_rel, dir_n) * inv_r), ${H}(0.0));
  let p = ${H}(1.0) + ${H}(2.0) * r;
  let a = (${H}(1.0) - r) / (${H}(1.0) + r);
  // Exact white-furnace-calibrated non-negative SH-L1 peak: matches 1.0*l0 (r=0), 2.0*l0 (r=0.5 uniform
  // hemisphere, eliminating Geomerics +16.7% bias), and 4.0*l0 (r=1.0 directional bounce).
  let peak = ${H}(1.0) + r + ${H}(2.0) * r * r;
  let lobe = select(${H}(0.0), exp2(p * log2(q)), q > ${H}(${qEps}));
  return l0 * (a + (peak - a) * lobe);
}

fn native_gi_eval_sh_l1(probe: NativeGiProbe, dir_n: vec3f) -> vec3f {
  let dn = ${H3}(dir_n);
  return vec3f(
    f32(native_gi_eval_sh_l1_channel(probe.sh_r, dn)),
    f32(native_gi_eval_sh_l1_channel(probe.sh_g, dn)),
    f32(native_gi_eval_sh_l1_channel(probe.sh_b, dn))
  );
}

// Single-pass dual-normal Geomerics SH-L1 evaluation: computes l1_rel, r2, inv_r, r, p, a, peak ONCE
// per channel for both smooth_n and geo_n (cuts divisions and inverseSqrt in half!).
fn native_gi_eval_sh_l1_pair_channel(sh: ${H4}, dir_a: ${H3}, dir_b: ${H3}) -> vec2<${H}> {
  let l0 = sh.x;
  if l0 <= ${H}(${l0Eps}) {
    return vec2<${H}>(${H}(0.0));
  }
  let l1_rel = sh.yzw / l0;
  let r2 = dot(l1_rel, l1_rel);
  if r2 <= ${H}(${len2Eps}) {
    return vec2<${H}>(l0);
  }
  let inv_r = inverseSqrt(r2);
  let r = min(r2 * inv_r, ${H}(1.0));
  if r <= ${H}(${rEps}) {
    return vec2<${H}>(l0);
  }
  let a = (${H}(1.0) - r) / (${H}(1.0) + r);
  let peak = ${H}(1.0) + r + ${H}(2.0) * r * r;
  let qa = max(${H}(0.5) * (${H}(1.0) + dot(l1_rel, dir_a) * inv_r), ${H}(0.0));
  let qb = max(${H}(0.5) * (${H}(1.0) + dot(l1_rel, dir_b) * inv_r), ${H}(0.0));
  // Zero-SFU exact-3-node quadratic for q^(1+2r) (bit-exact at r=0, 0.5, 1.0 -> saves 12 SFUs/px!).
  let qam1 = qa - ${H}(1.0);
  let la = select(${H}(0.0), max(qa * (${H}(1.0) + r * qam1 * (${H}(3.0) - qa + ${H}(2.0) * r * qam1)), ${H}(0.0)), qa > ${H}(${qEps}));
  let qbm1 = qb - ${H}(1.0);
  let lb = select(${H}(0.0), max(qb * (${H}(1.0) + r * qbm1 * (${H}(3.0) - qb + ${H}(2.0) * r * qbm1)), ${H}(0.0)), qb > ${H}(${qEps}));
  return vec2<${H}>(l0 * (a + (peak - a) * la), l0 * (a + (peak - a) * lb));
}
${includeSample ? /* wgsl */ `
fn native_gi_geometry_weight(probe_meta: vec4f, view_depth: f32, guide_normal: vec3f, has_normal: bool, coplanar_max_rel: f32) -> f32 {
  if !(probe_meta.a > 0.0 && probe_meta.b > 0.0) {
    return 0.0;
  }
  let relative = abs(probe_meta.b - view_depth) / max(view_depth, 1e-3);
  if relative > max(0.22, coplanar_max_rel) {
    return 0.0;
  }
  var normal_weight = 1.0;
  var normal_dot = 1.0;
  if has_normal {
    normal_dot = dot(native_gi_oct_decode(probe_meta.xy), guide_normal);
    if normal_dot < 0.70 {
      return 0.0;
    }
    let n_taper = saturate((normal_dot - 0.70) * (1.0 / 0.30));
    let nd2 = normal_dot * normal_dot;
    normal_weight = n_taper * n_taper * nd2 * nd2;
  }
  let coplanar_grazing = has_normal && normal_dot >= 0.92;
  let eff_rel = select(0.14, coplanar_max_rel, coplanar_grazing);
  if relative >= eff_rel {
    return 0.0;
  }
  let d_taper = smoothstep(eff_rel, 0.015, relative);
  return d_taper * exp(-relative * select(14.0, 5.0, coplanar_grazing)) * normal_weight;
}

fn native_gi_sample(pixel: vec2u, view_depth: f32, guide_normal: vec3f) -> NativeGiProbe {
  var result: NativeGiProbe;
  result.visibility = vec4f(1.0, 0.0, 0.0, 0.0);
  result.valid = 0.0;
  if (settings.source_payload.x & 2u) == 0u {
    native_gi_cached_reactive = 0.0;
    native_gi_probe_ready = true;
    return result;
  }
  // Keep unresolved GI probes at 0 reactivity so thin/distant edges do not continually
  // invalidate temporal AA / FSR3 history during static or slow-panning views.
  result.visibility = vec4f(NATIVE_GI_UNRESOLVED_SKY, 0.0, 0.0, 0.0);
  let logical = select(textureDimensions(native_gi_meta),(settings.dimensions.xy+vec2u(1u))/2u,gi_receiver_is_atlas(native_gi_sh0,native_gi_meta));
  let size = vec2i(logical);
  let has_normal = dot(guide_normal, guide_normal) > 0.5;
  let dim = vec2f(settings.dimensions.xy);
  // Screen probes sit at pixel center (gx * 16 + 8, gy * 16 + 8); invert exact tile-16 anchor
  // so non-16-divisible viewport sizes do not skew bilinear weights across tiles.
  let is_tile16 = abs(f32(size.x) * 16.0 - dim.x) <= 16.0 && abs(f32(size.y) * 16.0 - dim.y) <= 16.0;
  let grid = select(
    (vec2f(pixel) + 0.5) * (vec2f(size) / max(dim, vec2f(1.0))) - 0.5,
    (vec2f(pixel) - vec2f(8.0)) * (1.0 / 16.0),
    is_tile16
  );
  let base = vec2i(floor(grid));
  let fraction = grid - floor(grid);
  // Zero-array 4-corner C0 bilinear gather (avoids local-memory spill from indexed arrays on DXC/Turing).
  // M3 exact projective 3D plane-distance guard: rejects parallel offset step planes (e.g. 24 cm wall ribs,
  // 18 cm louvers, 15 cm stairs, 5 cm thin walls) where relative depth is only 2-3% yet plane_dist >> max_plane,
  // with exact 0.0 plane distance on flat oblique walls and < 0.001 m on smooth curved spheres.
  let plane_guard_on = has_normal && (settings.source_payload.x & 16384u) == 0u;
  let vm_gi = settings.view_matrix;
  let vp_gi = settings.view_projection;
  let cam_r_gi = vec3f(vm_gi[0].x, vm_gi[1].x, vm_gi[2].x);
  let cam_u_gi = vec3f(vm_gi[0].y, vm_gi[1].y, vm_gi[2].y);
  let cam_b_gi = vec3f(vm_gi[0].z, vm_gi[1].z, vm_gi[2].z);
  let p00_gi = dot(vec3f(vp_gi[0].x, vp_gi[1].x, vp_gi[2].x), cam_r_gi);
  let p11_gi = dot(vec3f(vp_gi[0].y, vp_gi[1].y, vp_gi[2].y), cam_u_gi);
  let p02_gi = dot(vec3f(vp_gi[0].x, vp_gi[1].x, vp_gi[2].x), cam_b_gi);
  let p12_gi = dot(vec3f(vp_gi[0].y, vp_gi[1].y, vp_gi[2].y), cam_b_gi);
  let inv_p00_gi = 1.0 / select(1.0, p00_gi, abs(p00_gi) > 1.0e-4);
  let inv_p11_gi = 1.0 / select(1.0, p11_gi, abs(p11_gi) > 1.0e-4);
  let inv_dim_gi = 1.0 / max(dim, vec2f(1.0));
  let cur_uv_gi = (vec2f(pixel) + vec2f(0.5)) * inv_dim_gi;
  let cur_pv_gi = vec3f(
    (cur_uv_gi.x * 2.0 - 1.0 + p02_gi) * inv_p00_gi * view_depth,
    (1.0 - cur_uv_gi.y * 2.0 + p12_gi) * inv_p11_gi * view_depth,
    -view_depth
  );
  let cur_nv_gi = (vm_gi * vec4f(guide_normal, 0.0)).xyz;
  let view_len_gi = length(cur_pv_gi);
  let cos_view_gi = select(1.0, abs(dot(cur_nv_gi, -cur_pv_gi / view_len_gi)), has_normal && view_len_gi > 1.0e-5);
  let coplanar_max_rel_gi = clamp(0.14 / max(cos_view_gi, 0.25), 0.14, 0.48);
  let rel_prefilter_gi = max(0.22, coplanar_max_rel_gi);
  let max_plane_gi = max(0.04, view_depth * 0.013);
  let cell_to_px = select(dim / max(vec2f(size), vec2f(1.0)), vec2f(16.0), is_tile16);
  // Exact cell-center quantization bound for coplanar grazing taps: a cell of width cell_to_px
  // stores its winner depth at an arbitrary sub-pixel up to 0.5*cell_to_px from cell center, inducing
  // up to 2*(0.5*cell_to_px * px_world)*sin(theta) perpendicular plane error (~0 on facing walls).
  let px_world_gi = 2.0 * view_depth * max(abs(inv_p00_gi) * inv_dim_gi.x, abs(inv_p11_gi) * inv_dim_gi.y);
  let grazing_plane_gi = max_plane_gi + max(cell_to_px.x, cell_to_px.y) * px_world_gi * (1.0 - cos_view_gi);

  let fx = fraction.x;
  let fy = fraction.y;
  var sh_r = ${H4}(0.0);
  var sh_g = ${H4}(0.0);
  var sh_b = ${H4}(0.0);
  var vis = vec4f(0.0);
  var total = 0.0;
  for (var c = 0u; c < 4u; c++) {
    let dx = i32(c & 1u);
    let dy = i32(c >> 1u);
    let at = clamp(base + vec2i(dx, dy), vec2i(0), size - vec2i(1));
    let bw = max(select(1.0 - fx, fx, dx != 0) * select(1.0 - fy, fy, dy != 0), 0.01);
    // Prune first using lightweight binding 19 (8 B); decode tap normal ONCE per corner (-8 inverseSqrt/px).
    let probe_meta = gi_receiver_load_meta(native_gi_sh0,native_gi_meta,logical,at);
    if !(probe_meta.a > 0.0 && probe_meta.b > 0.0) {
      continue;
    }
    let rel_c = abs(probe_meta.b - view_depth) / max(view_depth, 1e-3);
    if rel_c > rel_prefilter_gi {
      continue;
    }
    var tap_n = guide_normal;
    var normal_weight = 1.0;
    var normal_dot = 1.0;
    if has_normal {
      tap_n = native_gi_oct_decode(probe_meta.xy);
      normal_dot = dot(tap_n, guide_normal);
      if normal_dot < 0.70 {
        continue;
      }
      let n_taper = saturate((normal_dot - 0.70) * (1.0 / 0.30));
      let nd2 = normal_dot * normal_dot;
      normal_weight = n_taper * n_taper * nd2 * nd2;
    }
    let coplanar_grazing_gi = has_normal && normal_dot >= 0.92;
    let eff_rel_gi = select(0.14, coplanar_max_rel_gi, coplanar_grazing_gi);
    if rel_c >= eff_rel_gi {
      continue;
    }
    var weight = bw * smoothstep(eff_rel_gi, 0.015, rel_c) * exp(-rel_c * select(14.0, 5.0, coplanar_grazing_gi)) * normal_weight;
    if weight < 1e-5 {
      continue;
    }
    if plane_guard_on && abs(probe_meta.b - view_depth) > view_depth * 0.006 {
      let tap_uv = (vec2f(at) + vec2f(0.5)) * cell_to_px * inv_dim_gi;
      let hz = probe_meta.b;
      let tap_pv = vec3f(
        (tap_uv.x * 2.0 - 1.0 + p02_gi) * inv_p00_gi * hz,
        (1.0 - tap_uv.y * 2.0 + p12_gi) * inv_p11_gi * hz,
        -hz
      );
      let tap_nv = (vm_gi * vec4f(tap_n, 0.0)).xyz;
      let dp_v = tap_pv - cur_pv_gi;
      let d_plane = max(abs(dot(dp_v, cur_nv_gi)), abs(dot(dp_v, tap_nv)));
      let eff_plane_gi = select(max_plane_gi, grazing_plane_gi, coplanar_grazing_gi);
      if d_plane >= eff_plane_gi {
        continue;
      }
      weight *= 1.0 - smoothstep(eff_plane_gi * 0.5, eff_plane_gi, d_plane);
      if weight < 1e-5 {
        continue;
      }
    }
    let raw1 = gi_receiver_load_sh1(native_gi_sh0,native_gi_sh1,native_gi_meta,logical,at);
    let sky_conf = unpack2x16float(raw1.z);
    if sky_conf.y <= 1e-4 {
      continue;
    }
    let raw0 = gi_receiver_load_sh0(native_gi_sh0,native_gi_meta,logical,at);
    let wh = ${H}(weight);
    let pr = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
    let pg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
    let pb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));
    // Card H/M5 V3 hemispherical-window dipole transport (flat wall: dn == 0; curved sphere: 1.000).
    let dn = select(vec3f(0.0), guide_normal - tap_n, has_normal);
    sh_r += ${H4}(vec4f(pr.x, pr.yzw + (0.5 * pr.x) * dn)) * wh;
    sh_g += ${H4}(vec4f(pg.x, pg.yzw + (0.5 * pg.x) * dn)) * wh;
    sh_b += ${H4}(vec4f(pb.x, pb.yzw + (0.5 * pb.x) * dn)) * wh;
    let react_flags = unpack2x16float(raw1.w);
    vis += vec4f(sky_conf.x, react_flags.x, react_flags.y, sky_conf.y) * weight;
    total += weight;
  }
  if total >= 0.008 {
    let inv_f = 1.0 / total;
    result.sh_r = ${H4}(clamp(vec4f(sh_r) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.sh_g = ${H4}(clamp(vec4f(sh_g) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.sh_b = ${H4}(clamp(vec4f(sh_b) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.visibility = vis * inv_f;
    result.valid = 1.0;
    native_gi_cached_reactive = result.visibility.g;
    native_gi_probe_ready = true;
    return result;
  }
  let has_c0 = total >= 1e-5;
  if has_c0 {
    // Normalize in f32 before casting to f16: total in [1e-5, 1.53e-5) makes f16(1/total) overflow to +Inf
    // (propagating +Inf -> 65000.0 white fireflies in half_gi_eval_sh_spec on sharp bevel seams).
    let inv_f = 1.0 / total;
    result.sh_r = ${H4}(clamp(vec4f(sh_r) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.sh_g = ${H4}(clamp(vec4f(sh_g) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.sh_b = ${H4}(clamp(vec4f(sh_b) * inv_f, vec4f(-65000.0), vec4f(65000.0)));
    result.visibility = vis * inv_f;
    result.valid = 1.0;
  }
  {
    // Zero-array C1-smooth 3x3 fallback; merges crease & silhouette accumulators (-8 VGPRs).
    let nearest = clamp(vec2i(round(grid)), vec2i(0), size - vec2i(1));
    sh_r = ${H4}(0.0);
    sh_g = ${H4}(0.0);
    sh_b = ${H4}(0.0);
    vis = vec4f(0.0);
    var ring_total = 0.0;
    var fb_dc = vec3f(0.0);
    var fb_vis = vec4f(0.0);
    var fb_w = 0.0;
    var fb_is_crease = false;
    var rim_dc = vec3f(0.0);
    var rim_vis = vec4f(0.0);
    var rim_w = 0.0;
    var sky_empty_cnt = 0u;
    for (var k = 0u; k < 9u; k++) {
      let at = nearest + vec2i(i32(k % 3u) - 1, i32(k / 3u) - 1);
      if any(at < vec2i(0)) || any(at >= size) {
        continue;
      }
      let d_grid = abs(vec2f(at) - grid) * (1.0 / 1.56);
      if any(d_grid >= vec2f(1.0)) {
        continue;
      }
      let t_grid = vec2f(1.0) - d_grid;
      let s_grid = t_grid * t_grid * (vec2f(3.0) - 2.0 * t_grid);
      let ring_w = s_grid.x * s_grid.y;
      if ring_w <= 1e-5 {
        continue;
      }
      let pm = gi_receiver_load_meta(native_gi_sh0,native_gi_meta,logical,at);
      if !(pm.a > 0.0 && pm.b > 0.0) {
        if pm.b <= 0.0 {
          sky_empty_cnt += 1u;
        }
        continue;
      }
      var tap_d_plane = 0.0;
      if plane_guard_on && abs(pm.b - view_depth) > view_depth * 0.006 {
        let tap_uv = (vec2f(at) + vec2f(0.5)) * cell_to_px * inv_dim_gi;
        let hz = pm.b;
        let tap_pv = vec3f(
          (tap_uv.x * 2.0 - 1.0 + p02_gi) * inv_p00_gi * hz,
          (1.0 - tap_uv.y * 2.0 + p12_gi) * inv_p11_gi * hz,
          -hz
        );
        let tap_nv = (vm_gi * vec4f(native_gi_oct_decode(pm.xy), 0.0)).xyz;
        let dp_v = tap_pv - cur_pv_gi;
        tap_d_plane = max(abs(dot(dp_v, cur_nv_gi)), abs(dot(dp_v, tap_nv)));
      }
      var weight = ring_w * native_gi_geometry_weight(pm, view_depth, guide_normal, has_normal, coplanar_max_rel_gi);
      if plane_guard_on && tap_d_plane > 0.0 {
        let ring_grazing = has_normal && dot(native_gi_oct_decode(pm.xy), guide_normal) >= 0.92;
        let ring_plane_gi = select(max_plane_gi, grazing_plane_gi, ring_grazing);
        weight *= 1.0 - smoothstep(ring_plane_gi * 0.5, ring_plane_gi, tap_d_plane);
      }
      if weight > 1e-5 {
        let raw1 = gi_receiver_load_sh1(native_gi_sh0,native_gi_sh1,native_gi_meta,logical,at);
        let sky_conf = unpack2x16float(raw1.z);
        if sky_conf.y <= 1e-4 {
          continue;
        }
        let raw0 = gi_receiver_load_sh0(native_gi_sh0,native_gi_meta,logical,at);
        let react_flags = unpack2x16float(raw1.w);
        let wh = ${H}(weight);
        // Same hemisphere carrier as accepted C0. Transport the analytically
        // known constant hemisphere component only; retain measured directional
        // residual in world space. This is not new directional observation.
        let pr=vec4f(unpack2x16float(raw0.x),unpack2x16float(raw0.y));
        let pg=vec4f(unpack2x16float(raw0.z),unpack2x16float(raw0.w));
        let pb=vec4f(unpack2x16float(raw1.x),unpack2x16float(raw1.y));
        let dn=select(vec3f(0.0),guide_normal-native_gi_oct_decode(pm.xy),has_normal);
        sh_r += ${H4}(vec4f(pr.x,pr.yzw+(0.5*pr.x)*dn))*wh;
        sh_g += ${H4}(vec4f(pg.x,pg.yzw+(0.5*pg.x)*dn))*wh;
        sh_b += ${H4}(vec4f(pb.x,pb.yzw+(0.5*pb.x)*dn))*wh;
        vis += vec4f(sky_conf.x, react_flags.x, react_flags.y, sky_conf.y) * weight;
        ring_total += weight;
        continue;
      }
      let rel = abs(pm.b - view_depth) / max(view_depth, 1e-3);
      if rel > 0.65 {
        continue;
      }
      var raw_nd = 1.0;
      if has_normal {
        raw_nd = dot(native_gi_oct_decode(pm.xy), guide_normal);
      }
      if plane_guard_on && raw_nd > 0.80 && tap_d_plane > max_plane_gi * 1.25 {
        continue;
      }
      let is_crease = rel <= 0.24 && raw_nd >= 0.20;
      let is_rim = !is_crease && rel <= 0.20 && raw_nd >= -0.35;
      // Restrict wide (rel > 0.28) silhouette bleed strictly to thin outdoor features against open sky;
      // architectural pillars silhouetted against a sunlit background wall 6+ m behind must never pull far sunlit GI.
      let is_sil = !is_crease && !is_rim && !fb_is_crease && raw_nd >= 0.10 && (rel <= 0.28 || sky_empty_cnt >= 2u);
      if !is_crease && !is_sil && !is_rim {
        continue;
      }
      let raw1 = gi_receiver_load_sh1(native_gi_sh0,native_gi_sh1,native_gi_meta,logical,at);
      let sky_conf = unpack2x16float(raw1.z);
      if sky_conf.y <= 1e-4 {
        continue;
      }
      let raw0 = gi_receiver_load_sh0(native_gi_sh0,native_gi_meta,logical,at);
      let dc = max(vec3f(unpack2x16float(raw0.x).x, unpack2x16float(raw0.z).x, unpack2x16float(raw1.x).x), vec3f(0.0));
      let react_flags = unpack2x16float(raw1.w);
      if is_rim {
        // Emergency sub-tile doorway lintel / box-bevel / pillar rim healer strictly on
        // the exact same object depth (rel <= 20%, unbiased geometric weight).
        let rw = ring_w * smoothstep(0.20, 0.0, rel) * max(sky_conf.y, 0.05);
        if rw > 1e-7 {
          rim_dc += dc * rw;
          // Preserve same-object neighbor sky visibility without arbitrary 0.5x double-halving
          // (indoor probes already have sky_conf.x == 0 -> 0% indoor leak; outdoor vertical bevels
          // inherit their tile's ~0.5 hemispherical sky visibility cleanly).
          rim_vis += vec4f(sky_conf.x, react_flags.x, react_flags.y, sky_conf.y) * rw;
          rim_w += rw;
        }
        continue;
      }
      if is_crease {
        let t_nd = saturate((raw_nd - 0.20) * (1.0 / 0.80));
        let nd_w = t_nd * t_nd;
        let cw = ring_w * smoothstep(0.24, 0.01, rel) * exp(-rel * 12.0) * nd_w * max(sky_conf.y, 0.05);
        if cw > 1e-7 {
          if !fb_is_crease {
            fb_dc = vec3f(0.0);
            fb_vis = vec4f(0.0);
            fb_w = 0.0;
            fb_is_crease = true;
          }
          fb_dc += dc * cw;
          fb_vis += vec4f(sky_conf.x * 0.5, react_flags.x, react_flags.y, sky_conf.y) * cw;
          fb_w += cw;
        }
      } else {
        // Thin-feature silhouette ambient healer (curbs, railings, wires bordering open sky).
        let sw = ring_w * (1.0 / (1.0 + rel * 2.0)) * (0.25 + 0.75 * saturate(raw_nd)) * max(sky_conf.y, 0.05);
        if sw > 1e-7 {
          fb_dc += dc * sw;
          fb_vis += vec4f(sky_conf.x, react_flags.x, react_flags.y, max(sky_conf.y, 0.55)) * sw;
          fb_w += sw;
        }
      }
    }
    var has_fb = false;
    if ring_total > 1e-5 {
      // Normalize in f32 before casting to f16 so ring_total in [1e-5, 1.53e-5) never overflows f16(1/ring_total) to +Inf.
      let inv_rf = 1.0 / ring_total;
      sh_r = ${H4}(clamp(vec4f(sh_r) * inv_rf, vec4f(-65000.0), vec4f(65000.0)));
      sh_g = ${H4}(clamp(vec4f(sh_g) * inv_rf, vec4f(-65000.0), vec4f(65000.0)));
      sh_b = ${H4}(clamp(vec4f(sh_b) * inv_rf, vec4f(-65000.0), vec4f(65000.0)));
      vis *= inv_rf;
      has_fb = true;
    }
    let fb_l1 = select(vec3f(0.0), guide_normal * 0.5, has_normal);
    if fb_is_crease && fb_w > 1e-7 {
      let inv_c = 1.0 / fb_w;
      let dc = fb_dc * inv_c;
      let cr = ${H4}(vec4f(dc.r, dc.r * fb_l1));
      let cg = ${H4}(vec4f(dc.g, dc.g * fb_l1));
      let cb = ${H4}(vec4f(dc.b, dc.b * fb_l1));
      let cvis = fb_vis * inv_c;
      if !has_fb {
        sh_r = cr;
        sh_g = cg;
        sh_b = cb;
        vis = cvis;
        has_fb = true;
      } else if ring_total < 0.04 {
        let ring_cover_f = smoothstep(0.0, 0.04, ring_total);
        let ring_cover = ${H}(ring_cover_f);
        sh_r = mix(cr, sh_r, ring_cover);
        sh_g = mix(cg, sh_g, ring_cover);
        sh_b = mix(cb, sh_b, ring_cover);
        vis = mix(cvis, vis, ring_cover_f);
      }
    } else if !has_fb && !has_c0 && rim_w > 1e-7 {
      let inv_rm = 1.0 / rim_w;
      let dc = rim_dc * inv_rm;
      sh_r = ${H4}(vec4f(dc.r, dc.r * fb_l1));
      sh_g = ${H4}(vec4f(dc.g, dc.g * fb_l1));
      sh_b = ${H4}(vec4f(dc.b, dc.b * fb_l1));
      vis = rim_vis * inv_rm;
      has_fb = true;
    } else if !has_fb && !has_c0 && !fb_is_crease && fb_w > 1e-7 {
      let inv_s = 1.0 / fb_w;
      let dc = fb_dc * inv_s;
      sh_r = ${H4}(vec4f(dc.r, dc.r * fb_l1));
      sh_g = ${H4}(vec4f(dc.g, dc.g * fb_l1));
      sh_b = ${H4}(vec4f(dc.b, dc.b * fb_l1));
      vis = select(vec4f(fb_vis.x * 0.5, fb_vis.y, fb_vis.z, fb_vis.w), fb_vis, sky_empty_cnt >= 2u) * inv_s;
      has_fb = true;
    }
    if has_fb {
      if has_c0 {
        let c0_cover_f = smoothstep(0.0, 0.008, total);
        let c0_cover = ${H}(c0_cover_f);
        result.sh_r = mix(sh_r, result.sh_r, c0_cover);
        result.sh_g = mix(sh_g, result.sh_g, c0_cover);
        result.sh_b = mix(sh_b, result.sh_b, c0_cover);
        result.visibility = mix(vis, result.visibility, c0_cover_f);
      } else {
        result.sh_r = sh_r;
        result.sh_g = sh_g;
        result.sh_b = sh_b;
        result.visibility = vis;
        result.valid = 1.0;
      }
    } else if !has_c0 && sky_empty_cnt >= 3u {
      // Thin outdoor wire/twig silhouetted purely against open sky: blend sky visibility smoothly
      // toward unobstructed sky IBL x XeGTAO instead of dropping to 0.002 pitch black.
      result.visibility.r = mix(NATIVE_GI_UNRESOLVED_SKY, 1.0, smoothstep(2.0, 5.0, f32(sky_empty_cnt)));
    }
  }
  native_gi_cached_reactive = result.visibility.g;
  native_gi_probe_ready = true;
  return result;
}

fn native_gi_reactive(pixel: vec2u, position: vec3f, guide_normal: vec3f) -> f32 {
  if native_gi_probe_ready {
    return NATIVE_GI_REACTIVE * native_gi_cached_reactive;
  }
  let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
  return NATIVE_GI_REACTIVE * native_gi_sample(pixel, view_depth, guide_normal).visibility.g;
}

// Environment specular behind GI occlusion: Lagarde specular occlusion with probe sky
// visibility; the occluded lobe evaluates the probe SH-L1 along the reflection direction R.
// Smooth indoor deadzone suppresses isolated 4-spp sky leaks from sparkling on dark walls.
fn native_gi_specular(environment: vec3f, probe: NativeGiProbe, reflection_dir: vec3f, n_dot_v: f32, roughness: f32) -> vec3f {
  // G7 Layer 3: gate sky specular visibility by probe confidence (visibility.a = sky_conf.y)
  // so low-confidence / newly disoccluded isolated edge pixels never flash unoccluded sky IBL.
  let conf_gate = smoothstep(0.25, 0.70, saturate(probe.visibility.a));
  let raw_vis = saturate(probe.visibility.r) * select(1.0, conf_gate, probe.valid > 0.0);
  let visibility = smoothstep(0.20, 0.55, raw_vis) * raw_vis;
  if probe.valid <= 0.0 {
    return environment * visibility;
  }
  let occlusion = saturate(pow(n_dot_v + visibility, exp2(-16.0 * roughness - 1.0)) - 1.0 + visibility);
  if occlusion >= 0.999 {
    return environment;
  }
  let local_radiance = native_gi_eval_sh_l1(probe, reflection_dir);
  return mix(local_radiance, environment, occlusion);
}

// M4 C2 (2026-12-11): single-source convex SH-L1 GI specular along Frostbite/Lagarde dominant GGX reflection
// direction with dipole damping (1.0 * L0 exact on white furnace, no indoor sky-IBL double-mix or diffuse-as-spec).
fn native_gi_specular_c2(
  environment: vec3f,
  probe: NativeGiProbe,
  surface_normal: vec3f,
  reflection_dir: vec3f,
  roughness: f32
) -> vec3f {
  if probe.valid <= 0.0 {
    let conf_gate = smoothstep(0.25, 0.70, saturate(probe.visibility.a));
    let raw_vis = saturate(probe.visibility.r);
    let visibility = smoothstep(0.20, 0.55, raw_vis) * raw_vis * conf_gate;
    return environment * visibility;
  }
  let alpha = roughness * roughness;
  let dom_f = (1.0 - alpha) * (sqrt(max(1.0 - alpha, 0.0)) + alpha);
  let raw_dir = mix(surface_normal, reflection_dir, dom_f);
  let dir_len2 = dot(raw_dir, raw_dir);
  let spec_dir = select(surface_normal, raw_dir * inverseSqrt(dir_len2), dir_len2 > 1e-6);
  let dipole_atten = 1.0 - 0.35 * alpha;
  let sh_r = vec4f(probe.sh_r);
  let sh_g = vec4f(probe.sh_g);
  let sh_b = vec4f(probe.sh_b);
  let base_r = sh_r.x * 2.0;
  let base_g = sh_g.x * 2.0;
  let base_b = sh_b.x * 2.0;
  let dr = sh_r.yzw - sh_r.x * 0.5 * surface_normal;
  let dg = sh_g.yzw - sh_g.x * 0.5 * surface_normal;
  let db = sh_b.yzw - sh_b.x * 0.5 * surface_normal;
  let spec_raw = vec3f(
    max(base_r + 3.0 * dipole_atten * dot(dr, spec_dir), base_r * 0.25),
    max(base_g + 3.0 * dipole_atten * dot(dg, spec_dir), base_g * 0.25),
    max(base_b + 3.0 * dipole_atten * dot(db, spec_dir), base_b * 0.25)
  );
  let cos_lim = max(native_gi_eval_sh_l1(probe, surface_normal), vec3f(0.0));
  // Fused production probes already fold sky env into SH (visibility.z < 0); only add sky IBL for unfused probes.
  let env_add = select(1.0, 0.0, probe.visibility.z < 0.0);
  return mix(spec_raw, cos_lim, alpha * alpha) + environment * (saturate(probe.visibility.r) * env_add);
}
` : ""}
`;
}

export const NATIVE_GI_DIFFUSE_WGSL = nativeGiDiffuseWgsl(false);

/** Native forward GI uses an exact current transparent receiver publication.
 * The historical opaque-background SH proxy has no optical identity. */
const SURFACE_GRAPHS = new WeakMap<CompiledAppearanceGraph, Map<string, CompiledAppearanceGraph>>();

/** Native Surface consumes radiance inputs only. Alpha belongs to the independent
 * coverage raster program; retaining it here would issue samples with no consumer. */
export function nativeSurfaceMaterialGraph(
  graph: CompiledAppearanceGraph,
  unlit: boolean,
  transparent = false
): CompiledAppearanceGraph {
  let variants = SURFACE_GRAPHS.get(graph);
  const key = `${unlit}/${transparent}`;
  const cached = variants?.get(key);
  if (cached) {
    return cached;
  }
  const consumed = new Set(
    unlit
      ? ["baseColor"]
      : [
          "baseColor",
          "metallic",
          "roughness",
          "occlusion",
          "ior",
          "specularWeight",
          "specularColor",
          "emissive",
          "translucencyColor",
          "translucencyWeight",
          "subsurfacePower",
          "subsurfaceThickness",
          "coatWeight",
          "coatRoughness",
          "coatNormalTS",
          "coatNormalTSValidity",
          "normalTS",
          "normalTSValidity"
        ]
  );
  if (!unlit) {
    for (const name of ["diffuseRoughness","f82Tint","coatTint","coatIor","coatDarkening","thinFilmWeight",
      "thinFilmThicknessNm","thinFilmIor","fuzzWeight","fuzzRoughness","fuzzColor","anisotropyStrength","anisotropyRotation",
      ...Object.keys(AUTHORED_SOURCE_CLOSURE_OUTPUTS)]) {
      if (graph.outputs[name] !== undefined) consumed.add(name);
    }
  }
  if (transparent) {
    consumed.add("alpha");
    if(graph.outputs[AUTHORED_DELTA_GLASS_OUTPUT]!==undefined) consumed.add(AUTHORED_DELTA_GLASS_OUTPUT);
    if (graph.outputs[AUTHORED_HEIGHT_OUTPUT] !== undefined) {
      for (const field of AUTHORED_HEIGHT_OUTPUTS) consumed.add(field);
    }
  }
  const isLiteral = (name: string, expected: readonly number[]): boolean => {
    const refs = graph.outputs[name];
    return refs?.length === expected.length && refs.every((ref, channel) => {
      const instruction = graph.instructions[ref]!;
      return instruction.kind === "constant" && instruction.value === expected[channel];
    });
  };
  if (isLiteral("normalTS", [0, 0, 1])) {
    consumed.delete("normalTS");
    consumed.delete("normalTSValidity");
  }
  if (isLiteral("coatWeight", [0])) {
    consumed.delete("coatWeight");
    consumed.delete("coatRoughness");
    consumed.delete("coatNormalTS");
    consumed.delete("coatNormalTSValidity");
  } else if (isLiteral("coatNormalTS", [0, 0, 1])) {
    consumed.delete("coatNormalTS");
    consumed.delete("coatNormalTSValidity");
  }
  if (!unlit && graph.outputs._eeClosureDistribution !== undefined) {
    // Qualified authored closure owns all optical inputs. Do not retain and
    // sample the old approximate Principled graph merely to overwrite it.
    consumed.clear();
    for (const name of Object.keys(AUTHORED_SOURCE_CLOSURE_OUTPUTS)) {
      if(graph.outputs[name]!==undefined) consumed.add(name);
    }
  }
  const selected = selectAppearanceProductProgram(
    graph,
    Object.fromEntries(Object.entries(graph.outputs).filter(([name]) => consumed.has(name)))
  );
  if (!variants) {
    variants = new Map();
    SURFACE_GRAPHS.set(graph, variants);
  }
  variants.set(key, selected);
  return selected;
}

const COMPUTE = 4;
const read = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: COMPUTE,
  buffer: { type: "read-only-storage" }
});
const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: COMPUTE,
  buffer: { type: "uniform" }
});
const texture = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: COMPUTE,
  texture: { sampleType }
});

/** Full physical profile, including providers. No auto layout or material-count specialization. */
export function nativeSurfaceDescriptor(
  program: NativeMaterialProgram,
  materialLayout: readonly GPUBindGroupLayoutEntry[],
  profile: NativeSurfaceShaderProfile
): AppearanceProgramDescriptor {
  if (profile.bootstrap && profile.diagnostic) {
    throw new Error("Bootstrap Surface cannot publish the diagnostic shader profile");
  }
  const source = nativeSurfaceWgsl(program, profile);
  const usesMicroVisAttr = profile.microVisAttr === true && isDeferredLightingProfile(profile) && profile.compact;
  const completion = /struct GeometryCompletion \{([^}]+)\}/.exec(source);
  const streamed = source.includes("struct NativeGeometrySetup");
  if (!completion && !streamed && !usesMicroVisAttr) {
    throw new Error("Native Surface requires its generated GeometryCompletion layout");
  }
  const cornerFields = completion ? [...completion[1]!.matchAll(/: GeometryCorners,/g)].length : 0;
  const deferred = isDeferredLightingProfile(profile);
  const deferredProfile = deferred
    ? {
        physicalSun: !!profile.physicalSun,
        sunShadows: !!profile.physicalSun,
        vsmFilter: profile.vsmFilter ?? ("stable-pcf" as const),
        clouds: !!profile.clouds,
        globalIllumination: !!profile.globalIllumination,
        localLights: profile.localLights !== false,
        localShadows: !!profile.localShadows && profile.localLights !== false,
        localContactShadows: !!profile.localContactShadows && profile.localLights !== false,
        ambientOcclusion: profile.ambientOcclusion ?? ("off" as const),
        reflections: profile.reflections ?? ("off" as const)
      }
    : undefined;
  return {
    ...(deferredProfile ? { deferredLighting: deferredProfile } : {}),
    ...(usesMicroVisAttr ? { microVisAttr: true } : {}),
    source,
    entryPoint: "main",
    workgroupSize: 64,
    workgroupStorageBytes: usesMicroVisAttr
      ? 64
      : 32 +
        32 +
        32 +
        (deferred ? 64 : 0) +
        (streamed ? NATIVE_SURFACE_SETUP_BYTES + 32 : GPU_INSTANCE_RECORD_STRIDE + 80 + cornerFields * 48) +
        (profile.compact ? 0 : 512 + 16),
    groups: nativeSurfaceBindingGroups(materialLayout, {
      ...profile,
      microVisAttr: usesMicroVisAttr,
      virtualTextures: !!program.virtualTextures
    })
  };
}

/** Layout planning never generates the large shader. */
export function nativeSurfaceBindingGroups(
  materialLayout: readonly GPUBindGroupLayoutEntry[],
  profile: NativeSurfaceShaderProfile
): readonly (readonly GPUBindGroupLayoutEntry[])[] {
  const fusedSun = true;
  const deferred = isDeferredLightingProfile(profile);
  const usesMicroVisAttr = profile.microVisAttr === true && deferred && profile.compact;
  const directionalProduct = false;
  const localShadows = !!profile.localShadows && !!profile.finalPixel && !profile.unlit && profile.localLights !== false;
  const localContactShadows =
    !!profile.localContactShadows && !!profile.finalPixel && !profile.unlit && profile.localLights !== false;
  if (profile.finalPixel && !profile.reactive) {
    throw new RangeError("Final Pixel requires all three Temporal outputs");
  }
  if (usesMicroVisAttr) {
    const surfaceWeather = profile.surfaceWeather !== false;
    const foliageOptics = profile.foliageOptics !== false;
    const microGeometry: GPUBindGroupLayoutEntry[] = [
      sssrLobeStorageLayout(SSSR_LOBE_COMPUTE_BINDING, COMPUTE,profile.reflectionF90===true),
      uniform(0),
      read(1),
      ...(foliageOptics ? [read(4)] : []),
      {
        binding: OPAQUE_DEFERRED_RT0_BINDING,
        visibility: COMPUTE,
        storageTexture: { format: OPAQUE_DEFERRED_RT0_FORMAT, access: "write-only" as const }
      },
      {
        binding: OPAQUE_DEFERRED_RT1_BINDING,
        visibility: COMPUTE,
        storageTexture: { format: OPAQUE_DEFERRED_RT1_FORMAT, access: "write-only" as const }
      },
      {
        binding: OPAQUE_DEFERRED_RT2_BINDING,
        visibility: COMPUTE,
        storageTexture: { format: OPAQUE_DEFERRED_RT2_FORMAT, access: "write-only" as const }
      },
      {
        binding: OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING,
        visibility: COMPUTE,
        buffer: { type: "storage" as const }
      },
      {
        binding: OPAQUE_DEFERRED_CLOSURE_POOL_BINDING,
        visibility: COMPUTE,
        buffer: { type: "storage" as const }
      },
      ...(foliageOptics ? [read(16)] : []),
      { binding: 18, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" as const } }
    ];
    const microLighting: GPUBindGroupLayoutEntry[] = [
      uniform(4),
      ...(profile.physicalSun ? nativeSurfacePhysicalSunLayoutEntries() : []),
      ...(surfaceWeather ? nativeSurfaceWeatherLayoutEntries() : []),
      ...(foliageOptics ? nativeCanopyVolumeLayoutEntries() : [])
    ];
    const microMaterial: GPUBindGroupLayoutEntry[] = [
      read(0),
      ...(profile.virtualTextures ? [{ binding: 1, visibility: COMPUTE, buffer: { type: "storage" as const } }] : []),
      read(2),
      uniform(3),
      uniform(4)
    ];
    return [microGeometry, microLighting, microMaterial, materialLayout];
  }
  const geometry: GPUBindGroupLayoutEntry[] = [
    uniform(0),
    read(1),
    read(2),
    read(4),
    texture(5, "uint"),
    ...(deferred
      ? [
          sssrLobeStorageLayout(SSSR_LOBE_COMPUTE_BINDING, COMPUTE,profile.reflectionF90===true),
          {
            binding: OPAQUE_DEFERRED_RT0_BINDING,
            visibility: COMPUTE,
            storageTexture: { format: OPAQUE_DEFERRED_RT0_FORMAT, access: "write-only" as const }
          },
          {
            binding: OPAQUE_DEFERRED_RT1_BINDING,
            visibility: COMPUTE,
            storageTexture: { format: OPAQUE_DEFERRED_RT1_FORMAT, access: "write-only" as const }
          },
          {
            binding: OPAQUE_DEFERRED_RT2_BINDING,
            visibility: COMPUTE,
            storageTexture: { format: OPAQUE_DEFERRED_RT2_FORMAT, access: "write-only" as const }
          },
          {
            binding: OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING,
            visibility: COMPUTE,
            buffer: { type: "storage" as const }
          },
          {
            binding: OPAQUE_DEFERRED_CLOSURE_POOL_BINDING,
            visibility: COMPUTE,
            buffer: { type: "storage" as const }
          }
        ]
      : [
          {
            binding: 7,
            visibility: COMPUTE,
            storageTexture: { format: "rgba16float" as const, access: "write-only" as const }
          }
        ])
  ];
  if (profile.reactive && !deferred) {
    geometry.push({
      binding: 8,
      visibility: COMPUTE,
      storageTexture: { format: "rgba8unorm", access: "write-only" }
    });
  }
  const bankCount = profile.bankCount ?? 4;
  for (let binding = 11; binding < 11 + bankCount; binding++) {
    geometry.push(read(binding));
  }
  if (nativeSurfaceNeedsColdInstances(profile)) {
    geometry.push(read(16));
  }
  if (deferred) {
    geometry.push({ binding: 18, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" as const } });
  }
  const lighting: GPUBindGroupLayoutEntry[] = [];
  if (deferred) {
    const surfaceWeather = profile.surfaceWeather !== false;
    const foliageOptics = profile.foliageOptics !== false;
    lighting.push(uniform(4));
    if (profile.physicalSun) {
      lighting.push(...nativeSurfacePhysicalSunLayoutEntries());
    }
    if (surfaceWeather) {
      lighting.push(...nativeSurfaceWeatherLayoutEntries());
    }
    if (foliageOptics) {
      lighting.push(...nativeCanopyVolumeLayoutEntries());
    }
    const material: GPUBindGroupLayoutEntry[] = [read(0), uniform(3), uniform(4)];
    if (profile.virtualTextures) {
      material.push({ binding: 1, visibility: COMPUTE, buffer: { type: "storage" } });
    }
    if (profile.compact) {
      material.push(read(2));
    }
    if (profile.wind) {
      material.push(...foliageWindConsumerLayoutEntries(5, 6, 7, COMPUTE));
    }
    return [geometry, lighting, material, materialLayout];
  }
  if (!profile.unlit) {
    if (profile.localLights !== false) {
      lighting.push(
        read(0),
        uniform(1),
        profile.finalPixel ? { binding: 2, visibility: COMPUTE, buffer: { type: "storage" } } : read(2),
        read(3),
        ...(profile.forward
          ? [
              {
                binding: NATIVE_LTC_LUT_BINDING,
                visibility: COMPUTE,
                texture: { sampleType: "float" as const, viewDimension: "2d-array" as const }
              },
              {
                binding: NATIVE_LTC_LUT_SAMPLER_BINDING,
                visibility: COMPUTE,
                sampler: { type: "filtering" as const }
              }
            ]
          : [uniform(NATIVE_LTC_LUT_BINDING)])
      );
    }
    lighting.push(
      uniform(4),
      texture(5, "float"),
      texture(6, "float"),
      texture(7, "float"),
      ...(directionalProduct
        ? [
            texture(13, "unfilterable-float"),
            ...(localShadows
              ? [
                  texture(10, "depth"),
                  {
                    binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING,
                    visibility: COMPUTE,
                    sampler: { type: "comparison" as const }
                  }
                ]
              : [])
          ]
        : [
            uniform(8),
            texture(10, "depth"),
            ...(localShadows
              ? [
                  {
                    binding: NATIVE_LOCAL_VSM_SAMPLER_BINDING,
                    visibility: COMPUTE,
                    sampler: { type: "comparison" as const }
                  }
                ]
              : [])
          ]),
      ...(localContactShadows
        ? [{ binding: NATIVE_LOCAL_CONTACT_SHADOW_BINDING, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" as const, viewDimension: "2d-array" as const } }]
        : [])
    );
    if (profile.finalPixel && profile.globalIllumination) {
      lighting.push(texture(17, "uint"), texture(18, "uint"), texture(19, "unfilterable-float"));
    }
    if (profile.forward && profile.forwardGi) {
      const [sh0, sh1, meta] = NATIVE_FORWARD_GI_BINDINGS;
      lighting.push(texture(sh0, "uint"), texture(sh1, "uint"), texture(meta, "unfilterable-float"));
    }
  }
  if (profile.unlit && profile.finalPixel) {
    lighting.push({ binding: 2, visibility: COMPUTE, buffer: { type: "storage" } }, uniform(9));
  } else if (!profile.unlit && profile.finalPixel && profile.localLights === false) {
    // Final-pixel lighting owns this directory even when local light lookup is absent.
    lighting.push({ binding: 2, visibility: COMPUTE, buffer: { type: "storage" } });
  }
  if (!profile.unlit) {
    // Both IBL owners publish linear rgba16float. Only DFG uses hardware
    // filtering; oct radiance keeps exact f32 interpolation and seam support.
    lighting.push({ binding: 15, visibility: COMPUTE, sampler: { type: "filtering" } });
    if (fusedSun) {
      lighting.push(uniform(9));
      if (!directionalProduct) {
        lighting.push({ binding: 16, visibility: COMPUTE, sampler: { type: "non-filtering" } });
      }
    }
  }
  const material: GPUBindGroupLayoutEntry[] = [read(0), uniform(3), uniform(4)];
  if (profile.virtualTextures) {
    material.push({ binding: 1, visibility: COMPUTE, buffer: { type: "storage" } });
  }
  if (!profile.unlit && profile.physicalSun) {
    lighting.push(...nativeSurfacePhysicalSunLayoutEntries());
    if (!directionalProduct) {
      lighting.push(texture(14, "float"), { binding: 20, visibility: COMPUTE, sampler: { type: "filtering" } });
      if (profile.clouds) lighting.push(...cloudLayoutEntries(21, 4, true));
    }
  }
  if (!profile.unlit && !profile.forward && !profile.bootstrap) {
    if (profile.surfaceWeather !== false) {
      lighting.push(...nativeSurfaceWeatherLayoutEntries());
    }
    if (profile.foliageOptics !== false) {
      lighting.push(...nativeCanopyVolumeLayoutEntries());
    }
  }
  if (profile.compact) {
    material.push(read(2));
  }
  if (profile.wind) {
    material.push(...foliageWindConsumerLayoutEntries(5, 6, 7, COMPUTE));
  }
  if (profile.bootstrap) {
    return [geometry, !profile.unlit && profile.physicalSun ? nativeSurfacePhysicalSunLayoutEntries() : [], material, materialLayout];
  }
  return [geometry, lighting, material, materialLayout];
}

/** One complete physical Sun profile. No resource-limit reconstruction continuation. */
export function nativeSurfacePublicationDescriptors(
  program: NativeMaterialProgram,
  materialLayout: readonly GPUBindGroupLayoutEntry[],
  profile: NativeSurfaceShaderProfile,
  limits: Pick<GPUSupportedLimits, "maxSampledTexturesPerShaderStage" | "maxComputeWorkgroupStorageSize">
): { descriptor: AppearanceProgramDescriptor } {
  const descriptor = nativeSurfaceDescriptor(program, materialLayout, profile);
  if ((descriptor.workgroupStorageBytes ?? 0) > limits.maxComputeWorkgroupStorageSize) {
    throw new RangeError("Native Surface broadcast exceeds the negotiated workgroup storage limit");
  }
  const sampled = descriptor.groups.reduce(
    (sum, group) => sum + group.filter((entry) => entry.texture !== undefined).length,
    0
  );
  if (sampled > limits.maxSampledTexturesPerShaderStage) {
    throw new RangeError("Complete Final Pixel sampled footprint exceeds the negotiated limit");
  }
  return { descriptor: immutableAppearanceProgramDescriptor(descriptor) };
}

export const GEOMETRY_INPUTS: Readonly<Record<string, number>> = Object.freeze({
  uv0: 1,
  uv1: 2,
  uv2: 3,
  vertexColor: 4,
  normal: 5,
  tangent: 6,
  position: 7,
  viewDirection: 8,
  cameraPosition: 9,
  worldPosition: 10,
  worldNormal: 11,
  worldTangent: 12,
  viewPosition: 13,
  viewNormal: 14,
  [RAY_MATERIAL_INPUT.outgoing]: 15,
  [RAY_MATERIAL_INPUT.geometricNormal]: 16,
  [RAY_MATERIAL_INPUT.front]: 17,
  [RAY_MATERIAL_INPUT.primary]: 18,
  _eeSourceObjectPosition:19,
});

/** Shared native PBR/IBL/solar math. Raster profiles supply geometry and inputs;
 * compute profiles retain their winner recovery and temporal writes. */
export function nativeSurfaceShadingWgsl(
  program: NativeMaterialProgram,
  profile: NativeSurfaceShaderProfile
): { lighting: string; material: string } {
  const costSlice = profile.costSlice ?? "G";
  const fusedSun = true;
  const directionalProduct = false;
  const localShadows = !!profile.localShadows && !!profile.finalPixel && !profile.unlit && profile.localLights !== false;
  const localContactShadows =
    !!profile.localContactShadows && !!profile.finalPixel && !profile.unlit && profile.localLights !== false;
  const scalar = (name: string, fallback: string): string => {
    const output = program.outputs[name];
    return output === undefined ? fallback : `values[${output[0]}u]`;
  };
  const vector = (name: string, fallback: string): string => {
    const output = program.outputs[name];
    return output === undefined
      ? fallback
      : `vec3f(${output
          .slice(0, 3)
          .map((slot) => `values[${slot}u]`)
          .join(", ")})`;
  };
  if (profile.bootstrap) {
    if (profile.forward) {
      throw new Error("Bootstrap Surface cannot use the forward transparency profile");
    }
    const solarDeclarations = profile.unlit
      ? ""
      : profile.physicalSun
        ? /* wgsl */ `
${atmosphereRuntimeWgsl().split("fn atmosphere_sqrt_safe")[0]}
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;
${directionalProduct ? "@group(1) @binding(13) var opaque_directional: texture_2d<f32>;" : ""}
${profile.finalPixel ? "var<private> final_pixel_receiver: vec2u;" : ""}
const BOOTSTRAP_RECIPROCAL_PI: f32 = 0.31830988618379067154;
`
        : /* wgsl */ `
${profile.finalPixel ? "var<private> final_pixel_receiver: vec2u;" : ""}
const BOOTSTRAP_RECIPROCAL_PI: f32 = 0.31830988618379067154;
`;
    let bootstrapMaterial: string;
    if (profile.unlit) {
      bootstrapMaterial = `  let color = max(${vector("baseColor", "vec3f(0.0)")}, vec3f(0.0));`;
    } else {
      const solar =
        directionalProduct
          ? `  let sun_direction = normalize(native_physical_sun.sun_direction_world);
  let sun = textureLoad(opaque_directional, vec2i(pixel), 0);
  let solar = sun.rgb * max(sun.a, 0.0) * max(dot(normal, sun_direction), 0.0) * BOOTSTRAP_RECIPROCAL_PI;`
          : profile.physicalSun
          ? `  let sun_direction = normalize(native_physical_sun.sun_direction_world);
  let irradiance = select(native_physical_sun.sun_irradiance, vec3f(0.0), native_physical_sun.solar_disabled != 0u);
  let solar = irradiance * max(dot(normal, sun_direction), 0.0) * BOOTSTRAP_RECIPROCAL_PI;`
          : `  let sun_direction = normalize(vec3f(0.35, 0.8, 0.45));
  let solar = vec3f(2.4) * max(dot(normal, sun_direction), 0.0) * BOOTSTRAP_RECIPROCAL_PI;`;
      bootstrapMaterial = /* wgsl */ `
  let base = max(${vector("baseColor", "vec3f(1.0)")}, vec3f(0.0));
  let emissive = max(${vector("emissive", "vec3f(0.0)")}, vec3f(0.0));
${solar}
  let color = base * (solar + vec3f(0.035)) + emissive;
`;
    }
    return { lighting: solarDeclarations, material: bootstrapMaterial };
  }
  if (isDeferredLightingProfile(profile)) {
    const hasCoatNormal = program.outputs.coatNormalTS !== undefined;
    const hasBaseNormal = program.outputs.normalTS !== undefined;
    const hasAnisotropy = program.outputs.anisotropyStrength !== undefined;
    const hasBasis = hasBaseNormal || hasCoatNormal || hasAnisotropy;
    const surfaceWeather = profile.surfaceWeather !== false;
    const foliageOptics = profile.foliageOptics !== false;
    const usesMicroVisAttr = profile.microVisAttr === true && profile.compact;
    const specAaVarExpr = usesMicroVisAttr
      ? "attr.spec_aa_var"
      : !["A", "B0", "B", "C"].includes(costSlice)
        ? "attributes.center.input_5.w"
        : "0.0";
    const deferredLighting = /* wgsl */ `
${LIGHTING_BRDF_TYPES_WGSL}
${
  profile.physicalSun
    ? `${atmosphereRuntimeWgsl().split("fn atmosphere_sqrt_safe")[0]}
@group(1) @binding(12) var<uniform> native_physical_sun: PhysicalEnvironmentParameters;`
    : ""
}
struct NativeShadingView {
  width: u32,
  height: u32,
  frame_index: u32,
  lighting_mode: u32,
}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
${surfaceWeather ? nativeSurfaceWeatherWgsl() : ""}
${foliageOptics ? nativeCanopyVolumeWgsl() : ""}
${OPAQUE_DEFERRED_PACK_WGSL}
${sourceIndependentNormalWgsl(program)}
${sssrLobeWriterWgsl(0, SSSR_LOBE_COMPUTE_BINDING,profile.reflectionF90===true)}
`;
    const isIndependent = program.outputs._eeClosureDistribution !== undefined;
    const independentMaterialBlock = isIndependent
      ? /* wgsl */ `
  let metallic = 0.0;
  var mapped_normal = normal;
  var material: StandardMaterial;
  material.specularF90 = 1.0;
  material.energyCompensation = vec3f(1.0);
  material.translucency = vec3f(0.0);
  material.subsurfacePower = 12.0;
  material.subsurfaceThickness = 0.35;
  material.coatRoughness = 1.0;
  material.coatNormal = normal;
  material.f82Tint = vec3f(1.0);
  material.coatTint = vec3f(1.0);
  material.coatIor = 1.5;
  material.coatDarkening = 1.0;
  material.thinFilmThicknessNm = 0.0;
  material.thinFilmIor = 1.3;
  material.fuzzRoughness = 0.5;
  material.fuzzColor = vec3f(1.0);
  material.anisoTangent = vec3f(0.0);
  ${sourceIndependentMaterialWgsl(program,"select(resolved.world_plane.xyz,-resolved.world_plane.xyz,dot(resolved.world_plane.xyz,native_safe_normal(select(vec3f(settings.view_matrix[0].z,settings.view_matrix[1].z,settings.view_matrix[2].z),settings.camera_position_exposure.xyz-position,dot(vec3f(settings.view_projection[0].w,settings.view_projection[1].w,settings.view_projection[2].w),vec3f(settings.view_projection[0].w,settings.view_projection[1].w,settings.view_projection[2].w))>1e-20),normal))<0.0)","native_safe_normal(select(vec3f(settings.view_matrix[0].z,settings.view_matrix[1].z,settings.view_matrix[2].z),settings.camera_position_exposure.xyz-position,dot(vec3f(settings.view_projection[0].w,settings.view_projection[1].w,settings.view_projection[2].w),vec3f(settings.view_projection[0].w,settings.view_projection[1].w,settings.view_projection[2].w))>1e-20),normal)","length(vec3f(dot(frame_instances[work.instance_slot].affine_0.xyz,normal),dot(frame_instances[work.instance_slot].affine_1.xyz,normal),dot(frame_instances[work.instance_slot].affine_2.xyz,normal)))")}
`
      : /* wgsl */ `
  let base = max(${vector("baseColor", "vec3f(1.0)")}, vec3f(0.0));
  let metallic = clamp(${scalar("metallic", "0.0")}, 0.0, 1.0);
  ${
    hasBaseNormal
      ? `let raw_normal_ts = ${vector("normalTS", "vec3f(0.0, 0.0, 1.0)")};
  let normal_ts_valid = ${scalar("normalTSValidity", "1.0")} > 0.5;
  var mapped_normal = select(normal, native_safe_normal(basis * raw_normal_ts, normal), normal_ts_valid);
  let raw_nt_len = clamp(length(raw_normal_ts), 0.1, 1.0);
  let toksvig_var = select(0.0, 0.25 * max(0.0, (1.0 - raw_nt_len) / raw_nt_len - 0.001), normal_ts_valid);
  let spec_aa_var = min(0.18, ${specAaVarExpr} + toksvig_var);`
      : `var mapped_normal = normal;
  let spec_aa_var = ${specAaVarExpr};`
  }
  let revert_m1_openpbr = (settings.source_payload.x & 256u) != 0u;
  let revert_m1_spec_aa = (settings.source_payload.x & 512u) != 0u;
  let revert_m1_khr_spec = (settings.source_payload.x & 1024u) != 0u;
  var material: StandardMaterial;
  material.diffuse = base * (1.0 - metallic);
  let base_roughness = clamp(${scalar("roughness", "1.0")}, 0.002, 1.0);
  // M1 Kaplanyan/Toksvig Specular AA: add normal slope variance in alpha^2 = r^4 space, not linear alpha.
  let base_alpha = base_roughness * base_roughness;
  let raw_roughness_aa = select(
    clamp(sqrt(sqrt(base_alpha * base_alpha + spec_aa_var)), 0.002, 1.0),
    clamp(sqrt(base_alpha + spec_aa_var), 0.002, 1.0),
    revert_m1_spec_aa
  );
  material.occlusion = clamp(${scalar("occlusion", "1.0")}, 0.0, 1.0);
  material.coatFactor = clamp(${scalar("coatWeight", "0.0")}, 0.0, 1.0);
  let base_coat_roughness = clamp(${scalar("coatRoughness", "1.0")}, 0.002, 1.0);
  let coat_alpha = base_coat_roughness * base_coat_roughness;
  material.coatRoughness = select(
    clamp(sqrt(sqrt(coat_alpha * coat_alpha + spec_aa_var)), 0.002, 1.0),
    clamp(sqrt(coat_alpha + spec_aa_var), 0.002, 1.0),
    revert_m1_spec_aa
  );
  // OpenPBR 1.1 / Cycles Principled v2 dual-interface clearcoat + dielectric-only KHR_materials_specular:
  // glTF KHR_materials_clearcoat & Cycles Principled v2 (closure.h:364): keep base dielectric IOR under clearcoat.
  let ior = max(${scalar("ior", "1.5")}, 1.0);
  let coat_ior = select(clamp(${scalar("coatIor", "1.5")}, 1.0, 2.5), 1.5, revert_m1_openpbr);
  let f0 = (ior - 1.0) / (ior + 1.0);
  let spec_weight = clamp(${scalar("specularWeight", "1.0")}, 0.0, 1.0);
  let spec_color = max(${vector("specularColor", "vec3f(1.0)")}, vec3f(0.0));
  let dielectric_f0 = min(vec3f(f0 * f0) * spec_color, vec3f(1.0)) * spec_weight;
  material.specularF0 = select(
    mix(dielectric_f0, min(base, vec3f(1.0)), metallic),
    mix(vec3f(f0 * f0), base, metallic) * spec_color * spec_weight,
    revert_m1_khr_spec
  );
  let rb2_p1 = raw_roughness_aa * raw_roughness_aa;
  let rc2_p1 = material.coatRoughness * material.coatRoughness;
  material.roughness = select(
    raw_roughness_aa,
    clamp(sqrt(sqrt(rb2_p1 * rb2_p1 + 2.0 * material.coatFactor * rc2_p1 * rc2_p1)), 0.002, 1.0),
    material.coatFactor > 0.0
  );
  material.specularF90 = select(mix(spec_weight,1.0,metallic),1.0,spec_weight==0.0 && metallic==0.0 && clamp(${scalar("thinFilmWeight", "0.0")},0.0,1.0)>0.0);
  material.energyCompensation = vec3f(1.0);
  material.emissive = ${vector("emissive", "vec3f(0.0)")};
  material.translucency = ${vector("translucencyColor", "vec3f(0.0)")};
  material.translucencyWeight = clamp(${scalar("translucencyWeight", "0.0")}, 0.0, 1.0);
  material.subsurfacePower = clamp(${scalar("subsurfacePower", "12.0")}, 0.5, 64.0);
  material.subsurfaceThickness = clamp(${scalar("subsurfaceThickness", "0.35")}, 0.0, 1.0);
  material.coatNormal = ${hasCoatNormal ? `select(normal, native_safe_normal(basis * ${vector("coatNormalTS", "vec3f(0.0, 0.0, 1.0)")}, normal), ${scalar("coatNormalTSValidity", "1.0")} > 0.5)` : "normal"};
  material.diffuseRoughness = select(clamp(${scalar("diffuseRoughness", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  material.f82Tint = select(clamp(${vector("f82Tint", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0)), vec3f(1.0), revert_m1_openpbr);
  material.coatTint = select(clamp(${vector("coatTint", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0)), vec3f(1.0), revert_m1_openpbr);
  material.coatIor = coat_ior;
  material.coatDarkening = select(clamp(${scalar("coatDarkening", "1.0")}, 0.0, 1.0), 1.0, revert_m1_openpbr);
  material.thinFilmWeight = select(clamp(${scalar("thinFilmWeight", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  material.thinFilmThicknessNm = select(clamp(${scalar("thinFilmThicknessNm", "0.0")}, 0.0, 1200.0), 0.0, revert_m1_openpbr);
  material.thinFilmIor = select(clamp(${scalar("thinFilmIor", "1.3")}, 1.0, 2.5), 1.3, revert_m1_openpbr);
  material.fuzzWeight = select(clamp(${scalar("fuzzWeight", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  material.fuzzRoughness = select(clamp(${scalar("fuzzRoughness", "0.5")}, 0.0, 1.0), 0.5, revert_m1_openpbr);
  material.fuzzColor = select(clamp(${vector("fuzzColor", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0)), vec3f(1.0), revert_m1_openpbr);
  material.anisotropyStrength = select(clamp(${scalar("anisotropyStrength", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  ${
    hasBasis
      ? `let aniso_t0 = native_safe_normal(basis[0] - mapped_normal * dot(mapped_normal, basis[0]), basis[0]);
  let aniso_rot_rad = ${scalar("anisotropyRotation", "0.0")} * 6.28318530718;
  material.anisoTangent = native_safe_normal(
    aniso_t0 * cos(aniso_rot_rad) + cross(mapped_normal, aniso_t0) * sin(aniso_rot_rad),
    aniso_t0
  );`
      : `material.anisoTangent = vec3f(0.0);`
  }`;
    const deferredMaterial = /* wgsl */ `
${independentMaterialBlock}
  ${
    foliageOptics && !isIndependent
      ? `var foliage_canopy = NativeCanopySample(1.0, 1.0, 0.0, vec3f(0.0), 1.0);
  if (
    (resolved.flags & ${GPU_INSTANCE_FLAGS.HasImpostor}u) != 0u ||
    (material.translucencyWeight > 0.01 &&
      (resolved.flags & ${GPU_INSTANCE_FLAGS.WindAnimated | GPU_INSTANCE_FLAGS.AlphaTested | GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u)
  ) {
    let foliage_view_delta = settings.camera_position_exposure.xyz - position;
    let foliage_cam_dist = length(foliage_view_delta);
    let foliage_view_dir = native_safe_normal(foliage_view_delta, normal);
    let foliage_slot = work.instance_slot;
    foliage_canopy = native_apply_foliage_optics(
      &material,
      &mapped_normal,
      position,
      resolved.world_plane.xyz,
      foliage_view_dir,
      foliage_cam_dist,
      resolved.flags,
      source_instances[foliage_slot].geometry_record_index,
      frame_instances[foliage_slot].affine_0,
      frame_instances[foliage_slot].affine_1,
      frame_instances[foliage_slot].affine_2
    );
  }`
      : ""
  }
  ${
    surfaceWeather
      ? `if (surface_weather.params.x > 1.0e-4 || surface_weather.params.y > 1.0e-4 || surface_weather.params.z > 1.0e-4) {
    let weather_meters_per_world = ${profile.physicalSun ? "max(native_physical_sun.world_to_unit * 1000.0, 1.0e-4)" : "1.0"};
    let weather_sun_dir = ${profile.physicalSun ? "normalize(native_physical_sun.sun_direction_world)" : "normalize(vec3f(0.35, 0.78, 0.52))"};
    native_apply_surface_weather(
      &material,
      &mapped_normal,
      normal,
      position * weather_meters_per_world,
      settings.camera_position_exposure.xyz * weather_meters_per_world,
      weather_sun_dir,
      resolved.flags,
      metallic
    );
  }`
      : ""
  }
  ${
    foliageOptics && !isIndependent
      ? `var canopy_atten = 1.0;
  if (foliage_canopy.valid > 0.5 && material.translucencyWeight > 0.01) {
    canopy_atten = mix(0.26, 1.0, foliage_canopy.canopy_ao);
  }`
      : "let canopy_atten = 1.0;"
  }
  let base_radiance = select(vec3f(0.0), max(material.emissive, vec3f(0.0)), shading_view.lighting_mode == 0u || shading_view.lighting_mode == 8u);
  let receives_shadow = (resolved.flags & ${GPU_INSTANCE_FLAGS.ReceivesShadow}u) != 0u;
  let geom_n = select(
    resolved.world_plane.xyz,
    -resolved.world_plane.xyz,
    (resolved.flags & 16u) != 0u && dot(resolved.world_plane.xyz, settings.camera_position_exposure.xyz - position) < 0.0
  );
  let deferred_packed = deferred_surface_write(pixel, material, mapped_normal, geom_n, base_radiance, canopy_atten, deferred_seed_meta, receives_shadow);
  // Pass cl_has1=true for every owned shaded pixel (with cl_s1=vec4u(0u) when dynamically neutral
  // so pre-allocated slots clear to pflags=0, while inactive/other-bin lanes stay cl_has1=false).
  cl_has1 = true;
  cl_has2 = deferred_packed.has_slab1 && deferred_packed.has_slab2;
  cl_tflags = select(0u, deferred_packed.tile_flags, deferred_packed.has_slab1);
  cl_s1 = select(vec4u(0u), deferred_packed.slab1, deferred_packed.has_slab1);
  cl_s2 = select(vec4u(0u), deferred_packed.slab2, deferred_packed.has_slab1 && deferred_packed.has_slab2);
  cl_f90_tail=deferred_packed.f90_tail;
  if (route.w == 0u) {
    // Material directory already published the exact current constant winner.
    cl_eon=select(deferred_packed.eon_u8,0u,(raster_flags & ${NATIVE_MATERIAL_CONSTANT_EON_FLAG}u)!=0u);
    publish_reflection_lobes(pixel, cl_s1, cl_s2${profile.reflectionF90?",material.specularF90":""});
  }
`;
    return { lighting: deferredLighting, material: deferredMaterial };
  }
  const gi = !!profile.finalPixel && !!profile.globalIllumination && !profile.bootstrap && !profile.unlit;
  // Forward GI uses a separate exact receiver response; opaque GI stays in its own probe domain.
  const forwardGi = !!profile.forward && !!profile.forwardGi && !profile.unlit && !gi;
  const giEnv = gi;
  const surfaceWeather = !profile.unlit && !profile.forward && !profile.bootstrap && profile.surfaceWeather !== false;
  const foliageOptics = !profile.unlit && !profile.forward && !profile.bootstrap && profile.foliageOptics !== false;
  const specAaVarExpr =
    !profile.forward && !["A", "B0", "B", "C"].includes(costSlice) ? "attributes.center.input_5.w" : "0.0";
  const hasCoat = program.outputs.coatWeight !== undefined;
  const hasCoatNormal = program.outputs.coatNormalTS !== undefined;
  const hasBaseNormal = program.outputs.normalTS !== undefined;
  const hasAnisotropyFwd = program.outputs.anisotropyStrength !== undefined;
  const hasBasisFwd = hasBaseNormal || hasCoatNormal || hasAnisotropyFwd;
  const localLighting =
    profile.localLights === false
      ? { declarations: "", source: nativeLightingCoreWgsl() }
      : nativeLocalLighting(fusedSun,localShadows,localContactShadows,!!profile.forward,false,true,false,false,false,false,!!profile.forwardReceiverCapture);
  const lighting = profile.unlit
    ? profile.finalPixel
      ? FINAL_PIXEL_LIGHTING_DECLARATIONS_WGSL.replace(
          "var<storage, read> lighting_directory",
          "var<storage, read_write> lighting_directory"
        )
      : ""
    : /* wgsl */ `
${localLighting.source}
${sourceIndependentNormalWgsl(program)}
${directionalProduct ? "" : vsmSamplingWgsl(true, profile.vsmFilter ?? "stable-pcf")}
${profile.physicalSun ? nativeSurfacePhysicalSunWgsl(costSlice === "G" || costSlice === "K", profile.clouds, directionalProduct) : ""}
${NATIVE_ENVIRONMENT_SAMPLE_WGSL}
${ENVIRONMENT_BRDF_WGSL}
struct NativeShadingView {
  width: u32,
  height: u32,
  frame_index: u32,
  lighting_mode: u32,
}
@group(1) @binding(0) var<storage, read> node: array<u32>;
${localLighting.declarations}
${
  fusedSun
    ? `${directionalProduct
      ? FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.split("fn final_pixel_vsm_descriptor_count")[0]!.replace("var<storage, read> lighting_directory", "var<storage, read_write> lighting_directory")
      : profile.finalPixel ? FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL.replace("var<storage, read> lighting_directory", "var<storage, read_write> lighting_directory") : FINAL_PIXEL_LIGHTING_DIRECTORY_WGSL}
${vsmFilterNoiseWgsl("lighting_ranges.segments.y")}
${directionalProduct ? `@group(1) @binding(13) var opaque_directional: texture_2d<f32>;${localShadows ? "\n@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;" : ""}` : `
@group(1) @binding(8) var<uniform> vsm_constants: VsmSamplingConstants;
@group(1) @binding(10) var vsm_atlas_depth: texture_depth_2d;
@group(1) @binding(16) var vsm_atlas_sampler: sampler;`}`
    : ""
}
@group(1) @binding(4) var<uniform> shading_view: NativeShadingView;
@group(1) @binding(5) var environment_diffuse: texture_2d<f32>;
@group(1) @binding(6) var environment_specular: texture_2d<f32>;
@group(1) @binding(7) var environment_dfg: texture_2d<f32>;
@group(1) @binding(15) var environment_sampler: sampler;
${SPECULAR_AMBIENT_OCCLUSION_WGSL}
${NATIVE_SURFACE_OCCLUSION_WGSL}
${gi ? NATIVE_GI_DIFFUSE_WGSL : forwardGi ? NATIVE_FORWARD_GI_WGSL : ""}
${profile.forwardReceiverCapture?"var<private> native_forward_unqualified_sun:bool;":""}
${gi && profile.diagnostic ? NATIVE_GI_DEBUG_WGSL : ""}
${surfaceWeather ? nativeSurfaceWeatherWgsl() : ""}
${foliageOptics ? nativeCanopyVolumeWgsl() : ""}
${localContactShadows ? `@group(1) @binding(${NATIVE_LOCAL_CONTACT_SHADOW_BINDING}) var local_contact_shadow_mask: texture_2d_array<f32>;` : ""}
fn native_surface_occlusion(pixel: vec2u, normal: vec3f, material_visibility: f32) -> NativeSurfaceOcclusion {
  // Opaque deferred Pass 2B runs 32-bit VBAO + Bitmask-GGX; forward fallback uses material occlusion only.
  return NativeSurfaceOcclusion(1.0, material_visibility, material_visibility, normal, normal);
}
fn native_environment(material: StandardMaterial, normal: vec3f, geometry_normal: vec3f, direction: vec3f, pixel: vec2u, view_depth: f32, occlusion: NativeSurfaceOcclusion) -> vec3f {
  let lighting_mode = shading_view.lighting_mode;
  if (lighting_mode == 1u || lighting_mode == 4u || lighting_mode == 5u || lighting_mode == 8u) {
    return vec3f(0.0);
  }
  ${forwardGi ? `
  if(!native_forward_analytic_environment){
  let forwardIndirect=native_forward_gi_lookup(pixel,vec2u(shading_view.width,shading_view.height),shading_view.frame_index);
  if(forwardIndirect.state!=${NATIVE_FORWARD_GI_MODE.Disabled}u){
    // An unresolved receiver is explicitly unknown, with no fabricated
    // environment or opaque-background contribution. Owner publishes pending.
    if(forwardIndirect.state!=${NATIVE_FORWARD_GI_READY}u){return vec3f(0.0);}
    if(lighting_mode==2u){return forwardIndirect.diffuse;}
    if(lighting_mode==3u){return forwardIndirect.glossy+forwardIndirect.coat;}
    if(lighting_mode==6u){return forwardIndirect.glossy;}
    if(lighting_mode==7u){return forwardIndirect.coat;}
    return forwardIndirect.outgoing;
  }
  }
  ` : ""}
  // Bent normal steers only diffuse IBL, not resolved GI.
  var diffuse_direction = normal;
  ${
    profile.ambientOcclusion === "directional"
      ? `if (occlusion.screen_visibility < 1.0) {
    diffuse_direction = native_safe_normal(normal + occlusion.bent_normal, normal);
  }`
      : ""
  }
  let irradiance = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, diffuse_direction, 0u);
  ${giEnv ? "let gi_probe = native_gi_sample(pixel, view_depth, geometry_normal);\n  let gi = vec4f(select(vec3f(0.0), native_gi_eval_sh_l1(gi_probe, normal), gi_probe.valid > 0.0), gi_probe.valid);\n  let gi_visibility = gi_probe.visibility;\n  let gi_sky = gi_visibility.r;\n  // Smoothly hand off distant outdoor surfaces beyond the coarse World SDF clipmap (~40.25 m)\n  // back to unobstructed Sky IBL x AO, while keeping <= 34 m indoor rooms 100% protected.\n  let gi_far_fade = smoothstep(34.0, 40.0, view_depth);" : ""}
  let reflection = environment_aniso_reflection(normal, direction, material.anisoTangent, material.roughness, material.anisotropyStrength);
  let environment_radiance = sample_native_environment_atlas(environment_specular, environment_sampler, reflection, material.roughness);
  ${giEnv && !forwardGi ? "let single_spec = (settings.source_payload.x & 64u) == 0u && (settings.source_payload.x & 2u) != 0u;" : ""}
  let radiance = ${
    giEnv
      ? forwardGi
        ? "mix(native_gi_specular(environment_radiance, gi_probe, reflection, saturate(dot(normal, direction)), material.roughness), environment_radiance, gi_far_fade)"
        : "select(mix(native_gi_specular(environment_radiance, gi_probe, reflection, saturate(dot(normal, direction)), material.roughness), environment_radiance, gi_far_fade), native_gi_specular_c2(environment_radiance, gi_probe, normal, reflection, material.roughness), single_spec)"
      : "environment_radiance"
  };
  let env_nov = saturate(dot(normal, direction));
  let dfg = sample_environment_dfg(environment_dfg, environment_sampler, env_nov, material.roughness);
  var spec_dir_albedo = select(vec3f(0.0),environment_dfg_f82_multi_scatter_f90(dfg, material.specularF0, material.f82Tint, env_nov, material.roughness,material.specularF90),material.specularF90>0.0);
  if (material.thinFilmWeight > 0.0 && material.thinFilmThicknessNm > 0.5) {
    spec_dir_albedo = F_ThinFilm_Airy(env_nov, material.thinFilmIor, material.thinFilmThicknessNm, spec_dir_albedo, material.specularF0, material.thinFilmWeight);
  }
  let diff_f0 = ${profile.forward ? "min(material.specularF0, vec3f(0.04))" : "select(min(material.specularF0, vec3f(0.04)), material.specularF0, (settings.source_payload.x & 32u) != 0u)"};
  var diff_spec_e = select(vec3f(0.0),environment_dfg_multi_scatter_f90(dfg, diff_f0,material.specularF90),material.specularF90>0.0);
  if (material.thinFilmWeight > 0.0 && material.thinFilmThicknessNm > 0.5) {
    diff_spec_e = F_ThinFilm_Airy(env_nov, material.thinFilmIor, material.thinFilmThicknessNm, diff_spec_e, diff_f0, material.thinFilmWeight);
  }
  let diffuse_energy = environment_ibl_diffuse_energy(diff_spec_e) *
    environment_eon_diffuse_ratio(material.diffuse, env_nov, material.diffuseRoughness);
  let ao = occlusion.effective_visibility;
  let diffuse_ao = native_diffuse_multi_bounce(ao, material.diffuse);
  let base_specular_ao = eengine_specular_ao_lagarde(dot(normal, direction), ao, material.roughness);
  ${
    hasCoat
      ? `var base_attenuation = vec3f(1.0);
  var coat_radiance = vec3f(0.0);
  var coat_response = 0.0;
  var coat_specular_ao = 1.0;
  if material.coatFactor > 0.0 {
    let coat_fresnel = environment_clearcoat_dfg_fresnel_ior(
      environment_dfg,
      environment_sampler,
      dot(material.coatNormal, direction),
      material.coatRoughness,
      material.coatFactor,
      material.coatIor
    );
    let coat_trans = mix(vec3f(1.0), clamp(material.coatTint, vec3f(0.0), vec3f(1.0)), clamp(material.coatFactor, 0.0, 1.0));
    base_attenuation = vec3f(1.0 - coat_fresnel) * coat_trans;
    coat_response = coat_fresnel;
    let coat_refl = reflect(-direction, material.coatNormal);
    let coat_env = sample_native_environment_atlas(environment_specular, environment_sampler,
      coat_refl, material.coatRoughness);
    coat_radiance = ${
      giEnv
        ? forwardGi
          ? "mix(native_gi_specular(coat_env, gi_probe, coat_refl, saturate(dot(material.coatNormal, direction)), material.coatRoughness), coat_env, gi_far_fade)"
          : "select(mix(native_gi_specular(coat_env, gi_probe, coat_refl, saturate(dot(material.coatNormal, direction)), material.coatRoughness), coat_env, gi_far_fade), native_gi_specular_c2(coat_env, gi_probe, material.coatNormal, coat_refl, material.coatRoughness), single_spec)"
        : "coat_env"
    } * coat_fresnel;
    coat_specular_ao = eengine_specular_ao_lagarde(dot(material.coatNormal, direction), ao, material.coatRoughness);
  }`
      : `let base_attenuation = vec3f(1.0);
  let coat_radiance = vec3f(0.0);
  let coat_response = 0.0;
  let coat_specular_ao = 1.0;`
  }
  ${
    giEnv
      ? forwardGi
        ? `let gi_ao = native_diffuse_multi_bounce(occlusion.material_visibility, material.diffuse);
  let gi_weight = gi.a * (1.0 - gi_far_fade);
  let gi_fallback_sky = mix(gi_sky, 1.0, gi_far_fade);
  let gi_add_env = select(1.0, 0.0, gi_visibility.z < 0.0);
  let gi_total_inc = gi.rgb + irradiance * (RECIPROCAL_PI * saturate(gi_sky) * gi_add_env);
  var diffuse = mix(irradiance * material.diffuse * RECIPROCAL_PI * diffuse_ao * gi_fallback_sky,
    gi_total_inc * material.diffuse * gi_ao, gi_weight) * diffuse_energy;`
        : `let gi_active = (settings.source_payload.x & 2u) != 0u;
  let single_ao = (settings.source_payload.x & 8u) == 0u;
  let single_diff = (settings.source_payload.x & 16u) == 0u;
  let contact_strength = saturate(bitcast<f32>(settings.source_payload.y));
  let gi_contact = mix(vec3f(1.0), native_diffuse_multi_bounce(occlusion.screen_visibility, material.diffuse), contact_strength);
  let gi_ao = select(
    occlusion.material_visibility * gi_contact,
    native_diffuse_multi_bounce(min(occlusion.material_visibility, mix(1.0, occlusion.screen_visibility, contact_strength)), material.diffuse),
    single_ao
  );
  let gi_weight = select(gi.a * (1.0 - gi_far_fade), select(0.0, 1.0, gi_active && gi.a > 1.0e-4), single_diff);
  let gi_fallback_sky = select(mix(gi_sky, 1.0, gi_far_fade), 1.0, single_diff);
  let gi_add_env = select(1.0, 0.0, gi_visibility.z < 0.0);
  let gi_total_inc = gi.rgb + irradiance * (RECIPROCAL_PI * saturate(gi_sky) * gi_add_env);
  var diffuse = select(
    mix(irradiance * material.diffuse * RECIPROCAL_PI * diffuse_ao * gi_fallback_sky,
      gi_total_inc * material.diffuse * gi_ao, gi_weight),
    gi_total_inc * material.diffuse * gi_ao,
    gi_weight >= 0.9999
  ) * diffuse_energy;`
      : "var diffuse = irradiance * material.diffuse * diffuse_energy * RECIPROCAL_PI * diffuse_ao;"
  }
  ${hasCoat ? "if (material.coatFactor > 0.0) { let coat_tir_alb = clamp(material.diffuse + max(material.specularF0 - vec3f(0.04), vec3f(0.0)) * (1.0 / 0.96), vec3f(0.0), vec3f(1.0)); diffuse *= environment_coat_tir_ratio_ex(coat_tir_alb, material.coatFactor, material.coatIor, material.coatDarkening); }" : ""}
  if (material.translucencyWeight > 0.0) {
    // Filament surface_light_indirect.fs::evaluateSubsurfaceIBL (commit 41f996de8f, Apache-2.0):
    // combine view-independent back irradiance with view-dependent reverse-view prefiltered radiance.
    let back_env = sample_native_environment_atlas_mip(environment_diffuse, environment_sampler, -normal, 0u);
    ${
      giEnv
        ? `let back_irradiance = mix(back_env * gi_fallback_sky,
      select(vec3f(0.0), native_gi_eval_sh_l1(gi_probe, -normal) * PI + back_env * (saturate(gi_sky) * gi_add_env), gi_probe.valid > 0.0), gi_weight);`
        : "let back_irradiance = back_env;"
    }
    let back_roughness = saturate(material.roughness + saturate(material.subsurfaceThickness) * 0.5);
    let view_dependent = sample_native_environment_atlas(environment_specular, environment_sampler, -direction, back_roughness);
    let sss_attenuation = (1.0 - saturate(material.subsurfaceThickness)) * (0.5 * RECIPROCAL_PI);
    diffuse += material.translucency * material.translucencyWeight *
      (back_irradiance + view_dependent) * sss_attenuation * occlusion.material_visibility;
  }
  let specular = radiance * spec_dir_albedo * base_specular_ao;
  var fuzz_ibl = vec3f(0.0);
  var fuzz_atten = 1.0;
  if (material.fuzzWeight > 1.0e-4) {
    let fw = clamp(material.fuzzWeight, 0.0, 1.0);
    let fr = clamp(material.fuzzRoughness, 0.01, 1.0);
    let fc = clamp(material.fuzzColor, vec3f(0.0), vec3f(1.0));
    let e_fuzz = openpbr_fuzz_directional_albedo(env_nov, fr);
    let fuzz_max = max(fc.r, max(fc.g, fc.b));
    fuzz_atten = clamp(1.0 - fw * fuzz_max * e_fuzz, 0.0, 1.0);
    let fuzz_env = ${giEnv ? "mix(irradiance * RECIPROCAL_PI, gi.rgb, gi.a * (1.0 - gi_far_fade))" : "irradiance * RECIPROCAL_PI"};
    fuzz_ibl = fc * (fw * e_fuzz) * fuzz_env * ao;
  }
  ${
    gi && profile.diagnostic
      ? "native_gi_debug(irradiance * RECIPROCAL_PI * diffuse_ao, gi, gi_visibility, gi_ao, pixel, saturate(dot(normal, direction)), select(gi_far_fade, 0.0, single_diff));"
      : ""
  }
  if (lighting_mode == 2u) {
    return diffuse * base_attenuation * fuzz_atten + fuzz_ibl;
  }
  if (lighting_mode == 3u) {
    return (specular * base_attenuation + coat_radiance * coat_specular_ao) * fuzz_atten;
  }
  if (lighting_mode == 6u) {
    return specular * base_attenuation * fuzz_atten;
  }
  if (lighting_mode == 7u) {
    return coat_radiance * coat_specular_ao * fuzz_atten;
  }
  return ((diffuse + specular) * base_attenuation + coat_radiance * coat_specular_ao) * fuzz_atten + fuzz_ibl;
}
`;
  const sunLighting = directionalProduct
    ? "native_surface_product_sun(directional_product, geometry, material, occlusion)"
    : "native_surface_physical_sun(prepare_direct_physical(normalize(native_physical_sun.sun_direction_world), geometry, material), resolved_position, resolved.flags, native_light_visibility(sun_visibility, native_micro_visibility(normalize(native_physical_sun.sun_direction_world), occlusion)))";
  const localDirect =
    profile.localLights === false
      ? "select(material.emissive, vec3f(0.0), shading_view.lighting_mode == 4u)"
      : "shade_standard_material_direct(material, geometry, vec2f(pixel) + vec2f(0.5), view_depth, occlusion)";
  const directLighting = localDirect + (profile.physicalSun ? " + " + sunLighting : "");
  const directEnabled = "shading_view.lighting_mode == 0u || shading_view.lighting_mode == 4u";
  let materialLighting = `${directionalProduct ? "  let directional_product = textureLoad(opaque_directional, vec2i(pixel), 0);\n" : ""}  var direct = vec3f(0.0);
  if (${directEnabled}) {
    direct = ${directLighting};
    ${foliageOptics ? "if (foliage_canopy.valid > 0.5 && material.translucencyWeight > 0.01) { direct *= mix(0.26, 1.0, foliage_canopy.canopy_ao); }" : ""}
  }
  if (shading_view.lighting_mode == 8u) {
    direct = material.emissive;
  }
  ${profile.forwardReceiverCapture&&profile.physicalSun?`
  if(native_forward_unqualified_sun){
    // Only an actually positive omitted physical Sun lobe owes visibility.
    let support=${sunLighting.replace("sun_visibility,","1.0,")};
    native_forward_unqualified_sun=any(support>vec3f(0.0));
  }
  `:""}
  let color = direct${profile.forwardReceiverCapture ? "" : " + native_environment(material, mapped_normal, normal, direction, pixel, view_depth, occlusion)"};`;
  if (!profile.forward && (costSlice === "D" || costSlice === "E") && !profile.unlit) {
    // One real shared BRDF evaluation under unit irradiance. F replaces this
    // incident with the actual atmosphere Sun; it does not add a second BRDF.
    const direction = profile.physicalSun
      ? "normalize(native_physical_sun.sun_direction_world)"
      : "normalize(vec3f(0.3, 0.8, 0.4))";
    materialLighting = /* wgsl */ `
  var diagnostic_incident: GpuPrimitiveTypeTable;
  diagnostic_incident.direction = ${direction};
  diagnostic_incident.color = vec3f(1.0);
  var diagnostic_reflected: ReflectedLight;
  re_direct_physical(diagnostic_incident, geometry, material, &diagnostic_reflected);
  // Same local term as production: without local lights (profile.localLights false)
  // shade_standard_material_direct is not emitted and the term is the emissive select.
  let local = ${localDirect};
  let color = local + diagnostic_reflected.diffuse + diagnostic_reflected.specular${
    costSlice === "E" ? " + native_environment(material, mapped_normal, normal, direction, pixel, view_depth, occlusion)" : ""
  };`;
  }
  const material = profile.unlit
    ? /* wgsl */ `
  let color = ${vector("baseColor", "vec3f(0.0)")};
  ${
    profile.diagnostic
      ? `native_surface_debug_rgb = color;
  if settings.source_payload.z == ${NATIVE_SURFACE_DEBUG_MODE.normal}u { native_surface_debug_rgb = normal * 0.5 + 0.5; }
  if settings.source_payload.z == ${NATIVE_SURFACE_DEBUG_MODE.roughness}u { native_surface_debug_rgb = vec3f(0.0); }`
      : ""
  }
`
    : /* wgsl */ `
  let base = max(${vector("baseColor", "vec3f(1.0)")}, vec3f(0.0));
  let metallic = clamp(${scalar("metallic", "0.0")}, 0.0, 1.0);
  ${
    hasBaseNormal
      ? `let raw_normal_ts = ${vector("normalTS", "vec3f(0.0, 0.0, 1.0)")};
  let normal_ts_valid = ${scalar("normalTSValidity", "1.0")} > 0.5;
  var mapped_normal = select(normal, native_safe_normal(basis * raw_normal_ts, normal), normal_ts_valid);
  let raw_nt_len = clamp(length(raw_normal_ts), 0.1, 1.0);
  let toksvig_var = select(0.0, 0.25 * max(0.0, (1.0 - raw_nt_len) / raw_nt_len - 0.001), normal_ts_valid);
  let spec_aa_var = min(0.18, ${specAaVarExpr} + toksvig_var);`
      : `var mapped_normal = normal;
  let spec_aa_var = ${specAaVarExpr};`
  }
  let revert_m1_openpbr = ${profile.forward ? "false" : "(settings.source_payload.x & 256u) != 0u"};
  let revert_m1_spec_aa = ${profile.forward ? "false" : "(settings.source_payload.x & 512u) != 0u"};
  let revert_m1_khr_spec = ${profile.forward ? "false" : "(settings.source_payload.x & 1024u) != 0u"};
  var material: StandardMaterial;
  material.diffuse = base * (1.0 - metallic);
  let base_roughness = clamp(${scalar("roughness", "1.0")}, 0.002, 1.0);
  // M1 Kaplanyan/Toksvig Specular AA: add normal slope variance in alpha^2 = r^4 space, not linear alpha.
  let base_alpha = base_roughness * base_roughness;
  let raw_roughness_aa = select(
    clamp(sqrt(sqrt(base_alpha * base_alpha + spec_aa_var)), 0.002, 1.0),
    clamp(sqrt(base_alpha + spec_aa_var), 0.002, 1.0),
    revert_m1_spec_aa
  );
  material.occlusion = clamp(${scalar("occlusion", "1.0")}, 0.0, 1.0);
  material.coatFactor = clamp(${scalar("coatWeight", "0.0")}, 0.0, 1.0);
  let base_coat_roughness = clamp(${scalar("coatRoughness", "1.0")}, 0.002, 1.0);
  let coat_alpha = base_coat_roughness * base_coat_roughness;
  material.coatRoughness = select(
    clamp(sqrt(sqrt(coat_alpha * coat_alpha + spec_aa_var)), 0.002, 1.0),
    clamp(sqrt(coat_alpha + spec_aa_var), 0.002, 1.0),
    revert_m1_spec_aa
  );
  // glTF KHR_materials_clearcoat & Cycles Principled v2 (closure.h:364): keep base dielectric IOR under clearcoat.
  let ior = max(${scalar("ior", "1.5")}, 1.0);
  let coat_ior = select(clamp(${scalar("coatIor", "1.5")}, 1.0, 2.5), 1.5, revert_m1_openpbr);
  let f0 = (ior - 1.0) / (ior + 1.0);
  let spec_weight = clamp(${scalar("specularWeight", "1.0")}, 0.0, 1.0);
  let spec_color = max(${vector("specularColor", "vec3f(1.0)")}, vec3f(0.0));
  let dielectric_f0 = min(vec3f(f0 * f0) * spec_color, vec3f(1.0)) * spec_weight;
  material.specularF0 = select(
    mix(dielectric_f0, min(base, vec3f(1.0)), metallic),
    mix(vec3f(f0 * f0), base, metallic) * spec_color * spec_weight,
    revert_m1_khr_spec
  );
  let rb2_fwd = raw_roughness_aa * raw_roughness_aa;
  let rc2_fwd = material.coatRoughness * material.coatRoughness;
  material.roughness = select(
    raw_roughness_aa,
    clamp(sqrt(sqrt(rb2_fwd * rb2_fwd + 2.0 * material.coatFactor * rc2_fwd * rc2_fwd)), 0.002, 1.0),
    material.coatFactor > 0.0
  );
  material.specularF90 = select(mix(spec_weight,1.0,metallic),1.0,spec_weight==0.0 && metallic==0.0 && clamp(${scalar("thinFilmWeight", "0.0")},0.0,1.0)>0.0);
  // Both direct and environment paths retain the existing single-scatter profile.
  material.energyCompensation = vec3f(1.0);
  material.emissive = ${vector("emissive", "vec3f(0.0)")};
  material.translucency = ${vector("translucencyColor", "vec3f(0.0)")};
  material.translucencyWeight = clamp(${scalar("translucencyWeight", "0.0")}, 0.0, 1.0);
  material.subsurfacePower = clamp(${scalar("subsurfacePower", "12.0")}, 0.5, 64.0);
  material.subsurfaceThickness = clamp(${scalar("subsurfaceThickness", "0.35")}, 0.0, 1.0);
  material.coatNormal = ${hasCoatNormal ? `select(normal, native_safe_normal(basis * ${vector("coatNormalTS", "vec3f(0.0, 0.0, 1.0)")}, normal), ${scalar("coatNormalTSValidity", "1.0")} > 0.5)` : "normal"};
  material.diffuseRoughness = select(clamp(${scalar("diffuseRoughness", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  material.f82Tint = select(clamp(${vector("f82Tint", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0)), vec3f(1.0), revert_m1_openpbr);
  material.coatTint = select(clamp(${vector("coatTint", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0)), vec3f(1.0), revert_m1_openpbr);
  material.coatIor = coat_ior;
  material.coatDarkening = select(clamp(${scalar("coatDarkening", "1.0")}, 0.0, 1.0), 1.0, revert_m1_openpbr);
  material.thinFilmWeight = select(clamp(${scalar("thinFilmWeight", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  material.thinFilmThicknessNm = select(clamp(${scalar("thinFilmThicknessNm", "0.0")}, 0.0, 1200.0), 0.0, revert_m1_openpbr);
  material.thinFilmIor = select(clamp(${scalar("thinFilmIor", "1.3")}, 1.0, 2.5), 1.3, revert_m1_openpbr);
  material.fuzzWeight = select(clamp(${scalar("fuzzWeight", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  material.fuzzRoughness = select(clamp(${scalar("fuzzRoughness", "0.5")}, 0.0, 1.0), 0.5, revert_m1_openpbr);
  material.fuzzColor = select(clamp(${vector("fuzzColor", "vec3f(1.0)")}, vec3f(0.0), vec3f(1.0)), vec3f(1.0), revert_m1_openpbr);
  material.anisotropyStrength = select(clamp(${scalar("anisotropyStrength", "0.0")}, 0.0, 1.0), 0.0, revert_m1_openpbr);
  ${
    hasBasisFwd
      ? `let aniso_t0 = native_safe_normal(basis[0] - mapped_normal * dot(mapped_normal, basis[0]), basis[0]);
  let aniso_rot_rad = ${scalar("anisotropyRotation", "0.0")} * 6.28318530718;
  material.anisoTangent = native_safe_normal(
    aniso_t0 * cos(aniso_rot_rad) + cross(mapped_normal, aniso_t0) * sin(aniso_rot_rad),
    aniso_t0
  );`
      : `material.anisoTangent = vec3f(0.0);`
  }
  ${sourceIndependentMaterialWgsl(program,"select(resolved.world_plane.xyz,-resolved.world_plane.xyz,dot(resolved.world_plane.xyz,native_safe_normal(select(vec3f(settings.view_matrix[0].z,settings.view_matrix[1].z,settings.view_matrix[2].z),settings.camera_position_exposure.xyz-position,dot(vec3f(settings.view_projection[0].w,settings.view_projection[1].w,settings.view_projection[2].w),vec3f(settings.view_projection[0].w,settings.view_projection[1].w,settings.view_projection[2].w))>1e-20),normal))<0.0)","native_safe_normal(select(vec3f(settings.view_matrix[0].z,settings.view_matrix[1].z,settings.view_matrix[2].z),settings.camera_position_exposure.xyz-position,dot(vec3f(settings.view_projection[0].w,settings.view_projection[1].w,settings.view_projection[2].w),vec3f(settings.view_projection[0].w,settings.view_projection[1].w,settings.view_projection[2].w))>1e-20),normal)","length(vec3f(dot(frame_instances[work.instance_slot].affine_0.xyz,normal),dot(frame_instances[work.instance_slot].affine_1.xyz,normal),dot(frame_instances[work.instance_slot].affine_2.xyz,normal)))")}
  ${
    foliageOptics
      ? `var foliage_canopy = NativeCanopySample(1.0, 1.0, 0.0, vec3f(0.0), 1.0);
  if ((resolved.flags & ${GPU_INSTANCE_FLAGS.WindAnimated | GPU_INSTANCE_FLAGS.AlphaTested | GPU_INSTANCE_FLAGS.DoubleSided | GPU_INSTANCE_FLAGS.HasImpostor}u) != 0u) {
    let foliage_view_delta = settings.camera_position_exposure.xyz - position;
    let foliage_cam_dist = length(foliage_view_delta);
    let foliage_view_dir = native_safe_normal(foliage_view_delta, normal);
    ${
      !["A", "B0", "B", "C"].includes(costSlice)
        ? `let foliage_slot = work.instance_slot;
    foliage_canopy = native_apply_foliage_optics(
      &material,
      &mapped_normal,
      position,
      resolved.world_plane.xyz,
      foliage_view_dir,
      foliage_cam_dist,
      resolved.flags,
      source_instances[foliage_slot].geometry_record_index,
      frame_instances[foliage_slot].affine_0,
      frame_instances[foliage_slot].affine_1,
      frame_instances[foliage_slot].affine_2
    );`
        : `foliage_canopy = native_apply_foliage_optics(
      &material,
      &mapped_normal,
      position,
      resolved.world_plane.xyz,
      foliage_view_dir,
      foliage_cam_dist,
      resolved.flags,
      instance_source.geometry_record_index,
      instance_source.current_affine_0,
      instance_source.current_affine_1,
      instance_source.current_affine_2
    );`
    }
  }`
      : ""
  }
  ${
    surfaceWeather
      ? `if (surface_weather.params.x > 1.0e-4 || surface_weather.params.y > 1.0e-4 || surface_weather.params.z > 1.0e-4) {
    let weather_meters_per_world = ${profile.physicalSun ? "max(native_physical_sun.world_to_unit * 1000.0, 1.0e-4)" : "1.0"};
    let weather_sun_dir = ${profile.physicalSun ? "normalize(native_physical_sun.sun_direction_world)" : "normalize(vec3f(0.35, 0.78, 0.52))"};
    native_apply_surface_weather(
      &material,
      &mapped_normal,
      normal,
      position * weather_meters_per_world,
      settings.camera_position_exposure.xyz * weather_meters_per_world,
      weather_sun_dir,
      resolved.flags,
      metallic
    );
  }`
      : ""
  }
  ${
    profile.diagnostic
      ? `let weather_diag_active = ${surfaceWeather ? "surface_weather.params.x > 1.0e-4 || surface_weather.params.y > 1.0e-4 || surface_weather.params.z > 1.0e-4" : "false"};
  switch settings.source_payload.z {
    case ${NATIVE_SURFACE_DEBUG_MODE.baseColor}u: { native_surface_debug_rgb = select(base, select(material.diffuse / max(1.0 - metallic, 1.0e-4), base, metallic > 0.99), weather_diag_active); }
    case ${NATIVE_SURFACE_DEBUG_MODE.normal}u: { native_surface_debug_rgb = mapped_normal * 0.5 + 0.5; }
    case ${NATIVE_SURFACE_DEBUG_MODE.roughness}u: { let dbg_wc_w = clamp(-material.coatFactor, 0.0, 1.0); let dbg_eff_r = select(material.roughness, mix(material.roughness, material.coatRoughness, dbg_wc_w), dbg_wc_w > 0.0); native_surface_debug_rgb = vec3f(select(clamp(${scalar("roughness", "1.0")}, 0.0, 1.0), dbg_eff_r, weather_diag_active)); }
    default: {}
  }`
      : ""
  }
  let direction = native_safe_normal(settings.camera_position_exposure.xyz - position, mapped_normal);
  let geometry = SurfaceGeometry(mapped_normal, native_safe_normal(resolved.world_plane.xyz, normal), position, direction);
  let view_depth = max(-(settings.view_matrix * vec4f(position, 1.0)).z, 1e-4);
  let occlusion = native_surface_occlusion(pixel, mapped_normal, material.occlusion);
${materialLighting}
`;
  return { lighting, material };
}

/** Native straight-line material + real winner recovery and provider math, invocation-private. */
export function nativeSurfaceWgsl(
  program: NativeMaterialProgram,
  profile: NativeSurfaceShaderProfile
): string {
  const costSlice = profile.costSlice ?? "G";
  const fusedSun = true;
  const directionalProduct = false;
  const localShadows = !!profile.localShadows && !!profile.finalPixel && !profile.unlit && profile.localLights !== false;
  const localContactShadows =
    !!profile.localContactShadows && !!profile.finalPixel && !profile.unlit && profile.localLights !== false;
  const streamed = !["A", "B0", "B", "C"].includes(costSlice);
  if (costSlice === "Q0") {
    throw new RangeError("Q0 embedded VSM query slice is retired; use the Native Sun consumer timing");
  }
  if (!/^(?:[A-G]|B0|Q0|K)$/.test(costSlice)) {
    throw new RangeError("Native cost slice must be A through G, B0 or K (Resolve query keys)");
  }
  const needShadingTangent =
    !profile.unlit &&
    (program.outputs.normalTS !== undefined ||
      program.outputs.coatNormalTS !== undefined ||
      program.outputs.anisotropyStrength !== undefined);
  let needs = profile.unlit
    ? profile.finalPixel
      ? 1 << 7
      : 0
    : (1 << 7) | (1 << 5) | (!streamed || needShadingTangent ? 1 << 6 : 0);
  if (profile.diagnostic && profile.unlit) needs |= 1 << 5;
  const geometryKinds = new Set<number>();
  const centerGeometryKinds = new Set<number>(
    profile.unlit ? (profile.diagnostic ? [5] : []) : !streamed || needShadingTangent ? [5, 6] : [5]
  );
  const inputKinds: Array<number | undefined> = [];
  const inputExpressions: string[] = [];
  program.inputs.forEach((input, index) => {
    if (program.inputPointCounts[index] === 0) {
      return;
    }
    if (input.domain === "dynamic" || input.domain === "nonlocal") {
      inputKinds[index] = undefined;
      inputExpressions[index] = (
        program.instanceInputs
          ? `vec4f(${Array.from(
              { length: 4 },
              (_, channel) =>
                `native_material_constant(entry.constant_base, ${program.constants.length + 2 + index * 4 + channel}u)`
            ).join(", ")})`
          : `native_frame_inputs[${index}u]`
      );
      return;
    }
    const kind = GEOMETRY_INPUTS[input.name];
    if (kind === undefined) {
      throw new Error(`Native Surface input '${input.name}' requires an explicit geometry semantic`);
    }
    inputKinds[index] = kind;
    inputExpressions[index] = "";
    needs |= 1 << kind;
    if (!streamed || program.inputPointCounts[index] === 3) {
      geometryKinds.add(kind);
    }
    centerGeometryKinds.add(kind);
  });
  const geometrySample = nativeGeometryUsesSample(centerGeometryKinds);
  const neighborGeometrySample = nativeGeometryUsesSample(geometryKinds);
  const geometrySampleDeclarations = streamed
    ? "  let attributes = native_surface_attributes(setup, work.instance_slot, interpolation);"
    : [
        ...(geometrySample
          ? ["  let geometry_center = native_geometry_sample(corners, interpolation.weights);"]
          : []),
        ...(neighborGeometrySample
          ? [
              "  let geometry_x = native_geometry_neighbor_sample(corners, interpolation.weights + interpolation.dx);",
              "  let geometry_y = native_geometry_neighbor_sample(corners, interpolation.weights + interpolation.dy);"
            ]
          : [])
      ].join("\n");
  const geometryCenter = geometrySample ? "geometry_center" : "corners, interpolation.weights";
  const inputs: string[] = [];
  program.inputs.forEach((input, index) => {
    if (program.inputPointCounts[index] === 0) {
      return;
    }
    const kind = inputKinds[index];
    for (const [point, weights] of [
      ["center", "interpolation.weights"],
      ["x", "interpolation.weights + interpolation.dx"],
      ["y", "interpolation.weights + interpolation.dy"]
    ]) {
      let pointExpression = inputExpressions[index]!;
      if (kind !== undefined) {
        const neighbor = point !== "center";
        const inputFunction = `native_geometry_input_${neighbor ? "neighbor_" : ""}${kind}`;
        const usesSample = neighbor ? neighborGeometrySample : geometrySample;
        pointExpression = streamed
          ? `attributes.${neighbor ? point : "center"}.input_${kind}`
          : usesSample
            ? `${inputFunction}(geometry_${point})`
            : `${inputFunction}(corners, ${weights})`;
      }
      if (streamed && point !== "center" && program.inputPointCounts[index] !== 3) {
        continue;
      }
      inputs.push(`  inputs.${point}[${index}u] = ${pointExpression};`);
    }
  });
  // Tangent orthogonalization, normal orientation and view-direction fallback
  // require normal/position even when only that derived input is authored.
  if ((needs & ((1 << 5) | (1 << 6) | (1 << 8) | (1 << 11) | (1 << 12) | (1 << 14))) !== 0) {
    needs |= (1 << 5) | (1 << 7);
  }
  const deferred = isDeferredLightingProfile(profile);
  const usesMicroVisAttr = profile.microVisAttr === true && deferred && profile.compact;
  if (usesMicroVisAttr) {
    const foliageOptics = profile.foliageOptics !== false;
    const { lighting: microLighting, material: microMaterial } = nativeSurfaceShadingWgsl(program, profile);
    const fastSurfaceVt = !profile.diagnostic;
    const evaluatorSource = program.virtualTextures
      ? program.source.replace(
          VIRTUAL_TEXTURE_SAMPLE_WGSL,
          virtualTextureSampleWgsl(false, fastSurfaceVt, false)
        )
      : program.source;
    const microInputs: string[] = [];
    program.inputs.forEach((input, index) => {
      const pts = program.inputPointCounts[index] ?? 1;
      if (pts === 0) {
        return;
      }
      if (input.domain === "dynamic" || input.domain === "nonlocal") {
        const expr = inputExpressions[index]!;
        microInputs.push(`  inputs.center[${index}u] = ${expr};`);
        if (pts === 3) {
          microInputs.push(`  inputs.x[${index}u] = ${expr};`);
          microInputs.push(`  inputs.y[${index}u] = ${expr};`);
        }
        return;
      }
      const kind = inputKinds[index];
      switch (kind) {
        case 1:
          microInputs.push(`  inputs.center[${index}u] = vec4f(attr.uv0, 0.0, 0.0);`);
          if (pts === 3) {
            microInputs.push(`  inputs.x[${index}u] = vec4f(attr.uv0 + attr.uv0_dx, 0.0, 0.0);`);
            microInputs.push(`  inputs.y[${index}u] = vec4f(attr.uv0 + attr.uv0_dy, 0.0, 0.0);`);
          }
          break;
        case 2:
          microInputs.push(`  inputs.center[${index}u] = vec4f(attr.uv1, 0.0, 0.0);`);
          if (pts === 3) {
            microInputs.push(`  inputs.x[${index}u] = vec4f(attr.uv1 + attr.uv1_dx, 0.0, 0.0);`);
            microInputs.push(`  inputs.y[${index}u] = vec4f(attr.uv1 + attr.uv1_dy, 0.0, 0.0);`);
          }
          break;
        case 4:
          microInputs.push(`  inputs.center[${index}u] = attr.vertex_color;`);
          break;
        case 5:
        case 11:
          microInputs.push(`  inputs.center[${index}u] = vec4f(attr.normal, attr.spec_aa_var);`);
          break;
        case 6:
        case 12:
          microInputs.push(`  inputs.center[${index}u] = attr.tangent;`);
          break;
        case 7:
        case 10:
          microInputs.push(`  inputs.center[${index}u] = vec4f(attr.world_pos, 1.0);`);
          break;
        case 8:
          microInputs.push(
            `  inputs.center[${index}u] = vec4f(native_safe_normal(settings.camera_position_exposure.xyz - attr.world_pos, attr.normal), 0.0);`
          );
          break;
        case 9:
          microInputs.push(`  inputs.center[${index}u] = vec4f(settings.camera_position_exposure.xyz, 1.0);`);
          break;
        case 13:
          microInputs.push(`  inputs.center[${index}u] = settings.view_matrix * vec4f(attr.world_pos, 1.0);`);
          break;
        case 14:
          microInputs.push(
            `  inputs.center[${index}u] = vec4f((settings.view_matrix * vec4f(attr.normal, 0.0)).xyz, attr.spec_aa_var);`
          );
          break;
        default:
          throw new Error(`MicroVisAttr does not support Native Surface geometry kind ${kind}`);
      }
    });
    const surfaceWeather = profile.surfaceWeather !== false;
    const hasStaticClosureOutputs =
      program.outputs._eeClosureDistribution !== undefined ||
      foliageOptics ||
      surfaceWeather ||
      profile.reflectionF90 === true ||
      program.outputs.emissive !== undefined ||
      program.outputs.coatWeight !== undefined ||
      program.outputs.translucencyWeight !== undefined ||
      program.outputs.thinFilmWeight !== undefined ||
      program.outputs.fuzzWeight !== undefined ||
      program.outputs.anisotropyStrength !== undefined ||
      program.outputs.f82Tint !== undefined ||
      program.outputs.diffuseRoughness !== undefined;
  const microSource = /* wgsl */ `
// Card G.2: Decoupled MicroVisAttr Material Shading Kernel (0 V5 geometry frontend, 0 LDS).
${foliageOptics ? `${GPU_INSTANCE_RECORD_WGSL}\n${GPU_FRAME_INSTANCE_WGSL}` : ""}
${MICRO_VIS_ATTR_READ_WGSL}
fn native_safe_normal(value: vec3f, fallback: vec3f) -> vec3f {
  let length2 = dot(value, value);
  if (length2 > 1e-20) { return value * inverseSqrt(length2); }
  return fallback;
}
${
  sourceIndependentHasHeight(program)
    ? `fn micro_source_plane_delta(col: vec4f, col_z: vec4f, p: vec3f, gn: vec3f) -> vec3f {
  let h0 = col + col_z;
  let h1 = col + col_z * 0.5;
  let r0 = h0.xyz / select(min(h0.w, -1e-20), max(h0.w, 1e-20), h0.w >= 0.0);
  let r1 = h1.xyz / select(min(h1.w, -1e-20), max(h1.w, 1e-20), h1.w >= 0.0);
  let rd = r1 - r0;
  let denom = dot(rd, gn);
  if (abs(denom) <= 1e-12) { return vec3f(0.0); }
  return r0 + rd * (dot(p - r0, gn) / denom) - p;
}`
    : ""
}
struct MicroResolvedProxy {
  world_plane: vec4f,
  flags: u32,
}
struct MicroWorkProxy {
  instance_slot: u32,
}
${microLighting}
${hasStaticClosureOutputs ? SPARSE_CLOSURE_POOL_WRITE_WGSL : ""}
${FINAL_PIXEL_DIRECTORY_WGSL}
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
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var<storage, read> micro_vis_attrs: array<MicroVisAttrRecord>;
${foliageOptics ? "@group(0) @binding(4) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;" : ""}
@group(0) @binding(${OPAQUE_DEFERRED_RT0_BINDING}) var deferred_rt0: texture_storage_2d<${OPAQUE_DEFERRED_RT0_FORMAT}, write>;
@group(0) @binding(${OPAQUE_DEFERRED_RT1_BINDING}) var deferred_rt1: texture_storage_2d<${OPAQUE_DEFERRED_RT1_FORMAT}, write>;
@group(0) @binding(${OPAQUE_DEFERRED_RT2_BINDING}) var deferred_rt2: texture_storage_2d<${OPAQUE_DEFERRED_RT2_FORMAT}, write>;
${
  hasStaticClosureOutputs
    ? `@group(0) @binding(${OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING}) var<storage, read_write> deferred_closure_ctrl: array<atomic<u32>>;
@group(0) @binding(${OPAQUE_DEFERRED_CLOSURE_POOL_BINDING}) var<storage, read_write> deferred_closure_pool: array<atomic<u32>>;`
    : ""
}
${foliageOptics ? "@group(0) @binding(16) var<storage, read> source_instances: array<EEngineInstanceRecord>;" : ""}
@group(0) @binding(18) var mip_safety: texture_2d<f32>;
@group(2) @binding(0) var<storage, read> native_publication: array<u32>;
@group(2) @binding(2) var<storage, read> native_tiles: array<u32>;
@group(2) @binding(3) var<uniform> route: vec4u;
@group(2) @binding(4) var<uniform> native_frame_inputs: array<vec4f, ${Math.max(program.inputCount, 1)}>;
${nativePublicationCachedConstantAccessors("native_publication")}
${program.virtualTextures ? VIRTUAL_TEXTURE_TILE_FEEDBACK_WGSL : ""}
${evaluatorSource}

${hasStaticClosureOutputs ? "var<workgroup> wg_cl_uniform_tile: u32;" : ""}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let rec = route.z;
  let ov_count = native_tiles[rec + 3u];
  let queue_start = native_tiles[rec + 4u];
  let attr_offset = native_tiles[rec + 5u];
  let wg_base = (group.y * groups.x + group.x) * 64u;
  let work_index = wg_base + lane;
  let in_work = work_index < ov_count;
  let packed_xy = select(0x4000u, native_tiles[queue_start + work_index], in_work);
  let lane_empty = (packed_xy & 0x4000u) != 0u;
  let pixel = vec2u(packed_xy & 0x3fffu, (packed_xy >> 16u) & 0x3fffu);
  ${
    hasStaticClosureOutputs
      ? `if (lane == 0u) {
    wg_cl_uniform_tile = select(0u, 1u, (packed_xy & 0x8000u) != 0u && (wg_base + 64u) <= ov_count);
  }
  let cl_uniform_tile = workgroupUniformLoad(&wg_cl_uniform_tile) != 0u;`
      : ""
  }
  var cl_eon=0u;
  var cl_f90_tail=0u;
  var cl_has1 = false;
  var cl_has2 = false;
  var cl_tflags = 0u;
  var cl_s1 = vec4u(0u);
  var cl_s2 = vec4u(0u);

  if (in_work && !lane_empty) {
    let attr = micro_vis_attr_decode(micro_vis_attrs[attr_offset + work_index]);
    if (attr.valid && attr.material_slot < native_material_count()) {
      let entry = native_material_entry(attr.material_slot);
      if (entry.execution_bin == route.x && entry.program_index != 0xffffffffu) {
        native_init_constant_offset();
        let raster_flags = u32(native_material_constant(entry.constant_base, ${program.constants.length + 1}u));
        let resolved = MicroResolvedProxy(vec4f(attr.geometric, 0.0), attr.flags);
        let work = MicroWorkProxy(attr.instance_slot);
        let deferred_cov_code = select(select(0u, 2u, (raster_flags & 1u) != 0u), 1u, (raster_flags & ${NATIVE_MATERIAL_HASHED_ALPHA_FLAG}u) != 0u);
        let deferred_motion_ok = attr.motion_valid && entry.value_revision != 0u;
        let deferred_seed_meta = select(0u, 1u, deferred_motion_ok) | ((deferred_cov_code & 3u) << 1u);
${
  program.virtualTextures
    ? `        native_vt_pixel = pixel;
        native_vt_frame = settings.dimensions.z;
        native_vt_feedback_active = ((pixel.x ^ settings.dimensions.z) & 7u) == 0u && ((pixel.y ^ (settings.dimensions.z >> 3u)) & 7u) == 0u;
        native_vt_miss_active = ((pixel.x ^ settings.dimensions.z) & 1u) == 0u && ((pixel.y ^ (settings.dimensions.z >> 1u)) & 1u) == 0u;
        ${program.virtualTextureScreenPriority ? "native_vt_important = all(abs(vec2f(pixel) + vec2f(0.5) - vec2f(settings.dimensions.xy) * 0.5) < vec2f(settings.dimensions.xy) * 0.25);" : ""}`
    : ""
}
${evaluatorSource.includes("eengine_mip_bias_grad_scale") ? "        { let mip_safe_dims = max(vec2i(textureDimensions(mip_safety)), vec2i(1)); let mip_d_safe = textureLoad(mip_safety, clamp(vec2i(pixel), vec2i(0), mip_safe_dims - vec2i(1)), 0).x; eengine_mip_bias_grad_scale = mix(1.0, exp2(bitcast<f32>(settings.source.x)), mip_d_safe); }" : ""}
        var inputs: NativeMaterialInputs;
${microInputs.join("\n")}
        let values = native_material_evaluate(entry.constant_base, inputs);
        let position = attr.world_pos;
        let normal = attr.normal;
        ${
          sourceIndependentHasHeight(program)
            ? `let inv_dim = vec2f(1.0) / max(vec2f(settings.dimensions.xy), vec2f(1.0));
        let ndc_c = vec2f((f32(pixel.x) + 0.5) * inv_dim.x * 2.0 - 1.0, 1.0 - (f32(pixel.y) + 0.5) * inv_dim.y * 2.0);
        let ivp = settings.inverse_view_projection;
        let col_c = ivp[0] * ndc_c.x + ivp[1] * ndc_c.y + ivp[3];
        let source_pos_dx = micro_source_plane_delta(col_c + ivp[0] * (2.0 * inv_dim.x), ivp[2], position, attr.geometric);
        let source_pos_dy = micro_source_plane_delta(col_c + ivp[1] * (-2.0 * inv_dim.y), ivp[2], position, attr.geometric);`
            : ""
        }
        ${needShadingTangent ? "let tangent = attr.tangent;\n        let basis = mat3x3f(tangent.xyz, cross(normal, tangent.xyz) * tangent.w, normal);" : ""}
${microMaterial}
      }
    }
  }
  ${
    hasStaticClosureOutputs
      ? "closure_pool_emit_workgroup(lane, cl_uniform_tile, pixel, cl_has1, cl_has2, cl_tflags, cl_s1, cl_s2, cl_eon, route.w==0u,cl_f90_tail);"
      : ""
  }
}
`;
    return nativeSurfaceVtProbeWgsl(microSource, profile.vtProbe);
  }
  // Unlit and bootstrap shading return before the GI helpers are emitted
  // (nativeSurfaceShadingWgsl); they receive no GI, so no GI reactivity either.
  const gi = !deferred && !!profile.finalPixel && !!profile.globalIllumination && !profile.bootstrap && !profile.unlit;
  const reactiveDeclaration = deferred
    ? ""
    : profile.finalPixel
      ? nativeFinalPixelResponseWgsl(0, 8)
      : nativeResponseWgsl(!!profile.reactive);
  const reactiveWrite =
    profile.reactive && !profile.finalPixel
      ? `native_response_write(vec2i(pixel), (raster_flags & 1u) != 0u);`
      : "";
  const bankCount = profile.bankCount ?? 4;
  const needsColdInstances = nativeSurfaceNeedsColdInstances(profile);
  const productBindings = Array.from(
    { length: bankCount },
    (_, index) => `@group(0) @binding(${11 + index}) var<storage, read> product_bank_${index}: array<u32>;`
  ).join("\n");
  const { lighting, material } = nativeSurfaceShadingWgsl(program, profile);
  const directEnabled = "shading_view.lighting_mode == 0u || shading_view.lighting_mode == 4u";
  // Debug sampling uses the existing invocation facts; no cross-pass mask.
  const vsmDebug =
    !deferred && costSlice === "G" && profile.physicalSun && !profile.unlit && directionalProduct
      ? /* wgsl */ `
  if (directional_product.a < 0.0) {
    output_radiance = eengine_linear_rec709_to_rec2020(directional_product.rgb);
  }
`
      : "";
  const sharedCachePopulate = "  let cache_slot = select(0xffffffffu, 0u, tile_broadcast);";
  const pixelSelection = profile.compact
    ? /* wgsl */ `
  var pixel = vec2u(0u);
  var lane_active = false;
  var packed_xy = 0x4000u;
  var pixel_count = 0u;
  var lane_key = EENGINE_VISIBILITY_KEY_EMPTY;
  ${
    deferred
      ? `if (route.w == 1u) {
    let tiles_x = atomicLoad(&deferred_closure_pool[0u]);
    let wave_count = atomicLoad(&deferred_closure_ctrl[14u]);
    let linear_wg = group.y * 256u + group.x;
    if (linear_wg < wave_count && tiles_x != 0u) {
      let fr_base = atomicLoad(&deferred_closure_ctrl[5u]) + atomicLoad(&deferred_closure_ctrl[6u]);
      let tile_idx = atomicLoad(&deferred_closure_ctrl[fr_base + linear_wg]);
      pixel = vec2u((tile_idx % tiles_x) * 8u + (lane & 7u), (tile_idx / tiles_x) * 8u + (lane >> 3u));
      lane_active = all(pixel < settings.dimensions.xy) && closure_pool_tile_has_bit(pixel);
    }
    if (lane_active) {
      let raw_key = textureLoad(visibility, vec2i(pixel), 0).xy;
      lane_key = select(raw_key, vec2u(raw_key.x, raw_key.y & 0x7fffffffu), !all(raw_key == EENGINE_VISIBILITY_KEY_EMPTY));
    }
    if (lane == 0u) {
      wg_tile_broadcast = 0u;
      atomicStore(&wg_group_mixed, 0u);
      wg_representative_key = lane_key;
    }
    workgroupBarrier();
    if (!lane_active || all(lane_key == EENGINE_VISIBILITY_KEY_EMPTY) || any(lane_key != wg_representative_key)) {
      atomicOr(&wg_group_mixed, 1u);
    }
    workgroupBarrier();
    if (lane == 0u && (linear_wg >= wave_count || tiles_x == 0u)) {
      wg_tile_broadcast = 2u;
    }
    if (lane == 0u && atomicLoad(&wg_group_mixed) == 0u && geometry_frame.control.generation == settings.dimensions.w) {
      let rep_decoded = eengine_visibility_key_decode(wg_representative_key);
      if (rep_decoded.valid != 0u && geometry_key_in_range(rep_decoded)) {
        let rep_work = geometry_resolve_work(rep_decoded, frame_instances[rep_decoded.instance_slot]);
        if (
          rep_work.instance_slot < arrayLength(&frame_instances) &&
          frame_instances[rep_work.instance_slot].generation == select(settings.dimensions.w, settings.source.y, settings.source.y != 0u) &&
          rep_work.material_slot_or_range < native_material_count()
        ) {
          let rep_entry = native_material_entry(rep_work.material_slot_or_range);
          if (rep_entry.execution_bin == route.x${profile.finalPixel ? " && rep_entry.program_index != 0xffffffffu" : ""}) {
            wg_tile_broadcast = 1u;
          } else {
            wg_tile_broadcast = 2u;
          }
        } else {
          wg_tile_broadcast = 2u;
        }
      } else {
        wg_tile_broadcast = 2u;
      }
    }
  } else {
    let record = (route.x + route.z) * 8u;
    pixel_count = native_tiles[record + 1u];
    let work_index = (group.y * groups.x + group.x) * 64u + lane;
    let in_work = work_index < pixel_count;
    packed_xy = select(0x4000u, native_tiles[native_tiles[record] + work_index], in_work);
    lane_active = in_work && (packed_xy & 0x4000u) == 0u;
    pixel = vec2u(packed_xy & 0x3fffu, (packed_xy >> 16u) & 0x3fffu);
    if (lane == 0u) {
      wg_tile_broadcast = 0u;
      if (lane_active && (packed_xy & 0x80000000u) != 0u && geometry_frame.control.generation == settings.dimensions.w) {
        let rep_key = textureLoad(visibility, vec2i(pixel), 0).xy;
        let rep_decoded = eengine_visibility_key_decode(rep_key);
        if (rep_decoded.valid != 0u && geometry_key_in_range(rep_decoded)) {
          let rep_work = geometry_resolve_work(rep_decoded, frame_instances[rep_decoded.instance_slot]);
          if (
            rep_work.instance_slot < arrayLength(&frame_instances) &&
            frame_instances[rep_work.instance_slot].generation == select(settings.dimensions.w, settings.source.y, settings.source.y != 0u) &&
            rep_work.material_slot_or_range < native_material_count()
          ) {
            let rep_entry = native_material_entry(rep_work.material_slot_or_range);
            if (rep_entry.execution_bin == route.x${profile.finalPixel ? " && rep_entry.program_index != 0xffffffffu" : ""}) {
              wg_representative_key = rep_key;
              wg_tile_broadcast = 1u;
            }
          }
        }
      }
    }
  }
  let tb_mode = workgroupUniformLoad(&wg_tile_broadcast);
  if (tb_mode == 2u) {
    return;
  }
  let tile_broadcast = tb_mode == 1u;
  if (route.w != 1u && !tile_broadcast && lane_active) {
    let raw_key = textureLoad(visibility, vec2i(pixel), 0).xy;
    lane_key = select(
      raw_key,
      vec2u(raw_key.x, raw_key.y & 0x7fffffffu),
      route.w != 0u && !all(raw_key == EENGINE_VISIBILITY_KEY_EMPTY)
    );
  }`
      : `let record = (route.x + route.z) * 8u;
  pixel_count = native_tiles[record + 1u];
  let work_index = (group.y * groups.x + group.x) * 64u + lane;
  let in_work = work_index < pixel_count;
  packed_xy = select(0x4000u, native_tiles[native_tiles[record] + work_index], in_work);
  lane_active = in_work && (packed_xy & 0x4000u) == 0u;
  pixel = vec2u(packed_xy & 0x3fffu, (packed_xy >> 16u) & 0x3fffu);

  if (lane == 0u) {
    wg_tile_broadcast = 0u;
    if (lane_active && (packed_xy & 0x80000000u) != 0u && geometry_frame.control.generation == settings.dimensions.w) {
      let rep_key = textureLoad(visibility, vec2i(pixel), 0).xy;
      let rep_decoded = eengine_visibility_key_decode(rep_key);
      if (rep_decoded.valid != 0u && geometry_key_in_range(rep_decoded)) {
        let rep_work = geometry_resolve_work(rep_decoded, frame_instances[rep_decoded.instance_slot]);
        if (
          rep_work.instance_slot < arrayLength(&frame_instances) &&
          frame_instances[rep_work.instance_slot].generation == select(settings.dimensions.w, settings.source.y, settings.source.y != 0u) &&
          rep_work.material_slot_or_range < native_material_count()
        ) {
          let rep_entry = native_material_entry(rep_work.material_slot_or_range);
          if (rep_entry.execution_bin == route.x${profile.finalPixel ? " && rep_entry.program_index != 0xffffffffu" : ""}) {
            wg_representative_key = rep_key;
            wg_tile_broadcast = 1u;
          }
        }
      }
    }
  }
  let tile_broadcast = workgroupUniformLoad(&wg_tile_broadcast) != 0u;
  if (!tile_broadcast && lane_active) {
    lane_key = textureLoad(visibility, vec2i(pixel), 0).xy;
  }`
  }
${sharedCachePopulate}

`
    : /* wgsl */ `
  var pixel = id.xy + vec2u(route.y & 65535u, route.y >> 16u);
  var in_bounds = all(pixel < settings.dimensions.xy);
  ${
    deferred
      ? `if (route.w == 1u) {
    let tiles_x = atomicLoad(&deferred_closure_pool[0u]);
    let wave_count = atomicLoad(&deferred_closure_ctrl[14u]);
    let linear_wg = group.y * 256u + group.x;
    if (linear_wg < wave_count && tiles_x != 0u) {
      let fr_base = atomicLoad(&deferred_closure_ctrl[5u]) + atomicLoad(&deferred_closure_ctrl[6u]);
      let tile_idx = atomicLoad(&deferred_closure_ctrl[fr_base + linear_wg]);
      pixel = vec2u((tile_idx % tiles_x) * 8u + (lane & 7u), (tile_idx / tiles_x) * 8u + (lane >> 3u));
      in_bounds = all(pixel < settings.dimensions.xy) && closure_pool_tile_has_bit(pixel);
    } else {
      pixel = vec2u(0u);
      in_bounds = false;
    }
  }`
      : ""
  }
  let raw_dense_key = select(EENGINE_VISIBILITY_KEY_EMPTY, textureLoad(visibility, vec2i(pixel), 0).xy, in_bounds);
  let dense_key = ${deferred ? "select(raw_dense_key, vec2u(raw_dense_key.x, raw_dense_key.y & 0x7fffffffu), route.w != 0u && !all(raw_dense_key == EENGINE_VISIBILITY_KEY_EMPTY))" : "raw_dense_key"};

  if (lane == 0u) {
    wg_tile_broadcast = 0u;
    atomicStore(&wg_group_mixed, 0u);
    wg_representative_key = dense_key;
  }
  workgroupBarrier();
  if (!in_bounds || all(dense_key == EENGINE_VISIBILITY_KEY_EMPTY) || any(dense_key != wg_representative_key)) {
    atomicOr(&wg_group_mixed, 1u);
  }
  workgroupBarrier();
  if (lane == 0u && atomicLoad(&wg_group_mixed) == 0u && geometry_frame.control.generation == settings.dimensions.w) {
    let rep_decoded = eengine_visibility_key_decode(dense_key);
    if (rep_decoded.valid != 0u && geometry_key_in_range(rep_decoded)) {
      let rep_work = geometry_resolve_work(rep_decoded, frame_instances[rep_decoded.instance_slot]);
      if (
        rep_work.instance_slot < arrayLength(&frame_instances) &&
        frame_instances[rep_work.instance_slot].generation == select(settings.dimensions.w, settings.source.y, settings.source.y != 0u) &&
        rep_work.material_slot_or_range < native_material_count()
      ) {
        let rep_entry = native_material_entry(rep_work.material_slot_or_range);
        if (rep_entry.execution_bin == route.x${profile.finalPixel ? " && rep_entry.program_index != 0xffffffffu" : ""}) {
          wg_tile_broadcast = 1u;
        }
      }
    }
  }
  let tile_broadcast = workgroupUniformLoad(&wg_tile_broadcast) != 0u;
  let lane_active = in_bounds;
  let lane_key = dense_key;
${sharedCachePopulate}

`;
  const rasterFlags = `  let raster_flags = u32(native_material_constant(entry.constant_base, ${program.constants.length + 1}u));`;
  const needShadingNormal = !profile.unlit || !!profile.diagnostic;
  const normalDecl = needShadingNormal
    ? `  let normal = ${streamed ? "attributes.center.input_5" : `native_geometry_input_5(${geometryCenter})`}.xyz;\n`
    : "";
  const tangentDecl =
    !profile.unlit && (!streamed || needShadingTangent)
      ? `  let tangent = ${streamed ? "attributes.center.input_6" : `native_geometry_input_6(${geometryCenter})`};\n  let basis = mat3x3f(tangent.xyz, cross(normal, tangent.xyz) * tangent.w, normal);\n`
      : "";
  let evaluation = /* wgsl */ `
${geometrySampleDeclarations}
  var inputs: NativeMaterialInputs;
${inputs.join("\n")}
  let values = native_material_evaluate(entry.constant_base, inputs);
${fusedSun ? "" : rasterFlags}
  let position = resolved_position;
${sourceIndependentHasHeight(program) ? `let source_pos_dx = native_resolved_position_weighted(resolved,pixel+vec2u(1u,0u),interpolation.weights+interpolation.dx)-position;
  let source_pos_dy = native_resolved_position_weighted(resolved,pixel+vec2u(0u,1u),interpolation.weights+interpolation.dy)-position;` : ""}
${normalDecl}${tangentDecl}${material}
`;
  if (costSlice === "A" || costSlice === "B0" || costSlice === "B" || costSlice === "C") {
    // Fixed output would DCE the reconstruction. Consume every requested corner
    // and interpolation result. This deliberately adds anchor ALU and changes
    // liveness: A/B/C are diagnostic bounds, not standalone production costs.
    const fields = ["position", "normal", "tangent", "uv", "uv2", "color"];
    const cornerTerms = fields.flatMap((field) =>
      [0, 1, 2].map((corner) => `dot(corners.${field}.p${corner}, vec4f(0.13, 0.19, 0.23, 0.29))`)
    );
    cornerTerms.push(
      "dot(corners.world_plane, vec4f(0.31, 0.37, 0.41, 0.43))",
      "dot(interpolation.weights, vec3f(0.47, 0.53, 0.59))"
    );
    // The fused entry already declares raster_flags before evaluation.
    evaluation = `${fusedSun ? "" : rasterFlags}\n  var diagnostic_anchor = ${cornerTerms.join(" +\n    ")};\n`;
    if (costSlice !== "A") {
      // B0 shares A's reconstruction anchor, but consumes only center inputs.
      // B additionally keeps finite one-pixel footprints and neighbour inputs live.
      const diagnosticInputs =
        costSlice === "B0" ? inputs.filter((line) => line.startsWith("  inputs.center[")) : inputs;
      // The inputs read the geometry samples declared for the production evaluation
      // (geometry_center / _x / _y); B0 keeps only the center one.
      const diagnosticDeclarations =
        costSlice === "B0"
          ? geometrySampleDeclarations.split("\n").filter((line) => !/geometry_[xy] =/.test(line)).join("\n")
          : geometrySampleDeclarations;
      evaluation += `${diagnosticDeclarations}\n  var inputs: NativeMaterialInputs;\n${diagnosticInputs.join("\n")}\n`;
      for (let index = 0; index < program.inputCount; index++) {
        for (const [point, factor] of [
          ["center", "1.17"],
          ["x", "1.93"],
          ["y", "2.71"]
        ]) {
          if (costSlice === "B0" && point !== "center") {
            continue;
          }
          evaluation += `  diagnostic_anchor += dot(inputs.${point}[${index}u], vec4f(0.13, 0.19, 0.23, 0.29)) * ${factor};\n`;
        }
      }
      if (costSlice !== "B0") {
        evaluation +=
          "  diagnostic_anchor += dot(interpolation.dx, vec3f(0.61, 0.67, 0.71)) + dot(interpolation.dy, vec3f(0.73, 0.79, 0.83));\n";
      }
    }
    if (costSlice === "C") {
      evaluation += "  let values = native_material_evaluate(entry.constant_base, inputs);\n";
      const slots = [...new Set(Object.values(program.outputs).flat())];
      for (const slot of slots) {
        evaluation += `  diagnostic_anchor += values[${slot}u] * 0.17;\n`;
      }
    }
    evaluation += "  let color = vec3f(0.2) + vec3f(diagnostic_anchor * 0.0001);\n";
  }
  const seedSurfaceBlock =
    !deferred && profile.finalPixel
      ? /* wgsl */ `let hot_inst_resp = frame_instances[work.instance_slot];
    let resp_motion_valid = hot_instance_motion_valid(hot_inst_resp) && entry.value_revision != 0u;
    let resp_cov_kind = select(select(0.0, 1.0, (raster_flags & 1u) != 0u), 0.5,
      (raster_flags & ${NATIVE_MATERIAL_HASHED_ALPHA_FLAG}u) != 0u);
    seed_response_write(pixel, resp_motion_valid, ${gi ? `native_gi_reactive(pixel, resolved_position, ${streamed ? "native_face_normal(resolved.world_plane.xyz, resolved_position)" : "vec3f(0.0)"})` : "0.0"}, resp_cov_kind);`
      : "";
  const fastSurfaceVt = !profile.diagnostic;
  const evaluatorSource = program.virtualTextures
    ? program.source.replace(
        VIRTUAL_TEXTURE_SAMPLE_WGSL,
        virtualTextureSampleWgsl(!!profile.diagnostic, fastSurfaceVt, false)
      )
    : program.source;
  const denseUnassignedHdr =
    profile.compact || deferred
      ? ""
      : "if (settings.source.z != 0u) { textureStore(hdr, vec2i(pixel), vec4f(0.0, 0.0, 0.0, 1.0)); }";
  const deferredSeedBlock =
    deferred && profile.finalPixel
      ? /* wgsl */ `let hot_inst = frame_instances[work.instance_slot];
    let deferred_cov_code = select(select(0u, 2u, (raster_flags & 1u) != 0u), 1u, (raster_flags & ${NATIVE_MATERIAL_HASHED_ALPHA_FLAG}u) != 0u);
    let deferred_motion_ok = hot_instance_motion_valid(hot_inst) && entry.value_revision != 0u;
    deferred_seed_meta = select(0u, 1u, deferred_motion_ok) | ((deferred_cov_code & 3u) << 1u);`
      : "";
  const source = /* wgsl */ `
// Native cost slice: ${costSlice}
${profile.wind ? foliageWindConsumerWgsl(2, 5, 6, 7) : ""}
${streamed ? nativeSurfaceSetupWgsl({ wind: !!profile.wind, viewProjectionExpr: "settings.view_projection", bankCount }) : surfaceGeometryCompletionWgsl(needs, false, bankCount)}
${(NATIVE_RESOLVED_POSITION_WGSL + NATIVE_RESOLVED_POSITION_WEIGHTED_WGSL).replaceAll("resolved: GeometryResolved", `resolved: ${streamed ? "NativeGeometrySetup" : "GeometryCompletion"}`)}
${lighting}
${deferred ? SPARSE_CLOSURE_POOL_WRITE_WGSL : ""}
${deferred ? "" : NATIVE_DIFFUSE_AO_WGSL}
${deferred ? "" : LINEAR_REC709_TO_REC2020_WGSL}
${profile.finalPixel ? FINAL_PIXEL_DIRECTORY_WGSL : NATIVE_MATERIAL_DIRECTORY_WGSL}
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
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var<storage, read> geometry_frame: ViewClusterQueueRead;
@group(0) @binding(2) var<storage, read> source_heap: array<u32>;
@group(0) @binding(4) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var visibility: texture_2d<u32>;
${
  deferred
    ? `@group(0) @binding(${OPAQUE_DEFERRED_RT0_BINDING}) var deferred_rt0: texture_storage_2d<${OPAQUE_DEFERRED_RT0_FORMAT}, write>;
@group(0) @binding(${OPAQUE_DEFERRED_RT1_BINDING}) var deferred_rt1: texture_storage_2d<${OPAQUE_DEFERRED_RT1_FORMAT}, write>;
@group(0) @binding(${OPAQUE_DEFERRED_RT2_BINDING}) var deferred_rt2: texture_storage_2d<${OPAQUE_DEFERRED_RT2_FORMAT}, write>;
@group(0) @binding(${OPAQUE_DEFERRED_CLOSURE_CTRL_BINDING}) var<storage, read_write> deferred_closure_ctrl: array<atomic<u32>>;
@group(0) @binding(${OPAQUE_DEFERRED_CLOSURE_POOL_BINDING}) var<storage, read_write> deferred_closure_pool: array<atomic<u32>>;`
    : "@group(0) @binding(7) var hdr: texture_storage_2d<rgba16float, write>;"
}

${reactiveDeclaration}
${productBindings}
${needsColdInstances ? "@group(0) @binding(16) var<storage, read> source_instances: array<EEngineInstanceRecord>;" : ""}
${deferred ? "@group(0) @binding(18) var mip_safety: texture_2d<f32>;" : ""}
@group(2) @binding(0) var<storage, read> native_publication: array<u32>;
${profile.compact ? "@group(2) @binding(2) var<storage, read> native_tiles: array<u32>;" : ""}
@group(2) @binding(3) var<uniform> route: vec4u;
@group(2) @binding(4) var<uniform> native_frame_inputs: array<vec4f, ${Math.max(program.inputCount, 1)}>;
const geometry_needs: u32 = ${needs}u;
${nativePublicationCachedConstantAccessors("native_publication")}
${program.virtualTextures ? VIRTUAL_TEXTURE_TILE_FEEDBACK_WGSL : ""}
${profile.diagnostic ? "var<private> native_surface_debug_rgb: vec3f;" : ""}
${evaluatorSource}
${streamed ? nativeSurfaceAttributeWgsl(centerGeometryKinds, geometryKinds) : nativeGeometryInputsWgsl(centerGeometryKinds, geometryKinds)}
${
  fusedSun && !deferred
    ? `fn native_face_normal(value: vec3f, position: vec3f) -> vec3f {
  let face = native_safe_normal(value, vec3f(0.0, 0.0, 1.0));
  return select(face, -face, dot(face, settings.camera_position_exposure.xyz - position) < 0.0);
}`
    : ""
}
var<workgroup> wg_tile_broadcast: u32;
${deferred ? "var<workgroup> wg_cl_uniform_tile: u32;" : ""}
var<workgroup> wg_representative_key: vec2u;
var<workgroup> wg_group_mixed: atomic<u32>;
var<workgroup> wg_cache_work: array<EEngineResolvedGeometryWork, 1>;
var<workgroup> wg_cache_entry: array<NativeMaterialDirectoryEntry, 1>;
${
  streamed
    ? `var<workgroup> wg_cache_setup: NativeGeometrySetup;
var<workgroup> wg_cache_cluster: HotRasterCluster;`
    : `var<workgroup> wg_cache_instance_source: array<EEngineInstanceRecord, 1>;
var<workgroup> wg_cache_corners: array<GeometryCompletion, 1>;`
}

struct NativeWinner {
  work: EEngineResolvedGeometryWork,
  entry: NativeMaterialDirectoryEntry,
  ${streamed ? "setup: NativeGeometrySetup," : "instance_source: EEngineInstanceRecord,\n  corners: GeometryCompletion,"}
  valid: bool,
}
fn native_recover_winner(key: vec2u) -> NativeWinner {
  var result: NativeWinner;
  if (all(key == EENGINE_VISIBILITY_KEY_EMPTY)) { return result; }
  if (geometry_frame.control.generation != settings.dimensions.w || geometry_frame.control.status != 0u) {
    return result;
  }
  let decoded = eengine_visibility_key_decode(key);
  if (decoded.valid == 0u) {
    return result;
  }
  if (!geometry_key_in_range(decoded)) {
    return result;
  }
  if (frame_instances[decoded.instance_slot].generation != select(settings.dimensions.w, settings.source.y, settings.source.y != 0u)) {
    return result;
  }
  ${
    streamed
      ? `let work = geometry_resolve_work_slot(decoded);`
      : `let instance = frame_instances[decoded.instance_slot];
  let work = geometry_resolve_work(decoded, instance);`
  }
  if (work.instance_slot >= arrayLength(&frame_instances)) {
    return result;
  }
  let slot = work.material_slot_or_range;
  if (slot >= native_material_count()) {
    return result;
  }
  let entry = native_material_entry(slot);
  if (entry.execution_bin != route.x${profile.finalPixel ? " || entry.program_index == 0xffffffffu" : ""}) {
    return result;
  }
  result.work = work;
  result.entry = entry;
  ${streamed ? "result.setup = native_geometry_setup_slot(decoded, work);" : "result.instance_source = source_instances[decoded.instance_slot];\n  result.corners = geometry_complete_resolved(decoded, work, instance);"}
  result.valid = true;
  return result;
}

@compute @workgroup_size(${profile.compact ? "64" : "8, 8"})
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u, @builtin(local_invocation_index) lane: u32) {
${pixelSelection}
  var winner: NativeWinner;
  if (select(lane_active, lane == 0u, tile_broadcast)) {
    winner = native_recover_winner(select(lane_key, wg_representative_key, tile_broadcast));
  }
  if (tile_broadcast && lane == 0u) {
    var cached_work = winner.work;
    if (!winner.valid) {
      cached_work.instance_slot = 0xffffffffu;
    }
    wg_cache_work[0] = cached_work;
    wg_cache_entry[0] = winner.entry;
    ${streamed ? "wg_cache_setup = winner.setup;\n    wg_cache_cluster = surface_cluster;" : "wg_cache_instance_source[0] = winner.instance_source;\n    wg_cache_corners[0] = winner.corners;"}
  }
  workgroupBarrier();
${
  deferred
    ? `  if (lane == 0u) {
    wg_cl_uniform_tile = ${profile.compact ? "select(0u, 1u, route.w == 0u && (packed_xy & 0x8000u) != 0u && ((group.y * groups.x + group.x) * 64u + 64u) <= pixel_count)" : "0u"};
  }
  let cl_uniform_tile = workgroupUniformLoad(&wg_cl_uniform_tile) != 0u;
  var cl_eon=0u;
  var cl_f90_tail=0u;
  var cl_has1 = false;
  var cl_has2 = false;
  var cl_tflags = 0u;
  var cl_s1 = vec4u(0u);
  var cl_s2 = vec4u(0u);
  let effective_key = select(lane_key, wg_representative_key, tile_broadcast);
  if (lane_active && !view_geometry_key_is_mrt(effective_key)) {
    let cache_hit = cache_slot == 0u;
    var work = winner.work;
    var entry = winner.entry;
    ${streamed ? "var setup = winner.setup;" : "var corners = winner.corners;\n    var instance_source = winner.instance_source;"}
    var lane_ready = false;
    if (cache_hit) {
      work = wg_cache_work[0];
      if (work.instance_slot != 0xffffffffu) {
        entry = wg_cache_entry[0];
        ${streamed ? "setup = wg_cache_setup;\n        surface_cluster = wg_cache_cluster;\n        surface_cluster_slot = work.descriptor_slot;" : "corners = wg_cache_corners[0];\n        instance_source = wg_cache_instance_source[0];"}
        lane_ready = true;
      }
    } else if (winner.valid) {
      lane_ready = true;
    }
    if (lane_ready) {
      native_init_constant_offset();
      ${streamed ? "let resolved = setup;" : "let resolved = corners;"}
      ${rasterFlags}
      let interpolation = winner_interpolate(resolved.coefficients, vec2f(pixel) + vec2f(0.5), vec2f(settings.dimensions.xy));
      if ((interpolation.flags & WINNER_VALUE_VALID) != 0u) {
        let resolved_position = native_resolved_position_weighted(resolved, pixel, interpolation.weights);
        var deferred_seed_meta = 0u;
        {
          ${deferredSeedBlock}
        }
${
  program.virtualTextures
    ? `        native_vt_pixel = pixel;
        native_vt_frame = settings.dimensions.z;
        ${fastSurfaceVt ? "native_vt_feedback_active = ((pixel.x ^ settings.dimensions.z) & 7u) == 0u && ((pixel.y ^ (settings.dimensions.z >> 3u)) & 7u) == 0u;\n        native_vt_miss_active = ((pixel.x ^ settings.dimensions.z) & 1u) == 0u && ((pixel.y ^ (settings.dimensions.z >> 1u)) & 1u) == 0u;" : "native_vt_feedback_active = ((pixel.x ^ settings.dimensions.z) & 1u) == 0u && ((pixel.y ^ (settings.dimensions.z >> 1u)) & 1u) == 0u;\n        native_vt_miss_active = native_vt_feedback_active;"}
        ${program.virtualTextureScreenPriority ? "native_vt_important = all(abs(vec2f(pixel) + vec2f(0.5) - vec2f(settings.dimensions.xy) * 0.5) < vec2f(settings.dimensions.xy) * 0.25);" : ""}\n`
    : ""
}${evaluatorSource.includes("eengine_mip_bias_grad_scale") ? (deferred ? "        { let mip_safe_dims = max(vec2i(textureDimensions(mip_safety)), vec2i(1)); let mip_d_safe = textureLoad(mip_safety, clamp(vec2i(pixel), vec2i(0), mip_safe_dims - vec2i(1)), 0).x; eengine_mip_bias_grad_scale = mix(1.0, exp2(bitcast<f32>(settings.source.x)), mip_d_safe); }\n" : "        eengine_mip_bias_grad_scale = exp2(bitcast<f32>(settings.source.x));\n") : ""}${evaluation}
      }
    }
  }
  closure_pool_emit_workgroup(lane, cl_uniform_tile, pixel, cl_has1, cl_has2, cl_tflags, cl_s1, cl_s2, cl_eon, route.w==0u,cl_f90_tail);`
    : `  if (!lane_active) { return; }
  let effective_key = select(lane_key, wg_representative_key, tile_broadcast);
  if (view_geometry_key_is_mrt(effective_key)) { return; }
  let cache_hit = cache_slot == 0u;
  var work = winner.work;
  var entry = winner.entry;
  ${streamed ? "var setup = winner.setup;" : "var corners = winner.corners;\n  var instance_source = winner.instance_source;"}
  if (cache_hit) {
    work = wg_cache_work[0];
    if (work.instance_slot == 0xffffffffu) {
      ${profile.finalPixel ? "seed_response_unassigned(pixel, all(lane_key == EENGINE_VISIBILITY_KEY_EMPTY));" : ""}
      ${denseUnassignedHdr}
      return;
    }
    entry = wg_cache_entry[0];
    ${streamed ? "setup = wg_cache_setup;\n    surface_cluster = wg_cache_cluster;\n    surface_cluster_slot = work.descriptor_slot;" : "corners = wg_cache_corners[0];\n    instance_source = wg_cache_instance_source[0];"}
  } else if (!winner.valid) {
    ${profile.finalPixel ? "seed_response_unassigned(pixel, all(lane_key == EENGINE_VISIBILITY_KEY_EMPTY));" : ""}
    ${denseUnassignedHdr}
    return;
  }
  native_init_constant_offset();
  ${streamed ? "let resolved = setup;" : "let resolved = corners;"}
${
  fusedSun
    ? `${rasterFlags}
  var sun_visibility = 1.0;
  let interpolation = winner_interpolate(resolved.coefficients, vec2f(pixel) + vec2f(0.5), vec2f(settings.dimensions.xy));
  if ((interpolation.flags & WINNER_VALUE_VALID) == 0u) {
    ${profile.finalPixel ? "seed_response_unassigned(pixel, false);" : ""}
    ${denseUnassignedHdr}
    return;
  }
  let resolved_position = native_resolved_position_weighted(resolved, pixel, interpolation.weights);
  ${
    streamed && profile.finalPixel && !gi
      ? `{
    ${seedSurfaceBlock}
  }`
      : ""
  }
  ${
    profile.physicalSun &&
    !profile.unlit &&
    !profile.bootstrap &&
    !directionalProduct &&
    ["G", "K"].includes(costSlice)
      ? `if ((${directEnabled}) &&
      (resolved.flags & ${GPU_INSTANCE_FLAGS.ReceivesShadow}u) != 0u) {
    var incident: GpuPrimitiveTypeTable;
    incident.direction = normalize(native_physical_sun.sun_direction_world);
    incident.color = vec3f(1.0);
    sun_visibility = vsm_sample_qualified_directional(resolved_position,
      native_face_normal(resolved.world_plane.xyz, resolved_position), incident, pixel).visibility;
  }`
      : ""
  }
  ${
    profile.finalPixel && !profile.unlit
      ? `final_pixel_receiver = pixel;
  `
      : ""
  }
`
    : ""
}
${
  program.virtualTextures
    ? `  native_vt_pixel = pixel;
  native_vt_frame = settings.dimensions.z;
  ${fastSurfaceVt ? "native_vt_feedback_active = ((pixel.x ^ settings.dimensions.z) & 7u) == 0u && ((pixel.y ^ (settings.dimensions.z >> 3u)) & 7u) == 0u;\n  native_vt_miss_active = ((pixel.x ^ settings.dimensions.z) & 1u) == 0u && ((pixel.y ^ (settings.dimensions.z >> 1u)) & 1u) == 0u;" : "native_vt_feedback_active = ((pixel.x ^ settings.dimensions.z) & 1u) == 0u && ((pixel.y ^ (settings.dimensions.z >> 1u)) & 1u) == 0u;\n  native_vt_miss_active = native_vt_feedback_active;"}
  ${program.virtualTextureScreenPriority ? "native_vt_important = all(abs(vec2f(pixel) + vec2f(0.5) - vec2f(settings.dimensions.xy) * 0.5) < vec2f(settings.dimensions.xy) * 0.25);" : ""}\n`
    : ""
}
${evaluatorSource.includes("eengine_mip_bias_grad_scale") ? "  eengine_mip_bias_grad_scale = exp2(bitcast<f32>(settings.source.x));\n" : ""}
${evaluation}
  // P is the positive GPU exposure published by radiometry. An artistic lower
  // floor here would disagree with Sky/Aerial and HDR metering above L=1800.
  let contribution = clamp(
    eengine_linear_rec709_to_rec2020_fp16_safe(color) * settings.camera_position_exposure.w,
    vec3f(0.0),
    vec3f(65504.0)
  );
  var output_radiance = contribution;
${vsmDebug}
  ${
    profile.diagnostic
      ? `var diagnostic_alpha = 0.0;
  ${
    program.virtualTextures
      ? `if native_vt_debug_value >= 0.0 {
    diagnostic_alpha = ${NATIVE_SURFACE_DEBUG_SIGNAL.bias}.0 + native_vt_debug_value + select(0.0, ${NATIVE_SURFACE_DEBUG_SIGNAL.border}.0, native_vt_debug_edge && (settings.source_payload.x & 1u) != 0u);
  }`
      : ""
  }
  if ${nativeSurfaceRgbDebugModeWgsl("settings.source_payload.z")} { output_radiance = native_surface_debug_rgb; }
  textureStore(hdr, vec2i(pixel), vec4f(output_radiance, diagnostic_alpha));`
      : "textureStore(hdr, vec2i(pixel), vec4f(output_radiance, 1.0));"
  }
  ${streamed ? (profile.finalPixel && gi ? `{\n    ${seedSurfaceBlock}\n  }` : "") : seedSurfaceBlock}
  ${reactiveWrite}`
}
}
`;
  return nativeSurfaceVtProbeWgsl(source, profile.vtProbe);
}
