import test from "node:test";
import assert from "node:assert/strict";
import { HOTSWAP_BOUNDARIES, normalizeRepoRelPath, planHotSwap } from "../ecp/hotswap-planner.mjs";

function graphOf(edges) {
  const map = new Map();
  for (const [k, v] of Object.entries(edges)) {
    map.set(k.toLowerCase(), v);
  }
  return (relPath) => map.get(relPath.toLowerCase()) ?? [];
}

test("hotswap planner: returns noop when no files changed", () => {
  const plan = planHotSwap({ changedFiles: [], getImporters: () => [] });
  assert.equal(plan.mode, "noop");
  assert.equal(plan.targets.length, 0);
  assert.equal(plan.leaks.length, 0);
});

test("hotswap planner: direct Tier 2 pass edit hits boundary without walking into RendererCore", () => {
  const getImporters = graphOf({
    "engine/src/render/surface/SurfacePresentPass.ts": ["engine/src/render/pipeline/RendererCore.ts"]
  });
  const plan = planHotSwap({
    changedFiles: ["engine\\src\\render\\surface\\SurfacePresentPass.ts"],
    getImporters
  });
  assert.equal(plan.mode, "hot-swap");
  assert.equal(plan.tier, 2);
  assert.deepEqual(
    plan.targets.map((t) => t.id),
    ["surface-present"]
  );
  assert.deepEqual(plan.invalidateFiles, ["engine/src/render/surface/SurfacePresentPass.ts"]);
});

test("hotswap planner: transitive helper under Tier 2 pass invalidates chain up to boundary", () => {
  const getImporters = graphOf({
    "engine/src/render/surface/DisplayColorGrading.ts": [
      "engine/src/render/surface/SurfacePresentPass.ts"
    ],
    "engine/src/render/surface/SurfacePresentPass.ts": [
      "engine/src/render/pipeline/RendererCore.ts"
    ]
  });
  const plan = planHotSwap({
    changedFiles: ["engine/src/render/surface/DisplayColorGrading.ts"],
    getImporters
  });
  assert.equal(plan.mode, "hot-swap");
  assert.equal(plan.tier, 2);
  assert.deepEqual(
    plan.targets.map((t) => t.id),
    ["surface-present"]
  );
  assert.ok(plan.invalidateFiles.includes("engine/src/render/surface/DisplayColorGrading.ts"));
  assert.ok(plan.invalidateFiles.includes("engine/src/render/surface/SurfacePresentPass.ts"));
});

test("hotswap planner: shared lighting WGSL automatically discovers BOTH native-surface and opaque-deferred while ignoring static ABI helper edge", () => {
  const getImporters = graphOf({
    "engine/src/shaders/native/native_surface_lighting.ts": [
      "engine/src/shaders/native/native_surface.ts",
      "engine/src/shaders/opaque_deferred_lighting.ts",
      "engine/src/render/program/FrameProgramLowering.ts"
    ],
    "engine/src/shaders/opaque_deferred_lighting.ts": [
      "engine/src/render/lighting/OpaqueDeferredLightingPass.ts",
      "engine/src/render/program/FrameProgramLowering.ts",
      "engine/src/render/surface/NativeSurface.ts"
    ]
  });
  const plan = planHotSwap({
    changedFiles: ["engine/src/shaders/native/native_surface_lighting.ts"],
    getImporters
  });
  assert.equal(plan.mode, "hot-swap");
  assert.deepEqual(
    plan.targets.map((t) => t.id),
    ["native-surface-shaders", "opaque-deferred"]
  );
  assert.ok(plan.invalidateFiles.includes("engine/src/shaders/native/native_surface_lighting.ts"));
  assert.ok(plan.invalidateFiles.includes("engine/src/shaders/native/native_surface.ts"));
  assert.ok(plan.invalidateFiles.includes("engine/src/shaders/opaque_deferred_lighting.ts"));
  assert.ok(plan.invalidateFiles.includes("engine/src/render/lighting/OpaqueDeferredLightingPass.ts"));
});

test("hotswap planner: core/ABI leak automatically falls back to full-reload with exact leak proof", () => {
  const getImporters = graphOf({
    "engine/src/gpu/GpuInstanceAbi.ts": [
      "engine/src/shaders/native/native_surface.ts",
      "engine/src/gpu/GpuRenderWorld.ts"
    ],
    "engine/src/gpu/GpuRenderWorld.ts": ["engine/src/gpu/GraphicsContext.ts"],
    "engine/src/gpu/GraphicsContext.ts": ["engine/src/render/pipeline/RendererCore.ts"],
    "engine/src/render/pipeline/RendererCore.ts": []
  });
  const plan = planHotSwap({
    changedFiles: ["engine/src/gpu/GpuInstanceAbi.ts"],
    getImporters
  });
  assert.equal(plan.mode, "full-reload");
  assert.equal(plan.tier, 3);
  assert.ok(plan.leaks.length > 0);
  assert.ok(plan.fallbackReason.includes("RendererCore.ts"));
});

test("hotswap planner: mixed leaf pass + RendererCore edit safely falls back to full-reload", () => {
  const getImporters = graphOf({
    "engine/src/render/surface/SurfacePresentPass.ts": ["engine/src/render/pipeline/RendererCore.ts"],
    "engine/src/render/pipeline/RendererCore.ts": []
  });
  const plan = planHotSwap({
    changedFiles: [
      "engine/src/render/surface/SurfacePresentPass.ts",
      "engine/src/render/pipeline/RendererCore.ts"
    ],
    getImporters
  });
  assert.equal(plan.mode, "full-reload");
  assert.ok(plan.leaks.some((l) => l.changedFile.includes("RendererCore.ts")));
});

test("hotswap planner: normalizes Windows absolute paths & registers all 20 unique boundaries", () => {
  const ids = new Set(HOTSWAP_BOUNDARIES.map((b) => b.id));
  assert.equal(ids.size, HOTSWAP_BOUNDARIES.length);
  assert.equal(HOTSWAP_BOUNDARIES.length, 20);
  const rel = normalizeRepoRelPath(
    "D:\\code\\EEngine - 副本\\engine\\src\\render\\environment\\FogView.ts?t=123",
    "D:\\code\\EEngine - 副本"
  );
  assert.equal(rel, "engine/src/render/environment/FogView.ts");
});
