import {
  VT_ATLAS_SIZE,
  VT_TABLE_WIDTH,
  VT_MIP_WORDS,
  VT_FEEDBACK_MAILBOX_WORDS,
  VT_PAGE_CAPACITY,
} from "../gpu/VirtualTextureAbi.js";
import { NATIVE_SURFACE_DEBUG_MODE, NATIVE_SURFACE_DEBUG_SIGNAL } from "../debug/NativeSurfaceDebug.js";

/** LibVT 464397d9 (MIT), renderVT.frag::mipmapLevel and non-fallback-entry
 * lookup/physical gradients; Wicked 54518f2c (MIT), ShaderTextureSlot::SampleVirtual
 * dual-mip interpolation. Explicit source gradients, NPOT integer mip records
 * and a complete protected tail replace GL derivatives/POT/bindless assumptions.
 * Notices and unchanged donor source: tests/oracle/reference/vt/. */
export function virtualTextureSampleWgsl(
  diagnostic = false,
  surfaceFast = false,
  trackGiMaterialValidity = false
): string {
  const useFastSurface = surfaceFast && !diagnostic && !trackGiMaterialValidity;
  return /* wgsl */ `
${
  diagnostic
    ? `var<private> native_vt_debug_value: f32 = ${NATIVE_SURFACE_DEBUG_SIGNAL.absent}.0;
var<private> native_vt_debug_edge: bool = false;
fn native_vt_debug_capture(material: u32, metadata: u32) -> bool {
  let selected = settings.source_payload.w;
  return native_vt_debug_value < 0.0 && (selected == 0xffffffffu || u32(native_material_constant(material, metadata + 2u)) == selected);
}
fn native_vt_debug_hit(wanted: u32, lambda: f32, a: NativeVtLookup, b: NativeVtLookup, blend: f32) -> f32 {
  if a.generation == 0u || (blend > 0.0 && b.generation == 0u) { return ${NATIVE_SURFACE_DEBUG_SIGNAL.invalid}.0; }
  switch settings.source_payload.z {
    case ${NATIVE_SURFACE_DEBUG_MODE.wantedMip}u: { return lambda; }
    case ${NATIVE_SURFACE_DEBUG_MODE.actualMip}u: { return mix(f32(a.level), f32(b.level), blend); }
    default: {
      let first = f32(a.level) - f32(wanted);
      let second = select(0.0, f32(b.level) - f32(wanted + 1u), blend > 0.0);
      return max(0.0, max(first, second));
    }
  }
}
`
    : ""
}
${useFastSurface ? "var<private> native_vt_pixel: vec2u;" : ""}
struct NativeVtLookup {
  slot: u32,
  generation: u32,
  level: u32,
  page: u32,
  local: vec2f,
  extent: vec2f,
}
struct NativeVtCoord {
  extent: vec2f,
  uv: vec2f,
  dx: vec2f,
  dy: vec2f,
  pmax: f32,
  pmin: f32,
}
fn native_vt_origin(packed: u32) -> vec2f {
  return vec2f(f32(packed & 255u), f32(packed >> 8u));
}
fn native_vt_page_at(
  material: u32,
  metadata: u32,
  tail: u32,
  level: u32,
  uv: vec2f
) -> vec2u {
  let at = metadata + level * ${VT_MIP_WORDS}u;
  let extent = vec2f(native_material_constant(material, at), native_material_constant(material, at + 1u));
  let grid_dims = (vec2u(extent) + vec2u(127u)) >> vec2u(7u);
  let tile = min(vec2u(floor(uv * extent * (1.0 / 128.0))), grid_dims - vec2u(1u));
  let base = u32(native_material_constant(material, at + 2u));
  let page = base + select(tile.y * grid_dims.x + tile.x, 0u, level >= tail);
  return vec2u(page, at);
}
fn native_vt_build_lookup(
  material: u32,
  at: u32,
  level: u32,
  tail: u32,
  page: u32,
  slot: u32,
  generation: u32,
  uv: vec2f
) -> NativeVtLookup {
  let extent = vec2f(native_material_constant(material, at), native_material_constant(material, at + 1u));
  let grid_dims = (vec2u(extent) + vec2u(127u)) >> vec2u(7u);
  let tile = min(vec2u(floor(uv * extent * (1.0 / 128.0))), grid_dims - vec2u(1u));
  let origin = native_vt_origin(u32(native_material_constant(material, at + 3u)));
  let local = uv * extent - select(vec2f(tile) * 128.0, vec2f(0.0), level >= tail) + origin + 8.0;
  return NativeVtLookup(slot, generation, level, page, local, extent);
}
fn native_vt_lookup(
  table: texture_2d_array<u32>,
  material: u32,
  metadata: u32,
  levels: u32,
  tail: u32,
  target_level: u32,
  uv: vec2f
) -> NativeVtLookup {
  let target_at = metadata + target_level * ${VT_MIP_WORDS}u;
  let target_extent = vec2f(
    native_material_constant(material, target_at),
    native_material_constant(material, target_at + 1u)
  );
  let target_grid = (vec2u(target_extent) + vec2u(127u)) >> vec2u(7u);
  let target_tile = min(vec2u(floor(uv * target_extent * (1.0 / 128.0))), target_grid - vec2u(1u));
  let target_base = u32(native_material_constant(material, target_at + 2u));
  let target_page = target_base + select(target_tile.y * target_grid.x + target_tile.x, 0u, target_level >= tail);
  ${useFastSurface ? "" : "native_vt_record(target_page, 1u);"}
  let entry = textureLoad(
    table,
    vec2i(i32(target_page % ${VT_TABLE_WIDTH}u), i32(target_page / ${VT_TABLE_WIDTH}u)),
    0,
    0
  ).rg;
  let straddle = (entry.y & 0x80000000u) != 0u;
  if entry.x != 0xffffffffu && entry.y != 0u && !straddle {
    let effective_level = (entry.y >> 24u) & 0x7fu;
    let generation = entry.y & 0x00ffffffu;
    if target_level >= tail || effective_level == target_level {
      ${useFastSurface ? "native_vt_record_hit(target_page);" : "native_vt_record(target_page, 2u);"}
      let origin = native_vt_origin(u32(native_material_constant(material, target_at + 3u)));
      let local = uv * target_extent - select(vec2f(target_tile) * 128.0, vec2f(0.0), target_level >= tail) + origin + 8.0;
      return NativeVtLookup(entry.x, generation, target_level, target_page, local, target_extent);
    }
    ${useFastSurface ? "native_vt_record(target_page, 1u);" : ""}
    let used_info = native_vt_page_at(material, metadata, tail, effective_level, uv);
    native_vt_record(used_info.x, 2u);
    return native_vt_build_lookup(material, used_info.y, effective_level, tail, used_info.x, entry.x, generation, uv);
  }
  ${useFastSurface ? "native_vt_record(target_page, 1u);" : ""}
  if target_level >= tail {
    return NativeVtLookup(0u, 0u, target_level, 0u, vec2f(0.0), vec2f(1.0));
  }
  var level = target_level + 1u;
  loop {
    if level > tail || level >= levels {
      break;
    }
    let info = native_vt_page_at(material, metadata, tail, level, uv);
    let anc_page = info.x;
    let anc_entry = textureLoad(
      table,
      vec2i(i32(anc_page % ${VT_TABLE_WIDTH}u), i32(anc_page / ${VT_TABLE_WIDTH}u)),
      0,
      0
    ).rg;
    let anc_straddle = (anc_entry.y & 0x80000000u) != 0u;
    if anc_entry.x != 0xffffffffu && anc_entry.y != 0u && !anc_straddle {
      let effective_level = (anc_entry.y >> 24u) & 0x7fu;
      let generation = anc_entry.y & 0x00ffffffu;
      if effective_level == level {
        native_vt_record(anc_page, 2u);
        return native_vt_build_lookup(material, info.y, level, tail, anc_page, anc_entry.x, generation, uv);
      }
      let used_info = native_vt_page_at(material, metadata, tail, effective_level, uv);
      native_vt_record(used_info.x, 2u);
      return native_vt_build_lookup(material, used_info.y, effective_level, tail, used_info.x, anc_entry.x, generation, uv);
    }
    level += 1u;
  }
  return NativeVtLookup(0u, 0u, target_level, 0u, vec2f(0.0), vec2f(1.0));
}
fn native_vt_physical(atlas: texture_2d_array<f32>, filtering: sampler,
    hit: NativeVtLookup, dx: vec2f, dy: vec2f, linear: bool) -> vec4f {
  if hit.generation == 0u { return vec4f(0.0); }
  let slot = hit.slot % 256u;
  let offset = vec2f(f32(slot % 16u), f32(slot / 16u)) * 144.0;
  let coordinate = (offset + hit.local) / ${VT_ATLAS_SIZE}.0;
  let layer = i32(hit.slot / 256u);
  // A 1x1 virtual level has a constant cooked gutter. Arbitrarily large
  // derivatives at this terminal mip must not escape into adjacent tail cells.
  if !linear || all(hit.extent == vec2f(1.0)) {
    return textureSampleLevel(atlas, filtering, coordinate, layer, 0.0);
  }
  return textureSampleGrad(atlas, filtering, coordinate, layer,
    dx * hit.extent / ${VT_ATLAS_SIZE}.0, dy * hit.extent / ${VT_ATLAS_SIZE}.0);
}
fn native_vt_coord(
  extent: vec2f,
  address: u32,
  original_uv: vec2f,
  source_dx: vec2f,
  source_dy: vec2f
) -> NativeVtCoord {
  // Finite graph inputs can still overflow during footprint multiplication.
  let dx = clamp(select(vec2f(0.0), source_dx, source_dx == source_dx), vec2f(-1e12), vec2f(1e12));
  let dy = clamp(select(vec2f(0.0), source_dy, source_dy == source_dy), vec2f(-1e12), vec2f(1e12));
  let vx = dx * extent;
  let vy = dy * extent;
  let pmax = max(dot(vx, vx), dot(vy, vy));
  let pmin = min(dot(vx, vx), dot(vy, vy));
  let raw = clamp(select(vec2f(0.0), original_uv, original_uv == original_uv), vec2f(-1e12), vec2f(1e12));
  var uv = clamp(raw, vec2f(0.0), vec2f(1.0));
  var direction = vec2f(1.0);
  for (var axis = 0u; axis < 2u; axis++) {
    let mode = (address >> (axis * 2u)) & 3u;
    if mode == 1u {
      uv[axis] = fract(raw[axis]);
    } else if mode == 2u {
      let wrapped = raw[axis] - floor(raw[axis] * 0.5) * 2.0;
      uv[axis] = select(wrapped, 2.0 - wrapped, wrapped > 1.0);
      direction[axis] = select(1.0, -1.0, wrapped > 1.0);
    }
  }
  return NativeVtCoord(extent, uv, dx * direction, dy * direction, pmax, pmin);
}
fn native_vt_sample(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  levels: u32,
  tail: u32,
  address: u32,
  linear: bool,
  max_aniso: f32,
  original_uv: vec2f,
  source_dx: vec2f,
  source_dy: vec2f
) -> vec4f {
  let extent = vec2f(
    native_material_constant(material, metadata),
    native_material_constant(material, metadata + 1u)
  );
  let coord = native_vt_coord(extent, address, original_uv, source_dx, source_dy);
  return native_vt_sample_coord(table, atlas, filtering, material, metadata, levels, tail, linear, max_aniso, coord);
}
fn native_vt_sample_coord(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  levels: u32,
  tail: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord
) -> vec4f {
  let extent = coord.extent;
  let anisotropy = select(
    1.0,
    min(ceil(coord.pmax / max(coord.pmin, 1e-30)), max_aniso),
    linear && max_aniso > 1.0
  );
  let lambda = clamp(0.5 * log2(max(coord.pmax / max(anisotropy, 1.0), 1e-30)), 0.0, f32(levels - 1u));
  let first = u32(select(floor(lambda + 0.5), floor(lambda), linear));
  let a = native_vt_lookup(table, material, metadata, levels, tail, first, coord.uv);
${
  diagnostic
    ? `  let capture = native_vt_debug_capture(material, metadata);
  if capture {
    native_vt_debug_value = native_vt_debug_hit(first, lambda, a, a, 0.0);
    let mip_extent = max(floor(extent / exp2(f32(first))), vec2f(1.0));
    let within = fract(coord.uv * mip_extent / 128.0) * 128.0;
    let footprint = max((abs(coord.dx) + abs(coord.dy)) * mip_extent, vec2f(1e-5));
    let distance = min(within, vec2f(128.0) - within) / footprint;
    native_vt_debug_edge = first < tail && min(distance.x, distance.y) < 0.8;
  }`
    : ""
}
${trackGiMaterialValidity ? "  native_gi_material_valid = native_gi_material_valid && a.generation != 0u;\n" : ""}  let color = native_vt_physical(atlas, filtering, a, coord.dx, coord.dy, linear);
  let blend = fract(lambda);
  if !linear || first + 1u >= levels || blend <= 0.001 {
    return color;
  }
  let b = native_vt_lookup(table, material, metadata, levels, tail, first + 1u, coord.uv);${trackGiMaterialValidity ? "\n  native_gi_material_valid = native_gi_material_valid && b.generation != 0u;" : ""}
${diagnostic ? `  if capture { native_vt_debug_value = native_vt_debug_hit(first, lambda, a, b, blend); }` : ""}
  if a.page == b.page && a.level == b.level { return color; }
  return mix(color, native_vt_physical(atlas, filtering, b, coord.dx, coord.dy, true), blend);
}
${
  useFastSurface
    ? `fn native_vt_ign(pixel: vec2u, frame: u32) -> f32 {
  let xy = vec2f(pixel) + 5.588238 * f32(frame & 63u);
  return fract(52.9829189 * fract(0.06711056 * xy.x + 0.00583715 * xy.y));
}
fn native_vt_sample_data_coord(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  levels: u32,
  tail: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord
) -> vec4f {
  let anisotropy = select(
    1.0,
    min(ceil(coord.pmax / max(coord.pmin, 1e-30)), max_aniso),
    linear && max_aniso > 1.0
  );
  let lambda = clamp(0.5 * log2(max(coord.pmax / max(anisotropy, 1.0), 1e-30)), 0.0, f32(levels - 1u));
  if (!linear) {
    let hit = native_vt_lookup(table, material, metadata, levels, tail, u32(floor(lambda + 0.5)), coord.uv);
    return native_vt_physical(atlas, filtering, hit, coord.dx, coord.dy, false);
  }
  if (settings.source.w != 0u) {
    let dither = native_vt_ign(native_vt_pixel, settings.dimensions.z) - 0.5;
    let level = u32(clamp(floor(lambda + 0.5 + dither), 0.0, f32(levels - 1u)));
    let hit = native_vt_lookup(table, material, metadata, levels, tail, level, coord.uv);
    return native_vt_physical(atlas, filtering, hit, coord.dx, coord.dy, true);
  }
  let base_level = u32(floor(lambda));
  let blend = fract(lambda);
  if (base_level + 1u >= levels || base_level >= 3u || blend <= 0.125 || blend >= 0.875) {
    let level = min(levels - 1u, u32(floor(lambda + 0.5)));
    let hit = native_vt_lookup(table, material, metadata, levels, tail, level, coord.uv);
    return native_vt_physical(atlas, filtering, hit, coord.dx, coord.dy, true);
  }
  let a = native_vt_lookup(table, material, metadata, levels, tail, base_level, coord.uv);
  let color = native_vt_physical(atlas, filtering, a, coord.dx, coord.dy, true);
  let b = native_vt_lookup(table, material, metadata, levels, tail, base_level + 1u, coord.uv);
  if (a.page == b.page && a.level == b.level) {
    return color;
  }
  return mix(color, native_vt_physical(atlas, filtering, b, coord.dx, coord.dy, true), blend);
}
fn native_vt_sample_color_coord(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  levels: u32,
  tail: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord
) -> vec4f {
  let anisotropy = select(
    1.0,
    min(ceil(coord.pmax / max(coord.pmin, 1e-30)), max_aniso),
    linear && max_aniso > 1.0
  );
  let lambda = clamp(0.5 * log2(max(coord.pmax / max(anisotropy, 1.0), 1e-30)), 0.0, f32(levels - 1u));
  if (!linear) {
    let hit = native_vt_lookup(table, material, metadata, levels, tail, u32(floor(lambda + 0.5)), coord.uv);
    return native_vt_physical(atlas, filtering, hit, coord.dx, coord.dy, false);
  }
  if (settings.source.w != 0u && lambda >= 2.0) {
    let dither = native_vt_ign(native_vt_pixel, settings.dimensions.z) - 0.5;
    let level = u32(clamp(floor(lambda + 0.5 + dither), 0.0, f32(levels - 1u)));
    let hit = native_vt_lookup(table, material, metadata, levels, tail, level, coord.uv);
    return native_vt_physical(atlas, filtering, hit, coord.dx, coord.dy, true);
  }
  let first = u32(floor(lambda));
  let blend = fract(lambda);
  if (first + 1u >= levels || blend <= 0.03125 || blend >= 0.96875) {
    let level = min(levels - 1u, select(first, first + 1u, blend >= 0.96875));
    let hit = native_vt_lookup(table, material, metadata, levels, tail, level, coord.uv);
    return native_vt_physical(atlas, filtering, hit, coord.dx, coord.dy, true);
  }
  let a = native_vt_lookup(table, material, metadata, levels, tail, first, coord.uv);
  let color = native_vt_physical(atlas, filtering, a, coord.dx, coord.dy, true);
  let b = native_vt_lookup(table, material, metadata, levels, tail, first + 1u, coord.uv);
  if (a.page == b.page && a.level == b.level) {
    return color;
  }
  return mix(color, native_vt_physical(atlas, filtering, b, coord.dx, coord.dy, true), blend);
}`
    : `fn native_vt_sample_data_coord(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  levels: u32,
  tail: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord
) -> vec4f {
  return native_vt_sample_coord(table, atlas, filtering, material, metadata, levels, tail, linear, max_aniso, coord);
}
fn native_vt_sample_color_coord(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  levels: u32,
  tail: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord
) -> vec4f {
  return native_vt_sample_coord(table, atlas, filtering, material, metadata, levels, tail, linear, max_aniso, coord);
}`
}
`;
}

export const VIRTUAL_TEXTURE_SAMPLE_WGSL = virtualTextureSampleWgsl();

export const VIRTUAL_TEXTURE_FEEDBACK_WGSL = /* wgsl */ `
@group(2) @binding(1) var<storage, read_write> native_vt_feedback: array<atomic<u32>>;
var<private> native_vt_feedback_active: bool = true;
var<private> native_vt_important: bool = false;
// Direct-mapped workgroup mailbox, zero-initialized by WebGPU. Every occupied
// key owns a global record operation in this dispatch. Collisions only replace
// keys and cause extra records; they can never suppress a different page/kind.
// No barrier: callers may be divergent or return early from Surface.
var<workgroup> native_vt_mailbox: array<atomic<u32>, ${VT_FEEDBACK_MAILBOX_WORDS}>;
fn native_vt_record(page: u32, kind: u32) {
  // Reject out-of-domain IDs before forming a nonzero, nonwrapping key.
  if !native_vt_feedback_active || page >= ${VT_PAGE_CAPACITY}u { return; }
  let key = page * 8u + select(1u, 3u, kind == 2u) + select(0u, 1u, kind == 1u && native_vt_important);
  let bucket = (page ^ (page >> 8u) ^ (page >> 16u)) & 127u;
  let cell = bucket * 2u + select(0u, 1u, kind == 2u);
  if atomicExchange(&native_vt_mailbox[cell], key) == key { return; }
  if atomicLoad(&native_vt_feedback[0u]) == 0u || page >= atomicLoad(&native_vt_feedback[1u]) { return; }
  let word = page >> 5u;
  let mask = 1u << (page & 31u);
  // One additional importance bit, only after workgroup dedup. Distinct
  // mailbox keys let a later central hit promote an earlier peripheral hit.
  if kind == 1u && native_vt_important && atomicLoad(&native_vt_feedback[11u]) != 0u {
    let priority = atomicLoad(&native_vt_feedback[10u]) + word;
    if (atomicLoad(&native_vt_feedback[priority]) & mask) == 0u {
      atomicOr(&native_vt_feedback[priority], mask);
    }
  }
  let bits = atomicLoad(&native_vt_feedback[select(6u, 7u, kind == 2u)]);
  // Bits only grow until all Surface readers complete. A repeated texel can
  // skip the contended RMW; racing first writers still merge without loss.
  if (atomicLoad(&native_vt_feedback[bits + word]) & mask) != 0u { return; }
  if (atomicOr(&native_vt_feedback[bits + word], mask) & mask) != 0u { return; }
  let union_offset = atomicLoad(&native_vt_feedback[8u]);
  if (atomicOr(&native_vt_feedback[union_offset + word], mask) & mask) != 0u { return; }
  let at = atomicAdd(&native_vt_feedback[4u], 1u);
  if at < atomicLoad(&native_vt_feedback[3u]) {
    atomicStore(&native_vt_feedback[atomicLoad(&native_vt_feedback[9u]) + at], page);
  } else {
    atomicStore(&native_vt_feedback[5u], 1u);
  }
}
fn native_vt_record_hit(page: u32) {
  if !native_vt_feedback_active || page >= ${VT_PAGE_CAPACITY}u { return; }
  let key = page * 8u + select(4u, 5u, native_vt_important);
  let cell = ((page ^ (page >> 8u) ^ (page >> 16u)) & 127u) * 2u;
  let previous = atomicExchange(&native_vt_mailbox[cell], key);
  if previous == key || previous == page * 8u + 5u { return; }
  if atomicLoad(&native_vt_feedback[0u]) == 0u || page >= atomicLoad(&native_vt_feedback[1u]) { return; }
  let word = page >> 5u;
  let mask = 1u << (page & 31u);
  if native_vt_important && atomicLoad(&native_vt_feedback[11u]) != 0u {
    let priority = atomicLoad(&native_vt_feedback[10u]) + word;
    if (atomicLoad(&native_vt_feedback[priority]) & mask) == 0u {
      atomicOr(&native_vt_feedback[priority], mask);
    }
  }
  let wanted_bits = atomicLoad(&native_vt_feedback[6u]) + word;
  let used_bits = atomicLoad(&native_vt_feedback[7u]) + word;
  var added = false;
  if (atomicLoad(&native_vt_feedback[wanted_bits]) & mask) == 0u {
    added = (atomicOr(&native_vt_feedback[wanted_bits], mask) & mask) == 0u;
  }
  if (atomicLoad(&native_vt_feedback[used_bits]) & mask) == 0u {
    added = ((atomicOr(&native_vt_feedback[used_bits], mask) & mask) == 0u) || added;
  }
  if !added { return; }
  let union_offset = atomicLoad(&native_vt_feedback[8u]);
  if (atomicOr(&native_vt_feedback[union_offset + word], mask) & mask) != 0u { return; }
  let at = atomicAdd(&native_vt_feedback[4u], 1u);
  if at < atomicLoad(&native_vt_feedback[3u]) {
    atomicStore(&native_vt_feedback[atomicLoad(&native_vt_feedback[9u]) + at], page);
  } else {
    atomicStore(&native_vt_feedback[5u], 1u);
  }
}
`;

/** Fragment-safe feedback: exact global wanted/used/union append, no workgroup state. */
export const VIRTUAL_TEXTURE_FRAGMENT_FEEDBACK_WGSL = /* wgsl */ `
@group(2) @binding(1) var<storage, read_write> native_vt_feedback: array<atomic<u32>>;
var<private> native_vt_feedback_active: bool = true;
var<private> native_vt_important: bool = false;
fn native_vt_record(page: u32, kind: u32) {
  // Reject out-of-domain IDs before forming a nonzero, nonwrapping key.
  if !native_vt_feedback_active || page >= ${VT_PAGE_CAPACITY}u { return; }
  if atomicLoad(&native_vt_feedback[0u]) == 0u || page >= atomicLoad(&native_vt_feedback[1u]) { return; }
  let word = page >> 5u;
  let mask = 1u << (page & 31u);
  if kind == 1u && native_vt_important && atomicLoad(&native_vt_feedback[11u]) != 0u {
    let priority = atomicLoad(&native_vt_feedback[10u]) + word;
    if (atomicLoad(&native_vt_feedback[priority]) & mask) == 0u {
      atomicOr(&native_vt_feedback[priority], mask);
    }
  }
  let bits = atomicLoad(&native_vt_feedback[select(6u, 7u, kind == 2u)]);
  // Bits only grow until all Surface readers complete. A repeated texel can
  // skip the contended RMW; racing first writers still merge without loss.
  if (atomicLoad(&native_vt_feedback[bits + word]) & mask) != 0u { return; }
  if (atomicOr(&native_vt_feedback[bits + word], mask) & mask) != 0u { return; }
  let union_offset = atomicLoad(&native_vt_feedback[8u]);
  if (atomicOr(&native_vt_feedback[union_offset + word], mask) & mask) != 0u { return; }
  let at = atomicAdd(&native_vt_feedback[4u], 1u);
  if at < atomicLoad(&native_vt_feedback[3u]) {
    atomicStore(&native_vt_feedback[atomicLoad(&native_vt_feedback[9u]) + at], page);
  } else {
    atomicStore(&native_vt_feedback[5u], 1u);
  }
}
fn native_vt_record_hit(page: u32) {
  native_vt_record(page, 1u);
  native_vt_record(page, 2u);
}
`;

/** First dispatch writes actual append count to indirect args; the second
 * decorates only actual queue entries with wanted/used transport bits. */
export const VIRTUAL_TEXTURE_FINALIZE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> data: array<atomic<u32>>;
@compute @workgroup_size(1)
fn prepare() {
  let count = min(atomicLoad(&data[4u]), atomicLoad(&data[3u]));
  atomicStore(&data[12u], (count + 63u) / 64u);
  atomicStore(&data[13u], 1u);
  atomicStore(&data[14u], 1u);
}
@compute @workgroup_size(64)
fn finalize(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= min(atomicLoad(&data[4u]), atomicLoad(&data[3u])) { return; }
  let index = atomicLoad(&data[9u]) + id.x;
  let page = atomicLoad(&data[index]);
  let word = page >> 5u;
  let mask = 1u << (page & 31u);
  let wanted = (atomicLoad(&data[atomicLoad(&data[6u]) + word]) & mask) != 0u;
  let used = (atomicLoad(&data[atomicLoad(&data[7u]) + word]) & mask) != 0u;
  let important = atomicLoad(&data[11u]) != 0u && (atomicLoad(&data[atomicLoad(&data[10u]) + word]) & mask) != 0u;
  atomicStore(&data[index], page | select(0u, 0x40000000u, wanted) | select(0u, 0x80000000u, used) | select(0u, 0x20000000u, wanted && important));
}
`;
