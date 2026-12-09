import "../webgpu-test-globals.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { SpotLight } from "../../.test-dist/light/SpotLight.js";
import { RectAreaLight } from "../../.test-dist/light/RectAreaLight.js";
import { mat4Invert } from "../../.test-dist/core/math/Mat4.js";
import { NATIVE_SCOPE_CATALOG } from "../../.test-dist/devtools/NativeScopeCatalog.js";
import { DevToolsRuntime, MetricCatalog } from "../../.test-dist/devtools/index.js";
import {
  EngineAgentBridge,
  ECP_TOOLSETS,
  shouldAutoAttachAgentBridge,
  unprojectReverseZPixel
} from "../../.test-dist/devtools/AgentBridge.js";
import {
  applyScenePresetV2,
  classifyLightKind,
  exportScenePresetV2
} from "../../.test-dist/devtools/ScenePresetV2.js";

test("shouldAutoAttachAgentBridge stays false by default and activates on explicit flag", () => {
  const prev = globalThis.__EENGINE_ECP_AUTO__;
  try {
    delete globalThis.__EENGINE_ECP_AUTO__;
    assert.equal(shouldAutoAttachAgentBridge(), false);
    globalThis.__EENGINE_ECP_AUTO__ = true;
    assert.equal(shouldAutoAttachAgentBridge(), true);
  } finally {
    if (prev === undefined) {
      delete globalThis.__EENGINE_ECP_AUTO__;
    } else {
      globalThis.__EENGINE_ECP_AUTO__ = prev;
    }
  }
});

test("unprojectReverseZPixel round-trips world points accurately with PerspectiveCamera infinite Reverse-Z", () => {
  const camera = new PerspectiveCamera({ fovDegrees: 50, near: 0.1, far: 500, aspect: 16 / 9 });
  camera.position.set(4, 3, -8);
  camera.lookAt({ x: 1, y: 0.5, z: 2 });
  camera.update();

  const invVP = new Float32Array(16);
  assert.equal(mat4Invert(invVP, camera.viewProjectionMatrix), true);

  const testPoints = [
    [1, 0.5, 2],
    [2.25, 1.1, 3.5],
    [-0.75, -0.4, 5.2]
  ];
  const vp = camera.viewProjectionMatrix;
  for (const [wx, wy, wz] of testPoints) {
    const cx = vp[0] * wx + vp[4] * wy + vp[8] * wz + vp[12];
    const cy = vp[1] * wx + vp[5] * wy + vp[9] * wz + vp[13];
    const cz = vp[2] * wx + vp[6] * wy + vp[10] * wz + vp[14];
    const cw = vp[3] * wx + vp[7] * wy + vp[11] * wz + vp[15];
    assert.ok(cw > 0);
    const ndcX = cx / cw;
    const ndcY = cy / cw;
    const depth = cz / cw;
    const u = (ndcX + 1) * 0.5;
    const v = (1 - ndcY) * 0.5;

    const out = unprojectReverseZPixel(u, v, depth, invVP, [
      camera.position.x,
      camera.position.y,
      camera.position.z
    ]);
    assert.equal(out.hit, true);
    assert.ok(Math.abs(out.worldPos[0] - wx) < 1e-4);
    assert.ok(Math.abs(out.worldPos[1] - wy) < 1e-4);
    assert.ok(Math.abs(out.worldPos[2] - wz) < 1e-4);
    const expectedDist = Math.hypot(wx - 4, wy - 3, wz + 8);
    assert.ok(Math.abs(out.linearDistance - expectedDist) < 1e-4);
  }

  const sky = unprojectReverseZPixel(0.5, 0.5, 0, invVP);
  assert.equal(sky.hit, false);
  assert.equal(sky.worldPos, null);
});

test("classifyLightKind and ScenePresetV2 round-trip lights, camera, materials, and environment", () => {
  const scene = new Scene();
  const mat = new StandardMaterial();
  mat.name = "HeroBrass";
  mat.roughness_factor = 0.35;
  mat.metallic_factor = 0.85;
  const mesh = Mesh.from(new BoxGeometry(2, 2, 2), mat);
  mesh.name = "HeroBox";
  scene.add(mesh);

  const dir = new DirectionalLight();
  dir.name = "KeySun";
  dir.intensity = 3.5;
  const pt = new PointLight();
  pt.name = "FillBulb";
  pt.intensity = 12;
  pt.distance = 8;
  pt.position.set(1, 2, 3);
  const spot = new SpotLight();
  spot.name = "RimSpot";
  spot.intensity = 25;
  spot.angle = 0.45;
  spot.penumbra = 0.2;
  const rect = new RectAreaLight();
  rect.name = "Softbox";
  rect.width = 2.5;
  rect.height = 1.5;
  rect.intensity = 40;
  rect.twoSided = true;
  scene.add(dir, pt, spot, rect);

  assert.equal(classifyLightKind(dir), "directional");
  assert.equal(classifyLightKind(pt), "point");
  assert.equal(classifyLightKind(spot), "spot");
  assert.equal(classifyLightKind(rect), "rectArea");

  const camera = new PerspectiveCamera({ fovDegrees: 45, near: 0.1, far: 300, aspect: 16 / 9 });
  camera.position.set(0, 2, -6);
  camera.lookAt({ x: 0, y: 0, z: 0 });
  camera.update();

  const exported = exportScenePresetV2({
    example: "unit-test",
    scene,
    camera,
    materialOverrides: [{ name: "HeroBrass", roughness_factor: 0.2, metallic_factor: 0.9 }]
  });
  assert.equal(exported.schema, "eengine-scene-preset-v2");
  assert.equal(exported.lighting.lights.length, 4);
  assert.deepEqual(
    exported.lighting.lights.map((l) => l.kind),
    ["directional", "point", "spot", "rectArea"]
  );

  // Mutate scene state, then verify applyScenePresetV2 restores exact values.
  camera.position.set(99, 99, 99);
  camera.fovDegrees = 80;
  rect.width = 0.2;
  mat.roughness_factor = 0.99;

  const report = applyScenePresetV2(exported, { scene, camera });
  assert.ok(report.appliedSections.includes("camera"));
  assert.ok(report.appliedSections.includes("lighting"));
  assert.ok(report.appliedSections.includes("materialOverrides"));
  assert.equal(report.warnings.length, 0);
  assert.ok(Math.abs(camera.position.z - -6) < 1e-3);
  assert.ok(Math.abs(camera.fovDegrees - 45) < 1e-2);
  assert.ok(Math.abs(rect.width - 2.5) < 1e-3);
  assert.ok(Math.abs(mat.roughness_factor - 0.2) < 1e-4);
});

test("EngineAgentBridge supports camera, scene, lights, materials, and checkpoint rollback", async () => {
  const scene = new Scene();
  const mat = new StandardMaterial();
  mat.name = "FloorStone";
  mat.roughness_factor = 0.7;
  const mesh = Mesh.from(new BoxGeometry(4, 0.2, 4), mat);
  mesh.name = "Floor";
  scene.add(mesh);

  const camera = new PerspectiveCamera({ fovDegrees: 50, near: 0.1, far: 200, aspect: 16 / 9 });
  camera.position.set(0, 3, -5);
  camera.lookAt({ x: 0, y: 0, z: 0 });
  camera.update();

  const bridge = new EngineAgentBridge();
  // Bind with null renderer (scene/camera actions work cleanly without a GPUDevice).
  bridge.bindFrame(null, scene, camera);

  assert.equal(bridge.toolsets(), ECP_TOOLSETS);
  assert.equal(ECP_TOOLSETS.length, 8);
  assert.ok(ECP_TOOLSETS.some((t) => t.domain === "dev"));
  assert.ok(ECP_TOOLSETS.some((t) => t.domain === "arch"));
  const visualToolset = ECP_TOOLSETS.find((t) => t.domain === "visual");
  assert.ok(visualToolset?.actions.some((a) => a.action === "capture_aov_float"));
  assert.ok(visualToolset?.actions.some((a) => a.action === "inspect_pixel_full"));

  await bridge.invoke("scene", "checkpoint_save", { name: "initial" });
  const added = await bridge.invoke("scene", "upsert_light", {
    name: "KeySoftbox",
    kind: "rectArea",
    position: [2, 4, -2],
    target: [0, 0, 0],
    width: 3,
    height: 1.5,
    intensity: 80
  });
  assert.equal(added.created, true);
  assert.equal(added.light.kind, "rectArea");
  assert.equal(scene.lights.elements.length, 1);

  const patched = await bridge.invoke("scene", "patch_material", {
    name: "FloorStone",
    roughness_factor: 0.15
  });
  assert.equal(patched.patchedCount, 1);
  assert.ok(Math.abs(mat.roughness_factor - 0.15) < 1e-5);

  await bridge.invoke("camera", "set", { position: [5, 5, 5], target: [0, 0, 0], fovDegrees: 60 });
  const camAfter = await bridge.invoke("camera", "get", {});
  assert.equal(camAfter.fovDegrees, 60);

  const restored = await bridge.invoke("scene", "checkpoint_restore", { name: "initial" });
  assert.equal(restored.restored, "initial");
  assert.equal(scene.lights.elements.length, 0);
  assert.ok(Math.abs(mat.roughness_factor - 0.7) < 1e-5);
  const camRestored = await bridge.invoke("camera", "get", {});
  assert.equal(camRestored.fovDegrees, 50);

  // Automatic LIFO undo/redo stack across light + material + camera edits.
  await bridge.invoke("scene", "upsert_light", {
    name: "UndoRim",
    kind: "spot",
    position: [0, 5, -3],
    target: [0, 0, 0],
    intensity: 60
  });
  await bridge.invoke("scene", "patch_material", { name: "FloorStone", roughness_factor: 0.22 });
  await bridge.invoke("camera", "set", { fovDegrees: 38 });
  const hist = await bridge.invoke("scene", "history", {});
  assert.ok(hist.undoDepth >= 3);
  assert.equal(hist.redoDepth, 0);

  // Undo camera -> fov back to 50
  const u1 = await bridge.invoke("scene", "undo", {});
  assert.equal(u1.undone, true);
  assert.equal((await bridge.invoke("camera", "get", {})).fovDegrees, 50);
  // Undo material -> roughness back to 0.7
  const u2 = await bridge.invoke("scene", "undo", {});
  assert.equal(u2.undone, true);
  assert.ok(Math.abs(mat.roughness_factor - 0.7) < 1e-5);
  // Undo light -> UndoRim removed
  const u3 = await bridge.invoke("scene", "undo", {});
  assert.equal(u3.undone, true);
  assert.equal(scene.lights.elements.length, 0);

  // Redo all three -> state cleanly re-applied
  assert.equal((await bridge.invoke("scene", "redo", {})).redone, true);
  assert.equal(scene.lights.elements.length, 1);
  assert.equal((await bridge.invoke("scene", "redo", {})).redone, true);
  assert.ok(Math.abs(mat.roughness_factor - 0.22) < 1e-5);
  assert.equal((await bridge.invoke("scene", "redo", {})).redone, true);
  assert.equal((await bridge.invoke("camera", "get", {})).fovDegrees, 38);
});

test("DevTools audit fixes: NATIVE_SCOPE_CATALOG uniqueness and FrameStore overview incomplete gating", () => {
  const seen = new Set();
  for (const scope of NATIVE_SCOPE_CATALOG) {
    assert.equal(seen.has(scope.id), false, `Duplicate scope id ${scope.id}`);
    seen.add(scope.id);
  }
  for (const id of [288, 318, 328, 350, 351, 352, 353, 354, 355, 356, 357, 358]) {
    assert.equal(seen.has(id), true, `Missing audited scope id ${id}`);
  }

  // Verify FrameStore.overviews() does not publish a deceptive gpuScopeSumMs on an incomplete frame.
  let now = 10;
  const catalog = new MetricCatalog(
    [],
    [{ id: 7, owner: "fixture", name: "GPU kernel", domain: "gpu", role: "production" }]
  );
  const runtime = new DevToolsRuntime({
    sessionId: "overview-gate",
    catalog,
    automaticDeadlines: false,
    now: () => now,
    budget: {
      liveFrames: 2,
      captureFrames: 2,
      spansPerFrame: 4,
      metricsPerFrame: 4,
      maxJobs: 4,
      maxObservations: 4,
      maxTopologyVersions: 4,
      maxConfigurationVersions: 4,
      maxDirectoryBytes: 128 * 1024,
      maxBytes: 2 * 1024 * 1024
    }
  });
  runtime.registerProfile(
    {
      id: "live",
      mode: "live",
      groups: ["host"],
      timestampScopes: [7],
      maxGpuIntervals: 4,
      maxReadbackBytesPerSample: 64,
      experimentId: null
    },
    []
  );
  runtime.registerConfiguration({
    revision: 1,
    outputRevision: 1,
    outputWidth: 64,
    outputHeight: 64,
    internalWidth: 64,
    internalHeight: 64,
    cssWidth: null,
    cssHeight: null,
    pixelRatio: 1,
    renderScale: 1,
    admissionProfile: "latency",
    temporalPolicy: "none",
    debugViewId: "none",
    values: [],
    alteredWorkload: false,
    alteredReasons: []
  });
  runtime.selectProfile("live");
  runtime.setMode("live");

  const frame = runtime.beginAttempt({
    rendererFrameIndex: 0,
    submissionSerial: null,
    topologyId: null,
    configRevision: 1,
    outputRevision: 1,
    temporalRevision: 0,
    temporalFrameIndex: null
  });
  const ticket = runtime.requestGpuTiming(frame, {
    scopeId: 7,
    occurrence: 0,
    topologyId: null,
    passId: null,
    parentTimingIndex: null,
    clockDomain: "gpu/0",
    startMs: null,
    observedAtHostMs: now
  });
  runtime.markIncomplete(frame, "topology-capacity-exceeded");
  const issue = runtime.issueSubmission(frame, 1);
  runtime.endAttempt(frame, "submitted");
  runtime.completeGpuTiming(runtime.bindTicket(ticket, issue), 2.5, [1000000n, 3500000n]);

  const overview = runtime.frameOverviews(1)[0];
  assert.equal(overview.gpuScopeSumMs, null);
  runtime.dispose();
});
