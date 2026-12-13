/**
 * McGuire 2012 / Guerrilla-McGuire 2014 Velocity Motion Blur (`A Reconstruction Filter for Plausible Motion Blur`).
 *
 * Strictly executes in Post-FSR3 / Post-DoF output resolution domain (Anchor P1) and strictly honors
 * Anchor A5 (`enabled === false` => `addToGraph()` returns `scene` unchanged with 0 Pass / 0 B).
 *
 * Zero extra geometry cost: directly decodes EEngine's `NativeTemporalSeed` (`rg32uint`) via
 * `TEMPORAL_SEED_CODEC_WGSL::unpack_temporal_seed()`.
 *
 * Ultra-Low-Bandwidth 3-Stage Compute Pipeline:
 *   1. `MotionBlur/prep_tile_max` — fused quarter-res velocity+depth cache (`rgba16float`, ~1 MiB L2-resident)
 *      + in-workgroup 4x4 LDS reduction writing `16x16` full-res `tileMax` in a single compute pass.
 *   2. `MotionBlur/neighbor_max`  — 3x3 directional tile neighborhood dominant-velocity dilation (`rgba16float`).
 *   3. `MotionBlur/gather`        — fast 1-tap static tile early-out when `|vN| < 0.5 px`; otherwise IGN-jittered
 *      15-tap or 23-tap center-symmetric dual-axis depth-aware reconstruction with `softDepthCompare`, `cone`,
 *      `cylinder`, and center-weight conservation (reads L2-resident `velDepth` on uniform-velocity tiles and
 *      exact full-res center depth on velocity-discontinuity silhouettes -> zero static pillar bleed).
 */
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import {
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SEED_VIEW_BYTES,
  NATIVE_TEMPORAL_SEED_VIEW_WGSL,
  TEMPORAL_SEED_CODEC_WGSL,
  temporalMotionHelperWgsl
} from "../../gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_RECORD_STRIDE, GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import {
  DEFAULT_MOTION_BLUR_SETTINGS,
  type MotionBlurSettings
} from "./PostProcessSettings.js";

export const MOTION_BLUR_TILE_SIZE = 16;
export const MOTION_BLUR_SOFT_Z_EXTENT_M = 0.1;

const UNIFORM_BYTES = 64;
const UNIFORM_STRIDE = 256;
const UNIFORM_RING_SLOTS = 16;

/**
 * Pure CPU shutter-scaled pixel velocity equation matching WGSL `clamp_velocity`.
 */
export function computeShutterVelocityPx(
  motionUv: readonly [number, number],
  width: number,
  height: number,
  settings: Readonly<MotionBlurSettings>,
  actualFps: number
): readonly [number, number] {
  const safeFps = Math.max(15, Math.min(240, Number.isFinite(actualFps) ? actualFps : settings.targetFps));
  const shutterScale = Math.max(0, settings.shutterAngleRatio) * (settings.targetFps / safeFps);
  const vx = motionUv[0] * width * shutterScale;
  const vy = motionUv[1] * height * shutterScale;
  const speed = Math.hypot(vx, vy);
  const maxR = Math.max(1, settings.maxBlurRadiusPx);
  if (speed > maxR && speed > 1e-6) {
    const s = maxR / speed;
    return [vx * s, vy * s];
  }
  return [vx, vy];
}

/** McGuire 2012/2014 soft depth comparison: returns ~1 when `zB` is in front of `zA`. */
export function mcGuireSoftDepthCompare(zA: number, zB: number, softZExtent = MOTION_BLUR_SOFT_Z_EXTENT_M): number {
  const denom = Math.max(1e-4, softZExtent);
  return Math.max(0, Math.min(1, 1.0 - (zB - zA) / denom));
}

/** McGuire 2012/2014 cone kernel: linear falloff from 1 at dist=0 to 0 at dist=speed. */
export function mcGuireCone(distPx: number, speedPx: number): number {
  return Math.max(0, Math.min(1, 1.0 - distPx / Math.max(speedPx, 0.5)));
}

/** McGuire 2012/2014 cylinder kernel: smooth coverage for surfaces moving at comparable depth. */
export function mcGuireCylinder(distPx: number, speedPx: number): number {
  const s = Math.max(speedPx, 0.5);
  const t = Math.max(0, Math.min(1, (distPx - 0.95 * s) / Math.max(0.1 * s, 1e-4)));
  const smooth = t * t * (3.0 - 2.0 * t);
  return 1.0 - smooth;
}

const WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${NATIVE_TEMPORAL_SEED_VIEW_WGSL}
${TEMPORAL_SEED_CODEC_WGSL}

const TILE_K: u32 = ${MOTION_BLUR_TILE_SIZE}u;
const INV_SOFT_Z: f32 = ${1 / MOTION_BLUR_SOFT_Z_EXTENT_M};

struct MotionBlurUniforms {
  // 0..15
  out_width: u32,
  out_height: u32,
  tile_width: u32,
  tile_height: u32,
  // 16..31
  seed_width: u32,
  seed_height: u32,
  sample_count: u32,
  frame_index: u32,
  // 32..47
  shutter_scale: f32,
  max_radius_px: f32,
  camera_near: f32,
  inv_far: f32,
  // 48..63
  quarter_width: u32,
  quarter_height: u32,
  depth_width: u32,
  depth_height: u32,
}

fn linearize_reverse_z(d: f32, near_plane: f32, inv_far: f32) -> f32 {
  if (d <= 1e-6) {
    return 60000.0;
  }
  let denom = max(d * (1.0 - near_plane * inv_far) + near_plane * inv_far, 1e-6);
  return min(near_plane / denom, 60000.0);
}

fn ign(pixel: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(pixel, vec2f(0.06711056, 0.00583715))));
}

fn soft_depth_compare(z_a: f32, z_b: f32) -> f32 {
  return clamp(1.0 - (z_b - z_a) * INV_SOFT_Z, 0.0, 1.0);
}

fn cone(dist_px: f32, inv_speed_px: f32) -> f32 {
  return clamp(1.0 - dist_px * inv_speed_px, 0.0, 1.0);
}

fn cylinder(dist_px: f32, speed_px: f32) -> f32 {
  let s = max(speed_px, 0.5);
  return 1.0 - smoothstep(0.95 * s, 1.05 * s, dist_px);
}

fn clamp_velocity(v_px: vec2f, max_r: f32) -> vec3f {
  let len = length(v_px);
  if (len > max_r && len > 1e-5) {
    return vec3f(v_px * (max_r / len), max_r);
  }
  return vec3f(v_px, len);
}

// --- Stage 1: Fused Quarter-Res Velocity/Depth Pack + 4x4 Sub-Quad LDS TileMax (16x16 full-res tiles) ---
@group(0) @binding(0) var prep_seed: texture_2d<u32>;
@group(0) @binding(1) var prep_depth: texture_depth_2d;
@group(0) @binding(2) var<uniform> prep_params: MotionBlurUniforms;
@group(0) @binding(3) var prep_vel_depth_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var prep_tile_max_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var prep_identity: texture_2d<u32>;
@group(0) @binding(6) var<uniform> prep_seed_view: NativeTemporalSeedView;
@group(0) @binding(7) var<storage, read> prep_instance_revs: array<vec4u>;
@group(0) @binding(8) var<storage, read> prep_source_instances: array<EEngineInstanceRecord>;
${temporalMotionHelperWgsl({
  view: "prep_seed_view",
  dynamicVelocity: "prep_seed",
  instanceRevs: "prep_instance_revs",
  sourceInstances: "prep_source_instances"
})}

var<workgroup> lds_tile_vel: array<vec3f, 64>;

@compute @workgroup_size(8, 8)
fn prep_tile_max(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  var v3 = vec3f(0.0);
  var valid_px = false;
  if (id.x < prep_params.quarter_width && id.y < prep_params.quarter_height) {
    valid_px = true;
    let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(f32(prep_params.quarter_width), f32(prep_params.quarter_height));
    let dp = clamp(
      vec2i(uv * vec2f(f32(prep_params.depth_width), f32(prep_params.depth_height))),
      vec2i(0),
      vec2i(i32(prep_params.depth_width) - 1, i32(prep_params.depth_height) - 1)
    );
    let d = textureLoad(prep_depth, dp, 0);
    var motion_uv = vec2f(0.0);
    if (prep_seed_view.control.x != 0u) {
      let id_val = textureLoad(prep_identity, dp, 0).x;
      let reproj = temporal_reproject_pixel(vec2u(dp), d, id_val);
      motion_uv = select(vec2f(0.0), reproj.motion, reproj.valid);
    } else {
      let sp = clamp(
        vec2i(uv * vec2f(f32(prep_params.seed_width), f32(prep_params.seed_height))),
        vec2i(0),
        vec2i(i32(prep_params.seed_width) - 1, i32(prep_params.seed_height) - 1)
      );
      let raw = textureLoad(prep_seed, sp, 0).xy;
      motion_uv = unpack_temporal_seed(raw).motion;
    }
    let out_dims = vec2f(f32(prep_params.out_width), f32(prep_params.out_height));
    v3 = clamp_velocity(motion_uv * out_dims * prep_params.shutter_scale, prep_params.max_radius_px);
    let lin_z = linearize_reverse_z(d, prep_params.camera_near, prep_params.inv_far);
    textureStore(prep_vel_depth_out, vec2i(id.xy), vec4f(v3.x, v3.y, v3.z, lin_z));
  }

  let lidx = lid.y * 8u + lid.x;
  lds_tile_vel[lidx] = select(vec3f(0.0, 0.0, -1.0), v3, valid_px);
  workgroupBarrier();

  if ((lid.x & 3u) == 0u && (lid.y & 3u) == 0u) {
    let tile_xy = id.xy / 4u;
    if (tile_xy.x < prep_params.tile_width && tile_xy.y < prep_params.tile_height) {
      var best = vec3f(0.0);
      var min_speed = 1e6;
      for (var dy = 0u; dy < 4u; dy = dy + 1u) {
        for (var dx = 0u; dx < 4u; dx = dx + 1u) {
          let cand = lds_tile_vel[(lid.y + dy) * 8u + (lid.x + dx)];
          if (cand.z >= 0.0) {
            best = select(best, cand, cand.z > best.z);
            min_speed = min(min_speed, cand.z);
          }
        }
      }
      if (min_speed > 1e5) {
        min_speed = 0.0;
      }
      textureStore(prep_tile_max_out, vec2i(tile_xy), vec4f(best.x, best.y, best.z, min_speed));
    }
  }
}

// --- Stage 2: 3x3 Directional NeighborMax + Min-Speed Uniform Tile Classification ---
@group(0) @binding(0) var nm_in: texture_2d<f32>;
@group(0) @binding(1) var<uniform> nm_params: MotionBlurUniforms;
@group(0) @binding(2) var nm_out: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn neighbor_max(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= nm_params.tile_width || id.y >= nm_params.tile_height) {
    return;
  }
  let center = vec2i(id.xy);
  let max_coord = vec2i(i32(nm_params.tile_width) - 1, i32(nm_params.tile_height) - 1);
  let center_data = textureLoad(nm_in, center, 0);
  var best = center_data.xyz;
  var min_neighbor_speed = center_data.w;

  for (var dy = -1; dy <= 1; dy = dy + 1) {
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      if (dx == 0 && dy == 0) {
        continue;
      }
      let np = clamp(center + vec2i(dx, dy), vec2i(0), max_coord);
      let nd = textureLoad(nm_in, np, 0);
      min_neighbor_speed = min(min_neighbor_speed, nd.w);
      let nv = nd.xyz;
      if (nv.z <= best.z) {
        continue;
      }
      if (dx != 0 && dy != 0) {
        let diag_dir = vec2f(f32(dx), f32(dy));
        let alignment = abs(dot(nv.xy, diag_dir)) / max(nv.z * 1.41421356, 1e-4);
        if (alignment < 0.35) {
          continue;
        }
      }
      best = nv;
    }
  }
  textureStore(nm_out, center, vec4f(best.x, best.y, best.z, min_neighbor_speed));
}

// --- Stage 3: McGuire 2014 Depth-Aware Center-Symmetric Reconstruction ---
@group(0) @binding(0) var mb_scene_hdr: texture_2d<f32>;
@group(0) @binding(1) var mb_scene_depth: texture_depth_2d;
@group(0) @binding(2) var mb_vel_depth: texture_2d<f32>;
@group(0) @binding(3) var mb_neighbor_max: texture_2d<f32>;
@group(0) @binding(4) var<uniform> mb_params: MotionBlurUniforms;
@group(0) @binding(5) var mb_output_hdr: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(16, 8)
fn gather(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= mb_params.out_width || id.y >= mb_params.out_height) {
    return;
  }
  let px = vec2i(id.xy);
  let tile_px = min(
    vec2i(id.xy / TILE_K),
    vec2i(i32(mb_params.tile_width) - 1, i32(mb_params.tile_height) - 1)
  );
  let vn_sample = textureLoad(mb_neighbor_max, tile_px, 0);
  let vn = vn_sample.xy;
  let vn_len = vn_sample.z;
  let min_neighbor_speed = vn_sample.w;

  let c_x = textureLoad(mb_scene_hdr, px, 0);
  // Fast-Path 1: Static tile early-out (< 0.5 px max velocity in 3x3 tile neighborhood).
  if (vn_len < 0.5) {
    textureStore(mb_output_hdr, px, c_x);
    return;
  }

  let out_max_i = vec2i(i32(mb_params.out_width) - 1, i32(mb_params.out_height) - 1);
  let px_f = vec2f(id.xy) + vec2f(0.5);
  let half_pairs = max(1u, (mb_params.sample_count - 1u) / 2u);
  let inv_pairs = 1.0 / f32(half_pairs);
  let jitter = ign(px_f + vec2f(f32(mb_params.frame_index & 63u) * 5.588238));
  let jitter_offset = (jitter - 0.5) * inv_pairs;

  // Fast-Path 2 (Guerrilla/UE5 Uniform Motion Tile): entire 3x3 neighborhood moves at uniform speed ->
  // skip per-tap vel/depth reads and evaluate exact symmetric IGN-jittered box filter along vn.
  if (min_neighbor_speed >= vn_len * 0.9) {
    var acc = c_x.rgb;
    for (var i = 1u; i <= half_pairs; i = i + 1u) {
      let t_base = clamp((f32(i) - 0.5) * inv_pairs + jitter_offset, 0.02, 1.0);
      let step_vec_px = vn * t_base;
      let c_p = textureLoad(mb_scene_hdr, clamp(vec2i(px_f + step_vec_px), vec2i(0), out_max_i), 0).rgb;
      let c_m = textureLoad(mb_scene_hdr, clamp(vec2i(px_f - step_vec_px), vec2i(0), out_max_i), 0).rgb;
      acc += c_p + c_m;
    }
    let out_rgb = acc / f32(half_pairs * 2u + 1u);
    textureStore(mb_output_hdr, px, vec4f(out_rgb, c_x.a));
    return;
  }

  let out_dims = vec2f(f32(mb_params.out_width), f32(mb_params.out_height));
  let inv_dims = vec2f(1.0) / out_dims;
  let uv_x = px_f * inv_dims;

  let q_scale = vec2f(f32(mb_params.quarter_width), f32(mb_params.quarter_height)) * inv_dims;
  let q_max_i = vec2i(i32(mb_params.quarter_width) - 1, i32(mb_params.quarter_height) - 1);
  let vd_x = textureLoad(mb_vel_depth, clamp(vec2i(px_f * q_scale), vec2i(0), q_max_i), 0);
  let v_x = vd_x.xy;
  let speed_x = vd_x.z;
  let safe_speed_x = max(speed_x, 0.5);
  let inv_speed_x = 1.0 / safe_speed_x;

  let dp_x = clamp(
    vec2i(uv_x * vec2f(f32(mb_params.depth_width), f32(mb_params.depth_height))),
    vec2i(0),
    vec2i(i32(mb_params.depth_width) - 1, i32(mb_params.depth_height) - 1)
  );
  let z_x = linearize_reverse_z(textureLoad(mb_scene_depth, dp_x, 0), mb_params.camera_near, mb_params.inv_far);

  let wn_dir = vn / max(vn_len, 1e-5);
  let has_own_vel = speed_x > 0.5;
  let wx_dir = select(wn_dir, v_x * inv_speed_x, has_own_vel);

  // Center pixel weight conservation (McGuire 2012/2014).
  var weight_sum = inv_speed_x;
  var color_sum = c_x.rgb * weight_sum;

  for (var i = 1u; i <= half_pairs; i = i + 1u) {
    let t_base = clamp((f32(i) - 0.5) * inv_pairs + jitter_offset, 0.02, 1.0);
    let use_local = has_own_vel && ((i & 1u) == 0u);
    let step_len = select(vn_len, speed_x, use_local);
    let step_dir = select(wn_dir, wx_dir, use_local);
    let dist_px = step_len * t_base;
    let step_vec_px = step_dir * dist_px;
    let cone_x = cone(dist_px, inv_speed_x);
    let cyl_x = cylinder(dist_px, safe_speed_x) * 2.0;

    let pos_p = px_f + step_vec_px;
    let vd_p = textureLoad(mb_vel_depth, clamp(vec2i(pos_p * q_scale), vec2i(0), q_max_i), 0);
    let sp_p = max(vd_p.z, 0.5);
    let fp = soft_depth_compare(z_x, vd_p.w);
    let bp = soft_depth_compare(vd_p.w, z_x);
    let ap = fp * cone(dist_px, 1.0 / sp_p) + bp * cone_x + cylinder(dist_px, sp_p) * cyl_x;
    if (ap > 1e-4) {
      let c_p = textureLoad(mb_scene_hdr, clamp(vec2i(pos_p), vec2i(0), out_max_i), 0).rgb;
      color_sum += c_p * ap;
      weight_sum += ap;
    }

    let pos_m = px_f - step_vec_px;
    let vd_m = textureLoad(mb_vel_depth, clamp(vec2i(pos_m * q_scale), vec2i(0), q_max_i), 0);
    let sp_m = max(vd_m.z, 0.5);
    let fm = soft_depth_compare(z_x, vd_m.w);
    let bm = soft_depth_compare(vd_m.w, z_x);
    let am = fm * cone(dist_px, 1.0 / sp_m) + bm * cone_x + cylinder(dist_px, sp_m) * cyl_x;
    if (am > 1e-4) {
      let c_m = textureLoad(mb_scene_hdr, clamp(vec2i(pos_m), vec2i(0), out_max_i), 0).rgb;
      color_sum += c_m * am;
      weight_sum += am;
    }
  }

  let out_rgb = color_sum / max(weight_sum, 1e-5);
  textureStore(mb_output_hdr, px, vec4f(out_rgb, c_x.a));
}
`;

export interface MotionBlurDynamicBindings {
  readonly settings?: Readonly<MotionBlurSettings>;
  readonly cameraNear: number;
  readonly cameraFar?: number;
  readonly isInfiniteFar?: boolean;
  readonly actualFps?: number;
  readonly frameIndex?: number;
}

export interface MotionBlurGraphInputs {
  readonly scene: ResourceId;
  readonly depth: ResourceId;
  readonly seed: ResourceId;
  readonly identity?: ResourceId;
  readonly seedView?: ResourceId;
  readonly instanceRevs?: ResourceId;
  readonly sourceInstances?: ResourceId;
  readonly width: number;
  readonly height: number;
  readonly depthWidth: number;
  readonly depthHeight: number;
  readonly seedWidth: number;
  readonly seedHeight: number;
  readonly enabled: boolean;
  readonly settings?: Readonly<MotionBlurSettings>;
  readonly cameraNear?: number;
  readonly cameraFar?: number;
  readonly isInfiniteFar?: boolean;
  readonly actualFps?: number;
  readonly frameIndex?: number;
  readonly bindDynamic?: unknown;
}

const SCOPE_MOTION_BLUR = 343;

export class MotionBlurPass {
  private prepTileLayout?: GPUBindGroupLayout;
  private neighborMaxLayout?: GPUBindGroupLayout;
  private gatherLayout?: GPUBindGroupLayout;
  private prepTilePipeline?: PreparedComputePipeline;
  private neighborMaxPipeline?: PreparedComputePipeline;
  private gatherPipeline?: PreparedComputePipeline;
  private uniformBuffer?: GPUBuffer;
  private dummyIdentity?: GPUTexture;
  private dummySeedView?: GPUBuffer;
  private dummyInstanceRevs?: GPUBuffer;
  private dummySourceInstances?: GPUBuffer;
  private uniformSlot = 0;
  private readonly uniformData = new ArrayBuffer(UNIFORM_BYTES);
  private readonly uniformU32 = new Uint32Array(this.uniformData);
  private readonly uniformF32 = new Float32Array(this.uniformData);
  private readonly bindGroups = new GpuBindGroupCache();
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  private ensurePipelines(): void {
    if (this.prepTilePipeline) {
      return;
    }
    if (this.destroyed) {
      throw new Error("MotionBlurPass is destroyed");
    }
    const module = this.device.createShaderModule({
      label: "MotionBlur/module",
      code: WGSL
    });

    this.prepTileLayout = this.device.createBindGroupLayout({
      label: "MotionBlur/prepTileLayout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
      ]
    });
    this.neighborMaxLayout = this.device.createBindGroupLayout({
      label: "MotionBlur/neighborMaxLayout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });
    this.gatherLayout = this.device.createBindGroupLayout({
      label: "MotionBlur/gatherLayout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });

    this.prepTilePipeline = new PreparedComputePipeline(this.device, {
      label: "MotionBlur/prep_tile_max",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.prepTileLayout] }),
      compute: { module, entryPoint: "prep_tile_max" }
    });
    this.neighborMaxPipeline = new PreparedComputePipeline(this.device, {
      label: "MotionBlur/neighbor_max",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.neighborMaxLayout] }),
      compute: { module, entryPoint: "neighbor_max" }
    });
    this.gatherPipeline = new PreparedComputePipeline(this.device, {
      label: "MotionBlur/gather",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.gatherLayout] }),
      compute: { module, entryPoint: "gather" }
    });
  }

  async preparePipelines(): Promise<void> {
    this.ensurePipelines();
    await Promise.all([
      this.prepTilePipeline!.prepare(),
      this.neighborMaxPipeline!.prepare(),
      this.gatherPipeline!.prepare()
    ]);
  }

  private obtainUniformBuffer(): GPUBuffer {
    if (!this.uniformBuffer) {
      this.uniformBuffer = this.device.createBuffer({
        label: "MotionBlur/uniforms ring",
        size: UNIFORM_RING_SLOTS * UNIFORM_STRIDE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.accounting?.trackBuffer(this.uniformBuffer, "MotionBlurPass", "work-cache");
    }
    return this.uniformBuffer;
  }

  private writeUniformSlot(
    outW: number,
    outH: number,
    quarterW: number,
    quarterH: number,
    tileW: number,
    tileH: number,
    seedW: number,
    seedH: number,
    depthW: number,
    depthH: number,
    settings: Readonly<MotionBlurSettings>,
    cameraNear: number,
    cameraFar: number | undefined,
    isInfiniteFar: boolean,
    actualFps: number,
    frameIndex: number
  ): { buffer: GPUBuffer; offset: number } {
    const buffer = this.obtainUniformBuffer();
    const slot = this.uniformSlot;
    this.uniformSlot = (this.uniformSlot + 1) % UNIFORM_RING_SLOTS;
    const offset = slot * UNIFORM_STRIDE;

    const safeFps = Math.max(15, Math.min(240, Number.isFinite(actualFps) ? actualFps : settings.targetFps));
    const shutterScale = Math.max(0, settings.shutterAngleRatio) * (settings.targetFps / safeFps);
    const maxR = Math.max(1, settings.maxBlurRadiusPx);
    const near = Math.max(0.005, cameraNear);
    const invFar = isInfiniteFar || !cameraFar || cameraFar <= near ? 0 : 1 / cameraFar;
    const samples = settings.sampleCount >= 23 ? 23 : 15;

    this.uniformU32[0] = outW >>> 0;
    this.uniformU32[1] = outH >>> 0;
    this.uniformU32[2] = tileW >>> 0;
    this.uniformU32[3] = tileH >>> 0;
    this.uniformU32[4] = seedW >>> 0;
    this.uniformU32[5] = seedH >>> 0;
    this.uniformU32[6] = samples >>> 0;
    this.uniformU32[7] = frameIndex >>> 0;
    this.uniformF32[8] = shutterScale;
    this.uniformF32[9] = maxR;
    this.uniformF32[10] = near;
    this.uniformF32[11] = invFar;
    this.uniformU32[12] = quarterW >>> 0;
    this.uniformU32[13] = quarterH >>> 0;
    this.uniformU32[14] = depthW >>> 0;
    this.uniformU32[15] = depthH >>> 0;

    this.device.queue.writeBuffer(buffer, offset, this.uniformData, 0, UNIFORM_BYTES);
    return { buffer, offset };
  }

  addToGraph(graph: FrameGraph, inputs: MotionBlurGraphInputs): ResourceId {
    if (!inputs.enabled) {
      return inputs.scene;
    }
    this.ensurePipelines();

    const outW = Math.max(2, inputs.width);
    const outH = Math.max(2, inputs.height);
    const quarterW = Math.max(1, Math.ceil(outW / 4));
    const quarterH = Math.max(1, Math.ceil(outH / 4));
    const tileW = Math.max(1, Math.ceil(outW / MOTION_BLUR_TILE_SIZE));
    const tileH = Math.max(1, Math.ceil(outH / MOTION_BLUR_TILE_SIZE));

    const texDesc = (w: number, h: number) => ({
      kind: "transient_texture" as const,
      width: w,
      height: h,
      format: "rgba16float" as const,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });

    const uniformPayload = inputs.bindDynamic ?? {
      settings: inputs.settings ?? DEFAULT_MOTION_BLUR_SETTINGS,
      cameraNear: inputs.cameraNear ?? 0.1,
      cameraFar: inputs.cameraFar,
      isInfiniteFar: inputs.isInfiniteFar ?? true,
      actualFps: inputs.actualFps ?? DEFAULT_MOTION_BLUR_SETTINGS.targetFps,
      frameIndex: inputs.frameIndex ?? 0
    };
    const resolveDyn = (data: unknown): MotionBlurDynamicBindings => {
      const d = (data as Partial<MotionBlurDynamicBindings> | undefined) ?? {};
      const settings = d.settings ?? inputs.settings ?? DEFAULT_MOTION_BLUR_SETTINGS;
      return {
        settings,
        cameraNear: d.cameraNear ?? inputs.cameraNear ?? 0.1,
        cameraFar: d.cameraFar ?? inputs.cameraFar,
        isInfiniteFar: d.isInfiniteFar ?? inputs.isInfiniteFar ?? true,
        actualFps: d.actualFps ?? inputs.actualFps ?? settings.targetFps,
        frameIndex: d.frameIndex ?? inputs.frameIndex ?? 0
      };
    };

    let frameUniformOffset = 0;
    let velDepthReady = -1;
    let tileMaxReady = -1;
    let neighborReady = -1;
    let outputHdrReady = -1;

    // Pass 1 + 2: Fused Quarter-Res Vel/Depth + TileMax -> 3x3 NeighborMax
    const tileNode = graph.add("MotionBlur/prep_tile_neighbor", uniformPayload, (data, resources, context) => {
      const dyn = resolveDyn(data);
      const seedRes = resources.get(inputs.seed) as GPUTexture & { gpu_texture?: GPUTexture };
      const seedTex = seedRes.gpu_texture ?? seedRes;
      const depthRes = resources.get(inputs.depth) as GPUTexture & { gpu_texture?: GPUTexture };
      const depthTex = depthRes.gpu_texture ?? depthRes;
      const u = this.writeUniformSlot(
        outW,
        outH,
        quarterW,
        quarterH,
        tileW,
        tileH,
        seedTex.width || inputs.seedWidth,
        seedTex.height || inputs.seedHeight,
        depthTex.width || inputs.depthWidth,
        depthTex.height || inputs.depthHeight,
        dyn.settings ?? DEFAULT_MOTION_BLUR_SETTINGS,
        dyn.cameraNear,
        dyn.cameraFar,
        dyn.isInfiniteFar ?? true,
        dyn.actualFps ?? (dyn.settings ?? DEFAULT_MOTION_BLUR_SETTINGS).targetFps,
        dyn.frameIndex ?? 0
      );
      frameUniformOffset = u.offset;
      const vdTex = resources.get(velDepthReady) as GPUTexture;
      const tmTex = resources.get(tileMaxReady) as GPUTexture;
      const nmTex = resources.get(neighborReady) as GPUTexture;
      const dummies = this.obtainTemporalDummies();
      const identityTex =
        inputs.identity !== undefined
          ? (() => {
              const r = resources.get(inputs.identity) as GPUTexture & { gpu_texture?: GPUTexture };
              return r.gpu_texture ?? r;
            })()
          : dummies.identity;
      const seedViewBuf =
        inputs.seedView !== undefined ? (resources.get(inputs.seedView) as GPUBuffer) : dummies.seedView;
      const instanceRevsBuf =
        inputs.instanceRevs !== undefined
          ? (resources.get(inputs.instanceRevs) as GPUBuffer)
          : dummies.instanceRevs;
      const sourceInstancesBuf =
        inputs.sourceInstances !== undefined
          ? (resources.get(inputs.sourceInstances) as GPUBuffer)
          : dummies.sourceInstances;

      const bgPrep = this.bindGroups.create(this.device, {
        label: "MotionBlur/prepTileBg",
        layout: this.prepTileLayout!,
        entries: [
          { binding: 0, resource: resolveTextureView(seedTex) },
          { binding: 1, resource: depthTex.createView({ aspect: "depth-only" }) },
          { binding: 2, resource: { buffer: u.buffer, offset: 0, size: UNIFORM_BYTES } },
          { binding: 3, resource: vdTex.createView() },
          { binding: 4, resource: tmTex.createView() },
          { binding: 5, resource: resolveTextureView(identityTex) },
          { binding: 6, resource: { buffer: seedViewBuf, size: NATIVE_TEMPORAL_SEED_VIEW_BYTES } },
          { binding: 7, resource: { buffer: instanceRevsBuf } },
          { binding: 8, resource: { buffer: sourceInstancesBuf } }
        ]
      });
      const pPrep = beginNativeComputePass(context.encoder as GPUCommandContext, SCOPE_MOTION_BLUR, {
        label: "MotionBlur/prep_tile_max"
      });
      pPrep.setPipeline(this.prepTilePipeline!.requirePrepared());
      pPrep.setBindGroup(0, bgPrep, [frameUniformOffset]);
      pPrep.dispatchWorkgroups(Math.ceil(quarterW / 8), Math.ceil(quarterH / 8), 1);
      pPrep.end();

      const bgN = this.bindGroups.create(this.device, {
        label: "MotionBlur/neighborMaxBg",
        layout: this.neighborMaxLayout!,
        entries: [
          { binding: 0, resource: tmTex.createView() },
          { binding: 1, resource: { buffer: u.buffer, offset: 0, size: UNIFORM_BYTES } },
          { binding: 2, resource: nmTex.createView() }
        ]
      });
      const pN = beginNativeComputePass(context.encoder as GPUCommandContext, SCOPE_MOTION_BLUR, {
        label: "MotionBlur/neighbor_max"
      });
      pN.setPipeline(this.neighborMaxPipeline!.requirePrepared());
      pN.setBindGroup(0, bgN, [frameUniformOffset]);
      pN.dispatchWorkgroups(Math.ceil(tileW / 8), Math.ceil(tileH / 8), 1);
      pN.end();
    });
    tileNode.read(inputs.seed);
    tileNode.read(inputs.depth);
    if (inputs.identity !== undefined) tileNode.read(inputs.identity);
    if (inputs.seedView !== undefined) tileNode.read(inputs.seedView);
    if (inputs.instanceRevs !== undefined) tileNode.read(inputs.instanceRevs);
    if (inputs.sourceInstances !== undefined) tileNode.read(inputs.sourceInstances);
    velDepthReady = tileNode.create("MotionBlur/velDepth", texDesc(quarterW, quarterH));
    tileMaxReady = tileNode.create("MotionBlur/tileMax", texDesc(tileW, tileH));
    neighborReady = tileNode.create("MotionBlur/neighborMax", texDesc(tileW, tileH));

    // Pass 3: Depth-Aware Center-Symmetric Gather
    const gatherNode = graph.add("MotionBlur/gather", {}, (_data, resources, context) => {
      const uBuf = this.obtainUniformBuffer();
      const sceneRes = resources.get(inputs.scene) as GPUTexture & { gpu_texture?: GPUTexture };
      const sceneTex = sceneRes.gpu_texture ?? sceneRes;
      const depthRes = resources.get(inputs.depth) as GPUTexture & { gpu_texture?: GPUTexture };
      const depthTex = depthRes.gpu_texture ?? depthRes;
      const vdTex = resources.get(velDepthReady) as GPUTexture;
      const nmTex = resources.get(neighborReady) as GPUTexture;
      const outTex = resources.get(outputHdrReady) as GPUTexture;
      const bg = this.bindGroups.create(this.device, {
        label: "MotionBlur/gatherBg",
        layout: this.gatherLayout!,
        entries: [
          { binding: 0, resource: resolveTextureView(sceneTex) },
          { binding: 1, resource: depthTex.createView({ aspect: "depth-only" }) },
          { binding: 2, resource: vdTex.createView() },
          { binding: 3, resource: nmTex.createView() },
          { binding: 4, resource: { buffer: uBuf, offset: 0, size: UNIFORM_BYTES } },
          { binding: 5, resource: outTex.createView() }
        ]
      });
      const pass = beginNativeComputePass(context.encoder as GPUCommandContext, SCOPE_MOTION_BLUR, {
        label: "MotionBlur/gather"
      });
      pass.setPipeline(this.gatherPipeline!.requirePrepared());
      pass.setBindGroup(0, bg, [frameUniformOffset]);
      pass.dispatchWorkgroups(Math.ceil(outW / 16), Math.ceil(outH / 8), 1);
      pass.end();
    });
    gatherNode.read(inputs.scene);
    gatherNode.read(inputs.depth);
    gatherNode.read(velDepthReady);
    gatherNode.read(neighborReady);
    outputHdrReady = gatherNode.create("MotionBlur/outputHdr", {
      kind: "transient_texture" as const,
      width: outW,
      height: outH,
      format: "rgba16float" as const,
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC
    });
    return outputHdrReady;
  }

  private obtainTemporalDummies(): {
    identity: GPUTexture;
    seedView: GPUBuffer;
    instanceRevs: GPUBuffer;
    sourceInstances: GPUBuffer;
  } {
    if (!this.dummyIdentity) {
      this.dummyIdentity = this.device.createTexture({
        label: "MotionBlur/dummy identity",
        size: [1, 1],
        format: NATIVE_TEMPORAL_IDENTITY_FORMAT,
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.accounting?.trackTexture(this.dummyIdentity, 4, "MotionBlurPass", "work-cache");
      this.dummySeedView = this.device.createBuffer({
        label: "MotionBlur/dummy seed view",
        size: NATIVE_TEMPORAL_SEED_VIEW_BYTES,
        usage: GPUBufferUsage.UNIFORM
      });
      this.accounting?.trackBuffer(this.dummySeedView, "MotionBlurPass", "work-cache");
      this.dummyInstanceRevs = this.device.createBuffer({
        label: "MotionBlur/dummy instance revs",
        size: 16,
        usage: GPUBufferUsage.STORAGE
      });
      this.accounting?.trackBuffer(this.dummyInstanceRevs, "MotionBlurPass", "work-cache");
      this.dummySourceInstances = this.device.createBuffer({
        label: "MotionBlur/dummy source instances",
        size: GPU_INSTANCE_RECORD_STRIDE,
        usage: GPUBufferUsage.STORAGE
      });
      this.accounting?.trackBuffer(this.dummySourceInstances, "MotionBlurPass", "work-cache");
    }
    return {
      identity: this.dummyIdentity,
      seedView: this.dummySeedView!,
      instanceRevs: this.dummyInstanceRevs!,
      sourceInstances: this.dummySourceInstances!
    };
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    for (const res of [
      this.uniformBuffer,
      this.dummyIdentity,
      this.dummySeedView,
      this.dummyInstanceRevs,
      this.dummySourceInstances
    ]) {
      this.accounting?.destroyedPhysical(res);
      res?.destroy();
    }
    this.uniformBuffer = undefined;
    this.dummyIdentity = undefined;
    this.dummySeedView = undefined;
    this.dummyInstanceRevs = undefined;
    this.dummySourceInstances = undefined;
    this.prepTilePipeline = undefined;
    this.neighborMaxPipeline = undefined;
    this.gatherPipeline = undefined;
    this.prepTileLayout = undefined;
    this.neighborMaxLayout = undefined;
    this.gatherLayout = undefined;
  }
}
