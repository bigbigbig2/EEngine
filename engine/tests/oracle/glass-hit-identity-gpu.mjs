import { giCwbvh8RefractTraceCore8InlineWgsl } from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { GLASS_TRACE_RECORD_WGSL, GLASS_TRACE_RECORD_BYTES } from "../../.test-dist/shaders/lighting/glass_trace_record.js";
import { solidGlassRefractionWgsl, solidGlassTraceWgsl } from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
import { refractiveCausticsSplatWgsl } from "../../.test-dist/shaders/lighting/refractive_caustics.js";

const ordinals = [2047, 2048, 4095, 4096, 65535];
const triBase = 1 << 20;

export async function runGlassHitIdentityGpu(device) {
  const resources = [];
  const make = (size, usage, contents) => {
    const buffer = device.createBuffer({ size, usage, mappedAtCreation: contents !== undefined });
    resources.push(buffer);
    if (contents !== undefined) {
      new Uint8Array(buffer.getMappedRange()).set(new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength));
      buffer.unmap();
    }
    return buffer;
  };
  const storage = GPUBufferUsage.STORAGE;
  try {
    const compile = async (label, code) => {
      const module = device.createShaderModule({ label, code });
      const errors = (await module.getCompilationInfo()).messages.filter(message => message.type === "error");
      if (errors.length) throw new Error(`${label}: ${errors.map(error => `${error.lineNum}: ${error.message}`).join("; ")}`);
      return module;
    };
    await compile("glass producer", solidGlassTraceWgsl());
    await compile("glass post-hit consumer", solidGlassRefractionWgsl(true, true, true, true));
    await compile("glass no-query consumer", solidGlassRefractionWgsl(false, false));
    await compile("caustics", refractiveCausticsSplatWgsl());

    const cases = ordinals.length + 4;
    const inputs = Uint32Array.from([...ordinals, ordinals[0], 65534, 65536, 0]);
    const nodeWords = new Uint32Array(3 * 20);
    const nodeFloats = new Float32Array(nodeWords.buffer);
    for (let node = 0; node < 3; node++) {
      const base = node * 20;
      nodeFloats.set([-1, -1, 1], base);
      nodeWords[base + 3] = 0x007f7f7f;
      nodeWords[base + 5] = Math.min(node, 2);
      nodeWords[base + 6] = 0x80;
      nodeWords[base + 10] = 2;
      nodeWords[base + 14] = 2;
      nodeWords[base + 18] = 8;
    }
    nodeWords[4] = 2;
    nodeWords[6] = 0x2080;
    nodeWords[10] = 0x0202;
    nodeWords[14] = 0x0202;
    nodeWords[18] = 0x0808;
    const leaves = Uint32Array.of(0, 0, triBase + 1, 1, 0, 0, triBase - 1, 2, 0, 0, triBase, 1);
    const triangles = make((triBase + 2) * 36, storage | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(triangles, (triBase - 1) * 36, Float32Array.of(
      -1, -1, 2, 1, -1, 2, -1, 1, 2,
      -1, -1, 3, 1, -1, 3, -1, 1, 3,
      -1, -1, 4, 1, -1, 4, -1, 1, 4
    ));
    const meta = new Uint32Array(65536 * 4 + 65536 * 32);
    const transforms = 65536 * 4;
    for (const [index, ordinal] of ordinals.entries()) {
      meta[ordinal * 4] = index === 0 ? 0 : 1;
      const base = transforms + ordinal * 32;
      meta[base + 30] = 1;
      const floats = new Float32Array(meta.buffer);
      floats[base + 12] = floats[base + 17] = floats[base + 22] = 1;
    }
    const config = (steps, count) => Uint32Array.of(
      65536, steps, 32, 1, 0, 0, 0, transforms, 0, 0, 0, 0, count, 0, 0, 0, 0, 0, 0, 0
    );
    const args = make(inputs.byteLength, storage, inputs);
    const records = make(cases * GLASS_TRACE_RECORD_BYTES, storage);
    const output = make(cases * 32, storage | GPUBufferUsage.COPY_SRC);
    const read = make(cases * 32, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const owner = await device.createComputePipelineAsync({ layout: "auto", compute: {
      module: await compile("Core8 traversal", `
        ${giCwbvh8RefractTraceCore8InlineWgsl(16, 1, 5, false)}
        ${GLASS_TRACE_RECORD_WGSL}
        @group(0) @binding(0) var<storage, read> ordinals: array<u32>;
        @group(0) @binding(1) var<storage, read_write> records: array<vec4u>;
        @compute @workgroup_size(16)
        fn main(@builtin(local_invocation_index) lane: u32) {
          if (lane >= arrayLength(&ordinals)) { return; }
          let origin = vec3f(select(-0.5, 3.0, lane == 5u), -0.5, 0.0);
          let direction = select(vec3f(0.0, 0.0, 1.0), vec3f(0.0), lane == 8u);
          let hit = rfr_trace_closest_compact(origin, direction, 0.01, 16.0, 1u, ordinals[lane], false, lane);
          let base = lane * GLASS_RECORD_VEC4S;
          records[base] = vec4u(glass_world_result(hit));
          records[base + 3u] = hit;
          records[base + 4u] = hit;
        }`), entryPoint: "main"
    } });
    const consumer = await device.createComputePipelineAsync({ layout: "auto", compute: {
      module: await compile("post-hit record decoder", `
        ${GLASS_TRACE_RECORD_WGSL}
        @group(0) @binding(0) var<storage, read> records: array<vec4u>;
        @group(0) @binding(1) var<storage, read_write> results: array<vec4u>;
        @compute @workgroup_size(16)
        fn main(@builtin(local_invocation_index) lane: u32) {
          if (lane * 2u >= arrayLength(&results)) { return; }
          let base = lane * GLASS_RECORD_VEC4S;
          let hit = glass_decode_world_record(records[base + 3u], 65536u, ${triBase + 2}u);
          let rejected = glass_decode_world_record(records[base + 4u], 2047u, ${triBase - 1}u);
          results[lane * 2u] = vec4u(records[base].x, hit.ord, hit.triIdx, bitcast<u32>(hit.hitT));
          results[lane * 2u + 1u] = vec4u(select(0u, 1u, hit.valid), pack2x16unorm(hit.baryUV), select(0u, 1u, rejected.valid), 0u);
        }`), entryPoint: "main"
    } });
    const group = (pipe, index, buffers) => device.createBindGroup({ layout: pipe.getBindGroupLayout(index),
      entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) });
    const ownerIo = group(owner, 0, [args, records]);
    const consumerIo = group(consumer, 0, [records, output]);
    const nodeBuffer = make(nodeWords.byteLength, storage, nodeWords);
    const leafBuffer = make(leaves.byteLength, storage, leaves);
    const metaBuffer = make(meta.byteLength, storage, meta);
    const summary = [];
    for (const steps of [8, 1]) {
      const cfg = config(steps, steps === 1 ? 65535 : 65536);
      const configBuffer = make(cfg.byteLength, GPUBufferUsage.UNIFORM, cfg);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(owner);
      pass.setBindGroup(0, ownerIo);
      pass.setBindGroup(1, group(owner, 1, [nodeBuffer, leafBuffer, triangles, metaBuffer, configBuffer]));
      pass.dispatchWorkgroups(1);
      pass.setPipeline(consumer);
      pass.setBindGroup(0, consumerIo);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, read, 0, cases * 32);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(read.getMappedRange()).slice();
      read.unmap();
      for (let index = 0; index < cases; index++) {
        const expectedHit = index < ordinals.length && (steps === 8 || (index > 0 && index < 4));
        const expectedKind = expectedHit ? 0 : index === 5 ? 0xfffffffe : 0xfffffffc;
        const [kind, ordinal, triangle, distanceBits, valid, bary, invalid] = words.slice(index * 8, index * 8 + 7);
        const expectedTri = index === 0 ? triBase : triBase - 1;
        const expectedDistance = index === 0 ? 3 : 2;
        if (kind !== expectedKind || valid !== Number(expectedHit) || invalid !== 0 ||
            (expectedHit && (ordinal !== ordinals[index] || triangle !== expectedTri ||
              new Float32Array(Uint32Array.of(distanceBits).buffer)[0] !== expectedDistance || bary !== 0x40004000))) {
          throw new Error(`steps=${steps}, index=${index}, record=${words.slice(index * 8, index * 8 + 8)}`);
        }
      }
      summary.push({ steps, cases, states: Array.from({ length: cases }, (_, index) => words[index * 8]) });
    }
    return { ordinals, triangleBase: triBase, bytesPerRecord: GLASS_TRACE_RECORD_BYTES, summary };
  } finally {
    for (const resource of resources) resource.destroy();
  }
}
