import { NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL } from "../../.test-dist/shaders/native/native_temporal_seed.js";
import {
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SEED_FORMAT,
  NATIVE_TEMPORAL_SKY_SENTINEL,
  packNativeTemporalSeedView
} from "../../.test-dist/gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { nativeSurfaceTemporalMask } from "../../.test-dist/render/temporal/NativeTemporalMath.js";

export async function runNativeTemporalIdentityGpuOracle(device) {
  // Verify lossless r32uint identity + per-instance revision factorization:
  // slots > 4094, materials > 63, full 32-bit geo_sig/mat_sig diffs, and sky sentinel.
  const revCap = 4096;
  const currentIds = [4096, 2, 3, 4, 5, 6, 7, NATIVE_TEMPORAL_SKY_SENTINEL];
  const previousIds = [2, 2, 3, 4, 5, 6, 7, NATIVE_TEMPORAL_SKY_SENTINEL];
  const currRevs = new Uint32Array(revCap * 4);
  const prevRevs = new Uint32Array(revCap * 4);
  const setRev = (arr, id, geoSig, matSig, matSlotPlus1, flags = 1) => {
    const slot = id - 1;
    arr.set([geoSig >>> 0, matSig >>> 0, matSlotPlus1 >>> 0, flags >>> 0], slot * 4);
  };
  // Lane 0: instance id changed (4096 vs 2, > 4094!)
  setRev(currRevs, 4096, 257, 65, 65, 1);
  setRev(prevRevs, 2, 257, 65, 65, 1);
  // Lane 1: identical instance & revisions (matSlot > 63) -> valid
  setRev(currRevs, 2, 257, 65, 65, 1);
  // Lane 2: geo_sig changed (0 vs 257) -> disoccluded
  setRev(currRevs, 3, 0, 65, 65, 1);
  setRev(prevRevs, 3, 257, 65, 65, 1);
  // Lane 3: mat_sig changed (0 vs 65) -> disoccluded
  setRev(currRevs, 4, 257, 0, 65, 1);
  setRev(prevRevs, 4, 257, 65, 65, 1);
  // Lane 4: mat_slot changed (2 vs 65) -> disoccluded
  setRev(currRevs, 5, 257, 65, 2, 1);
  setRev(prevRevs, 5, 257, 65, 65, 1);
  // Lane 5: 32-bit high-bit signature diff (0xffffffff vs 0xfffffffe) -> disoccluded
  setRev(currRevs, 6, 0xffffffff, 0x87654321, 0x12345678, 1);
  setRev(prevRevs, 6, 0xfffffffe, 0x87654321, 0x12345678, 1);
  // Lane 6: identical instance & revisions -> valid
  setRev(currRevs, 7, 257, 65, 65, 1);
  setRev(prevRevs, 7, 257, 65, 65, 1);

  const expand = (id, revArr) => {
    if (id === NATIVE_TEMPORAL_SKY_SENTINEL) return [id, 0, 0, 0];
    const base = (id - 1) * 4;
    return [id, revArr[base], revArr[base + 1], revArr[base + 2]];
  };

  const resources = [];
  const texture = (format, extraUsage = 0) => {
    const value = device.createTexture({
      label: `Temporal identity/${format}`,
      size: [8, 1],
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.COPY_SRC |
        extraUsage
    });
    resources.push(value);
    return value;
  };
  const buffer = (data, usage) => {
    const value = device.createBuffer({ size: data.byteLength, usage, mappedAtCreation: true });
    new Uint8Array(value.getMappedRange()).set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    value.unmap();
    resources.push(value);
    return value;
  };
  const seed = texture(NATIVE_TEMPORAL_SEED_FORMAT);
  const response = texture("rgba8unorm");
  const identity = texture(NATIVE_TEMPORAL_IDENTITY_FORMAT);
  const prior = texture(NATIVE_TEMPORAL_IDENTITY_FORMAT);
  const mask = texture("rgba8unorm", GPUTextureUsage.STORAGE_BINDING);
  const depth = texture("depth32float", GPUTextureUsage.RENDER_ATTACHMENT);

  device.queue.writeTexture({ texture: identity }, new Uint32Array(currentIds), { bytesPerRow: 32 }, [8, 1]);
  device.queue.writeTexture({ texture: prior }, new Uint32Array(previousIds), { bytesPerRow: 32 }, [8, 1]);
  // Response: reactive=0, motionValid=255, coverage=0, flags=0
  const responseBytes = new Uint8Array(8 * 4);
  for (let i = 0; i < 8; i++) {
    responseBytes[i * 4 + 1] = 255;
  }
  device.queue.writeTexture({ texture: response }, responseBytes, { bytesPerRow: 32 }, [8, 1]);

  // Real WebGPU reverse-Z infinite-far perspective projection (near = 0.1, fov = 90 deg).
  const proj = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 0, -1,
    0, 0, 0.1, 0
  ];
  const invProj = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 0, 10,
    0, 0, -1, 0
  ];
  const viewMat = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1
  ];
  const invViewMat = [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1
  ];
  const view = buffer(
    packNativeTemporalSeedView(8, 1, true, [invProj, invViewMat, viewMat, proj], {
      hasDynamicVelocity: false,
      currRevBase: 0,
      prevRevBase: revCap,
      revCapacity: revCap
    }),
    GPUBufferUsage.UNIFORM
  );
  const combinedRevs = new Uint32Array(revCap * 8);
  combinedRevs.set(currRevs, 0);
  combinedRevs.set(prevRevs, revCap * 4);
  const instanceRevs = buffer(combinedRevs, GPUBufferUsage.STORAGE);
  const sourceInstances = buffer(new Uint8Array(GPU_INSTANCE_RECORD_STRIDE), GPUBufferUsage.STORAGE);

  const classifier = device.createShaderModule({
    label: "Temporal identity/production classifier",
    code: NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL
  });
  const staging = device.createBuffer({
    size: 512,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  resources.push(staging);
  try {
    const errors = (await classifier.getCompilationInfo()).messages.filter((m) => m.type === "error");
    if (errors.length) throw new Error(JSON.stringify(errors));
    const classify = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: classifier, entryPoint: "main" }
    });
    const classifyGroup = device.createBindGroup({
      layout: classify.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: seed.createView() },
        { binding: 1, resource: response.createView() },
        { binding: 2, resource: identity.createView() },
        { binding: 3, resource: prior.createView() },
        { binding: 4, resource: mask.createView() },
        { binding: 5, resource: depth.createView() },
        { binding: 6, resource: { buffer: view } },
        { binding: 7, resource: { buffer: instanceRevs } },
        { binding: 8, resource: { buffer: sourceInstances } }
      ]
    });
    const encoder = device.createCommandEncoder();
    const clearDepth = encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depth.createView(),
        depthClearValue: 0.5,
        depthLoadOp: "clear",
        depthStoreOp: "store"
      }
    });
    clearDepth.end();
    const pass = encoder.beginComputePass();
    pass.setPipeline(classify);
    pass.setBindGroup(0, classifyGroup);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyTextureToBuffer({ texture: identity }, { buffer: staging, bytesPerRow: 256 }, [8, 1]);
    encoder.copyTextureToBuffer({ texture: mask }, { buffer: staging, offset: 256, bytesPerRow: 256 }, [8, 1]);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const mapped = staging.getMappedRange();
    const words = new Uint32Array(mapped, 0, 8);
    const bytes = new Uint8Array(mapped, 256, 32);
    if (words.some((value, i) => value !== currentIds[i])) {
      throw new Error("Temporal identity r32uint mismatch");
    }
    for (let i = 0; i < currentIds.length; i++) {
      const expected = nativeSurfaceTemporalMask(
        expand(currentIds[i], currRevs),
        expand(previousIds[i], prevRevs),
        true,
        true,
        0,
        0
      ).map((value) => Math.round(value * 255));
      if (expected.some((value, channel) => value !== bytes[i * 4 + channel])) {
        throw new Error(
          `Temporal mask lane ${i} mismatch: actual=[${bytes[i * 4]},${bytes[i * 4 + 1]},${bytes[i * 4 + 2]},${bytes[i * 4 + 3]}] expected=[${expected}]`
        );
      }
    }
    staging.unmap();
    return {
      fullWords: true,
      instancesBeyond4094: true,
      materialsBeyond63: true,
      geometryAndMaterialSignatures: true,
      masks: currentIds.length
    };
  } finally {
    if (staging.mapState === "mapped") staging.unmap();
    resources.forEach((value) => value.destroy());
  }
}
