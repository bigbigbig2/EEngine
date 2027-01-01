import { nativePublicationAccessors } from "../../gpu/NativePublicationAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { NATIVE_MATERIAL_DIRECTORY_WGSL } from "../../gpu/GpuNativeMaterialPublication.js";
import { FINAL_PIXEL_DIRECTORY_WGSL } from "../../gpu/FinalPixelAbi.js";
import { RESIDENT_WINNER_WORK_WGSL } from "../../gpu/ResidentClusterAbi.js";

/**
 * P1-M2: Two-Region Aligned 1D Active-Pixel Compaction Queue ABI.
 *
 * Within each bin's contiguous slice `[bin_start .. bin_start + pixel_count)`:
 *   1. Uniform 8x8 tiles occupy exact 64-pixel-aligned blocks `[0 .. uniform_tiles * 64)`,
 *      preserving 100% 2D spatial locality and setting bit 31 on lane 0 when the entire 8x8 tile
 *      shares one primitive so NativeSurface skips 63/64 visibility reads via tile_broadcast.
 *   2. Mixed-material 8x8 tile pixels are compacted tightly into `[uniform_tiles * 64 .. pixel_count)`,
 *      achieving 100% warp occupancy across material boundaries with zero idle lanes.
 *
 * Queue layout (all u32 words, O(pixels) memory independent of bin count):
 *   [0 .. bins * 8 - 1]                              : per-bin 32B indirect metadata header
 *   [bins * 8 .. bins * 8 + pixels - 1]              : 1D pixel list, packed (x | (y << 16) | (uprim << 31))
 *   [bins * 8 + pixels .. + tileCapacity * 32 - 1]   : u16 per-lane bin_map (bits 0..14 = bin, 0x7fff = empty,
 *                                                      bit 15 on lane 0 of uniform tile = uniform_primitive)
 *
 * Scratch layout ((4 + 4 * bins) u32 words):
 *   [0]: malformed winner count, [1]: overflow invariant count (must be 0),
 *   [2]: uniform-bin tile count, [3]: uniform-primitive tile count,
 *   [4 .. 4 + bins - 1]: uniform 8x8 tile counts per bin (classify -> finalize & scatter),
 *   [4 + bins .. 4 + 2*bins - 1]: mixed-tile active pixel counts per bin (classify -> finalize),
 *   [4 + 2*bins .. 4 + 3*bins - 1]: uniform tile atomic write cursors (scatter),
 *   [4 + 3*bins .. 4 + 4*bins - 1]: mixed pixel atomic write cursors (scatter).
 */
export const NATIVE_EXECUTION_BIN_WORDS = 8;
export const NATIVE_EXECUTION_BIN_STRIDE = NATIVE_EXECUTION_BIN_WORDS * 4;
export const NATIVE_EXECUTION_BIN_MAP_WORDS_PER_TILE = 32;
export const NATIVE_EXECUTION_MAX_BINS = 32766;
export const NATIVE_EXECUTION_WORKGROUP_SIZE = 64;
export const NATIVE_EXECUTION_SHARED_BYTES = 1840;

/** Per-material micro chunk constants: route.w is the GBuffer write mode,
 * not the number of material bins. Normal writes RT0/1/2 and lobe products;
 * sparse-closure replay regenerates only the transient closure slabs.
 * Replay ranges exist only when the actual extent requires closure waves. */
export function packNativeMicroMaterialRoutes(chunks: number, bins: number, tableOffset: number, replay: boolean): Uint32Array {
  if (![chunks, bins, tableOffset].every(Number.isSafeInteger) || chunks < 1 || bins < 1 || tableOffset < 0) {
    throw new RangeError("Invalid native micro material route range");
  }
  const records = chunks * bins;
  const words = new Uint32Array(records * (replay ? 2 : 1) * 64);
  for (let c = 0; c < chunks; c++) {
    for (let b = 0; b < bins; b++) {
      const slot = c * bins + b;
      const record = tableOffset + chunks * 4 + slot * NATIVE_EXECUTION_BIN_WORDS;
      if (record > 0xffffffff) throw new RangeError("Native micro material record exceeds u32");
      words.set([b, c, record, 0], slot * 64);
      if (replay) words.set([b, c, record, 1], (records + slot) * 64);
    }
  }
  return words;
}

export function nativeExecutionClassifyWgsl(finalPixel = false): string {
  return /* wgsl */ `
${GPU_VISIBILITY_KEY_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${RESIDENT_WINNER_WORK_WGSL}
${finalPixel ? FINAL_PIXEL_DIRECTORY_WGSL : NATIVE_MATERIAL_DIRECTORY_WGSL}
struct BinSettings {
  width: u32,
  height: u32,
  bins: u32,
  tile_capacity: u32,
  generation: u32,
  tiles_x: u32,
  metadata_words: u32,
  bin_map_offset: u32,
  pixels: u32,
  max_groups: u32,
  reserved0: u32,
  instance_generation: u32,
}
@group(0) @binding(0) var<uniform> settings: BinSettings;
@group(0) @binding(1) var visibility: texture_2d<u32>;
@group(0) @binding(2) var<storage, read> geometry_frame: ViewClusterQueueRead;
@group(0) @binding(3) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(4) var<storage, read> materials: array<u32>;
${nativePublicationAccessors("materials")}
@group(0) @binding(5) var<storage, read> known_bins: array<vec2u>;
@group(0) @binding(6) var<storage, read_write> scratch: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> queue: array<u32>;
var<workgroup> tile_keys: array<u32, 64>;
var<workgroup> uniform_prim0: vec2u;
var<workgroup> mixed: atomic<u32>;
var<workgroup> primitive_mixed: atomic<u32>;
var<workgroup> uniform_mixed: u32;
var<workgroup> single_bin: atomic<u32>;
var<workgroup> multi_bin: atomic<u32>;
var<workgroup> partial_mask_lo: atomic<u32>;
var<workgroup> partial_mask_hi: atomic<u32>;
var<workgroup> uniform_partial_single: u32;
// At most 64 distinct keys per 8x8 tile, with 128 open-addressing slots.
var<workgroup> local_keys: array<atomic<u32>, 128>;
var<workgroup> local_counts: array<atomic<u32>, 128>;

fn winner_bin(pixel: vec2u, key: vec2u) -> vec2u {
  if (pixel.x >= settings.width || pixel.y >= settings.height) {
    return vec2u(0xffffffffu, 0u);
  }
  let decoded = eengine_visibility_key_decode(key);
  if (decoded.empty != 0u) {
    return vec2u(0xffffffffu, 0u);
  }
  if (
    decoded.valid == 0u ||
    settings.generation == 0u ||
    geometry_frame.control.generation != settings.generation ||
    geometry_frame.control.status != 0u ||
    decoded.instance_slot >= arrayLength(&instances)
  ) {
    return vec2u(0xffffffffu, 1u);
  }
  let instance_slot = decoded.instance_slot;
  let material_slot = instances[instance_slot].material_and_bin & 0xffffu;
  if (material_slot >= native_material_count()) {
    return vec2u(0xffffffffu, 1u);
  }
  let expected_inst_gen = select(settings.generation, settings.instance_generation, settings.instance_generation != 0u);
  if (instances[instance_slot].generation != expected_inst_gen) {
    return vec2u(0xffffffffu, 1u);
  }
  let material = native_material_entry(material_slot);
  let bin = material.execution_bin;
  if (material.program_index == 0xffffffffu || bin >= settings.bins) {
    return vec2u(0xffffffffu, 1u);
  }
  if (any(known_bins[bin] != vec2u(material.program_index, material.binding_set))) {
    return vec2u(0xffffffffu, 1u);
  }
  return vec2u(bin, 0u);
}

@compute @workgroup_size(64)
fn classify(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let tile = group.y * groups.x + group.x;
  if (tile >= settings.tile_capacity) {
    return;
  }
  let tile_x = tile % settings.tiles_x;
  let tile_y = tile / settings.tiles_x;
  let pixel = vec2u(
    tile_x * 8u + (lane & 7u),
    tile_y * 8u + (lane >> 3u)
  );
  var key = vec2u(0xffffffffu);
  if (pixel.x < settings.width && pixel.y < settings.height) {
    key = textureLoad(visibility, vec2i(pixel), 0).xy;
    if (view_geometry_key_is_mrt(key)) {
      key = vec2u(0xffffffffu);
    }
  }
  let result = winner_bin(pixel, key);
  tile_keys[lane] = result.x;
  if (lane == 0u) {
    atomicStore(&mixed, 0u);
    atomicStore(&primitive_mixed, 0u);
    atomicStore(&single_bin, 0xffffffffu);
    atomicStore(&multi_bin, 0u);
    atomicStore(&partial_mask_lo, 0u);
    atomicStore(&partial_mask_hi, 0u);
    uniform_prim0 = select(vec2u(0xffffffffu), key, result.x != 0xffffffffu);
  }
  if (result.y != 0u) {
    atomicAdd(&scratch[0u], 1u);
  }
  workgroupBarrier();

  if (result.x != tile_keys[0]) {
    atomicOr(&mixed, 1u);
  }
  if (result.x != 0xffffffffu) {
    if (any(key != uniform_prim0)) {
      atomicOr(&primitive_mixed, 1u);
    }
    let prev_b = atomicCompareExchangeWeak(&single_bin, 0xffffffffu, result.x);
    if (!prev_b.exchanged && prev_b.old_value != result.x) {
      atomicOr(&multi_bin, 1u);
    }
    if (lane < 32u) {
      atomicOr(&partial_mask_lo, 1u << lane);
    } else {
      atomicOr(&partial_mask_hi, 1u << (lane - 32u));
    }
  }
  workgroupBarrier();
  if (lane == 0u) {
    uniform_mixed = atomicLoad(&mixed);
    let is_interior = (tile_x + 1u) * 8u <= settings.width && (tile_y + 1u) * 8u <= settings.height;
    let sb = atomicLoad(&single_bin);
    uniform_partial_single = select(0u, 1u, uniform_mixed != 0u && is_interior && atomicLoad(&multi_bin) == 0u && sb != 0xffffffffu);
  }
  let is_uniform = workgroupUniformLoad(&uniform_mixed) == 0u;
  if (is_uniform) {
    // 4-byte uniform tile header (bit 31 = 1, bit 30 = 0): empty/MRT tiles skip bin_map write & scatter dispatch!
    if (lane == 0u) {
      let u_bin = min(result.x, 0x7fffu);
      if (u_bin != 0x7fffu) {
        let u_prim = select(0u, 0x8000u, atomicLoad(&primitive_mixed) == 0u);
        queue[settings.bin_map_offset + tile * ${NATIVE_EXECUTION_BIN_MAP_WORDS_PER_TILE}u] =
          0x80000000u | u_prim | u_bin;
        atomicAdd(&scratch[4u + u_bin], 1u);
        atomicAdd(&scratch[2u], 1u);
        if (u_prim != 0u) {
          atomicAdd(&scratch[3u], 1u);
        }
        let active_slot = atomicAdd(&scratch[4u + settings.bins * 4u], 1u);
        if (active_slot < settings.tile_capacity) {
          queue[settings.reserved0 + active_slot] = tile;
        }
      }
    }
    return;
  }
  if (workgroupUniformLoad(&uniform_partial_single) != 0u) {
    // Card G.3 Roofline: single-bin partial interior 8x8 tile (e.g. Fast HW MRT / Extended border) stays
    // tile-aligned (bit 31 = 1, bit 30 = 1) with a 64-bit active mask in words [1..2], eliminating 99% of
    // mixed-tile atomic linked-list staging & TileClosureCompactMixed work!
    if (lane == 0u) {
      let u_bin = min(atomicLoad(&single_bin), 0x7fffu);
      let base = settings.bin_map_offset + tile * ${NATIVE_EXECUTION_BIN_MAP_WORDS_PER_TILE}u;
      queue[base] = 0xc0000000u | u_bin;
      queue[base + 1u] = atomicLoad(&partial_mask_lo);
      queue[base + 2u] = atomicLoad(&partial_mask_hi);
      atomicAdd(&scratch[4u + u_bin], 1u);
      atomicAdd(&scratch[2u], 1u);
      let active_slot = atomicAdd(&scratch[4u + settings.bins * 4u], 1u);
      if (active_slot < settings.tile_capacity) {
        queue[settings.reserved0 + active_slot] = tile;
      }
    }
    return;
  }

  // Mixed tile only: write full 128B u16 per-lane bin_map (bit 31 of word 0 is always 0 since b1 <= 0x7fff) & zero hash LDS.
  if (lane == 0u) {
    let active_slot = atomicAdd(&scratch[4u + settings.bins * 4u], 1u);
    if (active_slot < settings.tile_capacity) {
      queue[settings.reserved0 + active_slot] = tile;
    }
  }
  if ((lane & 1u) == 0u) {
    let b0 = min(tile_keys[lane], 0x7fffu);
    let b1 = min(tile_keys[lane + 1u], 0x7fffu);
    queue[settings.bin_map_offset + tile * ${NATIVE_EXECUTION_BIN_MAP_WORDS_PER_TILE}u + (lane >> 1u)] =
      b0 | (b1 << 16u);
  }
  for (var at = lane; at < 128u; at += 64u) {
    atomicStore(&local_keys[at], 0xffffffffu);
    atomicStore(&local_counts[at], 0u);
  }
  workgroupBarrier();
  if (result.x != 0xffffffffu) {
    var slot = (result.x * 2654435761u) & 127u;
    for (var probe = 0u; probe < 128u; probe++) {
      var previous: u32;
      var exchanged: bool;
      loop {
        let reservation = atomicCompareExchangeWeak(&local_keys[slot], 0xffffffffu, result.x);
        previous = reservation.old_value;
        exchanged = reservation.exchanged;
        if (exchanged || previous != 0xffffffffu) {
          break;
        }
      }
      if (exchanged || previous == result.x) {
        atomicAdd(&local_counts[slot], 1u);
        break;
      }
      slot = (slot + 1u) & 127u;
    }
  }
  workgroupBarrier();
  for (var at = lane; at < 128u; at += 64u) {
    let bin = atomicLoad(&local_keys[at]);
    if (bin != 0xffffffffu) {
      let count = atomicLoad(&local_counts[at]);
      atomicAdd(&scratch[4u + settings.bins + bin], count);
    }
  }
}
`;
}

export const NATIVE_EXECUTION_CLASSIFY_WGSL = nativeExecutionClassifyWgsl();

export const NATIVE_EXECUTION_FINALIZE_WGSL = /* wgsl */ `
struct FinalizeSettings {
  bins: u32,
  pixels: u32,
  metadata_words: u32,
  max_groups: u32,
  tile_capacity: u32,
  tiles_x: u32,
  bin_map_offset: u32,
  chunk_cap: u32,
  chunk_count: u32,
  chunk_table_offset: u32,
  micro_mask_lo: u32,
  micro_mask_hi: u32,
  scatter_indirect_offset: u32,
  active_tiles_offset: u32,
  reserved_fin0: u32,
  reserved_fin1: u32,
}
@group(0) @binding(0) var<uniform> settings: FinalizeSettings;
@group(0) @binding(1) var<storage, read> scratch: array<u32>;
@group(0) @binding(2) var<storage, read> known_bins: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> queue: array<u32>;
@group(0) @binding(4) var<storage, read_write> scatter_indirect: array<u32>;
var<workgroup> scan: array<u32, 64>;
var<workgroup> running_total: u32;
var<workgroup> micro_total: u32;

fn is_micro_bin(bin: u32) -> bool {
  if ((settings.micro_mask_lo | settings.micro_mask_hi) == 0u || bin >= 64u) {
    return true;
  }
  if (bin < 32u) {
    return (settings.micro_mask_lo & (1u << bin)) != 0u;
  }
  return (settings.micro_mask_hi & (1u << (bin - 32u))) != 0u;
}

@compute @workgroup_size(64)
fn finalize(@builtin(local_invocation_index) lane: u32) {
  if (lane == 0u) {
    running_total = 0u;
    micro_total = 0u;
  }
  workgroupBarrier();
  let chunks = (settings.bins + 63u) / 64u;
  // Pass 0 compacts microVisAttr bins into [0, micro_total) so MicroVisAttrInterpolate
  // chunks only cover pixels that actually consume micro_attrs; Pass 1 appends non-micro bins.
  for (var pass_idx = 0u; pass_idx < 2u; pass_idx++) {
    for (var chunk = 0u; chunk < chunks; chunk++) {
      let bin = chunk * 64u + lane;
      let in_range = bin < settings.bins;
      let take = in_range && ((pass_idx == 0u) == is_micro_bin(bin));
      let uniform_pixels = select(0u, scratch[4u + bin] * 64u, take);
      let mixed_pixels = select(0u, scratch[4u + settings.bins + bin], take);
      let count = min(uniform_pixels + mixed_pixels, settings.pixels);
      scan[lane] = count;
      workgroupBarrier();
      for (var stride = 1u; stride < 64u; stride *= 2u) {
        var prev = 0u;
        if (lane >= stride) {
          prev = scan[lane - stride];
        }
        workgroupBarrier();
        scan[lane] += prev;
        workgroupBarrier();
      }
      let exclusive = running_total + scan[lane] - count;
      if (take) {
        let groups = (count + 63u) / 64u;
        let x = min(groups, settings.max_groups);
        let y = select(0u, (groups + max(x, 1u) - 1u) / max(x, 1u), groups != 0u);
        let base = bin * ${NATIVE_EXECUTION_BIN_WORDS}u;
        queue[base] = settings.metadata_words + exclusive;
        queue[base + 1u] = count;
        queue[base + 2u] = x;
        queue[base + 3u] = y;
        queue[base + 4u] = select(0u, 1u, groups != 0u);
        queue[base + 5u] = known_bins[bin].x;
        queue[base + 6u] = known_bins[bin].y;
        queue[base + 7u] = scratch[0u] | (scratch[1u] << 16u);

        // Card G.2: emit per-(chunk, bin) indirect dispatch & slice offsets only for microVisAttr bins.
        if (settings.chunk_cap != 0u && settings.chunk_count != 0u) {
          let table_base = settings.chunk_table_offset + settings.chunk_count * 4u;
          if (pass_idx == 0u) {
            let bin_end = exclusive + count;
            for (var c = 0u; c < settings.chunk_count; c++) {
              let c_start = c * settings.chunk_cap;
              let c_end = c_start + settings.chunk_cap;
              let ov_start = max(exclusive, c_start);
              let ov_end = min(bin_end, c_end);
              let ov_count = select(0u, ov_end - ov_start, ov_end > ov_start);
              let ov_groups = (ov_count + 63u) / 64u;
              let ox = min(ov_groups, settings.max_groups);
              let oy = select(0u, (ov_groups + max(ox, 1u) - 1u) / max(ox, 1u), ov_groups != 0u);
              let rec = table_base + (c * settings.bins + bin) * 8u;
              queue[rec] = ox;
              queue[rec + 1u] = oy;
              queue[rec + 2u] = select(0u, 1u, ov_groups != 0u);
              queue[rec + 3u] = ov_count;
              queue[rec + 4u] = settings.metadata_words + ov_start;
              queue[rec + 5u] = ov_start - c_start;
              queue[rec + 6u] = exclusive;
              queue[rec + 7u] = 0u;
            }
          } else {
            for (var c = 0u; c < settings.chunk_count; c++) {
              let rec = table_base + (c * settings.bins + bin) * 8u;
              queue[rec] = 0u;
              queue[rec + 1u] = 0u;
              queue[rec + 2u] = 0u;
              queue[rec + 3u] = 0u;
              queue[rec + 4u] = settings.metadata_words;
              queue[rec + 5u] = 0u;
              queue[rec + 6u] = exclusive;
              queue[rec + 7u] = 0u;
            }
          }
        }
      }
      workgroupBarrier();
      if (lane == 0u) {
        running_total += scan[63];
      }
      workgroupBarrier();
    }
    if (pass_idx == 0u) {
      if (lane == 0u) {
        micro_total = running_total;
      }
      workgroupBarrier();
    }
  }
  if (settings.chunk_cap != 0u && settings.chunk_count != 0u) {
    let total_px = min(micro_total, settings.pixels);
    for (var c = lane; c < settings.chunk_count; c += 64u) {
      let c_start = c * settings.chunk_cap;
      let c_count = select(0u, min(total_px - c_start, settings.chunk_cap), total_px > c_start);
      let c_groups = (c_count + 63u) / 64u;
      let cx = min(c_groups, settings.max_groups);
      let cy = select(0u, (c_groups + max(cx, 1u) - 1u) / max(cx, 1u), c_groups != 0u);
      let base = settings.chunk_table_offset + c * 4u;
      queue[base] = cx;
      queue[base + 1u] = cy;
      queue[base + 2u] = select(0u, 1u, c_groups != 0u);
      queue[base + 3u] = c_count;
    }
  }
  if (lane == 0u) {
    let active_tiles = min(scratch[4u + settings.bins * 4u], settings.tile_capacity);
    let sx = min(active_tiles, settings.max_groups);
    let sy = select(0u, (active_tiles + max(sx, 1u) - 1u) / max(sx, 1u), active_tiles != 0u);
    scatter_indirect[0u] = sx;
    scatter_indirect[1u] = sy;
    scatter_indirect[2u] = select(0u, 1u, active_tiles != 0u);
    scatter_indirect[3u] = active_tiles;
  }
}
`;

export const NATIVE_EXECUTION_SCATTER_WGSL = /* wgsl */ `
struct ScatterSettings {
  bins: u32,
  pixels: u32,
  metadata_words: u32,
  max_groups: u32,
  tile_capacity: u32,
  tiles_x: u32,
  bin_map_offset: u32,
  chunk_cap: u32,
  chunk_count: u32,
  chunk_table_offset: u32,
  reserved0: u32,
  reserved1: u32,
  scatter_indirect_offset: u32,
  active_tiles_offset: u32,
  reserved_sc0: u32,
  reserved_sc1: u32,
}
@group(0) @binding(0) var<uniform> settings: ScatterSettings;
@group(0) @binding(1) var<storage, read_write> scratch: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> queue: array<u32>;
@group(0) @binding(3) var<uniform> scatter_indirect: vec4u;
var<workgroup> wg_tile: u32;
var<workgroup> wg_word0: u32;
var<workgroup> wg_mask_lo: u32;
var<workgroup> wg_mask_hi: u32;
var<workgroup> uniform_dest: u32;
var<workgroup> local_keys: array<atomic<u32>, 128>;
var<workgroup> local_counts: array<atomic<u32>, 128>;
var<workgroup> local_dest: array<u32, 128>;

@compute @workgroup_size(64)
fn scatter(
  @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let job = group.y * groups.x + group.x;
  if (job >= scatter_indirect.w) {
    return;
  }
  if (lane == 0u) {
    var tile_id = 0xffffffffu;
    var w0_val = 0x80007fffu;
    let t = queue[settings.active_tiles_offset + job];
    if (t < settings.tile_capacity) {
      tile_id = t;
      let tbase = settings.bin_map_offset + t * ${NATIVE_EXECUTION_BIN_MAP_WORDS_PER_TILE}u;
      w0_val = queue[tbase];
      if ((w0_val & 0xc0000000u) == 0xc0000000u) {
        wg_mask_lo = queue[tbase + 1u];
        wg_mask_hi = queue[tbase + 2u];
      } else {
        wg_mask_lo = 0xffffffffu;
        wg_mask_hi = 0xffffffffu;
      }
    }
    wg_tile = tile_id;
    wg_word0 = w0_val;
  }
  let w0 = workgroupUniformLoad(&wg_word0);
  let tile = wg_tile;
  let tile_map_base = settings.bin_map_offset + tile * ${NATIVE_EXECUTION_BIN_MAP_WORDS_PER_TILE}u;
  if ((w0 & 0x80000000u) != 0u) {
    let u_bin = w0 & 0x7fffu;
    if (u_bin == 0x7fffu) {
      return;
    }
    let is_partial = (w0 & 0x40000000u) != 0u;
    if (lane == 0u) {
      let tile_slot = atomicAdd(&scratch[4u + settings.bins * 2u + u_bin], 1u);
      uniform_dest = queue[u_bin * ${NATIVE_EXECUTION_BIN_WORDS}u] + tile_slot * 64u;
    }
    workgroupBarrier();
    let px = (tile % settings.tiles_x) * 8u + (lane & 7u);
    let py = (tile / settings.tiles_x) * 8u + (lane >> 3u);
    let mask_word = select(wg_mask_hi, wg_mask_lo, lane < 32u);
    let lane_active = !is_partial || ((mask_word & (1u << (lane & 31u))) != 0u);
    // Bit 14 (0x4000u) marks an empty padding lane in a single-bin partial 8x8 tile;
    // Bit 15 (0x8000u) marks lane 0 of a full/partial single-bin 8x8 tile (1-atomic POPC closure write);
    // Bit 31 (0x80000000u) marks lane 0 of a full uniform-primitive tile for 64x setup broadcast.
    let packed_xy = (px & 0x3fffu) | ((py & 0x3fffu) << 16u) | select(0x4000u, 0u, lane_active);
    let dest = uniform_dest + lane;
    let uprim_bit = select(0u, (w0 & 0x8000u) << 16u, !is_partial);
    let payload = packed_xy | select(0u, 0x8000u | uprim_bit, lane == 0u);
    if (dest < settings.bin_map_offset) {
      queue[dest] = payload;
    } else {
      atomicAdd(&scratch[1u], 1u);
    }
    return;
  }

  let packed_pair = queue[tile_map_base + (lane >> 1u)];
  let raw_entry = select(packed_pair & 0xffffu, packed_pair >> 16u, (lane & 1u) != 0u);
  let bin = raw_entry & 0x7fffu;
  for (var at = lane; at < 128u; at += 64u) {
    atomicStore(&local_keys[at], 0x7fffu);
    atomicStore(&local_counts[at], 0u);
  }
  workgroupBarrier();
  let px = (tile % settings.tiles_x) * 8u + (lane & 7u);
  let py = (tile / settings.tiles_x) * 8u + (lane >> 3u);
  let packed_xy = (px & 0x7fffu) | ((py & 0x7fffu) << 16u);

  var my_slot = 0xffffffffu;
  var my_rank = 0u;
  if (bin != 0x7fffu) {
    var slot = (bin * 2654435761u) & 127u;
    for (var probe = 0u; probe < 128u; probe++) {
      var previous: u32;
      var exchanged: bool;
      loop {
        let reservation = atomicCompareExchangeWeak(&local_keys[slot], 0x7fffu, bin);
        previous = reservation.old_value;
        exchanged = reservation.exchanged;
        if (exchanged || previous != 0x7fffu) {
          break;
        }
      }
      if (exchanged || previous == bin) {
        my_slot = slot;
        my_rank = atomicAdd(&local_counts[slot], 1u);
        break;
      }
      slot = (slot + 1u) & 127u;
    }
  }
  workgroupBarrier();
  for (var at = lane; at < 128u; at += 64u) {
    let b = atomicLoad(&local_keys[at]);
    if (b != 0x7fffu) {
      let cnt = atomicLoad(&local_counts[at]);
      let uniform_px = atomicLoad(&scratch[4u + b]) * 64u;
      let g_base = atomicAdd(&scratch[4u + settings.bins * 3u + b], cnt);
      local_dest[at] = queue[b * ${NATIVE_EXECUTION_BIN_WORDS}u] + uniform_px + g_base;
    }
  }
  workgroupBarrier();
  if (my_slot != 0xffffffffu) {
    let dest = local_dest[my_slot] + my_rank;
    if (dest < settings.bin_map_offset) {
      queue[dest] = packed_xy;
    } else {
      atomicAdd(&scratch[1u], 1u);
    }
  }
}
`;
