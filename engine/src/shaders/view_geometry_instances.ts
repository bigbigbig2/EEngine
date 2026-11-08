import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";
import { GPU_FRAME_INSTANCE_WGSL } from "../gpu/GpuFrameInstanceAbi.js";
import { PACKED_CAMERA_TYPE } from "./packed_camera.js";

/** Once per authored active instance, independently of selected cluster count.
 * Shared frame snapshot feeds both selection passes and every pixel consumer. */
export const VIEW_GEOMETRY_INSTANCES_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${GPU_FRAME_INSTANCE_WGSL}
${PACKED_CAMERA_TYPE.wgsl_declaration}
@group(0) @binding(0) var<uniform> camera: CommandEncoder;
@group(0) @binding(1) var<uniform> settings: vec4u;
@group(0) @binding(2) var<storage, read> source: array<EEngineInstanceRecord>;
@group(0) @binding(3) var<storage, read> slots: array<u32>;
@group(0) @binding(4) var<storage, read_write> records: array<EEngineFrameInstanceRecord>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) grid: vec3u) {
  let at = id.x + id.y * grid.x * 64u;
  if at >= settings.x { return; }
  let slot = slots[at];
  let instance = source[slot];
  let model = eengine_instance_current_object_to_world(instance);
  let x = cross(model[1].xyz, model[2].xyz);
  let y = cross(model[2].xyz, model[0].xyz);
  let z = cross(model[0].xyz, model[1].xyz);
  let determinant = dot(model[0].xyz, x);
  records[slot] = EEngineFrameInstanceRecord(instance, camera.view_projection_matrix * model,
    vec4f(x, determinant), y, settings.y, vec4f(z, 0.0));
}
`;
