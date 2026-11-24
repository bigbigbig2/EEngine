// Synthetic GI world helpers (P2-3): readbacks and a composed clipmap written directly
// from an analytic unsigned distance function, for trace oracles that must not depend
// on the composition pass.
import { GI_WORLD_STORE_ABI as STORE } from "../../../.test-dist/render/gi/v3/GiV3Abi.js";
import { giRingCoord, giRingIndex } from "../../../.test-dist/render/gi/v3/GiWorldResidencyPlan.js";

export function wrap(c, d) {
  return ((c % d) + d) % d;
}

export async function readWords(device, buffer, offset = 0, size = buffer.size) {
  const staging = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, offset, staging, 0, size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    return new Uint32Array(staging.getMappedRange()).slice();
  } finally {
    staging.destroy();
  }
}

/** Index of voxel `voxel` (world voxel coordinate) of a level in the dense field. */
export function fieldIndex(settings, level, voxel) {
  const d = settings.logicalBricksPerAxis * 8;
  const w = voxel.map((c) => wrap(c, d));
  return level * d ** 3 + w[0] + d * (w[1] + d * w[2]);
}

/**
 * Host copy of a composed clipmap: field values of every level's window from
 * `distance(p)` at voxel centres, and the row keys. Rows listed in `pending` keep a
 * wrong key (not composed for the brick the window holds).
 */
export function syntheticClipmap(settings, origins, distance, pending = new Set()) {
  const n = settings.logicalBricksPerAxis;
  const d = n * 8;
  const field = new Float32Array(settings.levels * d ** 3);
  const rows = new Int32Array(settings.levels * n ** 3 * 4);
  for (let row = 0; row < settings.levels * n ** 3; row++) {
    const { level, coord } = giRingCoord(row, origins, n);
    const v = settings.baseVoxelSize * 2 ** level;
    for (let z = 0; z < 8; z++)
      for (let y = 0; y < 8; y++)
        for (let x = 0; x < 8; x++) {
          const voxel = [coord[0] * 8 + x, coord[1] * 8 + y, coord[2] * 8 + z];
          field[fieldIndex(settings, level, voxel)] = distance(voxel.map((c) => (c + 0.5) * v));
        }
    const key = pending.has(row) ? [coord[0] + 1000, coord[1], coord[2]] : coord;
    rows.set([key[0], key[1], key[2], STORE.rowState.composed], row * 4);
  }
  return { field, rows };
}

export function ringRowOf(settings, level, coord) {
  return giRingIndex(level, coord, settings.logicalBricksPerAxis);
}
