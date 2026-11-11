import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import ts from "typescript";
import "./helpers/engine-source-resolution.mjs";
import "../../engine/tests/webgpu-test-globals.mjs";

globalThis.GPUBufferUsage = Object.freeze({
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512
});
globalThis.GPUTextureUsage = Object.freeze({
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16
});

registerHooks({
  load(url, context, next) {
    if (!url.endsWith(".ts")) return next(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
      }).outputText
    };
  }
});
const { createVsmScene, VSM_SUITES } = await import("../modules/vsm-lab/scene.ts");
const { distribution, summarizeCapture, compareMeasurements } =
  await import("../modules/vsm-lab/measurement.ts");
const { MESA_CAMERA, SKY_SCENE_DEFAULTS } = await import("../shared/mesa-scene.ts");

test("VSM suites preserve ground receiver semantics and share opaque caster resources", () => {
  for (const suite of VSM_SUITES) {
    const content = createVsmScene(suite);
    assert.equal(content.metadata.triangles, 2 + content.casters.length * 12);
    assert.equal(content.metadata.instances, content.casters.length + 1);
    const ground = content.scene.instances.nodes.find((node) => node.name === "Mesa ground");
    assert.equal(ground.castShadow, false);
    assert.equal(ground.receiveShadow, true);
    assert.equal(ground.geometry.getIndexCount(), 6);
    for (const caster of content.casters) {
      assert.equal(caster.geometry, content.casters[0].geometry);
      assert.equal(caster.material, content.casters[0].material);
      assert.equal(caster.castShadow, true);
      assert.equal(caster.receiveShadow, true);
    }
    assert.equal(content.scene.physical_environment.skyLuminanceScale, SKY_SCENE_DEFAULTS.skyScale);
    content.scene.dispose();
  }
});

test("offscreen fixture projects to origin and lies beyond hero camera horizontal frustum", () => {
  const content = createVsmScene("offscreen");
  const caster = content.casters[0];
  const sun = content.scene.physical_environment.sunDirectionWorld;
  assert.ok(Math.abs(caster.position.x - (caster.position.y * sun[0]) / sun[1]) < 1e-9);
  assert.ok(Math.abs(caster.position.z - (caster.position.y * sun[2]) / sun[1]) < 1e-9);
  const forward = [
    MESA_CAMERA.target.x - MESA_CAMERA.position.x,
    MESA_CAMERA.target.z - MESA_CAMERA.position.z
  ];
  const offset = [caster.position.x - MESA_CAMERA.position.x, caster.position.z - MESA_CAMERA.position.z];
  const cosine =
    (forward[0] * offset[0] + forward[1] * offset[1]) / (Math.hypot(...forward) * Math.hypot(...offset));
  const halfFov = Math.atan((Math.tan((MESA_CAMERA.fovDegrees * Math.PI) / 360) * 16) / 9);
  assert.ok(Math.acos(cosine) > halfFov + Math.asin(1 / Math.hypot(...offset)));
  content.scene.dispose();
});

test("VSM scale suite has exact requested caster counts and finite affine bounds", () => {
  for (const count of [1, 8, 32, 128]) {
    const content = createVsmScene("scale", count);
    assert.equal(content.casters.length, count);
    for (const caster of content.casters) assert.ok(Array.from(caster.bounding_box).every(Number.isFinite));
    content.scene.dispose();
  }
});

test("measurement percentiles retain unavailable emptiness and use nearest rank", () => {
  assert.deepEqual(distribution([]), { samples: 0, p50: null, p95: null, max: null });
  assert.deepEqual(distribution([4, 1, 3, 2]), { samples: 4, p50: 2, p95: 4, max: 4 });
});

test("GPU summary excludes incomplete frames and A/B rejects incompatible captures", () => {
  const timing = (scopeId, start, end) => ({
    scopeId,
    status: "available",
    clockDomain: "gpu",
    durationMs: (end - start) * 1e-6,
    rawStartNs: String(start),
    rawEndNs: String(end)
  });
  const complete = {
    outcome: "submitted",
    finalization: "complete",
    incompleteReasons: [],
    metrics: [],
    timings: [timing(227, 0, 1000000), timing(198, 100000, 200000)]
  };
  const incomplete = {
    ...complete,
    timings: [
      timing(227, 0, 1000000),
      {
        ...timing(198, 100000, 200000),
        status: "unavailable",
        durationMs: null,
        rawStartNs: null,
        rawEndNs: null
      }
    ]
  };
  const summary = summarizeCapture({
    capture: { state: "finalized" },
    catalogs: {
      scopes: [
        { id: 227, owner: "Command", role: "instrumentation", domain: "gpu" },
        { id: 198, owner: "VsmAllocatePagesPass", name: "Allocation", role: "production", domain: "gpu" }
      ]
    },
    frames: [complete, incomplete]
  });
  assert.equal(summary.completeGpuFrames, 1);
  assert.equal(summary.commandMs.samples, 1);
  assert.equal(summary.vsmProducerScopeSumMs.samples, 1);
  assert.equal(summary.perPass[0].unavailableFrames, 1);
  assert.throws(
    () => compareMeasurements({ parityHash: "a", summary }, { parityHash: "b", summary }),
    /mismatch/
  );
  assert.throws(
    () => compareMeasurements({ parityHash: "a", summary }, { parityHash: "a", summary }),
    /complete GPU/
  );
});
