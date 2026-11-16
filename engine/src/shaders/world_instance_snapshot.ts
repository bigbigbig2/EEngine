import {
  WORLD_INSTANCE_HEADER_BYTES,
  WORLD_INSTANCE_WORDS,
  WORLD_INSTANCE_BOUNDS_WORDS
} from "../gpu/WorldInstanceAbi.js";
import { geometryQuerySourceRowWgsl } from "../gpu/GeometryQuerySourceAbi.js";

/** Gather the exact query membership, without any view or derived normals. */
export const WORLD_INSTANCE_SNAPSHOT_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read> slots: array<u32>;
@group(0) @binding(2) var<storage, read_write> snapshot: array<u32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) grid: vec3u) {
  let ordinal = id.x + id.y * grid.x * 64u;
  if (ordinal >= snapshot[0]) { return; }
  let slot = slots[ordinal];
  let from_word = ${WORLD_INSTANCE_HEADER_BYTES / 4}u + slot * ${WORLD_INSTANCE_WORDS}u;
  let to_word = ${geometryQuerySourceRowWgsl("ordinal")};
  snapshot[to_word] = source[from_word];
  snapshot[to_word + 1u] = source[from_word + 1u];
  snapshot[to_word + 2u] = source[from_word + 2u];
  snapshot[to_word + 3u] = source[from_word + 4u];
  snapshot[to_word + 4u] = source[from_word + 5u];
  snapshot[to_word + 5u] = source[from_word + 6u];
  snapshot[to_word + 6u] = source[from_word + 7u];
  snapshot[to_word + 7u] = 0u;
  for (var word = 0u; word < 12u; word++) {
    snapshot[to_word + 8u + word] = source[from_word + 16u + word];
  }
  let bounds = source[1] + slot * ${WORLD_INSTANCE_BOUNDS_WORDS}u;
  for (var word = 0u; word < 8u; word++) {
    snapshot[to_word + 20u + word] = source[bounds + word];
  }
  for (var word = 0u; word < 4u; word++) {
    snapshot[to_word + 28u + word] = source[from_word + 12u + word];
  }
}
`;
