/**
 * Shared chunk uniform & ray-entry decoding helpers for reflection queues:
 *   - `ray_entry`: full trace index in x; sub, bin64 and secondary flag in y.
 */
export const REFL_CHUNK_AND_QUEUE_WGSL = /* wgsl */ `
struct ReflChunkUniform {
  info: vec4u, // x = chunk_idx, y = chunk_base, z = chunk_size, w = flags
}

const REFL_ENTRY_SECONDARY_BIT: u32 = 0x100u;

fn refl_entry_trace_idx(entry: vec2u) -> u32 { return entry.x; }
fn refl_entry_sub(entry: vec2u) -> u32 { return entry.y & 3u; }
fn refl_entry_bin64(entry: vec2u) -> u32 { return (entry.y >> 2u) & 0x3fu; }
fn refl_entry_is_secondary(entry: vec2u) -> bool { return (entry.y & REFL_ENTRY_SECONDARY_BIT) != 0u; }
fn refl_entry_screen_hint(entry: vec2u) -> u32 {
  let h = entry.y >> 9u;
  return select(0xffffffffu, h - 1u, h != 0u);
}
fn refl_entry_with_screen_hint(entry: vec2u, pixel: u32) -> vec2u {
  if (pixel >= 0x7fffffu) {
    return entry;
  }
  return vec2u(entry.x, (entry.y & 0x1ffu) | ((pixel + 1u) << 9u));
}
fn refl_pack_ray_entry(trace_idx: u32, sub: u32, bin64: u32, is_secondary: bool) -> vec2u {
  return vec2u(trace_idx, (sub & 3u) | ((bin64 & 63u) << 2u) | select(0u, REFL_ENTRY_SECONDARY_BIT, is_secondary));
}

fn refl_sec_write_bank() -> u32 {
  return (frame.work.z >> 6u) & 1u;
}

fn refl_secondary_pool_word_bank(
  trace_xy: vec2u,
  tiles_x: u32,
  trace_h: u32,
  max_sec: u32,
  slot: u32,
  pool_bank: u32
) -> u32 {
  if (trace_h == 0u || max_sec == 0u || slot >= max_sec) {
    return 0u;
  }
  let tiles_y = (trace_h + 7u) >> 3u;
  let tiles_total = max(tiles_x * tiles_y, 1u);
  let map_words = tiles_total * 2u;
  let local_idx = (trace_xy.y & 7u) * 8u + (trace_xy.x & 7u);
  return 4u + map_words + (pool_bank & 1u) * max_sec * 64u + slot * 64u + local_idx;
}
`;
