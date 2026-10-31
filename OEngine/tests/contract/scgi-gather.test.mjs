import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { scgiGatherPrediction, planScgiGather } from "../../.test-dist/render/gi/ScgiGatherLayout.js";
import { planFinalPixelLightingDirectory } from "../../.test-dist/gpu/FinalPixelAbi.js";
import { ScgiGather } from "../../.test-dist/render/gi/ScgiGather.js";

const y0 = 1 / Math.sqrt(4 * Math.PI);
const y1 = Math.sqrt(3 / (4 * Math.PI));
const limits = {
  maxBufferSize: 256 * 1024 ** 2,
  maxStorageBufferBindingSize: 128 * 1024 ** 2,
  minStorageBufferOffsetAlignment: 256
};

test("Gather stable-camera dependency commits only its captured submitted candidate", async () => {
  const identity = () => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const camera = { view_matrix: identity(), projection_matrix: identity() };
  const owner = Object.assign(Object.create(ScgiGather.prototype), {
    destroyed: false,
    poisoned: false,
    retiring: false,
    prepared: new WeakSet(),
    postEncoded: new WeakSet(),
    role: 0,
    valid: true,
    committedCamera: new Float32Array([...identity(), ...identity()]),
    history: [{}, {}],
    residual: [],
    residualHistory: [[], []],
    source: {},
    inFlight: 0,
    transportFrames: 0,
    reusedFrames: 0,
    releaseRetired() {}
  });
  const view = { camera: { camera, view_projection_matrix: identity() } };
  const settings = { gatherUpdatePeriod: 4, gatherFreeze: false, debug: "combined" };
  const prepare = () => {
    let observer;
    const transaction = {
      command: {
        observeSubmission(value) {
          observer = value;
        }
      },
      publication: { sampleSerial: 5 }
    };
    const frame = owner.prepare(transaction, view, settings, [0, 0, 0], true);
    owner.postEncoded.add(transaction);
    return { frame, observer };
  };
  view.camera.view_projection_matrix[8] = 0.002;
  let work = prepare();
  assert.equal(work.frame.updateTransport, false, "actual jitter is not a transport dependency");
  work.observer.aborted();
  camera.view_matrix[12] = 0.5;
  work = prepare();
  assert.equal(work.frame.updateTransport, true);
  work.observer.aborted();
  assert.equal(owner.committedCamera[12], 0);
  work = prepare();
  assert.equal(work.frame.updateTransport, true, "abort leaves the change visible to retry");
  camera.view_matrix[12] = 2;
  work.observer.submitted(Promise.resolve());
  assert.equal(owner.committedCamera[12], 0.5, "late camera mutation cannot change captured submission");
  work = prepare();
  assert.equal(work.frame.updateTransport, true);
  work.observer.submitted(Promise.resolve());
  camera.projection_matrix[0] = 1.1;
  work = prepare();
  assert.equal(work.frame.updateTransport, true, "stable projection is a real dependency");
  work.observer.aborted();
  await Promise.resolve();
});

test("analytic hemisphere Gram inverse preserves a constant for arbitrary normals and HDR", () => {
  for (const n of [
    [0, 0, 1],
    [1, 0, 0],
    [1 / Math.sqrt(3), 1 / Math.sqrt(3), 1 / Math.sqrt(3)]
  ]) {
    for (const radiance of [0, 0.01, 10, 1e8]) {
      const c = [0, 1, 2, 3].flatMap((term) =>
        [1, 0.5, 0.2].map((color) => {
          const moment = term === 0 ? 2 * Math.PI * y0 : Math.PI * y1 * n[term - 1];
          return radiance * color * moment * (term === 0 ? Math.PI : (2 * Math.PI) / 3);
        })
      );
      for (const d of [n, [0.3, 0.4, Math.sqrt(0.75)], [-0.6, 0, 0.8]]) {
        const value = scgiGatherPrediction(c, n, d);
        for (let channel = 0; channel < 3; channel++) {
          assert.ok(
            Math.abs(value[channel] - radiance * [1, 0.5, 0.2][channel]) < Math.max(1e-12, radiance * 1e-13)
          );
        }
      }
    }
  }
});

test("probe query scratch stays batch bounded and residual directory admits full/stripe/remap", () => {
  const small = planScgiGather(limits, 960, 540, 8, 64, 4096);
  const large = planScgiGather(limits, 1920, 1080, 8, 64, 4096);
  assert.equal(small.directionBytes, large.directionBytes);
  assert.equal(small.directionBytes, 4096 * 32);
  assert.equal(large.historyBytes, 240 * 135 * 160 * 2);
  assert.throws(() => planScgiGather(limits, 3840, 2160, 8, 64, 4096), /binding capacity/);
  assert.ok(
    planScgiGather(limits, 3840, 2160, 12, 16, 4096).work.bytes <= limits.maxStorageBufferBindingSize
  );
  const full = planFinalPixelLightingDirectory(limits, 1, 1, 0, [1920, 1080], true);
  assert.equal(full.giBytes, 960 * 540 * 152);
  const stripe = planFinalPixelLightingDirectory(limits, 1, 1, 0, [3840, 2160], true);
  assert.ok(stripe.windowRows < 2160 && stripe.bytes <= limits.maxStorageBufferBindingSize);
  const remap = planFinalPixelLightingDirectory(
    limits,
    1,
    Math.floor((128 * 1024 ** 2 - 256 * 1024) / 16),
    0,
    [3840, 2160],
    true
  );
  assert.ok(remap.remapped && remap.nativeBytes <= limits.maxStorageBufferBindingSize);
  assert.throws(() => planScgiGather(limits, 100, 100, 8, 64, 32), /complete probe/);
});

test("a tilted support hemisphere has measurable prediction error and is not a constant-field proof", () => {
  const support = [0, 0, 1];
  const receiver = [0.6, 0, 0.8];
  const c = [2 * Math.PI * y0, 0, 0, Math.PI * y1].flatMap((moment, term) => [
    moment * (term === 0 ? Math.PI : (2 * Math.PI) / 3),
    0,
    0
  ]);
  let errorSquared = 0;
  for (let sample = 0; sample < 4096; sample++) {
    const z = (sample + 0.5) / 4096,
      phi = sample * 2.399963229728653;
    const radius = Math.sqrt(1 - z * z);
    const d = [radius * Math.cos(phi), radius * Math.sin(phi), z];
    const correct = scgiGatherPrediction(c, support, d)[0];
    const mixed = scgiGatherPrediction(c, receiver, d)[0];
    assert.ok(Math.abs(correct - 1) < 1e-13);
    errorSquared += (mixed - 1) ** 2 / 4096;
  }
  assert.ok(errorSquared > 0.01, `support mismatch must not be hidden: ${errorSquared}`);
});
