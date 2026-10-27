import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry, buildBoxSourceGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { cookGeometryAssetPackage } from "../../.test-dist/geometry/GeometryCooker.js";
import { createGeometryCookRecipe } from "../../.test-dist/assets/GeometryCookRecipe.js";
import { createPackedSceneSourceFromScene } from "../../.test-dist/gpu/GpuSceneAdapter.js";
import { StandardShadeMaterial } from "../../.test-dist/material/StandardShadeMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { prepareRendererProfile } from "../../.test-dist/devtools/RendererInstrumentation.js";
import { readDevToolsFrames } from "../../.test-dist/devtools/FrameQueries.js";

const delay = () => new Promise((resolve) => setTimeout(resolve, 5));
export async function runDevToolsWorkGpu() {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    surfaceCacheGi: {
      enabled: true,
      resolution: 4,
      cascades: 2,
      patches: 128,
      updates: 16,
      requests: 1024,
      bounceRequests: 64,
      voxelSize: 4,
      hemisphereSamples: 2,
      connectionSamples: 1,
      lightSamples: 4,
      batchRays: 64,
      primitiveCapacity: 32,
      queryMaximumBytes: 32 * 1024 ** 2
    }
  });
  const errors = [];
  try {
    await renderer.initialize({ context: new OffscreenCanvas(32, 24).getContext("webgpu") });
    renderer.resize(32, 24);
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    const scene = new Scene(),
      camera = new PerspectiveCamera(),
      geometry = new BoxGeometry(1, 1, 1),
      material = new StandardShadeMaterial();
    scene.add(Mesh.from(geometry, material));
    const light = new PointLight();
    light.position.set(0, 2, 3);
    scene.add(light);
    camera.aspect = 32 / 24;
    camera.transform.position.set(0, 0, 4);
    camera.transform.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    const cooked = await cookGeometryAssetPackage(
      buildBoxSourceGeometry(1, 1, 1),
      createGeometryCookRecipe()
    );
    await renderer.uploadPackedScene(
      scene,
      createPackedSceneSourceFromScene(scene, [{ geometry, asset: cooked.asset }]).source
    );
    const runtime = renderer.devtools;
    runtime.selectProfile(
      prepareRendererProfile(runtime, {
        mode: "live",
        timestampEveryAttempts: 1,
        vsmHeaders: true,
        producerGroups: ["work"]
      })
    );
    runtime.setMode("live");
    const tick = async (world = scene) => {
      const before = renderer.frame_count,
        deadline = performance.now() + 30000;
      while (performance.now() < deadline) {
        renderer.render(camera, world);
        await renderer.device.queue.onSubmittedWorkDone();
        await delay();
        if (renderer.frame_count > before) return;
      }
      throw new Error("Real work Renderer did not become ready");
    };
    await tick();
    renderer.invalidateVsmPages();
    await tick();
    await delay();
    const frame = readDevToolsFrames(runtime).at(-1),
      values = Object.fromEntries(frame.metrics.map((m) => [m.metricId, m]));
    for (const id of [
      "surface.programRoutes",
      "surface.dispatchCommands",
      "lighting.admittedLocalLights",
      "gi.queryRevision",
      "gi.historyInputValid",
      "temporal.historyInputValid"
    ])
      assert.equal(values[id].status, "available", id);
    assert.equal(values["lighting.admittedLocalLights"].value, 1);
    for (const id of ["vsm.invalidatedPages", "vsm.dirtyPages", "vsm.selectedPages", "vsm.pendingPages"])
      assert.equal(values[id].status, "available", id);
    assert.ok(values["vsm.selectedPages"].value <= values["vsm.dirtyPages"].value);
    await tick();
    const stable = readDevToolsFrames(runtime).at(-1);
    assert.equal(stable.metrics.find((m) => m.metricId === "vsm.invalidatedPages").status, "not-applicable");
    const capacity = runtime.capacities;
    runtime.startCapture({
      profileId: prepareRendererProfile(runtime, {
        mode: "capture",
        vsmHeaders: true,
        geometryHeaders: true,
        producerGroups: ["work"]
      }),
      limits: {
        maxFrames: 2,
        maxBytes: capacity.budgetBytes,
        maxSpansPerFrame: capacity.spansPerFrame,
        maxMetricSamplesPerFrame: capacity.metricsPerFrame,
        maxJobs: capacity.maxJobs,
        maxTopologyVersions: capacity.maxTopologies,
        prepareTimeoutMs: 10000,
        warmupTimeoutMs: 10000,
        maxRecordDurationMs: 10000,
        drainTimeoutMs: 10000
      }
    });
    runtime.capturePrepared();
    renderer.setSurfaceCacheGiSettings({ enabled: false });
    renderer.shadowVisibilityEnabled = false;
    await tick();
    await tick(new Scene());
    for (let i = 0; i < 1000 && runtime.captureState === "draining"; i++) await delay();
    const capture = runtime.captureDocument();
    assert.equal(
      capture.frames[0].metrics.find((m) => m.metricId === "gi.queryRevision").status,
      "not-applicable"
    );
    assert.equal(
      capture.frames[0].metrics.find((m) => m.metricId === "vsm.dirtyPages").status,
      "not-applicable"
    );
    assert.equal(
      capture.frames[1].metrics.find((m) => m.metricId === "surface.dispatchCommands").status,
      "not-applicable"
    );
    assert.equal(errors.length, 0);
    return {
      realVsmHeaders: true,
      scgiEncodeFacts: true,
      localLights: 1,
      surface: values["surface.dispatchCommands"].value,
      disabledAndEmpty: true,
      captureFrames: capture.frames.length,
      errors
    };
  } finally {
    renderer.destroy();
  }
}

