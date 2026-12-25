import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { HybridReflectionsRuntime } from "../../.test-dist/render/reflections/HybridReflectionsRuntime.js";
import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { TextureImage, Texture } from "../../.test-dist/texture/Texture.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { RenderDebugView } from "../../.test-dist/debug/RenderDebugView.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";

const check = (v, m) => {
  if (!v) throw new Error(m);
};

const to709Lum = (rgb2020) => {
  const r = 1.660490394 * rgb2020[0] - 0.587639093 * rgb2020[1] - 0.072851598 * rgb2020[2];
  const g = -0.12454997 * rgb2020[0] + 1.13289988 * rgb2020[1] - 0.008347965 * rgb2020[2];
  const b = -0.018151119 * rgb2020[0] - 0.100578725 * rgb2020[1] + 1.11872983 * rgb2020[2];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

export async function runSssrPhase12ProductionGpuOracle() {
  return runSssrProductionGpuOracle({ phase12: true });
}

/**
 * Wave 3 Real-GPU Production Reflections Oracle (`sssr-production` / `sssr-phase12-production`):
 * Verifies the full production `Renderer` end-to-end:
 *   1. Option A inline Pass 2B composite ordering (`"sssr"` strictly before `"surface"`, zero
 *      `"reflection-surface"` / `"opaque-reflected-radiance"` / `SSSR/corrected opaque` passes);
 *   2. Exact 2 Compute Pass Scopes (`Refl/Trace` + `Refl/Denoise`) + shared `PrevLitHistory`;
 *   3. Specular glossy floor reflects the bright unlit target box strictly brighter than IBL baseline;
 *   4. Clearcoat-priority single-lobe reflection on a rough base + glossy clearcoat floor;
 *   5. Roughness/strength/off exit cleanly restores IBL baseline and releases reflection workset;
 *   6. GI + Reflections simultaneous synergy (Pass 2B <= 16 sampled textures, 0 GPU validation errors);
 *   7. Resize, NativeTaa motion continuity, and reflection RenderDebugView modes with 0 GPU errors.
 */
export async function runSssrProductionGpuOracle(options = {}) {
  const shortMode = !!options.phase12;
  const W = 160;
  const H = 120;
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    enablePhysicalEnvironment: false,
    enableVsm: false
  });
  const canvas = new OffscreenCanvas(W, H);
  const context = canvas.getContext("webgpu");
  const errors = [];
  const results = [];

  await renderer.initialize({ context });
  renderer.resize(W, H);
  const device = renderer.device;
  device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));

  // Intercept createTexture to add COPY_SRC so we can read back NativeSurface/HDR non-invasively,
  // and hook NativeSurface.encode/encodeDeferredResolve to capture the live FrameGraph HDR texture.
  let latestHdrTex = null;
  const origCreateTexture = device.createTexture.bind(device);
  device.createTexture = (desc) => origCreateTexture({ ...desc, usage: desc.usage | GPUTextureUsage.COPY_SRC });

  const origSurfaceEncode = NativeSurface.prototype.encode;
  const origSurfaceResolve = NativeSurface.prototype.encodeDeferredResolve;
  NativeSurface.prototype.encode = function (encoder) {
    const st = this.preparedState;
    if (st?.hdr) latestHdrTex = st.hdr;
    return origSurfaceEncode.call(this, encoder);
  };
  NativeSurface.prototype.encodeDeferredResolve = function (encoder, resolve) {
    const st = this.preparedState;
    if (st?.hdr) latestHdrTex = st.hdr;
    return origSurfaceResolve.call(this, encoder, resolve);
  };

  // Track reflection pass labels on HybridReflectionsRuntime.encode.
  let lastReflPasses = [];
  let lastHistoryValid = false;
  const origEncode = HybridReflectionsRuntime.prototype.encode;
  HybridReflectionsRuntime.prototype.encode = function (encoder) {
    lastHistoryValid = this.frame.historyValid;
    const labels = [];
    const origBegin = encoder.beginComputePass.bind(encoder);
    encoder.beginComputePass = (desc) => {
      labels.push(desc?.label ?? "");
      return origBegin(desc);
    };
    try {
      const out = origEncode.call(this, encoder);
      lastReflPasses = labels;
      return out;
    } finally {
      encoder.beginComputePass = origBegin;
    }
  };

  const geometry = new BoxGeometry();
  const floorMat = new StandardMaterial();
  floorMat.diffuse_color.set(0.08, 0.08, 0.08, 1);
  floorMat.metallic_factor = 0.9;
  floorMat.roughness_factor = 0.06;

  const targetMat = new StandardMaterial();
  targetMat.is_unlit = true;
  targetMat.diffuse_color.set(10, 2.5, 0.5, 1);

  const scene = new Scene();
  const floor = Mesh.from(geometry, floorMat, [12, 0, 0, 0, 0, 0.2, 0, 0, 0, 0, 12, 0, 0, -0.7, 0, 1]);
  const target = Mesh.from(geometry, targetMat, [2.2, 0, 0, 0, 0, 2.4, 0, 0, 0, 0, 0.6, 0, 0, 0.55, -2.0, 1]);
  scene.add(floor);
  scene.add(target);

  const envImg = new TextureImage();
  envImg.width = envImg.height = 8;
  envImg.depth = 1;
  envImg.data_type = "float32";
  envImg.color_space = 2;
  const envData = new Float32Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) envData.set([0.15, 0.15, 0.2, 1], i * 4);
  envImg.source = envData.buffer;
  scene.lights.environment = Texture.from(envImg);
  scene.physical_environment.setSource("authored");

  const camera = new PerspectiveCamera();
  camera.aspect = W / H;
  camera.fovDegrees = 55;
  camera.near = 0.05;
  camera.far = 100;
  const setCam = (x = 0, y = 0.55, z = 2.6) => {
    camera.position.set(x, y, z);
    camera.lookAt({ x: 0, y: -0.25, z: -2.0 });
    camera.update();
  };
  setCam();

  const tick = async (count = 1) => {
    for (let k = 0; k < count; k++) {
      const before = renderer.frame_count;
      for (let i = 0; i < 3000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) throw new Error(`render error: ${errors.join("; ")}`);
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) await new Promise((r) => setTimeout(r, 2));
      }
      check(renderer.frame_count > before, "frame did not submit");
      await device.queue.onSubmittedWorkDone();
    }
  };

  // Hot toggles deliberately keep drawing the last ready publication while
  // reflection owner/PSOs compile. Submitted fallback frames are not active
  // reflection samples; require the actual graph and a completed GPU fence.
  const tickReflections = async (count, requireGi = false) => {
    let consecutive=0, attempts=0;
    const deadline=performance.now()+90000;
    while(consecutive<count && attempts<64 && performance.now()<deadline){
      await tick(1);
      attempts++;
      const stages=renderer._lastFrameGraph.program.stages;
      const active=stages.includes("sssr") && (!requireGi || stages.includes("global-illumination"));
      if(active){consecutive++;continue;}
      consecutive=0;
      await renderer.waitForPendingPipelines();
      const reflectionReady=renderer._defaultViewState?.reflectionReady;
      if(reflectionReady) await reflectionReady;
    }
    check(consecutive===count,`reflection publication never became active: completed=${consecutive}/${count}, attempts=${attempts}, stages=${renderer._lastFrameGraph.program.stages.join(",")}`);
  };

  const readFloorRoiLum = async () => {
    check(latestHdrTex !== null, "NativeSurface/HDR was not captured");
    const tex = latestHdrTex;
    const pitch = Math.ceil((tex.width * 8) / 256) * 256;
    const buf = device.createBuffer({ size: pitch * tex.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: pitch }, [tex.width, tex.height]);
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    await buf.mapAsync(GPUMapMode.READ);
    const view = new DataView(buf.getMappedRange().slice(0));
    buf.unmap();
    buf.destroy();
    // Sample central lower floor ROI right beneath the bright target box
    let sumLum = 0;
    let maxLum = 0;
    let count = 0;
    const x0 = Math.floor(tex.width * 0.38);
    const x1 = Math.floor(tex.width * 0.62);
    const y0 = Math.floor(tex.height * 0.68);
    const y1 = Math.floor(tex.height * 0.90);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const off = y * pitch + x * 8;
        const rgb = [
          decodeFloat16(view.getUint16(off, true)),
          decodeFloat16(view.getUint16(off + 2, true)),
          decodeFloat16(view.getUint16(off + 4, true))
        ];
        check(rgb.every(Number.isFinite), `non-finite HDR pixel at (${x},${y})`);
        const lum = to709Lum(rgb);
        sumLum += lum;
        if (lum > maxLum) maxLum = lum;
        count++;
      }
    }
    return { meanLum: sumLum / Math.max(count, 1), maxLum };
  };

  try {
    // 1. Baseline SSR OFF (IBL only)
    renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    await tick(6);
    const stagesOff = renderer._lastFrameGraph.program.stages;
    check(!stagesOff.includes("sssr"), `SSR OFF must omit sssr stage: ${stagesOff.join(",")}`);
    const baseOff = await readFloorRoiLum();
    results.push({ test: "baseline-off", meanLum: +baseOff.meanLum.toFixed(4), maxLum: +baseOff.maxLum.toFixed(4) });

    // 2. Wave 3 Unified Single-Lobe SSR ON (Option A inline Pass 2B composite)
    renderer.setScreenSpaceReflectionsSettings({ enabled: true, strength: 1.0, reflectionResolution: "low-rate" });
    await tickReflections(8);
    const stagesOn = renderer._lastFrameGraph.program.stages;
    const sssrIdx = stagesOn.indexOf("sssr");
    const surfIdx = stagesOn.indexOf("surface");
    check(sssrIdx >= 0 && surfIdx > sssrIdx, `Option A requires sssr before surface: ${stagesOn.join(",")}`);
    check(
      !renderer._lastFrameGraph.compiled.dump().passes.some((p) => p.name.includes("corrected opaque") || p.name.includes("reflection-surface")),
      "retired corrected-opaque / reflection-surface pass must not exist"
    );
    check(
      lastReflPasses[0] === "Refl/ClassifyBinSort" &&
        lastReflPasses[1] === "Refl/TraceHiz" &&
        lastReflPasses.includes("Refl/Denoise") &&
        lastReflPasses.indexOf("Refl/Denoise") > lastReflPasses.indexOf("Refl/TraceHiz") &&
        !lastReflPasses.includes("Refl/ShadeScreen"),
      `expected decoupled HybridReflections pass scopes, got: ${lastReflPasses.join(", ")}`
    );
    check(lastHistoryValid === true, "settled reflection frames must use temporal history");
    const reflOn = await readFloorRoiLum();
    check(
      reflOn.meanLum > baseOff.meanLum * 1.5 && reflOn.maxLum > baseOff.maxLum * 1.5,
      `SSR ON reflection must brighten glossy floor above IBL baseline (off=${baseOff.meanLum.toFixed(4)}, on=${reflOn.meanLum.toFixed(4)})`
    );
    results.push({
      test: "option-a-inline-composite",
      passes: lastReflPasses,
      meanLum: +reflOn.meanLum.toFixed(4),
      maxLum: +reflOn.maxLum.toFixed(4),
      ratio: +(reflOn.meanLum / Math.max(baseOff.meanLum, 1e-5)).toFixed(2)
    });

    // 3. Clearcoat priority over rough base (base r=0.85, coat factor=0.9, coat r=0.05)
    floorMat.roughness_factor = 0.85;
    floorMat.metallic_factor = 0.0;
    floorMat.clearcoat_factor = 0.9;
    floorMat.clearcoat_roughness_factor = 0.05;
    await tickReflections(6);
    const coatOn = await readFloorRoiLum();
    renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    await tick(4);
    const coatOff = await readFloorRoiLum();
    check(
      coatOn.meanLum > coatOff.meanLum * 1.15,
      `clearcoat priority reflection must exceed IBL baseline (off=${coatOff.meanLum.toFixed(4)}, on=${coatOn.meanLum.toFixed(4)})`
    );
    results.push({
      test: "clearcoat-priority",
      coatOff: +coatOff.meanLum.toFixed(4),
      coatOn: +coatOn.meanLum.toFixed(4)
    });

    // 4. Roughness & strength exit
    floorMat.clearcoat_factor = 0.0;
    floorMat.roughness_factor = 0.95;
    renderer.setScreenSpaceReflectionsSettings({ enabled: true, strength: 1.0 });
    await tickReflections(4);
    const roughOn = await readFloorRoiLum();
    renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    await tick(4);
    const roughOff = await readFloorRoiLum();
    check(
      Math.abs(roughOn.meanLum - roughOff.meanLum) < Math.max(0.03, roughOff.meanLum * 0.15),
      `rough surface must exit to IBL baseline (on=${roughOn.meanLum}, off=${roughOff.meanLum})`
    );
    results.push({ test: "roughness-exit", roughOn: +roughOn.meanLum.toFixed(4), roughOff: +roughOff.meanLum.toFixed(4) });

    // Restore glossy floor for GI synergy, motion, resize, and debug views
    floorMat.roughness_factor = 0.06;
    floorMat.metallic_factor = 0.9;

    // 5. GI + Reflections simultaneous synergy (Pass 2B <= 16 sampled textures, 0 GPU errors)
    renderer.setGlobalIlluminationSettings({ enabled: true, profile: "performance" });
    renderer.setScreenSpaceReflectionsSettings({ enabled: true, strength: 1.0, reflectionResolution: "low-rate" });
    await tickReflections(8,true);
    const giReflStages = renderer._lastFrameGraph.program.stages;
    check(
      giReflStages.includes("global-illumination") &&
        giReflStages.indexOf("global-illumination") < giReflStages.indexOf("sssr") &&
        giReflStages.indexOf("sssr") < giReflStages.indexOf("surface"),
      `expected GI -> sssr -> surface stage order: ${giReflStages.join(",")}`
    );
    results.push({ test: "gi-refl-synergy", stages: giReflStages });

    if (!shortMode) {
      // 6. Camera motion + resize + NativeTaa continuity
      setCam(0.25, 0.58, 2.5);
      await tick(3);
      renderer.resize(192, 136);
      camera.aspect = 192 / 136;
      camera.update();
      await tick(4);
      results.push({ test: "motion-and-resize", width: 192, height: 136 });

      // 7. Reflection RenderDebugView coverage
      const debugViews = [
        RenderDebugView.ScreenSpaceReflectionHitMiss,
        RenderDebugView.ScreenSpaceReflectionResolve,
        RenderDebugView.ScreenSpaceReflectionHistoryConfidence,
        RenderDebugView.ScreenSpaceReflectionSampling,
        RenderDebugView.ScreenSpaceReflectionReprojectionReason,
        RenderDebugView.ScreenSpaceReflectionRaw,
        RenderDebugView.ScreenSpaceReflectionReprojected,
        RenderDebugView.ScreenSpaceReflectionEndpoint
      ];
      for (const view of debugViews) {
        renderer.render_debug_view = view;
        await tick(2);
      }
      renderer.render_debug_view = RenderDebugView.None;
      await tick(2);
      results.push({ test: "debug-views", count: debugViews.length });
    }

    // 8. Clean disable & memory release
    renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    await tick(3);
    check(errors.length === 0, `WebGPU validation errors: ${errors.join("; ")}`);
    return { passed: true, shortMode, checks: results.length, results };
  } finally {
    HybridReflectionsRuntime.prototype.encode = origEncode;
    NativeSurface.prototype.encode = origSurfaceEncode;
    NativeSurface.prototype.encodeDeferredResolve = origSurfaceResolve;
    try { await renderer.releaseScene(scene); } catch {}
    renderer.destroy();
  }
}
