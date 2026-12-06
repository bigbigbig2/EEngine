/**
 * Unified 2-Pass SPD Reverse-Z Min/Max Depth Pyramid (`rg32float`).
 *
 * Adapted from AMD FidelityFX SDK c6efa6bf7f2027b3ec94f28578bb5965eabb9e55
 * (`sdk/include/FidelityFX/gpu/spd/ffx_spd.h`, MIT) for WebGPU Core:
 *   - 4 mip levels per compute dispatch via workgroup LDS (<= 4 write-only
 *     `rg32float` storage textures per dispatch, 0 `texture-formats-tier1`
 *     requirement, 0 cross-workgroup coherent atomics).
 *   - Exact conservative NPOT coverage (`[coverage_first, coverage_end)`),
 *     handling arbitrary odd/even dimensions bit-identically to HzbReference.
 *   - Channel layout: `.r = minReverseZ` (farthest occluder for HZB culling),
 *     `.g = maxReverseZ` (nearest surface for GI/SSSR HiZ and Contact AO).
 */

export const HZB_WORKGROUP_SIZE = 16;
export const HZB_SPD_MIPS_PER_PASS = 4;
export const HZB_SPD_PARAMS_BYTES = 32;

const HZB_SPD_COMMON_WGSL = /* wgsl */ `
// FidelityFX SPD 2.0 (c6efa6bf, MIT) workgroup LDS multi-mip reduction adapted for
// WebGPU Core conservative reverse-Z min/max pyramid (no cross-WG global atomics).
struct SpdParams {
  src_origin: vec2u,
  src_extent: vec2u,
  mip0_size: vec2u,
  mip_count: u32,
  reserved: u32,
};

fn sanitize_reverse_z(depth: f32) -> f32 {
  // NaN is the only floating-point value that is not equal to itself.
  return select(clamp(depth, 0.0, 1.0), 0.0, depth != depth);
}

fn coverage_first(coord: u32, source_size: u32, output_size: u32) -> u32 {
  return (coord * source_size) / output_size;
}

fn coverage_end(coord: u32, source_size: u32, output_size: u32) -> u32 {
  return min(
    source_size,
    max(
      coverage_first(coord, source_size, output_size) + 1u,
      ((coord + 1u) * source_size + output_size - 1u) / output_size
    )
  );
}

fn is_odd_gt1(size: u32) -> u32 {
  return select(0u, 1u, size > 1u && (size & 1u) != 0u);
}
`;

function hzbSpdKernelWgsl(fromDepth: boolean): string {
  const sourceDecl = fromDepth
    ? "@group(0) @binding(0) var source_depth: texture_depth_2d;"
    : "@group(0) @binding(0) var source_hzb: texture_2d<f32>;";

  const loadPixelLoop = fromDepth
    ? /* wgsl */ `
      let coord = params.src_origin + vec2u(x, y);
      let depth = sanitize_reverse_z(textureLoad(source_depth, vec2i(coord), 0));
      farthest = min(farthest, depth);
      nearest = max(nearest, depth);`
    : /* wgsl */ `
      let min_max = textureLoad(source_hzb, vec2i(i32(x), i32(y)), 0).xy;
      farthest = min(farthest, sanitize_reverse_z(min_max.x));
      nearest = max(nearest, sanitize_reverse_z(min_max.y));`;

  const loadExact2x2 = fromDepth
    ? /* wgsl */ `
      let base = vec2i(params.src_origin + p0 * 2u);
      let d00 = sanitize_reverse_z(textureLoad(source_depth, base, 0));
      let d10 = sanitize_reverse_z(textureLoad(source_depth, base + vec2i(1, 0), 0));
      let d01 = sanitize_reverse_z(textureLoad(source_depth, base + vec2i(0, 1), 0));
      let d11 = sanitize_reverse_z(textureLoad(source_depth, base + vec2i(1, 1), 0));
      value = vec2f(min(min(d00, d10), min(d01, d11)), max(max(d00, d10), max(d01, d11)));`
    : /* wgsl */ `
      let base = vec2i(p0 * 2u);
      let m00 = textureLoad(source_hzb, base, 0).xy;
      let m10 = textureLoad(source_hzb, base + vec2i(1, 0), 0).xy;
      let m01 = textureLoad(source_hzb, base + vec2i(0, 1), 0).xy;
      let m11 = textureLoad(source_hzb, base + vec2i(1, 1), 0).xy;
      let f00 = sanitize_reverse_z(m00.x);
      let f10 = sanitize_reverse_z(m10.x);
      let f01 = sanitize_reverse_z(m01.x);
      let f11 = sanitize_reverse_z(m11.x);
      let n00 = sanitize_reverse_z(m00.y);
      let n10 = sanitize_reverse_z(m10.y);
      let n01 = sanitize_reverse_z(m01.y);
      let n11 = sanitize_reverse_z(m11.y);
      value = vec2f(min(min(f00, f10), min(f01, f11)), max(max(n00, n10), max(n01, n11)));`;

  return /* wgsl */ `
${HZB_SPD_COMMON_WGSL}

@group(0) @binding(0) ${sourceDecl.replace("@group(0) @binding(0) ", "")}
@group(0) @binding(1) var out_mip0: texture_storage_2d<rg32float, write>;
@group(0) @binding(2) var out_mip1: texture_storage_2d<rg32float, write>;
@group(0) @binding(3) var out_mip2: texture_storage_2d<rg32float, write>;
@group(0) @binding(4) var out_mip3: texture_storage_2d<rg32float, write>;
@group(0) @binding(5) var<uniform> params: SpdParams;

// Conservative NPOT halo sizing: up to 23x23 (mip0), 11x11 (mip1), 5x5 (mip2) = 5,400 B LDS.
var<workgroup> lds0: array<vec2f, 529>;
var<workgroup> lds1: array<vec2f, 121>;
var<workgroup> lds2: array<vec2f, 25>;

@compute @workgroup_size(${HZB_WORKGROUP_SIZE}, ${HZB_WORKGROUP_SIZE}, 1)
fn main(
  @builtin(workgroup_id) group_id: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let s0 = params.mip0_size;
  let s1 = max(vec2u(1u), s0 >> vec2u(1u));
  let s2 = max(vec2u(1u), s1 >> vec2u(1u));
  let s3 = max(vec2u(1u), s2 >> vec2u(1u));

  let odd0 = vec2u(is_odd_gt1(s0.x), is_odd_gt1(s0.y));
  let odd1 = vec2u(is_odd_gt1(s1.x), is_odd_gt1(s1.y));
  let odd2 = vec2u(is_odd_gt1(s2.x), is_odd_gt1(s2.y));

  let mip_count = params.mip_count;
  let req2 = select(vec2u(4u), vec2u(4u) + odd2, mip_count > 3u);
  let req1 = select(vec2u(8u), 2u * req2 + odd1, mip_count > 2u);
  let req0 = select(vec2u(16u), max(vec2u(16u), 2u * req1 + odd0), mip_count > 1u);
  let exact_src = (params.src_extent.x == s0.x * 2u) && (params.src_extent.y == s0.y * 2u);
  let exact0 = (odd0.x == 0u) && (odd0.y == 0u) && (s0.x == s1.x * 2u) && (s0.y == s1.y * 2u);
  let exact1 = (odd1.x == 0u) && (odd1.y == 0u) && (s1.x == s2.x * 2u) && (s1.y == s2.y * 2u);
  let exact2 = (odd2.x == 0u) && (odd2.y == 0u) && (s2.x == s3.x * 2u) && (s2.y == s3.y * 2u);

  let tile0 = group_id.xy * 16u;
  let count0 = req0.x * req0.y;
  for (var idx = lane; idx < count0; idx += 256u) {
    let dx = select(idx % req0.x, idx & 15u, req0.x == 16u);
    let dy = select(idx / req0.x, idx >> 4u, req0.x == 16u);
    let p0 = tile0 + vec2u(dx, dy);
    var value = vec2f(1.0, 0.0);
    if (all(p0 < s0)) {
      if (exact_src) {
        ${loadExact2x2}
      } else {
        let first = vec2u(
          coverage_first(p0.x, params.src_extent.x, s0.x),
          coverage_first(p0.y, params.src_extent.y, s0.y)
        );
        let end = vec2u(
          coverage_end(p0.x, params.src_extent.x, s0.x),
          coverage_end(p0.y, params.src_extent.y, s0.y)
        );
        var farthest = 1.0;
        var nearest = 0.0;
        for (var y = first.y; y < end.y; y++) {
          for (var x = first.x; x < end.x; x++) {
            ${loadPixelLoop}
          }
        }
        value = vec2f(farthest, nearest);
      }
      if (dx < 16u && dy < 16u) {
        textureStore(out_mip0, vec2i(p0), vec4f(value, 0.0, 0.0));
      }
    }
    lds0[dy * 23u + dx] = value;
  }

  if (mip_count <= 1u) {
    return;
  }
  workgroupBarrier();

  let tile1 = group_id.xy * 8u;
  let count1 = req1.x * req1.y;
  for (var idx = lane; idx < count1; idx += 256u) {
    let dx = select(idx % req1.x, idx & 7u, req1.x == 8u);
    let dy = select(idx / req1.x, idx >> 3u, req1.x == 8u);
    let p1 = tile1 + vec2u(dx, dy);
    var value = vec2f(1.0, 0.0);
    if (all(p1 < s1)) {
      if (exact0) {
        let r0 = (dy * 2u) * 23u + dx * 2u;
        let a = lds0[r0];
        let b = lds0[r0 + 1u];
        let c = lds0[r0 + 23u];
        let d = lds0[r0 + 24u];
        value = vec2f(min(min(a.x, b.x), min(c.x, d.x)), max(max(a.y, b.y), max(c.y, d.y)));
      } else {
        let f1 = vec2u(
          coverage_first(p1.x, s0.x, s1.x),
          coverage_first(p1.y, s0.y, s1.y)
        ) - tile0;
        let e1 = vec2u(
          coverage_end(p1.x, s0.x, s1.x),
          coverage_end(p1.y, s0.y, s1.y)
        ) - tile0;
        var farthest = 1.0;
        var nearest = 0.0;
        for (var y = f1.y; y < e1.y; y++) {
          for (var x = f1.x; x < e1.x; x++) {
            let mm = lds0[y * 23u + x];
            farthest = min(farthest, mm.x);
            nearest = max(nearest, mm.y);
          }
        }
        value = vec2f(farthest, nearest);
      }
      if (dx < 8u && dy < 8u) {
        textureStore(out_mip1, vec2i(p1), vec4f(value, 0.0, 0.0));
      }
    }
    lds1[dy * 11u + dx] = value;
  }

  if (mip_count <= 2u) {
    return;
  }
  workgroupBarrier();

  let tile2 = group_id.xy * 4u;
  let count2 = req2.x * req2.y;
  if (lane < count2) {
    let dx = select(lane % req2.x, lane & 3u, req2.x == 4u);
    let dy = select(lane / req2.x, lane >> 2u, req2.x == 4u);
    let p2 = tile2 + vec2u(dx, dy);
    var value = vec2f(1.0, 0.0);
    if (all(p2 < s2)) {
      if (exact1) {
        let r1 = (dy * 2u) * 11u + dx * 2u;
        let a = lds1[r1];
        let b = lds1[r1 + 1u];
        let c = lds1[r1 + 11u];
        let d = lds1[r1 + 12u];
        value = vec2f(min(min(a.x, b.x), min(c.x, d.x)), max(max(a.y, b.y), max(c.y, d.y)));
      } else {
        let f2 = vec2u(
          coverage_first(p2.x, s1.x, s2.x),
          coverage_first(p2.y, s1.y, s2.y)
        ) - tile1;
        let e2 = vec2u(
          coverage_end(p2.x, s1.x, s2.x),
          coverage_end(p2.y, s1.y, s2.y)
        ) - tile1;
        var farthest = 1.0;
        var nearest = 0.0;
        for (var y = f2.y; y < e2.y; y++) {
          for (var x = f2.x; x < e2.x; x++) {
            let mm = lds1[y * 11u + x];
            farthest = min(farthest, mm.x);
            nearest = max(nearest, mm.y);
          }
        }
        value = vec2f(farthest, nearest);
      }
      if (dx < 4u && dy < 4u) {
        textureStore(out_mip2, vec2i(p2), vec4f(value, 0.0, 0.0));
      }
    }
    lds2[dy * 5u + dx] = value;
  }

  if (mip_count <= 3u) {
    return;
  }
  workgroupBarrier();

  let tile3 = group_id.xy * 2u;
  if (lane < 4u) {
    let dx = lane & 1u;
    let dy = lane >> 1u;
    let p3 = tile3 + vec2u(dx, dy);
    if (all(p3 < s3)) {
      var value = vec2f(1.0, 0.0);
      if (exact2) {
        let r2 = (dy * 2u) * 5u + dx * 2u;
        let a = lds2[r2];
        let b = lds2[r2 + 1u];
        let c = lds2[r2 + 5u];
        let d = lds2[r2 + 6u];
        value = vec2f(min(min(a.x, b.x), min(c.x, d.x)), max(max(a.y, b.y), max(c.y, d.y)));
      } else {
        let f3 = vec2u(
          coverage_first(p3.x, s2.x, s3.x),
          coverage_first(p3.y, s2.y, s3.y)
        ) - tile2;
        let e3 = vec2u(
          coverage_end(p3.x, s2.x, s3.x),
          coverage_end(p3.y, s2.y, s3.y)
        ) - tile2;
        var farthest = 1.0;
        var nearest = 0.0;
        for (var y = f3.y; y < e3.y; y++) {
          for (var x = f3.x; x < e3.x; x++) {
            let mm = lds2[y * 5u + x];
            farthest = min(farthest, mm.x);
            nearest = max(nearest, mm.y);
          }
        }
        value = vec2f(farthest, nearest);
      }
      textureStore(out_mip3, vec2i(p3), vec4f(value, 0.0, 0.0));
    }
  }
}
`;
}

export const HZB_FROM_DEPTH_COMPUTE_WGSL = hzbSpdKernelWgsl(true);
export const HZB_REDUCE_COMPUTE_WGSL = hzbSpdKernelWgsl(false);
