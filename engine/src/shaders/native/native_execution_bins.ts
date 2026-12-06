import { nativePublicationAccessors } from "../../gpu/NativePublicationAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { NATIVE_MATERIAL_DIRECTORY_WGSL } from "../../gpu/GpuNativeMaterialPublication.js";
import { FINAL_PIXEL_DIRECTORY_WGSL } from "../../gpu/FinalPixelAbi.js";
import { nativeTemporalSeedWgsl } from "./native_temporal_seed.js";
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
export const NATIVE_EXECUTION_SHARED_BYTES = 2064;

export function nativeExecutionClassifyWgsl(finalPixel = false): string {
  return /* wgsl */ `
${GPU_VISIBILITY_KEY_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${RESIDENT_WINNER_WORK_WGSL}
${finalPixel ? FINAL_PIXEL_DIRECTORY_WGSL : NATIVE_MATERIAL_DIRECTORY_WGSL}
${
  finalPixel
    ? `${nativeTemporalSeedWgsl(0, 9, 10, 11)}
@group(0) @binding(8) var<uniform> temporal_view: NativeTemporalSeedView;
fn seed_view() -> NativeTemporalSeedView { return temporal_view; }`
    : ""
}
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
  reserved1: u32,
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
var<workgroup> primitive_keys: array<vec2u, 64>;
var<workgroup> mixed: atomic<u32>;
var<workgroup> primitive_mixed: atomic<u32>;
var<workgroup> uniform_mixed: u32;
var<workgroup> uniform_prim_flag: u32;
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
  let material_slot = instances[instance_slot].source.material_handle;
  if (material_slot >= native_material_count()) {
    return vec2u(0xffffffffu, 1u);
  }
  if (instances[instance_slot].generation != settings.generation) {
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
  let pixel = vec2u(
    (tile % settings.tiles_x) * 8u + (lane & 7u),
    (tile / settings.tiles_x) * 8u + (lane >> 3u)
  );
  var key = vec2u(0xffffffffu);
  if (pixel.x < settings.width && pixel.y < settings.height) {
    key = textureLoad(visibility, vec2i(pixel), 0).xy;
  }
  let result = winner_bin(pixel, key);
  ${
    finalPixel
      ? `if (result.x == 0xffffffffu && pixel.x < settings.width && pixel.y < settings.height) {
    seed_unassigned(pixel, all(key == EENGINE_VISIBILITY_KEY_EMPTY));
  }`
      : ""
  }
  tile_keys[lane] = result.x;
  var primitive = vec2u(0xffffffffu);
  if (result.x != 0xffffffffu) {
    primitive = key;
  }
  primitive_keys[lane] = primitive;
  if (lane == 0u) {
    atomicStore(&mixed, 0u);
    atomicStore(&primitive_mixed, 0u);
  }
  for (var at = lane; at < 128u; at += 64u) {
    atomicStore(&local_keys[at], 0xffffffffu);
    atomicStore(&local_counts[at], 0u);
  }
  if (result.y != 0u) {
    atomicAdd(&scratch[0u], 1u);
  }
  workgroupBarrier();

  if (result.x != tile_keys[0]) {
    atomicOr(&mixed, 1u);
  }
  if (any(primitive != primitive_keys[0])) {
    atomicOr(&primitive_mixed, 1u);
  }
  workgroupBarrier();
  if (lane == 0u) {
    let is_mixed = atomicLoad(&mixed);
    uniform_mixed = is_mixed;
    uniform_prim_flag = select(0u, 0x8000u, is_mixed == 0u && result.x != 0xffffffffu && atomicLoad(&primitive_mixed) == 0u);
  }
  let is_uniform = workgroupUniformLoad(&uniform_mixed) == 0u;
  // Coalesced 128B cache-line write of u16 per-lane bin_map (0x7fff = unassigned, bit 15 on lane 0 = uniform_primitive).
  if ((lane & 1u) == 0u) {
    var b0 = min(tile_keys[lane], 0x7fffu);
    let b1 = min(tile_keys[lane + 1u], 0x7fffu);
    if (lane == 0u) {
      b0 |= uniform_prim_flag;
    }
    queue[settings.bin_map_offset + tile * ${NATIVE_EXECUTION_BIN_MAP_WORDS_PER_TILE}u + (lane >> 1u)] =
      b0 | (b1 << 16u);
  }

  if (is_uniform) {
    if (lane == 0u && result.x != 0xffffffffu) {
      atomicAdd(&scratch[4u + result.x], 1u);
      atomicAdd(&scratch[2u], 1u);
      if (uniform_prim_flag != 0u) {
        atomicAdd(&scratch[3u], 1u);
      }
    }
    return;
  }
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
  reserved: u32,
}
@group(0) @binding(0) var<uniform> settings: FinalizeSettings;
@group(0) @binding(1) var<storage, read> scratch: array<u32>;
@group(0) @binding(2) var<storage, read> known_bins: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> queue: array<u32>;
var<workgroup> scan: array<u32, 64>;
var<workgroup> running_total: u32;

@compute @workgroup_size(64)
fn finalize(@builtin(local_invocation_index) lane: u32) {
  if (lane == 0u) {
    running_total = 0u;
  }
  workgroupBarrier();
  let chunks = (settings.bins + 63u) / 64u;
  for (var chunk = 0u; chunk < chunks; chunk++) {
    let bin = chunk * 64u + lane;
    let uniform_pixels = select(0u, scratch[4u + bin] * 64u, bin < settings.bins);
    let mixed_pixels = select(0u, scratch[4u + settings.bins + bin], bin < settings.bins);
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
    if (bin < settings.bins) {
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
    }
    workgroupBarrier();
    if (lane == 0u) {
      running_total += scan[63];
    }
    workgroupBarrier();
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
  reserved: u32,
}
@group(0) @binding(0) var<uniform> settings: ScatterSettings;
@group(0) @binding(1) var<storage, read_write> scratch: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> queue: array<u32>;
var<workgroup> tile_bins: array<u32, 64>;
var<workgroup> mixed: atomic<u32>;
var<workgroup> uniform_mixed: u32;
var<workgroup> uniform_bin: u32;
var<workgroup> uniform_prim_bit: u32;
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
  let tile = group.y * groups.x + group.x;
  if (tile >= settings.tile_capacity) {
    return;
  }
  let packed_pair = queue[settings.bin_map_offset + tile * ${NATIVE_EXECUTION_BIN_MAP_WORDS_PER_TILE}u + (lane >> 1u)];
  let raw_entry = select(packed_pair & 0xffffu, packed_pair >> 16u, (lane & 1u) != 0u);
  let bin = raw_entry & 0x7fffu;
  tile_bins[lane] = bin;
  if (lane == 0u) {
    atomicStore(&mixed, 0u);
    uniform_prim_bit = select(0u, 0x80000000u, (raw_entry & 0x8000u) != 0u);
  }
  for (var at = lane; at < 128u; at += 64u) {
    atomicStore(&local_keys[at], 0x7fffu);
    atomicStore(&local_counts[at], 0u);
  }
  workgroupBarrier();

  if (bin != tile_bins[0]) {
    atomicOr(&mixed, 1u);
  }
  workgroupBarrier();
  if (lane == 0u) {
    uniform_mixed = atomicLoad(&mixed);
    uniform_bin = tile_bins[0];
  }
  let px = (tile % settings.tiles_x) * 8u + (lane & 7u);
  let py = (tile / settings.tiles_x) * 8u + (lane >> 3u);
  let packed_xy = (px & 0x7fffu) | ((py & 0x7fffu) << 16u);

  if (workgroupUniformLoad(&uniform_mixed) == 0u) {
    let u_bin = workgroupUniformLoad(&uniform_bin);
    if (u_bin == 0x7fffu) {
      return;
    }
    if (lane == 0u) {
      let tile_slot = atomicAdd(&scratch[4u + settings.bins * 2u + u_bin], 1u);
      uniform_dest = queue[u_bin * ${NATIVE_EXECUTION_BIN_WORDS}u] + tile_slot * 64u;
    }
    workgroupBarrier();
    let dest = uniform_dest + lane;
    let payload = packed_xy | select(0u, uniform_prim_bit, lane == 0u);
    if (dest < settings.bin_map_offset) {
      queue[dest] = payload;
    } else {
      atomicAdd(&scratch[1u], 1u);
    }
    return;
  }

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
