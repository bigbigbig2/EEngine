/**
 * W5 + W7 Shared Surface Weather ABI, Precipitation Occlusion Depth Rasterizer,
 * and Post-FSR3 Full-Resolution GPU Precipitation (Rain / Snow / Splashes / Far Curtains) WGSL.
 *
 * Architecture highlights:
 * - Single shared 64 B `SurfaceWeatherUniform` and `512x512 depth32float` camera-following
 *   texel-snapped top-down orthographic `PrecipitationOcclusionMap` (covering 80 m x 80 m XZ,
 *   [camY - 60 m, camY + 120 m] Y in Reverse-Z: 1.0 = top, 0.0 = bottom).
 * - Consumes `ViewGeometryExecution` (unified G5 opaque geometry: covers both procedural Mesh
 *   and streamed Virtual Geometry without depending on GI).
 * - Renders particles and far curtains at 1.0x output resolution AFTER NativeTAA / FSR3 and
 *   BEFORE BloomPass (in-place on `reconstructedRadiance`), with 2x2 conservative soft depth
 *   testing against internal scene depth for 0.7x FSR3 smear-free, zero-trail rain & snow.
 */
import type { GeometryHierarchyView } from "../../geometry/GeometryHierarchy.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../../gpu/ViewGeometryAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "../resident_geometry.js";
import { LINEAR_REC709_TO_REC2020_WGSL } from "../working_color.js";
import { GLOBAL_WIND_TYPES_WGSL } from "./wind.js";

export type PrecipitationQuality = "performance" | "balanced" | "quality";

export interface PrecipitationQualitySpec {
  readonly maxParticles: number;
  readonly curtainLayers: 1 | 2;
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

/** Camera-centered toroidal wrap box half-extents in meters (36 m x 22 m x 36 m full volume). */
export const PRECIPITATION_BOX_HALF_X_M = 18.0;
export const PRECIPITATION_BOX_HALF_Y_M = 11.0;
export const PRECIPITATION_BOX_HALF_Z_M = 18.0;

/** Three strictly monotonic quality tiers (design §4C.3). */
export const PRECIPITATION_QUALITY_SPECS: Readonly<
  Record<PrecipitationQuality, PrecipitationQualitySpec>
> = Object.freeze({
  performance: Object.freeze({
    maxParticles: 16384,
    curtainLayers: 1,
    particleBufferBytes: 16384 * PRECIPITATION_PARTICLE_STRIDE_BYTES,
    indexBufferBytes: 16384 * 4,
  }),
  balanced: Object.freeze({
    maxParticles: 32768,
    curtainLayers: 2,
    particleBufferBytes: 32768 * PRECIPITATION_PARTICLE_STRIDE_BYTES,
    indexBufferBytes: 32768 * 4,
  }),
  quality: Object.freeze({
    maxParticles: 65536,
    curtainLayers: 2,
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
  target[10] = input.occlusionEnabled ? 1.0 : 0.0;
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

// 4-tap PCF roof exposure [0 = strictly sheltered indoors, 1 = exposed outdoors] for W7 & far curtains.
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
  let cluster = resident_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let tri_count = (cluster.counts >> 8u) & 255u;
  let tri_index = vertex_index / 3u;
  if (tri_index >= tri_count) {
    return vec4f(0.0, 0.0, 2.0, 1.0);
  }
  let tri = resident_triangle(cluster, tri_index);
  let corner = vertex_index - tri_index * 3u;
  let local_vertex = select(select(tri.x, tri.y, corner == 1u), tri.z, corner == 2u);
  let pos_obj = resident_position(cluster, local_vertex);
  let instance = frame_instances[cluster_ref.instance_slot];
  let model = eengine_instance_current_object_to_world(instance.source);
  let world_pos = model * vec4f(pos_obj, 1.0);
  return occlusion_view.clip_from_world * world_pos;
}
`;
}

/**
 * Pass 5A (`Precipitation/Simulate`):
 * - Advances 16k/32k/64k toroidal camera-following precipitation particles in world meters.
 * - Samples World `GlobalWindField` + gravity + snow 3D curl/sway.
 * - Culls particles strictly below `PrecipitationOcclusionMap` roof/archway blockers (0% indoor survival)
 *   and triggers ground/roof impact splashes for rain.
 * - Frustum-culls and stream-compacts visible particles into `visible_indices` + `DrawIndirectArgs`
 *   using workgroup-aggregated atomics (1 global atomic per 64 lanes).
 */
export const PRECIPITATION_SIMULATE_WGSL = /* wgsl */ `
${GLOBAL_WIND_TYPES_WGSL}
${SURFACE_WEATHER_OCCLUSION_WGSL}

struct PrecipitationParticle {
  // xyz: world position in meters, w: stable particle seed [0..1)
  pos_seed: vec4f,
  // xyz: velocity in m/s, w: >=0 falling phase, (-1.0..0.0) splash age, <= -1.5 indoor occluded
  vel_state: vec4f,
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

@group(0) @binding(0) var<uniform> sim: PrecipitationSimUniform;
@group(0) @binding(1) var<uniform> surface_weather: SurfaceWeatherUniform;
@group(0) @binding(2) var<uniform> wind: GlobalWindParameters;
@group(0) @binding(3) var wind_gust_tex: texture_2d<f32>;
@group(0) @binding(4) var wind_sampler: sampler;
@group(0) @binding(5) var occlusion_depth: texture_depth_2d;
@group(0) @binding(6) var<storage, read_write> particles: array<PrecipitationParticle>;
@group(0) @binding(7) var<storage, read_write> visible_indices: array<u32>;
@group(0) @binding(8) var<storage, read_write> counters: PrecipitationCounters;

var<workgroup> wg_visible_count: atomic<u32>;
var<workgroup> wg_visible_base: u32;
var<workgroup> wg_occluded_count: atomic<u32>;
var<workgroup> wg_splash_count: atomic<u32>;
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

@compute @workgroup_size(64, 1, 1)
fn main(
  @builtin(global_invocation_id) global_id: vec3u,
  @builtin(local_invocation_index) local_idx: u32
) {
  if (local_idx == 0u) {
    atomicStore(&wg_visible_count, 0u);
    atomicStore(&wg_occluded_count, 0u);
    atomicStore(&wg_splash_count, 0u);
    atomicStore(&wg_falling_count, 0u);
    atomicStore(&wg_tested_count, 0u);
  }
  if (global_id.x == 0u) {
    atomicStore(&counters.vertex_count, 6u);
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
    let half_box = sim.box_half_extents_mode.xyz;
    let full_box = half_box * 2.0;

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
      pos = cam_pos + (vec3f(rx, ry, rz) * 2.0 - vec3f(1.0)) * half_box;
      vel = vec3f(0.0, select(-1.8, -16.5, is_rain), 0.0);
    }

    let wind_world = wind_sample_world(pos, wind, wind_gust_tex, wind_sampler);
    let size_scale = clamp(sim.tuning.y, 0.4, 2.5);

    if (is_rain) {
      let fall_speed = (14.5 + 6.5 * seed) * mix(0.85, 1.25, clamp((size_scale - 0.4) / 2.1, 0.0, 1.0));
      let wind_horiz = wind_world.xz * (0.62 + 0.18 * seed);
      vel = vec3f(wind_horiz.x, -fall_speed + wind_world.y * 0.25, wind_horiz.y);
    } else {
      let fall_speed = (1.15 + 1.15 * seed) * mix(0.8, 1.3, clamp((size_scale - 0.4) / 2.1, 0.0, 1.0));
      let swirl_t = time_s * (1.2 + 0.9 * seed) + seed * 62.831853;
      let flutter = vec3f(
        sin(swirl_t) * 0.72 + cos(swirl_t * 0.57 + pos.y * 0.35) * 0.45,
        sin(swirl_t * 0.83) * 0.24,
        cos(swirl_t * 1.13) * 0.72 + sin(swirl_t * 0.61 + pos.x * 0.35) * 0.45
      );
      let wind_horiz = wind_world.xz * (0.88 + 0.22 * seed);
      vel = vec3f(wind_horiz.x + flutter.x, -fall_speed + wind_world.y * 0.45 + flutter.y, wind_horiz.y + flutter.z);
    }

    let prev_pos = pos;
    pos = pos + vel * dt;

    // Seamless toroidal wrap around camera box so even 100 m/s motion stays 100% populated.
    var rel = pos - cam_pos;
    let wrap_cells = floor((rel + half_box) / full_box);
    if (any(wrap_cells != vec3f(0.0))) {
      rel = rel - wrap_cells * full_box;
      // Add tiny fresh XZ jitter when wrapping vertically so rain columns never repeat rigidly.
      if (wrap_cells.y != 0.0) {
        let jx = (precip_rand01(idx * 7u + sim.counts.w * 13u + 1u) - 0.5) * 1.6;
        let jz = (precip_rand01(idx * 7u + sim.counts.w * 13u + 2u) - 0.5) * 1.6;
        rel.x = rel.x + jx - full_box.x * floor((rel.x + jx + half_box.x) / full_box.x);
        rel.z = rel.z + jz - full_box.z * floor((rel.z + jz + half_box.z) / full_box.z);
      }
      pos = cam_pos + rel;
    }

    var state = fract(seed + time_s * (0.35 + 0.4 * seed));

    if (idx < active_count) {
      atomicAdd(&wg_tested_count, 1u);

      let occ = precipitation_point_blocker_y(pos, surface_weather, occlusion_depth);
      let has_blocker = occ.x > 0.5;
      let blocker_y = occ.y;

      var is_occluded = false;
      var is_splash = false;

      if (has_blocker) {
        if (pos.y < blocker_y - 0.12) {
          is_occluded = true;
          state = -2.0;
          atomicAdd(&wg_occluded_count, 1u);
        } else if (
          is_rain &&
          sim.camera_forward_splash.w > 0.5 &&
          pos.y <= blocker_y + 0.16 &&
          (prev_pos.y >= blocker_y - 0.02 || ((idx & 7u) == 0u && pos.y <= blocker_y + 0.08))
        ) {
          // Particle struck roof or ground surface: render delicate micro-spray burst at blocker_y.
          is_splash = true;
          let splash_frac = clamp((blocker_y + 0.16 - pos.y) / 0.28, 0.02, 0.98);
          state = -splash_frac;
        }
      }

      if (!is_occluded) {
        // Quick clip-space frustum cull (padded for rain streak length) before GPU compaction.
        let render_pos = select(pos, vec3f(pos.x, blocker_y + 0.04, pos.z), is_splash);
        let clip = sim.view_proj_m * vec4f(render_pos, 1.0);
        let in_front = clip.w > 0.15;
        let pad = clip.w * 1.18 + 0.8;
        let in_frustum =
          in_front &&
          abs(clip.x) <= pad &&
          abs(clip.y) <= pad &&
          clip.z > 0.0;

        if (in_frustum) {
          should_emit = true;
          emit_packed = idx | select(0u, 0x80000000u, is_splash);
          if (is_splash) {
            atomicAdd(&wg_splash_count, 1u);
          } else {
            atomicAdd(&wg_falling_count, 1u);
          }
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
    let wg_spl = atomicLoad(&wg_splash_count);
    if (wg_spl > 0u) {
      atomicAdd(&counters.visible_splashes, wg_spl);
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
`;

/**
 * Pass 5B (`Precipitation/Render`):
 * Full-resolution Post-FSR3 / Post-TAA in-place rendering onto `reconstructedRadiance`:
 * - Entry points `vs_particle` / `fs_particle`: GPU-compacted rain streaks, snowflakes, and impact splashes.
 * - Entry points `vs_curtain` / `fs_curtain`: 2-layer wind-slanted far rain/snow curtains (18 m & 34 m).
 * - Uses 2x2 conservative Reverse-Z scene depth comparison (`0.25 m` soft fade) so 0.7x internal depth
 *   never causes hard edge aliasing or rain bleeding through walls.
 */
export const PRECIPITATION_RENDER_WGSL = /* wgsl */ `
${LINEAR_REC709_TO_REC2020_WGSL}
${SURFACE_WEATHER_OCCLUSION_WGSL}

struct PrecipitationParticle {
  pos_seed: vec4f,
  vel_state: vec4f,
};

struct PrecipitationRenderUniform {
  view_proj_m: mat4x4f,
  camera_pos_mode: vec4f,
  camera_right_outw: vec4f,
  camera_up_outh: vec4f,
  camera_vel_intensity: vec4f,
  depth_to_view: vec4f,
  sun_dir_time: vec4f,
  sun_color_curtains: vec4f,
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

struct ParticleVertexOut {
  @builtin(position) position: vec4f,
  @location(0) local_uv: vec2f,
  @location(1) color_rgb: vec3f,
  @location(2) params: vec4f, // x: alpha_scale, y: view_z_m, z: kind (0=rain, 1=snow, 2=splash), w: seed/phase
};

fn precip_eval_lighting(
  world_pos_m: vec3f,
  view_dir: vec3f,
  is_snow: bool
) -> vec3f {
  let sun_dir = normalize(render_u.sun_dir_time.xyz);
  let sun_col = render_u.sun_color_curtains.rgb;
  let sky_amb = render_u.sky_ambient_windx.rgb;

  let cos_sun = dot(view_dir, sun_dir);
  var sun_phase = 0.0;
  if (is_snow) {
    // Soft wrap-diffuse + forward ice scatter for snowflakes
    let fwd = pow(clamp(cos_sun * 0.5 + 0.5, 0.0, 1.0), 2.5);
    sun_phase = 0.34 + 0.42 * fwd;
  } else {
    // Grazing specular glint + Mie forward scatter for transparent raindrops
    let fwd = pow(clamp(cos_sun * 0.5 + 0.5, 0.0, 1.0), 4.0);
    let back_glint = pow(clamp(-cos_sun * 0.5 + 0.5, 0.0, 1.0), 3.0);
    sun_phase = 0.18 + 0.55 * fwd + 0.22 * back_glint;
  }

  var lighting = sky_amb * select(0.50, 0.72, is_snow) + sun_col * sun_phase;

  // Evaluate up to 4 nearest local lights (streetlamps / pavilion sconces)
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
      let atten = (win * win) / max(dist2, 0.35);
      lighting = lighting + l_col_c.rgb * (atten * select(0.32, 0.52, is_snow));
    }
  }
  return lighting;
}

// 1-tap Reverse-Z scene depth compare for smooth distant curtains (4x fewer depth reads than 2x2).
fn precip_soft_depth_occlusion_1tap(frag_xy: vec2f, view_z_m: f32) -> f32 {
  let out_size = max(vec2f(render_u.camera_right_outw.w, render_u.camera_up_outh.w), vec2f(1.0));
  let uv = frag_xy / out_size;
  let depth_dims = vec2i(textureDimensions(scene_depth));
  let coord = clamp(vec2i(uv * vec2f(depth_dims)), vec2i(0), depth_dims - vec2i(1));
  let z = textureLoad(scene_depth, coord, 0);
  if (z <= 1.0e-6) {
    return 1.0;
  }
  let d2v = render_u.depth_to_view.xy;
  let scene_view_z_world = d2v.y / max(z - d2v.x, 1.0e-6);
  let diff_m = (scene_view_z_world - view_z_m) * render_u.wind_z_tuning.y;
  return smoothstep(-0.08, 0.85, diff_m);
}

// 2x2 conservative Reverse-Z scene depth compare (max reverse-Z = nearest solid surface).
fn precip_soft_depth_occlusion(frag_xy: vec2f, particle_view_z_m: f32) -> f32 {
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
  return smoothstep(-0.04, 0.28, diff_m);
}

@vertex
fn vs_particle(
  @builtin(vertex_index) vertex_index: u32,
  @builtin(instance_index) instance_index: u32
) -> ParticleVertexOut {
  var out: ParticleVertexOut;
  let packed = visible_indices[instance_index];
  let idx = packed & 0x7fffffffu;
  let is_splash = (packed & 0x80000000u) != 0u;
  let p = particles[idx];

  let mode = u32(round(render_u.camera_pos_mode.w));
  let is_snow = mode == 2u;
  let cam_pos = render_u.camera_pos_mode.xyz;
  let out_size = vec2f(render_u.camera_right_outw.w, render_u.camera_up_outh.w);
  let size_scale = clamp(render_u.depth_to_view.z, 0.4, 2.5);
  let streak_scale = clamp(render_u.depth_to_view.w, 0.4, 2.5);
  let seed = p.pos_seed.w;

  // 2 triangles per quad
  let corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0),
    vec2f(1.0, -1.0),
    vec2f(1.0, 1.0),
    vec2f(-1.0, -1.0),
    vec2f(1.0, 1.0),
    vec2f(-1.0, 1.0)
  );
  let corner = corners[vertex_index];

  var world_pos = p.pos_seed.xyz;
  if (is_splash) {
    let occ = precipitation_point_blocker_y(world_pos, surface_weather, occlusion_depth);
    if (occ.x > 0.5) {
      world_pos.y = occ.y + 0.022;
    }
  }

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

  let near_fade = smoothstep(0.85, 2.35, dist_m);
  let far_fade = 1.0 - smoothstep(13.5, 18.5, dist_m);
  let dist_fade = near_fade * far_fade;

  let color_rgb = precip_eval_lighting(world_pos, view_dir, is_snow);
  var ndc_offset = vec2f(0.0);
  var alpha_scale = dist_fade;
  var kind = select(0.0, 1.0, is_snow);

  if (is_splash) {
    kind = 2.0;
    let splash_age = clamp(-p.vel_state.w, 0.0, 1.0);
    let splash_r_m = (0.026 + 0.038 * splash_age) * size_scale;
    let clip_right = render_u.view_proj_m * vec4f(world_pos + render_u.camera_right_outw.xyz * splash_r_m, 1.0);
    let clip_up = render_u.view_proj_m * vec4f(world_pos + vec3f(0.0, splash_r_m * 0.85, 0.0), 1.0);
    let rad_x_px = clamp(length((clip_right.xy / max(clip_right.w, 0.1) - ndc_center) * px_per_ndc), 1.5, 11.0);
    let rad_y_px = clamp(length((clip_up.xy / max(clip_up.w, 0.1) - ndc_center) * px_per_ndc), 1.4, 10.0);
    ndc_offset = vec2f(corner.x * rad_x_px, corner.y * rad_y_px) * ndc_per_px;
    let splash_dist_fade = smoothstep(0.6, 1.8, dist_m) * (1.0 - smoothstep(6.5, 13.5, dist_m));
    alpha_scale = splash_dist_fade * pow(1.0 - splash_age, 1.35) * 0.26;
    out.params = vec4f(alpha_scale, clip_center.w, kind, splash_age);
  } else if (is_snow) {
    let size_u = seed * seed;
    let radius_m = (0.0065 + 0.0175 * size_u) * size_scale;
    let clip_edge = render_u.view_proj_m * vec4f(world_pos + render_u.camera_right_outw.xyz * radius_m, 1.0);
    let phys_px = length((clip_edge.xy / max(clip_edge.w, 0.1) - ndc_center) * px_per_ndc);
    let clamped_px = clamp(phys_px, 1.45, 11.5);
    let area_atten = clamp(phys_px / clamped_px, 0.30, 1.0);

    // Subtle velocity stretch in strong blizzard winds while keeping calm snow gently round
    let v_rel = p.vel_state.xyz - render_u.camera_vel_intensity.xyz;
    let clip_tail = render_u.view_proj_m * vec4f(world_pos - v_rel * 0.016, 1.0);
    let delta_px = (ndc_center - clip_tail.xy / max(clip_tail.w, 0.1)) * px_per_ndc;
    let vel_len_px = length(delta_px);
    var axis_px = vec2f(0.0, -1.0);
    if (vel_len_px > 0.25) {
      axis_px = delta_px / vel_len_px;
    }
    let perp_px = vec2f(-axis_px.y, axis_px.x);
    let stretch = clamp(1.0 + (vel_len_px - clamped_px) * 0.22, 1.0, 1.85);
    let near_bokeh = smoothstep(0.85, 2.8, dist_m);
    let offset_px = axis_px * (corner.y * clamped_px * stretch) + perp_px * (corner.x * clamped_px);
    ndc_offset = offset_px * ndc_per_px;
    alpha_scale = dist_fade * area_atten * mix(0.45, 1.0, near_bokeh) * (0.36 + 0.38 * seed);
    out.params = vec4f(alpha_scale, clip_center.w, kind, seed);
  } else {
    // Velocity-aligned rain streak with area-conserving output width floor & per-drop length variance
    let v_rel = p.vel_state.xyz - render_u.camera_vel_intensity.xyz;
    let shutter_s = clamp(0.022 * streak_scale * (0.72 + 0.56 * seed), 0.009, 0.056);
    let tail_world = world_pos - v_rel * shutter_s;
    let clip_tail = render_u.view_proj_m * vec4f(tail_world, 1.0);
    let ndc_tail = clip_tail.xy / max(clip_tail.w, 0.1);
    let delta_px = (ndc_center - ndc_tail) * px_per_ndc;
    let raw_len_px = length(delta_px);
    var axis_px = vec2f(0.0, -1.0);
    if (raw_len_px > 0.25) {
      axis_px = delta_px / raw_len_px;
    }
    let perp_px = vec2f(-axis_px.y, axis_px.x);
    let len_px = clamp(raw_len_px, 4.0, 84.0);

    let width_m = (0.0042 + 0.0040 * seed * seed) * size_scale;
    let clip_side = render_u.view_proj_m * vec4f(world_pos + render_u.camera_right_outw.xyz * width_m, 1.0);
    let phys_w_px = length((clip_side.xy / max(clip_side.w, 0.1) - ndc_center) * px_per_ndc);
    let half_w_px = clamp(phys_w_px, 1.25, 4.2) * 0.5;
    let area_atten = clamp((phys_w_px + 0.28) / max(half_w_px * 2.0, 1.0), 0.22, 1.0);

    let offset_px = axis_px * (corner.y * len_px * 0.5) + perp_px * (corner.x * half_w_px);
    ndc_offset = offset_px * ndc_per_px;
    alpha_scale = dist_fade * area_atten * (0.20 + 0.24 * seed);
    out.params = vec4f(alpha_scale, clip_center.w, kind, seed);
  }

  out.position = vec4f((ndc_center + ndc_offset) * clip_center.w, clip_center.z, clip_center.w);
  out.local_uv = corner;
  out.color_rgb = color_rgb;
  return out;
}

@fragment
fn fs_particle(in: ParticleVertexOut) -> @location(0) vec4f {
  let depth_vis = precip_soft_depth_occlusion(in.position.xy, in.params.y);
  if (depth_vis <= 0.005) {
    discard;
  }

  let uv = in.local_uv;
  let kind = in.params.z;
  var shape_alpha = 0.0;

  if (kind > 1.5) {
    // Delicate rain impact micro-spray: 3 tiny rising droplets + soft contact mist puff
    let age = in.params.w;
    let spread = 0.22 + 0.56 * age;
    let lift = 0.10 + 0.52 * (age - 0.45 * age * age);
    let d1 = length(uv - vec2f(-spread * 0.72, lift * 0.85));
    let d2 = length(uv - vec2f(spread * 0.68, lift * 0.78));
    let d3 = length(uv - vec2f(spread * 0.08, lift * 1.04));
    let drops =
      exp(-d1 * d1 * 28.0) +
      exp(-d2 * d2 * 28.0) +
      exp(-d3 * d3 * 32.0);
    let mist_r = length(vec2f(uv.x * 0.9, (uv.y + 0.35) * 1.45));
    let mist = exp(-mist_r * mist_r * 5.5) * 0.42;
    let base_cut = smoothstep(-0.75, -0.20, uv.y);
    shape_alpha = clamp((drops * 0.72 + mist) * base_cut, 0.0, 1.0);
  } else if (kind > 0.5) {
    // Organic soft-bokeh snowflake clump with feathery optical halo (no sharp 6-point star)
    let r = length(uv);
    if (r >= 1.0) {
      discard;
    }
    let ang = atan2(uv.y, uv.x);
    let phase = in.params.w * 6.2831853;
    let organic = 0.93 + 0.045 * cos(ang * 3.0 + phase) + 0.025 * sin(ang * 5.0 - phase * 1.7);
    let rn = r / organic;
    let core = exp(-rn * rn * 3.6);
    let feather = smoothstep(1.0, 0.22, rn);
    shape_alpha = feather * (0.38 + 0.62 * core);
  } else {
    // Glossy tapered motion-blur raindrop: bright leading tip (+uv.y) + soft trailing tail (-uv.y)
    let perp = exp(-uv.x * uv.x * 6.8);
    let tail_taper = smoothstep(-1.0, 0.55, uv.y);
    let head_cap = smoothstep(1.0, 0.72, uv.y);
    let head_glint = 0.52 + 0.65 * smoothstep(0.05, 0.78, uv.y);
    shape_alpha = perp * tail_taper * head_cap * head_glint;
  }

  let alpha = clamp(shape_alpha * in.params.x * depth_vis, 0.0, 0.85);
  if (alpha <= 0.003) {
    discard;
  }
  let exposure = max(pre_exposure[0], 1.0e-6);
  let tint = select(vec3f(0.84, 0.90, 0.98), vec3f(0.95, 0.97, 1.0), kind > 0.5 && kind < 1.5);
  let radiance = eengine_linear_rec709_to_rec2020(in.color_rgb * tint * exposure);
  return vec4f(radiance * alpha, alpha);
}

// --- Draw 2: Single-Pass Dual-Layer Wind-Slanted Far Rain / Snow Curtains (20 m + 38 m fused) ---

struct CurtainVertexOut {
  @builtin(position) position: vec4f,
  @location(0) world_pos_m: vec3f,
  @location(1) curtain_uv: vec2f,
  @location(2) view_z_m: f32,
  @location(3) lit_rgb: vec3f,
};

fn curtain_hash_u32(ix: u32, iy: i32) -> f32 {
  var h = (ix * 374761393u) ^ (bitcast<u32>(iy) * 668265263u);
  h = (h ^ (h >> 13u)) * 1274126177u;
  return f32((h ^ (h >> 16u)) & 0x00ffffffu) / 16777216.0;
}

// Fast power-of-2 periodic 2D value noise (zero float division, seamless across u=0..1)
fn curtain_periodic_noise_pow2(p: vec2f, mask_x: u32) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let ix0 = bitcast<u32>(i.x) & mask_x;
  let ix1 = (ix0 + 1u) & mask_x;
  let a = curtain_hash_u32(ix0, i.y);
  let b = curtain_hash_u32(ix1, i.y);
  let c = curtain_hash_u32(ix0, i.y + 1);
  let d = curtain_hash_u32(ix1, i.y + 1);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

@vertex
fn vs_curtain(@builtin(vertex_index) vertex_index: u32) -> CurtainVertexOut {
  var out: CurtainVertexOut;
  const SEGMENTS: u32 = 32u;
  let seg = vertex_index / 6u;
  let corner_idx = vertex_index - seg * 6u;

  let u_corners = array<f32, 6>(0.0, 1.0, 1.0, 0.0, 1.0, 0.0);
  let v_corners = array<f32, 6>(0.0, 0.0, 1.0, 0.0, 1.0, 1.0);
  let u0 = (f32(seg) + u_corners[corner_idx]) / f32(SEGMENTS);
  let v0 = v_corners[corner_idx];

  let radius = 22.0;
  let half_h = 26.0;
  let angle = u0 * 6.28318530718;

  let cam_pos = render_u.camera_pos_mode.xyz;
  let is_snow = u32(round(render_u.camera_pos_mode.w)) == 2u;
  let wind_xz = vec2f(render_u.sky_ambient_windx.w, render_u.wind_z_tuning.x);
  let y_rel = (v0 * 2.0 - 1.0) * half_h;
  // Tilt upper cylinder opposite wind (clamped within 45% of radius so 20 m/s blizzards never self-fold)
  let tilt_factor = select(0.024, 0.045, is_snow);
  let raw_tilt_xz = -wind_xz * (y_rel * tilt_factor);
  let tilt_len = length(raw_tilt_xz);
  let max_tilt = radius * 0.42;
  let tilt_xz = select(raw_tilt_xz, raw_tilt_xz * (max_tilt / max(tilt_len, 1.0e-4)), tilt_len > max_tilt);

  let world_pos = vec3f(
    cam_pos.x + cos(angle) * radius + tilt_xz.x,
    cam_pos.y + y_rel,
    cam_pos.z + sin(angle) * radius + tilt_xz.y
  );
  let clip = render_u.view_proj_m * vec4f(world_pos, 1.0);
  let view_dir = normalize(world_pos - cam_pos);
  let lit = precip_eval_lighting(world_pos, view_dir, is_snow) * 0.78;
  let tint = select(vec3f(0.76, 0.83, 0.92), vec3f(0.90, 0.94, 0.99), is_snow);
  let exposure = max(pre_exposure[0], 1.0e-6);

  out.position = clip;
  out.world_pos_m = world_pos;
  out.curtain_uv = vec2f(u0, v0);
  out.view_z_m = max(clip.w, 0.1);
  out.lit_rgb = eengine_linear_rec709_to_rec2020(lit * tint * exposure);
  return out;
}

@fragment
fn fs_curtain(in: CurtainVertexOut) -> @location(0) vec4f {
  let intensity = clamp(render_u.camera_vel_intensity.w, 0.0, 1.0);
  let v_fade = smoothstep(0.08, 0.36, in.curtain_uv.y) * smoothstep(0.92, 0.56, in.curtain_uv.y);
  if (intensity * v_fade <= 0.005) {
    discard;
  }

  let depth_vis = precip_soft_depth_occlusion_1tap(in.position.xy, in.view_z_m);
  if (depth_vis <= 0.005) {
    discard;
  }

  // Single-tap roof height lookup with 3.6 m smooth vertical feather (no hard seam across arches)
  let occ = precipitation_point_blocker_y(in.world_pos_m, surface_weather, occlusion_depth);
  let roof_vis = select(1.0, smoothstep(0.0, 3.6, in.world_pos_m.y - occ.y), occ.x > 0.5);
  if (roof_vis <= 0.01) {
    discard;
  }

  let is_snow = u32(round(render_u.camera_pos_mode.w)) == 2u;
  let dual_layer = render_u.sun_color_curtains.w > 1.5;
  let time_s = render_u.sun_dir_time.w;
  let theta = in.curtain_uv.x * 6.28318530718;
  // Cheap analytic seamless rolling squall modulation (zero extra hash/noise taps)
  let squall = 0.72 + 0.18 * sin(theta * 5.0 + time_s * 0.45 + in.curtain_uv.y * 2.5)
    + 0.10 * cos(theta * 11.0 - time_s * 0.32);

  var sheet = 0.0;
  if (is_snow) {
    let n1 = curtain_periodic_noise_pow2(
      vec2f(in.curtain_uv.x * 128.0 + time_s * 1.1, in.curtain_uv.y * 16.0 + time_s * 1.2),
      127u
    );
    var veil = (0.30 + 0.70 * n1) * 0.044;
    if (dual_layer) {
      let n2 = curtain_periodic_noise_pow2(
        vec2f(in.curtain_uv.x * 256.0 - time_s * 0.7, in.curtain_uv.y * 26.0 + time_s * 0.85),
        255u
      );
      veil = veil + (0.25 + 0.75 * n2) * 0.028;
    }
    sheet = veil * squall * intensity;
  } else {
    // High-frequency fine wind-slanted rain sheet (near 20 m + optional fused far 38 m band)
    let f1 = curtain_periodic_noise_pow2(
      vec2f(in.curtain_uv.x * 256.0, in.curtain_uv.y * 3.6 + time_s * 3.4),
      255u
    );
    var mist = (0.32 + 0.68 * smoothstep(0.28, 0.88, f1)) * 0.052;
    if (dual_layer) {
      let f2 = curtain_periodic_noise_pow2(
        vec2f(in.curtain_uv.x * 512.0 + 37.0, in.curtain_uv.y * 5.2 + time_s * 4.4),
        511u
      );
      mist = mist + (0.28 + 0.72 * smoothstep(0.32, 0.90, f2)) * 0.036;
    }
    sheet = mist * squall;
  }

  let alpha = clamp(sheet * intensity * v_fade * depth_vis * roof_vis, 0.0, 0.16);
  if (alpha <= 0.002) {
    discard;
  }
  return vec4f(in.lit_rgb * alpha, alpha);
}
`;
