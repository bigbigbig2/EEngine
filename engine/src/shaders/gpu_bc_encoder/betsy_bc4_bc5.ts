/**
 * Faithful WGSL port of Godot Betsy `bin/Data/bc4.glsl`
 * Upstream: https://github.com/darksylinc/betsy @ cc723dcae9a6783ae572f64d12a90d60ef8d631a (MIT)
 * Original BC4 index determination by Fabian "ryg" Giesen / stb_dxt (MIT / Public Domain),
 * compute shader architecture by Matias N. Goldberg (MIT).
 *
 * Workgroup layout: @workgroup_size(4, 4, 4) = 64 threads = 16 4x4 BC blocks (4 threads/block).
 * Dispatch: (1, ceil(blocksX / 4), ceil(blocksY / 4)).
 */

/** Shared MIT Godot Betsy / Fabian Giesen BC4 optimal 3-bit index & endpoint packer (atomic-free). */
export const BETSY_BC4_PACK_HELPERS_WGSL = /* wgsl */ `
fn betsy_pack_bc4_indices(
  src_pixel: vec4<f32>,
  min_val: f32,
  max_val: f32,
  block_thread_id: u32
) -> vec2<u32> {
  // Given max_val / min_val, these indices are optimal:
  // http://fgiesen.wordpress.com/2009/12/15/dxt5-alpha-block-index-determination/
  let dist = max_val - min_val;
  let dist4 = dist * 4.0;
  let dist2 = dist * 2.0;
  var bias = select(trunc(dist * 0.5) + 2.0, dist - 1.0, dist < 8.0);
  bias -= min_val * 7.0;

  var mask0 = 0u;
  var mask1 = 0u;

  for (var i = 0u; i < 4u; i++) {
    var a = src_pixel[i] * 7.0 + bias;
    var ind = 0i;

    if (a >= dist4) {
      ind = 4i;
      a -= dist4;
    }
    if (a >= dist2) {
      ind += 2i;
      a -= dist2;
    }
    if (a >= dist) {
      ind += 1i;
    }

    // Turn linear scale into DXT/BC4 index (0 = max, 1 = min, 2..7 = interpolated).
    ind = (-ind) & 7i;
    ind ^= select(0i, 1i, 2i > ind);

    let bits = 16u + ((block_thread_id << 2u) + i) * 3u;
    let uind = u32(ind);
    if (bits < 32u) {
      mask0 |= uind << bits;
      if (bits + 3u > 32u) {
        mask1 |= uind >> (32u - bits);
      }
    } else {
      mask1 |= uind << (bits - 32u);
    }
  }

  return vec2<u32>(mask0, mask1);
}

fn betsy_pack_endpoints_unorm8(max_val: f32, min_val: f32) -> u32 {
  let hi = u32(clamp(round(max_val), 0.0, 255.0));
  let lo = u32(clamp(round(min_val), 0.0, 255.0));
  return (hi & 255u) | ((lo & 255u) << 8u);
}
`;

const BETSY_BC4_BC5_COMMON = /* wgsl */ `
struct Bc45Params {
  src_offset_x: u32,
  src_offset_y: u32,
  width: u32,
  height: u32,
  blocks_x: u32,
  blocks_y: u32,
  dst_row_stride_u32: u32,
  channel_index: u32,
};

@group(0) @binding(0) var src_tex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> dst_blocks: array<u32>;
@group(0) @binding(2) var<uniform> params: Bc45Params;

${BETSY_BC4_PACK_HELPERS_WGSL}
`;

export const BETSY_BC4_WGSL = /* wgsl */ `
${BETSY_BC4_BC5_COMMON}

var<workgroup> g_min_max: array<vec2<f32>, 64>;
var<workgroup> g_mask_x: array<atomic<u32>, 16>;
var<workgroup> g_mask_y: array<atomic<u32>, 16>;

@compute @workgroup_size(4, 4, 4)
fn encode_bc4(
  @builtin(local_invocation_id) local_id: vec3<u32>,
  @builtin(global_invocation_id) global_id: vec3<u32>
) {
  let block_thread_id = local_id.x;
  let block_xy = global_id.yz;
  let pixels_base = block_xy << vec2<u32>(2u);
  let max_x = params.src_offset_x + params.width - 1u;
  let max_y = params.src_offset_y + params.height - 1u;

  var src_pixel = vec4<f32>(0.0);
  for (var i = 0u; i < 4u; i++) {
    let px = min(params.src_offset_x + pixels_base.x + i, max_x);
    let py = min(params.src_offset_y + pixels_base.y + block_thread_id, max_y);
    let value = textureLoad(src_tex, vec2<i32>(i32(px), i32(py)), 0);
    var ch = value.x;
    if (params.channel_index == 1u) {
      ch = value.y;
    } else if (params.channel_index == 2u) {
      ch = value.z;
    } else if (params.channel_index == 3u) {
      ch = value.w;
    }
    src_pixel[i] = round(clamp(ch, 0.0, 1.0) * 255.0);
  }

  var min_val = min(min(src_pixel.x, src_pixel.y), min(src_pixel.z, src_pixel.w));
  var max_val = max(max(src_pixel.x, src_pixel.y), max(src_pixel.z, src_pixel.w));

  let min_max_base = (local_id.z << 4u) + (local_id.y << 2u);
  let mask_base = (local_id.z << 2u) + local_id.y;

  g_min_max[min_max_base + block_thread_id] = vec2<f32>(min_val, max_val);
  if (block_thread_id == 0u) {
    atomicStore(&g_mask_x[mask_base], 0u);
    atomicStore(&g_mask_y[mask_base], 0u);
  }

  workgroupBarrier();

  for (var i = 0u; i < 4u; i++) {
    let mm = g_min_max[min_max_base + i];
    min_val = min(mm.x, min_val);
    max_val = max(mm.y, max_val);
  }

  let masks = betsy_pack_bc4_indices(src_pixel, min_val, max_val, block_thread_id);
  if (masks.x != 0u) {
    atomicOr(&g_mask_x[mask_base], masks.x);
  }
  if (masks.y != 0u) {
    atomicOr(&g_mask_y[mask_base], masks.y);
  }

  workgroupBarrier();

  if (block_thread_id == 0u && block_xy.x < params.blocks_x && block_xy.y < params.blocks_y) {
    let out0 = betsy_pack_endpoints_unorm8(max_val, min_val) | atomicLoad(&g_mask_x[mask_base]);
    let out1 = atomicLoad(&g_mask_y[mask_base]);
    let dst = block_xy.y * params.dst_row_stride_u32 + block_xy.x * 2u;
    dst_blocks[dst] = out0;
    dst_blocks[dst + 1u] = out1;
  }
}
`;

export const BETSY_BC5_WGSL = /* wgsl */ `
${BETSY_BC4_BC5_COMMON}

var<workgroup> g_min_max_r: array<vec2<f32>, 64>;
var<workgroup> g_min_max_g: array<vec2<f32>, 64>;
var<workgroup> g_mask_r_x: array<atomic<u32>, 16>;
var<workgroup> g_mask_r_y: array<atomic<u32>, 16>;
var<workgroup> g_mask_g_x: array<atomic<u32>, 16>;
var<workgroup> g_mask_g_y: array<atomic<u32>, 16>;

@compute @workgroup_size(4, 4, 4)
fn encode_bc5(
  @builtin(local_invocation_id) local_id: vec3<u32>,
  @builtin(global_invocation_id) global_id: vec3<u32>
) {
  let block_thread_id = local_id.x;
  let block_xy = global_id.yz;
  let pixels_base = block_xy << vec2<u32>(2u);
  let max_x = params.src_offset_x + params.width - 1u;
  let max_y = params.src_offset_y + params.height - 1u;

  var src_r = vec4<f32>(0.0);
  var src_g = vec4<f32>(0.0);
  for (var i = 0u; i < 4u; i++) {
    let px = min(params.src_offset_x + pixels_base.x + i, max_x);
    let py = min(params.src_offset_y + pixels_base.y + block_thread_id, max_y);
    let value = textureLoad(src_tex, vec2<i32>(i32(px), i32(py)), 0);
    src_r[i] = round(clamp(value.x, 0.0, 1.0) * 255.0);
    src_g[i] = round(clamp(value.y, 0.0, 1.0) * 255.0);
  }

  var min_r = min(min(src_r.x, src_r.y), min(src_r.z, src_r.w));
  var max_r = max(max(src_r.x, src_r.y), max(src_r.z, src_r.w));
  var min_g = min(min(src_g.x, src_g.y), min(src_g.z, src_g.w));
  var max_g = max(max(src_g.x, src_g.y), max(src_g.z, src_g.w));

  let min_max_base = (local_id.z << 4u) + (local_id.y << 2u);
  let mask_base = (local_id.z << 2u) + local_id.y;

  g_min_max_r[min_max_base + block_thread_id] = vec2<f32>(min_r, max_r);
  g_min_max_g[min_max_base + block_thread_id] = vec2<f32>(min_g, max_g);
  if (block_thread_id == 0u) {
    atomicStore(&g_mask_r_x[mask_base], 0u);
    atomicStore(&g_mask_r_y[mask_base], 0u);
    atomicStore(&g_mask_g_x[mask_base], 0u);
    atomicStore(&g_mask_g_y[mask_base], 0u);
  }

  workgroupBarrier();

  for (var i = 0u; i < 4u; i++) {
    let mm_r = g_min_max_r[min_max_base + i];
    min_r = min(mm_r.x, min_r);
    max_r = max(mm_r.y, max_r);
    let mm_g = g_min_max_g[min_max_base + i];
    min_g = min(mm_g.x, min_g);
    max_g = max(mm_g.y, max_g);
  }

  let masks_r = betsy_pack_bc4_indices(src_r, min_r, max_r, block_thread_id);
  if (masks_r.x != 0u) {
    atomicOr(&g_mask_r_x[mask_base], masks_r.x);
  }
  if (masks_r.y != 0u) {
    atomicOr(&g_mask_r_y[mask_base], masks_r.y);
  }

  let masks_g = betsy_pack_bc4_indices(src_g, min_g, max_g, block_thread_id);
  if (masks_g.x != 0u) {
    atomicOr(&g_mask_g_x[mask_base], masks_g.x);
  }
  if (masks_g.y != 0u) {
    atomicOr(&g_mask_g_y[mask_base], masks_g.y);
  }

  workgroupBarrier();

  if (block_thread_id == 0u && block_xy.x < params.blocks_x && block_xy.y < params.blocks_y) {
    let r0 = betsy_pack_endpoints_unorm8(max_r, min_r) | atomicLoad(&g_mask_r_x[mask_base]);
    let r1 = atomicLoad(&g_mask_r_y[mask_base]);
    let g0 = betsy_pack_endpoints_unorm8(max_g, min_g) | atomicLoad(&g_mask_g_x[mask_base]);
    let g1 = atomicLoad(&g_mask_g_y[mask_base]);
    let dst = block_xy.y * params.dst_row_stride_u32 + block_xy.x * 4u;
    dst_blocks[dst] = r0;
    dst_blocks[dst + 1u] = r1;
    dst_blocks[dst + 2u] = g0;
    dst_blocks[dst + 3u] = g1;
  }
}
`;
