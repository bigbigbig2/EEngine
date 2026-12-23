import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
globalThis.GPUBufferUsage ??= Object.freeze({
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256
});
globalThis.GPUMapMode ??= Object.freeze({ READ: 1, WRITE: 2 });
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GPUStagingBufferAllocator } from "../../.test-dist/gpu/GPUStagingBufferAllocator.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
import { classifyGpuSubmitLabel, gpuQueueFacts } from "../../.test-dist/gpu/GpuQueueEvidence.js";
import { FrameCoordinator } from "../../.test-dist/render/FrameCoordinator.js";
import { OctahedralImpostorAtlas } from "../../.test-dist/render/foliage/OctahedralImpostorAtlas.js";
import { uploadPrebakedOctahedralImpostors } from "../../.test-dist/render/foliage/OctahedralImpostorBaker.js";
import { GpuRadiometryPass } from "../../.test-dist/render/temporal/GpuRadiometryPass.js";

function createMockWebGpuDevice(options = {}) {
  const { supportsBc7 = false, maxBufferSize = 256 * 1024 * 1024 } = options;
  const pendingFences = [];
  const submits = [];
  const bufferCopies = [];
  const textureCopies = [];
  const createdBuffers = [];
  const createdTextures = [];
  let mapAsyncCalls = 0;

  const device = {
    features: new Set(supportsBc7 ? ["texture-compression-bc", "core-features-and-limits"] : []),
    limits: {
      maxBufferSize,
      maxTextureDimension2D: 4096,
      maxTextureArrayLayers: 256,
      minUniformBufferOffsetAlignment: 256,
      maxStorageBuffersPerShaderStage: 8,
      maxComputeInvocationsPerWorkgroup: 256,
      maxComputeWorkgroupSizeX: 256,
      maxComputeWorkgroupSizeY: 256,
      maxComputeWorkgroupStorageSize: 16384
    },
    createBuffer(desc) {
      const data = new Uint8Array(desc.size);
      const buf = {
        ...desc,
        _data: data,
        destroys: 0,
        mapped: false,
        mapState: desc.mappedAtCreation ? "mapped" : "unmapped",
        getMappedRange() {
          return data.buffer;
        },
        unmap() {
          this.mapped = false;
          this.mapState = "unmapped";
        },
        async mapAsync() {
          mapAsyncCalls++;
          this.mapped = true;
          this.mapState = "mapped";
        },
        destroy() {
          this.destroys++;
        }
      };
      createdBuffers.push(buf);
      return buf;
    },
    createTexture(desc) {
      const tex = {
        ...desc,
        destroys: 0,
        createView(viewDesc = {}) {
          return { texture: tex, ...viewDesc };
        },
        destroy() {
          this.destroys++;
        }
      };
      createdTextures.push(tex);
      return tex;
    },
    createSampler(desc) {
      return { ...desc };
    },
    createShaderModule(desc) {
      return { ...desc };
    },
    createBindGroupLayout(desc) {
      return { ...desc };
    },
    createPipelineLayout(desc) {
      return { ...desc };
    },
    createComputePipeline(desc) {
      return {
        ...desc,
        getBindGroupLayout() {
          return { layoutOf: desc.label };
        }
      };
    },
    createBindGroup(desc) {
      return { ...desc };
    },
    createCommandEncoder(desc = {}) {
      const commands = [];
      return {
        label: desc.label ?? "",
        copyBufferToBuffer(src, srcOff, dst, dstOff, size) {
          const rec = { encoderLabel: desc.label ?? "", src, srcOff, dst, dstOff, size };
          commands.push({ kind: "copyBufferToBuffer", ...rec });
          bufferCopies.push(rec);
          if (src?._data && dst?._data) {
            const len = size ?? Math.min(src._data.byteLength - srcOff, dst._data.byteLength - dstOff);
            dst._data.set(src._data.subarray(srcOff, srcOff + len), dstOff);
          }
        },
        copyBufferToTexture(src, dst, size) {
          const rec = { encoderLabel: desc.label ?? "", src, dst, size };
          commands.push({ kind: "copyBufferToTexture", ...rec });
          textureCopies.push(rec);
        },
        copyTextureToTexture(src, dst, size) {
          commands.push({ kind: "copyTextureToTexture", src, dst, size });
        },
        clearBuffer(buf, offset, size) {
          commands.push({ kind: "clearBuffer", buf, offset, size });
        },
        beginComputePass(passDesc = {}) {
          return {
            label: passDesc.label ?? "",
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups() {},
            end() {}
          };
        },
        finish() {
          return { label: desc.label ?? "", commands };
        }
      };
    },
    queue: {
      writeBuffer(buffer, bufferOffset, data, dataOffset = 0, size) {
        if (!buffer?._data) return;
        const srcBytes =
          data instanceof ArrayBuffer
            ? new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset)
            : new Uint8Array(
                data.buffer,
                data.byteOffset + dataOffset * (data.BYTES_PER_ELEMENT ?? 1),
                size !== undefined
                  ? size * (data.BYTES_PER_ELEMENT ?? 1)
                  : data.byteLength - dataOffset * (data.BYTES_PER_ELEMENT ?? 1)
              );
        buffer._data.set(srcBytes, bufferOffset);
      },
      writeTexture() {
        throw new Error("Unexpected direct queue.writeTexture during staging-slice upload");
      },
      submit(cmdBuffers) {
        submits.push(cmdBuffers);
      },
      onSubmittedWorkDone() {
        return new Promise((resolve) => {
          pendingFences.push(resolve);
        });
      }
    }
  };

  const accounting = new ResourceAccounting();
  const staging = new GPUStagingBufferAllocator(device, accounting);
  const impostorAtlas = new OctahedralImpostorAtlas(device, accounting);
  const pendingUploads = [];
  const graphics = {
    device,
    resource_accounting: accounting,
    buffer_allocator_staging: staging,
    buffer_allocator_main: {
      release() {},
      releaseSubmitted() {},
      update() {},
      evidence() {
        return {
          allocatedBytes: 0,
          activeBytes: 0,
          pendingBytes: 0,
          cachedBytes: 0,
          reclaimableBytes: 0,
          activeCount: 0,
          pendingCount: 0,
          cachedCount: 0,
          creationCount: 0
        };
      }
    },
    impostorAtlas,
    can_encode_bc7_rgba: supportsBc7,
    enqueueFrameUpload(task) {
      pendingUploads.push(task);
    },
    encodeFrameMaintenance(command) {
      if (pendingUploads.length > 0) {
        const drained = pendingUploads.splice(0, pendingUploads.length);
        command.observeSubmission({
          submitted: () => {},
          aborted: () => {
            pendingUploads.unshift(...drained);
          },
          failed: () => {}
        });
        for (const task of drained) task(command);
      }
      impostorAtlas.prepareFrame(command);
    }
  };

  return {
    device,
    graphics,
    accounting,
    staging,
    impostorAtlas,
    pendingFences,
    submits,
    bufferCopies,
    textureCopies,
    createdBuffers,
    createdTextures,
    getMapAsyncCalls: () => mapAsyncCalls
  };
}

function makeSolidLayer(atlasSize, rgba) {
  const byteLen = atlasSize * atlasSize * 4;
  const makePlane = (r, g, b, a) => {
    const buf = new Uint8Array(byteLen);
    for (let i = 0; i < byteLen; i += 4) {
      buf[i + 0] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
      buf[i + 3] = a;
    }
    return buf;
  };
  return {
    center: [0, 2, 0],
    radius: 3,
    alphaCutoff: 0.45,
    subsurfaceColor: [0.3, 0.7, 0.2],
    subsurfaceWeight: 0.5,
    subsurfacePower: 8,
    subsurfaceThickness: 0.3,
    depthScale: 1.0,
    albedoAlphaMip0: makePlane(rgba[0], rgba[1], rgba[2], rgba[3]),
    normalDepthMip0: makePlane(128, 128, 255, 128),
    ormSssMip0: makePlane(255, 200, 0, 128),
    canopyVisMip0: makePlane(200, 180, 160, 255),
    canopyVolumeWords: new Uint32Array(2048).fill(0x3f800000)
  };
}

test("R1.10 submit owner labels for Impostor and Radiometry are explicitly classified", () => {
  assert.equal(classifyGpuSubmitLabel("OctahedralImpostorBaker/bake"), "tool");
  assert.equal(classifyGpuSubmitLabel("OctahedralImpostorBaker/upload-prebaked"), "tool");
  assert.equal(classifyGpuSubmitLabel("OctahedralImpostorBaker/readback"), "debug-readback");
  assert.equal(classifyGpuSubmitLabel("OctahedralImpostorAtlas/grow"), "tool");
  assert.equal(classifyGpuSubmitLabel("OctahedralImpostorAtlas/canopy-volume"), "tool");
  assert.equal(classifyGpuSubmitLabel("GpuRadiometryPass/read-diagnostics"), "debug-readback");
});

test("GPUCommandContext.allocateStagingSlice allocates disjoint aligned slices and retains behind fence", async () => {
  const { graphics, staging, pendingFences } = createMockWebGpuDevice();
  const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  const a = new Uint8Array(300).fill(0x11);
  const b = new Uint8Array(500).fill(0x22);
  const c = new Uint8Array(128).fill(0x33);
  const sA = cmd.allocateStagingSlice(a, 256, 4096);
  const sB = cmd.allocateStagingSlice(b, 256, 4096);
  const sC = cmd.allocateStagingSlice(c, 256, 4096);

  assert.equal(sA.buffer, sB.buffer);
  assert.equal(sB.buffer, sC.buffer);
  assert.equal(sA.offset, 0);
  assert.equal(sB.offset, 512);
  assert.equal(sC.offset, 1024);
  assert.equal(sA.buffer._data[sA.offset], 0x11);
  assert.equal(sB.buffer._data[sB.offset], 0x22);
  assert.equal(sC.buffer._data[sC.offset], 0x33);

  cmd.finish();
  // Staging buffer must stay pending until fence resolves.
  const second = staging.get(4096);
  assert.notEqual(second, sA.buffer, "staging buffer must not be recycled before fence settles");
  staging.release(second);

  pendingFences.shift()();
  await new Promise((r) => setImmediate(r));
  const reused = staging.get(4096);
  assert.equal(reused, sA.buffer, "staging buffer returns to pool after fence settles");
  staging.release(reused);
  staging.destroy();
});

test("in-frame atlas grow + multi-layer distinct-color BC7 upload uses 1 coordinator submit, independent staging slices, and delayed-fence retirement", async () => {
  const env = createMockWebGpuDevice({ supportsBc7: true });
  const coordinator = new FrameCoordinator(env.graphics);
  const gridSize = 4;
  const cellSize = 16;
  const atlasSize = gridSize * cellSize; // 64px

  // Frame 0: upload 4 initial layers inside the coordinator frame (fills initial capacity = 4).
  const frame0 = coordinator.beginFrame(0, "Renderer/visibility-frame");
  const initialLayers = [
    makeSolidLayer(atlasSize, [255, 0, 0, 255]),
    makeSolidLayer(atlasSize, [0, 255, 0, 255]),
    makeSolidLayer(atlasSize, [0, 0, 255, 255]),
    makeSolidLayer(atlasSize, [255, 255, 0, 255])
  ];
  const h0 = uploadPrebakedOctahedralImpostors(
    env.graphics,
    { gridSize, cellSize, layers: initialLayers },
    { command: frame0.command }
  );
  env.impostorAtlas.prepareFrame(frame0.command);
  coordinator.submitFrame(frame0);

  assert.equal(h0.length, 4);
  assert.equal(env.impostorAtlas.capacity, 4);
  assert.equal(env.submits.length, 1, "Frame 0 must execute in exactly 1 coordinator submit");
  assert.equal(gpuQueueFacts(env.device.queue).submitsByKind["render-frame"], 1);
  assert.equal(gpuQueueFacts(env.device.queue).submitsByKind.tool, 0);

  // Capture Frame 0's live backing textures and buffers before Frame 1 triggers growArrays(4 -> 8).
  const oldBacking = env.impostorAtlas.getBackingTextures();
  assert.ok(oldBacking);
  assert.equal(oldBacking.format, "bc7-rgba-unorm");
  const oldTexList = [
    oldBacking.albedoAlpha,
    oldBacking.normalDepth,
    oldBacking.ormSss,
    oldBacking.canopyVis
  ];
  const oldVoxelBuf = oldBacking.canopyVoxelStore;
  const copiesBeforeFrame1 = env.textureCopies.length;

  // Frame 1: while Frame 0's fence is STILL DELAYED (unresolved!), grow atlas 4 -> 8 and
  // upload 4 more distinct colors in the SAME visible coordinator frame!
  const frame1 = coordinator.beginFrame(1, "Renderer/visibility-frame");
  const growthColors = [
    [255, 0, 255, 255],
    [0, 255, 255, 255],
    [255, 128, 0, 255],
    [128, 0, 255, 255]
  ];
  const h1 = uploadPrebakedOctahedralImpostors(
    env.graphics,
    {
      gridSize,
      cellSize,
      layers: growthColors.map((rgba) => makeSolidLayer(atlasSize, rgba))
    },
    { command: frame1.command }
  );
  env.impostorAtlas.prepareFrame(frame1.command);
  coordinator.submitFrame(frame1);

  assert.equal(h1.length, 4);
  assert.equal(env.impostorAtlas.capacity, 8);
  assert.equal(env.impostorAtlas.layerCount, 8);
  assert.equal(env.submits.length, 2, "Frame 1 (grow + 4 BC7 layers) must add strictly 1 coordinator submit");
  assert.equal(gpuQueueFacts(env.device.queue).submitsByKind["render-frame"], 2);
  assert.equal(gpuQueueFacts(env.device.queue).submitsByKind.tool, 0);

  // Verify every layer's mip-0 albedo copy read from its OWN independent staging slice with exact RGBA bytes.
  const frame1AlbCopies = env.textureCopies
    .slice(copiesBeforeFrame1)
    .filter((c) => c.dst?.texture?.label === "OctahedralImpostorBaker/prebakedSrc0Alb");
  assert.equal(frame1AlbCopies.length, 4, "Each of the 4 BC7 layers must copy from its own staging slice");
  const seenOffsets = new Set();
  for (let i = 0; i < 4; i++) {
    const src = frame1AlbCopies[i].src;
    const key = `${src.buffer.size}:${src.offset}`;
    assert.equal(seenOffsets.has(key), false, `Layer ${i} staging slice offset must be disjoint`);
    seenOffsets.add(key);
    const bytes = src.buffer._data.subarray(src.offset, src.offset + 4);
    assert.deepEqual([...bytes], growthColors[i], `Layer ${i} staging slice must retain its exact RGBA color`);
  }

  // Delayed fence contract: neither fence0 nor fence1 has resolved yet -> all 7 old resources
  // (4 array textures + canopyVoxelStore + metaBuffer + grown canopyVolumeBuf) MUST stay alive!
  assert.equal(env.pendingFences.length, 2);
  assert.equal(env.impostorAtlas.retiringResourceCount, 7);
  for (const tex of oldTexList) {
    assert.equal(tex.destroys, 0, "old atlas texture must not be destroyed while fences are pending");
  }
  assert.equal(oldVoxelBuf.destroys, 0, "old canopyVoxelStore must not be destroyed while fences are pending");
  assert.ok(env.accounting.snapshot().retiredBytes > 0, "retiring bytes must be tracked until fence settles");

  // Resolve Frame 1's fence BEFORE Frame 0's delayed fence: old references must STILL stay alive for Frame 0!
  env.pendingFences[1]();
  await new Promise((r) => setImmediate(r));
  for (const tex of oldTexList) {
    assert.equal(tex.destroys, 0, "old atlas texture must wait for Frame 0's delayed fence too");
  }

  // Now resolve Frame 0's delayed fence -> all 6 old resources retire cleanly!
  env.pendingFences[0]();
  await new Promise((r) => setImmediate(r));
  for (const tex of oldTexList) {
    assert.equal(tex.destroys, 1, "old atlas texture must destroy once all fences settle");
  }
  assert.equal(oldVoxelBuf.destroys, 1);
  assert.equal(env.impostorAtlas.retiringResourceCount, 0);
  assert.equal(env.accounting.snapshot().retiredBytes, 0);

  env.impostorAtlas.destroy();
  env.staging.destroy();
  assert.equal(env.accounting.snapshot().totalBytes, 0, "ResourceAccounting must drain to 0 B on teardown");
});

test("aborted in-frame atlas growth rolls back cleanly without destroying prior live generation", async () => {
  const env = createMockWebGpuDevice({ supportsBc7: true });
  const coordinator = new FrameCoordinator(env.graphics);
  const gridSize = 4;
  const cellSize = 16;
  const atlasSize = gridSize * cellSize;

  const frame0 = coordinator.beginFrame(0, "Renderer/visibility-frame");
  uploadPrebakedOctahedralImpostors(
    env.graphics,
    {
      gridSize,
      cellSize,
      layers: [
        makeSolidLayer(atlasSize, [255, 0, 0, 255]),
        makeSolidLayer(atlasSize, [0, 255, 0, 255]),
        makeSolidLayer(atlasSize, [0, 0, 255, 255]),
        makeSolidLayer(atlasSize, [255, 255, 0, 255])
      ]
    },
    { command: frame0.command }
  );
  coordinator.submitFrame(frame0);
  const liveBefore = env.impostorAtlas.getBackingTextures();
  assert.equal(env.impostorAtlas.capacity, 4);

  // Queue deferred upload that triggers 4 -> 8 grow on next frame, then ABORT that frame!
  const deferredHandles = uploadPrebakedOctahedralImpostors(
    env.graphics,
    {
      gridSize,
      cellSize,
      layers: [makeSolidLayer(atlasSize, [255, 0, 255, 255])]
    },
    { deferToFrame: true }
  );
  assert.equal(deferredHandles.length, 1);
  assert.equal(deferredHandles[0].layerIndex, 4);
  assert.equal(env.submits.length, 1, "deferToFrame must not perform a private submit");

  const abortedFrame = coordinator.beginFrame(1, "Renderer/visibility-frame");
  env.graphics.encodeFrameMaintenance(abortedFrame.command);
  assert.equal(env.impostorAtlas.capacity, 8);
  coordinator.abortFrame(abortedFrame, new Error("simulated frame abort"));

  // Rollback restored exact 4-layer live atlas without destroying liveBefore!
  assert.equal(env.submits.length, 1, "aborted frame must perform 0 submits");
  assert.equal(env.impostorAtlas.capacity, 4);
  assert.equal(env.impostorAtlas.layerCount, 4);
  assert.equal(env.impostorAtlas.getBackingTextures().albedoAlpha, liveBefore.albedoAlpha);
  assert.equal(liveBefore.albedoAlpha.destroys, 0);

  // Retry frame drains the restored deferred upload in 1 coordinator submit!
  const retryFrame = coordinator.beginFrame(2, "Renderer/visibility-frame");
  env.graphics.encodeFrameMaintenance(retryFrame.command);
  coordinator.submitFrame(retryFrame);
  assert.equal(env.submits.length, 2);
  assert.equal(env.impostorAtlas.capacity, 8);
  assert.equal(env.impostorAtlas.layerCount, 5);

  while (env.pendingFences.length > 0) env.pendingFences.shift()();
  await new Promise((r) => setImmediate(r));
  env.impostorAtlas.destroy();
  env.staging.destroy();
  assert.equal(env.accounting.snapshot().totalBytes, 0);
});

test("standalone uploadPrebakedOctahedralImpostors batches BC7 layers into 1 classified tool submit", async () => {
  const env = createMockWebGpuDevice({ supportsBc7: true });
  const handles = uploadPrebakedOctahedralImpostors(env.graphics, {
    gridSize: 4,
    cellSize: 16,
    layers: [
      makeSolidLayer(64, [255, 0, 0, 255]),
      makeSolidLayer(64, [0, 255, 0, 255]),
      makeSolidLayer(64, [0, 0, 255, 255]),
      makeSolidLayer(64, [255, 255, 0, 255])
    ]
  });
  assert.equal(handles.length, 4);
  assert.equal(env.submits.length, 1, "4 BC7 layers within staging cap must use 1 single tool submit, not 4");
  assert.equal(gpuQueueFacts(env.device.queue).submitsByKind.tool, 1);
  assert.equal(gpuQueueFacts(env.device.queue).submitsByKind["render-frame"], 0);

  while (env.pendingFences.length > 0) env.pendingFences.shift()();
  await new Promise((r) => setImmediate(r));
  env.impostorAtlas.destroy();
  env.staging.destroy();
  assert.equal(env.accounting.snapshot().totalBytes, 0);
});

test("GpuRadiometryPass: OFF performs 0 copy/map/submit; frame-tail ON rides in coordinator submit; standalone is classified debug-readback", async () => {
  const env = createMockWebGpuDevice();
  const coordinator = new FrameCoordinator(env.graphics);
  const pass = new GpuRadiometryPass(env.device, false, 2.0, {}, undefined, env.accounting);

  const readbackCopies = () =>
    env.bufferCopies.filter((c) => (c.dst.usage & GPUBufferUsage.MAP_READ) !== 0);
  const readbackBuffers = () =>
    env.createdBuffers.filter((b) => (b.usage & GPUBufferUsage.MAP_READ) !== 0);
  const readbackBeforeOff = gpuQueueFacts(env.device.queue).readbackBytes;

  // Frame 0 & 1 with diagnostics OFF: zero readback copy, zero MAP_READ buffer, zero mapAsync, 1 coordinator submit/frame.
  for (let i = 0; i < 2; i++) {
    const f = coordinator.beginFrame(i, "Renderer/visibility-frame");
    pass.prepareFrame(1 / 60, false, f.command);
    pass.commit(f.command.gpuDone);
    coordinator.submitFrame(f);
  }
  assert.equal(env.submits.length, 2);
  assert.equal(readbackCopies().length, 0, "diagnostics OFF must encode 0 readback copies");
  assert.equal(env.getMapAsyncCalls(), 0, "diagnostics OFF must perform 0 mapAsync calls");
  assert.equal(readbackBuffers().length, 0, "diagnostics OFF must allocate 0 MAP_READ buffers");
  assert.equal(gpuQueueFacts(env.device.queue).readbackBytes, readbackBeforeOff);

  // Frame 2 with frame-tail diagnostics ON: rides inside coordinator submit (0 extra submit!).
  while (env.pendingFences.length > 0) env.pendingFences.shift()();
  await new Promise((r) => setImmediate(r));

  const f2 = coordinator.beginFrame(2, "Renderer/visibility-frame");
  const frameDiagPromise = pass.requestFrameDiagnostics();
  pass.prepareFrame(1 / 60, false, f2.command);
  pass.commit(f2.command.gpuDone);
  coordinator.submitFrame(f2);
  const frameDiag = await frameDiagPromise;

  assert.equal(env.submits.length, 3, "frame-tail diagnostics must add 0 extra queue.submit calls");
  assert.equal(gpuQueueFacts(env.device.queue).submitsByKind["debug-readback"], 0);
  assert.equal(gpuQueueFacts(env.device.queue).readbackBytes, 32);
  assert.equal(readbackCopies().length, 1);
  assert.equal(env.getMapAsyncCalls(), 1);
  assert.equal(frameDiag.exposure, 2.0);
  assert.equal(pass.latestDiagnostics.exposure, 2.0);

  // Turning diagnostics ring ON then OFF destroys idle ring slots (0 residual readback bytes).
  pass.setDiagnosticsRingEnabled(true);
  const f3 = coordinator.beginFrame(3, "Renderer/visibility-frame");
  pass.prepareFrame(1 / 60, false, f3.command);
  pass.commit(f3.command.gpuDone);
  coordinator.submitFrame(f3);
  await new Promise((r) => setImmediate(r));
  assert.equal(env.submits.length, 4);
  assert.equal(env.getMapAsyncCalls(), 2);
  pass.setDiagnosticsRingEnabled(false);

  // Standalone one-shot readDiagnostics(): explicitly classified as debug-readback & accounted.
  const oneShot = await pass.readDiagnostics();
  assert.equal(oneShot.exposure, 2.0);
  assert.equal(gpuQueueFacts(env.device.queue).submitsByKind["debug-readback"], 1);
  assert.equal(gpuQueueFacts(env.device.queue).readbackBytes, 96);

  while (env.pendingFences.length > 0) env.pendingFences.shift()();
  await new Promise((r) => setImmediate(r));
  pass.destroy();
  env.staging.destroy();
  assert.equal(env.accounting.snapshot().totalBytes, 0);
});
