import { worldInstanceReaderWgsl } from "../gpu/WorldInstanceAbi.js";
import { SHADOW_BOUNDS_WRITE_WGSL } from "../gpu/GpuShadowBoundsAbi.js";
import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { VIEW_INSTANCE_VALUE_WGSL } from "../gpu/ViewInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../gpu/ViewGeometryAbi.js";
import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";

/** Tight descriptor bounds, one lane/cluster_ref; actual-count dispatch per reused
 * light-view batch. No payload decode, copied work addresses or main cut. */
export const SHADOW_MESHLET_BOUNDS_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${VIEW_INSTANCE_VALUE_WGSL}
${VIEW_GEOMETRY_WGSL}
${RESIDENT_CLUSTER_WGSL}
${SHADOW_BOUNDS_WRITE_WGSL}
struct Constants { light_view: mat4x4f, control: vec4u, }
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(1) var<storage, read> work_queue: ViewClusterQueueRead;
${worldInstanceReaderWgsl("world_facts", 0, 30)}
@group(0) @binding(3) var<storage, read> resident_heap: array<u32>;
@group(0) @binding(4) var<storage, read_write> bounds: ShadowBoundsQueue;
@group(1) @binding(0) var<storage, read_write> dispatch: array<u32>;
@group(1) @binding(1) var<storage, read> dirty: array<u32>;
@compute @workgroup_size(1)
fn begin() {
  let count = work_queue.control.count;
  bounds.header.count = min(count, constants.control.x);
  bounds.header.capacity = constants.control.x;
  bounds.header.generation = work_queue.control.generation;
  atomicStore(&bounds.header.invalid, work_queue.control.status |
    select(0u, 1u, count > constants.control.x || count > arrayLength(&bounds.elements)));
  let groups = select((bounds.header.count + 63u) / 64u, 0u, dirty[1] == 0u);
  dispatch[0] = min(groups, constants.control.y);
  dispatch[1] = (groups + constants.control.y - 1u) / constants.control.y;
  dispatch[2] = 1u;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let slot = id.x + id.y * constants.control.y * 64u;
  if slot >= bounds.header.count { return; }
  bounds.elements[slot] = ShadowMeshletBounds(vec4f(0.0), 0u, 0u, vec2u(0u));
  let cluster_ref = work_queue.refs[slot];
  if cluster_ref.instance_slot >= world_instance_count() || cluster_ref.descriptor_slot >= resident_heap[0] {
    atomicOr(&bounds.header.invalid, 1u); return;
  }
  let instance = world_instance_source(cluster_ref.instance_slot);
  let cluster = resident_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  if !eengine_instance_active(instance) || (instance.flags & ${GPU_INSTANCE_FLAGS.CastsShadow}u) == 0u ||
     (instance.flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u {
    atomicOr(&bounds.header.invalid, 1u); return;
  }
  let low = cluster.bounds_min;
  let high = cluster.bounds_max;
  let triangles = (cluster.counts >> 8u) & 255u;
  let object_to_world = eengine_instance_current_object_to_world(instance);
  let transform = constants.light_view * object_to_world;
  let center = (transform * vec4f((low + high) * 0.5, 1.0)).xy;
  let half_extent = (high - low) * 0.5;
  let radius = abs(transform[0].xy) * half_extent.x + abs(transform[1].xy) * half_extent.y + abs(transform[2].xy) * half_extent.z;
  // Conservative f32 rounding margin for the composed affine projection.
  let local_magnitude = abs((low + high) * 0.5) + half_extent;
  let world_magnitude = abs(object_to_world[0].xyz) * local_magnitude.x +
    abs(object_to_world[1].xyz) * local_magnitude.y + abs(object_to_world[2].xyz) * local_magnitude.z + abs(object_to_world[3].xyz);
  let light_magnitude = abs(constants.light_view[0].xy) * world_magnitude.x +
    abs(constants.light_view[1].xy) * world_magnitude.y + abs(constants.light_view[2].xy) * world_magnitude.z + abs(constants.light_view[3].xy);
  let margin = (light_magnitude + vec2f(1.0)) * 0.000004;
  let projected = vec4f(center - radius - margin, center + radius + margin);
  if !all(abs(projected) <= vec4f(3.402823466e38)) {
    atomicOr(&bounds.header.invalid, 1u);
    return;
  }
  bounds.elements[slot] = ShadowMeshletBounds(projected, triangles, 1u, vec2u(0u));
}
`;
