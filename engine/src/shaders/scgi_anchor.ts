import { PRIMARY_SURFACE_MOTION_WGSL } from "./primary_surface_motion.js";
import { SCGI_RECEIVER_SNAPSHOT_WGSL } from "../render/gi/ScgiReceiverSnapshot.js";
import { scgiDemandWgsl } from "../render/gi/ScgiDemand.js";
import { SCGI_FILTERING_WGSL } from "../render/gi/ScgiFiltering.js";
import { SCGI_SPATIAL_WGSL } from "../render/gi/ScgiSpatial.js";
import { SCGI_ABI, SCGI_ABI_WGSL, SCGI_IRRADIANCE_WGSL } from "../render/gi/ScgiAbi.js";
import type { ScgiAllocationPlan } from "../render/gi/ScgiCapacity.js";
import { surfaceGeometryCompletionWgsl } from "./surface_geometry_completion.js";
import { PRIMARY_SURFACE_POSITION_WGSL } from "./native_resolved_position.js";
import { PRIMARY_SURFACE_IDENTITY_WGSL } from "./primary_surface_identity.js";
import { nativePublicationAccessors } from "../gpu/NativePublicationAbi.js";
import { FINAL_PIXEL_DIRECTORY_WGSL } from "../gpu/FinalPixelAbi.js";
import { scgiCacheRequestWgsl } from "./scgi_cache.js";

export const SCGI_ANCHOR_SETTINGS_BYTES = 240;

/** Existing resident geometry decode, exact scene lineage and material revision.
 * One invocation owns one half pixel. No Surface/Temporal output is read. */
export function scgiAnchorWgsl(plan: ScgiAllocationPlan, product: boolean): string {
  const productBindings = product
    ? `
@group(1) @binding(0) var<storage, read> product_heap: array<u32>;
@group(1) @binding(1) var<storage, read> product_bank_0: array<u32>;
@group(1) @binding(2) var<storage, read> product_bank_1: array<u32>;
@group(1) @binding(3) var<storage, read> product_bank_2: array<u32>;
@group(1) @binding(4) var<storage, read> product_bank_3: array<u32>;
`
    : "";
  return /* wgsl */ `
${surfaceGeometryCompletionWgsl(product, false, false, true)}
${PRIMARY_SURFACE_POSITION_WGSL}
${PRIMARY_SURFACE_IDENTITY_WGSL}
${SCGI_ABI_WGSL}
${FINAL_PIXEL_DIRECTORY_WGSL}
struct AnchorSettings {
  source: vec4u,
  source_payload: vec4u,
  dimensions: vec4u,
  camera_position_exposure: vec4f,
  viewMatrix: mat4x4f,
  background: vec4f,
  inverse_view_projection: mat4x4f,
  segment: vec4u,
  control: vec4u,
}
@group(0) @binding(0) var<uniform> settings: AnchorSettings;
@group(0) @binding(1) var<storage, read> meshlet_work: EEngineMeshletWorkQueueRead;
@group(0) @binding(2) var<storage, read> source_heap: array<u32>;
@group(0) @binding(3) var<storage, read> vertex_payload: array<u32>;
@group(0) @binding(4) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var visibility: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> instance_identity: array<vec4u>;
@group(0) @binding(7) var<storage, read> native_publication: array<u32>;
@group(0) @binding(8) var<storage, read_write> scratch: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> anchors: array<ScgiAnchor>;
${productBindings}
const geometry_needs: u32 = 1u << 7u;
${nativePublicationAccessors("native_publication")}
${scgiCacheRequestWgsl(plan, true)}
${scgiDemandWgsl(plan.halfPixels, plan.halfWidth)}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= settings.segment.y {
    return;
  }
  let halfIndex = settings.segment.x + id.x;
  let halfExtent = (settings.dimensions.xy + vec2u(1u)) / 2u;
  let base = vec2u(halfIndex % halfExtent.x, halfIndex / halfExtent.x) * 2u;
  var result: ScgiAnchor;
  result.sourcePixel = 0xffffffffu;
  var pixel = base;
  var key = EENGINE_VISIBILITY_KEY_EMPTY;
  for (var step = 0u; step < 4u; step++) {
    let corner = (settings.control.x + step) % 4u;
    let candidate = base + vec2u(corner & 1u, corner >> 1u);
    if any(candidate >= settings.dimensions.xy) {
      continue;
    }
    let value = textureLoad(visibility, vec2i(candidate), 0).x;
    let resolved = eengine_visibility_key_resolve(value, meshlet_work.header.generation,
      meshlet_work.header.written_count);
    if resolved.valid != 0u {
      pixel = candidate;
      key = value;
      break;
    }
  }
  let decoded = eengine_visibility_key_resolve(key, meshlet_work.header.generation,
    meshlet_work.header.written_count);
  if decoded.valid == 0u {
    anchors[halfIndex - settings.segment.x] = result;
    return;
  }
  let work = meshlet_work.elements[decoded.meshlet_work_slot];
  if work.instance_slot >= arrayLength(&frame_instances) || work.instance_slot >= arrayLength(&instance_identity) ||
    work.material_slot_or_range >= native_material_count() {
    anchors[halfIndex - settings.segment.x] = result;
    return;
  }
  let instance = frame_instances[work.instance_slot];
  let lineage = instance_identity[work.instance_slot];
  let entry = native_material_entry(work.material_slot_or_range);
  if instance.generation != meshlet_work.header.generation ||
    !eengine_instance_active(instance.source) || lineage.x == 0u || lineage.y != instance.source.instance_lifetime_generation ||
    lineage.w == 0u || entry.value_revision == 0u || entry.program_index == 0xffffffffu ||
    work.geometry_slot != instance.source.geometry_record_index ||
    work.material_slot_or_range != instance.source.material_handle {
    anchors[halfIndex - settings.segment.x] = result;
    return;
  }
  ${
    product
      ? ""
      : `if eengine_instance_virtual_geometry(instance.source) {
    anchors[halfIndex - settings.segment.x] = result;
    return;
  }`
  }
  var asset = instance.source.geometry_record_index;
  var meshlet = work.meshlet_slot;
  ${
    product
      ? `if eengine_instance_virtual_geometry(instance.source) {
    let resolvedAsset = eengine_geometry_product_resolve_asset_v1(&product_heap,
      work.geometry_slot, eengine_instance_geometry_generation(instance.source));
    if !resolvedAsset.valid || resolvedAsset.product_table_slot != instance.source.product_table_slot {
      anchors[halfIndex - settings.segment.x] = result;
      return;
    }
    let reference = product_heap[5u] + work.geometry_slot * 4u;
    asset = product_heap[reference + 2u];
    let groupBegin = product_heap[resolvedAsset.asset_word_offset + 22u];
    let group = work.meshlet_slot >> 7u;
    if group < groupBegin || group - groupBegin >= resolvedAsset.group_count {
      anchors[halfIndex - settings.segment.x] = result;
      return;
    }
    meshlet = (group - groupBegin) * 128u + (work.meshlet_slot & 127u);
  }`
      : ""
  }
  let geometry = geometry_complete_resolved(decoded, work, instance);
  let interpolation = winner_interpolate(geometry.coefficients, vec2f(pixel) + vec2f(0.5), vec2f(settings.dimensions.xy));
  if (interpolation.flags & WINNER_VALUE_VALID) == 0u {
    anchors[halfIndex - settings.segment.x] = result;
    return;
  }
  let position = primary_surface_position(geometry.world_plane, settings.inverse_view_projection,
    pixel, settings.dimensions.xy, geometry.position.p0, geometry.position.p1, geometry.position.p2, geometry.coefficients);
  var normal = geometry.world_plane.xyz;
  if (instance.source.flags & 16u) != 0u && dot(normal, settings.camera_position_exposure.xyz - position) < 0.0 {
    normal = -normal;
  }
  if !winner_finite3(position) || !winner_finite3(normal) {
    anchors[halfIndex - settings.segment.x] = result;
    return;
  }
  result.positionValid = array<f32, 4>(position.x, position.y, position.z, 1.0);
  result.normal = array<f32, 3>(normal.x, normal.y, normal.z);
  result.sourcePixel = pixel.y * settings.dimensions.x + pixel.x;
  result.depth = -(settings.viewMatrix * vec4f(position, 1.0)).z;
  // Full meshlet/local primitive tuple. No 32-bit hash or truncation.
  if !eengine_instance_virtual_geometry(instance.source) {
    meshlet = work.meshlet_slot - source_geometry.meshlet_begin;
  }
  let identity = primary_surface_identity(lineage, instance.source, asset, meshlet,
    decoded.local_primitive, entry.value_revision);
  result.receiverReference = array<u32, 4>(work.instance_slot, asset, meshlet, decoded.local_primitive);
  anchors[halfIndex - settings.segment.x] = result;
  // Spatially distributed, unique global priorities retain the exact Q budget
  // and fair commit-only rotation across odd extents and physical segments.
  let demandPriority = scgi_demand_priority(halfIndex, settings.control.z);
  if demandPriority >= ${plan.profile.requests}u {
    atomicAdd(&scratch[${plan.scratch.ranges.cacheControl!.offset / 4 + 7}u], 1u);
    return;
  }
  var request: array<u32, ${SCGI_ABI.request.stride / 4}>;
  request[0] = bitcast<u32>(position.x);
  request[1] = bitcast<u32>(position.y);
  request[2] = bitcast<u32>(position.z);
  request[4] = bitcast<u32>(normal.x);
  request[5] = bitcast<u32>(normal.y);
  request[6] = bitcast<u32>(normal.z);
  request[7] = work.instance_slot;
  for (var lane = 0u; lane < 12u; lane++) {
    request[8u + lane] = identity[lane];
  }
  for (var lane = 0u; lane < 4u; lane++) {
    request[24u + lane] = identity[12u + lane];
  }
  request[22] = halfIndex;
  scgi_store_receiver_request(request, demandPriority);
}
`;
}

/** One invocation per new physical patch, never per request: unique seed writer.
 * History is a committed world-only field, with its own old guide and scale. */
export function scgiSeedWgsl(plan: ScgiAllocationPlan): string {
  const patch = plan.world.ranges.patches!.offset / 4;
  const state = plan.world.ranges.cacheState!.offset / 4;
  const sources = plan.scratch.ranges.seedSources!.offset / 4;
  return /* wgsl */ `
${SCGI_ABI_WGSL}
${SCGI_FILTERING_WGSL}
${SCGI_IRRADIANCE_WGSL}
${SCGI_RECEIVER_SNAPSHOT_WGSL}
${PRIMARY_SURFACE_MOTION_WGSL}
struct SeedSettings {
  previous_inverse_view_projection: mat4x4f,
  previous_view: mat4x4f,
  previous_projection: mat4x4f,
  current_view: mat4x4f,
  extent_segment: vec4u,
  history_segment: vec4u,
  thresholds: vec4f,
  control: vec4u,
}
@group(0) @binding(0) var<uniform> settings: SeedSettings;
@group(0) @binding(1) var<storage, read_write> world: array<u32>;
@group(0) @binding(2) var<storage, read> scratch: array<u32>;
@group(0) @binding(3) var<storage, read> anchors: array<ScgiAnchor>;
@group(0) @binding(4) var<storage, read> history: array<ScgiHalfField>;
@group(0) @binding(5) var<storage, read> previous_numeric: array<u32>;
@group(0) @binding(6) var<storage, read> current_receivers: ScgiReceiverPublication;
@group(0) @binding(7) var<storage, read> previous_receivers: ScgiReceiverPublication;
fn finite(v: vec3f) -> bool {
  return all(abs(v) <= vec3f(3.402823466e38));
}
fn decode_oct(packed: u32) -> vec3f {
  let p = unpack2x16snorm(packed);
  var n = vec3f(p, 1.0 - abs(p.x) - abs(p.y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= min(scratch[${plan.scratch.ranges.cacheControl!.offset / 4 + 35}u], ${plan.profile.patches}u)) { return; }
  let slot = scratch[${plan.scratch.ranges.seedList!.offset / 4}u + id.x];
  if slot >= ${plan.profile.patches}u || settings.control.x == 0u || world[15u] != 0u ||
    previous_numeric[15u] != 0u || previous_numeric[43u] != world[43u] || previous_numeric[27u] != world[27u] {
    return;
  }
  for (var lane = 1u; lane < 8u; lane++) {
    // View cuts are a screen fact. Device/scene/numeric revisions must agree.
    if lane != 3u && previous_numeric[lane] != world[lane] {
      return;
    }
  }
  let at = ${patch}u + slot * ${SCGI_ABI.patch.stride / 4}u;
  if (world[at + 39u] != 0u) { return; }
  let source = scratch[${sources}u + slot];
  if source == 0u || world[${state}u + slot * 4u + 3u] == 0u || world[at + 68u] != 0u {
    return;
  }
  let index = source - 1u;
  if index < settings.extent_segment.z || index - settings.extent_segment.z >= settings.extent_segment.w {
    return;
  }
  let anchor = anchors[index - settings.extent_segment.z];
  if anchor.positionValid[3] != 1.0 || scgi_receiver_index(&current_receivers, 0u, anchor.receiverReference[0]) == 0xffffffffu {
    return;
  }
  let normal = vec3f(anchor.normal[0], anchor.normal[1], anchor.normal[2]);
  let current = vec3f(anchor.positionValid[0], anchor.positionValid[1], anchor.positionValid[2]);
  let receiver = scgi_receiver_load(&current_receivers, 0u, anchor.receiverReference[0]);
  if (receiver.identity[13] == 0u) { return; }
  let identity = scgi_receiver_identity(receiver, anchor.receiverReference);
  let previous = scgi_receiver_previous(receiver, current);
  let pixelIndex = anchor.sourcePixel;
  let pixel = vec2u(pixelIndex % settings.extent_segment.x, pixelIndex / settings.extent_segment.x);
  let motion = primary_surface_motion(current, previous, pixel, settings.extent_segment.xy,
    settings.current_view, settings.previous_view, settings.previous_projection, true);
  if (!motion.valid) { return; }
  let uv = motion.previous_uv;
  if any(uv < vec2f(0.0)) || any(uv >= vec2f(1.0)) {
    return;
  }
  let halfExtent = (settings.extent_segment.xy + vec2u(1u)) / 2u;
  let oldPixel = vec2u(uv * vec2f(settings.extent_segment.xy)) / 2u;
  let oldIndex = oldPixel.y * halfExtent.x + oldPixel.x;
  if oldIndex < settings.history_segment.x || oldIndex - settings.history_segment.x >= settings.history_segment.y {
    return;
  }
  let old = history[oldIndex - settings.history_segment.x];
  if (old.confidenceFlags & 3u) != 3u || !(old.depth > 0.0) || old.sourcePixel >= settings.extent_segment.x * settings.extent_segment.y {
    return;
  }
  if (scgi_receiver_index(&previous_receivers, 0u, old.receiverReference[0]) == 0xffffffffu) { return; }
  let old_identity = scgi_receiver_identity(scgi_receiver_load(&previous_receivers, 0u, old.receiverReference[0]), old.receiverReference);
  for (var lane = 0u; lane < 16u; lane++) {
    if old_identity[lane] != identity[lane] {
      return;
    }
  }
  let oldNormal = decode_oct(old.octNormal);
  if !(dot(normal, oldNormal) >= settings.thresholds.y) || !(abs(old.depth - motion.expected_depth) <= settings.thresholds.x) {
    return;
  }
  let oldSource = vec2u(old.sourcePixel % settings.extent_segment.x, old.sourcePixel / settings.extent_segment.x);
  if any(oldSource / 2u != oldPixel) {
    return;
  }
  let ndc = (vec2f(oldSource) + 0.5) / vec2f(settings.extent_segment.xy) * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let a = settings.previous_inverse_view_projection * vec4f(ndc, 0.0, 1.0);
  let b = settings.previous_inverse_view_projection[2];
  let va = settings.previous_view * a;
  let vb = settings.previous_view * b;
  let denominator = vb.z + old.depth * b.w;
  if denominator == 0.0 {
    return;
  }
  let h = a - b * ((va.z + old.depth * a.w) / denominator);
  if h.w == 0.0 {
    return;
  }
  let oldPosition = h.xyz / h.w;
  if !finite(oldPosition) || !finite(previous) || !finite(current) {
    return;
  }
  let delta = previous - oldPosition;
  let worldDelta = current - oldPosition;
  if abs(dot(delta, normal)) > settings.thresholds.x || abs(dot(delta, oldNormal)) > settings.thresholds.x ||
    abs(dot(worldDelta, normal)) > settings.thresholds.x || abs(dot(worldDelta, oldNormal)) > settings.thresholds.x ||
    length(delta) > settings.thresholds.z || length(worldDelta) > settings.thresholds.z {
    return;
  }
  let coefficients = scgi_unpack_irradiance(old.packedCoefficients, scgi_field_scale(old.confidenceFlags));
  for (var lane = 0u; lane < 12u; lane++) {
    if !(abs(coefficients[lane]) <= 3.402823466e38) {
      return;
    }
  }
  for (var lane = 0u; lane < 3u; lane++) {
    world[at + 32u + lane] = bitcast<u32>(coefficients[lane]);
  }
  let confidence = f32((old.confidenceFlags >> 10u) & 65535u) / 65535.0 * 0.25;
  world[at + 35u] = bitcast<u32>(confidence);
  for (var lane = 0u; lane < 12u; lane++) {
    world[at + 40u + lane] = bitcast<u32>(coefficients[lane]);
    world[at + 52u + lane] = bitcast<u32>(coefficients[lane]);
  }
  // Seed contributes effective16 to filtering, never a real query cohort.
  world[at + 39u] = SCGI_SEED_COUNT;
  world[${state}u + slot * 4u + 1u] = 0u;
  world[at + 69u] = 1u;
  for(var lane=0u;lane<4u;lane++) {world[at+64u+lane]=world[4u+lane];}
}
`;
}

/** Sparse spatial initialization reads only the committed A0 numeric role.
 * Candidate writes cannot become another seed's input in this dispatch. */
export function scgiWorldSeedWgsl(plan: ScgiAllocationPlan): string {
  const patch = plan.world.ranges.patches!.offset / 4;
  const state = plan.world.ranges.cacheState!.offset / 4;
  const map = plan.world.ranges.map!.offset / 4;
  const seeds = plan.scratch.ranges.seedList!.offset / 4;
  const count = plan.scratch.ranges.cacheControl!.offset / 4 + 35;
  const numeric = plan.numeric.ranges.irradiance!.offset / 4;
  return /* wgsl */ `
${SCGI_SPATIAL_WGSL}
${SCGI_FILTERING_WGSL}
@group(0) @binding(0) var<storage, read_write> world: array<u32>;
@group(0) @binding(1) var<storage, read> scratch: array<u32>;
@group(0) @binding(2) var<storage, read> previous: array<u32>;
fn value(at: u32) -> vec3f {
  return bitcast<vec3f>(vec3u(world[at], world[at + 1u], world[at + 2u]));
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= min(scratch[${count}u], ${plan.profile.patches}u) || world[15u] != 0u || previous[15u] != 0u) {
    return;
  }
  for (var lane = 1u; lane < 8u; lane++) {
    if (lane != 3u && world[lane] != previous[lane]) {
      return;
    }
  }
  let slot = scratch[${seeds}u + id.x];
  if (slot >= ${plan.profile.patches}u) {
    return;
  }
  let at = ${patch}u + slot * 76u;
  if (world[${state}u + slot * 4u + 3u] == 0u || world[at + 39u] != 0u) {
    return;
  }
  let position = value(at);
  let normal = value(at + 4u);
  let bin = vec2i(scgi_bin_coordinate(normal));
  var coefficients: array<f32, 12>;
  var total = 0.0;
  for (var c = world[at + 21u]; c < ${plan.profile.cascades}u; c++) {
    let scale = bitcast<f32>(world[27u + c * 4u]);
    if (!(scale > 0.0) || !scgi_inside_cascade(position, value(8u), scale, ${plan.profile.resolution}u)) {
      continue;
    }
    let center = vec3i(floor(position / scale));
    let origin = bitcast<vec3i>(vec3u(world[40u + c * 4u], world[41u + c * 4u], world[42u + c * 4u]));
    for (var neighbor = 0u; neighbor < 27u; neighbor++) {
      let coord = center + vec3i(i32(neighbor % 3u) - 1, i32((neighbor / 3u) % 3u) - 1, i32(neighbor / 9u) - 1);
      let rel = coord - origin;
      if (any(rel < vec3i(0)) || any(rel >= vec3i(${plan.profile.resolution}))) {
        continue;
      }
      let r = ${plan.profile.resolution};
      let xyz = ((coord % vec3i(r)) + vec3i(r)) % vec3i(r);
      let cell = (c * ${plan.profile.resolution ** 3}u + u32((xyz.x * r + xyz.y) * r + xyz.z)) * 16u;
      for (var direction = 0u; direction < 9u; direction++) {
        let step = (direction + 4u) % 9u;
        var selected = bin + vec2i(i32(step % 3u) - 1, i32(step / 3u) - 1);
        if (selected.x < 0 || selected.x > 3) {
          selected.x = select(-1 - selected.x, 7 - selected.x, selected.x > 3);
          selected.y = 3 - selected.y;
        }
        if (selected.y < 0 || selected.y > 3) {
          selected.y = select(-1 - selected.y, 7 - selected.y, selected.y > 3);
          selected.x = 3 - selected.x;
        }
        let entry = ${map}u + (cell + u32(selected.y * 4 + selected.x)) * 2u;
        let candidate = world[entry];
        if (candidate >= ${plan.profile.patches}u || candidate == slot || world[${state}u + candidate * 4u + 3u] == 0u) {
          continue;
        }
        let source = ${patch}u + candidate * 76u;
        let old = ${numeric}u + candidate * 16u;
        if (world[source + 23u] != world[entry + 1u] || previous[old] != world[source + 23u] ||
            previous[old + 1u] != world[source + 31u] || previous[old + 3u] == 0u || previous[old + 2u] < 8u) {
          continue;
        }
        // Version rejection precedes the mutable dirty lane: this excludes
        // every other target of this dispatch before any seed writes are read.
        if (world[${state}u + candidate * 4u + 1u] != 0u) {
          continue;
        }
        var matches = true;
        for (var lane = 0u; lane < 12u; lane++) {
          if (scgi_support_identity_lane(lane) && world[at + 8u + lane] != world[source + 8u + lane]) {
            matches = false;
          }
        }
        let delta = value(source) - position;
        let source_normal = value(source + 4u);
        let tolerance = scale * 0.02;
        let d2 = dot(delta, delta) / (scale * scale);
        if (!matches || dot(normal, source_normal) < 0.9 || abs(dot(delta, normal)) > tolerance ||
            abs(dot(delta, source_normal)) > tolerance || d2 >= 1.0) {
          continue;
        }
        let weight = (1.0 - d2) * (1.0 - d2);
        let fraction = weight / (total + weight);
        for (var lane = 0u; lane < 12u; lane++) {
          coefficients[lane] = coefficients[lane] * (1.0 - fraction) + bitcast<f32>(previous[old + 4u + lane]) * fraction;
        }
        total += weight;
        break;
      }
    }
    if (total > 0.0) {
      break;
    }
  }
  if (total == 0.0) {
    return;
  }
  for (var lane = 0u; lane < 12u; lane++) {
    if (!(abs(coefficients[lane]) <= 3.402823466e38)) {
      return;
    }
  }
  for (var lane = 0u; lane < 3u; lane++) {
    world[at + 32u + lane] = bitcast<u32>(coefficients[lane]);
  }
  for (var lane = 0u; lane < 12u; lane++) {
    world[at + 40u + lane] = bitcast<u32>(coefficients[lane]);
    world[at + 52u + lane] = bitcast<u32>(coefficients[lane]);
  }
  world[at + 39u] = SCGI_SEED_COUNT;
  world[at + 35u] = bitcast<u32>(0.25);
  world[at + 69u] = 1u;
  world[${state}u + slot * 4u + 1u] = 0u;
  for (var lane = 0u; lane < 4u; lane++) {
    world[at + 64u + lane] = world[4u + lane];
  }
}
`;
}
