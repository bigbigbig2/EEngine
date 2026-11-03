import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";

import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { prepareRendererProfile } from "../../.test-dist/devtools/RendererInstrumentation.js";
import { readDevToolsFrames } from "../../.test-dist/devtools/FrameQueries.js";

const delay = () => new Promise((resolve) => setTimeout(resolve, 5));
export async function runDevToolsWorkGpu() {
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    surfelGi: { enabled: true, capacity: 128, diagnostics: true }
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
      material = new StandardMaterial();
    scene.add(Mesh.from(geometry, material));
    const light = new PointLight();
    light.position.set(0, 2, 3);
    scene.add(light);
    camera.aspect = 32 / 24;
    camera.position.set(0, 0, 4);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();

    await renderer.prepare(scene);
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
        renderer.render(world, camera);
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
    let stable;
    // VSM may still be settling its normal projection/coverage publication.
    // Wait for the actual skipped producer, not one assumed warmup frame.
    for (let attempt = 0; attempt < 32; attempt++) {
      await tick();
      stable = readDevToolsFrames(runtime).at(-1);
      for (let attempt = 0; attempt < 1000 && stable.finalization !== "complete"; attempt++) {
        await delay();
        stable =
          readDevToolsFrames(runtime).find((frame) => frame.key.attemptSerial === stable.key.attemptSerial) ??
          stable;
      }
      assert.equal(stable.finalization, "complete", "readback must settle before inspecting applicability");
      if (stable.metrics.find((m) => m.metricId === "vsm.invalidatedPages").status === "not-applicable")
        break;
    }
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
    renderer.setSurfelGiSettings({ enabled: false });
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
      surfelGiEncodeFacts: true,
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
