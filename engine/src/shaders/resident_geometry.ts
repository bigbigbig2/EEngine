import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";

/** Immutable G5 decoded-payload reader, shared by packet/MASK, winner Surface,
 * light-view raster and exact leaf consumers. Resource declarations stay with
 * each consumer. No page-header interpretation in a per-corner hot path. */
export const RESIDENT_GEOMETRY_WGSL = /* wgsl */ `
${RESIDENT_CLUSTER_WGSL}
fn resident_u8(bank: u32, byte: u32) -> u32 {
  return (resident_bank_word(bank, byte >> 2u) >> ((byte & 3u) * 8u)) & 255u;
}
fn resident_u16(bank: u32, byte: u32) -> u32 {
  let shift = (byte & 3u) * 8u;
  let a = resident_bank_word(bank, byte >> 2u);
  if shift <= 16u { return (a >> shift) & 65535u; }
  return (a >> 24u) | ((resident_bank_word(bank, (byte >> 2u) + 1u) & 255u) << 8u);
}
fn resident_position(cluster: ResidentCluster, vertex: u32) -> vec3f {
  let count = cluster.counts & 255u;
  let at = cluster.vertex_byte / 4u + vertex;
  return bitcast<vec3f>(vec3u(resident_bank_word(cluster.bank, at),
    resident_bank_word(cluster.bank, at + count), resident_bank_word(cluster.bank, at + count * 2u)));
}
fn resident_triangle(cluster: ResidentCluster, primitive: u32) -> vec3u {
  let at = cluster.triangle_byte + primitive * 3u;
  return vec3u(resident_u8(cluster.bank, at), resident_u8(cluster.bank, at + 1u), resident_u8(cluster.bank, at + 2u));
}
fn resident_optional_stream(format: u32, attribute_mask: u32) -> u32 {
  return 16u + countOneBits((format & 60u) & (attribute_mask - 1u)) * 4u;
}
fn resident_oct(bits: u32) -> vec3f {
  let packed = vec2i(bitcast<i32>(bits << 16u) >> 16u, bitcast<i32>(bits) >> 16u);
  let xy = max(vec2f(packed) / 32767.0, vec2f(-1.0));
  var normal = vec3f(xy, 1.0 - abs(xy.x) - abs(xy.y));
  if normal.z < 0.0 {
    normal = vec3f((vec2f(1.0) - abs(normal.yx)) * select(vec2f(-1.0), vec2f(1.0), normal.xy >= vec2f(0.0)), normal.z);
  }
  return normalize(normal);
}
fn resident_normal(cluster: ResidentCluster, vertex: u32) -> vec3f {
  let at = cluster.vertex_byte + (cluster.counts & 255u) * 12u + vertex * 4u;
  return resident_oct(resident_bank_word(cluster.bank, at / 4u));
}
fn resident_uv(cluster: ResidentCluster, vertex: u32, uv_set: u32) -> vec2f {
  if uv_set > 1u { return vec2f(0.0); }
  let attribute_mask = 8u << uv_set;
  if (cluster.format & attribute_mask) == 0u { return vec2f(0.0); }
  let at = cluster.vertex_byte + (cluster.counts & 255u) * resident_optional_stream(cluster.format, attribute_mask) + vertex * 4u;
  return unpack2x16float(resident_bank_word(cluster.bank, at / 4u));
}
fn resident_tangent(cluster: ResidentCluster, vertex: u32) -> vec4f {
  if (cluster.format & 4u) == 0u { return vec4f(1.0, 0.0, 0.0, 1.0); }
  let count = cluster.counts & 255u;
  let at = cluster.vertex_byte + count * 16u + vertex * 4u;
  let xyz = resident_oct(resident_bank_word(cluster.bank, at / 4u));
  let sign_at = cluster.vertex_byte + count * (16u + countOneBits(cluster.format & 60u) * 4u);
  var sign = 1.0;
  if ((cluster.format >> 6u) & 3u) == 1u {
    sign = select(1.0, -1.0, ((resident_u8(cluster.bank, sign_at + vertex / 8u) >> (vertex & 7u)) & 1u) != 0u);
  } else {
    let bits = resident_u16(cluster.bank, sign_at + vertex * 2u);
    sign = max(-1.0, f32(bitcast<i32>(bits << 16u) >> 16u) / 32767.0);
  }
  return vec4f(xyz, sign);
}
fn resident_color(cluster: ResidentCluster, vertex: u32) -> vec4f {
  if (cluster.format & 32u) == 0u { return vec4f(1.0); }
  let at = cluster.vertex_byte + (cluster.counts & 255u) * resident_optional_stream(cluster.format, 32u) + vertex * 4u;
  return unpack4x8unorm(resident_bank_word(cluster.bank, at / 4u));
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
