import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { geometryProductGpuBudgetEvidence } from "../../.test-dist/gpu/GeometryProductGpuBudget.js";

export async function runOfflineSemanticGpu() {
  const content = await loadAssetRelease("/.local/validation/offline-semantic-final/release.json");
  const scene = new Scene(),
    camera = new PerspectiveCamera();
  const renderer = new Renderer({
    enableVsm: true,
    enablePhysicalEnvironment: true,
    globalIllumination: { enabled: false },
    screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false },
    autoExposure: false,
    fixedExposure: 1
  });
  const reads = [],
    queries = [],
    errors = [];
  let capture;
  try {
    const cells = [];
    for await (const cell of content.cells()) {
      cells.push(cell);
      await content.activateCell(cell, scene);
    }
    assert.equal(content.evidence().instances, 100);
    assert.equal(content.evidence().models, 1);
    await renderer.initialize();
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.resize(64, 64);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    scene.physical_environment.setSun([0, 0.70710678, 0.70710678], [3, 3, 3]);
    scene.physical_environment.setSkyLuminanceScale(0);
    camera.position.set(0.5, 1, 8);
    camera.lookAt({ x: 0.5, y: 1, z: 0 });
    await renderer.prepare(scene);
    const runtime = renderer.graphics.render_world.runtime(scene);
    assert.equal(runtime.instanceCount, 300, "independent GPU domain culling must not disappear");
    assert.equal(renderer.sourcePublicationEvidence().admissions, 1);
    const products = renderer._publications.get(scene).products;
    assert.equal(products.length, 1);
    const query = products[0].retainQueryGeometry(undefined, 8192);
    queries.push(query);
    assert.equal(query.queryPrimitiveCount, 3);
    const visibility = renderer._visibilityFeature,
      prepare = visibility.prepare.bind(visibility);
    let prepared;
    visibility.prepare = (...args) => (prepared = prepare(...args));
    const surface = renderer._defaultViewState.surface,
      encode = surface.encode.bind(surface);
    surface.encode = (encoder, ...args) => {
      const result = encode(encoder, ...args);
      if (capture) return result;
      const queues = [prepared.workSet.meshletWorkCandidate.queue, prepared.shadowGeometry?.work.queue];
      assert.ok(queues[1], "VSM must consume the new prototype");
      capture = queues.map((buffer) => {
        const bytes = Math.min(buffer.size, 32768);
        const read = renderer.device.createBuffer({
          size: bytes,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
        encoder.copyBufferToBuffer(buffer, 0, read, 0, bytes);
        reads.push(read);
        return read;
      });
      return result;
    };
    const deadline = performance.now() + 45000;
    while (!capture && performance.now() < deadline) {
      renderer.render(scene, camera);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(capture, "actual main/VSM frame must submit");
    await renderer.device.queue.onSubmittedWorkDone();
    const queues = [];
    for (const read of capture) {
      await read.mapAsync(GPUMapMode.READ);
      queues.push(new Uint32Array(read.getMappedRange().slice(0)));
      read.unmap();
    }
    for (const queue of queues) {
      assert.ok(queue[1] > 0);
      assert.equal(queue[4] + queue[6], 0);
    }
    const materialSlots = new Set();
    for (let row = 0; row < queues[0][1]; row++) materialSlots.add(queues[0][8 + row * 10 + 3]);
    assert.equal(materialSlots.size, 3, "all three native material slots reach main meshlet work");
    const evidence = content.evidence();
    for (const cell of cells) content.deactivateCell(cell.key);
    await renderer.releaseScene(scene);
    assert.ok(query.valid, "query lease survives prototype/cell retirement");
    queries.splice(0).forEach((query) => query.release());
    for (const cell of cells) await content.activateCell(cell, scene);
    await renderer.prepare(scene);
    assert.equal(renderer.graphics.render_world.runtime(scene).instanceCount, 300);
    for (const cell of cells) content.deactivateCell(cell.key);
    await renderer.releaseScene(scene);
    await content.close();
    const retired = content.evidence(),
      geometry = geometryProductGpuBudgetEvidence(renderer.device);
    assert.equal(retired.instances, 0);
    assert.equal(retired.models, 0);
    assert.equal(retired.geometryMetadataBytes, 0);
    assert.equal(retired.imageMetadataBytes, 0);
    assert.equal(retired.locatorRetainedBytes, 0);
    assert.equal(geometry.totalBytes, 0);
    assert.equal(geometry.allocations, 0);
    assert.equal(renderer.graphics.texture_residency.evidence().allocatedBytes, 0);
    assert.deepEqual(errors, []);
    return {
      logicalPlacements: 100,
      physicalDomainRows: 300,
      models: 1,
      geometryAdmissions: 1,
      queryPrimitives: 3,
      mainWork: queues[0][1],
      vsmWork: queues[1][1],
      materialSlots: [...materialSlots],
      release: evidence,
      retired,
      lifecycle: "activate/query/fenced retire/reload passed"
    };
  } finally {
    queries.forEach((query) => query.release());
    renderer.destroy();
    reads.forEach((read) => read.destroy());
    await content.close();
  }
}
