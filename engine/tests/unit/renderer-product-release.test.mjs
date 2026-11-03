import assert from "node:assert/strict";
import test from "node:test";
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUBufferUsage ??= {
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
};
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16
};
const { Renderer } = await import("../../.test-dist/render/pipeline/RendererCore.js");
const { GPUCommandContext } = await import("../../.test-dist/framegraph/GPUCommandContext.js");
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fixture() {
  const renderer = new Renderer();
  const scene = { onDisposed: { remove() {} } };
  const events = [];
  const raster = deferred(),
    query = deferred();
  let runtime = {};
  let disposed = false;
  const publication = {
    async dispose(fence) {
      await fence;
      if (!disposed) {
        disposed = true;
        events.push("content lease");
      }
    }
  };
  renderer._publications.set(scene, publication);
  const world = {
    runtime: () => runtime,
    release() {
      runtime = null;
      events.push("withdraw");
    }
  };
  renderer._graphics = { render_world: world, render_world_if_created: world, destroy() {} };
  renderer._visibilityFeature = { release() {}, destroy() {} };
  renderer._vsmAtlasRaster = { release() {}, destroy() {} };
  renderer._views = { releaseScene() {}, destroy() {} };
  renderer._environments = { release() {}, destroy() {} };
  renderer.worldStates.set(scene, {
    destroy() {},
    surfelGi: {
      releaseWorld() {
        events.push("query fence");
        return query.promise;
      },
      retire() {}
    }
  });
  renderer.device = {
    queue: {
      onSubmittedWorkDone() {
        events.push("empty fence");
        return Promise.resolve();
      }
    }
  };
  const create = GPUCommandContext.create;
  GPUCommandContext.create = () => ({
    closed: false,
    gpuDone: raster.promise,
    finish() {
      this.closed = true;
      events.push("submit");
    },
    abort() {
      this.closed = true;
    }
  });
  return {
    renderer,
    scene,
    publication,
    events,
    raster,
    query,
    restore() {
      GPUCommandContext.create = create;
    }
  };
}
test("Scene withdrawal waits both raster and query fences before releasing the shared content lease", async () => {
  const f = fixture();
  try {
    const release = f.renderer.releaseScene(f.scene);
    await Promise.resolve();
    assert.deepEqual(f.events, ["withdraw", "submit", "query fence"]);
    assert.equal(f.renderer._publications.size, 0);
    f.raster.resolve();
    await Promise.resolve();
    assert.ok(!f.events.includes("content lease"));
    f.query.resolve();
    await release;
    assert.equal(f.events.at(-1), "content lease");
    assert.equal(f.renderer.retiringPublications.size, 0);
    await f.renderer.releaseScene(f.scene);
    f.renderer.destroy();
    f.renderer.destroy();
    assert.equal(f.events.filter((e) => e === "content lease").length, 1);
  } finally {
    f.restore();
  }
});
test("rejected submitted fence poisons the epoch and retains the content owner until teardown", async () => {
  const f = fixture();
  try {
    const release = f.renderer.releaseScene(f.scene);
    f.query.resolve();
    f.raster.reject(new Error("submitted device failure"));
    await assert.rejects(release, /submitted device failure/);
    assert.equal(f.renderer._deviceLost, true);
    assert.ok(f.renderer.retiringPublications.has(f.publication));
    assert.ok(!f.events.includes("content lease"));
    f.renderer.destroy();
    await Promise.resolve();
    assert.equal(f.events.filter((e) => e === "content lease").length, 1);
  } finally {
    f.restore();
  }
});
test("late old-world fences cannot release a replacement publication in the same Scene", async () => {
  const f = fixture();
  try {
    const release = f.renderer.releaseScene(f.scene);
    const replacement = {
      async dispose() {
        f.events.push("replacement lease");
      }
    };
    f.renderer._publications.set(f.scene, replacement);
    f.raster.resolve();
    f.query.resolve();
    await release;
    assert.equal(f.renderer._publications.get(f.scene), replacement);
    assert.ok(!f.events.includes("replacement lease"));
    f.renderer.destroy();
    assert.equal(f.events.filter((e) => e === "replacement lease").length, 1);
  } finally {
    f.restore();
  }
});

test("a retired asynchronous frame cannot settle a new epoch's pending Surfel GI preparation", async () => {
  const renderer = new Renderer();
  const old = deferred(),
    next = deferred();
  const observations = [{}];
  const install = (wait) => {
    renderer._graphics = { destroy() {} };
    renderer._frameCoordinator = { canBeginFrame: true, destroy() {}, onFrameAvailable: { send0() {} } };
    renderer.captureObservation = () => ({
      view: { disposed: false, revision: 1, options: {} },
      revision: 1,
      state: {},
      scene: { changeRevision: 1, sources: [], instanceCount: 0 },
      sceneRevision: 1,
      sources: [],
      authored: { worldMatrix: new Float32Array(16), projectionMatrix: new Float32Array(16) },
      worldMatrix: new Float32Array(16),
      projection: new Float32Array(16)
    });
    renderer.canRenderObservation = () => true;
    renderer.observationsCurrent = () => true;
    renderer.renderViewsFrame = function* () {
      yield wait.promise;
      return true;
    };
  };
  install(old);
  renderer.render(observations);
  assert.equal(renderer._surfelGiPending, true);
  renderer.shutdown();
  renderer._destroyed = false;
  renderer._deviceLost = false;
  renderer.deviceEpoch++;
  install(next);
  renderer.render(observations);
  const preparation = renderer._surfelGiPreparation;
  old.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(renderer._surfelGiPreparation, preparation);
  assert.equal(renderer._surfelGiPending, true);
  next.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(renderer._surfelGiPending, false);
  renderer.destroy();
});
