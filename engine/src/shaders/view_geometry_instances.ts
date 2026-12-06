import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { PACKED_CAMERA_TYPE } from "./packed_camera.js";

/** Indirect frame-instance snapshot over GPU-compacted visible/patch physical slots.
 * Shared frame snapshot feeds both selection passes and every pixel consumer. */
export const VIEW_GEOMETRY_INSTANCES_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}

struct VisibleSlotList {
  count: u32,
  items: array<u32>,
}

@group(0) @binding(0) var<uniform> camera: CommandEncoder;
@group(0) @binding(1) var<uniform> settings: vec4u;
@group(0) @binding(2) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(3) var<storage, read> slots: VisibleSlotList;
@group(0) @binding(4) var<storage, read_write> records: array<EEngineFrameInstanceRecord>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) grid: vec3u) {
  let at = id.x + id.y * grid.x * 64u;
  let count = min(slots.count, settings.x);
  if (at >= count || at >= arrayLength(&slots.items)) {
    return;
  }
  let slot = slots.items[at];
  if (slot >= arrayLength(&source) || slot >= arrayLength(&records)) {
    return;
  }
  let instance = source[slot];
  let model = eengine_instance_current_object_to_world(instance);
  let x = cross(model[1].xyz, model[2].xyz);
  let y = cross(model[2].xyz, model[0].xyz);
  let z = cross(model[0].xyz, model[1].xyz);
  let determinant = dot(model[0].xyz, x);
  var motion_x = vec3f(1.0, 0.0, 0.0);
  var motion_y = vec3f(0.0, 1.0, 0.0);
  var motion_z = vec3f(0.0, 0.0, 1.0);
  var motion_determinant = 1.0;
  if !eengine_instance_motion_identity(instance) {
    let motion = eengine_instance_previous_from_current(instance);
    motion_x = cross(motion[1].xyz, motion[2].xyz);
    motion_y = cross(motion[2].xyz, motion[0].xyz);
    motion_z = cross(motion[0].xyz, motion[1].xyz);
    motion_determinant = dot(motion[0].xyz, motion_x);
  }
  records[slot] = EEngineFrameInstanceRecord(
    instance,
    camera.view_projection_matrix * model,
    vec4f(x, determinant),
    y,
    settings.y,
    vec4f(z, 0.0),
    vec4f(motion_x, motion_determinant),
    vec4f(motion_y, 0.0),
    vec4f(motion_z, 0.0)
  );
}
`;
