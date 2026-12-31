import { GI_COMPACT_HIT_WGSL } from "../gi/gi_cwbvh8.js";

export const GLASS_TRACE_RECORD_VEC4S = 5;
export const GLASS_TRACE_RECORD_BYTES = GLASS_TRACE_RECORD_VEC4S * 16;
export const GLASS_TRACE_TILE_EDGE = 8;
export const GLASS_TRACE_TILE_BYTES = GLASS_TRACE_TILE_EDGE ** 2 * GLASS_TRACE_RECORD_BYTES;

export const GLASS_TRACE_RECORD_WGSL = /* wgsl */ `
${GI_COMPACT_HIT_WGSL}
const GLASS_RECORD_VEC4S: u32 = ${GLASS_TRACE_RECORD_VEC4S}u;
const GLASS_WORLD: u32 = 0u;
const GLASS_HISTORY_REUSE: u32 = 1u;
const GLASS_SCREEN_BIT: u32 = 0x80000000u;
const GLASS_DEFERRED: u32 = 0xfffffffbu;
const GLASS_UNRESOLVED: u32 = 0xfffffffcu;
const GLASS_BLOCKED: u32 = 0xfffffffdu;
const GLASS_ESCAPED: u32 = 0xfffffffeu;
const GLASS_UNTRACED: u32 = 0xffffffffu;

fn glass_world_result(hit: vec4u) -> u32 {
  if (gi_compact_hit_valid(hit)) { return GLASS_WORLD; }
  if (hit.y == GI_COMPACT_ESCAPED) { return GLASS_ESCAPED; }
  return GLASS_UNRESOLVED;
}

fn glass_screen_result(kind: u32) -> bool {
  return (kind & GLASS_SCREEN_BIT) != 0u && kind < GLASS_DEFERRED;
}

struct GlassPostHit {
  valid: bool,
  hitT: f32,
  baryUV: vec2f,
  ord: u32,
  triIdx: u32,
}

fn glass_decode_world_record(record: vec4u, instance_count: u32, triangle_count: u32) -> GlassPostHit {
  let valid = gi_compact_hit_valid(record) && record.y < instance_count && (((record.z & 0x80000000u) != 0u) || record.z < triangle_count);
  return GlassPostHit(valid, bitcast<f32>(record.x), unpack2x16unorm(record.w), record.y, record.z);
}
`;
