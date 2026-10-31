import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { Node3D } from "../../.test-dist/scene/Node3D.js";
import assert from "node:assert/strict";
import test from "node:test";

globalThis.GPUShaderStage = { COMPUTE: 1 };
const [{ GPUViewContext }, { GPUCameraState }] = await Promise.all([
  import("../../.test-dist/render/ViewContext.js"),
  import("../../.test-dist/render/GPUCameraState.js")
]);

function signal() {
  const handlers = [];
  return {
    addOne(handler) {
      handlers.push(handler);
    },
    dispatch(...args) {
      for (const handler of handlers.splice(0)) handler(...args);
    }
  };
}

function command(copies) {
  return {
    gpu_encoder: {
      copyBufferToBuffer(...args) {
        copies.push(args);
      }
    },
    onFinished: signal(),
    onAborted: signal(),
    observeSubmission(observer) {
      this.onFinished.addOne(() => observer.submitted(Promise.resolve()));
      this.onAborted.addOne((_, error) => observer.aborted(error));
    }
  };
}

test("View camera mirror, HZB publication and frame index commit only after submit", () => {
  const view = Object.create(GPUViewContext.prototype);
  const sourceBuffer = { size: 64 };
  const previousBuffer = { size: 64 };
  let cpuCopies = 0;
  let hzbCommits = 0;
  let hzbInvalidations = 0;
  view.camera = { buffer: sourceBuffer };
  view.gpu_previous_camera_state = {
    buffer: previousBuffer,
    copyCpu(source) {
      assert.equal(source, view.camera);
      cpuCopies++;
    }
  };
  view.hierarchical_z_buffer = {
    commitHistory(index) {
      assert.equal(index, 9);
      hzbCommits++;
    },
    invalidate(reason) {
      assert.equal(reason, "explicit");
      hzbInvalidations++;
    }
  };
  view.frame_index = 3;
  const copies = [];
  const aborted = command(copies);
  view.finish_frame(aborted, 9);
  assert.deepEqual(copies, [[sourceBuffer, 0, previousBuffer, 0, 64]]);
  assert.equal(view.frame_index, 3);
  assert.equal(cpuCopies, 0);
  aborted.onAborted.dispatch(aborted, new Error("encode failed"));
  assert.equal(hzbInvalidations, 1);
  assert.equal(hzbCommits, 0);
  assert.equal(cpuCopies, 0);
  assert.equal(view.frame_index, 3);

  const submitted = command(copies);
  view.finish_frame(submitted, 9);
  submitted.onFinished.dispatch(submitted);
  assert.equal(cpuCopies, 1);
  assert.equal(hzbCommits, 1);
  assert.equal(view.frame_index, 4);
});

test("new View seeds previous camera from the uploaded current camera within its frame", () => {
  const view = Object.create(GPUViewContext.prototype);
  const current = { size: 64 };
  const previous = { size: 64 };
  const order = [];
  view.frame_index = 0;
  view.camera = {
    buffer: current,
    update() {
      order.push("upload-current");
    }
  };
  view.gpu_previous_camera_state = {
    buffer: previous,
    copyCpu(source) {
      assert.equal(source, view.camera);
      order.push("seed-cpu");
    }
  };
  view.update_uniforms = () => order.push("upload-view");
  view.graphics = {};
  const frame = command([]);
  frame.gpu_encoder.copyBufferToBuffer = (...args) => {
    assert.deepEqual(args, [current, 0, previous, 0, 64]);
    order.push("seed-gpu");
  };
  view.update(frame);
  assert.deepEqual(order, ["upload-current", "seed-gpu", "seed-cpu", "upload-view"]);
  order.length = 0;
  view.frame_index = 1;
  view.update(frame);
  assert.deepEqual(order, ["upload-current", "upload-view"]);
});

test("GPUCameraState can update its CPU mirror without a separate GPU submission", () => {
  const mirror = Object.create(GPUCameraState.prototype);
  mirror.cameraValue = new PerspectiveCamera();
  mirror.viewportOffset = new Float32Array(2);
  mirror.viewProjection = new Float32Array(16);
  mirror.currentProjection = new Float32Array(16);
  mirror.currentInverseProjection = new Float32Array(16);
  mirror.currentInverseView = new Float32Array(16);
  mirror.currentInverseViewProjection = new Float32Array(16);
  const parent = new Node3D();
  parent.position.set(3, 2, -1);
  const camera = new PerspectiveCamera();
  parent.add(camera);
  camera.position.set(1, 0, 4);
  const source = {
    camera,
    viewportOffset: new Float32Array([0.2, -0.3]),
    viewProjection: Float32Array.from({ length: 16 }, (_, index) => index + 1),
    currentProjection: Float32Array.from({ length: 16 }, (_, index) => index + 17),
    currentInverseProjection: Float32Array.from({ length: 16 }, (_, index) => index + 33),
    currentInverseView: Float32Array.from({ length: 16 }, (_, index) => index + 49),
    currentInverseViewProjection: Float32Array.from({ length: 16 }, (_, index) => index + 65)
  };
  mirror.copyCpu(source);
  assert.deepEqual([...mirror.cameraValue.worldMatrix], [...source.camera.worldMatrix]);
  assert.equal(mirror.cameraValue.parent, null);
  assert.deepEqual([...mirror.viewportOffset], [...source.viewportOffset]);
  assert.deepEqual([...mirror.viewProjectionMatrix], [...source.viewProjection]);
  assert.deepEqual([...mirror.projectionMatrix], [...source.currentProjection]);
  assert.deepEqual([...mirror.currentInverseProjection], [...source.currentInverseProjection]);
  assert.deepEqual([...mirror.currentInverseView], [...source.currentInverseView]);
  assert.deepEqual([...mirror.currentInverseViewProjection], [...source.currentInverseViewProjection]);
});

test("explicit View descriptors have independent identity and atomic authored edits", async () => {
  const { View } = await import("../../.test-dist/render/View.js");
  const { Scene } = await import("../../.test-dist/scene/Scene.js");
  const scene = new Scene(),
    camera = new PerspectiveCamera({ aspect: 3 });
  const texture = {
    width: 64,
    height: 32,
    destroy() {
      throw new Error("borrowed target must survive");
    }
  };
  const events = [];
  const create = () => new View({ scene, camera, target: texture }, (_, reason) => events.push(reason));
  const a = create(),
    b = create();
  assert.notEqual(a.id, b.id);
  assert.throws(() => a.configure({ renderScale: 0 }), /renderScale/);
  assert.equal(a.revision, 1);
  assert.deepEqual(events, []);
  a.configure({ viewport: { x: 0, y: 0, width: 32, height: 32 } });
  assert.equal(a.revision, 2);
  assert.equal(b.revision, 1);
  a.invalidateHistory();
  assert.equal(a.cutRevision, 1);
  assert.equal(b.cutRevision, 0);
  a.dispose();
  a.dispose();
  assert.deepEqual(events, ["configure", "cut", "dispose"]);
  assert.equal(camera.aspect, 3);
  assert.equal(scene.disposed, false);
  assert.equal(b.disposed, false);
  assert.throws(() => a.configure({ renderScale: 1 }), /disposed/);
});
