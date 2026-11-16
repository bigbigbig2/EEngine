import { worldInstanceReaderWgsl } from "../gpu/WorldInstanceAbi.js";
import { GPU_INSTANCE_RECORD_WGSL, GPU_INSTANCE_FLAGS } from "../gpu/GpuInstanceAbi.js";
import { PACKED_CAMERA_TYPE } from "./packed_camera.js";

/** One writer per active physical slot; visibility and demand remain downstream. */
export const VIEW_INSTANCE_PROJECTION_WGSL = /* wgsl */ `
${GPU_INSTANCE_RECORD_WGSL}
${worldInstanceReaderWgsl("world_facts", 0, 2)}
${PACKED_CAMERA_TYPE.wgsl_declaration}
@group(0) @binding(0) var<uniform> camera: CommandEncoder;
@group(0) @binding(1) var<uniform> settings: vec4u;
@group(0) @binding(3) var<storage, read> slots: array<u32>;
@group(0) @binding(4) var<storage, read_write> output: array<u32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) grid: vec3u) {
  let ordinal = id.x + id.y * grid.x * 64u;
  if (ordinal >= settings.x) { return; }
  let slot = slots[ordinal];
  if (slot >= output[0] || slot >= world_instance_count()) { return; }
  let flags = world_instance_flags(slot);
  if ((flags & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.GeometryPending}u) != ${GPU_INSTANCE_FLAGS.Active}u) {
    return;
  }
  let clip = camera.view_projection_matrix * world_instance_model(slot);
  let at = output[1] + slot * 16u;
  for (var column = 0u; column < 4u; column++) {
    let words = bitcast<vec4u>(clip[column]);
    for (var lane = 0u; lane < 4u; lane++) {
      output[at + column * 4u + lane] = words[lane];
    }
  }
  output[output[2] + slot] = settings.y;
}
`;
