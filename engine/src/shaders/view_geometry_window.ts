import { VIEW_GEOMETRY_CONTROL_BYTES } from "../gpu/ViewGeometryAbi.js";

/** Word offset of the window copy's indirect arguments in the View dispatch
 * argument scratch. Selection uses words 0..6, packet preparation 0..9. */
export const VIEW_GEOMETRY_WINDOW_ARGUMENT_OFFSET = 48;
/** Upper bound of window copy workgroups, matching the former fixed grid. */
export const VIEW_GEOMETRY_WINDOW_COPY_GROUPS = 16;

const HEADER_WORDS = VIEW_GEOMETRY_CONTROL_BYTES / 4;
const ARGUMENT_WORD = VIEW_GEOMETRY_WINDOW_ARGUMENT_OFFSET / 4;

/** A compact ref queue and an indexed geometry packet have independent bounds.
 * Publish each complete window without a readback. One prepare dispatch
 * commits the previous window, publishes this window's header and sizes the
 * copy from the GPU-known count, so an empty window costs one 1-workgroup
 * dispatch and a zero-workgroup copy instead of 1 + 16 + 1 workgroups. */
export const VIEW_GEOMETRY_WINDOW_WGSL = /* wgsl */ `
@group(0) @binding(0) var<uniform> window: vec4u;
@group(0) @binding(1) var<storage, read_write> selected: array<atomic<u32>>;
@group(0) @binding(2) var<storage, read_write> packet: array<atomic<u32>>;
// Only prepare_window binds this group. The indirect copy layout excludes it.
@group(1) @binding(0) var<storage, read_write> dispatch_arguments: array<u32>;
fn window_count() -> u32 {
  let total = atomicLoad(&selected[0]);
  return min(total - min(total, window.x), window.y);
}
fn commit_window() {
  atomicOr(&selected[1], atomicLoad(&packet[1]));
  for (var i = 8u; i < 12u; i++) {
    atomicStore(&selected[i], atomicLoad(&packet[i]));
  }
  for (var i = 16u; i < 19u; i++) {
    atomicStore(&selected[i], atomicLoad(&packet[i]));
  }
}
@compute @workgroup_size(64)
fn prepare_window(@builtin(local_invocation_index) lane: u32) {
  // The previous window's completion facts live in the packet header that
  // this dispatch is about to replace. Window 0 has no predecessor.
  if lane == 0u && window.x != 0u { commit_window(); }
  storageBarrier();
  let count = window_count();
  for (var word = lane; word < ${HEADER_WORDS}u; word += 64u) {
    atomicStore(&packet[word], select(atomicLoad(&selected[word]), count, word == 0u));
  }
  if lane == 0u {
    dispatch_arguments[${ARGUMENT_WORD}u] = min(${VIEW_GEOMETRY_WINDOW_COPY_GROUPS}u, (count + 63u) / 64u);
    dispatch_arguments[${ARGUMENT_WORD + 1}u] = 1u;
    dispatch_arguments[${ARGUMENT_WORD + 2}u] = 1u;
  }
}
@compute @workgroup_size(64)
fn publish_window(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) grid: vec3u) {
  let count = window_count();
  for (var index = id.x; index < count; index += grid.x * 64u) {
    let source = ${HEADER_WORDS}u + (window.x + index) * 2u;
    let destination = ${HEADER_WORDS}u + index * 2u;
    atomicStore(&packet[destination], atomicLoad(&selected[source]));
    atomicStore(&packet[destination + 1u], atomicLoad(&selected[source + 1u]));
  }
}
@compute @workgroup_size(1)
fn finish_window() {
  commit_window();
}
`;
