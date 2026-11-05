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
fn eligible(receiver: SssrReceiver) -> bool {
  let flags = u32(receiver.baseline.w);
  return (flags & 1u) != 0u && (((flags & 2u) != 0u && receiver.base.w < frame.settings.x) ||
    ((flags & 4u) != 0u && receiver.coat.w < frame.settings.x));
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= frame.work.xy)) {
    return;
  }
  let first = id.xy * frame.work.z;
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
      let z = textureLoad(depth, vec2i(pixel), 0).x;
      let receiver = sssr_receiver(pixel.y * frame.dimensions.x + pixel.x);
      let demand = z > 0.0 && eligible(receiver);
      var support = 0u;
      let current_identity = textureLoad(identity, vec2i(pixel), 0);
      for (var candidate_y = 0u; candidate_y < frame.work.z; candidate_y++) {
        for (var candidate_x = 0u; candidate_x < frame.work.z; candidate_x++) {
          let candidate_pixel = first + vec2u(candidate_x, candidate_y);
          if (any(candidate_pixel >= frame.dimensions.xy)) {
            continue;
          }
          let candidate = sssr_receiver(candidate_pixel.y * frame.dimensions.x + candidate_pixel.x);
          let matching_normal = dot(receiver.base.xyz, candidate.base.xyz) > 0.9;
          if (all(textureLoad(identity, vec2i(candidate_pixel), 0) == current_identity) && matching_normal) {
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
  output_surface[id.y * frame.work.x + id.x] = SssrWorkSurface(index, max(nearest, 0.0),
    vec2u(pack2x16float(base.xy), pack2x16float(base.zw)),
    vec2u(pack2x16float(coat.xy), pack2x16float(coat.zw)));
}
`;
