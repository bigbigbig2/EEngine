import assert from "node:assert/strict";
import test from "node:test";
globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage = {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256
};
globalThis.GPUTextureUsage = {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16
};
const { Renderer } = await import("../../.test-dist/render/pipeline/RendererCore.js");
import { FrameCoordinator } from "../../.test-dist/render/FrameCoordinator.js";

function harness(failure) {
  const error = new Error(failure);
  const observers = [];
  const commits = [],
    aborts = [];
  const command = {
    closed: false,
    wasSubmitted: false,
    gpuDone: Promise.resolve(),
    label: "Renderer/visibility-frame",
    observeSubmission(observer) {
      observers.push(observer);
    },
    finish() {
      if (failure === "submit-before") {
        throw error;
      }
      this.wasSubmitted = true;
      this.closed = true;
      for (const observer of observers) {
        observer.submitted(this.gpuDone);
      }
      if (failure === "submit-after") {
        throw error;
      }
    },
    abort(cause) {
      this.closed = true;
      for (const observer of observers) {
        observer.aborted(cause);
      }
    }
  };
  const renderer = new Renderer();
  renderer._frameCoordinator = new FrameCoordinator({}, () => command);
  renderer.beginDiagnostics = () => null;
  renderer.observationsCurrent = () => true;
  renderer.encodeObservationOutput = () => {};
  renderer.renderFrame = function* (observation, batch) {
    batch.aborts.push(() => aborts.push(observation));
    if (failure === "encode" && observation === 2) {
      throw error;
    }
    batch.commits.push(() => commits.push(observation));
    return true;
  };
  return { renderer, error, commits, aborts };
}

test("multi-View frame counts actual submission and settles all observation histories atomically", () => {
  for (const failure of ["encode", "submit-before", "submit-after", "none"]) {
    const { renderer, error, commits, aborts } = harness(failure);
    const frame = renderer.renderViewsFrame([1, 2], 1 / 60);
    const notifications = [];
    renderer.onFrameFinished.add((count) => notifications.push(count));
    if (failure === "none") {
      assert.deepEqual(frame.next(), { done: true, value: true });
    } else {
      assert.throws(
        () => frame.next(),
        (cause) => cause === error
      );
    }
    const submitted = failure === "none" || failure === "submit-after";
    assert.equal(renderer.frame_count, Number(submitted));
    assert.deepEqual(commits, submitted ? [1, 2] : []);
    assert.deepEqual(aborts, submitted ? [] : [2, 1]);
    assert.equal(renderer.frameSubmissionEvidence().submittedCount, Number(submitted));
    assert.deepEqual(notifications, failure === "none" ? [1] : []);
  }
});

test("post-submit observer failure never rolls back or double-counts a multi-View frame", () => {
  const { renderer, commits } = harness("none");
  renderer.onFrameFinished = {
    send1() {
      throw new Error("observer");
    }
  };
  assert.throws(() => renderer.renderViewsFrame([1, 2], 1 / 60).next(), /observer/);
  assert.equal(renderer.frame_count, 1);
  assert.deepEqual(commits, [1, 2]);
});

test("frame admission defers before observation capture or any history mutation", () => {
  const { renderer } = harness("none");
  let deferred = 0;
  renderer._frameCoordinator = {
    canBeginFrame: false,
    deferFrame() {
      deferred++;
    }
  };
  renderer.captureObservation = () => {
    throw new Error("must not capture an unadmitted frame");
  };
  assert.equal(renderer.render([{}]), true);
  assert.equal(renderer.frame_count, 0);
  assert.equal(deferred, 1);
  assert.equal(renderer._lastFrameDeferral, "gpu-completion");
});

test("world GI diagnostics never report a different Scene's cache", () => {
  const renderer = new Renderer(),
    a = {},
    b = {};
  const first = { scene: "a" },
    second = { scene: "b" };
  renderer.worldStates.set(a, { gi: { cost: first } });
  renderer.worldStates.set(b, { gi: { cost: second } });
  assert.equal(renderer.globalIlluminationEvidence(), null);
  assert.equal(renderer.globalIlluminationEvidence(a), first);
  renderer.defaultView = { scene: b };
  assert.equal(renderer.globalIlluminationEvidence(), second);
  renderer.worldStates.delete(b);
  assert.equal(renderer.globalIlluminationEvidence(), null);
});
