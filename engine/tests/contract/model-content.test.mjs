import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { readFile } from "node:fs/promises";
import { mat4 } from "gl-matrix";
import { modelGlbFixture, blobFetch } from "../helpers/model-glb-fixture.mjs";
import { loadModel } from "../../.test-dist/loaders/loadModel.js";
import { ModelAsset } from "../../.test-dist/assets/ModelAsset.js";
import { ModelDefinition } from "../../.test-dist/assets/ModelDefinition.js";
import { AnimationChannel } from "../../.test-dist/animation/AnimationChannel.js";
import { AnimationClip } from "../../.test-dist/animation/AnimationClip.js";
import { Node3D } from "../../.test-dist/scene/Node3D.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { canonicalizeSceneGeometryV1 } from "../../.test-dist/assets/geometry-product/SceneGeometryCanonicalizerV1.js";
import { MemoryWebGeometryPageSpillStoreV1 } from "../../.test-dist/assets/geometry-product/WebGeometryPageSpillStoreV1.js";
import { openGlbRangeSource } from "../../.test-dist/loaders/gltf/streaming/GlbRangeSource.js";
import { buildGlbSceneCatalog } from "../../.test-dist/loaders/gltf/streaming/GlbSceneCatalog.js";
import { readGlbModelDefinition } from "../../.test-dist/loaders/gltf/GlbModelDefinition.js";
import { Transform3D } from "../../.test-dist/core/math/Transform3D.js";
import { WebCookWorkerHost } from "../../.test-dist/assets/web-cook/WebCookWorkerHost.js";
import { SharedRead } from "../../.test-dist/assets/SharedRead.js";
import { ReusableGeometryProducts } from "../../.test-dist/assets/geometry-product/ReusableGeometryProducts.js";
import { WebCookRuntimeAsset } from "../../.test-dist/assets/web-cook/WebCookRuntimeAsset.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { cookSceneGeometryProductV1 } from "../../.test-dist/assets/geometry-product/SceneGeometryCanonicalizerV1.js";

const near = (a, b, e = 2e-5) => {
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) < e, `${i}: ${a[i]} != ${b[i]}`);
};
const material = {
  materialIndex: 0,
  alphaMode: "OPAQUE",
  doubleSided: false,
  baseColorFactor: [1, 1, 1, 1],
  metallicFactor: 1,
  roughnessFactor: 1,
  emissiveFactor: [0, 0, 0],
  alphaCutoff: 0.5,
  unlit: false
};
const emptyTask = () => ({ provider: { async *revisions() {} }, finish: async () => {}, release: () => {} });
function assetFixture() {
  const identity = mat4.create(),
    scale = mat4.fromScaling(mat4.create(), [-2, 3, 1]);
  const definition = new ModelDefinition({
    nodes: [
      { id: 0, parentId: null, name: "root", localMatrix: scale },
      { id: 1, parentId: 0, name: "part", localMatrix: identity },
      { id: 2, parentId: 0, name: "part", localMatrix: identity }
    ],
    primitives: [{ nodeId: 1, geometryIndex: 0, materialSlot: 0 }],
    materials: [material],
    animations: [
      new AnimationClip("move", [
        new AnimationChannel({
          nodeId: 1,
          property: "translation",
          times: [0, 2],
          values: [0, 0, 0, 0, 4, 0]
        })
      ])
    ]
  });
  const store = new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 1024 * 1024 });
  const asset = ModelAsset.from(definition, { store, task: emptyTask(), release() {} });
  return { asset, definition, store };
}

test("compact instances share defaults, retain content and allocate no authored Node tree", async () => {
  const { asset, definition } = assetFixture(),
    otherHandle = asset.acquire();
  const a = asset.instantiate(),
    b = otherHandle.instantiate();
  asset.release();
  assert.throws(() => asset.instantiate(), /released/);
  assert.equal(a.definition, definition);
  assert.equal(b.definition, definition);
  assert.equal(a.children.length, 0);
  assert.equal(a.nodeHandleCount, 0);
  assert.equal(a.editedNodeCount, 0);
  assert.throws(() => a.findNode("part"), /ambiguous/);
  a.animations.play("move");
  a.animations.update(0.5);
  const clone = a.clone();
  assert.equal(clone.definition, definition);
  assert.equal(clone.animations.time, a.animations.time);
  clone.animations.update(0.25);
  assert.notEqual(clone.animations.time, a.animations.time);
  clone.dispose();
  b.animations.play(0);
  b.animations.update(1.5);
  near([...a.getNode(1).worldMatrix].slice(12, 15), [0, 3, 0]);
  near([...b.getNode(1).worldMatrix].slice(12, 15), [0, 9, 0]);
  a.getNode(1).position.x = 2;
  a.animations.update(0.5);
  near([...a.getNode(1).worldMatrix].slice(12, 15), [-4, 3, 0]);
  a.getNode(1).clearOverride("position");
  near([...a.getNode(1).worldMatrix].slice(12, 15), [0, 6, 0]);
  assert.equal(a.editedNodeCount, 0);
  otherHandle.release();
  a.dispose();
  b.dispose();
  await asset.released;
});

test("instanced TRS order, signed normalized rotations, zero scale and explicit camera/light metadata use one compact definition", async () => {
  const { blob } = modelGlbFixture((doc, add) => {
    doc.nodes[1].scale = [2, 3, 4];
    doc.nodes[2].rotation = [0, Math.sin(0.2), 0, Math.cos(0.2)];
    doc.nodes[2].extensions.EXT_mesh_gpu_instancing.attributes.ROTATION = add(
      new Int16Array([0, 0, 0, 32767, 0, 0, 32767, 0]),
      "VEC4",
      5122,
      true
    );
    doc.nodes[2].extensions.EXT_mesh_gpu_instancing.attributes.SCALE = add(
      new Float32Array([1, 2, 3, 0, 1, 1]),
      "VEC3"
    );
    doc.nodes[3].camera = 0;
    doc.cameras = [{ type: "perspective", perspective: { yfov: 0.8, znear: 0.1 } }];
    doc.nodes[3].extensions = { KHR_lights_punctual: { light: 0 } };
    doc.extensions = { KHR_lights_punctual: { lights: [{ type: "point", intensity: 12 }] } };
  });
  const url = URL.createObjectURL(blob),
    source = await openGlbRangeSource(url, { fetch: blobFetch(blob) });
  try {
    const catalog = await buildGlbSceneCatalog(source),
      definition = await readGlbModelDefinition(source, catalog);
    const asset = ModelAsset.from(definition, {
        store: new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 1024 }),
        task: emptyTask(),
        release() {}
      }),
      model = asset.instantiate();
    const matrices = [];
    model.forEachPrimitive((_g, _m, w) => matrices.push([...w]));
    const root = mat4.fromRotationTranslationScale(mat4.create(), [0, 0, 0, 1], [10, 0, 0], [2, 3, 4]);
    const node = mat4.fromQuat(mat4.create(), [0, Math.sin(0.2), 0, Math.cos(0.2)]);
    mat4.translate(node, node, [0, 1, 0]);
    const instance = mat4.fromRotationTranslationScale(mat4.create(), [0, 0, 1, 0], [3, 0, 0], [0, 1, 1]);
    near(matrices[1], mat4.multiply(mat4.create(), mat4.multiply(mat4.create(), root, node), instance));
    assert.equal(definition.node(3).camera.type, "perspective");
    assert.equal(definition.node(3).light.intensity, 12);
    assert.equal(model.children.length, 0);
    assert.equal(model.nodeHandleCount, 0);
    const part = model.getNode(3);
    part.visible = false;
    let rendered = 0;
    model.forEachPrimitive(() => rendered++);
    assert.equal(rendered, 2);
    model.getNode(1).visible = false;
    rendered = 0;
    model.forEachPrimitive(() => rendered++);
    assert.equal(rendered, 0);
    model.getNode(1).clearOverride("visible");
    model.dispose();
    asset.release();
    await asset.released;
  } finally {
    source.release();
    URL.revokeObjectURL(url);
  }
});

test("authored part is a real spatial parent with cycle checks, Scene transfers and stale handle rejection", async () => {
  const { asset } = assetFixture(),
    model = asset.instantiate(),
    a = new Scene(),
    b = new Scene();
  const camera = new PerspectiveCamera(),
    part = model.getNode(1),
    cached = part.position;
  a.add(model);
  part.add(camera);
  assert.equal(camera.parent, part);
  assert.equal(model.children.length, 0);
  assert.deepEqual(part.children, [camera]);
  assert.equal(a.nodeCount, 3);
  assert.throws(() => model.reparent(part), /cycle/);
  const revision = a.changeRevision;
  model.animations.play(0);
  model.animations.update(1);
  camera.update();
  near(camera.getWorldPosition().toArray(), [0, 6, 0]);
  const change = a.changesSince(revision).transformedNodes.find((c) => c.node === camera);
  near([...change.previousGlobal].slice(12, 15), [0, 0, 0]);
  model.reparent(b.root);
  assert.equal(a.nodeCount, 1);
  assert.equal(b.nodeCount, 3);
  assert.equal(a.hasModelInstances, false);
  assert.throws(() => canonicalizeSceneGeometryV1(b), /unified source publisher/);
  assert.throws(() => model.dispose(), /Detach/);
  const world = [...camera.worldMatrix];
  camera.reparent(b.root, { preserveWorldTransform: true });
  near(camera.worldMatrix, world);
  assert.equal(part.children.length, 0);
  assert.throws(() => {
    part.owner = new Node3D();
  }, TypeError);
  b.remove(model);
  model.dispose();
  assert.throws(() => part.worldMatrix, /disposed/);
  assert.throws(() => (cached.x = 3), /disposed/);
  asset.release();
  await asset.released;
});

test("animation sampler preserves STEP boundaries, spherical LINEAR, cubic dt and authored quaternion curve", () => {
  const out = new Float32Array(4);
  const step = new AnimationChannel({
    nodeId: 0,
    property: "translation",
    interpolation: "STEP",
    times: [0, 2],
    values: [1, 2, 3, 4, 5, 6]
  });
  step.sample(1.999, out);
  near(out.subarray(0, 3), [1, 2, 3]);
  step.sample(2, out);
  near(out.subarray(0, 3), [4, 5, 6]);
  const linear = new AnimationChannel({
    nodeId: 0,
    property: "rotation",
    times: [0, 2],
    values: [0, 0, 0, 1, 0, 0, 1, 0]
  });
  linear.sample(0.5, out);
  near(out, [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)]);
  const opposite = new AnimationChannel({
    nodeId: 0,
    property: "rotation",
    times: [0, 2],
    values: [0, 0, 0, 1, 0, 0, 0, -1]
  });
  opposite.sample(1, out);
  near(out, [0, 0, 0, 1]);
  const cubic = new AnimationChannel({
    nodeId: 0,
    property: "translation",
    interpolation: "CUBICSPLINE",
    times: [0, 2],
    values: [0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0]
  });
  cubic.sample(1, out);
  near(out.subarray(0, 3), [1.5, 0, 0]);
  const cubicQ = new AnimationChannel({
    nodeId: 0,
    property: "rotation",
    interpolation: "CUBICSPLINE",
    times: [0, 2],
    values: [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -1, 0, 0, 0, 0]
  });
  cubicQ.sample(1, out);
  near(out, [0, 0, 1, 0]);
  assert.throws(
    () => new AnimationChannel({ nodeId: 0, property: "scale", times: [1, 1], values: [1, 1, 1, 2, 2, 2] }),
    /strictly increasing/
  );
});

test("instance playback keeps loop, speed, clamped endpoints and stop state independent", async () => {
  const { asset } = assetFixture(),
    a = asset.instantiate(),
    b = asset.instantiate();
  a.animations.loop = false;
  a.animations.play(0);
  a.animations.speed = 2;
  a.animations.update(1);
  assert.equal(a.animations.time, 2);
  assert.equal(a.animations.playing, false);
  near([...a.getNode(1).worldMatrix].slice(12, 15), [0, 12, 0]);
  b.animations.play(0);
  b.animations.update(2.5);
  assert.equal(b.animations.time, 0.5);
  a.animations.play(0);
  a.animations.seek(2);
  a.animations.speed = -1;
  a.animations.update(2);
  assert.equal(a.animations.time, 0);
  assert.equal(a.animations.playing, false);
  assert.equal(b.animations.time, 0.5);
  a.animations.stop();
  assert.equal(a.animatedNodeCount, 0);
  const revision = b.poseRevision;
  assert.throws(() => b.animations.update(-1), /nonnegative/);
  assert.equal(b.poseRevision, revision);
  a.dispose();
  b.dispose();
  asset.release();
  await asset.released;
});

test("TRS replacement and zero-scale model pose edits are atomic and retain animation/manual precedence", async () => {
  const local = new Transform3D();
  local.scale.setScalar(1e38);
  let events = 0;
  local.onChanged.add(() => events++);
  local.setTrs({ x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 }, { x: 0, y: 1, z: 1 });
  assert.equal(local.isTrs, true);
  assert.equal(events, 1);
  assert.equal(local.scale.x, 0);
  const before = [...local.matrix];
  assert.throws(
    () => local.setTrs({ x: 0, y: 0, z: 0 }, { x: 1e38, y: 1e38, z: 1e38, w: 1e38 }, { x: 1, y: 1, z: 1 }),
    /finite/
  );
  near(local.matrix, before);
  assert.equal(events, 1);
  const { asset } = assetFixture(),
    model = asset.instantiate();
  model.animations.play(0);
  const part = model.getNode(1);
  part.scale.x = 0;
  part.position.x = 3;
  model.animations.update(1);
  assert.equal(part.scale.x, 0);
  assert.equal(part.position.x, 3);
  part.clearOverride("position");
  assert.equal(part.position.y, 2);
  assert.equal(part.scale.x, 0);
  model.dispose();
  asset.release();
  await asset.released;
});

function workerPort(blob, workers, t) {
  const worker = new Worker(new URL("../helpers/model-cook-worker.mjs", import.meta.url));
  t.after(() => worker.terminate());
  const mapping = new Map();
  let terminated = false;
  worker.postMessage({ type: "blob", blob });
  workers.push(() => assert.equal(terminated, true));
  worker.on("message", (m) => {
    if (m.type === "worker-test-error") throw Error(m.error);
  });
  return {
    postMessage: (m, t) => worker.postMessage(m, t),
    addEventListener(type, listener) {
      const fn = (value) => listener(type === "message" ? { data: value } : value);
      let bucket = mapping.get(type);
      if (!bucket) {
        bucket = new Map();
        mapping.set(type, bucket);
      }
      bucket.set(listener, fn);
      worker.on(type, fn);
    },
    removeEventListener(type, listener) {
      const fn = mapping.get(type)?.get(listener);
      if (fn) worker.off(type, fn);
      mapping.get(type)?.delete(listener);
    },
    terminate() {
      terminated = true;
      void worker.terminate();
    }
  };
}

test(
  "real Worker/WASM model content replays independent pages, retires task and keeps immutable content/images alive",
  { timeout: 30000 },
  async (t) => {
    const { blob } = modelGlbFixture((doc) => {
        doc.images = [{ uri: "placeholder" }];
      }),
      workers = [];
    const store = new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 16 * 1024 * 1024 });
    const asset = await loadModel(blob, {
      store,
      createWorker: () => workerPort(blob, workers, t),
      cook: {
        source: { fetch: blobFetch(blob) },
        initialOutputPageCredits: 2,
        budgets: {
          maxConcurrentWorkers: 1,
          maxSourceBytes: 4 * 1024 * 1024,
          maxWasmBytes: 4 * 1024 * 1024,
          maxOutputBytes: 4 * 1024 * 1024,
          maxQueuedEvents: 64
        }
      }
    });
    const a = asset.instantiate(),
      b = asset.instantiate(),
      one = asset.acquireGeometry(),
      two = asset.acquireGeometry();
    const r1 = (await one.revisions()[Symbol.asyncIterator]().next()).value;
    const r2 = (await two.revisions()[Symbol.asyncIterator]().next()).value;
    const [p1, p2] = await Promise.all([r1.readPage(0), r2.readPage(0)]);
    assert.deepEqual(new Uint8Array(p1.bytes), new Uint8Array(p2.bytes));
    assert.notEqual(p1.bytes, p2.bytes);
    structuredClone(p1.bytes, { transfer: [p1.bytes] });
    assert.equal(p1.bytes.byteLength, 0);
    assert.equal(p2.bytes.byteLength, new DataView(r2.descriptor.pageRecords.buffer).getUint32(24, true));
    one.release();
    await assert.rejects(r1.readPage(0), /released/);
    await two.settled;
    workers[0]();
    near(new Uint8Array((await asset.readImageSource(0)).bytes), [1, 2, 3, 4]);
    const replay = await r2.readPage(0);
    assert.equal(replay.bytes.byteLength, p2.bytes.byteLength);
    assert.equal(asset.definition.nodes.length, 3);
    assert.equal(asset.definition.primitives.length, 2);
    assert.equal(a.nodeHandleCount, 0);
    assert.equal(b.nodeHandleCount, 0);
    const transforms = [];
    a.forEachPrimitive((_g, _m, w) => transforms.push([...w]));
    near(transforms[0].slice(12, 15), [10, 1, 0]);
    near(transforms[1].slice(12, 15), [13, 1, 0]);
    a.animations.play(0);
    a.animations.update(1);
    near([...a.getNode(2).worldMatrix].slice(12, 15), [10, 3, 0]);
    const compatible = asset.acquireGeometry([{ ...asset.definition.materials[0], roughnessFactor: 0.2 }]);
    await compatible.settled;
    assert.equal(workers.length, 1);
    compatible.release();
    const changed = asset.acquireGeometry([{ ...asset.definition.materials[0], doubleSided: true }]);
    const candidate = (await changed.revisions()[Symbol.asyncIterator]().next()).value;
    await changed.settled;
    assert.notDeepEqual(candidate.descriptor.productId, r2.descriptor.productId);
    assert.equal(workers.length, 2);
    changed.release();
    two.release();
    asset.release();
    const retained = a._acquireGeometry();
    await retained.settled;
    retained.release();
    assert.equal(store.evidence().currentBytes > 0, true, "instances keep content after handle release");
    a.dispose();
    b.dispose();
    await asset.released;
    assert.equal(store.evidence().currentBytes, 0);
    workers.forEach((check) => check());
  }
);

test("shared IO cancellation is per reader, retries get fresh owned output and validator changes fail closed", async () => {
  let finish,
    aborted = false;
  const shared = new SharedRead(
    (signal) =>
      new Promise((resolve, reject) => {
        finish = resolve;
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(signal.reason);
        });
      }),
    () => {}
  );
  const cancel = new AbortController(),
    one = shared.read(cancel.signal),
    two = shared.read();
  await Promise.resolve();
  cancel.abort(new Error("reader one"));
  await assert.rejects(one, /reader one/);
  assert.equal(aborted, false);
  finish(42);
  assert.equal(await two, 42);

  const workers = [];
  let catalogReady;
  const catalogArrived = new Promise((resolve) => {
    catalogReady = resolve;
  });
  let calls = 0,
    mutable = new Uint8Array([1, 2, 3]);
  const port = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") workers.push(listener);
    },
    removeEventListener() {},
    terminate() {}
  };
  const session = WebCookRuntimeAsset.open("https://assets.test/image.glb", {
    worker: port,
    sessionId: "image",
    sessionGeneration: 1,
    initialOutputPageCredits: 1,
    onSceneCatalogReady: () => catalogReady(),
    budgets: {
      maxConcurrentWorkers: 1,
      maxSourceBytes: 1024,
      maxWasmBytes: 1024,
      maxOutputBytes: 786432,
      maxQueuedEvents: 8
    },
    source: {
      fetch: async () => {
        calls++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return new Response(mutable);
      }
    }
  });
  const iterator = session.revisions()[Symbol.asyncIterator]();
  const pending = iterator.next();
  for (const listener of workers)
    listener({
      data: {
        protocolVersion: 2,
        sessionId: "image",
        sessionGeneration: 1,
        type: "SceneCatalogReady",
        catalog: {
          schemaVersion: 1,
          primitiveCount: 0,
          sourceBytes: 0,
          sourceIdentityHash: new Uint8Array(32),
          images: [{ imageIndex: 0, uri: "https://assets.test/image.png" }]
        }
      }
    });
  const controller = new AbortController(),
    beforeRead = await catalogArrived,
    first = session.readImageSource(0, controller.signal),
    second = session.readImageSource(0);
  void beforeRead;
  controller.abort(new Error("one image reader cancelled"));
  await assert.rejects(first, /cancelled/);
  near(new Uint8Array((await second).bytes), [1, 2, 3]);
  assert.equal(calls, 1);
  mutable = new Uint8Array([1, 2, 4]);
  await assert.rejects(session.readImageSource(0), /changed/);
  session.dispose();
  await assert.rejects(pending, /released|closed/);
});

let actualGeometry;
async function geometryFixture() {
  return (actualGeometry ??= (async () => {
    const factory = (await import("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs"))
      .default;
    const bytes = await readFile(
      new URL("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.wasm", import.meta.url)
    );
    const module = await factory({
      instantiateWasm(info, receive) {
        WebAssembly.instantiate(bytes, info).then((result) => receive(result.instance));
        return {};
      }
    });
    const scene = new Scene();
    scene.add(new Mesh(new BoxGeometry(), new StandardMaterial()));
    const cooked = await cookSceneGeometryProductV1(scene, {
      module,
      producerId: "model-content-test",
      producerVersion: "1",
      maxDecodedProductBytes: 4 * 1024 * 1024
    });
    const source = (await cooked.provider.revisions()[Symbol.asyncIterator]().next()).value;
    const descriptor = source.descriptor,
      pages = [];
    for (let i = 0; i < descriptor.pageRecords.length / 32; i++) pages.push(await source.readPage(i));
    source.release();
    return { descriptor, pages };
  })());
}

test("content materialization preserves first descriptor, independent cancellation, bounded reads and final release", async () => {
  const { descriptor, pages } = await geometryFixture();
  let allow,
    sourceReleased = 0,
    taskClosed = 0;
  const gate = new Promise((resolve) => {
    allow = resolve;
  });
  const store = new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 4 * 1024 * 1024 });
  const readStored = store.read.bind(store);
  let active = 0,
    peak = 0;
  store.read = async (key) => {
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return await readStored(key);
    } finally {
      active--;
    }
  };
  const products = new ReusableGeometryProducts(
    {
      async *revisions() {
        yield {
          descriptor,
          async readPage(id) {
            await gate;
            return { ...pages[id], bytes: pages[id].bytes.slice(0) };
          },
          release() {
            sourceReleased++;
          }
        };
      }
    },
    store,
    async () => {
      taskClosed++;
    }
  );
  const one = products.acquire(),
    two = products.acquire();
  const a = (await one.revisions()[Symbol.asyncIterator]().next()).value,
    b = (await two.revisions()[Symbol.asyncIterator]().next()).value;
  const cancel = new AbortController(),
    p1 = a.readPage(0, cancel.signal),
    p2 = b.readPage(0);
  cancel.abort(new Error("reader aborted"));
  await assert.rejects(p1, /reader aborted/);
  one.release();
  assert.equal(taskClosed, 0);
  allow();
  await p2;
  await products.settled;
  assert.equal(sourceReleased, 1);
  assert.equal(taskClosed, 1);
  await Promise.all(Array.from({ length: 12 }, () => b.readPage(0)));
  assert.equal(peak, 4);
  a.descriptor.productId.fill(0);
  assert.notDeepEqual(a.descriptor.productId, b.descriptor.productId);
  const read = await b.readPage(0);
  read.decodedHash128.fill(0);
  assert.notDeepEqual(read.decodedHash128, (await b.readPage(0)).decodedHash128);
  products.release();
  assert.ok(store.evidence().currentBytes > 0);
  two.release();
  await products.waitForRelease();
  assert.equal(store.evidence().currentBytes, 0);
});

test("artifact corruption, storage limits and last-reference cancellation fail without inventing a compatible fallback", async () => {
  const { descriptor, pages } = await geometryFixture();
  for (const corrupt of [false, true]) {
    const store = new MemoryWebGeometryPageSpillStoreV1({ maxBytes: corrupt ? 4 * 1024 * 1024 : 128 });
    const products = new ReusableGeometryProducts(
      {
        async *revisions() {
          yield {
            descriptor,
            async readPage(id) {
              const bytes = pages[id].bytes.slice(0);
              if (corrupt) new Uint8Array(bytes)[0] ^= 1;
              return { ...pages[id], bytes };
            },
            release() {}
          };
        }
      },
      store
    );
    await assert.rejects(products.settled, corrupt ? /digest|checksum/ : /maxBytes/);
    products.release();
    await products.waitForRelease();
    assert.equal(store.evidence().currentBytes, 0);
  }
  let cancelled = false;
  const products = new ReusableGeometryProducts(
    {
      async *revisions(signal) {
        await new Promise((resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              cancelled = true;
              reject(signal.reason);
            },
            { once: true }
          );
        });
      }
    },
    new MemoryWebGeometryPageSpillStoreV1({ maxBytes: 1024 })
  );
  const a = products.acquire(),
    b = products.acquire();
  a.release();
  assert.equal(cancelled, false);
  products.release();
  assert.equal(cancelled, false);
  b.release();
  await products.waitForRelease();
  assert.equal(cancelled, true);
});

test("strong HTTP validators pin definition and later source reads; no hardcoded upstream path or URL identity trust", async () => {
  const { blob } = modelGlbFixture();
  let tag = '"v1"';
  const read = blobFetch(blob),
    source = await openGlbRangeSource("https://asset.test/pinned.glb", {
      fetch: async (url, init) => {
        const response = await read(url, init);
        return new Response(await response.arrayBuffer(), {
          status: response.status,
          headers: { ...Object.fromEntries(response.headers), ETag: tag }
        });
      }
    });
  assert.equal(source.sourceIdentity.kind, "strong-http-validator");
  tag = '"v2"';
  await assert.rejects(source.readBufferRange(0, 0, 4), /ETag changed/);
  source.release();
});

test(
  "worker disposal aborts an in-flight source open and settles in-flight cook before acknowledging cleanup",
  { timeout: 5000 },
  async () => {
    for (const blockedOpen of [true, false]) {
      const sent = [];
      let entered;
      const started = new Promise((resolve) => {
        entered = resolve;
      });
      const fixture = modelGlbFixture(),
        fetch = blobFetch(fixture.blob);
      const host = new WebCookWorkerHost({
        port: {
          addEventListener() {},
          removeEventListener() {},
          postMessage(message) {
            sent.push(message);
          }
        },
        source: {
          fetch: blockedOpen
            ? async (_url, init) => {
                entered();
                return await new Promise((_resolve, reject) =>
                  init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
                );
              }
            : fetch
        },
        cooker: {
          async cookBootstrap(_unit, context) {
            entered();
            await new Promise((_resolve, reject) =>
              context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true })
            );
          }
        },
        disposeArtifacts: async () => ({ currentBytes: 0 })
      });
      const header = { protocolVersion: 2, sessionId: "cancel-worker", sessionGeneration: 1 };
      await host.receive({
        ...header,
        type: "CreateSession",
        runtimeProfile: "portable-single",
        recipe: {},
        budgets: {
          maxConcurrentWorkers: 1,
          maxSourceBytes: 4 * 1024 * 1024,
          maxWasmBytes: 4 * 1024 * 1024,
          maxOutputBytes: 4 * 1024 * 1024,
          maxQueuedEvents: 64
        }
      });
      await host.receive({ ...header, type: "GrantOutputCredits", blockCount: 2, bytes: 2 * 786432 });
      const opening = host.receive({
        ...header,
        type: "OpenSource",
        source: { url: "https://asset.test/model.glb" }
      });
      if (!blockedOpen) {
        await opening;
        await host.receive({ ...header, type: "CommitCatalogPriorities" });
      }
      await started;
      await host.receive({ ...header, type: "DisposeSession" });
      await opening;
      assert.equal(sent.filter((e) => e.type === "FatalSessionFailure").length, 0);
      assert.equal(sent.at(-1).stage, "session-disposed");
      assert.equal(sent.at(-1).timings.currentBytes, 0);
    }
  }
);

test("selected scenes, instancing defaults and invalid counts/skin/morph/required extensions fail explicitly", async () => {
  for (const [mutate, pattern] of [
    [
      (doc) => {
        doc.nodes[2].skin = 0;
      },
      /skinned/
    ],
    [
      (doc) => {
        doc.meshes[0].primitives[0].targets = [{}];
      },
      /morph/
    ],
    [
      (doc) => {
        doc.extensionsRequired.push("NOT_SUPPORTED");
      },
      /unsupported extension/
    ],
    [
      (doc, add) => {
        doc.nodes[2].extensions.EXT_mesh_gpu_instancing.attributes.SCALE = add(
          new Float32Array([1, 1, 1]),
          "VEC3"
        );
      },
      /count/
    ]
  ]) {
    const { blob } = modelGlbFixture(mutate),
      url = URL.createObjectURL(blob),
      source = await openGlbRangeSource(url, { fetch: blobFetch(blob) });
    try {
      await assert.rejects(buildGlbSceneCatalog(source), pattern);
    } finally {
      source.release();
      URL.revokeObjectURL(url);
    }
  }
  const { blob } = modelGlbFixture(),
    url = URL.createObjectURL(blob),
    source = await openGlbRangeSource(url, { fetch: blobFetch(blob) });
  try {
    assert.equal((await buildGlbSceneCatalog(source)).instances.length, 2);
    const alternate = await buildGlbSceneCatalog(source, { scene: 0 });
    assert.equal(alternate.instances.length, 1);
    assert.equal(alternate.instances[0].nodeIndex, 0);
    await assert.rejects(buildGlbSceneCatalog(source, { scene: 2 }), /selection/);
  } finally {
    source.release();
    URL.revokeObjectURL(url);
  }
});
