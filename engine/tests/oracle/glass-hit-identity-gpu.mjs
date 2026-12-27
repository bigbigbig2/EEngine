import { giCwbvh8RefractTraceCore8InlineWgsl } from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { GLASS_TRACE_RECORD_WGSL, GLASS_TRACE_RECORD_BYTES } from "../../.test-dist/shaders/lighting/glass_trace_record.js";
import {
  SOLID_GLASS_ENV_CUBE_BYTES, SOLID_GLASS_PARAMS_BYTES, solidGlassRefractionWgsl, solidGlassTraceWgsl,
} from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
import {
  GLASS_ALPHA_ABI_WGSL, GLASS_ALPHA_ARGS_BYTES, GLASS_ALPHA_ARGS_RESET, GLASS_ALPHA_JOB_BYTES,
} from "../../.test-dist/shaders/lighting/glass_alpha_resume.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../.test-dist/shaders/gi/gi_scene_material.js";
import { refractiveCausticsSplatWgsl } from "../../.test-dist/shaders/lighting/refractive_caustics.js";
import { SW_OMM_INSTANCE_TABLE_MAGIC, SW_OMM_SUB_STATE, swOmmBaryToSubtriN3 } from "../../.test-dist/geometry/SparseOpacityMicromap.js";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";

const ordinals = [2047, 2048, 4095, 4096, 65535];
const clusterIdx = 8192;
const triBase = (clusterIdx << 7) + 15;

async function checkGlassAlphaResume(device, make, makeTexture, compile, coreBuffers) {
  const storage = GPUBufferUsage.STORAGE;
  const uniform = GPUBufferUsage.UNIFORM;
  const pipeline = async (label, code, entryPoint = "main") =>
    device.createComputePipelineAsync({ layout: "auto", compute: { module: await compile(label, code), entryPoint } });
  const trace = await pipeline("glass alpha pause and resume", solidGlassTraceWgsl(true));
  const decisions = await pipeline("known coverage decisions", `
    ${GLASS_ALPHA_ABI_WGSL}
    @group(0) @binding(0) var<storage, read> jobs: array<GlassAlphaJob>;
    @group(0) @binding(1) var<storage, read_write> coverage: array<GiSceneMaterial>;
    @group(0) @binding(2) var<uniform> batch: vec4u;
    @compute @workgroup_size(1)
    fn main() {
      let index = batch.x;
      if (jobs[index].hitIdentity.x == 1u) {
        coverage[0].emission.w = select(2.0, 1.0, jobs[index].hitSurface.x < 2.0);
      }
    }
  `);
  const depth = makeTexture("depth32float", GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
  const opaque = makeTexture("depth32float", GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING);
  const gbuf = makeTexture("rgba32uint", GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING);
  const tiles = makeTexture("r32uint", GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING);
  // Authored thin sheet (non-delta); this fixture tests two actual MASK
  // continuation candidates, not a closed singular dielectric exit.
  device.queue.writeTexture({ texture: gbuf }, Uint32Array.of(0, 0, 0x08ffffff, 0), {}, [1, 1]);
  device.queue.writeTexture({ texture: tiles }, Uint32Array.of(0), {}, [1, 1]);
  const paramsData = new ArrayBuffer(SOLID_GLASS_PARAMS_BYTES);
  const paramsF32 = new Float32Array(paramsData);
  const paramsU32 = new Uint32Array(paramsData);
  for (const base of [0, 16]) {
    for (const i of [0, 5, 10, 15]) paramsF32[base + i] = 1;
    // True orthographic reverse Z: near world z=0, far z=1.
    // The entry remains at z=.5 and the camera's forward ray is +Z.
    paramsF32[base+10]=-1;paramsF32[base+14]=1;
  }
  paramsF32.set([0, 0, -1, 1], 32);
  paramsU32.set([1, 1, 0, 0], 44);
  const params = make(SOLID_GLASS_PARAMS_BYTES, uniform, paramsU32);
  const env = make(SOLID_GLASS_ENV_CUBE_BYTES, uniform);
  const records = make(64 * GLASS_TRACE_RECORD_BYTES, storage | GPUBufferUsage.COPY_SRC);
  const jobs = make(2 * GLASS_ALPHA_JOB_BYTES, storage | GPUBufferUsage.COPY_SRC);
  const coverage = make(GI_SCENE_MATERIAL_BYTES, storage);
  const queues = Array.from({ length: 3 }, () =>
    make(GLASS_ALPHA_ARGS_BYTES, storage | uniform | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC, GLASS_ALPHA_ARGS_RESET));
  const noPrevious = make(16, uniform, Uint32Array.of(0, 1, 1, 0));
  const read = make(3 * GLASS_ALPHA_ARGS_BYTES + GLASS_TRACE_RECORD_BYTES + GLASS_ALPHA_JOB_BYTES,
    GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);

  const group = (program, index, resources) => device.createBindGroup({ layout: program.getBindGroupLayout(index),
    entries: resources.map((resource, binding) => ({ binding, resource })) });
  const encoder = device.createCommandEncoder();
  for (const [texture, clear] of [[depth, 0.5], [opaque, 0.8]]) {
    encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: {
      view: texture.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: clear,
    } }).end();
  }
  const core = group(trace, 1, coreBuffers.map(buffer => ({ buffer })));
  for (let wave = 0; wave < queues.length; wave++) {
    const old = wave === 0 ? noPrevious : queues[wave - 1];
    const previous = wave === 0 ? 0xffffffff : (wave - 1) % 2;
    const next = wave % 2;
    if (wave > 0) {
      const batch = make(16, uniform, Uint32Array.of(previous, 1, 0, 0));
      const decide = group(decisions, 0, [jobs, coverage, batch].map(buffer => ({ buffer })));
      const pass = encoder.beginComputePass();
      pass.setPipeline(decisions);
      pass.setBindGroup(0, decide);
      pass.dispatchWorkgroupsIndirect(old, 0);
      pass.end();
    }
    const settings = make(16, uniform, Uint32Array.of(previous, next, 1, 0));
    const bind = group(trace, 0, [{ buffer: params }, gbuf.createView(), depth.createView(), opaque.createView(),
      tiles.createView(), { buffer: records }, { buffer: env }, { buffer: jobs }, { buffer: queues[wave] },
      { buffer: coverage }, { buffer: settings }, { buffer: old }]);
    const pass = encoder.beginComputePass();
    pass.setPipeline(trace);
    pass.setBindGroup(0, bind);
    pass.setBindGroup(1, core);
    if (wave === 0) pass.dispatchWorkgroups(1);
    else pass.dispatchWorkgroupsIndirect(old, 0);
    pass.end();
  }
  for (const [wave, queue] of queues.entries()) {
    encoder.copyBufferToBuffer(queue, 0, read, wave * GLASS_ALPHA_ARGS_BYTES, GLASS_ALPHA_ARGS_BYTES);
  }
  const outputStart = queues.length * GLASS_ALPHA_ARGS_BYTES;
  encoder.copyBufferToBuffer(records, 0, read, outputStart, GLASS_TRACE_RECORD_BYTES);
  encoder.copyBufferToBuffer(jobs, 0, read, outputStart + GLASS_TRACE_RECORD_BYTES, GLASS_ALPHA_JOB_BYTES);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const words = new Uint32Array(read.getMappedRange()).slice();
  read.unmap();
  const counts = queues.map((_, wave) => words[wave * (GLASS_ALPHA_ARGS_BYTES / 4) + 3]);
  const overflow = queues.map((_, wave) => words[wave * (GLASS_ALPHA_ARGS_BYTES / 4) + 7]);
  const record = words.subarray(outputStart / 4, (outputStart + GLASS_TRACE_RECORD_BYTES) / 4);
  const packedThroughputBeforePause = words[(outputStart + GLASS_TRACE_RECORD_BYTES) / 4 + 12];
  const distance = new Float32Array(Uint32Array.of(record[12]).buffer)[0];
  if (counts.join() !== "1,1,0" || overflow.some(Boolean) || record[0] !== packedThroughputBeforePause ||
      record[1] !== 0 || record[13] !== 2 || record[14] !== triBase || Math.abs(distance - 2.4996) > 0.001) {
    throw new Error(`glass continuation counts=${counts}, overflow=${overflow}, record=${record}, before=${packedThroughputBeforePause}, distance=${distance}`);
  }
  return { counts, overflow, distance, triangle: record[14], packedThroughputPreserved: true };
}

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

    const alphaOrdinal = 2;
    const cases = ordinals.length + 9;
    const inputs = Uint32Array.from([...ordinals, ordinals[0], 65534, 65536, 0,
      alphaOrdinal, alphaOrdinal, alphaOrdinal, alphaOrdinal, alphaOrdinal]);
    const nodeWords = new Uint32Array(4 * 20);
    const nodeFloats = new Float32Array(nodeWords.buffer);
    for (let node = 0; node < 4; node++) {
      const base = node * 20;
      nodeFloats.set([-1, -1, 1], base);
      nodeWords[base + 3] = 0x007f7f7f;
      nodeWords[base + 5] = node;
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
    const leafPack1 = (clusterIdx << 3) | 1;
    const leafPack2 = (clusterIdx << 3) | 2;
    const packedPair = 14 | (15 << 8);
    const leaves = Uint32Array.of(
      0, 0, 16, leafPack1,
      0, 0, packedPair, leafPack2,
      0, 0, 15, leafPack1,
      128, 17, packedPair, leafPack2
    );
    const bankWords = new Uint32Array(64);
    for (let i = 0; i < 14; i++) {
      bankWords[i] = 3 << 24;
    }
    bankWords[14] = 0 | (1 << 8) | (2 << 16);
    bankWords[15] = 3 | (4 << 8) | (5 << 16);
    bankWords[16] = 6 | (7 << 8) | (8 << 16);
    const bankInts = new Int32Array(bankWords.buffer);
    bankInts.set([
      -1, -1, 2, 1, -1, 2, -1, 1, 2,
      -1, -1, 3, 1, -1, 3, -1, 1, 3,
      -1, -1, 4, 1, -1, 4, -1, 1, 4
    ], 20);
    const triangles = make(bankWords.byteLength, storage | GPUBufferUsage.COPY_DST, bankWords);
    const roots = 4 * 8;
    const transforms = roots + 65536 * 4;
    const instances = transforms + 65536 * 32;
    const ommOffset = instances + 44 * 3;
    const ommWords = Uint32Array.of(SW_OMM_INSTANCE_TABLE_MAGIC, 3, 0xffffffff, 0, 0xffffffff, 0, 8, 0,
      2, 1, 1, 7, 0, 2, 1, 0, 0, 0, 0);
    const stateCases = [SW_OMM_SUB_STATE.Transparent, SW_OMM_SUB_STATE.Opaque,
      SW_OMM_SUB_STATE.UnknownTransparent, SW_OMM_SUB_STATE.UnknownOpaque];
    for (const [index, state] of stateCases.entries()) {
      const sub = swOmmBaryToSubtriN3(0.125 * index + 0.03125, 0.0625);
      ommWords[15 + (sub >>> 4)] |= state << ((sub & 15) * 2);
    }
    const directoryOffset = ommOffset + ommWords.length;
    const clusterHeaderRel = 48;
    const outerClusters = clusterIdx + 1;
    const meta = new Uint32Array(directoryOffset + clusterHeaderRel + outerClusters * 8);
    meta.set(ommWords, ommOffset);
    meta[roots + alphaOrdinal * 4] = 3;
    meta[instances + alphaOrdinal * 44 + 2] = GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.AlphaTested;
    meta[directoryOffset + 17] = 20;
    meta[directoryOffset + 20 + 14] = 0;
    meta[directoryOffset + 20 + 15] = 1;
    meta[directoryOffset + 20 + 16] = 2;
    const hdrAt = directoryOffset + clusterHeaderRel + clusterIdx * 8;
    meta[hdrAt + 0] = 0;
    meta[hdrAt + 1] = 0x80000000 | 0x40000000 | 20;
    meta[hdrAt + 2] = 9 | (17 << 8);
    meta[hdrAt + 3] = 0x3f800000;
    meta[hdrAt + 7] = 0;
    meta[transforms + alphaOrdinal * 32 + 30] = 1;
    const floats = new Float32Array(meta.buffer);
    const transparentOrdinal = 1;
    meta[roots + transparentOrdinal * 4] = 1;
    meta[instances + transparentOrdinal * 44 + 2] = GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.Transparent;
    const transparentTransform = transforms + transparentOrdinal * 32;
    meta[transparentTransform + 30] = 1;
    floats[transparentTransform + 12] = floats[transparentTransform + 17] = floats[transparentTransform + 22] = 1;
    for (const [node, ordinal, mask] of [[1, 0, 6], [2, alphaOrdinal, 2], [3, transparentOrdinal, 4]]) {
      floats.set([-1, -1, 1], node * 8);
      floats.set([1, 1, 5], node * 8 + 4);
      meta[node * 8 + 3] = ordinal;
      meta[node * 8 + 7] = mask;
    }
    floats[transforms + alphaOrdinal * 32 + 12] = 1;
    floats[transforms + alphaOrdinal * 32 + 17] = 1;
    floats[transforms + alphaOrdinal * 32 + 22] = 1;
    for (const [index, ordinal] of ordinals.entries()) {
      meta[roots + ordinal * 4] = index === 0 ? 0 : 1;
      const base = transforms + ordinal * 32;
      meta[base + 30] = 1;
      floats[base + 12] = floats[base + 17] = floats[base + 22] = 1;
    }
    const config = (steps, count, ommLength) => Uint32Array.of(
      65536, steps, clusterHeaderRel, 2, 0, roots, instances, transforms, 0, ommOffset, directoryOffset, outerClusters, count, 0, ommLength, 0, 0, 0, 0, 0
    );
    const args = make(inputs.byteLength, storage, inputs);
    const records = make(cases * GLASS_TRACE_RECORD_BYTES, storage);
    const output = make(cases * 32, storage | GPUBufferUsage.COPY_SRC);
    const candidates = make(cases * 64, storage | GPUBufferUsage.COPY_SRC);
    const read = make(cases * 96, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const owner = await device.createComputePipelineAsync({ layout: "auto", compute: {
      module: await compile("Core8 traversal", `
        ${giCwbvh8RefractTraceCore8InlineWgsl(16, 1, 5)}
        ${GLASS_TRACE_RECORD_WGSL}
        @group(0) @binding(0) var<storage, read> ordinals: array<u32>;
        @group(0) @binding(1) var<storage, read_write> records: array<vec4u>;
        @group(0) @binding(2) var<storage, read_write> candidates: array<vec4u>;
        @compute @workgroup_size(16)
        fn main(@builtin(local_invocation_index) lane: u32) {
          if (lane >= arrayLength(&ordinals)) { return; }
          let alpha = lane >= 9u;
          let alpha_x = -1.0 + 2.0 * (0.125 * f32(lane % 9u) + 0.03125);
          let origin = vec3f(select(select(-0.5, 3.0, lane == 5u), alpha_x, alpha), select(-0.5, -0.875, alpha), 0.0);
          let direction = select(vec3f(0.0, 0.0, 1.0), vec3f(0.0), lane == 8u);
          let mask = select(1u, 3u, alpha);
          let hit = rfr_trace_closest_compact(origin, direction, 0.01, 16.0, mask, ordinals[lane], false, lane);
          let base = lane * GLASS_RECORD_VEC4S;
          records[base] = vec4u(glass_world_result(hit));
          records[base + 3u] = hit;
          records[base + 4u] = hit;
          if (lane == 0u) {
            records[base + 1u] = rfr_trace_closest_compact(origin, direction, 0.01, 16.0, 4u, 0xffffffffu, false, lane);
          }
          if (alpha) {
            let first = rfr_trace_with_alpha_candidate(origin, direction, 0.01, 16.0, mask, ordinals[lane], false, false, false, lane, vec3u(0u));
            let next_hit = rfr_trace_with_alpha_candidate(origin, direction, 0.01, 16.0, mask, ordinals[lane], false, false, false, lane, first.key);
            let blocker = rfr_trace_with_alpha_candidate(origin, direction, 0.01, 16.0, mask, ordinals[lane], false, true, false, lane, vec3u(0u));
            candidates[lane * 4u] = vec4u(first.key, first.status);
            candidates[lane * 4u + 1u] = vec4u(next_hit.key, next_hit.status);
            candidates[lane * 4u + 2u] = vec4u(first.directoryBase, first.leafRow, first.originalAndLocal, blocker.status);
            candidates[lane * 4u + 3u] = vec4u(bitcast<vec2u>(first.barycentric), next_hit.originalAndLocal, blocker.key.z);
          }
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
          let mask4 = records[base + 1u];
          let mask4Valid = mask4.y == ${transparentOrdinal}u && mask4.z == ${triBase - 1}u && bitcast<f32>(mask4.x) == 2.0;
          results[lane * 2u + 1u] = vec4u(select(0u, 1u, hit.valid), pack2x16unorm(hit.baryUV), select(0u, 1u, rejected.valid),
            select(0u, 1u, mask4Valid));
        }`), entryPoint: "main"
    } });
    const group = (pipe, index, buffers) => device.createBindGroup({ layout: pipe.getBindGroupLayout(index),
      entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) });
    const ownerIo = group(owner, 0, [args, records, candidates]);
    const consumerIo = group(consumer, 0, [records, output]);
    const nodeBuffer = make(nodeWords.byteLength, storage, nodeWords);
    const leafBuffer = make(leaves.byteLength, storage, leaves);
    const metaBuffer = make(meta.byteLength, storage, meta);
    // Isolate the alpha-resume geometry from the deliberately separate
    // transparent-mask witness at the same depth. The production trace now
    // correctly uses ALL physical interfaces, including transparent.
    const resumeMeta=meta.slice();
    resumeMeta[instances+transparentOrdinal*44+2]=0;
    resumeMeta[3*8+7]=0;
    const resumeMetaBuffer=make(resumeMeta.byteLength,storage,resumeMeta);
    const alphaResume = await checkGlassAlphaResume(device, make, (format, usage) => {
      const texture = device.createTexture({ size: [1, 1], format, usage });
      resources.push(texture);
      return texture;
    }, compile, [nodeBuffer, leafBuffer, triangles, resumeMetaBuffer, make(80, GPUBufferUsage.UNIFORM, config(8, 65536, 0))]);
    const summary = [];
    for (const [steps, ommLength, coincident] of [[8, ommWords.length, false], [1, ommWords.length, false],
      [8, 0, false], [8, 0, true]]) {
      if (coincident) {
        device.queue.writeBuffer(triangles, 29 * 4, Int32Array.of(-1, -1, 2, 1, -1, 2, -1, 1, 2));
      }
      const cfg = config(steps, steps === 1 ? 65535 : 65536, ommLength);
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
      encoder.copyBufferToBuffer(candidates, 0, read, cases * 32, cases * 64);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(read.getMappedRange()).slice();
      read.unmap();
      if (words[7] !== 1) throw new Error(`mask=4 must bypass alpha candidates (steps=${steps}, ommLength=${ommLength})`);
      for (let index = 0; index < cases; index++) {
        const alpha = index >= 9;
        const expectedHit = index < ordinals.length && (steps === 8 || (steps === 1 && index < 4) || (steps !== 1 && index > 0 && index < 4));
        const alphaHit = alpha && ommLength !== 0 && index === 10;
        const alphaThrough = alpha && ommLength !== 0 && (index === 9 || index === 13);
        const expectedKind = expectedHit || alphaHit || alphaThrough ? 0 : index === 5 ? 0xfffffffe : 0xfffffffc;
        const [kind, ordinal, triangle, distanceBits, valid, bary, invalid] = words.slice(index * 8, index * 8 + 7);
        const expectedTri = index === 0 ? triBase : triBase - 1;
        const expectedDistance = index === 0 && !coincident ? 3 : 2;
        if (kind !== expectedKind || valid !== Number(expectedHit || alphaHit || alphaThrough) || invalid !== 0 ||
            (alphaHit && (ordinal !== alphaOrdinal || triangle !== triBase - 1)) ||
            (alphaThrough && (ordinal !== alphaOrdinal || triangle !== triBase)) ||
            (expectedHit && (ordinal !== ordinals[index] || triangle !== expectedTri ||
              new Float32Array(Uint32Array.of(distanceBits).buffer)[0] !== expectedDistance || bary !== 0x40004000))) {
          throw new Error(`steps=${steps}, index=${index}, record=${words.slice(index * 8, index * 8 + 8)}`);
        }
        if (alpha) {
          const [t, ord, tri, status, nextT, nextOrd, nextTri, nextStatus, dir, row, originalLocal,
            anyStatus, baryU, baryV, nextOriginalLocal, anyTri] = words.slice(cases * 8 + index * 16, cases * 8 + (index + 1) * 16);
          const firstIsNear = !alphaThrough;
          const expectedStatus = alphaThrough || alphaHit ? 0 : 1;
          const expectedNearT = 0x40000000;
          const expectedFarT = coincident ? expectedNearT : 0x40400000;
          const expectedFarStatus = ommLength === 0 ? 1 : 0;
          const expectedBaryU = new Uint32Array(Float32Array.of(0.125 * (index % 9) + 0.03125).buffer)[0];
          if (status !== expectedStatus || ord !== alphaOrdinal || dir !== 128 || row !== 17 ||
              t !== (firstIsNear ? expectedNearT : expectedFarT) || tri !== (firstIsNear ? triBase - 1 : triBase) ||
              originalLocal !== (firstIsNear ? 14 : 143) || baryU !== expectedBaryU || baryV !== 0x3d800000 ||
              nextStatus !== (firstIsNear ? expectedFarStatus : 3) ||
              (firstIsNear && (nextT !== expectedFarT || nextOrd !== alphaOrdinal || nextTri !== triBase ||
                nextOriginalLocal !== 143)) ||
              anyStatus !== expectedFarStatus || anyTri !== (ommLength === 0 || alphaHit ? triBase - 1 : triBase)) {
            throw new Error(`coincident=${coincident}, ommLength=${ommLength}, index=${index}, alpha records=${words.slice(cases * 8 + index * 16, cases * 8 + (index + 1) * 16)}`);
          }
        }
      }
      summary.push({ steps, ommLength, coincident, cases, alphaCandidates: 5, states: Array.from({ length: cases }, (_, index) => words[index * 8]) });
    }
    return { ordinals, triangleBase: triBase, bytesPerRecord: GLASS_TRACE_RECORD_BYTES, alphaResume, summary };
  } finally {
    for (const resource of resources) resource.destroy();
  }
}
