import assert from "node:assert/strict";
import {
  BoxGeometry,
  Mesh,
  PerspectiveCamera,
  Renderer,
  Scene,
  StandardMaterial
} from "../../.test-dist/index.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_STRIDE,
  packGpuInstanceRecord
} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import {
  GI_CWBVH8_SHADOW_HIT_BYTES,
  GI_CWBVH8_SHADOW_RAY_BYTES,
  GI_CWBVH8_SHADOW_UNKNOWN,
  giCwbvh8RefractTraceCore8InlineWgsl,
  giCwbvh8RefractTraceInlineWgsl
} from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { GiSceneQuery } from "../../.test-dist/render/gi/GiSceneQuery.js";
import { cookGiB1Panel } from "./gi-b1-exact-leaf-gpu.mjs";

const W = 256;
const H = 192;

function norm3(x, y, z) {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function makeSolidMat(r, g, b, rough = 0.75) {
  const mat = new StandardMaterial();
  mat.diffuse_color.set(r, g, b, 1);
  mat.roughness_factor = rough;
  mat.metallic_factor = 0;
  return mat;
}

function makeGlassMat(r = 0.85, g = 0.96, b = 1.0) {
  const mat = new StandardMaterial();
  mat.diffuse_color.set(r, g, b, 1);
  mat.roughness_factor = 0.02;
  mat.metallic_factor = 0;
  mat.ior = 1.5;
  mat.transmission_factor = 1.0;
  mat.attenuation_color.set(r, g, b, 1);
  mat.attenuation_distance = 12.0;
  mat.thickness_factor = 0.6;
  return mat;
}

function buildCore8DumpShader() {
  return /* wgsl */ `
struct DumpRay {
  originMin: vec4f,
  dirMax: vec4f,
  maskFilter: vec4u,
}
@group(0) @binding(0) var<storage, read> dump_rays: array<DumpRay>;
@group(0) @binding(1) var<storage, read_write> dump_out: array<vec4u>;

${giCwbvh8RefractTraceCore8InlineWgsl(64, 1)}

@compute @workgroup_size(64)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (gid.x >= arrayLength(&dump_rays)) {
    return;
  }
  let r = dump_rays[gid.x];
  let compact = rfr_trace_compact(
    r.originMin.xyz,
    r.dirMax.xyz,
    r.originMin.w,
    r.dirMax.w,
    r.maskFilter.x,
    r.maskFilter.y,
    false,
    r.maskFilter.z != 0u,
    r.maskFilter.w != 0u,
    lid
  );
  dump_out[gid.x] = compact;
}
`;
}

function buildInlineDumpShader() {
  return /* wgsl */ `
struct DumpRay {
  originMin: vec4f,
  dirMax: vec4f,
  maskFilter: vec4u,
}
@group(0) @binding(0) var<storage, read> dump_rays: array<DumpRay>;
@group(0) @binding(1) var<storage, read_write> dump_out: array<vec4u>;

${giCwbvh8RefractTraceInlineWgsl(64, 1)}

@compute @workgroup_size(64)
fn main(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (gid.x >= arrayLength(&dump_rays)) {
    return;
  }
  let r = dump_rays[gid.x];
  let h = rfr_trace_ray(
    r.originMin.xyz,
    r.dirMax.xyz,
    r.originMin.w,
    r.dirMax.w,
    r.maskFilter.x,
    r.maskFilter.y,
    false,
    r.maskFilter.z != 0u,
    r.maskFilter.w != 0u,
    lid
  );
  let status = select(select(2u, 0u, h.escaped), 1u, h.hit);
  dump_out[gid.x] = vec4u(status, bitcast<u32>(h.hitT), h.ordinal, h.matSlot);
}
`;
}

async function encodeAndReadCore8Dump(graphics, pipeline, query, raysF32, rayCount, overrides) {
  const device = graphics.device;
  const rayBuf = device.createBuffer({
    label: "R201 dump rays",
    size: raysF32.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  device.queue.writeBuffer(rayBuf, 0, raysF32);
  const outBytes = rayCount * 16;
  const outBuf = device.createBuffer({
    label: "R201 dump out",
    size: outBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const readBuf = device.createBuffer({
    label: "R201 dump readback",
    size: outBytes,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
  try {
    const g1 = query.encodeInlineCore8ShadowGroup(cmd, pipeline.getBindGroupLayout(1), overrides);
    assert.ok(g1 !== null, "Core8 bind group must encode for live inline query");
    const g0 = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: rayBuf } },
        { binding: 1, resource: { buffer: outBuf } }
      ]
    });
    const pass = cmd.gpu_encoder.beginComputePass({ label: "R201 Core8 ray dump" });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, g0);
    pass.setBindGroup(1, g1);
    pass.dispatchWorkgroups(Math.ceil(rayCount / 64));
    pass.end();
    cmd.copyBufferToBuffer(outBuf, 0, readBuf, 0, outBytes);
    cmd.finish();
    await cmd.gpuDone;
  } finally {
    if (!cmd.closed) cmd.abort();
  }
  await readBuf.mapAsync(GPUMapMode.READ);
  const copy = new Uint32Array(readBuf.getMappedRange().slice(0));
  readBuf.unmap();
  rayBuf.destroy();
  outBuf.destroy();
  readBuf.destroy();
  return copy;
}

async function readRgbaTarget(device, target) {
  const rowBytes = Math.ceil((W * 4) / 256) * 256;
  const read = device.createBuffer({
    size: rowBytes * H,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: rowBytes }, [W, H]);
  device.queue.submit([enc.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const raw = new Uint8Array(read.getMappedRange().slice(0));
  read.unmap();
  read.destroy();
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    out.set(raw.subarray(y * rowBytes, y * rowBytes + W * 4), y * W * 4);
  }
  return out;
}

function summarizeRgbaRoi(rgba, x0, y0, x1, y1) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * 4;
      r += rgba[i];
      g += rgba[i + 1];
      b += rgba[i + 2];
      n++;
    }
  }
  return {
    r: +(r / Math.max(1, n)).toFixed(2),
    g: +(g / Math.max(1, n)).toFixed(2),
    b: +(b / Math.max(1, n)).toFixed(2)
  };
}

function packRayDump(specs) {
  const buf = new ArrayBuffer(specs.length * 48);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const b = i * 12;
    f32[b] = s.origin[0];
    f32[b + 1] = s.origin[1];
    f32[b + 2] = s.origin[2];
    f32[b + 3] = s.near ?? 0.01;
    f32[b + 4] = s.dir[0];
    f32[b + 5] = s.dir[1];
    f32[b + 6] = s.dir[2];
    f32[b + 7] = s.far ?? 40.0;
    u32[b + 8] = s.mask ?? 7;
    u32[b + 9] = s.filter ?? 0xffffffff;
    u32[b + 10] = s.anyHit ? 1 : 0;
    u32[b + 11] = s.requireShadow ? 1 : 0;
  }
  return f32;
}

export async function runR201WorldSceneQueryGpu(device) {
  const gpuErrors = [];
  const onErr = (e) => gpuErrors.push(e.error?.message ?? String(e.error ?? e));
  device.addEventListener("uncapturederror", onErr);

  // -------------------------------------------------------------------------
  // PART A: Zero-consumer zero-allocation negative control
  // -------------------------------------------------------------------------
  let zeroConsumerResult;
  {
    const canvas = new OffscreenCanvas(W, H);
    const renderer = new Renderer({
      enableVsm: false,
      autoExposure: false,
      fixedExposure: 1,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false }
    });
    let target = null;
    try {
      await renderer.initialize({ context: canvas.getContext("webgpu") });
      renderer.device.addEventListener("uncapturederror", onErr);
      target = renderer.device.createTexture({
        size: [W, H],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
      });
      renderer.resize(W, H);
      renderer.bloom_enabled = false;
      renderer.fsr3_enabled = false;
      renderer.shadow_visibility_enabled = false;

      const scene = new Scene();
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSolarEnabled(false);
      const box = Mesh.from(new BoxGeometry(2, 2, 2), makeSolidMat(0.7, 0.3, 0.2));
      box.position.set(0, 1, -4);
      scene.add(box);
      const camera = new PerspectiveCamera({ aspect: W / H, fov: 45 });
      camera.position.set(0, 1.5, 2.5);
      camera.lookAt({ x: 0, y: 1, z: -4 });
      camera.update();
      const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: false });
      await renderer.prepare(scene);
      for (let i = 0; i < 6; i++) {
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 4));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      const world = renderer.worldStates?.get(scene);
      const accounting = renderer.graphics.resource_accounting.snapshot?.() ?? null;
      const wqBytes = accounting?.byOwner?.find?.((e) => e.owner === "WorldSceneQuery")?.bytes ?? 0;
      assert.equal(world?.worldQuery ?? null, null, "No active consumers must allocate zero WorldSceneQuery owner");
      assert.equal(world?.gi ?? null, null, "GI must remain null when disabled");
      assert.equal(wqBytes, 0, `WorldSceneQuery resource accounting bytes must be 0 when unused, got ${wqBytes}`);
      zeroConsumerResult = { hasWorldQuery: false, hasGi: false, worldQueryBytes: wqBytes };
    } finally {
      target?.destroy();
      await renderer.destroy();
    }
  }

  // -------------------------------------------------------------------------
  // PART B: Single WorldSceneQuery across GI ON -> GI OFF + Glass + Reflections + Page/Geometry Swap
  // -------------------------------------------------------------------------
  let singleOwnerResult;
  {
    const canvas = new OffscreenCanvas(W, H);
    const renderer = new Renderer({
      enableVsm: true,
      autoExposure: false,
      fixedExposure: 1,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: true, profile: "quality" }
    });
    let target = null;
    try {
      await renderer.initialize({ context: canvas.getContext("webgpu") });
      renderer.device.addEventListener("uncapturederror", onErr);
      const dumpCore8PipeB = await renderer.device.createComputePipelineAsync({
        label: "R201 Core8 ray dump (Renderer device)",
        layout: "auto",
        compute: { module: renderer.device.createShaderModule({ code: buildCore8DumpShader() }), entryPoint: "main" }
      });
      target = renderer.device.createTexture({
        size: [W, H],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
      });
      renderer.resize(W, H);
      renderer.bloom_enabled = false;
      renderer.fsr3_enabled = false;
      renderer.setToneMapping("neutral");

      const scene = new Scene();
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSolarEnabled(true);
      scene.physical_environment.setSun(norm3(0.35, 0.85, 0.35), [10, 9.5, 9]);

      const floor = Mesh.from(new BoxGeometry(16, 0.4, 16), makeSolidMat(0.65, 0.65, 0.65));
      floor.position.set(0, -0.2, 0);
      scene.add(floor);

      const backWall = Mesh.from(new BoxGeometry(8, 4, 0.4), makeSolidMat(0.85, 0.2, 0.15));
      backWall.position.set(0, 2, -5.0);
      scene.add(backWall);

      const glassSlab = Mesh.from(new BoxGeometry(2.2, 2.2, 0.4), makeGlassMat(0.7, 0.95, 1.0));
      glassSlab.position.set(0, 1.3, -2.0);
      scene.add(glassSlab);

      const camera = new PerspectiveCamera({ aspect: W / H, fov: 48 });
      camera.position.set(0, 1.5, 3.0);
      camera.lookAt({ x: 0, y: 1.3, z: -2.0 });
      camera.update();
      const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: false });
      await renderer.prepare(scene);

      const drawN = async (n) => {
        const goal = renderer.frame_count + n;
        const deadline = performance.now() + 30000;
        while (renderer.frame_count < goal) {
          if (performance.now() > deadline) throw new Error("R2.01 render timeout");
          renderer.render(view);
          await new Promise((r) => setTimeout(r, 4));
        }
        await renderer.device.queue.onSubmittedWorkDone();
      };

      const waitWqReady = async (minSerial = 1, requireFullMats = false) => {
        const deadline = performance.now() + 30000;
        while (performance.now() < deadline) {
          await drawN(2);
          const world = renderer.worldStates?.get(scene);
          const snap = world?.worldQuery?.currentSnapshot ?? null;
          if (
            snap !== null &&
            snap.ready &&
            snap.inlineReady &&
            snap.epochsConsistent &&
            snap.generation?.tier === "fine" &&
            snap.epochs.leaseSerial >= minSerial &&
            (!requireFullMats || snap.fullMaterials !== null)
          ) {
            return { world, snap };
          }
        }
        throw new Error(`R2.01 WorldSceneQuery readiness timeout (minSerial=${minSerial}, fullMats=${requireFullMats})`);
      };

      // Deterministic 64-ray dump: hits glass (z=-2), backWall (z=-5), floor (y=0), open sky (+y), and swap zone (x=0,y=1.3,z=-0.5)
      const raySpecs = [];
      for (let i = 0; i < 64; i++) {
        const lane = i & 7;
        const row = i >> 3;
        if (row < 4) {
          const ox = -1.6 + lane * 0.45;
          const oy = 0.5 + row * 0.6;
          raySpecs.push({ origin: [ox, oy, 2.0], dir: [0, 0, -1], mask: 7 });
        } else if (row < 6) {
          const ox = -1.5 + lane * 0.4;
          raySpecs.push({ origin: [ox, 1.4, 2.0], dir: [0, 0, -1], mask: 1 }); // opaque only -> passes through glass to backWall
        } else if (row === 6) {
          const ox = -2.0 + lane * 0.5;
          raySpecs.push({ origin: [ox, 1.0, 0.0], dir: [0, -1, 0], mask: 1 }); // hits floor at t=1.0
        } else {
          const ox = -2.0 + lane * 0.5;
          raySpecs.push({ origin: [ox, 1.0, 0.0], dir: [0, 1, 0], mask: 7 }); // escapes to sky
        }
      }
      const rayDumpF32 = packRayDump(raySpecs);

      // Step B1: GI ON
      const onState = await waitWqReady(1, true);
      const ownerRef = onState.world.worldQuery;
      const serialOn = onState.snap.epochs.leaseSerial;
      const addrOn = onState.snap.epochs.addressEpoch;
      const inlineOn = onState.snap.inlineQuery;
      assert.ok(onState.world.gi !== null, "Step B1 expects GI active");
      const dumpGiOn = await encodeAndReadCore8Dump(renderer.graphics, dumpCore8PipeB, inlineOn, rayDumpF32, raySpecs.length);
      const imgGiOn = await readRgbaTarget(renderer.device, target);
      const glassRoiOn = summarizeRgbaRoi(imgGiOn, 96, 64, 160, 128);

      // Step B2: Turn GI OFF while Glass + Shadows stay ON -> SAME WorldSceneQuery owner, ZERO rebuild, IDENTICAL ray dump!
      renderer.setGlobalIlluminationSettings({ enabled: false });
      await drawN(4);
      const offState = await waitWqReady(serialOn, false);
      assert.equal(offState.world.gi, null, "GI must be retired when disabled");
      assert.equal(offState.world.worldQuery, ownerRef, "WorldSceneQuery owner MUST persist across GI ON -> OFF toggle");
      assert.equal(offState.snap.epochs.leaseSerial, serialOn, "Lease serial must NOT rebuild when toggling GI OFF");
      assert.equal(offState.snap.inlineQuery, inlineOn, "Inline query acceleration structure must NOT rebuild on GI OFF");
      assert.equal(offState.snap.epochsConsistent, true);
      const dumpGiOff = await encodeAndReadCore8Dump(renderer.graphics, dumpCore8PipeB, offState.snap.inlineQuery, rayDumpF32, raySpecs.length);
      let giToggleDiffs = 0;
      for (let i = 0; i < dumpGiOn.length; i++) {
        if (dumpGiOn[i] !== dumpGiOff[i]) giToggleDiffs++;
      }
      assert.equal(giToggleDiffs, 0, `Same ray dump with GI ON vs GI OFF must be 100% bit-identical (diffs=${giToggleDiffs})`);
      const imgGiOff = await readRgbaTarget(renderer.device, target);
      const glassRoiOff = summarizeRgbaRoi(imgGiOff, 96, 64, 160, 128);
      assert.ok(glassRoiOff.r + glassRoiOff.g + glassRoiOff.b > 30, `Glass ROI must remain rendered with GI OFF: ${JSON.stringify(glassRoiOff)}`);

      const encodeRgbaBase64 = (bytes) => {
        let bin = "";
        for (let i = 0; i < bytes.length; i += 8192) {
          bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
        }
        return btoa(bin);
      };
      const giOnRgbaBase64 = encodeRgbaBase64(imgGiOn);
      const giOffRgbaBase64 = encodeRgbaBase64(imgGiOff);

      // Step B3: Reflections ON while GI stays OFF -> WorldSceneQuery upgrades fullMaterials cleanly without GI!
      renderer.setScreenSpaceReflectionsSettings({ enabled: true, strength: 1.0 });
      const reflState = await waitWqReady(serialOn, true);
      assert.equal(reflState.world.gi, null, "GI remains OFF while Reflections consumes WorldSceneQuery");
      assert.equal(reflState.world.worldQuery, ownerRef, "Reflections must reuse the exact same WorldSceneQuery owner");
      assert.ok(reflState.snap.fullMaterials !== null, "Reflections with GI OFF must receive same-generation fullMaterials");
      assert.equal(reflState.snap.epochsConsistent, true);
      renderer.setScreenSpaceReflectionsSettings({ enabled: false });

      // Step B4: Trigger geometry/page swap (add blocker slab in front of glass at z=-0.5, remove old backWall)
      const swapBlocker = Mesh.from(new BoxGeometry(6, 4, 0.3), makeSolidMat(0.15, 0.8, 0.25));
      swapBlocker.position.set(0, 1.5, -0.5);
      scene.add(swapBlocker);
      scene.remove(backWall);
      await drawN(2);
      const swapState = await waitWqReady(serialOn + 1, false);
      assert.equal(swapState.world.worldQuery, ownerRef, "WorldSceneQuery owner persists across geometry/page swap");
      assert.ok(swapState.snap.epochs.leaseSerial > serialOn, "Geometry/page swap must publish a newer lease serial");
      assert.equal(swapState.snap.epochsConsistent, true);
      const dumpAfterSwap = await encodeAndReadCore8Dump(renderer.graphics, dumpCore8PipeB, swapState.snap.inlineQuery, rayDumpF32, raySpecs.length);
      const dumpAfterSwapF32 = new Float32Array(dumpAfterSwap.buffer);
      // Ray 32 (row 4, lane 0): origin (-1.5, 1.4, 2.0), dir (0, 0, -1), mask=1.
      // Before swap hit backWall at z=-4.8 (t=6.8); after swap MUST hit swapBlocker at z=-0.35 (t=2.35)!
      const tBefore = new Float32Array(dumpGiOff.buffer)[32 * 4];
      const tAfter = dumpAfterSwapF32[32 * 4];
      assert.ok(Math.abs(tBefore - 6.8) < 0.05, `Pre-swap opaque ray expected t~6.8, got ${tBefore}`);
      assert.ok(Math.abs(tAfter - 2.35) < 0.05, `Post-swap opaque ray expected t~2.35, got ${tAfter}`);

      singleOwnerResult = {
        serialOn,
        serialAfterSwap: swapState.snap.epochs.leaseSerial,
        addressEpochOn: addrOn,
        addressEpochAfterSwap: swapState.snap.epochs.addressEpoch,
        giToggleDiffs,
        glassRoiOn,
        glassRoiOff,
        reflectionsReachedWithGiOff: true,
        swapHitBefore: +tBefore.toFixed(4),
        swapHitAfter: +tAfter.toFixed(4),
        width: W,
        height: H,
        giOnRgbaBase64,
        giOffRgbaBase64
      };
    } finally {
      target?.destroy();
      await renderer.destroy();
    }
  }

  const dumpCore8Pipe = await device.createComputePipelineAsync({
    label: "R201 Core8 ray dump",
    layout: "auto",
    compute: { module: device.createShaderModule({ code: buildCore8DumpShader() }), entryPoint: "main" }
  });
  const dumpInlinePipe = await device.createComputePipelineAsync({
    label: "R201 Inline ray dump",
    layout: "auto",
    compute: { module: device.createShaderModule({ code: buildInlineDumpShader() }), entryPoint: "main" }
  });

  // -------------------------------------------------------------------------
  // PART C: Unready / Missing Geometry NEVER Forges Escape (Core8 + Inline + ShadowTrace)
  // -------------------------------------------------------------------------
  let unreadyNoEscapeResult;
  {
    const graphics = new GraphicsContext(device);
    const products = new GeometryProductMultiRuntimeV1(device, {
      metadataBytes: 1024 * 1024,
      residency: { configuredCapacityBytes: 4 * 1024 * 1024 }
    });
    const allocs = [];
    const leases = [];
    let queryMissingNear = null;
    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    const makeBuf = (label, size, usage, data) => {
      const b = device.createBuffer({ label, size, usage });
      allocs.push(b);
      if (data) device.queue.writeBuffer(b, 0, data);
      return b;
    };
    try {
      for (let idx = 0; idx < 2; idx++) {
        const cooked = await cookGiB1Panel(idx);
        const prod = await products.load({
          descriptor: cooked.product,
          readPage: cooked.readPage.bind(cooked),
          release: cooked.release.bind(cooked)
        });
        leases.push(prod.residency.retainQueryGeometry(undefined, 4096));
      }
      const sourceBytes = new Uint8Array(2 * GPU_INSTANCE_RECORD_STRIDE);
      for (const [ordinal, lease] of leases.entries()) {
        const far = ordinal === 0;
        const model = new Float32Array([
          2, 0, 0, 0,
          0, far ? -3 : 2, 0, 0,
          0, 0, 0.5, 0,
          far ? 4 : 2, far ? 1 : 0, 0, 1
        ]);
        sourceBytes.set(
          packGpuInstanceRecord({
            geometryRecordIndex: lease.assetReferenceBegin,
            geometryGeneration: lease.productGeneration,
            productTableSlot: lease.productTableSlot,
            instanceLifetimeGeneration: 5,
            materialHandle: far ? 47 : 31,
            flags: GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.VirtualGeometry | GPU_INSTANCE_FLAGS.CastsShadow,
            debugId: ordinal + 1,
            boundsSphere: [0, 0.5, 0.5, 1],
            boundsMin: [0, 0, 0],
            boundsMax: [0, 1, 1],
            currentObjectToWorld: model,
            previousObjectToWorld: model
          }),
          ordinal * GPU_INSTANCE_RECORD_STRIDE
        );
      }
      const source = {
        sourceSnapshot: makeBuf("R201 partial source", sourceBytes.byteLength, storage, sourceBytes),
        count: 2,
        records: makeBuf("R201 partial records", 256, storage),
        bounds: makeBuf("R201 partial bounds", 64, storage)
      };
      const identity = makeBuf("R201 partial identity", 32, storage, Uint32Array.of(1, 5, 0, 1, 2, 5, 0, 1));
      const trPipe = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: device.createShaderModule({ code: geometryQueryTransformsWgsl() }), entryPoint: "main" }
      });
      const trGroup = device.createBindGroup({
        layout: trPipe.getBindGroupLayout(0),
        entries: [source.sourceSnapshot, identity, source.records, source.bounds].map((value, binding) => ({
          binding,
          resource: { buffer: value }
        }))
      });
      // Retain ONLY far panel (ordinal 0) -> near panel (ordinal 1, x=2) is MISSING (rootNode = 0xffffffff)!
      queryMissingNear = await GiSceneQuery.create(device, source, leases.slice(0, 1), 1024 * 1024, undefined, undefined, true, false);
      await queryMissingNear.prepareShadow();

      // Encode transforms once
      {
        const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
        const p = cmd.gpu_encoder.beginComputePass();
        p.setPipeline(trPipe);
        p.setBindGroup(0, trGroup);
        p.dispatchWorkgroups(1);
        p.end();
        cmd.finish();
        await cmd.gpuDone;
      }

      // 3 test rays:
      // Ray 0: (0, 0.5, 0.25) -> (+1, 0, 0): hits MISSING near panel (x=2) in front of far panel (x=4) -> MUST BE UNRESOLVED (NEVER escaped, NEVER far hit!)
      // Ray 1: (0, -0.5, 0.25) -> (+1, 0, 0): misses near panel, hits RESIDENT far panel (x=4) -> MUST BE HIT ordinal 0 at t=4!
      // Ray 2: (0, 5.0, 0.25) -> (+1, 0, 0): misses both panels -> MUST BE ESCAPED!
      const testRays = packRayDump([
        { origin: [0, 0.5, 0.25], dir: [1, 0, 0], near: 0.001, far: 10, mask: 7 },
        { origin: [0, -0.5, 0.25], dir: [1, 0, 0], near: 0.001, far: 10, mask: 7 },
        { origin: [0, 5.0, 0.25], dir: [1, 0, 0], near: 0.001, far: 10, mask: 7 }
      ]);

      // 1) Core8 check
      const core8Res = await encodeAndReadCore8Dump(graphics, dumpCore8Pipe, queryMissingNear, testRays, 3);
      const core8F32 = new Float32Array(core8Res.buffer);
      assert.equal(core8Res[1], 0xfffffffe, `Core8 missing-near ray MUST return GI_COMPACT_UNRESOLVED (0xfffffffe), got 0x${core8Res[1].toString(16)}`);
      assert.equal(core8Res[5], 0, `Core8 resident-far ray MUST hit ordinal 0, got ${core8Res[5]}`);
      assert.ok(Math.abs(core8F32[4] - 4.0) < 1e-4, `Core8 resident-far hit distance expected 4.0, got ${core8F32[4]}`);
      assert.equal(core8Res[9], 0xffffffff, `Core8 empty-sky ray MUST escape (0xffffffff), got 0x${core8Res[9].toString(16)}`);

      // 2) Inline rfr_trace_ray check
      const inlineRayBuf = makeBuf("R201 inline rays", testRays.byteLength, storage, testRays);
      const inlineOutBuf = makeBuf("R201 inline out", 3 * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const inlineRead = makeBuf("R201 inline read", 3 * 16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      {
        const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
        const g1 = queryMissingNear.encodeInlineShadowGroup(cmd, dumpInlinePipe.getBindGroupLayout(1));
        assert.ok(g1 !== null);
        const g0 = device.createBindGroup({
          layout: dumpInlinePipe.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: inlineRayBuf } },
            { binding: 1, resource: { buffer: inlineOutBuf } }
          ]
        });
        const p = cmd.gpu_encoder.beginComputePass();
        p.setPipeline(dumpInlinePipe);
        p.setBindGroup(0, g0);
        p.setBindGroup(1, g1);
        p.dispatchWorkgroups(1);
        p.end();
        cmd.copyBufferToBuffer(inlineOutBuf, 0, inlineRead, 0, 3 * 16);
        cmd.finish();
        await cmd.gpuDone;
      }
      await inlineRead.mapAsync(GPUMapMode.READ);
      const inlineRes = new Uint32Array(inlineRead.getMappedRange().slice(0));
      inlineRead.unmap();
      // status encoding: 0=escaped, 1=hit, 2=unresolved
      assert.equal(inlineRes[0], 2, `Inline missing-near ray MUST return unresolved (2), got ${inlineRes[0]}`);
      assert.equal(inlineRes[4], 1, `Inline resident-far ray MUST return hit (1), got ${inlineRes[4]}`);
      assert.equal(inlineRes[8], 0, `Inline empty-sky ray MUST return escaped (0), got ${inlineRes[8]}`);

      // 3) Standalone shadow trace check
      const shRayData = new Float32Array((3 * GI_CWBVH8_SHADOW_RAY_BYTES) / 4);
      const shRayU32 = new Uint32Array(shRayData.buffer);
      const shSpecs = [
        [0, 0.5, 0.25, 0.001, 1, 0, 0, 10],
        [0, -0.5, 0.25, 0.001, 1, 0, 0, 10],
        [0, 5.0, 0.25, 0.001, 1, 0, 0, 10]
      ];
      for (let i = 0; i < 3; i++) {
        const b = i * (GI_CWBVH8_SHADOW_RAY_BYTES / 4);
        shRayData.set(shSpecs[i], b);
        shRayU32[b + 12] = 7;
      }
      const shRayBuf = makeBuf("R201 sh rays", shRayData.byteLength, storage, shRayData);
      const shHitBuf = makeBuf("R201 sh hits", 3 * GI_CWBVH8_SHADOW_HIT_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const shRead = makeBuf("R201 sh read", 3 * GI_CWBVH8_SHADOW_HIT_BYTES, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      {
        const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
        queryMissingNear.encodeShadow(cmd, shRayBuf, shHitBuf, 3, { mode: "opaque-omm" });
        cmd.copyBufferToBuffer(shHitBuf, 0, shRead, 0, 3 * GI_CWBVH8_SHADOW_HIT_BYTES);
        cmd.finish();
        await cmd.gpuDone;
      }
      await shRead.mapAsync(GPUMapMode.READ);
      const shRes = new Uint32Array(shRead.getMappedRange().slice(0));
      shRead.unmap();
      const strideW = GI_CWBVH8_SHADOW_HIT_BYTES / 4;
      assert.ok((shRes[4] & GI_CWBVH8_SHADOW_UNKNOWN) !== 0, `Shadow missing-near ray MUST set UNKNOWN bit, got 0x${shRes[4].toString(16)}`);
      assert.equal(shRes[strideW + 4] & GI_CWBVH8_SHADOW_UNKNOWN, 0, "Shadow resident-far ray must NOT set UNKNOWN");
      assert.equal(shRes[2 * strideW + 4], 0, "Shadow empty-sky ray must stay CLEAR (0)");

      unreadyNoEscapeResult = {
        core8MissingNear: "unresolved",
        core8ResidentFar: "hit-ordinal-0",
        core8Sky: "escaped",
        inlineMissingNear: "unresolved",
        shadowMissingNearUnknownBit: true
      };
    } finally {
      await device.queue.onSubmittedWorkDone();
      await queryMissingNear?.retire();
      for (const l of leases) l.release();
      for (const b of allocs) b.destroy();
      products.destroy();
      graphics.destroy();
    }
  }

  device.removeEventListener("uncapturederror", onErr);
  assert.deepEqual(gpuErrors, [], `R2.01 GPU errors: ${gpuErrors.join("; ")}`);

  return {
    gpuErrors,
    zeroConsumer: zeroConsumerResult,
    singleOwner: singleOwnerResult,
    unreadyNoEscape: unreadyNoEscapeResult
  };
}
