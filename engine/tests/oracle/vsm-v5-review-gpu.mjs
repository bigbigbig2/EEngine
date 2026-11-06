import { nativeShadowCost } from "./vsm-v5-native-cost.mjs";
import { prepareRendererProfile } from "../../.test-dist/devtools/RendererInstrumentation.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { finishRendererCapture } from "./diagnostic-fixture.mjs";
import { nativeScopeSummary } from "../../.test-dist/devtools/FrameQueries.js";
const check = (v, m) => {
  if (!v) throw new Error(m);
};
const dist = (a) => {
  const b = [...a].sort((a, b) => a - b);
  return { p50: b[Math.ceil(b.length * 0.5) - 1], p95: b[Math.ceil(b.length * 0.95) - 1], n: b.length };
};
export async function runVsmV5ReviewGpu() {
  const results = [];
  for (const name of ["dungeon"]) {
    const scene = new Scene(),
      camera = new PerspectiveCamera(),
      renderer = new Renderer({
        autoExposure: false,
        fixedExposure: 1,
        ambientOcclusion: { enabled: false },
        screenSpaceReflections: { enabled: false },
        surfelGi: { enabled: false },
        imageTextureKernels: await evaluationImageKernels()
      });
    let source;
    const active = [],
      errors = [];
    try {
      await renderer.initialize({ context: new OffscreenCanvas(1920, 1080).getContext("webgpu") });
      renderer.pixel_ratio = 1;
      renderer.resize(1920, 1080);
      renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
      renderer.fsr3_enabled = false;
      renderer.temporal_jitter_enabled = false;
      renderer.bloom_enabled = false;
      renderer.devtools.setMode("off");
      source = await loadAssetRelease(new URL(`/.local/assets/${name}/release.json`, location.href).href);
      for await (const cell of source.cells()) {
        await source.activateCell(cell, scene);
        active.push(cell.key);
      }
      const texturesByView = new WeakMap();
      const createTexture = renderer.device.createTexture.bind(renderer.device);
      renderer.device.createTexture = (descriptor) => {
        const texture = createTexture(descriptor),
          createView = texture.createView.bind(texture);
        texture.createView = (...args) => {
          const view = createView(...args);
          texturesByView.set(view, texture);
          return view;
        };
        return texture;
      };
      await renderer.prepare(scene);
      camera.aspect = 1920 / 1080;
      camera.fovDegrees = 60;
      camera.near = 0.05;
      camera.far = 300;
      camera.position.set(10, 7, 12);
      camera.lookAt({ x: 0, y: 3, z: 0 });
      camera.update();
      const draw = async (count) => {
        const target = renderer.frame_count + count,
          deadline = performance.now() + 240000;
        while (renderer.frame_count < target) {
          check(performance.now() < deadline, "Scene frame deadline " + renderer._lastFrameDeferral);
          renderer.render(scene, camera, 0);
          if (renderer.frame_count < target) await new Promise((r) => setTimeout(r, 0));
        }
        await renderer.device.queue.onSubmittedWorkDone();
        check(!errors.length, errors.join("\n"));
      };
      await draw(40);
      const runtime = renderer.graphics.render_world.runtime(scene);
      check(runtime.materials.length === 25, "Full authored materials");
      const images = [];
      const surface = renderer._defaultViewState.surface;
      let observedFrame,
        captureImage = false,
        imageReadback = null;
      let lowReadback = null,
        guideReadback = null;
      const nativePrepare = surface.prepareFrameNow.bind(surface),
        nativeEncode = surface.encode.bind(surface);
      surface.prepareFrameNow = (frame, ...rest) => {
        observedFrame = frame;
        return nativePrepare(frame, ...rest);
      };
      surface.encode = (encoder) => {
        nativeEncode(encoder);
        if (captureImage) {
          imageReadback = renderer.device.createBuffer({
            size: 1920 * 1080 * 8,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
          });
          if (observedFrame.lightingEntries.some((e) => e.binding === 19)) {
            const low = texturesByView.get(
              observedFrame.lightingEntries.find((e) => e.binding === 19).resource
            );
            const spatial = texturesByView.get(
              observedFrame.lightingEntries.find((e) => e.binding === 18).resource
            );
            if (low && spatial) {
              lowReadback = renderer.device.createBuffer({
                size: 1024 * 540,
                usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
              });
              guideReadback = renderer.device.createBuffer({
                size: 960 * 540 * 16,
                usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
              });
              encoder.copyTextureToBuffer(
                { texture: low },
                { buffer: lowReadback, bytesPerRow: 1024 },
                [960, 540]
              );
              encoder.copyTextureToBuffer(
                { texture: spatial },
                { buffer: guideReadback, bytesPerRow: 960 * 16 },
                [960, 540]
              );
            }
          }
          encoder.copyTextureToBuffer(
            { texture: observedFrame.output },
            { buffer: imageReadback, bytesPerRow: 1920 * 8 },
            [1920, 1080]
          );
        }
      };
      const startCapture = () => {
        const runtime = renderer.devtools,
          c = runtime.capacities;
        runtime.startCapture({
          profileId: prepareRendererProfile(runtime, {
            mode: "capture",
            timestampEveryAttempts: 1,
            commandSpan: true,
            vsmHeaders: true
          }),
          warmupSuccessfulFrames: 0,
          limits: {
            maxFrames: 16,
            maxBytes: c.budgetBytes,
            maxSpansPerFrame: c.spansPerFrame,
            maxMetricSamplesPerFrame: c.metricsPerFrame,
            maxJobs: c.maxJobs,
            maxTopologyVersions: c.maxTopologies,
            prepareTimeoutMs: 120000,
            warmupTimeoutMs: 120000,
            maxRecordDurationMs: 120000,
            drainTimeoutMs: 10000
          }
        });
        runtime.capturePrepared();
      };
      camera.position.set(2, 2, -10);
      camera.lookAt({ x: 0.6, y: 0.6, z: -7.4 });
      camera.update();

      const settle = async () => {
        await draw(2);
        const deadline = performance.now() + 120000;
        for (;;) {
          const evidence = renderer.sceneRefinementEvidence(scene);
          if (evidence?.phase === "view-settled") return evidence;
          check(evidence?.phase !== "failed", "Scene not complete: " + JSON.stringify(evidence));
          check(performance.now() < deadline, "Scene convergence deadline: " + JSON.stringify(evidence));
          await draw(8);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      const retainedLow = [];
      let fullFast = null;
      const captures = [
        { label: "combined", quality: "fast", bias: 8, mode: "all", debug: "none", roughness: 0.3 },
        {
          label: "combined-direct",
          quality: "fast",
          bias: 8,
          mode: "direct-only",
          debug: "none",
          roughness: 0.3
        },
        {
          label: "combined-diffuse",
          quality: "fast",
          bias: 8,
          mode: "diffuse-only",
          debug: "none",
          roughness: 0.3
        },
        {
          label: "combined-specular",
          quality: "fast",
          bias: 8,
          mode: "specular-only",
          debug: "none",
          roughness: 0.3
        },
        { label: "fast-bias8", quality: "fast", bias: 8, mode: "direct-only", debug: "none", roughness: 1 },
        {
          label: "quality-bias8",
          quality: "quality",
          bias: 8,
          mode: "direct-only",
          debug: "none",
          roughness: 1
        },
        { label: "fast-bias1", quality: "fast", bias: 1, mode: "direct-only", debug: "none", roughness: 1 },
        {
          label: "quality-bias1",
          quality: "quality",
          bias: 1,
          mode: "direct-only",
          debug: "none",
          roughness: 1
        },
        { label: "fast-mask", quality: "fast", bias: 1, mode: "all", debug: "visibility", roughness: 1 },
        {
          label: "quality-mask",
          quality: "quality",
          bias: 1,
          mode: "all",
          debug: "visibility",
          roughness: 1
        },
        {
          label: "quality-bias0",
          quality: "quality",
          bias: 0,
          mode: "direct-only",
          debug: "none",
          roughness: 1
        },
        { label: "page-state", quality: "quality", bias: 1, mode: "all", debug: "page-state", roughness: 1 },
        { label: "clip-level", quality: "quality", bias: 1, mode: "all", debug: "clip-level", roughness: 1 },
        {
          label: "specular-low",
          quality: "fast",
          bias: 1,
          mode: "base-specular-only",
          debug: "none",
          roughness: 0.1
        },
        {
          label: "specular-low-quality",
          quality: "quality",
          bias: 1,
          mode: "base-specular-only",
          debug: "none",
          roughness: 0.1
        },
        {
          label: "specular-no-sky",
          quality: "fast",
          bias: 1,
          mode: "base-specular-only",
          debug: "none",
          roughness: 0.1,
          sky: 0
        },
        {
          label: "specular-high",
          quality: "fast",
          bias: 1,
          mode: "base-specular-only",
          debug: "none",
          roughness: 0.8
        }
      ];
      for (const test of captures) {
        const { quality, debug: debugView, label } = test;
        renderer.setVsmSettings({
          quality,
          debugView,
          depthBiasTexels: test.bias,
          angularBiasTexels: 0.45,
          clipExtentScale: 0.25,
          clipTransitionRatio: 0.11,
          dirtyPageBudget: 1287
        });
        for (const material of source.materials) material.roughness_factor = test.roughness;
        scene.physical_environment.setLightingDiagnostic(test.mode, false);
        scene.physical_environment.setSkyLuminanceScale(test.sky ?? 1);
        const refinement = await settle();
        captureImage = true;
        await draw(1);
        captureImage = false;
        await imageReadback.mapAsync(GPUMapMode.READ);
        const bits = new Uint16Array(imageReadback.getMappedRange());
        const canvas = new OffscreenCanvas(960, 540),
          ctx = canvas.getContext("2d"),
          image = ctx.createImageData(960, 540);
        let shadowPixels = 0;
        for (let y = 0; y < 540; y++)
          for (let x = 0; x < 960; x++) {
            const at = (y * 2 * 1920 + x * 2) * 4;
            for (let c = 0; c < 3; c++) {
              const linear = decodeFloat16(bits[at + c]);
              const v =
                debugView === "none"
                  ? Math.pow(Math.max(0, linear) / (1 + Math.max(0, linear)), 1 / 2.2)
                  : linear;
              image.data[(y * 960 + x) * 4 + c] = Math.round(Math.max(0, Math.min(1, v)) * 255);
            }
            image.data[(y * 960 + x) * 4 + 3] = 255;
            if (decodeFloat16(bits[at]) < 0.5) shadowPixels++;
          }
        ctx.putImageData(image, 0, 0);
        const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
        let binary = "";
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        let compared = 0,
          mismatched = 0,
          maxDifference = 0;
        if (label === "quality-mask" && retainedLow.length) {
          for (const a of retainedLow) {
            const x = a.pixel & 65535,
              y = a.pixel >>> 16;
            const v = decodeFloat16(bits[(y * 1920 + x) * 4]);
            const diff = Math.abs(v - a.visibility);
            compared++;
            if (diff > 0.02) mismatched++;
            maxDifference = Math.max(maxDifference, diff);
          }
        }
        let fullComparison = null;
        if (label === "fast-mask") fullFast = bits.slice();
        if (label === "quality-mask" && fullFast) {
          let leaks = 0,
            excess = 0,
            absolute = 0,
            eligible = 0;
          for (let i = 0; i < bits.length; i += 4) {
            const f = decodeFloat16(fullFast[i]),
              q = decodeFloat16(bits[i]);
            // Visibility mode uses exact grayscale; ignore sky/debug statuses.
            if (
              f < 0 ||
              f > 1 ||
              q < 0 ||
              q > 1 ||
              bits[i] !== bits[i + 1] ||
              fullFast[i] !== fullFast[i + 1]
            )
              continue;
            eligible++;
            absolute += Math.abs(f - q);
            if (f - q > 0.25) leaks++;
            if (q - f > 0.25) excess++;
          }
          fullComparison = { eligible, leaks, excess, meanAbsolute: absolute / eligible };
        }
        images.push({
          label,
          quality,
          debugView,
          shadowPixels,
          refinement,
          compared,
          mismatched,
          maxDifference,
          fullComparison,
          png: btoa(binary)
        });
        if (lowReadback) {
          await lowReadback.mapAsync(GPUMapMode.READ);
          await guideReadback.mapAsync(GPUMapMode.READ);
          const low = new Uint8Array(lowReadback.getMappedRange()),
            guide = new Uint32Array(guideReadback.getMappedRange());
          const small = new OffscreenCanvas(960, 540),
            sc = small.getContext("2d"),
            si = sc.createImageData(960, 540);
          let valid = 0,
            shadowed = 0;
          for (let y = 0; y < 540; y++)
            for (let x = 0; x < 960; x++) {
              const v = low[y * 1024 + x],
                at = (y * 960 + x) * 4;
              si.data.set([v, v, v, 255], at);
              if (guide[at + 2] !== 0xffffffff) {
                if (label === "fast-mask") retainedLow.push({ pixel: guide[at + 3], visibility: v / 255 });
                valid++;
                if (v < 128) shadowed++;
              }
            }
          sc.putImageData(si, 0, 0);
          const raw = new Uint8Array(await (await small.convertToBlob({ type: "image/png" })).arrayBuffer());
          let bin = "";
          for (const b of raw) bin += String.fromCharCode(b);
          images.push({
            label: label + "-raw",
            quality,
            debugView: "raw-low-rate",
            validGuideCells: valid,
            shadowedCells: shadowed,
            png: btoa(bin)
          });
          lowReadback.unmap();
          guideReadback.unmap();
          lowReadback.destroy();
          guideReadback.destroy();
          lowReadback = null;
          guideReadback = null;
        }
        imageReadback.unmap();
        imageReadback.destroy();
      }
      check(retainedLow.length > 0, "Raw Guide readback was not captured");
      const lowSpecular = images.find((i) => i.label === "specular-low");
      const qualitySpecular = images.find((i) => i.label === "specular-low-quality");
      check(lowSpecular.png === qualitySpecular.png, "VSM profile changed isolated environment specular");
      const attribution = [];
      scene.physical_environment.setLightingDiagnostic("all", false);
      for (const material of source.materials) material.roughness_factor = 1;
      for (const quality of ["fast", "quality", "quality", "fast"]) {
        renderer.setVsmSettings({ quality, debugView: "none", depthBiasTexels: 1 });
        const refinement = await settle();
        startCapture();
        await draw(16);
        const capture = await finishRendererCapture(renderer);
        const stages = {};
        for (const id of [198, 199, 200, 201, 209, 210, 211]) {
          const scope = renderer.devtools.catalog.scope(id);
          if (scope)
            stages[scope.name] = dist(
              capture.frames.map((f) =>
                f.timings
                  .filter((t) => t.scopeId === id && t.status === "available")
                  .reduce((n, t) => n + t.durationMs, 0)
              )
            );
        }
        const costs = capture.frames.map((f) => nativeScopeSummary(renderer.devtools, f));
        check(
          costs.every((c) => c.complete),
          "Missing timing scopes"
        );
        const nativeCost = await nativeShadowCost(
          renderer.device,
          observedFrame,
          runtime.nativeMaterials.active.sources,
          renderer.graphics.appearance_programs
        );
        attribution.push({
          quality,
          refinement,
          stages,
          nativeCost,
          vsm: dist(costs.map((c) => c.stageScopeSumMs.vsm ?? 0)),
          surface: dist(costs.map((c) => c.stageScopeSumMs.surface ?? 0)),
          frame: dist(costs.map((c) => c.commandSpanMs))
        });
      }
      results.push({
        images,
        attribution,
        scene: name,
        instances: runtime.instanceCount,
        materials: runtime.materials.length,
        width: 1920,
        height: 1080,
        memory: renderer.graphics.resource_accounting.snapshot(),
        adapter: renderer.adapter_info,
        scope:
          "16 frames per ABBA leg, bounded diagnostic; VSM + Physical Sun, AO/SSR/GI disabled, FSR3/bloom/jitter disabled; no thermal qualification"
      });
      console.info("VSM scene complete", name);
    } finally {
      for (const key of active) source?.deactivateCell(key);
      await renderer.releaseScene(scene);
      await source?.close();
      renderer.destroy();
    }
  }
  return { scenes: results };
}
