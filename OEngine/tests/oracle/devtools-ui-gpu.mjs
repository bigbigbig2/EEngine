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
import { DEFAULT_RENDERER_DEVTOOLS_BUDGET } from "../../.test-dist/devtools/RendererInstrumentation.js";
import { mountDevTools } from "../../.test-dist/devtools-ui/index.js";
import { parseCaptureJson } from "../../.test-dist/devtools/CaptureValidation.js";
import { gpuQueueFacts } from "../../.test-dist/gpu/GpuQueueEvidence.js";
import { readDevToolsFrames } from "../../.test-dist/devtools/FrameQueries.js";

const delay = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));
export async function runDevToolsUiGpu() {
  let renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    devtoolsBudget: { ...DEFAULT_RENDERER_DEVTOOLS_BUDGET, liveFrames: 3 }
  });
  const original = renderer,
    errors = [],
    host = document.createElement("div");
  host.style.cssText = "position:relative;width:1050px;min-height:400px";
  document.body.append(host);
  let panel;
  try {
    await renderer.initialize({ context: new OffscreenCanvas(32, 24).getContext("webgpu") });
    renderer.resize(32, 24);
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.shadowVisibilityEnabled = false;
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    const scene = new Scene(),
      camera = new PerspectiveCamera(),
      geometry = new BoxGeometry(1, 1, 1);
    scene.add(Mesh.from(geometry, new StandardShadeMaterial()));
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
    const tick = async () => {
      const before = renderer.frame_count,
        deadline = performance.now() + 30000;
      while (performance.now() < deadline) {
        renderer.render(camera, scene);
        await renderer.device.queue.onSubmittedWorkDone();
        await delay(5);
        if (renderer.frame_count > before) return;
      }
      throw new Error("UI Renderer not ready");
    };
    let snapshots = 0,
      captureReads = 0;
    const port = renderer.devtoolsPort;
    const observedPort = {
      control: port.control,
      read: {
        ...port.read,
        snapshot(key) {
          snapshots++;
          return port.read.snapshot(key);
        },
        capture(maxBytes) {
          captureReads++;
          return port.read.capture(maxBytes);
        }
      }
    };
    panel = mountDevTools(host, observedPort);
    const root = panel.element.shadowRoot;
    const click = (text) => {
      const button = [...root.querySelectorAll("button")].find((button) => button.textContent === text);
      assert.ok(button, text);
      button.click();
    };
    click("Live");
    await tick();
    await tick();
    await delay();
    assert.ok(root.querySelector("h2").textContent.includes("Attempt"));
    const latest = readDevToolsFrames(renderer.devtools).at(-1);
    root.querySelector(".rail button").click();
    await delay();
    await tick();
    await delay();
    assert.ok(root.querySelector("h2").textContent.includes("Attempt " + latest.key.attemptSerial + " /"));
    await tick();
    await tick();
    await delay();
    assert.ok(root.textContent.includes("Selected frame expired"));
    click("Follow latest");
    await delay();
    assert.equal(root.querySelector("canvas").getContext("2d") !== null, true);
    panel.setVisible(false);
    assert.equal(panel.element.getClientRects().length, 0);
    const beforeHidden = snapshots;
    await tick();
    await delay();
    assert.equal(snapshots, beforeHidden);
    panel.setVisible(true);
    await delay();
    assert.ok(snapshots > beforeHidden);
    host.style.display = "none";
    const beforeCssHidden = snapshots;
    await tick();
    await delay();
    assert.equal(snapshots, beforeCssHidden);
    host.style.display = "block";
    await tick();
    await delay();
    host.remove();
    const beforeDetach = snapshots;
    await tick();
    await delay();
    assert.equal(snapshots, beforeDetach);
    document.body.append(host);
    await tick();
    await delay();
    assert.equal(port.control.request({ id: "renderScale", value: -1 }).phase, "rejected");
    assert.equal(port.control.request({ id: "debugView", value: "shading-normal" }).phase, "rejected");
    assert.equal(port.control.request({ id: "ao", value: false }).phase, "accepted");
    assert.equal(port.control.request({ id: "debugView", value: "ao-raw" }).phase, "rejected");
    assert.equal(port.read.debugViews().find((view) => view.view === "ao-raw").status, "unsupported");
    assert.equal(port.control.request({ id: "ao", value: true }).phase, "accepted");
    assert.equal(port.control.request({ id: "debugView", value: "ao-raw" }).phase, "accepted");
    assert.equal(port.control.request({ id: "ao", value: false }).phase, "rejected");
    await tick();
    assert.equal(port.control.request({ id: "debugView", value: "none" }).phase, "accepted");
    await tick();
    const superseded = port.control.request({ id: "bloom", value: true });
    const pending = port.control.request({ id: "bloom", value: false });
    assert.equal(
      port.read.controls().findLast((event) => event.requestId === superseded.requestId).phase,
      "rejected"
    );
    // Inject one genuine pre-submit abort at the existing command seam; do not emulate submit.
    const coordinator = renderer._frameCoordinator,
      begin = coordinator.beginFrame.bind(coordinator);
    coordinator.beginFrame = (...args) => {
      const frame = begin(...args);
      frame.command.onBeforeFinish.addOne(() => {
        throw new Error("UI deliberate pre-submit abort");
      });
      return frame;
    };
    let abort = null;
    try {
      renderer.render(camera, scene);
    } catch (error) {
      abort = error;
    }
    assert.ok(abort instanceof Error && abort.message.includes("UI deliberate pre-submit abort"));
    coordinator.beginFrame = begin;
    assert.equal(
      port.read.controls().findLast((event) => event.requestId === pending.requestId).phase,
      "accepted"
    );
    await tick();
    const applied = port.read.controls().findLast((event) => event.requestId === pending.requestId);
    assert.equal(applied.phase, "applied");
    assert.notEqual(applied.appliedFrame, null);
    assert.equal(renderer.devtools.snapshot(applied.appliedFrame).outcome, "submitted");
    const profile = root.querySelector('select[aria-label="Sampling profile"]');
    profile.value = "work";
    profile.dispatchEvent(new Event("change"));
    await tick();
    assert.ok(
      readDevToolsFrames(renderer.devtools)
        .at(-1)
        .metrics.some(
          (metric) => metric.metricId === "surface.dispatchCommands" && metric.status === "available"
        )
    );
    profile.value = "visibility";
    profile.dispatchEvent(new Event("change"));
    await tick();
    assert.ok(
      !port.read
        .topology(readDevToolsFrames(renderer.devtools).at(-1).context.topologyId)
        .passes.some((pass) => pass.owner === "VisibilityCounterPass")
    );
    root.querySelector('input[aria-label="Capture frame count"]').value = "3";
    click("Capture");
    click("Views");
    await delay();
    assert.ok(
      [...root.querySelectorAll("button")].some(
        (button) =>
          button.disabled &&
          button.textContent === port.read.debugViews().find((view) => view.view === "shading-normal").label
      )
    );
    const debug = port.control.request({ id: "debugView", value: "depth" });
    assert.equal(debug.phase, "accepted");
    await tick();
    port.control.request({ id: "debugView", value: "none" });
    renderer.resize(40, 30);
    await tick();
    panel.setVisible(false);
    const hiddenCapture = snapshots;
    await tick();
    for (let i = 0; i < 300 && renderer.devtools.captureState === "draining"; i++) await delay(5);
    assert.equal(renderer.devtools.captureState, "finalized");
    assert.equal(snapshots, hiddenCapture);
    const c = port.read.status().capacities;
    const json = [...port.control.exportJson()].join("");
    const capture = parseCaptureJson(json, {
      maxBytes: c.budgetBytes,
      maxFrames: 64,
      maxMetrics: 256,
      maxScopes: 512,
      maxFrameSamples: 1024,
      maxAuxiliaryRecords: 512,
      maxDirectoryVersions: 256
    });
    assert.equal(capture.frames.length, 3);
    assert.equal(port.read.frames(180, true).length, 3);
    assert.equal(port.read.frames(1, true, 2)[0].key.attemptSerial, capture.frames[0].key.attemptSerial);
    assert.ok(
      capture.frames.every((frame) =>
        frame.metrics.some(
          (metric) => metric.metricId === "visibility.validKeyPixels" && metric.status === "available"
        )
      )
    );
    const configs = capture.frames.map((frame) =>
      capture.configurations.find((config) => config.revision === frame.context.configRevision)
    );
    assert.equal(configs[0].debugViewId, "depth");
    assert.ok(
      port.read
        .topology(capture.frames[0].context.topologyId)
        .passes.some((pass) => pass.stage === "debug-view")
    );
    assert.ok(
      !port.read
        .topology(capture.frames[1].context.topologyId)
        .passes.some((pass) => pass.stage === "debug-view")
    );
    assert.equal(configs[1].debugViewId, "none");
    assert.equal(configs[1].outputWidth, 40);
    assert.ok(
      capture.controls.some((event) => event.requestId === debug.requestId && event.phase === "applied")
    );
    panel.setVisible(true);
    click("Resources");
    await delay();
    const serial = gpuQueueFacts(renderer.device.queue).serial;
    click("Request checkpoint");
    await delay();
    assert.equal(gpuQueueFacts(renderer.device.queue).serial, serial);
    assert.ok(root.textContent.includes("unknown"));
    // Expire the harness run-button's transient activation to exercise the real Blob fallback,
    // without opening a native file picker in a headless correctness run.
    await delay(5100);
    click("Export JSON");
    await delay();
    assert.ok(root.textContent.includes("Export blob"));
    assert.equal(panel.viewStats.lastExport.status, "succeeded");
    assert.equal(panel.viewStats.lastExport.sink, "blob");
    assert.equal(panel.viewStats.lastExport.attempt, 1);
    assert.ok(panel.viewStats.lastExport.bytes > 0);
    assert.equal(panel.viewStats.lastExport.totalPeakBytes, null);
    click("Compare");
    await delay();
    click("Retained Capture → A");
    await delay();
    const input = root.querySelector('input[aria-label="Import Capture B"]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([json], "capture-b.json", { type: "application/json" }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change"));
    await delay();
    click("Compare A → B");
    await delay();
    assert.ok(root.textContent.includes("Unknown/different conditions disable deltas"));
    assert.ok(root.textContent.includes("p95"));
    const reads = captureReads,
      compareSnapshots = snapshots;
    await tick();
    await delay();
    assert.equal(captureReads, reads);
    assert.equal(snapshots, compareSnapshots);
    click("Export trace A");
    await delay();
    assert.ok(root.textContent.includes("Export blob"));
    assert.equal(panel.viewStats.lastExport.status, "succeeded");
    assert.equal(panel.viewStats.lastExport.sink, "blob");
    assert.equal(panel.viewStats.lastExport.attempt, 2);
    click("Clear offline artifacts");
    await delay();
    assert.equal(root.querySelector('select[aria-label="Trace clock A"]'), null);
    panel.dispose();
    const beforeDisposed = snapshots;
    renderer.device.destroy();
    await renderer.device.lost;
    for (let i = 0; i < 100 && !renderer.deviceLost; i++) await delay(5);
    const session = port.read.sessionId;
    assert.equal(port.read.status().deviceLost, true);
    renderer = await renderer.recoverAfterDeviceLoss();
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    assert.notEqual(renderer.devtoolsPort.read.sessionId, session);
    assert.equal(renderer.devtoolsPort.read.snapshot(capture.frames[0].key), null);
    panel = mountDevTools(host, renderer.devtoolsPort);
    renderer.devtoolsPort.control.mode("live");
    await tick();
    await delay();
    assert.equal(snapshots, beforeDisposed);
    assert.deepEqual(errors, []);
    return {
      realDom: true,
      oldSelectionAndExpiry: true,
      hiddenCssDetachedNoSnapshots: true,
      controlsSupersedeAbortRetry: true,
      debugRestoreAndResize: true,
      streamedCaptureFrames: 3,
      offlineImportCompareTrace: true,
      checkpointExtraSubmits: 0,
      deviceRecoveryNewPort: true,
      uiCostNotQualified: true,
      errors
    };
  } finally {
    panel?.dispose();
    host.remove();
    renderer.destroy();
    if (renderer !== original) original.destroy();
  }
}
