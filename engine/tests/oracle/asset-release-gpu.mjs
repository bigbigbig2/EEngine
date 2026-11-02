import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { imageTextureHash } from "../../.test-dist/assets/ImageTextureProduct.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";

export async function runAssetReleaseGpu(options = {}) {
  const base = "/.local/extreme-web-asset/",
    identity = await (await fetch(base + "sources.json")).json(),
    shaders = {};
  for (const [variant, name] of Object.entries({
    "bc7-rgb": "spark_bc7_rgb.wgsl",
    "bc7-rgba": "spark_bc7_rgba.wgsl",
    "bc5-rg": "spark_bc5_rg.wgsl",
    "bc4-r": "spark_bc4_r.wgsl",
    utils: "utils.wgsl"
  })) {
    const bytes = new Uint8Array(
      await (await fetch(base + "sources/spark/src/shaders/" + name)).arrayBuffer()
    );
    assert.equal(await imageTextureHash(bytes), identity.sources.spark.files["src/shaders/" + name]);
    shaders[variant] = new TextDecoder().decode(bytes);
  }
  document.body.prepend(
    Object.assign(document.createElement("small"), {
      textContent: "Powered by spark.js - local evaluation; https://ludicon.com/sparkjs/eula.html"
    })
  );
  const content = await loadAssetRelease("/.local/validation/asset-release-gpu/release.json"),
    scene = new Scene();
  const renderer = new Renderer({
    imageTextureKernels: { revision: identity.sources.spark.revision, scope: "local-evaluation", shaders },
    enableVsm: true,
    enablePhysicalEnvironment: true,
    surfaceCacheGi: options.scgi
      ? {
          enabled: true,
          updateMode: "bounded",
          resolution: 4,
          cascades: 2,
          patches: 128,
          updates: 64,
          requests: 1024,
          bounceRequests: 64,
          voxelSize: 4,
          hemisphereSamples: 2,
          batchRays: 64,
          primitiveCapacity: 32,
          queryMaximumBytes: 32 * 1024 ** 2
        }
      : { enabled: false },
    screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false },
    autoExposure: false,
    fixedExposure: 1
  });
  const cells = [];
  for await (const cell of content.cells()) cells.push(cell);
  const camera = new PerspectiveCamera();
  camera.position.set(0, 1, 6);
  camera.lookAt({ x: 0, y: 1, z: 0 });
  const errors = [],
    reads = [],
    queries = [];
  let capture,
    phase = "activate",
    exactBytes = 0;
  try {
    for (const cell of cells) await content.activateCell(cell, scene);
    phase = "exact-alpha";
    const references = await (
      await fetch("/.local/validation/asset-release-gpu/exact-reference.json")
    ).json();
    const checked = new Set(),
      representations = new Set();
    for (const material of content.materials)
      for (const sample of compileCanonicalMaterial(material).appearance.samples) {
        const source = sample.binding.texture.image_source;
        if (!source || checked.has(source)) continue;
        checked.add(source);
        for (const plane of source.directory.planes) representations.add(plane.semantic);
        for (const item of source.directory.items.filter((item) => item.kind === "exact")) {
          const leases = await source.read([item.id]);
          try {
            const bytes = new Uint8Array(leases[0].result.bytes);
            const reference = Uint8Array.from(atob(references[item.mip]), (char) => char.charCodeAt(0));
            assert.equal(bytes.length, item.width * item.height);
            for (let y = 0; y < item.height; y++)
              for (let x = 0; x < item.width; x++) {
                const width = Math.max(1, source.directory.width >> item.mip);
                assert.equal(bytes[y * item.width + x], reference[(item.y + y) * width + item.x + x]);
              }
            exactBytes += bytes.length;
          } finally {
            leases.forEach((lease) => lease.close());
          }
        }
      }
    assert.ok(exactBytes > 4096);
    assert.ok(
      representations.has("data-rg") && representations.has("scalar-r") && representations.has("normal-xy"),
      "physical RG, scalar, normal and exact routes remain distinct"
    );
    phase = "source-content";
    for (const source of scene.sources)
      for (const model of source.snapshot().models) await model.whenContentReady();
    assert.equal(content.evidence().instances, 6);
    assert.ok(
      content.evidence().imageMetadataBytes > 0 && content.evidence().imageMetadataBytes <= 64 * 1024 ** 2
    );
    phase = "initialize";
    await renderer.initialize();
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.resize(64, 64);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    scene.physical_environment.setSun([0, 0.70710678, 0.70710678], [3, 3, 3]);
    scene.physical_environment.setSkyLuminanceScale(0);
    phase = "prepare";
    await renderer.prepare(scene);
    assert.equal(renderer.graphics.render_world.runtime(scene).instanceCount, 6);
    const products = renderer._publications.get(scene).products;
    for (const product of products) queries.push(product.retainQueryGeometry(undefined, 4096));
    assert.ok(queries.every((query) => query.queryPrimitiveCount === 1));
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
      assert.ok(queues[1]);
      capture = queues.map((buffer) => {
        const read = renderer.device.createBuffer({
          size: 32,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
        });
        reads.push(read);
        encoder.copyBufferToBuffer(buffer, 0, read, 0, 32);
        return read;
      });
      return result;
    };
    phase = "frame";
    const deadline = performance.now() + 45000;
    while (!capture && performance.now() < deadline) {
      renderer.render(scene, camera);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(
      capture,
      JSON.stringify({
        refinement: renderer.sceneRefinementEvidence(scene),
        gi: renderer.surfaceCacheGiEvidence(),
        textures: renderer.graphics.texture_residency.evidence()
      })
    );
    await renderer.device.queue.onSubmittedWorkDone();
    await Promise.all(capture.map((read) => read.mapAsync(GPUMapMode.READ)));
    const queues = capture.map((read) => [...new Uint32Array(read.getMappedRange().slice(0))]);
    capture.forEach((read) => read.unmap());
    assert.ok(queues.every((queue) => queue[1] > 0 && queue[4] + queue[6] === 0));
    const residency = renderer.graphics.texture_residency.evidence();
    let gi = null;
    if (options.scgi) {
      for (let frame = 0; frame < 12; frame++) {
        renderer.render(scene, camera);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      gi = renderer.surfaceCacheGiEvidence();
      assert.ok(
        renderer.worldStates.get(scene)?.scgi?.scenes.current,
        "SCGI consumes the release geometry/material query product"
      );
      assert.ok(
        residency.virtual && residency.virtual.residentBytes > 0,
        "VT owner has real resident tail/pages"
      );
    }
    const evidence = content.evidence();
    phase = "unload";
    for (const cell of cells) content.deactivateCell(cell.key);
    await renderer.releaseScene(scene);
    assert.ok(queries.every((query) => query.valid));
    queries.splice(0).forEach((query) => query.release());
    // A retired in-flight cell must not reattach after its IO finishes.
    phase = "late-activation";
    const pending = content.activateCell(cells[0], scene);
    content.deactivateCell(cells[0].key);
    let rejected = false;
    try {
      await pending;
    } catch (error) {
      assert.ok(/retired/.test(String(error)));
      rejected = true;
    }
    assert.equal(rejected, true, "late cell completion must reject");
    assert.equal(content.evidence().cells, 0);
    phase = "reload";
    for (const cell of cells) await content.activateCell(cell, scene);
    await renderer.prepare(scene);
    assert.equal(renderer.graphics.render_world.runtime(scene).instanceCount, 6);
    for (const cell of cells) content.deactivateCell(cell.key);
    await renderer.releaseScene(scene);
    assert.deepEqual(errors, []);
    return {
      instances: 6,
      cells: cells.length,
      models: evidence.models,
      mainWork: queues[0][1],
      shadowWork: queues[1][1],
      exactBytes,
      qualityEvaluated: content.release.root.qualityEvaluated,
      release: evidence,
      residency,
      gi,
      lifecycle: "load/unload/query lease/late activation/reload passed",
      limitations: ["Small complete textured source; no full-scene performance qualification"]
    };
  } catch (error) {
    throw new Error(`${phase}: ${error?.stack ?? error}`, { cause: error });
  } finally {
    queries.forEach((query) => query.release());
    renderer.destroy();
    reads.forEach((read) => read.destroy());
    await content.close();
    assert.equal(content.evidence().imageMetadataBytes, 0);
  }
}

export const runAssetReleaseVtGpu = () => runAssetReleaseGpu({ scgi: true });

export async function runAssetReleaseDungeonGpu() {
  const { evaluationImageKernels } = await import("./texture-fixture.mjs");
  const content = await loadAssetRelease("/.local/validation/asset-release-dungeon/release.json"),
    scene = new Scene();
  const renderer = new Renderer({
    imageTextureKernels: await evaluationImageKernels(),
    enableVsm: true,
    enablePhysicalEnvironment: true,
    surfaceCacheGi: { enabled: false },
    screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false },
    autoExposure: false
  });
  const errors = [],
    started = performance.now();
  try {
    const cells = [];
    for await (const cell of content.cells()) {
      cells.push(cell);
      await content.activateCell(cell, scene);
    }
    assert.equal(content.evidence().instances, 798);
    await renderer.initialize();
    renderer.resize(96, 64);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    await renderer.prepare(scene);
    assert.equal(renderer.graphics.render_world.runtime(scene).instanceCount, 798);
    const bounds = content.product.bounds,
      center = [0, 1, 2].map((axis) => (bounds[axis] + bounds[axis + 3]) / 2);
    const radius = Math.hypot(...[0, 1, 2].map((axis) => (bounds[axis + 3] - bounds[axis]) / 2));
    const camera = new PerspectiveCamera();
    camera.position.set(center[0], center[1] + radius / 3, center[2] + radius * 1.5);
    camera.lookAt({ x: center[0], y: center[1], z: center[2] });
    scene.physical_environment.setSun([0, 0.70710678, 0.70710678], [3, 3, 3]);
    let frames = 0;
    const surface = renderer._defaultViewState.surface,
      encode = surface.encode.bind(surface);
    surface.encode = (...args) => {
      frames++;
      return encode(...args);
    };
    for (let attempt = 0; attempt < 2000 && frames < 4; attempt++) {
      renderer.render(scene, camera);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(frames >= 4);
    await renderer.device.queue.onSubmittedWorkDone();
    const summary = {
      placements: content.evidence().instances,
      models: content.evidence().models,
      products: renderer._publications.get(scene).products.length,
      frames,
      coldMs: performance.now() - started,
      release: content.evidence(),
      texture: renderer.graphics.texture_residency.evidence(),
      geometry: renderer.geometryStreamingEvidence(scene),
      qualityEvaluated: content.release.root.qualityEvaluated,
      limitation:
        "Full source/placement/material load and four frames; no screenshot quality or steady-state P50/P95 qualification"
    };
    for (const cell of cells) content.deactivateCell(cell.key);
    await renderer.releaseScene(scene);
    assert.deepEqual(errors, []);
    return summary;
  } finally {
    renderer.destroy();
    await content.close();
  }
}

export async function runAssetReleaseSharingGpu() {
  const content = await loadAssetRelease("/.local/validation/offline-compiler-gpu/release.json"),
    scene = new Scene();
  const renderer = new Renderer({
    surfaceCacheGi: { enabled: false },
    screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false }
  });
  try {
    const cells = [];
    for await (const cell of content.cells()) {
      cells.push(cell);
      await content.activateCell(cell, scene);
    }
    await renderer.initialize();
    renderer.resize(32, 32);
    await renderer.prepare(scene);
    const state = renderer.sourcePublicationEvidence();
    assert.equal(renderer.graphics.render_world.runtime(scene).instanceCount, 6);
    assert.equal(
      state.admissions,
      1,
      "different concrete material Models share one Geometry Product admission"
    );
    const ids = cells.flatMap((cell) => content.placements(cell.key).map((placement) => placement.sourceId));
    assert.deepEqual(
      ids.slice().sort((a, b) => a - b),
      [0, 1, 2]
    );
    const query = renderer._publications.get(scene).products[0].retainQueryGeometry(undefined, 4096);
    for (const cell of cells) content.deactivateCell(cell.key);
    await renderer.releaseScene(scene);
    assert.equal(query.valid, true);
    query.release();
    return {
      placements: 3,
      physicalDomainRows: 6,
      models: state.contents,
      geometryAdmissions: state.admissions,
      sharedGeometryProducts: state.sharedGeometryProducts,
      stableSourceIds: ids,
      lifecycle: "material-independent prototype admission and fenced retirement"
    };
  } finally {
    renderer.destroy();
    await content.close();
  }
}
