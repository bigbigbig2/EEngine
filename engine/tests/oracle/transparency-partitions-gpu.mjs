import { FRAME_GEOMETRY_MESHLET_STRIDE } from "../../.test-dist/gpu/GpuWinnerInterpolationAbi.js";
import assert from "node:assert/strict";
import { NativeRasterWorkPartitions } from "../../.test-dist/render/surface/NativeRasterWorkPartitions.js";
import {
  FRAME_GEOMETRY_ARENA_VERSION,
  FRAME_GEOMETRY_ARENA_HEADER_WORDS as H,
} from "../../.test-dist/gpu/GpuFrameGeometryArenaAbi.js";

/** Final shared work after recovery: original slots survive early/recovered
 * compaction; unrecovered/opaque/stale inputs never acquire a transparent draw. */
export async function runTransparencyPartitionsGpu(device) {
  const buffers = [];
  const make = (data) => {
    const b = device.createBuffer({
      size: data.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    device.queue.writeBuffer(b, 0, data);
    buffers.push(b);
    return b;
  };
  const records = [64 | 128, 64 | 128 | 268435456, 64 | 128 | 134217728, 128, 64 | 128 | 16];
  const values = new Uint32Array(8 + records.length * 6);
  values.set([5, 5, 0, 5, 0, 7, 0, 0]);
  records.forEach((flags, i) => values.set([i, 0, i, 0, flags, 0], 8 + i * 6));
  const work = make(values),
    stride = FRAME_GEOMETRY_MESHLET_STRIDE / 4,
    metadata = new Uint32Array(16 + 4 + records.length * stride);
  metadata[H.version] = FRAME_GEOMETRY_ARENA_VERSION;
  metadata[H.sourceDirectory] = 16;
  metadata[16] = records.length;
  metadata[17] = 7;
  records.forEach((_, i) => {
    metadata[20 + i * stride + 2] = 3;
    metadata[20 + i * stride + 3] = 1;
  });
  const arena = make(metadata),
    directory = make(new Uint32Array([0, 0, 0, 1]));
  const owner = new NativeRasterWorkPartitions(device, {
    transparent: true,
    work,
    metadata: arena,
    publication: { transparentRoutes: [{}], transparentDirectory: directory },
    capacity: 5,
    meshletWordBase: 0,
    frameGeometryHeader: 0,
    generation: 7,
  });
  const read = async (buffer) => {
    const b = device.createBuffer({
      size: buffer.size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const e = device.createCommandEncoder();
    e.copyBufferToBuffer(buffer, 0, b, 0, b.size);
    device.queue.submit([e.finish()]);
    await b.mapAsync(GPUMapMode.READ);
    const out = [...new Uint32Array(b.getMappedRange())];
    b.unmap();
    b.destroy();
    return out;
  };
  try {
    await owner.ready;
    const e = device.createCommandEncoder();
    owner.encode(e);
    device.queue.submit([e.finish()]);
    const draws = await read(owner.draws),
      indices = await read(owner.indices),
      states = await read(owner.states);
    assert.equal(draws[1], 2);
    assert.equal(draws[5], 1);
    assert.equal(
      draws.filter((_, i) => i % 4 === 1).reduce((a, b) => a + b, 0),
      3,
    );
    const selected = [
      ...indices.slice(states[1], states[1] + states[0]),
      ...indices.slice(states[5], states[5] + states[4]),
    ].sort((a, b) => a - b);
    assert.deepEqual(selected, [0, 1, 4]);
    assert.equal(states[32], 0);
    assert.equal(states[33], 0);
    owner.updateGeneration(8);
    const stale = device.createCommandEncoder();
    owner.encode(stale);
    device.queue.submit([stale.finish()]);
    const staleDraws = await read(owner.draws);
    assert.ok(staleDraws.filter((_, i) => i % 4 === 1).every((value) => value === 0));
    return {
      selected,
      drawCounts: [draws[1], draws[5]],
      recoveredSlot: 1,
      unrecoveredExcluded: 2,
      opaqueExcluded: 3,
      staleRejected: true,
    };
  } finally {
    owner.destroy();
    buffers.forEach((b) => b.destroy());
  }
}
