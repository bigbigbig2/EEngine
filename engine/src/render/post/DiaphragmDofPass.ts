/**
 * Unreal Engine 5-aligned Diaphragm Depth of Field (`A Life of a Bokeh`, Abadie SIGGRAPH 2018 + Jimenez 2014).
 *
 * Strictly executes in Post-FSR3 / Post-TAA output resolution domain (Anchor P1) and strictly honors
 * Anchor A5 (`enabled === false` => `addToGraph()` returns `scene` unchanged with 0 Pass / 0 B).
 *
 * 5-Stage Compute Pipeline:
 *   1. `DoF/setup_prefilter` — exact physical thin-lens signed CoC (full-res `r32float`) + half-res Karis-weighted
 *                              anti-flicker prefilter (`rgba16float`) + half-res `(minNear, maxFar, avgCoc, linearZ)`.
 *   2. `DoF/tile_max` + `DoF/tile_dilate` — 16x16 half-res tile bounds + near-CoC dilation for foreground bleed
 *                              over sharp focus and fast-path skipping of sharp/far-only tiles.
 *   3. `DoF/scatter_gather`  — half-res concentric multi-ring polygonal diaphragm gather (49-tap balanced / 73-tap high,
 *                              dynamically scaled by tile radius), separated Far (strict foreground depth gating ->
 *                              zero background bleeding) and Near (premultiplied coverage alpha -> natural bleed).
 *   4. `DoF/post_filter`     — half-res 3x3 Tent filter closing undersampling gaps on bright bokeh discs.
 *   5. `DoF/recombine`       — full-res bit-exact sharp focus passthrough + smooth far blend + Porter-Duff near over.
 */
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import {
  DEFAULT_DEPTH_OF_FIELD_SETTINGS,
  type DepthOfFieldSettings
} from "./PostProcessSettings.js";

export const DOF_TILE_SIZE_HALF = 16;

const UNIFORM_BYTES = 80;
const UNIFORM_STRIDE = 256;
const UNIFORM_RING_SLOTS = 16;

/**
 * Pure CPU thin-lens signed Circle of Confusion equation (matches WGSL `compute_signed_coc_px` bit-for-bit).
 * Negative = Near field (in front of focus), 0 = In-focus plane, Positive = Far field (behind focus).
 */
export function computeSignedCocPx(
  linearDepthM: number,
  settings: Readonly<DepthOfFieldSettings>,
  outputHeight: number
): number {
  const f = Math.max(0.008, settings.focalLengthMm * 0.001);
  const fStop = Math.max(0.7, settings.apertureFStop);
  const focus = Math.max(f + 0.05, settings.focusDistanceM);
  const sensorH = Math.max(0.005, settings.sensorHeightMm * 0.001);
  const maxR = Math.max(1, settings.maxBokehRadiusPx);
  const cocScale = ((f * f) / (fStop * (focus - f))) * (outputHeight / sensorH);
  const z = Math.max(0.01, linearDepthM);
  const signed = cocScale * ((z - focus) / z);
  return Math.max(-maxR, Math.min(maxR, signed));
}

/**
 * Maps a unit-disk sample `(diskX, diskY)` onto a regular polygonal aperture diaphragm with
 * `bladeCount` (`0` = circular, `5..9` = polygonal) and `bladeCurvature` (`0` = straight edges, `1` = circular).
 */
export function mapDiskToDiaphragmPolygon(
  diskX: number,
  diskY: number,
  bladeCount: number,
  bladeCurvature: number
): readonly [number, number] {
  const blades = Math.round(bladeCount);
  if (blades < 3 || bladeCurvature >= 0.999) {
    return [diskX, diskY];
  }
  const r2 = diskX * diskX + diskY * diskY;
  if (r2 < 1e-10) {
    return [0, 0];
  }
  const theta = Math.atan2(diskY, diskX);
  const sector = (Math.PI * 2) / blades;
  const halfSector = sector * 0.5;
  const wrapped = ((((theta + halfSector) % sector) + sector) % sector) - halfSector;
  const polyScale = Math.cos(halfSector) / Math.max(Math.cos(wrapped), 1e-4);
  const curv = Math.max(0, Math.min(1, bladeCurvature));
  const scale = polyScale + (1.0 - polyScale) * curv;
  return [diskX * scale, diskY * scale];
}

const WGSL = /* wgsl */ `
const PI: f32 = 3.141592653589793;
const TWO_PI: f32 = 6.283185307179586;
const TILE_SIZE: u32 = ${DOF_TILE_SIZE_HALF}u;
const REC2020_LUMA: vec3f = vec3f(0.2627002, 0.6779981, 0.0593017);

struct DofUniforms {
  // 0..15
  full_width: u32,
  full_height: u32,
  half_width: u32,
  half_height: u32,
  // 16..31
  tile_width: u32,
  tile_height: u32,
  blade_count: u32,
  quality_mode: u32,
  // 32..47: coc_scale_px, focus_distance_m, max_bokeh_radius_px, blade_curvature
  coc_scale_px: f32,
  focus_distance_m: f32,
  max_bokeh_radius_px: f32,
  blade_curvature: f32,
  // 48..63: camera_near, inv_far (0 for infinite reverse-Z), tile_dilate_radius, pad
  camera_near: f32,
  inv_far: f32,
  tile_dilate_radius: i32,
  pad0: u32,
  // 64..79: depth_width, depth_height, pad1, pad2
  depth_width: u32,
  depth_height: u32,
  pad1: u32,
  pad2: u32,
}

fn linearize_reverse_z(d: f32, near_plane: f32, inv_far: f32) -> f32 {
  if (d <= 1e-6) {
    return 1e5;
  }
  let denom = max(d * (1.0 - near_plane * inv_far) + near_plane * inv_far, 1e-6);
  return near_plane / denom;
}

fn compute_signed_coc_px(linear_z: f32, coc_scale: f32, focus_m: f32, max_r: f32) -> f32 {
  let z = max(linear_z, 0.01);
  let signed_coc = coc_scale * ((z - focus_m) / z);
  return clamp(signed_coc, -max_r, max_r);
}

fn karis_weight(c: vec3f) -> f32 {
  let luma = max(dot(max(c, vec3f(0.0)), REC2020_LUMA), 0.0);
  return 1.0 / (1.0 + luma);
}

fn map_diaphragm(disk: vec2f, blade_count: u32, curvature: f32) -> vec2f {
  if (blade_count < 3u || curvature >= 0.999) {
    return disk;
  }
  let r2 = dot(disk, disk);
  if (r2 < 1e-10) {
    return vec2f(0.0);
  }
  let theta = atan2(disk.y, disk.x);
  let sector = TWO_PI / f32(blade_count);
  let half_sector = sector * 0.5;
  let k = floor((theta + half_sector) / sector);
  let wrapped = (theta + half_sector) - k * sector - half_sector;
  let poly_scale = cos(half_sector) / max(cos(wrapped), 1e-4);
  let scale = mix(poly_scale, 1.0, clamp(curvature, 0.0, 1.0));
  return disk * scale;
}

// --- Stage 1: Full-Res CoC + Half-Res Karis Prefilter ---
@group(0) @binding(0) var setup_scene_hdr: texture_2d<f32>;
@group(0) @binding(1) var setup_scene_depth: texture_depth_2d;
@group(0) @binding(2) var<uniform> setup_params: DofUniforms;
@group(0) @binding(3) var setup_full_coc: texture_storage_2d<r32float, write>;
@group(0) @binding(4) var setup_half_color: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var setup_half_coc: texture_storage_2d<rgba16float, write>;

fn load_depth_for_full_px(px: vec2i, p: DofUniforms) -> f32 {
  let uv = (vec2f(px) + vec2f(0.5)) / vec2f(f32(p.full_width), f32(p.full_height));
  let dp = clamp(
    vec2i(uv * vec2f(f32(p.depth_width), f32(p.depth_height))),
    vec2i(0),
    vec2i(i32(p.depth_width) - 1, i32(p.depth_height) - 1)
  );
  return textureLoad(setup_scene_depth, dp, 0);
}

@compute @workgroup_size(8, 8)
fn setup_prefilter(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= setup_params.half_width || id.y >= setup_params.half_height) {
    return;
  }
  let full_max = vec2i(i32(setup_params.full_width) - 1, i32(setup_params.full_height) - 1);
  let base_px = vec2i(id.xy) * 2;

  var color_sum = vec3f(0.0);
  var weight_sum = 0.0;
  var min_near_coc = 0.0;
  var max_far_coc = 0.0;
  var avg_coc = 0.0;
  var avg_z = 0.0;

  for (var dy = 0; dy < 2; dy = dy + 1) {
    for (var dx = 0; dx < 2; dx = dx + 1) {
      let raw_px = base_px + vec2i(dx, dy);
      let clamped_px = min(raw_px, full_max);
      let rgb = max(textureLoad(setup_scene_hdr, clamped_px, 0).rgb, vec3f(0.0));
      let d = load_depth_for_full_px(clamped_px, setup_params);
      let z = linearize_reverse_z(d, setup_params.camera_near, setup_params.inv_far);
      let coc = compute_signed_coc_px(
        z,
        setup_params.coc_scale_px,
        setup_params.focus_distance_m,
        setup_params.max_bokeh_radius_px
      );
      if (raw_px.x < i32(setup_params.full_width) && raw_px.y < i32(setup_params.full_height)) {
        textureStore(setup_full_coc, raw_px, vec4f(coc, 0.0, 0.0, 0.0));
      }
      let kw = karis_weight(rgb);
      color_sum += rgb * kw;
      weight_sum += kw;
      min_near_coc = min(min_near_coc, coc);
      max_far_coc = max(max_far_coc, coc);
      avg_coc += coc * 0.25;
      avg_z += min(z, 65000.0) * 0.25;
    }
  }

  let half_rgb = color_sum / max(weight_sum, 1e-5);
  textureStore(setup_half_color, vec2i(id.xy), vec4f(half_rgb, avg_coc));
  textureStore(setup_half_coc, vec2i(id.xy), vec4f(min_near_coc, max_far_coc, avg_coc, avg_z));
}

// --- Stage 2a: 16x16 Half-Res Tile Max/Min Reduction ---
@group(0) @binding(0) var tile_half_coc: texture_2d<f32>;
@group(0) @binding(1) var<uniform> tile_params: DofUniforms;
@group(0) @binding(2) var tile_max_out: texture_storage_2d<rgba16float, write>;

var<workgroup> lds_min_near: array<f32, 256>;
var<workgroup> lds_max_far: array<f32, 256>;

@compute @workgroup_size(16, 16)
fn tile_max(
  @builtin(workgroup_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lidx: u32
) {
  let px = vec2i(gid.xy * TILE_SIZE + lid.xy);
  var local_min_near = 0.0;
  var local_max_far = 0.0;
  if (px.x < i32(tile_params.half_width) && px.y < i32(tile_params.half_height)) {
    let hc = textureLoad(tile_half_coc, px, 0);
    local_min_near = hc.x;
    local_max_far = hc.y;
  }
  lds_min_near[lidx] = local_min_near;
  lds_max_far[lidx] = local_max_far;
  workgroupBarrier();

  for (var stride = 128u; stride > 0u; stride = stride >> 1u) {
    if (lidx < stride) {
      lds_min_near[lidx] = min(lds_min_near[lidx], lds_min_near[lidx + stride]);
      lds_max_far[lidx] = max(lds_max_far[lidx], lds_max_far[lidx + stride]);
    }
    workgroupBarrier();
  }

  if (lidx == 0u && gid.x < tile_params.tile_width && gid.y < tile_params.tile_height) {
    textureStore(tile_max_out, vec2i(gid.xy), vec4f(lds_min_near[0], lds_max_far[0], 0.0, 0.0));
  }
}

// --- Stage 2b: Tile Dilate (Near Foreground Overlap Propagation) ---
@group(0) @binding(0) var dilate_tile_in: texture_2d<f32>;
@group(0) @binding(1) var<uniform> dilate_params: DofUniforms;
@group(0) @binding(2) var dilate_tile_out: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn tile_dilate(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= dilate_params.tile_width || id.y >= dilate_params.tile_height) {
    return;
  }
  let center_px = vec2i(id.xy);
  let max_coord = vec2i(i32(dilate_params.tile_width) - 1, i32(dilate_params.tile_height) - 1);
  let center_val = textureLoad(dilate_tile_in, center_px, 0);
  var min_near = center_val.x;
  let max_far = center_val.y;

  let r = clamp(dilate_params.tile_dilate_radius, 1, 2);
  for (var dy = -r; dy <= r; dy = dy + 1) {
    for (var dx = -r; dx <= r; dx = dx + 1) {
      let n_px = clamp(center_px + vec2i(dx, dy), vec2i(0), max_coord);
      let n_val = textureLoad(dilate_tile_in, n_px, 0);
      min_near = min(min_near, n_val.x);
    }
  }
  textureStore(dilate_tile_out, center_px, vec4f(min_near, max_far, center_val.x, 0.0));
}

// --- Stage 3: Separated Near & Far Polygonal Diaphragm Scatter-Gather ---
@group(0) @binding(0) var gather_half_color: texture_2d<f32>;
@group(0) @binding(1) var gather_half_coc: texture_2d<f32>;
@group(0) @binding(2) var gather_tile_dilate: texture_2d<f32>;
@group(0) @binding(3) var gather_sampler: sampler;
@group(0) @binding(4) var<uniform> gather_params: DofUniforms;
@group(0) @binding(5) var gather_far_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var gather_near_out: texture_storage_2d<rgba16float, write>;

// Workgroup-shared precomputed polygonal diaphragm directions: (polyDir.x, polyDir.y, ringR, length(polyDir) * 2.0)
// Eliminates per-pixel atan2/sin/cos/sqrt inside the 49/81-tap gather loops while allowing per-pixel IGN radial
// stratification so pinpoint lights form solid, gap-free polygonal bokeh discs after the 3x3 Tent PostFilter.
var<workgroup> lds_taps_2r: array<vec4f, 24>; // rings 1..2 (8 + 16 = 24 outer taps)
var<workgroup> lds_taps_full: array<vec4f, 80>; // rings 1..3 (48) or 1..4 (80) outer taps

fn dof_ign(pixel: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(pixel, vec2f(0.06711056, 0.00583715))));
}

fn init_ring_tap(idx: u32, num_rings: u32, blade_count: u32, curvature: f32) -> vec4f {
  var ring = 1u;
  var local_t = idx;
  if (idx < 8u) {
    ring = 1u;
    local_t = idx;
  } else if (idx < 24u) {
    ring = 2u;
    local_t = idx - 8u;
  } else if (idx < 48u) {
    ring = 3u;
    local_t = idx - 24u;
  } else {
    ring = 4u;
    local_t = idx - 48u;
  }
  let taps = ring * 8u;
  let angle = (f32(local_t) + 0.5 * f32(ring & 1u)) * (TWO_PI / f32(taps));
  let ring_r = (f32(ring) - 0.15) / f32(num_rings);
  let unit_dir = vec2f(cos(angle), sin(angle));
  let poly_dir = map_diaphragm(unit_dir, blade_count, curvature);
  return vec4f(poly_dir.x, poly_dir.y, ring_r, length(poly_dir) * 2.0);
}

@compute @workgroup_size(8, 8)
fn scatter_gather(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lidx: u32
) {
  let max_outer_rings = select(3u, 4u, gather_params.quality_mode != 0u);
  let full_tap_count = select(48u, 80u, gather_params.quality_mode != 0u);
  if (lidx < 24u) {
    lds_taps_2r[lidx] = init_ring_tap(lidx, 2u, gather_params.blade_count, gather_params.blade_curvature);
  }
  if (lidx < full_tap_count) {
    lds_taps_full[lidx] = init_ring_tap(lidx, max_outer_rings, gather_params.blade_count, gather_params.blade_curvature);
  }
  if (lidx + 64u < full_tap_count) {
    lds_taps_full[lidx + 64u] = init_ring_tap(
      lidx + 64u,
      max_outer_rings,
      gather_params.blade_count,
      gather_params.blade_curvature
    );
  }
  workgroupBarrier();

  if (id.x >= gather_params.half_width || id.y >= gather_params.half_height) {
    return;
  }
  let px = vec2i(id.xy);
  let tile_px = min(
    vec2i(id.xy / TILE_SIZE),
    vec2i(i32(gather_params.tile_width) - 1, i32(gather_params.tile_height) - 1)
  );
  let tile_info = textureLoad(gather_tile_dilate, tile_px, 0);
  let dilated_min_near = tile_info.x;
  let tile_max_far = tile_info.y;

  // Fast-path: completely in-focus tile skips gather completely.
  if (abs(dilated_min_near) < 0.5 && tile_max_far < 0.5) {
    textureStore(gather_far_out, px, vec4f(0.0, 0.0, 0.0, 0.0));
    textureStore(gather_near_out, px, vec4f(0.0, 0.0, 0.0, 0.0));
    return;
  }

  let center_color = textureLoad(gather_half_color, px, 0).rgb;
  let center_info = textureLoad(gather_half_coc, px, 0);

  let half_dims = vec2f(f32(gather_params.half_width), f32(gather_params.half_height));
  let half_max_i = vec2i(i32(gather_params.half_width) - 1, i32(gather_params.half_height) - 1);
  let inv_half_dims = vec2f(1.0) / half_dims;
  let center_uv = (vec2f(id.xy) + vec2f(0.5)) * inv_half_dims;
  let px_f = vec2f(px);
  let ign_j = dof_ign(px_f) - 0.5;

  // --- Far Layer (strict zero foreground bleeding) ---
  var far_out = vec4f(0.0);
  let center_far_coc = max(center_info.z, 0.0);
  if (tile_max_far >= 0.5 && center_far_coc > 0.5) {
    let far_radius_half = center_far_coc * 0.5;
    let use_2r = far_radius_half <= 3.0;
    let tap_count = select(full_tap_count, 24u, use_2r);
    let active_rings = select(max_outer_rings, 2u, use_2r);
    let rad_jitter = ign_j * (0.9 / f32(active_rings));
    let far_center_w = smoothstep(0.5, 1.5, center_far_coc);
    var far_rgb_sum = center_color * far_center_w;
    var far_w_sum = far_center_w;

    for (var ti = 0u; ti < tap_count; ti = ti + 1u) {
      let tap = select(lds_taps_full[ti], lds_taps_2r[ti], use_2r);
      let r_strat = clamp(tap.z + rad_jitter, 0.04, 1.0);
      let scale_r = r_strat * far_radius_half;
      let offset_half = tap.xy * scale_r;
      let sample_px = clamp(vec2i(round(px_f + offset_half)), vec2i(0), half_max_i);
      let s_coc = textureLoad(gather_half_coc, sample_px, 0).z;
      if (s_coc <= 0.5) {
        continue;
      }
      let sample_dist_full = tap.w * scale_r;
      let disc_overlap = smoothstep(sample_dist_full - 1.5, sample_dist_full + 1.5, max(s_coc, center_far_coc));
      let bg_gate = smoothstep(0.5, 1.5, s_coc);
      let coc_gate = select(1.0, smoothstep(center_far_coc - 2.0, center_far_coc + 0.5, s_coc), s_coc < center_far_coc);
      let w = disc_overlap * bg_gate * coc_gate;
      if (w > 1e-4) {
        let s_uv = clamp(center_uv + offset_half * inv_half_dims, vec2f(0.0), vec2f(1.0));
        let s_rgb = textureSampleLevel(gather_half_color, gather_sampler, s_uv, 0.0).rgb;
        far_rgb_sum += s_rgb * w;
        far_w_sum += w;
      }
    }
    if (far_w_sum > 1e-4) {
      let normalized_far = far_rgb_sum / far_w_sum;
      let far_alpha = smoothstep(0.5, 1.5, center_far_coc);
      far_out = vec4f(normalized_far * far_alpha, far_alpha);
    }
  }
  textureStore(gather_far_out, px, far_out);

  // --- Near Layer (premultiplied foreground bleed over sharp focus & far background) ---
  var near_out = vec4f(0.0);
  if (dilated_min_near < -0.5) {
    let near_radius_full = abs(dilated_min_near);
    let near_radius_half = near_radius_full * 0.5;
    let use_2r = near_radius_half <= 3.0;
    let tap_count = select(full_tap_count, 24u, use_2r);
    let active_rings = select(max_outer_rings, 2u, use_2r);
    let rad_jitter = ign_j * (0.9 / f32(active_rings));
    let total_taps = f32(tap_count + 1u);

    var near_rgb_sum = vec3f(0.0);
    var near_w_sum = 0.0;
    var near_cov_sum = 0.0;

    let c_near = max(-center_info.x, 0.0);
    if (c_near > 0.5) {
      let cw = smoothstep(0.5, 1.5, c_near);
      near_rgb_sum += center_color * cw;
      near_w_sum += cw;
      near_cov_sum += cw;
    }

    for (var ti = 0u; ti < tap_count; ti = ti + 1u) {
      let tap = select(lds_taps_full[ti], lds_taps_2r[ti], use_2r);
      let r_strat = clamp(tap.z + rad_jitter, 0.04, 1.0);
      let scale_r = r_strat * near_radius_half;
      let offset_half = tap.xy * scale_r;
      let sample_px = clamp(vec2i(round(px_f + offset_half)), vec2i(0), half_max_i);
      let s_near = max(-textureLoad(gather_half_coc, sample_px, 0).x, 0.0);
      if (s_near <= 0.5) {
        continue;
      }
      let sample_dist_full = tap.w * scale_r;
      let cov = smoothstep(sample_dist_full - 1.5, sample_dist_full + 1.5, s_near) * smoothstep(0.5, 1.5, s_near);
      if (cov > 1e-4) {
        let s_uv = clamp(center_uv + offset_half * inv_half_dims, vec2f(0.0), vec2f(1.0));
        let s_rgb = textureSampleLevel(gather_half_color, gather_sampler, s_uv, 0.0).rgb;
        near_rgb_sum += s_rgb * cov;
        near_w_sum += cov;
        near_cov_sum += cov;
      }
    }

    if (near_w_sum > 1e-4) {
      let near_rgb = near_rgb_sum / near_w_sum;
      let near_alpha = clamp((near_cov_sum / total_taps) * 1.15, 0.0, 1.0);
      near_out = vec4f(near_rgb * near_alpha, near_alpha);
    }
  }
  textureStore(gather_near_out, px, near_out);
}

// --- Stage 4: Half-Res 3x3 Tent Post-Filter (closes bokeh ring undersampling gaps) ---
@group(0) @binding(0) var pf_far_in: texture_2d<f32>;
@group(0) @binding(1) var pf_near_in: texture_2d<f32>;
@group(0) @binding(2) var pf_tile_dilate: texture_2d<f32>;
@group(0) @binding(3) var<uniform> pf_params: DofUniforms;
@group(0) @binding(4) var pf_far_out: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var pf_near_out: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn post_filter(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= pf_params.half_width || id.y >= pf_params.half_height) {
    return;
  }
  let px = vec2i(id.xy);
  let tile_px = min(
    vec2i(id.xy / TILE_SIZE),
    vec2i(i32(pf_params.tile_width) - 1, i32(pf_params.tile_height) - 1)
  );
  let tile_info = textureLoad(pf_tile_dilate, tile_px, 0);
  if (abs(tile_info.x) < 0.5 && tile_info.y < 0.5) {
    textureStore(pf_far_out, px, vec4f(0.0));
    textureStore(pf_near_out, px, vec4f(0.0));
    return;
  }

  let max_i = vec2i(i32(pf_params.half_width) - 1, i32(pf_params.half_height) - 1);
  var far_acc = vec4f(0.0);
  var near_acc = vec4f(0.0);
  for (var dy = -1; dy <= 1; dy = dy + 1) {
    let wy = select(1.0, 2.0, dy == 0);
    for (var dx = -1; dx <= 1; dx = dx + 1) {
      let wx = select(1.0, 2.0, dx == 0);
      let w = (wx * wy) * (1.0 / 16.0);
      let p = clamp(px + vec2i(dx, dy), vec2i(0), max_i);
      far_acc += textureLoad(pf_far_in, p, 0) * w;
      near_acc += textureLoad(pf_near_in, p, 0) * w;
    }
  }
  textureStore(pf_far_out, px, far_acc);
  textureStore(pf_near_out, px, near_acc);
}

// --- Stage 5: Full-Res Recombine (bit-exact in-focus preservation + zero background bleeding) ---
@group(0) @binding(0) var rec_scene_hdr: texture_2d<f32>;
@group(0) @binding(1) var rec_full_coc: texture_2d<f32>;
@group(0) @binding(2) var rec_far_tex: texture_2d<f32>;
@group(0) @binding(3) var rec_near_tex: texture_2d<f32>;
@group(0) @binding(4) var rec_tile_dilate: texture_2d<f32>;
@group(0) @binding(5) var rec_sampler: sampler;
@group(0) @binding(6) var<uniform> rec_params: DofUniforms;
@group(0) @binding(7) var rec_output_hdr: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(8, 8)
fn recombine(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= rec_params.full_width || id.y >= rec_params.full_height) {
    return;
  }
  let px = vec2i(id.xy);
  let sharp = textureLoad(rec_scene_hdr, px, 0);
  let tile_px = min(
    vec2i((id.xy / 2u) / TILE_SIZE),
    vec2i(i32(rec_params.tile_width) - 1, i32(rec_params.tile_height) - 1)
  );
  let tile_info = textureLoad(rec_tile_dilate, tile_px, 0);
  if (abs(tile_info.x) < 0.5 && tile_info.y < 0.5) {
    textureStore(rec_output_hdr, px, sharp);
    return;
  }

  let full_coc = textureLoad(rec_full_coc, px, 0).x;
  let uv = (vec2f(id.xy) + vec2f(0.5)) / vec2f(f32(rec_params.full_width), f32(rec_params.full_height));

  var base_rgb = sharp.rgb;
  // Blend far bokeh ONLY where full-res pixel itself is behind the focus plane (zero bleeding onto sharp foreground).
  if (full_coc > 0.5 && tile_info.y >= 0.5) {
    let far_sample = textureSampleLevel(rec_far_tex, rec_sampler, uv, 0.0);
    if (far_sample.a > 1e-4) {
      let far_rgb = far_sample.rgb / far_sample.a;
      let far_blend = smoothstep(0.5, 2.0, full_coc) * clamp(far_sample.a * 2.0, 0.0, 1.0);
      base_rgb = mix(base_rgb, far_rgb, far_blend);
    }
  }

  // Composite premultiplied near bokeh over sharp focus / far background.
  var final_rgb = base_rgb;
  if (tile_info.x < -0.5) {
    let near_sample = textureSampleLevel(rec_near_tex, rec_sampler, uv, 0.0);
    if (near_sample.a > 1e-4) {
      let near_alpha = clamp(near_sample.a, 0.0, 1.0);
      final_rgb = base_rgb * (1.0 - near_alpha) + near_sample.rgb;
    }
  }

  textureStore(rec_output_hdr, px, vec4f(final_rgb, sharp.a));
}
`;

export interface DiaphragmDofDynamicBindings {
  readonly settings?: Readonly<DepthOfFieldSettings>;
  readonly cameraNear: number;
  readonly cameraFar?: number;
  readonly isInfiniteFar?: boolean;
}

export interface DiaphragmDofGraphInputs {
  readonly scene: ResourceId;
  readonly depth: ResourceId;
  readonly width: number;
  readonly height: number;
  readonly depthWidth: number;
  readonly depthHeight: number;
  readonly enabled: boolean;
  readonly settings?: Readonly<DepthOfFieldSettings>;
  readonly cameraNear?: number;
  readonly cameraFar?: number;
  readonly isInfiniteFar?: boolean;
  readonly bindDynamic?: unknown;
}

const SCOPE_DOF = 342;

export class DiaphragmDofPass {
  private setupLayout?: GPUBindGroupLayout;
  private tileMaxLayout?: GPUBindGroupLayout;
  private tileDilateLayout?: GPUBindGroupLayout;
  private gatherLayout?: GPUBindGroupLayout;
  private postFilterLayout?: GPUBindGroupLayout;
  private recombineLayout?: GPUBindGroupLayout;
  private setupPipeline?: PreparedComputePipeline;
  private tileMaxPipeline?: PreparedComputePipeline;
  private tileDilatePipeline?: PreparedComputePipeline;
  private gatherPipeline?: PreparedComputePipeline;
  private postFilterPipeline?: PreparedComputePipeline;
  private recombinePipeline?: PreparedComputePipeline;
  private linearSampler?: GPUSampler;
  private uniformBuffer?: GPUBuffer;
  private uniformSlot = 0;
  private readonly uniformData = new ArrayBuffer(UNIFORM_BYTES);
  private readonly uniformU32 = new Uint32Array(this.uniformData);
  private readonly uniformI32 = new Int32Array(this.uniformData);
  private readonly uniformF32 = new Float32Array(this.uniformData);
  private readonly bindGroups = new GpuBindGroupCache();
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  private ensurePipelines(): void {
    if (this.setupPipeline) {
      return;
    }
    if (this.destroyed) {
      throw new Error("DiaphragmDofPass is destroyed");
    }
    const module = this.device.createShaderModule({
      label: "DiaphragmDoF/module",
      code: WGSL
    });
    this.linearSampler = this.device.createSampler({
      label: "DiaphragmDoF/linearClamp",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });

    this.setupLayout = this.device.createBindGroupLayout({
      label: "DiaphragmDoF/setupLayout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "r32float", access: "write-only" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });
    this.tileMaxLayout = this.device.createBindGroupLayout({
      label: "DiaphragmDoF/tileMaxLayout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });
    this.tileDilateLayout = this.device.createBindGroupLayout({
      label: "DiaphragmDoF/tileDilateLayout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });
    this.gatherLayout = this.device.createBindGroupLayout({
      label: "DiaphragmDoF/gatherLayout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });
    this.postFilterLayout = this.device.createBindGroupLayout({
      label: "DiaphragmDoF/postFilterLayout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });
    this.recombineLayout = this.device.createBindGroupLayout({
      label: "DiaphragmDoF/recombineLayout",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UNIFORM_BYTES } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });

    this.setupPipeline = new PreparedComputePipeline(this.device, {
      label: "DiaphragmDoF/setup_prefilter",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.setupLayout] }),
      compute: { module, entryPoint: "setup_prefilter" }
    });
    this.tileMaxPipeline = new PreparedComputePipeline(this.device, {
      label: "DiaphragmDoF/tile_max",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.tileMaxLayout] }),
      compute: { module, entryPoint: "tile_max" }
    });
    this.tileDilatePipeline = new PreparedComputePipeline(this.device, {
      label: "DiaphragmDoF/tile_dilate",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.tileDilateLayout] }),
      compute: { module, entryPoint: "tile_dilate" }
    });
    this.gatherPipeline = new PreparedComputePipeline(this.device, {
      label: "DiaphragmDoF/scatter_gather",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.gatherLayout] }),
      compute: { module, entryPoint: "scatter_gather" }
    });
    this.postFilterPipeline = new PreparedComputePipeline(this.device, {
      label: "DiaphragmDoF/post_filter",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.postFilterLayout] }),
      compute: { module, entryPoint: "post_filter" }
    });
    this.recombinePipeline = new PreparedComputePipeline(this.device, {
      label: "DiaphragmDoF/recombine",
      layout: this.device.createPipelineLayout({ bindGroupLayouts: [this.recombineLayout] }),
      compute: { module, entryPoint: "recombine" }
    });
  }

  async preparePipelines(): Promise<void> {
    this.ensurePipelines();
    await Promise.all([
      this.setupPipeline!.prepare(),
      this.tileMaxPipeline!.prepare(),
      this.tileDilatePipeline!.prepare(),
      this.gatherPipeline!.prepare(),
      this.postFilterPipeline!.prepare(),
      this.recombinePipeline!.prepare()
    ]);
  }

  private obtainUniformBuffer(): GPUBuffer {
    if (!this.uniformBuffer) {
      this.uniformBuffer = this.device.createBuffer({
        label: "DiaphragmDoF/uniforms ring",
        size: UNIFORM_RING_SLOTS * UNIFORM_STRIDE,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.accounting?.trackBuffer(this.uniformBuffer, "DiaphragmDofPass", "work-cache");
    }
    return this.uniformBuffer;
  }

  private writeUniformSlot(
    fullW: number,
    fullH: number,
    halfW: number,
    halfH: number,
    tileW: number,
    tileH: number,
    depthW: number,
    depthH: number,
    settings: Readonly<DepthOfFieldSettings>,
    cameraNear: number,
    cameraFar: number | undefined,
    isInfiniteFar: boolean
  ): { buffer: GPUBuffer; offset: number } {
    const buffer = this.obtainUniformBuffer();
    const slot = this.uniformSlot;
    this.uniformSlot = (this.uniformSlot + 1) % UNIFORM_RING_SLOTS;
    const offset = slot * UNIFORM_STRIDE;

    const f = Math.max(0.008, settings.focalLengthMm * 0.001);
    const fStop = Math.max(0.7, settings.apertureFStop);
    const focus = Math.max(f + 0.05, settings.focusDistanceM);
    const sensorH = Math.max(0.005, settings.sensorHeightMm * 0.001);
    const maxR = Math.max(1, settings.maxBokehRadiusPx);
    const cocScale = ((f * f) / (fStop * (focus - f))) * (fullH / sensorH);
    const near = Math.max(0.005, cameraNear);
    const invFar = isInfiniteFar || !cameraFar || cameraFar <= near ? 0 : 1 / cameraFar;
    const dilateRadius = Math.max(1, Math.min(2, Math.ceil((maxR * 0.5) / DOF_TILE_SIZE_HALF)));

    this.uniformU32[0] = fullW >>> 0;
    this.uniformU32[1] = fullH >>> 0;
    this.uniformU32[2] = halfW >>> 0;
    this.uniformU32[3] = halfH >>> 0;
    this.uniformU32[4] = tileW >>> 0;
    this.uniformU32[5] = tileH >>> 0;
    this.uniformU32[6] = Math.max(0, Math.min(9, Math.round(settings.bladeCount))) >>> 0;
    this.uniformU32[7] = settings.quality === "high" ? 1 : 0;
    this.uniformF32[8] = cocScale;
    this.uniformF32[9] = focus;
    this.uniformF32[10] = maxR;
    this.uniformF32[11] = Math.max(0, Math.min(1, settings.bladeCurvature));
    this.uniformF32[12] = near;
    this.uniformF32[13] = invFar;
    this.uniformI32[14] = dilateRadius;
    this.uniformU32[15] = 0;
    this.uniformU32[16] = depthW >>> 0;
    this.uniformU32[17] = depthH >>> 0;
    this.uniformU32[18] = 0;
    this.uniformU32[19] = 0;

    this.device.queue.writeBuffer(buffer, offset, this.uniformData, 0, UNIFORM_BYTES);
    return { buffer, offset };
  }

  addToGraph(graph: FrameGraph, inputs: DiaphragmDofGraphInputs): ResourceId {
    if (!inputs.enabled) {
      return inputs.scene;
    }
    this.ensurePipelines();

    const fullW = Math.max(2, inputs.width);
    const fullH = Math.max(2, inputs.height);
    const halfW = Math.max(1, Math.ceil(fullW / 2));
    const halfH = Math.max(1, Math.ceil(fullH / 2));
    const tileW = Math.max(1, Math.ceil(halfW / DOF_TILE_SIZE_HALF));
    const tileH = Math.max(1, Math.ceil(halfH / DOF_TILE_SIZE_HALF));

    const texDesc = (w: number, h: number, format: GPUTextureFormat) => ({
      kind: "transient_texture" as const,
      width: w,
      height: h,
      format,
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING
    });

    const uniformPayload = inputs.bindDynamic ?? {
      settings: inputs.settings ?? DEFAULT_DEPTH_OF_FIELD_SETTINGS,
      cameraNear: inputs.cameraNear ?? 0.1,
      cameraFar: inputs.cameraFar,
      isInfiniteFar: inputs.isInfiniteFar ?? true
    };
    const resolveDyn = (data: unknown): DiaphragmDofDynamicBindings => {
      const d = (data as Partial<DiaphragmDofDynamicBindings> | undefined) ?? {};
      return {
        settings: d.settings ?? inputs.settings ?? DEFAULT_DEPTH_OF_FIELD_SETTINGS,
        cameraNear: d.cameraNear ?? inputs.cameraNear ?? 0.1,
        cameraFar: d.cameraFar ?? inputs.cameraFar,
        isInfiniteFar: d.isInfiniteFar ?? inputs.isInfiniteFar ?? true
      };
    };

    let frameUniformOffset = 0;
    let fullCocReady = -1;
    let halfColorReady = -1;
    let halfCocReady = -1;
    let tileMaxReady = -1;
    let tileDilateReady = -1;
    let farReady = -1;
    let nearReady = -1;
    let farFilteredReady = -1;
    let nearFilteredReady = -1;
    let outputHdrReady = -1;

    // Pass 1: Setup & Karis Prefilter
    const setupNode = graph.add("DoF/setup_prefilter", uniformPayload, (data, resources, context) => {
      const dyn = resolveDyn(data);
      const depthRes = resources.get(inputs.depth) as GPUTexture & { gpu_texture?: GPUTexture };
      const depthTex = depthRes.gpu_texture ?? depthRes;
      const u = this.writeUniformSlot(
        fullW,
        fullH,
        halfW,
        halfH,
        tileW,
        tileH,
        depthTex.width || inputs.depthWidth,
        depthTex.height || inputs.depthHeight,
        dyn.settings ?? DEFAULT_DEPTH_OF_FIELD_SETTINGS,
        dyn.cameraNear,
        dyn.cameraFar,
        dyn.isInfiniteFar ?? true
      );
      frameUniformOffset = u.offset;
      const sceneTex = resources.get(inputs.scene) as GPUTexture & { gpu_texture?: GPUTexture };
      const fcTex = resources.get(fullCocReady) as GPUTexture;
      const hcColorTex = resources.get(halfColorReady) as GPUTexture;
      const hcCocTex = resources.get(halfCocReady) as GPUTexture;
      const bg = this.bindGroups.create(this.device, {
        label: "DiaphragmDoF/setupBg",
        layout: this.setupLayout!,
        entries: [
          { binding: 0, resource: resolveTextureView(sceneTex.gpu_texture ?? sceneTex) },
          { binding: 1, resource: depthTex.createView({ aspect: "depth-only" }) },
          { binding: 2, resource: { buffer: u.buffer, offset: 0, size: UNIFORM_BYTES } },
          { binding: 3, resource: fcTex.createView() },
          { binding: 4, resource: hcColorTex.createView() },
          { binding: 5, resource: hcCocTex.createView() }
        ]
      });
      const pass = beginNativeComputePass(context.encoder as GPUCommandContext, SCOPE_DOF, {
        label: "DoF/setup_prefilter"
      });
      pass.setPipeline(this.setupPipeline!.requirePrepared());
      pass.setBindGroup(0, bg, [frameUniformOffset]);
      pass.dispatchWorkgroups(Math.ceil(halfW / 8), Math.ceil(halfH / 8), 1);
      pass.end();
    });
    setupNode.read(inputs.scene);
    setupNode.read(inputs.depth);
    fullCocReady = setupNode.create("DoF/fullResCoC", texDesc(fullW, fullH, "r32float"));
    halfColorReady = setupNode.create("DoF/halfColor", texDesc(halfW, halfH, "rgba16float"));
    halfCocReady = setupNode.create("DoF/halfCoC", texDesc(halfW, halfH, "rgba16float"));

    // Pass 2a + 2b: TileMax + TileDilate
    const tileNode = graph.add("DoF/tile_max_dilate", {}, (_data, resources, context) => {
      const uBuf = this.obtainUniformBuffer();
      const hcTex = resources.get(halfCocReady) as GPUTexture;
      const tmTex = resources.get(tileMaxReady) as GPUTexture;
      const tdTex = resources.get(tileDilateReady) as GPUTexture;

      const maxBg = this.bindGroups.create(this.device, {
        label: "DiaphragmDoF/tileMaxBg",
        layout: this.tileMaxLayout!,
        entries: [
          { binding: 0, resource: hcTex.createView() },
          { binding: 1, resource: { buffer: uBuf, offset: 0, size: UNIFORM_BYTES } },
          { binding: 2, resource: tmTex.createView() }
        ]
      });
      const p1 = beginNativeComputePass(context.encoder as GPUCommandContext, SCOPE_DOF, { label: "DoF/tile_max" });
      p1.setPipeline(this.tileMaxPipeline!.requirePrepared());
      p1.setBindGroup(0, maxBg, [frameUniformOffset]);
      p1.dispatchWorkgroups(tileW, tileH, 1);
      p1.end();

      const dilBg = this.bindGroups.create(this.device, {
        label: "DiaphragmDoF/tileDilateBg",
        layout: this.tileDilateLayout!,
        entries: [
          { binding: 0, resource: tmTex.createView() },
          { binding: 1, resource: { buffer: uBuf, offset: 0, size: UNIFORM_BYTES } },
          { binding: 2, resource: tdTex.createView() }
        ]
      });
      const p2 = beginNativeComputePass(context.encoder as GPUCommandContext, SCOPE_DOF, { label: "DoF/tile_dilate" });
      p2.setPipeline(this.tileDilatePipeline!.requirePrepared());
      p2.setBindGroup(0, dilBg, [frameUniformOffset]);
      p2.dispatchWorkgroups(Math.ceil(tileW / 8), Math.ceil(tileH / 8), 1);
      p2.end();
    });
    tileNode.read(halfCocReady);
    tileMaxReady = tileNode.create("DoF/tileMax", texDesc(tileW, tileH, "rgba16float"));
    tileDilateReady = tileNode.create("DoF/tileDilate", texDesc(tileW, tileH, "rgba16float"));

    // Pass 3: Scatter-Gather (Near + Far)
    const gatherNode = graph.add("DoF/scatter_gather", {}, (_data, resources, context) => {
      const uBuf = this.obtainUniformBuffer();
      const hcColorTex = resources.get(halfColorReady) as GPUTexture;
      const hcCocTex = resources.get(halfCocReady) as GPUTexture;
      const tdTex = resources.get(tileDilateReady) as GPUTexture;
      const farTex = resources.get(farReady) as GPUTexture;
      const nearTex = resources.get(nearReady) as GPUTexture;
      const bg = this.bindGroups.create(this.device, {
        label: "DiaphragmDoF/gatherBg",
        layout: this.gatherLayout!,
        entries: [
          { binding: 0, resource: hcColorTex.createView() },
          { binding: 1, resource: hcCocTex.createView() },
          { binding: 2, resource: tdTex.createView() },
          { binding: 3, resource: this.linearSampler! },
          { binding: 4, resource: { buffer: uBuf, offset: 0, size: UNIFORM_BYTES } },
          { binding: 5, resource: farTex.createView() },
          { binding: 6, resource: nearTex.createView() }
        ]
      });
      const pass = beginNativeComputePass(context.encoder as GPUCommandContext, SCOPE_DOF, {
        label: "DoF/scatter_gather"
      });
      pass.setPipeline(this.gatherPipeline!.requirePrepared());
      pass.setBindGroup(0, bg, [frameUniformOffset]);
      pass.dispatchWorkgroups(Math.ceil(halfW / 8), Math.ceil(halfH / 8), 1);
      pass.end();
    });
    gatherNode.read(halfColorReady);
    gatherNode.read(halfCocReady);
    gatherNode.read(tileDilateReady);
    farReady = gatherNode.create("DoF/farBokeh", texDesc(halfW, halfH, "rgba16float"));
    nearReady = gatherNode.create("DoF/nearBokeh", texDesc(halfW, halfH, "rgba16float"));

    // Pass 4: 3x3 Tent Post-Filter
    const pfNode = graph.add("DoF/post_filter", {}, (_data, resources, context) => {
      const uBuf = this.obtainUniformBuffer();
      const fIn = resources.get(farReady) as GPUTexture;
      const nIn = resources.get(nearReady) as GPUTexture;
      const tdTex = resources.get(tileDilateReady) as GPUTexture;
      const fOut = resources.get(farFilteredReady) as GPUTexture;
      const nOut = resources.get(nearFilteredReady) as GPUTexture;
      const bg = this.bindGroups.create(this.device, {
        label: "DiaphragmDoF/postFilterBg",
        layout: this.postFilterLayout!,
        entries: [
          { binding: 0, resource: fIn.createView() },
          { binding: 1, resource: nIn.createView() },
          { binding: 2, resource: tdTex.createView() },
          { binding: 3, resource: { buffer: uBuf, offset: 0, size: UNIFORM_BYTES } },
          { binding: 4, resource: fOut.createView() },
          { binding: 5, resource: nOut.createView() }
        ]
      });
      const pass = beginNativeComputePass(context.encoder as GPUCommandContext, SCOPE_DOF, {
        label: "DoF/post_filter"
      });
      pass.setPipeline(this.postFilterPipeline!.requirePrepared());
      pass.setBindGroup(0, bg, [frameUniformOffset]);
      pass.dispatchWorkgroups(Math.ceil(halfW / 8), Math.ceil(halfH / 8), 1);
      pass.end();
    });
    pfNode.read(farReady);
    pfNode.read(nearReady);
    pfNode.read(tileDilateReady);
    farFilteredReady = pfNode.create("DoF/farFiltered", texDesc(halfW, halfH, "rgba16float"));
    nearFilteredReady = pfNode.create("DoF/nearFiltered", texDesc(halfW, halfH, "rgba16float"));

    // Pass 5: Full-Res Recombine
    const recNode = graph.add("DoF/recombine", {}, (_data, resources, context) => {
      const uBuf = this.obtainUniformBuffer();
      const sceneTex = resources.get(inputs.scene) as GPUTexture & { gpu_texture?: GPUTexture };
      const fcTex = resources.get(fullCocReady) as GPUTexture;
      const fIn = resources.get(farFilteredReady) as GPUTexture;
      const nIn = resources.get(nearFilteredReady) as GPUTexture;
      const tdTex = resources.get(tileDilateReady) as GPUTexture;
      const outTex = resources.get(outputHdrReady) as GPUTexture;
      const bg = this.bindGroups.create(this.device, {
        label: "DiaphragmDoF/recombineBg",
        layout: this.recombineLayout!,
        entries: [
          { binding: 0, resource: resolveTextureView(sceneTex.gpu_texture ?? sceneTex) },
          { binding: 1, resource: fcTex.createView() },
          { binding: 2, resource: fIn.createView() },
          { binding: 3, resource: nIn.createView() },
          { binding: 4, resource: tdTex.createView() },
          { binding: 5, resource: this.linearSampler! },
          { binding: 6, resource: { buffer: uBuf, offset: 0, size: UNIFORM_BYTES } },
          { binding: 7, resource: outTex.createView() }
        ]
      });
      const pass = beginNativeComputePass(context.encoder as GPUCommandContext, SCOPE_DOF, {
        label: "DoF/recombine"
      });
      pass.setPipeline(this.recombinePipeline!.requirePrepared());
      pass.setBindGroup(0, bg, [frameUniformOffset]);
      pass.dispatchWorkgroups(Math.ceil(fullW / 8), Math.ceil(fullH / 8), 1);
      pass.end();
    });
    recNode.read(inputs.scene);
    recNode.read(fullCocReady);
    recNode.read(farFilteredReady);
    recNode.read(nearFilteredReady);
    recNode.read(tileDilateReady);
    outputHdrReady = recNode.create("DoF/outputHdr", {
      kind: "transient_texture" as const,
      width: fullW,
      height: fullH,
      format: "rgba16float" as const,
      usage:
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC
    });
    return outputHdrReady;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.accounting?.destroyedPhysical(this.uniformBuffer);
    this.uniformBuffer?.destroy();
    this.uniformBuffer = undefined;
    this.setupPipeline = undefined;
    this.tileMaxPipeline = undefined;
    this.tileDilatePipeline = undefined;
    this.gatherPipeline = undefined;
    this.postFilterPipeline = undefined;
    this.recombinePipeline = undefined;
    this.setupLayout = undefined;
    this.tileMaxLayout = undefined;
    this.tileDilateLayout = undefined;
    this.gatherLayout = undefined;
    this.postFilterLayout = undefined;
    this.recombineLayout = undefined;
  }
}
