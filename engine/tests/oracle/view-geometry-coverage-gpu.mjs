import { quantizeSourcePositionsV5 } from "../helpers/v5-position-quantize.mjs";
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide, TransparencyMode } from "../../.test-dist/material/enums.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { GPU_FRAME_INSTANCE_STRIDE, GPU_FRAME_INSTANCE_OFFSETS as FRAME } from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { GPU_INSTANCE_FLAGS } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

/** Independent original-source raster. Reference never reads cooked geometry or
 * packet output. 130 instances force reuse of the 128-ref packet profile. */
async function runCoverage(clusterRecovery, rejectPressure = false, injected = null) {
  const size = 256, resources = [], errors = [];
  const positions = new Float32Array([-0.45, -0.4, 0, 0.45, -0.4, 0, 0.45, 0.4, 0, -0.45, 0.4, 0]);
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
  let sourcePositions = positions, sourceIndices = indices;
  if (clusterRecovery) {
    const side = 17, grid = [], triangles = [];
    for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
      grid.push((x / (side - 1) - 0.5) * 0.9, (y / (side - 1) - 0.5) * 0.8,
        Math.sin(x * 1.9) * Math.sin(y * 1.3) * 0.06);
    }
    for (let y = 0; y < side - 1; y++) for (let x = 0; x < side - 1; x++) {
      const i = y * side + x;
      triangles.push(i, i + 1, i + side, i + 1, i + side + 1, i + side);
    }
    sourcePositions = new Float32Array(grid);
    sourceIndices = new Uint32Array(triangles);
  }
  const normals = new Float32Array(sourcePositions.length);
  for (let vertex = 0; vertex < normals.length / 3; vertex++) normals[vertex * 3 + 2] = 1;
  const geometry = new Geometry({ sourceId: "packet-crossing-source", indices: sourceIndices, attributes: [
    { semantic: "position", componentCount: 3, data: sourcePositions },
    { semantic: "normal", componentCount: 3, data: normals }] });
  const material = new StandardMaterial(); material.is_unlit = true; material.draw_side = DrawSide.Double;
  material.transparency_mode = TransparencyMode.Transparent;
  const scene = new Scene(), camera = new PerspectiveCamera(), matrices = [];
  for (let i = 0; i < 130; i++) {
    const matrix = [i === 0 ? 3 : i % 2 ? -1.1 : 1, 0, 0, 0,
      0, i === 0 ? 3 : i % 3 ? 1 : 0.9, 0, 0, 0, 0, 1, 0,
      i === 0 || i === 13 ? 0 : i % 13 - 6,
      i === 0 || i === 13 ? 0 : Math.floor(i / 13) - 4.5,
      i === 0 ? 2 : 0, 1];
    matrices.push(matrix); scene.add(Mesh.from(geometry, material, matrix));
  }
  const renderer = new Renderer({ imageTextureKernels: await evaluationImageKernels(),
    enableVsm: false, enablePhysicalEnvironment: false, ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false }, globalIllumination: { enabled: false },
    autoExposure: false, fixedExposure: 1, frameGeometry: { maxBytes: 4 * 1024 * 1024 } });
  // 130 instances x 512 source triangles fit one packet: packet overflow is a
  // degraded mode with its own counter, not part of this exact-coverage oracle.
  let frame, execution, capture;
  try {
    await renderer.initialize(injected ?? undefined); renderer.resize(size, size);
    renderer.fsr3_enabled = false; renderer.bloom_enabled = false; renderer.temporal_jitter_enabled = false;
    const device = renderer.device;
    if (rejectPressure) {
      const write = device.queue.writeBuffer.bind(device.queue);
      device.queue.writeBuffer = (buffer, offset, data, ...rest) => {
        if (buffer.label === "View immutable batch slices") {
          assert.equal(offset, 0);
          assert.equal(rest.length, 0);
          const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
          const settings = new DataView(bytes.buffer);
          for (let at = 0; at < bytes.length; at += 256) settings.setUint32(at + 20, 1, true);
          // Fault injection changes only a real optimization arena limit.
          // All production kernels, depth/key consumers and capacity guards run.
          return write(buffer, offset, bytes);
        }
        return write(buffer, offset, data, ...rest);
      };
    }
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const buffer = (value, usage) => {
      const result = device.createBuffer({ size: typeof value === "number" ? value : value.byteLength, usage });
      resources.push(result); if (typeof value !== "number") device.queue.writeBuffer(result, 0, value); return result;
    };
    if (clusterRecovery) renderer.packed_visibility_sse_threshold = 0.000001;
    // Decision (a): the cooked product is V5-quantized, so the independent reference
    // rasterizes the source snapped with the cooker's exact rule (auto step =
    // ChoosePositionStepLog2V5(1.25e-4 m, extent); f32 input, round-half-even of
    // p*2^-k, times 2^k). Comparison below stays exact (missing = extra = 0).
    const vertex = buffer(quantizeSourcePositionsV5(sourcePositions), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
    const index = buffer(sourceIndices, GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST);
    const transforms = buffer(new Float32Array(matrices.flat()), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
    const view = buffer(64, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const reference = device.createTexture({ size: [size, size], format: "r32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const referenceDepth = device.createTexture({ size: [size, size], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT });
    resources.push(reference, referenceDepth);
    const module = device.createShaderModule({ code: `
@group(0) @binding(0) var<uniform> vp: mat4x4f;
@vertex fn vs(@location(0) p: vec3f, @location(1) a: vec4f, @location(2) b: vec4f,
  @location(3) c: vec4f, @location(4) d: vec4f) -> @builtin(position) vec4f {
  let transform = vp * mat4x4f(a, b, c, d); return transform * vec4f(p, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) f32 { return p.z; }` });
    const pipeline = await device.createRenderPipelineAsync({ layout: "auto", vertex: { module, entryPoint: "vs", buffers: [
      { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] },
      { arrayStride: 64, stepMode: "instance", attributes: [0, 1, 2, 3].map((i) => ({ shaderLocation: i + 1, offset: i * 16, format: "float32x4" })) }] },
      fragment: { module, entryPoint: "fs", targets: [{ format: "r32float" }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" } });
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: view } }] });
    const prepare = renderer._visibilityFeature.prepare.bind(renderer._visibilityFeature);
    renderer._visibilityFeature.prepare = (...args) => { const result = prepare(...args); execution = result.execution; return result; };
    const surface = renderer._defaultViewState.surface, prepareSurface = surface.prepareFrameNow.bind(surface);
    surface.prepareFrameNow = (value, ...args) => { frame = value; return prepareSurface(value, ...args); };
    const encode = surface.encode.bind(surface);
    surface.encode = (encoder) => {
      encode(encoder); if (!capture || capture.read) return;
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: reference.createView(), loadOp: "clear", storeOp: "store" }],
        depthStencilAttachment: { view: referenceDepth.createView(), depthLoadOp: "clear", depthStoreOp: "store", depthClearValue: 0 } });
      pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.setVertexBuffer(0, vertex);
      pass.setVertexBuffer(1, transforms); pass.setIndexBuffer(index, "uint32"); pass.drawIndexed(sourceIndices.length, 130); pass.end();
      const read = {};
      for (const [name, texture, bytes] of [["source", reference, 4], ["depth", frame.depth, 4], ["key", frame.visibility, 8], ["hdr", frame.output ?? surface.hdr, 8]]) {
        read[name] = buffer(size * size * bytes, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
        encoder.copyTextureToBuffer({ texture, ...(name === "depth" ? { aspect: "depth-only" } : {}) }, { buffer: read[name], bytesPerRow: size * bytes }, [size, size]);
      }
      read.control = buffer(VIEW_GEOMETRY_CONTROL_BYTES, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
      encoder.copyBufferToBuffer(execution.refs, 0, read.control, 0, VIEW_GEOMETRY_CONTROL_BYTES); capture.read = read;
      read.instances = buffer(execution.instances.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
      encoder.copyBufferToBuffer(execution.instances, 0, read.instances, 0, read.instances.size);
    };
    await renderer.prepare(scene);
    const samples = [];
    for (const [side, offset] of [[1, 0], [1, 12], [-1, 0], [1, 0]]) {
      camera.position.set(offset, 0, side * 15); camera.lookAt({ x: 0, y: 0, z: 0 }); camera.update();
      device.queue.writeBuffer(view, 0, new Float32Array(camera.viewProjectionMatrix));
      if (clusterRecovery && samples.length === 0) {
        const settleStart = performance.now();
        let settled = 0;
        while (settled < 3 && performance.now() - settleStart < 20000) {
          renderer.render(scene, camera);
          await new Promise(resolve => setTimeout(resolve, 10));
          settled = renderer.sceneRefinementEvidence(scene).phase === "view-settled" ? settled + 1 : 0;
        }
        assert.equal(settled, 3, "fine source demand must settle before exact source comparison");
      }
      capture = {}; const began = performance.now();
      while (!capture.read && performance.now() - began < 60000) { renderer.render(scene, camera); await new Promise((resolve) => setTimeout(resolve, 5)); }
      assert.ok(capture.read); await device.queue.onSubmittedWorkDone(); assert.deepEqual(errors, []);
      const reads = capture.read; await Promise.all(Object.values(reads).map((value) => value.mapAsync(GPUMapMode.READ)));
      const data = Object.fromEntries(Object.entries(reads).map(([name, value]) => [name, value.getMappedRange().slice(0)]));
      Object.values(reads).forEach((value) => value.unmap()); capture = undefined;
      const control = new Uint32Array(data.control), source = new Float32Array(data.source), depth = new Float32Array(data.depth);
      const keys = new Uint32Array(data.key), hdr = new Uint16Array(data.hdr);
      // One traversal batch, one packet (review 10.19/10.20): refs follow the queue,
      // the small frameGeometry budget bounds only the triangle payload.
      assert.ok(execution.capacity.refs >= 130); assert.equal(execution.plan.batches.length, 1, "one traversal batch, one packet");
      assert.equal(control[20], 0, "no packet triangles dropped"); assert.equal(control[22], 0, "no traversal work dropped");
      assert.equal(control[1], 0);
      assert.equal(control[8], 0, "resident pulling has no compute vertex transforms");
      assert.equal(control[9], 0, "resident pulling has no emitted vertex scratch");
      if (!clusterRecovery) {
        assert.equal(control[15], control[5] * 4,
          "each selected source quad contributes exactly four logical resident vertices");
      }
      const frozen = new DataView(data.instances);
      const slots = renderer.graphics.gpu_scene.domain(renderer.graphics.render_world.runtime(scene).instanceHandle).physicalSlots;
      for (let i = 0; i < matrices.length; i++) {
        const at = slots[i] * GPU_FRAME_INSTANCE_STRIDE, matrix = matrices[i];
        assert.equal(frozen.getUint32(at + FRAME.generation, true), execution.instanceGeneration);
        assert.ok(control[2] >= 1, "per-frame cluster queue generation remains active");
        for (const [axis, offset] of [FRAME.affine0, FRAME.affine1, FRAME.affine2].entries()) {
          for (let component = 0; component < 4; component++) {
            const expected = component === 3 ? matrix[12 + axis] : matrix[axis * 4 + component];
            assert.ok(Math.abs(frozen.getFloat32(at + offset + component * 4, true) - expected) < 1e-6,
              "frozen affine columns retain signed nonuniform source transforms");
          }
        }
        assert.equal(Boolean(frozen.getUint32(at + FRAME.flags, true) & GPU_INSTANCE_FLAGS.MirrorHandedness), matrix[0] < 0);
      }
      let pixels = 0, missing = 0, extra = 0, maximumDepthError = 0;
      for (let i = 0; i < source.length; i++) {
        missing += Number(source[i] > 0 && depth[i] === 0); extra += Number(depth[i] > 0 && source[i] === 0);
        if (source[i] > 0 && depth[i] > 0) maximumDepthError = Math.max(maximumDepthError, Math.abs(depth[i] - source[i]));
        if (depth[i] > 0) {
          pixels++; assert.ok(keys[i * 2] !== 0xffffffff && (keys[i * 2 + 1] >>> 24) < (clusterRecovery ? 128 : 2));
          for (let channel = 0; channel < 3; channel++) assert.ok(Math.abs(decodeFloat16(hdr[i * 4 + channel]) - 1) < 0.002, "resident winner must retain native unlit radiance");
        }
      }
      assert.ok(pixels > 1000); assert.equal(missing, 0, JSON.stringify({side, offset, control: Array.from(control), extra, maximumDepthError})); assert.equal(extra, 0);
      assert.ok(maximumDepthError <= 1e-7);
      samples.push({ side, offset, pixels, missing, extra, maximumDepthError, control: Array.from(control) });
    }
    if (clusterRecovery && !rejectPressure) {
      assert.ok(samples.some(sample => sample.control[12] > 0), "exercise real cluster rejection masks");
      assert.ok(samples.some(sample => sample.control[13] > 0), "test recovered clusters against current HZB");
    }
    if (rejectPressure) assert.ok(samples.some(sample => sample.control[14] > 0), "arena pressure must exercise fail-open coverage");
    await renderer.releaseScene(scene);
    assert.ok(samples.some((sample) => sample.control[7] > 0),
      `moving camera must recover predicted hidden geometry: ${JSON.stringify(samples)}`);
    return { status: "passed", samples, sourceInstances: 130, packetRefs: 128, sameFrameReadbackControl: false,
      indirectFirstInstance: device.features.has("indirect-first-instance"), bc: device.features.has("texture-compression-bc"),
      subgroups: device.features.has("subgroups"), storageBindings: device.limits.maxStorageBuffersPerShaderStage };
  } finally { renderer.destroy(); resources.forEach((value) => value.destroy()); }
}

export const runViewGeometryCoverageGpuOracle = () => runCoverage(false);
export const runViewGeometryClusterRecoveryGpuOracle = () => runCoverage(true);

export const runViewGeometryRejectPressureGpuOracle = () => runCoverage(true, true);

export async function runViewGeometryNoFirstInstanceGpuOracle() {
  const adapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
  const device = await adapter.requestDevice({ requiredFeatures: ["core-features-and-limits", "texture-formats-tier1", "texture-compression-bc"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16, maxSampledTexturesPerShaderStage: 20 } });
  try {
    const result = await runCoverage(false, false, { adapter, device });
    assert.equal(result.indirectFirstInstance, false);
    return result;
  } finally { device.destroy(); }
}

export async function runViewGeometryNoBcGpuOracle() {
  const adapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
  const device = await adapter.requestDevice({ requiredFeatures: ["core-features-and-limits", "texture-formats-tier1", "indirect-first-instance"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 16, maxSampledTexturesPerShaderStage: 20 } });
  try {
    const result = await runCoverage(false, false, { adapter, device });
    assert.equal(result.bc, false);
    return result;
  } finally { device.destroy(); }
}

export async function runViewGeometryCoreBindingsGpuOracle() {
  const adapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
  const device = await adapter.requestDevice({
    requiredFeatures: ["core-features-and-limits", "texture-formats-tier1"],
    requiredLimits: { maxStorageBuffersPerShaderStage: 8, maxSampledTexturesPerShaderStage: 16 }
  });
  try {
    const result = await runCoverage(false, false, { adapter, device });
    assert.equal(result.storageBindings, 8);
    assert.equal(result.subgroups, false);
    return result;
  } finally { device.destroy(); }
}
