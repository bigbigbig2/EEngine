import { nativePublicationAccessors } from "../gpu/NativePublicationAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../gpu/GpuVisibilityKeyAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { NATIVE_MATERIAL_DIRECTORY_WGSL } from "../gpu/GpuNativeMaterialPublication.js";
import { FINAL_PIXEL_DIRECTORY_WGSL } from "../gpu/FinalPixelAbi.js";
import { RESIDENT_WINNER_WORK_WGSL } from "../gpu/ResidentClusterAbi.js";
import { NATIVE_MATERIAL_RECIPE_FEATURE as RECIPE } from "../material/NativeMaterialRecipe.js";

/** One 12B tile record with an exact 64-bit coverage mask. Bin metadata
 * retains the 32B indirect ABI; counts/dispatches now count tiles, not pixels. */
export const NATIVE_EXECUTION_BIN_WORDS = 8;
export const NATIVE_EXECUTION_BIN_STRIDE = NATIVE_EXECUTION_BIN_WORDS * 4;
export const NATIVE_EXECUTION_TILE_WORDS = 3;
export const NATIVE_EXECUTION_WORKGROUP_SIZE = 64;
export const NATIVE_EXECUTION_SHARED_BYTES = 2320;

export function nativeExecutionClassifyWgsl(finalPixel = false): string {
  return /* wgsl */ `
${GPU_VISIBILITY_KEY_WGSL}
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${RESIDENT_WINNER_WORK_WGSL}
${finalPixel ? FINAL_PIXEL_DIRECTORY_WGSL : NATIVE_MATERIAL_DIRECTORY_WGSL}
struct BinSettings {
  width: u32, height: u32, bins: u32, tile_capacity: u32,
  generation: u32, tiles_x: u32, metadata_words: u32, windows: u32,
  window_tiles_x: u32, window_tiles_y: u32, windows_x: u32, bank_capacity: u32,
  low_rate: u32, low_data_word: u32, reserved0: u32, reserved1: u32,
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
var<workgroup> quad_low: array<u32, 64>;
var<workgroup> mixed: atomic<u32>;
var<workgroup> primitive_mixed: atomic<u32>;
var<workgroup> uniform_mixed: u32;
// At most 64 distinct keys, with 128 slots; no loss at high entropy.
var<workgroup> local_keys: array<atomic<u32>, 128>;
var<workgroup> local_low: array<atomic<u32>, 128>;
var<workgroup> local_high: array<atomic<u32>, 128>;
fn winner_bin(pixel: vec2u, key: vec2u) -> vec2u {
  if pixel.x >= settings.width || pixel.y >= settings.height {
    return vec2u(0xffffffffu, 0u);
  }
  let decoded = eengine_visibility_key_decode(key);
  if decoded.empty != 0u {
    return vec2u(0xffffffffu, 0u);
  }
  if decoded.valid == 0u || settings.generation == 0u ||
      geometry_frame.control.generation != settings.generation || geometry_frame.control.status != 0u ||
      decoded.instance_slot >= arrayLength(&instances) {
    return vec2u(0xffffffffu, 1u);
  }
  let instance_slot = decoded.instance_slot;
  let material_slot = instances[instance_slot].source.material_handle;
  if material_slot >= native_material_count() {
    return vec2u(0xffffffffu, 1u);
  }
  if instances[instance_slot].generation != settings.generation {
    return vec2u(0xffffffffu, 1u);
  }
  // MeshletWork is the resolved material owner, including multi-material meshes.
  let material = native_material_entry(material_slot);
  let bin = material.execution_bin;
  if material.program_index == 0xffffffffu || bin >= settings.bins {
    return vec2u(0xffffffffu, 1u);
  }
  if any(known_bins[bin] != vec2u(material.program_index, material.binding_set)) {
    return vec2u(0xffffffffu, 1u);
  }
  return vec2u(bin, 0u);
}

fn publish_tile(bin: u32, tile: u32, low: u32, high: u32, uniform_primitive: bool) {
  let tile_xy = vec2u(tile % settings.tiles_x, tile / settings.tiles_x);
  let window = tile_xy.x / settings.window_tiles_x +
    (tile_xy.y / settings.window_tiles_y) * settings.windows_x;
  let window_bin = window * settings.bins + bin;
  let at = atomicAdd(&scratch[4u + window_bin], 1u);
  // A bin can occur at most once per tile. Its admitted capacity is all tiles,
  // independent of scene entropy or previous-frame feedback.
  if at >= settings.bank_capacity { atomicAdd(&scratch[1u], 1u); return; }
  let destination = settings.metadata_words + (window_bin * settings.bank_capacity + at) * ${NATIVE_EXECUTION_TILE_WORDS}u;
  queue[destination] = tile | select(0u, 0x80000000u, uniform_primitive);
  queue[destination + 1u] = low;
  queue[destination + 2u] = high;
}
fn publish_low_tile(bin: u32, tile: u32, mask: u32) {
  let tile_xy = vec2u(tile % settings.tiles_x, tile / settings.tiles_x);
  let window = tile_xy.x / settings.window_tiles_x +
    (tile_xy.y / settings.window_tiles_y) * settings.windows_x;
  let window_bin = window * settings.bins + bin;
  let at = atomicAdd(&scratch[4u + settings.bins * settings.windows + window_bin], 1u);
  if (at >= settings.bank_capacity) {
    atomicAdd(&scratch[1u], 1u);
    return;
  }
  let destination = settings.low_data_word + (window_bin * settings.bank_capacity + at) * 2u;
  queue[destination] = tile;
  queue[destination + 1u] = mask;
}
@compute @workgroup_size(64)
fn classify(@builtin(workgroup_id) group: vec3u, @builtin(num_workgroups) groups: vec3u,
  @builtin(local_invocation_index) lane: u32) {
  let tile = group.y * groups.x + group.x;
  if tile >= settings.tile_capacity { return; }
  let pixel = vec2u((tile % settings.tiles_x) * 8u + lane % 8u,
    (tile / settings.tiles_x) * 8u + lane / 8u);
  var key = vec2u(0xffffffffu);
  if pixel.x < settings.width && pixel.y < settings.height {
    key = textureLoad(visibility, vec2i(pixel), 0).xy;
  }
  let result = winner_bin(pixel, key);
  tile_keys[lane] = result.x;
  var primitive = vec2u(0xffffffffu);
  if result.x != 0xffffffffu { primitive = key; }
  primitive_keys[lane] = primitive;
  quad_low[lane] = 0u;
  for (var at = lane; at < 128u; at += 64u) {
    atomicStore(&local_keys[at], 0xffffffffu);
    atomicStore(&local_low[at], 0u);
    atomicStore(&local_high[at], 0u);
  }
  if result.y != 0u { atomicAdd(&scratch[0u], 1u); }
  workgroupBarrier();
  if (settings.low_rate != 0u) {
    if ((lane & 9u) == 0u && result.x != 0xffffffffu &&
        pixel.x + 1u < settings.width && pixel.y + 1u < settings.height) {
      let decoded = eengine_visibility_key_decode(key);
      let entry = native_material_entry(instances[decoded.instance_slot].source.material_handle);
      let required = ${RECIPE.UniformMaterial | RECIPE.Unlit}u;
      let flags = entry.recipe.y;
      if (known_bins[settings.bins + result.x].x != 0u && entry.recipe.x == 0u && flags == required &&
          tile_keys[lane + 1u] == result.x && tile_keys[lane + 8u] == result.x && tile_keys[lane + 9u] == result.x &&
          all(primitive_keys[lane + 1u] == key) && all(primitive_keys[lane + 8u] == key) &&
          all(primitive_keys[lane + 9u] == key)) {
        quad_low[lane] = 1u;
      }
    }
    workgroupBarrier();
  }
  let quad_lane = lane & ~9u;
  let reduced = quad_low[quad_lane] != 0u;
  if result.x != tile_keys[0] { atomicOr(&mixed, 1u); }
  if any(primitive != primitive_keys[0]) { atomicOr(&primitive_mixed, 1u); }
  workgroupBarrier();
  if lane == 0u { uniform_mixed = atomicLoad(&mixed); }
  if workgroupUniformLoad(&uniform_mixed) == 0u && settings.low_rate == 0u {
    if lane == 0u && result.x != 0xffffffffu {
      let uniform_primitive = atomicLoad(&primitive_mixed) == 0u;
      publish_tile(result.x, tile, 0xffffffffu, 0xffffffffu, uniform_primitive);
      atomicAdd(&scratch[2u], 1u);
      if uniform_primitive { atomicAdd(&scratch[3u], 1u); }
    }
    return;
  }
  if result.x != 0xffffffffu && !reduced {
    var slot = (result.x * 2654435761u) & 127u;
    for (var probe = 0u; probe < 128u; probe++) {
      var previous: u32;
      var exchanged: bool;
      // A weak-CAS spurious failure must not consume a probe or invent a miss.
      loop {
        let reservation = atomicCompareExchangeWeak(&local_keys[slot], 0xffffffffu, result.x);
        previous = reservation.old_value;
        exchanged = reservation.exchanged;
        if exchanged || previous != 0xffffffffu { break; }
      }
      if exchanged || previous == result.x {
        if lane < 32u { atomicOr(&local_low[slot], 1u << lane); }
        else { atomicOr(&local_high[slot], 1u << (lane - 32u)); }
        break;
      }
      slot = (slot + 1u) & 127u;
    }
  }
  workgroupBarrier();
  // At most 16 representatives per tile. Only the first representative for a
  // route emits its compact mask; no extra global hash or full pixel queue.
  if (quad_low[lane] != 0u) {
    var first = true;
    var mask = 0u;
    for (var quad = 0u; quad < 16u; quad++) {
      let representative = (quad / 4u) * 16u + (quad % 4u) * 2u;
      if (quad_low[representative] != 0u && tile_keys[representative] == result.x) {
        mask |= 1u << quad;
        if (representative < lane) { first = false; }
      }
    }
    if (first) { publish_low_tile(result.x, tile, mask); }
  }
  for (var at = lane; at < 128u; at += 64u) {
    let bin = atomicLoad(&local_keys[at]);
    if bin != 0xffffffffu {
      let low = atomicLoad(&local_low[at]);
      let high = atomicLoad(&local_high[at]);
      let first_bit = select(32u + firstTrailingBit(high), firstTrailingBit(low), low != 0u);
      let ref_prim = primitive_keys[first_bit];
      var bin_uniform_primitive = (low | high) != 0u && any(ref_prim != vec2u(0xffffffffu));
      var rem_low = low;
      while (rem_low != 0u && bin_uniform_primitive) {
        bin_uniform_primitive = all(primitive_keys[firstTrailingBit(rem_low)] == ref_prim);
        rem_low &= rem_low - 1u;
      }
      var rem_high = high;
      while (rem_high != 0u && bin_uniform_primitive) {
        bin_uniform_primitive = all(primitive_keys[32u + firstTrailingBit(rem_high)] == ref_prim);
        rem_high &= rem_high - 1u;
      }
      publish_tile(bin, tile, low, high, bin_uniform_primitive);
      if bin_uniform_primitive { atomicAdd(&scratch[3u], 1u); }
    }
  }
}
`;
}

export const NATIVE_EXECUTION_CLASSIFY_WGSL = nativeExecutionClassifyWgsl();

export const NATIVE_EXECUTION_FINALIZE_WGSL = /* wgsl */ `
struct FinalizeSettings { bins: u32, tile_capacity: u32, metadata_words: u32, max_groups: u32,
  windows: u32, low_rate: u32, low_data_word: u32, reserved2: u32, }
@group(0) @binding(0) var<uniform> settings: FinalizeSettings;
@group(0) @binding(1) var<storage, read> scratch: array<u32>;
@group(0) @binding(2) var<storage, read> known_bins: array<vec2u>;
@group(0) @binding(3) var<storage, read_write> queue: array<u32>;
@compute @workgroup_size(64)
fn finalize(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
  let bin = id.x + id.y * groups.x * 64u;
  if bin >= settings.bins * settings.windows { return; }
  let count = min(scratch[4u + bin], settings.tile_capacity);
  let x = min(count, settings.max_groups);
  let y = select(0u, (count + max(x, 1u) - 1u) / max(x, 1u), count != 0u);
  let base = bin * ${NATIVE_EXECUTION_BIN_WORDS}u;
  queue[base] = settings.metadata_words + bin * settings.tile_capacity * ${NATIVE_EXECUTION_TILE_WORDS}u;
  queue[base + 1u] = count;
  queue[base + 2u] = x;
  queue[base + 3u] = y;
  queue[base + 4u] = select(0u, 1u, count != 0u);
  queue[base + 5u] = known_bins[bin % settings.bins].x;
  queue[base + 6u] = known_bins[bin % settings.bins].y;
  queue[base + 7u] = 0u;
  if (settings.low_rate != 0u) {
    let low_base = (settings.bins * settings.windows + bin) * ${NATIVE_EXECUTION_BIN_WORDS}u;
    let low_count = min(scratch[4u + settings.bins * settings.windows + bin], settings.tile_capacity);
    let groups = (low_count + 3u) / 4u;
    let low_x = min(groups, settings.max_groups);
    queue[low_base] = settings.low_data_word + bin * settings.tile_capacity * 2u;
    queue[low_base + 1u] = low_count;
    queue[low_base + 2u] = low_x;
    queue[low_base + 3u] = select(0u, (groups + max(low_x, 1u) - 1u) / max(low_x, 1u), groups != 0u);
    queue[low_base + 4u] = select(0u, 1u, groups != 0u);
    queue[low_base + 5u] = known_bins[bin % settings.bins].x;
    queue[low_base + 6u] = known_bins[bin % settings.bins].y;
    queue[low_base + 7u] = scratch[0u] | (scratch[1u] << 16u);
    queue[base + 7u] = low_base;
  }
}
`;
