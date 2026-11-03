import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { beginRendererCapture, finishRendererCapture } from "./diagnostic-fixture.mjs";
import { nativeScopeSummary } from "../../.test-dist/devtools/FrameQueries.js";
import { replaySurfelIntegrate } from "./reference/surfel-integrate-replay.mjs";

const distribution = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
    n: sorted.length
  };
};

/** Full releases, no truncated materials/geometry/texture dimensions. Short
 * bounded integration/cost sample, explicitly not a thermal qualification. */
export async function runSurfelGiScenesGpu() {
  return runScenes(false);
}

export async function runSurfelGiSponzaReplayGpu() {
  return runScenes(true);
}

async function runScenes(replay) {
  const results = [];
  for (const name of replay ? ["sponza"] : ["dungeon", "sponza"]) {
    const scene = new Scene(),
      camera = new PerspectiveCamera();
    const renderer = new Renderer({
      autoExposure: false,
      fixedExposure: 1,
      enableVsm: false,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      imageTextureKernels: await evaluationImageKernels(),
      surfelGi: { enabled: true, diagnostics: true }
    });
    let source;
    const active = [],
      errors = [];
    try {
      const canvas = new OffscreenCanvas(1920, 1080);
      await renderer.initialize({ context: canvas.getContext("webgpu") });
      renderer.resize(1920, 1080);
      renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
      renderer.fsr3_enabled = false;
      renderer.temporal_jitter_enabled = false;
      renderer.bloom_enabled = false;
      renderer.devtools.setMode("off");
      source = await loadAssetRelease(new URL(`/.local/assets/${name}/release.json`, location.href).href);
      for await (const cell of source.cells()) {
        await source.activateCell(cell, scene);
        active.push(cell.key);
      }
      await renderer.prepare(scene);
      camera.aspect = 1920 / 1080;
      camera.fovDegrees = 60;
      camera.near = 0.05;
      camera.far = 300;
      camera.position.set(...(name === "sponza" ? [-9, 1.5, 3.5] : [10, 7, 12]));
      camera.lookAt(name === "sponza" ? { x: 8, y: 1.8, z: 3.5 } : { x: 0, y: 3, z: 0 });
      camera.update();
      const draw = async (count) => {
        const target = renderer.frame_count + count,
          deadline = performance.now() + 300000;
        while (renderer.frame_count < target) {
          if (performance.now() > deadline) throw new Error(`${name} complete Surfel GI frame deadline`);
          const before = renderer.frame_count;
          renderer.render(scene, camera, 0);
          if (renderer.deviceLost) throw new Error(`${name} device lost`);
          if (before === renderer.frame_count) await new Promise((resolve) => setTimeout(resolve, 4));
        }
        await renderer.device.queue.onSubmittedWorkDone();
        assert.deepEqual(errors, []);
      };
      await draw(40);
      // Complete world-cut IO may need delayed ordinary streaming frames.
      let diagnostic;
      for (let attempt = 0; attempt < 40; attempt++) {
        const read = renderer.readSurfelGiDiagnostics(scene);
        await draw(1);
        await read;
        diagnostic = renderer.surfelGiEvidence(scene).diagnostics[0];
        if (diagnostic.giRays > 0 && diagnostic.failedCohorts === 0) break;
        await draw(2);
      }
      assert.ok(diagnostic.giRays > 0 && diagnostic.active > 0, "full scene has actual surfel work");
      assert.equal(
        diagnostic.failedCohorts,
        0,
        "exact query domain complete, no unknown substituted with sky"
      );
      assert.equal(diagnostic.fault, 0);
      const runtime = renderer.graphics.render_world.runtime(scene);
      assert.equal(runtime.materials.length, 25, "complete authored material dictionary");
      if (replay) {
        results.push({
          scene: name,
          diagnostic,
          integrateReplay: await replaySurfelIntegrate(renderer.device, renderer.worldStates.get(scene))
        });
        continue;
      }
      beginRendererCapture(renderer, 24);
      await draw(24);
      const capture = await finishRendererCapture(renderer);
      const costs = capture.frames.map((frame) => nativeScopeSummary(renderer.devtools, frame));
      assert.equal(costs.length, 24);
      assert.ok(
        costs.every((cost) => cost.complete && cost.stageScopeSumMs["surfel-gi"] > 0),
        "all GI stage GPU scopes covered"
      );
      const stages = {};
      for (let id = 228; id <= 243; id++) {
        const values = capture.frames.map((frame) =>
          frame.timings
            .filter((t) => t.scopeId === id && t.status === "available")
            .reduce((n, t) => n + t.durationMs, 0)
        );
        stages[renderer.devtools.catalog.scope(id).name] = distribution(values);
      }
      results.push({
        scene: name,
        width: 1920,
        height: 1080,
        instances: runtime.instanceCount,
        materials: runtime.materials.length,
        diagnostic,
        memory: renderer.surfelGiEvidence(scene),
        giGpuMs: distribution(costs.map((cost) => cost.stageScopeSumMs["surfel-gi"])),
        commandGpuMs: distribution(costs.map((cost) => cost.commandSpanMs)),
        stages,
        adapter: renderer.adapter_info,
        scope:
          "24-frame bounded cost sample; GI-only effect combination, not thermal-stable, not old/new performance qualification"
      });
      console.info("SurfelGI scene result", JSON.stringify(results.at(-1)));
    } catch (error) {
      console.error("SurfelGI integration failure", name, String(error?.stack ?? error));
      throw error;
    } finally {
      for (const key of active) source?.deactivateCell(key);
      await renderer.releaseScene(scene);
      await source?.close();
      renderer.destroy();
    }
  }
  return { scenes: results };
}
