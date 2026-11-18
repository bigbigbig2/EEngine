import { VIEW_GEOMETRY_CONTROL_BYTES } from "../gpu/ViewGeometryAbi.js";

/** A compact ref queue and an indexed geometry packet have independent bounds.
 * Publish each complete window without a readback. Empty windows retain zero
 * indirect work; their pre-encoded command tax is accounted by the View owner. */
export const VIEW_GEOMETRY_WINDOW_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> window: vec4u;
@group(0) @binding(1) var<storage, read_write> selected: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> packet: array<atomic<u32>>;
@compute @workgroup_size(64)
fn publish_window(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) grid: vec3u) {
  let total = atomicLoad(&selected[0]);
  let count = min(total - min(total, window.x), window.y);
  if id.x < ${VIEW_GEOMETRY_CONTROL_BYTES / 4}u {
    atomicStore(&packet[id.x], select(atomicLoad(&selected[id.x]), count, id.x == 0u));
  }
  if count == 0u { return; }
  for (var index = id.x; index < count; index += grid.x * 64u) {
    let source = ${VIEW_GEOMETRY_CONTROL_BYTES / 4}u + (window.x + index) * 2u;
    let destination = ${VIEW_GEOMETRY_CONTROL_BYTES / 4}u + index * 2u;
    atomicStore(&packet[destination], atomicLoad(&selected[source]));
    atomicStore(&packet[destination + 1u], atomicLoad(&selected[source + 1u]));
  }
}
@compute @workgroup_size(1)
fn finish_window() {
  atomicOr(&selected[1], atomicLoad(&packet[1]));
  for (var i = 8u; i < 12u; i++) {
    atomicStore(&selected[i], atomicLoad(&packet[i]));
  }
  for (var i = 16u; i < 19u; i++) {
    atomicStore(&selected[i], atomicLoad(&packet[i]));
  }
}
`;
