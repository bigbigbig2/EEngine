import assert from "node:assert/strict";
import { RESIDENT_GEOMETRY_WGSL, residentGeometryBanks } from "../../.test-dist/shaders/resident_geometry.js";

/** Immutable G5 SoA decoder versus independent scalar f32/oct/half/sign/color
 * math. Optional streams, all banks, both tangent-sign encodings and count
 * tails are exercised without borrowing any retired frame arena decoder. */
export async function runProductAttributeDecodeGpuOracle(device) {
  const count = 1024, banks = Array.from({ length: 4 }, () => new ArrayBuffer(131072));
  const rows = new Uint32Array((count + 1) * 20), expected = new Float32Array(count * 20), resources = [];
  const snorm = [-32768, -32767, -24576, -1, 0, 1, 16384, 32767];
  const half = [0, 0x8000, 1, 0x3c00, 0xbc00, 0x3555, 0x7bff, 0x0400];
  const halfValue = (word) => (word & 0x8000 ? -1 : 1) * (((word >> 10) & 31) === 0 ?
    (word & 1023) * 2 ** -24 : (1 + (word & 1023) / 1024) * 2 ** (((word >> 10) & 31) - 15));
  const oct = (a, b) => {
    let x = Math.max(-1, a / 32767), y = Math.max(-1, b / 32767), z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) [x, y] = [(1 - Math.abs(y)) * (x < 0 ? -1 : 1), (1 - Math.abs(x)) * (y < 0 ? -1 : 1)];
    const length = Math.hypot(x, y, z); return [x / length, y / length, z / length];
  };
  rows[0] = count + 1;
  for (let id = 0; id < count; id++) {
    const bank = id & 3, base = (id >> 2) * 512, vertices = id % 7 + 1, selected = vertices - 1;
    const mask = 3 | ((id >> 2) & 60), sign = mask & 4 ? (id & 1 ? 1 : 2) : 0;
    rows.set([bank, base, 0, vertices | 256, mask | (sign << 6)], (id + 1) * 20);
    const bytes = new DataView(banks[bank]), at = id * 20;
    const position = [Math.fround(id / 7 - 100), Math.fround(-id / 13), Math.fround(id / 8)];
    position.forEach((value, axis) => bytes.setFloat32(base + (axis * vertices + selected) * 4, value, true));
    expected.set([...position, 0], at);
    const nx = snorm[id & 7], ny = snorm[(id >> 3) & 7];
    bytes.setInt16(base + vertices * 12 + selected * 4, nx, true);
    bytes.setInt16(base + vertices * 12 + selected * 4 + 2, ny, true);
    expected.set([...oct(nx, ny), 0], at + 4);
    let stream = 16;
    if (mask & 4) {
      const tx = snorm[(id + 3) & 7], ty = snorm[((id >> 3) + 5) & 7];
      bytes.setInt16(base + vertices * stream + selected * 4, tx, true);
      bytes.setInt16(base + vertices * stream + selected * 4 + 2, ty, true); stream += 4;
      const signAt = base + vertices * (16 + [4, 8, 16, 32].filter((bit) => mask & bit).length * 4);
      let value;
      if (sign === 1) { bytes.setUint8(signAt + Math.floor(selected / 8), id & 2 ? 1 << (selected & 7) : 0); value = id & 2 ? -1 : 1; }
      else { const packed = snorm[(id >> 1) & 7]; bytes.setInt16(signAt + selected * 2, packed, true); value = Math.max(-1, packed / 32767); }
      expected.set([...oct(tx, ty), value], at + 8);
    } else expected.set([1, 0, 0, 1], at + 8);
    for (let uv = 0; uv < 2; uv++) {
      if (!(mask & (8 << uv))) continue;
      const x = half[(id + uv) & 7], y = half[((id >> 3) + uv + 2) & 7];
      bytes.setUint16(base + vertices * stream + selected * 4, x, true);
      bytes.setUint16(base + vertices * stream + selected * 4 + 2, y, true); stream += 4;
      expected.set([halfValue(x), halfValue(y)], at + 12 + uv * 2);
    }
    if (mask & 32) {
      const color = [id & 255, (id * 3) & 255, (id * 7) & 255, (id * 13) & 255];
      color.forEach((value, lane) => bytes.setUint8(base + vertices * stream + selected * 4 + lane, value));
      expected.set(color.map((value) => value / 255), at + 16);
    } else expected.fill(1, at + 16, at + 20);
  }
  const buffer = (value, usage) => {
    const data = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
    const result = device.createBuffer({ size: typeof data === "number" ? data : data.byteLength, usage });
    resources.push(result); if (typeof data !== "number") device.queue.writeBuffer(result, 0, data); return result;
  };
  try {
    const heap = buffer(rows, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const inputs = banks.map((bank) => buffer(bank, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST));
    const output = buffer(expected.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const read = buffer(expected.byteLength, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const module = device.createShaderModule({ code: `requires unrestricted_pointer_parameters;
${residentGeometryBanks(0, 1, 4)}
${RESIDENT_GEOMETRY_WGSL}
@group(0) @binding(0) var<storage, read> heap: array<u32>;
@group(0) @binding(5) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= ${count}u { return; }
  let cluster = resident_cluster_read(&heap, id.x + 1u);
  let vertex = (cluster.counts & 255u) - 1u;
  output[id.x * 5u] = vec4f(resident_position(cluster, vertex), 0.0);
  output[id.x * 5u + 1u] = vec4f(resident_normal(cluster, vertex), 0.0);
  output[id.x * 5u + 2u] = resident_tangent(cluster, vertex);
  output[id.x * 5u + 3u] = vec4f(resident_uv(cluster, vertex, 0u), resident_uv(cluster, vertex, 1u));
  output[id.x * 5u + 4u] = resident_color(cluster, vertex);
}` });
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries:
      [heap, ...inputs, output].map((value, binding) => ({ binding, resource: { buffer: value } })) });
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(count / 64); pass.end();
    encoder.copyBufferToBuffer(output, 0, read, 0, expected.byteLength); device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ); const values = new Float32Array(read.getMappedRange());
    let maxError = 0;
    for (let i = 0; i < values.length; i++) {
      const error = Math.abs(values[i] - expected[i]); maxError = Math.max(maxError, error);
      assert.ok(error <= 3e-6 * Math.max(1, Math.abs(expected[i])), `${i}: ${values[i]} vs ${expected[i]}`);
    }
    read.unmap(); return { status: "passed", count, maxError, banks: 4, optionalStreams: true, tangentSignEncodings: [1, 2] };
  } finally { resources.forEach((value) => value.destroy()); }
}
