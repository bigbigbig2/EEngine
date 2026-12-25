import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_STRIDE, packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES, GI_SCENE_HIT_RAY_CONTEXT_WORDS } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { cookGiB1Panel } from "./gi-b1-exact-leaf-gpu.mjs";

const rays = [
  { origin: [0, 0.5, 0.25], direction: [1, 0, 0], limit: 5, status: 1, ordinal: 1, distance: 2, material: 31 },
  { origin: [0, -0.5, 0.25], direction: [1, 0, 0], limit: 5, status: 1, ordinal: 0, distance: 4, material: 47 },
  { origin: [0, 3, 0.25], direction: [1, 0, 0], limit: 5, status: 0, distance: 5 },
  { origin: [0, 0.5, 0.25], direction: [1, 0, 0], near: 2.001, limit: 5, status: 1, ordinal: 0, distance: 4, material: 47 },
  { origin: [5, 0.5, 0.25], direction: [-1, 0, 0], limit: 5, status: 1, ordinal: 0, distance: 1, material: 47 },
  { origin: [0, 0.5, 0.25], direction: [1, 0, 0], limit: 1, status: 0, distance: 1 },
];

export async function runGiB1SceneQueryWideGpu(device) {
  return runGiB1SceneQueryGpu(device, true);
}

export async function runGiB1SceneQueryGpu(device, wide = false, auditRayContext = false) {
  const auditRays = [];
  if (auditRayContext) {
    const target = [2, 0.5, 0.25];
    for (const raw of [[1,.1,.2], [-1,.15,-.1]]) {
      const direction = raw.map(v => v / Math.hypot(...raw));
      const distance = 1;
      auditRays.push({ origin: target.map((v,i)=>v-distance*direction[i]), direction, limit:3, status:1, ordinal:1, distance, material:31 });
    }
  }
  const allRays = auditRayContext ? [...rays,...auditRays] : rays;
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 1024 * 1024,
    residency: { configuredCapacityBytes: 4 * 1024 * 1024 },
  });
  const allocations = [];
  const leases = [];
  const queries = [];
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const buffer = (label, size, usage, data) => {
    const value = device.createBuffer({ label, size, usage });
    allocations.push(value);
    if (data) device.queue.writeBuffer(value, 0, data);
    return value;
  };
  try {
    for (let index = 0; index < 2; index++) {
      const cooked = await cookGiB1Panel(index);
      const product = await products.load({ descriptor: cooked.product, readPage: cooked.readPage.bind(cooked), release: cooked.release.bind(cooked) });
      leases.push(product.residency.retainQueryGeometry(undefined, 4096));
    }
    assert.notEqual(leases[0].productTableSlot, leases[1].productTableSlot);
    const sourceBytes = new Uint8Array(2 * GPU_INSTANCE_RECORD_STRIDE);
    for (const [ordinal, lease] of leases.entries()) {
      const far = ordinal === 0;
      const model = new Float32Array([2, 0, 0, 0, 0, far ? -3 : 2, 0, 0, 0, 0, 0.5, 0, far ? 4 : 2, far ? 1 : 0, 0, 1]);
      sourceBytes.set(packGpuInstanceRecord({
        geometryRecordIndex: lease.assetReferenceBegin,
        geometryGeneration: lease.productGeneration,
        productTableSlot: lease.productTableSlot,
        instanceLifetimeGeneration: 5,
        materialHandle: far ? 47 : 31,
        flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry | (far ? 0 : GPU_INSTANCE_FLAGS.AlphaTested),
        debugId: ordinal + 1,
        boundsSphere: [0, 0.5, 0.5, 1], boundsMin: [0, 0, 0], boundsMax: [0, 1, 1],
        currentObjectToWorld: model, previousObjectToWorld: model,
      }), ordinal * GPU_INSTANCE_RECORD_STRIDE);
    }
    const source = {
      sourceSnapshot: buffer("cooked instance records", sourceBytes.byteLength, storage, sourceBytes), count: 2,
      records: buffer("affines", 256, storage), bounds: buffer("world bounds", 64, storage),
    };
    const identity = buffer("lineage", 32, storage, Uint32Array.of(1, 5, 0, 1, 2, 5, 0, 1));
    const transformPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: {
      module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }), entryPoint: "main",
    } });
    const transformGroup = device.createBindGroup({ layout: transformPipeline.getBindGroupLayout(0), entries:
      [source.sourceSnapshot, identity, source.records, source.bounds].map((value, binding) => ({ binding, resource: { buffer: value } })) });
    for (const selection of [leases, leases.slice(0, 1), leases.slice(1)]) {
      queries.push(await GiSceneQuery.create(device, source, selection, 4096, undefined, undefined, true, wide));
    }
    const inputs = new Float32Array(allRays.length * GI_SCENE_RAY_BYTES / 4);
    for (const [index, ray] of allRays.entries()) {
      const at = index * GI_SCENE_RAY_BYTES / 4;
      inputs.set([...ray.origin, ray.near ?? 0, ...ray.direction, ray.limit], at);
      if (auditRayContext) { new Uint32Array(inputs.buffer)[at+9] = 1; inputs[at+10] = .01; }
    }
    const requests = buffer("requests", inputs.byteLength, storage, inputs);
    const bytes = allRays.length * GI_SCENE_HIT_BYTES;
    const output = buffer("hits", bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const readback = buffer("hits readback", bytes * queries.length, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    try {
      const pass = command.gpu_encoder.beginComputePass();
      pass.setPipeline(transformPipeline);
      pass.setBindGroup(0, transformGroup);
      pass.dispatchWorkgroups(1);
      pass.end();
      for (const [index, query] of queries.entries()) {
        query.encode(command, requests, output, allRays.length);
        command.copyBufferToBuffer(output, 0, readback, index * bytes, bytes);
      }
      command.finish();
      await command.gpuDone;
    } finally {
      if (!command.closed) command.abort();
    }
    await readback.mapAsync(GPUMapMode.READ);
    const data = readback.getMappedRange();
    const words = new Uint32Array(data);
    const floats = new Float32Array(data);
    const rayContext = [];
    for (const [index, ray] of allRays.entries()) {
      const at = index * GI_SCENE_HIT_BYTES / 4;
      assert.equal(words[at], ray.status, `ray ${index} status`);
      assert.ok(Math.abs(floats[at + 8] - ray.distance) < 1e-5, `ray ${index} distance`);
      if (ray.status === 1) {
        assert.equal(words[at + 1], ray.ordinal);
        assert.equal(words[at + 2], ray.material);
        assert.equal(words[at + 4], leases[ray.ordinal].productTableSlot);
        assert.equal(words[at + 5], leases[ray.ordinal].productGeneration);
        if(auditRayContext){
          const w=GI_SCENE_HIT_RAY_CONTEXT_WORDS;
          assert.equal(floats[at+w.valid],1,'real resolved attributes');
          const outgoing=[floats[at+w.outgoingX],floats[at+w.outgoingY],floats[at+w.outgoingZ]];
          const front=floats[at+w.front]===1;
          const n=Array.from(floats.slice(at+w.geometric,at+w.geometric+3)).map(x=>front?x:-x);
          const authored=ray.ordinal===1?[-1,0,0]:[1,0,0];
          const expectedFront=authored[0]*ray.direction[0]<0;
          assert.equal(front,expectedFront,'original winding with mirrored instance');
          assert.ok(n.every((x,k)=>Math.abs(x-authored[k])<1e-5),'authored normal');
          assert.ok(outgoing.every((x,k)=>Math.abs(x+ray.direction[k])<1e-5),'actual outgoing ray not camera');
          rayContext.push({ray:index,ordinal:ray.ordinal,incoming:ray.direction,outgoing,front,authoredNormal:n});
        }
      }
    }
    const absentNear = bytes / 4;
    assert.equal(words[absentNear], 2);
    assert.equal(words[absentNear + 19], 1);
    assert.ok(Math.abs(floats[absentNear + 8] - 2) < 1e-5);
    const absentFar = 2 * bytes / 4;
    assert.equal(words[absentFar], 1);
    assert.equal(words[absentFar + 2], 31);
    readback.unmap();
    return { rays: allRays.length, ...(auditRayContext?{rayContext,stride:GI_SCENE_HIT_BYTES}:{}), products: leases.length, missingNear: "unknown", missingFar: "nearest-hit" };
  } finally {
    await device.queue.onSubmittedWorkDone();
    await Promise.all(queries.map((query) => query.retire()));
    for (const lease of leases) lease.release();
    for (const value of allocations) value.destroy();
    products.destroy();
    graphics.destroy();
  }
}

export async function runGiB1RayContextGpu(device){return runGiB1SceneQueryGpu(device,false,true);}
export async function runGiB1RayContextWideGpu(device){return runGiB1SceneQueryGpu(device,true,true);}
