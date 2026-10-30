/**
 * Directional XeGTAO_Denoise / XeGTAO_Output port, GameTechDev/XeGTAO
 * a5b1686c7ea37788eeb3576b5be47f7c03db532c (MIT).
 * Donor two-pixel lanes and seven point-clamped gathers. 8x8 workgroups cover
 * 16x8 output pixels. Packed r32uint AO inputs/output and r8 edges; no barriers.
 */
import {
  XE_GTAO_OCCLUSION_TERM_SCALE,
  XE_GTAO_PREP_UNIFORM_WGSL
} from "../render/ao/XeGtaoPreparationAbi.js";

import { XE_GTAO_DIRECTIONAL_WGSL } from "../render/ao/XeGtaoDirectionalAbi.js";

export function xeGtaoDenoiseWgsl(finalApply: boolean, beta: number): string {
  if (!Number.isFinite(beta) || beta <= 0) throw new RangeError("XeGTAO denoise beta must be positive");
  return /* wgsl */ `
${XE_GTAO_PREP_UNIFORM_WGSL}
${XE_GTAO_DIRECTIONAL_WGSL}
const XE_BLUR_AMOUNT: f32 = ${finalApply ? beta : beta / 5};
const XE_FINAL_SCALE: f32 = ${finalApply ? XE_GTAO_OCCLUSION_TERM_SCALE : 1};
@group(0) @binding(1) var source_ao: texture_2d<u32>;
@group(0) @binding(2) var source_edges: texture_2d<f32>;
@group(0) @binding(3) var output_ao: texture_storage_2d<r32uint, write>;
@group(0) @binding(4) var point_clamp: sampler;
${finalApply ? "@group(0) @binding(5) var geometric_normals: texture_2d<u32>;" : ""}

fn xe_byte(value: f32) -> u32 {
  return u32(round(clamp(value, 0.0, 1.0) * 255.0));
}
fn xe_decode_gather(values: vec4u) -> array<vec4f, 4> {
  return array<vec4f, 4>(xe_decode_directional(values.x), xe_decode_directional(values.y),
    xe_decode_directional(values.z), xe_decode_directional(values.w));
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
  let vis_q0 = xe_decode_gather(textureGather(0, source_ao, point_clamp, gather_center, vec2i(0, 0)));
  let vis_q1 = xe_decode_gather(textureGather(0, source_ao, point_clamp, gather_center, vec2i(2, 0)));
  let vis_q2 = xe_decode_gather(textureGather(0, source_ao, point_clamp, gather_center, vec2i(0, 2)));
  let vis_q3 = xe_decode_gather(textureGather(0, source_ao, point_clamp, gather_center, vec2i(2, 2)));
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
    var sum = select(vis_q0[1], vis_q1[0], right_side) * sum_weight;
    sum += select(vis_q0[0], vis_q0[1], right_side) * edges.x;
    sum_weight += edges.x;
    sum += select(vis_q1[0], vis_q1[1], right_side) * edges.y;
    sum_weight += edges.y;
    sum += select(vis_q0[2], vis_q1[3], right_side) * edges.z;
    sum_weight += edges.z;
    sum += select(vis_q2[2], vis_q3[3], right_side) * edges.w;
    sum_weight += edges.w;
    sum += select(vis_q0[3], vis_q0[2], right_side) * weight_tl;
    sum_weight += weight_tl;
    sum += select(vis_q1[3], vis_q1[2], right_side) * weight_tr;
    sum_weight += weight_tr;
    sum += select(vis_q2[3], vis_q2[2], right_side) * weight_bl;
    sum_weight += weight_bl;
    sum += select(vis_q3[3], vis_q3[2], right_side) * weight_br;
    sum_weight += weight_br;
    // Normalize and repack at EVERY output, including non-final passes.
    let filtered = sum / sum_weight;
    var bent_normal = normalize(filtered.xyz);
    let donor_bits = xe_encode_directional(filtered.w * XE_FINAL_SCALE, bent_normal);
    ${
      finalApply
        ? `// Existing local strength follows the fully quantized donor output.
    let donor = xe_decode_directional(donor_bits);
    let visibility = 1.0 - xe.output_control.x * (1.0 - donor.w);
    if (xe.output_control.x < 1.0) {
      let bits = textureLoad(geometric_normals, vec2i(p), 0).x;
      let normal = normalize(vec3f(f32(bits & 2047u) / 2047.0,
        f32((bits >> 11u) & 2047u) / 2047.0, f32(bits >> 22u) / 1023.0) * 2.0 - 1.0);
      let blended = mix(normal, bent_normal, xe.output_control.x);
      if (dot(blended, blended) > 1e-20) {
        bent_normal = normalize(blended);
      } else {
        bent_normal = normal;
      }
    }
    let output_bits = xe_encode_directional(visibility, bent_normal);`
        : "let output_bits = donor_bits;"
    }
    textureStore(output_ao, vec2i(p), vec4u(output_bits, 0u, 0u, 0u));
  }
}
`;
}
