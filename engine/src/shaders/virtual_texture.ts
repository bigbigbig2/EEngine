import {
  VT_ATLAS_SIZE,
  VT_TABLE_WIDTH,
  VT_FEEDBACK_MAILBOX_WORDS,
  VT_FEEDBACK_TILE_SLOTS,
  VT_FEEDBACK_MISS_SLOTS,
  VT_FEEDBACK_FALLBACK_SLOTS,
  VT_FEEDBACK_TILE_WORDS,
  VT_PAGE_CAPACITY,
  VT_SLOT_MISSING,
  VT_WANTED,
  VT_USED,
  VT_IMPORTANT,
  VT_PAGE_MASK,
} from "../gpu/VirtualTextureAbi.js";
import { IMAGE_TAIL_ORIGINS } from "../assets/ImageTexturePages.js";
import { NATIVE_SURFACE_DEBUG_MODE, NATIVE_SURFACE_DEBUG_SIGNAL } from "../debug/NativeSurfaceDebug.js";

const TAIL_ORIGINS_WGSL = IMAGE_TAIL_ORIGINS.map(
  ([ox, oy]) => `vec2f(${ox}.0, ${oy}.0)`,
).join(", ");

/** LibVT 464397d9 (MIT), renderVT.frag::mipmapLevel and non-fallback-entry
 * lookup/physical gradients; Wicked 54518f2c (MIT), ShaderTextureSlot::SampleVirtual
 * dual-mip interpolation. Compact 16B per-texture metadata (w0, h0, base0, packed),
 * rgba16uint shared 3-channel PBR page table, and protected packed tail.
 * Notices and unchanged donor source: tests/oracle/reference/vt/. */
export function virtualTextureSampleWgsl(
  diagnostic = false,
  surfaceFast = false,
  trackGiMaterialValidity = false,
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
var<private> native_vt_pixel: vec2u = vec2u(0u);
var<private> native_vt_frame: u32 = 0u;
const NATIVE_VT_TAIL_ORIGINS = array<vec2f, ${IMAGE_TAIL_ORIGINS.length}>(${TAIL_ORIGINS_WGSL});
struct NativeVtMeta {
  w0: u32,
  h0: u32,
  base0: u32,
  levels: u32,
  tail: u32,
  is_sq_pot: bool,
  channel: u32,
}
struct NativeVtLookup {
  slot: u32,
  generation: u32,
  level: u32,
  page: u32,
  local: vec2f,
  extent: vec2f,
}
struct NativeVtGroupLookup {
  slots: vec3u,
  generation: u32,
  level: u32,
  page: u32,
  local: vec2f,
  extent: vec2f,
  base0: u32,
  target_level: u32,
  cached_uv: vec2f,
  cached_pmax: f32,
  cached_pmin: f32,
  cached_aniso: f32,
}
struct NativeVtCoord {
  ${diagnostic ? "extent: vec2f,\n  " : ""}uv: vec2f,
  dx: vec2f,
  dy: vec2f,
  pmax: f32,
  pmin: f32,
}
struct NativeVtPage {
  page: u32,
  extent: vec2f,
  tile: vec2u,
}
fn native_vt_meta(material: u32, metadata: u32) -> NativeVtMeta {
  let w0 = max(1u, u32(native_material_constant(material, metadata)));
  let h0 = max(1u, u32(native_material_constant(material, metadata + 1u)));
  let base0 = u32(native_material_constant(material, metadata + 2u));
  let packed = u32(native_material_constant(material, metadata + 3u));
  return NativeVtMeta(
    w0,
    h0,
    base0,
    max(1u, packed & 31u),
    (packed >> 5u) & 31u,
    (packed & 1024u) != 0u,
    (packed >> 11u) & 3u,
  );
}
fn native_vt_channel_slot(entry: vec4u, channel: u32) -> u32 {
  return select(select(entry.x, entry.y, channel == 1u), entry.z, channel == 2u);
}
fn native_vt_extract_channel(grp: NativeVtGroupLookup, channel: u32) -> NativeVtLookup {
  let slot = select(select(grp.slots.x, grp.slots.y, channel == 1u), grp.slots.z, channel == 2u);
  let gen = select(0u, grp.generation, slot != ${VT_SLOT_MISSING}u);
  return NativeVtLookup(slot, gen, grp.level, grp.page, grp.local, grp.extent);
}
fn native_vt_page_at(vt_meta: NativeVtMeta, level: u32, uv: vec2f) -> NativeVtPage {
  let mw = max(1u, vt_meta.w0 >> level);
  let mh = max(1u, vt_meta.h0 >> level);
  let extent = vec2f(f32(mw), f32(mh));
  let grid_dims = (vec2u(mw, mh) + vec2u(127u)) >> vec2u(7u);
  let tile = min(vec2u(floor(uv * extent * (1.0 / 128.0))), grid_dims - vec2u(1u));
  let eff = min(level, vt_meta.tail);
  var base = vt_meta.base0;
  if (vt_meta.is_sq_pot) {
    let g0 = vt_meta.w0 >> 7u;
    let g2 = g0 * g0;
    base += ((g2 - (g2 >> (2u * eff))) * 4u) / 3u;
  } else {
    for (var m = 0u; m < eff; m++) {
      let lw = max(1u, vt_meta.w0 >> m);
      let lh = max(1u, vt_meta.h0 >> m);
      base += ((lw + 127u) >> 7u) * ((lh + 127u) >> 7u);
    }
  }
  let page = base + select(tile.y * grid_dims.x + tile.x, 0u, level >= vt_meta.tail);
  return NativeVtPage(page, extent, tile);
}
fn native_vt_build_lookup(
  vt_meta: NativeVtMeta,
  used: NativeVtPage,
  level: u32,
  slot: u32,
  generation: u32,
  uv: vec2f,
) -> NativeVtLookup {
  let tail_idx = min(level - min(level, vt_meta.tail), ${IMAGE_TAIL_ORIGINS.length - 1}u);
  let origin = select(vec2f(0.0), NATIVE_VT_TAIL_ORIGINS[tail_idx], level >= vt_meta.tail);
  let local = uv * used.extent - select(vec2f(used.tile) * 128.0, vec2f(0.0), level >= vt_meta.tail) + origin + 8.0;
  return NativeVtLookup(slot, generation, level, used.page, local, used.extent);
}
fn native_vt_build_group_lookup(
  vt_meta: NativeVtMeta,
  used: NativeVtPage,
  level: u32,
  slots: vec3u,
  generation: u32,
  target_level: u32,
  uv: vec2f,
) -> NativeVtGroupLookup {
  let tail_idx = min(level - min(level, vt_meta.tail), ${IMAGE_TAIL_ORIGINS.length - 1}u);
  let origin = select(vec2f(0.0), NATIVE_VT_TAIL_ORIGINS[tail_idx], level >= vt_meta.tail);
  let local = uv * used.extent - select(vec2f(used.tile) * 128.0, vec2f(0.0), level >= vt_meta.tail) + origin + 8.0;
  return NativeVtGroupLookup(slots, generation, level, used.page, local, used.extent, vt_meta.base0, target_level, uv, -1.0, -1.0, -1.0);
}
fn native_vt_lookup_miss(
  table: texture_2d_array<u32>,
  vt_meta: NativeVtMeta,
  target_level: u32,
  target_info: NativeVtPage,
  target_entry: vec4u,
  uv: vec2f,
) -> NativeVtLookup {
  var level = target_level;
  var found_info = target_info;
  var found = false;
  var slot = 0u;
  var generation = 0u;
  var resident_level = target_level;
  let target_slot = native_vt_channel_slot(target_entry, vt_meta.channel);
  let target_gen = target_entry.w >> 5u;
  let target_straddle = (target_entry.w & 16u) != 0u;
  if (target_slot != ${VT_SLOT_MISSING}u && target_gen != 0u && !target_straddle) {
    found = true;
    slot = target_slot;
    generation = target_gen;
    resident_level = target_entry.w & 15u;
  } else {
    level = target_level + 1u;
    while (level <= vt_meta.tail && level < vt_meta.levels) {
      let info = native_vt_page_at(vt_meta, level, uv);
      let entry = textureLoad(
        table,
        vec2i(i32(info.page & ${VT_TABLE_WIDTH - 1}u), i32(info.page >> 10u)),
        0,
        0,
      );
      let s = native_vt_channel_slot(entry, vt_meta.channel);
      let g = entry.w >> 5u;
      let straddle = (entry.w & 16u) != 0u;
      if (s != ${VT_SLOT_MISSING}u && g != 0u && !straddle) {
        found = true;
        found_info = info;
        slot = s;
        generation = g;
        resident_level = entry.w & 15u;
        break;
      }
      level += 1u;
    }
  }
  ${useFastSurface ? "native_vt_record(target_info.page, 1u);" : ""}
  if (!found) {
    return NativeVtLookup(0u, 0u, target_level, 0u, vec2f(0.0), vec2f(1.0));
  }
  let used_level = resident_level;
  var used = found_info;
  if (used_level != level) {
    used = native_vt_page_at(vt_meta, used_level, uv);
  }
  native_vt_record(used.page, 2u);
  return native_vt_build_lookup(vt_meta, used, used_level, slot, generation, uv);
}
fn native_vt_lookup(
  table: texture_2d_array<u32>,
  material: u32,
  metadata: u32,
  target_level: u32,
  uv: vec2f,
) -> NativeVtLookup {
  let vt_meta = native_vt_meta(material, metadata);
  let target_info = native_vt_page_at(vt_meta, target_level, uv);
  ${useFastSurface ? "" : "native_vt_record(target_info.page, 1u);"}
  let entry = textureLoad(
    table,
    vec2i(i32(target_info.page & ${VT_TABLE_WIDTH - 1}u), i32(target_info.page >> 10u)),
    0,
    0,
  );
  let slot = native_vt_channel_slot(entry, vt_meta.channel);
  let generation = entry.w >> 5u;
  let straddle = (entry.w & 16u) != 0u;
  let resident_level = entry.w & 15u;
  if (
    slot != ${VT_SLOT_MISSING}u &&
    generation != 0u &&
    !straddle &&
    (target_level >= vt_meta.tail || resident_level == target_level)
  ) {
    ${useFastSurface ? "native_vt_record_hit(target_info.page);" : "native_vt_record(target_info.page, 2u);"}
    return native_vt_build_lookup(vt_meta, target_info, target_level, slot, generation, uv);
  }
  return native_vt_lookup_miss(table, vt_meta, target_level, target_info, entry, uv);
}
fn native_vt_lookup_group_miss(
  table: texture_2d_array<u32>,
  vt_meta: NativeVtMeta,
  target_level: u32,
  target_info: NativeVtPage,
  target_entry: vec4u,
  uv: vec2f,
) -> NativeVtGroupLookup {
  var level = target_level;
  var found_info = target_info;
  var found = false;
  var slots = vec3u(${VT_SLOT_MISSING}u);
  var generation = 0u;
  var resident_level = target_level;
  let target_slot = native_vt_channel_slot(target_entry, vt_meta.channel);
  let target_gen = target_entry.w >> 5u;
  let target_straddle = (target_entry.w & 16u) != 0u;
  if (target_slot != ${VT_SLOT_MISSING}u && target_gen != 0u && !target_straddle) {
    found = true;
    slots = target_entry.xyz;
    generation = target_gen;
    resident_level = target_entry.w & 15u;
  } else {
    level = target_level + 1u;
    while (level <= vt_meta.tail && level < vt_meta.levels) {
      let info = native_vt_page_at(vt_meta, level, uv);
      let entry = textureLoad(
        table,
        vec2i(i32(info.page & ${VT_TABLE_WIDTH - 1}u), i32(info.page >> 10u)),
        0,
        0,
      );
      let s = native_vt_channel_slot(entry, vt_meta.channel);
      let g = entry.w >> 5u;
      let straddle = (entry.w & 16u) != 0u;
      if (s != ${VT_SLOT_MISSING}u && g != 0u && !straddle) {
        found = true;
        found_info = info;
        slots = entry.xyz;
        generation = g;
        resident_level = entry.w & 15u;
        break;
      }
      level += 1u;
    }
  }
  ${useFastSurface ? "native_vt_record(target_info.page, 1u);" : ""}
  if (!found) {
    return NativeVtGroupLookup(vec3u(${VT_SLOT_MISSING}u), 0u, target_level, 0u, vec2f(0.0), vec2f(1.0), vt_meta.base0, target_level, uv, -1.0, -1.0, -1.0);
  }
  let used_level = resident_level;
  var used = found_info;
  if (used_level != level) {
    used = native_vt_page_at(vt_meta, used_level, uv);
  }
  native_vt_record(used.page, 2u);
  return native_vt_build_group_lookup(vt_meta, used, used_level, slots, generation, target_level, uv);
}
fn native_vt_lookup_group(
  table: texture_2d_array<u32>,
  vt_meta: NativeVtMeta,
  target_level: u32,
  uv: vec2f,
) -> NativeVtGroupLookup {
  let target_info = native_vt_page_at(vt_meta, target_level, uv);
  ${useFastSurface ? "" : "native_vt_record(target_info.page, 1u);"}
  let entry = textureLoad(
    table,
    vec2i(i32(target_info.page & ${VT_TABLE_WIDTH - 1}u), i32(target_info.page >> 10u)),
    0,
    0,
  );
  let slot = native_vt_channel_slot(entry, vt_meta.channel);
  let generation = entry.w >> 5u;
  let straddle = (entry.w & 16u) != 0u;
  let resident_level = entry.w & 15u;
  if (
    slot != ${VT_SLOT_MISSING}u &&
    generation != 0u &&
    !straddle &&
    (target_level >= vt_meta.tail || resident_level == target_level)
  ) {
    ${useFastSurface ? "native_vt_record_hit(target_info.page);" : "native_vt_record(target_info.page, 2u);"}
    return native_vt_build_group_lookup(vt_meta, target_info, target_level, entry.xyz, generation, target_level, uv);
  }
  return native_vt_lookup_group_miss(table, vt_meta, target_level, target_info, entry, uv);
}
fn native_vt_lookup_cold(
  table: texture_2d_array<u32>,
  vt_meta: NativeVtMeta,
  target_level: u32,
  uv: vec2f,
) -> NativeVtLookup {
  var level = target_level;
  var target_info = NativeVtPage(0u, vec2f(1.0), vec2u(0u));
  var found_info = NativeVtPage(0u, vec2f(1.0), vec2u(0u));
  var found = false;
  var slot = 0u;
  var generation = 0u;
  var resident_level = target_level;
  loop {
    let info = native_vt_page_at(vt_meta, level, uv);
    if (level == target_level) {
      target_info = info;
      ${useFastSurface ? "" : "native_vt_record(target_info.page, 1u);"}
    }
    let entry = textureLoad(
      table,
      vec2i(i32(info.page & ${VT_TABLE_WIDTH - 1}u), i32(info.page >> 10u)),
      0,
      0,
    );
    let s = native_vt_channel_slot(entry, vt_meta.channel);
    let g = entry.w >> 5u;
    let straddle = (entry.w & 16u) != 0u;
    if (s != ${VT_SLOT_MISSING}u && g != 0u && !straddle) {
      found = true;
      found_info = info;
      slot = s;
      generation = g;
      resident_level = entry.w & 15u;
      break;
    }
    level += 1u;
    if (level > vt_meta.tail || level >= vt_meta.levels) {
      break;
    }
  }
  let hit = found && level == target_level && (target_level >= vt_meta.tail || resident_level == target_level);
  ${
    useFastSurface
      ? `if (hit) {
    native_vt_record_hit(target_info.page);
  } else {
    native_vt_record(target_info.page, 1u);
  }`
      : ""
  }
  if (!found) {
    return NativeVtLookup(0u, 0u, target_level, 0u, vec2f(0.0), vec2f(1.0));
  }
  let used_level = select(resident_level, target_level, hit);
  var used = target_info;
  if (!hit) {
    if (used_level == level) {
      used = found_info;
    } else {
      used = native_vt_page_at(vt_meta, used_level, uv);
    }
  }
  ${
    useFastSurface
      ? `if (!hit) {
    native_vt_record(used.page, 2u);
  }`
      : "native_vt_record(used.page, 2u);"
  }
  return native_vt_build_lookup(vt_meta, used, used_level, slot, generation, uv);
}
fn native_vt_physical(atlas: texture_2d_array<f32>, filtering: sampler,
    hit: NativeVtLookup, dx: vec2f, dy: vec2f, linear: bool) -> vec4f {
  if hit.generation == 0u { return vec4f(0.0); }
  let inv_atlas = ${1 / VT_ATLAS_SIZE};
  let slot = hit.slot & 255u;
  let offset = vec2f(f32(slot & 15u), f32(slot >> 4u)) * 144.0;
  let coordinate = (offset + hit.local) * inv_atlas;
  let layer = i32(hit.slot >> 8u);
  // A 1x1 virtual level has a constant cooked gutter. Arbitrarily large
  // derivatives at this terminal mip must not escape into adjacent tail cells.
  if !linear || all(hit.extent == vec2f(1.0)) {
    return textureSampleLevel(atlas, filtering, coordinate, layer, 0.0);
  }
  let grad_scale = hit.extent * inv_atlas;
  var pdx = dx * grad_scale;
  var pdy = dy * grad_scale;
  // Clamp physical gradients so hardware 8x anisotropic taps stay strictly inside the 8-px tile gutter.
  let max_grad = ${15.0 / VT_ATLAS_SIZE};
  let gmax = max(length(pdx), length(pdy));
  if (gmax > max_grad) {
    let clamp_s = max_grad / gmax;
    pdx *= clamp_s;
    pdy *= clamp_s;
  }
  return textureSampleGrad(atlas, filtering, coordinate, layer, pdx, pdy);
}
fn native_vt_physical_fast(atlas: texture_2d_array<f32>, filtering: sampler,
    hit: NativeVtLookup, dx: vec2f, dy: vec2f, linear: bool, isotropic: bool) -> vec4f {
  if hit.generation == 0u { return vec4f(0.0); }
  let inv_atlas = ${1 / VT_ATLAS_SIZE};
  let slot = hit.slot & 255u;
  let offset = vec2f(f32(slot & 15u), f32(slot >> 4u)) * 144.0;
  let coordinate = (offset + hit.local) * inv_atlas;
  let layer = i32(hit.slot >> 8u);
  // Single-mip physical atlas: nearly isotropic footprints (pmax/pmin <= 1.20) use exact 1-tap hardware
  // bilinear (0 gradient clamp ALU, 0 multi-tap aniso overhead), while oblique angles keep 8x aniso.
  if !linear || isotropic || all(hit.extent == vec2f(1.0)) {
    return textureSampleLevel(atlas, filtering, coordinate, layer, 0.0);
  }
  let grad_scale = hit.extent * inv_atlas;
  var pdx = dx * grad_scale;
  var pdy = dy * grad_scale;
  let max_grad = ${15.0 / VT_ATLAS_SIZE};
  let gmax2 = max(dot(pdx, pdx), dot(pdy, pdy));
  if (gmax2 > max_grad * max_grad) {
    let clamp_s = max_grad * inverseSqrt(gmax2);
    pdx *= clamp_s;
    pdy *= clamp_s;
  }
  return textureSampleGrad(atlas, filtering, coordinate, layer, pdx, pdy);
}
fn native_vt_coord(
  extent: vec2f,
  address: u32,
  original_uv: vec2f,
  source_dx: vec2f,
  source_dy: vec2f,
) -> NativeVtCoord {
  // Finite graph inputs can still overflow during footprint multiplication.
  let dx = clamp(select(vec2f(0.0), source_dx, source_dx == source_dx), vec2f(-1e12), vec2f(1e12));
  let dy = clamp(select(vec2f(0.0), source_dy, source_dy == source_dy), vec2f(-1e12), vec2f(1e12));
  let vx = dx * extent;
  let vy = dy * extent;
  // True eigenvalues of J*transpose(J): screen-rotation invariant linear major/minor footprint axes.
  let ja = vx.x * vx.x + vy.x * vy.x;
  let jb = vx.x * vx.y + vy.x * vy.y;
  let jc = vx.y * vx.y + vy.y * vy.y;
  let jdisc = sqrt(max(0.0, (ja - jc) * (ja - jc) + 4.0 * jb * jb));
  let pmax = sqrt(max(0.0, (ja + jc + jdisc) * 0.5));
  let pmin = sqrt(max(0.0, (ja + jc - jdisc) * 0.5));
  let raw = clamp(select(vec2f(0.0), original_uv, original_uv == original_uv), vec2f(-1e12), vec2f(1e12));
  // Fast path for repeat/repeat (mode_u=1, mode_v=1 => address=5): avoids axis loop & dynamic indexing.
  if (address == 5u) {
    return NativeVtCoord(${diagnostic ? "extent, " : ""}fract(raw), dx, dy, pmax, pmin);
  }
  let mode_x = address & 3u;
  let mode_y = (address >> 2u) & 3u;
  var uv = clamp(raw, vec2f(0.0), vec2f(1.0));
  var direction = vec2f(1.0);
  if (mode_x == 1u) {
    uv.x = fract(raw.x);
  } else if (mode_x == 2u) {
    let wrapped_x = raw.x - floor(raw.x * 0.5) * 2.0;
    uv.x = select(wrapped_x, 2.0 - wrapped_x, wrapped_x > 1.0);
    direction.x = select(1.0, -1.0, wrapped_x > 1.0);
  }
  if (mode_y == 1u) {
    uv.y = fract(raw.y);
  } else if (mode_y == 2u) {
    let wrapped_y = raw.y - floor(raw.y * 0.5) * 2.0;
    uv.y = select(wrapped_y, 2.0 - wrapped_y, wrapped_y > 1.0);
    direction.y = select(1.0, -1.0, wrapped_y > 1.0);
  }
  return NativeVtCoord(${diagnostic ? "extent, " : ""}uv, dx * direction, dy * direction, pmax, pmin);
}
fn native_vt_transform_coord(
  material: u32,
  transform_slot: u32,
  metadata: u32,
  sampler_slot: u32,
  share_slot: u32,
  c: vec2f,
  dx: vec2f,
  dy: vec2f,
) -> NativeVtCoord {
  let extent = vec2f(native_material_constant(material, metadata), native_material_constant(material, metadata + 1u));
  let address = u32(native_material_constant(material, sampler_slot)) & 15u;
  let share = u32(native_material_constant(material, share_slot));
  var tc = c;
  var tdx = dx;
  var tdy = dy;
  if ((share & 8u) == 0u) {
    let offset = vec2f(
      native_material_constant(material, transform_slot),
      native_material_constant(material, transform_slot + 1u),
    );
    let scale = vec2f(
      native_material_constant(material, transform_slot + 2u),
      native_material_constant(material, transform_slot + 3u),
    );
    let rot = vec2f(
      native_material_constant(material, transform_slot + 4u),
      native_material_constant(material, transform_slot + 5u),
    );
    let sc = c * scale;
    let sdx = dx * scale;
    let sdy = dy * scale;
    tc = offset + vec2f(rot.x * sc.x - rot.y * sc.y, rot.y * sc.x + rot.x * sc.y);
    tdx = vec2f(rot.x * sdx.x - rot.y * sdx.y, rot.y * sdx.x + rot.x * sdx.y);
    tdy = vec2f(rot.x * sdy.x - rot.y * sdy.y, rot.y * sdy.x + rot.x * sdy.y);
  }
  return native_vt_coord(extent, address, tc, tdx, tdy);
}
fn native_vt_shared_coord(
  material: u32,
  transform_slot: u32,
  metadata: u32,
  sampler_slot: u32,
  share_slot: u32,
  c: vec2f,
  dx: vec2f,
  dy: vec2f,
  leader: NativeVtCoord,
) -> NativeVtCoord {
  if ((u32(native_material_constant(material, share_slot)) & 1u) != 0u) {
    return leader;
  }
  return native_vt_transform_coord(material, transform_slot, metadata, sampler_slot, share_slot, c, dx, dy);
}
fn native_vt_sample(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  address: u32,
  linear: bool,
  max_aniso: f32,
  original_uv: vec2f,
  source_dx: vec2f,
  source_dy: vec2f,
) -> vec4f {
  let extent = vec2f(
    native_material_constant(material, metadata),
    native_material_constant(material, metadata + 1u),
  );
  let coord = native_vt_coord(extent, address, original_uv, source_dx, source_dy);
  return native_vt_sample_coord(table, atlas, filtering, material, metadata, linear, max_aniso, coord);
}
fn native_vt_sample_coord(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord,
) -> vec4f {
  let vt_meta = native_vt_meta(material, metadata);
  ${diagnostic ? "let extent = coord.extent;" : ""}
  let anisotropy = select(
    1.0,
    clamp(coord.pmax / max(coord.pmin, 1e-12), 1.0, max_aniso),
    linear && max_aniso > 1.0,
  );
  let lambda = clamp(log2(max(coord.pmax / anisotropy, 1e-12)), 0.0, f32(vt_meta.levels - 1u));
  let first = u32(select(floor(lambda + 0.5), floor(lambda), linear));
  let a = native_vt_lookup(table, material, metadata, first, coord.uv);
${
  diagnostic
    ? `  let capture = native_vt_debug_capture(material, metadata);
  if capture {
    native_vt_debug_value = native_vt_debug_hit(first, lambda, a, a, 0.0);
    let mip_extent = max(floor(extent / exp2(f32(first))), vec2f(1.0));
    let within = fract(coord.uv * mip_extent / 128.0) * 128.0;
    let footprint = max((abs(coord.dx) + abs(coord.dy)) * mip_extent, vec2f(1e-5));
    let distance = min(within, vec2f(128.0) - within) / footprint;
    native_vt_debug_edge = first < vt_meta.tail && min(distance.x, distance.y) < 0.8;
  }`
    : ""
}
${trackGiMaterialValidity ? "  native_gi_material_valid = native_gi_material_valid && a.generation != 0u;\n" : ""}  let color = native_vt_physical(atlas, filtering, a, coord.dx, coord.dy, linear);
  let blend = fract(lambda);
  if !linear || first + 1u >= vt_meta.levels || blend <= 0.001 {
    return color;
  }
  let b = native_vt_lookup(table, material, metadata, first + 1u, coord.uv);${trackGiMaterialValidity ? "\n  native_gi_material_valid = native_gi_material_valid && b.generation != 0u;" : ""}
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
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord,
) -> vec4f {
  let vt_meta = native_vt_meta(material, metadata);
  let anisotropy = select(
    1.0,
    clamp(coord.pmax / max(coord.pmin, 1e-12), 1.0, max_aniso),
    linear && max_aniso > 1.0,
  );
  let lambda = clamp(log2(max(coord.pmax / anisotropy, 1e-12)) + bitcast<f32>(settings.source.x), 0.0, f32(vt_meta.levels - 1u));
  var level_a = 0u;
  var level_b = 0u;
  var blend = 0.0;
  var two_levels = false;
  // Data maps (normals / ORM) must use exact continuous trilinear filtering rather than per-pixel IGN
  // stochastic mip dithering: dithering adjacent pixels across mip k and k+1 injects cross-mip jumps into
  // dpdx(mapped_normal - normal), inflating Specular AA variance and introducing non-linear shading bias.
  let is_iso = anisotropy <= 1.20;
  if (!linear) {
    level_a = u32(floor(lambda + 0.5));
  } else {
    let first = u32(floor(lambda));
    blend = fract(lambda);
    if (first + 1u >= vt_meta.levels || blend <= 0.0625 || blend >= 0.9375) {
      level_a = min(vt_meta.levels - 1u, select(first, first + 1u, blend >= 0.9375));
    } else {
      level_a = first;
      level_b = first + 1u;
      two_levels = true;
    }
  }
  let a = native_vt_lookup(table, material, metadata, level_a, coord.uv);
  let color = native_vt_physical_fast(atlas, filtering, a, coord.dx, coord.dy, linear, is_iso);
  if (!two_levels) {
    return color;
  }
  let b = native_vt_lookup_cold(table, vt_meta, level_b, coord.uv);
  if (a.page == b.page && a.level == b.level) {
    return color;
  }
  return mix(color, native_vt_physical_fast(atlas, filtering, b, coord.dx, coord.dy, true, is_iso), blend);
}
fn native_vt_sample_color_coord(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord,
) -> vec4f {
  let vt_meta = native_vt_meta(material, metadata);
  let anisotropy = select(
    1.0,
    clamp(coord.pmax / max(coord.pmin, 1e-12), 1.0, max_aniso),
    linear && max_aniso > 1.0,
  );
  let is_iso = anisotropy <= 1.20;
  let lambda = clamp(log2(max(coord.pmax / anisotropy, 1e-12)) + bitcast<f32>(settings.source.x), 0.0, f32(vt_meta.levels - 1u));
  var level_a = 0u;
  var level_b = 0u;
  var blend = 0.0;
  var two_levels = false;
  if (!linear) {
    level_a = u32(floor(lambda + 0.5));
  } else if ((settings.source.w & 1u) != 0u) {
    let dither = native_vt_ign(native_vt_pixel, native_vt_frame) - 0.5;
    level_a = u32(clamp(floor(lambda + 0.5 + dither), 0.0, f32(vt_meta.levels - 1u)));
  } else {
    let first = u32(floor(lambda));
    blend = fract(lambda);
    if (first + 1u >= vt_meta.levels || blend <= 0.0625 || blend >= 0.9375) {
      level_a = min(vt_meta.levels - 1u, select(first, first + 1u, blend >= 0.9375));
    } else {
      level_a = first;
      level_b = first + 1u;
      two_levels = true;
    }
  }
  let a = native_vt_lookup(table, material, metadata, level_a, coord.uv);
  let color = native_vt_physical_fast(atlas, filtering, a, coord.dx, coord.dy, linear, is_iso);
  if (!two_levels) {
    return color;
  }
  let b = native_vt_lookup_cold(table, vt_meta, level_b, coord.uv);
  if (a.page == b.page && a.level == b.level) {
    return color;
  }
  return mix(color, native_vt_physical_fast(atlas, filtering, b, coord.dx, coord.dy, true, is_iso), blend);
}
fn native_vt_sample_data_group(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord,
  grp: ptr<function, NativeVtGroupLookup>,
) -> vec4f {
  let vt_meta = native_vt_meta(material, metadata);
  // Normal maps always evaluate continuous trilinear filtering so dpdx(mapped_normal - normal) stays free
  // of cross-mip jumps, while reusing *grp whether the dithered color leader cached level_a or level_b.
  let anisotropy = select(
    1.0,
    clamp(coord.pmax / max(coord.pmin, 1e-12), 1.0, max_aniso),
    linear && max_aniso > 1.0,
  );
  let is_iso = anisotropy <= 1.20;
  let lambda = clamp(log2(max(coord.pmax / anisotropy, 1e-12)) + bitcast<f32>(settings.source.x), 0.0, f32(vt_meta.levels - 1u));
  var level_a = 0u;
  var level_b = 0u;
  var blend = 0.0;
  var two_levels = false;
  if (!linear) {
    level_a = u32(floor(lambda + 0.5));
  } else {
    let first = u32(floor(lambda));
    blend = fract(lambda);
    if (first + 1u >= vt_meta.levels || blend <= 0.0625 || blend >= 0.9375) {
      level_a = min(vt_meta.levels - 1u, select(first, first + 1u, blend >= 0.9375));
    } else {
      level_a = first;
      level_b = first + 1u;
      two_levels = true;
    }
  }
  let grp_same_uv = (*grp).generation != 0u && (*grp).base0 == vt_meta.base0 && all((*grp).cached_uv == coord.uv);
  let reuse_b = two_levels && grp_same_uv && (*grp).target_level == level_b;
  var a: NativeVtLookup;
  var b: NativeVtLookup;
  if (reuse_b) {
    // Keep *grp intact at level_b so subsequent color/ORM channels still hit *grp, and avoid re-reading level_b.
    b = native_vt_extract_channel(*grp, vt_meta.channel);
    a = native_vt_lookup_cold(table, vt_meta, level_a, coord.uv);
  } else {
    if (!grp_same_uv || (*grp).target_level != level_a) {
      *grp = native_vt_lookup_group(table, vt_meta, level_a, coord.uv);
      (*grp).cached_pmax = coord.pmax;
      (*grp).cached_pmin = coord.pmin;
      (*grp).cached_aniso = max_aniso;
    }
    a = native_vt_extract_channel(*grp, vt_meta.channel);
    if (two_levels) {
      b = native_vt_lookup_cold(table, vt_meta, level_b, coord.uv);
    }
  }
  let color = native_vt_physical_fast(atlas, filtering, a, coord.dx, coord.dy, linear, is_iso);
  if (!two_levels) {
    return color;
  }
  if (a.page == b.page && a.level == b.level) {
    return color;
  }
  return mix(color, native_vt_physical_fast(atlas, filtering, b, coord.dx, coord.dy, true, is_iso), blend);
}
fn native_vt_sample_color_group(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord,
  grp: ptr<function, NativeVtGroupLookup>,
) -> vec4f {
  let vt_meta = native_vt_meta(material, metadata);
  if (
    (settings.source.w & 1u) != 0u &&
    linear &&
    (*grp).generation != 0u &&
    (*grp).base0 == vt_meta.base0 &&
    (*grp).cached_pmax == coord.pmax &&
    (*grp).cached_pmin == coord.pmin &&
    (*grp).cached_aniso == max_aniso &&
    all((*grp).cached_uv == coord.uv)
  ) {
    let a = native_vt_extract_channel(*grp, vt_meta.channel);
    let is_iso_fast = max_aniso <= 1.0 || coord.pmax <= coord.pmin * 1.20;
    return native_vt_physical_fast(atlas, filtering, a, coord.dx, coord.dy, true, is_iso_fast);
  }
  let anisotropy = select(
    1.0,
    clamp(coord.pmax / max(coord.pmin, 1e-12), 1.0, max_aniso),
    linear && max_aniso > 1.0,
  );
  let is_iso = anisotropy <= 1.20;
  let lambda = clamp(log2(max(coord.pmax / anisotropy, 1e-12)) + bitcast<f32>(settings.source.x), 0.0, f32(vt_meta.levels - 1u));
  var level_a = 0u;
  var level_b = 0u;
  var blend = 0.0;
  var two_levels = false;
  if (!linear) {
    level_a = u32(floor(lambda + 0.5));
  } else if ((settings.source.w & 1u) != 0u) {
    let dither = native_vt_ign(native_vt_pixel, native_vt_frame) - 0.5;
    level_a = u32(clamp(floor(lambda + 0.5 + dither), 0.0, f32(vt_meta.levels - 1u)));
  } else {
    let first = u32(floor(lambda));
    blend = fract(lambda);
    if (first + 1u >= vt_meta.levels || blend <= 0.0625 || blend >= 0.9375) {
      level_a = min(vt_meta.levels - 1u, select(first, first + 1u, blend >= 0.9375));
    } else {
      level_a = first;
      level_b = first + 1u;
      two_levels = true;
    }
  }
  if ((*grp).generation == 0u || (*grp).base0 != vt_meta.base0 || (*grp).target_level != level_a || any((*grp).cached_uv != coord.uv)) {
    *grp = native_vt_lookup_group(table, vt_meta, level_a, coord.uv);
    (*grp).cached_pmax = coord.pmax;
    (*grp).cached_pmin = coord.pmin;
    (*grp).cached_aniso = max_aniso;
  }
  let a = native_vt_extract_channel(*grp, vt_meta.channel);
  let color = native_vt_physical_fast(atlas, filtering, a, coord.dx, coord.dy, linear, is_iso);
  if (!two_levels) {
    return color;
  }
  let b = native_vt_lookup_cold(table, vt_meta, level_b, coord.uv);
  if (a.page == b.page && a.level == b.level) {
    return color;
  }
  return mix(color, native_vt_physical_fast(atlas, filtering, b, coord.dx, coord.dy, true, is_iso), blend);
}`
    : `fn native_vt_sample_data_coord(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord,
) -> vec4f {
  return native_vt_sample_coord(table, atlas, filtering, material, metadata, linear, max_aniso, coord);
}
fn native_vt_sample_color_coord(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord,
) -> vec4f {
  return native_vt_sample_coord(table, atlas, filtering, material, metadata, linear, max_aniso, coord);
}
fn native_vt_sample_data_group(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord,
  grp: ptr<function, NativeVtGroupLookup>,
) -> vec4f {
  return native_vt_sample_coord(table, atlas, filtering, material, metadata, linear, max_aniso, coord);
}
fn native_vt_sample_color_group(
  table: texture_2d_array<u32>,
  atlas: texture_2d_array<f32>,
  filtering: sampler,
  material: u32,
  metadata: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord,
  grp: ptr<function, NativeVtGroupLookup>,
) -> vec4f {
  return native_vt_sample_coord(table, atlas, filtering, material, metadata, linear, max_aniso, coord);
}`
}
struct NativeVtPair {
  a: NativeVtLookup,
  b: NativeVtLookup,
  blend: f32,
  two_levels: bool,
}
fn native_vt_resolve_pair(
  table: texture_2d_array<u32>,
  material: u32,
  metadata: u32,
  linear: bool,
  max_aniso: f32,
  coord: NativeVtCoord,
  use_group: bool,
  grp: ptr<function, NativeVtGroupLookup>,
) -> NativeVtPair {
  let vt_meta = native_vt_meta(material, metadata);
  ${diagnostic ? "let extent = coord.extent;" : ""}
  let anisotropy = select(
    1.0,
    clamp(coord.pmax / max(coord.pmin, 1e-12), 1.0, max_aniso),
    linear && max_aniso > 1.0,
  );
  let lambda = clamp(
    log2(max(coord.pmax / anisotropy, 1e-12))${useFastSurface ? " + bitcast<f32>(settings.source.x)" : ""},
    0.0,
    f32(vt_meta.levels - 1u),
  );
  var level_a = 0u;
  var level_b = 0u;
  var blend = 0.0;
  var two_levels = false;
${
  useFastSurface
    ? `  if (!linear) {
    level_a = u32(floor(lambda + 0.5));
  } else if ((settings.source.w & 1u) != 0u) {
    let dither = native_vt_ign(native_vt_pixel, native_vt_frame) - 0.5;
    level_a = u32(clamp(floor(lambda + 0.5 + dither), 0.0, f32(vt_meta.levels - 1u)));
  } else {
    let first = u32(floor(lambda));
    blend = fract(lambda);
    if (first + 1u >= vt_meta.levels || blend <= 0.03125 || blend >= 0.96875) {
      level_a = min(vt_meta.levels - 1u, select(first, first + 1u, blend >= 0.96875));
    } else {
      level_a = first;
      level_b = first + 1u;
      two_levels = true;
    }
  }`
    : `  level_a = u32(select(floor(lambda + 0.5), floor(lambda), linear));
  blend = fract(lambda);
  if (linear && level_a + 1u < vt_meta.levels && blend > 0.001) {
    level_b = level_a + 1u;
    two_levels = true;
  }`
}
  var a: NativeVtLookup;
  if (use_group) {
    if ((*grp).generation == 0u || (*grp).base0 != vt_meta.base0 || (*grp).target_level != level_a) {
      *grp = native_vt_lookup_group(table, vt_meta, level_a, coord.uv);
    }
    a = native_vt_extract_channel(*grp, vt_meta.channel);
  } else {
    a = native_vt_lookup(table, material, metadata, level_a, coord.uv);
  }
${
  diagnostic
    ? `  let capture = native_vt_debug_capture(material, metadata);
  if (capture) {
    native_vt_debug_value = native_vt_debug_hit(level_a, lambda, a, a, 0.0);
    let mip_extent = max(floor(extent / exp2(f32(level_a))), vec2f(1.0));
    let within = fract(coord.uv * mip_extent / 128.0) * 128.0;
    let footprint = max((abs(coord.dx) + abs(coord.dy)) * mip_extent, vec2f(1e-5));
    let distance = min(within, vec2f(128.0) - within) / footprint;
    native_vt_debug_edge = level_a < vt_meta.tail && min(distance.x, distance.y) < 0.8;
  }`
    : ""
}
${trackGiMaterialValidity ? "  native_gi_material_valid = native_gi_material_valid && a.generation != 0u;\n" : ""}  var b = a;
  if (two_levels) {
    b = ${useFastSurface ? "native_vt_lookup_cold(table, vt_meta, level_b, coord.uv)" : "native_vt_lookup(table, material, metadata, level_b, coord.uv)"};
${trackGiMaterialValidity ? "    native_gi_material_valid = native_gi_material_valid && b.generation != 0u;\n" : ""}${diagnostic ? "    if (capture) { native_vt_debug_value = native_vt_debug_hit(level_a, lambda, a, b, blend); }\n" : ""}    if (a.page == b.page && a.level == b.level) {
      two_levels = false;
    }
  }
  if (use_group) {
    (*grp).cached_aniso = select(-1.0, 1.0, !two_levels && ${diagnostic ? "false" : "true"});
  }
  return NativeVtPair(a, b, blend, two_levels);
}
`;
}

export const VIRTUAL_TEXTURE_SAMPLE_WGSL = virtualTextureSampleWgsl();

/** Atomic-free 1-in-64-tile feedback for Pass 1 Surface Compute & Scheme 2B HW MRT:
 * zero LDS mailbox, zero global atomics during shading. VirtualTextureFeedback::end()
 * folds the flat tile slab into the wanted/used/important bitsets via fold_tiles. */
export const VIRTUAL_TEXTURE_TILE_FEEDBACK_WGSL = /* wgsl */ `
@group(2) @binding(1) var<storage, read_write> native_vt_feedback: array<u32>;
var<private> native_vt_feedback_active: bool = true;
var<private> native_vt_miss_active: bool = true;
var<private> native_vt_important: bool = false;
var<private> native_vt_write_cursor: u32 = 0u;
fn native_vt_record(page: u32, kind: u32) {
  if !(native_vt_feedback_active || native_vt_miss_active) || page >= ${VT_PAGE_CAPACITY}u { return; }
  if native_vt_feedback[0u] == 0u || page >= native_vt_feedback[1u] { return; }
  let tile_base = native_vt_feedback[15u];
  if tile_base == 0u { return; }
  let page_hash = page * 2654435761u;
  if kind == 2u {
    let slot = ${VT_FEEDBACK_TILE_SLOTS + VT_FEEDBACK_MISS_SLOTS}u + ((page_hash >> 21u) & ${VT_FEEDBACK_FALLBACK_SLOTS - 1}u);
    native_vt_feedback[tile_base + slot] = page | ${VT_USED}u;
  } else {
    let slot = ${VT_FEEDBACK_TILE_SLOTS}u + ((page_hash >> 20u) & ${VT_FEEDBACK_MISS_SLOTS - 1}u);
    native_vt_feedback[tile_base + slot] = page | ${VT_WANTED}u | select(0u, ${VT_IMPORTANT}u, native_vt_important);
  }
}
fn native_vt_record_hit(page: u32) {
  if !native_vt_feedback_active || page >= ${VT_PAGE_CAPACITY}u { return; }
  if native_vt_feedback[0u] == 0u || page >= native_vt_feedback[1u] { return; }
  let tile_base = native_vt_feedback[15u];
  if tile_base == 0u { return; }
  let phase = (native_vt_pixel.x & 7u) | ((native_vt_pixel.y & 7u) << 3u);
  let tile = (((native_vt_pixel.y >> 3u) * 64u + (native_vt_pixel.x >> 3u)) ^ (phase * 997u)) & ${(VT_FEEDBACK_TILE_SLOTS >> 2) - 1}u;
  let slot = tile * 4u + (native_vt_write_cursor & 3u);
  native_vt_write_cursor += 1u;
  native_vt_feedback[tile_base + slot] = page | ${(VT_WANTED | VT_USED) >>> 0}u | select(0u, ${VT_IMPORTANT}u, native_vt_important);
}
`;

export const VIRTUAL_TEXTURE_FEEDBACK_WGSL = /* wgsl */ `
@group(2) @binding(1) var<storage, read_write> native_vt_feedback: array<atomic<u32>>;
var<private> native_vt_feedback_active: bool = true;
var<private> native_vt_miss_active: bool = true;
var<private> native_vt_important: bool = false;
// Direct-mapped workgroup mailbox, zero-initialized by WebGPU. Every occupied
// key owns a global record operation in this dispatch. Collisions only replace
// keys and cause extra records; they can never suppress a different page/kind.
// No barrier: callers may be divergent or return early from Surface.
var<workgroup> native_vt_mailbox: array<atomic<u32>, ${VT_FEEDBACK_MAILBOX_WORDS}>;
fn native_vt_record(page: u32, kind: u32) {
  // Reject out-of-domain IDs before forming a nonzero, nonwrapping key.
  if !(native_vt_feedback_active || native_vt_miss_active) || page >= ${VT_PAGE_CAPACITY}u { return; }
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

/** Folds non-atomic Pass 1 tile feedback slab (when enabled), then writes
 * actual append count to indirect args and decorates queue entries with wanted/used bits. */
export const VIRTUAL_TEXTURE_FINALIZE_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> data: array<atomic<u32>>;
@compute @workgroup_size(64)
fn fold_tiles(@builtin(global_invocation_id) id: vec3u) {
  let tile_offset = atomicLoad(&data[15u]);
  if tile_offset == 0u { return; }
  let pages = atomicLoad(&data[1u]);
  if pages == 0u { return; }
  let capacity = atomicLoad(&data[3u]);
  let wanted_off = atomicLoad(&data[6u]);
  let used_off = atomicLoad(&data[7u]);
  let union_off = atomicLoad(&data[8u]);
  let queue_off = atomicLoad(&data[9u]);
  let imp_off = atomicLoad(&data[10u]);
  let imp_on = atomicLoad(&data[11u]) != 0u;
  let base = id.x * 4u;
  for (var k = 0u; k < 4u; k++) {
    let idx = base + k;
    if idx >= ${VT_FEEDBACK_TILE_WORDS}u { break; }
    let raw = atomicLoad(&data[tile_offset + idx]);
    if raw == 0u { continue; }
    let page = raw & ${VT_PAGE_MASK}u;
    if page >= pages { continue; }
    let is_wanted = (raw & ${VT_WANTED}u) != 0u;
    let is_used = (raw & ${VT_USED}u) != 0u;
    let is_imp = (raw & ${VT_IMPORTANT}u) != 0u;
    let word = page >> 5u;
    let mask = 1u << (page & 31u);
    if is_wanted && is_imp && imp_on {
      let prio = imp_off + word;
      if (atomicLoad(&data[prio]) & mask) == 0u {
        atomicOr(&data[prio], mask);
      }
    }
    var added = false;
    if is_wanted {
      let wb = wanted_off + word;
      if (atomicLoad(&data[wb]) & mask) == 0u {
        added = (atomicOr(&data[wb], mask) & mask) == 0u;
      }
    }
    if is_used {
      let ub = used_off + word;
      if (atomicLoad(&data[ub]) & mask) == 0u {
        added = ((atomicOr(&data[ub], mask) & mask) == 0u) || added;
      }
    }
    if !added { continue; }
    if (atomicOr(&data[union_off + word], mask) & mask) != 0u { continue; }
    let at = atomicAdd(&data[4u], 1u);
    if at < capacity {
      atomicStore(&data[queue_off + at], page);
    } else {
      atomicStore(&data[5u], 1u);
    }
  }
}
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

/**
 * Folds 1/8-resolution UAV-free HW VT Feedback texture (`rgba32uint`, clear `0xffffffffu`)
 * into the existing feedback bitsets/queue inside Scope 112.
 * Each non-empty channel packs: `[0..23] = page`, `[24..27] = target_level`,
 * `bit 28 = is_tail`, `bit 29 = is_important`.
 * Looks up `vt_table` so resident hits mark BOTH `wanted` & `used` while misses mark `wanted`.
 */
export const VIRTUAL_TEXTURE_HW_FEEDBACK_FOLD_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> data: array<atomic<u32>>;
@group(0) @binding(1) var hw_ids: texture_2d<u32>;
@group(0) @binding(2) var vt_table: texture_2d_array<u32>;

var<workgroup> wg_hw_mbox: array<atomic<u32>, 64>;

@compute @workgroup_size(8, 8)
fn fold_hw_feedback(@builtin(global_invocation_id) gid: vec3u) {
  let dims = textureDimensions(hw_ids);
  if (gid.x >= dims.x || gid.y >= dims.y) {
    return;
  }
  if (atomicLoad(&data[0u]) == 0u) {
    return;
  }
  let pages = atomicLoad(&data[1u]);
  if (pages == 0u) {
    return;
  }
  let raw = textureLoad(hw_ids, vec2i(gid.xy), 0);
  if (all(raw == vec4u(0xffffffffu))) {
    return;
  }
  let capacity = atomicLoad(&data[3u]);
  let wanted_off = atomicLoad(&data[6u]);
  let used_off = atomicLoad(&data[7u]);
  let union_off = atomicLoad(&data[8u]);
  let queue_off = atomicLoad(&data[9u]);
  let imp_off = atomicLoad(&data[10u]);
  let imp_on = atomicLoad(&data[11u]) != 0u;

  for (var c = 0u; c < 4u; c++) {
    let packed = raw[c];
    if (packed == 0xffffffffu) {
      continue;
    }
    let page = packed & 0x00ffffffu;
    if (page >= pages || page >= ${VT_PAGE_CAPACITY}u) {
      continue;
    }
    let target_level = (packed >> 24u) & 15u;
    let is_tail = (packed & 0x10000000u) != 0u;
    let is_imp = (packed & 0x20000000u) != 0u;

    let mkey = (page << 2u) | select(0u, 2u, is_imp) | 1u;
    let cell = (page ^ (page >> 6u) ^ (page >> 12u)) & 63u;
    let prev_key = atomicExchange(&wg_hw_mbox[cell], mkey);
    if (prev_key == mkey || prev_key == ((page << 2u) | 3u)) {
      continue;
    }

    let entry = textureLoad(
      vt_table,
      vec2i(i32(page & ${VT_TABLE_WIDTH - 1}u), i32(page >> 10u)),
      0,
      0
    );
    let gen = entry.w >> 5u;
    let straddle = (entry.w & 16u) != 0u;
    let res_level = entry.w & 15u;
    let any_slot =
      entry.x != ${VT_SLOT_MISSING}u ||
      entry.y != ${VT_SLOT_MISSING}u ||
      entry.z != ${VT_SLOT_MISSING}u;
    let is_hit = any_slot && gen != 0u && !straddle && (is_tail || res_level == target_level);
    // S2 fix: Any resident page currently serving a pixel (exact hit OR active coarse fallback)
    // must be marked used so LRU eviction never drops an active fallback page under pressure.
    let is_resident_serving = any_slot && gen != 0u;

    let word = page >> 5u;
    let mask = 1u << (page & 31u);
    if (is_imp && imp_on) {
      let prio = imp_off + word;
      if ((atomicLoad(&data[prio]) & mask) == 0u) {
        atomicOr(&data[prio], mask);
      }
    }
    var added = false;
    let wb = wanted_off + word;
    if ((atomicLoad(&data[wb]) & mask) == 0u) {
      added = (atomicOr(&data[wb], mask) & mask) == 0u;
    }
    if (is_hit || is_resident_serving) {
      let ub = used_off + word;
      if ((atomicLoad(&data[ub]) & mask) == 0u) {
        added = ((atomicOr(&data[ub], mask) & mask) == 0u) || added;
      }
    }
    if (!added) {
      continue;
    }
    if ((atomicOr(&data[union_off + word], mask) & mask) != 0u) {
      continue;
    }
    let at = atomicAdd(&data[4u], 1u);
    if (at < capacity) {
      atomicStore(&data[queue_off + at], page);
    } else {
      atomicStore(&data[5u], 1u);
    }
  }
}
`;
