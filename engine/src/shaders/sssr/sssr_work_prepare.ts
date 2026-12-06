import { SSSR_FRAME_WGSL } from "./sssr_common.js";
import { SSSR_RECEIVER_WGSL, SSSR_WORK_SURFACE_WGSL } from "../../render/reflections/SssrAbi.js";

// Full precision reverse-Z and exact 128-bit identity; guides retain Native half precision.
export const SSSR_WORK_PREPARE_WGSL = /* wgsl */ `
${SSSR_FRAME_WGSL}
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> receivers: array<u32>;
@group(0) @binding(2) var depth: texture_depth_2d;
${SSSR_WORK_SURFACE_WGSL}
@group(0) @binding(3) var identity: texture_2d<u32>;
@group(0) @binding(4) var<storage, read_write> output_surface: array<SssrWorkSurface>;
${SSSR_RECEIVER_WGSL}
@group(0) @binding(5) var<storage, read_write> rays: array<vec2u>;
@group(0) @binding(6) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(7) var raw: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var ray_length: texture_storage_2d<r32float, write>;
@group(0) @binding(9) var<storage, read_write> debug_values: array<f32>;
@group(0) @binding(10) var history_signal: texture_storage_2d<rgba16float, write>;
@group(0) @binding(11) var history_statistics: texture_storage_2d<rgba16float, write>;
@group(0) @binding(12) var<storage, read_write> active_tiles: array<u32>;
@group(0) @binding(13) var<storage, read_write> union_tile_bits: array<atomic<u32>>;
var<workgroup> prefix: array<u32, 64>;
var<workgroup> ray_base: u32;
struct SssrCandidate {
  base: vec4f,
  identity: vec4u,
}
fn candidate_demand(index: u32, flags: u32) -> bool {
  return (flags & 1u) != 0u &&
    (((flags & 2u) != 0u && sssr_receiver_alpha(index, 0u) < frame.settings.x) ||
     ((flags & 4u) != 0u && frame.physical.z > 1.0 && sssr_receiver_alpha(index, 1u) < frame.settings.x));
}
fn prepare_surface(coordinate: vec2u) -> SssrWorkSurface {
  let first = coordinate * frame.work.z;
  let count = frame.work.z * frame.work.z;
  var selected = first;
  var nearest = -1.0;
  var demanded = 0u;
  var low_depths = vec4f(0.0);
  for (var candidate_index = 0u; candidate_index < count; candidate_index++) {
    let pixel = first + vec2u(candidate_index % frame.work.z, candidate_index / frame.work.z);
    if (any(pixel >= frame.dimensions.xy)) {
      continue;
    }
    let index = pixel.y * frame.dimensions.x + pixel.x;
    if (candidate_demand(index, sssr_receiver_flags(index)) && textureLoad(identity, vec2i(pixel), 0).x < 0xfffffffdu) {
      let z = textureLoad(depth, vec2i(pixel), 0);
      if (frame.work.z == 2u) {
        low_depths[candidate_index] = z;
      }
      if (z > 0.0) {
        demanded |= 1u << candidate_index;
        if (z > nearest) {
          nearest = z;
          selected = pixel;
        }
      }
    }
  }
  let invalid = vec2u(0u, pack2x16float(vec2f(0.0, -1.0)));
  if (demanded == 0u) {
    return SssrWorkSurface(first.y * frame.dimensions.x + first.x, 0.0, invalid, invalid);
  }
  if (frame.work.z == 2u && countOneBits(demanded) > 1u) {
    var best_support = 0u;
    nearest = -1.0;
    var candidates: array<SssrCandidate, 4>;
    for (var candidate_index = 0u; candidate_index < 4u; candidate_index++) {
      let pixel = first + vec2u(candidate_index % 2u, candidate_index / 2u);
      if (all(pixel < frame.dimensions.xy)) {
        let index = pixel.y * frame.dimensions.x + pixel.x;
        candidates[candidate_index] = SssrCandidate(sssr_receiver_guide(index, 0u), textureLoad(identity, vec2i(pixel), 0));
      }
    }
    for (var index = 0u; index < 4u; index++) {
      if ((demanded & (1u << index)) == 0u) {
        continue;
      }
      let receiver = candidates[index];
      var support = 0u;
      for (var other = 0u; other < 4u; other++) {
        if (any(first + vec2u(other % 2u, other / 2u) >= frame.dimensions.xy)) {
          continue;
        }
        let candidate = candidates[other];
        if (all(candidate.identity == receiver.identity) && dot(receiver.base.xyz, candidate.base.xyz) > 0.9) {
          support++;
        }
      }
      if (support > best_support || (support == best_support && low_depths[index] > nearest)) {
        selected = first + vec2u(index % 2u, index / 2u);
        nearest = low_depths[index];
        best_support = support;
      }
    }
  }
  let index = selected.y * frame.dimensions.x + selected.x;
  let flags = sssr_receiver_flags(index);
  var base = invalid;
  var coat = invalid;
  if ((flags & 3u) == 3u) {
    let guide = sssr_receiver_guide(index, 0u);
    if (guide.w < frame.settings.x) {
      base = vec2u(pack2x16float(guide.xy), pack2x16float(guide.zw));
    }
  }
  if ((flags & 5u) == 5u && frame.physical.z == 2.0) {
    let guide = sssr_receiver_guide(index, 1u);
    if (guide.w < frame.settings.x) {
      coat = vec2u(pack2x16float(guide.xy), pack2x16float(guide.zw));
    }
  }
  return SssrWorkSurface(index, nearest, base, coat);
}
@compute @workgroup_size(8, 8)
fn main(
  @builtin(global_invocation_id) id: vec3u,
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let valid = all(id.xy < frame.work.xy);
  let index = id.y * frame.work.x + id.x;
  var eligible = false;
  var coat_eligible = false;
  if (valid) {
    let surface = prepare_surface(id.xy);
    output_surface[index] = surface;
    eligible = unpack2x16float(surface.base.y).y >= 0.0;
    coat_eligible = unpack2x16float(surface.coat.y).y >= 0.0;
    if (!eligible) {
      textureStore(raw, vec2i(id.xy), vec4f(0.0));
      textureStore(ray_length, vec2i(id.xy), vec4f(-1.0));
      textureStore(history_signal, vec2i(id.xy), vec4f(0.0));
      textureStore(history_statistics, vec2i(id.xy), vec4f(0.0));
    }
    if (frame.capacity.w == frame.dimensions.w) {
      if (frame.state.w == 5u) { debug_values[index] = -2.0; }
      if (frame.state.w == 3u) { debug_values[index] = select(0.0, 1.0, eligible); }
      if (frame.state.w == 4u && !eligible) { debug_values[index] = 1.0; }
    }
  }
  prefix[lane] = select(0u, 1u, eligible) | select(0u, 128u, coat_eligible);
  workgroupBarrier();
  for (var offset = 1u; offset < 64u; offset *= 2u) {
    var previous = 0u;
    if (lane >= offset) { previous = prefix[lane - offset]; }
    workgroupBarrier();
    prefix[lane] += previous;
    workgroupBarrier();
  }
  if (lane == 0u) {
    let base_count = prefix[63] & 127u;
    let coat_count = prefix[63] >> 7u;
    let packed_tile = (group.x & 0xffffu) | (group.y << 16u);
    if (base_count > 0u) {
      ray_base = atomicAdd(&counts[0], base_count);
      let tile_slot = atomicAdd(&counts[1], 1u);
      active_tiles[tile_slot] = packed_tile;
    }
    if (coat_count > 0u) {
      atomicAdd(&counts[2], coat_count);
    }
    if (base_count > 0u || coat_count > 0u) {
      atomicAdd(&counts[3], 1u);
      let tiles_x = (frame.work.x + 7u) / 8u;
      let tile_flat = group.y * tiles_x + group.x;
      atomicOr(&union_tile_bits[tile_flat >> 5u], 1u << (tile_flat & 31u));
    }
  }
  workgroupBarrier();
  if (eligible) {
    rays[ray_base + (prefix[lane] & 127u) - 1u] = vec2u(index, 0u);
  }
}
`;
