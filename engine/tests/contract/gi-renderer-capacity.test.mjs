import assert from "node:assert/strict";
import test from "node:test";

// Module-load and constructor globals only (no WebGPU in Node).
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 };
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 };
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };

const { GiRenderer } = await import("../../.test-dist/render/gi/GiRenderer.js");

/*
 * B1 GiRenderer error surfacing. Owner creation (GiWorldField, GiViewGather; GiSceneMaterials
 * when Native materials exist) runs in the background and never blocks a frame; a failure
 * there is stored and thrown from the next prepareFrame, exactly once (GiRenderer.prepareFrame
 * clears it, so the following frame retries creation instead of throwing again).
 * B1 has no capacity planner: cost.capacityFailure is always null (the retired R3 W4
 * capacity cases tested the old GiWorld background plan and were removed with it).
 */

/** Mock device at the owner-creation boundary: neutral 1x1 textures succeed; every GI
 * compute pipeline compile rejects with `state.fail()`. */
function harness() {
  const state = { compiles: 0, fail: () => new TypeError("device exploded") };
  const texture = () => ({ createView: () => ({}), destroy() {} });
  const device = {
    lost: new Promise(() => {}),
    createTexture: texture,
    createShaderModule: (descriptor) => ({ label: descriptor?.label ?? "" }),
    createComputePipelineAsync: async () => {
      state.compiles++;
      if (state.hang) return new Promise(() => {});
      throw state.fail();
    },
    createBuffer: () => ({ size: 0, destroy() {} }),
    createBindGroup: () => ({}),
    createCommandEncoder: () => { throw new Error("no GPU work is encoded by prepareFrame"); },
    queue: { submit() {}, writeBuffer() {}, onSubmittedWorkDone: () => Promise.resolve() }
  };
  const graphics = {
    device,
    gpu_scene: {},
    texture_residency: { virtualTextures: null },
    resource_accounting: { created: (_d, owner) => ({ owner }), destroyed() {} }
  };
  const renderer = new GiRenderer(graphics, 1, { enabled: true, profile: "performance", contactOcclusion: 0 });
  return { renderer, state };
}

const identity = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const view = { camera: { camera: { worldMatrix: identity } }, gpu_camera_state: { viewProjectionMatrix: identity, view_projection_matrix_inverse: identity } };
/** No Native materials: GiSceneMaterials is not created, so only field + gather compile. */
const runtime = { instanceHandle: {}, nativeMaterials: null };

function input(frameIndex) {
  return {
    command: { gpuDone: Promise.resolve() },
    view,
    runtime,
    products: [],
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

/** Frames (each followed by a macrotask turn) until prepareFrame throws; returns the error and frame. */
async function untilThrown(renderer, frame = 0) {
  for (; frame < 64; frame++) {
    try {
      renderer.prepareFrame(input(frame));
    } catch (error) {
      return { error, frame };
    }
    await settle();
  }
  assert.fail("the background owner failure never surfaced from prepareFrame");
}

test("GiRenderer B1: pending owner creation never blocks a frame; inactive neutral D; capacityFailure is null", async () => {
  const { renderer, state } = harness();
  state.hang = true;
  for (let frame = 0; frame < 8; frame++) {
    const bound = renderer.prepareFrame(input(frame));
    assert.equal(bound.active, false);
    assert.equal(bound.identity, null);
    assert.equal(bound.diffuse, bound.visibility, "inactive frames bind the neutral texture");
    await settle();
  }
  assert.ok(state.compiles > 0, "background owner creation started");
  const cost = renderer.cost;
  assert.equal(cost.worldReady, false);
  assert.equal(cost.capacityFailure, null);
  assert.equal(cost.views, 1);
  assert.equal(cost.screens, 0, "no View gather is live yet");
});

test("GiRenderer B1: a background owner-creation error is thrown from the next prepareFrame, once", async () => {
  const { renderer, state } = harness();
  assert.equal(renderer.prepareFrame(input(0)).active, false, "the creating frame itself does not throw");
  const { error, frame } = await untilThrown(renderer, 1);
  assert.ok(state.compiles > 0);
  assert.equal(error.name, "TypeError");
  assert.equal(error.message, "device exploded");
  assert.equal(renderer.cost.capacityFailure, null);
  assert.doesNotThrow(() => renderer.prepareFrame(input(frame + 1)), "the stored failure is thrown only once");
});

test("GiRenderer B1: a RangeError from owner creation is surfaced, not swallowed as a capacity failure", async () => {
  const { renderer, state } = harness();
  state.fail = () => new RangeError("GI admission exceeded");
  const { error } = await untilThrown(renderer);
  assert.equal(error.name, "RangeError");
  assert.match(error.message, /GI admission exceeded/);
  assert.equal(renderer.cost.capacityFailure, null, "B1 keeps no capacity-failure state");
});