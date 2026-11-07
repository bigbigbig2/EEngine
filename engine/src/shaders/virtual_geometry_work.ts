import { SHADOW_TILE_QUERY_WGSL } from "./shadow_tile_domain.js";
import { hierarchyShadowLodWgsl } from "./hierarchy_lod.js";
import { counterByteOffset } from "../debug/GpuFrameCounters.js";
import { HIERARCHY_LOD_WGSL } from "./hierarchy_lod.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import {
  GPU_MESHLET_RASTER_WORK_WGSL,
  GPU_MESHLET_DECODE_PROFILE,
  GPU_PRODUCT_MESHLET_WORK_SETTINGS_FLAGS
} from "../gpu/GpuMeshletRasterWorkAbi.js";
import { GPU_VISIBLE_CLUSTER_RECORD_SCHEMA, GPU_WORK_GENERATION_WGSL } from "../gpu/GpuWorkGenerationAbi.js";
import { VIRTUAL_GEOMETRY_PRODUCT_WGSL } from "./virtual_geometry_product.js";
import { GEOMETRY_LAYOUT_V4 as L } from "../assets/GeometryLayoutV4.generated.js";

const COUNTER_MESHLET_WORKS = counterByteOffset("geometryMeshletWorksProduced") / 4;
const COUNTER_MESHLETS_SELECTED = counterByteOffset("geometryMeshletsSelected") / 4;
const COUNTER_PRODUCT_QUEUE_BYTES = counterByteOffset("geometryProductQueueBytes") / 4;
const COUNTER_INVALID = counterByteOffset("meshletQueueInvalid") / 4;
const COUNTER_OVERFLOW = counterByteOffset("meshletQueueOverflow") / 4;

/**
 * Product S1 work producer. It consumes the existing VisibleCluster queue,
 * decodes Group/Meshlet headers from the resident Product bank, and publishes
 * the same bounded MeshletRasterWork ABI consumed by MeshletBucketRaster.
 *
 * Product work deliberately uses one fixed 128-triangle indirect route. The
 * vertex consumer clips padded lanes using the decoded triangle count; no CPU
 * visibility list or legacy V2 meshlet table is consulted.
 */
export const VIRTUAL_GEOMETRY_MESHLET_WORK_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_WORK_GENERATION_WGSL}
${GPU_MESHLET_RASTER_WORK_WGSL}
${VIRTUAL_GEOMETRY_PRODUCT_WGSL}
${HIERARCHY_LOD_WGSL}

struct EEngineCandidateVisibleHeaderRead {
  written: u32,
  attempted: u32,
  peak: u32,
  overflow: u32,
  fallback: u32,
  capacity: u32,
  rejected_cone: u32,
  rejected_hzb: u32,
};
struct EEngineVisibleClusterQueueRead {
  header: EEngineCandidateVisibleHeaderRead,
  elements: array<EEngineVisibleClusterRecord>,
};
struct EEngineVirtualCandidateSettings {
  flags: u32,
  product_generation: u32,
  visible_capacity: u32,
  max_dimension: u32,
};
struct EEngineDrawIndirectArgs {
  vertex_count: u32,
  instance_count: atomic<u32>,
  first_vertex: u32,
  first_instance: u32,
};

@group(0) @binding(0) var<storage, read> product_visible: EEngineVisibleClusterQueueRead;
@group(0) @binding(1) var<storage, read_write> product_work: EEngineMeshletWorkQueue;
@group(0) @binding(2) var<uniform> product_settings: EEngineVirtualCandidateSettings;
@group(0) @binding(3) var<storage, read_write> product_counters: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> product_draw: EEngineDrawIndirectArgs;
@group(0) @binding(5) var<storage, read> product_heap: array<u32>;
@group(0) @binding(6) var<storage, read> product_bank_0: array<u32>;
@group(0) @binding(7) var<storage, read> product_bank_1: array<u32>;
@group(0) @binding(8) var<storage, read> product_bank_2: array<u32>;
@group(0) @binding(9) var<storage, read> product_bank_3: array<u32>;
@group(0) @binding(10) var<storage, read> product_instances: array<EEngineInstanceRecord>;
@group(0) @binding(11) var<uniform> product_view: EEngineHierarchyView;
@group(0) @binding(12) var<storage, read> product_lod_anchors: array<EEngineLodAnchor>;
// Only the prepare entry uses this group; expansion never binds writable args.
@group(1) @binding(0) var<storage, read_write> product_dispatch: array<u32>;

var<workgroup> product_selected: array<u32, 128>;
var<workgroup> product_offsets: array<u32, 128>;
var<workgroup> product_visible_count: u32;
var<workgroup> product_group_base: u32;
var<workgroup> product_group_count: u32;
var<workgroup> product_group_id: u32;
var<workgroup> product_group_page_bank: u32;
var<workgroup> product_group_page_byte: u32;
var<workgroup> product_group_meshlet_offset: u32;
var<workgroup> product_group_payload: u32;
var<workgroup> product_group_valid: u32;

fn product_bank_word(bank: u32, word: u32) -> u32 {
  if (bank == 0u) { return product_bank_0[word]; }
  if (bank == 1u) { return product_bank_1[word]; }
  if (bank == 2u) { return product_bank_2[word]; }
  return product_bank_3[word];
}

fn product_reserve(count: u32) -> u32 {
  // Admission bounds the complete meshlet cut; a bad/overflowed cut is rejected
  // by finalize before any consumer. Use the diagnostic attempted counter as
  // a unique range ticket instead of contending in a global CAS retry loop.
  let base = atomicAdd(&product_work.header.attempted_count, count);
  if (count == 0u || base > product_work.header.capacity ||
      count > product_work.header.capacity - min(base, product_work.header.capacity)) {
    atomicAdd(&product_work.header.overflow_count, count);
    return 0xffffffffu;
  }
  atomicAdd(&product_work.header.written_count, count);
  return base;
}

@compute @workgroup_size(1)
fn prepare_virtual_geometry_work() {
  // A failed bounded cut remains rejected until this workset is recreated.
  // Delayed status-ring pressure must never erase an unobserved failure.
  if ((product_settings.flags & ${GPU_PRODUCT_MESHLET_WORK_SETTINGS_FLAGS.StickyFailure}u) != 0u &&
      (atomicLoad(&product_work.header.overflow_count) != 0u ||
       atomicLoad(&product_work.header.invalid_count) != 0u)) {
    atomicStore(&product_draw.instance_count, 0u);
    product_dispatch[0] = 0u;
    product_dispatch[1] = 1u;
    product_dispatch[2] = 1u;
    return;
  }
  atomicStore(&product_work.header.attempted_count, 0u);
  atomicStore(&product_work.header.written_count, 0u);
  atomicStore(&product_work.header.consumed_count, 0u);
  atomicStore(&product_work.header.overflow_count, 0u);
  atomicStore(&product_work.header.invalid_count, 0u);
  // A failed hierarchy is not a successful partial refinement cut. Sticky
  // failure reaches every consumer through the final MeshletWork header.
  if (product_visible.header.overflow != 0u ||
      product_visible.header.written > product_visible.header.capacity ||
      product_visible.header.capacity > product_settings.visible_capacity ||
      product_visible.header.capacity > arrayLength(&product_visible.elements)) {
    atomicStore(&product_work.header.invalid_count, 1u);
  }
  let generation = atomicLoad(&product_work.header.generation) + 1u;
  atomicStore(&product_work.header.generation, select(generation, 1u, generation == 0u));
  atomicStore(&product_draw.instance_count, 0u);
  product_draw.vertex_count = 384u;
  product_draw.first_vertex = 0u;
  product_draw.first_instance = 0u;
  let valid = atomicLoad(&product_work.header.invalid_count) == 0u;
  let count = select(0u, product_visible.header.written, valid);
  let dimension = product_settings.max_dimension;
  product_dispatch[0] = min(count, dimension);
  product_dispatch[1] = max(1u, count / dimension + select(0u, 1u, count % dimension != 0u));
  product_dispatch[2] = 1u;
}

@compute @workgroup_size(64)
fn generate_virtual_geometry_work(@builtin(workgroup_id) group: vec3u,
  @builtin(local_invocation_index) lane: u32) {
  if (lane == 0u) { product_visible_count = min(product_visible.header.written, product_visible.header.capacity); }
  let visible_count = workgroupUniformLoad(&product_visible_count);
  let visible_index = group.x + group.y * product_settings.max_dimension;
  if (visible_index >= visible_count || visible_index >= product_settings.visible_capacity) { return; }
  if (lane == 0u) {
    product_group_valid = 0u;
    let visible = product_visible.elements[visible_index];
    let instance = product_instances[visible.instance_record_index];
    let asset = eengine_geometry_product_resolve_asset_v1(
      &product_heap, visible.geometry_record_index, eengine_instance_geometry_generation(instance));
    let group = eengine_virtual_group_v1(&product_heap, asset, visible.cluster_record_index);
    let location = eengine_geometry_product_lookup_page_heap_v1(
      &product_heap, asset, group.page_id);
    if (group.valid && location.valid && location.bank_index < 4u) {
      let header_at = (location.byte_offset + group.offset_in_page) >> 2u;
      let counts = product_bank_word(location.bank_index, header_at + 11u);
      let meshlets = counts & 0xffffu;
      let meshlet_offset = product_bank_word(location.bank_index, header_at + 12u);
      let payload = product_bank_word(location.bank_index, header_at + 15u);
      if (meshlets > 0u && meshlets <= 128u && meshlet_offset >= 64u &&
          meshlet_offset <= payload && meshlets <= (payload - meshlet_offset) / ${L.meshletHeaderBytes}u) {
        product_group_id = visible.cluster_record_index;
        product_group_page_bank = location.bank_index;
        product_group_page_byte = location.byte_offset + group.offset_in_page;
        product_group_meshlet_offset = meshlet_offset;
        product_group_payload = payload;
        product_group_count = meshlets;
        product_group_valid = 1u;
      }
    }
    if (product_group_valid == 0u) {
      atomicAdd(&product_work.header.invalid_count, 1u);
    }
  }
  let group_valid = workgroupUniformLoad(&product_group_valid);
  if (group_valid == 0u) { return; }
  let visible = product_visible.elements[visible_index];
  let instance = product_instances[visible.instance_record_index];
  let asset = eengine_geometry_product_resolve_asset_v1(
    &product_heap, visible.geometry_record_index, eengine_instance_geometry_generation(instance));
  let transform = eengine_instance_current_object_to_world(instance);
  // Nyx DAGCull::ProcessMeshletBatch: retain coarse geometry while its actual
  // refine group is missing. With a resident refine group, TestForLod keeps
  // the coarse meshlet when its replacement error is ACCEPTABLE (<= SSE).
  // The hierarchy visits the fine group for the complementary > SSE case.
  // A group has up to 128 meshlets; all 64 lanes process both halves.
  for (var local = lane; local < product_group_count; local += 64u) {
    let at = (product_group_page_byte + product_group_meshlet_offset + local * ${L.meshletHeaderBytes}u) >> 2u;
    let counts = product_bank_word(product_group_page_bank, at);
    let vertex_count = (counts >> ${L.meshlet.vertexCount * 8}u) & 0xffu;
    let triangle_count = (counts >> ${L.meshlet.triangleCount * 8}u) & 0xffu;
    var keep = vertex_count > 0u && vertex_count <= 128u &&
      triangle_count > 0u && triangle_count <= 128u;
    if (!keep) { atomicAdd(&product_work.header.invalid_count, 1u); }
    let refine_local = product_bank_word(product_group_page_bank, at + ${L.meshlet.refineGroupId / 4}u);
    if (keep && refine_local != 0xffffffffu) {
      // Payload IDs are product-local; the heap group directory is global.
      let refine = eengine_virtual_refine_group_v1(&product_heap, asset, refine_local);
      if (!refine.valid) {
        // An invalid directory ID is malformed metadata, not a nonresident page.
        atomicAdd(&product_work.header.invalid_count, 1u);
        keep = false;
      } else {
        let location = eengine_geometry_product_lookup_page_heap_v1(&product_heap, asset, refine.page_id);
        if (refine.valid && location.valid && location.bank_index < 4u) {
          let header = (location.byte_offset + refine.offset_in_page) >> 2u;
          let sphere = vec4f(
            bitcast<f32>(product_bank_word(location.bank_index, header)),
            bitcast<f32>(product_bank_word(location.bank_index, header + 1u)),
            bitcast<f32>(product_bank_word(location.bank_index, header + 2u)),
            bitcast<f32>(product_bank_word(location.bank_index, header + 3u)));
          let error = bitcast<f32>(product_bank_word(location.bank_index, header + 10u));
          let projected_error = hierarchy_projected_error_at_anchor(error,
            hierarchy_transform_sphere(sphere, transform), hierarchy_conservative_scale(transform),
            product_lod_anchors[visible.instance_record_index], &product_view);
          keep = (instance.flags & 64u) == 0u && projected_error <= product_view.sse.x;
        } else {
          // Opaque retains its resident fallback. BLEND requires the exact
          // source cut; incomplete residency fails publication instead of
          // drawing an alpha/topology-changing coarse approximation.
          keep = (instance.flags & 64u) == 0u;
          if !keep { atomicAdd(&product_work.header.invalid_count, 1u); }
        }
      }
    }
    product_selected[local] = select(0u, 1u, keep);
  }
  workgroupBarrier();
  if (lane == 0u) {
    var count = 0u;
    for (var local = 0u; local < product_group_count; local++) {
      product_offsets[local] = count;
      count += product_selected[local];
    }
    product_group_base = 0xffffffffu;
    if ((product_settings.flags & ${GPU_PRODUCT_MESHLET_WORK_SETTINGS_FLAGS.Counters}u) != 0u) {
      atomicAdd(&product_counters[${COUNTER_MESHLETS_SELECTED}u], count);
    }
    if (count != 0u) { product_group_base = product_reserve(count); }
  }
  workgroupBarrier();
  if (product_group_base == 0xffffffffu) { return; }
  for (var local = lane; local < product_group_count; local += 64u) {
    if (product_selected[local] == 0u) { continue; }
    let encoded_group_meshlet = (product_group_id << 7u) | local;
    let packed = ${GPU_MESHLET_DECODE_PROFILE.VirtualGeometryProductV1}u;
    product_work.elements[product_group_base + product_offsets[local]] = EEngineMeshletRasterWork(
      visible.instance_record_index, visible.geometry_record_index,
      encoded_group_meshlet, visible.material_handle, visible.raster_flags, packed);
  }
}

@compute @workgroup_size(1)
fn finalize_virtual_geometry_work() {
  let invalid = atomicLoad(&product_work.header.invalid_count);
  let overflow = atomicLoad(&product_work.header.overflow_count);
  let written = min(atomicLoad(&product_work.header.written_count), product_work.header.capacity);
  if (invalid != 0u || overflow != 0u) {
    atomicStore(&product_work.header.written_count, 0u);
    atomicStore(&product_draw.instance_count, 0u);
  } else {
    atomicStore(&product_draw.instance_count, written);
  }
  if ((product_settings.flags & ${GPU_PRODUCT_MESHLET_WORK_SETTINGS_FLAGS.Counters}u) != 0u) {
    let published = select(0u, written, invalid == 0u && overflow == 0u);
    atomicAdd(&product_counters[${COUNTER_MESHLET_WORKS}u], published);
    atomicAdd(&product_counters[${COUNTER_PRODUCT_QUEUE_BYTES}u], published * 24u);
    atomicAdd(&product_counters[${COUNTER_INVALID}u], invalid);
    atomicAdd(&product_counters[${COUNTER_OVERFLOW}u], overflow);
  }
}
`;

export const VIRTUAL_GEOMETRY_MESHLET_WORK_VISIBLE_RECORD_STRIDE = GPU_VISIBLE_CLUSTER_RECORD_SCHEMA.stride;

export function virtualGeometryShadowWorkWgsl(): string {
  return VIRTUAL_GEOMETRY_MESHLET_WORK_WGSL.replace(
    HIERARCHY_LOD_WGSL,
    hierarchyShadowLodWgsl() + SHADOW_TILE_QUERY_WGSL
  );
}
