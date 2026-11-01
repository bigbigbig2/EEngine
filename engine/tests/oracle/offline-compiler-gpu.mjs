import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { OegPackProductAsset } from "../../.test-dist/assets/geometry-product/OegPackProductAsset.js";
import { createOegPackSceneSource } from "../../.test-dist/assets/geometry-product/OegPackSceneSourceV1.js";
import { loadProductModel } from "../../.test-dist/loaders/loadProductModel.js";

export async function runOfflineCompilerGpu() {
  const base = "/.local/validation/offline-compiler-gpu/";
  const manifest = await (await fetch(base + "scene.oescene")).json();
  const pack = await OegPackProductAsset.open({ kind: "http-range", url: base + manifest.packs[0].uri,
    manifestUrl: base + "scene.oescene" });
  const asset = await loadProductModel(pack, () => createOegPackSceneSource(pack));
  const instance = asset.instantiate(), scene = new Scene();
  scene.add(instance);
  scene.physical_environment.setSun([0, 0.70710678, 0.70710678], [3, 3, 3]);
  scene.physical_environment.setSkyLuminanceScale(0);
  const renderer = new Renderer({ enableVsm: true, enablePhysicalEnvironment: true,
    surfaceCacheGi: { enabled: false }, screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false }, autoExposure: false, fixedExposure: 1 });
  const camera = new PerspectiveCamera();
  camera.position.set(0, 1, 6); camera.lookAt({ x: 0, y: 1, z: 0 });
  const errors = [], reads = [];
  let query, capture;
  try {
    await renderer.initialize();
    const device = renderer.device;
    device.addEventListener("uncapturederror", event => errors.push(event.error.message));
    renderer.resize(64, 64); renderer.fsr3_enabled = false; renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    await renderer.prepare(scene);
    const runtime = renderer.graphics.render_world.runtime(scene);
    assert.equal(runtime.instanceCount, 6);
    assert.equal(renderer.sourcePublicationEvidence().admissions, 1);
    const products = renderer._publications.get(scene).products;
    assert.equal(products.length, 1);
    query = products[0].retainQueryGeometry(undefined, 4096);
    assert.equal(query.queryPrimitiveCount, 1);
    assert.equal(query.pages.length, 1);
    const visibility = renderer._visibilityFeature, prepare = visibility.prepare.bind(visibility);
    let prepared;
    visibility.prepare = (...args) => (prepared = prepare(...args));
    // The public frame callback is not a geometry owner. Capture after the
    // actual main and shadow producers encoded, via the existing surface seam.
    const nativeSurface = renderer._defaultViewState.surface;
    if (!nativeSurface?.encode) throw new Error("Native Surface capture seam unavailable");
    const encodeSurface = nativeSurface.encode.bind(nativeSurface);
    nativeSurface.encode = (encoder, ...args) => {
      const result = encodeSurface(encoder, ...args);
      if (capture) return result;
      const main = prepared.workSet.meshletWorkCandidate.queue;
      const shadow = prepared.shadowGeometry?.work.queue;
      if (!shadow) throw new Error("Native offline source did not prepare VSM geometry");
      capture = [main, shadow].map(buffer => {
        const read = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        reads.push(read); encoder.copyBufferToBuffer(buffer, 0, read, 0, 32); return read;
      });
      return result;
    };
    for (let attempt = 0; attempt < 500 && !capture; attempt++) {
      renderer.render(scene, camera);
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    assert.ok(capture, "actual Renderer main/VSM frame must submit");
    await device.queue.onSubmittedWorkDone();
    await Promise.all(capture.map(buffer => buffer.mapAsync(GPUMapMode.READ)));
    const queues = capture.map(buffer => [...new Uint32Array(buffer.getMappedRange().slice(0))]);
    capture.forEach(buffer => buffer.unmap());
    assert.ok(queues[0][1] >= 1, "main meshlet work must contain offline geometry");
    assert.ok(queues[1][1] >= 1, "shadow meshlet work must contain offline geometry");
    for (const queue of queues) assert.equal(queue[4] + queue[6], 0);
    assert.equal(query.valid, true);
    const transport = pack.evidence();
    scene.remove(instance); await renderer.releaseScene(scene);
    assert.equal(query.valid, true, "last query snapshot retains its shared page across unload");
    query.release(); query = undefined;
    assert.deepEqual(errors, []);
    return { instances: 6, prototypes: 1, admissions: 1, mainWork: queues[0][1], shadowWork: queues[1][1],
      queryPrimitives: 1, transport, unloadWithQueryLease: true,
      limitations: ["Tiny Native producer/Worker/Model/ScenePublication/main/VSM/query closure; not full-scene qualification"] };
  } finally {
    query?.release(); renderer.destroy(); reads.forEach(buffer => buffer.destroy());
    scene.remove(instance); instance.dispose(); asset.release(); await asset.released; pack.release();
  }
}
