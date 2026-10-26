/**
 * Scalar XeGTAO_Denoise / XeGTAO_Output port, GameTechDev/XeGTAO
 * a5b1686c7ea37788eeb3576b5be47f7c03db532c (MIT).
 * Donor two-pixel lanes and seven point-clamped gathers. 8x8 workgroups cover
 * 16x8 output pixels. Sampled r8 inputs, write-only r8 output; no barriers.
 */
import {
  XE_GTAO_OCCLUSION_TERM_SCALE,
  XE_GTAO_PREP_UNIFORM_WGSL,
} from "../render/ao/XeGtaoPreparationAbi.js";

export function xeGtaoDenoiseWgsl(finalApply: boolean, beta: number): string {
  if (!Number.isFinite(beta) || beta <= 0) throw new RangeError("XeGTAO denoise beta must be positive");
  return /* wgsl */ `
${XE_GTAO_PREP_UNIFORM_WGSL}
const XE_BLUR_AMOUNT: f32 = ${finalApply ? beta : beta / 5};
const XE_FINAL_SCALE: f32 = ${finalApply ? XE_GTAO_OCCLUSION_TERM_SCALE : 1};
@group(0) @binding(1) var source_ao: texture_2d<f32>;
@group(0) @binding(2) var source_edges: texture_2d<f32>;
@group(0) @binding(3) var output_ao: texture_storage_2d<r8unorm, write>;
@group(0) @binding(4) var point_clamp: sampler;

fn xe_byte(value: f32) -> u32 {
  return u32(round(clamp(value, 0.0, 1.0) * 255.0));
}
fn xe_decode_visibility(values: vec4f) -> vec4f {
  return round(values * 255.0) / 255.0;
}
fn xe_unpack_edges(value: f32) -> vec4f {
  let packed = xe_byte(value);
  return vec4f(f32((packed >> 6u) & 3u), f32((packed >> 4u) & 3u),
    f32((packed >> 2u) & 3u), f32(packed & 3u)) / 3.0;
}
@compute @workgroup_size(8, 8)
fn denoise(@builtin(global_invocation_id) id: vec3u) {
  let base = vec2u(id.x * 2u, id.y);
  if (any(base >= vec2u(xe.viewport.xy))) { return; }
  // Gather order is bottom-left, bottom-right, top-right, top-left, as in HLSL.
  let gather_center = vec2f(base) * xe.viewport.zw;
  let edges_q0 = textureGather(0, source_edges, point_clamp, gather_center, vec2i(0, 0));
  let edges_q1 = textureGather(0, source_edges, point_clamp, gather_center, vec2i(2, 0));
  let edges_q2 = textureGather(0, source_edges, point_clamp, gather_center, vec2i(1, 2));
  let vis_q0 = xe_decode_visibility(textureGather(0, source_ao, point_clamp, gather_center, vec2i(0, 0)));
  let vis_q1 = xe_decode_visibility(textureGather(0, source_ao, point_clamp, gather_center, vec2i(2, 0)));
  let vis_q2 = xe_decode_visibility(textureGather(0, source_ao, point_clamp, gather_center, vec2i(0, 2)));
  let vis_q3 = xe_decode_visibility(textureGather(0, source_ao, point_clamp, gather_center, vec2i(2, 2)));
  for (var side = 0u; side < 2u; side++) {
    let p = base + vec2u(side, 0u);
    if (p.x >= u32(xe.viewport.x)) { break; }
    let right_side = side == 1u;
    let edges_l = xe_unpack_edges(select(edges_q0.x, edges_q0.y, right_side));
    let edges_r = xe_unpack_edges(select(edges_q1.x, edges_q1.y, right_side));
    let edges_t = xe_unpack_edges(select(edges_q0.z, edges_q1.w, right_side));
    let edges_b = xe_unpack_edges(select(edges_q2.w, edges_q2.z, right_side));
    // The donor enforces symmetric cardinal edges, then allows a small leak
    // only at pixels with three or four blocked sides.
    var edges = xe_unpack_edges(select(edges_q0.y, edges_q1.x, right_side)) *
      vec4f(edges_l.y, edges_r.x, edges_t.w, edges_b.z);
    let edginess = clamp(1.5 - dot(edges, vec4f(1.0)), 0.0, 1.0) / 1.5 * 0.5;
    edges = clamp(edges + vec4f(edginess), vec4f(0.0), vec4f(1.0));
    let diagonal = 0.85 * 0.5;
    let weight_tl = diagonal * (edges.x * edges_l.z + edges.z * edges_t.x);
    let weight_tr = diagonal * (edges.z * edges_t.y + edges.y * edges_r.z);
    let weight_bl = diagonal * (edges.w * edges_b.x + edges.x * edges_l.w);
    let weight_br = diagonal * (edges.y * edges_r.w + edges.w * edges_b.y);
    // Preserve the donor's cardinal then diagonal accumulation order.
    var sum_weight = XE_BLUR_AMOUNT;
    var sum = select(vis_q0.y, vis_q1.x, right_side) * sum_weight;
    sum += select(vis_q0.x, vis_q0.y, right_side) * edges.x;
    sum_weight += edges.x;
    sum += select(vis_q1.x, vis_q1.y, right_side) * edges.y;
    sum_weight += edges.y;
    sum += select(vis_q0.z, vis_q1.w, right_side) * edges.z;
    sum_weight += edges.z;
    sum += select(vis_q2.z, vis_q3.w, right_side) * edges.w;
    sum_weight += edges.w;
    sum += select(vis_q0.w, vis_q0.z, right_side) * weight_tl;
    sum_weight += weight_tl;
    sum += select(vis_q1.w, vis_q1.z, right_side) * weight_tr;
    sum_weight += weight_tr;
    sum += select(vis_q2.w, vis_q2.z, right_side) * weight_bl;
    sum_weight += weight_bl;
    sum += select(vis_q3.w, vis_q3.z, right_side) * weight_br;
    sum_weight += weight_br;
    // XeGTAO_Output quantizes after filtering, not before the final 1.5 scale.
    let result = floor(clamp(sum / sum_weight * XE_FINAL_SCALE, 0.0, 1.0) * 255.0 + 0.5) / 255.0;
    ${finalApply ? `// Artistic strength follows the complete quantized donor output.
    let effective = 1.0 - xe.output_control.x * (1.0 - result);
    let output_value = floor(clamp(effective, 0.0, 1.0) * 255.0 + 0.5) / 255.0;` : "let output_value = result;"}
    textureStore(output_ao, vec2i(p), vec4f(output_value, 0.0, 0.0, 0.0));
  }
}
`;
}

/** Four consecutive raster pixels per word, including words spanning rows. */
export const XE_GTAO_PACK_WGSL = /* wgsl */ `
${XE_GTAO_PREP_UNIFORM_WGSL}
@group(0) @binding(1) var final_ao: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> packed_ao: array<u32>;
@compute @workgroup_size(64)
fn pack(@builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32,
  @builtin(num_workgroups) groups: vec3u) {
  let width = u32(xe.viewport.x);
  let pixels = width * u32(xe.viewport.y);
  let word = (group.y * groups.x + group.x) * 64u + lane;
  if (word >= (pixels + 3u) / 4u) { return; }
  var bits = 0u;
  for (var byte = 0u; byte < 4u; byte++) {
    let index = word * 4u + byte;
    var visibility = 255u;
    if (index < pixels) {
      let value = textureLoad(final_ao,
        vec2i(i32(index % width), i32(index / width)), 0).x;
      visibility = u32(round(clamp(value, 0.0, 1.0) * 255.0));
    }
    bits |= visibility << (byte * 8u);
  }
  packed_ao[word] = bits;
}
`;
