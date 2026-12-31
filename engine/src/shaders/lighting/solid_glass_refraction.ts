import { worldWpoAuxReadWgsl, worldWpoVertexWgsl } from "../gi/gi_world_wpo.js";
import { giMissingLeafFeedbackWgsl } from "../gi/gi_missing_leaf_feedback.js";
/**
 * M5 Solid & Thin-Walled Glass Multi-Interface Refraction, Volume Absorption, Abbe Dispersion &
 * Single-Pass Participating Media Transport (`Transparency/SolidGlassRefract`, Scope 386).
 *
 * Physical optical pipeline (ZERO primitive hardcoding; WebGPU Core `<= 8` storage buffers):
 * 1. Exact unpolarized dielectric Fresnel `F_1(cos_i, eta)`:
 *    - Thin-walled sheets (`thickness == 0`): exact Airy/Stokes dual-interface sheet reflectance
 *      `R_sheet = 2 F_1 / (1 + F_1)` and transmittance `T_sheet = (1 - F_1) / (1 + F_1)` with zero
 *      false lateral ray displacement.
 *    - Solid volumes (`thickness > 0`): Snell entry refraction + internal `Merged-CWBVH-8` exit
 *      with smooth barycentric vertex normals, up to 3 internal TIR bounces, and Beer-Lambert
 *      `exp(-sigma_a * d_internal)`.
 * 2. Front-to-back multi-slab / nested glass & hollow-vessel refraction (up to 3 slabs = 6 interfaces)
 *    unified with off-screen reflection into STRICTLY ONE (`1`) `rfr_trace_closest_hit` call site
 *    (`<= 48 VGPR`, `0 B` local-memory spill, workgroup-uniform `8x8` non-glass tile early-out).
 * 3. Off-screen & occluded world hits shaded directly in 3D via `Merged-CWBVH-8` + `GiCwbvh8ShadowOptics`
 *    surface summaries + `SharedShadowVolume` / punctual lighting + read-only `SHaRC 2.0` world radiance
 *    cache lookup (`4 + 4 = 8 <= 8` WebGPU Core storage buffers; zero empirical indoor/ground bounce constants).
 * 4. Physical Abbe RGB 3-wavelength Cauchy chromatic dispersion (`V_d = 20 / dispersion`) via 1x CWBVH
 *    d-line geometry path + analytical R/B entry-exit tangent-plane dispersion, plus energy-conserving
 *    `0 < transmission < 1` dielectric diffuse substrate mixing.
 * 5. Strictly single-pass participating media transport: consumes pre-fog `pre_fog_hdr` on refracted
 *    segments (`p_exit -> p_hit`) AND applies camera->entry fog (`cam_pos -> p_entry`) once to both
 *    front Fresnel reflection and transmitted radiance (`<= 1.0%` vs T0 analytic truth).
 * 6. Strictly on-demand: `0 Pass / 0 B` when no refractive glass is visible.
 */
import {
  giCwbvh8RefractTraceCore8InlineWgsl,
  giSplitResidentBanksWgsl,
  giV5ClusterDecodeHelpersWgsl
} from "../gi/gi_cwbvh8.js";
import { LIGHT_ATTENUATION_WGSL } from "../light_attenuation.js";
import { AUTHORED_SKY_WORDS, authoredDirectionalSkyWgsl } from "../../material/InternalAuthoredDirectionalSky.js";
import { AUTHORED_MATERIAL_PROFILE_WORDS } from "../../gpu/GpuAuthoredMaterialProfile.js";
import { GLASS_TRACE_RECORD_WGSL,GLASS_TRACE_RECORD_VEC4S } from "./glass_trace_record.js";
import {
  GI_SURFACE_CACHE_CAPACITY,
  GI_SURFACE_CACHE_D0,
  GI_SURFACE_CACHE_IDENTITY_WORDS,
  GI_SURFACE_CACHE_INDIRECT_WORDS,
  GI_SURFACE_CACHE_KEY_EMPTY,
  GI_SURFACE_CACHE_S0,
  GI_SURFACE_CACHE_STATE
} from "../gi/gi_surface_cache.js";
import { SHARED_SHADOW_VOLUME_CONSUMER_WGSL } from "./shared_shadow_volume.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../atmosphere/runtime.js";
import { FOG_ANALYTIC_HOISTED_WGSL, FOG_TYPES_AND_SAMPLING_WGSL, FOG_RGB_CAMERA_WGSL, fogOffAxisQualifiedWgsl } from "../atmosphere/height_fog.js";
import { NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL } from "../native/native_environment_sample.js";
import { OPTICAL_TRANSPORT_WGSL } from "../working_color.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_OFFSETS } from "../../gpu/GpuInstanceAbi.js";
import {
  VSM_MAX_CLIP_LEVELS,
  VSM_SPATIAL_EMPTY_DEPTH,
  VSM_SPATIAL_VALID
} from "../../gpu/GpuVsmProjectionAbi.js";
import { VSM_SAMPLING_TYPES_WGSL } from "../vsm/vsm_sampling.js";

/** Legacy 464-B parameter codec only; production uses the complete typed suffix. */
export const SOLID_GLASS_MAX_PUNCTUAL_LIGHTS = 3;
export const SOLID_GLASS_SOURCE_RECORD_VEC4S = 7;
export const SOLID_GLASS_SOURCE_FOOTER_MAGIC = 0x474c5333;
export const SOLID_GLASS_SOURCE_BOUND = 0x10;
export const SOLID_GLASS_SOURCE_DELTA_DIRECTION = 0x80000000;
export const SOLID_GLASS_PARAMS_BYTES = 464; // previous 448 B plus one vec4u slice origin/count payload
export const SOLID_GLASS_MAX_REFR_BOXES = 16;
export const SOLID_GLASS_ENV_CUBE_BYTES = 704; // 6*vec4f faces + sky_meta (0..111 GPU EnvProbe) + aux_meta + 16 refr boxes (112..703 CPU)
export const SOLID_GLASS_ENV_AUX_OFFSET = 112;
export const SOLID_GLASS_ENV_AUX_BYTES = SOLID_GLASS_ENV_CUBE_BYTES - SOLID_GLASS_ENV_AUX_OFFSET;

const SOLID_GLASS_ENV_CUBE_STRUCT_WGSL = /* wgsl */ `
struct SolidGlassEnvCube {
  faces: array<vec4f, 6>,
  sky_meta: vec4f,
  aux_info: vec4u,
  refr_box_min: array<vec4f, ${SOLID_GLASS_MAX_REFR_BOXES}>,
  refr_box_max: array<vec4f, ${SOLID_GLASS_MAX_REFR_BOXES}>,
  pad_extra: array<vec4f, 4>,
}
`;

export interface SolidGlassPunctualLightInput {
  readonly position: readonly [number, number, number];
  readonly range: number;
  /** Radiant intensity I = color * luminousIntensity / (4*pi) or engine punctual intensity in linear Rec.709. */
  readonly colorIntensity: readonly [number, number, number];
  readonly isSpot: boolean;
  readonly direction: readonly [number, number, number];
  readonly cosOuter: number;
  readonly invCosRange: number;
  readonly castsShadow: boolean;
  readonly radius?: number;
  /** Private authored exact-distance law, m2; absent/zero keeps the old estimator. */
  readonly smoothM2?:number;
}

export interface SolidGlassParamsInput {
  readonly inverseViewProjection: Float32Array;
  readonly viewProjection: Float32Array;
  readonly cameraPosition: readonly [number, number, number];
  readonly preExposure: number;
  readonly sunDirection: readonly [number, number, number];
  readonly sunActive: boolean;
  readonly sunIrradiance: readonly [number, number, number];
  readonly hasCwbvh: boolean;
  readonly width: number;
  readonly height: number;
  readonly hasFog: boolean;
  readonly hasSharedShadow: boolean;
  readonly hasSharc?: boolean;
  readonly skyScale: number;
  readonly maxActiveTiles?: number;
  readonly nestedColsMask?: number;
  readonly hasMultipleRefractives?: boolean;
  readonly has3dRefractiveOverlap?: boolean;
  readonly overlap3dMask16?: number;
  readonly frameIndex?: number;
  readonly punctualLights?: readonly SolidGlassPunctualLightInput[];
  readonly revertDoubleFog?: boolean;
  readonly revertOffscreenSky?: boolean;
  readonly revertSingleLayer?: boolean;
  /** M6 §2.4 previous-frame jittered ViewProjection for refraction/reflection virtual MV contract. */
  readonly prevViewProjection?: Float32Array | null;
  readonly hasReflVirtualMotionIn?: boolean;
  readonly revertOpticalVmotion?: boolean;
  /** 16x16 classifier-group origin for the current rectangular slice. */
  readonly sliceGroupOrigin?: readonly [number, number];
}

export interface SolidGlassTileSlice {
  readonly groupXStart: number;
  readonly groupYStart: number;
  readonly groupXCount: number;
  readonly groupYCount: number;
  readonly tile8XStart: number;
  readonly tile8YStart: number;
  readonly tile8XCount: number;
  readonly tile8YCount: number;
  readonly tile8Count: number;
  readonly tile16Count: number;
}

/**
 * Partitions the 16x16 classifier domain and the 8x8 trace domain together.
 * Every slice is independently admissible by both fixed texture regions.
 */
export function planSolidGlassTileSlices(
  width: number,
  height: number,
  maxTiles8: number,
  maxGroups16: number
): readonly SolidGlassTileSlice[] {
  if (
    !Number.isSafeInteger(width) || width < 1 ||
    !Number.isSafeInteger(height) || height < 1 ||
    !Number.isSafeInteger(maxTiles8) || maxTiles8 < 1 ||
    !Number.isSafeInteger(maxGroups16) || maxGroups16 < 1
  ) {
    throw new RangeError("glass slice dimensions and capacities must be positive integers");
  }
  const tiles8X = Math.ceil(width / 8);
  const tiles8Y = Math.ceil(height / 8);
  const groups16X = Math.ceil(width / 16);
  const groups16Y = Math.ceil(height / 16);
  const slices: SolidGlassTileSlice[] = [];
  for (let groupYStart = 0; groupYStart < groups16Y;) {
    const maxTile8Y = Math.min(tiles8Y - groupYStart * 2, 2);
    const maxTile8X = Math.max(1, Math.floor(maxTiles8 / maxTile8Y));
    const maxGroupX = Math.max(1, Math.min(groups16X, Math.floor(maxTile8X / 2), maxGroups16));
    let groupYCount = 0;
    while (groupYStart + groupYCount < groups16Y) {
      const nextGroupYCount = groupYCount + 1;
      const tile8YCount = Math.min(tiles8Y, (groupYStart + nextGroupYCount) * 2) - groupYStart * 2;
      if (groupYCount > 0 && (maxGroupX * nextGroupYCount > maxGroups16 || maxGroupX * 2 * tile8YCount > maxTiles8)) {
        break;
      }
      if (maxGroupX * nextGroupYCount > maxGroups16 || maxGroupX * 2 * tile8YCount > maxTiles8) {
        throw new RangeError("glass slice capacity is smaller than one classifier tile");
      }
      groupYCount = nextGroupYCount;
    }
    for (let groupXStart = 0; groupXStart < groups16X;) {
      const groupXCount = Math.min(maxGroupX, groups16X - groupXStart);
      const tile8XStart = groupXStart * 2;
      const tile8YStart = groupYStart * 2;
      const tile8XCount = Math.min(tiles8X, (groupXStart + groupXCount) * 2) - tile8XStart;
      const tile8YCount = Math.min(tiles8Y, (groupYStart + groupYCount) * 2) - tile8YStart;
      slices.push({
        groupXStart,
        groupYStart,
        groupXCount,
        groupYCount,
        tile8XStart,
        tile8YStart,
        tile8XCount,
        tile8YCount,
        tile8Count: tile8XCount * tile8YCount,
        tile16Count: groupXCount * groupYCount
      });
      groupXStart += groupXCount;
    }
    groupYStart += groupYCount;
  }
  return slices;
}

export function packSolidGlassParams(
  input: SolidGlassParamsInput,
  out = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES)
): ArrayBuffer {
  const f32 = new Float32Array(out);
  const u32 = new Uint32Array(out);
  f32.fill(0);
  f32.set(input.inverseViewProjection.subarray(0, 16), 0);
  f32.set(input.viewProjection.subarray(0, 16), 16);
  // [32..35] cameraPos.xyz, preExposure
  f32[32] = input.cameraPosition[0];
  f32[33] = input.cameraPosition[1];
  f32[34] = input.cameraPosition[2];
  f32[35] = Math.min(Math.max(input.preExposure, 1e-6), 1e6);
  // [36..39] sunDir.xyz, sunActive
  f32[36] = input.sunDirection[0];
  f32[37] = input.sunDirection[1];
  f32[38] = input.sunDirection[2];
  f32[39] = input.sunActive ? 1.0 : 0.0;
  // [40..43] sunIrr.rgb, skyScale
  f32[40] = input.sunIrradiance[0];
  f32[41] = input.sunIrradiance[1];
  f32[42] = input.sunIrradiance[2];
  f32[43] = Math.max(input.skyScale, 0);
  // [44..47] dims.xy (u32), flags (u32), punctualCount (u32)
  const lights = input.punctualLights ?? [];
  const lightCount = Math.min(SOLID_GLASS_MAX_PUNCTUAL_LIGHTS, lights.length);
  u32[44] = Math.max(1, input.width >>> 0);
  u32[45] = Math.max(1, input.height >>> 0);
  u32[46] =
    (input.hasCwbvh ? 1 : 0) |
    (input.hasFog ? 2 : 0) |
    (input.hasSharedShadow ? 4 : 0) |
    (input.revertDoubleFog ? 8 : 0) |
    (input.revertOffscreenSky ? 16 : 0) |
    (input.revertSingleLayer ? 32 : 0) |
    (input.hasSharc ? 64 : 0) |
    (input.prevViewProjection != null ? 128 : 0) |
    (input.revertOpticalVmotion ? 256 : 0) |
    (input.hasReflVirtualMotionIn ? 512 : 0) |
    (input.hasMultipleRefractives ? 1024 : 0);
  const maxTiles = Math.min(Math.max(input.maxActiveTiles ?? 65535, 64), 65535) >>> 0;
  u32[47] = (lightCount >>> 0) | (maxTiles << 16);

  for (let i = 0; i < lightCount; i++) {
    const l = lights[i]!;
    const b = 48 + i * 16;
    f32[b + 0] = l.position[0];
    f32[b + 1] = l.position[1];
    f32[b + 2] = l.position[2];
    const smooth=l.smoothM2??0;
    if(!Number.isFinite(smooth)||smooth<0)throw new RangeError("Invalid glass authored smooth input");
    f32[b + 3] = smooth>0 ? Math.max(0,l.range) : Math.max(l.range, 0.05);

    f32[b + 4] = Math.max(l.colorIntensity[0], 0);
    f32[b + 5] = Math.max(l.colorIntensity[1], 0);
    f32[b + 6] = Math.max(l.colorIntensity[2], 0);
    f32[b + 7] = l.isSpot ? 1.0 : 0.0;

    f32[b + 8] = l.direction[0];
    f32[b + 9] = l.direction[1];
    f32[b + 10] = l.direction[2];
    f32[b + 11] = l.cosOuter;

    f32[b + 12] = l.invCosRange;
    f32[b + 13] = l.castsShadow ? 1.0 : 0.0;
    f32[b + 14] = smooth;
    f32[b + 15] = smooth>0 ? Math.max(l.radius ?? 0,0) : Math.max(l.radius ?? 0.01,0.01);
  }
  // WGSL SolidGlassParams: invVP(0..15) + VP(16..31) + 4*vec4(32..47) + punctual[3](48..95) -> prev_view_proj starts at float 96 (384 B).
  if (input.prevViewProjection != null) {
    f32.set(input.prevViewProjection.subarray(0, 16), 96);
  }
  u32[112] = input.sliceGroupOrigin?.[0] ?? 0;
  u32[113] = input.sliceGroupOrigin?.[1] ?? 0;
  u32[114] = (input.nestedColsMask ?? 0xffffffff) >>> 0;
  const has3d = input.has3dRefractiveOverlap === false ? 0 : 1;
  const overlap16 = (input.overlap3dMask16 !== undefined ? input.overlap3dMask16 : (has3d ? 0xffff : 0)) & 0xffff;
  u32[115] = (has3d | (((input.frameIndex ?? 0) & 1) << 1) | (overlap16 << 16)) >>> 0;
  return out;
}

export interface SolidGlassRefractionCpuInput {
  readonly viewDir: readonly [number, number, number];
  readonly entryNormal: readonly [number, number, number];
  readonly exitNormal: readonly [number, number, number];
  readonly ior: number;
  readonly slabThicknessM: number;
  readonly sigmaA: readonly [number, number, number];
  readonly singleInterface?: boolean;
}

export interface SolidGlassRefractionCpuResult {
  readonly fresnelEntry: number;
  readonly fresnelExit: number;
  readonly totalInternalReflection: boolean;
  readonly refractedExitDir: readonly [number, number, number];
  readonly beerLambert: readonly [number, number, number];
  readonly radianceJacobian: number;
  readonly totalTransmittance: readonly [number, number, number];
}

function norm3Cpu(v: readonly [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 1e-12 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 1, 0];
}

function dot3Cpu(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function fresnelDielectricExactCpu(cosThetaI: number, etaI: number, etaT: number): number {
  const ci = Math.min(Math.max(Math.abs(cosThetaI), 0), 1);
  const sin2I = Math.max(0, 1 - ci * ci);
  const eta = etaI / Math.max(etaT, 1e-6);
  const sin2T = eta * eta * sin2I;
  if (sin2T >= 1) {
    return 1.0;
  }
  const ct = Math.sqrt(Math.max(0, 1 - sin2T));
  const rs = (etaI * ci - etaT * ct) / Math.max(etaI * ci + etaT * ct, 1e-7);
  const rp = (etaT * ci - etaI * ct) / Math.max(etaT * ci + etaI * ct, 1e-7);
  return Math.min(Math.max(0.5 * (rs * rs + rp * rp), 0), 1);
}

/** Exact incoherent Airy/Stokes dual-interface thin glass sheet reflectance & transmittance (`R + T == 1`). */
export function evaluateThinGlassSheetCpu(cosThetaI: number, ior: number): {
  readonly reflectance: number;
  readonly transmittance: number;
} {
  const f1 = fresnelDielectricExactCpu(cosThetaI, 1.0, Math.max(ior, 1.0));
  const reflectance = (2.0 * f1) / Math.max(1.0 + f1, 1e-6);
  const transmittance = (1.0 - f1) / Math.max(1.0 + f1, 1e-6);
  return { reflectance, transmittance };
}

/** Physical Cauchy/Abbe RGB 3-wavelength refractive indices (`C=656.3nm, d=587.6nm, F=486.1nm`, `V_d = 20 / dispersion`). */
export function computeAbbeDispersionIorsCpu(
  iorD: number,
  dispersion: number
): readonly [number, number, number] {
  const nd = Math.max(1.0, iorD);
  const disp = Math.max(0.0, Math.min(2.0, dispersion));
  const deltaN = (nd - 1.0) * (disp * 0.05);
  return [Math.max(1.0, nd - 0.305 * deltaN), nd, Math.max(1.0, nd + 0.695 * deltaN)];
}

export function evaluateSolidGlassRefractionCpu(
  input: SolidGlassRefractionCpuInput
): SolidGlassRefractionCpuResult {
  const ior = Math.max(input.ior, 1.0);
  const v = norm3Cpu(input.viewDir);
  const n1 = norm3Cpu(input.entryNormal);
  const inc1: [number, number, number] = [-v[0], -v[1], -v[2]];
  const cosI1 = Math.min(Math.max(dot3Cpu(v, n1), 0), 1);
  const f1 = fresnelDielectricExactCpu(cosI1, 1.0, ior);

  if (!input.singleInterface && input.slabThicknessM <= 0) {
    const sheet = evaluateThinGlassSheetCpu(cosI1, ior);
    return {
      fresnelEntry: sheet.reflectance,
      fresnelExit: 0,
      totalInternalReflection: false,
      refractedExitDir: inc1,
      beerLambert: [1, 1, 1],
      radianceJacobian: 1.0,
      totalTransmittance: [sheet.transmittance, sheet.transmittance, sheet.transmittance]
    };
  }

  const eta1 = 1.0 / ior;
  const k1 = Math.max(0, 1 - eta1 * eta1 * (1 - cosI1 * cosI1));
  const cosT1 = Math.sqrt(k1);
  const t1 = norm3Cpu([
    eta1 * inc1[0] + (eta1 * cosI1 - cosT1) * n1[0],
    eta1 * inc1[1] + (eta1 * cosI1 - cosT1) * n1[1],
    eta1 * inc1[2] + (eta1 * cosI1 - cosT1) * n1[2]
  ]);
  const d = Math.max(input.slabThicknessM, 0);
  const beer: [number, number, number] = [
    Math.exp(-Math.max(input.sigmaA[0], 0) * d),
    Math.exp(-Math.max(input.sigmaA[1], 0) * d),
    Math.exp(-Math.max(input.sigmaA[2], 0) * d)
  ];

  if (input.singleInterface) {
    const jacobian = eta1 * eta1;
    const tNet: [number, number, number] = [
      (1 - f1) * beer[0] * jacobian,
      (1 - f1) * beer[1] * jacobian,
      (1 - f1) * beer[2] * jacobian
    ];
    return {
      fresnelEntry: f1,
      fresnelExit: 0,
      totalInternalReflection: false,
      refractedExitDir: t1,
      beerLambert: beer,
      radianceJacobian: jacobian,
      totalTransmittance: tNet
    };
  }

  const n2Out = norm3Cpu(input.exitNormal);
  const n2In: [number, number, number] = [-n2Out[0], -n2Out[1], -n2Out[2]];
  const cosI2 = Math.min(Math.max(-dot3Cpu(t1, n2In), 0), 1);
  const eta2 = ior;
  const sin2T2 = eta2 * eta2 * Math.max(0, 1 - cosI2 * cosI2);
  if (sin2T2 >= 1.0) {
    const refl: [number, number, number] = [
      t1[0] + 2 * cosI2 * n2In[0],
      t1[1] + 2 * cosI2 * n2In[1],
      t1[2] + 2 * cosI2 * n2In[2]
    ];
    return {
      fresnelEntry: f1,
      fresnelExit: 1.0,
      totalInternalReflection: true,
      refractedExitDir: norm3Cpu(refl),
      beerLambert: beer,
      radianceJacobian: 1.0,
      totalTransmittance: [0, 0, 0]
    };
  }
  const f2 = fresnelDielectricExactCpu(cosI2, ior, 1.0);
  const cosT2 = Math.sqrt(Math.max(0, 1 - sin2T2));
  const t2 = norm3Cpu([
    eta2 * t1[0] + (eta2 * cosI2 - cosT2) * n2In[0],
    eta2 * t1[1] + (eta2 * cosI2 - cosT2) * n2In[1],
    eta2 * t1[2] + (eta2 * cosI2 - cosT2) * n2In[2]
  ]);
  const tNet: [number, number, number] = [
    (1 - f1) * (1 - f2) * beer[0],
    (1 - f1) * (1 - f2) * beer[1],
    (1 - f1) * (1 - f2) * beer[2]
  ];
  return {
    fresnelEntry: f1,
    fresnelExit: f2,
    totalInternalReflection: false,
    refractedExitDir: t2,
    beerLambert: beer,
    radianceJacobian: 1.0,
    totalTransmittance: tNet
  };
}

export function solidGlassClassifyTilesWgsl(lightingTerms = false): string {
  if (!lightingTerms) {
    return /* wgsl */ `
struct SolidGlassPunctualLight {
  pos_range: vec4f,
  color_type: vec4f,
  dir_cos_outer: vec4f,
  spot_shadow: vec4f,
}

struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u,
  punctual: array<SolidGlassPunctualLight, ${SOLID_GLASS_MAX_PUNCTUAL_LIGHTS}>,
  prev_view_proj: mat4x4f,
  slice_origin_counts: vec4u,
}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_depth: texture_depth_2d;
@group(0) @binding(4) var active_tiles_out: texture_storage_2d<r32uint, write>;
@group(0) @binding(5) var<storage, read_write> indirect_args: array<atomic<u32>>;
@group(0) @binding(7) var refl_vmotion_in: texture_2d<f32>;
@group(0) @binding(8) var optical_vmotion_out: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_sub_mask: atomic<u32>;

fn classify_init_vmotion(p: vec2u, dims: vec2u) {
  var vm = vec4f(0.0);
  if ((params.dims_flags.z & 512u) != 0u) {
    let rdims = max(vec2i(textureDimensions(refl_vmotion_in)), vec2i(1));
    let uv = (vec2f(p) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
    let rp = clamp(vec2i(uv * vec2f(rdims)), vec2i(0), rdims - vec2i(1));
    vm = textureLoad(refl_vmotion_in, rp, 0);
  }
  if (all(p < textureDimensions(optical_vmotion_out))) {
    textureStore(optical_vmotion_out, vec2i(p), vm);
  }
}

// Each 8x8 workgroup inspects a 16x16 pixel block (four 8x8 tiles, 2x2 depth taps per thread, 0 HDR reads/writes).
@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (lid == 0u) {
    atomicStore(&wg_sub_mask, 0u);
  }
  workgroupBarrier();

  let dims = params.dims_flags.xy;
  let group_xy = params.slice_origin_counts.xy + wg_id.xy;
  let base_px = group_xy * 16u + local_id.xy * 2u;
  var has_glass = false;
  for (var oy = 0u; oy < 2u; oy++) {
    for (var ox = 0u; ox < 2u; ox++) {
      let p = base_px + vec2u(ox, oy);
      if (all(p < dims)) {
        let d = textureLoad(glass_depth, vec2i(p), 0);
        let is_g = d > 0.0 && d <= 1.0;
        if (is_g) {
          has_glass = true;
        }
        classify_init_vmotion(p, dims);
      }
    }
  }
  if (has_glass) {
    let sub = ((local_id.y >> 2u) << 1u) | (local_id.x >> 2u);
    atomicOr(&wg_sub_mask, 1u << sub);
  }
  workgroupBarrier();

  let mask = atomicLoad(&wg_sub_mask);
  if (lid < 4u && (mask & (1u << lid)) != 0u) {
    let tile_xy = vec2u(group_xy.x * 2u + (lid & 1u), group_xy.y * 2u + (lid >> 1u));
    if (tile_xy.x * 8u < dims.x && tile_xy.y * 8u < dims.y) {
      let max_tiles = min(max(params.dims_flags.w >> 16u, 64u), 35840u);
      let slot = atomicAdd(&indirect_args[0], 1u);
      if (slot < max_tiles) {
        textureStore(
          active_tiles_out,
          vec2i(i32(slot & 255u), i32(slot >> 8u)),
          vec4u((tile_xy.y << 16u) | tile_xy.x, 0u, 0u, 0u)
        );
      } else {
        atomicOr(&indirect_args[3], 1u);
      }
    }
  }
}
`;
  }
  return /* wgsl */ `
struct SolidGlassPunctualLight {
  pos_range: vec4f,
  color_type: vec4f,
  dir_cos_outer: vec4f,
  spot_shadow: vec4f,
}

struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u,
  punctual: array<SolidGlassPunctualLight, ${SOLID_GLASS_MAX_PUNCTUAL_LIGHTS}>,
  prev_view_proj: mat4x4f,
  slice_origin_counts: vec4u,
}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_depth: texture_depth_2d;
@group(0) @binding(2) var post_fog_hdr: texture_2d<f32>;
@group(0) @binding(3) var output_hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var active_tiles_out: texture_storage_2d<r32uint, write>;
@group(0) @binding(5) var<storage, read_write> indirect_args: array<atomic<u32>>;
${lightingTerms ? "@group(0) @binding(6) var<storage, read_write> trans_terms: array<vec2u>;" : ""}
@group(0) @binding(7) var refl_vmotion_in: texture_2d<f32>;
@group(0) @binding(8) var optical_vmotion_out: texture_storage_2d<rgba16float, write>;

var<workgroup> wg_sub_mask_lt: atomic<u32>;

@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) local_id: vec3u,
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (lid == 0u) {
    atomicStore(&wg_sub_mask_lt, 0u);
  }
  workgroupBarrier();

  let dims = params.dims_flags.xy;
  let group_xy = params.slice_origin_counts.xy + wg_id.xy;
  let base_px = group_xy * 16u + local_id.xy * 2u;
  var has_g = false;
  for (var oy = 0u; oy < 2u; oy++) {
    for (var ox = 0u; ox < 2u; ox++) {
      let p = base_px + vec2u(ox, oy);
      if (all(p < dims)) {
        let px = vec2i(p);
        var vm_init = vec4f(0.0);
        if ((params.dims_flags.z & 512u) != 0u) {
          let rdims = max(vec2i(textureDimensions(refl_vmotion_in)), vec2i(1));
          let uv_i = (vec2f(p) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
          let rp = clamp(vec2i(uv_i * vec2f(rdims)), vec2i(0), rdims - vec2i(1));
          vm_init = textureLoad(refl_vmotion_in, rp, 0);
        }
        if (all(p < textureDimensions(optical_vmotion_out))) {
          textureStore(optical_vmotion_out, px, vm_init);
        }
        let g_rz = textureLoad(glass_depth, px, 0);
        if (g_rz > 0.0 && g_rz <= 1.0) {
          has_g = true;
        } else {
          textureStore(output_hdr, px, textureLoad(post_fog_hdr, px, 0));
          ${
            lightingTerms
              ? `{
            let idx = p.y * dims.x + p.x;
            trans_terms[idx] = vec2u(0u, pack2x16float(vec2f(0.0, 1.0)));
          }`
              : ""
          }
        }
      }
    }
  }
  if (has_g) {
    let sub = ((local_id.y >> 2u) << 1u) | (local_id.x >> 2u);
    atomicOr(&wg_sub_mask_lt, 1u << sub);
  }
  workgroupBarrier();

  let mask = atomicLoad(&wg_sub_mask_lt);
  if (lid < 4u && (mask & (1u << lid)) != 0u) {
    let tile_xy = vec2u(group_xy.x * 2u + (lid & 1u), group_xy.y * 2u + (lid >> 1u));
    if (tile_xy.x * 8u < dims.x && tile_xy.y * 8u < dims.y) {
      let max_tiles = min(max(params.dims_flags.w >> 16u, 64u), 35840u);
      let slot = atomicAdd(&indirect_args[0], 1u);
      if (slot < max_tiles) {
        textureStore(active_tiles_out, vec2i(i32(slot & 255u), i32(slot >> 8u)), vec4u((tile_xy.y << 16u) | tile_xy.x, 0u, 0u, 0u));
      } else {
        atomicOr(&indirect_args[3], 1u);
      }
    }
  }
  if (lid == 0u && group_xy.x * 16u < dims.x && group_xy.y * 16u < dims.y) {
    if (mask != 0u) {
      let slot16 = atomicAdd(&indirect_args[7], 1u);
      if (slot16 < 9984u) {
        if ((slot16 & 3u) == 0u) {
          atomicAdd(&indirect_args[4], 1u);
        }
        textureStore(active_tiles_out, vec2i(i32(slot16 & 255u), 140 + i32(slot16 >> 8u)), vec4u((group_xy.y << 16u) | group_xy.x, 0u, 0u, 0u));
        if (wg_id.x < 256u && 180u + wg_id.y < 256u) {
          textureStore(active_tiles_out, vec2i(i32(wg_id.x), i32(180u + wg_id.y)), vec4u(slot16 + 1u, 0u, 0u, 0u));
        }
      } else {
        atomicOr(&indirect_args[3], 2u);
      }
    } else if (wg_id.x < 256u && 180u + wg_id.y < 256u) {
      textureStore(active_tiles_out, vec2i(i32(wg_id.x), i32(180u + wg_id.y)), vec4u(0u));
    }
  }
}
`;
}

/**
 * Single-workgroup (64-thread) frame-wide screen-probe environment cube + room_v_sky pre-pass.
 * Hoists 64 scattered full-screen opaque_depth + pre_fog_hdr fetches and 6x64 dot products OUT of every
 * 8x8 glass tile in Trace and Shade (~2,500x -> 1x per frame, 0 extra storage buffer slots in Trace/Shade!).
 */
export function solidGlassEnvProbeWgsl(): string {
  return /* wgsl */ `
const GLASS_EP_INV_PI: f32 = 0.31830988618379067;
${OPTICAL_TRANSPORT_WGSL}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${SHARED_SHADOW_VOLUME_CONSUMER_WGSL}

struct SolidGlassPunctualLight {
  pos_range: vec4f,
  color_type: vec4f,
  dir_cos_outer: vec4f,
  spot_shadow: vec4f,
}

struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u,
  punctual: array<SolidGlassPunctualLight, ${SOLID_GLASS_MAX_PUNCTUAL_LIGHTS}>,
  prev_view_proj: mat4x4f,
  slice_origin_counts: vec4u,
}

${SOLID_GLASS_ENV_CUBE_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var pre_fog_hdr: texture_2d<f32>;
@group(0) @binding(2) var opaque_depth: texture_depth_2d;
@group(0) @binding(3) var sky_spec_ibl: texture_2d<f32>;
@group(0) @binding(4) var sky_diff_ibl: texture_2d<f32>;
@group(0) @binding(5) var linear_sampler: sampler;
@group(0) @binding(6) var shared_shadow_vol: texture_3d<f32>;
@group(0) @binding(7) var<uniform> shared_shadow_params: SharedShadowVolumeParams;
@group(0) @binding(8) var<storage, read_write> env_cube_out: SolidGlassEnvCube;

var<workgroup> wg_ep_room_v_sky: f32;
var<workgroup> wg_ep_sky_flag: array<u32, 32>;
var<workgroup> wg_ep_dir: array<vec3f, 64>;
var<workgroup> wg_ep_rad: array<vec3f, 64>;

fn ep_reconstruct_world(pixel: vec2u, dims: vec2u, rz: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(dims);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let w4 = params.inv_view_proj * vec4f(ndc, rz, 1.0);
  return w4.xyz / max(w4.w, 1.0e-7);
}

@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lid: u32) {
  let dims = params.dims_flags.xy;
  let cam_pos = params.camera_pos_exposure.xyz;
  let pre_exp = max(params.camera_pos_exposure.w, 1.0e-6);
  if (lid == 0u) {
    var rv = -1.0;
    if ((params.dims_flags.z & 4u) != 0u && shared_shadow_volume_is_active(shared_shadow_params)) {
      let q=shared_shadow_volume_sample_checked(vec3f(0.5,0.5,0.30),shared_shadow_vol,linear_sampler,(bitcast<u32>(shared_shadow_params.ranges.w)&0x3fffffffu)!=0u); rv=select(-1.0,clamp(q.a,0.0,1.0),all(q>=vec4f(0.0)));
    }
    wg_ep_room_v_sky = rv;
  }
  {
    let gx = lid & 7u;
    let gy = lid >> 3u;
    let uv_env = (vec2f(f32(gx) + 0.5, f32(gy) + 0.5)) * 0.125;
    let spx_env = clamp(vec2i(uv_env * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
    let rz_env = textureLoad(opaque_depth, spx_env, 0);
    if (lid < 32u) {
      wg_ep_sky_flag[lid] = select(0u, 1u, !(rz_env > 0.0 && rz_env <= 1.0));
    }
    var d_env = vec3f(0.0, 1.0, 0.0);
    var l_env = vec3f(0.0);
    if (rz_env > 0.0 && rz_env <= 1.0) {
      let p_env = ep_reconstruct_world(vec2u(spx_env), dims, rz_env);
      let dv = p_env - cam_pos;
      let dl2 = dot(dv, dv);
      d_env = select(vec3f(0.0, 0.0, -1.0), dv * inverseSqrt(max(dl2, 1.0e-12)), dl2 > 1.0e-10);
      l_env = clamp(
        eengine_linear_rec2020_to_rec709(textureLoad(pre_fog_hdr, spx_env, 0).rgb) / pre_exp,
        vec3f(0.0),
        vec3f(4.0)
      );
    } else {
      let p_far = ep_reconstruct_world(vec2u(spx_env), dims, 1.0e-4);
      let dv = p_far - cam_pos;
      let dl2 = dot(dv, dv);
      d_env = select(vec3f(0.0, 1.0, 0.0), dv * inverseSqrt(max(dl2, 1.0e-12)), dl2 > 1.0e-10);
      l_env = clamp(
        sample_native_environment_atlas(sky_spec_ibl, linear_sampler, d_env, 0.35) * params.sun_irr_sky_scale.w,
        vec3f(0.0),
        vec3f(4.0)
      );
    }
    wg_ep_dir[lid] = d_env;
    wg_ep_rad[lid] = l_env;
  }
  workgroupBarrier();

  if (lid < 6u) {
    var local_rv = wg_ep_room_v_sky;
    if (local_rv < 0.0) {
      var sky_cnt = 0u;
      for (var k = 0u; k < 32u; k++) {
        sky_cnt += wg_ep_sky_flag[k];
      }
      local_rv = clamp(f32(sky_cnt) * (2.5 / 32.0), 0.0, 1.0);
    }
    let axis_d = select(
      select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 0.0, -1.0), lid == 5u),
      select(
        select(vec3f(0.0, 1.0, 0.0), vec3f(0.0, -1.0, 0.0), lid == 3u),
        select(vec3f(1.0, 0.0, 0.0), vec3f(-1.0, 0.0, 0.0), lid == 1u),
        lid < 2u
      ),
      lid < 4u
    );
    var sum_rad = vec3f(0.0);
    var sum_w = 0.0;
    var mean_rad = vec3f(0.0);
    var ground_sum = vec3f(0.0);
    var ground_w = 0.0;
    for (var k = 0u; k < 64u; k++) {
      let pr = wg_ep_rad[k];
      let pd = wg_ep_dir[k];
      mean_rad += pr;
      let w = max(dot(pd, axis_d), 0.0);
      sum_rad += pr * w;
      sum_w += w;
      let gw_raw = max(-pd.y, 0.0);
      let gw = gw_raw * gw_raw;
      ground_sum += pr * gw;
      ground_w += gw;
    }
    mean_rad *= (1.0 / 64.0);
    let ground_rad = select(mean_rad, ground_sum / max(ground_w, 1.0e-4), ground_w > 0.08);
    let sky_axis = max(
      sample_native_environment_atlas_mip(sky_diff_ibl, linear_sampler, axis_d, 0u) * params.sun_irr_sky_scale.w * GLASS_EP_INV_PI,
      vec3f(0.0)
    ) * local_rv;
    let outdoor_fb = select(
      select(0.5 * sky_axis + 0.5 * ground_rad, ground_rad, axis_d.y < -0.5),
      sky_axis,
      axis_d.y > 0.5
    );
    let fallback_axis = mix(mean_rad * 0.88, outdoor_fb, local_rv);
    let fit_axis = sum_rad / max(sum_w, 1.0e-4);
    let conf = clamp(sum_w * 0.14, 0.0, 1.0);
    env_cube_out.faces[lid] = vec4f(mix(fallback_axis, fit_axis, conf), 0.0);
    if (lid == 0u) {
      env_cube_out.sky_meta = vec4f(local_rv, 0.0, 0.0, 0.0);
    }
  }
}
`;
}

export const GLASS_ENV_RADIANCE_WGSL = /* wgsl */ `
fn glass_eval_cube_radiance_709(dir_in: vec3f) -> vec3f {
  let nd = normalize(dir_in);
  let nd2 = nd * nd;
  let cx = select(env_cube.faces[1].xyz, env_cube.faces[0].xyz, nd.x >= 0.0);
  let cy = select(env_cube.faces[3].xyz, env_cube.faces[2].xyz, nd.y >= 0.0);
  let cz = select(env_cube.faces[5].xyz, env_cube.faces[4].xyz, nd.z >= 0.0);
  return max(nd2.x * cx + nd2.y * cy + nd2.z * cz, vec3f(0.0));
}

fn glass_eval_cube_irradiance_709(n_in: vec3f) -> vec3f {
  let n = normalize(n_in);
  let n2 = n * n;
  let lx = select(env_cube.faces[1].xyz, env_cube.faces[0].xyz, n.x >= 0.0);
  let ly = select(env_cube.faces[3].xyz, env_cube.faces[2].xyz, n.y >= 0.0);
  let lz = select(env_cube.faces[5].xyz, env_cube.faces[4].xyz, n.z >= 0.0);
  let perp_x = 0.125 * (env_cube.faces[2].xyz + env_cube.faces[3].xyz + env_cube.faces[4].xyz + env_cube.faces[5].xyz);
  let perp_y = 0.125 * (env_cube.faces[0].xyz + env_cube.faces[1].xyz + env_cube.faces[4].xyz + env_cube.faces[5].xyz);
  let perp_z = 0.125 * (env_cube.faces[0].xyz + env_cube.faces[1].xyz + env_cube.faces[2].xyz + env_cube.faces[3].xyz);
  return max(
    3.141592653589793 * (
      n2.x * (0.5 * lx + perp_x) +
      n2.y * (0.5 * ly + perp_y) +
      n2.z * (0.5 * lz + perp_z)
    ),
    vec3f(0.0)
  );
}
`;

export const GLASS_INTERFACE_GGX_WGSL = /* wgsl */ `
fn glass_ggx_spec(n: vec3f, v: vec3f, l: vec3f, roughness: f32, f0: vec3f) -> vec3f {
  let ndotl = max(dot(n, l), 0.0);
  let ndotv = max(dot(n, v), 1.0e-4);
  if (ndotl <= 1.0e-5) {
    return vec3f(0.0);
  }
  let h = normalize(v + l);
  let ndoth = max(dot(n, h), 0.0);
  let vdoth = max(dot(v, h), 0.0);
  let a = max(roughness * roughness, 0.002);
  let a2 = a * a;
  let d_denom = ndoth * ndoth * (a2 - 1.0) + 1.0;
  let d = min(a2 / max(3.141592653589793 * d_denom * d_denom, 1.0e-7), 2500.0);
  let k = a * 0.5;
  let g1v = ndotv / max(ndotv * (1.0 - k) + k, 1.0e-5);
  let g1l = ndotl / max(ndotl * (1.0 - k) + k, 1.0e-5);
  let f = f0 + (vec3f(1.0) - f0) * pow(1.0 - vdoth, 5.0);
  return (d * g1v * g1l / max(4.0 * ndotv * ndotl, 1.0e-5)) * f * ndotl;
}
`;

export const GLASS_INTERFACE_SOURCE_WGSL = /* wgsl */ `
fn glass_interface_sheet_reflectance(fresnel: f32, transmission: f32) -> f32 {
  return fresnel + transmission * fresnel * (1.0 - fresnel) / (1.0 + fresnel);
}

fn glass_interface_diffuse_source(throughput: vec3f, albedo: vec3f, transmission: f32, fresnel: f32, irradiance: vec3f) -> vec3f {
  return throughput * albedo * ((1.0 - fresnel) * (1.0 - transmission) * 0.3183098861837907) * max(irradiance, vec3f(0.0));
}

fn glass_interface_reflect_source(throughput: vec3f, fresnel: f32, incident_radiance: vec3f, direct_specular: vec3f) -> vec3f {
  return throughput * (fresnel * max(incident_radiance, vec3f(0.0)) + max(direct_specular, vec3f(0.0)));
}
`;

export const SOLID_GLASS_MAX_TRACE_STEPS = 13;

/** Shared authored input evaluator for existing Glass light loops only.
 * Center/absent shadow qualification remains a separately reported integrator
 * limitation: these samples do NOT certify q visibility. */
/** Append authenticated variable source directory to the already bound trace
 * allocation. The footer explicitly separates trace records from source/profile
 * words; neither trace nor resolve may index a light suffix as a ray record.
 * Old standalone no-light oracle buffers retain their trace capacity.
 */
function glassSourceSuffixWgsl(buffer:"trace_records_out"|"trace_records_in", withAuthoredSky = true):string {return /* wgsl */ `
struct SolidGlassSourceLight {
 pos_range:vec4f, color_type:vec4f, dir_cos_outer:vec4f, spot_shadow:vec4f,
 right_half:vec4f, up_half_meta:vec4f, source_identity:vec4u,
}
var<private> glass_src_footer_cache:vec4u;
var<private> glass_src_footer_ready:bool;
fn glass_source_footer()->vec4u{
 if glass_src_footer_ready {return glass_src_footer_cache;}
 glass_src_footer_ready=true;
 let n=arrayLength(&${buffer});if n==0u{glass_src_footer_cache=vec4u(0u);return glass_src_footer_cache;}
 let f=${buffer}[n-1u];
 if f.w!=${SOLID_GLASS_SOURCE_FOOTER_MAGIC}u{glass_src_footer_cache=vec4u(0u,n,n,0u);return glass_src_footer_cache;}
 let limit=f.z&0x7fffffffu;
 let delta=(f.z&${SOLID_GLASS_SOURCE_DELTA_DIRECTION}u)!=0u;
 if f.y<limit||f.y>n-1u||f.x>(n-1u-f.y)/${SOLID_GLASS_SOURCE_RECORD_VEC4S}u {glass_src_footer_cache=vec4u(0u,0u,0u,f.w);return glass_src_footer_cache;}
 if delta&&f.y-limit<limit/${GLASS_TRACE_RECORD_VEC4S}u{glass_src_footer_cache=vec4u(0u,0u,0u,f.w);return glass_src_footer_cache;}
 glass_src_footer_cache=f;
 return f;
}
fn glass_source_count()->u32{return glass_source_footer().x;}
fn glass_trace_record_limit()->u32{return glass_source_footer().z&0x7fffffffu;}
fn glass_delta_direction_index(rec:u32)->u32{
 let f=glass_source_footer();let limit=f.z&0x7fffffffu;
 if (f.z&${SOLID_GLASS_SOURCE_DELTA_DIRECTION}u)==0u||rec+${GLASS_TRACE_RECORD_VEC4S}u>limit {return 0xffffffffu;}
 return limit+rec/${GLASS_TRACE_RECORD_VEC4S}u;
}
fn glass_delta_direction_record(rec:u32)->vec4u{
 let i=glass_delta_direction_index(rec);if i==0xffffffffu{return vec4u(0u);}return ${buffer}[i];
}
fn glass_source_at(i:u32)->SolidGlassSourceLight{
 let footer=glass_source_footer();if i>=footer.x{return SolidGlassSourceLight(vec4f(0.0),vec4f(0.0),vec4f(0.0),vec4f(0.0),vec4f(0.0),vec4f(0.0),vec4u(0xffffffffu));}
 let a=footer.y+i*${SOLID_GLASS_SOURCE_RECORD_VEC4S}u;
 return SolidGlassSourceLight(bitcast<vec4f>(${buffer}[a]),bitcast<vec4f>(${buffer}[a+1u]),bitcast<vec4f>(${buffer}[a+2u]),bitcast<vec4f>(${buffer}[a+3u]),bitcast<vec4f>(${buffer}[a+4u]),bitcast<vec4f>(${buffer}[a+5u]),${buffer}[a+6u]);
}
fn glass_load_light_profile(base:u32,word:u32)->f32{return bitcast<f32>(${buffer}[base+(word>>2u)][word&3u]);}
fn glass_source_profile_valid(base:u32)->bool{
 let f=glass_source_footer();let n=arrayLength(&${buffer});
 return base>=f.y+f.x*${SOLID_GLASS_SOURCE_RECORD_VEC4S}u && base<n-1u && (n-1u-base)>=${Math.ceil(AUTHORED_SKY_WORDS/4)}u;
}
fn glass_source_flags(pl:SolidGlassSourceLight)->u32{return bitcast<u32>(pl.up_half_meta.w);}
fn glass_source_id(pl:SolidGlassSourceLight)->u32{return bitcast<u32>(pl.right_half.w);}
fn glass_first_shadow_punctual()->u32{
 let n=glass_source_count();for(var i=0u;i<n;i++){let p=glass_source_at(i);if p.color_type.w<=1.0&&p.spot_shadow.y>0.5{return i;}}
 return 0xffffffffu;
}
${withAuthoredSky ? authoredDirectionalSkyWgsl("glass_load_light_profile").replaceAll("ee_sky_","glass_light_sky_").replaceAll("ee_authored_sky_le","glass_light_sky_le") : ""}
`;}
function glassAuthoredLightSampleWgsl(withAuthoredSky = true): string {
return /* wgsl */ `
${LIGHT_ATTENUATION_WGSL}
// Real outgoing primary ray for perspective and orthographic source interfaces.
fn glass_source_primary_wo(p:vec3f,pixel:vec2u,dims:vec2u,inv_vp:mat4x4f,vp:mat4x4f,cam:vec3f)->vec3f{
 let projectionRow=vec3f(vp[0].w,vp[1].w,vp[2].w);
 if dot(projectionRow,projectionRow)>1e-20{return normalize(cam-p);}
 let uv=(vec2f(pixel)+0.5)/vec2f(dims);let xy=vec2f(2.0*uv.x-1.0,1.0-2.0*uv.y);
 let a=inv_vp*vec4f(xy,1.0,1.0);let b=inv_vp*vec4f(xy,0.0,1.0);
 return normalize(a.xyz/a.w-b.xyz/b.w);
}
struct GlassAuthoredIncident { direction:vec3f, color:vec3f, distance:f32 };
fn glass_authored_xi(p:vec3f, salt:u32)->vec2f{
 var h=(bitcast<u32>(p.x)*0x9e3779b9u) ^ (bitcast<u32>(p.y)*0x85ebca6bu) ^ (bitcast<u32>(p.z)*0xc2b2ae35u) ^ salt;
 h^=(h>>16u);h*=0x7feb352du;h^=(h>>15u);h*=0x846ca68bu;h^=(h>>16u);
 return (vec2f(f32(h&0xffffu),f32(h>>16u))+vec2f(.5))/65536.0;
}
fn glass_rect_window(pl:SolidGlassSourceLight,p:vec3f)->f32{
 let cutoff=pl.pos_range.w;if !(cutoff>0.0&&cutoff<1e18){return 1.0;}
 let rr=pl.right_half.xyz;let uu=pl.up_half_meta.xyz;let rel=p-pl.pos_range.xyz;
 let u=clamp(dot(rel,rr)/max(dot(rr,rr),1e-12),-1.0,1.0);let v=clamp(dot(rel,uu)/max(dot(uu,uu),1e-12),-1.0,1.0);
 let dc=pl.pos_range.xyz+rr*u+uu*v-p;let ratio=dot(dc,dc)/(cutoff*cutoff);let w=max(0.0,1.0-ratio*ratio);return w*w;
}
fn glass_rect_le(pl:SolidGlassSourceLight,wo:vec3f)->vec3f{
 ${withAuthoredSky ? `if (glass_source_flags(pl)&4u)==0u{return pl.color_type.rgb;}
 let profile=bitcast<u32>(pl.dir_cos_outer.w);if !glass_source_profile_valid(profile){return vec3f(0.0);}
 return glass_light_sky_le(profile,wo,-pl.dir_cos_outer.xyz,select(1.0,0.0,dot(wo,pl.dir_cos_outer.xyz)>0.0));` : `return pl.color_type.rgb;`}
}
fn glass_rect_ray_t(pl:SolidGlassSourceLight,origin:vec3f,direction:vec3f)->f32{
 let n=pl.dir_cos_outer.xyz;let dd=dot(direction,n);let two=(glass_source_flags(pl)&2u)!=0u;
 if (!two&&dd>=0.0)||abs(dd)<=1e-8{return -1.0;}
 let t=dot(pl.pos_range.xyz-origin,n)/dd;if !(t>0.0){return -1.0;}
 let rel=origin+direction*t-pl.pos_range.xyz;let rr=pl.right_half.xyz;let uu=pl.up_half_meta.xyz;
 let u=dot(rel,rr)/max(dot(rr,rr),1e-12);let v=dot(rel,uu)/max(dot(uu,uu),1e-12);
 return select(-1.0,t,abs(u)<=1.0&&abs(v)<=1.0);
}
fn glass_authored_incident(pl:SolidGlassSourceLight,p:vec3f,salt:u32)->GlassAuthoredIncident{
 if pl.color_type.w==2.0 {
   let two=(glass_source_flags(pl)&2u)!=0u;
   if !two && dot(p-pl.pos_range.xyz,pl.dir_cos_outer.xyz)<=0.0 {
     return GlassAuthoredIncident(vec3f(0.0,1.0,0.0),vec3f(0.0),0.0);
   }
   let win=glass_rect_window(pl,p);
   if win<=0.0 {
     return GlassAuthoredIncident(vec3f(0.0,1.0,0.0),vec3f(0.0),0.0);
   }
   let xi=glass_authored_xi(p,salt^glass_source_id(pl));
   let rr=pl.right_half.xyz;let uu=pl.up_half_meta.xyz;let sample=pl.pos_range.xyz+rr*(2.0*xi.x-1.0)+uu*(2.0*xi.y-1.0);
   let delta=sample-p;let d2=dot(delta,delta);if !(d2>1e-12){return GlassAuthoredIncident(vec3f(0.0,1.0,0.0),vec3f(0.0),0.0);}
   let distance=sqrt(d2);let wi=delta/distance;let c=dot(-wi,pl.dir_cos_outer.xyz);let cosine=select(max(c,0.0),abs(c),two);
   if cosine<=0.0 {return GlassAuthoredIncident(wi,vec3f(0.0),distance);}
   let area=4.0*length(rr)*length(uu);let col=glass_rect_le(pl,-wi)*(win*light_quadratic_smooth_factor(d2,pl.spot_shadow.z)*area*cosine/d2);
   return GlassAuthoredIncident(wi,col,distance);
 }
 let xi=glass_authored_xi(p,salt^glass_source_id(pl));
 if pl.color_type.w==3.0 {
   let n=-pl.dir_cos_outer.xyz;let r=pl.spot_shadow.w;if !(r>0.0){return GlassAuthoredIncident(n,pl.color_type.rgb,1e30);}
   let tm=normalize(cross(select(vec3f(0.0,0.0,1.0),vec3f(0.0,1.0,0.0),abs(n.z)>0.9),n));let bt=cross(n,tm);
   let sh=sin(r*0.5);let ommax=2.0*sh*sh;let om=xi.x*ommax;let phi=6.283185307179586*xi.y;
   let wi=normalize((1.0-om)*n+sqrt(om*(2.0-om))*(cos(phi)*tm+sin(phi)*bt));
   return GlassAuthoredIncident(wi,pl.color_type.rgb*(2.0/(2.0-ommax)),1e30);
 }
 let dp=pl.pos_range.xyz-p;let cutoff=pl.pos_range.w;let radius=max(pl.spot_shadow.w,0.0);let centerDistance=length(dp);
 if cutoff>0.0&&cutoff<1e18&&centerDistance>=cutoff+radius{return GlassAuthoredIncident(vec3f(0.0,1.0,0.0),vec3f(0.0),0.0);}
 if pl.spot_shadow.z<=0.0&&radius>0.0&&centerDistance<=radius{return GlassAuthoredIncident(vec3f(0.0,1.0,0.0),vec3f(0.0),0.0);}
 let q=ee_sample_authored_sphere(p,pl.pos_range.xyz,radius,xi);
 if !q.valid{return GlassAuthoredIncident(vec3f(0.0,1.0,0.0),vec3f(0.0),0.0);}
 var col=light_finite_sphere_sample_incident(q,centerDistance,pl.color_type.rgb,radius,cutoff,pl.spot_shadow.z);
 if pl.color_type.w==1.0 {col*=light_get_spot_attenuation(pl.dir_cos_outer.w,pl.spot_shadow.x,dot(-q.direction,normalize(pl.dir_cos_outer.xyz)));}
 return GlassAuthoredIncident(q.direction,col,sqrt(q.distance_sq));
}
fn glass_authored_sphere_ray_t(origin:vec3f,direction:vec3f,center:vec3f,r:f32,smooth_m2:f32)->f32{
 return light_finite_sphere_ray_hit_t(origin,direction,center,r,smooth_m2);
}
// Actual finite emitter ray hit uses the very same range/smooth/spot law
// as the shared sampled incident product, without a sampling PDF for delta.
fn glass_authored_sphere_ray_le(pl:SolidGlassSourceLight,origin:vec3f,direction:vec3f,t:f32)->vec3f{
 let r=max(pl.spot_shadow.w,0.0);if(!(r>0.0)||!(t>0.0)){return vec3f(0.0);}
 let centerDistance=length(pl.pos_range.xyz-origin);
 var le=light_finite_sphere_delta_le(centerDistance,t,pl.color_type.rgb,r,pl.pos_range.w,pl.spot_shadow.z);
 if pl.color_type.w==1.0 {le*=light_get_spot_attenuation(pl.dir_cos_outer.w,pl.spot_shadow.x,dot(-direction,normalize(pl.dir_cos_outer.xyz)));}
 return le;
}
fn glass_source_is_same_actual_hit(pl:SolidGlassSourceLight,slot:u32,tri:u32)->bool{
 return (glass_source_flags(pl)&${SOLID_GLASS_SOURCE_BOUND}u)!=0u && slot!=0xffffffffu && tri!=0xffffffffu && pl.source_identity.x==slot && (pl.source_identity.y==tri||pl.source_identity.z==tri);
}
fn glass_source_ray_le(pl:SolidGlassSourceLight,origin:vec3f,direction:vec3f,end:f32,escaped:bool,slot:u32,tri:u32)->vec3f{
 if glass_source_is_same_actual_hit(pl,slot,tri){return vec3f(0.0);}
 let unshadowed=(glass_source_flags(pl)&8u)==0u;let limit=select(end,1e30,unshadowed);
 if pl.color_type.w==2.0 {
   let t=glass_rect_ray_t(pl,origin,direction);if t>0.0002&&t<limit{return glass_rect_le(pl,-direction)*(glass_rect_window(pl,origin)*light_quadratic_smooth_factor(t*t,pl.spot_shadow.z));}
   return vec3f(0.0);
 }
 if pl.color_type.w==3.0 {
   let r=pl.spot_shadow.w;
   if (escaped||unshadowed)&&r>0.0&&dot(direction,-pl.dir_cos_outer.xyz)>=cos(r){let sr=sin(r);return pl.color_type.rgb/(3.141592653589793*sr*sr);}
   // A true zero-width directional delta never receives invented finite area.
   return vec3f(0.0);
 }
 let sphereRadius=max(pl.spot_shadow.w,0.0);
 if !(sphereRadius>0.0){return vec3f(0.0);}
 let t=glass_authored_sphere_ray_t(origin,direction,pl.pos_range.xyz,sphereRadius,pl.spot_shadow.z);
 if t>0.0002&&t<limit{return glass_authored_sphere_ray_le(pl,origin,direction,t);}
 return vec3f(0.0);
}
`;
}
const GLASS_AUTHORED_LIGHT_SAMPLE_WGSL = glassAuthoredLightSampleWgsl(true);
export const SOLID_GLASS_REFL_STATE_BYTES = 196 * 4;
export const SOLID_GLASS_REFL_INDIRECT_BYTES = 32;
export const SOLID_GLASS_REFL_SCATTER_ARGS_OFFSET = 0;
export const SOLID_GLASS_REFL_TRACE_ARGS_OFFSET = 16;
export const SOLID_GLASS_REFRACT_INDIRECT_BYTES = 16;

export function solidGlassReflPrefixWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> refl_state: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read> refl_unsorted: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> refl_indirect: array<u32>;

var<workgroup> wg_prefix: array<u32, 64>;

@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lid: u32) {
  let count = atomicLoad(&refl_state[lid]);
  wg_prefix[lid] = count;
  workgroupBarrier();
  for (var stride = 1u; stride < 64u; stride <<= 1u) {
    var add_val = 0u;
    if (lid >= stride) {
      add_val = wg_prefix[lid - stride];
    }
    workgroupBarrier();
    wg_prefix[lid] += add_val;
    workgroupBarrier();
  }
  let exclusive = wg_prefix[lid] - count;
  atomicStore(&refl_state[64u + lid], exclusive);
  atomicStore(&refl_state[128u + lid], exclusive);
  if (lid == 0u) {
    let raw_total = atomicLoad(&refl_state[192u]);
    let cap = arrayLength(&refl_unsorted);
    let total = min(raw_total, cap);
    atomicStore(&refl_state[192u], total);
    let wg = min((total + 63u) >> 6u, 65535u);
    let wy = select(0u, 1u, wg > 0u);
    refl_indirect[0u] = wg;
    refl_indirect[1u] = wy;
    refl_indirect[2u] = wy;
    refl_indirect[3u] = total;
    refl_indirect[4u] = wg;
    refl_indirect[5u] = wy;
    refl_indirect[6u] = wy;
    refl_indirect[7u] = total;
  }
}
`;
}

export function solidGlassReflScatterWgsl(): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> refl_state: array<atomic<u32>>;
@group(0) @binding(1) var<storage, read> refl_unsorted: array<vec2u>;
@group(0) @binding(2) var<storage, read_write> refl_sorted: array<vec2u>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let total = atomicLoad(&refl_state[192u]);
  let idx = gid.x;
  if (idx >= total) {
    return;
  }
  let job = refl_unsorted[idx];
  let bin = (job.y >> 8u) & 63u;
  let dst = atomicAdd(&refl_state[128u + bin], 1u);
  if (dst < arrayLength(&refl_sorted)) {
    refl_sorted[dst] = job;
  }
}
`;
}

export function solidGlassReflTraceCompactWgsl(withWpo = false, partial = false): string {
  return /* wgsl */ `
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 8, false, withWpo, false, false, 1, false, 1.5, true, false, 1.5), partial)}
${GLASS_TRACE_RECORD_WGSL}

struct SolidGlassPunctualLight {
  pos_range: vec4f,
  color_type: vec4f,
  dir_cos_outer: vec4f,
  spot_shadow: vec4f,
}

struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u,
  punctual: array<SolidGlassPunctualLight, ${SOLID_GLASS_MAX_PUNCTUAL_LIGHTS}>,
  prev_view_proj: mat4x4f,
  slice_origin_counts: vec4u,
}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_gbuf: texture_2d<u32>;
@group(0) @binding(2) var glass_depth: texture_depth_2d;
@group(0) @binding(3) var active_tiles_tex: texture_2d<u32>;
@group(0) @binding(4) var<storage, read_write> trace_records_out: array<vec4u>;
@group(0) @binding(5) var<storage, read> refl_sorted: array<vec2u>;
@group(0) @binding(6) var<storage, read> refl_state: array<u32>;

fn rtr_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  let l2 = dot(n, n);
  return select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(max(l2, 1.0e-20)), l2 > 1.0e-20);
}

fn rtr_reconstruct_world(pixel: vec2u, dims: vec2u, rz: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(dims);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let w4 = params.inv_view_proj * vec4f(ndc, rz, 1.0);
  return w4.xyz / max(w4.w, 1.0e-7);
}

fn rtr_delta_wo(p: vec3f, pixel: vec2u, dims: vec2u) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let near_w = params.inv_view_proj * vec4f(ndc, 1.0, 1.0);
  let far_w = params.inv_view_proj * vec4f(ndc, 0.5, 1.0);
  let near_p = near_w.xyz / max(abs(near_w.w), 1.0e-7);
  let far_p = far_w.xyz / max(abs(far_w.w), 1.0e-7);
  let d = near_p - far_p;
  let l2 = dot(d, d);
  let fallback = normalize(params.camera_pos_exposure.xyz - p);
  return select(fallback, d * inverseSqrt(l2), l2 > 1.0e-12);
}

@compute @workgroup_size(64)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let total = refl_state[192u];
  let idx = gid.x;
  if (idx >= total) {
    return;
  }
  let job = refl_sorted[idx];
  let leader_lane = job.x;
  let share_mask = job.y & 15u;
  let partner_mask = (job.y >> 16u) & 15u;
  let dims = params.dims_flags.xy;
  let tile_index = leader_lane >> 6u;
  let pixel_lane = leader_lane & 63u;
  let packed_tile = textureLoad(active_tiles_tex, vec2i(i32(tile_index & 255u), i32(tile_index >> 8u)), 0).x;
  let tile8_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let local_xy = vec2u(pixel_lane & 7u, pixel_lane >> 3u);
  let pixel = tile8_xy * 8u + local_xy;
  let g_rz = textureLoad(glass_depth, vec2i(pixel), 0);
  let g0 = textureLoad(glass_gbuf, vec2i(pixel), 0);
  let primary_ordinal = shi_phys_to_ord(g0.w >> 16u);
  let p_e = rtr_reconstruct_world(pixel, dims, g_rz);
  var v_d = normalize(params.camera_pos_exposure.xyz - p_e);
  if (unpack4x8unorm(g0.z).a == 0.0) {
    v_d = rtr_delta_wo(p_e, pixel, dims);
  }
  let n_s = rtr_oct_decode(unpack2x16snorm(g0.x));
  let n_g = rtr_oct_decode(unpack2x16snorm(g0.y));
  let n1 = select(n_s, -n_s, dot(n_s, v_d) < 0.0);
  let ng1 = select(n_g, -n_g, dot(n_g, v_d) < 0.0);
  let q_o = p_e + ng1 * 0.004;
  let q_d = reflect(-v_d, n1);
  let compact_hit = rfr_trace_compact(q_o, q_d, 0.004, 1.0e30, 3u, 0x80000000u | primary_ordinal, false, false, false, lid);
  let refl_code = glass_world_result(compact_hit);
  if (share_mask == 0u && partner_mask == 0u) {
    let rec_base = leader_lane * GLASS_RECORD_VEC4S;
    trace_records_out[rec_base].z = refl_code;
    trace_records_out[rec_base + 4u] = compact_hit;
  } else {
    let quad_base_lane = leader_lane & ~9u;
    for (var b = 0u; b < 4u; b++) {
      if ((share_mask & (1u << b)) != 0u) {
        let sib_lane = quad_base_lane | (((b >> 1u) << 3u) | (b & 1u));
        let sib_rec = sib_lane * GLASS_RECORD_VEC4S;
        let cur_z = trace_records_out[sib_rec].z;
        if (sib_lane == leader_lane || ((cur_z & 0x80000000u) == 0u && cur_z != GLASS_HISTORY_REUSE)) {
          trace_records_out[sib_rec].z = refl_code;
          trace_records_out[sib_rec + 4u] = compact_hit;
        }
      }
      if ((partner_mask & (1u << b)) != 0u) {
        let psib_lane = (quad_base_lane ^ 2u) | (((b >> 1u) << 3u) | (b & 1u));
        let psib_rec = psib_lane * GLASS_RECORD_VEC4S;
        let pcur_z = trace_records_out[psib_rec].z;
        if ((pcur_z & 0x80000000u) == 0u && pcur_z != GLASS_HISTORY_REUSE) {
          trace_records_out[psib_rec].z = refl_code;
          trace_records_out[psib_rec + 4u] = compact_hit;
        }
      }
    }
  }
}
`;
}

export function solidGlassTraceWgsl(_withAlphaResume = false, withWpo = false, partial = false, compactRefl = false): string {
  return /* wgsl */ `
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 16, false, withWpo, false, false, 1, false, 5.0), partial)}
${GLASS_TRACE_RECORD_WGSL}
${GLASS_AUTHORED_LIGHT_SAMPLE_WGSL}
${glassSourceSuffixWgsl("trace_records_out")}

struct SolidGlassPunctualLight {
  pos_range: vec4f,
  color_type: vec4f,
  dir_cos_outer: vec4f,
  spot_shadow: vec4f,
}

struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u,
  punctual: array<SolidGlassPunctualLight, ${SOLID_GLASS_MAX_PUNCTUAL_LIGHTS}>,
  prev_view_proj: mat4x4f,
  slice_origin_counts: vec4u,
}

${SOLID_GLASS_ENV_CUBE_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_gbuf: texture_2d<u32>;
@group(0) @binding(2) var glass_depth: texture_depth_2d;
@group(0) @binding(3) var opaque_depth: texture_depth_2d;
@group(0) @binding(4) var active_tiles_tex: texture_2d<u32>;
@group(0) @binding(5) var<storage, read_write> trace_records_out: array<vec4u>;
@group(0) @binding(6) var<uniform> env_cube: SolidGlassEnvCube;
${compactRefl ? `@group(0) @binding(7) var<storage, read_write> refl_unsorted: array<vec2u>;
@group(0) @binding(8) var<storage, read_write> refl_state: array<atomic<u32>>;` : ""}

${GLASS_ENV_RADIANCE_WGSL}
${GLASS_INTERFACE_GGX_WGSL}
${GLASS_INTERFACE_SOURCE_WGSL}

fn tr_oct_encode(n_in: vec3f) -> u32 {
  let n = normalize(n_in);
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-8);
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  return pack2x16snorm(clamp(p, vec2f(-1.0), vec2f(1.0)));
}

fn tr_oct_encode_14(n_in: vec3f) -> u32 {
  let n = normalize(n_in);
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-8);
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  let q = vec2u(clamp(round((clamp(p, vec2f(-1.0), vec2f(1.0)) * 0.5 + vec2f(0.5)) * 127.0), vec2f(0.0), vec2f(127.0)));
  return (q.x & 0x7fu) | ((q.y & 0x7fu) << 7u);
}

fn tr_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  let l2 = dot(n, n);
  return select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(max(l2, 1.0e-20)), l2 > 1.0e-20);
}

fn tr_pack_rgb9e5(c_in: vec3f) -> u32 {
  let c = clamp(c_in, vec3f(0.0), vec3f(65408.0));
  let max_c = max(c.r, max(c.g, c.b));
  if (max_c < 1.0e-7) {
    return 0u;
  }
  let exp_shared = clamp(i32(floor(log2(max_c))) + 16, 0, 31);
  let denom = exp2(f32(exp_shared - 24));
  let max_m = i32(floor(max_c / denom + 0.5));
  let adj_exp = select(exp_shared, min(exp_shared + 1, 31), max_m == 512);
  let adj_denom = exp2(f32(adj_exp - 24));
  let rm = u32(clamp(i32(floor(c.r / adj_denom + 0.5)), 0, 511));
  let gm = u32(clamp(i32(floor(c.g / adj_denom + 0.5)), 0, 511));
  let bm = u32(clamp(i32(floor(c.b / adj_denom + 0.5)), 0, 511));
  return rm | (gm << 9u) | (bm << 18u) | (u32(adj_exp) << 27u);
}

fn tr_unpack_rgb9e5(v: u32) -> vec3f {
  let rm = f32(v & 0x1ffu);
  let gm = f32((v >> 9u) & 0x1ffu);
  let bm = f32((v >> 18u) & 0x1ffu);
  let exp_val = i32((v >> 27u) & 0x1fu) - 24;
  return vec3f(rm, gm, bm) * exp2(f32(exp_val));
}

fn tr_fresnel_exact(cos_i_in: f32, eta_i: f32, eta_t: f32) -> f32 {
  let ci = clamp(abs(cos_i_in), 0.0, 1.0);
  let sin2_i = max(0.0, 1.0 - ci * ci);
  let eta = eta_i / max(eta_t, 1.0e-6);
  let sin2_t = eta * eta * sin2_i;
  if (sin2_t >= 1.0) {
    return 1.0;
  }
  let ct = sqrt(max(0.0, 1.0 - sin2_t));
  let rs = (eta_i * ci - eta_t * ct) / max(eta_i * ci + eta_t * ct, 1.0e-6);
  let rp = (eta_t * ci - eta_i * ct) / max(eta_t * ci + eta_i * ct, 1.0e-6);
  return clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
}

fn tr_reconstruct_world(pixel: vec2u, dims: vec2u, rz: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(dims);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let w4 = params.inv_view_proj * vec4f(ndc, rz, 1.0);
  return w4.xyz / max(w4.w, 1.0e-7);
}

// Pure depth-only 24-step exponential crossing (~60 m reach) + 1-step secant screen-space reflection test (returns hit pixel or -1).
fn tr_try_screen_reflection_px(p_start: vec3f, refl_dir: vec3f, dims: vec2u) -> vec2i {
  var prev_t = 0.04;
  var prev_diff = 1.0;
  var has_prev = false;
  var cur_t = 0.06;
  // Hoist affine projection outside the screen-march loop (1 FMA per step).
  let clip_start = params.view_proj * vec4f(p_start, 1.0);
  let clip_dir = params.view_proj * vec4f(refl_dir, 0.0);
  for (var s = 0u; s < 24u; s++) {
    let clip = clip_start + clip_dir * cur_t;
    if (clip.w <= 1.0e-4) {
      break;
    }
    let ndc = clip.xy / clip.w;
    let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    let ray_rz = clip.z / clip.w;
    if (any(uv < vec2f(0.004)) || any(uv > vec2f(0.996)) || ray_rz <= 0.0 || ray_rz > 1.0) {
      break;
    }
    let spx = clamp(vec2i(uv * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
    let s_rz = textureLoad(opaque_depth, spx, 0);
    if (s_rz > 0.0 && s_rz <= 1.0) {
      let diff = ray_rz - s_rz;
      if (abs(diff) <= max(s_rz * 0.016, 3.0e-5)) {
        return spx;
      }
      if (has_prev && prev_diff > 0.0 && diff <= 0.0 && (-diff) <= max(s_rz * 0.45, 0.010)) {
        var lo_t = prev_t;
        var hi_t = cur_t;
        var best_spx = vec2i(-1, -1);
        for (var bi = 0u; bi < 3u; bi++) {
          let mid_t = 0.5 * (lo_t + hi_t);
          let clip_m = clip_start + clip_dir * mid_t;
          if (clip_m.w <= 1.0e-4) { break; }
          let ndc_m = clip_m.xy / clip_m.w;
          let uv_m = vec2f(ndc_m.x * 0.5 + 0.5, 0.5 - ndc_m.y * 0.5);
          let rz_m = clip_m.z / clip_m.w;
          if (any(uv_m < vec2f(0.003)) || any(uv_m > vec2f(0.997))) { break; }
          let spx_m = clamp(vec2i(uv_m * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
          let srz_m = textureLoad(opaque_depth, spx_m, 0);
          if (srz_m > 0.0) {
            if (abs(rz_m - srz_m) <= max(srz_m * 0.032, 6.0e-5)) {
              best_spx = spx_m;
            }
            if (rz_m > srz_m) {
              lo_t = mid_t;
            } else {
              hi_t = mid_t;
            }
          }
        }
        if (best_spx.x >= 0) {
          return best_spx;
        }
        let alpha = clamp(prev_diff / max(prev_diff - diff, 1.0e-6), 0.0, 1.0);
        let t_hit = mix(prev_t, cur_t, alpha);
        let clip_h = clip_start + clip_dir * t_hit;
        if (clip_h.w > 1.0e-4) {
          let ndc_h = clip_h.xy / clip_h.w;
          let uv_h = vec2f(ndc_h.x * 0.5 + 0.5, 0.5 - ndc_h.y * 0.5);
          let rz_h = clip_h.z / clip_h.w;
          if (all(uv_h >= vec2f(0.003)) && all(uv_h <= vec2f(0.997))) {
            let spx_h = clamp(vec2i(uv_h * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
            let srz_h = textureLoad(opaque_depth, spx_h, 0);
            if (srz_h > 0.0 && abs(rz_h - srz_h) <= max(srz_h * 0.032, 6.0e-5)) {
              return spx_h;
            }
          }
        }
      }
      prev_t = cur_t;
      prev_diff = diff;
      has_prev = true;
    }
    cur_t = cur_t * 1.28 + 0.04;
  }
  return vec2i(-1, -1);
}

// Silhouette-safe screen-space opaque depth crossing test for refracted air rays:
// returns (bitcast<f32>(packed_spx), t_hit) when ray pierces a continuous visible front surface,
// or (-1.0, 0.0) on any occluded foreground silhouette jump or off-screen exit (falling back to 3D CWBVH-8).
fn tr_try_screen_refraction(p_start: vec3f, ray_dir: vec3f, dims: vec2u) -> vec2f {
  let clip0 = params.view_proj * vec4f(p_start, 1.0);
  if (clip0.w <= 1.0e-4) {
    return vec2f(-1.0, 0.0);
  }
  let ndc0 = clip0.xy / clip0.w;
  let uv0 = vec2f(ndc0.x * 0.5 + 0.5, 0.5 - ndc0.y * 0.5);
  var prev_t = 0.0;
  var prev_ray_rz = clip0.z / clip0.w;
  var prev_diff = 1.0;
  var has_prev = false;
  if (all(uv0 >= vec2f(0.003)) && all(uv0 <= vec2f(0.997)) && prev_ray_rz > 0.0 && prev_ray_rz <= 1.0) {
    let spx0 = clamp(vec2i(uv0 * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
    let s_rz0 = textureLoad(opaque_depth, spx0, 0);
    if (s_rz0 > 0.0 && s_rz0 <= 1.0 && prev_ray_rz > s_rz0) {
      prev_diff = prev_ray_rz - s_rz0;
      has_prev = true;
    }
  }
  let clip_dir = params.view_proj * vec4f(ray_dir, 0.0);
  var cur_t = 0.025;
  for (var s = 0u; s < 18u; s++) {
    let clip = clip0 + clip_dir * cur_t;
    if (clip.w <= 1.0e-4) {
      break;
    }
    let ndc = clip.xy / clip.w;
    let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    let ray_rz = clip.z / clip.w;
    if (any(uv < vec2f(0.004)) || any(uv > vec2f(0.996)) || ray_rz <= 0.0 || ray_rz > 1.0) {
      break;
    }
    let spx = clamp(vec2i(uv * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
    let s_rz = textureLoad(opaque_depth, spx, 0);
    if (s_rz > 0.0 && s_rz <= 1.0) {
      let diff = ray_rz - s_rz;
      if (diff <= 0.0) {
        // If prev_ray_rz was ALREADY behind s_rz, the ray passed behind a foreground silhouette occluder -> 3D CWBVH-8!
        if (!has_prev || prev_diff <= 0.0 || prev_ray_rz < s_rz - 1.0e-5 || (-diff) > max(s_rz * 0.25, 0.005)) {
          return vec2f(-1.0, 0.0);
        }
        var lo_t = prev_t;
        var hi_t = cur_t;
        var hit_t = mix(prev_t, cur_t, clamp(prev_diff / max(prev_diff - diff, 1.0e-6), 0.0, 1.0));
        for (var bi = 0u; bi < 2u; bi++) {
          let mid_t = 0.5 * (lo_t + hi_t);
          let clip_m = clip0 + clip_dir * mid_t;
          if (clip_m.w <= 1.0e-4) { break; }
          let ndc_m = clip_m.xy / clip_m.w;
          let uv_m = vec2f(ndc_m.x * 0.5 + 0.5, 0.5 - ndc_m.y * 0.5);
          let rz_m = clip_m.z / clip_m.w;
          if (any(uv_m < vec2f(0.003)) || any(uv_m > vec2f(0.997))) { break; }
          let spx_m = clamp(vec2i(uv_m * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
          let srz_m = textureLoad(opaque_depth, spx_m, 0);
          if (srz_m > 0.0) {
            if (rz_m > srz_m) { lo_t = mid_t; } else { hi_t = mid_t; }
            hit_t = 0.5 * (lo_t + hi_t);
          }
        }
        let clip_h = clip0 + clip_dir * hit_t;
        if (clip_h.w > 1.0e-4) {
          let ndc_h = clip_h.xy / clip_h.w;
          let uv_h = vec2f(ndc_h.x * 0.5 + 0.5, 0.5 - ndc_h.y * 0.5);
          let rz_h = clip_h.z / clip_h.w;
          if (all(uv_h >= vec2f(0.003)) && all(uv_h <= vec2f(0.997))) {
            let spx_h = clamp(vec2i(uv_h * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
            let srz_h = textureLoad(opaque_depth, spx_h, 0);
            if (
              srz_h > 0.0 &&
              abs(rz_h - srz_h) <= max(srz_h * 0.028, 6.0e-5) &&
              abs(srz_h - s_rz) <= max(s_rz * 0.14, 0.0025)
            ) {
              let packed = 0x80000000u | ((u32(spx_h.y) & 0x3fffu) << 15u) | (u32(spx_h.x) & 0x7fffu);
              return vec2f(bitcast<f32>(packed), max(hit_t, 0.005));
            }
          }
        }
        return vec2f(-1.0, 0.0);
      }
      prev_t = cur_t;
      prev_ray_rz = ray_rz;
      prev_diff = diff;
      has_prev = true;
    }
    cur_t = cur_t * 1.28 + 0.025;
  }
  return vec2f(-1.0, 0.0);
}

var<workgroup> wg_quad_leader: array<atomic<u32>, 16>;
var<workgroup> wg_quad_n1: array<vec3f, 64>;
${compactRefl ? `var<workgroup> wg_quad_share_mask: array<atomic<u32>, 16>;
var<workgroup> wg_quad_partner_mask: array<atomic<u32>, 16>;
var<workgroup> wg_cb_ord: array<u32, 64>;
var<workgroup> wg_cb_mat: array<u32, 64>;
var<workgroup> wg_cb_z: array<f32, 64>;
var<workgroup> wg_cb_refl_req: array<u32, 64>;
var<workgroup> wg_cb_pair_mask: array<atomic<u32>, 64>;` : `var<workgroup> wg_quad_refl_code: array<u32, 64>;
var<workgroup> wg_quad_refl_hit: array<vec4u, 64>;`}

fn tr_refl_bin64(pixel: vec2u, dims: vec2u, d_in: vec3f) -> u32 {
  let sx = min((pixel.x * 4u) / max(dims.x, 1u), 3u);
  let sy = min((pixel.y * 2u) / max(dims.y, 1u), 1u);
  let oct = (select(0u, 1u, d_in.x >= 0.0)) | (select(0u, 2u, d_in.y >= 0.0)) | (select(0u, 4u, d_in.z >= 0.0));
  return (((sy << 2u) | sx) << 3u) | oct;
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (lid < 16u) {
    atomicStore(&wg_quad_leader[lid], 64u);
    ${compactRefl ? `atomicStore(&wg_quad_share_mask[lid], 0u);
    atomicStore(&wg_quad_partner_mask[lid], 0u);` : ""}
  }
  wg_quad_n1[lid] = vec3f(0.0, 1.0, 0.0);
  ${compactRefl ? `wg_cb_ord[lid] = 0xffffffffu;
  wg_cb_mat[lid] = 0xffffffffu;
  wg_cb_z[lid] = 0.0;
  wg_cb_refl_req[lid] = 0u;
  atomicStore(&wg_cb_pair_mask[lid], 0u);` : `wg_quad_refl_code[lid] = GLASS_UNTRACED;
  wg_quad_refl_hit[lid] = vec4u(0u);`}
  workgroupBarrier();

  let cb_frame = (params.slice_origin_counts.w >> 1u) & 1u;
  let is_cb_half = (lid < 32u);
  let sub = lid & 31u;
  let ly = sub >> 2u;
  let pair_x = sub & 3u;
  let lx = (pair_x << 1u) | ((ly ^ cb_frame ^ select(1u, 0u, is_cb_half)) & 1u);
  let local_xy = vec2u(lx, ly);
  let pixel_lane = (ly << 3u) | lx;
  let tile_index = wg_id.x;
  let lane = tile_index * 64u + pixel_lane;
  let rec_base = lane * GLASS_RECORD_VEC4S;
  let rec_in_bounds = rec_base + GLASS_RECORD_VEC4S <= glass_trace_record_limit();
  let previousExactDirection = select(0xffffffffu, glass_delta_direction_index(rec_base), rec_in_bounds);
  if (previousExactDirection != 0xffffffffu) { trace_records_out[previousExactDirection] = vec4u(0u); }
  let dims = params.dims_flags.xy;
  let room_v_sky = env_cube.sky_meta.x;
  let packed_tile = textureLoad(active_tiles_tex, vec2i(i32(tile_index & 255u), i32(tile_index >> 8u)), 0).x;
  let tile8_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let pixel = tile8_xy * 8u + local_xy;
  let quad_id = ((local_xy.y >> 1u) << 2u) | (local_xy.x >> 1u);
  let in_bounds = rec_in_bounds && all(pixel < dims);
  let g_rz = select(0.0, textureLoad(glass_depth, vec2i(pixel), 0), in_bounds);
  let active_px = in_bounds && (g_rz > 0.0 && g_rz <= 1.0);
  var partial_abort = false;
  var share_refl_from = 64u;
  var ray_o = vec3f(0.0);
  var ray_d = vec3f(0.0, 0.0, -1.0);
  var th_rgb9e5 = 0u;
  var refl_code = GLASS_UNTRACED;
  var reflection_hit = vec4u(0u);
  var transmission_hit = vec4u(0u);
  var primary_ordinal = GI_COMPACT_ESCAPED;
  var medium = vec2u(0u);
  var d_internal = 0.0;
  var entry_n_oct = 0u;
  var disp_meta = 0u;
  var state_bits = 0u;
  var primary_flags = 0u;
  var extra_refl_rgb = vec3f(0.0);
  var extra_rad_rgb9e5 = 0u;
  var punc0_tint_rgb24 = 0u;
  var final_code = GLASS_UNRESOLVED;
  var my_n1 = vec3f(0.0, 1.0, 0.0);
  var my_refl_dir = vec3f(0.0, 1.0, 0.0);
  var want_quad_share = false;
  var want_compact_refl = false;
  var my_can_cb_skip = false;
  let first_step = 0u;

  if (active_px) {
      {
        let g0 = textureLoad(glass_gbuf, vec2i(pixel), 0);
        let mat_slot0 = g0.w & 0xffffu;
        primary_ordinal = shi_phys_to_ord(g0.w >> 16u);
        medium = vec2u(primary_ordinal, mat_slot0);
        let n_sh = tr_oct_decode(unpack2x16snorm(g0.x));
        let n_geom = tr_oct_decode(unpack2x16snorm(g0.y));
        let br = unpack4x8unorm(g0.z);
        let base_col = br.rgb * br.rgb;
        let delta_glass = br.a == 0.0;
        let rough = select(clamp(br.a * br.a, 0.002, 1.0),0.0,delta_glass);

        let p_entry = tr_reconstruct_world(pixel, dims, g_rz);
        var v_dir=normalize(params.camera_pos_exposure.xyz-p_entry);
        if delta_glass {v_dir=glass_source_primary_wo(p_entry,pixel,dims,params.inv_view_proj,params.view_proj,params.camera_pos_exposure.xyz);}
        let n1 = select(n_sh, -n_sh, dot(n_sh, v_dir) < 0.0);
        let ng1 = select(n_geom, -n_geom, dot(n_geom, v_dir) < 0.0);
        my_n1 = n1;
        wg_quad_n1[pixel_lane] = n1;
        ${compactRefl ? `wg_cb_ord[pixel_lane] = primary_ordinal;
        wg_cb_mat[pixel_lane] = mat_slot0;
        wg_cb_z[pixel_lane] = g_rz;` : ""}

        var ior = 1.5;
        var sigma_a0 = vec3f(0.0);
        var raw_slab = 0.0;
        var transmission = 1.0;
        var has_disp0 = false;
        if (mat_slot0 < shi_optics_count()) {
          let opt = shi_load_optics(mat_slot0);
          sigma_a0 = max(opt.sigmaAIor.rgb, vec3f(0.0));
          ior = max(opt.sigmaAIor.w, 1.0);
          raw_slab = max(bitcast<f32>(opt.optMeta.x), 0.0);
          has_disp0 = raw_slab > 1.0e-5 && clamp(bitcast<f32>(opt.optMeta.z), 0.0, 2.0) > 1.0e-4;
          let tr_raw = bitcast<f32>(opt.optMeta.w);
          if (tr_raw > 0.0) {
            transmission = clamp(tr_raw, 0.0, 1.0);
          }
        }

        let cos_i1 = clamp(dot(v_dir, n1), 0.0, 1.0);
        let source_front=dot(n_geom,v_dir)>=0.0;
        let eta_i=select(ior,1.0,!delta_glass||source_front);let eta_t=select(1.0,ior,!delta_glass||source_front);
        let f1 = tr_fresnel_exact(cos_i1, eta_i, eta_t);
        let thin0 = !delta_glass&&raw_slab <= 1.0e-5;
        let open_delta_sheet = delta_glass && raw_slab <= 1.0e-5;
        // Thickness alone is not evidence of parallel exit geometry. Only the
        // authored zero-thickness sheet has an analytical no-medium exit.
        let is_thin_plane0 = thin0;

        var need_world_refl = false;
        if ((params.dims_flags.z & 1u) != 0u && (params.dims_flags.z & 16u) == 0u && rough < 0.28) {
          let refl_dir = reflect(-v_dir, n1);
          my_refl_dir = refl_dir;
          if (delta_glass && dot(ng1, refl_dir) < 0.0) {
            refl_code = GLASS_BLOCKED;
          } else {
            // Always try fast screen-space reflection first (pre_fog_hdr already holds exact
            // lit on-screen geometry); on miss, trace exact world CWBVH-8 reflection.
            let refl_origin = p_entry + ng1 * 0.004;
            let ssr_px = tr_try_screen_reflection_px(refl_origin, refl_dir, dims);
            if (ssr_px.x >= 0) {
              refl_code = 0x80000000u | ((u32(ssr_px.y) & 0x3fffu) << 15u) | (u32(ssr_px.x) & 0x7fffu);
            } else if (delta_glass || rough < 0.24) {
              need_world_refl = true;
            }
          }
        }

        var need_exact_sun = false;
        if (transmission < 0.995 && (!is_thin_plane0 || transmission < 0.90) && params.sun_dir_active.w > 0.5 && room_v_sky > 0.2) {
          let sun_dir_w = normalize(params.sun_dir_active.xyz);
          if (dot(n1, sun_dir_w) > 1.0e-3) {
            // When SharedShadowVolume is absent ((flags & 4u) == 0u), dielectrics with a material diffuse
            // component (frosted/translucent glass) trace exact 1-ray sun visibility; clear thin architectural
            // panes (>= 90% transmission) skip per-pixel CWBVH-8 foliage sun rays for <=10% diffuse contribution.
            let no_shv = (params.dims_flags.z & 4u) == 0u;
            if (no_shv || transmission < 0.85 || rough >= 0.15 || dot(n1, normalize(v_dir + sun_dir_w)) > 0.85) {
              need_exact_sun = true;
            }
          }
        }

        entry_n_oct = tr_oct_encode(n1);
        if (thin0) {
          let t_sheet0 = (1.0 - f1) / max(1.0 + f1, 1.0e-4);
          th_rgb9e5 = tr_pack_rgb9e5(base_col * (transmission * t_sheet0));
          ray_o = p_entry - ng1 * 0.0004;
          ray_d = -v_dir;
        } else {
          th_rgb9e5 = tr_pack_rgb9e5(base_col * (transmission * (1.0 - f1)));
          let refr0 = refract(-v_dir, n1, eta_i / eta_t);
          ray_d = select(normalize(refr0), -v_dir, dot(refr0, refr0) < 1.0e-8);
          // Pinned Cycles singular source accepts the actual geometric
          // transmission hemisphere only, independent of the shading normal.
          if delta_glass&&dot(ng1,refr0)>=0.0 {th_rgb9e5=0u;}
          ray_o = p_entry - ng1 * 0.0006;
        }

        let tile8x4_bit = 1u << ((min((pixel.y * 4u) / max(dims.y, 1u), 3u) << 3u) | min((pixel.x * 8u) / max(dims.x, 1u), 7u));
        let col_nested = (params.slice_origin_counts.z & tile8x4_bit) != 0u;
        let multi_refr = (params.dims_flags.z & 1024u) != 0u;
        let is_zero_slab0 = is_thin_plane0 || open_delta_sheet;
        let can_multi = (params.dims_flags.z & 32u) == 0u && select(col_nested || multi_refr, col_nested, is_zero_slab0);
        let has_fast_hit_light = (params.dims_flags.z & (4u | 64u)) != 0u;
        let has_sun_sh = params.sun_dir_active.w > 0.5 && room_v_sky > 0.15;
        let has_punc0_sh = glass_first_shadow_punctual() != 0xffffffffu;
        let track_hit_sun = !is_zero_slab0 && !has_fast_hit_light && transmission >= 0.995 && (has_sun_sh || has_punc0_sh);
        let allow_screen_refract = (params.dims_flags.z & 16u) == 0u;
        primary_flags =
          select(0u, 1u, is_thin_plane0) |
          select(0u, 2u, has_disp0) |
          select(0u, 4u, can_multi) |
          select(0u, 64u, track_hit_sun) |
          select(0u, 256u | 512u, delta_glass) |
          select(0u, 1024u, col_nested) |
          select(0u, 2048u, allow_screen_refract) |
          select(0u, 4096u, is_zero_slab0);

        state_bits =
          (1u << 22u) |
          select(0u, 1u << 28u, !is_thin_plane0 && !open_delta_sheet && (!delta_glass || source_front)) |
          select(0u, 1u << 30u, ${compactRefl ? "false" : "need_world_refl"}) |
          select(0u, 1u << 31u, need_exact_sun);
        want_compact_refl = need_world_refl;
        ${compactRefl ? `wg_cb_refl_req[pixel_lane] = select(0u, 1u, need_world_refl);` : ""}
        if (need_world_refl && !delta_glass) {
          want_quad_share = true;
          atomicMin(&wg_quad_leader[quad_id], pixel_lane);
        }
        if delta_glass&&th_rgb9e5==0u {
          final_code=GLASS_BLOCKED;
        }
      }
  }
  workgroupBarrier();
  ${
    compactRefl
      ? `{
    let qbit = ((local_xy.y & 1u) << 1u) | (local_xy.x & 1u);
    let cb_active = is_cb_half;
    let partner_lane = pixel_lane ^ 1u;
    var cb_partner_match = false;
    if (active_px && !cb_active) {
      let pz = wg_cb_z[partner_lane];
      if (
        pz > 0.0 &&
        wg_cb_ord[partner_lane] == primary_ordinal &&
        wg_cb_mat[partner_lane] == medium.y &&
        abs(g_rz - pz) <= g_rz * 0.025 &&
        dot(my_n1, wg_quad_n1[partner_lane]) > 0.96
      ) {
        cb_partner_match = true;
      }
    }
    // Temporal 2x1 checkerboard for off-screen CWBVH-8 refraction & reflection:
    // Warp 0 (lid 0..31) traces active half at 100% SIMT occupancy; Warp 1 (lid 32..63) skips
    // CWBVH-8 on all matched interior pixels (including exact sun shadow bit carried in p_r1.w)
    // and copies partner results after storageBarrier().
    my_can_cb_skip =
      cb_partner_match &&
      (primary_flags & (2u | 64u)) == 0u &&
      final_code != GLASS_BLOCKED;

    let qx = local_xy.x >> 1u;
    let qy = local_xy.y >> 1u;
    let quad_cb_active = ((qx ^ qy ^ cb_frame) & 1u) == 0u;
    var emit_leader = false;
    var emit_unshared = false;
    var emit_cb_pair = false;
    if (active_px && want_compact_refl) {
      if (want_quad_share) {
        let leader = atomicLoad(&wg_quad_leader[quad_id]);
        let share_n_tol = 0.96;
        let matches_own_leader = leader == pixel_lane || (leader < 64u && dot(my_n1, wg_quad_n1[leader]) > share_n_tol);
        if (matches_own_leader) {
          let partner_quad = quad_id ^ 1u;
          let p_leader = atomicLoad(&wg_quad_leader[partner_quad]);
          let quad_delegated =
            !quad_cb_active &&
            p_leader < 64u &&
            wg_cb_ord[p_leader] == wg_cb_ord[leader] &&
            wg_cb_mat[p_leader] == wg_cb_mat[leader] &&
            abs(wg_cb_z[leader] - wg_cb_z[p_leader]) <= wg_cb_z[leader] * 0.03 &&
            dot(wg_quad_n1[leader], wg_quad_n1[p_leader]) > share_n_tol;
          if (quad_delegated) {
            atomicOr(&wg_quad_partner_mask[partner_quad], 1u << qbit);
          } else {
            atomicOr(&wg_quad_share_mask[quad_id], 1u << qbit);
            if (leader == pixel_lane) {
              emit_leader = true;
            }
          }
        } else {
          emit_unshared = true;
        }
      } else if (cb_partner_match && wg_cb_refl_req[partner_lane] != 0u) {
        let pqbit = ((local_xy.y & 1u) << 1u) | ((local_xy.x ^ 1u) & 1u);
        atomicOr(&wg_cb_pair_mask[partner_lane], (1u << qbit) | (1u << pqbit));
      } else {
        emit_cb_pair = true;
      }
    }
    workgroupBarrier();
    if (emit_leader || emit_unshared || emit_cb_pair) {
      var smask = 0u;
      var pmask = 0u;
      if (emit_leader) {
        smask = atomicLoad(&wg_quad_share_mask[quad_id]) & 15u;
        if (quad_cb_active) {
          pmask = atomicLoad(&wg_quad_partner_mask[quad_id]) & 15u;
        }
      } else if (emit_cb_pair) {
        smask = atomicLoad(&wg_cb_pair_mask[pixel_lane]) & 15u;
      }
      let bin = tr_refl_bin64(pixel, dims, my_refl_dir);
      let slot = atomicAdd(&refl_state[192u], 1u);
      if (slot < arrayLength(&refl_unsorted)) {
        refl_unsorted[slot] = vec2u(lane, (bin << 8u) | smask | (pmask << 16u));
        atomicAdd(&refl_state[bin], 1u);
      } else {
        state_bits |= (1u << 30u);
      }
    }
  }`
      : `if (active_px && want_quad_share) {
    let leader = atomicLoad(&wg_quad_leader[quad_id]);
    if (leader < 64u && leader != pixel_lane && dot(my_n1, wg_quad_n1[leader]) > 0.96) {
      share_refl_from = leader;
      state_bits &= ~(1u << 30u);
    }
  }`
  }
  if (active_px && !my_can_cb_skip && (primary_flags & 256u) != 0u && th_rgb9e5 == 0u && (state_bits & (1u << 30u)) != 0u) {
    state_bits = (state_bits & ~((1u << 30u) | (1u << 28u) | (3u << 22u))) | (2u << 22u);
  }
  if (active_px && !my_can_cb_skip) {
      let max_slabs = select(1u, select(2u, 4u, (primary_flags & 256u) != 0u), (primary_flags & 4u) != 0u);
      var overlap_probe = false;
      var saved_self_hit = vec4u(0u);
      var next_real_step = first_step;

      for (var raw_iter = 0u; raw_iter < ${SOLID_GLASS_MAX_TRACE_STEPS * 2}u; raw_iter++) {
        let step_iter = select(next_real_step, next_real_step - 1u, overlap_probe);
        if (!overlap_probe) {
          if (step_iter >= ${SOLID_GLASS_MAX_TRACE_STEPS}u) {
            break;
          }
          next_real_step = step_iter + 1u;
        }
        let phase = (state_bits >> 22u) & 3u;
        let in_medium = (state_bits & (1u << 28u)) != 0u;
        let slab_idx = (state_bits >> 24u) & 3u;
        let cur_ord = medium.x;
        let cur_mat = medium.y;
        let has_pending_refl = (state_bits & (1u << 30u)) != 0u;
        let has_pending_sun = (state_bits & (1u << 31u)) != 0u;
        let has_pending_punc0 = (primary_flags & 128u) != 0u;

        if (phase == 1u && th_rgb9e5 == 0u) {
          if (has_pending_refl) {
            state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
            continue;
          }
          if (has_pending_sun) {
            state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
            continue;
          }
          if (has_pending_punc0) {
            primary_flags &= ~128u;
            state_bits = (state_bits & ~(3u << 22u));
            continue;
          }
          break;
        }

        let rem_iters = ${SOLID_GLASS_MAX_TRACE_STEPS - 1}u - step_iter;
        let extra_aux = select(0u, 1u, has_pending_refl) + select(0u, 1u, has_pending_sun) + select(0u, 1u, has_pending_punc0);
        let allow_next_glass = !in_medium && (slab_idx + 1u < max_slabs) && (rem_iters >= 2u + extra_aux);
        var q_o = ray_o;
        var q_d = ray_d;
        var q_t_min = select(0.0002, 0.0004, in_medium);
        var q_t_max = 1.0e30;
        var q_mask = 7u;
        var q_filter = select(0xffffffffu, 0x80000000u | cur_ord, phase == 1u && !in_medium && ((primary_flags & 4096u) != 0u || slab_idx > 0u));
        var q_any = false;
        var q_shadow = false;
        var screen_candidate_code = 0u;
        let use_two_stage_self_exit = phase == 1u && in_medium;
        if (use_two_stage_self_exit) {
          if (!overlap_probe) {
            q_filter = cur_ord & 0x7fffffffu;
          } else {
            let self_t = bitcast<f32>(saved_self_hit.x);
            let prev_ulp_t = select(q_t_min, bitcast<f32>(bitcast<u32>(self_t) - 1u), self_t > q_t_min);
            q_filter = 0x80000000u | (cur_ord & 0x7fffffffu);
            q_t_max = max(q_t_min, prev_ulp_t);
            q_any = (primary_flags & 512u) == 0u;
          }
        }

        if (phase == 1u && !in_medium && (primary_flags & 2048u) != 0u) {
          if (slab_idx == 0u && (primary_flags & 1u) != 0u && !allow_next_glass) {
            final_code = GLASS_UNTRACED;
            if (has_pending_refl) {
              state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
              continue;
            }
            if (has_pending_sun) {
              state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
              continue;
            }
            if (has_pending_punc0) {
              primary_flags &= ~128u;
              state_bits = (state_bits & ~(3u << 22u));
              continue;
            }
            break;
          }
          let scr_refr = tr_try_screen_refraction(ray_o, ray_d, dims);
          let scr_code = bitcast<u32>(scr_refr.x);
          if (scr_code >= 0x80000000u) {
            if (!allow_next_glass || (primary_flags & 1024u) == 0u) {
              final_code = scr_code;
              if (has_pending_refl) {
                state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
                continue;
              }
              if (has_pending_sun) {
                state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
                continue;
              }
              if (has_pending_punc0) {
                primary_flags &= ~128u;
                state_bits = (state_bits & ~(3u << 22u));
                continue;
              }
              break;
            }
            screen_candidate_code = scr_code;
            q_mask = 4u;
            q_t_max = scr_refr.y;
          } else if (slab_idx == 0u && d_internal <= 0.06 && (!allow_next_glass || (primary_flags & 1024u) == 0u)) {
            let view_out = normalize(ray_o - params.camera_pos_exposure.xyz);
            if (dot(ray_d, view_out) > 0.9992) {
              let clip_s = params.view_proj * vec4f(ray_o, 1.0);
              if (clip_s.w > 1.0e-4) {
                let uv_s = vec2f(clip_s.x / clip_s.w * 0.5 + 0.5, 0.5 - clip_s.y / clip_s.w * 0.5);
                if (all(uv_s >= vec2f(0.004)) && all(uv_s <= vec2f(0.996))) {
                  let spx_s = clamp(vec2i(uv_s * vec2f(dims)), vec2i(1), vec2i(dims) - vec2i(2));
                  let z_c = textureLoad(opaque_depth, spx_s, 0);
                  let z_l = textureLoad(opaque_depth, spx_s + vec2i(-1, 0), 0);
                  let z_r = textureLoad(opaque_depth, spx_s + vec2i(1, 0), 0);
                  let z_u = textureLoad(opaque_depth, spx_s + vec2i(0, -1), 0);
                  let z_d = textureLoad(opaque_depth, spx_s + vec2i(0, 1), 0);
                  if (z_c <= 0.0 && z_l <= 0.0 && z_r <= 0.0 && z_u <= 0.0 && z_d <= 0.0) {
                    final_code = GLASS_ESCAPED;
                    if (has_pending_refl) {
                      state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
                      continue;
                    }
                    if (has_pending_sun) {
                      state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
                      continue;
                    }
                    if (has_pending_punc0) {
                      primary_flags &= ~128u;
                      state_bits = (state_bits & ~(3u << 22u));
                      continue;
                    }
                    break;
                  }
                }
              }
            }
          }
        }

        if (phase != 1u) {
          if (phase == 0u) {
            let p_sh0 = ray_o + ray_d * max(d_internal - 0.006, 0.0);
            let to_p0 = glass_source_at(glass_first_shadow_punctual()).pos_range.xyz - p_sh0;
            let d_p0 = length(to_p0);
            q_o = p_sh0;
            q_d = to_p0 / max(d_p0, 1.0e-4);
            q_t_min = 0.012;
            q_t_max = max(0.02, d_p0 - 0.025);
            // Closest-hit against opaque + transparent (7u) so opaque blockers cast full shadows (1u),
            // clear air passes unattenuated (2u), and intervening refractive glass (3u) passes tinted
            // punctual transmission using the hitting glass's baseColor packed in trace_records[rec+2].y.
            q_mask = 7u;
            q_filter = 0xffffffffu;
            q_any = false;
            q_shadow = true;
          } else {
            let g_aux = textureLoad(glass_gbuf, vec2i(pixel), 0);
            let p_e_aux = tr_reconstruct_world(pixel, dims, g_rz);
            var v_d_aux=normalize(params.camera_pos_exposure.xyz-p_e_aux);
            if unpack4x8unorm(g_aux.z).a==0.0 {v_d_aux=glass_source_primary_wo(p_e_aux,pixel,dims,params.inv_view_proj,params.view_proj,params.camera_pos_exposure.xyz);}
            let n_s_aux = tr_oct_decode(unpack2x16snorm(g_aux.x));
            let n_g_aux = tr_oct_decode(unpack2x16snorm(g_aux.y));
            let n1_aux = select(n_s_aux, -n_s_aux, dot(n_s_aux, v_d_aux) < 0.0);
            let ng1_aux = select(n_g_aux, -n_g_aux, dot(n_g_aux, v_d_aux) < 0.0);
            if (phase == 2u) {
              q_o = p_e_aux + ng1_aux * 0.004;
              q_d = reflect(-v_d_aux, n1_aux);
              q_t_min = 0.004;
              q_t_max = 1.0e30;
              // Water & glass reflections query opaque + alpha-tested geometry (3u) and exclude
              // primary_ordinal so bumped water ripples never self-intersect and pavilion glass panes
              // don't black out reflections behind them into GLASS_UNRESOLVED.
              q_mask = 3u;
              q_filter = 0x80000000u | primary_ordinal;
            } else if ((primary_flags & 64u) != 0u) {
              let p_sh = ray_o + ray_d * max(d_internal - 0.006, 0.0);
              q_o = p_sh;
              q_d = normalize(params.sun_dir_active.xyz);
              q_t_min = 0.012;
              q_t_max = 1.0e30;
              q_mask = 7u;
              q_filter = 0xffffffffu;
              q_any = true;
              q_shadow = true;
            } else {
              q_o = p_e_aux + ng1_aux * 0.015;
              q_d = normalize(params.sun_dir_active.xyz);
              q_t_min = 0.01;
              q_t_max = 1.0e30;
              q_mask = 7u;
              q_filter = 0x80000000u | primary_ordinal;
              q_any = true;
              q_shadow = true;
            }
          }
        }

        var compact_hit = rfr_trace_compact(q_o, q_d, q_t_min, q_t_max, q_mask, q_filter, false, q_any, q_shadow, lid);
        var hit_code = glass_world_result(compact_hit);
        var did_hit = hit_code == GLASS_WORLD;
        if (use_two_stage_self_exit) {
          if (!overlap_probe) {
            if (did_hit) {
              let self_t = bitcast<f32>(compact_hit.x);
              let prev_ulp_t = select(q_t_min, bitcast<f32>(bitcast<u32>(self_t) - 1u), self_t > q_t_min);
              let need_overlap_check =
                (((params.slice_origin_counts.w & 1u) != 0u) && ((primary_flags & 1024u) != 0u)) ||
                (((primary_flags & 512u) != 0u) && self_t > 0.06);
              if (need_overlap_check && prev_ulp_t > q_t_min) {
                saved_self_hit = compact_hit;
                overlap_probe = true;
                continue;
              }
            }
          } else {
            overlap_probe = false;
            if (hit_code == GLASS_ESCAPED) {
              compact_hit = saved_self_hit;
              hit_code = GLASS_WORLD;
              did_hit = true;
            }
          }
        }
        ${partial ? /* wgsl */ `
        if hit_code == GLASS_UNRESOLVED {
          partial_abort = true;
          break;
        }` : ""}
        if (phase == 1u && screen_candidate_code >= 0x80000000u && hit_code == GLASS_ESCAPED) {
          final_code = screen_candidate_code;
          if (has_pending_refl) {
            state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
            continue;
          }
          if (has_pending_sun) {
            state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
            continue;
          }
          if (has_pending_punc0) {
            primary_flags &= ~128u;
            state_bits = (state_bits & ~(3u << 22u));
            continue;
          }
          break;
        }

        if (phase == 2u) {
          reflection_hit = compact_hit;
          refl_code=hit_code;
          if did_hit&&(shi_inst_flags(compact_hit.y)&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u {refl_code=GLASS_UNRESOLVED;}
          if (has_pending_sun) {
            state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
            continue;
          }
          if (has_pending_punc0) {
            primary_flags &= ~128u;
            state_bits = (state_bits & ~(3u << 22u));
            continue;
          }
          break;
        }
        if (phase == 3u) {
          primary_flags |= select(1u << 4u, 2u << 4u, hit_code == GLASS_ESCAPED);
          if (has_pending_punc0) {
            primary_flags &= ~128u;
            state_bits = (state_bits & ~(3u << 22u));
            continue;
          }
          break;
        }
        if (phase == 0u) {
          if (!did_hit) {
            primary_flags |= select(1u << 28u, 2u << 28u, hit_code == GLASS_ESCAPED);
          } else {
            let p0_flags = shi_inst_flags(compact_hit.y);
            if ((p0_flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u) {
              let p0_mat = shi_inst_mat_slot(compact_hit.y);
              var p0_tint = vec3f(1.0);
              var p0_solid_blocker = false;
              if (p0_mat < shi_optics_count()) {
                let p0_opt = shi_load_optics(p0_mat);
                let p0_s = unpack4x8unorm(p0_opt.surfaceMeta.x);
                let p0_r = unpack4x8unorm(p0_opt.surfaceMeta.z).w;
                let p0_tr = bitcast<f32>(p0_opt.optMeta.w);
                let p0_slab = bitcast<f32>(p0_opt.optMeta.x);
                p0_tint = p0_s.rgb;
                // Match MegaLightsV2 CWBVH-8 (gi_cwbvh8.ts): smooth solid refractive glass blocks straight-line
                // unrefracted punctual rays (its transmitted light belongs strictly to RefractiveCausticsPass).
                if (p0_tr > 1.0e-4 && p0_slab > 1.0e-5 && p0_s.w >= 0.99 && (p0_r * p0_r) <= 0.05) {
                  p0_solid_blocker = true;
                }
              }
              if (p0_solid_blocker) {
                // Straight-line transport excludes the solid refractor's
                // separate caustic contribution.
                p0_tint = vec3f(0.0);
              }
              let r8 = u32(clamp(round(p0_tint.r * 255.0), 0.0, 255.0));
              let g8 = u32(clamp(round(p0_tint.g * 255.0), 0.0, 255.0));
              let b8 = u32(clamp(round(p0_tint.b * 255.0), 0.0, 255.0));
              punc0_tint_rgb24 = (r8 << 8u) | (g8 << 16u) | (b8 << 24u);
              primary_flags |= (3u << 28u);
            } else {
              primary_flags |= (1u << 28u);
            }
          }
          break;
        }

        if (did_hit) {
          let first_event_transparent=(shi_inst_flags(compact_hit.y)&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u;
          if ((in_medium&&compact_hit.y!=cur_ord)||(!in_medium&&first_event_transparent&&!allow_next_glass)) {
            // An overlapping medium or exhausted path requires a continuation,
            // not a fabricated exit / opaque hit / escaped sky.
            final_code=GLASS_UNRESOLVED;transmission_hit=compact_hit;
            if has_pending_refl {state_bits=(state_bits&~((1u<<30u)|(1u<<28u)|(3u<<22u)))|(2u<<22u);continue;}
            break;
          }
        }
        var want_next_glass = false;
        var next_mat = 0u;
        var next_tr = 0.0;
        var next_ior = 1.5;
        var next_slab = 0.0;
        var next_sigma = vec3f(0.0);
        var next_base = vec3f(1.0);
        if (!in_medium && allow_next_glass && did_hit) {
          let hit_flags = shi_inst_flags(compact_hit.y);
          if ((hit_flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u) {
            next_mat = shi_inst_mat_slot(compact_hit.y);
            if (next_mat < shi_optics_count()) {
              let next_opt = shi_load_optics(next_mat);
              next_tr = clamp(bitcast<f32>(next_opt.optMeta.w), 0.0, 1.0);
              if (next_tr > 0.01) {
                want_next_glass = true;
                next_ior = max(next_opt.sigmaAIor.w, 1.0);
                next_sigma = max(next_opt.sigmaAIor.rgb, vec3f(0.0));
                next_slab = max(bitcast<f32>(next_opt.optMeta.x), 0.0);
                next_base = unpack4x8unorm(next_opt.surfaceMeta.x).rgb;
              }
            }
          }
        }

        if (!in_medium&&did_hit&&(shi_inst_flags(compact_hit.y)&${GPU_INSTANCE_FLAGS.Transparent}u)!=0u&&!want_next_glass) {
          final_code=GLASS_UNRESOLVED;transmission_hit=compact_hit;
          if has_pending_refl {state_bits=(state_bits&~((1u<<30u)|(3u<<22u)))|(2u<<22u);continue;}
          break;
        }
        var dec_hit_t = 0.0;
        var dec_n = vec3f(0.0, 1.0, 0.0);
        var dec_ng = vec3f(0.0, 1.0, 0.0);
        if (did_hit && (in_medium || want_next_glass)) {
          let hit = rfr_decode_compact_hit(compact_hit, q_d);
          dec_hit_t = hit.hitT;
          dec_n = hit.worldNormal;
          dec_ng = hit.worldGeomNormal;
        }

        if (in_medium && hit_code == GLASS_UNRESOLVED) {
          final_code = GLASS_UNRESOLVED;
          if (primary_flags&512u)!=0u&&has_pending_refl {state_bits=(state_bits&~((1u<<30u)|(1u<<28u)|(3u<<22u)))|(2u<<22u);continue;}
          break;
        }
        if (in_medium) {
          var cur_ior = 1.5;
          var cur_sigma = vec3f(0.0);
          var cur_slab = 0.02;
          var cur_tr = 1.0;
          var cur_base = vec3f(1.0);
          if (cur_mat < shi_optics_count()) {
            let opt_m = shi_load_optics(cur_mat);
            cur_sigma = max(opt_m.sigmaAIor.rgb, vec3f(0.0));
            cur_ior = max(opt_m.sigmaAIor.w, 1.0);
            cur_slab = max(bitcast<f32>(opt_m.optMeta.x), 0.0);
            cur_tr = clamp(bitcast<f32>(opt_m.optMeta.w), 0.0, 1.0);
            cur_base = unpack4x8unorm(opt_m.surfaceMeta.x).rgb;
          }
          let cur_n_entry = tr_oct_decode(unpack2x16snorm(entry_n_oct));
          let bounce_idx = ((state_bits >> 26u) & 3u) | (((primary_flags >> 30u) & 1u) << 2u);

          var escaped = false;
          var f_out = 0.04;
          var p_exit = ray_o + ray_d * cur_slab;
          var exit_ng = -cur_n_entry;
          var exit_n_in = cur_n_entry;
          var dir_air = ray_d;

          if (!did_hit) {
            if (primary_flags&512u)!=0u {
              // Open paired geometry can genuinely miss its backface at the
              // edge. No invented rim depth or outgoing refraction is allowed.
              state_bits&=~(1u<<28u);d_internal=-1.0;continue;
            }
            // A closed finite medium without a qualified exit cannot publish
            // invented rim depth, outgoing refraction, or escaped sky.
            final_code=GLASS_UNRESOLVED;
            if has_pending_refl {state_bits=(state_bits&~((1u<<30u)|(1u<<28u)|(3u<<22u)))|(2u<<22u);continue;}
            break;
          } else {
            if dot(dec_ng,ray_d)<=0.0 {
              // An overlapping/nested entry is not an exit of the current
              // source medium; preserve the unresolved multi-medium contract.
              final_code=GLASS_UNRESOLVED;
              if has_pending_refl {state_bits=(state_bits&~((1u<<30u)|(1u<<28u)|(3u<<22u)))|(2u<<22u);continue;}
              break;
            }
            d_internal += dec_hit_t;
            p_exit = ray_o + ray_d * dec_hit_t;
            var n_in = select(dec_n, -dec_n, dot(dec_n, ray_d) > 0.0);
            let ng_in = select(dec_ng, -dec_ng, dot(dec_ng, ray_d) > 0.0);
            var cos_i2 = clamp(-dot(ray_d, n_in), 0.0, 1.0);
            var sin2_t2 = cur_ior * cur_ior * max(0.0, 1.0 - cos_i2 * cos_i2);
            if (sin2_t2 >= 1.0) {
              // Trust smooth shading normal for TIR (matches Cycles Principled BSDF); only fall back to geometric
              // normal if the reflected ray would dive outside the triangle half-space.
              let test_refl = reflect(ray_d, n_in);
              if (dot(test_refl, ng_in) <= 0.02) {
                let cos_ig = clamp(-dot(ray_d, ng_in), 0.0, 1.0);
                let sin2_tg = cur_ior * cur_ior * max(0.0, 1.0 - cos_ig * cos_ig);
                n_in = ng_in;
                cos_i2 = cos_ig;
                sin2_t2 = sin2_tg;
              }
            }
            if (sin2_t2 >= 1.0) {
              primary_flags |= 8u;
              let refl_in = normalize(reflect(ray_d, n_in));
              // Principled BSDF dielectric internal TIR reflectance is uncolored (1.0); baseColor is applied strictly
              // once per refractive entry+exit pair (sqrt(baseColor) * 1^k * sqrt(baseColor) = baseColor).
              let max_tir_bounces = select(3u, 4u, (primary_flags & 512u) != 0u);
              if (bounce_idx + 1u >= max_tir_bounces || rem_iters <= 1u + extra_aux) {
                final_code=GLASS_UNRESOLVED;
                if has_pending_refl {state_bits=(state_bits&~((1u<<30u)|(1u<<28u)|(3u<<22u)))|(2u<<22u);continue;}
                break;
              } else {
                let next_b = bounce_idx + 1u;
                ray_d = refl_in;
                ray_o = p_exit + ng_in * 0.0003;
                state_bits = (state_bits & ~(3u << 26u)) | ((next_b & 3u) << 26u);
                primary_flags = (primary_flags & ~(1u << 30u)) | (((next_b >> 2u) & 1u) << 30u);
                continue;
              }
            } else {
              f_out = tr_fresnel_exact(cos_i2, cur_ior, 1.0);
              dir_air = normalize(refract(ray_d, n_in, cur_ior));
              exit_ng = -ng_in;
              exit_n_in = n_in;
              escaped = true;
              let beer_cur = exp(-cur_sigma * max(d_internal, 0.0));
              let th_b = tr_unpack_rgb9e5(th_rgb9e5) * beer_cur;
              extra_refl_rgb += th_b * (f_out * select(0.85,1.0,(primary_flags&512u)!=0u));
              if (slab_idx == 0u && bounce_idx == 0u && (primary_flags & 2u) != 0u) {
                let d_q8 = u32(clamp(round((clamp(d_internal, 0.0, 2.0) * 0.5) * 255.0), 0.0, 255.0));
                disp_meta = 0x80000000u | (d_q8 << 14u) | tr_oct_encode_14(n_in);
                state_bits |= (1u << 29u);
              }
            }
          }

          if (!escaped) {
            final_code = GLASS_BLOCKED;
            if (has_pending_refl) {
              state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
              continue;
            }
            if (has_pending_sun) {
              state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
              continue;
            }
            break;
          }
          let beer = exp(-cur_sigma * max(d_internal, 0.0));
          let th_before_exit = tr_unpack_rgb9e5(th_rgb9e5) * beer;
          // 2-interface partial-transmission dielectric (Principled BSDF / OpenPBR 1.1):
          // At the exit boundary, (1 - cur_tr) scatters diffusely on the inner back face and cur_tr transmits out.
          if (cur_tr < 0.995) {
            var irr_b = glass_eval_cube_irradiance_709(exit_n_in);
            if (params.sun_dir_active.w > 0.5) {
              let ndl_b = max(dot(exit_n_in, normalize(params.sun_dir_active.xyz)), 0.0);
              if (ndl_b > 0.0) {
                irr_b += params.sun_irr_sky_scale.rgb * (ndl_b * cur_tr);
              }
            }
            let lc_b = glass_source_count();
            for(var li_b=0u;li_b<lc_b;li_b++) {
              let q=glass_authored_incident(glass_source_at(li_b),p_exit,0x71u);
              irr_b+=q.color*max(dot(exit_n_in,q.direction),0.0)*cur_tr;
            }
            let prev_ex_b = tr_unpack_rgb9e5(extra_rad_rgb9e5);
            let add_back = glass_interface_diffuse_source(th_before_exit, cur_base, cur_tr, f_out, irr_b);
            extra_rad_rgb9e5 = tr_pack_rgb9e5(prev_ex_b + add_back);
          }
          let th_next = th_before_exit * ((1.0 - f_out) * cur_tr);
          let exited_flat_base = exit_ng.y < -0.92 && dir_air.y < -0.05;
          th_rgb9e5 = tr_pack_rgb9e5(th_next);
          ray_o = p_exit + exit_ng * select(0.0008, 0.0002, exited_flat_base);
          ray_d = dir_air;
          state_bits &= ~(1u << 28u);
          continue;
        }

        if (want_next_glass) {
          let p_next = ray_o + ray_d * dec_hit_t;
          if (next_slab > 1.0e-5 && dot(dec_ng,ray_d)>=0.0) {
            final_code=GLASS_UNRESOLVED;transmission_hit=compact_hit;
            if has_pending_refl {state_bits=(state_bits&~((1u<<30u)|(3u<<22u)))|(2u<<22u);continue;}
            break;
          }
          var th_air = tr_unpack_rgb9e5(th_rgb9e5);
          let next_n = select(dec_n, -dec_n, dot(dec_n, ray_d) > 0.0);
          let next_ng = select(dec_ng, -dec_ng, dot(dec_ng, ray_d) > 0.0);
          let cos_next = clamp(-dot(ray_d, next_n), 0.0, 1.0);
          let f_next = tr_fresnel_exact(cos_next, 1.0, next_ior);
          let next_source_delta=(shi_load_optics(next_mat).surfaceMeta.w>>24u)==4u;
          let is_next_thin = !next_source_delta&&next_slab <= 1.0e-5;
          let r_next = reflect(ray_d, next_n);
          let next_spec = unpack4x8unorm(shi_load_optics(next_mat).surfaceMeta.z);
          let next_roughness = next_spec.w * next_spec.w;
          let f0_r = (next_ior - 1.0) / (next_ior + 1.0);
          var direct_specular = vec3f(0.0);
          if (!next_source_delta && params.sun_dir_active.w > 0.5) {
            let sunlight = normalize(params.sun_dir_active.xyz);
            direct_specular = params.sun_irr_sky_scale.rgb * glass_ggx_spec(next_n, -ray_d, sunlight, next_roughness, vec3f(f0_r * f0_r));
          }
          let incident = glass_eval_cube_radiance_709(r_next);
          let reflected_fraction = select(f_next, glass_interface_sheet_reflectance(f_next, next_tr), is_next_thin);
          let interface_reflection = glass_interface_reflect_source(th_air, reflected_fraction, incident, direct_specular);
          extra_rad_rgb9e5 = tr_pack_rgb9e5(tr_unpack_rgb9e5(extra_rad_rgb9e5) + interface_reflection);
          if (next_tr < 0.995) {
            var irr_n = glass_eval_cube_irradiance_709(next_n);
            if (params.sun_dir_active.w > 0.5) {
              let ndl_n = max(dot(next_n, normalize(params.sun_dir_active.xyz)), 0.0);
              if (ndl_n > 0.0) {
                irr_n += params.sun_irr_sky_scale.rgb * ndl_n;
              }
            }
            let lc_n = glass_source_count();
            for(var li_n=0u;li_n<lc_n;li_n++) {
              let q=glass_authored_incident(glass_source_at(li_n),p_next,0x91u);
              irr_n+=q.color*max(dot(next_n,q.direction),0.0);
            }
            let prev_ex = tr_unpack_rgb9e5(extra_rad_rgb9e5);
            let add_diff = glass_interface_diffuse_source(th_air, next_base, next_tr, f_next, irr_n);
            extra_rad_rgb9e5 = tr_pack_rgb9e5(prev_ex + add_diff);
          }
          var next_in_med = false;
          if (is_next_thin) {
            let t_sheet_n = (1.0 - f_next) / max(1.0 + f_next, 1.0e-4);
            th_air *= next_base * (next_tr * t_sheet_n);
            ray_o = p_next - next_ng * 0.0005;
          } else {
            th_air *= next_base * (next_tr * (1.0 - f_next));
            let refr_n = refract(ray_d, next_n, 1.0 / next_ior);
            ray_d = select(normalize(refr_n), ray_d, dot(refr_n, refr_n) < 1.0e-8);
            ray_o = p_next - next_ng * 0.0006;
            d_internal = 0.0;
            next_in_med = true;
          }
          th_rgb9e5 = tr_pack_rgb9e5(th_air);
          entry_n_oct = tr_oct_encode(next_n);
          let next_sidx = slab_idx + 1u;
          disp_meta = 0u;
          primary_flags=(primary_flags&~(512u|(1u<<30u)))|select(0u,512u,next_source_delta);
          medium = vec2u(compact_hit.y, next_mat);
          state_bits =
            (1u << 22u) |
            (next_sidx << 24u) |
            select(0u, 1u << 28u, next_in_med) |
            (state_bits & ((1u << 30u) | (1u << 31u)));
          continue;
        }

        final_code = hit_code;
        transmission_hit = compact_hit;
        var queue_hit_sun = has_pending_sun;
        var queue_hit_punc0 = has_pending_punc0;
        if (did_hit && (primary_flags & 64u) != 0u) {
          let hit_fin = rfr_decode_compact_hit(compact_hit, q_d);
          let n_fin = select(hit_fin.worldNormal, -hit_fin.worldNormal, dot(hit_fin.worldNormal, q_d) > 0.0);
          let p_fin = q_o + q_d * hit_fin.hitT;
          var avail = rem_iters - select(0u, 1u, has_pending_refl);
          if (params.sun_dir_active.w > 0.5 && room_v_sky > 0.15) {
            if (dot(n_fin, normalize(params.sun_dir_active.xyz)) > 1.0e-3) {
              if (avail >= 1u) {
                d_internal = hit_fin.hitT;
                state_bits |= (1u << 31u);
                queue_hit_sun = true;
                avail -= 1u;
              }
            } else {
              primary_flags |= (1u << 4u);
            }
          }
          if (glass_first_shadow_punctual()!=0xffffffffu) {
            let pl0 = glass_source_at(glass_first_shadow_punctual());
            let to_p0 = pl0.pos_range.xyz - p_fin;
            let d_p0 = length(to_p0);
            let l_p0 = to_p0 / max(d_p0, 1.0e-4);
            var in_cone = pl0.pos_range.w<=0.0 || pl0.pos_range.w>=1.0e18 || d_p0 < pl0.pos_range.w+max(pl0.spot_shadow.w,0.0);
            if (in_cone && pl0.color_type.w > 0.5) {
              in_cone = dot(-l_p0, normalize(pl0.dir_cos_outer.xyz)) > pl0.dir_cos_outer.w;
            }
            if (in_cone) {
              if (dot(n_fin, l_p0) > 1.0e-3) {
                if (avail >= 1u) {
                  d_internal = hit_fin.hitT;
                  primary_flags |= 128u;
                  queue_hit_punc0 = true;
                }
              } else {
                primary_flags |= (1u << 28u);
              }
            }
          }
        }
        if (has_pending_refl) {
          state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
          continue;
        }
        if (queue_hit_sun) {
          state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
          continue;
        }
        if (queue_hit_punc0) {
          primary_flags &= ~128u;
          state_bits = (state_bits & ~(3u << 22u));
          continue;
        }
        break;
      }

      ${compactRefl ? "" : `wg_quad_refl_code[pixel_lane] = refl_code;
      wg_quad_refl_hit[pixel_lane] = reflection_hit;`}
  }
  ${compactRefl ? "" : "workgroupBarrier();"}
  if (rec_in_bounds) {
    if (!active_px) {
      trace_records_out[rec_base] = vec4u(0u, GLASS_BLOCKED, GLASS_UNTRACED, 0u);
      for (var plane = 1u; plane < GLASS_RECORD_VEC4S; plane++) {
        trace_records_out[rec_base + plane] = vec4u(0u);
      }
    } else if (partial_abort) {
      trace_records_out[rec_base] = vec4u(0u, GLASS_UNRESOLVED, GLASS_UNRESOLVED, 0u);
      for (var plane = 1u; plane < GLASS_RECORD_VEC4S; plane++) {
        trace_records_out[rec_base + plane] = vec4u(0u);
      }
    } else if (!my_can_cb_skip) {
      ${compactRefl ? "" : `if (share_refl_from < 64u) {
        refl_code = wg_quad_refl_code[share_refl_from];
        reflection_hit = wg_quad_refl_hit[share_refl_from];
      }`}
      let exact_sun_bit = ((primary_flags >> 4u) & 3u) << 29u;
      let exact_punc0_bits = (primary_flags >> 28u) & 3u;
      let final_slab_idx = (state_bits >> 24u) & 3u;
      let has_single_disp = (primary_flags & 2u) != 0u && (state_bits & (1u << 29u)) != 0u && final_slab_idx == 0u && (primary_flags & 8u) == 0u;
      let out_meta = select(0u, disp_meta, has_single_disp) | exact_sun_bit;
      trace_records_out[rec_base] = vec4u(th_rgb9e5, final_code, refl_code, tr_oct_encode(ray_d));
      trace_records_out[rec_base + 1u] = vec4u(bitcast<u32>(ray_o.x), bitcast<u32>(ray_o.y), bitcast<u32>(ray_o.z), out_meta);
      let vm_trace_meta = (primary_flags & 8u) | (final_slab_idx << 4u) | (medium.y << 16u);
      trace_records_out[rec_base + 2u] = vec4u(extra_rad_rgb9e5, exact_punc0_bits | punc0_tint_rgb24, tr_pack_rgb9e5(extra_refl_rgb), vm_trace_meta);
      trace_records_out[rec_base + 3u] = transmission_hit;
      trace_records_out[rec_base + 4u] = reflection_hit;
      let directionIndex = glass_delta_direction_index(rec_base);
      if (directionIndex != 0xffffffffu) {
        trace_records_out[directionIndex] = select(vec4u(0u), vec4u(bitcast<vec3u>(ray_d), 1u), (primary_flags & 256u) != 0u);
      }
    }
  }
  ${
    compactRefl
      ? `storageBarrier();
  if (rec_in_bounds && active_px && !partial_abort && my_can_cb_skip) {
    let partner_rec = (lane ^ 1u) * GLASS_RECORD_VEC4S;
    let p_r0 = trace_records_out[partner_rec];
    let p_r1 = trace_records_out[partner_rec + 1u];
    let p_r2 = trace_records_out[partner_rec + 2u];
    let p_r3 = trace_records_out[partner_rec + 3u];
    let p_r4 = trace_records_out[partner_rec + 4u];
    // Preserve this pixel's exact Fresnel/base transmittance (th_rgb9e5) and per-pixel SSR hit if present.
    let my_refl = select(p_r0.z, refl_code, (refl_code & 0x80000000u) != 0u);
    trace_records_out[rec_base] = vec4u(th_rgb9e5, p_r0.y, my_refl, p_r0.w);
    trace_records_out[rec_base + 1u] = p_r1;
    trace_records_out[rec_base + 2u] = p_r2;
    trace_records_out[rec_base + 3u] = p_r3;
    trace_records_out[rec_base + 4u] = p_r4;
    let my_dir_idx = glass_delta_direction_index(rec_base);
    let partner_dir_idx = glass_delta_direction_index(partner_rec);
    if (my_dir_idx != 0xffffffffu && partner_dir_idx != 0xffffffffu) {
      trace_records_out[my_dir_idx] = trace_records_out[partner_dir_idx];
    }
  }`
      : ""
  }
}
`;
}

/**
 * Decoupled Stage 2A (`SolidGlass/FrontSetup`, ~38 VGPRs, ZERO CWBVH-8):
 * Runs per-tile G-buffer decode, Fresnel/optics setup, SSR, 64-bin reflection compaction,
 * 2x1 checkerboard partner matching, and early screen-space refraction / thin-pane / open-sky
 * resolution. Only pixels genuinely requiring a CWBVH-8 ray are compacted into `refract_jobs`,
 * eliminating Warp-1 idle stalls, empty-pixel occupancy bubbles, and monolithic VGPR spill.
 */
export function solidGlassFrontSetupWgsl(withWpo = false, withAuthoredSky = true, withVsm = false): string {
  return /* wgsl */ `
${GLASS_TRACE_RECORD_WGSL}
${glassAuthoredLightSampleWgsl(withAuthoredSky)}
${glassSourceSuffixWgsl("trace_records_out", withAuthoredSky)}
${withVsm ? VSM_SAMPLING_TYPES_WGSL : ""}

struct GiCwbvh8ShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}

struct GiCore8MetaConfig {
  limits: vec4u,
  offsets0: vec4u,
  offsets1: vec4u,
  counts: vec4u,
  offsets2: vec4u,
  ${withWpo ? "offsets3: vec4u," : ""}
}

@group(1) @binding(1) var<storage, read> shi_core_meta: array<u32>;
@group(1) @binding(2) var<uniform> shi_core_cfg: GiCore8MetaConfig;

fn shi_phys_to_ord(physSlot: u32) -> u32 {
  if (physSlot >= shi_core_cfg.offsets2.y) {
    return 0xffffffffu;
  }
  return shi_core_meta[shi_core_cfg.offsets2.x + physSlot];
}

fn shi_optics_count() -> u32 {
  return shi_core_cfg.counts.y;
}

fn shi_load_optics(slot: u32) -> GiCwbvh8ShadowOptics {
  let b = shi_core_cfg.offsets1.x + slot * 12u;
  return GiCwbvh8ShadowOptics(
    vec4f(
      bitcast<f32>(shi_core_meta[b]),
      bitcast<f32>(shi_core_meta[b + 1u]),
      bitcast<f32>(shi_core_meta[b + 2u]),
      bitcast<f32>(shi_core_meta[b + 3u])
    ),
    vec4u(
      shi_core_meta[b + 4u],
      shi_core_meta[b + 5u],
      shi_core_meta[b + 6u],
      shi_core_meta[b + 7u]
    ),
    vec4u(
      shi_core_meta[b + 8u],
      shi_core_meta[b + 9u],
      shi_core_meta[b + 10u],
      shi_core_meta[b + 11u]
    )
  );
}

struct SolidGlassPunctualLight {
  pos_range: vec4f,
  color_type: vec4f,
  dir_cos_outer: vec4f,
  spot_shadow: vec4f,
}

struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u,
  punctual: array<SolidGlassPunctualLight, ${SOLID_GLASS_MAX_PUNCTUAL_LIGHTS}>,
  prev_view_proj: mat4x4f,
  slice_origin_counts: vec4u,
}

${SOLID_GLASS_ENV_CUBE_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_gbuf: texture_2d<u32>;
@group(0) @binding(2) var glass_depth: texture_depth_2d;
@group(0) @binding(3) var opaque_depth: texture_depth_2d;
@group(0) @binding(4) var active_tiles_tex: texture_2d<u32>;
@group(0) @binding(5) var<storage, read_write> trace_records_out: array<vec4u>;
@group(0) @binding(6) var<uniform> env_cube: SolidGlassEnvCube;
@group(0) @binding(7) var<storage, read_write> refl_unsorted: array<vec2u>;
@group(0) @binding(8) var<storage, read_write> refl_state: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> refract_jobs: array<u32>;
@group(0) @binding(10) var<storage, read_write> refract_indirect: array<atomic<u32>>;
@group(0) @binding(11) var depth_hierarchy: texture_2d<f32>;
@group(0) @binding(12) var prev_refl_hist: texture_2d<u32>;
${
  withVsm
    ? `@group(2) @binding(0) var<uniform> vsm_constants: VsmSamplingConstants;
@group(2) @binding(1) var<storage, read> vsm_sampling_descriptors: array<VsmSamplingDescriptor>;
@group(2) @binding(2) var vsm_atlas_depth: texture_depth_2d;

fn fs_sample_vsm_sun(world_pos: vec3f, cam_dist: f32) -> u32 {
  if (vsm_constants.control.x == 0u || vsm_constants.depth_range.w == 0.0) {
    return 0u;
  }
  let lp = (vsm_constants.light_view * vec4f(world_pos, 1.0)).xyz;
  let rz = (vsm_constants.depth_range.y - lp.z) * vsm_constants.depth_range.z;
  if (rz < 0.0 || rz > 1.0) {
    return select(0u, 2u, rz > 1.0);
  }
  let pages = max(1u, vsm_constants.dimensions.x);
  let levels = min(${VSM_MAX_CLIP_LEVELS}u, vsm_constants.control.x);
  let sel = vsm_select_clip(
    cam_dist,
    vsm_constants.clip_origin_extent[0].z,
    vsm_constants.selector.w,
    levels,
    pages
  );
  if (sel == VSM_INVALID_SLOT) {
    return 0u;
  }
  let size = vsm_constants.dimensions.y;
  let border = vsm_constants.dimensions.z;
  let stride = size + 2u * border;
  let res = f32(pages * size);
  let max_desc = arrayLength(&vsm_sampling_descriptors);
  for (var try_i = 0u; try_i < 5u; try_i++) {
    let lvl = select(
      min(sel + try_i, levels - 1u),
      select(min(sel + 1u, levels - 1u), levels - 1u, try_i == 4u),
      try_i >= 3u
    );
    let mip = select(0u, 5u, try_i >= 2u);
    let clip = vsm_constants.clip_origin_extent[lvl];
    let wp = vsm_world_page(lp.xy, clip, mip, pages);
    if (!vsm_world_in_window(wp, clip, mip, pages)) {
      continue;
    }
    let idx = vsm_sampling_index(lvl, mip, wp, pages);
    if (idx >= max_desc) {
      continue;
    }
    let d = vsm_sampling_descriptors[idx];
    let empty_pg = (d.reserved & ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u) == ${VSM_SPATIAL_VALID | VSM_SPATIAL_EMPTY_DEPTH}u;
    if (empty_pg || d.status == VSM_QUERY_EMPTY) {
      return 2u;
    }
    if ((mip == 0u && d.status == VSM_QUERY_FINE) || (mip == 5u && d.status == VSM_QUERY_COARSE)) {
      let axis = max(1u, pages >> mip);
      let page_world = clip.z / f32(axis);
      let local_uv = fract(lp.xy / page_world);
      let coord = vec2i(clamp(floor(local_uv * f32(size)), vec2f(0.0), vec2f(f32(size - 1u))));
      let base = vec2i(vec2u(d.slot_x, d.slot_y) * stride + vec2u(border));
      let stored = textureLoad(vsm_atlas_depth, base + coord, 0);
      let texel = (clip.z / res) * exp2(f32(mip));
      let bias = max(max(vsm_constants.filter_params.y, 2.0) * texel, 0.025) * vsm_constants.depth_range.z;
      return select(2u, 1u, stored > rz + bias);
    }
  }
  return 0u;
}`
    : ""
}

fn fs_encode_rz12(rz: f32) -> u32 {
  let l = clamp((log2(max(rz, 1.5258789e-5)) + 16.0) * (4095.0 / 16.0), 0.0, 4095.0);
  return u32(round(l)) & 0xfffu;
}

fn fs_ray_hits_aabb(ro: vec3f, rd: vec3f, bmin: vec3f, bmax: vec3f, t_min: f32, t_max: f32) -> bool {
  let safe_d = select(rd, select(vec3f(1.0e-12), vec3f(-1.0e-12), rd < vec3f(0.0)), abs(rd) < vec3f(1.0e-12));
  let inv_d = vec3f(1.0) / safe_d;
  let t0 = (bmin - ro) * inv_d;
  let t1 = (bmax - ro) * inv_d;
  let lo = min(t0, t1);
  let hi = max(t0, t1);
  let t_enter = max(t_min, max(lo.x, max(lo.y, lo.z)));
  let t_exit = min(t_max, min(hi.x, min(hi.y, hi.z)));
  return t_enter <= t_exit;
}

fn fs_ray_misses_other_refr_boxes(p_origin: vec3f, ray_o: vec3f, ray_d: vec3f, t_max: f32) -> bool {
  let total_boxes = env_cube.aux_info.x;
  let packed_boxes = min(env_cube.aux_info.w, ${SOLID_GLASS_MAX_REFR_BOXES}u);
  if (total_boxes == 0u || total_boxes > ${SOLID_GLASS_MAX_REFR_BOXES}u || packed_boxes < total_boxes) {
    return false;
  }
  let downward = ray_d.y < -0.05;
  var self_idx = 0xffffffffu;
  var self_cnt = 0u;
  for (var ei = 0u; ei < packed_boxes; ei++) {
    let b_lo = env_cube.refr_box_min[ei].xyz;
    let b_hi = env_cube.refr_box_max[ei].xyz;
    if (downward && b_lo.y >= p_origin.y - 0.005) {
      continue;
    }
    if (all(p_origin >= b_lo) && all(p_origin <= b_hi)) {
      self_idx = ei;
      self_cnt += 1u;
    }
  }
  if (self_cnt != 1u) {
    return false;
  }
  for (var ei = 0u; ei < packed_boxes; ei++) {
    if (ei == self_idx) {
      continue;
    }
    let b_lo = env_cube.refr_box_min[ei].xyz;
    let b_hi = env_cube.refr_box_max[ei].xyz;
    if (downward && b_lo.y >= p_origin.y - 0.005) {
      continue;
    }
    if (fs_ray_hits_aabb(ray_o, ray_d, b_lo, b_hi, 0.0004, t_max)) {
      return false;
    }
  }
  return true;
}

fn fs_ray_exit_aabb(ro: vec3f, rd: vec3f, bmin: vec3f, bmax: vec3f) -> f32 {
  let safe_d = select(rd, select(vec3f(1.0e-12), vec3f(-1.0e-12), rd < vec3f(0.0)), abs(rd) < vec3f(1.0e-12));
  let inv_d = vec3f(1.0) / safe_d;
  let t0 = (bmin - ro) * inv_d;
  let t1 = (bmax - ro) * inv_d;
  let hi = max(t0, t1);
  return min(hi.x, min(hi.y, hi.z));
}

fn fs_oct_encode(n_in: vec3f) -> u32 {
  let n = normalize(n_in);
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-8);
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  return pack2x16snorm(clamp(p, vec2f(-1.0), vec2f(1.0)));
}

fn fs_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  let l2 = dot(n, n);
  return select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(max(l2, 1.0e-20)), l2 > 1.0e-20);
}

fn fs_pack_rgb9e5(c_in: vec3f) -> u32 {
  let c = clamp(c_in, vec3f(0.0), vec3f(65408.0));
  let max_c = max(c.r, max(c.g, c.b));
  if (max_c < 1.0e-7) {
    return 0u;
  }
  let exp_shared = clamp(i32(floor(log2(max_c))) + 16, 0, 31);
  let denom = exp2(f32(exp_shared - 24));
  let max_m = i32(floor(max_c / denom + 0.5));
  let adj_exp = select(exp_shared, min(exp_shared + 1, 31), max_m == 512);
  let adj_denom = exp2(f32(adj_exp - 24));
  let rm = u32(clamp(i32(floor(c.r / adj_denom + 0.5)), 0, 511));
  let gm = u32(clamp(i32(floor(c.g / adj_denom + 0.5)), 0, 511));
  let bm = u32(clamp(i32(floor(c.b / adj_denom + 0.5)), 0, 511));
  return rm | (gm << 9u) | (bm << 18u) | (u32(adj_exp) << 27u);
}

fn fs_fresnel_exact(cos_i_in: f32, eta_i: f32, eta_t: f32) -> f32 {
  let ci = clamp(abs(cos_i_in), 0.0, 1.0);
  let sin2_i = max(0.0, 1.0 - ci * ci);
  let eta = eta_i / max(eta_t, 1.0e-6);
  let sin2_t = eta * eta * sin2_i;
  if (sin2_t >= 1.0) {
    return 1.0;
  }
  let ct = sqrt(max(0.0, 1.0 - sin2_t));
  let rs = (eta_i * ci - eta_t * ct) / max(eta_i * ci + eta_t * ct, 1.0e-6);
  let rp = (eta_t * ci - eta_i * ct) / max(eta_t * ci + eta_i * ct, 1.0e-6);
  return clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
}

fn fs_reconstruct_world(pixel: vec2u, dims: vec2u, rz: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(dims);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let w4 = params.inv_view_proj * vec4f(ndc, rz, 1.0);
  return w4.xyz / max(w4.w, 1.0e-7);
}

fn fs_refl_bin64(pixel: vec2u, dims: vec2u, d_in: vec3f) -> u32 {
  let sx = min((pixel.x * 4u) / max(dims.x, 1u), 3u);
  let sy = min((pixel.y * 2u) / max(dims.y, 1u), 1u);
  let oct = (select(0u, 1u, d_in.x >= 0.0)) | (select(0u, 2u, d_in.y >= 0.0)) | (select(0u, 4u, d_in.z >= 0.0));
  return (((sy << 2u) | sx) << 3u) | oct;
}

fn fs_try_screen_reflection_hiz(
  p_start: vec3f,
  refl_dir: vec3f,
  dims: vec2u,
  has_hzb: bool,
  root_lo: vec3f,
  root_hi: vec3f,
  has_root: bool
) -> vec3i {
  var prev_t = 0.03;
  var prev_diff = 1.0;
  var has_prev = false;
  var cur_t = 0.05;
  var all_sky = has_hzb && has_root;
  let t_exit_scene = select(1.0e30, max(fs_ray_exit_aabb(p_start, refl_dir, root_lo, root_hi), 0.1), has_root);
  let clip_start = params.view_proj * vec4f(p_start, 1.0);
  let clip_dir = params.view_proj * vec4f(refl_dir, 0.0);
  let sky_mip = select(0u, min(textureNumLevels(depth_hierarchy) - 1u, 1u), has_hzb);
  let hdims = select(vec2i(1), vec2i(textureDimensions(depth_hierarchy, i32(sky_mip))), has_hzb);
  for (var s = 0u; s < 32u; s++) {
    let clip = clip_start + clip_dir * cur_t;
    if (clip.w <= 1.0e-4) {
      all_sky = false;
      break;
    }
    let ndc = clip.xy / clip.w;
    let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    let ray_rz = clip.z / clip.w;
    if (any(uv < vec2f(0.004)) || any(uv > vec2f(0.996)) || ray_rz <= 0.0 || ray_rz > 1.0) {
      all_sky = false;
      break;
    }
    let spx = clamp(vec2i(uv * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
    let s_rz = textureLoad(opaque_depth, spx, 0);
    if (s_rz > 0.0 && s_rz <= 1.0) {
      all_sky = false;
      let diff = ray_rz - s_rz;
      if (abs(diff) <= max(s_rz * 0.018, 3.0e-5)) {
        return vec3i(spx.x, spx.y, 1);
      }
      if (has_prev && prev_diff > 0.0 && diff <= 0.0 && (-diff) <= max(s_rz * 0.45, 0.010)) {
        var lo_t = prev_t;
        var hi_t = cur_t;
        var best_spx = vec2i(-1, -1);
        for (var bi = 0u; bi < 3u; bi++) {
          let mid_t = 0.5 * (lo_t + hi_t);
          let clip_m = clip_start + clip_dir * mid_t;
          if (clip_m.w <= 1.0e-4) { break; }
          let ndc_m = clip_m.xy / clip_m.w;
          let uv_m = vec2f(ndc_m.x * 0.5 + 0.5, 0.5 - ndc_m.y * 0.5);
          let rz_m = clip_m.z / clip_m.w;
          if (any(uv_m < vec2f(0.003)) || any(uv_m > vec2f(0.997))) { break; }
          let spx_m = clamp(vec2i(uv_m * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
          let srz_m = textureLoad(opaque_depth, spx_m, 0);
          if (srz_m > 0.0) {
            if (abs(rz_m - srz_m) <= max(srz_m * 0.032, 6.0e-5)) {
              best_spx = spx_m;
            }
            if (rz_m > srz_m) { lo_t = mid_t; } else { hi_t = mid_t; }
          }
        }
        if (best_spx.x >= 0) {
          return vec3i(best_spx.x, best_spx.y, 1);
        }
        let alpha = clamp(prev_diff / max(prev_diff - diff, 1.0e-6), 0.0, 1.0);
        let t_hit = mix(prev_t, cur_t, alpha);
        let clip_h = clip_start + clip_dir * t_hit;
        if (clip_h.w > 1.0e-4) {
          let ndc_h = clip_h.xy / clip_h.w;
          let uv_h = vec2f(ndc_h.x * 0.5 + 0.5, 0.5 - ndc_h.y * 0.5);
          let rz_h = clip_h.z / clip_h.w;
          if (all(uv_h >= vec2f(0.003)) && all(uv_h <= vec2f(0.997))) {
            let spx_h = clamp(vec2i(uv_h * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
            let srz_h = textureLoad(opaque_depth, spx_h, 0);
            if (srz_h > 0.0 && abs(rz_h - srz_h) <= max(srz_h * 0.032, 6.0e-5)) {
              return vec3i(spx_h.x, spx_h.y, 1);
            }
          }
        }
      }
      prev_t = cur_t;
      prev_diff = diff;
      has_prev = true;
    } else if (all_sky) {
      let hpx = clamp(vec2i(uv * vec2f(hdims)), vec2i(0), hdims - vec2i(1));
      let hzb_max_rz = textureLoad(depth_hierarchy, hpx, i32(sky_mip)).y;
      if (hzb_max_rz <= 0.0) {
        if (cur_t >= t_exit_scene) {
          return vec3i(0, 0, 2);
        }
        cur_t = cur_t * 1.24 + 0.04;
        continue;
      }
      all_sky = false;
    }
    cur_t = cur_t * 1.18 + 0.03;
  }
  return vec3i(-1, -1, 0);
}

fn fs_try_screen_refraction(p_start: vec3f, ray_dir: vec3f, dims: vec2u) -> vec2f {
  let clip0 = params.view_proj * vec4f(p_start, 1.0);
  if (clip0.w <= 1.0e-4) {
    return vec2f(-1.0, 0.0);
  }
  let ndc0 = clip0.xy / clip0.w;
  let uv0 = vec2f(ndc0.x * 0.5 + 0.5, 0.5 - ndc0.y * 0.5);
  var prev_t = 0.0;
  var prev_ray_rz = clip0.z / clip0.w;
  var prev_diff = 1.0;
  var has_prev = false;
  if (all(uv0 >= vec2f(0.003)) && all(uv0 <= vec2f(0.997)) && prev_ray_rz > 0.0 && prev_ray_rz <= 1.0) {
    let spx0 = clamp(vec2i(uv0 * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
    let s_rz0 = textureLoad(opaque_depth, spx0, 0);
    if (s_rz0 > 0.0 && s_rz0 <= 1.0 && prev_ray_rz > s_rz0) {
      prev_diff = prev_ray_rz - s_rz0;
      has_prev = true;
    }
  }
  let clip_dir = params.view_proj * vec4f(ray_dir, 0.0);
  var cur_t = 0.02;
  for (var s = 0u; s < 24u; s++) {
    let clip = clip0 + clip_dir * cur_t;
    if (clip.w <= 1.0e-4) {
      break;
    }
    let ndc = clip.xy / clip.w;
    let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    let ray_rz = clip.z / clip.w;
    if (any(uv < vec2f(0.004)) || any(uv > vec2f(0.996)) || ray_rz <= 0.0 || ray_rz > 1.0) {
      break;
    }
    let spx = clamp(vec2i(uv * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
    let s_rz = textureLoad(opaque_depth, spx, 0);
    if (s_rz > 0.0 && s_rz <= 1.0) {
      let diff = ray_rz - s_rz;
      if (diff <= 0.0) {
        if (!has_prev || prev_diff <= 0.0 || prev_ray_rz < s_rz - 1.0e-5 || (-diff) > max(s_rz * 0.55, 0.012)) {
          return vec2f(-1.0, 0.0);
        }
        var lo_t = prev_t;
        var hi_t = cur_t;
        var hit_t = mix(prev_t, cur_t, clamp(prev_diff / max(prev_diff - diff, 1.0e-6), 0.0, 1.0));
        for (var bi = 0u; bi < 2u; bi++) {
          let mid_t = 0.5 * (lo_t + hi_t);
          let clip_m = clip0 + clip_dir * mid_t;
          if (clip_m.w <= 1.0e-4) { break; }
          let ndc_m = clip_m.xy / clip_m.w;
          let uv_m = vec2f(ndc_m.x * 0.5 + 0.5, 0.5 - ndc_m.y * 0.5);
          let rz_m = clip_m.z / clip_m.w;
          if (any(uv_m < vec2f(0.003)) || any(uv_m > vec2f(0.997))) { break; }
          let spx_m = clamp(vec2i(uv_m * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
          let srz_m = textureLoad(opaque_depth, spx_m, 0);
          if (srz_m > 0.0) {
            if (rz_m > srz_m) { lo_t = mid_t; } else { hi_t = mid_t; }
            hit_t = 0.5 * (lo_t + hi_t);
          }
        }
        let clip_h = clip0 + clip_dir * hit_t;
        if (clip_h.w > 1.0e-4) {
          let ndc_h = clip_h.xy / clip_h.w;
          let uv_h = vec2f(ndc_h.x * 0.5 + 0.5, 0.5 - ndc_h.y * 0.5);
          let rz_h = clip_h.z / clip_h.w;
          if (all(uv_h >= vec2f(0.003)) && all(uv_h <= vec2f(0.997))) {
            let spx_h = clamp(vec2i(uv_h * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
            let srz_h = textureLoad(opaque_depth, spx_h, 0);
            if (
              srz_h > 0.0 &&
              abs(rz_h - srz_h) <= max(srz_h * 0.028, 6.0e-5) &&
              abs(srz_h - s_rz) <= max(s_rz * 0.14, 0.0025)
            ) {
              let packed = 0x80000000u | ((u32(spx_h.y) & 0x3fffu) << 15u) | (u32(spx_h.x) & 0x7fffu);
              return vec2f(bitcast<f32>(packed), max(hit_t, 0.005));
            }
          }
        }
        return vec2f(-1.0, 0.0);
      }
      prev_t = cur_t;
      prev_ray_rz = ray_rz;
      prev_diff = diff;
      has_prev = true;
    }
    cur_t = cur_t * 1.28 + 0.025;
  }
  return vec2f(-1.0, 0.0);
}

var<workgroup> wg_quad_leader: array<atomic<u32>, 16>;
var<workgroup> wg_quad_share_mask: array<atomic<u32>, 16>;
var<workgroup> wg_quad_partner_mask: array<atomic<u32>, 16>;
var<workgroup> wg_refr_leader: array<atomic<u32>, 16>;
var<workgroup> wg_refr_share_mask: array<atomic<u32>, 16>;
var<workgroup> wg_refr_partner_mask: array<atomic<u32>, 16>;
var<workgroup> wg_quad_n1: array<vec3f, 64>;
var<workgroup> wg_cb_pos: array<vec3f, 64>;
var<workgroup> wg_cb_ord: array<u32, 64>;
var<workgroup> wg_cb_mat: array<u32, 64>;
var<workgroup> wg_cb_z: array<f32, 64>;
var<workgroup> wg_cb_refl_req: array<u32, 64>;
var<workgroup> wg_cb_pair_mask: array<atomic<u32>, 64>;
var<workgroup> wg_cb_allow_share: array<u32, 64>;
var<workgroup> wg_cb_partner_skip: array<u32, 64>;
var<workgroup> wg_cb_th: array<u32, 64>;
var<workgroup> wg_cb_refl_code: array<u32, 64>;
var<workgroup> wg_cb_refl_hist: array<vec2u, 64>;
var<workgroup> wg_ssr_leader: array<atomic<u32>, 16>;
var<workgroup> wg_ssr_code: array<u32, 16>;
var<workgroup> wg_root_lo: vec3f;
var<workgroup> wg_root_hi: vec3f;
var<workgroup> wg_has_root: u32;
var<workgroup> wg_refr_cnt: atomic<u32>;
var<workgroup> wg_refr_base: u32;

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (lid < 16u) {
    atomicStore(&wg_quad_leader[lid], 64u);
    atomicStore(&wg_quad_share_mask[lid], 0u);
    atomicStore(&wg_quad_partner_mask[lid], 0u);
    atomicStore(&wg_refr_leader[lid], 64u);
    atomicStore(&wg_refr_share_mask[lid], 0u);
    atomicStore(&wg_refr_partner_mask[lid], 0u);
    atomicStore(&wg_ssr_leader[lid], 64u);
    wg_ssr_code[lid] = GLASS_UNTRACED;
  }
  if (lid == 0u) {
    atomicStore(&wg_refr_cnt, 0u);
    wg_refr_base = 0u;
    let tb = shi_core_cfg.offsets0.x + 8u;
    let mlen = arrayLength(&shi_core_meta);
    if (shi_core_cfg.limits.w > 0u && tb + 7u < mlen) {
      let lo = vec3f(bitcast<f32>(shi_core_meta[tb]), bitcast<f32>(shi_core_meta[tb + 1u]), bitcast<f32>(shi_core_meta[tb + 2u]));
      let hi = vec3f(bitcast<f32>(shi_core_meta[tb + 4u]), bitcast<f32>(shi_core_meta[tb + 5u]), bitcast<f32>(shi_core_meta[tb + 6u]));
      if (all(lo <= hi) && all(abs(lo) < vec3f(1.0e20)) && all(abs(hi) < vec3f(1.0e20))) {
        wg_root_lo = lo;
        wg_root_hi = hi;
        wg_has_root = 1u;
      } else {
        wg_root_lo = vec3f(0.0);
        wg_root_hi = vec3f(0.0);
        wg_has_root = 0u;
      }
    } else {
      wg_root_lo = vec3f(0.0);
      wg_root_hi = vec3f(0.0);
      wg_has_root = 0u;
    }
  }
  wg_quad_n1[lid] = vec3f(0.0, 1.0, 0.0);
  wg_cb_pos[lid] = vec3f(0.0);
  wg_cb_ord[lid] = 0xffffffffu;
  wg_cb_mat[lid] = 0xffffffffu;
  wg_cb_z[lid] = 0.0;
  wg_cb_refl_req[lid] = 0u;
  atomicStore(&wg_cb_pair_mask[lid], 0u);
  wg_cb_allow_share[lid] = 0u;
  wg_cb_partner_skip[lid] = 0u;
  wg_cb_th[lid] = 0u;
  wg_cb_refl_code[lid] = GLASS_UNTRACED;
  wg_cb_refl_hist[lid] = vec2u(0u);
  workgroupBarrier();

  let has_root_aabb = workgroupUniformLoad(&wg_has_root) != 0u;
  let root_lo_wg = wg_root_lo;
  let root_hi_wg = wg_root_hi;
  let aux_flags = env_cube.aux_info.y;
  let static_cam = (aux_flags & 1u) != 0u;
  let refl_hist_valid = (aux_flags & 2u) != 0u;
  let has_hzb = (aux_flags & 4u) != 0u;
  let has_vsm_aux = (aux_flags & 8u) != 0u;
  let prev_epoch = (env_cube.aux_info.z >> 4u) & 15u;
  let frame_mod4 = (env_cube.aux_info.z >> 8u) & 3u;

  let cb_frame = (params.slice_origin_counts.w >> 1u) & 1u;
  let is_cb_half = (lid < 32u);
  let sub = lid & 31u;
  let ly = sub >> 2u;
  let pair_x = sub & 3u;
  let lx = (pair_x << 1u) | ((ly ^ cb_frame ^ select(1u, 0u, is_cb_half)) & 1u);
  let local_xy = vec2u(lx, ly);
  let pixel_lane = (ly << 3u) | lx;
  let tile_index = wg_id.x;
  let lane = tile_index * 64u + pixel_lane;
  let rec_base = lane * GLASS_RECORD_VEC4S;
  let rec_in_bounds = rec_base + GLASS_RECORD_VEC4S <= glass_trace_record_limit();
  let previousExactDirection = select(0xffffffffu, glass_delta_direction_index(rec_base), rec_in_bounds);
  if (previousExactDirection != 0xffffffffu) {
    trace_records_out[previousExactDirection] = vec4u(0u);
  }
  let dims = params.dims_flags.xy;
  let room_v_sky = env_cube.sky_meta.x;
  let packed_tile = textureLoad(active_tiles_tex, vec2i(i32(tile_index & 255u), i32(tile_index >> 8u)), 0).x;
  let tile8_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let pixel = tile8_xy * 8u + local_xy;
  let quad_id = ((local_xy.y >> 1u) << 2u) | (local_xy.x >> 1u);
  let in_bounds = rec_in_bounds && all(pixel < dims);
  let g_rz = select(0.0, textureLoad(glass_depth, vec2i(pixel), 0), in_bounds);
  let active_px = in_bounds && (g_rz > 0.0 && g_rz <= 1.0);

  var ray_o = vec3f(0.0);
  var ray_d = vec3f(0.0, 0.0, -1.0);
  var p_entry_saved = vec3f(0.0);
  var ng1_saved = vec3f(0.0, 1.0, 0.0);
  var th_rgb9e5 = 0u;
  var refl_code = GLASS_UNTRACED;
  var my_prev_hist = vec2u(0u);
  var primary_ordinal = 0xffffffffu;
  var mat_slot0 = 0u;
  var entry_n_oct = 0u;
  var state_bits = 0u;
  var primary_flags = 0u;
  var final_code = GLASS_UNRESOLVED;
  var my_n1 = vec3f(0.0, 1.0, 0.0);
  var my_refl_dir = vec3f(0.0, 1.0, 0.0);
  var my_rough = 1.0;
  var my_r_front = 1.0;
  var my_delta_glass = false;
  var want_ssr_check = false;
  var want_quad_share = false;
  var want_compact_refl = false;

  if (active_px) {
    let g0 = textureLoad(glass_gbuf, vec2i(pixel), 0);
    mat_slot0 = g0.w & 0xffffu;
    primary_ordinal = shi_phys_to_ord(g0.w >> 16u);
    let n_sh = fs_oct_decode(unpack2x16snorm(g0.x));
    let n_geom = fs_oct_decode(unpack2x16snorm(g0.y));
    let br = unpack4x8unorm(g0.z);
    let base_col = br.rgb * br.rgb;
    let delta_glass = br.a == 0.0;
    my_delta_glass = delta_glass;
    let rough = select(clamp(br.a * br.a, 0.002, 1.0), 0.0, delta_glass);
    my_rough = rough;

    let p_entry = fs_reconstruct_world(pixel, dims, g_rz);
    p_entry_saved = p_entry;
    var v_dir = normalize(params.camera_pos_exposure.xyz - p_entry);
    if (delta_glass) {
      v_dir = glass_source_primary_wo(p_entry, pixel, dims, params.inv_view_proj, params.view_proj, params.camera_pos_exposure.xyz);
    }
    let n1 = select(n_sh, -n_sh, dot(n_sh, v_dir) < 0.0);
    let ng1 = select(n_geom, -n_geom, dot(n_geom, v_dir) < 0.0);
    my_n1 = n1;
    ng1_saved = ng1;
    wg_quad_n1[pixel_lane] = n1;
    wg_cb_pos[pixel_lane] = p_entry;
    wg_cb_ord[pixel_lane] = primary_ordinal;
    wg_cb_mat[pixel_lane] = mat_slot0;
    wg_cb_z[pixel_lane] = g_rz;

    var ior = 1.5;
    var raw_slab = 0.0;
    var transmission = 1.0;
    var has_disp0 = false;
    if (mat_slot0 < shi_optics_count()) {
      let opt = shi_load_optics(mat_slot0);
      ior = max(opt.sigmaAIor.w, 1.0);
      raw_slab = max(bitcast<f32>(opt.optMeta.x), 0.0);
      has_disp0 = raw_slab > 1.0e-5 && clamp(bitcast<f32>(opt.optMeta.z), 0.0, 2.0) > 1.0e-4;
      let tr_raw = bitcast<f32>(opt.optMeta.w);
      if (tr_raw > 0.0) {
        transmission = clamp(tr_raw, 0.0, 1.0);
      }
    }

    let cos_i1 = clamp(dot(v_dir, n1), 0.0, 1.0);
    let source_front = dot(n_geom, v_dir) >= 0.0;
    let eta_i = select(ior, 1.0, !delta_glass || source_front);
    let eta_t = select(1.0, ior, !delta_glass || source_front);
    let f1 = fs_fresnel_exact(cos_i1, eta_i, eta_t);
    let thin0 = !delta_glass && raw_slab <= 1.0e-5;
    let open_delta_sheet = delta_glass && raw_slab <= 1.0e-5;
    let is_thin_plane0 = thin0;
    my_r_front = select(f1, (2.0 * f1) / max(1.0 + f1, 1.0e-4), is_thin_plane0);

    if ((params.dims_flags.z & 1u) != 0u && (params.dims_flags.z & 16u) == 0u && rough < 0.28 && (delta_glass || my_r_front >= 0.008)) {
      let refl_dir = reflect(-v_dir, n1);
      my_refl_dir = refl_dir;
      if (delta_glass && dot(ng1, refl_dir) < 0.0) {
        refl_code = GLASS_BLOCKED;
      } else {
        // Static-camera 8x8 tile-coherent temporal reflection history BEFORE SSR:
        // 75% of active 8x8 tiles unanimously reuse prev_refl_hist (0 SSR & 0 CWBVH-8 warps in held tiles!).
        var reused_static_hist = false;
        if (!delta_glass && static_cam && refl_hist_valid && prev_epoch != 0u) {
          let tile_phase = (tile8_xy.x & 1u) | ((tile8_xy.y & 1u) << 1u);
          if (tile_phase != frame_mod4) {
            let prev_h = textureLoad(prev_refl_hist, vec2i(pixel), 0).xy;
            let h_epoch = prev_h.y >> 28u;
            let h_ht_bits = prev_h.y & 0xffffu;
            let h_rz12 = (prev_h.y >> 16u) & 0xfffu;
            let exp_rz12 = fs_encode_rz12(g_rz);
            if (h_epoch == prev_epoch && h_ht_bits != 0u && abs(i32(h_rz12) - i32(exp_rz12)) <= 10) {
              refl_code = GLASS_HISTORY_REUSE;
              my_prev_hist = prev_h;
              reused_static_hist = true;
            }
          }
        }
        if (!reused_static_hist) {
          want_ssr_check = true;
          if (!delta_glass) {
            atomicMin(&wg_ssr_leader[quad_id], pixel_lane);
          }
        }
      }
    }

    var need_exact_sun = false;
    var resolved_sun_bits = 0u;
    if (transmission < 0.995 && (!is_thin_plane0 || transmission < 0.90) && params.sun_dir_active.w > 0.5 && room_v_sky > 0.2) {
      let sun_dir_w = normalize(params.sun_dir_active.xyz);
      if (dot(n1, sun_dir_w) > 1.0e-3) {
        let no_shv = (params.dims_flags.z & 4u) == 0u;
        if (no_shv || transmission < 0.85 || rough >= 0.15 || dot(n1, normalize(v_dir + sun_dir_w)) > 0.85) {
          ${
            withVsm
              ? `if (has_vsm_aux) {
            let vsm_vis = fs_sample_vsm_sun(p_entry + ng1 * 0.04, length(p_entry - params.camera_pos_exposure.xyz));
            if (vsm_vis != 0u) {
              resolved_sun_bits = vsm_vis << 4u;
            } else {
              need_exact_sun = true;
            }
          } else {
            need_exact_sun = true;
          }`
              : `need_exact_sun = true;`
          }
        }
      }
    }

    entry_n_oct = fs_oct_encode(n1);
    if (thin0) {
      let t_sheet0 = (1.0 - f1) / max(1.0 + f1, 1.0e-4);
      th_rgb9e5 = fs_pack_rgb9e5(base_col * (transmission * t_sheet0));
      ray_o = p_entry - ng1 * 0.0004;
      ray_d = -v_dir;
    } else {
      th_rgb9e5 = fs_pack_rgb9e5(base_col * (transmission * (1.0 - f1)));
      let refr0 = refract(-v_dir, n1, eta_i / eta_t);
      ray_d = select(normalize(refr0), -v_dir, dot(refr0, refr0) < 1.0e-8);
      if (delta_glass && dot(ng1, refr0) >= 0.0) {
        th_rgb9e5 = 0u;
      }
      ray_o = p_entry - ng1 * 0.0006;
    }

    let tile8x4_bit = 1u << ((min((pixel.y * 4u) / max(dims.y, 1u), 3u) << 3u) | min((pixel.x * 8u) / max(dims.x, 1u), 7u));
    let col_nested = (params.slice_origin_counts.z & tile8x4_bit) != 0u;
    let multi_refr = (params.dims_flags.z & 1024u) != 0u;
    let is_zero_slab0 = is_thin_plane0 || open_delta_sheet;
    let can_multi = (params.dims_flags.z & 32u) == 0u && select(col_nested || multi_refr, col_nested, is_zero_slab0);
    let has_fast_hit_light = (params.dims_flags.z & (4u | 64u)) != 0u;
    let has_sun_sh = params.sun_dir_active.w > 0.5 && room_v_sky > 0.15;
    let has_punc0_sh = glass_first_shadow_punctual() != 0xffffffffu;
    let track_hit_sun = !is_zero_slab0 && !has_fast_hit_light && transmission >= 0.995 && (has_sun_sh || has_punc0_sh);
    let allow_screen_refract = (params.dims_flags.z & 16u) == 0u;
    primary_flags =
      select(0u, 1u, is_thin_plane0) |
      select(0u, 2u, has_disp0) |
      select(0u, 4u, can_multi) |
      resolved_sun_bits |
      select(0u, 64u, track_hit_sun) |
      select(0u, 256u | 512u, delta_glass) |
      select(0u, 1024u, col_nested) |
      select(0u, 2048u, allow_screen_refract) |
      select(0u, 4096u, is_zero_slab0);

    state_bits =
      (1u << 22u) |
      select(0u, 1u << 28u, !is_thin_plane0 && !open_delta_sheet && (!delta_glass || source_front)) |
      select(0u, 1u << 31u, need_exact_sun);
    if (delta_glass && th_rgb9e5 == 0u) {
      final_code = GLASS_BLOCKED;
    }
    wg_cb_th[pixel_lane] = th_rgb9e5;
    if ((primary_flags & (64u | 256u)) == 0u && final_code != GLASS_BLOCKED) {
      atomicMin(&wg_refr_leader[quad_id], pixel_lane);
    }
    if (is_cb_half && (primary_flags & (2u | 64u)) == 0u && final_code != GLASS_BLOCKED) {
      wg_cb_allow_share[pixel_lane] = 1u;
    }
  }
  workgroupBarrier();

  // Stage 1B: Pre-SSR 2x2 flat-quad decimation + Hi-Z SSR + open-sky certificate + temporal 1/4-rate world refl.
  var my_ssr_can_inherit = false;
  var ssr_ldr = 64u;
  if (active_px && want_ssr_check && !my_delta_glass) {
    ssr_ldr = atomicLoad(&wg_ssr_leader[quad_id]);
    if (
      ssr_ldr != pixel_lane &&
      ssr_ldr < 64u &&
      wg_cb_ord[ssr_ldr] == primary_ordinal &&
      wg_cb_mat[ssr_ldr] == mat_slot0 &&
      abs(g_rz - wg_cb_z[ssr_ldr]) <= g_rz * 0.012 &&
      dot(my_n1, wg_quad_n1[ssr_ldr]) > 0.992
    ) {
      my_ssr_can_inherit = true;
    }
  }
  var need_world_refl = false;
  if (active_px && want_ssr_check && !my_ssr_can_inherit) {
    let refl_origin = p_entry_saved + ng1_saved * 0.004;
    let ssr_res = fs_try_screen_reflection_hiz(refl_origin, my_refl_dir, dims, has_hzb, root_lo_wg, root_hi_wg, has_root_aabb);
    if (ssr_res.z == 1) {
      refl_code = 0x80000000u | ((u32(ssr_res.y) & 0x3fffu) << 15u) | (u32(ssr_res.x) & 0x7fffu);
    } else if (ssr_res.z == 2) {
      refl_code = GLASS_ESCAPED;
    } else if (my_delta_glass || (my_rough < 0.24 && my_r_front >= 0.012)) {
      need_world_refl = true;
    }
    if (!my_delta_glass && ssr_ldr == pixel_lane) {
      wg_ssr_code[quad_id] = refl_code;
    }
  }
  workgroupBarrier();

  if (active_px && my_ssr_can_inherit) {
    let lcode = wg_ssr_code[quad_id];
    if (lcode == GLASS_ESCAPED) {
      refl_code = GLASS_ESCAPED;
    } else if (glass_screen_result(lcode)) {
      let l_lx = i32(ssr_ldr & 7u);
      let l_ly = i32(ssr_ldr >> 3u);
      let dxy = vec2i(i32(local_xy.x) - l_lx, i32(local_xy.y) - l_ly);
      let sx = i32(lcode & 0x7fffu);
      let sy = i32((lcode >> 15u) & 0x3fffu);
      let spx_s = clamp(vec2i(sx, sy) + dxy, vec2i(0), vec2i(dims) - vec2i(1));
      let s_ok = textureLoad(opaque_depth, spx_s, 0) > 0.0;
      let fpx = select(vec2i(sx, sy), spx_s, s_ok);
      refl_code = 0x80000000u | ((u32(fpx.y) & 0x3fffu) << 15u) | (u32(fpx.x) & 0x7fffu);
    } else if (my_rough < 0.24 && my_r_front >= 0.012) {
      need_world_refl = true;
    }
  }

  // Moving-camera persistent temporal glass reflection history (1/2-rate 4x2 super-quad after SSR, 100% on disocclusion).
  if (active_px && need_world_refl && !my_delta_glass && !static_cam && refl_hist_valid && prev_epoch != 0u) {
    let trace_now = (((pixel.x >> 2u) ^ (pixel.y >> 1u)) & 1u) == (frame_mod4 & 1u);
    if (!trace_now) {
      let pclip = params.prev_view_proj * vec4f(p_entry_saved, 1.0);
      if (pclip.w > 1.0e-5) {
        let puv = vec2f(pclip.x / pclip.w * 0.5 + 0.5, 0.5 - pclip.y / pclip.w * 0.5);
        let exp_rz = pclip.z / pclip.w;
        if (all(puv >= vec2f(0.002)) && all(puv <= vec2f(0.998)) && exp_rz > 0.0 && exp_rz <= 1.0) {
          let hist_px = clamp(vec2i(puv * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
          let prev_h = textureLoad(prev_refl_hist, hist_px, 0).xy;
          let h_epoch = prev_h.y >> 28u;
          let h_ht_bits = prev_h.y & 0xffffu;
          let h_rz12 = (prev_h.y >> 16u) & 0xfffu;
          let exp_rz12 = fs_encode_rz12(exp_rz);
          if (h_epoch == prev_epoch && h_ht_bits != 0u && abs(i32(h_rz12) - i32(exp_rz12)) <= 10) {
            need_world_refl = false;
            refl_code = GLASS_HISTORY_REUSE;
            my_prev_hist = prev_h;
          }
        }
      }
    }
  }

  if (active_px) {
    want_compact_refl = need_world_refl;
    wg_cb_refl_req[pixel_lane] = select(0u, 1u, need_world_refl);
    if (need_world_refl && !my_delta_glass) {
      want_quad_share = true;
      atomicMin(&wg_quad_leader[quad_id], pixel_lane);
    }
    wg_cb_refl_code[pixel_lane] = refl_code;
    wg_cb_refl_hist[pixel_lane] = my_prev_hist;
  }
  workgroupBarrier();

  let qbit = ((local_xy.y & 1u) << 1u) | (local_xy.x & 1u);
  let partner_lane = pixel_lane ^ 1u;
  let qx = local_xy.x >> 1u;
  let qy = local_xy.y >> 1u;
  let quad_cb_active = ((qx ^ qy ^ cb_frame) & 1u) == 0u;
  var my_can_quad_refr_skip = false;
  var is_refr_quad_leader = false;
  var rl = 64u;
  if (active_px && (primary_flags & (64u | 256u)) == 0u && final_code != GLASS_BLOCKED) {
    rl = atomicLoad(&wg_refr_leader[quad_id]);
    let refr_partner_quad = quad_id ^ 1u;
    let p_rl = atomicLoad(&wg_refr_leader[refr_partner_quad]);
    let cam_dist_p = length(p_entry_saved - params.camera_pos_exposure.xyz);
    let plane_tol_p = max(0.012, cam_dist_p * 0.003);
    let partner_coplanar =
      p_rl < 64u &&
      (abs(g_rz - wg_cb_z[p_rl]) <= g_rz * 0.008 ||
        abs(dot(p_entry_saved - wg_cb_pos[p_rl], wg_quad_n1[p_rl])) <= plane_tol_p);
    let can_partner_refr_delegate =
      !quad_cb_active &&
      (primary_flags & 2u) == 0u &&
      partner_coplanar &&
      wg_cb_ord[p_rl] == primary_ordinal &&
      wg_cb_mat[p_rl] == mat_slot0 &&
      ((primary_flags & 1u) != 0u || dot(my_n1, wg_quad_n1[p_rl]) > 0.9985);
    if (can_partner_refr_delegate) {
      my_can_quad_refr_skip = true;
      atomicOr(&wg_refr_partner_mask[refr_partner_quad], 1u << qbit);
    } else if (rl == pixel_lane) {
      is_refr_quad_leader = true;
    } else if (
      rl < 64u &&
      wg_cb_ord[rl] == primary_ordinal &&
      wg_cb_mat[rl] == mat_slot0 &&
      (abs(g_rz - wg_cb_z[rl]) <= g_rz * select(select(0.015, 0.025, partner_lane == rl), 0.01, (primary_flags & 2u) != 0u) ||
        abs(dot(p_entry_saved - wg_cb_pos[rl], wg_quad_n1[rl])) <= plane_tol_p) &&
      ((primary_flags & 1u) != 0u || dot(my_n1, wg_quad_n1[rl]) > select(select(0.996, 0.96, partner_lane == rl), 0.9985, (primary_flags & 2u) != 0u))
    ) {
      my_can_quad_refr_skip = true;
      atomicOr(&wg_refr_share_mask[quad_id], 1u << qbit);
    }
  }
  var cb_partner_match = false;
  if (active_px && !is_cb_half) {
    let pz = wg_cb_z[partner_lane];
    if (
      pz > 0.0 &&
      wg_cb_ord[partner_lane] == primary_ordinal &&
      wg_cb_mat[partner_lane] == mat_slot0 &&
      abs(g_rz - pz) <= g_rz * 0.025 &&
      dot(my_n1, wg_quad_n1[partner_lane]) > 0.96
    ) {
      cb_partner_match = true;
    }
  }
  let my_can_cb_skip =
    (primary_flags & 256u) != 0u &&
    cb_partner_match &&
    wg_cb_allow_share[partner_lane] != 0u &&
    (primary_flags & (2u | 64u)) == 0u &&
    final_code != GLASS_BLOCKED;
  if (my_can_cb_skip) {
    wg_cb_partner_skip[partner_lane] = 1u;
  }

  var emit_leader = false;
  var emit_unshared = false;
  var emit_cb_pair = false;
  if (active_px && want_compact_refl) {
    if (want_quad_share) {
      let leader = atomicLoad(&wg_quad_leader[quad_id]);
      let share_n_tol = 0.96;
      let matches_own_leader = leader == pixel_lane || (leader < 64u && dot(my_n1, wg_quad_n1[leader]) > share_n_tol);
      if (matches_own_leader) {
        let partner_quad = quad_id ^ 1u;
        let p_leader = atomicLoad(&wg_quad_leader[partner_quad]);
        let quad_delegated =
          !quad_cb_active &&
          p_leader < 64u &&
          wg_cb_ord[p_leader] == wg_cb_ord[leader] &&
          wg_cb_mat[p_leader] == wg_cb_mat[leader] &&
          abs(wg_cb_z[leader] - wg_cb_z[p_leader]) <= wg_cb_z[leader] * 0.03 &&
          dot(wg_quad_n1[leader], wg_quad_n1[p_leader]) > share_n_tol;
        if (quad_delegated) {
          atomicOr(&wg_quad_partner_mask[partner_quad], 1u << qbit);
        } else {
          atomicOr(&wg_quad_share_mask[quad_id], 1u << qbit);
          if (leader == pixel_lane) {
            emit_leader = true;
          }
        }
      } else {
        emit_unshared = true;
      }
    } else if (cb_partner_match && wg_cb_refl_req[partner_lane] != 0u) {
      let pqbit = ((local_xy.y & 1u) << 1u) | ((local_xy.x ^ 1u) & 1u);
      atomicOr(&wg_cb_pair_mask[partner_lane], (1u << qbit) | (1u << pqbit));
    } else {
      emit_cb_pair = true;
    }
  }
  workgroupBarrier();

  if (emit_leader || emit_unshared || emit_cb_pair) {
    var smask = 0u;
    var pmask = 0u;
    if (emit_leader) {
      smask = atomicLoad(&wg_quad_share_mask[quad_id]) & 15u;
      if (quad_cb_active) {
        pmask = atomicLoad(&wg_quad_partner_mask[quad_id]) & 15u;
      }
    } else if (emit_cb_pair) {
      smask = atomicLoad(&wg_cb_pair_mask[pixel_lane]) & 15u;
    }
    let bin = fs_refl_bin64(pixel, dims, my_refl_dir);
    let slot = atomicAdd(&refl_state[192u], 1u);
    if (slot < arrayLength(&refl_unsorted)) {
      refl_unsorted[slot] = vec2u(lane, (bin << 8u) | smask | (pmask << 16u));
      atomicAdd(&refl_state[bin], 1u);
    } else {
      state_bits |= (1u << 30u);
    }
  }

  var my_refr_local = 0xffffffffu;
  var my_refr_job = 0u;
  if (rec_in_bounds && !active_px) {
    trace_records_out[rec_base] = vec4u(0u, GLASS_BLOCKED, GLASS_UNTRACED, 0u);
    for (var plane = 1u; plane < GLASS_RECORD_VEC4S; plane++) {
      trace_records_out[rec_base + plane] = vec4u(0u);
    }
  } else if (rec_in_bounds && active_px && !my_can_quad_refr_skip && !my_can_cb_skip) {
  let refr_share_mask = select(0u, atomicLoad(&wg_refr_share_mask[quad_id]) & 15u, is_refr_quad_leader);
  let refr_partner_mask = select(0u, atomicLoad(&wg_refr_partner_mask[quad_id]) & 15u, is_refr_quad_leader && quad_cb_active);
  let partner_piggybacks = (refr_share_mask == 0u) && (refr_partner_mask == 0u) && is_cb_half && (wg_cb_partner_skip[pixel_lane] != 0u);
  let in_medium = (state_bits & (1u << 28u)) != 0u;
  var refract_done = false;
  var init_scr_code = 0u;
  var init_scr_tmax = 1.0e30;

  if (th_rgb9e5 == 0u) {
    refract_done = true;
  } else if (!in_medium && (primary_flags & 2048u) != 0u) {
    let max_slabs = select(1u, select(2u, 4u, (primary_flags & 256u) != 0u), (primary_flags & 4u) != 0u);
    let allow_next_glass = max_slabs > 1u;
    let is_thin0_px = (primary_flags & 1u) != 0u;
    if (is_thin0_px && !allow_next_glass) {
      final_code = GLASS_UNTRACED;
      refract_done = true;
    } else {
      var scr_code = 0u;
      var scr_tmax = 1.0e30;
      if (is_thin0_px) {
        // Exact 1-tap camera-ray opaque_depth lookup for thin0 (ray_d === -v_dir, 0 raymarch steps, 100% hit rate).
        let op_rz_0 = textureLoad(opaque_depth, vec2i(pixel), 0);
        if (op_rz_0 > 0.0 && op_rz_0 < g_rz) {
          let p_bg_0 = fs_reconstruct_world(pixel, dims, op_rz_0);
          scr_code = 0x80000000u | ((pixel.y & 0x3fffu) << 15u) | (pixel.x & 0x7fffu);
          scr_tmax = max(length(p_bg_0 - ray_o), 0.005);
        }
      } else {
        let scr_refr = fs_try_screen_refraction(ray_o, ray_d, dims);
        scr_code = bitcast<u32>(scr_refr.x);
        scr_tmax = scr_refr.y;
      }
      var nested_active = allow_next_glass && ((primary_flags & 1024u) != 0u);
      // Exact 3D individual-refractive-AABB exclusion: proves zero other refractive boxes intersect
      // [ray_o, ray_o + ray_d * scr_tmax] when total visible refractive boxes <= 16.
      if (nested_active && is_thin0_px && scr_code >= 0x80000000u) {
        if (fs_ray_misses_other_refr_boxes(p_entry_saved, ray_o, ray_d, scr_tmax)) {
          nested_active = false;
        }
      }
      if (scr_code >= 0x80000000u) {
        if (!nested_active) {
          final_code = scr_code;
          refract_done = true;
        } else {
          init_scr_code = scr_code;
          init_scr_tmax = scr_tmax;
        }
      } else {
        let view_out = normalize(ray_o - params.camera_pos_exposure.xyz);
        if (dot(ray_d, view_out) > 0.9992) {
          let clip_s = params.view_proj * vec4f(ray_o, 1.0);
          if (clip_s.w > 1.0e-4) {
            let uv_s = vec2f(clip_s.x / clip_s.w * 0.5 + 0.5, 0.5 - clip_s.y / clip_s.w * 0.5);
            if (all(uv_s >= vec2f(0.004)) && all(uv_s <= vec2f(0.996))) {
              let spx_s = clamp(vec2i(uv_s * vec2f(dims)), vec2i(1), vec2i(dims) - vec2i(2));
              let z_c = textureLoad(opaque_depth, spx_s, 0);
              let z_l = textureLoad(opaque_depth, spx_s + vec2i(-1, 0), 0);
              let z_r = textureLoad(opaque_depth, spx_s + vec2i(1, 0), 0);
              let z_u = textureLoad(opaque_depth, spx_s + vec2i(0, -1), 0);
              let z_d = textureLoad(opaque_depth, spx_s + vec2i(0, 1), 0);
              if (z_c <= 0.0 && z_l <= 0.0 && z_r <= 0.0 && z_u <= 0.0 && z_d <= 0.0) {
                if (nested_active && is_thin0_px && fs_ray_misses_other_refr_boxes(p_entry_saved, ray_o, ray_d, 1.0e30)) {
                  nested_active = false;
                }
                if (!nested_active) {
                  final_code = GLASS_ESCAPED;
                  refract_done = true;
                } else if (is_thin0_px) {
                  init_scr_code = GLASS_ESCAPED;
                  init_scr_tmax = 1.0e30;
                }
              }
            }
          }
        }
      }
    }
  }

  var need_cwbvh = !refract_done;
  if (refract_done) {
    if ((state_bits & (1u << 30u)) != 0u) {
      state_bits = (state_bits & ~((1u << 30u) | (1u << 28u) | (3u << 22u))) | (2u << 22u);
      need_cwbvh = true;
    } else if ((state_bits & (1u << 31u)) != 0u) {
      state_bits = (state_bits & ~((1u << 31u) | (1u << 28u) | (3u << 22u))) | (3u << 22u);
      need_cwbvh = true;
    }
  }

  if (!need_cwbvh) {
    let sun_meta_bits = ((primary_flags >> 4u) & 3u) << 29u;
    let r0 = vec4u(th_rgb9e5, final_code, refl_code, fs_oct_encode(ray_d));
    let r1 = vec4u(bitcast<u32>(ray_o.x), bitcast<u32>(ray_o.y), bitcast<u32>(ray_o.z), sun_meta_bits);
    let r2 = vec4u(0u, 0u, 0u, mat_slot0 << 16u);
    let r4_leader = select(vec4u(0u), vec4u(my_prev_hist, 0u, 0u), refl_code == GLASS_HISTORY_REUSE);
    trace_records_out[rec_base] = r0;
    trace_records_out[rec_base + 1u] = r1;
    trace_records_out[rec_base + 2u] = r2;
    trace_records_out[rec_base + 3u] = vec4u(0u);
    trace_records_out[rec_base + 4u] = r4_leader;
    let dir_idx = glass_delta_direction_index(rec_base);
    let dir_val = select(vec4u(0u), vec4u(bitcast<vec3u>(ray_d), 1u), (primary_flags & 256u) != 0u);
    if (dir_idx != 0xffffffffu) {
      trace_records_out[dir_idx] = dir_val;
    }
    if (refr_share_mask != 0u || refr_partner_mask != 0u) {
      let quad_base_pl = pixel_lane & ~9u;
      let quad_base_lane = lane & ~9u;
      let is_scr_fc = glass_screen_result(final_code);
      let fc_sx = i32(final_code & 0x7fffu);
      let fc_sy = i32((final_code >> 15u) & 0x3fffu);
      for (var b = 0u; b < 4u; b++) {
        if ((refr_share_mask & (1u << b)) != 0u) {
          let sib_pl = quad_base_pl | (((b >> 1u) << 3u) | (b & 1u));
          let sib_rec = (quad_base_lane | (((b >> 1u) << 3u) | (b & 1u))) * GLASS_RECORD_VEC4S;
          let s_th = wg_cb_th[sib_pl];
          let s_refl_raw = wg_cb_refl_code[sib_pl];
          let s_keep_refl = glass_screen_result(s_refl_raw) || s_refl_raw == GLASS_HISTORY_REUSE || s_refl_raw == GLASS_ESCAPED;
          let s_refl = select(refl_code, s_refl_raw, s_keep_refl);
          let s_r4 = select(
            select(vec4u(0u), r4_leader, s_refl == GLASS_HISTORY_REUSE),
            vec4u(wg_cb_refl_hist[sib_pl], 0u, 0u),
            s_refl_raw == GLASS_HISTORY_REUSE
          );
          var s_fc = final_code;
          if (is_scr_fc) {
            let dxy = vec2i(i32(sib_pl & 7u) - i32(local_xy.x), i32(sib_pl >> 3u) - i32(local_xy.y));
            let spx_sh = clamp(vec2i(fc_sx, fc_sy) + dxy, vec2i(0), vec2i(dims) - vec2i(1));
            let sz_sh = textureLoad(opaque_depth, spx_sh, 0);
            if (sz_sh > 0.0 && sz_sh < wg_cb_z[sib_pl]) {
              s_fc = 0x80000000u | ((u32(spx_sh.y) & 0x3fffu) << 15u) | (u32(spx_sh.x) & 0x7fffu);
            }
          }
          trace_records_out[sib_rec] = vec4u(s_th, s_fc, s_refl, r0.w);
          trace_records_out[sib_rec + 1u] = r1;
          trace_records_out[sib_rec + 2u] = r2;
          trace_records_out[sib_rec + 3u] = vec4u(0u);
          trace_records_out[sib_rec + 4u] = s_r4;
          let s_dir_idx = glass_delta_direction_index(sib_rec);
          if (s_dir_idx != 0xffffffffu) {
            trace_records_out[s_dir_idx] = dir_val;
          }
        }
        if ((refr_partner_mask & (1u << b)) != 0u) {
          let psib_pl = (quad_base_pl ^ 2u) | (((b >> 1u) << 3u) | (b & 1u));
          let psib_rec = ((quad_base_lane ^ 2u) | (((b >> 1u) << 3u) | (b & 1u))) * GLASS_RECORD_VEC4S;
          let ps_th = wg_cb_th[psib_pl];
          let ps_refl_raw = wg_cb_refl_code[psib_pl];
          let ps_keep_refl = glass_screen_result(ps_refl_raw) || ps_refl_raw == GLASS_HISTORY_REUSE || ps_refl_raw == GLASS_ESCAPED;
          let ps_refl = select(refl_code, ps_refl_raw, ps_keep_refl);
          let ps_r4 = select(
            select(vec4u(0u), r4_leader, ps_refl == GLASS_HISTORY_REUSE),
            vec4u(wg_cb_refl_hist[psib_pl], 0u, 0u),
            ps_refl_raw == GLASS_HISTORY_REUSE
          );
          var ps_fc = final_code;
          if (is_scr_fc) {
            let dxy = vec2i(i32(psib_pl & 7u) - i32(local_xy.x), i32(psib_pl >> 3u) - i32(local_xy.y));
            let spx_sh = clamp(vec2i(fc_sx, fc_sy) + dxy, vec2i(0), vec2i(dims) - vec2i(1));
            let sz_sh = textureLoad(opaque_depth, spx_sh, 0);
            if (sz_sh > 0.0 && sz_sh < wg_cb_z[psib_pl]) {
              ps_fc = 0x80000000u | ((u32(spx_sh.y) & 0x3fffu) << 15u) | (u32(spx_sh.x) & 0x7fffu);
            }
          }
          trace_records_out[psib_rec] = vec4u(ps_th, ps_fc, ps_refl, r0.w);
          trace_records_out[psib_rec + 1u] = r1;
          trace_records_out[psib_rec + 2u] = r2;
          trace_records_out[psib_rec + 3u] = vec4u(0u);
          trace_records_out[psib_rec + 4u] = ps_r4;
          let ps_dir_idx = glass_delta_direction_index(psib_rec);
          if (ps_dir_idx != 0xffffffffu) {
            trace_records_out[ps_dir_idx] = dir_val;
          }
        }
      }
    } else if (partner_piggybacks) {
      let partner_rec = (lane ^ 1u) * GLASS_RECORD_VEC4S;
      let p_th = wg_cb_th[partner_lane];
      let p_refl_raw = wg_cb_refl_code[partner_lane];
      let p_keep_refl = glass_screen_result(p_refl_raw) || p_refl_raw == GLASS_HISTORY_REUSE || p_refl_raw == GLASS_ESCAPED;
      let p_refl = select(refl_code, p_refl_raw, p_keep_refl);
      let p_r4 = select(
        select(vec4u(0u), r4_leader, p_refl == GLASS_HISTORY_REUSE),
        vec4u(wg_cb_refl_hist[partner_lane], 0u, 0u),
        p_refl_raw == GLASS_HISTORY_REUSE
      );
      trace_records_out[partner_rec] = vec4u(p_th, final_code, p_refl, r0.w);
      trace_records_out[partner_rec + 1u] = r1;
      trace_records_out[partner_rec + 2u] = r2;
      trace_records_out[partner_rec + 3u] = vec4u(0u);
      trace_records_out[partner_rec + 4u] = p_r4;
      let p_dir_idx = glass_delta_direction_index(partner_rec);
      if (p_dir_idx != 0xffffffffu) {
        trace_records_out[p_dir_idx] = dir_val;
      }
    }
  } else {
  trace_records_out[rec_base] = vec4u(th_rgb9e5, final_code, refl_code, entry_n_oct);
  trace_records_out[rec_base + 1u] = vec4u(bitcast<u32>(ray_o.x), bitcast<u32>(ray_o.y), bitcast<u32>(ray_o.z), primary_ordinal);
  trace_records_out[rec_base + 2u] = vec4u(mat_slot0, primary_flags, state_bits, init_scr_code);
  trace_records_out[rec_base + 3u] = vec4u(bitcast<u32>(init_scr_tmax), my_prev_hist.x, my_prev_hist.y, 0u);
  trace_records_out[rec_base + 4u] = vec4u(bitcast<u32>(ray_d.x), bitcast<u32>(ray_d.y), bitcast<u32>(ray_d.z), 0u);
  if (refr_share_mask != 0u || refr_partner_mask != 0u) {
    let quad_base_pl = pixel_lane & ~9u;
    let quad_base_lane = lane & ~9u;
    for (var b = 0u; b < 4u; b++) {
      if ((refr_share_mask & (1u << b)) != 0u) {
        let sib_pl = quad_base_pl | (((b >> 1u) << 3u) | (b & 1u));
        let sib_rec = (quad_base_lane | (((b >> 1u) << 3u) | (b & 1u))) * GLASS_RECORD_VEC4S;
        let sr = wg_cb_refl_code[sib_pl];
        trace_records_out[sib_rec] = vec4u(wg_cb_th[sib_pl], GLASS_UNTRACED, sr, 0u);
        if (sr == GLASS_HISTORY_REUSE) {
          trace_records_out[sib_rec + 4u] = vec4u(wg_cb_refl_hist[sib_pl], 0u, 0u);
        }
      }
      if ((refr_partner_mask & (1u << b)) != 0u) {
        let psib_pl = (quad_base_pl ^ 2u) | (((b >> 1u) << 3u) | (b & 1u));
        let psib_rec = ((quad_base_lane ^ 2u) | (((b >> 1u) << 3u) | (b & 1u))) * GLASS_RECORD_VEC4S;
        let psr = wg_cb_refl_code[psib_pl];
        trace_records_out[psib_rec] = vec4u(wg_cb_th[psib_pl], GLASS_UNTRACED, psr, 0u);
        if (psr == GLASS_HISTORY_REUSE) {
          trace_records_out[psib_rec + 4u] = vec4u(wg_cb_refl_hist[psib_pl], 0u, 0u);
        }
      }
    }
  } else if (partner_piggybacks) {
    let partner_rec = (lane ^ 1u) * GLASS_RECORD_VEC4S;
    let pr = wg_cb_refl_code[partner_lane];
    trace_records_out[partner_rec] = vec4u(wg_cb_th[partner_lane], GLASS_UNTRACED, pr, 0u);
    if (pr == GLASS_HISTORY_REUSE) {
      trace_records_out[partner_rec + 4u] = vec4u(wg_cb_refl_hist[partner_lane], 0u, 0u);
    }
  }
  my_refr_local = atomicAdd(&wg_refr_cnt, 1u);
  my_refr_job = (lane & 0x007fffffu) | (refr_share_mask << 23u) | (refr_partner_mask << 27u) | select(0u, 0x80000000u, partner_piggybacks);
  }
  }
  workgroupBarrier();
  if (lid == 0u) {
    let cnt = atomicLoad(&wg_refr_cnt);
    if (cnt > 0u) {
      let base = atomicAdd(&refract_indirect[3], cnt);
      wg_refr_base = base;
      let end_cnt = min(base + cnt, arrayLength(&refract_jobs));
      atomicMax(&refract_indirect[0], (end_cnt + 63u) >> 6u);
    }
  }
  workgroupBarrier();
  if (my_refr_local != 0xffffffffu) {
    let slot = wg_refr_base + my_refr_local;
    if (slot < arrayLength(&refract_jobs)) {
      refract_jobs[slot] = my_refr_job;
    }
  }
}
`;
}

/**
 * Decoupled Stage 2B (`SolidGlass/RefractTraceCompact`, ~56 VGPRs, 100% active compacted lanes):
 * Pure CWBVH-8 multi-bounce refraction + auxiliary shadow pass over ONLY the pixels enqueued
 * by `FrontSetup`. Zero SSR, zero reflection binning, zero parked Warp 1, zero `storageBarrier()`.
 */
export function solidGlassRefractTraceCompactWgsl(withWpo = false, partial = false, withAuthoredSky = true): string {
  return /* wgsl */ `
${giMissingLeafFeedbackWgsl(giCwbvh8RefractTraceCore8InlineWgsl(64, 1, 8, false, withWpo, false, false, 1, false, 2.5, true, false, 1.5), partial)}
${GLASS_TRACE_RECORD_WGSL}
${glassAuthoredLightSampleWgsl(withAuthoredSky)}
${glassSourceSuffixWgsl("trace_records_out", withAuthoredSky)}

struct SolidGlassPunctualLight {
  pos_range: vec4f,
  color_type: vec4f,
  dir_cos_outer: vec4f,
  spot_shadow: vec4f,
}

struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u,
  punctual: array<SolidGlassPunctualLight, ${SOLID_GLASS_MAX_PUNCTUAL_LIGHTS}>,
  prev_view_proj: mat4x4f,
  slice_origin_counts: vec4u,
}

${SOLID_GLASS_ENV_CUBE_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_gbuf: texture_2d<u32>;
@group(0) @binding(2) var glass_depth: texture_depth_2d;
@group(0) @binding(3) var opaque_depth: texture_depth_2d;
@group(0) @binding(4) var active_tiles_tex: texture_2d<u32>;
@group(0) @binding(5) var<storage, read_write> trace_records_out: array<vec4u>;
@group(0) @binding(6) var<uniform> env_cube: SolidGlassEnvCube;
@group(0) @binding(7) var<storage, read> refract_jobs: array<u32>;
@group(0) @binding(8) var<storage, read> refract_indirect: array<u32>;

${GLASS_ENV_RADIANCE_WGSL}
${GLASS_INTERFACE_GGX_WGSL}
${GLASS_INTERFACE_SOURCE_WGSL}

fn rc_oct_encode(n_in: vec3f) -> u32 {
  let n = normalize(n_in);
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-8);
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  return pack2x16snorm(clamp(p, vec2f(-1.0), vec2f(1.0)));
}

fn rc_oct_encode_14(n_in: vec3f) -> u32 {
  let n = normalize(n_in);
  let l1 = abs(n.x) + abs(n.y) + abs(n.z);
  var p = n.xy / max(l1, 1.0e-8);
  if (n.z < 0.0) {
    p = (vec2f(1.0) - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
  }
  let q = vec2u(clamp(round((clamp(p, vec2f(-1.0), vec2f(1.0)) * 0.5 + vec2f(0.5)) * 127.0), vec2f(0.0), vec2f(127.0)));
  return (q.x & 0x7fu) | ((q.y & 0x7fu) << 7u);
}

fn rc_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  let l2 = dot(n, n);
  return select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(max(l2, 1.0e-20)), l2 > 1.0e-20);
}

fn rc_pack_rgb9e5(c_in: vec3f) -> u32 {
  let c = clamp(c_in, vec3f(0.0), vec3f(65408.0));
  let max_c = max(c.r, max(c.g, c.b));
  if (max_c < 1.0e-7) {
    return 0u;
  }
  let exp_shared = clamp(i32(floor(log2(max_c))) + 16, 0, 31);
  let denom = exp2(f32(exp_shared - 24));
  let max_m = i32(floor(max_c / denom + 0.5));
  let adj_exp = select(exp_shared, min(exp_shared + 1, 31), max_m == 512);
  let adj_denom = exp2(f32(adj_exp - 24));
  let rm = u32(clamp(i32(floor(c.r / adj_denom + 0.5)), 0, 511));
  let gm = u32(clamp(i32(floor(c.g / adj_denom + 0.5)), 0, 511));
  let bm = u32(clamp(i32(floor(c.b / adj_denom + 0.5)), 0, 511));
  return rm | (gm << 9u) | (bm << 18u) | (u32(adj_exp) << 27u);
}

fn rc_unpack_rgb9e5(v: u32) -> vec3f {
  let rm = f32(v & 0x1ffu);
  let gm = f32((v >> 9u) & 0x1ffu);
  let bm = f32((v >> 18u) & 0x1ffu);
  let exp_val = i32((v >> 27u) & 0x1fu) - 24;
  return vec3f(rm, gm, bm) * exp2(f32(exp_val));
}

fn rc_fresnel_exact(cos_i_in: f32, eta_i: f32, eta_t: f32) -> f32 {
  let ci = clamp(abs(cos_i_in), 0.0, 1.0);
  let sin2_i = max(0.0, 1.0 - ci * ci);
  let eta = eta_i / max(eta_t, 1.0e-6);
  let sin2_t = eta * eta * sin2_i;
  if (sin2_t >= 1.0) {
    return 1.0;
  }
  let ct = sqrt(max(0.0, 1.0 - sin2_t));
  let rs = (eta_i * ci - eta_t * ct) / max(eta_i * ci + eta_t * ct, 1.0e-6);
  let rp = (eta_t * ci - eta_i * ct) / max(eta_t * ci + eta_i * ct, 1.0e-6);
  return clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
}

fn rc_ray_hits_aabb(ro: vec3f, rd: vec3f, bmin: vec3f, bmax: vec3f, t_min: f32, t_max: f32) -> bool {
  let safe_d = select(rd, select(vec3f(1.0e-12), vec3f(-1.0e-12), rd < vec3f(0.0)), abs(rd) < vec3f(1.0e-12));
  let inv_d = vec3f(1.0) / safe_d;
  let t0 = (bmin - ro) * inv_d;
  let t1 = (bmax - ro) * inv_d;
  let lo = min(t0, t1);
  let hi = max(t0, t1);
  let t_enter = max(t_min, max(lo.x, max(lo.y, lo.z)));
  let t_exit = min(t_max, min(hi.x, min(hi.y, hi.z)));
  return t_enter <= t_exit;
}

fn rc_ray_misses_other_refr_boxes(p_origin: vec3f, ray_o: vec3f, ray_d: vec3f, t_max: f32) -> bool {
  let total_boxes = env_cube.aux_info.x;
  let packed_boxes = min(env_cube.aux_info.w, ${SOLID_GLASS_MAX_REFR_BOXES}u);
  if (total_boxes == 0u || total_boxes > ${SOLID_GLASS_MAX_REFR_BOXES}u || packed_boxes < total_boxes) {
    return false;
  }
  let downward = ray_d.y < -0.05;
  var self_idx = 0xffffffffu;
  var self_cnt = 0u;
  for (var ei = 0u; ei < packed_boxes; ei++) {
    let b_lo = env_cube.refr_box_min[ei].xyz;
    let b_hi = env_cube.refr_box_max[ei].xyz;
    if (downward && b_lo.y >= p_origin.y - 0.005) {
      continue;
    }
    if (all(p_origin >= b_lo) && all(p_origin <= b_hi)) {
      self_idx = ei;
      self_cnt += 1u;
    }
  }
  if (self_cnt != 1u) {
    return false;
  }
  for (var ei = 0u; ei < packed_boxes; ei++) {
    if (ei == self_idx) {
      continue;
    }
    let b_lo = env_cube.refr_box_min[ei].xyz;
    let b_hi = env_cube.refr_box_max[ei].xyz;
    if (downward && b_lo.y >= p_origin.y - 0.005) {
      continue;
    }
    if (rc_ray_hits_aabb(ray_o, ray_d, b_lo, b_hi, 0.0004, t_max)) {
      return false;
    }
  }
  return true;
}

fn rc_reconstruct_world(pixel: vec2u, dims: vec2u, rz: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(dims);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let w4 = params.inv_view_proj * vec4f(ndc, rz, 1.0);
  return w4.xyz / max(w4.w, 1.0e-7);
}

fn rc_try_screen_refraction(p_start: vec3f, ray_dir: vec3f, dims: vec2u) -> vec2f {
  let clip0 = params.view_proj * vec4f(p_start, 1.0);
  if (clip0.w <= 1.0e-4) {
    return vec2f(-1.0, 0.0);
  }
  let ndc0 = clip0.xy / clip0.w;
  let uv0 = vec2f(ndc0.x * 0.5 + 0.5, 0.5 - ndc0.y * 0.5);
  var prev_t = 0.0;
  var prev_ray_rz = clip0.z / clip0.w;
  var prev_diff = 1.0;
  var has_prev = false;
  if (all(uv0 >= vec2f(0.003)) && all(uv0 <= vec2f(0.997)) && prev_ray_rz > 0.0 && prev_ray_rz <= 1.0) {
    let spx0 = clamp(vec2i(uv0 * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
    let s_rz0 = textureLoad(opaque_depth, spx0, 0);
    if (s_rz0 > 0.0 && s_rz0 <= 1.0 && prev_ray_rz > s_rz0) {
      prev_diff = prev_ray_rz - s_rz0;
      has_prev = true;
    }
  }
  let clip_dir = params.view_proj * vec4f(ray_dir, 0.0);
  var cur_t = 0.02;
  for (var s = 0u; s < 24u; s++) {
    let clip = clip0 + clip_dir * cur_t;
    if (clip.w <= 1.0e-4) {
      break;
    }
    let ndc = clip.xy / clip.w;
    let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    let ray_rz = clip.z / clip.w;
    if (any(uv < vec2f(0.004)) || any(uv > vec2f(0.996)) || ray_rz <= 0.0 || ray_rz > 1.0) {
      break;
    }
    let spx = clamp(vec2i(uv * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
    let s_rz = textureLoad(opaque_depth, spx, 0);
    if (s_rz > 0.0 && s_rz <= 1.0) {
      let diff = ray_rz - s_rz;
      if (diff <= 0.0) {
        if (!has_prev || prev_diff <= 0.0 || prev_ray_rz < s_rz - 1.0e-5 || (-diff) > max(s_rz * 0.55, 0.012)) {
          return vec2f(-1.0, 0.0);
        }
        var lo_t = prev_t;
        var hi_t = cur_t;
        var hit_t = mix(prev_t, cur_t, clamp(prev_diff / max(prev_diff - diff, 1.0e-6), 0.0, 1.0));
        for (var bi = 0u; bi < 2u; bi++) {
          let mid_t = 0.5 * (lo_t + hi_t);
          let clip_m = clip0 + clip_dir * mid_t;
          if (clip_m.w <= 1.0e-4) { break; }
          let ndc_m = clip_m.xy / clip_m.w;
          let uv_m = vec2f(ndc_m.x * 0.5 + 0.5, 0.5 - ndc_m.y * 0.5);
          let rz_m = clip_m.z / clip_m.w;
          if (any(uv_m < vec2f(0.003)) || any(uv_m > vec2f(0.997))) { break; }
          let spx_m = clamp(vec2i(uv_m * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
          let srz_m = textureLoad(opaque_depth, spx_m, 0);
          if (srz_m > 0.0) {
            if (rz_m > srz_m) { lo_t = mid_t; } else { hi_t = mid_t; }
            hit_t = 0.5 * (lo_t + hi_t);
          }
        }
        let clip_h = clip0 + clip_dir * hit_t;
        if (clip_h.w > 1.0e-4) {
          let ndc_h = clip_h.xy / clip_h.w;
          let uv_h = vec2f(ndc_h.x * 0.5 + 0.5, 0.5 - ndc_h.y * 0.5);
          let rz_h = clip_h.z / clip_h.w;
          if (all(uv_h >= vec2f(0.003)) && all(uv_h <= vec2f(0.997))) {
            let spx_h = clamp(vec2i(uv_h * vec2f(dims)), vec2i(0), vec2i(dims) - vec2i(1));
            let srz_h = textureLoad(opaque_depth, spx_h, 0);
            if (
              srz_h > 0.0 &&
              abs(rz_h - srz_h) <= max(srz_h * 0.028, 6.0e-5) &&
              abs(srz_h - s_rz) <= max(s_rz * 0.14, 0.0025)
            ) {
              let packed = 0x80000000u | ((u32(spx_h.y) & 0x3fffu) << 15u) | (u32(spx_h.x) & 0x7fffu);
              return vec2f(bitcast<f32>(packed), max(hit_t, 0.005));
            }
          }
        }
        return vec2f(-1.0, 0.0);
      }
      prev_t = cur_t;
      prev_ray_rz = ray_rz;
      prev_diff = diff;
      has_prev = true;
    }
    cur_t = cur_t * 1.28 + 0.025;
  }
  return vec2f(-1.0, 0.0);
}

var<workgroup> wg_rc_lights: array<SolidGlassSourceLight, 16>;
var<workgroup> wg_rc_light_count: u32;

fn rc_source_cached(i: u32) -> SolidGlassSourceLight {
  if (i < 16u) {
    return wg_rc_lights[i];
  }
  return glass_source_at(i);
}

@compute @workgroup_size(64)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let rc_total_lights = glass_source_count();
  if (lid == 0u) {
    wg_rc_light_count = rc_total_lights;
  }
  if (lid < 16u && lid < rc_total_lights) {
    wg_rc_lights[lid] = glass_source_at(lid);
  }
  workgroupBarrier();
  let rc_l_count = workgroupUniformLoad(&wg_rc_light_count);

  let total = min(refract_indirect[3], arrayLength(&refract_jobs));
  let idx = gid.x;
  if (idx >= total) {
    return;
  }
  let packed_job = refract_jobs[idx];
  let lane = packed_job & 0x007fffffu;
  let refr_share_mask = (packed_job >> 23u) & 15u;
  let refr_partner_mask = (packed_job >> 27u) & 15u;
  let partner_piggybacks = (packed_job & 0x80000000u) != 0u;
  let rec_base = lane * GLASS_RECORD_VEC4S;
  let dims = params.dims_flags.xy;
  let room_v_sky = env_cube.sky_meta.x;
  let tile_index = lane >> 6u;
  let pixel_lane = lane & 63u;
  let packed_tile = textureLoad(active_tiles_tex, vec2i(i32(tile_index & 255u), i32(tile_index >> 8u)), 0).x;
  let tile8_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let pixel = tile8_xy * 8u + vec2u(pixel_lane & 7u, pixel_lane >> 3u);

  let h0 = trace_records_out[rec_base];
  let h1 = trace_records_out[rec_base + 1u];
  let h2 = trace_records_out[rec_base + 2u];
  let h3 = trace_records_out[rec_base + 3u];
  let h4 = trace_records_out[rec_base + 4u];

  var th_rgb9e5 = h0.x;
  var final_code = h0.y;
  var refl_code = h0.z;
  var entry_n_oct = h0.w;
  var ray_o = bitcast<vec3f>(h1.xyz);
  let primary_ordinal = h1.w;
  var medium = vec2u(primary_ordinal, h2.x);
  var primary_flags = h2.y;
  var state_bits = h2.z;
  let init_scr_code = h2.w;
  let init_scr_tmax = bitcast<f32>(h3.x);
  let saved_refl_hist = h3.yz;
  var ray_d = bitcast<vec3f>(h4.xyz);

  var partial_abort = false;
  var reflection_hit = vec4u(0u);
  var transmission_hit = vec4u(0u);
  var d_internal = 0.0;
  var disp_meta = 0u;
  var extra_refl_rgb = vec3f(0.0);
  var extra_rad_rgb9e5 = 0u;
  var punc0_tint_rgb24 = 0u;

  let max_slabs = select(1u, select(2u, 4u, (primary_flags & 256u) != 0u), (primary_flags & 4u) != 0u);
  var overlap_probe = false;
  var saved_self_hit = vec4u(0u);
  var next_real_step = 0u;

  for (var raw_iter = 0u; raw_iter < ${SOLID_GLASS_MAX_TRACE_STEPS * 2}u; raw_iter++) {
    let step_iter = select(next_real_step, next_real_step - 1u, overlap_probe);
    if (!overlap_probe) {
      if (step_iter >= ${SOLID_GLASS_MAX_TRACE_STEPS}u) {
        break;
      }
      next_real_step = step_iter + 1u;
    }
    let phase = (state_bits >> 22u) & 3u;
    let in_medium = (state_bits & (1u << 28u)) != 0u;
    let slab_idx = (state_bits >> 24u) & 3u;
    let cur_ord = medium.x;
    let cur_mat = medium.y;
    let has_pending_refl = (state_bits & (1u << 30u)) != 0u;
    let has_pending_sun = (state_bits & (1u << 31u)) != 0u;
    let has_pending_punc0 = (primary_flags & 128u) != 0u;

    if (phase == 1u && th_rgb9e5 == 0u) {
      if (has_pending_refl) {
        state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
        continue;
      }
      if (has_pending_sun) {
        state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
        continue;
      }
      if (has_pending_punc0) {
        primary_flags &= ~128u;
        state_bits = (state_bits & ~(3u << 22u));
        continue;
      }
      break;
    }

    let rem_iters = ${SOLID_GLASS_MAX_TRACE_STEPS - 1}u - step_iter;
    let extra_aux = select(0u, 1u, has_pending_refl) + select(0u, 1u, has_pending_sun) + select(0u, 1u, has_pending_punc0);
    let allow_next_glass = !in_medium && (slab_idx + 1u < max_slabs) && (rem_iters >= 2u + extra_aux);
    var q_o = ray_o;
    var q_d = ray_d;
    var q_t_min = select(0.0002, 0.0004, in_medium);
    var q_t_max = 1.0e30;
    var q_mask = 7u;
    var q_filter = select(0xffffffffu, 0x80000000u | cur_ord, phase == 1u && !in_medium && ((primary_flags & 4096u) != 0u || slab_idx > 0u));
    var q_any = false;
    var q_shadow = false;
    var screen_candidate_code = 0u;
    let use_two_stage_self_exit = phase == 1u && in_medium;
    if (use_two_stage_self_exit) {
      if (!overlap_probe) {
        q_filter = cur_ord & 0x7fffffffu;
      } else {
        let self_t = bitcast<f32>(saved_self_hit.x);
        let prev_ulp_t = select(q_t_min, bitcast<f32>(bitcast<u32>(self_t) - 1u), self_t > q_t_min);
        q_filter = 0x80000000u | (cur_ord & 0x7fffffffu);
        q_t_max = max(q_t_min, prev_ulp_t);
        q_any = true;
      }
    }

    if (phase == 1u && !in_medium && (primary_flags & 2048u) != 0u) {
      if (raw_iter == 0u) {
        if (init_scr_code >= 0x80000000u || init_scr_code == GLASS_ESCAPED) {
          screen_candidate_code = init_scr_code;
          q_mask = 4u;
          q_t_max = init_scr_tmax;
        }
      } else {
        var scr_code = 0u;
        var scr_tmax = 1.0e30;
        var scr_escaped = false;
        // 1-tap parallel-slab direct screen resolution (0 marching steps, 0 CWBVH opaque/foliage Ray #2!):
        // When a flat glass slab exits parallel to the camera view ray (dot > 0.9985), the opaque surface
        // or sky directly behind p_exit projects to spx_s in opaque_depth.
        {
          let view_out = normalize(ray_o - params.camera_pos_exposure.xyz);
          if (dot(ray_d, view_out) > 0.9985) {
            let clip_s = params.view_proj * vec4f(ray_o, 1.0);
            if (clip_s.w > 1.0e-4) {
              let uv_s = vec2f(clip_s.x / clip_s.w * 0.5 + 0.5, 0.5 - clip_s.y / clip_s.w * 0.5);
              let exit_rz = clip_s.z / clip_s.w;
              if (all(uv_s >= vec2f(0.004)) && all(uv_s <= vec2f(0.996)) && exit_rz > 0.0 && exit_rz <= 1.0) {
                let spx_s = clamp(vec2i(uv_s * vec2f(dims)), vec2i(1), vec2i(dims) - vec2i(2));
                let z_c = textureLoad(opaque_depth, spx_s, 0);
                if (z_c > 0.0 && z_c < exit_rz) {
                  let p_bg = rc_reconstruct_world(vec2u(spx_s), dims, z_c);
                  let d_bg = p_bg - ray_o;
                  let t_bg = dot(d_bg, ray_d);
                  if (t_bg > 0.002) {
                    let perp = d_bg - ray_d * t_bg;
                    let tol = max(t_bg * 0.015, 0.025);
                    if (dot(perp, perp) <= tol * tol) {
                      scr_code = 0x80000000u | ((u32(spx_s.y) & 0x3fffu) << 15u) | (u32(spx_s.x) & 0x7fffu);
                      scr_tmax = max(t_bg, 0.005);
                    }
                  }
                } else if (z_c <= 0.0 && (!allow_next_glass || (primary_flags & 1024u) == 0u)) {
                  let z_l = textureLoad(opaque_depth, spx_s + vec2i(-1, 0), 0);
                  let z_r = textureLoad(opaque_depth, spx_s + vec2i(1, 0), 0);
                  let z_u = textureLoad(opaque_depth, spx_s + vec2i(0, -1), 0);
                  let z_d = textureLoad(opaque_depth, spx_s + vec2i(0, 1), 0);
                  if (z_l <= 0.0 && z_r <= 0.0 && z_u <= 0.0 && z_d <= 0.0) {
                    scr_escaped = true;
                  }
                }
              }
            }
          }
        }
        if (scr_escaped) {
          final_code = GLASS_ESCAPED;
          if (has_pending_refl) {
            state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
            continue;
          }
          if (has_pending_sun) {
            state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
            continue;
          }
          if (has_pending_punc0) {
            primary_flags &= ~128u;
            state_bits = (state_bits & ~(3u << 22u));
            continue;
          }
          break;
        }
        if (scr_code < 0x80000000u) {
          let scr_refr = rc_try_screen_refraction(ray_o, ray_d, dims);
          scr_code = bitcast<u32>(scr_refr.x);
          scr_tmax = scr_refr.y;
        }
        if (scr_code >= 0x80000000u) {
          var rc_nested = allow_next_glass && ((primary_flags & 1024u) != 0u);
          if (rc_nested && rc_ray_misses_other_refr_boxes(ray_o, ray_o, ray_d, scr_tmax)) {
            rc_nested = false;
          }
          if (!rc_nested) {
            final_code = scr_code;
            if (has_pending_refl) {
              state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
              continue;
            }
            if (has_pending_sun) {
              state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
              continue;
            }
            if (has_pending_punc0) {
              primary_flags &= ~128u;
              state_bits = (state_bits & ~(3u << 22u));
              continue;
            }
            break;
          }
          screen_candidate_code = scr_code;
          q_mask = 4u;
          q_t_max = scr_tmax;
        }
      }
    }

    if (phase != 1u) {
      if (phase == 0u) {
        let p_sh0 = ray_o + ray_d * max(d_internal - 0.006, 0.0);
        let to_p0 = glass_source_at(glass_first_shadow_punctual()).pos_range.xyz - p_sh0;
        let d_p0 = length(to_p0);
        q_o = p_sh0;
        q_d = to_p0 / max(d_p0, 1.0e-4);
        q_t_min = 0.012;
        q_t_max = max(0.02, d_p0 - 0.025);
        q_mask = 7u;
        q_filter = 0xffffffffu;
        q_any = false;
        q_shadow = true;
      } else if (phase == 3u && (primary_flags & 64u) != 0u) {
        let p_sh = ray_o + ray_d * max(d_internal - 0.006, 0.0);
        q_o = p_sh;
        q_d = normalize(params.sun_dir_active.xyz);
        q_t_min = 0.012;
        q_t_max = 1.0e30;
        q_mask = 7u;
        q_filter = 0xffffffffu;
        q_any = true;
        q_shadow = true;
      } else {
        let g_rz_aux = textureLoad(glass_depth, vec2i(pixel), 0);
        let g_aux = textureLoad(glass_gbuf, vec2i(pixel), 0);
        let p_e_aux = rc_reconstruct_world(pixel, dims, g_rz_aux);
        var v_d_aux = normalize(params.camera_pos_exposure.xyz - p_e_aux);
        if (unpack4x8unorm(g_aux.z).a == 0.0) {
          v_d_aux = glass_source_primary_wo(p_e_aux, pixel, dims, params.inv_view_proj, params.view_proj, params.camera_pos_exposure.xyz);
        }
        let n_s_aux = rc_oct_decode(unpack2x16snorm(g_aux.x));
        let n_g_aux = rc_oct_decode(unpack2x16snorm(g_aux.y));
        let n1_aux = select(n_s_aux, -n_s_aux, dot(n_s_aux, v_d_aux) < 0.0);
        let ng1_aux = select(n_g_aux, -n_g_aux, dot(n_g_aux, v_d_aux) < 0.0);
        if (phase == 2u) {
          q_o = p_e_aux + ng1_aux * 0.004;
          q_d = reflect(-v_d_aux, n1_aux);
          q_t_min = 0.004;
          q_t_max = 1.0e30;
          q_mask = 3u;
          q_filter = 0x80000000u | primary_ordinal;
        } else {
          q_o = p_e_aux + ng1_aux * 0.015;
          q_d = normalize(params.sun_dir_active.xyz);
          q_t_min = 0.01;
          q_t_max = 1.0e30;
          q_mask = 7u;
          q_filter = 0x80000000u | primary_ordinal;
          q_any = true;
          q_shadow = true;
        }
      }
    }

    var compact_hit = rfr_trace_compact(q_o, q_d, q_t_min, q_t_max, q_mask, q_filter, false, q_any, q_shadow, lid);
    var hit_code = glass_world_result(compact_hit);
    var did_hit = hit_code == GLASS_WORLD;
    if (use_two_stage_self_exit) {
      if (!overlap_probe) {
        if (did_hit) {
          let self_t = bitcast<f32>(compact_hit.x);
          let prev_ulp_t = select(q_t_min, bitcast<f32>(bitcast<u32>(self_t) - 1u), self_t > q_t_min);
          let tile4x4_bit = 1u << ((min((pixel.y * 4u) / max(dims.y, 1u), 3u) << 2u) | min((pixel.x * 4u) / max(dims.x, 1u), 3u));
          var need_overlap_check =
            ((((params.slice_origin_counts.w >> 16u) & tile4x4_bit) != 0u) && ((primary_flags & 1024u) != 0u)) ||
            (((primary_flags & 512u) != 0u) && self_t > 0.06);
          if (need_overlap_check && (primary_flags & 512u) == 0u && rc_ray_misses_other_refr_boxes(ray_o, ray_o, ray_d, self_t)) {
            need_overlap_check = false;
          }
          if (need_overlap_check && prev_ulp_t > q_t_min) {
            saved_self_hit = compact_hit;
            overlap_probe = true;
            continue;
          }
        }
      } else {
        overlap_probe = false;
        if (hit_code == GLASS_ESCAPED) {
          compact_hit = saved_self_hit;
          hit_code = GLASS_WORLD;
          did_hit = true;
        }
      }
    }
    ${partial ? /* wgsl */ `
    if (hit_code == GLASS_UNRESOLVED) {
      partial_abort = true;
      break;
    }` : ""}
    if (phase == 1u && screen_candidate_code >= 0x80000000u && hit_code == GLASS_ESCAPED) {
      final_code = screen_candidate_code;
      if (has_pending_refl) {
        state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
        continue;
      }
      if (has_pending_sun) {
        state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
        continue;
      }
      if (has_pending_punc0) {
        primary_flags &= ~128u;
        state_bits = (state_bits & ~(3u << 22u));
        continue;
      }
      break;
    }

    if (phase == 2u) {
      reflection_hit = compact_hit;
      refl_code = hit_code;
      if (did_hit && (shi_inst_flags(compact_hit.y) & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u) {
        refl_code = GLASS_UNRESOLVED;
      }
      if (has_pending_sun) {
        state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
        continue;
      }
      if (has_pending_punc0) {
        primary_flags &= ~128u;
        state_bits = (state_bits & ~(3u << 22u));
        continue;
      }
      break;
    }
    if (phase == 3u) {
      primary_flags |= select(1u << 4u, 2u << 4u, hit_code == GLASS_ESCAPED);
      if (has_pending_punc0) {
        primary_flags &= ~128u;
        state_bits = (state_bits & ~(3u << 22u));
        continue;
      }
      break;
    }
    if (phase == 0u) {
      if (!did_hit) {
        primary_flags |= select(1u << 28u, 2u << 28u, hit_code == GLASS_ESCAPED);
      } else {
        let p0_flags = shi_inst_flags(compact_hit.y);
        if ((p0_flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u) {
          let p0_mat = shi_inst_mat_slot(compact_hit.y);
          var p0_tint = vec3f(1.0);
          var p0_solid_blocker = false;
          if (p0_mat < shi_optics_count()) {
            let p0_opt = shi_load_optics(p0_mat);
            let p0_s = unpack4x8unorm(p0_opt.surfaceMeta.x);
            let p0_r = unpack4x8unorm(p0_opt.surfaceMeta.z).w;
            let p0_tr = bitcast<f32>(p0_opt.optMeta.w);
            let p0_slab = bitcast<f32>(p0_opt.optMeta.x);
            p0_tint = p0_s.rgb;
            if (p0_tr > 1.0e-4 && p0_slab > 1.0e-5 && p0_s.w >= 0.99 && (p0_r * p0_r) <= 0.05) {
              p0_solid_blocker = true;
            }
          }
          if (p0_solid_blocker) {
            p0_tint = vec3f(0.0);
          }
          let r8 = u32(clamp(round(p0_tint.r * 255.0), 0.0, 255.0));
          let g8 = u32(clamp(round(p0_tint.g * 255.0), 0.0, 255.0));
          let b8 = u32(clamp(round(p0_tint.b * 255.0), 0.0, 255.0));
          punc0_tint_rgb24 = (r8 << 8u) | (g8 << 16u) | (b8 << 24u);
          primary_flags |= (3u << 28u);
        } else {
          primary_flags |= (1u << 28u);
        }
      }
      break;
    }

    if (did_hit) {
      let first_event_transparent = (shi_inst_flags(compact_hit.y) & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u;
      if ((in_medium && compact_hit.y != cur_ord) || (!in_medium && first_event_transparent && !allow_next_glass)) {
        final_code = GLASS_UNRESOLVED;
        transmission_hit = compact_hit;
        if (has_pending_refl) {
          state_bits = (state_bits & ~((1u << 30u) | (1u << 28u) | (3u << 22u))) | (2u << 22u);
          continue;
        }
        break;
      }
    }
    var want_next_glass = false;
    var next_mat = 0u;
    var next_tr = 0.0;
    var next_ior = 1.5;
    var next_slab = 0.0;
    var next_sigma = vec3f(0.0);
    var next_base = vec3f(1.0);
    if (!in_medium && allow_next_glass && did_hit) {
      let hit_flags = shi_inst_flags(compact_hit.y);
      if ((hit_flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u) {
        next_mat = shi_inst_mat_slot(compact_hit.y);
        if (next_mat < shi_optics_count()) {
          let next_opt = shi_load_optics(next_mat);
          next_tr = clamp(bitcast<f32>(next_opt.optMeta.w), 0.0, 1.0);
          if (next_tr > 0.01) {
            want_next_glass = true;
            next_ior = max(next_opt.sigmaAIor.w, 1.0);
            next_sigma = max(next_opt.sigmaAIor.rgb, vec3f(0.0));
            next_slab = max(bitcast<f32>(next_opt.optMeta.x), 0.0);
            next_base = unpack4x8unorm(next_opt.surfaceMeta.x).rgb;
          }
        }
      }
    }

    if (!in_medium && did_hit && (shi_inst_flags(compact_hit.y) & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u && !want_next_glass) {
      final_code = GLASS_UNRESOLVED;
      transmission_hit = compact_hit;
      if (has_pending_refl) {
        state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
        continue;
      }
      break;
    }
    var dec_hit_t = 0.0;
    var dec_n = vec3f(0.0, 1.0, 0.0);
    var dec_ng = vec3f(0.0, 1.0, 0.0);
    if (did_hit && (in_medium || want_next_glass)) {
      let hit = rfr_decode_compact_hit_fast(compact_hit, q_d, true);
      dec_hit_t = hit.hitT;
      dec_n = hit.worldNormal;
      dec_ng = hit.worldGeomNormal;
    }

    if (in_medium && hit_code == GLASS_UNRESOLVED) {
      final_code = GLASS_UNRESOLVED;
      if ((primary_flags & 512u) != 0u && has_pending_refl) {
        state_bits = (state_bits & ~((1u << 30u) | (1u << 28u) | (3u << 22u))) | (2u << 22u);
        continue;
      }
      break;
    }
    if (in_medium) {
      var cur_ior = 1.5;
      var cur_sigma = vec3f(0.0);
      var cur_slab = 0.02;
      var cur_tr = 1.0;
      var cur_base = vec3f(1.0);
      if (cur_mat < shi_optics_count()) {
        let opt_m = shi_load_optics(cur_mat);
        cur_sigma = max(opt_m.sigmaAIor.rgb, vec3f(0.0));
        cur_ior = max(opt_m.sigmaAIor.w, 1.0);
        cur_slab = max(bitcast<f32>(opt_m.optMeta.x), 0.0);
        cur_tr = clamp(bitcast<f32>(opt_m.optMeta.w), 0.0, 1.0);
        cur_base = unpack4x8unorm(opt_m.surfaceMeta.x).rgb;
      }
      let cur_n_entry = rc_oct_decode(unpack2x16snorm(entry_n_oct));
      let bounce_idx = ((state_bits >> 26u) & 3u) | (((primary_flags >> 30u) & 1u) << 2u);

      var escaped = false;
      var f_out = 0.04;
      var p_exit = ray_o + ray_d * cur_slab;
      var exit_ng = -cur_n_entry;
      var exit_n_in = cur_n_entry;
      var dir_air = ray_d;

      if (!did_hit) {
        if ((primary_flags & 512u) != 0u) {
          state_bits &= ~(1u << 28u);
          d_internal = -1.0;
          continue;
        }
        final_code = GLASS_UNRESOLVED;
        if (has_pending_refl) {
          state_bits = (state_bits & ~((1u << 30u) | (1u << 28u) | (3u << 22u))) | (2u << 22u);
          continue;
        }
        break;
      } else {
        if (dot(dec_ng, ray_d) <= 0.0) {
          final_code = GLASS_UNRESOLVED;
          if (has_pending_refl) {
            state_bits = (state_bits & ~((1u << 30u) | (1u << 28u) | (3u << 22u))) | (2u << 22u);
            continue;
          }
          break;
        }
        d_internal += dec_hit_t;
        p_exit = ray_o + ray_d * dec_hit_t;
        var n_in = select(dec_n, -dec_n, dot(dec_n, ray_d) > 0.0);
        let ng_in = select(dec_ng, -dec_ng, dot(dec_ng, ray_d) > 0.0);
        var cos_i2 = clamp(-dot(ray_d, n_in), 0.0, 1.0);
        var sin2_t2 = cur_ior * cur_ior * max(0.0, 1.0 - cos_i2 * cos_i2);
        if (sin2_t2 >= 1.0) {
          let test_refl = reflect(ray_d, n_in);
          if (dot(test_refl, ng_in) <= 0.02) {
            let cos_ig = clamp(-dot(ray_d, ng_in), 0.0, 1.0);
            let sin2_tg = cur_ior * cur_ior * max(0.0, 1.0 - cos_ig * cos_ig);
            n_in = ng_in;
            cos_i2 = cos_ig;
            sin2_t2 = sin2_tg;
          }
        }
        if (sin2_t2 >= 1.0) {
          primary_flags |= 8u;
          let refl_in = normalize(reflect(ray_d, n_in));
          let max_tir_bounces = select(3u, 4u, (primary_flags & 512u) != 0u);
          if (bounce_idx + 1u >= max_tir_bounces || rem_iters <= 1u + extra_aux) {
            final_code = GLASS_UNRESOLVED;
            if (has_pending_refl) {
              state_bits = (state_bits & ~((1u << 30u) | (1u << 28u) | (3u << 22u))) | (2u << 22u);
              continue;
            }
            break;
          } else {
            let next_b = bounce_idx + 1u;
            ray_d = refl_in;
            ray_o = p_exit + ng_in * 0.0003;
            state_bits = (state_bits & ~(3u << 26u)) | ((next_b & 3u) << 26u);
            primary_flags = (primary_flags & ~(1u << 30u)) | (((next_b >> 2u) & 1u) << 30u);
            continue;
          }
        } else {
          f_out = rc_fresnel_exact(cos_i2, cur_ior, 1.0);
          dir_air = normalize(refract(ray_d, n_in, cur_ior));
          exit_ng = -ng_in;
          exit_n_in = n_in;
          escaped = true;
          let beer_cur = exp(-cur_sigma * max(d_internal, 0.0));
          let th_b = rc_unpack_rgb9e5(th_rgb9e5) * beer_cur;
          extra_refl_rgb += th_b * (f_out * select(0.85, 1.0, (primary_flags & 512u) != 0u));
          if (slab_idx == 0u && bounce_idx == 0u && (primary_flags & 2u) != 0u) {
            let d_q8 = u32(clamp(round((clamp(d_internal, 0.0, 2.0) * 0.5) * 255.0), 0.0, 255.0));
            disp_meta = 0x80000000u | (d_q8 << 14u) | rc_oct_encode_14(n_in);
            state_bits |= (1u << 29u);
          }
        }
      }

      if (!escaped) {
        final_code = GLASS_BLOCKED;
        if (has_pending_refl) {
          state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
          continue;
        }
        if (has_pending_sun) {
          state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
          continue;
        }
        break;
      }
      let beer = exp(-cur_sigma * max(d_internal, 0.0));
      let th_before_exit = rc_unpack_rgb9e5(th_rgb9e5) * beer;
      if (cur_tr < 0.995) {
        var irr_b = glass_eval_cube_irradiance_709(exit_n_in);
        if (params.sun_dir_active.w > 0.5) {
          let ndl_b = max(dot(exit_n_in, normalize(params.sun_dir_active.xyz)), 0.0);
          if (ndl_b > 0.0) {
            irr_b += params.sun_irr_sky_scale.rgb * (ndl_b * cur_tr);
          }
        }
        for (var li_b = 0u; li_b < rc_l_count; li_b++) {
          let q = glass_authored_incident(rc_source_cached(li_b), p_exit, 0x71u);
          irr_b += q.color * max(dot(exit_n_in, q.direction), 0.0) * cur_tr;
        }
        let prev_ex_b = rc_unpack_rgb9e5(extra_rad_rgb9e5);
        let add_back = glass_interface_diffuse_source(th_before_exit, cur_base, cur_tr, f_out, irr_b);
        extra_rad_rgb9e5 = rc_pack_rgb9e5(prev_ex_b + add_back);
      }
      let th_next = th_before_exit * ((1.0 - f_out) * cur_tr);
      let exited_flat_base = exit_ng.y < -0.92 && dir_air.y < -0.05;
      th_rgb9e5 = rc_pack_rgb9e5(th_next);
      ray_o = p_exit + exit_ng * select(0.0008, 0.0002, exited_flat_base);
      ray_d = dir_air;
      state_bits &= ~(1u << 28u);
      continue;
    }

    if (want_next_glass) {
      let p_next = ray_o + ray_d * dec_hit_t;
      if (next_slab > 1.0e-5 && dot(dec_ng, ray_d) >= 0.0) {
        final_code = GLASS_UNRESOLVED;
        transmission_hit = compact_hit;
        if (has_pending_refl) {
          state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
          continue;
        }
        break;
      }
      var th_air = rc_unpack_rgb9e5(th_rgb9e5);
      let next_n = select(dec_n, -dec_n, dot(dec_n, ray_d) > 0.0);
      let next_ng = select(dec_ng, -dec_ng, dot(dec_ng, ray_d) > 0.0);
      let cos_next = clamp(-dot(ray_d, next_n), 0.0, 1.0);
      let f_next = rc_fresnel_exact(cos_next, 1.0, next_ior);
      let next_source_delta = (shi_load_optics(next_mat).surfaceMeta.w >> 24u) == 4u;
      let is_next_thin = !next_source_delta && next_slab <= 1.0e-5;
      let r_next = reflect(ray_d, next_n);
      let next_spec = unpack4x8unorm(shi_load_optics(next_mat).surfaceMeta.z);
      let next_roughness = next_spec.w * next_spec.w;
      let f0_r = (next_ior - 1.0) / (next_ior + 1.0);
      var direct_specular = vec3f(0.0);
      if (!next_source_delta && params.sun_dir_active.w > 0.5) {
        let sunlight = normalize(params.sun_dir_active.xyz);
        direct_specular = params.sun_irr_sky_scale.rgb * glass_ggx_spec(next_n, -ray_d, sunlight, next_roughness, vec3f(f0_r * f0_r));
      }
      let incident = glass_eval_cube_radiance_709(r_next);
      let reflected_fraction = select(f_next, glass_interface_sheet_reflectance(f_next, next_tr), is_next_thin);
      let interface_reflection = glass_interface_reflect_source(th_air, reflected_fraction, incident, direct_specular);
      extra_rad_rgb9e5 = rc_pack_rgb9e5(rc_unpack_rgb9e5(extra_rad_rgb9e5) + interface_reflection);
      if (next_tr < 0.995) {
        var irr_n = glass_eval_cube_irradiance_709(next_n);
        if (params.sun_dir_active.w > 0.5) {
          let ndl_n = max(dot(next_n, normalize(params.sun_dir_active.xyz)), 0.0);
          if (ndl_n > 0.0) {
            irr_n += params.sun_irr_sky_scale.rgb * ndl_n;
          }
        }
        for (var li_n = 0u; li_n < rc_l_count; li_n++) {
          let q = glass_authored_incident(rc_source_cached(li_n), p_next, 0x91u);
          irr_n += q.color * max(dot(next_n, q.direction), 0.0);
        }
        let prev_ex = rc_unpack_rgb9e5(extra_rad_rgb9e5);
        let add_diff = glass_interface_diffuse_source(th_air, next_base, next_tr, f_next, irr_n);
        extra_rad_rgb9e5 = rc_pack_rgb9e5(prev_ex + add_diff);
      }
      var next_in_med = false;
      if (is_next_thin) {
        let t_sheet_n = (1.0 - f_next) / max(1.0 + f_next, 1.0e-4);
        th_air *= next_base * (next_tr * t_sheet_n);
        ray_o = p_next - next_ng * 0.0005;
      } else {
        th_air *= next_base * (next_tr * (1.0 - f_next));
        let refr_n = refract(ray_d, next_n, 1.0 / next_ior);
        ray_d = select(normalize(refr_n), ray_d, dot(refr_n, refr_n) < 1.0e-8);
        ray_o = p_next - next_ng * 0.0006;
        d_internal = 0.0;
        next_in_med = true;
      }
      th_rgb9e5 = rc_pack_rgb9e5(th_air);
      entry_n_oct = rc_oct_encode(next_n);
      let next_sidx = slab_idx + 1u;
      disp_meta = 0u;
      primary_flags = (primary_flags & ~(512u | (1u << 30u))) | select(0u, 512u, next_source_delta);
      medium = vec2u(compact_hit.y, next_mat);
      state_bits =
        (1u << 22u) |
        (next_sidx << 24u) |
        select(0u, 1u << 28u, next_in_med) |
        (state_bits & ((1u << 30u) | (1u << 31u)));
      continue;
    }

    final_code = hit_code;
    transmission_hit = compact_hit;
    var queue_hit_sun = has_pending_sun;
    var queue_hit_punc0 = has_pending_punc0;
    if (did_hit && (primary_flags & 64u) != 0u) {
      let hit_fin = rfr_decode_compact_hit_fast(compact_hit, q_d, true);
      let n_fin = select(hit_fin.worldNormal, -hit_fin.worldNormal, dot(hit_fin.worldNormal, q_d) > 0.0);
      let p_fin = q_o + q_d * hit_fin.hitT;
      var avail = rem_iters - select(0u, 1u, has_pending_refl);
      if (params.sun_dir_active.w > 0.5 && room_v_sky > 0.15) {
        if (dot(n_fin, normalize(params.sun_dir_active.xyz)) > 1.0e-3) {
          if (avail >= 1u) {
            d_internal = hit_fin.hitT;
            state_bits |= (1u << 31u);
            queue_hit_sun = true;
            avail -= 1u;
          }
        } else {
          primary_flags |= (1u << 4u);
        }
      }
      if (glass_first_shadow_punctual() != 0xffffffffu) {
        let pl0 = glass_source_at(glass_first_shadow_punctual());
        let to_p0 = pl0.pos_range.xyz - p_fin;
        let d_p0 = length(to_p0);
        let l_p0 = to_p0 / max(d_p0, 1.0e-4);
        var in_cone = pl0.pos_range.w <= 0.0 || pl0.pos_range.w >= 1.0e18 || d_p0 < pl0.pos_range.w + max(pl0.spot_shadow.w, 0.0);
        if (in_cone && pl0.color_type.w > 0.5) {
          in_cone = dot(-l_p0, normalize(pl0.dir_cos_outer.xyz)) > pl0.dir_cos_outer.w;
        }
        if (in_cone) {
          if (dot(n_fin, l_p0) > 1.0e-3) {
            if (avail >= 1u) {
              d_internal = hit_fin.hitT;
              primary_flags |= 128u;
              queue_hit_punc0 = true;
            }
          } else {
            primary_flags |= (1u << 28u);
          }
        }
      }
    }
    if (has_pending_refl) {
      state_bits = (state_bits & ~((1u << 30u) | (3u << 22u))) | (2u << 22u);
      continue;
    }
    if (queue_hit_sun) {
      state_bits = (state_bits & ~((1u << 31u) | (3u << 22u))) | (3u << 22u);
      continue;
    }
    if (queue_hit_punc0) {
      primary_flags &= ~128u;
      state_bits = (state_bits & ~(3u << 22u));
      continue;
    }
    break;
  }

  if (partial_abort) {
    trace_records_out[rec_base] = vec4u(0u, GLASS_UNRESOLVED, GLASS_UNRESOLVED, 0u);
    for (var plane = 1u; plane < GLASS_RECORD_VEC4S; plane++) {
      trace_records_out[rec_base + plane] = vec4u(0u);
    }
    if (refr_share_mask != 0u || refr_partner_mask != 0u) {
      let quad_base_lane = lane & ~9u;
      for (var b = 0u; b < 4u; b++) {
        if ((refr_share_mask & (1u << b)) != 0u) {
          let sib_rec = (quad_base_lane | (((b >> 1u) << 3u) | (b & 1u))) * GLASS_RECORD_VEC4S;
          trace_records_out[sib_rec] = vec4u(0u, GLASS_UNRESOLVED, GLASS_UNRESOLVED, 0u);
          for (var plane = 1u; plane < GLASS_RECORD_VEC4S; plane++) {
            trace_records_out[sib_rec + plane] = vec4u(0u);
          }
        }
        if ((refr_partner_mask & (1u << b)) != 0u) {
          let psib_rec = ((quad_base_lane ^ 2u) | (((b >> 1u) << 3u) | (b & 1u))) * GLASS_RECORD_VEC4S;
          trace_records_out[psib_rec] = vec4u(0u, GLASS_UNRESOLVED, GLASS_UNRESOLVED, 0u);
          for (var plane = 1u; plane < GLASS_RECORD_VEC4S; plane++) {
            trace_records_out[psib_rec + plane] = vec4u(0u);
          }
        }
      }
    } else if (partner_piggybacks) {
      let partner_rec = (lane ^ 1u) * GLASS_RECORD_VEC4S;
      trace_records_out[partner_rec] = vec4u(0u, GLASS_UNRESOLVED, GLASS_UNRESOLVED, 0u);
      for (var plane = 1u; plane < GLASS_RECORD_VEC4S; plane++) {
        trace_records_out[partner_rec + plane] = vec4u(0u);
      }
    }
    return;
  }

  let exact_sun_bit = ((primary_flags >> 4u) & 3u) << 29u;
  let exact_punc0_bits = (primary_flags >> 28u) & 3u;
  let final_slab_idx = (state_bits >> 24u) & 3u;
  let has_single_disp = (primary_flags & 2u) != 0u && (state_bits & (1u << 29u)) != 0u && final_slab_idx == 0u && (primary_flags & 8u) == 0u;
  let out_meta = select(0u, disp_meta, has_single_disp) | exact_sun_bit;
  if (refl_code == GLASS_HISTORY_REUSE) {
    reflection_hit = vec4u(saved_refl_hist, 0u, 0u);
  }
  let out_r0 = vec4u(th_rgb9e5, final_code, refl_code, rc_oct_encode(ray_d));
  let out_r1 = vec4u(bitcast<u32>(ray_o.x), bitcast<u32>(ray_o.y), bitcast<u32>(ray_o.z), out_meta);
  let vm_trace_meta = (primary_flags & 8u) | (final_slab_idx << 4u) | (medium.y << 16u);
  let out_r2 = vec4u(extra_rad_rgb9e5, exact_punc0_bits | punc0_tint_rgb24, rc_pack_rgb9e5(extra_refl_rgb), vm_trace_meta);
  trace_records_out[rec_base] = out_r0;
  trace_records_out[rec_base + 1u] = out_r1;
  trace_records_out[rec_base + 2u] = out_r2;
  trace_records_out[rec_base + 3u] = transmission_hit;
  trace_records_out[rec_base + 4u] = reflection_hit;
  let dir_idx = glass_delta_direction_index(rec_base);
  let dir_val = select(vec4u(0u), vec4u(bitcast<vec3u>(ray_d), 1u), (primary_flags & 256u) != 0u);
  if (dir_idx != 0xffffffffu) {
    trace_records_out[dir_idx] = dir_val;
  }
  if (refr_share_mask != 0u || refr_partner_mask != 0u) {
    let quad_base_lane = lane & ~9u;
    let leader_lx = i32(pixel_lane & 7u);
    let leader_ly = i32(pixel_lane >> 3u);
    let is_scr_fc = glass_screen_result(final_code);
    let fc_sx = i32(final_code & 0x7fffu);
    let fc_sy = i32((final_code >> 15u) & 0x3fffu);
    for (var b = 0u; b < 4u; b++) {
      if ((refr_share_mask & (1u << b)) != 0u) {
        let sib_lane = quad_base_lane | (((b >> 1u) << 3u) | (b & 1u));
        let sib_rec = sib_lane * GLASS_RECORD_VEC4S;
        let s_saved = trace_records_out[sib_rec];
        let s_keep_refl = glass_screen_result(s_saved.z) || s_saved.z == GLASS_HISTORY_REUSE || s_saved.z == GLASS_ESCAPED;
        let s_refl = select(refl_code, s_saved.z, s_keep_refl);
        var s_fc = final_code;
        if (is_scr_fc) {
          let sib_pl = sib_lane & 63u;
          let dxy = vec2i(i32(sib_pl & 7u) - leader_lx, i32(sib_pl >> 3u) - leader_ly);
          let spx_sh = clamp(vec2i(fc_sx, fc_sy) + dxy, vec2i(0), vec2i(dims) - vec2i(1));
          let sz_sh = textureLoad(opaque_depth, spx_sh, 0);
          let sib_px = tile8_xy * 8u + vec2u(sib_pl & 7u, sib_pl >> 3u);
          let sib_gz = textureLoad(glass_depth, vec2i(sib_px), 0);
          if (sz_sh > 0.0 && sz_sh < sib_gz) {
            s_fc = 0x80000000u | ((u32(spx_sh.y) & 0x3fffu) << 15u) | (u32(spx_sh.x) & 0x7fffu);
          }
        }
        trace_records_out[sib_rec] = vec4u(s_saved.x, s_fc, s_refl, out_r0.w);
        trace_records_out[sib_rec + 1u] = out_r1;
        trace_records_out[sib_rec + 2u] = out_r2;
        trace_records_out[sib_rec + 3u] = transmission_hit;
        if (s_saved.z != GLASS_HISTORY_REUSE) {
          trace_records_out[sib_rec + 4u] = reflection_hit;
        }
        let s_dir_idx = glass_delta_direction_index(sib_rec);
        if (s_dir_idx != 0xffffffffu) {
          trace_records_out[s_dir_idx] = dir_val;
        }
      }
      if ((refr_partner_mask & (1u << b)) != 0u) {
        let psib_lane = (quad_base_lane ^ 2u) | (((b >> 1u) << 3u) | (b & 1u));
        let psib_rec = psib_lane * GLASS_RECORD_VEC4S;
        let ps_saved = trace_records_out[psib_rec];
        let ps_keep_refl = glass_screen_result(ps_saved.z) || ps_saved.z == GLASS_HISTORY_REUSE || ps_saved.z == GLASS_ESCAPED;
        let ps_refl = select(refl_code, ps_saved.z, ps_keep_refl);
        var ps_fc = final_code;
        if (is_scr_fc) {
          let psib_pl = psib_lane & 63u;
          let dxy = vec2i(i32(psib_pl & 7u) - leader_lx, i32(psib_pl >> 3u) - leader_ly);
          let spx_sh = clamp(vec2i(fc_sx, fc_sy) + dxy, vec2i(0), vec2i(dims) - vec2i(1));
          let sz_sh = textureLoad(opaque_depth, spx_sh, 0);
          let psib_px = tile8_xy * 8u + vec2u(psib_pl & 7u, psib_pl >> 3u);
          let psib_gz = textureLoad(glass_depth, vec2i(psib_px), 0);
          if (sz_sh > 0.0 && sz_sh < psib_gz) {
            ps_fc = 0x80000000u | ((u32(spx_sh.y) & 0x3fffu) << 15u) | (u32(spx_sh.x) & 0x7fffu);
          }
        }
        trace_records_out[psib_rec] = vec4u(ps_saved.x, ps_fc, ps_refl, out_r0.w);
        trace_records_out[psib_rec + 1u] = out_r1;
        trace_records_out[psib_rec + 2u] = out_r2;
        trace_records_out[psib_rec + 3u] = transmission_hit;
        if (ps_saved.z != GLASS_HISTORY_REUSE) {
          trace_records_out[psib_rec + 4u] = reflection_hit;
        }
        let ps_dir_idx = glass_delta_direction_index(psib_rec);
        if (ps_dir_idx != 0xffffffffu) {
          trace_records_out[ps_dir_idx] = dir_val;
        }
      }
    }
  } else if (partner_piggybacks) {
    let partner_rec = (lane ^ 1u) * GLASS_RECORD_VEC4S;
    let p_saved = trace_records_out[partner_rec];
    let p_keep_refl = glass_screen_result(p_saved.z) || p_saved.z == GLASS_HISTORY_REUSE || p_saved.z == GLASS_ESCAPED;
    let p_refl = select(refl_code, p_saved.z, p_keep_refl);
    trace_records_out[partner_rec] = vec4u(p_saved.x, final_code, p_refl, out_r0.w);
    trace_records_out[partner_rec + 1u] = out_r1;
    trace_records_out[partner_rec + 2u] = out_r2;
    trace_records_out[partner_rec + 3u] = transmission_hit;
    if (p_saved.z != GLASS_HISTORY_REUSE) {
      trace_records_out[partner_rec + 4u] = reflection_hit;
    }
    let p_dir_idx = glass_delta_direction_index(partner_rec);
    if (p_dir_idx != 0xffffffffu) {
      trace_records_out[p_dir_idx] = dir_val;
    }
  }
}
`;
}
export function solidGlassRefractionWgsl(
  withCwbvh: boolean,
  withFog: boolean,
  lightingTerms = false,
  withSharc = false,
  withWpo = false,
  rgbExtinction = false,
  directionalIncident = false,
  bankCount = 1,
  analyticFog = false,
  withAuthoredSky = true
): string {
  const useAnalyticFog = withFog && analyticFog && !rgbExtinction && !directionalIncident;
  const cwbvhBlock = withCwbvh
    ? /* wgsl */ `
${GLASS_TRACE_RECORD_WGSL}
struct GiCwbvh8ShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}
struct GiCore8MetaConfig {
  limits: vec4u,
  offsets0: vec4u,
  offsets1: vec4u,
  counts: vec4u,
  offsets2: vec4u,
  ${withWpo ? "offsets3: vec4u," : ""}
}
struct GlassHitNormals {
  worldNormal: vec3f,
  worldGeomNormal: vec3f,
}
${giSplitResidentBanksWgsl(1, 0, 14, bankCount, "glass_core_v5")}
@group(1) @binding(1) var<storage, read> shi_core_meta: array<u32>;
@group(1) @binding(2) var<uniform> shi_core_cfg: GiCore8MetaConfig;

fn glass_core_meta_word(word: u32) -> u32 {
  return shi_core_meta[word];
}
fn glass_core_meta_len() -> u32 {
  return arrayLength(&shi_core_meta);
}
${giV5ClusterDecodeHelpersWgsl(
  "glass_core_v5",
  "glass_core_v5_bank_word",
  "glass_core_v5_bank_len",
  "glass_core_meta_word",
  "glass_core_meta_len"
)}
fn glass_core_meta_base() -> u32 {
  return shi_core_cfg.offsets1.z + shi_core_cfg.limits.z;
}
fn glass_core_orig_tri(hitRef: u32) -> u32 {
  let clusterIdx = hitRef >> 7u;
  if (clusterIdx >= shi_core_cfg.offsets1.w) {
    return 0xffffffffu;
  }
  return glass_core_v5_cluster_orig_tri(
    shi_core_cfg.offsets1.z,
    glass_core_meta_base(),
    clusterIdx,
    hitRef & 127u
  );
}
${withWpo ? /* wgsl */ `
${worldWpoVertexWgsl(1,11,12,13)}
fn shi_wpo_word(at:u32)->u32{return shi_core_meta[shi_core_cfg.offsets3.x+at];}
fn shi_wpo_word_count()->u32{return shi_core_cfg.offsets3.y;}
${worldWpoAuxReadWgsl("shi_wpo_word","shi_wpo_word_count")}
fn shi_wpo_affine(ord:u32,word:u32)->vec4f{
  let base=shi_core_cfg.offsets0.z+ord*44u+word;
  return bitcast<vec4f>(vec4u(shi_core_meta[base],shi_core_meta[base+1u],
    shi_core_meta[base+2u],shi_core_meta[base+3u]));
}
fn shi_wpo_instance(ord:u32)->WorldWpoInstance{
  let bmin=shi_wpo_affine(ord,${GPU_INSTANCE_RECORD_OFFSETS.bounds_min/4}u);
  let bmax=shi_wpo_affine(ord,${GPU_INSTANCE_RECORD_OFFSETS.bounds_max/4}u);
  return WorldWpoInstance(
    shi_wpo_affine(ord,${GPU_INSTANCE_RECORD_OFFSETS.current_affine/4}u),
    shi_wpo_affine(ord,${GPU_INSTANCE_RECORD_OFFSETS.current_affine/4+4}u),
    shi_wpo_affine(ord,${GPU_INSTANCE_RECORD_OFFSETS.current_affine/4+8}u),
    bmin.xyz,bmax.xyz,bitcast<u32>(bmax.w));
}
` : ""}

fn shi_optics_count() -> u32 {
  return shi_core_cfg.counts.y;
}
fn shi_load_optics(slot: u32) -> GiCwbvh8ShadowOptics {
  let b = shi_core_cfg.offsets1.x + slot * 12u;
  return GiCwbvh8ShadowOptics(
    vec4f(
      bitcast<f32>(shi_core_meta[b]),
      bitcast<f32>(shi_core_meta[b + 1u]),
      bitcast<f32>(shi_core_meta[b + 2u]),
      bitcast<f32>(shi_core_meta[b + 3u])
    ),
    vec4u(
      shi_core_meta[b + 4u],
      shi_core_meta[b + 5u],
      shi_core_meta[b + 6u],
      shi_core_meta[b + 7u]
    ),
    vec4u(
      shi_core_meta[b + 8u],
      shi_core_meta[b + 9u],
      shi_core_meta[b + 10u],
      shi_core_meta[b + 11u]
    )
  );
}
fn shi_inst_mat_slot(ord: u32) -> u32 {
  return shi_core_meta[shi_core_cfg.offsets0.z + ord * 44u + 1u];
}
fn shi_inst_flags(ord: u32) -> u32 {
  return shi_core_meta[shi_core_cfg.offsets0.z + ord * 44u + 2u];
}
fn shi_w2o_elem(ord: u32, idx: u32) -> f32 {
  return bitcast<f32>(shi_core_meta[shi_core_cfg.offsets0.w + ord * 32u + 12u + idx]);
}

fn glass_authored_profile_base(slot:u32)->u32{
  ${withAuthoredSky ? `let profile_count=shi_core_cfg.offsets2.w;
  for(var i=0u;i<profile_count;i++){
    let at=shi_core_cfg.offsets2.z+i*${AUTHORED_MATERIAL_PROFILE_WORDS}u;
    if(shi_core_meta[at]==slot){return at+1u;}
  }` : ""}
  return 0xffffffffu;
}
fn glass_decode_tri_normals(hit: GlassPostHit) -> GlassHitNormals {
  if ((hit.triIdx & 0x80000000u) != 0u) {
    let proxyAxis = (hit.triIdx >> 1u) & 3u;
    let proxySign = select(1.0, -1.0, (hit.triIdx & 1u) != 0u);
    var proxyN = vec3f(0.0, 1.0, 0.0);
    if ((hit.triIdx & 8u) == 0u) {
      proxyN = select(
        select(vec3f(0.0, 0.0, proxySign), vec3f(0.0, proxySign, 0.0), proxyAxis == 1u),
        vec3f(proxySign, 0.0, 0.0),
        proxyAxis == 0u
      );
    } else {
      let baseElem = min(proxyAxis, 2u);
      let ord = hit.ord;
      let col = vec3f(
        shi_w2o_elem(ord, baseElem),
        shi_w2o_elem(ord, 4u + baseElem),
        shi_w2o_elem(ord, 8u + baseElem)
      ) * proxySign;
      let colLen2 = dot(col, col);
      proxyN = select(vec3f(0.0, 1.0, 0.0), col * inverseSqrt(colLen2), colLen2 > 1.0e-18);
    }
    return GlassHitNormals(proxyN, proxyN);
  }
  let clusterIdx = hit.triIdx >> 7u;
  let origLane = hit.triIdx & 127u;
  if (clusterIdx >= shi_core_cfg.offsets1.w) {
    return GlassHitNormals(vec3f(0.0, 1.0, 0.0), vec3f(0.0, 1.0, 0.0));
  }
  let metaBase = glass_core_meta_base();
  let tri = glass_core_v5_load_cluster_tri(shi_core_cfg.offsets1.z, metaBase, clusterIdx, origLane);
  if (!tri.valid) {
    return GlassHitNormals(vec3f(0.0, 1.0, 0.0), vec3f(0.0, 1.0, 0.0));
  }
  let v0 = tri.v0;
  let e1 = tri.v1 - v0;
  let e2 = tri.v2 - v0;
  let local_n = cross(e1, e2);
  let ord = hit.ord;
  let ord_flags = shi_inst_flags(ord);
  let m0 = vec3f(shi_w2o_elem(ord, 0u), shi_w2o_elem(ord, 1u), shi_w2o_elem(ord, 2u));
  let m1 = vec3f(shi_w2o_elem(ord, 4u), shi_w2o_elem(ord, 5u), shi_w2o_elem(ord, 6u));
  let m2 = vec3f(shi_w2o_elem(ord, 8u), shi_w2o_elem(ord, 9u), shi_w2o_elem(ord, 10u));
  var wgn = vec3f(dot(m0, local_n), dot(m1, local_n), dot(m2, local_n));
  if ((ord_flags & ${GPU_INSTANCE_FLAGS.MirrorHandedness}u) != 0u) {
    wgn = -wgn;
  }
  let wgl2 = dot(wgn, wgn);
  let geom_n = select(vec3f(0.0, 1.0, 0.0), wgn * inverseSqrt(max(wgl2, 1.0e-18)), wgl2 > 1.0e-18);
  var surf_n = geom_n;
  if (shi_core_cfg.counts.w > 0u) {
    let ls = glass_core_v5_cluster_smooth_normal(metaBase, clusterIdx, origLane, hit.baryUV);
    if (dot(ls, ls) > 1.0e-12) {
      var wsn = vec3f(dot(m0, ls), dot(m1, ls), dot(m2, ls));
      let wsl2 = dot(wsn, wsn);
      if (wsl2 > 1.0e-12) {
        wsn *= inverseSqrt(wsl2);
        if (dot(wsn, geom_n) < 0.0) {
          wsn = -wsn;
        }
        surf_n = wsn;
      }
    }
  }
  ${withWpo ? /* wgsl */ `
  if (ord_flags & ${GPU_INSTANCE_FLAGS.WindAnimated}u) != 0u && foliage_wind_is_active() {
    let firstTri = glass_core_v5_cluster_first_tri(shi_core_cfg.offsets1.z, metaBase, clusterIdx);
    if (firstTri == 0xffffffffu) {
      return GlassHitNormals(vec3f(0.0), vec3f(0.0));
    }
    let attrs = world_wpo_aux_triangle_from_index(firstTri + origLane, origLane);
    if (!attrs.valid) {
      return GlassHitNormals(vec3f(0.0), vec3f(0.0));
    }
    let instance = shi_wpo_instance(ord);
    let w0 = world_wpo_vertex(v0, attrs.normal.x, attrs.color.x, attrs.hasColor, instance);
    let w1 = world_wpo_vertex(tri.v1, attrs.normal.y, attrs.color.y, attrs.hasColor, instance);
    let w2 = world_wpo_vertex(tri.v2, attrs.normal.z, attrs.color.z, attrs.hasColor, instance);
    let geom = cross(w1 - w0, w2 - w0);
    let len2 = dot(geom, geom);
    if !(len2 > 1.0e-18) {
      return GlassHitNormals(vec3f(0.0), vec3f(0.0));
    }
    let wgn = geom * inverseSqrt(len2);
    let bw = max(0.0, 1.0 - hit.baryUV.x - hit.baryUV.y);
    let ls = world_wpo_oct_decode(attrs.normal.x) * bw + world_wpo_oct_decode(attrs.normal.y) * hit.baryUV.x + world_wpo_oct_decode(attrs.normal.z) * hit.baryUV.y;
    let sn = vec3f(dot(m0, ls), dot(m1, ls), dot(m2, ls));
    let sl2 = dot(sn, sn);
    var wn = wgn;
    if sl2 > 1.0e-12 {
      let unit = sn * inverseSqrt(sl2);
      wn = select(unit, -unit, dot(unit, wgn) < 0.0);
    }
    return GlassHitNormals(wn, wgn);
  }` : ""}
  return GlassHitNormals(surf_n, geom_n);
}
`
    : /* wgsl */ `
struct GiCwbvh8ShadowOptics {
  sigmaAIor: vec4f,
  optMeta: vec4u,
  surfaceMeta: vec4u,
}
@group(1) @binding(0) var<storage, read> shi_fallback_optics: array<GiCwbvh8ShadowOptics>;
fn shi_optics_count() -> u32 {
  return arrayLength(&shi_fallback_optics);
}
fn shi_load_optics(slot: u32) -> GiCwbvh8ShadowOptics {
  return shi_fallback_optics[slot];
}
`;

  const fogBlock = withFog
    ? useAnalyticFog
      ? /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${FOG_ANALYTIC_HOISTED_WGSL}
@group(2) @binding(0) var<uniform> fog_params: FogParameters;
@group(2) @binding(1) var<uniform> env_params: PhysicalEnvironmentParameters;
@group(2) @binding(3) var fog_trans_lut: texture_2d<f32>;
@group(2) @binding(4) var fog_sky_irr_lut: texture_2d<f32>;
var<workgroup> wg_gfog_lit: FogHoistedLighting;
`
      : /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}
${rgbExtinction?FOG_RGB_CAMERA_WGSL:""}
${fogOffAxisQualifiedWgsl(rgbExtinction,directionalIncident)}
${directionalIncident?"@group(2) @binding(8) var<storage,read> fog_incident:array<u32>; @group(2) @binding(9) var fog_sky_view_lut:texture_2d<f32>;":""}
@group(2) @binding(0) var<uniform> fog_params: FogParameters;
@group(2) @binding(1) var<uniform> env_params: PhysicalEnvironmentParameters;
@group(2) @binding(2) var fog_scatter_3d: texture_3d<f32>;
@group(2) @binding(3) var fog_trans_lut: texture_2d<f32>;
@group(2) @binding(4) var fog_sky_irr_lut: texture_2d<f32>;
@group(2) @binding(5) var fog_integrated_3d:texture_3d<f32>;
${rgbExtinction?`@group(2) @binding(6) var fog_extinction_3d:texture_3d<f32>;
@group(2) @binding(7) var fog_integrated_transmittance_3d:texture_3d<f32>;`:""}
`
    : "";

  const sharcGroupIdx = withFog ? 3 : 2;
  const sharcBlock = withSharc
    ? /* wgsl */ `
const GLASS_SHARC_CAPACITY: u32 = ${GI_SURFACE_CACHE_CAPACITY}u;
const GLASS_SHARC_S0: f32 = ${GI_SURFACE_CACHE_S0};
const GLASS_SHARC_D0: f32 = ${GI_SURFACE_CACHE_D0};
const GLASS_SHARC_KEY_EMPTY: u32 = ${GI_SURFACE_CACHE_KEY_EMPTY}u;
const GLASS_SHARC_STATE_READY: u32 = ${GI_SURFACE_CACHE_STATE.ready}u;

struct GlassSharcWorldUniform {
  sunDirection: vec4f,
  sunIrradiance: vec4f,
  referenceCamera: vec4f,
}

@group(${sharcGroupIdx}) @binding(0) var<storage, read> glass_sharc_keys: array<u32>;
@group(${sharcGroupIdx}) @binding(1) var<storage, read> glass_sharc_life: array<u32>;
@group(${sharcGroupIdx}) @binding(2) var<storage, read> glass_sharc_geometry: array<u32>;
@group(${sharcGroupIdx}) @binding(3) var<storage, read> glass_sharc_indirect: array<u32>;
@group(${sharcGroupIdx}) @binding(4) var<uniform> glass_sharc_world: GlassSharcWorldUniform;

fn glass_sharc_mix32(input: u32) -> u32 {
  var x = input;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

fn glass_sharc_combine(seed: u32, value: u32) -> u32 {
  return glass_sharc_mix32(seed ^ glass_sharc_mix32(value));
}

fn glass_sharc_axis(n: vec3f) -> u32 {
  let a = abs(n);
  if (a.x >= a.y && a.x >= a.z) {
    return select(1u, 0u, n.x >= 0.0);
  }
  if (a.y >= a.z) {
    return select(3u, 2u, n.y >= 0.0);
  }
  return select(5u, 4u, n.z >= 0.0);
}

fn glass_sharc_read_cell(cell: vec3i, axis: u32, lod: u32) -> vec4f {
  var seed = glass_sharc_mix32(bitcast<u32>(cell.x));
  seed = glass_sharc_combine(seed, bitcast<u32>(cell.y));
  seed = glass_sharc_combine(seed, bitcast<u32>(cell.z));
  seed = glass_sharc_combine(seed, axis * 2654435761u);
  seed = glass_sharc_combine(seed, lod * 2246822519u);
  let raw_cs = glass_sharc_mix32(seed ^ 0x9e3779b9u) | 1u;
  let checksum = select(raw_cs, 3u, raw_cs == 1u);
  let precise_cap = GLASS_SHARC_CAPACITY - 1024u;
  let primary = seed % precise_cap;
  let cell_meta = (axis & 7u) | ((lod & 7u) << 3u);
  let geom_len = arrayLength(&glass_sharc_geometry);
  for (var probe = 0u; probe < 4u; probe++) {
    let slot = 1024u + (primary + probe) % precise_cap;
    let existing = glass_sharc_keys[slot];
    if (existing == GLASS_SHARC_KEY_EMPTY) {
      return vec4f(0.0);
    }
    if (existing == checksum) {
      let id_base = (GLASS_SHARC_CAPACITY + slot) * ${GI_SURFACE_CACHE_IDENTITY_WORDS}u;
      if (
        id_base + 3u < geom_len &&
        glass_sharc_geometry[id_base] == bitcast<u32>(cell.x) &&
        glass_sharc_geometry[id_base + 1u] == bitcast<u32>(cell.y) &&
        glass_sharc_geometry[id_base + 2u] == bitcast<u32>(cell.z) &&
        (glass_sharc_geometry[id_base + 3u] & 63u) == cell_meta
      ) {
        let state = (glass_sharc_life[slot] >> 16u) & 3u;
        if (state == GLASS_SHARC_STATE_READY) {
          let i_base = slot * ${GI_SURFACE_CACHE_INDIRECT_WORDS}u;
          let e_ind = vec3f(
            unpack2x16float(glass_sharc_indirect[i_base]),
            unpack2x16float(glass_sharc_indirect[i_base + 1u]).x
          );
          return vec4f(max(e_ind, vec3f(0.0)), 1.0);
        }
        return vec4f(0.0);
      }
    }
  }
  return vec4f(0.0);
}

fn glass_sharc_bilinear_lod(p: vec3f, axis: u32, lod: u32) -> vec4f {
  let s = GLASS_SHARC_S0 * exp2(f32(lod));
  let gp = p / s;
  let base_n = vec3i(floor(gp));
  var sum_e = vec3f(0.0);
  var sum_w = 0.0;
  var u_f = 0.0;
  var v_f = 0.0;
  var u_0 = 0;
  var v_0 = 0;
  if (axis <= 1u) {
    u_0 = i32(floor(gp.y - 0.5));
    v_0 = i32(floor(gp.z - 0.5));
    u_f = fract(gp.y - 0.5);
    v_f = fract(gp.z - 0.5);
  } else if (axis <= 3u) {
    u_0 = i32(floor(gp.x - 0.5));
    v_0 = i32(floor(gp.z - 0.5));
    u_f = fract(gp.x - 0.5);
    v_f = fract(gp.z - 0.5);
  } else {
    u_0 = i32(floor(gp.x - 0.5));
    v_0 = i32(floor(gp.y - 0.5));
    u_f = fract(gp.x - 0.5);
    v_f = fract(gp.y - 0.5);
  }
  for (var dv = 0; dv <= 1; dv++) {
    let wv = select(1.0 - v_f, v_f, dv == 1);
    for (var du = 0; du <= 1; du++) {
      let wu = select(1.0 - u_f, u_f, du == 1);
      let w = wu * wv;
      var c = base_n;
      if (axis <= 1u) {
        c = vec3i(base_n.x, u_0 + du, v_0 + dv);
      } else if (axis <= 3u) {
        c = vec3i(u_0 + du, base_n.y, v_0 + dv);
      } else {
        c = vec3i(u_0 + du, v_0 + dv, base_n.z);
      }
      let tap = glass_sharc_read_cell(c, axis, lod);
      if (tap.w > 0.5) {
        sum_e += tap.rgb * w;
        sum_w += w;
      }
    }
  }
  if (sum_w > 1.0e-4) {
    return vec4f(sum_e / sum_w, 1.0);
  }
  return vec4f(0.0);
}

fn glass_sharc_nearest_lod(p: vec3f, axis: u32, lod: u32) -> vec4f {
  let cs = GLASS_SHARC_S0 * f32(1u << lod);
  let c = vec3i(floor(p / cs));
  return glass_sharc_read_cell(c, axis, lod);
}

fn glass_sharc_lookup_irradiance(p: vec3f, n: vec3f) -> vec4f {
  if ((params.dims_flags.z & 64u) == 0u || arrayLength(&glass_sharc_keys) < GLASS_SHARC_CAPACITY) {
    return vec4f(0.0);
  }
  let dist = length(p - glass_sharc_world.referenceCamera.xyz);
  let ratio = max(dist, GLASS_SHARC_D0) / GLASS_SHARC_D0;
  let base_lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = glass_sharc_axis(n);
  var res = glass_sharc_nearest_lod(p, axis, base_lod);
  if (res.w < 0.5 && base_lod < 4u) {
    res = glass_sharc_nearest_lod(p, axis, base_lod + 1u);
  }
  return res;
}

fn glass_sharc_lookup_entry_irradiance(p: vec3f, n: vec3f) -> vec4f {
  if ((params.dims_flags.z & 64u) == 0u || arrayLength(&glass_sharc_keys) < GLASS_SHARC_CAPACITY) {
    return vec4f(0.0);
  }
  let dist = length(p - glass_sharc_world.referenceCamera.xyz);
  let ratio = max(dist, GLASS_SHARC_D0) / GLASS_SHARC_D0;
  let base_lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  return glass_sharc_nearest_lod(p, glass_sharc_axis(n), base_lod);
}
`
    : /* wgsl */ `
fn glass_sharc_lookup_irradiance(_p: vec3f, _n: vec3f) -> vec4f {
  return vec4f(0.0);
}
fn glass_sharc_lookup_entry_irradiance(_p: vec3f, _n: vec3f) -> vec4f {
  return vec4f(0.0);
}
`;

  return /* wgsl */ `
const GLASS_PI: f32 = 3.141592653589793;
const GLASS_INV_PI: f32 = 0.31830988618379067;
${OPTICAL_TRANSPORT_WGSL}
${NATIVE_ENVIRONMENT_ATLAS_FAST_WGSL}
${SHARED_SHADOW_VOLUME_CONSUMER_WGSL}
${cwbvhBlock}
${fogBlock}
${sharcBlock}
${glassAuthoredLightSampleWgsl(withAuthoredSky)}
${glassSourceSuffixWgsl("trace_records_in", withAuthoredSky)}
var<workgroup> wg_glass_lights: array<SolidGlassSourceLight, 24>;
var<workgroup> wg_glass_light_count: u32;
fn glass_source_cached(i: u32) -> SolidGlassSourceLight {
  if (i < 24u) {
    return wg_glass_lights[i];
  }
  return glass_source_at(i);
}

struct SolidGlassPunctualLight {
  pos_range: vec4f,
  color_type: vec4f,
  dir_cos_outer: vec4f,
  spot_shadow: vec4f,
}

struct SolidGlassParams {
  inv_view_proj: mat4x4f,
  view_proj: mat4x4f,
  camera_pos_exposure: vec4f,
  sun_dir_active: vec4f,
  sun_irr_sky_scale: vec4f,
  dims_flags: vec4u,
  punctual: array<SolidGlassPunctualLight, ${SOLID_GLASS_MAX_PUNCTUAL_LIGHTS}>,
  prev_view_proj: mat4x4f,
  slice_origin_counts: vec4u,
}

${SOLID_GLASS_ENV_CUBE_STRUCT_WGSL}

@group(0) @binding(0) var<uniform> params: SolidGlassParams;
@group(0) @binding(1) var glass_gbuf: texture_2d<u32>;
@group(0) @binding(2) var glass_depth: texture_depth_2d;
@group(0) @binding(3) var pre_fog_hdr: texture_2d<f32>;
@group(0) @binding(4) var opaque_depth: texture_depth_2d;
@group(0) @binding(5) var sky_spec_ibl: texture_2d<f32>;
@group(0) @binding(6) var linear_sampler: sampler;
@group(0) @binding(7) var shared_shadow_vol: texture_3d<f32>;
@group(0) @binding(8) var<uniform> shared_shadow_params: SharedShadowVolumeParams;
@group(0) @binding(9) var output_hdr: texture_storage_2d<rgba16float, write>;
@group(0) @binding(10) var post_fog_hdr: texture_2d<f32>;
@group(0) @binding(11) var sky_diff_ibl: texture_2d<f32>;
${lightingTerms ? "@group(0) @binding(12) var<storage, read_write> trans_terms: array<vec2u>;" : ""}
@group(0) @binding(13) var active_tiles_tex: texture_2d<u32>;
@group(0) @binding(14) var<storage, read> trace_records_in: array<vec4u>;
@group(0) @binding(15) var optical_vmotion_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(16) var<uniform> env_cube: SolidGlassEnvCube;
@group(0) @binding(17) var<storage,read_write> glass_optical_pending:array<atomic<u32>>;
@group(0) @binding(18) var curr_refl_hist: texture_storage_2d<rg32uint, write>;

fn glass_oct_decode(e: vec2f) -> vec3f {
  var n = vec3f(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  let l2 = dot(n, n);
  return select(vec3f(0.0, 1.0, 0.0), n * inverseSqrt(max(l2, 1.0e-20)), l2 > 1.0e-20);
}

${GLASS_ENV_RADIANCE_WGSL}
fn glass_oct_decode_14(packed14: u32) -> vec3f {
  let qx = f32(packed14 & 0x7fu);
  let qy = f32((packed14 >> 7u) & 0x7fu);
  let e = clamp((vec2f(qx, qy) * (1.0 / 127.0)) * 2.0 - vec2f(1.0), vec2f(-1.0), vec2f(1.0));
  return glass_oct_decode(e);
}

fn glass_unpack_rgb9e5(v: u32) -> vec3f {
  let rm = f32(v & 0x1ffu);
  let gm = f32((v >> 9u) & 0x1ffu);
  let bm = f32((v >> 18u) & 0x1ffu);
  let exp_val = i32((v >> 27u) & 0x1fu) - 24;
  return vec3f(rm, gm, bm) * exp2(f32(exp_val));
}

fn glass_pack_rgb9e5(c_in: vec3f) -> u32 {
  let c = clamp(c_in, vec3f(0.0), vec3f(65408.0));
  let max_c = max(c.r, max(c.g, c.b));
  if (max_c < 1.0e-7) {
    return 0u;
  }
  let exp_shared = clamp(i32(floor(log2(max_c))) + 16, 0, 31);
  let denom = exp2(f32(exp_shared - 24));
  let max_m = i32(floor(max_c / denom + 0.5));
  let adj_exp = select(exp_shared, min(exp_shared + 1, 31), max_m == 512);
  let adj_denom = exp2(f32(adj_exp - 24));
  let rm = u32(clamp(i32(floor(c.r / adj_denom + 0.5)), 0, 511));
  let gm = u32(clamp(i32(floor(c.g / adj_denom + 0.5)), 0, 511));
  let bm = u32(clamp(i32(floor(c.b / adj_denom + 0.5)), 0, 511));
  return rm | (gm << 9u) | (bm << 18u) | (u32(adj_exp) << 27u);
}

fn glass_fresnel_exact(cos_i_in: f32, eta_i: f32, eta_t: f32) -> f32 {
  let ci = clamp(abs(cos_i_in), 0.0, 1.0);
  let sin2_i = max(0.0, 1.0 - ci * ci);
  let eta = eta_i / max(eta_t, 1.0e-6);
  let sin2_t = eta * eta * sin2_i;
  if (sin2_t >= 1.0) {
    return 1.0;
  }
  let ct = sqrt(max(0.0, 1.0 - sin2_t));
  let rs = (eta_i * ci - eta_t * ct) / max(eta_i * ci + eta_t * ct, 1.0e-6);
  let rp = (eta_t * ci - eta_i * ct) / max(eta_t * ci + eta_i * ct, 1.0e-6);
  return clamp(0.5 * (rs * rs + rp * rp), 0.0, 1.0);
}

fn glass_reconstruct_world(pixel: vec2u, dims: vec2u, rz: f32) -> vec3f {
  let uv = (vec2f(pixel) + vec2f(0.5)) / vec2f(dims);
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let w4 = params.inv_view_proj * vec4f(ndc, rz, 1.0);
  return w4.xyz / max(w4.w, 1.0e-7);
}

fn glass_sample_sky(dir: vec3f, roughness: f32) -> vec3f {
  let nd = normalize(dir);
  let room_v_sky = env_cube.sky_meta.x;
  let up_d = normalize(vec3f(nd.x, max(nd.y, 0.008), nd.z));
  let sky_709 = max(
    sample_native_environment_atlas(sky_spec_ibl, linear_sampler, up_d, max(roughness, select(0.35, 0.0, nd.y >= 0.0))) * params.sun_irr_sky_scale.w,
    vec3f(0.0)
  );
  let cube_709 = glass_eval_cube_radiance_709(nd);
  let outdoor_709 = mix(cube_709, sky_709, smoothstep(-0.08, 0.06, nd.y));
  let rad_709 = mix(cube_709, outdoor_709, room_v_sky);
  return eengine_linear_rec709_to_rec2020_fp16_safe(max(rad_709, vec3f(0.0))) * params.camera_pos_exposure.w;
}

// Pure environment lookup for CWBVH-8 rays proven to escape all scene geometry to infinity
// (never diluted with indoor/wall cube_709 via room_v_sky, so upward sky paths through outdoor
// courtyard glass keep true zenith sky color rather than 55% sunlit wall bounce).
fn glass_sample_escaped_sky(dir: vec3f, roughness: f32) -> vec3f {
  let nd = normalize(dir);
  let up_d = normalize(vec3f(nd.x, max(nd.y, 0.004), nd.z));
  let sky_709 = max(
    sample_native_environment_atlas(sky_spec_ibl, linear_sampler, up_d, max(roughness, select(0.35, 0.0, nd.y >= 0.0))) * params.sun_irr_sky_scale.w,
    vec3f(0.0)
  );
  let cube_709 = glass_eval_cube_radiance_709(nd);
  let rad_709 = mix(cube_709, sky_709, smoothstep(-0.08, 0.02, nd.y));
  return eengine_linear_rec709_to_rec2020_fp16_safe(max(rad_709, vec3f(0.0))) * params.camera_pos_exposure.w;
}

${GLASS_INTERFACE_GGX_WGSL}
fn glass_apply_media_segment(rad_rec2020:vec3f,p_start:vec3f,p_end:vec3f,cameraSegment:bool,escaped:bool,pixelUv:vec2f)->vec4f {
  ${
    useAnalyticFog
      ? /* wgsl */ `
  if ((params.dims_flags.z & 2u) != 0u && (params.dims_flags.z & 8u) == 0u) {
    let delta = p_end - p_start;
    let dist = length(delta);
    let dir = delta / max(dist, 1e-6);
    var eff_start = 0.0;
    var t_end = dist;
    var apply_max_op = false;
    if (cameraSegment) {
      eff_start = max(fog_params.camera_forward_and_start.w, 0.0);
      let raw_max = fog_params.height_range_and_flags.y;
      t_end = select(min(dist, raw_max), dist, raw_max <= 0.0);
      apply_max_op = true;
    } else if (escaped) {
      t_end = 1.0e20;
    }
    let seg = fog_eval_analytic_hoisted(
      p_start,
      dir,
      eff_start,
      t_end,
      apply_max_op,
      fog_params,
      env_params,
      wg_gfog_lit
    );
    return vec4f(eengine_apply_optical_transport(rad_rec2020, seg.inscattering * params.camera_pos_exposure.w, seg.transmittance), 1.0);
  }`
      : withFog
        ? /* wgsl */ `
  if ((params.dims_flags.z&2u)!=0u&&(params.dims_flags.z&8u)==0u) {
    var seg:FogOpticalResult;var valid=true;
    if cameraSegment {
      // The primary camera->entry segment owns the real current camera
      // froxel prefix (with true RGB when authored), not secondary HG reuse.
      let delta=p_end-p_start;let distance=length(delta);
      let dir=delta/max(distance,1e-6);
      let depth=dot(delta,fog_params.camera_forward_and_start.xyz);
      seg=${rgbExtinction?"fog_evaluate_unified_lit_rgb":"fog_evaluate_unified_lit"}(pixelUv,p_start,dir,depth,distance,false,1.0,fog_params,env_params,fog_integrated_3d,${rgbExtinction?"fog_integrated_transmittance_3d,":""}fog_trans_lut,fog_sky_irr_lut,linear_sampler);
      ${rgbExtinction?`if fog_is_froxel_enabled(fog_params)&&depth>fog_params.camera_world_and_near.w*0.5 {let uvw=fog_rgb_froxel_uvw(pixelUv,min(depth,fog_params.grid_dims_and_far.w),fog_params);valid=textureSampleLevel(fog_integrated_transmittance_3d,linear_sampler,uvw,0.0).a>=0.999999;}`:""}
    }else if escaped {
      let q=fog_evaluate_escape_qualified(p_start,normalize(p_end-p_start),fog_params,env_params,fog_trans_lut,fog_sky_irr_lut,linear_sampler);
      seg=q.optical;valid=q.valid;
    }else{
      let q=fog_evaluate_off_axis_qualified(p_start,p_end,params.view_proj,fog_params,env_params,fog_scatter_3d,${rgbExtinction?"fog_extinction_3d,":""}fog_trans_lut,fog_sky_irr_lut,${directionalIncident?"fog_sky_view_lut,":""}linear_sampler);
      seg=q.optical;valid=q.valid;
    }
    return vec4f(eengine_apply_optical_transport(rad_rec2020,seg.inscattering*params.camera_pos_exposure.w,seg.transmittance),f32(valid));
  }`
        : ""
  }
  return vec4f(rad_rec2020,1.0);
}

fn glass_eval_sun_vis(p_world: vec3f) -> vec3f {
  if ((params.dims_flags.z & 4u) != 0u && shared_shadow_volume_is_active(shared_shadow_params)) {
    let d_cam = max(length(p_world - params.camera_pos_exposure.xyz), 0.05);
    let q=shared_shadow_volume_sample_world(p_world,d_cam,shared_shadow_params,shared_shadow_vol,linear_sampler); return select(vec3f(0.0),q.rgb,all(q>=vec4f(0.0)));
  }
  return vec3f(1.0);
}

${
  withCwbvh
    ? `// R1.05: Returns raw pre-fog HDR radiance (vec4f(rad, 1.0)) so all off-axis media segments route
// through the single shared glass_apply_media_segment site in main() with exact segment ordering.
fn glass_try_project_prefog(p_world: vec3f, rough: f32, dims: vec2u) -> vec4f {
  let clip = params.view_proj * vec4f(p_world, 1.0);
  if (clip.w <= 1.0e-4) {
    return vec4f(0.0);
  }
  let ndc = clip.xy / clip.w;
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  let hit_rz = clip.z / clip.w;
  if (any(uv < vec2f(0.003)) || any(uv > vec2f(0.997)) || hit_rz <= 0.0) {
    return vec4f(0.0);
  }
  let max_px = vec2i(dims) - vec2i(1);
  let spx = clamp(vec2i(uv * vec2f(dims)), vec2i(0), max_px);
  let s_rz = textureLoad(opaque_depth, spx, 0);
  if (!(s_rz > 0.0 && s_rz <= 1.0 && abs(s_rz - hit_rz) <= max(s_rz * 0.012, 2.5e-5))) {
    return vec4f(0.0);
  }
  // Depth-guarded 2x2 bilinear filtering eliminates sub-pixel integer-snap white snowflakes across
  // fine louvers/walnut slats viewed through refracting glass while strictly preventing silhouette bleed!
  let f_px = uv * vec2f(dims) - vec2f(0.5);
  let p00 = clamp(vec2i(floor(f_px)), vec2i(0), max_px);
  let p10 = clamp(p00 + vec2i(1, 0), vec2i(0), max_px);
  let p01 = clamp(p00 + vec2i(0, 1), vec2i(0), max_px);
  let p11 = clamp(p00 + vec2i(1, 1), vec2i(0), max_px);
  let fr = clamp(f_px - vec2f(p00), vec2f(0.0), vec2f(1.0));
  let b_tol = max(s_rz * 0.018, 3.5e-5);
  let rz00 = textureLoad(opaque_depth, p00, 0);
  let rz10 = textureLoad(opaque_depth, p10, 0);
  let rz01 = textureLoad(opaque_depth, p01, 0);
  let rz11 = textureLoad(opaque_depth, p11, 0);
  let w00 = select(0.0, (1.0 - fr.x) * (1.0 - fr.y), rz00 > 0.0 && abs(rz00 - hit_rz) <= b_tol);
  let w10 = select(0.0, fr.x * (1.0 - fr.y), rz10 > 0.0 && abs(rz10 - hit_rz) <= b_tol);
  let w01 = select(0.0, (1.0 - fr.x) * fr.y, rz01 > 0.0 && abs(rz01 - hit_rz) <= b_tol);
  let w11 = select(0.0, fr.x * fr.y, rz11 > 0.0 && abs(rz11 - hit_rz) <= b_tol);
  let w_bi = w00 + w10 + w01 + w11;
  var rad = vec3f(0.0);
  if (w_bi > 1.0e-5) {
    var rad_sum = vec3f(0.0);
    if (w00 > 0.0) { rad_sum += textureLoad(pre_fog_hdr, p00, 0).rgb * w00; }
    if (w10 > 0.0) { rad_sum += textureLoad(pre_fog_hdr, p10, 0).rgb * w10; }
    if (w01 > 0.0) { rad_sum += textureLoad(pre_fog_hdr, p01, 0).rgb * w01; }
    if (w11 > 0.0) { rad_sum += textureLoad(pre_fog_hdr, p11, 0).rgb * w11; }
    rad = rad_sum / w_bi;
  } else {
    rad = textureLoad(pre_fog_hdr, spx, 0).rgb;
  }
  if (rough > 0.25) {
    let blur_uv = vec2f(rough * rough * 7.0) / vec2f(dims);
    let p_l = clamp(vec2i(clamp(uv - vec2f(blur_uv.x, 0.0), vec2f(0.0), vec2f(0.9999)) * vec2f(dims)), vec2i(0), max_px);
    let p_r = clamp(vec2i(clamp(uv + vec2f(blur_uv.x, 0.0), vec2f(0.0), vec2f(0.9999)) * vec2f(dims)), vec2i(0), max_px);
    let p_u = clamp(vec2i(clamp(uv - vec2f(0.0, blur_uv.y), vec2f(0.0), vec2f(0.9999)) * vec2f(dims)), vec2i(0), max_px);
    let p_d = clamp(vec2i(clamp(uv + vec2f(0.0, blur_uv.y), vec2f(0.0), vec2f(0.9999)) * vec2f(dims)), vec2i(0), max_px);
    var sum_c = rad * 2.0;
    var sum_w = 2.0;
    let r_tol = max(hit_rz * 0.02, 4.0e-5);
    if (abs(textureLoad(opaque_depth, p_l, 0) - hit_rz) <= r_tol) { sum_c += textureLoad(pre_fog_hdr, p_l, 0).rgb; sum_w += 1.0; }
    if (abs(textureLoad(opaque_depth, p_r, 0) - hit_rz) <= r_tol) { sum_c += textureLoad(pre_fog_hdr, p_r, 0).rgb; sum_w += 1.0; }
    if (abs(textureLoad(opaque_depth, p_u, 0) - hit_rz) <= r_tol) { sum_c += textureLoad(pre_fog_hdr, p_u, 0).rgb; sum_w += 1.0; }
    if (abs(textureLoad(opaque_depth, p_d, 0) - hit_rz) <= r_tol) { sum_c += textureLoad(pre_fog_hdr, p_d, 0).rgb; sum_w += 1.0; }
    rad = sum_c / sum_w;
  }
  return vec4f(rad, 1.0);
}

fn glass_shade_world_hit(p_hit: vec3f, view_to_eye: vec3f, mat_slot: u32, nrms: GlassHitNormals, exact_sun: u32, exact_punc0: u32, l_count: u32) -> vec3f {
  ${withAuthoredSky ? `let profile_base=glass_authored_profile_base(mat_slot);
  if(profile_base!=0xffffffffu){
    // Actual reflected/refracted path direction, decoded from the existing ray record.
    // The authored geometric winding has not been flipped toward the receiver.
    let n=nrms.worldGeomNormal;
    let front=select(0.0,1.0,dot(view_to_eye,n)>0.0);
    let le=ee_authored_sky_le(&shi_core_meta,profile_base,view_to_eye,n,front);
    return eengine_linear_rec709_to_rec2020_fp16_safe(le)*params.camera_pos_exposure.w;
  }` : ""}
  var albedo = vec3f(0.72);
  var emissive = vec3f(0.0);
  var f0 = vec3f(0.04);
  var rough = 0.8;
  var metallic = 0.0;
  if (mat_slot < shi_optics_count()) {
    let opt = shi_load_optics(mat_slot);
    albedo = unpack4x8unorm(opt.surfaceMeta.x).rgb;
    emissive = glass_unpack_rgb9e5(opt.surfaceMeta.y);
    let f0r = unpack4x8unorm(opt.surfaceMeta.z);
    f0 = f0r.rgb * f0r.rgb;
    rough = clamp(f0r.w * f0r.w, 0.004, 1.0);
    metallic = unpack4x8unorm(opt.surfaceMeta.w).x;
  }
  let n_s = select(nrms.worldNormal, -nrms.worldNormal, dot(nrms.worldNormal, view_to_eye) < 0.0);
  let n_g = select(nrms.worldGeomNormal, -nrms.worldGeomNormal, dot(nrms.worldGeomNormal, view_to_eye) < 0.0);
  let diff_albedo = albedo * (1.0 - metallic);
  let spec_f0 = mix(f0, albedo, metallic);
  let has_diff = max(diff_albedo.r, max(diff_albedo.g, diff_albedo.b)) > 1.0e-4;
  var irrad = vec3f(0.0);
  var sun_vis = vec3f(1.0);
  var sun_spec = vec3f(0.0);
  if (params.sun_dir_active.w > 0.5) {
    let sun_dir = normalize(params.sun_dir_active.xyz);
    let ndotl = max(dot(n_s, sun_dir), 0.0);
    let need_sun_diff = has_diff && ndotl > 1.0e-4;
    let need_sun_spec = rough < 0.65 && ndotl > 1.0e-4;
    if (need_sun_diff || need_sun_spec) {
      let sun_exact_ok = env_cube.sky_meta.x > 0.15 && exact_sun != 0u;
      if (sun_exact_ok) {
        sun_vis = select(vec3f(0.0), vec3f(1.0), exact_sun == 2u);
      } else {
        sun_vis = glass_eval_sun_vis(p_hit + n_g * 0.18);
      }
      if (need_sun_diff) {
        irrad += params.sun_irr_sky_scale.rgb * sun_vis * ndotl;
      }
      if (need_sun_spec) {
        sun_spec = params.sun_irr_sky_scale.rgb * sun_vis * glass_ggx_spec(n_s, view_to_eye, sun_dir, rough, spec_f0);
      }
    }
  }
  if (has_diff) {
    let shadowSource = select(0xffffffffu, glass_first_shadow_punctual(), l_count > 0u);
    for (var li = 0u; li < l_count; li++) {
      let q = glass_authored_incident(glass_source_cached(li), p_hit, 0xb1u);
      if (any(q.color > vec3f(0.0))) {
        let mode = exact_punc0 & 3u;
        var vis = vec3f(1.0);
        if (li == shadowSource && mode == 1u) { vis = vec3f(0.0); }
        if (li == shadowSource && mode == 3u) {
          vis = vec3f(f32((exact_punc0 >> 8u) & 0xffu), f32((exact_punc0 >> 16u) & 0xffu), f32((exact_punc0 >> 24u) & 0xffu)) * (0.85 / 255.0);
        }
        irrad += q.color * vis * max(dot(n_s, q.direction), 0.0);
      }
    }
    let sharc_irr = glass_sharc_lookup_irradiance(p_hit + n_g * 0.03, n_s);
    if (sharc_irr.w > 0.5) {
      irrad += sharc_irr.rgb;
    } else {
      irrad += glass_eval_cube_irradiance_709(n_s);
    }
  }
  var rad_709 = emissive + diff_albedo * irrad * GLASS_INV_PI + sun_spec;
  // Indirect metallic/dielectric Fresnel specular IBL so refracted bronze pedestals & metallic collars
  // viewed through solid crystal spheres never collapse to black when off-screen!
  let ndv_w = clamp(dot(n_s, view_to_eye), 0.001, 1.0);
  let om_w = 1.0 - ndv_w;
  let om_w2 = om_w * om_w;
  let f_env_w = spec_f0 + (vec3f(1.0) - spec_f0) * ((1.0 - rough) * (1.0 - rough) * om_w2 * om_w2 * om_w);
  let r_w = reflect(-view_to_eye, n_s);
  rad_709 += f_env_w * glass_eval_cube_radiance_709(r_w);
  return eengine_linear_rec709_to_rec2020_fp16_safe(max(rad_709, vec3f(0.0))) * params.camera_pos_exposure.w;
}`
    : ""
}

@compute @workgroup_size(64)
fn main(
  @builtin(workgroup_id) wg_id: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  let dims = params.dims_flags.xy;
  let cam_pos = params.camera_pos_exposure.xyz;
  let pre_exp = max(params.camera_pos_exposure.w, 1.0e-6);
  let total_src_lights = glass_source_count();
  if (lid == 0u) {
    wg_glass_light_count = total_src_lights;
    ${
      useAnalyticFog
        ? `wg_gfog_lit = fog_hoist_workgroup_irradiance(
      cam_pos,
      fog_params,
      env_params,
      fog_trans_lut,
      fog_sky_irr_lut,
      linear_sampler
    );`
        : ""
    }
  }
  if (lid < 24u && lid < total_src_lights) {
    wg_glass_lights[lid] = glass_source_at(lid);
  }
  workgroupBarrier();
  let l_count = workgroupUniformLoad(&wg_glass_light_count);

  // Environment cube & room_v_sky are precomputed ONCE per frame in solidGlassEnvProbeWgsl (0 per-tile barrier/DRAM probe!).
  let packed_tile = textureLoad(active_tiles_tex, vec2i(i32(wg_id.x & 255u), i32(wg_id.x >> 8u)), 0).x;
  let tile8_xy = vec2u(packed_tile & 0xffffu, packed_tile >> 16u);
  let local_xy = vec2u(lid & 7u, lid >> 3u);
  let pixel = tile8_xy * 8u + local_xy;
  if (any(pixel >= dims)) {
    return;
  }
  let px = vec2i(pixel);
  let g_rz = textureLoad(glass_depth, px, 0);
  if (!(g_rz > 0.0 && g_rz <= 1.0)) {
    return;
  }

  let g0 = textureLoad(glass_gbuf, px, 0);
  let mat_slot = g0.w & 0xffffu;
  let n_sh = glass_oct_decode(unpack2x16snorm(g0.x));
  let n_geom = glass_oct_decode(unpack2x16snorm(g0.y));
  let br = unpack4x8unorm(g0.z);
  let base_col = br.rgb * br.rgb;
  let delta_glass = br.a == 0.0;
  let rough = select(clamp(br.a * br.a, 0.002, 1.0),0.0,delta_glass);
  let p_entry = glass_reconstruct_world(pixel, dims, g_rz);
  var v_dir=normalize(cam_pos-p_entry);
  if delta_glass {v_dir=glass_source_primary_wo(p_entry,pixel,dims,params.inv_view_proj,params.view_proj,cam_pos);}
  let n1 = select(n_sh, -n_sh, dot(n_sh, v_dir) < 0.0);
  let ng1 = select(n_geom, -n_geom, dot(n_geom, v_dir) < 0.0);

  var ior = 1.5;
  var raw_slab = 0.0;
  var transmission = 1.0;
  var sigma0 = vec3f(0.0);
  var disp0 = 0.0;
  if (mat_slot < shi_optics_count()) {
    let opt = shi_load_optics(mat_slot);
    sigma0 = max(opt.sigmaAIor.rgb, vec3f(0.0));
    ior = max(opt.sigmaAIor.w, 1.0);
    raw_slab = max(bitcast<f32>(opt.optMeta.x), 0.0);
    disp0 = clamp(bitcast<f32>(opt.optMeta.z), 0.0, 2.0);
    let tr_raw = bitcast<f32>(opt.optMeta.w);
    if (tr_raw > 0.0) {
      transmission = clamp(tr_raw, 0.0, 1.0);
    }
  }

  let cos_i1 = clamp(dot(v_dir, n1), 0.0, 1.0);
  let source_front=dot(n_geom,v_dir)>=0.0;
  let eta_i=select(ior,1.0,!delta_glass||source_front);let eta_t=select(1.0,ior,!delta_glass||source_front);
  let f1 = glass_fresnel_exact(cos_i1, eta_i, eta_t);
  let is_thin = !delta_glass&&raw_slab <= 1.0e-5;
  let r_front = select(f1, (2.0 * f1) / max(1.0 + f1, 1.0e-4), is_thin);
  let refl_dir = reflect(-v_dir, n1);
  let refl_origin = p_entry + ng1 * 0.002;

  var refl_rad = vec3f(0.0);
  var refl_resolved = false;
  var delta_refl_end = -1.0; // No visibility proof until the real trace resolves.
  var delta_refl_escape = false;
  var refl_source_slot=0xffffffffu;var refl_source_tri=0xffffffffu;
  var refr_source_slot=0xffffffffu;var refr_source_tri=0xffffffffu;
  var refl_has_seg = false;
  var refl_escape_seg=false;
  var refl_p0 = vec3f(0.0);
  var refl_p1 = vec3f(0.0);

  var bg_g = vec3f(0.0);
  var trans_has_seg = false;
  var trans_escape_seg=false;
  var trans_p0 = vec3f(0.0);
  var trans_p1 = vec3f(0.0);
  var active_trans = false;
  var throughput = vec3f(0.0);
  var sphere_light_709 = vec3f(0.0);

  var has_disp_eval = false;
  var disp_r_has_seg = false;
  var disp_b_has_seg = false;
  var disp_r_escape_seg=false;var disp_b_escape_seg=false;
  var disp_r_set = false;
  var disp_b_set = false;
  var disp_r_raw = vec3f(0.0);
  var disp_b_raw = vec3f(0.0);
  var disp_r_p0 = vec3f(0.0);
  var disp_r_p1 = vec3f(0.0);
  var disp_b_p0 = vec3f(0.0);
  var disp_b_p1 = vec3f(0.0);
  var disp_th_r = 0.0;
  var disp_th_b = 0.0;
  var disp_valid_r = false;
  var disp_valid_b = false;

  var extra_has_seg = false;
  var extra_rad_2020 = vec3f(0.0);
  var extra_p1 = p_entry;

  var trans_contrib = vec3f(0.0);
  var extra_refl_rgb = vec3f(0.0);
  var exact_sun_mode = 0u;
  var vm_refract_pos = vec3f(0.0);
  var vm_refract_valid = false;
  var vm_refl_dist = 12.0;
  var vm_had_tir = false;
  var vm_multi_slab = false;
  var vm_has_disp = false;
  var optical_pending=${withCwbvh?"false":"true"};
  var hist_refl_ok = false;
  var hist_refl_escape = false;
  ${
    withCwbvh
      ? `let rec_base = (wg_id.x * 64u + lid) * GLASS_RECORD_VEC4S;
  if ((params.dims_flags.z & 1u) != 0u && rec_base + GLASS_RECORD_VEC4S <= glass_trace_record_limit()) {
    let rec0 = trace_records_in[rec_base];
    let rec1 = trace_records_in[rec_base + 1u];
    let rec2 = trace_records_in[rec_base + 2u];
    let extra_rad_709 = glass_unpack_rgb9e5(rec2.x);
    let exact_punc0_packed = rec2.y;
    vm_had_tir = (rec2.w & 8u) != 0u;
    vm_multi_slab = ((rec2.w >> 4u) & 3u) > 0u;

    throughput = glass_unpack_rgb9e5(rec0.x);
    let final_code = rec0.y;
    let refl_code = rec0.z;
    optical_pending=final_code==GLASS_UNRESOLVED||final_code==GLASS_DEFERRED||refl_code==GLASS_UNRESOLVED||refl_code==GLASS_DEFERRED;
    let exactDirection=glass_delta_direction_record(rec_base);
    let exactDeltaDirection=delta_glass&&exactDirection.w==1u;
    let ray_d_rec=select(glass_oct_decode(unpack2x16snorm(rec0.w)),bitcast<vec3f>(exactDirection.xyz),exactDeltaDirection);
    let ray_o_rec = vec3f(bitcast<f32>(rec1.x), bitcast<f32>(rec1.y), bitcast<f32>(rec1.z));
    let out_meta = rec1.w;
    let has_disp_meta = disp0 > 1.0e-4 && (out_meta & 0x80000000u) != 0u;
    exact_sun_mode = (out_meta >> 29u) & 3u;

    var post_r: GlassPostHit;
    var refl_need_world = false;
    var p_rw_saved = vec3f(0.0);
    // 1. Front-surface reflection (screen reproject, exact per-pixel CWBVH world hit, or proven sky escape)
    if (refl_code == GLASS_ESCAPED) {
      refl_rad = glass_sample_escaped_sky(refl_dir, rough);
      delta_refl_end = 1.0e30;
      delta_refl_escape = true;
      refl_has_seg=true;refl_escape_seg=true;refl_p0=refl_origin;refl_p1=refl_origin+refl_dir;
      refl_resolved = true;
    } else if (refl_code == GLASS_HISTORY_REUSE) {
      let h_rec = trace_records_in[rec_base + 4u];
      refl_rad = glass_unpack_rgb9e5(h_rec.x);
      let h_t = unpack2x16float(h_rec.y & 0xffffu).x;
      if (h_t < 0.0) {
        vm_refl_dist = 100.0;
        refl_has_seg = true;
        refl_escape_seg = true;
        refl_p0 = refl_origin;
        refl_p1 = refl_origin + refl_dir;
      } else {
        vm_refl_dist = max(h_t, 0.02);
        refl_has_seg = true;
        refl_p0 = refl_origin;
        refl_p1 = refl_origin + refl_dir * vm_refl_dist;
      }
      refl_resolved = true;
    } else if (glass_screen_result(refl_code)) {
      let sx = i32(refl_code & 0x7fffu);
      let sy = i32((refl_code >> 15u) & 0x3fffu);
      let spx = clamp(vec2i(sx, sy), vec2i(0), vec2i(dims) - vec2i(1));
      let s_rz = textureLoad(opaque_depth, spx, 0);
      let p_refl_0 = glass_reconstruct_world(vec2u(spx), dims, max(s_rz, 1.0e-5));
      let t_rf = max(length(p_refl_0 - refl_origin), 0.02);
      vm_refl_dist = t_rf;
      let p_rf = refl_origin + refl_dir * t_rf;
      if (rough <= 0.25) {
        refl_rad = textureLoad(pre_fog_hdr, spx, 0).rgb;
        refl_has_seg = true;
        refl_p0 = refl_origin;
        refl_p1 = p_rf;
        refl_resolved = true;
      } else {
        let pr_rf = glass_try_project_prefog(p_rf, rough, dims);
        if (pr_rf.w > 0.5) {
          refl_rad = pr_rf.rgb;
          refl_has_seg = true;
          refl_p0 = refl_origin;
          refl_p1 = p_rf;
          refl_resolved = true;
        }
      }
    } else if (refl_code == GLASS_BLOCKED) {
      refl_resolved = true;
    } else if (refl_code == GLASS_UNRESOLVED || refl_code == GLASS_DEFERRED) {
      // Leave refl_resolved = false so sky/env fallback provides clean radiance instead of pitch-black voids.
      refl_resolved = false;
    } else if (refl_code == GLASS_WORLD && (params.dims_flags.z & 16u) == 0u) {
      post_r = glass_decode_world_record(trace_records_in[rec_base + 4u], shi_core_cfg.counts.x, shi_core_cfg.offsets1.w << 7u);
      if(!post_r.valid){optical_pending=true;}
      if (post_r.valid) {
        vm_refl_dist = post_r.hitT;
        delta_refl_end = post_r.hitT;
        if (shi_inst_flags(post_r.ord)&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)!=0u && (post_r.triIdx & 0x80000000u) == 0u {
          refl_source_slot=shi_inst_mat_slot(post_r.ord);
          refl_source_tri=glass_core_orig_tri(post_r.triIdx);
        }
        let p_rw = refl_origin + refl_dir * post_r.hitT;
        p_rw_saved = p_rw;
        refl_has_seg = true;
        refl_p0 = refl_origin;
        refl_p1 = p_rw;
        refl_need_world = true;
      }
      refl_resolved = true;
    }

    // 2. Per-pixel exact refraction
    var cur_rough = rough;
    if (!has_disp_meta) {
      if (vm_multi_slab) {
        let final_mat = rec2.w >> 16u;
        if (final_mat < shi_optics_count()) {
          let rs_f = unpack4x8unorm(shi_load_optics(final_mat).surfaceMeta.z).w;
          cur_rough = clamp(rs_f * rs_f, 0.002, 1.0);
        }
      }
      if (!is_thin) {
        extra_refl_rgb = glass_unpack_rgb9e5(rec2.z);
      }
    }

    var d_internal = raw_slab;
    var first_n_in = -n1;
    var beer_0 = vec3f(1.0);
    var p_exit_px = ray_o_rec;
    var d_air_px = ray_d_rec;
    var has_disp_px = false;
    if (has_disp_meta && !is_thin) {
      d_internal = f32((out_meta >> 14u) & 0xffu) * (2.0 / 255.0);
      first_n_in = glass_oct_decode_14(out_meta & 0x3fffu);
      beer_0 = exp(-sigma0 * max(d_internal, 0.0));
      let d_in_g = refract(-v_dir, n1, 1.0 / ior);
      if (dot(d_in_g, d_in_g) > 1.0e-8) {
        let d_in_gn = normalize(d_in_g);
        let cos2_g = clamp(-dot(d_in_gn, first_n_in), 0.0, 1.0);
        let sin2_2g = ior * ior * max(0.0, 1.0 - cos2_g * cos2_g);
        if (sin2_2g < 1.0) {
          let f2_g = glass_fresnel_exact(cos2_g, ior, 1.0);
          extra_refl_rgb = base_col * beer_0 * ((1.0 - f1) * f2_g * 0.85);
          throughput = base_col * beer_0 * (transmission * (1.0 - f1) * (1.0 - f2_g));
          d_air_px = normalize(refract(d_in_gn, first_n_in, ior));
          p_exit_px = p_entry + d_in_gn * d_internal;
          has_disp_px = true;
        }
      }
    }

    var final_hit_t = -1.0;
    var final_geom_n = vec3f(0.0, 1.0, 0.0);
    var record: GlassPostHit;
    var refr_need_world = false;
    var p_hit_0_saved = vec3f(0.0);
    var hit_exact_sun_saved = 0u;
    var hit_exact_punc0_saved = 0u;
    if (final_code == GLASS_WORLD) {
      record = glass_decode_world_record(trace_records_in[rec_base + 3u], shi_core_cfg.counts.x, shi_core_cfg.offsets1.w << 7u);
      if(!record.valid){optical_pending=true;}
    }
    active_trans = final_code != GLASS_BLOCKED &&
      (final_code != GLASS_WORLD || record.valid) && max(throughput.r, max(throughput.g, throughput.b)) > 1.0e-5;
    if (active_trans) {
      if (final_code == GLASS_UNRESOLVED || final_code == GLASS_DEFERRED) {
        let p_probe_u = p_exit_px + d_air_px * 3.5;
        let pr_u = glass_try_project_prefog(p_probe_u, max(cur_rough, 0.08), dims);
        bg_g = select(glass_sample_sky(d_air_px, max(cur_rough, 0.12)), pr_u.rgb, pr_u.w > 0.5);
        trans_has_seg = true;
        trans_escape_seg = pr_u.w <= 0.5;
        trans_p0 = p_exit_px;
        trans_p1 = select(p_exit_px + d_air_px, p_probe_u, pr_u.w > 0.5);
      } else if (final_code == GLASS_UNTRACED) {
        let op_rz_t = textureLoad(opaque_depth, px, 0);
        let p_bg_t = glass_reconstruct_world(pixel, dims, max(op_rz_t, 1.0e-5));
        if (is_thin) {
          let t_sh = (1.0 - f1) / max(1.0 + f1, 1.0e-4);
          throughput = base_col * (transmission * t_sh);
        }
        bg_g = textureLoad(pre_fog_hdr, px, 0).rgb;
        trans_has_seg = true;
        trans_p0 = p_entry;
        trans_p1 = p_bg_t;
      } else if (glass_screen_result(final_code)) {
        let sx_f = i32(final_code & 0x7fffu);
        let sy_f = i32((final_code >> 15u) & 0x3fffu);
        let spx_f = clamp(vec2i(sx_f, sy_f), vec2i(0), vec2i(dims) - vec2i(1));
        let s_rz_f = textureLoad(opaque_depth, spx_f, 0);
        let p_bg_f = glass_reconstruct_world(vec2u(spx_f), dims, max(s_rz_f, 1.0e-5));
        vm_refract_pos = p_bg_f;
        vm_refract_valid = true;
        final_hit_t = max(length(p_bg_f - ray_o_rec), 0.005);
        final_geom_n = -ray_d_rec;
        if (cur_rough <= 0.25) {
          bg_g = textureLoad(pre_fog_hdr, spx_f, 0).rgb;
        } else {
          let pr_s = glass_try_project_prefog(p_bg_f, cur_rough, dims);
          bg_g = select(textureLoad(pre_fog_hdr, spx_f, 0).rgb, pr_s.rgb, pr_s.w > 0.5);
        }
        trans_has_seg = true;
        trans_p0 = p_exit_px;
        trans_p1 = p_bg_f;
      } else if (final_code == GLASS_ESCAPED) {
        vm_refract_pos = p_exit_px + d_air_px * 100.0;
        vm_refract_valid = true;
        bg_g = glass_sample_escaped_sky(d_air_px, cur_rough);
        trans_has_seg=true;trans_escape_seg=true;trans_p0=p_exit_px;trans_p1=p_exit_px+d_air_px;
      } else if (final_code == GLASS_WORLD) {
        final_hit_t = record.hitT;
        if (shi_inst_flags(record.ord)&${GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement}u)!=0u && (record.triIdx & 0x80000000u) == 0u {
          refr_source_slot=shi_inst_mat_slot(record.ord);
          refr_source_tri=glass_core_orig_tri(record.triIdx);
        }
        let p_hit_0 = ray_o_rec + ray_d_rec * record.hitT;
        p_hit_0_saved = p_hit_0;
        vm_refract_pos = p_hit_0;
        vm_refract_valid = true;
        trans_has_seg = true;
        trans_p0 = p_exit_px;
        trans_p1 = p_hit_0;
        hit_exact_sun_saved = select(0u, exact_sun_mode, transmission >= 0.995);
        hit_exact_punc0_saved = select(0u, exact_punc0_packed, transmission >= 0.995);
        refr_need_world = true;
      }
    }

    // R1.05: Single shared screen reproject + glass_shade_world_hit & glass_decode_tri_normals call site
    // across reflection (bit 0) and refraction (bit 1), deferring V5 cluster vertex/normal decode until miss.
    var wmask = select(0u, 1u, refl_need_world) | select(0u, 2u, refr_need_world);
    var refr_shaded_world = false;
    while (wmask != 0u) {
      let wp = countTrailingZeros(wmask);
      wmask &= wmask - 1u;
      let wp_hit = select(p_hit_0_saved, p_rw_saved, wp == 0u);
      let wp_mat = select(shi_inst_mat_slot(record.ord), shi_inst_mat_slot(post_r.ord), wp == 0u);
      let wp_rough = select(cur_rough, rough, wp == 0u);
      let wp_pr = glass_try_project_prefog(wp_hit, wp_rough, dims);
      var wp_rad = vec3f(0.0);
      if (wp_pr.w > 0.5 && glass_authored_profile_base(wp_mat) == 0xffffffffu) {
        wp_rad = wp_pr.rgb;
      } else if (wp != 0u && (params.dims_flags.z & 16u) != 0u) {
        wp_rad = glass_sample_sky(d_air_px, cur_rough);
      } else {
        let wp_view = select(-ray_d_rec, -refl_dir, wp == 0u);
        var wp_rec = record;
        if (wp == 0u) {
          wp_rec = post_r;
        }
        let wp_nrms = glass_decode_tri_normals(wp_rec);
        if (wp != 0u) {
          final_geom_n = wp_nrms.worldGeomNormal;
          refr_shaded_world = true;
        }
        let wp_sun = select(hit_exact_sun_saved, 0u, wp == 0u);
        let wp_punc = select(hit_exact_punc0_saved, 0u, wp == 0u);
        wp_rad = glass_shade_world_hit(wp_hit, wp_view, wp_mat, wp_nrms, wp_sun, wp_punc, l_count);
      }
      if (wp == 0u) {
        refl_rad = wp_rad;
      } else {
        bg_g = wp_rad;
      }
    }
    hist_refl_ok =
      refl_code == GLASS_ESCAPED ||
      refl_code == GLASS_HISTORY_REUSE ||
      (glass_screen_result(refl_code) && refl_resolved) ||
      (refl_code == GLASS_WORLD && post_r.valid) ||
      refl_code == GLASS_UNRESOLVED;
    hist_refl_escape = refl_escape_seg || refl_code == GLASS_UNRESOLVED;

    if (active_trans) {
      let escaped_source=final_code==GLASS_ESCAPED;
      if delta_glass&&exactDeltaDirection&&escaped_source&&params.sun_dir_active.w>0.5 {
        let solar_radius=0.00465;
        if dot(d_air_px,normalize(params.sun_dir_active.xyz))>=cos(solar_radius){
          sphere_light_709+=params.sun_irr_sky_scale.rgb*(GLASS_INV_PI/pow(sin(solar_radius),2.0));
        }
      }
      let t_wall_l=select(final_hit_t,1e30,escaped_source);
      let lc_t=select(0u,l_count,!delta_glass||exactDeltaDirection);
      for(var li_t=0u;li_t<lc_t;li_t++) {
        sphere_light_709+=glass_source_ray_le(glass_source_cached(li_t),p_exit_px,d_air_px,t_wall_l,escaped_source,refr_source_slot,refr_source_tri);
      }
      if (has_disp_px && raw_slab > 1.0e-5 && disp0 > 1.0e-4 && ior > 1.001) {
        if (final_code == GLASS_WORLD && !refr_shaded_world) {
          final_geom_n = glass_decode_tri_normals(record).worldGeomNormal;
        }
        vm_has_disp = true;
        has_disp_eval = true;
        let delta_n = (ior - 1.0) * (disp0 * 0.05);
        let ior_r = max(1.001, ior - 0.305 * delta_n);
        let ior_b = max(1.001, ior + 0.695 * delta_n);
        let n_plane = select(final_geom_n, -final_geom_n, dot(final_geom_n, ray_d_rec) > 0.0);
        for (var ch = 0u; ch < 2u; ch++) {
          let ch_ior = select(ior_b, ior_r, ch == 0u);
          let f1_c = glass_fresnel_exact(cos_i1, 1.0, ch_ior);
          let d_in_c = refract(-v_dir, n1, 1.0 / ch_ior);
          if (dot(d_in_c, d_in_c) > 1.0e-8) {
            let d_in_n = normalize(d_in_c);
            let cos2_c = clamp(-dot(d_in_n, first_n_in), 0.0, 1.0);
            let sin2_2c = ch_ior * ch_ior * max(0.0, 1.0 - cos2_c * cos2_c);
            if (sin2_2c < 1.0) {
              let f2_c = glass_fresnel_exact(cos2_c, ch_ior, 1.0);
              let d_air_c = normalize(refract(d_in_n, first_n_in, ch_ior));
              let p_ex_c = p_entry + d_in_n * d_internal;
              let th_c = base_col * beer_0 * (transmission * (1.0 - f1_c) * (1.0 - f2_c));
              var ch_set = false;
              var ch_seg = false;var ch_escape=false;
              var ch_raw = vec3f(0.0);
              var ch_p1 = p_ex_c;
              if (final_hit_t > 0.0) {
                let p_hit_g = ray_o_rec + ray_d_rec * final_hit_t;
                let denom = dot(d_air_c, n_plane);
                if (abs(denom) > 0.08) {
                  let t_pl = clamp(dot(p_hit_g - p_ex_c, n_plane) / denom, 0.005, final_hit_t * 2.5 + 1.0);
                  let p_hit_c = p_ex_c + d_air_c * t_pl;
                  let pr_c = glass_try_project_prefog(p_hit_c, cur_rough, dims);
                  if (pr_c.w > 0.5) {
                    ch_raw = pr_c.rgb;
                    ch_set = true;
                    ch_seg = true;
                    ch_p1 = p_hit_c;
                  }
                }
              } else if (final_code == GLASS_ESCAPED) {
                ch_raw = glass_sample_escaped_sky(d_air_c, cur_rough);
                // The green ray's geometric escape is not a certificate for a
                // spectrally different direction. Preserve provisional optics
                // but leave this actual demanded closure unresolved.
                optical_pending=true;ch_set=true;ch_seg=true;ch_escape=true;ch_p1=p_ex_c+d_air_c;
              }
              if (ch == 0u) {
                disp_valid_r = true; disp_th_r = th_c.r; disp_r_set = ch_set; disp_r_has_seg = ch_seg;disp_r_escape_seg=ch_escape;
                disp_r_raw = ch_raw; disp_r_p0 = p_ex_c; disp_r_p1 = ch_p1;
              } else {
                disp_valid_b = true; disp_th_b = th_c.b; disp_b_set = ch_set; disp_b_has_seg = ch_seg;disp_b_escape_seg=ch_escape;
                disp_b_raw = ch_raw; disp_b_p0 = p_ex_c; disp_b_p1 = ch_p1;
              }
            }
          }
        }
      }
    }
    if (max(extra_rad_709.r, max(extra_rad_709.g, extra_rad_709.b)) > 1.0e-6) {
      extra_rad_2020 = eengine_linear_rec709_to_rec2020_fp16_safe(extra_rad_709) * pre_exp;
      extra_has_seg = true;
      extra_p1 = p_exit_px;
    }
  } else`
      : ""
  } {
    // A provisional screen fallback cannot certify the true ordered route.
    optical_pending=true;
    let t_fallback = select(
      exp(-sigma0 * raw_slab) * ((1.0 - f1) * (1.0 - f1)),
      vec3f((1.0 - f1) / max(1.0 + f1, 1.0e-4)),
      is_thin
    );
    let op_rz = textureLoad(opaque_depth, px, 0);
    bg_g = textureLoad(post_fog_hdr, px, 0).rgb;
    if (op_rz > 0.0 && op_rz < g_rz) {
      let p_bg = glass_reconstruct_world(pixel, dims, op_rz);
      vm_refract_pos = p_bg;
      vm_refract_valid = true;
      bg_g = textureLoad(pre_fog_hdr, px, 0).rgb;
      trans_has_seg = true;
      trans_p0 = p_entry;
      trans_p1 = p_bg;
    }
    throughput = base_col * transmission * t_fallback;
    active_trans = true;
  }

  if (!refl_resolved) {
    refl_rad = glass_sample_sky(refl_dir, rough);
  }
  ${
    withCwbvh
      ? `if (all(pixel < textureDimensions(curr_refl_hist))) {
    let curr_ep = env_cube.aux_info.z & 15u;
    let refl_hist_ok = curr_ep != 0u && hist_refl_ok;
    if (refl_hist_ok) {
      let rz_log = clamp((log2(max(g_rz, 1.5258789e-5)) + 16.0) * (4095.0 / 16.0), 0.0, 4095.0);
      let rz12 = u32(round(rz_log)) & 0xfffu;
      let signed_ht = select(clamp(vm_refl_dist, 0.02, 65000.0), -1.0, hist_refl_escape);
      let ht_f16 = pack2x16float(vec2f(signed_ht, 0.0)) & 0xffffu;
      textureStore(curr_refl_hist, px, vec4u(glass_pack_rgb9e5(refl_rad), ht_f16 | (rz12 << 16u) | (curr_ep << 28u), 0u, 0u));
    } else {
      textureStore(curr_refl_hist, px, vec4u(0u));
    }
  }`
      : ""
  }
  var direct_spec_rad = vec3f(0.0);
  var direct_diff_irr_709 = vec3f(0.0);
  let entry_exact_sun = select(0u, exact_sun_mode, transmission < 0.995);
  if (delta_glass && delta_refl_escape && dot(ng1,refl_dir)>=0.0 && params.sun_dir_active.w > 0.5) {
    // Physical solar angular support: direct irradiance is integral of uniform disk Le*cos(theta).
    let solar_radius=0.00465;
    let cos_sun=dot(refl_dir,normalize(params.sun_dir_active.xyz));
    if cos_sun>=cos(solar_radius) {
      direct_spec_rad += eengine_linear_rec709_to_rec2020_fp16_safe(params.sun_irr_sky_scale.rgb*(GLASS_INV_PI/pow(sin(solar_radius),2.0)))*pre_exp;
    }
  }
  if (!delta_glass && params.sun_dir_active.w > 0.5) {
    let sun_dir = normalize(params.sun_dir_active.xyz);
    let ndl_s = max(dot(n1, sun_dir), 0.0);
    if (ndl_s > 1.0e-5) {
      var entry_sun_vis = select(vec3f(0.0), vec3f(1.0), entry_exact_sun == 2u);
      if (entry_exact_sun == 0u) {
        entry_sun_vis = glass_eval_sun_vis(p_entry + ng1 * 0.12);
      }
      let sun_e = params.sun_irr_sky_scale.rgb * entry_sun_vis;
      direct_diff_irr_709 += sun_e * ndl_s;
      let spec_sun = glass_ggx_spec(n1, v_dir, sun_dir, rough, vec3f(1.0));
      direct_spec_rad += eengine_linear_rec709_to_rec2020_fp16_safe(max(sun_e * spec_sun, vec3f(0.0))) * pre_exp;
    }
  }
  for(var li=0u;li<l_count;li++) {
    let pl=glass_source_cached(li);
    if delta_glass {
      if dot(ng1,refl_dir)<0.0 {continue;}
      let le=glass_source_ray_le(pl,refl_origin,refl_dir,delta_refl_end,delta_refl_escape,refl_source_slot,refl_source_tri);
      direct_spec_rad+=eengine_linear_rec709_to_rec2020_fp16_safe(le)*pre_exp;
    } else {
      let q=glass_authored_incident(pl,p_entry,0xd1u);
      if (any(q.color > vec3f(0.0))) {
        let ndl_l = dot(n1, q.direction);
        if (ndl_l > 1.0e-5) {
          direct_diff_irr_709 += q.color * ndl_l;
          let spec = glass_ggx_spec(n1, v_dir, q.direction, rough, vec3f(1.0));
          direct_spec_rad += eengine_linear_rec709_to_rec2020_fp16_safe(max(q.color * spec, vec3f(0.0))) * pre_exp;
        }
      }
    }
  }

  var diff_contrib = vec3f(0.0);
  if (transmission < 0.999) {
    // Query local SHaRC diffuse GI for any glass with non-trivial diffuse albedo (transmission < 0.985,
    // including architectural balustrades at 0.93) so shadowed glass never picks up bright whole-room average haze;
    // near-pure optical crystal (>= 0.985) stays on the hoisted 128-B uniform env cube.
    var ind_irr_709 = glass_eval_cube_irradiance_709(n1);
    if ((1.0 - transmission) * (1.0 - r_front) >= 0.08) {
      let sh_e = glass_sharc_lookup_entry_irradiance(p_entry + ng1 * 0.03, n1);
      ind_irr_709 = select(ind_irr_709, sh_e.rgb, sh_e.w > 0.5);
    }
    let diff_709 = base_col * (direct_diff_irr_709 + ind_irr_709) * GLASS_INV_PI;
    let diff_2020 = eengine_linear_rec709_to_rec2020_fp16_safe(max(diff_709, vec3f(0.0))) * pre_exp;
    diff_contrib = (1.0 - r_front) * (1.0 - transmission) * diff_2020;
  }

  var front_refl_contrib = vec3f(0.0);
  var final_rgb = vec3f(0.0);
  var medium_pending=false;
  ${
    withFog
      ? /* wgsl */ `
  // R1.05: Single shared off-axis media-segment integration loop (EXACTLY 1 glass_apply_media_segment call site).
  // Bitmask visits active segments in strict ascending order (0=refl, 1=refract_g, 2=disp_r, 3=disp_b, 4=extra),
  // then bit 5 assembles surface_rgb and integrates the final cam_pos -> p_entry segment. Inactive segments
  // are skipped at runtime and the data-dependent trip count prevents LLVM loop-unswitch/unroll bloat.
  let fog_enabled_px = (params.dims_flags.z & 2u) != 0u && (params.dims_flags.z & 8u) == 0u;
  var seg_mask = 32u;
  if (fog_enabled_px) {
    seg_mask |= select(0u, 1u, refl_has_seg)
      | select(0u, 2u, trans_has_seg)
      | select(0u, 4u, disp_r_has_seg)
      | select(0u, 8u, disp_b_has_seg)
      | select(0u, 16u, extra_has_seg);
  }
  while (seg_mask != 0u) {
    let seg_id = countTrailingZeros(seg_mask);
    seg_mask &= seg_mask - 1u;
    var seg_active = false;var seg_escape=false;
    var seg_rgb = vec3f(0.0);
    var seg_p0 = vec3f(0.0);
    var seg_p1 = vec3f(0.0);
    if (seg_id == 0u) {
      seg_active = refl_has_seg;seg_escape=refl_escape_seg; seg_rgb = refl_rad; seg_p0 = refl_p0; seg_p1 = refl_p1;
    } else if (seg_id == 1u) {
      seg_active = trans_has_seg;seg_escape=trans_escape_seg; seg_rgb = bg_g; seg_p0 = trans_p0; seg_p1 = trans_p1;
    } else if (seg_id == 2u) {
      seg_active = disp_r_has_seg;seg_escape=disp_r_escape_seg; seg_rgb = disp_r_raw; seg_p0 = disp_r_p0; seg_p1 = disp_r_p1;
    } else if (seg_id == 3u) {
      seg_active = disp_b_has_seg;seg_escape=disp_b_escape_seg; seg_rgb = disp_b_raw; seg_p0 = disp_b_p0; seg_p1 = disp_b_p1;
    } else if (seg_id == 4u) {
      seg_active = extra_has_seg; seg_rgb = extra_rad_2020; seg_p0 = p_entry; seg_p1 = extra_p1;
    } else {
      if (active_trans) {
        if (has_disp_eval) {
          var term_709 = throughput * max(eengine_linear_rec2020_to_rec709(bg_g), vec3f(0.0));
          if (disp_valid_r) {
            let bg_r_709 = max(eengine_linear_rec2020_to_rec709(select(bg_g, disp_r_raw, disp_r_set)), vec3f(0.0));
            term_709.r = disp_th_r * bg_r_709.r;
          }
          if (disp_valid_b) {
            let bg_b_709 = max(eengine_linear_rec2020_to_rec709(select(bg_g, disp_b_raw, disp_b_set)), vec3f(0.0));
            term_709.b = disp_th_b * bg_b_709.b;
          }
          trans_contrib = eengine_linear_rec709_to_rec2020_fp16_safe(max(term_709 + throughput * sphere_light_709 * pre_exp, vec3f(0.0)));
        } else {
          let bg_g_709 = max(eengine_linear_rec2020_to_rec709(bg_g), vec3f(0.0)) + sphere_light_709 * pre_exp;
          trans_contrib = eengine_linear_rec709_to_rec2020_fp16_safe(max(throughput * bg_g_709, vec3f(0.0)));
        }
      }
      if (extra_has_seg) {
        trans_contrib += extra_rad_2020;
      }
      let int_env_709 = mix(
        max(eengine_linear_rec2020_to_rec709(refl_rad) / pre_exp, vec3f(0.0)),
        glass_eval_cube_radiance_709(v_dir),
        select(0.55, 0.15, refl_resolved)
      );
      let int_refl_2020 = eengine_linear_rec709_to_rec2020_fp16_safe(
        max(extra_refl_rgb * int_env_709, vec3f(0.0))
      ) * pre_exp;
      front_refl_contrib = r_front * refl_rad + r_front * direct_spec_rad + int_refl_2020;
      seg_rgb = front_refl_contrib + diff_contrib + trans_contrib;
      seg_active = fog_enabled_px;
      seg_p0 = cam_pos;
      seg_p1 = p_entry;
    }
    if (seg_active) {
      let media=glass_apply_media_segment(seg_rgb,seg_p0,seg_p1,seg_id==5u,seg_escape,(vec2f(pixel)+vec2f(0.5))/vec2f(dims));
      seg_rgb=media.rgb;medium_pending=medium_pending||media.w<=0.5;
    }
    if (seg_id == 0u) {
      refl_rad = seg_rgb;
    } else if (seg_id == 1u) {
      bg_g = seg_rgb;
    } else if (seg_id == 2u) {
      disp_r_raw = seg_rgb;
    } else if (seg_id == 3u) {
      disp_b_raw = seg_rgb;
    } else if (seg_id == 4u) {
      extra_rad_2020 = seg_rgb;
    } else {
      final_rgb = clamp(seg_rgb, vec3f(0.0), vec3f(65504.0));
    }
  }`
      : /* wgsl */ `
  if (active_trans) {
    if (has_disp_eval) {
      var term_709 = throughput * max(eengine_linear_rec2020_to_rec709(bg_g), vec3f(0.0));
      if (disp_valid_r) {
        let bg_r_709 = max(eengine_linear_rec2020_to_rec709(select(bg_g, disp_r_raw, disp_r_set)), vec3f(0.0));
        term_709.r = disp_th_r * bg_r_709.r;
      }
      if (disp_valid_b) {
        let bg_b_709 = max(eengine_linear_rec2020_to_rec709(select(bg_g, disp_b_raw, disp_b_set)), vec3f(0.0));
        term_709.b = disp_th_b * bg_b_709.b;
      }
      trans_contrib = eengine_linear_rec709_to_rec2020_fp16_safe(max(term_709 + throughput * sphere_light_709 * pre_exp, vec3f(0.0)));
    } else {
      let bg_g_709 = max(eengine_linear_rec2020_to_rec709(bg_g), vec3f(0.0)) + sphere_light_709 * pre_exp;
      trans_contrib = eengine_linear_rec709_to_rec2020_fp16_safe(max(throughput * bg_g_709, vec3f(0.0)));
    }
  }
  if (extra_has_seg) {
    trans_contrib += extra_rad_2020;
  }
  let int_env_709 = mix(
    max(eengine_linear_rec2020_to_rec709(refl_rad) / pre_exp, vec3f(0.0)),
    glass_eval_cube_radiance_709(v_dir),
    select(0.55, 0.15, refl_resolved)
  );
  let int_refl_2020 = eengine_linear_rec709_to_rec2020_fp16_safe(
    max(extra_refl_rgb * int_env_709, vec3f(0.0))
  ) * pre_exp;
  front_refl_contrib = r_front * refl_rad + r_front * direct_spec_rad + int_refl_2020;
  final_rgb = clamp(front_refl_contrib + diff_contrib + trans_contrib, vec3f(0.0), vec3f(65504.0));`
  }

  if optical_pending||medium_pending {atomicAdd(&glass_optical_pending[0],1u);}
  ${lightingTerms ? `let post_bg = textureLoad(post_fog_hdr, px, 0);
  textureStore(output_hdr, px, vec4f(final_rgb, post_bg.a));` : `textureStore(output_hdr, px, vec4f(final_rgb, 1.0));`}

  // M6 §2.4 Optical Parallax Virtual MV Contract (rgba16float: xy = jittered v_virt_uv, z = w_dom, w = opt_reactive).
  // Virtual points MUST project along the incoming camera ray (p_entry - v_dir * d) so static frames produce
  // exact v_virt_uv == jitter_delta_uv (0 unjittered MV, 0 speckle) and translating cameras follow 1st-order
  // optical parallax depth (1 / (z_entry + d)). Difference against p_entry prev UV cancels Halton jitter
  // identically to 0.0 px on static cameras, cleanly gating curved-lens / TIR reactivity to actual camera motion.
  var out_vm = vec4f(0.0);
  if ((params.dims_flags.z & 128u) != 0u && (params.dims_flags.z & 256u) == 0u) {
    let curr_uv_vm = (vec2f(pixel) + vec2f(0.5)) / max(vec2f(dims), vec2f(1.0));
    let luma_w = vec3f(0.2126, 0.7152, 0.0722);
    let refl_lum = max(dot(front_refl_contrib, luma_w), 0.0);
    let trans_lum = max(dot(trans_contrib, luma_w), 0.0);
    let total_opt_lum = max(refl_lum + trans_lum, 1.0e-5);
    let w_f = clamp(refl_lum / total_opt_lum, 0.0, 1.0);

    let s_clip = params.prev_view_proj * vec4f(p_entry, 1.0);
    let s_valid = s_clip.w > 1.0e-4;
    let s_prev_uv = select(curr_uv_vm, vec2f(s_clip.x / s_clip.w * 0.5 + 0.5, 0.5 - s_clip.y / s_clip.w * 0.5), s_valid);
    let v_surf_uv = curr_uv_vm - s_prev_uv;

    let p_probe = p_entry - v_dir * 2.0;
    let pr_clip = params.prev_view_proj * vec4f(p_probe, 1.0);
    let pr_valid = pr_clip.w > 1.0e-4 && s_valid;
    let pr_prev_uv = select(s_prev_uv, vec2f(pr_clip.x / pr_clip.w * 0.5 + 0.5, 0.5 - pr_clip.y / pr_clip.w * 0.5), pr_valid);
    let probe_parallax_px = length((pr_prev_uv - s_prev_uv) * vec2f(dims));
    // Gate optical reactivity cleanly above slow sub-pixel crawls (0.18..0.85 px) and cap reactivity ceilings
    // so glass silhouettes retain full 0.67x TSR anti-aliasing instead of collapsing to raw 1-frame jaggies.
    let motion_gate = smoothstep(0.18, 0.85, probe_parallax_px);

    if (!is_thin && !vm_had_tir && !vm_multi_slab && vm_refract_valid && probe_parallax_px < 0.01 && s_valid) {
      let dom_s = select(
        clamp((w_f - 0.35) / 0.55, 0.0, 1.0),
        clamp((1.0 - w_f - 0.25) / 0.55, 0.0, 1.0),
        w_f < 0.55
      );
      out_vm = vec4f(v_surf_uv, dom_s, 0.0);
    } else {
    let p_refl_virt = p_entry - v_dir * clamp(vm_refl_dist, 0.05, 80.0);
    let r_clip = params.prev_view_proj * vec4f(p_refl_virt, 1.0);
    let r_valid = r_clip.w > 1.0e-4;
    let r_prev_uv = select(curr_uv_vm, vec2f(r_clip.x / r_clip.w * 0.5 + 0.5, 0.5 - r_clip.y / r_clip.w * 0.5), r_valid);
    let v_refl_uv = curr_uv_vm - r_prev_uv;

    if (is_thin) {
      // Thin-walled sheet (thickness == 0): background keeps opaque MV (opt_reactive = 0);
      // grazing Fresnel reflection mixes reflection virtual MV & raises modest opt_reactive in dual-lobe transition.
      let refl_dom = smoothstep(0.32, 0.72, w_f) * select(0.0, 1.0, r_valid);
      let dual_lobe_react = smoothstep(0.18, 0.52, w_f) * (1.0 - smoothstep(0.75, 0.95, w_f)) * 0.42 * motion_gate;
      out_vm = vec4f(select(vec2f(0.0), v_refl_uv, refl_dom > 0.01), refl_dom, dual_lobe_react);
    } else if (vm_had_tir || vm_multi_slab) {
      // TIR or nested multi-slab complex optical path: emit glass surface MV during camera motion while capping
      // opt_reactive <= 0.62 so rims stay ghost-free without losing silhouette AA.
      out_vm = vec4f(v_surf_uv, select(0.0, motion_gate, s_valid), clamp(0.48 + 0.14 * w_f, 0.0, 0.62) * motion_gate);
    } else if (vm_refract_valid) {
      let refr_vec = vm_refract_pos - p_entry;
      let refr_dist = clamp(length(refr_vec), 0.05, 80.0);
      let bend_cos = dot(refr_vec / max(length(refr_vec), 1.0e-5), -v_dir);
      // Measure 1-px entry surface normal curvature from glass_gbuf so curved crystal spheres/lenses
      // are detected EVERYWHERE — including the optical-axis center where bend_cos == 1.0 yet a convex
      // lens still forms an inverted real image that moves with the sphere rather than the far background.
      let px_r = select(
        max(px - vec2i(1, 0), vec2i(0)),
        min(px + vec2i(1, 0), vec2i(dims) - vec2i(1)),
        px.x + 1 < i32(dims.x) && textureLoad(glass_depth, px + vec2i(1, 0), 0) > 0.0
      );
      let px_b = select(
        max(px - vec2i(0, 1), vec2i(0)),
        min(px + vec2i(0, 1), vec2i(dims) - vec2i(1)),
        px.y + 1 < i32(dims.y) && textureLoad(glass_depth, px + vec2i(0, 1), 0) > 0.0
      );
      let nr_raw = glass_oct_decode(unpack2x16snorm(textureLoad(glass_gbuf, px_r, 0).x));
      let nb_raw = glass_oct_decode(unpack2x16snorm(textureLoad(glass_gbuf, px_b, 0).x));
      let nr = select(nr_raw, -nr_raw, dot(nr_raw, v_dir) < 0.0);
      let nb = select(nb_raw, -nb_raw, dot(nb_raw, v_dir) < 0.0);
      let surf_curv =
        select(0.0, length(n1 - nr), textureLoad(glass_depth, px_r, 0) > 0.0) +
        select(0.0, length(n1 - nb), textureLoad(glass_depth, px_b, 0) > 0.0);
      let curved_lens = smoothstep(0.003, 0.012, surf_curv);
      let flatness = smoothstep(0.88, 0.985, bend_cos) * (1.0 - curved_lens);
      let p_refr_virt = p_entry - v_dir * (refr_dist * flatness);
      let bg_clip = params.prev_view_proj * vec4f(p_refr_virt, 1.0);
      let bg_valid = bg_clip.w > 1.0e-4;
      let bg_prev_uv = select(curr_uv_vm, vec2f(bg_clip.x / bg_clip.w * 0.5 + 0.5, 0.5 - bg_clip.y / bg_clip.w * 0.5), bg_valid);
      let v_refr_uv = curr_uv_vm - bg_prev_uv;
      let bend_react = max(smoothstep(0.96, 0.76, bend_cos) * 0.48, curved_lens * 0.62) * motion_gate;
      if (w_f < 0.55 && bg_valid) {
        let base_dom = clamp((1.0 - w_f - 0.25) / 0.55, 0.0, 1.0);
        // Curved lenses override opaque background wall MV with lens surface MV during motion.
        let w_dom = max(base_dom, (1.0 - flatness) * motion_gate);
        let opt_react = max((select(0.04, 0.20, vm_has_disp) + smoothstep(0.28, 0.55, w_f) * 0.30) * motion_gate, bend_react);
        out_vm = vec4f(v_refr_uv, w_dom, clamp(opt_react, 0.0, 0.65));
      } else if (r_valid) {
        let w_dom = max(clamp((w_f - 0.35) / 0.55, 0.0, 1.0), (1.0 - flatness) * motion_gate);
        let mv_out = mix(v_surf_uv, v_refl_uv, flatness);
        out_vm = vec4f(mv_out, w_dom, clamp(max((1.0 - w_f) * 0.42 * motion_gate, bend_react), 0.0, 0.65));
      } else {
        out_vm = vec4f(v_surf_uv, select(0.0, motion_gate, s_valid), 0.55 * motion_gate);
      }
    } else {
      out_vm = vec4f(v_surf_uv, select(0.0, motion_gate, s_valid), 0.45 * motion_gate);
    }
    }
  }
  if (all(pixel < textureDimensions(optical_vmotion_out))) {
    textureStore(optical_vmotion_out, px, out_vm);
  }
  ${
    lightingTerms
      ? `{
    let delta_709 = eengine_linear_rec2020_to_rec709(final_rgb - post_bg.rgb) / pre_exp;
    let clamped = clamp(delta_709, vec3f(-65504.0), vec3f(65504.0));
    let idx = pixel.y * dims.x + pixel.x;
    trans_terms[idx] = vec2u(pack2x16float(clamped.rg), pack2x16float(vec2f(clamped.b, 1.0)));
  }`
      : ""
  }
}
`;
}
