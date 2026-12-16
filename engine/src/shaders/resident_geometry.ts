import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "./geometry_source_decode_v5.js";

/**
 * Wave 2 aligned AoS resident geometry reader consuming 32 B HotRasterCluster + unified
 * geometry_pool (1 bank on Desktop -> 0 bank branch; 4 banks on 128 MiB Mobile fallback).
 * Zero unaligned byte shifts, zero 4-branch resident_triangle, zero per-vertex exp2().
 */
export const RESIDENT_GEOMETRY_WGSL = /* wgsl */ `
${RESIDENT_CLUSTER_WGSL}
var<private> resident_v5_bank: u32;
fn geometry_v5_word(word: u32) -> u32 { return resident_bank_word(resident_v5_bank, word); }
${GEOMETRY_SOURCE_DECODE_V5_WGSL}

fn resident_position(cluster: HotRasterCluster, vertex: u32) -> vec3f {
  let bank = hot_raster_bank(cluster);
  var offset: vec3u;
  if (!hot_raster_wide_position(cluster)) {
    let at = cluster.pos_word + vertex * 2u;
    let xy = resident_bank_word(bank, at);
    let z = resident_bank_word(bank, at + 1u);
    offset = vec3u(xy & 0xffffu, xy >> 16u, z & 0xffffu);
  } else {
    let at = cluster.pos_word + vertex * 3u;
    offset = vec3u(
      resident_bank_word(bank, at),
      resident_bank_word(bank, at + 1u),
      resident_bank_word(bank, at + 2u)
    );
  }
  return vec3f(cluster.position_origin + bitcast<vec3i>(offset)) * cluster.pos_scale;
}

fn resident_triangle(cluster: HotRasterCluster, primitive: u32) -> vec3u {
  let w = resident_bank_word(hot_raster_bank(cluster), cluster.tri_word + primitive);
  return vec3u(w & 255u, (w >> 8u) & 255u, (w >> 16u) & 255u);
}

/** M1: recovers original pre-provoking vertex order (a, b, c) via 2-bit rotation packed in bits 24..25 (0 B extra). */
fn resident_triangle_unrotated(cluster: HotRasterCluster, primitive: u32) -> vec3u {
  let w = resident_bank_word(hot_raster_bank(cluster), cluster.tri_word + primitive);
  let i0 = w & 255u;
  let i1 = (w >> 8u) & 255u;
  let i2 = (w >> 16u) & 255u;
  let rot = (w >> 24u) & 3u;
  if (rot == 1u) {
    return vec3u(i2, i0, i1);
  }
  if (rot == 2u) {
    return vec3u(i1, i2, i0);
  }
  return vec3u(i0, i1, i2);
}

/** Card G.4d: reads packed 8-bit secondary slots (s1, s2) for primitive (s0 === primitive). */
fn resident_provoking_secondary(cluster: HotRasterCluster, primitive: u32) -> vec2u {
  let tri_count = hot_raster_triangle_count(cluster);
  let w = resident_bank_word(hot_raster_bank(cluster), cluster.tri_word + tri_count + (primitive >> 1u));
  let half = (w >> ((primitive & 1u) * 16u)) & 0xffffu;
  return vec2u(half & 255u, (half >> 8u) & 255u);
}

/** Card G.4d: maps an 8-bit provoking slot (0..255) back to original local vertex (0..127). */
fn resident_provoking_vertex(cluster: HotRasterCluster, slot8: u32) -> u32 {
  if (!hot_raster_has_provoking_8bit(cluster)) {
    return slot8 & 127u;
  }
  let tri_count = hot_raster_triangle_count(cluster);
  let reorder_base = cluster.tri_word + tri_count + ((tri_count + 1u) >> 1u);
  let w = resident_bank_word(hot_raster_bank(cluster), reorder_base + (slot8 >> 2u));
  return (w >> ((slot8 & 3u) * 8u)) & 255u;
}

fn resident_normal(cluster: HotRasterCluster, vertex: u32) -> vec3f {
  let stride = hot_raster_aos_stride_words(cluster);
  if (stride == 0u) {
    return vec3f(0.0, 1.0, 0.0);
  }
  let at = cluster.attr_word + vertex * stride;
  return geometry_v5_oct_decode(resident_bank_word(hot_raster_bank(cluster), at));
}

fn resident_tangent(cluster: HotRasterCluster, vertex: u32) -> vec4f {
  let mask = hot_raster_attr_mask(cluster);
  if ((mask & 4u) == 0u) {
    return vec4f(1.0, 0.0, 0.0, 1.0);
  }
  let code = hot_raster_aos_stride_code(cluster);
  let bank = hot_raster_bank(cluster);
  if (code == RESIDENT_AOS_STRIDE_12B) {
    let at = cluster.attr_word + vertex * 3u;
    let xyz = geometry_v5_oct_decode(resident_bank_word(bank, at + 1u));
    let z_bits = resident_bank_word(bank, cluster.pos_word + vertex * 2u + 1u);
    let w = select(1.0, -1.0, (z_bits & 0x10000u) != 0u);
    return vec4f(xyz, w);
  }
  let at = cluster.attr_word + vertex * 6u;
  let xyz = geometry_v5_oct_decode(resident_bank_word(bank, at + 1u));
  let w = bitcast<f32>(resident_bank_word(bank, at + 5u));
  return vec4f(xyz, w);
}

fn resident_uv(cluster: HotRasterCluster, vertex: u32, uv_set: u32) -> vec2f {
  let mask = hot_raster_attr_mask(cluster);
  let code = hot_raster_aos_stride_code(cluster);
  let stride = hot_raster_aos_stride_words(cluster);
  if (uv_set == 0u && (mask & 8u) != 0u && stride != 0u) {
    let uv_off = select(2u, 1u, code == RESIDENT_AOS_STRIDE_8B);
    return unpack2x16float(resident_bank_word(hot_raster_bank(cluster), cluster.attr_word + vertex * stride + uv_off));
  }
  if (uv_set == 1u && (mask & 16u) != 0u && code == RESIDENT_AOS_STRIDE_24B) {
    return unpack2x16float(resident_bank_word(hot_raster_bank(cluster), cluster.attr_word + vertex * 6u + 3u));
  }
  return vec2f(0.0);
}

fn resident_color(cluster: HotRasterCluster, vertex: u32) -> vec4f {
  let mask = hot_raster_attr_mask(cluster);
  if ((mask & 32u) == 0u || hot_raster_aos_stride_code(cluster) != RESIDENT_AOS_STRIDE_24B) {
    return vec4f(1.0);
  }
  return unpack4x8unorm(resident_bank_word(hot_raster_bank(cluster), cluster.attr_word + vertex * 6u + 4u));
}

fn resident_has_vertex_color(cluster: HotRasterCluster) -> bool {
  return (hot_raster_attr_mask(cluster) & 32u) != 0u;
}
`;

export function residentGeometryBanks(group: number, firstBinding: number, count: number): string {
  if (!Number.isInteger(count) || count < 1 || count > 4) throw new RangeError("Invalid geometry bank profile");
  if (count === 1) {
    return `@group(${group}) @binding(${firstBinding}) var<storage, read> resident_bank_0: array<u32>;\nfn resident_bank_word(_bank: u32, word: u32) -> u32 { return resident_bank_0[word]; }`;
  }
  const declarations: string[] = [];
  const branches: string[] = [];
  for (let bank = 0; bank < count; bank++) {
    declarations.push(
      `@group(${group}) @binding(${firstBinding + bank}) var<storage, read> resident_bank_${bank}: array<u32>;`
    );
    branches.push(`  if bank == ${bank}u { return resident_bank_${bank}[word]; }`);
  }
  return `${declarations.join("\n")}\nfn resident_bank_word(bank: u32, word: u32) -> u32 {\n${branches.join("\n")}\n  return 0u;\n}`;
}
