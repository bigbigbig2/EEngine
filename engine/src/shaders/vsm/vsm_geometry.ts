import {
  vsmGeometryWgsl,
  VSM_ATTRIBUTE_OPAQUE_SW_BIT,
  VSM_SW_RASTER_MAX_BBOX_AREA,
  VSM_SW_RASTER_MAX_SPAN_TEXELS
} from "../../gpu/GpuVsmGeometryAbi.js";
import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../../gpu/GpuFrameInstanceAbi.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../../gpu/GpuVisibilityKeyAbi.js";
import { NATIVE_RASTER_DIRECTORY_WGSL } from "../../gpu/GpuNativeMaterialPublication.js";
import { residentSurfaceReaderWgsl } from "../resident_surface_reader.js";
import { SHADOW_BOUNDS_WGSL } from "../../gpu/GpuShadowBoundsAbi.js";
import { VSM_MAX_CLIP_LEVELS } from "../../gpu/GpuVsmProjectionAbi.js";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "../resident_geometry.js";
import { foliageWindConsumerWgsl } from "../foliage/foliage_wind.js";
import { VSM_WPO_WEIGHT_WGSL } from "./vsm_foliage_wpo.js";
import { swOmmEvalTriN3ForBufferWgsl } from "../foliage/sw_omm.js";
import {
  SW_OMM_CHUNK_HEADER_WORDS,
  SW_OMM_HEADER_WORDS
} from "../../geometry/SparseOpacityMicromap.js";
import {
  prefixScan256Vec2InclusiveWgsl,
  prefixScan256Vec2LdsWgsl,
  prefixScan64ExclusiveWgsl,
  prefixScan64LdsWgsl
} from "../subgroup_primitives.js";

export function vsmResidentPullWgsl(windEnabled = false): string {
  return /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${RESIDENT_GEOMETRY_WGSL}
${windEnabled ? VSM_WPO_WEIGHT_WGSL : ""}
fn vsm_triangle_ids(meshlet: u32, triangle: u32) -> vec3u {
  let header = prepared[meshlet];
  let cluster = hot_raster_cluster_read(&source_heap, header.descriptor_slot);
  var ids = resident_triangle_unrotated(cluster, triangle);
  // Light view has +Z = travel = -sunDir (right x up = +Z), so sun-facing CCW
  // triangles already have area < 0 in light XY and flip to CCW in NDC under
  // vsm_atlas_position's Y inversion. Only negative-determinant mirrors flip.
  if (hot_instance_mirrored(frame_instances[header.instance_slot].flags)) {
    ids = ids.xzy;
  }
  return ids;
}
fn vsm_world_vertex(meshlet: u32, vertex: u32) -> vec3f {
  let header = prepared[meshlet];
  let hot_inst = frame_instances[header.instance_slot];
  let cluster = hot_raster_cluster_read(&source_heap, header.descriptor_slot);
  let local_pos = resident_position(cluster, vertex);
  var world = hot_instance_world_position(hot_inst, local_pos);
  ${
    windEnabled
      ? `let pivot = vec3f(hot_inst.affine_0.w, hot_inst.affine_1.w, hot_inst.affine_2.w);
  let wpo_w = vsm_wpo_weight(
    pivot,
    hot_inst.flags,
    constants.wpo_origin_dist,
    constants.wpo_params.y,
    constants.wpo_params.x
  );
  if (wpo_w > 0.0 && foliage_wind_is_active()) {
    let cold_inst = source_instances[header.instance_slot];
    let has_vc = resident_has_vertex_color(cluster);
    let wind_bits = eengine_instance_wind_params_bits(cold_inst);
    world += foliage_wind_displace(
      local_pos,
      resident_normal(cluster, vertex),
      world,
      pivot,
      cold_inst.bounds_min.xyz,
      cold_inst.bounds_max.xyz,
      has_vc,
      select(vec4f(1.0), resident_color(cluster, vertex), has_vc),
      wind_bits,
      false
    ) * wpo_w;
  }`
      : ""
  }
  return world;
}
fn vsm_light_vertex(meshlet: u32, vertex: u32) -> vec3f {
  return (constants.light_view * vec4f(vsm_world_vertex(meshlet, vertex), 1.0)).xyz;
}
`;
}

export const VSM_RESIDENT_PULL_WGSL = vsmResidentPullWgsl(false);

export interface VsmAttributeLayout {
  readonly world: number;
  readonly normal: number;
  readonly tangent: number;
  readonly uv01: number;
  readonly uv2: number;
  readonly color: number;
  readonly object: number;
  readonly vectors: number;
}

export const VSM_GEOMETRY_CONSTANTS_WGSL = /* wgsl */ `
struct VsmGeometryConstants {
  light_view: mat4x4f,
  clips: array<vec4f, ${VSM_MAX_CLIP_LEVELS}>,
  dimensions: vec4u,
  control: vec4u,
  parameters: vec4f,
  depth_range: vec4f,
  identity: vec4u,
  selector: vec4f,
  footprint: vec4f,
  wpo_origin_dist: vec4f,
  wpo_params: vec4f,
}
`;

/** Shared page projection and conservative triangle/page test. Z is left to
 * hardware primitive clipping, including triangles crossing the depth range. */
export const VSM_TRIANGLE_PAGE_MATH_WGSL = /* wgsl */ `
// Identical original-triangle depth evaluator for SW and HW. Coverage remains
// independently rasterized; depth never includes the physical atlas origin.
struct VsmCanonicalDepthPlane { anchor: vec4f, slope: vec2f, }
fn vsm_canonical_depth_plane(a: vec3f, b: vec3f, c: vec3f) -> VsmCanonicalDepthPlane {
  let ab = b - a;
  let ac = c - a;
  let determinant = ab.x * ac.y - ab.y * ac.x;
  if !(abs(determinant) > 0.0 && abs(determinant) <= 3.402823e38) {
    return VsmCanonicalDepthPlane(vec4f(0.0), vec2f(0.0));
  }
  let slope = vec2f(ab.z * ac.y - ac.z * ab.y, ab.x * ac.z - ac.x * ab.z) / determinant;
  let valid = all(abs(slope) <= vec2f(3.402823e38));
  return VsmCanonicalDepthPlane(vec4f(a, f32(valid)), slope);
}
fn vsm_canonical_depth_at(anchor: vec4f, slope: vec2f, center: vec2f) -> f32 {
  let d = center - anchor.xy;
  return fma(slope.y, d.y, fma(slope.x, d.x, anchor.z));
}
fn vsm_page_rect(page: VsmPageWork) -> vec4f {
  let gutter = page.cell * f32(constants.dimensions.z) / f32(constants.dimensions.y);
  return vec4f(vec2f(page.world) * page.cell - vec2f(gutter),
    vec2f(page.world + vec2i(1)) * page.cell + vec2f(gutter));
}
fn vsm_triangle_page(a: vec2f, b: vec2f, c: vec2f, rect: vec4f) -> bool {
  let lo = min(a, min(b, c));
  let hi = max(a, max(b, c));
  let margin = (max(abs(lo), abs(hi)) + vec2f(1.0)) * 0.000004;
  if any(hi + margin < rect.xy) || any(lo - margin > rect.zw) { return false; }
  let center = (rect.xy + rect.zw) * 0.5;
  let radius = (rect.zw - rect.xy) * 0.5 + margin;
  let edges = array<vec2f, 3>(b - a, c - b, a - c);
  for (var edge = 0u; edge < 3u; edge++) {
    let axis = vec2f(-edges[edge].y, edges[edge].x);
    let projections = vec3f(dot(a - center, axis), dot(b - center, axis), dot(c - center, axis));
    let reach = dot(abs(axis), radius);
    if min(projections.x, min(projections.y, projections.z)) > reach ||
       max(projections.x, max(projections.y, projections.z)) < -reach { return false; }
  }
  return true;
}
fn vsm_atlas_position_slot(light: vec3f, page: VsmPageWork, use_composite: bool) -> vec4f {
  let pitch = constants.dimensions.y + constants.dimensions.z * 2u;
  let slots_per_axis = max(1u, constants.dimensions.w / pitch);
  let comp_p1 = page.flags >> 16u;
  var origin = vec2u(page.atlas_origin & 0xffffu, page.atlas_origin >> 16u);
  if (use_composite && comp_p1 != 0u) {
    let comp_slot = comp_p1 - 1u;
    origin = vec2u(comp_slot % slots_per_axis, comp_slot / slots_per_axis) * pitch + vec2u(constants.dimensions.z);
  }
  let uv = light.xy / page.cell - vec2f(page.world);
  let texel = vec2f(origin) + uv * f32(constants.dimensions.y);
  let extent_x = f32(constants.dimensions.w);
  let extent_y = f32(select(constants.dimensions.w, constants.control.z, constants.control.z != 0u));
  return vec4f(texel.x / extent_x * 2.0 - 1.0,
    1.0 - texel.y / extent_y * 2.0,
    (constants.depth_range.y - light.z) * constants.depth_range.z, 1.0);
}
fn vsm_atlas_position(light: vec3f, page: VsmPageWork) -> vec4f {
  return vsm_atlas_position_slot(light, page, false);
}
`;

/** Resident source validation retains full numeric/topology checks before
 * triangle dirty/backface rejection. Attributes are pulled by actual raster
 * consumers rather than copied into a worst-case source vertex arena. */
export function vsmSourcePrepareWgsl(attributes: VsmAttributeLayout, pageWords: number, bankCount = 4): string {
  return /* wgsl */ `requires unrestricted_pointer_parameters;
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${GPU_VISIBILITY_KEY_WGSL}
${NATIVE_RASTER_DIRECTORY_WGSL}
${SHADOW_BOUNDS_WGSL}
${VSM_WPO_WEIGHT_WGSL}
${vsmGeometryWgsl(attributes.vectors, pageWords)}
${VSM_GEOMETRY_CONSTANTS_WGSL}
@group(0) @binding(0) var<uniform> settings: VsmChunkSettings;
@group(0) @binding(1) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(2) var<storage, read> source: ViewClusterQueueRead;
@group(0) @binding(3) var<storage, read> source_heap: array<u32>;
${Array.from({ length: bankCount }, (_, i) => `@group(0) @binding(${9 + i}) var<storage, read> product_bank_${i}: array<u32>;`).join("\n")}
struct PreparedSource { elements: array<VsmPreparedMeshlet>, }
@group(0) @binding(13) var<storage, read_write> prepared: PreparedSource;
@group(0) @binding(14) var<storage, read> directory: array<NativeRasterDirectoryEntry>;
@group(0) @binding(15) var<storage, read_write> status: VsmRasterStatus;
@group(0) @binding(16) var<uniform> constants: VsmGeometryConstants;
@group(1) @binding(0) var<storage, read> bin_attributes: array<u32>;
@group(1) @binding(1) var<storage, read> bounds: ShadowBoundsQueue;
@group(1) @binding(2) var<storage, read> allocation: VsmAllocation;
@group(1) @binding(3) var<storage, read_write> records: array<VsmSourcePages>;
${VSM_TRIANGLE_PAGE_MATH_WGSL}
var<workgroup> source_has_page: atomic<u32>;
fn vsm_valid_source_bounds(slot: u32) -> bool {
  if bounds.header.invalid != 0u || bounds.header.generation != status.source_generation ||
    bounds.header.count != status.source_count || slot >= bounds.header.count || bounds.elements[slot].valid == 0u {
    atomicOr(&status.failure, 128u);
    return false;
  }
  // Card H2 (VSM 2.0): valid == 2u (cleanly culled by vsm_cull_aux) or 3u (transparent tint caster) skip without failure.
  return bounds.elements[slot].valid == 1u;
}
${residentSurfaceReaderWgsl(bankCount)}
var<workgroup> counts: vec2u;
var<workgroup> active_attributes: u32;
var<workgroup> source_transform: mat4x4f;
var<workgroup> determinant: f32;
var<workgroup> task_valid: u32;
var<workgroup> has_supported_page: u32;
@compute @workgroup_size(128)
fn prepare_source(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let local = group.y * settings.control.z + group.x;
  let slot = settings.chunk.x + local;
  if lane == 0u {
    task_valid = 0u;
    atomicStore(&source_has_page, 0u);
    if local < settings.chunk.y && slot < status.source_count && slot < source.control.count {
      let candidate = source.refs[slot];
      task_valid = select(0u, 1u, candidate.instance_slot < arrayLength(&frame_instances) &&
        candidate.descriptor_slot != 0u && candidate.descriptor_slot < source_heap[0]);
      if task_valid == 0u { atomicOr(&status.failure, 1u); }
      if task_valid != 0u && !vsm_valid_source_bounds(slot) {
        task_valid = 0u;
      }
      prepared.elements[local].counts = vec2u(0u);
      prepared.elements[local].reserved = 0u;
    }
  }
  if workgroupUniformLoad(&task_valid) == 0u { return; }
  let cluster_ref = source.refs[slot];
  let frame_instance = frame_instances[cluster_ref.instance_slot];
  let inst_pivot = vec3f(frame_instance.affine_0.w, frame_instance.affine_1.w, frame_instance.affine_2.w);
  let inst_wpo_w = vsm_wpo_weight(
    inst_pivot,
    frame_instance.flags,
    constants.wpo_origin_dist,
    constants.wpo_params.y,
    constants.wpo_params.x
  );
  let is_dynamic_wpo = inst_wpo_w > 0.0 || (frame_instance.flags & ${GPU_INSTANCE_FLAGS.DynamicShadowCaster}u) != 0u;
  let separate = constants.wpo_params.z != 0.0;
  let box = bounds.elements[slot].light_xy;
  let margin = (max(abs(box.xy), abs(box.zw)) + vec2f(1.0)) * 0.000004;
  for (var word = lane; word < (allocation.written + 31u) / 32u; word += 128u) {
    var mask = 0u;
    for (var bit = 0u; bit < min(32u, allocation.written - word * 32u); bit++) {
      let page_work = allocation.records[word * 32u + bit];
      if (separate && !is_dynamic_wpo && (page_work.flags & VSM_PAGE_DYNAMIC_ONLY) != 0u) {
        continue;
      }
      let rect = vsm_page_rect(page_work);
      if all(box.zw + margin >= rect.xy) && all(box.xy - margin <= rect.zw) {
        mask |= 1u << bit;
      }
    }
    records[local].bits[word] = mask;
    if mask != 0u {
      atomicOr(&source_has_page, 1u);
    }
  }
  workgroupBarrier();
  if lane == 0u {
    has_supported_page = atomicLoad(&source_has_page);
  }
  if workgroupUniformLoad(&has_supported_page) == 0u { return; }
  let work = geometry_resolve_work(EEngineVisibilityKeyResolveResult(cluster_ref.instance_slot, cluster_ref.descriptor_slot, 0u, 1u, 0u), frame_instance);
  if lane == 0u {
    counts = vec2u(0u);
    if slot < status.source_count {
      if work.instance_slot >= arrayLength(&frame_instances) || work.material_slot_or_range >= arrayLength(&directory) {
        atomicOr(&status.failure, 1u);
      } else {
        let instance = frame_instances[work.instance_slot];
        let material = directory[work.material_slot_or_range];
        let base_bin = material.raster_class * 2u + select(0u, 1u, (work.packed_raster_flags & 16u) != 0u);
        let bin_offset = select(0u, u32(constants.wpo_params.w), separate && is_dynamic_wpo);
        let target_bin = base_bin + bin_offset;
        let expected_inst_gen = select(status.source_generation, settings.source_payload.x, settings.source_payload.x != 0u);
        if instance.generation != expected_inst_gen || material.valid == 0u ||
          target_bin >= settings.control.x ||
          (instance.flags & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow | GPU_INSTANCE_FLAGS.Transparent | GPU_INSTANCE_FLAGS.GeometryPending}u) != ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.CastsShadow}u {
          atomicOr(&status.failure, 2u);
        } else {
          counts = surface_source_load(work);
          if any(counts == vec2u(0u)) || counts.x > 256u || counts.y > 128u {
            counts = vec2u(0u);
            atomicOr(&status.failure, 4u);
          }
          source_transform = hot_instance_object_to_world(instance);
          determinant = hot_instance_det_sign(instance.flags);
          active_attributes = bin_attributes[material.raster_class];
          prepared.elements[local].counts = counts;
          prepared.elements[local].material = work.material_slot_or_range;
          prepared.elements[local].raster_bin = target_bin;
          prepared.elements[local].flags = instance.flags;
          prepared.elements[local].attributes = active_attributes;
          prepared.elements[local].source_slot = slot;
          prepared.elements[local].instance_slot = cluster_ref.instance_slot;
          prepared.elements[local].descriptor_slot = cluster_ref.descriptor_slot;
          atomicAdd(&status.vertices, counts.x);
          atomicAdd(&status.triangles, counts.y);
        }
      }
    }
  }
  workgroupBarrier();
  if workgroupUniformLoad(&counts).x == 0u { return; }
  for (var vertex = lane; vertex < counts.x; vertex += 128u) {
    let world = source_transform * vec4f(surface_source_vertex_position(vertex), 1.0);
    let light = constants.light_view * world;
    if any(light != light) || any(abs(light) > vec4f(3.402823466e38)) { atomicOr(&status.failure, 8u); }
  }
  if lane < counts.y {
    var ids = vec3u(surface_source_triangle_corner(lane, 0u), surface_source_triangle_corner(lane, 1u), surface_source_triangle_corner(lane, 2u));
    if (determinant < 0.0) {
      ids = ids.xzy;
    }
    if any(ids >= vec3u(counts.x)) { atomicOr(&status.failure, 16u); }
  }
}
`;
}

export const VSM_POLYGON_CLIP_WGSL = /* wgsl */ `
struct VsmClipPolygon { count: u32, vertices: array<vec2f, 7>, }
fn vsm_plane_distance(point: vec3f, rect: vec4f, edge: u32) -> f32 {
  switch edge {
    case 0u: { return point.x - rect.x; }
    case 1u: { return rect.z - point.x; }
    case 2u: { return point.y - rect.y; }
    default: { return rect.w - point.y; }
  }
}
// Barycentric lineage survives every intersection. Seven vertices / five fan
// triangles is the exact upper bound of triangle intersect rectangle.
fn vsm_clip_triangle(a: vec3f, b: vec3f, c: vec3f, rect: vec4f) -> VsmClipPolygon {
  var polygon: VsmClipPolygon;
  polygon.count = 3u;
  polygon.vertices[0] = vec2f(0.0); polygon.vertices[1] = vec2f(1.0, 0.0); polygon.vertices[2] = vec2f(0.0, 1.0);
  for (var edge = 0u; edge < 4u; edge++) {
    var next: VsmClipPolygon;
    if polygon.count == 0u { return polygon; }
    var previous = polygon.vertices[polygon.count - 1u];
    var previous_distance = vsm_plane_distance(a * (1.0 - previous.x - previous.y) + b * previous.x + c * previous.y, rect, edge);
    for (var i = 0u; i < polygon.count; i++) {
      let current = polygon.vertices[i];
      let current_distance = vsm_plane_distance(a * (1.0 - current.x - current.y) + b * current.x + c * current.y, rect, edge);
      if (previous_distance < 0.0 && current_distance > 0.0) || (previous_distance > 0.0 && current_distance < 0.0) {
        let t = previous_distance / (previous_distance - current_distance);
        next.vertices[next.count] = mix(previous, current, t);
        next.count++;
      }
      if current_distance >= 0.0 {
        next.vertices[next.count] = current;
        next.count++;
      }
      previous = current;
      previous_distance = current_distance;
    }
    polygon = next;
  }
  return polygon;
}
`;
export function vsmTriangleStreamWgsl(
  vectors: number,
  pageWords: number,
  clipDistances: boolean,
  windEnabled = false,
  bankCount = 4
): string {
  return /* wgsl */ `
${GPU_VISIBILITY_KEY_WGSL}
${vsmGeometryWgsl(vectors, pageWords)}
${VSM_GEOMETRY_CONSTANTS_WGSL}
${windEnabled ? "" : VSM_WPO_WEIGHT_WGSL}
${windEnabled ? foliageWindConsumerWgsl(1, 2, 3, 4) : ""}
@group(0) @binding(0) var<uniform> settings: VsmChunkSettings;
@group(0) @binding(1) var<uniform> constants: VsmGeometryConstants;
@group(0) @binding(2) var<storage, read> source: ViewClusterQueueRead;
@group(0) @binding(3) var<storage, read_write> prepared: array<VsmPreparedMeshlet>;
@group(0) @binding(4) var<storage, read> allocation: VsmAllocation;
@group(0) @binding(5) var<storage, read_write> status: VsmRasterStatus;
@group(0) @binding(6) var<storage, read_write> records: array<VsmSourcePages>;
@group(0) @binding(7) var<storage, read_write> states: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read_write> indices: array<VsmSourceRange>;
@group(1) @binding(0) var<storage, read_write> indirect: array<vec4u>;
@group(1) @binding(1) var<storage, read_write> draws: array<vec4u>;
@group(1) @binding(5) var<storage, read_write> sw_depth: array<atomic<u32>>;
${windEnabled ? "@group(1) @binding(6) var<storage, read> source_instances: array<EEngineInstanceRecord>;" : ""}
@group(1) @binding(7) var<storage, read> sw_omm_buf: array<u32>;
@group(0) @binding(9) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(10) var<storage, read> source_heap: array<u32>;
${residentGeometryBanks(0, 11, bankCount)}
${swOmmEvalTriN3ForBufferWgsl("sw_omm_buf", "vsm_sw_omm_eval_n3")}
fn vsm_sw_omm_tri_state(base_word: u32, tri_idx: u32) -> u32 {
  let tri_count = sw_omm_buf[base_word];
  if (tri_idx >= tri_count) {
    return SW_OMM_TRI_UNKNOWN;
  }
  let chunk_base = base_word + ${SW_OMM_HEADER_WORDS}u + (tri_idx >> 5u) * ${SW_OMM_CHUNK_HEADER_WORDS}u;
  let bit = tri_idx & 31u;
  let lo_mask = sw_omm_buf[chunk_base + 1u];
  let hi_mask = sw_omm_buf[chunk_base + 2u];
  return ((lo_mask >> bit) & 1u) | (((hi_mask >> bit) & 1u) << 1u);
}
${vsmResidentPullWgsl(windEnabled)}
${VSM_TRIANGLE_PAGE_MATH_WGSL}
var<workgroup> wg_lx: array<f32, 256>;
var<workgroup> wg_ly: array<f32, 256>;
var<workgroup> wg_lz: array<f32, 256>;
var<workgroup> wg_meshlet: VsmPreparedMeshlet;
var<workgroup> wg_cluster: HotRasterCluster;
var<workgroup> wg_transform: mat4x4f;
var<workgroup> wg_bounds_min: vec3f;
var<workgroup> wg_bounds_max: vec3f;
var<workgroup> wg_wind_bits: u32;
var<workgroup> wg_wpo_w: f32;
var<workgroup> wg_mirror: u32;
var<workgroup> wg_sw_hits: atomic<u32>;
var<workgroup> wg_hw_hits: atomic<u32>;
var<workgroup> wg_rejected: atomic<u32>;
var<workgroup> wg_hw_tri_mask: array<atomic<u32>, 4>;
var<workgroup> source_pages: array<atomic<u32>, ${pageWords}>;
var<workgroup> wg_block_hits: atomic<u32>;
var<workgroup> wg_has_hits: u32;
var<workgroup> wg_prefix_running: u32;
var<workgroup> uniform_bin_active: u32;
var<workgroup> uniform_chunk_count: u32;
var<workgroup> uniform_triangle_count: u32;
${prefixScan64LdsWgsl("vsm_bin_pfx")}
${prefixScan256Vec2LdsWgsl("vsm_src_scan")}
fn vsm_chunk_count() -> u32 {
  return min(settings.chunk.y, status.source_count - min(settings.chunk.x, status.source_count));
}

// 24.8 fixed-point 32-bit atomicMax compute rasterizer for small opaque VSM triangles.
// Returns true when handled completely on SW (including exact subpixel / depth-range culling),
// or false when the triangle must fall back to the hardware raster path.
fn vsm_sw_raster_triangle(
  a_xy: vec2f,
  b_xy: vec2f,
  c_xy: vec2f,
  z_tri: vec3f,
  page_index: u32,
  page: VsmPageWork,
  double_sided: bool,
  is_dynamic_layer: bool,
  omm_base_word: u32,
  omm_tri_idx: u32,
  mirrored_12: bool
) -> bool {
  if (page_index >= settings.source.x || (page.flags & 16u) != 0u) {
    return false;
  }
  if (page.generation != constants.control.x || (page.flags & 2u) == 0u ||
      page.slot >= constants.control.w) {
    return true;
  }
  let page_size = f32(constants.dimensions.y);
  let border = f32(constants.dimensions.z);
  let pitch_u = settings.source.z;
  let pitch_i = i32(pitch_u);
  let world_f = vec2f(page.world);
  let local0 = (a_xy / page.cell - world_f) * page_size;
  let local1 = (b_xy / page.cell - world_f) * page_size;
  let local2 = (c_xy / page.cell - world_f) * page_size;
  var p0 = local0 + vec2f(border);
  var p1 = local1 + vec2f(border);
  var p2 = local2 + vec2f(border);
  let raw_min = min(p0, min(p1, p2));
  let raw_max = max(p0, max(p1, p2));
  let span = raw_max - raw_min;
  // Unclamped span <= 32 texels guarantees 24.8 edge cross products <= 6.7e7 (zero i32 overflow).
  if (max(span.x, span.y) > ${VSM_SW_RASTER_MAX_SPAN_TEXELS}.0) {
    return false;
  }
  let z0 = z_tri.x;
  let z1 = z_tri.y;
  let z2 = z_tri.z;
  let depth_plane = vsm_canonical_depth_plane(vec3f(local0, z0), vec3f(local1, z1), vec3f(local2, z2));
  if (max(z0, max(z1, z2)) <= 0.0 || min(z0, min(z1, z2)) > 1.0) {
    return true;
  }
  var det_fb = (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
  var swapped_12 = mirrored_12;
  if (det_fb >= 0.0) {
    if (!double_sided || det_fb == 0.0) {
      return true;
    }
    let tmp_p = p1;
    p1 = p2;
    p2 = tmp_p;
    det_fb = -det_fb;
    swapped_12 = !swapped_12;
  }
  let q0 = vec2i(round(p0 * 256.0));
  let q1 = vec2i(round(p1 * 256.0));
  let q2 = vec2i(round(p2 * 256.0));
  let qmin = min(q0, min(q1, q2));
  let qmax = max(q0, max(q1, q2));
  let min_x = max(0, (qmin.x + 127) >> 8u);
  let min_y = max(0, (qmin.y + 127) >> 8u);
  let max_x = min(pitch_i - 1, (qmax.x - 128) >> 8u);
  let max_y = min(pitch_i - 1, (qmax.y - 128) >> 8u);
  if (min_x > max_x || min_y > max_y) {
    return true;
  }
  let bbox_area = (max_x - min_x + 1) * (max_y - min_y + 1);
  if (bbox_area > ${VSM_SW_RASTER_MAX_BBOX_AREA}) {
    return false;
  }
  let d0 = q2 - q1;
  let d1 = q0 - q2;
  let d2 = q1 - q0;
  let area2 = (q0.x - q1.x) * d0.y - (q0.y - q1.y) * d0.x;
  if (area2 <= 0) {
    return true;
  }
  if (abs(det_fb) < 1e-6) {
    return false;
  }
  let bias0 = select(-1, 0, d0.y > 0 || (d0.y == 0 && d0.x < 0));
  let bias1 = select(-1, 0, d1.y > 0 || (d1.y == 0 && d1.x < 0));
  let bias2 = select(-1, 0, d2.y > 0 || (d2.y == 0 && d2.x < 0));
  let start_q = vec2i(min_x * 256 + 128, min_y * 256 + 128);
  var row_e0 = (start_q.x - q1.x) * d0.y - (start_q.y - q1.y) * d0.x + bias0;
  var row_e1 = (start_q.x - q2.x) * d1.y - (start_q.y - q2.y) * d1.x + bias1;
  var row_e2 = (start_q.x - q0.x) * d2.y - (start_q.y - q0.y) * d2.x + bias2;
  let step_x = vec3i(d0.y * 256, d1.y * 256, d2.y * 256);
  let step_y = vec3i(-d0.x * 256, -d1.x * 256, -d2.x * 256);
  let inv_area2 = 1.0 / f32(area2);
  let layer_base = select(0u, settings.source.w, is_dynamic_layer);
  let page_base = layer_base + page_index * settings.source.y;
  let use_omm = omm_base_word != 0xffffffffu;
  var any_unknown = false;
  for (var y = min_y; y <= max_y; y++) {
    var e0 = row_e0;
    var e1 = row_e1;
    var e2 = row_e2;
    let row_offset = page_base + u32(y) * pitch_u;
    for (var x = min_x; x <= max_x; x++) {
      if ((e0 | e1 | e2) >= 0) {
        let z = vsm_canonical_depth_at(depth_plane.anchor, depth_plane.slope, vec2f(f32(x), f32(y)) + vec2f(0.5 - border));
        if (depth_plane.anchor.w != 0.0 && z > 0.0 && z <= 1.0) {
          var write_texel = true;
          if (use_omm) {
            let bu_raw = clamp(f32(e1) * inv_area2, 0.0, 1.0);
            let bv_raw = clamp(f32(e2) * inv_area2, 0.0, 1.0);
            let bu = select(bu_raw, bv_raw, swapped_12);
            let bv = select(bv_raw, bu_raw, swapped_12);
            let sub_state = vsm_sw_omm_eval_n3(omm_base_word, omm_tri_idx, bu, bv);
            if (sub_state == SW_OMM_STATE_TRANSPARENT) {
              write_texel = false;
            } else if (sub_state != SW_OMM_STATE_OPAQUE) {
              write_texel = false;
              any_unknown = true;
            }
          }
          if (write_texel) {
            let z_bits = bitcast<u32>(z);
            let addr = row_offset + u32(x);
            if (z_bits > atomicLoad(&sw_depth[addr])) {
              atomicMax(&sw_depth[addr], z_bits);
            }
          }
        }
      }
      e0 += step_x.x;
      e1 += step_x.y;
      e2 += step_x.z;
    }
    row_e0 += step_y.x;
    row_e1 += step_y.y;
    row_e2 += step_y.z;
  }
  return !any_unknown;
}

@compute @workgroup_size(1)
fn begin_frame() {
  status.generation = constants.control.x;
  status.source_generation = source.control.generation;
  status.dirty_count = allocation.written;
  var static_pages = 0u;
  var dynamic_pages = 0u;
  var has_static_sw_page = false;
  let clamped_written = min(allocation.written, settings.chunk.z);
  for (var p = 0u; p < clamped_written; p++) {
    if ((allocation.records[p].flags & VSM_PAGE_DYNAMIC_ONLY) != 0u) {
      dynamic_pages++;
    } else {
      static_pages++;
      has_static_sw_page = has_static_sw_page || p < settings.source.x;
    }
  }
  status.static_dirty_pages = static_pages;
  status.dynamic_only_pages = dynamic_pages;
  status.source_count = min(source.control.count, settings.control.y);
  status.expected_chunks += select((status.source_count + settings.chunk.y - 1u) / settings.chunk.y,
    0u, status.dirty_count == 0u);
  if source.control.status != 0u || source.control.count > settings.control.y ||
    source.control.count > arrayLength(&source.refs) || allocation.written > settings.chunk.z ||
    allocation.overflow != 0u || allocation.generation != constants.control.x ||
    source.control.generation == 0u { atomicOr(&status.failure, 32u); }
  let failed = atomicLoad(&status.failure) != 0u;
  let valid_dirty = select(allocation.written, 0u, failed);
  indirect[settings.control.w * 3u] = vec4u(6u, valid_dirty, 0u, 0u);
  let sw_pages = min(valid_dirty, settings.source.x);
  let sw_words_per_layer = sw_pages * settings.source.y;
  let sw_groups_x = (sw_words_per_layer + 255u) / 256u;
  // Clear the dynamic layer first (or the only layer in unified mode).
  // Static work beyond the actual SW capacity cannot read or write the
  // static SW buffer. A mixed split batch dispatches the second layer
  // only if a static page is actually in its SW prefix.
  let sw_layers = select(1u, 2u, settings.source.w != 0u && has_static_sw_page);
  indirect[settings.control.w * 3u + 1u] = vec4u(
    sw_groups_x,
    select(0u, sw_layers, sw_groups_x != 0u),
    1u,
    0u
  );
  // Actual same-command written bounds, not CPU work capacity. The seed
  // shader still checks its real dynamic page mask for each admitted page.
  let seed_xy = (settings.source.z + 7u) / 8u;
  indirect[settings.control.w * 3u + 2u] = vec4u(seed_xy, seed_xy, sw_pages, 0u);
  for (var chunk = 0u; chunk < settings.control.w; chunk++) {
    let first = chunk * settings.chunk.y;
    let count = min(settings.chunk.y, status.source_count - min(first, status.source_count));
    let active_count = select(count, 0u, status.dirty_count == 0u || failed);
    let dimensions = vec4u(min(active_count, settings.control.z), (active_count + settings.control.z - 1u) / settings.control.z, 1u, 0u);
    indirect[chunk * 3u] = dimensions;
    indirect[chunk * 3u + 1u] = dimensions;
    indirect[chunk * 3u + 2u] = vec4u(select(settings.control.x, 0u, active_count == 0u), 1u, 1u, 0u);
    for (var bin = 0u; bin < settings.control.x; bin++) {
      draws[chunk * settings.control.x + bin] = vec4u(0u);
    }
  }
  for (var bin = 0u; bin < settings.control.x; bin++) {
    atomicStore(&states[settings.control.x * 4u + bin], 0u);
  }
}

@compute @workgroup_size(256)
fn clear_sw_depth(@builtin(global_invocation_id) id: vec3u) {
  let words_per_layer = min(status.dirty_count, settings.source.x) * settings.source.y;
  if (id.x >= words_per_layer) {
    return;
  }
  // In split mode y=0 always clears dynamic SW, y=1 static SW.
  // The exact same dynamic-only flag excludes static triangle preparation
  // and static atlas flush. Never clear its untouched static scratch page.
  let static_layer = settings.source.w != 0u && id.y != 0u;
  if (static_layer && (allocation.records[id.x / settings.source.y].flags & VSM_PAGE_DYNAMIC_ONLY) != 0u) {
    return;
  }
  let layer_base = select(settings.source.w, 0u, static_layer);
  atomicStore(&sw_depth[layer_base + id.x], 0u);
}

@compute @workgroup_size(128)
fn emit_triangles(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) triangle: u32) {
  let meshlet = group.y * settings.control.z + group.x;
  if (triangle == 0u) {
    uniform_chunk_count = vsm_chunk_count();
  }
  if (meshlet >= workgroupUniformLoad(&uniform_chunk_count)) {
    return;
  }
  if (triangle == 0u) {
    let header = prepared[meshlet];
    wg_meshlet = header;
    uniform_triangle_count = header.counts.y;
    atomicStore(&wg_sw_hits, 0u);
    atomicStore(&wg_hw_hits, 0u);
    atomicStore(&wg_rejected, 0u);
    if (header.counts.y != 0u) {
      let frame_inst = frame_instances[header.instance_slot];
      let transform = hot_instance_object_to_world(frame_inst);
      wg_transform = transform;
      wg_cluster = hot_raster_cluster_read(&source_heap, header.descriptor_slot);
      wg_mirror = select(0u, 1u, hot_instance_mirrored(frame_inst.flags));
      ${
        windEnabled
          ? `let cold_inst = source_instances[header.instance_slot];
      wg_wpo_w = vsm_wpo_weight(
        transform[3].xyz,
        frame_inst.flags,
        constants.wpo_origin_dist,
        constants.wpo_params.y,
        constants.wpo_params.x
      );
      wg_bounds_min = cold_inst.bounds_min.xyz;
      wg_bounds_max = cold_inst.bounds_max.xyz;
      wg_wind_bits = eengine_instance_wind_params_bits(cold_inst);`
          : `wg_wpo_w = 0.0;`
      }
    }
  }
  if (workgroupUniformLoad(&uniform_triangle_count) == 0u) {
    return;
  }
  let header = wg_meshlet;
  let count = header.counts;
  let cluster = wg_cluster;
  let transform = wg_transform;
  if (triangle < ${pageWords}u) {
    atomicStore(&source_pages[triangle], 0u);
  }
  if (triangle < 4u) {
    atomicStore(&wg_hw_tri_mask[triangle], 0u);
  }
  // Cooperative LDS vertex transform: decode and transform each unique vertex once per meshlet.
  let v_count = min(count.x, 256u);
  ${windEnabled ? `let apply_wpo = wg_wpo_w > 0.0 && foliage_wind_is_active();` : ""}
  for (var v = triangle; v < v_count; v += 128u) {
    let local_pos = resident_position(cluster, v);
    var world = (transform * vec4f(local_pos, 1.0)).xyz;
    ${
      windEnabled
        ? `if (apply_wpo) {
      let has_vc = resident_has_vertex_color(cluster);
      world += foliage_wind_displace(
        local_pos,
        resident_normal(cluster, v),
        world,
        transform[3].xyz,
        wg_bounds_min,
        wg_bounds_max,
        has_vc,
        select(vec4f(1.0), resident_color(cluster, v), has_vc),
        wg_wind_bits,
        false
      ) * wg_wpo_w;
    }`
        : ""
    }
    let light = (constants.light_view * vec4f(world, 1.0)).xyz;
    wg_lx[v] = light.x;
    wg_ly[v] = light.y;
    wg_lz[v] = light.z;
  }
  workgroupBarrier();
  var sw_hits = 0u;
  var hw_hits = 0u;
  let bin = header.raster_bin;
  let separate = constants.wpo_params.z != 0.0;
  let base_bins = u32(constants.wpo_params.w);
  let is_dynamic_layer = separate && bin >= base_bins;
  let is_opaque = (header.attributes & ${VSM_ATTRIBUTE_OPAQUE_SW_BIT}u) != 0u;
  let double_sided = (bin & 1u) != 0u;
  let opaque_single_sided = is_opaque && !double_sided;
  var tri_omm_base = 0xffffffffu;
  var tri_omm_idx = triangle;
  var tri_omm_discard = false;
  var tri_omm_solid = false;
  if (!is_opaque && arrayLength(&sw_omm_buf) >= 4u) {
    let map_count = sw_omm_buf[0];
    if (header.instance_slot < map_count) {
      let base_w = sw_omm_buf[1u + header.instance_slot * 2u];
      let tri_base = sw_omm_buf[2u + header.instance_slot * 2u];
      if (base_w != 0xffffffffu && base_w < arrayLength(&sw_omm_buf)) {
        // R1.07: ColdClusterMeta.reserved stores a verified exact-leaf sequential original-triangle base,
        // or 0xffffffff when the cluster is simplified (LOD>0) or non-sequentially remapped.
        let cold_meta = cold_cluster_meta_read(&source_heap, header.descriptor_slot);
        if (cold_meta.reserved != 0xffffffffu) {
          tri_omm_idx = tri_base + cold_meta.reserved + triangle;
          let t_state = vsm_sw_omm_tri_state(base_w, tri_omm_idx);
          if (t_state == SW_OMM_TRI_TRANSPARENT) {
            tri_omm_discard = true;
          } else if (t_state == SW_OMM_TRI_OPAQUE) {
            tri_omm_solid = true;
          } else if (t_state == SW_OMM_TRI_MIXED) {
            tri_omm_base = base_w;
          }
        }
      }
    }
  }
  let can_sw = (is_opaque || tri_omm_solid || tri_omm_base != 0xffffffffu) && settings.source.x > 0u;
  if (triangle < count.y && !tri_omm_discard) {
    var ids = resident_triangle_unrotated(cluster, triangle);
    if (wg_mirror != 0u) {
      ids = ids.xzy;
    }
    if (all(ids < vec3u(v_count))) {
      let a = vec3f(wg_lx[ids.x], wg_ly[ids.x], wg_lz[ids.x]);
      let b = vec3f(wg_lx[ids.y], wg_ly[ids.y], wg_lz[ids.y]);
      let c = vec3f(wg_lx[ids.z], wg_ly[ids.z], wg_lz[ids.z]);
      let area = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      if (area != 0.0 && !(opaque_single_sided && area >= 0.0)) {
        let z_tri = (vec3f(constants.depth_range.y) - vec3f(a.z, b.z, c.z)) * constants.depth_range.z;
        let dirty_words = (status.dirty_count + 31u) / 32u;
        for (var word = 0u; word < dirty_words; word++) {
          var pages = records[meshlet].bits[word];
          while (pages != 0u) {
            let bit = firstTrailingBit(pages);
            pages &= pages - 1u;
            let page = word * 32u + bit;
            let page_work = allocation.records[page];
            if (vsm_triangle_page(a.xy, b.xy, c.xy, vsm_page_rect(page_work))) {
              if (is_dynamic_layer && page < 1024u) {
                atomicOr(&status.dynamic_page_mask[page >> 5u], 1u << (page & 31u));
              }
              var handled_sw = false;
              // V2-W3 + Card H2 SW-OMM: solid opaque or N=3 SW-OMM resolved subtris execute in 24.8 atomicMax SW raster.
              if (can_sw && (page_work.flags & 16u) == 0u) {
                handled_sw = vsm_sw_raster_triangle(
                  a.xy,
                  b.xy,
                  c.xy,
                  z_tri,
                  page,
                  page_work,
                  double_sided,
                  is_dynamic_layer,
                  select(tri_omm_base, 0xffffffffu, is_opaque || tri_omm_solid),
                  tri_omm_idx,
                  wg_mirror != 0u
                );
              }
              if (handled_sw) {
                sw_hits += 1u;
              } else {
                atomicOr(&source_pages[word], 1u << bit);
                hw_hits += 1u;
              }
            }
          }
        }
      }
    }
    if (hw_hits != 0u) {
      atomicOr(&wg_hw_tri_mask[triangle >> 5u], 1u << (triangle & 31u));
    }
    if (sw_hits == 0u && hw_hits == 0u) {
      atomicAdd(&wg_rejected, 1u);
    }
  }
  if (sw_hits != 0u) {
    atomicAdd(&wg_sw_hits, sw_hits);
  }
  if (hw_hits != 0u) {
    atomicAdd(&wg_hw_hits, hw_hits);
  }
  workgroupBarrier();
  if (triangle == 0u) {
    var record: VsmSourcePages;
    var hw_page_count = 0u;
    for (var word = 0u; word < ${pageWords}u; word++) {
      let bits = atomicLoad(&source_pages[word]);
      record.bits[word] = bits;
      record.nonempty_pairs |= select(0u, 1u << (word >> 1u), bits != 0u);
      hw_page_count += countOneBits(bits);
    }
    let m0 = atomicLoad(&wg_hw_tri_mask[0]);
    let m1 = atomicLoad(&wg_hw_tri_mask[1]);
    let m2 = atomicLoad(&wg_hw_tri_mask[2]);
    let m3 = atomicLoad(&wg_hw_tri_mask[3]);
    let hw_tri_count = countOneBits(m0) + countOneBits(m1) + countOneBits(m2) + countOneBits(m3);
    record.hw_tri_count = hw_tri_count;
    record.hw_tri_mask = array<u32, 4>(m0, m1, m2, m3);
    records[meshlet] = record;
    let candidates = hw_page_count * hw_tri_count;
    prepared[meshlet].reserved = candidates;
    if (candidates != 0u) {
      atomicAdd(&states[settings.control.x * 4u + bin], 1u);
    }
    let previous_candidates = atomicAdd(&status.candidate_incidences, candidates);
    if (previous_candidates > 0xffffffffu - candidates) {
      atomicAdd(&status.candidate_high, 1u);
    }
    let rejected_total = atomicLoad(&wg_rejected);
    if (rejected_total != 0u) {
      atomicAdd(&status.rejected_triangles, rejected_total);
    }
    let sw_total = atomicLoad(&wg_sw_hits);
    let hw_total = atomicLoad(&wg_hw_hits);
    let total = sw_total + hw_total;
    if (sw_total != 0u) {
      atomicAdd(&status.sw_incidences, sw_total);
    }
    if (hw_total != 0u) {
      atomicAdd(&status.hw_incidences, hw_total);
    }
    let previous = atomicAdd(&status.incidences, total);
    if (previous > 0xffffffffu - total) {
      atomicAdd(&status.incidence_high, 1u);
    }
    if (is_dynamic_layer) {
      atomicAdd(&status.dynamic_triangles, total);
    } else {
      atomicAdd(&status.static_triangles, total);
    }
  }
}
@compute @workgroup_size(64)
fn prefix_bins(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  if (group.x != 0u) {
    return;
  }
  if (lane == 0u) {
    wg_prefix_running = 0u;
  }
  workgroupBarrier();
  let bins = settings.control.x;
  let chunks = (bins + 63u) / 64u;
  for (var chunk = 0u; chunk < chunks; chunk++) {
    let bin = chunk * 64u + lane;
    var bin_active = 0u;
    if (bin < bins) {
      bin_active = atomicExchange(&states[bins * 4u + bin], 0u);
    }
    ${prefixScan64ExclusiveWgsl("vsm_bin_pfx", "bin_active", "chunk_excl", "chunk_total")}
    let base = workgroupUniformLoad(&wg_prefix_running);
    if (bin < bins) {
      atomicStore(&states[bin * 4u + 1u], base + chunk_excl);
      atomicStore(&states[bin * 4u + 2u], bin_active);
    }
    workgroupBarrier();
    if (lane == 0u) {
      wg_prefix_running = base + chunk_total;
    }
    workgroupBarrier();
  }
}
@compute @workgroup_size(256)
fn build_bins(
  @builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let bin = group.x;
  let first = atomicLoad(&states[bin * 4u + 1u]);
  if (lane == 0u) {
    uniform_bin_active = atomicLoad(&states[bin * 4u + 2u]);
    uniform_chunk_count = vsm_chunk_count();
    atomicStore(&wg_block_hits, 0u);
  }
  let bin_active = workgroupUniformLoad(&uniform_bin_active);
  if (bin_active == 0u) {
    if (lane == 0u) {
      atomicStore(&states[bin * 4u + 0u], 0u);
      atomicStore(&states[bin * 4u + 1u], first);
      atomicStore(&states[bin * 4u + 2u], 0u);
      atomicStore(&states[bin * 4u + 3u], 0u);
      let chunk = settings.chunk.x / settings.chunk.y;
      draws[chunk * settings.control.x + bin] = vec4u(0u);
      if (bin == 0u) {
        atomicAdd(&status.completed_chunks, 1u);
      }
    }
    return;
  }
  let count = workgroupUniformLoad(&uniform_chunk_count);
  var carry = vec2u(0u);
  for (var base = 0u; base < count; base += 256u) {
    if (carry.y >= bin_active) {
      break;
    }
    let meshlet = base + lane;
    var item = vec2u(0u);
    if (meshlet < count) {
      if (prepared[meshlet].raster_bin == bin && prepared[meshlet].reserved != 0u) {
        item = vec2u(prepared[meshlet].reserved, 1u);
        atomicStore(&wg_block_hits, 1u);
      }
    }
    workgroupBarrier();
    if (lane == 0u) {
      wg_has_hits = atomicExchange(&wg_block_hits, 0u);
    }
    if (workgroupUniformLoad(&wg_has_hits) == 0u) {
      continue;
    }
    ${prefixScan256Vec2InclusiveWgsl("vsm_src_scan", "item", "block_incl", "block_total")}
    let inclusive = carry + block_incl;
    if (item.y != 0u) {
      indices[first + inclusive.y - 1u] = VsmSourceRange(meshlet, inclusive.x - item.x, inclusive.x, 0u);
    }
    carry += block_total;
  }
  if lane == 0u {
    atomicStore(&states[bin * 4u + 0u], carry.x);
    atomicStore(&states[bin * 4u + 1u], first);
    atomicStore(&states[bin * 4u + 2u], carry.y);
    atomicStore(&states[bin * 4u + 3u], 0u);
    let chunk = settings.chunk.x / settings.chunk.y;
    draws[chunk * settings.control.x + bin] = vec4u(${clipDistances ? 3 : 15}u,
      select(carry.x, 0u, atomicLoad(&status.failure) != 0u), 0u, 0u);
    if (bin == 0u) {
      atomicAdd(&status.completed_chunks, 1u);
    }
  }
}
`;
}
