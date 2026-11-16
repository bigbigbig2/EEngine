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
  QUERY_RESOLVE: 512,
};
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
const { Renderer } = await import("../../.test-dist/render/pipeline/RendererCore.js");
const { GPUCommandContext } = await import("../../.test-dist/framegraph/GPUCommandContext.js");
const { ScenePublicationSupersededError } = await import("../../.test-dist/gpu/ScenePublication.js");
const { Signal } = await import("../../.test-dist/core/Signal.js");
const { SceneRefinement } = await import("../../.test-dist/render/SceneRefinement.js");

test("explicit prepare drains attached membership and waits for complete view pipelines without rendering", async () => {
  const renderer = new Renderer();
  const scene = { disposed: false };
  const events = [];
  const compiled = deferred();
  const runtime = { materials: [] };
  renderer.observeScene = () => {};
  renderer._graphics = { render_world: { runtime: () => runtime } };
  renderer.prepareScene = async (_scene, preload) => {
    assert.equal(preload, true);
    events.push("publish");
  };
  renderer.waitForScenePipelines = () => compiled.promise;
  let blocks = 2;
  await renderer.attachAssetRelease(scene, {
    async attachForRendering(_scene, frustum) {
      assert.equal(frustum, undefined);
      return {
        get remaining() { return blocks > 0; },
        async advance() { blocks--; events.push("attach"); },
        detach() {}
      };
    }
  });
  let ready = false;
  const preparation = renderer.prepare(scene).then(() => { ready = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ["attach", "attach", "publish"]);
  assert.equal(ready, false);
  compiled.resolve();
  await preparation;
  assert.equal(ready, true);
});

test("ordinary rendering starts view admission and budgets the next model publication", () => {
  const renderer = new Renderer();
  const scene = { instanceCount: 1, sources: [] };
  const camera = { frustum: new Float32Array(24), update() {} };
  let resident;
  renderer._graphics = { render_world_if_created: { runtime: () => resident } };
  renderer._frameCoordinator = { canBeginFrame: true, hasPendingTransactions: false };
  renderer.captureObservation = () => ({ scene, state: { camera } });
  renderer.canRenderObservation = () => false;
  const preparations = [];
  renderer.prepareScene = (...args) => { preparations.push(args); return Promise.resolve(); };
  renderer.render([{}]);
  assert.equal(preparations[0][2], true);
  assert.ok(preparations[0][3]);
  resident = { nativeMaterials: { committedBootstrapShading: false } };
  renderer._publications.set(scene, { hasUnpublishedModels: () => true, captureFields: () => true,
    capturePublishedMotion() {} });
  renderer.render([{}]);
  assert.deepEqual(preparations[1], [scene, true, true, undefined, 8]);
});

test("startup attachment abort rejects and removes its ownership without requiring a frame", async () => {
  const renderer = new Renderer();
  const scene = { disposed: false };
  const cancel = new AbortController();
  renderer.observeScene = () => {};
  const entered = deferred();
  const attachment = renderer.attachAssetRelease(scene, {
    attachForRendering(_scene, _frustum, signal) {
      entered.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
  }, { signal: cancel.signal });
  await entered.promise;
  cancel.abort(new Error("cancel startup attachment"));
  await assert.rejects(attachment, /cancel startup attachment/);
  assert.equal(renderer.releaseAttachments.has(scene), false);
});

test("explicit preparation cannot fast-reuse a committed Bootstrap owner", async () => {
  const renderer = new Renderer();
  const scene = {};
  let prepared = false;
  renderer.observeScene = () => {};
  renderer._modelResidency = {};
  const world = { runtime: () => ({ nativeMaterials: { committedBootstrapShading: true } }) };
  renderer._graphics = { render_world: world, render_world_if_created: world };
  renderer._publications.set(scene, { hasUnpublishedModels: () => false, captureFields: () => true });
  renderer.preparePublication = async (_owner, preload, frameOwned) => {
    assert.equal(preload, true);
    assert.equal(frameOwned, false);
    prepared = true;
  };
  await renderer.prepareScene(scene, true);
  assert.equal(prepared, true);
});

test("explicit successful publication retry replaces only its failed refinement observer", async () => {
  const renderer = new Renderer(),
    scene = { disposed: false };
  const owner = {
    error: new Error("previous publication failed"),
    hasUnpublishedModels: () => false,
    captureFields: () => false,
  };
  const failed = new SceneRefinement();
  failed.fail(owner.error);
  renderer._sceneRefinement.set(scene, failed);
  renderer._publications.set(scene, owner);
  renderer._modelResidency = {};
  renderer._graphics = { render_world: { runtime: () => ({}) } };
  renderer.observeScene = () => {};
  renderer.preparePublication = async () => {
    owner.error = undefined;
  };
  await renderer.prepareScene(scene, false);
  const next = renderer._sceneRefinement.get(scene);
  assert.notEqual(next, failed);
  assert.equal(next.evidence().phase, "bootstrap-ready");
  assert.equal(failed.evidence().phase, "failed", "old waiters cannot be revived by late completion");
});

test("rejected replacement diagnostics expose the same failure as scenePreparation while the old world remains", () => {
  const renderer = new Renderer(),
    scene = {};
  const reason = new Error("replacement failed while committed world remains drawable");
  renderer._modelResidency = { evidence: () => ({}) };
  renderer._publications.set(scene, {
    scene,
    error: reason,
    pendingModels: 579,
    preparing: false,
    dirty: true,
    modelDirectory: { evidence: () => ({ error: null }) },
  });
  assert.equal(renderer.scenePreparation(scene).status, "error");
  assert.equal(renderer.sourcePublicationEvidence().worlds[0].error, reason.message);
});

test("pre-build supersession retries on the same live owner; ordinary failure remains visible and terminal", async () => {
  for (const mode of ["superseded", "ordinary", "withdrawn"]) {
    const renderer = new Renderer();
    const scene = { disposed: false };
    const reason =
      mode === "ordinary" ? new Error("bad source payload") : new ScenePublicationSupersededError(() => true);
    let builds = 0,
      committed = 0,
      failed = 0;
    const owner = {
      scene,
      signal: new AbortController().signal,
      error: undefined,
      pendingModels: 579,
      preparing: false,
      dirty: true,
      modelDirectory: { evidence: () => ({ error: null }) },
      async prepare() {},
      async build() {
        if (builds++ === 0) {
          if (mode === "withdrawn") scene.disposed = true;
          throw reason;
        }
        return {
          source: { count: 0 },
          isCurrent: () => true,
          commitEmpty() {
            committed++;
          },
        };
      },
      whenContentReady: () => Promise.resolve(),
      fail(error) {
        this.error = error;
        failed++;
      },
    };
    renderer._graphics = {};
    renderer._modelResidency = { evidence: () => ({}) };
    renderer._publications.set(scene, owner);
    renderer.serviceContentCapacityUntil = (ready) => ready;
    renderer.withdrawScene = async () => {};
    const result = renderer.preparePublication(owner, false, true);
    if (mode === "superseded") {
      await result;
      assert.equal(builds, 2);
      assert.equal(committed, 1);
      assert.equal(failed, 0);
    } else {
      await assert.rejects(result, (error) => error === reason);
      assert.equal(builds, 1, "data failure or withdrawal cannot enter automatic infinite retries");
      assert.equal(committed, 0);
      assert.equal(failed, 1);
      assert.equal(renderer.scenePreparation(scene).status, "error");
      const evidence = renderer.sourcePublicationEvidence().worlds[0];
      assert.equal(evidence.error, reason.message, "directory.error=null cannot hide publication failure");
      assert.equal(evidence.preparation, "error");
      assert.equal(evidence.pendingModels, 579);
    }
  }
});

test("shutdown aborts cold publication mutations before destroying graphics owners", () => {
  const renderer = new Renderer();
  const events = [];
  let pending = true;
  renderer.publicationCommand = {
    closed: false,
    abort() {
      pending = false;
      events.push("publication abort");
    },
  };
  renderer.imagePreparationCommand = {
    closed: false,
    abort() {
      events.push("image abort");
    },
  };
  renderer._graphics = {
    destroy() {
      assert.equal(pending, false);
      events.push("graphics destroy");
    },
  };
  renderer.destroy();
  assert.deepEqual(events, ["publication abort", "image abort", "graphics destroy"]);
});

test("early publication keeps servicing late capacity without waiting on its own tail", async () => {
  const renderer = new Renderer();
  const ready = deferred();
  renderer._graphics = { device: {} };
  renderer._publicationTail = new Promise(() => {});
  renderer._modelResidency = { capacityPending: false, capacityRequested: new Signal() };
  let growth = 0;
  renderer.prepareContentCapacity = (epoch) => {
    assert.equal(epoch, renderer.deviceEpoch);
    growth++;
    renderer._modelResidency.capacityPending = false;
    ready.resolve();
  };
  const waiting = renderer.waitForPublicationContent(
    { whenContentReady: () => ready.promise },
    renderer.deviceEpoch,
  );
  renderer._modelResidency.capacityPending = true;
  renderer._modelResidency.capacityRequested.emit();
  await waiting;
  assert.equal(growth, 1);
});

test("cold image recording batches sixteen inputs and drains scratch before retry", async () => {
  const original = GPUCommandContext.create;
  const commands = [];
  GPUCommandContext.create = () => {
    const command = {
      closed: false,
      records: 0,
      gpuDone: Promise.resolve(),
      finish() {
        this.closed = true;
      },
      abort() {
        this.closed = true;
      },
    };
    commands.push(command);
    return command;
  };
  const renderer = new Renderer();
  renderer._graphics = {};
  try {
    const record = (command) => {
      command.records++;
      return "recorded";
    };
    for (let i = 0; i < 17; i++) await renderer.recordImageBatch(record);
    assert.deepEqual(
      commands.map((command) => command.records),
      [16, 1],
    );
    assert.deepEqual(
      commands.map((command) => command.closed),
      [true, false],
    );
    let calls = 0;
    await renderer.recordImageBatch((command) => {
      if (calls++ === 0) return "needs-drain";
      command.records++;
      return "recorded";
    });
    assert.equal(commands[1].closed, true);
    await renderer.drainImagePreparation();
    assert.equal(commands[2].closed, true);
    await assert.rejects(
      renderer.recordImageBatch(() => "needs-drain"),
      /empty preparation batch/,
    );
    assert.equal(renderer.imagePreparationCommand, undefined);
  } finally {
    GPUCommandContext.create = original;
  }
});

test("an old image drain cannot create or clear a new device epoch's batch", async () => {
  const original = GPUCommandContext.create;
  const fence = deferred();
  const old = {
    closed: false,
    gpuDone: fence.promise,
    finish() {
      this.closed = true;
    },
    abort() {
      this.closed = true;
    },
  };
  const renderer = new Renderer();
  renderer._graphics = {};
  GPUCommandContext.create = () => old;
  try {
    await renderer.recordImageBatch(() => "recorded");
    const pending = renderer.recordImageBatch(() => "needs-drain");
    const failure = assert.rejects(pending, /expired Renderer device/);
    await Promise.resolve();
    renderer.deviceEpoch++;
    const replacement = {};
    renderer.imagePreparationCommand = replacement;
    fence.resolve();
    await failure;
    assert.equal(renderer.imagePreparationCommand, replacement);
  } finally {
    GPUCommandContext.create = original;
  }
});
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
    cancelPreparation() {},
    async dispose(fence) {
      await fence;
      if (!disposed) {
        disposed = true;
        events.push("content lease");
      }
    },
  };
  renderer._publications.set(scene, publication);
  const world = {
    runtime: () => runtime,
    release() {
      runtime = null;
      events.push("withdraw");
    },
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
      retire() {},
    },
  });
  renderer.device = {
    queue: {
      onSubmittedWorkDone() {
        events.push("empty fence");
        return Promise.resolve();
      },
    },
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
    },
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
    },
  };
}
test("Scene withdrawal waits both raster and query fences before releasing the shared content lease", async () => {
  const f = fixture();
  try {
    const release = f.renderer.releaseScene(f.scene);
    await new Promise((resolve) => setImmediate(resolve));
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
      cancelPreparation() {},
      async dispose() {
        f.events.push("replacement lease");
      },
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
      projection: new Float32Array(16),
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
