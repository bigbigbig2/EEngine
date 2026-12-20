/**
 * W5 + W7 Shared Surface Weather ABI, Precipitation Occlusion Depth Rasterizer,
 * and Post-FSR3 Full-Resolution GPU Precipitation (3-Tier 3D Rain / Snow & Persistent Splashes) WGSL.
 *
 * Architecture highlights:
 * - Single shared 64 B `SurfaceWeatherUniform` and `512x512 depth32float` camera-following
 *   texel-snapped top-down orthographic `PrecipitationOcclusionMap` (covering 80 m x 80 m XZ,
 *   [camY - 60 m, camY + 120 m] Y in Reverse-Z: 1.0 = top, 0.0 = bottom).
 * - Consumes `ViewGeometryExecution` (unified G5 opaque geometry: covers both procedural Mesh
 *   and streamed Virtual Geometry without depending on GI).
 * - Renders 3-tier nested 3D particles and persistent splashes at 1.0x output resolution AFTER
 *   NativeTAA / FSR3 and BEFORE BloomPass (in-place on `reconstructedRadiance`), with 2x2
 *   conservative soft depth testing against internal scene depth for 0.7x FSR3 smear-free rain & snow.
 */
import type { GeometryHierarchyView } from "../../geometry/GeometryHierarchy.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../../gpu/ViewGeometryAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "../resident_geometry.js";
import { cloudBindingsWgsl } from "../clouds.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";
import { GLOBAL_WIND_TYPES_WGSL } from "./wind.js";

export type PrecipitationQuality = "performance" | "balanced" | "quality";

export interface PrecipitationQualitySpec {
  readonly maxParticles: number;
  readonly particleBufferBytes: number;
  readonly indexBufferBytes: number;
}

/** Shared 64 B (4 x vec4f) SurfaceWeatherUniform matching design §4C.2 (consumed by W5 & W7). */
export const SURFACE_WEATHER_UNIFORM_BYTES = 64;

/** Top-down orthographic occlusion map dimensions and world coverage (design §4C.1 / §4C.2). */
export const PRECIPITATION_OCCLUSION_SIZE = 512;
export const PRECIPITATION_OCCLUSION_BYTES =
  PRECIPITATION_OCCLUSION_SIZE * PRECIPITATION_OCCLUSION_SIZE * 4;
/** Packed 2x u16 normalized Reverse-Z depth words consumed by W7 NativeSurface (+0 sampled textures). */
export const PRECIPITATION_OCCLUSION_PACKED_WORDS =
  (PRECIPITATION_OCCLUSION_SIZE * PRECIPITATION_OCCLUSION_SIZE) / 2;
export const PRECIPITATION_OCCLUSION_PACKED_BYTES =
  PRECIPITATION_OCCLUSION_PACKED_WORDS * 4;
/** M5 persistent camera-following 512x512 WorldWeatherClipmap appended at [131072..393215] (+0 extra bindings). */
export const WORLD_WEATHER_CLIPMAP_WORDS =
  PRECIPITATION_OCCLUSION_SIZE * PRECIPITATION_OCCLUSION_SIZE;
export const WORLD_WEATHER_CLIPMAP_BYTES = WORLD_WEATHER_CLIPMAP_WORDS * 4;
export const PRECIPITATION_WEATHER_PACKED_TOTAL_WORDS =
  PRECIPITATION_OCCLUSION_PACKED_WORDS + WORLD_WEATHER_CLIPMAP_WORDS;
export const PRECIPITATION_WEATHER_PACKED_TOTAL_BYTES =
  PRECIPITATION_WEATHER_PACKED_TOTAL_WORDS * 4;
export const WORLD_WEATHER_CLIPMAP_UNIFORM_BYTES = 64;
export const PRECIPITATION_OCCLUSION_HORIZONTAL_SPAN_M = 80.0;
export const PRECIPITATION_OCCLUSION_VERTICAL_SPAN_M = 180.0;
export const PRECIPITATION_OCCLUSION_BELOW_CAM_M = 60.0;
export const PRECIPITATION_OCCLUSION_TEXEL_M =
  PRECIPITATION_OCCLUSION_HORIZONTAL_SPAN_M / PRECIPITATION_OCCLUSION_SIZE;
export const PRECIPITATION_OCCLUSION_XZ_REDRAW_THRESHOLD_M = 8.0;
export const PRECIPITATION_OCCLUSION_Y_REDRAW_THRESHOLD_M = 16.0;

/** Max triangles per G5 ResidentCluster (128 triangles = 384 vertices). */
export const PRECIPITATION_OCCLUSION_MAX_CLUSTER_VERTICES = 128 * 3;
export const PRECIPITATION_OCCLUSION_VIEW_UNIFORM_BYTES = 80;

/** GPU particle struct stride: pos_seed (vec4f) + vel_state (vec4f) = 32 B. */
export const PRECIPITATION_PARTICLE_STRIDE_BYTES = 32;
export const PRECIPITATION_SIM_UNIFORM_BYTES = 192;
export const PRECIPITATION_RENDER_UNIFORM_BYTES = 336;
export const PRECIPITATION_COUNTERS_BYTES = 32;
export const PRECIPITATION_MAX_LOCAL_LIGHTS = 4;

/** W5-R decoupled persistent ground/roof splash ring buffer & GPU-baked optical atlas. */
export const PRECIPITATION_SPLASH_STRIDE_BYTES = 32;
export const PRECIPITATION_MAX_SPLASHES = 2048;
export const PRECIPITATION_SPLASH_CTRL_BYTES = 32;
export const PRECIPITATION_ATLAS_SIZE = 256;

/** Camera-centered toroidal wrap box half-extents in meters (36 m x 22 m x 36 m nominal reference). */
export const PRECIPITATION_BOX_HALF_X_M = 18.0;
export const PRECIPITATION_BOX_HALF_Y_M = 11.0;
export const PRECIPITATION_BOX_HALF_Z_M = 18.0;

/** Three strictly monotonic quality tiers (design §4C.3). */
export const PRECIPITATION_QUALITY_SPECS: Readonly<
  Record<PrecipitationQuality, PrecipitationQualitySpec>
> = Object.freeze({
  performance: Object.freeze({
    maxParticles: 16384,
    particleBufferBytes: 16384 * PRECIPITATION_PARTICLE_STRIDE_BYTES,
    indexBufferBytes: 16384 * 4,
  }),
  balanced: Object.freeze({
    maxParticles: 32768,
    particleBufferBytes: 32768 * PRECIPITATION_PARTICLE_STRIDE_BYTES,
    indexBufferBytes: 32768 * 4,
  }),
  quality: Object.freeze({
    maxParticles: 65536,
    particleBufferBytes: 65536 * PRECIPITATION_PARTICLE_STRIDE_BYTES,
    indexBufferBytes: 65536 * 4,
  }),
});

export interface SurfaceWeatherUniformInput {
  readonly wetness: number;
  readonly puddleLevel: number;
  readonly snowAccumulation: number;
  readonly rainIntensity: number;
  readonly anchorX_m: number;
  readonly anchorTopY_m: number;
  readonly anchorZ_m: number;
  readonly horizontalSpanM?: number;
  readonly verticalSpanM?: number;
  readonly timeSeconds: number;
  readonly occlusionEnabled: boolean;
  readonly clipmapCoatEnabled?: boolean;
  readonly snowSlopeThreshold?: number;
  readonly puddleScale?: number;
  readonly rippleIntensity?: number;
  readonly porosityDefault?: number;
  readonly sparkleIntensity?: number;
}

/**
 * Packs the shared 64-byte `SurfaceWeatherUniform` (exact ABI shared by W5 & W7).
 */
export function packSurfaceWeatherUniform(
  input: SurfaceWeatherUniformInput,
  target = new Float32Array(SURFACE_WEATHER_UNIFORM_BYTES / 4)
): Float32Array<ArrayBuffer> {
  const horizontalSpan = Math.max(
    1.0,
    input.horizontalSpanM ?? PRECIPITATION_OCCLUSION_HORIZONTAL_SPAN_M
  );
  const verticalSpan = Math.max(
    1.0,
    input.verticalSpanM ?? PRECIPITATION_OCCLUSION_VERTICAL_SPAN_M
  );
  target[0] = clamp01(input.wetness);
  target[1] = clamp01(input.puddleLevel);
  target[2] = clamp01(input.snowAccumulation);
  target[3] = clamp01(input.rainIntensity);

  target[4] = input.anchorX_m;
  target[5] = input.anchorTopY_m;
  target[6] = input.anchorZ_m;
  target[7] = 1.0 / horizontalSpan;

  target[8] = verticalSpan;
  target[9] = Number.isFinite(input.timeSeconds) ? input.timeSeconds : 0.0;
  target[10] = input.occlusionEnabled ? (input.clipmapCoatEnabled ? 2.0 : 1.0) : (input.clipmapCoatEnabled ? 1.75 : 0.0);
  target[11] = input.snowSlopeThreshold ?? 0.62;

  target[12] = input.puddleScale ?? 1.0 / 7.5;
  target[13] = clamp01(input.rippleIntensity ?? input.rainIntensity);
  target[14] = clamp01(input.porosityDefault ?? 0.65);
  target[15] = clamp01(input.sparkleIntensity ?? 0.65);
  return target;
}

export interface PrecipitationOcclusionAnchor {
  readonly anchorX_m: number;
  readonly anchorBottomY_m: number;
  readonly anchorTopY_m: number;
  readonly anchorZ_m: number;
  readonly anchorX_world: number;
  readonly anchorBottomY_world: number;
  readonly anchorTopY_world: number;
  readonly anchorZ_world: number;
  readonly horizontalSpanM: number;
  readonly verticalSpanM: number;
  readonly clipFromWorld: Float32Array<ArrayBuffer>;
  readonly hierarchyView: GeometryHierarchyView;
}

/**
 * Computes texel-snapped top-down orthographic anchor, exact WebGPU Reverse-Z `clipFromWorld`,
 * and 6-plane `GeometryHierarchyView` for `ViewGeometryExecution` (kind: "orthographic").
 *
 * Projection guarantees:
 * - World X -> WebGPU framebuffer U: `u = (P_m.x - anchorX_m) / span + 0.5`
 * - World Z -> WebGPU framebuffer V: `v = (P_m.z - anchorZ_m) / span + 0.5` (ndc.y negated for Y-down FB)
 * - World Y -> Reverse-Z [0, 1]: `z = (P_m.y - anchorBottomY_m) / verticalSpan` (1.0 = top, 0.0 = bottom)
 */
export function computePrecipitationOcclusionAnchor(
  cameraWorld: readonly [number, number, number],
  worldToUnit = 0.001,
  horizontalSpanM = PRECIPITATION_OCCLUSION_HORIZONTAL_SPAN_M,
  verticalSpanM = PRECIPITATION_OCCLUSION_VERTICAL_SPAN_M,
  belowCamM = PRECIPITATION_OCCLUSION_BELOW_CAM_M
): PrecipitationOcclusionAnchor {
  const metersPerWorld = Math.max(1e-4, worldToUnit * 1000.0);
  const worldPerMeter = 1.0 / metersPerWorld;

  const camX_m = cameraWorld[0] * metersPerWorld;
  const camY_m = cameraWorld[1] * metersPerWorld;
  const camZ_m = cameraWorld[2] * metersPerWorld;

  const texelM = horizontalSpanM / PRECIPITATION_OCCLUSION_SIZE;
  const anchorX_m = Math.round(camX_m / texelM) * texelM;
  const anchorZ_m = Math.round(camZ_m / texelM) * texelM;
  const anchorBottomY_m = Math.round(camY_m - belowCamM);
  const anchorTopY_m = anchorBottomY_m + verticalSpanM;

  const anchorX_world = anchorX_m * worldPerMeter;
  const anchorBottomY_world = anchorBottomY_m * worldPerMeter;
  const anchorTopY_world = anchorTopY_m * worldPerMeter;
  const anchorZ_world = anchorZ_m * worldPerMeter;

  const spanWorld = horizontalSpanM * worldPerMeter;
  const halfSpanWorld = spanWorld * 0.5;
  const vSpanWorld = verticalSpanM * worldPerMeter;
  const s = 2.0 / spanWorld;
  const invV = 1.0 / vSpanWorld;

  // Column-major mat4x4f:
  // clip.x =  (P.x - anchorX) * s
  // clip.y = -(P.z - anchorZ) * s
  // clip.z =  (P.y - anchorBottomY) * invV
  // clip.w =  1.0
  const clipFromWorld = new Float32Array(16);
  clipFromWorld[0] = s;
  clipFromWorld[6] = invV;
  clipFromWorld[9] = -s;
  clipFromWorld[12] = -anchorX_world * s;
  clipFromWorld[13] = anchorZ_world * s;
  clipFromWorld[14] = -anchorBottomY_world * invV;
  clipFromWorld[15] = 1.0;

  // 6 inward-pointing AABB planes: dot(n, P) + d >= 0 is inside
  const minX = anchorX_world - halfSpanWorld;
  const maxX = anchorX_world + halfSpanWorld;
  const minZ = anchorZ_world - halfSpanWorld;
  const maxZ = anchorZ_world + halfSpanWorld;

  const hierarchyView: GeometryHierarchyView = {
    kind: "orthographic",
    cameraPosition: [anchorX_world, anchorTopY_world, anchorZ_world],
    viewportHeight: PRECIPITATION_OCCLUSION_SIZE,
    verticalWorldSize: spanWorld,
    frustumPlanes: [
      [1, 0, 0, -minX],
      [-1, 0, 0, maxX],
      [0, 0, 1, -minZ],
      [0, 0, -1, maxZ],
      [0, 1, 0, -anchorBottomY_world],
      [0, -1, 0, anchorTopY_world],
    ],
  };

  return {
    anchorX_m,
    anchorBottomY_m,
    anchorTopY_m,
    anchorZ_m,
    anchorX_world,
    anchorBottomY_world,
    anchorTopY_world,
    anchorZ_world,
    horizontalSpanM,
    verticalSpanM,
    clipFromWorld,
    hierarchyView,
  };
}

export interface OcclusionRedrawCheckInput {
  readonly hasRendered: boolean;
  readonly cameraPosM: readonly [number, number, number];
  readonly lastAnchorX_m: number;
  readonly lastCameraY_m: number;
  readonly lastAnchorZ_m: number;
  readonly sceneRevision: number;
  readonly lastSceneRevision: number;
  readonly instanceRevision: number;
  readonly lastInstanceRevision: number;
  readonly geometryEpoch: string;
  readonly lastGeometryEpoch: string;
  readonly streamingRevision: number;
  readonly lastStreamingRevision: number;
}

/**
 * Pure incremental-invalidation gate for `PrecipitationOcclusionMap`.
 * Steady-state stationary/local camera frames return `false` -> 0 GPU draw calls / 0.00 ms.
 */
export function shouldRedrawPrecipitationOcclusion(input: OcclusionRedrawCheckInput): boolean {
  if (!input.hasRendered) {
    return true;
  }
  if (
    input.sceneRevision !== input.lastSceneRevision ||
    input.instanceRevision !== input.lastInstanceRevision ||
    input.geometryEpoch !== input.lastGeometryEpoch ||
    input.streamingRevision !== input.lastStreamingRevision
  ) {
    return true;
  }
  const dx = input.cameraPosM[0] - input.lastAnchorX_m;
  const dz = input.cameraPosM[2] - input.lastAnchorZ_m;
  if (Math.hypot(dx, dz) > PRECIPITATION_OCCLUSION_XZ_REDRAW_THRESHOLD_M) {
    return true;
  }
  if (Math.abs(input.cameraPosM[1] - input.lastCameraY_m) > PRECIPITATION_OCCLUSION_Y_REDRAW_THRESHOLD_M) {
    return true;
  }
  return false;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v) || v <= 0) {
    return 0;
  }
  if (v >= 1) {
    return 1;
  }
  return v;
}

/** Shared 64 B SurfaceWeatherUniform WGSL struct reused verbatim by W5 and W7 NativeSurface. */
export const SURFACE_WEATHER_UNIFORM_STRUCT_WGSL = /* wgsl */ `
struct SurfaceWeatherUniform {
  // x: wetness [0..1], y: puddleLevel [0..1], z: snowAccumulation [0..1], w: rainIntensity [0..1]
  params: vec4f,
  // xyz: quantized top-down ortho anchor (anchorX, anchorTopY, anchorZ) in meters, w: invHorizontalSpan (1 / 80m)
  occlusion_origin_span: vec4f,
  // x: verticalSpanM (180m), y: timeSeconds, z: occlusionEnabled (0/1), w: snowSlopeThreshold
  occlusion_depth_and_time: vec4f,
  // x: puddleScale (1/7.5m), y: rippleIntensity [0..1], z: porosityDefault, w: sparkleIntensity
  puddle_and_snow_tuning: vec4f,
};
`;

/**
 * Tiny 256x512 compute pass (runs ONLY on incremental occlusion redraw frames; 0.00 ms steady state)
 * that packs 512x512 depth32float into 512 KiB of 2x u16 Reverse-Z words (2.75 mm vertical precision
 * across 180 m span) so W7 NativeSurface reads roof occlusion via read-only-storage with 0 extra
 * sampled texture bindings (preserving maxSampledTexturesPerShaderStage = 16 for 10-texture materials).
 */
export const PRECIPITATION_OCCLUSION_PACK_WGSL = /* wgsl */ `
@group(0) @binding(0) var occ_depth: texture_depth_2d;
@group(0) @binding(1) var<storage, read_write> occ_packed: array<u32>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let half_w = ${PRECIPITATION_OCCLUSION_SIZE / 2}u;
  let height = ${PRECIPITATION_OCCLUSION_SIZE}u;
  if (id.x >= half_w || id.y >= height) {
    return;
  }
  let x0 = i32(id.x * 2u);
  let y = i32(id.y);
  let z0 = clamp(textureLoad(occ_depth, vec2i(x0, y), 0), 0.0, 1.0);
  let z1 = clamp(textureLoad(occ_depth, vec2i(x0 + 1, y), 0), 0.0, 1.0);
  let q0 = u32(round(z0 * 65535.0));
  let q1 = u32(round(z1 * 65535.0));
  occ_packed[id.y * half_w + id.x] = q0 | (q1 << 16u);
}
`;

/**
 * M5 Scope 350 (`WorldWeatherClipmap/update`): Persistent camera-following 512x512 world-space weather state map.
 * Reprojects previous spatial wetness, basin puddle depth, drifted snow thickness, and roof-eave drip boundary
 * across camera motion, integrates shallow-water 4-neighbor basin pooling/drainage, and publishes packed RGBA8
 * directly into `occ_packed[131072 .. 393215]` (+0 extra binding slots on NativeSurface & GiSurfaceCache).
 */
export const WORLD_WEATHER_CLIPMAP_UPDATE_WGSL = /* wgsl */ `
struct WorldWeatherClipmapUniform {
  // xy: currAnchorXZ_m, z: invHorizontalSpan (1 / 80m), w: dtSeconds
  curr_anchor_span_dt: vec4f,
  // xy: prevAnchorXZ_m, z: hasPrevHistory (0 or 1), w: snapToTarget (0 or 1)
  prev_anchor_flags: vec4f,
  // x: targetWetness, y: targetPuddleLevel, z: targetSnow, w: rainIntensity
  targets: vec4f,
  // x: puddleScale, y: anchorTopY_m, z: verticalSpanM, w: occlusionEnabled (0 or 1)
  tuning: vec4f,
};

@group(0) @binding(0) var<uniform> clip_u: WorldWeatherClipmapUniform;
@group(0) @binding(1) var occ_depth: texture_depth_2d;
@group(0) @binding(2) var<storage, read> prev_clipmap: array<u32>;
@group(0) @binding(3) var<storage, read_write> next_clipmap: array<u32>;
@group(0) @binding(4) var<storage, read_write> occ_packed: array<u32>;

fn wwc_hash21(p_in: vec2f) -> f32 {
  var p = fract(p_in * vec2f(127.1, 311.7));
  p = p + vec2f(dot(p, p + vec2f(34.23, 19.17)));
  return fract(p.x * p.y);
}

fn wwc_noise2(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = wwc_hash21(i);
  let b = wwc_hash21(i + vec2f(1.0, 0.0));
  let c = wwc_hash21(i + vec2f(0.0, 1.0));
  let d = wwc_hash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn wwc_read_prev(coord: vec2i) -> vec4f {
  let c = clamp(coord, vec2i(0), vec2i(${PRECIPITATION_OCCLUSION_SIZE - 1}));
  return unpack4x8unorm(prev_clipmap[u32(c.y) * ${PRECIPITATION_OCCLUSION_SIZE}u + u32(c.x)]);
}

fn wwc_sample_prev_bilinear(uv: vec2f) -> vec4f {
  let fc = uv * ${PRECIPITATION_OCCLUSION_SIZE}.0 - vec2f(0.5);
  let p0 = vec2i(floor(fc));
  let f = clamp(fc - vec2f(p0), vec2f(0.0), vec2f(1.0));
  let s00 = wwc_read_prev(p0);
  let s10 = wwc_read_prev(p0 + vec2i(1, 0));
  let s01 = wwc_read_prev(p0 + vec2i(0, 1));
  let s11 = wwc_read_prev(p0 + vec2i(1, 1));
  return mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
}

fn wwc_top_height(coord: vec2i) -> f32 {
  let c = clamp(coord, vec2i(0), vec2i(${PRECIPITATION_OCCLUSION_SIZE - 1}));
  let z = textureLoad(occ_depth, c, 0);
  if (z <= 1.0e-5) {
    return -1.0e4;
  }
  return clip_u.tuning.y - (1.0 - z) * clip_u.tuning.z;
}

fn wwc_equilibrium(world_xz: vec2f, eave_drip: f32) -> vec4f {
  let puddle_scale = max(clip_u.tuning.x, 0.01);
  let p_base = world_xz * puddle_scale;
  let p_rot2 = vec2f(p_base.x * 0.50 - p_base.y * 0.866, p_base.x * 0.866 + p_base.y * 0.50);
  let n2 = wwc_noise2(p_rot2 * 2.35 + vec2f(17.3, -9.1));
  let p_rot1 = vec2f(p_base.x * 0.9205 - p_base.y * 0.3907, p_base.x * 0.3907 + p_base.y * 0.9205);
  let n1 = wwc_noise2(p_rot1 + vec2f(n2 - 0.5, 0.5 - n2) * 0.55);
  let basin = clamp(n1 * 0.68 + n2 * 0.32, 0.0, 1.0);

  let target_wet = clip_u.targets.x;
  let target_pud = clip_u.targets.y;
  let target_snow = clip_u.targets.z;

  // Spatially heterogeneous porous saturation + eave drip-line concentration right outside roof overhangs
  let wet_eq = clamp(target_wet * (0.86 + 0.24 * basin + 0.18 * eave_drip), 0.0, 1.0);
  let pud_thresh = 1.0 - target_pud * 0.86;
  let pud_active = smoothstep(0.01, 0.14, target_pud);
  let pud_eq = clamp(
    smoothstep(pud_thresh - 0.12, pud_thresh + 0.08, basin + eave_drip * 0.08) * pud_active,
    0.0,
    1.0
  );

  let wind_axis = vec2f(0.84, 0.54);
  let wind_perp = vec2f(-0.54, 0.84);
  let s_uv = vec2f(dot(world_xz, wind_axis) * 0.24, dot(world_xz, wind_perp) * 0.54);
  let sn = wwc_noise2(s_uv + vec2f(3.1, -7.4)) * 0.6 + n2 * 0.4;
  let snow_eq = clamp(target_snow * (0.84 + 0.32 * sn), 0.0, 1.0);
  return vec4f(wet_eq, pud_eq, snow_eq, eave_drip);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = ${PRECIPITATION_OCCLUSION_SIZE}u;
  if (id.x >= size || id.y >= size) {
    return;
  }
  let inv_span = clip_u.curr_anchor_span_dt.z;
  let span_m = 1.0 / max(inv_span, 1.0e-5);
  let uv = (vec2f(id.xy) + vec2f(0.5)) / f32(size);
  let world_xz = clip_u.curr_anchor_span_dt.xy + (uv - vec2f(0.5)) * span_m;

  // Detect roof overhang eave drip lines directly from top-down blocker height discontinuities (> 1.2 m jump)
  var eave_drip = 0.0;
  if (clip_u.tuning.w > 0.5) {
    let p = vec2i(id.xy);
    let hc = wwc_top_height(p);
    let hn = max(
      max(wwc_top_height(p + vec2i(2, 0)), wwc_top_height(p - vec2i(2, 0))),
      max(wwc_top_height(p + vec2i(0, 2)), wwc_top_height(p - vec2i(0, 2)))
    );
    if (hc > -1.0e3 && hn - hc > 1.2) {
      eave_drip = clamp((hn - hc - 1.2) * 0.35, 0.0, 1.0);
    }
  }

  let eq = wwc_equilibrium(world_xz, eave_drip);
  let prev_uv = (world_xz - clip_u.prev_anchor_flags.xy) * inv_span + vec2f(0.5);
  let in_prev =
    clip_u.prev_anchor_flags.z > 0.5 &&
    clip_u.prev_anchor_flags.w < 0.5 &&
    all(prev_uv >= vec2f(0.002)) &&
    all(prev_uv <= vec2f(0.998));

  var state = eq;
  if (in_prev) {
    let prev_c = wwc_sample_prev_bilinear(prev_uv);
    let texel_uv = 1.0 / f32(size);
    let n_pud =
      0.25 * (
        wwc_sample_prev_bilinear(prev_uv + vec2f(texel_uv, 0.0)).y +
        wwc_sample_prev_bilinear(prev_uv - vec2f(texel_uv, 0.0)).y +
        wwc_sample_prev_bilinear(prev_uv + vec2f(0.0, texel_uv)).y +
        wwc_sample_prev_bilinear(prev_uv - vec2f(0.0, texel_uv)).y
      );
    let dt = clamp(clip_u.curr_anchor_span_dt.w, 0.0, 0.25);
    let alpha_wet = clamp(dt * (0.45 + clip_u.targets.w * 1.15) + 0.02, 0.02, 1.0);
    let alpha_pud = clamp(dt * (0.35 + clip_u.targets.w * 0.95) + 0.02, 0.02, 1.0);
    let alpha_snow = clamp(dt * 0.30 + 0.02, 0.02, 1.0);
    let leveled_prev_pud = mix(prev_c.y, n_pud, 0.18);
    state = vec4f(
      mix(prev_c.x, eq.x, alpha_wet),
      mix(leveled_prev_pud, eq.y, alpha_pud),
      mix(prev_c.z, eq.z, alpha_snow),
      eave_drip
    );
  }

  let packed = pack4x8unorm(clamp(state, vec4f(0.0), vec4f(1.0)));
  let linear_idx = id.y * size + id.x;
  next_clipmap[linear_idx] = packed;
  occ_packed[${PRECIPITATION_OCCLUSION_PACKED_WORDS}u + linear_idx] = packed;
}
`;

/**
 * Shared WGSL struct and top-down Reverse-Z height reconstruction helpers
 * consumed verbatim by both W5 (`PrecipitationPass`) and W7 (`NativeSurface`).
 */
export const SURFACE_WEATHER_OCCLUSION_WGSL = /* wgsl */ `
${SURFACE_WEATHER_UNIFORM_STRUCT_WGSL}

fn precipitation_occlusion_uv(world_pos_m: vec3f, sw: SurfaceWeatherUniform) -> vec2f {
  return (world_pos_m.xz - sw.occlusion_origin_span.xz) * sw.occlusion_origin_span.w + vec2f(0.5);
}

fn precipitation_occlusion_blocker_y(occ_z: f32, sw: SurfaceWeatherUniform) -> f32 {
  return sw.occlusion_origin_span.y - (1.0 - occ_z) * sw.occlusion_depth_and_time.x;
}

// Returns vec2f(has_blocker [0 or 1], blocker_y_m) at exact world_pos_m.
fn precipitation_point_blocker_y(
  world_pos_m: vec3f,
  sw: SurfaceWeatherUniform,
  occ_tex: texture_depth_2d
) -> vec2f {
  if (sw.occlusion_depth_and_time.z <= 0.5) {
    return vec2f(0.0, -1.0e9);
  }
  let uv = precipitation_occlusion_uv(world_pos_m, sw);
  if (any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0))) {
    return vec2f(0.0, -1.0e9);
  }
  let dims = vec2i(textureDimensions(occ_tex));
  let coord = clamp(vec2i(floor(uv * vec2f(dims))), vec2i(0), dims - vec2i(1));
  let occ_z = textureLoad(occ_tex, coord, 0);
  if (occ_z <= 1.0e-6) {
    return vec2f(0.0, -1.0e9);
  }
  return vec2f(1.0, precipitation_occlusion_blocker_y(occ_z, sw));
}

// 4-tap PCF roof exposure [0 = strictly sheltered indoors, 1 = exposed outdoors] for W7 surface weather.
fn precipitation_roof_exposure_pcf4(
  world_pos_m: vec3f,
  height_bias_m: f32,
  sw: SurfaceWeatherUniform,
  occ_tex: texture_depth_2d
) -> f32 {
  if (sw.occlusion_depth_and_time.z <= 0.5) {
    return 1.0;
  }
  let uv = precipitation_occlusion_uv(world_pos_m, sw);
  let edge_dist = max(abs(uv.x - 0.5), abs(uv.y - 0.5));
  if (edge_dist >= 0.5) {
    return 1.0;
  }
  let dims = vec2i(textureDimensions(occ_tex));
  let center = vec2i(floor(uv * vec2f(dims)));
  var exposed = 0.0;
  let offsets = array<vec2i, 4>(
    vec2i(-1, -1),
    vec2i(1, -1),
    vec2i(-1, 1),
    vec2i(1, 1)
  );
  for (var i = 0u; i < 4u; i = i + 1u) {
    let c = clamp(center + offsets[i], vec2i(0), dims - vec2i(1));
    let occ_z = textureLoad(occ_tex, c, 0);
    if (occ_z <= 1.0e-6) {
      exposed = exposed + 0.25;
    } else {
      let blocker_y = precipitation_occlusion_blocker_y(occ_z, sw);
      if (world_pos_m.y + height_bias_m >= blocker_y) {
        exposed = exposed + 0.25;
      }
    }
  }
  let border_fade = smoothstep(0.42, 0.50, edge_dist);
  return mix(exposed, 1.0, border_fade);
}
`;

/** 1-thread compute shader turning ViewClusterQueue count into DrawIndirectArgs [384, count, 0, 0]. */
export const PRECIPITATION_OCCLUSION_PREPARE_INDIRECT_WGSL = /* wgsl */ `
${VIEW_GEOMETRY_WGSL}

struct OcclusionViewUniform {
  clip_from_world: mat4x4f,
  // x: ref_capacity, y: max_cluster_vertices (384), z: pad, w: pad
  info: vec4u,
};

@group(0) @binding(0) var<uniform> occlusion_view: OcclusionViewUniform;
@group(0) @binding(1) var<storage, read> refs: ViewClusterQueueRead;
@group(0) @binding(2) var<storage, read_write> indirect_draw: array<u32, 4>;

@compute @workgroup_size(1)
fn main() {
  let raw_count = refs.control.count;
  let valid = refs.control.status == 0u;
  let count = select(0u, min(raw_count, occlusion_view.info.x), valid);
  indirect_draw[0] = occlusion_view.info.y;
  indirect_draw[1] = count;
  indirect_draw[2] = 0u;
  indirect_draw[3] = 0u;
}
`;

/** Depth-only vertex shader rasterizing all GPU-selected G5 clusters (Mesh + VG) into 512x512 depth32float. */
export function precipitationOcclusionDepthWgsl(banks: number): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${residentGeometryBanks(0, 4, banks)}
${RESIDENT_GEOMETRY_WGSL}

struct OcclusionViewUniform {
  clip_from_world: mat4x4f,
  info: vec4u,
};

@group(0) @binding(0) var<uniform> occlusion_view: OcclusionViewUniform;
@group(0) @binding(1) var<storage, read> refs: ViewClusterQueueRead;
@group(0) @binding(2) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(3) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;

@vertex
fn main(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) instance_index: u32
) -> @builtin(position) vec4f {
  let cluster_ref = refs.refs[instance_index];
  let cluster = hot_raster_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let tri_count = hot_raster_triangle_count(cluster);
  let tri_index = vertex_index / 3u;
  if (tri_index >= tri_count) {
    return vec4f(0.0, 0.0, 2.0, 1.0);
  }
  let tri = resident_triangle(cluster, tri_index);
  let corner = vertex_index - tri_index * 3u;
  let local_vertex = select(select(tri.x, tri.y, corner == 1u), tri.z, corner == 2u);
  let pos_obj = resident_position(cluster, local_vertex);
  let instance = frame_instances[cluster_ref.instance_slot];
  let world_pos = vec4f(hot_instance_world_position(instance, pos_obj), 1.0);
  return occlusion_view.clip_from_world * world_pos;
}
`;
}

/**
 * Pass 5.0 (`Precipitation/BakeAtlas` — one-time lazy compute bake on pool allocation, 0 ms steady):
 * - Bakes `optical_atlas` (256x256 rgba8unorm):
 *   - Top half (y 0..127): 8 columns (32x128 each) of Garg & Nayar (SIGGRAPH 2006) oscillating
 *     raindrop streaks (R = oscillatory internal specular caustics, G = grazing Fresnel refraction
 *     rim, B = anti-aliased droplet body density, A = motion-blur longitudinal opacity).
 *   - Row y 128..191: 4 tiles (64x64 each) of God of War / RDR2 organic multi-lobed bokeh
 *     snowflakes (R = cottony core thickness, G = feathery rim, B = crystalline facet sparkle,
 *     A = smooth antialiased alpha with 2 px zero-guard border).
 *   - Row y 192..255: 4 tiles (64x64 each) of Edgerton water-crown splash keyframes (impact cup ->
 *     rising parabolic crown -> ballistic rim droplets -> dissipating surface spray mist).
 */
export const PRECIPITATION_BAKE_ATLAS_WGSL = /* wgsl */ `
@group(0) @binding(0) var optical_atlas_out: texture_storage_2d<rgba8unorm, write>;

fn bake_hash2(ix: i32, iy: i32, seed: u32) -> f32 {
  var h = (bitcast<u32>(ix) * 374761393u) ^ (bitcast<u32>(iy) * 668265263u) ^ (seed * 2246822519u);
  h = (h ^ (h >> 13u)) * 1274126177u;
  return f32((h ^ (h >> 16u)) & 0x00ffffffu) / 16777216.0;
}

fn bake_rain_streak_column(col: u32, local_uv: vec2f) -> vec4f {
  // local_uv.x in [0..1], local_uv.y in [0..1] (0 = trailing tail, 1 = leading head)
  let u = local_uv.x * 2.0 - 1.0;
  let v = local_uv.y;
  let cf = f32(col);
  let osc_freq = 2.0 + cf * 0.42;
  let osc_phase = cf * 1.6180339 * 3.14159265;
  let osc_freq2 = 4.3 + cf * 0.55;
  let bend = (bake_hash2(i32(col), 7, 19u) - 0.5) * 0.14;

  // Garg & Nayar (2006) oscillating oblate/prolate drop radius & subtle wobble along fall streak
  let osc_wave = sin(v * 6.2831853 * osc_freq + osc_phase);
  let osc_wave2 = cos(v * 6.2831853 * osc_freq2 - osc_phase * 0.7);
  let width_mod = 0.78 + 0.18 * osc_wave + 0.06 * osc_wave2;
  let center_shift = bend * sin(v * 3.14159265) + 0.04 * osc_wave2;
  let au = abs(u - center_shift) / max(width_mod, 0.35);

  // Longitudinal motion-blur taper: soft trailing tail, crisp bright leading droplet head
  let tail_taper = smoothstep(0.02, 0.48, v);
  let head_cap = smoothstep(0.99, 0.84, v);
  let long_env = tail_taper * head_cap;
  let edge_guard = smoothstep(0.98, 0.78, abs(u));

  // R: Oscillatory internal specular caustic beads concentrated near leading head
  let bead_mod = 0.38 + 0.62 * pow(0.5 + 0.5 * sin(v * 6.2831853 * osc_freq + osc_phase + 0.65), 2.4);
  let head_bead = 0.52 + 0.68 * smoothstep(0.25, 0.86, v);
  let spec_core = exp(-au * au * 11.5) * bead_mod * head_bead * long_env;

  // G: Dual-band grazing Fresnel refraction rim (authentic translucent glass filament look)
  let rim_band = exp(-pow((au - 0.32) * 5.8, 2.0)) * (0.65 + 0.35 * bead_mod) * long_env;

  // B: Smooth anti-aliased droplet body coverage
  let body = exp(-au * au * 4.4) * long_env * edge_guard;

  // A: Overall optical coverage alpha (smooth, zero hard clip)
  let alpha = clamp((body * 0.78 + rim_band * 0.28 + spec_core * 0.22) * edge_guard, 0.0, 1.0);
  return vec4f(clamp(spec_core, 0.0, 1.0), clamp(rim_band, 0.0, 1.0), clamp(body, 0.0, 1.0), alpha);
}

fn bake_bokeh_snowflake_tile(tile: u32, local_uv: vec2f) -> vec4f {
  let p = local_uv * 2.0 - vec2f(1.0);
  let r = length(p);
  let guard = smoothstep(0.95, 0.78, max(abs(p.x), abs(p.y)));
  if (r >= 0.96) {
    return vec4f(0.0);
  }

  let tf = f32(tile);
  let ang = atan2(p.y, p.x);
  let rot0 = tf * 1.17 + 0.35;

  // Multi-lobed organic cottony snow clump (soft core + 5 asymmetric fuzzy sub-lobes)
  var density = exp(-r * r * 5.2) * 0.78;
  var sparkle = exp(-r * r * 14.0) * 0.55;
  for (var i: i32 = 0; i < 5; i = i + 1) {
    let fi = f32(i);
    let a = rot0 + fi * 1.256637 + (bake_hash2(i, i32(tile), 71u) - 0.5) * 0.42;
    let dist = 0.22 + 0.20 * bake_hash2(i + 11, i32(tile), 97u);
    let lobe_c = vec2f(cos(a), sin(a)) * dist;
    let lr = length(p - lobe_c);
    let lobe_sz = 7.5 + 4.5 * bake_hash2(i + 23, i32(tile), 131u);
    density = density + exp(-lr * lr * lobe_sz) * 0.46;
    sparkle = sparkle + exp(-lr * lr * (lobe_sz * 2.4)) * 0.35;
  }

  // Soft feathery bokeh halo + subtle organic edge undulation (zero rigid 6-point star)
  let edge_wobble = 0.90 + 0.06 * cos(ang * 3.0 + rot0) + 0.04 * sin(ang * 5.0 - rot0 * 1.6);
  let rn = r / edge_wobble;
  let bokeh_disc = smoothstep(0.95, 0.26, rn) * (0.40 + 0.22 * exp(-pow((rn - 0.55) * 3.2, 2.0)));
  let core = clamp(density * 0.62, 0.0, 1.0);
  let rim = clamp(bokeh_disc * (1.0 - core * 0.45), 0.0, 1.0);
  let alpha = clamp((core * 0.68 + bokeh_disc * 0.52) * guard, 0.0, 1.0);
  return vec4f(core, rim, clamp(sparkle, 0.0, 1.0), alpha);
}

fn bake_splash_crown_tile(frame_idx: u32, local_uv: vec2f) -> vec4f {
  // local_uv.x in [0..1], local_uv.y in [0..1] (0 = ground contact, 1 = upward air)
  let x = local_uv.x * 2.0 - 1.0;
  let y = local_uv.y;
  let guard = smoothstep(0.96, 0.78, abs(x)) * smoothstep(0.96, 0.80, y) * smoothstep(0.01, 0.09, y);
  if (guard <= 0.001) {
    return vec4f(0.0);
  }

  let t = (f32(frame_idx) + 0.30) * 0.25; // 0.075, 0.325, 0.575, 0.825

  // Delicate asymmetric ballistic micro-droplets arcing upward & outward (no rigid "W" cup icon!)
  var drops = 0.0;
  for (var i: i32 = 0; i < 6; i = i + 1) {
    let fi = (f32(i) - 2.5) / 2.5; // -1..+1
    let jx = (bake_hash2(i * 3, i32(frame_idx), 211u) - 0.5) * 0.22;
    let jy = (bake_hash2(i * 5 + 19, i32(frame_idx), 229u) - 0.5) * 0.20;
    let vx = fi * 0.74 + jx;
    let vy = (0.78 - 0.22 * abs(fi)) * 0.92 + jy;
    let dx_pos = vx * (0.12 + 0.78 * t);
    let dy_pos = clamp(0.10 + vy * t * 1.12 - 0.95 * t * t, 0.06, 0.88);
    let d = length(vec2f((x - dx_pos) * 1.05, (y - dy_pos) * 1.15));
    let drop_sz = mix(0.044, 0.030, t) * (0.85 + 0.35 * bake_hash2(i, 7, 251u));
    drops = drops + exp(-(d * d) / (drop_sz * drop_sz));
  }

  // Soft low contact mist puff & subtle flat horizontal water impact glint
  let puff_r = 0.24 + 0.52 * t;
  let puff_d = length(vec2f(x / max(puff_r, 0.18), (y - 0.16) * 3.2));
  let mist = exp(-puff_d * puff_d * 2.8) * (0.48 - 0.28 * t);
  let base_glint_d = length(vec2f(x / (0.28 + 0.48 * t), (y - 0.09) * 6.5));
  let base_glint = exp(-base_glint_d * base_glint_d * 4.5) * (0.55 - 0.32 * t);

  let spec = clamp((drops * 0.92 + base_glint * 0.52) * guard, 0.0, 1.0);
  let body = clamp((drops * 0.58 + mist * 0.75 + base_glint * 0.45) * guard, 0.0, 1.0);
  let alpha = clamp((drops * 0.62 + mist * 0.46 + base_glint * 0.36) * guard, 0.0, 1.0);
  return vec4f(spec, clamp(base_glint * guard, 0.0, 1.0), body, alpha);
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= 256u || id.y >= 256u) {
    return;
  }

  // 1. Optical particle atlas (256x256)
  var atlas_val = vec4f(0.0);
  if (id.y < 128u) {
    let col = id.x / 32u;
    let lu = (f32(id.x - col * 32u) + 0.5) / 32.0;
    let lv = (f32(id.y) + 0.5) / 128.0;
    atlas_val = bake_rain_streak_column(col, vec2f(lu, lv));
  } else if (id.y < 192u) {
    let tile = id.x / 64u;
    let lu = (f32(id.x - tile * 64u) + 0.5) / 64.0;
    let lv = (f32(id.y - 128u) + 0.5) / 64.0;
    atlas_val = bake_bokeh_snowflake_tile(tile, vec2f(lu, lv));
  } else {
    let frame_idx = id.x / 64u;
    let lu = (f32(id.x - frame_idx * 64u) + 0.5) / 64.0;
    let lv = (f32(id.y - 192u) + 0.5) / 64.0;
    atlas_val = bake_splash_crown_tile(frame_idx, vec2f(lu, lv));
  }
  textureStore(optical_atlas_out, vec2i(id.xy), atlas_val);
}
`;

/**
 * Pass 5A (`Precipitation/Simulate`):
 * - Entry point `main`: 3-tier nested camera-centered toroidal volumes (Near 9.5m / Mid 16m / Far 31.5m)
 *   for dense near-to-far 3D precipitation strictly inside the +/-40m occlusion map (8m redraw margin).
 * - Divergence-free analytical 3D Curl Noise snow turbulence + World GlobalWindField advection.
 * - Strict 512x512 PrecipitationOcclusionMap indoor roof culling (0.00% indoor survival).
 * - Segment-crossing impact detection spawning lock-free persistent ground/roof splashes (0.24-0.38s).
 * - Entry point `cs_update_splashes` (same compute pass, zero extra pass overhead): steps and
 *   frustum-compacts the 2048-slot persistent splash ring buffer into indirect draw args.
 */
export const PRECIPITATION_SIMULATE_WGSL = /* wgsl */ `
${GLOBAL_WIND_TYPES_WGSL}
${SURFACE_WEATHER_OCCLUSION_WGSL}

struct PrecipitationParticle {
  // xyz: world position in meters, w: stable particle seed [0..1)
  pos_seed: vec4f,
  // xyz: velocity in m/s, w: >=0 falling phase, <= -1.5 indoor occluded
  vel_state: vec4f,
};

struct PrecipitationSplash {
  // xyz: locked world impact position in meters, w: age in seconds (<= 0 inactive)
  pos_age: vec4f,
  // x: duration in seconds, y: radius in meters, z: stable seed [0..1), w: impact strength
  params: vec4f,
};

struct PrecipitationSimUniform {
  camera_pos_dt: vec4f,
  camera_vel_time: vec4f,
  box_half_extents_mode: vec4f,
  tuning: vec4f,
  counts: vec4u,
  view_proj_m: mat4x4f,
  camera_right_near: vec4f,
  camera_up_far: vec4f,
  camera_forward_splash: vec4f,
};

struct PrecipitationCounters {
  // DrawIndirectArgs: vertexCount (6), instanceCount (visible), firstVertex (0), firstInstance (0)
  vertex_count: atomic<u32>,
  instance_count: atomic<u32>,
  first_vertex: atomic<u32>,
  first_instance: atomic<u32>,
  // Telemetry counters read by GPU oracles
  visible_falling: atomic<u32>,
  occluded_indoor: atomic<u32>,
  visible_splashes: atomic<u32>,
  active_tested: atomic<u32>,
};

struct PrecipitationSplashCtrl {
  // DrawIndirectArgs: vertexCount (6), instanceCount (visible splashes), firstVertex (0), firstInstance (0)
  vertex_count: atomic<u32>,
  instance_count: atomic<u32>,
  first_vertex: atomic<u32>,
  first_instance: atomic<u32>,
  // Persistent ring write cursor (NOT cleared per frame!)
  write_cursor: atomic<u32>,
  pad0: u32,
  pad1: u32,
  pad2: u32,
};

@group(0) @binding(0) var<uniform> sim: PrecipitationSimUniform;
@group(0) @binding(1) var<uniform> surface_weather: SurfaceWeatherUniform;
@group(0) @binding(2) var<uniform> wind: GlobalWindParameters;
@group(0) @binding(3) var wind_gust_tex: texture_2d<f32>;
@group(0) @binding(4) var wind_sampler: sampler;
@group(0) @binding(5) var occlusion_depth: texture_depth_2d;
@group(0) @binding(6) var<storage, read_write> particles: array<PrecipitationParticle>;
@group(0) @binding(7) var<storage, read_write> visible_indices: array<u32>;
@group(0) @binding(8) var<storage, read_write> counters: PrecipitationCounters;
@group(0) @binding(9) var<storage, read_write> splashes: array<PrecipitationSplash>;
@group(0) @binding(10) var<storage, read_write> visible_splash_indices: array<u32>;
@group(0) @binding(11) var<storage, read_write> splash_ctrl: PrecipitationSplashCtrl;

var<workgroup> wg_visible_count: atomic<u32>;
var<workgroup> wg_visible_base: u32;
var<workgroup> wg_occluded_count: atomic<u32>;
var<workgroup> wg_falling_count: atomic<u32>;
var<workgroup> wg_tested_count: atomic<u32>;

fn precip_hash_u32(v_in: u32) -> u32 {
  var x = v_in;
  x = x ^ (x >> 16u);
  x = x * 0x7feb352du;
  x = x ^ (x >> 15u);
  x = x * 0x846ca68bu;
  x = x ^ (x >> 16u);
  return x;
}

fn precip_rand01(seed: u32) -> f32 {
  return f32(precip_hash_u32(seed) & 0x00ffffffu) / 16777216.0;
}

// 3-tier forward-biased nested toroidal volumes (20% Near [-6..15m], 40% Mid [-6..31m], 40% Far [-6..52m]).
// Shifting volume centers along horizontal camera forward puts ~2.5x more raindrops/snowflakes inside the
// view frustum from foreground out to 52m down deep streets/archways at zero extra particle cost, while
// keeping Near+Mid strictly inside the +/-40m occlusion map for 0.00% indoor shelter leakage.
fn precip_fwd_xz(fwd: vec3f) -> vec2f {
  let len = length(fwd.xz);
  return select(vec2f(0.0, -1.0), fwd.xz / max(len, 1.0e-4), len > 1.0e-4);
}

fn precip_tier_box(idx: u32) -> vec4f {
  let tier_mod = idx % 10u;
  if (tier_mod < 3u) {
    return vec4f(8.5, 5.5, 8.5, 4.0);
  }
  if (tier_mod < 7u) {
    return vec4f(15.5, 8.5, 15.5, 12.5);
  }
  return vec4f(24.0, 12.5, 24.0, 24.0);
}

// Divergence-free analytical 3D Curl Noise for volumetric snow vortices (zero texture reads).
fn precip_curl_3d(p: vec3f) -> vec3f {
  let a = p * 0.58;
  let b = p * 1.27 + vec3f(2.1, -1.7, 3.4);
  let dpsi_z_dy = -0.58 * sin(a.x) * sin(a.y) - 0.5715 * cos(b.x - b.y);
  let dpsi_y_dz = 0.58 * cos(a.z) * cos(a.x) + 0.5715 * cos(b.z - b.x);
  let dpsi_x_dz = -0.58 * sin(a.y) * sin(a.z) - 0.5715 * cos(b.y - b.z);
  let dpsi_z_dx = 0.58 * cos(a.x) * cos(a.y) + 0.5715 * cos(b.x - b.y);
  let dpsi_y_dx = -0.58 * sin(a.z) * sin(a.x) - 0.5715 * cos(b.z - b.x);
  let dpsi_x_dy = 0.58 * cos(a.y) * cos(a.z) + 0.5715 * cos(b.y - b.z);
  return vec3f(dpsi_z_dy - dpsi_y_dz, dpsi_x_dz - dpsi_z_dx, dpsi_y_dx - dpsi_x_dy);
}

@compute @workgroup_size(64, 1, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(local_invocation_index) local_idx: u32
) {
  if (local_idx == 0u) {
    atomicStore(&wg_visible_count, 0u);
    atomicStore(&wg_occluded_count, 0u);
    atomicStore(&wg_falling_count, 0u);
    atomicStore(&wg_tested_count, 0u);
  }
  if (global_id.x == 0u) {
    atomicStore(&counters.vertex_count, 6u);
    atomicStore(&splash_ctrl.vertex_count, 6u);
  }
  workgroupBarrier();

  let idx = global_id.x;
  let max_particles = sim.counts.x;
  let active_count = min(sim.counts.y, max_particles);
  let mode = u32(round(sim.box_half_extents_mode.w));
  let is_rain = mode == 1u;
  let is_snow = mode == 2u;

  var emit_packed = 0u;
  var should_emit = false;

  if (idx < max_particles && (is_rain || is_snow)) {
    let cam_pos = sim.camera_pos_dt.xyz;
    let dt = clamp(sim.camera_pos_dt.w, 0.0, 0.1);
    let time_s = sim.camera_vel_time.w;
    let fwd_xz = precip_fwd_xz(sim.camera_forward_splash.xyz);
    let tier_box = precip_tier_box(idx);
    let half_box = tier_box.xyz;
    let full_box = half_box * 2.0;
    let tier_center = cam_pos + vec3f(fwd_xz.x * tier_box.w, 0.0, fwd_xz.y * tier_box.w);

    var p = particles[idx];
    let reset_needed =
      sim.counts.z != 0u ||
      any(p.pos_seed != p.pos_seed) ||
      p.pos_seed.w <= 0.0 ||
      p.pos_seed.w > 1.0;

    var seed = p.pos_seed.w;
    var pos = p.pos_seed.xyz;
    var vel = p.vel_state.xyz;

    if (reset_needed) {
      let rx = precip_rand01(idx * 3u + 17u);
      let ry = precip_rand01(idx * 3u + 53u);
      let rz = precip_rand01(idx * 3u + 97u);
      seed = clamp(precip_rand01(idx * 5u + 131u), 0.001, 0.999);
      pos = tier_center + (vec3f(rx, ry, rz) * 2.0 - vec3f(1.0)) * half_box;
      vel = vec3f(0.0, select(-1.45, -16.5, is_rain), 0.0);
    }

    let wind_world = wind_sample_world(pos, wind, wind_gust_tex, wind_sampler);
    let wind_len_xz = length(wind_world.xz);
    let wind_dir_xz = select(vec2f(0.0), wind_world.xz / max(wind_len_xz, 1.0e-4), wind_len_xz > 1.0e-4);
    let size_scale = clamp(sim.tuning.y, 0.4, 2.5);

    if (is_rain) {
      // Ground boundary-layer rain aerodynamics: raindrops carry high downward inertia and
      // slant naturally (~6-22 deg even in heavy storms) instead of blasting sideways at 50 deg.
      let fall_speed = (15.5 + 6.5 * seed) * mix(0.88, 1.20, clamp((size_scale - 0.4) / 2.1, 0.0, 1.0));
      let rain_wind_speed = min(wind_len_xz * (0.20 + 0.07 * seed), 5.2);
      let wind_horiz = wind_dir_xz * rain_wind_speed;
      vel = vec3f(wind_horiz.x, -fall_speed, wind_horiz.y);
    } else {
      // Natural calm-to-blizzard snow aerodynamics: always settles steadily downward under gravity
      // with soft boundary-layer drift and gentle swirling eddies (never chaotic upward/warp-speed flight).
      let mass_f = 0.78 + 0.52 * (1.0 - seed * seed);
      let fall_speed = (1.35 + 0.80 * mass_f) * mix(0.85, 1.20, clamp((size_scale - 0.4) / 2.1, 0.0, 1.0));
      let curl = precip_curl_3d(pos * 0.20 + vec3f(time_s * 0.08, time_s * 0.05, -time_s * 0.07));
      let flutter_t = time_s * (1.15 + 0.65 * seed) + seed * 62.831853;
      let flutter = vec3f(sin(flutter_t) * 0.18, cos(flutter_t * 0.73) * 0.05, cos(flutter_t * 1.11) * 0.18);
      // Softly compress storm-level 19-34 m/s gusts into realistic near-ground snow drift (0.8-3.1 m/s)
      let snow_wind_speed = min(wind_len_xz * (0.14 + 0.04 * seed), 3.1);
      let swirl_gain = 0.26 + min(wind_len_xz * 0.012, 0.22);
      let wind_horiz = wind_dir_xz * snow_wind_speed;
      let vy = min(-0.75, -fall_speed + curl.y * 0.12 + flutter.y);
      vel = vec3f(
        wind_horiz.x + curl.x * swirl_gain + flutter.x,
        vy,
        wind_horiz.y + curl.z * swirl_gain + flutter.z
      );
    }

    let prev_pos = pos;
    pos = pos + vel * dt;

    // Seamless toroidal wrap around each tier's forward-biased volume.
    var rel = pos - tier_center;
    let wrap_cells = floor((rel + half_box) / full_box);
    let wrapped_y = wrap_cells.y != 0.0;
    if (any(wrap_cells != vec3f(0.0))) {
      rel = rel - wrap_cells * full_box;
      if (wrapped_y) {
        let jx = (precip_rand01(idx * 7u + sim.counts.w * 13u + 1u) - 0.5) * 1.8;
        let jz = (precip_rand01(idx * 7u + sim.counts.w * 13u + 2u) - 0.5) * 1.8;
        rel.x = rel.x + jx - full_box.x * floor((rel.x + jx + half_box.x) / full_box.x);
        rel.z = rel.z + jz - full_box.z * floor((rel.z + jz + half_box.z) / full_box.z);
      }
      pos = tier_center + rel;
    }

    var state = fract(seed + time_s * (0.35 + 0.4 * seed));

    if (idx < active_count) {
      atomicAdd(&wg_tested_count, 1u);

      let occ = precipitation_point_blocker_y(pos, surface_weather, occlusion_depth);
      let has_blocker = occ.x > 0.5;
      let blocker_y = occ.y;

      var is_occluded = false;

      if (has_blocker) {
        // Segment-crossing persistent splash spawn (catches fast 16-22 m/s raindrops reliably!)
        if (
          is_rain &&
          !reset_needed &&
          !wrapped_y &&
          sim.camera_forward_splash.w > 0.5 &&
          prev_pos.y >= blocker_y - 0.08 &&
          pos.y <= blocker_y + 0.16 &&
          (idx % 10u) < 7u
        ) {
          let t_hit = clamp((prev_pos.y - blocker_y) / max(prev_pos.y - pos.y, 1.0e-4), 0.0, 1.0);
          let hit_xz = mix(prev_pos.xz, pos.xz, t_hit);
          let hit_pos = vec3f(hit_xz.x, blocker_y + 0.018, hit_xz.y);
          let hit_dist = length(hit_pos - cam_pos);
          if (hit_dist > 0.75 && hit_dist < 24.0) {
            let slot = atomicAdd(&splash_ctrl.write_cursor, 1u) & ${PRECIPITATION_MAX_SPLASHES - 1}u;
            let dur = 0.20 + 0.14 * precip_rand01(idx * 11u + sim.counts.w * 17u + 3u);
            let rad = (0.030 + 0.028 * seed) * size_scale;
            let s_seed = precip_rand01(idx * 13u + sim.counts.w * 29u + 7u);
            splashes[slot] = PrecipitationSplash(
              vec4f(hit_pos, 0.001),
              vec4f(dur, rad, s_seed, clamp(sim.tuning.x, 0.25, 1.0))
            );
          }
        }

        if (pos.y < blocker_y - 0.12) {
          is_occluded = true;
          state = -2.0;
          atomicAdd(&wg_occluded_count, 1u);
        }
      }

      if (!is_occluded) {
        let clip = sim.view_proj_m * vec4f(pos, 1.0);
        let in_front = clip.w > 0.15;
        let pad = clip.w * 1.22 + 0.85;
        let in_frustum =
          in_front &&
          abs(clip.x) <= pad &&
          abs(clip.y) <= pad &&
          clip.z > 0.0;

        if (in_frustum) {
          should_emit = true;
          emit_packed = idx;
          atomicAdd(&wg_falling_count, 1u);
        }
      }
    } else {
      state = -2.0;
    }

    particles[idx] = PrecipitationParticle(vec4f(pos, seed), vec4f(vel, state));
  }

  var local_slot = 0u;
  if (should_emit) {
    local_slot = atomicAdd(&wg_visible_count, 1u);
  }
  workgroupBarrier();

  if (local_idx == 0u) {
    let wg_vis = atomicLoad(&wg_visible_count);
    if (wg_vis > 0u) {
      wg_visible_base = atomicAdd(&counters.instance_count, wg_vis);
    }
    let wg_occ = atomicLoad(&wg_occluded_count);
    if (wg_occ > 0u) {
      atomicAdd(&counters.occluded_indoor, wg_occ);
    }
    let wg_fall = atomicLoad(&wg_falling_count);
    if (wg_fall > 0u) {
      atomicAdd(&counters.visible_falling, wg_fall);
    }
    let wg_test = atomicLoad(&wg_tested_count);
    if (wg_test > 0u) {
      atomicAdd(&counters.active_tested, wg_test);
    }
  }
  workgroupBarrier();

  if (should_emit) {
    let global_slot = wg_visible_base + local_slot;
    if (global_slot < max_particles) {
      visible_indices[global_slot] = emit_packed;
    }
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_update_splashes(@builtin(global_invocation_id) global_id: vec3u) {
  let idx = global_id.x;
  if (idx >= ${PRECIPITATION_MAX_SPLASHES}u) {
    return;
  }

  let mode = u32(round(sim.box_half_extents_mode.w));
  let is_rain = mode == 1u;
  let reset_needed = sim.counts.z != 0u;
  var sp = splashes[idx];

  if (reset_needed || !is_rain || sim.camera_forward_splash.w <= 0.5 || any(sp.pos_age != sp.pos_age)) {
    sp.pos_age.w = 0.0;
    splashes[idx] = sp;
    return;
  }

  let age = sp.pos_age.w;
  if (age <= 0.0) {
    return;
  }

  let dt = clamp(sim.camera_pos_dt.w, 0.0, 0.1);
  let dur = max(sp.params.x, 0.12);
  let next_age = age + dt;
  if (next_age >= dur) {
    sp.pos_age.w = 0.0;
    splashes[idx] = sp;
    return;
  }

  sp.pos_age.w = next_age;
  splashes[idx] = sp;

  let cam_pos = sim.camera_pos_dt.xyz;
  let dist_m = length(sp.pos_age.xyz - cam_pos);
  if (dist_m < 0.65 || dist_m > 24.5) {
    return;
  }

  let clip = sim.view_proj_m * vec4f(sp.pos_age.xyz, 1.0);
  let pad = clip.w * 1.12 + 0.35;
  if (clip.w > 0.15 && abs(clip.x) <= pad && abs(clip.y) <= pad && clip.z > 0.0) {
    let slot = atomicAdd(&splash_ctrl.instance_count, 1u);
    if (slot < ${PRECIPITATION_MAX_SPLASHES}u) {
      visible_splash_indices[slot] = idx;
      atomicAdd(&counters.visible_splashes, 1u);
    }
  }
}
`;

/**
 * Pass 5B (`Precipitation/Render`):
 * Full-resolution Post-FSR3 / Post-TAA in-place rendering onto `reconstructedRadiance`:
 * - Draw 1 (`vs_particle` / `fs_particle`): Wide-quad (>= 4.5 px) analytical energy-conserving AA
 *   Garg-Nayar rain streaks & rotating heavy-tail organic bokeh snowflakes across 3 nested 3D tiers.
 * - Draw 2 (`vs_splash` / `fs_splash`): Decoupled persistent Edgerton water-crown splashes with
 *   ground-contact-aware soft depth occlusion.
 * - Both draws consume Cloud BSM macro shadow + directional OcclusionMap eaves/building side shadow
 *   + nearest 4 local point/spot lights.
 */
export const PRECIPITATION_RENDER_WGSL = /* wgsl */ `
${LINEAR_REC709_TO_REC2020_WGSL}
${SURFACE_WEATHER_OCCLUSION_WGSL}
${cloudBindingsWgsl(0, 11, true)}

struct PrecipitationParticle {
  pos_seed: vec4f,
  vel_state: vec4f,
};

struct PrecipitationSplash {
  pos_age: vec4f,
  params: vec4f,
};

struct PrecipitationRenderUniform {
  view_proj_m: mat4x4f,
  camera_pos_mode: vec4f,
  camera_right_outw: vec4f,
  camera_up_outh: vec4f,
  camera_vel_intensity: vec4f,
  depth_to_view: vec4f,
  sun_dir_time: vec4f,
  sun_color_pad: vec4f,
  sky_ambient_windx: vec4f,
  wind_z_tuning: vec4f,
  local_light_pos_invr2: array<vec4f, 4>,
  local_light_col_cut: array<vec4f, 4>,
};

@group(0) @binding(0) var<uniform> render_u: PrecipitationRenderUniform;
@group(0) @binding(1) var<uniform> surface_weather: SurfaceWeatherUniform;
@group(0) @binding(2) var<storage, read> particles: array<PrecipitationParticle>;
@group(0) @binding(3) var<storage, read> visible_indices: array<u32>;
@group(0) @binding(4) var scene_depth: texture_depth_2d;
@group(0) @binding(5) var occlusion_depth: texture_depth_2d;
@group(0) @binding(6) var<storage, read> pre_exposure: array<f32>;
@group(0) @binding(7) var<storage, read> splashes: array<PrecipitationSplash>;
@group(0) @binding(8) var<storage, read> visible_splash_indices: array<u32>;
@group(0) @binding(9) var optical_atlas: texture_2d<f32>;
@group(0) @binding(10) var atlas_sampler: sampler;

struct PrecipLit {
  amb_rgb: vec3f,
  spec_rgb: vec3f,
};

struct ParticleVertexOut {
  @builtin(position) position: vec4f,
  @location(0) local_uv: vec2f,
  @location(1) amb_rgb: vec3f,
  @location(2) spec_rgb: vec3f,
  @location(3) params: vec4f, // x: alpha_scale, y: view_z_m, z: kind (0=rain,1=snow), w: half_w_px or bokeh_soft
  @location(4) extra: vec4f,  // x: variant/tile, y: rotation/seed, z: dist_m, w: width_energy
};

struct SplashVertexOut {
  @builtin(position) position: vec4f,
  @location(0) local_uv: vec2f,
  @location(1) amb_rgb: vec3f,
  @location(2) spec_rgb: vec3f,
  @location(3) params: vec4f, // x: alpha_scale, y: view_z_m, z: age_norm [0..1], w: seed
};

// Volumetric 3D lighting with Cloud BSM macro shadow + directional eaves/building side shadow + 4 local lights.
fn precip_eval_lighting_shadowed(
  world_pos_m: vec3f,
  view_dir: vec3f,
  is_snow: bool
) -> PrecipLit {
  let sun_dir = normalize(render_u.sun_dir_time.xyz);
  let sun_col = render_u.sun_color_pad.rgb;
  let sky_amb = render_u.sky_ambient_windx.rgb;

  // Cloud BSM macro transmittance (1.0 automatically when clouds are off)
  let cloud_tau = cloud_bsm_macro_tau_fast(world_pos_m);
  let cloud_vis = exp(-min(cloud_tau * 0.55, 6.0));

  // 1-tap directional structure/eaves side shadow from OcclusionMap
  var struct_vis = 1.0;
  if (surface_weather.occlusion_depth_and_time.z > 0.5 && sun_dir.y > 0.05) {
    let proj_scale = clamp(2.8 / max(sun_dir.y, 0.35), 1.5, 5.5);
    let probe_m = world_pos_m + vec3f(sun_dir.x * proj_scale, 0.0, sun_dir.z * proj_scale);
    let occ_sun = precipitation_point_blocker_y(probe_m, surface_weather, occlusion_depth);
    if (occ_sun.x > 0.5 && occ_sun.y > world_pos_m.y + 0.40) {
      struct_vis = 0.30;
    }
  }
  let sun_vis = cloud_vis * struct_vis;

  let cos_sun = dot(view_dir, sun_dir);
  var sun_phase = 0.0;
  if (is_snow) {
    // High-albedo isotropic snow crystal receives direct sun + upward snow-ground bounce (never darker than sunlit snow!)
    let fwd = pow(clamp(cos_sun * 0.5 + 0.5, 0.0, 1.0), 2.4);
    sun_phase = 0.88 + 0.52 * fwd;
  } else {
    // Garg & Nayar dual-lobe drop optics: strong forward refraction + grazing specular back-glint
    let fwd = pow(clamp(cos_sun * 0.5 + 0.5, 0.0, 1.0), 4.2);
    let back_glint = pow(clamp(-cos_sun * 0.5 + 0.5, 0.0, 1.0), 3.2);
    sun_phase = 0.16 + 0.68 * fwd + 0.30 * back_glint;
  }

  let sky_shade = select(
    mix(0.68, 1.0, struct_vis) * mix(0.76, 1.0, cloud_vis),
    mix(0.84, 1.0, struct_vis) * mix(0.88, 1.0, cloud_vis),
    is_snow
  );
  var amb_rgb = sky_amb * (select(0.72, 1.35, is_snow) * sky_shade);
  var spec_rgb = sun_col * (sun_phase * sun_vis);

  // Nearest 4 local lights (warm streetlamps / pavilion sconces)
  let light_count = u32(clamp(render_u.wind_z_tuning.w, 0.0, 4.0));
  for (var i = 0u; i < light_count; i = i + 1u) {
    let l_pos_r = render_u.local_light_pos_invr2[i];
    let l_col_c = render_u.local_light_col_cut[i];
    let delta = l_pos_r.xyz - world_pos_m;
    let dist2 = dot(delta, delta);
    let cutoff = l_col_c.w;
    if (cutoff > 0.0 && dist2 < cutoff * cutoff) {
      let ratio2 = dist2 * l_pos_r.w;
      let win = max(1.0 - ratio2 * ratio2, 0.0);
      let atten = (win * win) / max(dist2, 0.45);
      let l_contrib = l_col_c.rgb * atten;
      amb_rgb = amb_rgb + l_contrib * select(0.16, 0.40, is_snow);
      spec_rgb = spec_rgb + l_contrib * select(0.46, 0.38, is_snow);
    }
  }
  return PrecipLit(amb_rgb, spec_rgb);
}

// 2x2 conservative Reverse-Z scene depth compare (max reverse-Z = nearest solid surface).
fn precip_soft_depth_occlusion(frag_xy: vec2f, particle_view_z_m: f32, bias_lo: f32, bias_hi: f32) -> f32 {
  let out_size = max(vec2f(render_u.camera_right_outw.w, render_u.camera_up_outh.w), vec2f(1.0));
  let uv = frag_xy / out_size;
  let depth_dims = vec2i(textureDimensions(scene_depth));
  let base_f = uv * vec2f(depth_dims) - vec2f(0.5);
  let p0 = vec2i(floor(base_f));
  let max_coord = depth_dims - vec2i(1);

  let z00 = textureLoad(scene_depth, clamp(p0, vec2i(0), max_coord), 0);
  let z10 = textureLoad(scene_depth, clamp(p0 + vec2i(1, 0), vec2i(0), max_coord), 0);
  let z01 = textureLoad(scene_depth, clamp(p0 + vec2i(0, 1), vec2i(0), max_coord), 0);
  let z11 = textureLoad(scene_depth, clamp(p0 + vec2i(1, 1), vec2i(0), max_coord), 0);
  let nearest_z = max(max(z00, z10), max(z01, z11));

  if (nearest_z <= 1.0e-6) {
    return 1.0;
  }
  let d2v = render_u.depth_to_view.xy;
  let denom = max(nearest_z - d2v.x, 1.0e-6);
  let scene_view_z_world = d2v.y / denom;
  let diff_m = (scene_view_z_world - particle_view_z_m) * render_u.wind_z_tuning.y;
  return smoothstep(bias_lo, bias_hi, diff_m);
}

// Matching forward-biased 3-tier volume lookup for pop-free box-boundary fading in vs_particle.
// EEngine Node3D worldMatrix columns satisfy cross(col0, col1) == col2 == +forward.
fn precip_render_fwd_xz(right_v: vec3f, up_v: vec3f) -> vec2f {
  let fwd = cross(right_v, up_v);
  let len = length(fwd.xz);
  return select(vec2f(0.0, 1.0), fwd.xz / max(len, 1.0e-4), len > 1.0e-4);
}

fn precip_render_tier_box(idx: u32) -> vec4f {
  let tier_mod = idx % 10u;
  if (tier_mod < 3u) {
    return vec4f(8.5, 5.5, 8.5, 4.0);
  }
  if (tier_mod < 7u) {
    return vec4f(15.5, 8.5, 15.5, 12.5);
  }
  return vec4f(24.0, 12.5, 24.0, 24.0);
}

@vertex
fn vs_particle(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) instance_index: u32
) -> ParticleVertexOut {
  var out: ParticleVertexOut;
  let idx = visible_indices[instance_index] & 0x7fffffffu;
  let p = particles[idx];

  let mode = u32(round(render_u.camera_pos_mode.w));
  let is_snow = mode == 2u;
  let cam_pos = render_u.camera_pos_mode.xyz;
  let out_size = vec2f(render_u.camera_right_outw.w, render_u.camera_up_outh.w);
  let size_scale = clamp(render_u.depth_to_view.z, 0.4, 2.5);
  let streak_scale = clamp(render_u.depth_to_view.w, 0.4, 2.5);
  let seed = p.pos_seed.w;
  let time_s = render_u.sun_dir_time.w;

  let corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0),
    vec2f(1.0, -1.0),
    vec2f(1.0, 1.0),
    vec2f(-1.0, -1.0),
    vec2f(1.0, 1.0),
    vec2f(-1.0, 1.0)
  );
  let corner = corners[vertex_index];

  let world_pos = p.pos_seed.xyz;
  let to_particle = world_pos - cam_pos;
  let dist_m = max(length(to_particle), 0.05);
  let view_dir = to_particle / dist_m;
  let clip_center = render_u.view_proj_m * vec4f(world_pos, 1.0);
  if (clip_center.w <= 0.1) {
    out.position = vec4f(0.0, 0.0, 2.0, 1.0);
    return out;
  }

  let ndc_center = clip_center.xy / clip_center.w;
  let px_per_ndc = out_size * 0.5;
  let ndc_per_px = 2.0 / max(out_size, vec2f(1.0));

  // Tier-aware smooth box-boundary fade matching forward-biased Near/Mid/Far volumes (0 popping at wrap faces)
  let tier_box = precip_render_tier_box(idx);
  let fwd_xz = precip_render_fwd_xz(render_u.camera_right_outw.xyz, render_u.camera_up_outh.xyz);
  let tier_center = cam_pos + vec3f(fwd_xz.x * tier_box.w, 0.0, fwd_xz.y * tier_box.w);
  let rel_t = abs(world_pos - tier_center) / tier_box.xyz;
  let edge_ratio = max(max(rel_t.x, rel_t.z), rel_t.y * 0.92);
  let near_fade = smoothstep(0.90, 2.35, dist_m);
  let far_fade = 1.0 - smoothstep(0.74, 1.0, edge_ratio);
  let dist_fade = near_fade * far_fade;

  let lit = precip_eval_lighting_shadowed(world_pos, view_dir, is_snow);
  var ndc_offset = vec2f(0.0);
  var alpha_scale = dist_fade;
  var kind = select(0.0, 1.0, is_snow);
  var param_w = 2.4;
  var variant = f32(idx & 7u);
  var rot_or_seed = seed;
  var width_energy = 1.0;

  if (is_snow) {
    // UE5/God of War heavy-tail bokeh snowflake sizing (fine distant powder motes + soft foreground flakes)
    let size_u = pow(seed, 2.55);
    let radius_m = (0.0046 + 0.0245 * size_u) * size_scale;
    let clip_edge = render_u.view_proj_m * vec4f(world_pos + render_u.camera_right_outw.xyz * radius_m, 1.0);
    let phys_px = length((clip_edge.xy / max(clip_edge.w, 0.1) - ndc_center) * px_per_ndc);
    // Minimum 2.4 px radius keeps fine powder flakes crisp while close flakes expand into soft bokeh
    let clamped_px = clamp(phys_px, 2.4, 16.0);
    let area_atten = clamp((phys_px * phys_px) / (clamped_px * clamped_px), 0.14, 1.0);

    // Align subtle snow motion stretch to TRUE world velocity (never subtract raw Orbit camera_vel!)
    let v_world = p.vel_state.xyz;
    let clip_tail = render_u.view_proj_m * vec4f(world_pos - v_world * 0.014, 1.0);
    let delta_px = (ndc_center - clip_tail.xy / max(clip_tail.w, 0.1)) * px_per_ndc;
    let vel_len_px = length(delta_px);
    var axis_px = vec2f(0.0, -1.0);
    if (vel_len_px > 0.25) {
      axis_px = delta_px / vel_len_px;
    }
    let perp_px = vec2f(-axis_px.y, axis_px.x);
    let stretch = clamp(1.0 + (vel_len_px - clamped_px * 0.65) * 0.10, 1.0, 1.38);

    // Close-up camera bokeh softening (< 2.8 m)
    let bokeh_soft = 1.0 - smoothstep(1.0, 3.0, dist_m);
    let offset_px = axis_px * (corner.y * clamped_px * stretch) + perp_px * (corner.x * clamped_px);
    ndc_offset = offset_px * ndc_per_px;
    alpha_scale = dist_fade * sqrt(area_atten) * mix(1.0, 0.52, bokeh_soft) * (0.40 + 0.48 * seed);
    param_w = bokeh_soft;
    variant = f32(idx & 3u);
    let spin_sign = select(-1.0, 1.0, (idx & 4u) != 0u);
    rot_or_seed = seed * 6.2831853 + time_s * (0.55 + 1.15 * seed) * spin_sign;
  } else {
    // Wide-quad analytical anti-aliased UE5 EasyRain/Garg-Nayar glass-thread rain streak anchored to
    // TRUE world velocity (zero raw camera_vel subtraction so Orbit rotation NEVER whips rain sideways!).
    let v_world = p.vel_state.xyz;
    let shutter_s = clamp(0.020 * streak_scale * (0.62 + 0.72 * seed), 0.009, 0.052);
    let tail_world = world_pos - v_world * shutter_s;
    let clip_tail = render_u.view_proj_m * vec4f(tail_world, 1.0);
    let ndc_tail = clip_tail.xy / max(clip_tail.w, 0.1);
    let delta_px = (ndc_center - ndc_tail) * px_per_ndc;
    let raw_len_px = length(delta_px);
    var axis_px = vec2f(0.0, -1.0);
    if (raw_len_px > 0.25) {
      axis_px = delta_px / raw_len_px;
    }
    let perp_px = vec2f(-axis_px.y, axis_px.x);
    let len_px = clamp(raw_len_px, 6.0, 92.0);

    // Slender physical raindrop filament with >= 2.3 px AA quad (0 pixel gaps, clearly visible translucent rain!)
    let width_m = (0.0020 + 0.0024 * seed * seed) * size_scale;
    let clip_side = render_u.view_proj_m * vec4f(world_pos + render_u.camera_right_outw.xyz * width_m, 1.0);
    let phys_w_px = length((clip_side.xy / max(clip_side.w, 0.1) - ndc_center) * px_per_ndc);
    let half_w_px = clamp(max(phys_w_px * 1.45, 2.30), 2.30, 4.4);
    width_energy = clamp((phys_w_px + 0.28) / (half_w_px * 1.25), 0.18, 1.0);

    let offset_px = axis_px * (corner.y * len_px * 0.5) + perp_px * (corner.x * half_w_px);
    ndc_offset = offset_px * ndc_per_px;
    // Motion-blurred water threads (Garg & Nayar 2006): clearly readable translucent glass rain
    alpha_scale = dist_fade * width_energy * (0.18 + 0.32 * seed * seed);
    param_w = half_w_px;
    variant = f32(idx & 7u);
  }

  out.position = vec4f((ndc_center + ndc_offset) * clip_center.w, clip_center.z, clip_center.w);
  out.local_uv = corner;
  out.amb_rgb = lit.amb_rgb;
  out.spec_rgb = lit.spec_rgb;
  out.params = vec4f(alpha_scale, clip_center.w, kind, param_w);
  out.extra = vec4f(variant, rot_or_seed, dist_m, width_energy);
  return out;
}

@fragment
fn fs_particle(in: ParticleVertexOut) -> @location(0) vec4f {
  let depth_vis = precip_soft_depth_occlusion(in.position.xy, in.params.y, -0.04, 0.28);
  if (depth_vis <= 0.005) {
    discard;
  }

  let uv = in.local_uv;
  let is_snow = in.params.z > 0.5;
  let exposure = max(pre_exposure[0], 1.0e-6);

  var shape_alpha = 0.0;
  var lit_rgb = vec3f(0.0);

  if (is_snow) {
    let r2 = dot(uv, uv);
    if (r2 >= 1.0) {
      discard;
    }
    // Rotate UV smoothly inside the selected 64x64 organic bokeh snowflake tile (y in [0.5, 0.75))
    let rot = in.extra.y;
    let cs = cos(rot);
    let sn = sin(rot);
    let ruv = vec2f(uv.x * cs - uv.y * sn, uv.x * sn + uv.y * cs);
    let tile_idx = clamp(in.extra.x, 0.0, 3.0);
    let tile_u = (tile_idx + clamp(ruv.x * 0.46 + 0.5, 0.04, 0.96)) * 0.25;
    let tile_v = 0.5 + clamp(ruv.y * 0.46 + 0.5, 0.04, 0.96) * 0.25;
    let atlas = textureSampleLevel(optical_atlas, atlas_sampler, vec2f(tile_u, tile_v), 0.0);

    let bokeh_soft = in.params.w;
    let bokeh_disc = smoothstep(1.0, 0.18, sqrt(r2));
    shape_alpha = mix(atlas.a, bokeh_disc * 0.78, bokeh_soft * 0.55);

    let snow_tint = vec3f(0.97, 0.985, 1.0);
    // Keep unpremultiplied snowflake radiance uniformly bright snow-white across the entire
    // feathered alpha/bokeh footprint so snowflakes NEVER draw dark grey circles over white snow!
    lit_rgb = (in.amb_rgb * (1.0 + 0.08 * atlas.r) + in.spec_rgb * (1.0 + 0.28 * atlas.b)) * snow_tint;
  } else {
    // Garg & Nayar (2006) / UE5 EasyRain fine glass-thread streak with analytical pixel-width AA
    let half_w_px = max(in.params.w, 2.30);
    let radial_px = abs(uv.x) * half_w_px;
    // Crisp, clearly visible translucent rain filament inside an anti-aliased quad (0 pixel gaps)
    let aa_perp = 1.0 - smoothstep(0.20, max(half_w_px * 0.80, 1.42), radial_px);
    let core_sharp = aa_perp * aa_perp;

    let col_idx = clamp(in.extra.x, 0.0, 7.0);
    let streak_u = (col_idx + clamp(uv.x * 0.48 + 0.5, 0.03, 0.97)) * 0.125;
    let streak_v = clamp(uv.y * 0.5 + 0.5, 0.01, 0.99) * 0.5;
    let atlas = textureSampleLevel(optical_atlas, atlas_sampler, vec2f(streak_u, streak_v), 0.0);

    // Graceful tapered needle tips at both head & tail (no blunt stick ends)
    let long_env = smoothstep(-1.0, 0.12, uv.y) * smoothstep(1.0, 0.68, uv.y);
    shape_alpha = max(atlas.a * 0.88, core_sharp * long_env * 0.62) * (0.42 + 0.58 * aa_perp) * long_env;

    // Glassy raindrop optical shading: translucent refracted silver-slate body + warm/sky Fresnel glint
    let glass_body_tint = vec3f(0.70, 0.79, 0.90);
    let spec_glint_tint = vec3f(0.97, 0.985, 1.0);
    lit_rgb =
      in.amb_rgb * glass_body_tint * (0.58 * atlas.b + 0.62 * atlas.g + 0.30 * core_sharp) +
      in.spec_rgb * spec_glint_tint * (0.45 * atlas.g + 1.45 * atlas.r);
  }

  let alpha = clamp(shape_alpha * in.params.x * depth_vis, 0.0, 0.88);
  if (alpha <= 0.003) {
    discard;
  }
  var exposed_rgb = lit_rgb * exposure;
  if (!is_snow) {
    // Physical motion-blur radiance compression (Garg & Nayar 2006): keeps daytime & dark-alley rain
    // clearly visible translucent silver-glass threads while strictly capping bright night lamp hits
    // below pure white / Bloom clipping (~1.05 peak) with exact hue preservation!
    let peak = max(exposed_rgb.r, max(exposed_rgb.g, exposed_rgb.b));
    if (peak > 1.0e-5) {
      let compressed = peak / (1.0 + peak * 0.95);
      exposed_rgb *= compressed / peak;
    }
  }
  let radiance = eengine_linear_rec709_to_rec2020(exposed_rgb);
  return vec4f(radiance * alpha, alpha);
}

// --- Draw 2: Decoupled Persistent Edgerton Water-Crown Ground & Roof Splashes ---

@vertex
fn vs_splash(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) instance_index: u32
) -> SplashVertexOut {
  var out: SplashVertexOut;
  let idx = visible_splash_indices[instance_index];
  let sp = splashes[idx];

  let cam_pos = render_u.camera_pos_mode.xyz;
  let out_size = vec2f(render_u.camera_right_outw.w, render_u.camera_up_outh.w);
  let px_per_ndc = out_size * 0.5;
  let ndc_per_px = 2.0 / max(out_size, vec2f(1.0));

  let world_pos = sp.pos_age.xyz;
  let age_norm = clamp(sp.pos_age.w / max(sp.params.x, 0.12), 0.0, 1.0);
  let rad_m = sp.params.y * (0.85 + 0.55 * age_norm);

  let to_sp = world_pos - cam_pos;
  let dist_m = max(length(to_sp), 0.1);
  let view_dir = to_sp / dist_m;
  let clip_center = render_u.view_proj_m * vec4f(world_pos, 1.0);
  if (clip_center.w <= 0.15) {
    out.position = vec4f(0.0, 0.0, 2.0, 1.0);
    return out;
  }

  let ndc_center = clip_center.xy / clip_center.w;
  let clip_right = render_u.view_proj_m * vec4f(world_pos + render_u.camera_right_outw.xyz * rad_m, 1.0);
  let clip_up = render_u.view_proj_m * vec4f(world_pos + vec3f(0.0, rad_m * 1.18, 0.0), 1.0);
  let rad_x_px = clamp(length((clip_right.xy / max(clip_right.w, 0.1) - ndc_center) * px_per_ndc), 2.5, 22.0);
  let rad_y_px = clamp(length((clip_up.xy / max(clip_up.w, 0.1) - ndc_center) * px_per_ndc), 2.5, 22.0);

  // Quad anchored at bottom (y in [0..1]) so crown rises cleanly above ground contact plane
  let corners = array<vec2f, 6>(
    vec2f(-1.0, 0.0),
    vec2f(1.0, 0.0),
    vec2f(1.0, 1.0),
    vec2f(-1.0, 0.0),
    vec2f(1.0, 1.0),
    vec2f(-1.0, 1.0)
  );
  let corner = corners[vertex_index];
  let ndc_offset = vec2f(corner.x * rad_x_px, (corner.y - 0.12) * rad_y_px) * ndc_per_px;

  let lit = precip_eval_lighting_shadowed(world_pos, view_dir, false);
  let dist_fade = smoothstep(0.85, 2.2, dist_m) * (1.0 - smoothstep(14.0, 23.0, dist_m));
  let life_fade = smoothstep(0.0, 0.08, age_norm) * pow(1.0 - age_norm, 1.15);
  let alpha_scale = dist_fade * life_fade * sp.params.w * 0.38;

  out.position = vec4f((ndc_center + ndc_offset) * clip_center.w, clip_center.z, clip_center.w);
  out.local_uv = vec2f(corner.x * 0.5 + 0.5, corner.y);
  out.amb_rgb = lit.amb_rgb;
  out.spec_rgb = lit.spec_rgb;
  out.params = vec4f(alpha_scale, clip_center.w, age_norm, sp.params.z);
  return out;
}

@fragment
fn fs_splash(in: SplashVertexOut) -> @location(0) vec4f {
  // Tight ground-contact-aware soft depth test: never self-occludes on floors while
  // strictly preventing back-surface bleed through curved objects like spheres/pillars.
  let depth_vis = precip_soft_depth_occlusion(in.position.xy, in.params.y, -0.10, 0.14);
  if (depth_vis <= 0.005) {
    discard;
  }

  let age_norm = clamp(in.params.z, 0.0, 0.999);
  let f_pos = age_norm * 3.0;
  let f0 = floor(f_pos);
  let f1 = min(f0 + 1.0, 3.0);
  let blend = fract(f_pos);

  // Randomly mirror X per splash seed for natural variety
  let lu = select(in.local_uv.x, 1.0 - in.local_uv.x, in.params.w > 0.5);
  let lv = clamp(in.local_uv.y, 0.02, 0.98);
  let v_atlas = 0.75 + lv * 0.25;
  let u0 = (f0 + clamp(lu, 0.02, 0.98)) * 0.25;
  let u1 = (f1 + clamp(lu, 0.02, 0.98)) * 0.25;

  let s0 = textureSampleLevel(optical_atlas, atlas_sampler, vec2f(u0, v_atlas), 0.0);
  let s1 = textureSampleLevel(optical_atlas, atlas_sampler, vec2f(u1, v_atlas), 0.0);
  let splash_tex = mix(s0, s1, blend);

  let alpha = clamp(splash_tex.a * in.params.x * depth_vis, 0.0, 0.78);
  if (alpha <= 0.003) {
    discard;
  }
  let exposure = max(pre_exposure[0], 1.0e-6);
  let lit_rgb =
    in.amb_rgb * vec3f(0.76, 0.84, 0.94) * (0.48 + 0.44 * splash_tex.b) +
    in.spec_rgb * vec3f(0.96, 0.98, 1.0) * (1.05 * splash_tex.r + 0.30 * splash_tex.g);
  var exposed_rgb = lit_rgb * exposure;
  let peak = max(exposed_rgb.r, max(exposed_rgb.g, exposed_rgb.b));
  if (peak > 1.0e-5) {
    let compressed = peak / (1.0 + peak * 0.85);
    exposed_rgb *= compressed / peak;
  }
  let radiance = eengine_linear_rec709_to_rec2020(exposed_rgb);
  return vec4f(radiance * alpha, alpha);
}
`;
