import assert from "node:assert/strict";
import { VirtualGeometryMeshletWorkCandidate } from "../../.test-dist/render/MeshletWorkCandidate.js";
import { packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { GPU_COUNTER_BYTE_SIZE } from "../../.test-dist/debug/GpuFrameCounters.js";
import { GEOMETRY_LAYOUT_V4 as L } from "../../.test-dist/assets/GeometryLayoutV4.generated.js";
import {
  GEOMETRY_PRODUCT_GPU_ABI_VERSION_V1,
  encodeGeometryProductGpuLocationV1
} from "../../.test-dist/gpu/GeometryProductGpuAbiV1.js";

/** Focused oracle for the production owner; caller supplies an actual GPUDevice. */
export async function runVirtualGeometryHandoffGpuOracle(device) {
  const buffers = [];
  function buffer(bytes, usage = GPUBufferUsage.STORAGE) {
    const data = typeof bytes === "number" ? null : bytes;
    const value = device.createBuffer({
      size: data?.byteLength ?? bytes,
      usage: usage | GPUBufferUsage.COPY_DST
    });
    if (data) device.queue.writeBuffer(value, 0, data);
    buffers.push(value);
    return value;
  }
  const heap = new Uint32Array(124);
  // Deliberately nonzero Product group base (3) AND asset-local group base (2).
  // Payload refine ID=3 resolves to global group 6, not assetBegin+3=8.
  heap[12] = 2 * 262144; // ABI6 actual bank bytes.
  heap.set([GEOMETRY_PRODUCT_GPU_ABI_VERSION_V1, 1, 1, 124, 16, 32, 36, 68, 72, 84, 112, 120]);
  heap.set([1, 1, 0, 1, 0, 1, 0, 1, 3, 4, 0, 2, 0, 1], 16);
  heap.set([0, 1, 0, 0], 32);
  heap.set([0, 1, 0, 1, 5, 2], 36 + 18);
  heap.set([0, 0, 8192, 0x100], 84 + 5 * 4);
  heap.set([1, 0, 8192, 0x100], 84 + 6 * 4);
  // ABI v2 separates geometry and resident positions in the packed slot word.
  // Inputs use the production codec; draw counts and compacted IDs below remain
  // independently specified, including rejection of the original stale ABI.
  for (let slot = 0; slot < 2; slot++) {
    heap.set(
      new Uint32Array(
        encodeGeometryProductGpuLocationV1({
          bankIndex: 0,
          payloadBytes: 262144,
          productGeneration: 1,
          flags: slot === 0 ? 3 : 1,
          byteOffset: slot * 262144
        }).buffer
      ),
      112 + slot * 4
    );
  }
  heap.set([16 | (3 << 16), 12 << 8, 1 << 16, 0], 120);
  const metadata = buffer(heap);
  const bankBytes = new ArrayBuffer(2 * 262144),
    words = new Uint32Array(bankBytes),
    floats = new Float32Array(bankBytes);
  words[12] = 64;
  words[15] = 8192;
  floats[262144 / 4 + 3] = 1;
  floats[262144 / 4 + 10] = 1;
  const bank = buffer(bankBytes);
  const banks = [bank, buffer(4), buffer(4), buffer(4)];
  const visible = new Uint32Array(14);
  visible[0] = 1;
  visible[1] = 1;
  visible[5] = 1;
  visible[10] = 5;
  const visibleClusters = buffer(visible);
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const instances = buffer(
    packGpuInstanceRecord({
      geometryRecordIndex: 0,
      geometryGeneration: 1,
      materialHandle: 0,
      flags: 1,
      debugId: 0,
      boundsSphere: [0, 0, 0, 1],
      boundsMin: [-1, -1, -1],
      boundsMax: [1, 1, 1],
      currentObjectToWorld: identity,
      previousObjectToWorld: identity
    })
  );
  const viewBytes = new Float32Array(64);
  viewBytes[2] = 10;
  viewBytes.set([2, 100, 1, 0.1], 28);
  const viewUniform = buffer(viewBytes, GPUBufferUsage.UNIFORM);
  const lodAnchors = buffer(new Float32Array([0, 0, 10, 0, 0, 0, 0, 0]));
  const counterBuffer = buffer(GPU_COUNTER_BYTE_SIZE);
  const owner = new VirtualGeometryMeshletWorkCandidate(device);
  await owner.preparePipelines();
  const copyModule = device.createShaderModule({
    code: `
    @group(0) @binding(0) var<storage,read> source: array<u32>;
    @group(0) @binding(1) var<storage,read_write> destination: array<u32>;
    @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
      if(id.x<arrayLength(&source)){destination[id.x]=source[id.x];}
    }`
  });
  const copy = device.createComputePipeline({
    layout: "auto",
    compute: { module: copyModule, entryPoint: "main" }
  });
  function capture(encoder, source) {
    const mirror = buffer(source.size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const read = device.createBuffer({
      size: source.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    buffers.push(read);
    const pass = encoder.beginComputePass();
    pass.setPipeline(copy);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: copy.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: source } },
          { binding: 1, resource: { buffer: mirror } }
        ]
      })
    );
    pass.dispatchWorkgroups(Math.ceil(source.size / 256));
    pass.end();
    encoder.copyBufferToBuffer(mirror, 0, read, 0, source.size);
    return read;
  }
  const cases = [];
  try {
    for (const count of [1, 63, 64, 65, 128]) {
      for (const mode of [
        "leaf",
        "offscreen",
        "split-frustum",
        "frustum-edge",
        "missing",
        "near",
        "far",
        "equal",
        "mixed",
        "overflow",
        "invalid",
        "old-abi",
        "hierarchy-overflow"
      ]) {
        heap[0] =
          mode === "old-abi" ? GEOMETRY_PRODUCT_GPU_ABI_VERSION_V1 - 1 : GEOMETRY_PRODUCT_GPU_ABI_VERSION_V1;
        words[11] = count;
        for (let m = 0; m < count; m++) {
          const at = 16 + m * (L.meshletHeaderBytes / 4);
          words[at] = 3 | (1 << (L.meshlet.triangleCount * 8));
          const frustumCase = ["offscreen", "split-frustum", "frustum-edge"].includes(mode);
          words[at + 3] = mode === "leaf" || frustumCase || (mode === "mixed" && m % 2 === 0) ? 0xffffffff : 3;
          const outside = mode === "offscreen" || (mode === "split-frustum" && m % 2 === 1);
          floats.set([outside ? -2 : -1, -1, -1], at + 5);
          floats.set([outside ? -1 : 1, 1, 1], at + 8);
        }
        if (mode === "invalid")
          words[16 + (count - 1) * (L.meshletHeaderBytes / 4)] = 3 | (129 << (L.meshlet.triangleCount * 8));
        heap[116] = mode === "missing" ? 0xffffffff : 4;
        viewBytes.fill(0, 4, 28);
        if (["offscreen", "split-frustum", "frustum-edge"].includes(mode)) viewBytes[4] = 1;
        viewBytes[2] = mode === "far" ? 100 : 10;
        // Identity scaling includes the production f32 conservative scale margin.
        viewBytes[28] = mode === "equal" ? 1 + 2 ** -20 : 2;
        viewBytes[32] = 100;
        viewBytes[33] = mode === "equal" ? 1 : 0;
        device.queue.writeBuffer(metadata, 0, heap);
        visible[3] = mode === "hierarchy-overflow" ? 1 : 0;
        device.queue.writeBuffer(visibleClusters, 0, visible);
        device.queue.writeBuffer(bank, 0, bankBytes);
        device.queue.writeBuffer(viewUniform, 0, viewBytes);
        // This isolated consumer fixture has no root producer: supply that
        // producer's zero-budget anchor at the current case's camera position.
        device.queue.writeBuffer(lodAnchors, 0, new Float32Array([0, 0, viewBytes[2], 0, 0, 0, 0, 0]));
        // Overflow must retain enough survivors to exercise bounded reservation.
        if (mode === "overflow") {
          for (let m = 0; m < count; m++)
            words[16 + m * (L.meshletHeaderBytes / 4) + L.meshlet.refineGroupId / 4] = 0xffffffff;
          device.queue.writeBuffer(bank, 0, bankBytes);
        }
        const capacity = mode === "overflow" ? Math.max(1, count - 1) : 128;
        const prepared = owner.prepare({
          virtualGeometry: { metadata, banks, productGeneration: 1 },
          visibleClusters,
          viewUniform,
          lodAnchors,
          visibleClusterCapacity: 1,
          capacity,
          counterBuffer,
          countersEnabled: false,
          scene: { instances },
          activeSlots: buffer(4),
          instanceCount: 0,
          rootCapacity: 0
        });
        // Rebind also exercises the production sampled/unsampled counter seam.
        owner.rebind(prepared, { counterBuffer, countersEnabled: true });
        const encoder = device.createCommandEncoder();
        owner.encode({ gpu_encoder: encoder }, prepared);
        const queueRead = capture(encoder, prepared.queue),
          drawRead = capture(encoder, prepared.drawIndirect);
        device.queue.submit([encoder.finish()]);
        await Promise.all([queueRead.mapAsync(GPUMapMode.READ), drawRead.mapAsync(GPUMapMode.READ)]);
        const queue = new Uint32Array(queueRead.getMappedRange().slice(0));
        const draw = new Uint32Array(drawRead.getMappedRange().slice(0));
        queueRead.unmap();
        drawRead.unmap();
        const overflow = mode === "overflow" && count > capacity;
        const expected =
          mode === "near" || mode === "offscreen" ||
          mode === "invalid" ||
          mode === "old-abi" ||
          mode === "hierarchy-overflow" ||
          overflow
            ? 0
            : mode === "mixed" || mode === "split-frustum"
              ? Math.ceil(count / 2)
              : count;
        assert.equal(draw[1], expected, `${count}/${mode}: draw count`);
        assert.equal(queue[4], 0, `${count}/${mode}: final cut never exposes partial candidate overflow`);
        assert.equal(queue[7], overflow || mode === "hierarchy-overflow" ? 1 : 0, `${count}/${mode}: recovery status`);
        assert.equal(
          queue[6],
          mode === "invalid" || mode === "old-abi" ? 1 : 0,
          `${count}/${mode}: invalid`
        );
        assert.equal(queue[1], expected, `${count}/${mode}: all consumers see the same complete count`);
        if (expected) {
          for (let i = 0; i < expected; i++) {
            assert.equal(queue[8 + i * 10 + 9], 3 | (1 << 8), "descriptor carries actual vertex/triangle counts");
            assert.equal(queue[8 + i * 10 + 8], 120, "descriptor preserves the published format");
          }
          const ids = Array.from({ length: expected }, (_, i) => queue[8 + i * 10 + 2] & 127);
          assert.deepEqual(
            ids,
            Array.from({ length: expected }, (_, i) => (mode === "mixed" || mode === "split-frustum" ? i * 2 : i)),
            `${count}/${mode}: exact compacted IDs`
          );
        }
        owner.release(prepared);
        cases.push(`${count}/${mode}`);
      }
    }
    return { passed: cases.length, cases };
  } finally {
    owner.destroy();
    for (const b of buffers) b.destroy();
  }
}
