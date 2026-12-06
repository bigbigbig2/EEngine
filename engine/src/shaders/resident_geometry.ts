import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";
import { GEOMETRY_SOURCE_DECODE_V5_WGSL } from "./geometry_source_decode_v5.js";
import { GEOMETRY_LAYOUT_V5 as L } from "../assets/GeometryLayoutV5.generated.js";

/** Immutable G5 decoded-payload reader, shared by packet/MASK, winner Surface,
 * light-view raster and exact leaf consumers. Resource declarations stay with
 * each consumer. No page-header interpretation in a per-corner hot path.
 * Vertex attributes are Geometry ABI V5 and decoded only by
 * geometry_source_decode_v5.ts; this file adapts the resident cluster row
 * (bank, vertex byte, origin, step, format bits) to that decoder. */
export const RESIDENT_GEOMETRY_WGSL = /* wgsl */ `
${RESIDENT_CLUSTER_WGSL}
var<private> resident_v5_bank: u32;
fn geometry_v5_word(word: u32) -> u32 { return resident_bank_word(resident_v5_bank, word); }
${GEOMETRY_SOURCE_DECODE_V5_WGSL}
fn resident_u8(bank: u32, byte: u32) -> u32 {
  return (resident_bank_word(bank, byte >> 2u) >> ((byte & 3u) * 8u)) & 255u;
}
fn resident_v5_meshlet(cluster: ResidentCluster) -> GeometryV5Meshlet {
  var m: GeometryV5Meshlet;
  m.vertex_count = cluster.counts & 255u;
  m.triangle_count = (cluster.counts >> 8u) & 255u;
  m.flags = cluster.flags;
  m.vertex_byte_offset = cluster.vertex_byte;
  m.triangle_byte_offset = cluster.triangle_byte;
  m.material_id = cluster.material;
  m.bbox_min = cluster.bounds_min;
  m.bbox_max = cluster.bounds_max;
  m.position_origin = cluster.position_origin;
  return m;
}
// Same derivation as GeometryAbiV5.geometryVertexFormatV5 (record is canonical).
fn resident_v5_format(cluster: ResidentCluster) -> GeometryV5Format {
  var f: GeometryV5Format;
  f.mask = cluster.format & 63u;
  f.tangent_sign_encoding = (cluster.format >> 6u) & 3u;
  f.position_step_log2 = cluster.position_step;
  f.normal_offset = ${L.vertex.normalOffset}u;
  var cursor = ${L.vertex.optionalStreamBegin}u;
  f.tangent_offset = 255u; f.uv0_offset = 255u; f.uv1_offset = 255u; f.color_offset = 255u;
  if (f.mask & 4u) != 0u { f.tangent_offset = cursor; cursor += ${L.vertex.optionalStreamWidth}u; }
  if (f.mask & 8u) != 0u { f.uv0_offset = cursor; cursor += ${L.vertex.optionalStreamWidth}u; }
  if (f.mask & 16u) != 0u { f.uv1_offset = cursor; cursor += ${L.vertex.optionalStreamWidth}u; }
  if (f.mask & 32u) != 0u { f.color_offset = cursor; cursor += ${L.vertex.optionalStreamWidth}u; }
  f.position_z_offset = cursor;
  f.stride = cursor + ${L.vertex.positionZWidth}u + select(0u, 2u, f.tangent_sign_encoding == 2u);
  return f;
}
fn resident_position(cluster: ResidentCluster, vertex: u32) -> vec3f {
  resident_v5_bank = cluster.bank;
  let n = cluster.counts & 255u;
  let z_off = ${L.vertex.optionalStreamBegin}u + ${L.vertex.optionalStreamWidth}u * countOneBits(cluster.format & 60u);
  let xy = cluster.vertex_byte + ${L.vertex.positionXyOffset}u * n + vertex * 4u;
  let xy_word = geometry_v5_u32(xy);
  var offset = vec3u(
    xy_word & 0xffffu,
    xy_word >> 16u,
    geometry_v5_u16(cluster.vertex_byte + z_off * n + vertex * 2u)
  );
  if (cluster.flags & ${L.meshletFlags.widePosition}u) != 0u {
    let tse = (cluster.format >> 6u) & 3u;
    let stride = z_off + ${L.vertex.positionZWidth}u + select(0u, 2u, tse == 2u);
    let high = cluster.vertex_byte + n * stride + select(0u, (n + 7u) / 8u, tse == 1u) + vertex * ${L.vertex.positionHighWidth}u;
    let high_xy = geometry_v5_u32(high);
    offset |= vec3u(high_xy & 0xffffu, high_xy >> 16u, geometry_v5_u16(high + 4u)) << vec3u(16u);
  }
  return vec3f(cluster.position_origin + bitcast<vec3i>(offset)) * exp2(f32(cluster.position_step));
}
fn resident_triangle(cluster: ResidentCluster, primitive: u32) -> vec3u {
  let at = cluster.triangle_byte + primitive * 3u;
  let w = at >> 2u;
  let rem = at & 3u;
  let word0 = resident_bank_word(cluster.bank, w);
  if rem == 0u {
    return vec3u(word0 & 255u, (word0 >> 8u) & 255u, (word0 >> 16u) & 255u);
  }
  if rem == 1u {
    return vec3u((word0 >> 8u) & 255u, (word0 >> 16u) & 255u, word0 >> 24u);
  }
  let word1 = resident_bank_word(cluster.bank, w + 1u);
  if rem == 2u {
    return vec3u((word0 >> 16u) & 255u, word0 >> 24u, word1 & 255u);
  }
  return vec3u(word0 >> 24u, word1 & 255u, (word1 >> 8u) & 255u);
}
fn resident_normal(cluster: ResidentCluster, vertex: u32) -> vec3f {
  resident_v5_bank = cluster.bank;
  return frame_vertex_normal_v5(cluster.vertex_byte, resident_v5_meshlet(cluster), resident_v5_format(cluster), vertex);
}
fn resident_uv(cluster: ResidentCluster, vertex: u32, uv_set: u32) -> vec2f {
  resident_v5_bank = cluster.bank;
  return frame_vertex_uv_v5(cluster.vertex_byte, resident_v5_meshlet(cluster), resident_v5_format(cluster), vertex, uv_set);
}
fn resident_tangent(cluster: ResidentCluster, vertex: u32) -> vec4f {
  resident_v5_bank = cluster.bank;
  return frame_vertex_tangent_v5(cluster.vertex_byte, resident_v5_meshlet(cluster), resident_v5_format(cluster), vertex);
}
fn resident_color(cluster: ResidentCluster, vertex: u32) -> vec4f {
  resident_v5_bank = cluster.bank;
  return frame_vertex_color_v5(cluster.vertex_byte, resident_v5_meshlet(cluster), resident_v5_format(cluster), vertex);
}
fn resident_has_vertex_color(cluster: ResidentCluster) -> bool {
  return (cluster.format & 32u) != 0u;
}
`;

export function residentGeometryBanks(group: number, firstBinding: number, count: number): string {
  if (!Number.isInteger(count) || count < 1 || count > 4) throw new RangeError("Invalid geometry bank profile");
  const declarations: string[] = [], branches: string[] = [];
  for (let bank = 0; bank < count; bank++) {
    declarations.push(`@group(${group}) @binding(${firstBinding + bank}) var<storage, read> resident_bank_${bank}: array<u32>;`);
    branches.push(`  if bank == ${bank}u { return resident_bank_${bank}[word]; }`);
  }
  return `${declarations.join("\n")}\nfn resident_bank_word(bank: u32, word: u32) -> u32 {\n${branches.join("\n")}\n  return 0u;\n}`;
}
