import { SSSR_FRAME_WGSL } from "./sssr_common.js";
import { SSSR_RECEIVER_WGSL, SSSR_WORK_SURFACE_WGSL } from "../render/reflections/SssrAbi.js";

// Full precision reverse-Z and exact 128-bit identity; guides retain Native half precision.
export const SSSR_WORK_PREPARE_WGSL = /* wgsl */ `
${SSSR_FRAME_WGSL}
@group(0) @binding(0) var<uniform> frame: SssrFrame;
@group(0) @binding(1) var<storage, read> receivers: array<u32>;
@group(0) @binding(2) var depth: texture_2d<f32>;
${SSSR_WORK_SURFACE_WGSL}
@group(0) @binding(3) var identity: texture_2d<u32>;
@group(0) @binding(4) var<storage, read_write> output_surface: array<SssrWorkSurface>;
${SSSR_RECEIVER_WGSL}
@group(0) @binding(5) var<storage, read_write> rays: array<vec2u>;
@group(0) @binding(6) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(7) var raw: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var ray_length: texture_storage_2d<r32float, write>;
@group(0) @binding(9) var<storage, read_write> debug_values: array<f32>;
var<workgroup> prefix: array<u32, 64>;
var<workgroup> ray_base: u32;
struct SssrCandidate {
  base: vec4f,
  identity: vec4u,
  depth: f32,
  coat_alpha: f32,
  flags: u32,
  valid: bool,
}
fn prepare_surface(coordinate: vec2u) -> SssrWorkSurface {
  let first = coordinate * frame.work.z;
  var candidates: array<SssrCandidate, 4>;
  for (var candidate_index = 0u; candidate_index < frame.work.z * frame.work.z; candidate_index++) {
    let pixel = first + vec2u(candidate_index % frame.work.z, candidate_index / frame.work.z);
    if (all(pixel < frame.dimensions.xy)) {
      let index = pixel.y * frame.dimensions.x + pixel.x;
      let base = sssr_receiver_guide(index, 0u);
      var coat_alpha = 1.0;
      if (frame.physical.z > 1.0) {
        coat_alpha = sssr_receiver_guide(index, 1u).w;
      }
      candidates[candidate_index] = SssrCandidate(base,
        textureLoad(identity, vec2i(pixel), 0), textureLoad(depth, vec2i(pixel), 0).x,
        coat_alpha, sssr_receiver_flags(index), true);
    }
  }
  var selected = first;
  var nearest = -1.0;
  var selected_eligible = false;
  var selected_support = 0u;
  // Select a real surface, never average across identities/depth layers. Equal
  // depths select the first sample deterministically (no phase cycling).
  for (var y = 0u; y < frame.work.z; y++) {
    for (var x = 0u; x < frame.work.z; x++) {
      let pixel = first + vec2u(x, y);
      if (any(pixel >= frame.dimensions.xy)) {
        continue;
      }
      let receiver = candidates[y * frame.work.z + x];
      let z = receiver.depth;
      let demand = z > 0.0 && (receiver.flags & 1u) != 0u &&
        (((receiver.flags & 2u) != 0u && receiver.base.w < frame.settings.x) ||
         ((receiver.flags & 4u) != 0u && receiver.coat_alpha < frame.settings.x));
      var support = 0u;
      let current_identity = receiver.identity;
      for (var candidate_y = 0u; candidate_y < frame.work.z; candidate_y++) {
        for (var candidate_x = 0u; candidate_x < frame.work.z; candidate_x++) {
          let candidate_pixel = first + vec2u(candidate_x, candidate_y);
          if (any(candidate_pixel >= frame.dimensions.xy)) {
            continue;
          }
          let candidate = candidates[candidate_y * frame.work.z + candidate_x];
          let matching_normal = dot(receiver.base.xyz, candidate.base.xyz) > 0.9;
          if (all(candidate.identity == current_identity) && matching_normal) {
            support++;
          }
        }
      }
      if ((demand && !selected_eligible) || (demand == selected_eligible &&
          (support > selected_support || (support == selected_support && z > nearest)))) {
        selected = pixel;
        nearest = z;
        selected_eligible = demand;
        selected_support = support;
      }
    }
  }
  let index = selected.y * frame.dimensions.x + selected.x;
  let receiver = sssr_receiver(index);
  let flags = u32(receiver.baseline.w);
  var base = receiver.base;
  var coat = receiver.coat;
  if (nearest <= 0.0 || (flags & 3u) != 3u || base.w >= frame.settings.x) {
    base = vec4f(0.0, 0.0, 0.0, -1.0);
  }
  if (nearest <= 0.0 || (flags & 5u) != 5u || coat.w >= frame.settings.x || frame.physical.z < 2.0) {
    coat = vec4f(0.0, 0.0, 0.0, -1.0);
  }
  return SssrWorkSurface(index, max(nearest, 0.0),
    vec2u(pack2x16float(base.xy), pack2x16float(base.zw)),
    vec2u(pack2x16float(coat.xy), pack2x16float(coat.zw)));
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  let valid = all(id.xy < frame.work.xy);
  let index = id.y * frame.work.x + id.x;
  var eligible = false;
  if (valid) {
    let surface = prepare_surface(id.xy);
    output_surface[index] = surface;
    eligible = unpack2x16float(surface.base.y).y >= 0.0;
    textureStore(raw, vec2i(id.xy), vec4f(0.0));
    textureStore(ray_length, vec2i(id.xy), vec4f(-1.0));
    if (frame.capacity.w == frame.dimensions.w) {
      if (frame.state.w == 5u) { debug_values[index] = -2.0; }
      if (frame.state.w == 3u) { debug_values[index] = select(0.0, 1.0, eligible); }
    }
  }
  prefix[lane] = select(0u, 1u, eligible);
  workgroupBarrier();
  for (var offset = 1u; offset < 64u; offset *= 2u) {
    var previous = 0u;
    if (lane >= offset) { previous = prefix[lane - offset]; }
    workgroupBarrier();
    prefix[lane] += previous;
    workgroupBarrier();
  }
  if (lane == 0u) {
    ray_base = atomicAdd(&counts[0], prefix[63]);
    if (prefix[63] > 0u) { atomicAdd(&counts[1], 1u); }
  }
  workgroupBarrier();
  if (eligible) { rays[ray_base + prefix[lane] - 1u] = vec2u(index, 0u); }
}
`;
