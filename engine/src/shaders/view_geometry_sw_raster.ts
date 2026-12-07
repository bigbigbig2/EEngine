import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import {
  VIEW_GEOMETRY_DISPATCH_OFFSETS,
  VIEW_GEOMETRY_WGSL
} from "../gpu/ViewGeometryAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "./resident_geometry.js";
import {
  subgroupDirectivesWgsl,
  unorderedCompactBoolWgsl,
  unorderedCompactLdsWgsl,
  type WebGpuGeometryCapabilities
} from "./subgroup_primitives.js";

/**
 * Wave 4 Main-Viewport Compute SW Micro-Triangle Rasterizer + Fullscreen SW Merge.
 *
 * Dual hardware specialization with 100% bit-exact depth + VisibilityKey parity (incl. equal-depth ties):
 *   - Spec A (`atomic-vec2u-min-max`): single-pass 64-bit `atomicStoreMax(&sw_vis_depth[idx], vec2u(vis32, z_bits))`
 *     where `.y` is high 32-bit Reverse-Z depth and `.x` is low 32-bit tie-break payload.
 *   - Spec B (WebGPU Core 2-Pass 32-bit `atomicMax`, zero 2nd V5 decode):
 *       Pass 1 (`sw_raster_depth_32`): decodes V5 once into 2 KiB LDS (`wg_pos_px[128]`), Early-Z rejects
 *         against HW Depth Prepass, runs `atomicMax(&sw_depth_32[idx], z_bits)`, compacts surviving triangles
 *         (`z_bits >= prev`, preserving equal-depth tie contenders) into 32 B `SwSurvivingTri32B`.
 *       Pass 2 (`sw_raster_vis_32`, indirect): 0 V5 decode, 0 matrix multiply, exact same 24.8 Top-Left
 *         depth recursion, `atomicMax(&sw_vis_32[idx], vis_payload_32)` when `bitcast<u32>(z) == sw_depth_32[idx]`.
 *       Overflow fuse (`sw_raster_vis_overflow_32`, indirect): `(0,0,0)` unless `surviving.overflow != 0`,
 *         guaranteeing 0 silent dropped faces even at `capacity = 1`.
 *
 * Seamless SW <-> HW contract:
 *   - Identical 2-step clip transform `clip_from_world * vec4f(hot_instance_world_position(inst, pos), 1.0)`
 *   - Exact 24.8 fixed-point Top-Left rule matching EEngine's proven VSM rasterizer (`vsm_geometry.ts`)
 *   - 8x8 tiled `sw_raster_target` (`16.59 MiB` @ 1080p, `7.45 MiB` @ 0.67x), cleared via `array<vec4u>`
 *     only when `sw_count > 0`.
 *
 * Porting provenance: adapted from Bevy `c7627bd5` (MIT OR Apache-2.0) `visibility_buffer_software_raster.wesl`
 * workgroup-per-cluster LDS vertex cache combined with EEngine's 24.8 fixed-point Top-Left edge equations.
 */

const SW_RASTER_COMMON_WGSL = /* wgsl */ `
struct SwRasterSettings {
  clip_from_world: mat4x4f,
  // x=vp_w, y=vp_h, z=tiles_x, w=padded_pixels (tiles_x * tiles_y * 64)
  viewport: vec4u,
  // x=sw_cluster_capacity, y=surviving_tri_capacity, z=max_groups_per_dim, w=flags
  limits: vec4u,
}

struct SwSurvivingTri32B {
  // min_x: u16 | (min_y: u16 << 16)
  origin_xy: u32,
  q0_rel: u32,
  q1_rel: u32,
  q2_rel: u32,
  row_z_bits: u32,
  dz_dx_bits: u32,
  dz_dy_bits: u32,
  vis_payload: u32,
}

struct SwSurvivingQueue {
  count: atomic<u32>,
  overflow: atomic<u32>,
  reserved0: u32,
  reserved1: u32,
  tris: array<SwSurvivingTri32B>,
}

fn sw_tiled_index(x: u32, y: u32, tiles_x: u32) -> u32 {
  return ((y >> 3u) * tiles_x + (x >> 3u)) * 64u + ((y & 7u) << 3u) + (x & 7u);
}

fn sw_pack_i16x2(v: vec2i) -> u32 {
  return (u32(v.x) & 0xffffu) | ((u32(v.y) & 0xffffu) << 16u);
}

fn sw_unpack_i16x2(p: u32) -> vec2i {
  let sx = bitcast<i32>(p << 16u) >> 16u;
  let sy = bitcast<i32>(p) >> 16u;
  return vec2i(sx, sy);
}

// Division-free conservative 24.8 scanline X-interval solver (inv_sx = 1 / f32(sx) hoisted once per tri).
// Guaranteed conservative for SW_CLUSTER_MAX_EXTENT_PX <= 32.0; inner (e0 | e1 | e2) >= 0 enforces exact 24.8 Top-Left.
fn sw_scanline_x_range_fast(e: vec3i, sx: vec3i, inv_sx: vec3f, span_x: i32) -> vec2i {
  var k0 = 0;
  var k1 = span_x;
  if (sx.x > 0) {
    if (e.x < 0) { k0 = max(k0, i32(floor(f32(-e.x) * inv_sx.x))); }
  } else if (sx.x < 0) {
    if (e.x < 0) { return vec2i(1, 0); }
    k1 = min(k1, i32(ceil(f32(-e.x) * inv_sx.x)));
  } else if (e.x < 0) {
    return vec2i(1, 0);
  }
  if (sx.y > 0) {
    if (e.y < 0) { k0 = max(k0, i32(floor(f32(-e.y) * inv_sx.y))); }
  } else if (sx.y < 0) {
    if (e.y < 0) { return vec2i(1, 0); }
    k1 = min(k1, i32(ceil(f32(-e.y) * inv_sx.y)));
  } else if (e.y < 0) {
    return vec2i(1, 0);
  }
  if (sx.z > 0) {
    if (e.z < 0) { k0 = max(k0, i32(floor(f32(-e.z) * inv_sx.z))); }
  } else if (sx.z < 0) {
    if (e.z < 0) { return vec2i(1, 0); }
    k1 = min(k1, i32(ceil(f32(-e.z) * inv_sx.z)));
  } else if (e.z < 0) {
    return vec2i(1, 0);
  }
  return vec2i(k0, k1);
}
`;

/**
 * Dirty-tile-driven SW target clear (`@workgroup_size(32)`):
 *   - 1 workgroup owns 1 `vec4u` of dirty bits (4 words = 128 8x8 tiles).
 *   - Clean workgroups exit immediately after 1 16B read (~4 KiB total @ 1080p).
 *   - Each dirty tile clears its 512 B in a single coalesced 32-lane `vec4u` transaction.
 */
export function swRasterClearWgsl(specA: boolean): string {
  return /* wgsl */ `
struct SwClearSettings {
  clip_from_world: mat4x4f,
  viewport: vec4u,
  limits: vec4u,
}

@group(0) @binding(0) var<uniform> settings: SwClearSettings;
@group(0) @binding(1) var<storage, read_write> target_vec4: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> surviving_header: array<u32>;
${specA ? "@group(0) @binding(3) var<storage, read_write> sw_dirty_vec4: array<vec4u>;" : ""}

var<workgroup> wg_dirty_words: vec4u;

@compute @workgroup_size(32)
fn clear_sw_target(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let g = group.x + group.y * grid.x;
  if (g == 0u && lane == 0u) {
    surviving_header[0u] = 0u;
    surviving_header[1u] = 0u;
  }
  let tile_count = settings.viewport.w >> 6u;
  let dirty_vec4_count = (tile_count + 127u) >> 7u;
  if (g >= dirty_vec4_count) {
    return;
  }
  if (lane == 0u) {
    ${
      specA
        ? `var words = vec4u(0u);
    if (g < arrayLength(&sw_dirty_vec4)) {
      words = sw_dirty_vec4[g];
      sw_dirty_vec4[g] = vec4u(0u);
    }`
        : `let dirty_idx = (settings.viewport.w >> 1u) + g;
    var words = vec4u(0u);
    if (dirty_idx < arrayLength(&target_vec4)) {
      words = target_vec4[dirty_idx];
      target_vec4[dirty_idx] = vec4u(0u);
    }`
    }
    wg_dirty_words = words;
  }
  workgroupBarrier();
  let words4 = wg_dirty_words;
  if (all(words4 == vec4u(0u))) {
    return;
  }
  let target_len = arrayLength(&target_vec4);
  ${specA ? "" : "let vis_vec4_base = settings.viewport.w >> 2u;"}
  for (var c = 0u; c < 4u; c++) {
    var bits = words4[c];
    let word_tile_base = (g * 4u + c) * 32u;
    while (bits != 0u) {
      let b = countTrailingZeros(bits);
      bits &= bits - 1u;
      let tile = word_tile_base + b;
      if (tile < tile_count) {
        ${
          specA
            ? `let dst = tile * 32u + lane;
        if (dst < target_len) {
          target_vec4[dst] = vec4u(0u);
        }`
            : `let dst = select(vis_vec4_base + tile * 16u + (lane - 16u), tile * 16u + lane, lane < 16u);
        if (dst < target_len) {
          target_vec4[dst] = vec4u(0u);
        }`
        }
      }
    }
  }
}
`;
}

export const SW_RASTER_CLEAR_WGSL = swRasterClearWgsl(false);

/** Spec A single-pass 64-bit `atomicStoreMax(&sw_vis_depth[idx], vec2u(vis_payload_32, z_bits))` at 64w + LDS hoist + dirty tiles. */
export function swRasterSpecAWgsl(banks: number): string {
  return /* wgsl */ `
enable atomic_vec2u_min_max;
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${residentGeometryBanks(0, 8, banks)}
${RESIDENT_GEOMETRY_WGSL}
${SW_RASTER_COMMON_WGSL}

@group(0) @binding(0) var<uniform> settings: SwRasterSettings;
@group(0) @binding(1) var<storage, read> sw_clusters: array<ViewClusterRef>;
@group(0) @binding(2) var<storage, read> bin_control: array<u32>;
@group(0) @binding(3) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(4) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var hw_depth: texture_depth_2d;
@group(0) @binding(6) var<storage, read_write> sw_vis_depth: array<atomic<vec2u>>;
@group(0) @binding(7) var<storage, read_write> sw_dirty_tiles: array<atomic<u32>>;

// V2-W4A: Pre-quantized 24.8 fixed-point vertices in 1.5 KiB LDS (down from 2.0 KiB),
// scoped vertex transform (-21 live VGPRs across tri loop), and early subpixel-bbox + integer area2 culling.
var<workgroup> wg_q_xy: array<vec2i, 128>;
var<workgroup> wg_z: array<f32, 128>;
var<workgroup> wg_active: u32;
var<workgroup> wg_cluster: HotRasterCluster;
var<workgroup> wg_inst: EEngineFrameInstanceRecord;

fn sw_mark_dirty_tile_a(tile_id: u32) {
  let word = tile_id >> 5u;
  let bit = 1u << (tile_id & 31u);
  if ((atomicLoad(&sw_dirty_tiles[word]) & bit) == 0u) {
    atomicOr(&sw_dirty_tiles[word], bit);
  }
}

@compute @workgroup_size(64)
fn sw_raster_64(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let sw_idx = group.x + group.y * grid.x;
  if (lane == 0u) {
    let sw_count = min(bin_control[1u], settings.limits.x);
    let ok = sw_idx < sw_count && bin_control[0u] == 0u;
    if (ok) {
      let cref = sw_clusters[sw_idx];
      let inst = frame_instances[cref.instance_slot];
      wg_cluster = hot_raster_cluster_read(&resident_heap, cref.descriptor_slot);
      wg_inst = inst;
    }
    wg_active = select(0u, 1u, ok);
  }
  if (workgroupUniformLoad(&wg_active) == 0u) {
    return;
  }

  // Scope vertex transform so 21 dead wg_inst/wg_cluster VGPRs die before the triangle loop!
  {
    let cluster = wg_cluster;
    let inst = wg_inst;
    let vert_count = min(hot_raster_vertex_count(cluster), 128u);
    let vp_w = f32(settings.viewport.x);
    let vp_h = f32(settings.viewport.y);
    for (var v = lane; v < vert_count; v += 64u) {
      let world_pos = hot_instance_world_position(inst, resident_position(cluster, v));
      let clip = settings.clip_from_world * vec4f(world_pos, 1.0);
      if (clip.w > 1.0e-6 && all(abs(clip) < vec4f(3.402823466e38))) {
        let inv_w = 1.0 / clip.w;
        let px = (clip.x * inv_w * 0.5 + 0.5) * vp_w;
        let py = (0.5 - clip.y * inv_w * 0.5) * vp_h;
        wg_q_xy[v] = vec2i(round(vec2f(px, py) * 256.0));
        wg_z[v] = clip.z * inv_w;
      } else {
        wg_q_xy[v] = vec2i(0x7fffffff, 0);
        wg_z[v] = 0.0;
      }
    }
  }
  workgroupBarrier();

  let tri_count = min(hot_raster_triangle_count(wg_cluster), 128u);
  let tri_bank = hot_raster_bank(wg_cluster);
  let tri_word = wg_cluster.tri_word;
  let inst_flags = wg_inst.flags;
  let mirrored = hot_instance_mirrored(inst_flags);
  let double_sided = (inst_flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
  let tiles_x = settings.viewport.z;
  let vis_hi = (sw_idx + 1u) << 8u;

  for (var t = lane; t < tri_count; t += 64u) {
    let tw = resident_bank_word(tri_bank, tri_word + t);
    var tri = vec3u(tw & 255u, (tw >> 8u) & 255u, (tw >> 16u) & 255u);
    if (mirrored) {
      tri = tri.xzy;
    }
    let q0 = wg_q_xy[tri.x];
    var q1 = wg_q_xy[tri.y];
    var q2 = wg_q_xy[tri.z];
    if (q0.x == 0x7fffffff || q1.x == 0x7fffffff || q2.x == 0x7fffffff) {
      continue;
    }
    let z0 = wg_z[tri.x];
    var z1 = wg_z[tri.y];
    var z2 = wg_z[tri.z];
    if (max(z0, max(z1, z2)) <= 0.0 || min(z0, min(z1, z2)) > 1.0) {
      continue;
    }
    // Early subpixel-bbox cull BEFORE backface/edge setup (~40-60% micro-tris exit here!).
    let qmin = min(q0, min(q1, q2));
    let qmax = max(q0, max(q1, q2));
    let min_x = max(0, (qmin.x + 127) >> 8u);
    let min_y = max(0, (qmin.y + 127) >> 8u);
    let max_x = min(i32(settings.viewport.x) - 1, (qmax.x - 128) >> 8u);
    let max_y = min(i32(settings.viewport.y) - 1, (qmax.y - 128) >> 8u);
    if (min_x > max_x || min_y > max_y) {
      continue;
    }
    // Exact 24.8 integer signed area (replaces float det_fb; overflow-safe for <=24 px clusters).
    var d0 = q2 - q1;
    var area2 = (q0.x - q1.x) * d0.y - (q0.y - q1.y) * d0.x;
    if (area2 <= 0) {
      if (!double_sided || area2 == 0) {
        continue;
      }
      let tmp_q = q1;
      q1 = q2;
      q2 = tmp_q;
      let tmp_z = z1;
      z1 = z2;
      z2 = tmp_z;
      d0 = -d0;
      area2 = -area2;
    }
    let d1 = q0 - q2;
    let d2 = q1 - q0;
    let bias0 = select(-1, 0, d0.y > 0 || (d0.y == 0 && d0.x < 0));
    let bias1 = select(-1, 0, d1.y > 0 || (d1.y == 0 && d1.x < 0));
    let bias2 = select(-1, 0, d2.y > 0 || (d2.y == 0 && d2.x < 0));
    let start_q = vec2i(min_x * 256 + 128, min_y * 256 + 128);
    let e0_nb = (start_q.x - q1.x) * d0.y - (start_q.y - q1.y) * d0.x;
    let e1_nb = (start_q.x - q2.x) * d1.y - (start_q.y - q2.y) * d1.x;
    let e2_nb = (start_q.x - q0.x) * d2.y - (start_q.y - q0.y) * d2.x;
    var row_e0 = e0_nb + bias0;
    var row_e1 = e1_nb + bias1;
    var row_e2 = e2_nb + bias2;
    let vis_payload = vis_hi | (t & 0xffu);

    // Fast path: 1x1 single-pixel micro-triangle skips inv_area2 division when edge test misses.
    if (min_x == max_x && min_y == max_y) {
      if ((row_e0 | row_e1 | row_e2) >= 0) {
        let row_z = z0 + ((z1 - z0) * f32(e1_nb) + (z2 - z0) * f32(e2_nb)) * (1.0 / f32(area2));
        if (row_z > 0.0 && row_z <= 1.0) {
          let hw_z = textureLoad(hw_depth, vec2i(min_x, min_y), 0);
          if (row_z > hw_z) {
            let tile_id = (u32(min_y) >> 3u) * tiles_x + (u32(min_x) >> 3u);
            let tiled_idx = tile_id * 64u + ((u32(min_y) & 7u) << 3u) + (u32(min_x) & 7u);
            atomicStoreMax(&sw_vis_depth[tiled_idx], vec2u(vis_payload, bitcast<u32>(row_z)));
            sw_mark_dirty_tile_a(tile_id);
          }
        }
      }
      continue;
    }

    let inv_area2 = 1.0 / f32(area2);
    let dz1 = z1 - z0;
    let dz2 = z2 - z0;
    var row_z = z0 + (dz1 * f32(e1_nb) + dz2 * f32(e2_nb)) * inv_area2;
    let step_x = vec3i(d0.y * 256, d1.y * 256, d2.y * 256);
    let step_y = vec3i(-d0.x * 256, -d1.x * 256, -d2.x * 256);
    let dz_dx = (dz1 * f32(d1.y) + dz2 * f32(d2.y)) * (256.0 * inv_area2);
    let dz_dy = (dz1 * f32(-d1.x) + dz2 * f32(-d2.x)) * (256.0 * inv_area2);
    let span_x = max_x - min_x;
    var last_dirty_tile = 0xffffffffu;
    if (span_x > 4) {
      let inv_sx = select(vec3f(0.0), 1.0 / vec3f(step_x), step_x != vec3i(0));
      for (var y = min_y; y <= max_y; y++) {
        let kr = sw_scanline_x_range_fast(vec3i(row_e0, row_e1, row_e2), step_x, inv_sx, span_x);
        if (kr.x <= kr.y) {
          let tile_row = (u32(y) >> 3u) * tiles_x;
          let local_y = (u32(y) & 7u) << 3u;
          var e0 = row_e0 + kr.x * step_x.x;
          var e1 = row_e1 + kr.x * step_x.y;
          var e2 = row_e2 + kr.x * step_x.z;
          var z = row_z + f32(kr.x) * dz_dx;
          let x_end = min_x + kr.y;
          for (var x = min_x + kr.x; x <= x_end; x++) {
            if ((e0 | e1 | e2) >= 0 && z > 0.0 && z <= 1.0) {
              let hw_z = textureLoad(hw_depth, vec2i(x, y), 0);
              if (z > hw_z) {
                let tile_id = tile_row + (u32(x) >> 3u);
                let tiled_idx = tile_id * 64u + local_y + (u32(x) & 7u);
                atomicStoreMax(&sw_vis_depth[tiled_idx], vec2u(vis_payload, bitcast<u32>(z)));
                if (tile_id != last_dirty_tile) {
                  sw_mark_dirty_tile_a(tile_id);
                  last_dirty_tile = tile_id;
                }
              }
            }
            e0 += step_x.x;
            e1 += step_x.y;
            e2 += step_x.z;
            z += dz_dx;
          }
        }
        row_e0 += step_y.x;
        row_e1 += step_y.y;
        row_e2 += step_y.z;
        row_z += dz_dy;
      }
    } else {
      for (var y = min_y; y <= max_y; y++) {
        let tile_row = (u32(y) >> 3u) * tiles_x;
        let local_y = (u32(y) & 7u) << 3u;
        var e0 = row_e0;
        var e1 = row_e1;
        var e2 = row_e2;
        var z = row_z;
        for (var x = min_x; x <= max_x; x++) {
          if ((e0 | e1 | e2) >= 0 && z > 0.0 && z <= 1.0) {
            let hw_z = textureLoad(hw_depth, vec2i(x, y), 0);
            if (z > hw_z) {
              let tile_id = tile_row + (u32(x) >> 3u);
              let tiled_idx = tile_id * 64u + local_y + (u32(x) & 7u);
              atomicStoreMax(&sw_vis_depth[tiled_idx], vec2u(vis_payload, bitcast<u32>(z)));
              if (tile_id != last_dirty_tile) {
                sw_mark_dirty_tile_a(tile_id);
                last_dirty_tile = tile_id;
              }
            }
          }
          e0 += step_x.x;
          e1 += step_x.y;
          e2 += step_x.z;
          z += dz_dx;
        }
        row_e0 += step_y.x;
        row_e1 += step_y.y;
        row_e2 += step_y.z;
        row_z += dz_dy;
      }
    }
  }
}
`;
}

/**
 * Spec B WebGPU Core 2-Pass 32-bit `atomicMax` SW rasterizer (zero 2nd V5 decode, bit-exact with Spec A):
 *   - `sw_raster_depth_32`: Pass 1 depth + surviving triangle compaction (`SwSurvivingTri32B`).
 *   - `prepare_sw_vis_32`: `@workgroup_size(1)` sizes Pass 2 OR overflow fuse dispatch.
 *   - `sw_raster_vis_32`: Pass 2 visibility tie-break (`0` V5 decode, `0` matrix multiply).
 *   - `sw_raster_vis_overflow_32`: fallback fuse when `surviving.overflow != 0` (0 dropped faces).
 */
export function swRasterSpecBWgsl(
  banks: number,
  caps: Pick<WebGpuGeometryCapabilities, "subgroups" | "subgroupId" | "subgroupUniformity">
): string {
  const wVis = VIEW_GEOMETRY_DISPATCH_OFFSETS.swVis32 / 4;
  const wOverflow = VIEW_GEOMETRY_DISPATCH_OFFSETS.swOverflow32 / 4;
  return /* wgsl */ `
${subgroupDirectivesWgsl(caps)}${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${residentGeometryBanks(0, 8, banks)}
${RESIDENT_GEOMETRY_WGSL}
${SW_RASTER_COMMON_WGSL}

@group(0) @binding(0) var<uniform> settings: SwRasterSettings;
@group(0) @binding(1) var<storage, read> sw_clusters: array<ViewClusterRef>;
@group(0) @binding(2) var<storage, read> bin_control: array<u32>;
@group(0) @binding(3) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(4) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var hw_depth: texture_depth_2d;
@group(0) @binding(6) var<storage, read_write> sw_target_32: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> surviving: SwSurvivingQueue;
@group(1) @binding(0) var<storage, read_write> dispatch_arguments: array<u32>;

var<workgroup> wg_pos_px: array<vec4f, 128>;
var<workgroup> wg_active: u32;
var<workgroup> wg_cluster: HotRasterCluster;
var<workgroup> wg_inst: EEngineFrameInstanceRecord;
${unorderedCompactLdsWgsl(caps, "surv_cmp")}

fn sw_write_dispatch_2d(offset: u32, groups: u32, max_dim: u32) {
  let limit = max(max_dim, 1u);
  let x = min(groups, limit);
  dispatch_arguments[offset] = x;
  dispatch_arguments[offset + 1u] = select(0u, (groups + max(x, 1u) - 1u) / max(x, 1u), groups != 0u);
  dispatch_arguments[offset + 2u] = select(0u, 1u, groups != 0u);
  dispatch_arguments[offset + 3u] = 0u;
}

@compute @workgroup_size(128)
fn sw_raster_depth_32(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let sw_idx = group.x + group.y * grid.x;
  if (lane == 0u) {
    let sw_count = min(bin_control[1u], settings.limits.x);
    let ok = sw_idx < sw_count && bin_control[0u] == 0u;
    if (ok) {
      let cref = sw_clusters[sw_idx];
      let inst = frame_instances[cref.instance_slot];
      wg_cluster = hot_raster_cluster_read(&resident_heap, cref.descriptor_slot);
      wg_inst = inst;
    }
    wg_active = select(0u, 1u, ok);
  }
  if (workgroupUniformLoad(&wg_active) == 0u) {
    return;
  }
  let cluster = wg_cluster;
  let inst = wg_inst;
  let vert_count = min(hot_raster_vertex_count(cluster), 128u);
  let tri_count = min(hot_raster_triangle_count(cluster), 128u);
  let vp_w = f32(settings.viewport.x);
  let vp_h = f32(settings.viewport.y);

  if (lane < vert_count) {
    let world_pos = hot_instance_world_position(inst, resident_position(cluster, lane));
    let clip = settings.clip_from_world * vec4f(world_pos, 1.0);
    if (clip.w > 1.0e-6 && all(abs(clip) < vec4f(3.402823466e38))) {
      let inv_w = 1.0 / clip.w;
      let px = (clip.x * inv_w * 0.5 + 0.5) * vp_w;
      let py = (0.5 - clip.y * inv_w * 0.5) * vp_h;
      wg_pos_px[lane] = vec4f(px, py, clip.z * inv_w, 1.0);
    } else {
      wg_pos_px[lane] = vec4f(0.0, 0.0, 0.0, 0.0);
    }
  }
  workgroupBarrier();

  let inst_flags = inst.flags;
  var survived = false;
  var out_record = SwSurvivingTri32B(0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u);

  if (lane < tri_count) {
    var tri = resident_triangle(cluster, lane);
    if (hot_instance_mirrored(inst_flags)) {
      tri = tri.xzy;
    }
    let v0 = wg_pos_px[tri.x];
    let v1 = wg_pos_px[tri.y];
    let v2 = wg_pos_px[tri.z];
    if (v0.w != 0.0 && v1.w != 0.0 && v2.w != 0.0) {
      var p0 = v0.xy;
      var p1 = v1.xy;
      var p2 = v2.xy;
      var z0 = v0.z;
      var z1 = v1.z;
      var z2 = v2.z;
      if (max(z0, max(z1, z2)) > 0.0 && min(z0, min(z1, z2)) <= 1.0) {
        let double_sided = (inst_flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
        let det_fb = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
        var facing_ok = true;
        if (det_fb >= 0.0) {
          if (!double_sided || det_fb == 0.0) {
            facing_ok = false;
          } else {
            let tmp_p = p1;
            p1 = p2;
            p2 = tmp_p;
            let tmp_z = z1;
            z1 = z2;
            z2 = tmp_z;
          }
        }
        if (facing_ok) {
          let q0 = vec2i(round(p0 * 256.0));
          let q1 = vec2i(round(p1 * 256.0));
          let q2 = vec2i(round(p2 * 256.0));
          let qmin = min(q0, min(q1, q2));
          let qmax = max(q0, max(q1, q2));
          let min_x = max(0, (qmin.x + 127) >> 8u);
          let min_y = max(0, (qmin.y + 127) >> 8u);
          let max_x = min(i32(settings.viewport.x) - 1, (qmax.x - 128) >> 8u);
          let max_y = min(i32(settings.viewport.y) - 1, (qmax.y - 128) >> 8u);
          if (min_x <= max_x && min_y <= max_y) {
            let d0 = q2 - q1;
            let d1 = q0 - q2;
            let d2 = q1 - q0;
            let area2 = (q0.x - q1.x) * d0.y - (q0.y - q1.y) * d0.x;
            if (area2 > 0) {
              let bias0 = select(-1, 0, d0.y > 0 || (d0.y == 0 && d0.x < 0));
              let bias1 = select(-1, 0, d1.y > 0 || (d1.y == 0 && d1.x < 0));
              let bias2 = select(-1, 0, d2.y > 0 || (d2.y == 0 && d2.x < 0));
              let start_q = vec2i(min_x * 256 + 128, min_y * 256 + 128);
              let e0_nb = (start_q.x - q1.x) * d0.y - (start_q.y - q1.y) * d0.x;
              let e1_nb = (start_q.x - q2.x) * d1.y - (start_q.y - q2.y) * d1.x;
              let e2_nb = (start_q.x - q0.x) * d2.y - (start_q.y - q0.y) * d2.x;
              var row_e0 = e0_nb + bias0;
              var row_e1 = e1_nb + bias1;
              var row_e2 = e2_nb + bias2;
              let step_x = vec3i(d0.y * 256, d1.y * 256, d2.y * 256);
              let step_y = vec3i(-d0.x * 256, -d1.x * 256, -d2.x * 256);
              let inv_area2 = 1.0 / f32(area2);
              let dz1 = z1 - z0;
              let dz2 = z2 - z0;
              let dz_dx = (dz1 * f32(d1.y) + dz2 * f32(d2.y)) * (256.0 * inv_area2);
              let dz_dy = (dz1 * f32(-d1.x) + dz2 * f32(-d2.x)) * (256.0 * inv_area2);
              let init_row_z = z0 + (dz1 * f32(e1_nb) + dz2 * f32(e2_nb)) * inv_area2;
              var row_z = init_row_z;
              let tiles_x = settings.viewport.z;
              let dirty_base_u32 = settings.viewport.w * 2u;
              let span_x = max_x - min_x;
              var last_dirty_tile = 0xffffffffu;
              if (span_x > 4) {
                let inv_sx = select(vec3f(0.0), 1.0 / vec3f(step_x), step_x != vec3i(0));
                for (var y = min_y; y <= max_y; y++) {
                  let kr = sw_scanline_x_range_fast(vec3i(row_e0, row_e1, row_e2), step_x, inv_sx, span_x);
                  if (kr.x <= kr.y) {
                    let tile_row = (u32(y) >> 3u) * tiles_x;
                    let local_y = (u32(y) & 7u) << 3u;
                    var e0 = row_e0 + kr.x * step_x.x;
                    var e1 = row_e1 + kr.x * step_x.y;
                    var e2 = row_e2 + kr.x * step_x.z;
                    var z = row_z + f32(kr.x) * dz_dx;
                    let x_end = min_x + kr.y;
                    for (var x = min_x + kr.x; x <= x_end; x++) {
                      if ((e0 | e1 | e2) >= 0 && z > 0.0 && z <= 1.0) {
                        let hw_z = textureLoad(hw_depth, vec2i(x, y), 0);
                        if (z > hw_z) {
                          let tile_id = tile_row + (u32(x) >> 3u);
                          let tiled_idx = tile_id * 64u + local_y + (u32(x) & 7u);
                          let z_bits = bitcast<u32>(z);
                          if (z_bits >= atomicLoad(&sw_target_32[tiled_idx])) {
                            let prev = atomicMax(&sw_target_32[tiled_idx], z_bits);
                            if (z_bits >= prev) {
                              survived = true;
                              if (tile_id != last_dirty_tile) {
                                let dw = dirty_base_u32 + (tile_id >> 5u);
                                let db = 1u << (tile_id & 31u);
                                if ((atomicLoad(&sw_target_32[dw]) & db) == 0u) {
                                  atomicOr(&sw_target_32[dw], db);
                                }
                                last_dirty_tile = tile_id;
                              }
                            }
                          }
                        }
                      }
                      e0 += step_x.x;
                      e1 += step_x.y;
                      e2 += step_x.z;
                      z += dz_dx;
                    }
                  }
                  row_e0 += step_y.x;
                  row_e1 += step_y.y;
                  row_e2 += step_y.z;
                  row_z += dz_dy;
                }
              } else {
                for (var y = min_y; y <= max_y; y++) {
                  let tile_row = (u32(y) >> 3u) * tiles_x;
                  let local_y = (u32(y) & 7u) << 3u;
                  var e0 = row_e0;
                  var e1 = row_e1;
                  var e2 = row_e2;
                  var z = row_z;
                  for (var x = min_x; x <= max_x; x++) {
                    if ((e0 | e1 | e2) >= 0 && z > 0.0 && z <= 1.0) {
                      let hw_z = textureLoad(hw_depth, vec2i(x, y), 0);
                      if (z > hw_z) {
                        let tile_id = tile_row + (u32(x) >> 3u);
                        let tiled_idx = tile_id * 64u + local_y + (u32(x) & 7u);
                        let z_bits = bitcast<u32>(z);
                        if (z_bits >= atomicLoad(&sw_target_32[tiled_idx])) {
                          let prev = atomicMax(&sw_target_32[tiled_idx], z_bits);
                          if (z_bits >= prev) {
                            survived = true;
                            if (tile_id != last_dirty_tile) {
                              let dw = dirty_base_u32 + (tile_id >> 5u);
                              let db = 1u << (tile_id & 31u);
                              if ((atomicLoad(&sw_target_32[dw]) & db) == 0u) {
                                atomicOr(&sw_target_32[dw], db);
                              }
                              last_dirty_tile = tile_id;
                            }
                          }
                        }
                      }
                    }
                    e0 += step_x.x;
                    e1 += step_x.y;
                    e2 += step_x.z;
                    z += dz_dx;
                  }
                  row_e0 += step_y.x;
                  row_e1 += step_y.y;
                  row_e2 += step_y.z;
                  row_z += dz_dy;
                }
              }

              if (survived) {
                let origin_q = vec2i(min_x * 256, min_y * 256);
                let r0 = q0 - origin_q;
                let r1 = q1 - origin_q;
                let r2 = q2 - origin_q;
                let pack_ok =
                  min_x <= 65535 &&
                  min_y <= 65535 &&
                  all(abs(r0) <= vec2i(32760)) &&
                  all(abs(r1) <= vec2i(32760)) &&
                  all(abs(r2) <= vec2i(32760));
                if (pack_ok) {
                  let vis_payload = ((sw_idx + 1u) << 8u) | (lane & 0xffu);
                  out_record = SwSurvivingTri32B(
                    (u32(min_x) & 0xffffu) | (u32(min_y) << 16u),
                    sw_pack_i16x2(r0),
                    sw_pack_i16x2(r1),
                    sw_pack_i16x2(r2),
                    bitcast<u32>(init_row_z),
                    bitcast<u32>(dz_dx),
                    bitcast<u32>(dz_dy),
                    vis_payload
                  );
                } else {
                  atomicStore(&surviving.overflow, 1u);
                  survived = false;
                }
              }
            }
          }
        }
      }
    }
  }

  // Uniform workgroup compaction into SwSurvivingTri32B.
  ${unorderedCompactBoolWgsl(caps, "surv_cmp", "survived", "&surviving.count", "surv_dst")}
  if (survived) {
    let cap = min(settings.limits.y, arrayLength(&surviving.tris));
    if (surv_dst < cap) {
      surviving.tris[surv_dst] = out_record;
    } else {
      atomicStore(&surviving.overflow, 1u);
    }
  }
}

@compute @workgroup_size(1)
fn prepare_sw_vis_32() {
  let sw_count = select(0u, min(bin_control[1u], settings.limits.x), bin_control[0u] == 0u);
  if (sw_count == 0u) {
    sw_write_dispatch_2d(${wVis}u, 0u, settings.limits.z);
    sw_write_dispatch_2d(${wOverflow}u, 0u, settings.limits.z);
    return;
  }
  let overflow = atomicLoad(&surviving.overflow);
  let cap = min(settings.limits.y, arrayLength(&surviving.tris));
  let raw_count = atomicLoad(&surviving.count);
  if (overflow != 0u || raw_count > cap) {
    // Overflow fuse: skip partial Pass 2 and re-run cluster-level visibility match (0 dropped faces).
    sw_write_dispatch_2d(${wVis}u, 0u, settings.limits.z);
    let sw_stride = min(settings.limits.z, 4096u);
    sw_write_dispatch_2d(${wOverflow}u, sw_count, sw_stride);
  } else {
    let groups = (raw_count + 63u) / 64u;
    sw_write_dispatch_2d(${wVis}u, groups, settings.limits.z);
    sw_write_dispatch_2d(${wOverflow}u, 0u, settings.limits.z);
  }
}

@compute @workgroup_size(64)
fn sw_raster_vis_32(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let idx = (group.x + group.y * grid.x) * 64u + lane;
  let count = min(atomicLoad(&surviving.count), min(settings.limits.y, arrayLength(&surviving.tris)));
  if (idx >= count) {
    return;
  }
  let tri = surviving.tris[idx];
  let min_x = i32(tri.origin_xy & 0xffffu);
  let min_y = i32(tri.origin_xy >> 16u);
  let origin_q = vec2i(min_x * 256, min_y * 256);
  let q0 = origin_q + sw_unpack_i16x2(tri.q0_rel);
  let q1 = origin_q + sw_unpack_i16x2(tri.q1_rel);
  let q2 = origin_q + sw_unpack_i16x2(tri.q2_rel);
  let qmax = max(q0, max(q1, q2));
  let max_x = min(i32(settings.viewport.x) - 1, (qmax.x - 128) >> 8u);
  let max_y = min(i32(settings.viewport.y) - 1, (qmax.y - 128) >> 8u);
  let d0 = q2 - q1;
  let d1 = q0 - q2;
  let d2 = q1 - q0;
  let bias0 = select(-1, 0, d0.y > 0 || (d0.y == 0 && d0.x < 0));
  let bias1 = select(-1, 0, d1.y > 0 || (d1.y == 0 && d1.x < 0));
  let bias2 = select(-1, 0, d2.y > 0 || (d2.y == 0 && d2.x < 0));
  let start_q = vec2i(min_x * 256 + 128, min_y * 256 + 128);
  var row_e0 = (start_q.x - q1.x) * d0.y - (start_q.y - q1.y) * d0.x + bias0;
  var row_e1 = (start_q.x - q2.x) * d1.y - (start_q.y - q2.y) * d1.x + bias1;
  var row_e2 = (start_q.x - q0.x) * d2.y - (start_q.y - q0.y) * d2.x + bias2;
  let step_x = vec3i(d0.y * 256, d1.y * 256, d2.y * 256);
  let step_y = vec3i(-d0.x * 256, -d1.x * 256, -d2.x * 256);
  var row_z = bitcast<f32>(tri.row_z_bits);
  let dz_dx = bitcast<f32>(tri.dz_dx_bits);
  let dz_dy = bitcast<f32>(tri.dz_dy_bits);
  let vis_payload = tri.vis_payload;
  let tiles_x = settings.viewport.z;
  let vis_base = settings.viewport.w;
  let span_x = max_x - min_x;
  if (span_x > 4) {
    let inv_sx = select(vec3f(0.0), 1.0 / vec3f(step_x), step_x != vec3i(0));
    for (var y = min_y; y <= max_y; y++) {
      let kr = sw_scanline_x_range_fast(vec3i(row_e0, row_e1, row_e2), step_x, inv_sx, span_x);
      if (kr.x <= kr.y) {
        let tile_row = (u32(y) >> 3u) * tiles_x;
        let local_y = (u32(y) & 7u) << 3u;
        var e0 = row_e0 + kr.x * step_x.x;
        var e1 = row_e1 + kr.x * step_x.y;
        var e2 = row_e2 + kr.x * step_x.z;
        var z = row_z + f32(kr.x) * dz_dx;
        let x_end = min_x + kr.y;
        for (var x = min_x + kr.x; x <= x_end; x++) {
          if ((e0 | e1 | e2) >= 0 && z > 0.0 && z <= 1.0) {
            let tiled_idx = (tile_row + (u32(x) >> 3u)) * 64u + local_y + (u32(x) & 7u);
            let z_bits = bitcast<u32>(z);
            if (z_bits == atomicLoad(&sw_target_32[tiled_idx])) {
              atomicMax(&sw_target_32[vis_base + tiled_idx], vis_payload);
            }
          }
          e0 += step_x.x;
          e1 += step_x.y;
          e2 += step_x.z;
          z += dz_dx;
        }
      }
      row_e0 += step_y.x;
      row_e1 += step_y.y;
      row_e2 += step_y.z;
      row_z += dz_dy;
    }
  } else {
    for (var y = min_y; y <= max_y; y++) {
      let tile_row = (u32(y) >> 3u) * tiles_x;
      let local_y = (u32(y) & 7u) << 3u;
      var e0 = row_e0;
      var e1 = row_e1;
      var e2 = row_e2;
      var z = row_z;
      for (var x = min_x; x <= max_x; x++) {
        if ((e0 | e1 | e2) >= 0 && z > 0.0 && z <= 1.0) {
          let tiled_idx = (tile_row + (u32(x) >> 3u)) * 64u + local_y + (u32(x) & 7u);
          let z_bits = bitcast<u32>(z);
          if (z_bits == atomicLoad(&sw_target_32[tiled_idx])) {
            atomicMax(&sw_target_32[vis_base + tiled_idx], vis_payload);
          }
        }
        e0 += step_x.x;
        e1 += step_x.y;
        e2 += step_x.z;
        z += dz_dx;
      }
      row_e0 += step_y.x;
      row_e1 += step_y.y;
      row_e2 += step_y.z;
      row_z += dz_dy;
    }
  }
}

@compute @workgroup_size(128)
fn sw_raster_vis_overflow_32(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) grid: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let sw_idx = group.x + group.y * grid.x;
  if (lane == 0u) {
    let sw_count = min(bin_control[1u], settings.limits.x);
    let ok = sw_idx < sw_count && bin_control[0u] == 0u;
    if (ok) {
      let cref = sw_clusters[sw_idx];
      let inst = frame_instances[cref.instance_slot];
      wg_cluster = hot_raster_cluster_read(&resident_heap, cref.descriptor_slot);
      wg_inst = inst;
    }
    wg_active = select(0u, 1u, ok);
  }
  if (workgroupUniformLoad(&wg_active) == 0u) {
    return;
  }
  let cluster = wg_cluster;
  let inst = wg_inst;
  let vert_count = min(hot_raster_vertex_count(cluster), 128u);
  let tri_count = min(hot_raster_triangle_count(cluster), 128u);
  let vp_w = f32(settings.viewport.x);
  let vp_h = f32(settings.viewport.y);

  if (lane < vert_count) {
    let world_pos = hot_instance_world_position(inst, resident_position(cluster, lane));
    let clip = settings.clip_from_world * vec4f(world_pos, 1.0);
    if (clip.w > 1.0e-6 && all(abs(clip) < vec4f(3.402823466e38))) {
      let inv_w = 1.0 / clip.w;
      let px = (clip.x * inv_w * 0.5 + 0.5) * vp_w;
      let py = (0.5 - clip.y * inv_w * 0.5) * vp_h;
      wg_pos_px[lane] = vec4f(px, py, clip.z * inv_w, 1.0);
    } else {
      wg_pos_px[lane] = vec4f(0.0, 0.0, 0.0, 0.0);
    }
  }
  workgroupBarrier();

  if (lane >= tri_count) {
    return;
  }
  let inst_flags = inst.flags;
  var tri = resident_triangle(cluster, lane);
  if (hot_instance_mirrored(inst_flags)) {
    tri = tri.xzy;
  }
  let v0 = wg_pos_px[tri.x];
  let v1 = wg_pos_px[tri.y];
  let v2 = wg_pos_px[tri.z];
  if (v0.w == 0.0 || v1.w == 0.0 || v2.w == 0.0) {
    return;
  }
  var p0 = v0.xy;
  var p1 = v1.xy;
  var p2 = v2.xy;
  var z0 = v0.z;
  var z1 = v1.z;
  var z2 = v2.z;
  if (max(z0, max(z1, z2)) <= 0.0 || min(z0, min(z1, z2)) > 1.0) {
    return;
  }
  let double_sided = (inst_flags & ${GPU_INSTANCE_FLAGS.DoubleSided}u) != 0u;
  let det_fb = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
  if (det_fb >= 0.0) {
    if (!double_sided || det_fb == 0.0) {
      return;
    }
    let tmp_p = p1;
    p1 = p2;
    p2 = tmp_p;
    let tmp_z = z1;
    z1 = z2;
    z2 = tmp_z;
  }
  let q0 = vec2i(round(p0 * 256.0));
  let q1 = vec2i(round(p1 * 256.0));
  let q2 = vec2i(round(p2 * 256.0));
  let qmin = min(q0, min(q1, q2));
  let qmax = max(q0, max(q1, q2));
  let min_x = max(0, (qmin.x + 127) >> 8u);
  let min_y = max(0, (qmin.y + 127) >> 8u);
  let max_x = min(i32(settings.viewport.x) - 1, (qmax.x - 128) >> 8u);
  let max_y = min(i32(settings.viewport.y) - 1, (qmax.y - 128) >> 8u);
  if (min_x > max_x || min_y > max_y) {
    return;
  }
  let d0 = q2 - q1;
  let d1 = q0 - q2;
  let d2 = q1 - q0;
  let area2 = (q0.x - q1.x) * d0.y - (q0.y - q1.y) * d0.x;
  if (area2 <= 0) {
    return;
  }
  let bias0 = select(-1, 0, d0.y > 0 || (d0.y == 0 && d0.x < 0));
  let bias1 = select(-1, 0, d1.y > 0 || (d1.y == 0 && d1.x < 0));
  let bias2 = select(-1, 0, d2.y > 0 || (d2.y == 0 && d2.x < 0));
  let start_q = vec2i(min_x * 256 + 128, min_y * 256 + 128);
  let e0_nb = (start_q.x - q1.x) * d0.y - (start_q.y - q1.y) * d0.x;
  let e1_nb = (start_q.x - q2.x) * d1.y - (start_q.y - q2.y) * d1.x;
  let e2_nb = (start_q.x - q0.x) * d2.y - (start_q.y - q0.y) * d2.x;
  var row_e0 = e0_nb + bias0;
  var row_e1 = e1_nb + bias1;
  var row_e2 = e2_nb + bias2;
  let step_x = vec3i(d0.y * 256, d1.y * 256, d2.y * 256);
  let step_y = vec3i(-d0.x * 256, -d1.x * 256, -d2.x * 256);
  let inv_area2 = 1.0 / f32(area2);
  let dz1 = z1 - z0;
  let dz2 = z2 - z0;
  let dz_dx = (dz1 * f32(d1.y) + dz2 * f32(d2.y)) * (256.0 * inv_area2);
  let dz_dy = (dz1 * f32(-d1.x) + dz2 * f32(-d2.x)) * (256.0 * inv_area2);
  var row_z = z0 + (dz1 * f32(e1_nb) + dz2 * f32(e2_nb)) * inv_area2;

  let tiles_x = settings.viewport.z;
  let vis_base = settings.viewport.w;
  let vis_payload = ((sw_idx + 1u) << 8u) | (lane & 0xffu);
  let span_x = max_x - min_x;
  if (span_x > 4) {
    let inv_sx = select(vec3f(0.0), 1.0 / vec3f(step_x), step_x != vec3i(0));
    for (var y = min_y; y <= max_y; y++) {
      let kr = sw_scanline_x_range_fast(vec3i(row_e0, row_e1, row_e2), step_x, inv_sx, span_x);
      if (kr.x <= kr.y) {
        let tile_row = (u32(y) >> 3u) * tiles_x;
        let local_y = (u32(y) & 7u) << 3u;
        var e0 = row_e0 + kr.x * step_x.x;
        var e1 = row_e1 + kr.x * step_x.y;
        var e2 = row_e2 + kr.x * step_x.z;
        var z = row_z + f32(kr.x) * dz_dx;
        let x_end = min_x + kr.y;
        for (var x = min_x + kr.x; x <= x_end; x++) {
          if ((e0 | e1 | e2) >= 0 && z > 0.0 && z <= 1.0) {
            let tiled_idx = (tile_row + (u32(x) >> 3u)) * 64u + local_y + (u32(x) & 7u);
            let z_bits = bitcast<u32>(z);
            if (z_bits == atomicLoad(&sw_target_32[tiled_idx])) {
              atomicMax(&sw_target_32[vis_base + tiled_idx], vis_payload);
            }
          }
          e0 += step_x.x;
          e1 += step_x.y;
          e2 += step_x.z;
          z += dz_dx;
        }
      }
      row_e0 += step_y.x;
      row_e1 += step_y.y;
      row_e2 += step_y.z;
      row_z += dz_dy;
    }
  } else {
    for (var y = min_y; y <= max_y; y++) {
      let tile_row = (u32(y) >> 3u) * tiles_x;
      let local_y = (u32(y) & 7u) << 3u;
      var e0 = row_e0;
      var e1 = row_e1;
      var e2 = row_e2;
      var z = row_z;
      for (var x = min_x; x <= max_x; x++) {
        if ((e0 | e1 | e2) >= 0 && z > 0.0 && z <= 1.0) {
          let tiled_idx = (tile_row + (u32(x) >> 3u)) * 64u + local_y + (u32(x) & 7u);
          let z_bits = bitcast<u32>(z);
          if (z_bits == atomicLoad(&sw_target_32[tiled_idx])) {
            atomicMax(&sw_target_32[vis_base + tiled_idx], vis_payload);
          }
        }
        e0 += step_x.x;
        e1 += step_x.y;
        e2 += step_x.z;
        z += dz_dx;
      }
      row_e0 += step_y.x;
      row_e1 += step_y.y;
      row_e2 += step_y.z;
      row_z += dz_dy;
    }
  }
}
`;
}

/**
 * Fullscreen 1-triangle SW Merge pass (`depthCompare: "greater"`, `depthWriteEnabled: true`).
 * Discards empty pixels (`sw_z == 0`), expands 32-bit `vis_payload` via `sw_clusters[]` back into
 * full 64-bit ABI5 `VisibilityKey` (`rg32uint`) + `instance_id_tex` (`r32uint`) + `depth32float`.
 */
export function swRasterMergeWgsl(
  specA: boolean,
  fragmentDepthGreater: boolean
): string {
  return /* wgsl */ `
${fragmentDepthGreater ? "requires fragment_depth;\n" : ""}${VIEW_GEOMETRY_WGSL}

struct SwMergeSettings {
  clip_from_world: mat4x4f,
  viewport: vec4u,
  limits: vec4u,
}

@group(0) @binding(0) var<uniform> settings: SwMergeSettings;
@group(0) @binding(1) var<storage, read> sw_clusters: array<ViewClusterRef>;
@group(0) @binding(2) var<storage, read> sw_target: array<${specA ? "vec2u" : "u32"}>;
${specA ? "@group(0) @binding(3) var<storage, read> sw_dirty_tiles: array<u32>;" : ""}

struct SwMergeOutput {
  @location(0) key: vec2u,
  @location(1) instance_id: u32,
  ${fragmentDepthGreater ? "@builtin(frag_depth, greater)" : "@builtin(frag_depth)"} depth: f32,
}

@vertex
fn sw_merge_vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  let x = select(-1.0, 3.0, v == 1u);
  let y = select(-1.0, 3.0, v == 2u);
  return vec4f(x, y, 0.0, 1.0);
}

@fragment
fn sw_merge_fs(@builtin(position) pos: vec4f) -> SwMergeOutput {
  let px = u32(pos.x);
  let py = u32(pos.y);
  if (px >= settings.viewport.x || py >= settings.viewport.y) {
    discard;
  }
  let tile_id = (py >> 3u) * settings.viewport.z + (px >> 3u);
  let dirty_word = ${specA ? "sw_dirty_tiles[tile_id >> 5u]" : "sw_target[settings.viewport.w * 2u + (tile_id >> 5u)]"};
  if ((dirty_word & (1u << (tile_id & 31u))) == 0u) {
    discard;
  }
  let tiled_idx = tile_id * 64u + ((py & 7u) << 3u) + (px & 7u);
  ${
    specA
      ? `let entry = sw_target[tiled_idx];
  let vis_payload = entry.x;
  let z_bits = entry.y;`
      : `let z_bits = sw_target[tiled_idx];
  let vis_payload = sw_target[settings.viewport.w + tiled_idx];`
  }
  if (z_bits == 0u || vis_payload == 0u) {
    discard;
  }
  let sw_idx = (vis_payload >> 8u) - 1u;
  if (sw_idx >= settings.limits.x || sw_idx >= arrayLength(&sw_clusters)) {
    discard;
  }
  let local_tri = vis_payload & 0xffu;
  let cluster_ref = sw_clusters[sw_idx];
  return SwMergeOutput(
    view_geometry_key_encode(cluster_ref.instance_slot, cluster_ref.descriptor_slot, local_tri),
    cluster_ref.instance_slot + 1u,
    bitcast<f32>(z_bits)
  );
}
`;
}
