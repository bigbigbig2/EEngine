import { SHADOW_BOUNDS_WRITE_WGSL } from "../gpu/GpuShadowBoundsAbi.js";
import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { VIEW_GEOMETRY_WGSL } from "../gpu/ViewGeometryAbi.js";
import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";
import { VSM_WPO_WEIGHT_WGSL } from "./vsm/vsm_foliage_wpo.js";

/** Tight descriptor bounds, one lane/cluster_ref; actual-count dispatch per reused
 * light-view batch. No payload decode, copied work addresses or main cut. */
export const SHADOW_MESHLET_BOUNDS_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${VIEW_GEOMETRY_WGSL}
${RESIDENT_CLUSTER_WGSL}
${SHADOW_BOUNDS_WRITE_WGSL}
${VSM_WPO_WEIGHT_WGSL}
struct Constants {
  light_view: mat4x4f,
  control: vec4u,
  wpo_origin_dist: vec4f,
  wpo_control: vec4f, // x: separate, y: fadeRatio, z: windMaxDisp, w: reserved
}
@group(0) @binding(0) var<uniform> constants: Constants;
@group(0) @binding(1) var<storage, read> work_queue: ViewClusterQueueRead;
@group(0) @binding(2) var<storage, read> instances: array<EEngineFrameInstanceRecord>;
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
  if cluster_ref.instance_slot >= arrayLength(&instances) || cluster_ref.descriptor_slot >= resident_heap[0] {
    atomicOr(&bounds.header.invalid, 1u); return;
  }
  let hot_inst = instances[cluster_ref.instance_slot];
  if !hot_instance_active(hot_inst) || (hot_inst.flags & ${GPU_INSTANCE_FLAGS.CastsShadow}u) == 0u ||
     (hot_inst.flags & ${GPU_INSTANCE_FLAGS.Transparent}u) != 0u {
    atomicOr(&bounds.header.invalid, 1u); return;
  }
  let c_cull = hot_cull_cluster_read(&resident_heap, cluster_ref.descriptor_slot);
  let low = c_cull.bounds_min;
  let high = c_cull.bounds_max;
  let triangles = (resident_heap[cluster_ref.descriptor_slot * HOT_RASTER_CLUSTER_WORDS + 3u] >> 8u) & 255u;
  let object_to_world = hot_instance_object_to_world(hot_inst);
  let transform = constants.light_view * object_to_world;
  let center = (transform * vec4f((low + high) * 0.5, 1.0)).xy;
  let half_extent = (high - low) * 0.5;
  var radius = abs(transform[0].xy) * half_extent.x + abs(transform[1].xy) * half_extent.y + abs(transform[2].xy) * half_extent.z;
  let wpo_w = vsm_wpo_weight(
    object_to_world[3].xyz,
    hot_inst.flags,
    constants.wpo_origin_dist,
    constants.wpo_control.z,
    constants.wpo_control.y
  );
  if (wpo_w > 0.0) {
    let wind_pad = constants.wpo_control.z * wpo_w;
    radius += vec2f(
      length(vec3f(constants.light_view[0].x, constants.light_view[1].x, constants.light_view[2].x)),
      length(vec3f(constants.light_view[0].y, constants.light_view[1].y, constants.light_view[2].y))
    ) * wind_pad;
  }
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
