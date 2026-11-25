import assert from "node:assert/strict";
import test from "node:test";

globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 4 };
globalThis.GPUShaderStage ??= { COMPUTE: 4 };

const { GiRenderer } = await import("../../.test-dist/render/gi/GiRenderer.js");

/*
 * R3 W4: a capacity rejection of the background plan (RangeError) turns GI inactive
 * and observable through cost.capacityFailure; the same input is not replanned; a
 * changed input clears the failure and plans again. Any other error still surfaces
 * from prepareFrame.
 */

/**
 * Mock device (only the 1x1 neutral textures) and a fake GI world at the plan
 * boundary: `prepare` (the background plan) throws `fail()`; everything from the
 * schedule cadence to cost.capacityFailure is the production GiRenderer.
 */
function harness() {
  const state = { calls: 0, fail: () => new RangeError("SDF instances 9 > maxInstances 8") };
  const texture = () => ({ createView: () => ({}), destroy() {} });
  const device = { lost: new Promise(() => {}), createTexture: texture };
  const graphics = {
    device,
    gpu_scene: {},
    resource_accounting: { created: (_d, owner) => ({ owner }), destroyed() {} }
  };
  const renderer = new GiRenderer(graphics, 1, { enabled: true, profile: "performance", contactOcclusion: 0 });
  const world = {
    ready: false,
    needsSource: false,
    coarseOrigin: [0, 0, 0],
    worldLighting: null,
    prepareEvidence: null,
    sdfWorld: null,
    allocatedBytes: 0,
    setCamera() {},
    observe() {},
    lightingMatches: () => false,
    async prepare() {
      state.calls++;
      throw state.fail();
    },
    retire() {}
  };
  renderer.world = world; // the private field pump() would otherwise create
  return { renderer, state };
}
const identity = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const view = { camera: { camera: { worldMatrix: identity } }, gpu_camera_state: { viewProjectionMatrix: identity, view_projection_matrix_inverse: identity } };

function input(frameIndex, runtime, products) {
  return {
    command: { gpuDone: Promise.resolve() },
    view,
    runtime,
    products,
    width: 64,
    height: 64,
    frameIndex,
    lights: {},
    authoredEnvironment: null,
    physical: null,
    sunDirection: [0, 1, 0],
    sunIrradiance: [1, 1, 1],
    lightEpoch: 0,
    environmentEpoch: 0,
    resetHistory: false
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Frames until the warm-up cadence has run one background plan; returns the next frame index. */
async function untilPlanned(renderer, state, runtime, products, frame = 0) {
  const calls = state.calls;
  for (; frame < 64 && state.calls === calls; frame++) {
    assert.equal(renderer.prepareFrame(input(frame, runtime, products)).active, false);
    await settle();
  }
  assert.ok(state.calls > calls, "the background plan ran");
  return frame;
}

test("GiRenderer: capacity RangeError → inactive with cost.capacityFailure; no replan until the input changes", async () => {
  const { renderer, state } = harness();
  const runtime = { instanceHandle: {} };
  const products = [];
  const next = await untilPlanned(renderer, state, runtime, products);
  assert.match(renderer.cost.capacityFailure, /maxInstances/);

  // Same input: GI stays inactive and nothing is planned again, past the idle cadence.
  const calls = state.calls;
  for (let frame = next; frame < next + 70; frame++) {
    assert.equal(renderer.prepareFrame(input(frame, runtime, products)).active, false);
    await settle();
  }
  assert.equal(state.calls, calls, "no replan while the input is unchanged");
  assert.match(renderer.cost.capacityFailure, /maxInstances/);

  // Changed product list: the failure clears at once and the same frame replans
  // (the cadence counts as due).
  state.fail = () => new RangeError("SDF instances 10 > maxInstances 8");
  const changed = [...products];
  renderer.prepareFrame(input(next + 70, runtime, changed));
  assert.equal(renderer.cost.capacityFailure, null, "a changed input clears the failure");
  await settle();
  assert.equal(state.calls, calls + 1, "replanned once after the input changed");
  assert.match(renderer.cost.capacityFailure, /instances 10/);

  // Changed instance world: cleared and replanned as well.
  const world = { instanceHandle: {} };
  renderer.prepareFrame(input(next + 71, world, changed));
  assert.equal(renderer.cost.capacityFailure, null);
  await settle();
  assert.equal(state.calls, calls + 2);
  assert.match(renderer.cost.capacityFailure, /instances 10/);
});
test("GiRenderer: a non-capacity plan error is thrown from the next prepareFrame", async () => {
  const { renderer, state } = harness();
  state.fail = () => new TypeError("device exploded");
  const runtime = { instanceHandle: {} };
  const next = await untilPlanned(renderer, state, runtime, []);
  assert.equal(renderer.cost.capacityFailure, null);
  assert.throws(() => renderer.prepareFrame(input(next, runtime, [])), { name: "TypeError", message: "device exploded" });
});
