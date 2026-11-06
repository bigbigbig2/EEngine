import { surfaceGeometryCompletionWgsl } from "./surface_geometry_completion.js";
import { PRIMARY_SURFACE_POSITION_WGSL } from "./native_resolved_position.js";
import { VSM_RECEIVER_GUIDE_WGSL } from "../gpu/GpuVsmReceiverAbi.js";

import { VSM_MAX_CLIP_LEVELS } from "../gpu/GpuVsmProjectionAbi.js";
import { GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { VSM_PAGE_TABLE_WGSL } from "./vsm_page_table.js";

/** Complete two-level demand, aggregated into 128 slots per 64-lane group.
 * Footprints may exceed the hash capacity: probe exhaustion publishes both
 * the bit and score directly, without dropping demand. */
export const VSM_RECEIVER_AGGREGATION_WGSL = /* wgsl */ `
fn mark_requested_page(page: u32) {
  let word = page / 32u;
  let prior = atomicOr(&requested[word], 1u << (page % 32u));
  if (prior == 0u) {
    atomicOr(&demand_words[4u + word / 32u], 1u << (word % 32u));
  }
}
var<workgroup> receiver_keys: array<atomic<u32>, 128>;
var<workgroup> receiver_scores: array<atomic<u32>, 128>;

fn record_receiver_page(page: u32, weight: u32) {
  if (page == VSM_INVALID_SLOT) {
    return;
  }
  let key = page + 1u;
  var slot = (page * 2654435761u) & 127u;
  for (var attempt = 0u; attempt < 128u; attempt++) {
    let reservation = atomicCompareExchangeWeak(&receiver_keys[slot], 0u, key);
    if (reservation.exchanged || reservation.old_value == key) {
      atomicAdd(&receiver_scores[slot], weight);
      return;
    }
    if (reservation.old_value != 0u) {
      slot = (slot + 1u) & 127u;
    }
  }
  mark_requested_page(page);
  atomicAdd(&receiver_priority[page], weight);
}

fn publish_receiver_pages(pair: vec2u, lane: u32) {
  record_receiver_page(pair.x, 2u);
  record_receiver_page(pair.y, 1u);
  workgroupBarrier();
  for (var slot = lane; slot < 128u; slot += 64u) {
    let key = atomicLoad(&receiver_keys[slot]);
    if (key != 0u) {
      let page = key - 1u;
      mark_requested_page(page);
      atomicAdd(&receiver_priority[page], atomicLoad(&receiver_scores[slot]));
    }
  }
}
`;

/** Receiver-driven directional VSM demand. GPU allocation consumes this bounded buffer next. */
export const VSM_RECEIVER_DEMAND_WGSL = /* wgsl */ `
${VSM_PAGE_TABLE_WGSL}
${VSM_RECEIVER_GUIDE_WGSL}
${surfaceGeometryCompletionWgsl(true, true, false, false, false, 1 << 7)}
${PRIMARY_SURFACE_POSITION_WGSL}
struct ReceiverSettings {
  source: vec4u,
  source_payload: vec4u,
  dimensions: vec4u,
}
@group(0) @binding(10) var<uniform> settings: ReceiverSettings;
@group(0) @binding(11) var<storage, read> source_heap: array<u32>;
@group(0) @binding(12) var<storage, read> vertex_payload: array<u32>;
@group(0) @binding(13) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(14) var<storage, read> product_heap: array<u32>;
@group(0) @binding(15) var<storage, read> product_bank_0: array<u32>;
@group(0) @binding(16) var<storage, read> product_bank_1: array<u32>;
@group(0) @binding(17) var<storage, read> product_bank_2: array<u32>;
@group(0) @binding(18) var<storage, read> product_bank_3: array<u32>;
const geometry_needs: u32 = 128u;
@group(0) @binding(19) var receiver_guide: texture_storage_2d<rgba32float, write>;
@group(0) @binding(20) var receiver_spatial: texture_storage_2d<rgba32uint, write>;

struct Camera {
  transform: mat4x4f,
  transform_inverse: mat4x4f,
  view_matrix: mat4x4f,
  view_matrix_inverse: mat4x4f,
  projection_matrix: mat4x4f,
  projection_matrix_inverse: mat4x4f,
  view_projection_matrix: mat4x4f,
  view_projection_matrix_inverse: mat4x4f,
  frustum: array<vec4f,
  6>,
  device_depth_to_view_space: vec4f,
};

struct Constants {
  light_view: mat4x4f,
  clip_origin_extent: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  dimensions: vec4u,
  control: vec4u,
  viewport: vec4f,
  depth_range: vec4f,
  identity: vec4u,
  selector: vec4f, // camera world position, distance multiplier
  footprint: vec4f, // bounded maximum filter radius (texels), reserved
};

@group(0) @binding(0) var<uniform> camera: Camera;
@group(0) @binding(1) var receiver_depth: texture_depth_2d;
@group(0) @binding(2) var visibility_key: texture_2d<u32>;
@group(0) @binding(3) var<uniform> constants: Constants;
@group(0) @binding(4) var<storage, read_write> requested: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read> meshlet_work: EEngineMeshletWorkQueueRead;
@group(0) @binding(6) var<storage, read> instances: array<EEngineInstanceRecord>;
@group(0) @binding(8) var<storage, read_write> receiver_priority: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> demand_words: array<atomic<u32>>;

fn project_world_to_pages(world: vec3f) -> vec2u {
  if (any(world != world) || any(abs(world) > vec3f(3.4028234663852886e38))) {
    return vec2u(VSM_INVALID_SLOT);
  }
  let light = constants.light_view * vec4f(world, 1.0);
  let selected = vsm_select_clip(length(world - constants.selector.xyz),
    constants.clip_origin_extent[0].z, constants.selector.w, constants.control.x, constants.dimensions.w);
  var result = vec2u(VSM_INVALID_SLOT);
  for (var endpoint = 0u; endpoint < 2u; endpoint++) {
    let level = selected + endpoint;
    if (level >= constants.control.x) { break; }
    let clip = constants.clip_origin_extent[level];
    let page = vsm_world_page(light.xy, clip, 0u, constants.dimensions.w);
    if (vsm_world_in_window(page, clip, 0u, constants.dimensions.w)) {
      result[endpoint] = vsm_world_page_entry_index(level, 0u, page, constants.dimensions.w);
    }
  }
  return result;
}

// Exactly one receiver per fixed cell. Largest same-instance/depth cluster wins;
// ties prefer the nearest reverse-Z foreground, then the fixed pixel order.
fn receiver_pages(id: vec3u) -> vec2u {
  let rate = max(1u, constants.control.w);
  let extent = (constants.dimensions.xy + vec2u(rate - 1u)) / rate;
  if (any(id.xy >= extent)) {
    return vec2u(VSM_INVALID_SLOT);
  }
  if (rate == 2u) {
    textureStore(receiver_guide, vec2i(id.xy), vec4f(0.0));
    textureStore(receiver_spatial, vec2i(id.xy), vec4u(0u, 0u, VSM_INVALID_SLOT, 0u));
  }
  var depths: array<f32, 4>;
  var keys: array<u32, 4>;
  var slots: array<u32, 4>;
  var pixels: array<vec2u, 4>;
  let count = rate * rate;
  for (var i = 0u; i < count; i++) {
    slots[i] = VSM_INVALID_SLOT;
    let pixel = id.xy * rate + vec2u(i % rate, i / rate);
    pixels[i] = pixel;
    if (any(pixel >= constants.dimensions.xy)) { continue; }
    let depth = textureLoad(receiver_depth, vec2i(pixel), 0);
    if (!(depth > 0.0 && depth <= 1.0)) { continue; }
    let key = textureLoad(visibility_key, vec2i(pixel), 0).x;
    let decoded = eengine_visibility_key_resolve(key, meshlet_work.header.generation, meshlet_work.header.written_count);
    if (decoded.valid == 0u || decoded.meshlet_work_slot >= min(meshlet_work.header.capacity, arrayLength(&meshlet_work.elements))) { continue; }
    let slot = meshlet_work.elements[decoded.meshlet_work_slot].instance_slot;
    if (slot >= arrayLength(&instances) || slot >= arrayLength(&frame_instances)) { continue; }
    let flags = instances[slot].flags;
    if ((flags & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.ReceivesShadow}u) != ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.ReceivesShadow}u ||
        (flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u || eengine_instance_shading_bin_id(flags) < 4u) { continue; }
    depths[i] = depth;
    keys[i] = key;
    slots[i] = slot;
  }
  var selected = VSM_INVALID_SLOT;
  var best_count = 0u;
  var best_depth = 0.0;
  for (var i = 0u; i < count; i++) {
    if (slots[i] == VSM_INVALID_SLOT) { continue; }
    var cluster = 0u;
    for (var j = 0u; j < count; j++) {
      if (slots[j] == slots[i] && abs(depths[i] - depths[j]) <= max(depths[i], depths[j]) * 0.01) {
        cluster++;
      }
    }
    if (cluster > best_count || (cluster == best_count && depths[i] > best_depth)) {
      selected = i;
      best_count = cluster;
      best_depth = depths[i];
    }
  }
  if (selected == VSM_INVALID_SLOT) { return vec2u(VSM_INVALID_SLOT); }
  let pixel = pixels[selected];
  // Recover only the selected triangle's position/plane once, never material
  // attributes. This exact ray/plane position matches NativeSurface at page
  // boundaries; depth-only quantization cannot select a different virtual page.
  let selected_key = eengine_visibility_key_resolve(keys[selected], meshlet_work.header.generation, meshlet_work.header.written_count);
  let selected_work = meshlet_work.elements[selected_key.meshlet_work_slot];
  let instance = frame_instances[selected_work.instance_slot];
  if (instance.generation != meshlet_work.header.generation) { return vec2u(VSM_INVALID_SLOT); }
  let geometry = geometry_complete_resolved(selected_key, selected_work, instance);
  let world = primary_surface_position(geometry.world_plane, camera.view_projection_matrix_inverse,
    pixel, constants.dimensions.xy, geometry.position.p0, geometry.position.p1,
    geometry.position.p2, geometry.coefficients);
  if (!winner_finite3(world)) { return vec2u(VSM_INVALID_SLOT); }
  let raw_normal = geometry.world_plane.xyz;
  let normal = select(raw_normal, -raw_normal, dot(raw_normal, constants.selector.xyz - world) < 0.0);
  let packed = vsm_pack_normal(normal);
  if (rate == 2u) {
    textureStore(receiver_guide, vec2i(id.xy), vec4f(world, 0.0));
    let plane_offset = -dot(vsm_unpack_plane_normal(packed), world - constants.selector.xyz);
    textureStore(receiver_spatial, vec2i(id.xy), vec4u(bitcast<u32>(plane_offset), packed,
      slots[selected], pixel.x | (pixel.y << 16u)));
  }
  return project_world_to_pages(world);
}

${VSM_RECEIVER_AGGREGATION_WGSL}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lane: u32) {
  let pair = receiver_pages(id);
  publish_receiver_pages(pair, lane);
}
@compute @workgroup_size(64)
fn mark_coarse(@builtin(global_invocation_id) id: vec3u) {
  let pages = constants.dimensions.w;
  let axis = vsm_storage_axis(pages, 5u);
  let level = id.x / (axis * axis);
  if (level >= constants.control.x || constants.depth_range.w == 0.0) {
    return;
  }
  let local = id.x % (axis * axis);
  let clip = constants.clip_origin_extent[level];
  let minimum = vsm_window_minimum(clip, 5u, pages);
  let world = minimum + vec2i(i32(local % axis), i32(local / axis));
  if (!vsm_world_in_window(world, clip, 5u, pages)) {
    return;
  }
  let entry = vsm_world_page_entry_index(level, 5u, world, pages);
  mark_requested_page(entry);
}

`;

/** Temporary diagnostic specialization. Reuse the exact production receiver
 * predicate/projection and aggregation. Adds 256B pages + 16B atomics, two
 * barriers and one 16B write per group. Raw counts are logical receiver
 * attempts before aggregation, not the new global atomic count. Never time this.
 */
export function vsmReceiverDemandDiagnosticWgsl(): string {
  const begin = VSM_RECEIVER_DEMAND_WGSL.indexOf("@compute @workgroup_size(8, 8, 1)");
  const end = VSM_RECEIVER_DEMAND_WGSL.indexOf("@compute @workgroup_size(64)", begin);
  const original = VSM_RECEIVER_DEMAND_WGSL.slice(begin, end);
  if (begin < 0 || end < 0 || !original.includes("publish_receiver_pages(pair, lane);")) {
    throw new Error("VSM diagnostic receiver specialization no longer matches its producer");
  }
  const main = /* wgsl */ `
@group(0) @binding(7) var<storage, read_write> diagnostic_workgroups: array<vec4u>;
var<workgroup> diagnostic_pages: array<u32, 64>;
var<workgroup> diagnostic_totals: array<atomic<u32>, 4>;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u,
  @builtin(local_invocation_index) lane: u32, @builtin(workgroup_id) group: vec3u,
  @builtin(num_workgroups) groups: vec3u) {
  let pair = receiver_pages(id);
  let page = pair.x;
  diagnostic_pages[lane] = page;
  publish_receiver_pages(pair, lane);
  workgroupBarrier();
  if (page != VSM_INVALID_SLOT) {
    var first_page = true;
    var first_word = true;
    for (var previous = 0u; previous < lane; previous++) {
      let other = diagnostic_pages[previous];
      first_page = first_page && other != page;
      first_word = first_word && (other == VSM_INVALID_SLOT || other / 32u != page / 32u);
    }
    atomicAdd(&diagnostic_totals[0], 1u);
    if (first_page) { atomicAdd(&diagnostic_totals[1], 1u); }
    if (first_word) { atomicAdd(&diagnostic_totals[2], 1u); }
  }
  workgroupBarrier();
  if (lane == 0u) {
    let index = group.y * groups.x + group.x;
    let raw = atomicLoad(&diagnostic_totals[0]);
    let pages = atomicLoad(&diagnostic_totals[1]);
    let words = atomicLoad(&diagnostic_totals[2]);
    let global_attempts = atomicLoad(&diagnostic_totals[3]);
    diagnostic_workgroups[index + 1u] = vec4u(raw, pages, words, global_attempts);
    if (index == 0u) {
      diagnostic_workgroups[0] = vec4u(constants.dimensions.xy, constants.control.y, groups.x * groups.y);
    }
  }
}
`;
  // Count both exhausted-probe publication and normal slot publication. This
  // specialization is absent from timed/production shaders.
  const aggregation = VSM_RECEIVER_AGGREGATION_WGSL.replaceAll(
    "atomicOr(&requested[",
    "atomicAdd(&diagnostic_totals[3], 1u);\n    atomicOr(&requested[",
  );
  const prefix = VSM_RECEIVER_DEMAND_WGSL.slice(0, begin).replace(VSM_RECEIVER_AGGREGATION_WGSL, aggregation);
  return prefix + main + VSM_RECEIVER_DEMAND_WGSL.slice(end);
}

/** Previous submitted demand owns the sorted active list until the first View
 * clears it. Read-only storage and indirect use share this buffer safely. */
export const VSM_RESET_DEMAND_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> active_words: array<u32>;
@group(0) @binding(1) var<storage, read_write> requested: array<u32>;
@group(0) @binding(2) var<storage, read_write> priority: array<u32>;
@group(0) @binding(3) var<storage, read_write> admitted: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= active_words[3]) { return; }
  let summaries = (arrayLength(&requested) + 31u) / 32u;
  let word = active_words[4u + summaries + id.x];
  var bits = requested[word];
  requested[word] = 0u;
  admitted[word] = 0u;
  while (bits != 0u) {
    let bit = firstTrailingBit(bits);
    bits &= bits - 1u;
    priority[word * 32u + bit] = 0u;
  }
}
`;
