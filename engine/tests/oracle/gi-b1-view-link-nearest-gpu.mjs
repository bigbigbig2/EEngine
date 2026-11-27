import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { GPU_INSTANCE_FLAGS, GPU_INSTANCE_RECORD_STRIDE, packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES, GI_SCENE_RAY_WGSL } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { GI_VIEW_LINK_WGSL } from "../../.test-dist/shaders/gi/gi_view_gather.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { cookGiB1Panel } from "./gi-b1-exact-leaf-gpu.mjs";

// View link verdict through the production any-opaque segment and verdict helpers.
// Instance 0 is the receiver's own surface: an oblique panel whose world box contains the
// probe, so the top-level walk enters it first. It crosses every segment at x = 0.99, inside
// the endpoint tolerance band [far - 2 offset, far]. Instance 1 is a nearer opaque blocker at
// x = 0.5 covering z in [0, 0.5].
const OWN_SURFACE = new Float32Array([0.5, -1, 0, 0, 2, 1, 0, 0, 0, 0, 1, 0, -1, -0.745, 0, 1]);
const BLOCKER = new Float32Array([2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.5, 0, 0.5, 0, 0, 1]);
const VERDICT = { clear: 0, blocked: 1, unknown: 2 };

const segments = [
  // Defect trigger: the own-surface band hit is found before the nearer blocker.
  { name: "blocker before own surface", probe: [0, 0.25, 0.25], endpoint: [1, 0.25, 0.25], offset: 0.01, expect: [VERDICT.blocked, VERDICT.unknown] },
  // Control: only the own surface inside the band, the segment is clear.
  { name: "own surface only", probe: [0, 0.25, 0.75], endpoint: [1, 0.25, 0.75], offset: 0.01, expect: [VERDICT.clear] },
  // Control: the own surface lies past the endpoint, the blocker alone decides.
  { name: "blocker, own surface past endpoint", probe: [0, 0.25, 0.25], endpoint: [0.9, 0.25, 0.25], offset: 0.01, expect: [VERDICT.blocked] },
];

const linkWgsl = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_VIEW_LINK_WGSL}

// Segment input: probe.xyz + offset, endpoint.xyz + 0.
@group(0) @binding(0) var<storage, read> segments: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> rays: array<GiSceneRay>;
@group(0) @binding(2) var<storage, read> hits: array<GiSceneHit>;
@group(0) @binding(3) var<storage, read_write> verdicts: array<u32>;

@compute @workgroup_size(32)
fn build(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&rays) {
    return;
  }
  let probe = segments[id.x * 2u];
  let endpoint = segments[id.x * 2u + 1u];
  rays[id.x] = gi_view_link_ray(probe.xyz, endpoint.xyz, probe.w, 0u);
}

@compute @workgroup_size(32)
fn verdict(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&verdicts) {
    return;
  }
  verdicts[id.x] = gi_view_link_status(hits[id.x]);
}
`;

export async function runGiB1ViewLinkNearestGpu(device) {
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device, {
    metadataBytes: 1024 * 1024,
    residency: { configuredCapacityBytes: 4 * 1024 * 1024 },
  });
  const allocations = [];
  const leases = [];
  let query;
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const buffer = (label, size, usage, data) => {
    const value = device.createBuffer({ label, size, usage });
    allocations.push(value);
    if (data) {
      device.queue.writeBuffer(value, 0, data);
    }
    return value;
  };
  try {
    for (let index = 0; index < 2; index++) {
      const cooked = await cookGiB1Panel(index);
      const product = await products.load({ descriptor: cooked.product, readPage: cooked.readPage.bind(cooked), release: cooked.release.bind(cooked) });
      leases.push(product.residency.retainQueryGeometry(undefined, 4096));
    }
    const sourceBytes = new Uint8Array(2 * GPU_INSTANCE_RECORD_STRIDE);
    for (const [ordinal, lease] of leases.entries()) {
      const model = ordinal === 0 ? OWN_SURFACE : BLOCKER;
      sourceBytes.set(packGpuInstanceRecord({
        geometryRecordIndex: lease.assetReferenceBegin,
        geometryGeneration: lease.productGeneration,
        productTableSlot: lease.productTableSlot,
        instanceLifetimeGeneration: 5,
        materialHandle: 31 + ordinal,
        flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry,
        debugId: ordinal + 1,
        boundsSphere: [0, 0.5, 0.5, 1],
        boundsMin: [0, 0, 0],
        boundsMax: [0, 1, 1],
        currentObjectToWorld: model,
        previousObjectToWorld: model,
      }), ordinal * GPU_INSTANCE_RECORD_STRIDE);
    }
    const source = {
      sourceSnapshot: buffer("link instance records", sourceBytes.byteLength, storage, sourceBytes),
      count: 2,
      records: buffer("link affines", 256, storage),
      bounds: buffer("link world bounds", 64, storage),
    };
    const lineage = buffer("link lineage", 32, storage, Uint32Array.of(1, 5, 0, 1, 2, 5, 0, 1));
    const transformPipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }), entryPoint: "main" },
    });
    const transformGroup = device.createBindGroup({
      layout: transformPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: source.sourceSnapshot } },
        { binding: 1, resource: { buffer: lineage } },
        { binding: 2, resource: { buffer: source.records } },
        { binding: 3, resource: { buffer: source.bounds } },
      ],
    });
    query = await GiSceneQuery.create(device, source, leases, 4096, undefined, undefined, true, false);

    const module = device.createShaderModule({ code: linkWgsl });
    const information = await module.getCompilationInfo();
    assert.deepEqual(information.messages.filter((message) => message.type === "error").map((message) => message.message), []);
    const buildPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "build" } });
    const verdictPipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "verdict" } });

    const count = segments.length;
    const inputs = new Float32Array(count * 8);
    for (const [index, segment] of segments.entries()) {
      inputs.set([...segment.probe, segment.offset, ...segment.endpoint, 0], index * 8);
    }
    const segmentBuffer = buffer("link segments", inputs.byteLength, storage, inputs);
    const rays = buffer("link rays", count * GI_SCENE_RAY_BYTES, GPUBufferUsage.STORAGE);
    const hits = buffer("link hits", count * GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const verdicts = buffer("link verdicts", count * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const hitsAt = Math.ceil(count * 4 / 256) * 256;
    const readback = buffer("link readback", hitsAt + count * GI_SCENE_HIT_BYTES, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const buildGroup = device.createBindGroup({
      layout: buildPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: segmentBuffer } },
        { binding: 1, resource: { buffer: rays } },
      ],
    });
    const verdictGroup = device.createBindGroup({
      layout: verdictPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 2, resource: { buffer: hits } },
        { binding: 3, resource: { buffer: verdicts } },
      ],
    });

    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    try {
      const transformPass = command.gpu_encoder.beginComputePass();
      transformPass.setPipeline(transformPipeline);
      transformPass.setBindGroup(0, transformGroup);
      transformPass.dispatchWorkgroups(1);
      transformPass.end();

      const buildPass = command.gpu_encoder.beginComputePass();
      buildPass.setPipeline(buildPipeline);
      buildPass.setBindGroup(0, buildGroup);
      buildPass.dispatchWorkgroups(1);
      buildPass.end();

      query.encode(command, rays, hits, count);

      const verdictPass = command.gpu_encoder.beginComputePass();
      verdictPass.setPipeline(verdictPipeline);
      verdictPass.setBindGroup(0, verdictGroup);
      verdictPass.dispatchWorkgroups(1);
      verdictPass.end();

      command.copyBufferToBuffer(verdicts, 0, readback, 0, count * 4);
      command.copyBufferToBuffer(hits, 0, readback, hitsAt, count * GI_SCENE_HIT_BYTES);
      command.finish();
      await command.gpuDone;
    } finally {
      if (!command.closed) {
        command.abort();
      }
    }
    await readback.mapAsync(GPUMapMode.READ);
    const data = readback.getMappedRange();
    const words = new Uint32Array(data);
    const floats = new Float32Array(data);
    const results = segments.map((segment, index) => {
      const at = (hitsAt + index * GI_SCENE_HIT_BYTES) / 4;
      return {
        name: segment.name,
        verdict: words[index],
        hitStatus: words[at],
        hitOrdinal: words[at + 1],
        hitDistance: Number(floats[at + 8].toFixed(5)),
      };
    });
    readback.unmap();
    for (const [index, segment] of segments.entries()) {
      const result = results[index];
      assert.ok(segment.expect.includes(result.verdict),
        `${segment.name}: verdict ${result.verdict}, expected ${segment.expect.join("|")} (hit ${result.hitStatus} ordinal ${result.hitOrdinal} t ${result.hitDistance})`);
    }
    return { segments: results };
  } finally {
    await device.queue.onSubmittedWorkDone();
    if (query !== undefined) {
      await query.retire();
    }
    for (const lease of leases) {
      lease.release();
    }
    for (const value of allocations) {
      value.destroy();
    }
    products.destroy();
    graphics.destroy();
  }
}
