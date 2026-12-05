import { XE_GTAO_TEMPORAL_WGSL } from "../../.test-dist/shaders/xegtao/xegtao_temporal.js";
import { packXeGtaoPreparation } from "../../.test-dist/render/ao/XeGtaoPreparationAbi.js";
import { packNativeTemporalSeedView } from "../../.test-dist/gpu/FinalPixelAbi.js";
import { packGpuInstanceRecord } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { VIEW_GEOMETRY_CONTROL_BYTES, VIEW_CLUSTER_REF_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { encodeVisibilityKey } from "../../.test-dist/gpu/GpuVisibilityKeyAbi.js";
import { GPU_FRAME_INSTANCE_STRIDE } from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { VIEW_GEOMETRY_INSTANCES_WGSL } from "../../.test-dist/shaders/view_geometry_instances.js";
import { PACKED_CAMERA_TYPE } from "../../.test-dist/shaders/packed_camera.js";
import { encodeFloat16, decodeFloat16 } from "../../.test-dist/core/Float16.js";
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
export async function runXeGtaoTemporalGpu(device) {
  const resources = [],
    results = [];
  const tex = (name, format, data, bpp) => {
    const t = device.createTexture({
      label: name,
      size: [4, 4],
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC
    });
    resources.push(t);
    if (data) device.queue.writeTexture({ texture: t }, data, { bytesPerRow: 4 * bpp }, [4, 4]);
    return t;
  };
  const buffer = (name, data, usage = GPUBufferUsage.UNIFORM) => {
    const b = device.createBuffer({
      label: name,
      size: data.byteLength,
      usage: usage | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(b, 0, data);
    resources.push(b);
    return b;
  };
  const camera = new PerspectiveCamera({ aspect: 1, near: 0.1 });
  camera.update();
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const constants = buffer(
    "AO temporal fixture",
    packXeGtaoPreparation({
      width: 8,
      height: 8,
      projection: camera.projectionMatrix,
      radiusMeters: 1,
      metersPerWorldUnit: 1,
      noiseIndex: 1
    })
  );
  const viewBytes = new Uint8Array(144);
  const seedViewBytes = packNativeTemporalSeedView(8, 8, true, [
      camera.projectionMatrixInverse ?? camera.projection_matrix_inverse ?? identity,
      identity,
      identity,
      camera.projectionMatrix
  ]);
  // Use the analytical inverse infinite reverse-Z projection.
  const projection = camera.projectionMatrix,
    inverse = new Float32Array(16);
  inverse[0] = 1 / projection[0];
  inverse[5] = 1 / projection[5];
  inverse[11] = 1 / projection[14];
  inverse[14] = -1;
  new Float32Array(seedViewBytes.buffer).set(inverse, 0);
  new Uint32Array(viewBytes.buffer)[0] = 1;
  new Float32Array(viewBytes.buffer).set(inverse, 4);
  new Float32Array(viewBytes.buffer).set(identity, 20);
  const view = buffer("AO view", viewBytes);
  const seedView = buffer("shared Seed view", seedViewBytes);
  const scalar = new Uint16Array(16).fill(encodeFloat16(0.5));
  const signal = tex("current", "r16float", scalar, 2);
  const floatBits = (v) => {
    const f = new Float32Array([v]);
    return new Uint32Array(f.buffer)[0];
  };
  const packedNormal = (1024 | (1024 << 11)) >>> 0,
    worldNormal = (1024 | (1024 << 11) | (1023 << 22)) >>> 0;
  const guides = new Uint32Array(64),
    priorGuides = new Uint32Array(64),
    ids = new Uint32Array(64),
    old = new Uint16Array(64);
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < 4; x++) {
      const at = (y * 4 + x) * 4;
      guides.set([y * 2 * 8 + x * 2 + 1, floatBits(4), packedNormal, 511], at);
      priorGuides.set([y * 2 * 8 + x * 2, floatBits(4), worldNormal, 511], at);
      ids.set([1, 7, 3, 1], at);
      old.set([encodeFloat16(0.6), encodeFloat16(0.36), encodeFloat16(15), encodeFloat16(1)], at);
    }
  const guide = tex("guide", "rgba32uint", guides, 16),
    priorGuide = tex("prior guide", "rgba32uint", priorGuides, 16),
    priorIdentity = tex("prior identity", "rgba32uint", ids, 16),
    prior = tex("prior", "rgba16float", old, 8);
  const visibility = device.createTexture({
    size: [8, 8],
    format: "rg32uint",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  });
  resources.push(visibility);
  const visibilityWords = new Uint32Array(128);
  for (let index = 0; index < 64; index++) {
    visibilityWords.set(encodeVisibilityKey(0, 1, 0), index * 2);
  }
  device.queue.writeTexture({ texture: visibility }, visibilityWords, { bytesPerRow: 64 }, [8, 8]);
  const queueWords = new Uint32Array((VIEW_GEOMETRY_CONTROL_BYTES + VIEW_CLUSTER_REF_BYTES) / 4);
  queueWords.set([1, 0, 1]);
  const work = buffer("work", queueWords, GPUBufferUsage.STORAGE);
  const instanceBytes = packGpuInstanceRecord({
    geometryRecordIndex: 1,
    geometryGeneration: 3,
    instanceLifetimeGeneration: 7,
    materialHandle: 1,
    flags: 1,
    debugId: 0,
    boundsSphere: [0, 0, 0, 1],
    boundsMin: [-1, -1, -1],
    boundsMax: [1, 1, 1],
    currentObjectToWorld: identity,
    previousObjectToWorld: identity
  });
  const instances = buffer("instances", instanceBytes, GPUBufferUsage.STORAGE);
  const frameInstances = buffer("frame instances", new Uint8Array(GPU_FRAME_INSTANCE_STRIDE),
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const cameraData = new Float32Array(PACKED_CAMERA_TYPE.size / 4);
  cameraData.set(identity, 96);
  const instanceCamera = buffer("instance camera", cameraData);
  const instanceSettings = buffer("instance settings", new Uint32Array([1, 1, 0, 0]));
  const instanceSlots = buffer("instance slots", new Uint32Array([1, 0]), GPUBufferUsage.STORAGE);
  const instancePipeline = await device.createComputePipelineAsync({ layout: "auto",
    compute: { module: device.createShaderModule({ code: VIEW_GEOMETRY_INSTANCES_WGSL }), entryPoint: "main" } });
  const instanceGroup = device.createBindGroup({ layout: instancePipeline.getBindGroupLayout(0),
    entries: [instanceCamera, instanceSettings, instances, instanceSlots, frameInstances].map((value, binding) =>
      ({ binding, resource: { buffer: value } })) });
  const output = tex("output", "rgba16float", null, 8),
    outputGuide = tex("output guide", "rgba32uint", null, 16),
    outputIdentity = tex("output identity", "rgba32uint", null, 16);
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module: device.createShaderModule({ code: XE_GTAO_TEMPORAL_WGSL }), entryPoint: "main" }
  });
  const bindings = [
    constants,
    signal,
    guide,
    prior,
    priorGuide,
    priorIdentity,
    visibility,
    work,
    frameInstances,
    view,
    output,
    outputGuide,
    outputIdentity,
    seedView
  ];
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: bindings.map((r, binding) => ({
      binding,
      resource: [0, 7, 8, 9, 13].includes(binding) ? { buffer: r } : r.createView()
    }))
  });
  const run = async (name) => {
    const read = device.createBuffer({
      size: 1024,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    resources.push(read);
    const command = device.createCommandEncoder();
    const prepare = command.beginComputePass();
    prepare.setPipeline(instancePipeline);
    prepare.setBindGroup(0, instanceGroup);
    prepare.dispatchWorkgroups(1);
    prepare.end();
    const pass = command.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(1);
    pass.end();
    command.copyTextureToBuffer({ texture: output }, { buffer: read, bytesPerRow: 256 }, [4, 4]);
    device.queue.submit([command.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const data = new Uint16Array(read.getMappedRange());
    const values = [];
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 4; x++)
        values.push(Array.from(data.slice(y * 128 + x * 4, y * 128 + x * 4 + 4), decodeFloat16));
    read.unmap();
    check(values.flat().every(Number.isFinite), name + " finite");
    results.push({ name, center: values[5] });
    return values[5];
  };
  try {
    const valid = await run("qualified-bilinear-and-clamp");
    check(valid[2] > 1 && valid[3] > 0.01, "qualified plane history accepted");
    check(valid[0] > 0.5 && valid[0] < 0.6, "history is bounded and accumulated");
    const broken = ids.slice();
    for (let i = 0; i < 16; i++) broken[i * 4 + 1] = 8;
    device.queue.writeTexture({ texture: priorIdentity }, broken, { bytesPerRow: 64 }, [4, 4]);
    let value = await run("instance-lifetime-reject");
    check(value[2] === 1 && value[0] === 0.5, "lifetime reuse cannot borrow history");
    device.queue.writeTexture({ texture: priorIdentity }, ids, { bytesPerRow: 64 }, [4, 4]);
    const far = priorGuides.slice();
    for (let i = 0; i < 16; i++) far[i * 4 + 1] = floatBits(8);
    device.queue.writeTexture({ texture: priorGuide }, far, { bytesPerRow: 64 }, [4, 4]);
    value = await run("disocclusion-depth-reject");
    check(value[2] === 1, "different surface plane rejected");
    device.queue.writeTexture({ texture: priorGuide }, priorGuides, { bytesPerRow: 64 }, [4, 4]);
    const flipped = priorGuides.slice();
    for (let i = 0; i < 16; i++) flipped[i * 4 + 2] = packedNormal;
    device.queue.writeTexture({ texture: priorGuide }, flipped, { bytesPerRow: 64 }, [4, 4]);
    value = await run("normal-reject");
    check(value[2] === 1, "opposite normal rejected");
    device.queue.writeTexture({ texture: priorGuide }, priorGuides, { bytesPerRow: 64 }, [4, 4]);
    const invalid = instanceBytes.slice();
    new DataView(invalid.buffer).setUint32(164, 32, true);
    device.queue.writeBuffer(instances, 0, invalid);
    value = await run("invalid-deformation-motion");
    check(value[2] === 1, "deformation without previous positions rejected");
    device.queue.writeBuffer(instances, 0, instanceBytes);
    const deforming = instanceBytes.slice();
    new DataView(deforming.buffer).setUint32(160, 1, true);
    device.queue.writeBuffer(instances, 0, deforming);
    value = await run("deforming-without-previous-vertices");
    check(value[2] === 1, "AO cannot use affine-only motion for deformed vertices");
    device.queue.writeBuffer(instances, 0, instanceBytes);
    const motion = instanceBytes.slice();
    new DataView(motion.buffer).setFloat32(140, 0.2, true);
    device.queue.writeBuffer(instances, 0, motion);
    value = await run("translated-instance-motion");
    check(value[2] > 1, "rigid motion reprojects actual prior surface");
    device.queue.writeBuffer(instances, 0, instanceBytes);
    for (const [name, previous] of [
      ["nonuniform-shear-motion", new Float32Array([2, 0, 0, 0, 0.3, 0.5, 0, 0, 0.2, 0.1, 1.5, 0, 0, 0, 2, 1])],
      ["mirrored-motion", new Float32Array([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])]
    ]) {
      const record = packGpuInstanceRecord({
        geometryRecordIndex: 1, geometryGeneration: 3, instanceLifetimeGeneration: 7,
        materialHandle: 1, flags: 1, debugId: 0, boundsSphere: [0, 0, 0, 1],
        boundsMin: [-1, -1, -1], boundsMax: [1, 1, 1],
        currentObjectToWorld: identity, previousObjectToWorld: previous
      });
      device.queue.writeBuffer(instances, 0, record);
      value = await run(name);
      check(value[2] > 1, name + " preserves the existing planar history contract");
    }
    device.queue.writeBuffer(instances, 0, instanceBytes);
    new Uint32Array(viewBytes.buffer)[0] = 0;
    device.queue.writeBuffer(view, 0, viewBytes);
    value = await run("reset-does-not-read-history");
    check(value[2] === 1 && value[0] === 0.5, "explicit reset neutralizes old role");
    return { ok: true, results };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const resource of resources) resource.destroy();
  }
}
