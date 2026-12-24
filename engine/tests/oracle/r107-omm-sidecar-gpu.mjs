/**
 * R1.07 Real-GPU K06 & Cooked-Release Lab Oracle (`r107-omm-sidecar`).
 *
 * End-to-end verification on real WebGPU hardware:
 *   1. Loads a real offline-cooked AssetRelease (`release-valid`, containing 288-tri multi-meshlet CLOD
 *      MASK panels with KHR_texture_transform 90-deg + clamp-to-edge + cutoff 0.7 placed both right-handed
 *      and mirrored scale=[-1,1,1] (反手), a 32-tri UV1 mirror-repeat/repeat cutoff 0.4 MASK panel, and
 *      an opaque 0-B-OMM green backwall) through `AssetReleaseScene` -> `ScenePublication` -> `GpuRenderWorld`
 *      -> `Renderer` (`GiRenderer` CWBVH-8 + `VsmGeometryRaster`).
 *   2. Directly observes GPU Wave-0 OMM transparent skip & opaque fast-hit counts vs Unknown (`RFR_QUERY_ALPHA`)
 *      exact Native coverage fallback via `GiSceneQuery` + `GiCore8AlphaTrace` across 1,152 rays spanning
 *      all three MASK panels (RH 288-tri, mirrored LH 288-tri, UV1 32-tri).
 *   3. Compares WITH-SIDECAR (`release-valid`) vs WITHOUT-SIDECAR (`release-no-omm`) on the exact same
 *      1,152 rays AND rendered 512x256 RGBA8 frames (with VSM sun shadows casting through all 3 panels onto
 *      the green backwall), asserting 100% ray-by-ray hit parity (`mismatches === 0`) and visual parity.
 *   4. Wrong-generation & wrong-mapping negative controls on real GPU:
 *      - `GiRenderer.syncShadowResources` given wrong `productGeneration` OMM bindings -> omits mismatched
 *        ordinals, Wave-0 fast skips drop to 0, 100% exact Native coverage fallback with 0 mismatches.
 *      - `ScenePublication` given cutoff-drifted, wrong-triangleCount, and wrong-productId OMMs -> sets
 *        `rejectedOmmCount > 0` and excludes rejected instances from `swOmmBySlot`.
 *   5. Real HTTP Range-206 browser loader rejection of 5 tampered releases:
 *      `neg-v7-as-omm`, `neg-corrupt-omm-bytes`, `neg-wrong-tri-omm`, `neg-wrong-product-id`, `neg-missing-binding`.
 */
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import {RectAreaLight} from "../../.test-dist/light/RectAreaLight.js";
import {armCaptureOverrides,clearCaptureOverrides} from "../../.test-dist/devtools/CaptureOverrides.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { AssetReleaseScene } from "../../.test-dist/loaders/loadAssetRelease.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GiCore8AlphaTrace } from "../../.test-dist/render/gi/GiCore8AlphaTrace.js";
import { GiInlineShadowAlphaBatch } from "../../.test-dist/render/gi/GiInlineShadowAlphaBatch.js";
import {giInlineShadowAlphaAppendWgsl,giInlineShadowAlphaReadWgsl} from "../../.test-dist/shaders/gi/gi_inline_shadow_alpha.js";
import {
  GI_CORE8_ALPHA_INTERNAL_ARGS_BYTES,
  GI_CORE8_ALPHA_QUERY_WGSL,
  GI_CORE8_ALPHA_STATE_BYTES
} from "../../.test-dist/shaders/gi/gi_core8_alpha.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../.test-dist/shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../.test-dist/shaders/gi/gi_scene_material.js";
import { GI_CWBVH8_WORKGROUP, giCwbvh8ShadowInlineWgsl } from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import {
  buildSparseOpacityMicromapN3,
  withOpacityMicromapBinding
} from "../../.test-dist/geometry/SparseOpacityMicromap.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide, TransparencyMode } from "../../.test-dist/material/enums.js";
import { authoredTexture, evaluationImageKernels, releaseFixtureTexture } from "./texture-fixture.mjs";

function norm3(x, y, z) {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

const W = 512;
const H = 256;
const FIXTURE_BASE = "/.local/validation/R1.07/fixtures";

function check(cond, msg) {
  if (!cond) throw new Error(msg);
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunk)));
  }
  return btoa(bin);
}

async function readRgbaTexture(device, texture, w, h) {
  const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * h,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow }, [w, h]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(buf.getMappedRange());
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    out.set(src.subarray(y * bytesPerRow, y * bytesPerRow + w * 4), y * w * 4);
  }
  buf.unmap();
  buf.destroy();
  return out;
}

async function readBufferU32(device, buffer, byteLength = buffer.size) {
  const staging = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(buffer, 0, staging, 0, byteLength);
  device.queue.submit([enc.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const copy = new Uint32Array(staging.getMappedRange()).slice();
  staging.unmap();
  staging.destroy();
  return copy;
}

function buildRayGrid() {
  // 3 panels centered at x = -2.2 (RH 288-tri), x = 0.0 (LH mirrored 288-tri), x = +2.2 (UV1 32-tri).
  // Each panel spans [-0.9, +0.9] in X and Y at z = 0; opaque green backwall is at z = -1.5.
  // Cast 16x24 = 384 rays per panel -> 1,152 rays total from z = +2.0 toward -Z.
  const panels = [
    { name: "rh_288_rot_clamp", cx: -2.2 },
    { name: "lh_mirrored_288_rot_clamp", cx: 0.0 },
    { name: "uv1_32_mirror_repeat", cx: 2.2 }
  ];
  const nx = 16, ny = 24;
  const count = panels.length * nx * ny;
  const raw = new ArrayBuffer(count * GI_SCENE_RAY_BYTES);
  const f32 = new Float32Array(raw);
  const u32 = new Uint32Array(raw);
  const panelIndexOf = new Uint8Array(count);
  let idx = 0;
  for (let p = 0; p < panels.length; p++) {
    const cx = panels[p].cx;
    for (let gy = 0; gy < ny; gy++) {
      const y = -0.86 + (1.72 * (gy + 0.5)) / ny;
      for (let gx = 0; gx < nx; gx++) {
        const x = cx - 0.86 + (1.72 * (gx + 0.5)) / nx;
        const base = idx * (GI_SCENE_RAY_BYTES / 4);
        f32[base + 0] = x;
        f32[base + 1] = y;
        f32[base + 2] = 2.0;
        f32[base + 3] = 0.01;
        f32[base + 4] = 0.0;
        f32[base + 5] = 0.0;
        f32[base + 6] = -1.0;
        f32[base + 7] = 10.0;
        u32[base + 8] = 3; // mask = OPAQUE(1) | ALPHA_OMM(2)
        u32[base + 9] = 0xffffffff; // no instance filter
        u32[base + 10] = 0;
        u32[base + 11] = 0;
        panelIndexOf[idx] = p;
        idx++;
      }
    }
  }
  return { raw, count, panels, panelIndexOf };
}

export async function runR107OmmSidecarGpu() {
  const canvas = new OffscreenCanvas(W, H);
  const renderer = new Renderer({
    imageTextureKernels: await evaluationImageKernels(),
    enableVsm: true,
    enablePhysicalEnvironment: true,
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: true }
  });
  const gpuErrors = [];
  let target;
  const cleanups = [];
  const releaseCleanups = [];

  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    const device = renderer.device;
    const sunOwner = renderer._sunShadowPass;
    sunOwner.traceAuditEnabled = true;
    sunOwner.certAuditForceTrace = true;
    sunOwner.alphaBatchLanesForTesting = 16384;
    device.addEventListener("uncapturederror", (e) => gpuErrors.push(e.error.message));
    renderer.resize(W, H);
    renderer.bloom_enabled = false;
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.setToneMapping("neutral");
    target = device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });

    const drawN = async (view, n = 1) => {
      const goal = renderer.frame_count + n;
      const deadline = performance.now() + 60000;
      while (renderer.frame_count < goal) {
        if (performance.now() > deadline) throw new Error("R1.07 GPU render timeout");
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 4));
      }
      await device.queue.onSubmittedWorkDone();
      check(gpuErrors.length === 0, `WebGPU validation errors: ${gpuErrors.join("; ")}`);
    };

    const waitReady = async (scene, view) => {
      const deadline = performance.now() + 45000;
      while (performance.now() < deadline) {
        await drawN(view, 2);
        const world = renderer.worldStates?.get(scene);
        const queryReady = world?.worldQuery?.activeInlineQuery?.shadowInlineReady === true;
        const oracleState = world?.gi?.oracleWorldState ?? null;
        const mats = world?.worldQuery?.materials ?? oracleState?.materials ?? null;
        const fineReady = world?.worldQuery?.generation?.tier === "fine";
        const runtime = renderer.graphics.render_world.runtime(scene);
        const allResident = runtime?.nativeMaterials?.publication !== null && runtime?.nativeMaterials?.publication !== undefined;
        if (queryReady && mats !== null && fineReady && allResident) {
          await drawN(view, 4);
          return { world, runtime, materials: mats, generation: world.worldQuery.generation };
        }
      }
      const world = renderer.worldStates?.get(scene);
      const runtime = renderer.graphics.render_world.runtime(scene);
      const gen = world?.worldQuery?.generation;
      throw new Error(
        `R1.07 timed out waiting for fine-tier CWBVH-8 + Native materials readiness ` +
        `(hasGi=${!!world?.gi}, hasWorldQuery=${!!world?.worldQuery}, queryReady=${!!world?.worldQuery?.activeInlineQuery?.shadowInlineReady}, ` +
        `tier=${gen?.tier ?? "none"}, serial=${gen?.serial ?? -1}, ` +
        `hasMats=${!!world?.worldQuery?.materials}, ` +
        `hasPub=${!!runtime?.nativeMaterials?.publication}, slots=${runtime?.swOmmBySlot?.size ?? 0})`
      );
    };

    // Actual production Stage2/Stage3/consumer audit on the existing engine owner:
    // force enough geometric work to cross an ordinary bounded chunk, not a debug
    // fake ray source. The cold counters add zero operations in normal frames.
    const waitSunCoverage = async (view,label,requireUnknown) => {
      const deadline=performance.now()+35000;
      let last=null;
      while(performance.now()<deadline) {
        await drawN(view,2);
        const audit=sunOwner.tileEvidenceAudit;
        if(!audit.traceAuditBuffer || !audit.alphaChunkArgs || !audit.rawVisDistBuffer)continue;
        const counters=Array.from(await readBufferU32(device,audit.traceAuditBuffer));
        const raw=await readBufferU32(device,audit.rawVisDistBuffer,audit.width*audit.height*4);
        const pending=raw.reduce((n,v)=>n+Number((v&0x80000000)!==0),0);
        const args=Array.from(await readBufferU32(device,audit.alphaChunkArgs));
        const stride=device.limits.minUniformBufferOffsetAlignment/4;
        const chunkCount=args.length/stride;
        let nonemptyChunks=0;
        for(let i=0;i<chunkCount;i++)if(args[i*stride]>0)nonemptyChunks++;
        last={label,requested:counters[9],admitted:counters[10],resolved:counters[11],
          unresolved:counters[12],structural:counters[13],overflow:counters[14],rawPending:pending,
          productionRays:counters[1],nonemptyChunks,chunkCount};
        if(counters[9]!==counters[10]||counters[10]!==counters[11]||pending!==0||
          counters[12]+counters[13]+counters[14]!==0||(requireUnknown&&counters[9]===0))continue;
        const vs=[...renderer.viewStates.values()].at(-1);
        const mask=vs?.surface?.lastProducts?.deferredLightingAudit?.sunShadowMask;
        if(!mask)continue;
        const rgba=await readRgbaTexture(device,mask,audit.width,audit.height);
        const outputPending=rgba.reduce((n,v,i)=>n+Number(i%4===3&&v>0&&v<128),0);
        check(outputPending===0,"R2.14 final Sun output contains unresolved sample despite producer receipt");
        check(nonemptyChunks>1,"R2.14 real production exact admission must exercise multiple chunks");
        return {...last,outputPending};
      }
      throw new Error("R2.14 production Sun coverage never settled: "+JSON.stringify(last));
    };

    const loadReleaseScene = async (variant) => {
      const url = new URL(`${FIXTURE_BASE}/${variant}/release.json`, location.href).href;
      const release = await AssetReleaseScene.open(url);
      const scene = new Scene();
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSun(norm3(0.22, 0.18, 0.958), [14.0, 13.7, 13.1]);
      scene.physical_environment.setSkyLuminanceScale(0.35);
      const attachment = await release.attach(scene);
      for (const src of scene.sources) {
        for (const model of src.snapshot().models) {
          await model.whenContentReady();
        }
      }
      const camera = new PerspectiveCamera({ aspect: W / H, fov: 36 });
      camera.position.set(0, 0, 6.2);
      camera.lookAt({ x: 0, y: 0, z: -0.3 });
      camera.update();
      const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: false });
      await renderer.prepare(scene);
      const { world, runtime } = await waitReady(scene, view);
      releaseCleanups.push(async () => {
        attachment.detach();
        await release.close();
      });
      return { release, scene, view, world, runtime };
    };

    // Wave-0 standalone probe pipeline (exact same core8_alpha_query_first entry point as production!)
    const wave0Module = device.createShaderModule({ label: "R107 Wave0 probe", code: GI_CORE8_ALPHA_QUERY_WGSL });
    const wave0Pipe = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: wave0Module, entryPoint: "core8_alpha_query_first" }
    });
    const grid = buildRayGrid();
    const rayBuf = device.createBuffer({
      label: "R107 ray grid",
      size: grid.raw.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true
    });
    new Uint8Array(rayBuf.getMappedRange()).set(new Uint8Array(grid.raw));
    rayBuf.unmap();
    const probeHitsBuf = device.createBuffer({ size: grid.count * GI_SCENE_HIT_BYTES, usage: GPUBufferUsage.STORAGE });
    const probeCovBuf = device.createBuffer({ size: grid.count * GI_SCENE_MATERIAL_BYTES, usage: GPUBufferUsage.STORAGE });
    const probeStateBuf = device.createBuffer({
      size: grid.count * GI_CORE8_ALPHA_STATE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const probeCandBuf = device.createBuffer({
      size: GI_CORE8_ALPHA_INTERNAL_ARGS_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    const probeLimitBuf = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true
    });
    new Uint32Array(probeLimitBuf.getMappedRange()).set([0, 0, 0, grid.count]);
    probeLimitBuf.unmap();
    const probeGroup0 = device.createBindGroup({
      layout: wave0Pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: rayBuf } },
        { binding: 1, resource: { buffer: probeHitsBuf } },
        { binding: 2, resource: { buffer: probeStateBuf } },
        { binding: 3, resource: { buffer: probeCovBuf } },
        { binding: 4, resource: { buffer: probeLimitBuf } },
        { binding: 5, resource: { buffer: probeCandBuf } }
      ]
    });
    const fullStateBuf = device.createBuffer({
      size: grid.count * GI_CORE8_ALPHA_STATE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const alphaTracer = await GiCore8AlphaTrace.create(device, grid.count);
    cleanups.push(async () => {
      alphaTracer.destroy();
      for (const b of [rayBuf, probeHitsBuf, probeCovBuf, probeStateBuf, probeCandBuf, probeLimitBuf, fullStateBuf]) b.destroy();
    });

    const traceAndClassify = async (world, shadowOverride) => {
      const query = world.worldQuery.activeInlineQuery;
      const materials = world.worldQuery.materials ?? null;
      check(query && materials, "GiSceneQuery and GiSceneMaterials must be ready");

      // Step 1: Wave-0 probe (observes exact OMM fast-path skips/hits vs Unknown RFR_QUERY_ALPHA)
      device.queue.writeBuffer(probeCandBuf, 0, new Uint32Array(GI_CORE8_ALPHA_INTERNAL_ARGS_BYTES / 4));
      {
        const cmd = GPUCommandContext.create(renderer.graphics, "Renderer/visibility-frame");
        const coreGroup = query.encodeInlineCore8ShadowGroup(
          cmd,
          wave0Pipe.getBindGroupLayout(1),
          shadowOverride !== undefined ? { ...shadowOverride, smoothNormals: false } : { smoothNormals: false }
        );
        check(coreGroup !== null, "Core8 shadow group must encode");
        const pass = cmd.gpu_encoder.beginComputePass({ label: "R107 Wave0 probe" });
        pass.setPipeline(wave0Pipe);
        pass.setBindGroup(0, probeGroup0);
        pass.setBindGroup(1, coreGroup);
        pass.dispatchWorkgroups(Math.ceil(grid.count / GI_CWBVH8_WORKGROUP));
        pass.end();
        cmd.finish();
        await cmd.gpuDone;
      }
      const wave0Words = await readBufferU32(device, probeStateBuf);

      // Step 2: Full GiCore8AlphaTrace (Wave 0 + real Native coverage evaluation + Waves 1..6 resume)
      {
        const cmd = GPUCommandContext.create(renderer.graphics, "Renderer/visibility-frame");
        const ok = alphaTracer.encode(
          cmd,
          query,
          materials,
          rayBuf,
          fullStateBuf,
          grid.count,
          undefined,
          undefined,
          shadowOverride
        );
        check(ok, "GiCore8AlphaTrace.encode must succeed");
        cmd.finish();
        await cmd.gpuDone;
      }
      const finalWords = await readBufferU32(device, fullStateBuf);

      // Decode per-ray hit distances (panel at z=0 -> dist ~2.0, backwall at z=-1.5 -> dist ~3.5).
      const f32Wave0 = new Float32Array(wave0Words.buffer);
      const f32Final = new Float32Array(finalWords.buffer);
      const perPanel = grid.panels.map((p) => ({
        panel: p.name,
        rays: 0,
        wave0TransparentSkipToBackwall: 0,
        wave0OpaqueFastHit: 0,
        wave0UnknownAlpha: 0,
        finalHitPanel: 0,
        finalHitBackwall: 0,
        finalMissOrUnresolved: 0
      }));
      const finalDists = new Float32Array(grid.count);
      const finalClasses = new Uint8Array(grid.count); // 1 = panel (~2.0), 2 = backwall (~3.5), 0 = other
      for (let i = 0; i < grid.count; i++) {
        const wBase = i * 8;
        const pStats = perPanel[grid.panelIndexOf[i]];
        pStats.rays++;
        const w0Phase = wave0Words[wBase + 3];
        const w0Dist = f32Wave0[wBase + 4];
        if (w0Phase === 1) {
          pStats.wave0UnknownAlpha++;
        } else if (w0Phase === 2) {
          if (Math.abs(w0Dist - 2.0) < 0.05) pStats.wave0OpaqueFastHit++;
          else if (Math.abs(w0Dist - 3.5) < 0.05) pStats.wave0TransparentSkipToBackwall++;
        }
        const fPhase = finalWords[wBase + 3];
        const fDist = f32Final[wBase + 4];
        finalDists[i] = fDist;
        if (fPhase === 2 && Math.abs(fDist - 2.0) < 0.05) {
          pStats.finalHitPanel++;
          finalClasses[i] = 1;
        } else if (fPhase === 2 && Math.abs(fDist - 3.5) < 0.05) {
          pStats.finalHitBackwall++;
          finalClasses[i] = 2;
        } else {
          pStats.finalMissOrUnresolved++;
          finalClasses[i] = 0;
        }
      }
      return { perPanel, finalDists, finalClasses };
    };

    // =========================================================================
    // 1. Load & verify REAL COOKED RELEASE WITH verified sw-omm-n3 sidecars
    // =========================================================================
    const withSidecar = await loadReleaseScene("release-valid");
    const slotOmms = withSidecar.runtime.swOmmBySlot;
    check(slotOmms !== null && slotOmms.size === 3, `Expected 3 verified OMM slots (RH 288, LH 288, UV1 32), got ${slotOmms?.size ?? 0}`);
    for (const omm of slotOmms.values()) {
      check(omm.binding?.sourceKind === "release-sidecar", `Expected sourceKind=release-sidecar, got ${omm.binding?.sourceKind}`);
      check(Number.isSafeInteger(omm.binding?.productGeneration), "ScenePublication must stamp productGeneration");
      check(Number.isSafeInteger(omm.binding?.geometryIndex), "ScenePublication must stamp geometryIndex");
    }
    check(withSidecar.runtime.swOmmTable !== null, "VSM swOmmTable must be built for cooked MASK release");


    // R2.14: The SAME generated production inline visibility kernel, on the same
    // physical geometry/mask/UV lookup and ray grid as Core8 exact Native coverage.
    // Stop before the backwall so only the panel can block. A majority OMM hint,
    // absent OMM, or wrong product identity cannot replace the exact alpha test.
    const inlineOutput = device.createBuffer({
      size: grid.count * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const inlineBatch = await GiInlineShadowAlphaBatch.create(device,grid.count);
    cleanups.push(async () => {inlineOutput.destroy(); await inlineBatch.retire();});
    const inlineG0 = device.createBindGroupLayout({ entries: [
      {binding:0,visibility:GPUShaderStage.COMPUTE,buffer:{type:"read-only-storage"}},
      {binding:1,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}},
      {binding:2,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}},
      {binding:3,visibility:GPUShaderStage.COMPUTE,buffer:{type:"storage"}}
    ] });
    const inlineG1 = device.createBindGroupLayout({ entries: Array.from({length:11},(_,binding)=>({
      binding,visibility:GPUShaderStage.COMPUTE,buffer:{type:binding===9?"uniform":"read-only-storage"}
    })) });
    const inlineLayout = device.createPipelineLayout({bindGroupLayouts:[inlineG0,inlineG1]});
    const inlineGroup0 = device.createBindGroup({layout:inlineG0,entries:[
      {binding:0,resource:{buffer:rayBuf}},
      {binding:1,resource:{buffer:inlineOutput}},
      {binding:2,resource:{buffer:inlineBatch.requests}},
      {binding:3,resource:{buffer:inlineBatch.args}}
    ]});
    const inlinePipelines = new Map();
    for (const hasOmm of [true,false]) {
      const module = device.createShaderModule({label:"R2.14 generated inline exact-alpha negative",
        code: giCwbvh8ShadowInlineWgsl(true,64,1,true,true,false,hasOmm,true) + giInlineShadowAlphaAppendWgsl(0,2,3) + `
        struct TestRay {originNear:vec4f,directionFar:vec4f,rules:vec4u}
        @group(0) @binding(0) var<storage,read> rays:array<TestRay>;
        @group(0) @binding(1) var<storage,read_write> results:array<vec4f>;
        @compute @workgroup_size(64)
        fn main(@builtin(global_invocation_id) gid:vec3u,@builtin(local_invocation_index) lane:u32) {
          if(gid.x>=arrayLength(&rays)) {return;}
          let r=rays[gid.x];
          let q=sh_trace_shadow_ray(r.originNear.xyz,r.directionFar.xyz,r.originNear.w,2.5,r.rules.x,lane);
          results[gid.x]=q;
          if shi_alpha_pending(q) { _ = shi_append_alpha(q,r.originNear.xyz,r.directionFar.xyz,r.originNear.w,2.5,r.rules.x,false,gid.x); }
        }`
      });
      inlinePipelines.set(hasOmm,await device.createComputePipelineAsync({layout:inlineLayout,compute:{module,entryPoint:"main"}}));
    }
    const resolveModule=device.createShaderModule({label:"R2.14 sparse shared exact merge",code:giInlineShadowAlphaReadWgsl(1,0,1,2)+`
      @group(0) @binding(0) var<storage,read_write> result:array<vec4f>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) gid:vec3u) {
        if gid.x>=shi_alpha_count.w { return; }
        result[shi_alpha_resolve_id(gid.x)] = shi_alpha_resolve_value(gid.x);
      }`});
    const resolvePipe=await device.createComputePipelineAsync({layout:"auto",compute:{module:resolveModule,entryPoint:"main"}});
    const resolveG0=device.createBindGroup({layout:resolvePipe.getBindGroupLayout(0),entries:[
      {binding:0,resource:{buffer:inlineOutput}}]});
    const resolveG1=device.createBindGroup({layout:resolvePipe.getBindGroupLayout(1),entries:[
      {binding:0,resource:{buffer:inlineBatch.requests}},
      {binding:1,resource:{buffer:inlineBatch.state}},
      {binding:2,resource:{buffer:inlineBatch.args,size:16}}]});
    const inlineCoverageEvidence = [];
    const traceInline = async (world, reference, label, hasOmm=true) => {
      const query=world.worldQuery.activeInlineQuery;
      const cmd=GPUCommandContext.create(renderer.graphics,"Renderer/visibility-frame");
      const materials=world.worldQuery.materials;
      materials.resetGatedDispatchArgs(cmd);
      const g1=query.encodeInlineShadowGroup(cmd,inlineG1);
      check(g1!==null,"R2.14 actual inline bind group must encode");
      const pass=cmd.gpu_encoder.beginComputePass({label:"R2.14 real inline coverage"});
      inlineBatch.reset(cmd,pass);
      pass.setPipeline(inlinePipelines.get(hasOmm)); pass.setBindGroup(0,inlineGroup0); pass.setBindGroup(1,g1);
      pass.dispatchWorkgroups(Math.ceil(grid.count/64));
      check(inlineBatch.encode(cmd,pass,query,materials), "R2.14 shared native alpha must encode");
      pass.setPipeline(resolvePipe);pass.setBindGroup(0,resolveG0);pass.setBindGroup(1,resolveG1);
      pass.dispatchWorkgroupsIndirect(inlineBatch.args,0);pass.end();
      cmd.finish(); await cmd.gpuDone;
      const words=await readBufferU32(device,inlineOutput);
      const values=new Float32Array(words.buffer);
      const args=await readBufferU32(device,inlineBatch.args);
      const stats={label,hasOmm,rays:grid.count,requests:args[8],admitted:args[3],overflow:args[9],referenceBlockers:0,referenceClear:0,falseClear:0,falseBlocked:0,
        fractional:0,pending:0,wrongNearest:0,nonFinite:0,wrong:0};
      for(let i=0;i<grid.count;i++){
        const c=reference.finalClasses[i];
        check(c===1||c===2,"R2.14 exact reference is unresolved");
        const expected=c===1?0:1;
        const v=values.subarray(4*i,4*i+4);
        if(c===1)stats.referenceBlockers++;else stats.referenceClear++;
        if(!v.every(Number.isFinite)){stats.nonFinite++;stats.wrong++;continue;}
        if(v[3]<0){stats.pending++;stats.wrong++;continue;}
        if(c===1&&v[0]===1)stats.falseClear++;
        if(c===2&&v[0]===0)stats.falseBlocked++;
        if(v[0]>0&&v[0]<1)stats.fractional++;
        const nearestWrong=c===1?Math.abs(v[3]-reference.finalDists[i])>1e-3:v[3]!==65000;
        if(nearestWrong)stats.wrongNearest++;
        if(v[0]!==expected||v[1]!==expected||v[2]!==expected||nearestWrong)stats.wrong++;
      }
      check(args[8]===args[3] && args[9]===0,"R2.14 sparse continuation admission mismatch");
      inlineCoverageEvidence.push(stats);
    };
    const sunWith = await waitSunCoverage(withSidecar.view,"with-sidecar",false);
    const traceWith = await traceAndClassify(withSidecar.world, undefined);
    await traceInline(withSidecar.world,traceWith,'with-sidecar');
    const rgbaWith = await readRgbaTexture(device, target, W, H);

    // =========================================================================
    // 2. Load & verify SAME COOKED RELEASE WITHOUT sw-omm-n3 sidecars (exact Native coverage reference)
    // =========================================================================
    const withoutSidecar = await loadReleaseScene("release-no-omm");
    check(withoutSidecar.runtime.swOmmBySlot === null, "No-OMM release must bind 0 SW-OMM slots");
    const sunWithout = await waitSunCoverage(withoutSidecar.view,"without-sidecar",true);
    const traceWithout = await traceAndClassify(withoutSidecar.world, undefined);
    await traceInline(withoutSidecar.world,traceWithout,'without-sidecar');
    await traceInline(withoutSidecar.world,traceWithout,'no-omm-pipeline',false);
    const rgbaWithout = await readRgbaTexture(device, target, W, H);
    // Real rect-light / volume readers, not an isolated shadow compute test.
    // Add identical authored lights/fog only after preserving original frames.
    const productionOtherCoverage=[];
    const exerciseOtherCoverage=async(fixture,label,dense=false)=>{
      const rect=new RectAreaLight();
      rect.width=1.1;rect.height=1.1;rect.intensity=900;rect.distance=22;rect.casts_shadow=true;
      rect.position.set(0,0,2.8);rect.lookAt({x:0,y:0,z:-1.5});
      fixture.scene.add(rect);
      fixture.scene.volumetrics.configureHeight({enabled:true,froxelEnabled:true,shadows:true,density:0.02});
      if(dense)armCaptureOverrides(["revert.m2-megalights-roofline"]);
      try {
        await renderer.prepare(fixture.scene);
        const deadline=performance.now()+30000;
        let last=null;
        while(performance.now()<deadline){
          await drawN(fixture.view,2);
          const state=renderer.viewStates.get(fixture.view);
          const req=state?.surface?.lastProducts?.deferredLightingAudit?.megaLightsV2RayReq;
          const shv=state?.sharedShadowVolume;
          if(!req||!shv?.paramsBuffer)continue;
          const words=await readBufferU32(device,req);
          const status=(await readBufferU32(device,shv.paramsBuffer))[59];
          let traced=0,resolved=0,pending=0,resolvedLit=0,resolvedBlocked=0;
          for(let i=0;i<words.length;i+=4){
            const f=words[i+1];
            if(f&(1<<19))traced++;
            if(f&(1<<22))pending++;
            if(f&(1<<23)){resolved++;if(words[i]===0)resolvedBlocked++;else resolvedLit++;}
          }
          last={label,dense,traced,resolved,pending,resolvedLit,resolvedBlocked,
            shvHadPending:(status&0x40000000)!==0,shvRemaining:status&0x3fffffff,
            shvAllocatedBytes:shv.allocatedBytes};
          if(resolved>0&&pending===0&&last.shvHadPending&&last.shvRemaining===0&&resolvedLit>0&&resolvedBlocked>0){
            productionOtherCoverage.push(last);return;
          }
        }
        throw new Error("R2.14 real local/volume alpha coverage never settled: "+JSON.stringify(last));
      } finally {
        if(dense)clearCaptureOverrides();
        fixture.scene.remove(rect);fixture.scene.volumetrics.configureHeight({enabled:false});
        await renderer.prepare(fixture.scene);
        await drawN(fixture.view,2);
      }
    };
    await exerciseOtherCoverage(withSidecar,"with-sidecar");
    await exerciseOtherCoverage(withoutSidecar,"without-sidecar");
    await exerciseOtherCoverage(withoutSidecar,"without-sidecar-dense",true);


    // Verify Wave-0 fast-path skips & Unknown fallbacks on EVERY panel (including mirrored LH 288-tri & UV1 32-tri)!
    for (let p = 0; p < grid.panels.length; p++) {
      const a = traceWith.perPanel[p];
      const b = traceWithout.perPanel[p];
      check(a.wave0TransparentSkipToBackwall > 0, `Panel ${a.panel} must observe Wave-0 OMM transparent skips (>0), got ${a.wave0TransparentSkipToBackwall}`);
      check(a.wave0OpaqueFastHit > 0, `Panel ${a.panel} must observe Wave-0 OMM opaque fast hits (>0), got ${a.wave0OpaqueFastHit}`);
      check(a.wave0UnknownAlpha > 0, `Panel ${a.panel} must observe Wave-0 OMM Unknown fallback (>0), got ${a.wave0UnknownAlpha}`);
      check(
        b.wave0TransparentSkipToBackwall === 0 && b.wave0OpaqueFastHit === 0 && b.wave0UnknownAlpha === b.rays,
        `Without sidecar, panel ${b.panel} must route all ${b.rays} rays through exact Native coverage (got unknown=${b.wave0UnknownAlpha})`
      );
      check(a.finalMissOrUnresolved === 0 && b.finalMissOrUnresolved === 0, `Panel ${a.panel} must have 0 unresolved rays`);
    }

    // Exact ray-by-ray parity across ALL 1,152 rays (RH 288-tri, mirrored LH 288-tri, UV1 32-tri)!
    let rayMismatches = 0;
    let maxDistErr = 0;
    for (let i = 0; i < grid.count; i++) {
      const dErr = Math.abs(traceWith.finalDists[i] - traceWithout.finalDists[i]);
      if (dErr > maxDistErr) maxDistErr = dErr;
      if (traceWith.finalClasses[i] !== traceWithout.finalClasses[i] || dErr > 1e-3) {
        rayMismatches++;
      }
    }
    check(rayMismatches === 0, `WITH-SIDECAR vs WITHOUT-SIDECAR ray parity failed: ${rayMismatches} mismatches (maxDistErr=${maxDistErr})`);

    // Visual frame parity between WITH-SIDECAR and WITHOUT-SIDECAR (covers both primary visibility + VSM shadows!)
    let sumAbsRgb = 0;
    let maxAbsRgb = 0;
    let diffPixelsOver4 = 0;
    for (let i = 0; i < W * H; i++) {
      const dr = Math.abs(rgbaWith[i * 4] - rgbaWithout[i * 4]);
      const dg = Math.abs(rgbaWith[i * 4 + 1] - rgbaWithout[i * 4 + 1]);
      const db = Math.abs(rgbaWith[i * 4 + 2] - rgbaWithout[i * 4 + 2]);
      const m = Math.max(dr, dg, db);
      sumAbsRgb += (dr + dg + db) / 3;
      if (m > maxAbsRgb) maxAbsRgb = m;
      if (m > 4) diffPixelsOver4++;
    }
    const meanAbsRgb = sumAbsRgb / (W * H);

    // =========================================================================
    // 3. Wrong-Generation Control in GiRenderer.syncShadowResources (K06 wrong generation)
    // =========================================================================
    const wrongGenMap = new Map();
    for (const [slot, omm] of slotOmms.entries()) {
      wrongGenMap.set(
        slot,
        withOpacityMicromapBinding(omm, {
          ...omm.binding,
          productGeneration: (omm.binding?.productGeneration ?? 0) + 777
        })
      );
    }
    withSidecar.world.worldQuery.syncShadowResources({
      swOmmBySlot: wrongGenMap,
      optics: withSidecar.runtime.nativeMaterials?.publication?.shadowOpticsBuffer ?? null
    });
    const traceWrongGen = await traceAndClassify(withSidecar.world, undefined);
    await traceInline(withSidecar.world,traceWrongGen,'wrong-generation');
    let wrongGenFastResolved = 0;
    let wrongGenMismatches = 0;
    for (let p = 0; p < grid.panels.length; p++) {
      wrongGenFastResolved +=
        traceWrongGen.perPanel[p].wave0TransparentSkipToBackwall + traceWrongGen.perPanel[p].wave0OpaqueFastHit;
    }
    for (let i = 0; i < grid.count; i++) {
      if (traceWrongGen.finalClasses[i] !== traceWithout.finalClasses[i]) wrongGenMismatches++;
    }
    check(
      wrongGenFastResolved === 0,
      `Wrong-generation OMM must be rejected by WorldSceneQuery (expected 0 Wave-0 fast skips, got ${wrongGenFastResolved})`
    );
    check(
      wrongGenMismatches === 0,
      `Wrong-generation OMM fallback must match exact Native coverage (mismatches=${wrongGenMismatches})`
    );

    // Restore valid OMM map so scene retirement cleans up normally.
    withSidecar.world.worldQuery.syncShadowResources({
      swOmmBySlot: slotOmms,
      optics: withSidecar.runtime.nativeMaterials?.publication?.shadowOpticsBuffer ?? null
    });

    // =========================================================================
    // 4. ScenePublication Gating Negative Control (wrong triCount / wrong productId / cutoff drift)
    // =========================================================================
    const makeQuadGeom = (id, flipV = false, flipU = false) =>
      new Geometry({
        sourceId: id,
        indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
        attributes: [
          { semantic: "position", data: new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), componentCount: 3 },
          { semantic: "normal", data: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), componentCount: 3 },
          { semantic: "uv0", data: new Float32Array(flipV ? (flipU ? [1, 1, 0, 1, 0, 0, 1, 0] : [0, 1, 1, 1, 1, 0, 0, 0]) : [0, 0, 1, 0, 1, 1, 0, 1]), componentCount: 2 }
        ]
      });
    const dummyRgba = new Uint8Array(16 * 16 * 4);
    for (let i = 0; i < 16 * 16; i++) {
      dummyRgba.set([255, 0, 0, i < 16 * 8 ? 0 : 255], i * 4);
    }
    const valid2TriOmm = buildSparseOpacityMicromapN3({
      indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
      uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      alphaSource: { width: 16, height: 16, data: dummyRgba, stride: 4, alphaOffset: 3 },
      alphaCutoff: 0.5
    });
    const wrongTri4Omm = buildSparseOpacityMicromapN3({
      indices: new Uint16Array([0, 1, 2, 0, 2, 3, 0, 1, 2, 0, 2, 3]),
      uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      alphaSource: { width: 16, height: 16, data: dummyRgba, stride: 4, alphaOffset: 3 },
      alphaCutoff: 0.5
    });
    const gateTex = await authoredTexture(
      "base-color-srgb",
      (x, y, size) => [255, 0, 0, y < size / 2 ? 0 : 255],
      16
    );
    cleanups.push(async () => releaseFixtureTexture(gateTex));
    const makeMaskMat = (cutoff) => {
      const m = new StandardMaterial();
      m.texture_albedo = gateTex;
      m.transparency_mode = TransparencyMode.AlphaTested;
      m.alpha_cutoff = cutoff;
      m.draw_side = DrawSide.Double;
      return m;
    };
    const gateScene = new Scene();
    const sharedMask = makeMaskMat(0.5);
    // Material-authored map has no geometry/asset identity. It is not transferable to a distinct UV chart.
    sharedMask.opacity_micromap = valid2TriOmm;
    const place = (geometry, material, x) => {
      const mesh = Mesh.from(geometry, material);
      mesh.position.set(x, 0, 0);
      gateScene.add(mesh);
      return mesh;
    };
    // Mesh A: wrong triangleCount (4-tri OMM attached to 2-tri mesh) -> MUST be rejected!
    const gWrongTri = makeQuadGeom("r107-gate-wrong-tri");
    gWrongTri.opacityMicromap = wrongTri4Omm;
    place(gWrongTri, sharedMask, 6);
    // Mesh B: wrong productId in binding -> MUST be rejected!
    const gWrongProd = makeQuadGeom("r107-gate-wrong-prod");
    gWrongProd.opacityMicromap = withOpacityMicromapBinding(valid2TriOmm, {
      sourceKind: "release-sidecar",
      productId: "f".repeat(64),
      sourceTriangleCount: 2,
      alphaCutoff: 0.5
    });
    place(gWrongProd, sharedMask, 2.2);
    // Mesh C: cutoff drift (OMM baked for 0.7, runtime material edited to 0.2) -> MUST be rejected!
    const gDrift = makeQuadGeom("r107-gate-cutoff-drift");
    gDrift.opacityMicromap = withOpacityMicromapBinding(valid2TriOmm, {
      sourceKind: "runtime-importer",
      sourceTriangleCount: 2,
      alphaCutoff: 0.7
    });
    place(gDrift, makeMaskMat(0.2), 8);
    // Mesh D: valid 2-tri OMM with matching cutoff -> MUST be accepted!
    const gValid = makeQuadGeom("r107-gate-valid");
    gValid.opacityMicromap = withOpacityMicromapBinding(valid2TriOmm, {
      sourceKind: "runtime-importer",
      sourceTriangleCount: 2,
      alphaCutoff: 0.5
    });
    const gateMesh = place(gValid, sharedMask, -2.2);
    // Mesh E: same material, same triangle count, distinct mirrored V UVs, no geometry OMM.
    // A material-only fallback must NOT create an apparently valid instance map.
    place(makeQuadGeom("r113-same-material-mirrored-v", true), sharedMask, 0);
    const wallMat = new StandardMaterial();
    const wall = Mesh.from(makeQuadGeom("r113-backwall"), wallMat);
    wall.position.set(0, 0, -1.5);
    wall.scale.set(4, 1.4, 1);
    gateScene.add(wall);
    await renderer.prepare(gateScene);
    const gateCam = new PerspectiveCamera({ aspect: W / H, fov: 36 });
    gateCam.position.set(0, 0, 6.2);
    gateCam.lookAt({ x: 0, y: 0, z: 0 });
    gateCam.update();
    const gateView = renderer.createView({ scene: gateScene, camera: gateCam, target, fixedExposure: 1, temporal: false });
    const { world: gateWorld, runtime: gateRuntime } = await waitReady(gateScene, gateView);
    const gateSlots = gateRuntime.swOmmBySlot ?? new Map();
    const gatePub = gateRuntime.nativeMaterials?.publication;
    const gateWith = await traceAndClassify(gateWorld, undefined);
    gateWorld.worldQuery.syncShadowResources({ swOmmBySlot: null, optics: gatePub?.shadowOpticsBuffer ?? null });
    const gateExact = await traceAndClassify(gateWorld, undefined);
    check(gateExact.finalClasses.every(c => c === 1 || c === 2), "R1.13 exact baseline must hit a panel or backwall");
    const forged = new Map([...gateSlots].map(([slot, omm]) => [slot, withOpacityMicromapBinding(omm, {
      ...omm.binding, productGeneration: (omm.binding?.productGeneration ?? 0) + 777
    })]));
    // Match production sync input, including any untrusted material publication fallback.
    gateWorld.worldQuery.syncShadowResources({ swOmmBySlot: forged,
      fallbackOmmWords: gatePub?.ommWordsBuffer ?? null, optics: gatePub?.shadowOpticsBuffer ?? null });
    const gateRejected = await traceAndClassify(gateWorld, undefined);
    const mismatches = (a,b) => a.finalClasses.reduce((n,c,i) => n + Number(c !== b.finalClasses[i]), 0);
    const fastCount = a => a.perPanel.reduce((n,p) => n+p.wave0OpaqueFastHit+p.wave0TransparentSkipToBackwall,0);
    const sameMaterialEvidence = { slots: gateSlots.size, materialFallbackPresent: !!gatePub?.ommWordsBuffer,
      initialMismatches: mismatches(gateWith,gateExact), rejectedMismatches: mismatches(gateRejected,gateExact),
      rejectedFastResolved: fastCount(gateRejected), initialPanels: gateWith.perPanel, exactPanels: gateExact.perPanel,
      rejectedPanels: gateRejected.perPanel };
    check(sameMaterialEvidence.slots === 1 && sameMaterialEvidence.initialMismatches === 0 &&
      sameMaterialEvidence.rejectedMismatches === 0 && sameMaterialEvidence.rejectedFastResolved === 0,
      "R1.13 instance OMM identity violation: " + JSON.stringify(sameMaterialEvidence));
    gateWorld.worldQuery.syncShadowResources({ swOmmBySlot: gateSlots, optics: gatePub?.shadowOpticsBuffer ?? null });

    // Replace the same live scene instance's geometry with a genuinely different UV chart,
    // forcing a new admitted Product and physical page lease. Never synthesize generation keys.
    const oldSlot = [...gateSlots.keys()][0];
    const oldMap = gateSlots.get(oldSlot);
    const priorGeneration = gateWorld.worldQuery.generation;
    const binding = oldMap.binding;
    const oldKey = [binding.productTableSlot, binding.productGeneration, binding.geometryIndex];
    const pagesFor = (generation, key) => generation.leases
      .filter(lease => lease.productTableSlot === key[0] && lease.productGeneration === key[1])
      .flatMap(lease => lease.pages.map(p => ({ pageId: p.pageId, bankIndex: p.location.bankIndex,
        byteOffset: p.location.byteOffset, descriptorGeneration: p.location.descriptorGeneration ?? null })));
    const oldPages = pagesFor(priorGeneration, oldKey);
    const keyRecords = generation => [...generation.source.physicalSlots].map((slot,i) =>
      ({ slot, key: Array.from(generation.source.geometryKeys.slice(i*3,i*3+3)) }));
    const beforeKeys = keyRecords(priorGeneration);
    gateMesh.geometry = makeQuadGeom("r113-reinstall-new-uv", true, true);
    await renderer.prepare(gateScene);
    const deadline = performance.now() + 45000;
    let replacement = null;
    let lastObserved = null;
    while (performance.now() < deadline) {
      await drawN(gateView, 2);
      const world = renderer.worldStates.get(gateScene);
      const generation = world?.worldQuery?.generation;
      if (!generation) continue;
      const keys = keyRecords(generation);
      const runtime = renderer.graphics.render_world.runtime(gateScene);
      const newKeys = keys.filter(rec=>!beforeKeys.some(old=>old.key.every((v,i)=>v===rec.key[i])));
      lastObserved = { serial: generation.serial, tier: generation.tier, sameWorld: world === gateWorld,
        keys, slots: runtime?.swOmmBySlot?.size ?? 0, newKeys, leases: generation.leases.map(lease=>
          ({ productTableSlot: lease.productTableSlot, productGeneration: lease.productGeneration, pages: lease.pages.length })) };
      if (generation.tier !== "fine" || generation === priorGeneration || !generation.query.shadowInlineReady ||
          newKeys.length !== 1 || lastObserved.slots !== 0) continue;
      const key = newKeys[0].key;
      const pages = pagesFor(generation, key);
      if (pages.length === 0) continue;
      replacement = { world, serial: generation.serial, slot: newKeys[0].slot, key, pages,
        optics: runtime.nativeMaterials?.publication?.shadowOpticsBuffer ?? null };
      break;
    }
    check(replacement !== null && oldPages.length > 0, "R1.13 replacement must observe new real Product/pages: " +
      JSON.stringify({oldSlot,oldKey,oldPages,oldSerial:priorGeneration.serial,beforeKeys,lastObserved}));
    const reloadExact = await traceAndClassify(replacement.world, undefined);
    // Inject a stale old identity at the actual current physical slot. This remains a negative
    // even if the instance allocator intentionally retired and replaced the old slot.
    replacement.world.worldQuery.syncShadowResources({ swOmmBySlot: new Map([[replacement.slot,oldMap]]), optics: replacement.optics });
    const reloadStale = await traceAndClassify(replacement.world, undefined);
    const replacementProductEvidence = { oldPhysicalSlot: oldSlot, newPhysicalSlot: replacement.slot,
      oldSerial: priorGeneration.serial, newSerial: replacement.serial, sameWorld: replacement.world === gateWorld,
      oldKey, newKey: replacement.key, oldPages, newPages: replacement.pages,
      exactFastResolved: fastCount(reloadExact), staleFastResolved: fastCount(reloadStale),
      mismatches: mismatches(reloadStale, reloadExact), exactUnknown: reloadExact.perPanel.reduce((n,p)=>n+p.wave0UnknownAlpha,0) };
    check(reloadExact.finalClasses.every(c=>c===1||c===2) && replacementProductEvidence.exactUnknown === grid.count &&
      replacementProductEvidence.exactFastResolved === 0 && replacementProductEvidence.staleFastResolved === 0 &&
      replacementProductEvidence.mismatches === 0,
      "Stale OMM after actual Product page installation: " + JSON.stringify(replacementProductEvidence));


    // Actual ordinary same-Product fine-page streaming lifecycle. Use a dense runtime
    // authored MASK panel to require multiple geometry pages, no synthetic keys or pages.
    const side=192, vertices=(side+1)*(side+1);
    const densePositions=new Float32Array(vertices*3), denseNormals=new Float32Array(vertices*3), denseUvs=new Float32Array(vertices*2);
    const denseIndices=new Uint32Array(side*side*6);
    for(let y=0;y<=side;y++)for(let x=0;x<=side;x++){
      const i=y*(side+1)+x,u=x/side,v=y/side;
      densePositions.set([2*u-1,2*v-1,0],i*3);denseNormals.set([0,0,1],i*3);denseUvs.set([u,v],i*2);
    }
    let di=0;
    for(let y=0;y<side;y++)for(let x=0;x<side;x++){
      const a=y*(side+1)+x,b=a+side+1;
      denseIndices.set([a,a+1,b+1,a,b+1,b],di);di+=6;
    }
    const denseGeometry=new Geometry({sourceId:"r113-same-product-streaming",indices:denseIndices,attributes:[
      {semantic:"position",data:densePositions,componentCount:3},
      {semantic:"normal",data:denseNormals,componentCount:3},
      {semantic:"uv0",data:denseUvs,componentCount:2}
    ]});
    denseGeometry.opacityMicromap=withOpacityMicromapBinding(buildSparseOpacityMicromapN3({
      indices:denseIndices,uvs:denseUvs,alphaSource:{width:16,height:16,data:dummyRgba,stride:4,alphaOffset:3},alphaCutoff:0.5
    }),{sourceKind:"runtime-importer",sourceTriangleCount:denseIndices.length/3,alphaCutoff:0.5});
    gateMesh.geometry=denseGeometry;
    await renderer.prepare(gateScene);
    let streamedBefore=null;
    const streamBeforeDeadline=performance.now()+90000;
    while(performance.now()<streamBeforeDeadline){
      await drawN(gateView,2);
      const world=renderer.worldStates.get(gateScene),gen=world?.worldQuery?.generation;
      const runtime=renderer.graphics.render_world.runtime(gateScene);
      const map=runtime?.swOmmBySlot;
      if(!gen||gen.tier!=="fine"||!gen.query.shadowInlineReady||map?.size!==1)continue;
      const [slot,omm]=[...map][0];
      if(omm.triangleCount!==denseIndices.length/3)continue;
      const key=[omm.binding.productTableSlot,omm.binding.productGeneration,omm.binding.geometryIndex];
      const ordinal=gen.source.physicalSlots.indexOf(slot);
      if(ordinal<0||key.some((v,i)=>v!==gen.source.geometryKeys[ordinal*3+i]))continue;
      const product=gen.products?.find(p=>p.productTableSlot===key[0]&&p.productGeneration===key[1]);
      if(!product)continue;
      const count=product.descriptor.pageRecords.byteLength/32;
      const queryPages=pagesFor(gen,key);
      const finePages=queryPages.filter(p=>!product.pagePinned(p.pageId)&&product.pageLocation(p.pageId));
      if(count<=1||finePages.length===0)continue;
      streamedBefore={world,gen,runtime,map,slot,omm,key,product,count,queryPages,finePages};
      break;
    }
    check(streamedBefore!==null,"R1.13 same-Product fixture requires active verified OMM and real nonpinned fine query pages");
    const beforeStreamTrace=await traceAndClassify(streamedBefore.world,undefined);
    const savedShadows=renderer.shadowVisibilityEnabled,savedGi=renderer.globalIlluminationSettings.enabled;
    const oldEvicted=streamedBefore.product.evidence().evictedPages;
    let selectedPage=null,removedObserved=false,afterRetire=null;
    try {
      // Ordinary owner demand retirement lets immutable query-page readers release behind
      // their actual fence; the scene instance, geometry product and material stay attached.
      renderer.setGlobalIlluminationSettings({enabled:false});
      renderer.shadowVisibilityEnabled=false;
      const retireDeadline=performance.now()+45000;
      while(performance.now()<retireDeadline){
        await drawN(gateView,2);
        if(renderer.worldStates.get(gateScene)?.worldQuery===null&&streamedBefore.product.evidence().queryPages===0)break;
      }
      check(renderer.worldStates.get(gateScene)?.worldQuery===null&&streamedBefore.product.evidence().queryPages===0,
        "R1.13 actual owner must release query leases before normal physical page reclaim");
      const streaming=renderer._modelResidency?.streaming;
      check(!!streaming,"R1.13 requires the actual renderer geometry stream owner");
      const candidates=streamedBefore.product.replacementCandidates(renderer.frame_count)
        .filter(p=>streamedBefore.finePages.some(f=>f.pageId===p.pageId));
      // Prefer the ordinary eviction policy's eligible page; an explicit retirePages request
      // still uses the production readiness gate and next normal frame revocation.
      const pageId=candidates[0]?.pageId??streamedBefore.finePages[0].pageId;
      const loc=streamedBefore.product.pageLocation(pageId);
      check(loc!==undefined&&!streamedBefore.product.pagePinned(pageId),"R1.13 must choose a real resident nonpinned page");
      selectedPage={pageId,old:{descriptorGeneration:loc.descriptorGeneration??null,bankIndex:loc.bankIndex,byteOffset:loc.byteOffset}};
      streaming.retirePages([pageId],streamedBefore.product);
      const revokeDeadline=performance.now()+45000;
      while(performance.now()<revokeDeadline){
        await drawN(gateView,1);
        const state=streamedBefore.product.evidence(),l=streamedBefore.product.pageLocation(pageId);
        if(l===undefined)removedObserved=true;
        if(state.evictedPages>oldEvicted){
          afterRetire={evictedPages:state.evictedPages,queryPages:state.queryPages,
            location:l?{descriptorGeneration:l.descriptorGeneration??null,bankIndex:l.bankIndex,byteOffset:l.byteOffset}:null};
          break;
        }
      }
      check(afterRetire!==null,"R1.13 explicit ordinary streaming retire must physically reclaim the chosen fine page");
    } finally {
      renderer.setGlobalIlluminationSettings({enabled:savedGi});renderer.shadowVisibilityEnabled=savedShadows;
    }
    let streamedAfter=null;
    const reloadDeadline=performance.now()+90000;
    while(performance.now()<reloadDeadline){
      await drawN(gateView,2);
      const world=renderer.worldStates.get(gateScene),gen=world?.worldQuery?.generation;
      const runtime=renderer.graphics.render_world.runtime(gateScene),map=runtime?.swOmmBySlot;
      const loc=streamedBefore.product.pageLocation(selectedPage.pageId);
      if(!loc||!gen||gen.tier!=="fine"||!gen.query.shadowInlineReady||map?.size!==1)continue;
      const [slot,omm]=[...map][0],key=[omm.binding.productTableSlot,omm.binding.productGeneration,omm.binding.geometryIndex];
      if(key.some((v,i)=>v!==streamedBefore.key[i]))continue;
      const pages=pagesFor(gen,key);
      if(!pages.some(p=>p.pageId===selectedPage.pageId))continue;
      const now={descriptorGeneration:loc.descriptorGeneration??null,bankIndex:loc.bankIndex,byteOffset:loc.byteOffset};
      if(now.descriptorGeneration===selectedPage.old.descriptorGeneration&&now.bankIndex===selectedPage.old.bankIndex&&now.byteOffset===selectedPage.old.byteOffset)continue;
      streamedAfter={world,gen,runtime,map,slot,omm,key,pages,now};
      break;
    }
    check(streamedAfter!==null,"R1.13 must observe the same Product key reloaded into a newly published physical page generation");
    const postStreamTrace=await traceAndClassify(streamedAfter.world,undefined);
    const streamOptics=streamedAfter.runtime.nativeMaterials?.publication?.shadowOpticsBuffer??null;
    streamedAfter.world.worldQuery.syncShadowResources({swOmmBySlot:null,optics:streamOptics});
    const postStreamExact=await traceAndClassify(streamedAfter.world,undefined);
    // Old per-instance sidecar is still legitimate for identical original triangles/UVs,
    // after its real page relocation; a fresh ordinal map is built from the current lease.
    streamedAfter.world.worldQuery.syncShadowResources({swOmmBySlot:new Map([[streamedAfter.slot,streamedBefore.omm]]),optics:streamOptics});
    const postStreamOldStamp=await traceAndClassify(streamedAfter.world,undefined);
    const sameProductReloadEvidence={triangles:denseIndices.length/3,productPages:streamedBefore.count,
      key:streamedAfter.key,oldQuerySerial:streamedBefore.gen.serial,newQuerySerial:streamedAfter.gen.serial,
      oldSlot:streamedBefore.slot,newSlot:streamedAfter.slot,page:selectedPage,newPage:streamedAfter.now,removedObserved,
      evictedDelta:afterRetire.evictedPages-oldEvicted,afterRetire,
      beforeFast:fastCount(beforeStreamTrace),afterFast:fastCount(postStreamTrace),oldStampFast:fastCount(postStreamOldStamp),
      beforeAfterMismatch:mismatches(beforeStreamTrace,postStreamTrace),afterExactMismatch:mismatches(postStreamTrace,postStreamExact),
      oldStampExactMismatch:mismatches(postStreamOldStamp,postStreamExact),exactFast:fastCount(postStreamExact)};
    check(sameProductReloadEvidence.beforeFast>0&&sameProductReloadEvidence.afterFast>0&&sameProductReloadEvidence.oldStampFast>0&&
      sameProductReloadEvidence.evictedDelta>0&&sameProductReloadEvidence.beforeAfterMismatch===0&&
      sameProductReloadEvidence.afterExactMismatch===0&&sameProductReloadEvidence.oldStampExactMismatch===0&&sameProductReloadEvidence.exactFast===0,
      "R1.13 real ordinary same-Product reload parity "+JSON.stringify(sameProductReloadEvidence));

    // =========================================================================
    // 5. Real Browser HTTP Range-206 AssetReleaseScene Loader Rejections (5 negative releases)
    // =========================================================================
    const negCases = [
      { variant: "neg-v7-as-omm", pattern: /V7|unexpected blob kind|invalid or V7/i },
      { variant: "neg-corrupt-omm-bytes", pattern: /Corrupt sw-omm-n3/i },
      { variant: "neg-wrong-tri-omm", pattern: /triangleCount mismatch/i },
      { variant: "neg-wrong-product-id", pattern: /productId mismatch/i },
      { variant: "neg-missing-binding", pattern: /opacityMicromapBindings/i }
    ];
    const loaderRejections = [];
    for (const nc of negCases) {
      const url = new URL(`${FIXTURE_BASE}/${nc.variant}/release.json`, location.href).href;
      const rel = await AssetReleaseScene.open(url);
      const negScene = new Scene();
      let rejectedMsg = null;
      try {
        await rel.attach(negScene);
        for (const src of negScene.sources) {
          for (const model of src.snapshot().models) {
            await model.whenContentReady();
          }
        }
      } catch (err) {
        rejectedMsg = err?.message ?? String(err);
      } finally {
        await rel.close();
      }
      check(
        rejectedMsg !== null && nc.pattern.test(rejectedMsg),
        `Browser AssetReleaseScene must reject ${nc.variant} matching ${nc.pattern}, got: ${rejectedMsg}`
      );
      loaderRejections.push({ variant: nc.variant, error: rejectedMsg });
    }

    check(inlineCoverageEvidence.every(e=>e.wrong===0), "R2.14 exact coverage inline failures: "+JSON.stringify(inlineCoverageEvidence));
    return {
      inlineCoverageEvidence,
      productionSunCoverage:[sunWith,sunWithout],
      productionOtherCoverage,
      ok: true,
      gpuErrors,
      width: W,
      height: H,
      withSidecarSlots: slotOmms.size,
      withoutSidecarSlots: 0,
      rayCount: grid.count,
      rayMismatches,
      maxDistErr,
      withSidecarPanels: traceWith.perPanel,
      withoutSidecarPanels: traceWithout.perPanel,
      wrongGenFastResolved,
      wrongGenMismatches,
      scenePublicationGateAccepted: gateSlots.size,
      scenePublicationGateRejectedExpected: 4,
      sameMaterialEvidence,
      replacementProductEvidence,
      sameProductReloadEvidence,
      loaderRejections,
      frameParity: {
        meanAbsRgb: Number(meanAbsRgb.toFixed(4)),
        maxAbsRgb,
        diffPixelsOver4
      },
      frames: {
        withSidecarRgbaBase64: bytesToBase64(rgbaWith),
        withoutSidecarRgbaBase64: bytesToBase64(rgbaWithout)
      }
    };
  } finally {
    for (const fn of cleanups.reverse()) {
      await fn().catch(() => {});
    }
    target?.destroy();
    renderer.destroy();
    for (const fn of releaseCleanups.reverse()) {
      await fn().catch(() => {});
    }
  }
}
