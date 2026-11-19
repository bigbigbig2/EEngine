import { GI_V3_VOXEL_ABI as VOXEL } from "../render/gi/v3/GiV3Abi.js";

// Geometry publication already proves complete, contiguous exact attachments.
// Only ordinary cells need a slot directory. It is immutable after M2.
export const GI_ACTIVE_SURFACES_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> geometry: array<u32>;
@group(0) @binding(1) var<storage, read_write> active_surfaces: array<atomic<u32>>;

@compute @workgroup_size(128)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (geometry[4] == 0u || id.x >= arrayLength(&active_surfaces) - 1u) {
    return;
  }
  let cell = ${VOXEL.headerWords}u + id.x * ${VOXEL.cellWords}u;
  if (geometry[cell] == 1u && geometry[cell + ${VOXEL.cell.kind / 4}u] == ${VOXEL.kind.ordinaryPlane}u) {
    let rank = atomicAdd(&active_surfaces[0], 1u);
    atomicStore(&active_surfaces[1u + rank], id.x);
  }
}
`;
