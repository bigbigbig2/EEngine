import assert from "node:assert/strict";
import test from "node:test";
import { LoadingState } from "../shared/loading-state.ts";

const frame = (patch = {}) => ({
  firstCompleted: false,
  fullMaterialCompleted: false,
  bootstrap: false,
  ...patch
});
test("parallel operations retain independent stages and reveal requires completed scene work", () => {
  const state = new LoadingState("cooked");
  const asset = state.begin("assets", "目录");
  const device = state.begin("environment", "设备");
  state.finish(device);
  state.observe(frame({ pipelines: { active: 2, queued: 4, completed: 10, failed: 0 } }));
  assert.equal(state.stages.get("assets"), "active");
  assert.equal(state.stages.get("environment"), "done");
  assert.equal(state.current, "pipelines");
  assert.equal(state.revealed, false);
  state.finish(asset);
  state.observe(frame());
  assert.equal(state.current, "frame");
  assert.equal(state.revealed, false, "empty work queues and resolved promises are not a completed frame");
  state.observe(frame({ firstCompleted: true, bootstrap: true }));
  assert.equal(state.revealed, true);
  assert.equal(state.complete, true, "bootstrap first completion releases the startup curtain");
  assert.match(state.detail, /完整材质/);
});
test("moving views refine again without re-entering the fullscreen loader; limits are not success", () => {
  const state = new LoadingState("cooked");
  const refinement = {
    epoch: 1,
    phase: "view-settled",
    geometryTarget: true,
    texturesFull: true,
    vsmValid: true,
    error: null
  };
  state.observe(frame({ firstCompleted: true, fullMaterialCompleted: true, refinement }));
  assert.equal(state.stages.get("refinement"), "done");
  state.observe(
    frame({
      firstCompleted: true,
      refinement: { ...refinement, epoch: 2, phase: "refining", texturesFull: false }
    })
  );
  assert.equal(state.revealed, true);
  assert.match(state.detail, /纹理/);
  state.observe(frame({ firstCompleted: true, refinement: { ...refinement, phase: "limited" } }));
  assert.equal(state.stages.get("refinement"), "active");
  assert.match(state.detail, /容量限制/);
});
test("failure and cancellation cannot be overwritten by late asynchronous work", () => {
  const state = new LoadingState("raw");
  const token = state.begin("geometry", "准备");
  state.fail(new Error("资产校验失败"));
  state.finish(token);
  state.observe(frame({ firstCompleted: true }));
  assert.equal(state.error, "资产校验失败");
  assert.equal(state.revealed, false);
  const cancelled = new LoadingState("cooked");
  cancelled.cancel();
  cancelled.observe(frame({ firstCompleted: true }));
  assert.equal(cancelled.revealed, false);
});
test("file selection waits without pretend work; procedural inputs do not claim downloads", () => {
  const selection = new LoadingState("selection");
  assert.equal(selection.waitingForInput, true);
  selection.begin("assets", "读取文件");
  assert.equal(selection.waitingForInput, false);
  assert.equal(new LoadingState("procedural").stages.get("assets"), "skipped");
});

test("progress follows real work and first completion releases startup without waiting for full materials or view convergence", () => {
  const state = new LoadingState("cooked");
  assert.equal(state.progress, 0);
  const device = state.begin("environment", "设备");
  assert.equal(state.progress, 0);
  state.finish(device);
  assert.equal(state.progress, 14);
  const assets = state.begin("assets", "目录");
  state.finish(assets);
  assert.equal(state.progress, 28);
  state.observe(frame({ firstCompleted: true, bootstrap: true }));
  assert.equal(state.progress, 100);
  assert.equal(state.complete, true);
  state.observe(
    frame({
      firstCompleted: true,
      fullMaterialCompleted: true,
      refinement: {
        epoch: 1,
        phase: "limited",
        geometryTarget: false,
        texturesFull: false,
        vsmValid: false,
        error: null
      }
    })
  );
  assert.equal(state.complete, true, "capacity status cannot bring back a startup barrier");
  state.observe(
    frame({
      firstCompleted: true,
      fullMaterialCompleted: true,
      refinement: {
        epoch: 1,
        phase: "view-settled",
        geometryTarget: true,
        texturesFull: true,
        vsmValid: true,
        error: null
      }
    })
  );
  assert.equal(state.complete, true);
  assert.equal(state.progress, 100);
});

test("real engine startup milestones and parallel pipeline compilation advance progress continuously and monotonically", () => {
  const state = new LoadingState("procedural");
  const env = state.begin("environment", "初始化");
  state.finish(env);
  const afterEnv = state.progress;
  assert.equal(afterEnv, 16);

  // Outer prepare() starts geometry while pipelines compile in parallel.
  state.begin("geometry", "准备场景");
  state.observe(
    frame({
      pipelines: { active: 4, queued: 16, completed: 4, failed: 0, activeLabel: "FSR3/Accumulate" },
      startup: { initializeReadyAtMs: 50 }
    })
  );
  const p1 = state.progress;
  assert.ok(p1 > afterEnv && p1 < 50, `expected pipeline sub-progress > ${afterEnv}, got ${p1}`);
  assert.equal(state.stageMeta("pipelines"), "4 / 24");

  // Geometry build & materials finish inside prepare() while pipelines continue compiling.
  state.observe(
    frame({
      pipelines: { active: 4, queued: 40, completed: 20, failed: 0, activeLabel: "VSM/AtlasRaster" },
      startup: { initializeReadyAtMs: 50, publicationBuildMs: 80, nativeMaterialsMs: 120 }
    })
  );
  assert.equal(state.stages.get("geometry"), "done");
  assert.equal(state.stages.get("materials"), "done");
  const p2 = state.progress;
  assert.ok(p2 > p1 && p2 < 90, `expected milestone advance > ${p1}, got ${p2}`);

  // More pipelines finish -> progress keeps rising monotonically.
  state.observe(
    frame({
      pipelines: { active: 2, queued: 6, completed: 56, failed: 0, activeLabel: "Clouds/Raymarch" },
      startup: { initializeReadyAtMs: 50, publicationBuildMs: 80, nativeMaterialsMs: 120 }
    })
  );
  const p3 = state.progress;
  assert.ok(p3 > p2 && p3 < 95, `expected continuous pipeline advance > ${p2}, got ${p3}`);

  // Pipelines complete & frame submitted to GPU.
  state.observe(
    frame({
      pipelines: { active: 0, queued: 0, completed: 64, failed: 0 },
      startup: {
        initializeReadyAtMs: 50,
        publicationBuildMs: 80,
        nativeMaterialsMs: 120,
        firstPrepareReadyAtMs: 900,
        firstSubmittedAtMs: 920
      }
    })
  );
  assert.equal(state.stages.get("pipelines"), "done");
  assert.equal(state.stages.get("frame"), "active");
  const p4 = state.progress;
  assert.ok(p4 > p3 && p4 < 100, `expected submitted frame advance > ${p3}, got ${p4}`);

  // GPU completes frame 1 -> 100%.
  state.observe(frame({ firstCompleted: true, fullMaterialCompleted: true }));
  assert.equal(state.progress, 100);
  assert.equal(state.complete, true);
});
