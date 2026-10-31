import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { loadModel } from "../../.test-dist/loaders/loadModel.js";
import { webCookCatalogSceneFraming } from "../../.test-dist/assets/web-cook/WebCookSceneBounds.js";
import { createDefaultWebCookWorker } from "../../.test-dist/assets/web-cook/WebCookWorkerFactory.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { IMAGE_TEXTURE_LIMITS } from "../../.test-dist/assets/ImageTextureProduct.js";

const check = (value, message) => {
  if (!value) throw new Error(message);
};
const distribution = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
    n: sorted.length
  };
};

export async function runTextureRendererGpuOracle() {
  const url = "/examples/assets/three/rendering-lab/dungeon_warkarma.glb";
  const bytes = await (await fetch(url)).arrayBuffer();
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");
  check(
    hash === "cac0fc8c16d107e7ac4e69efde89c2cb6ef4bc66c34456a4dd0923218e5aafb1",
    "Dungeon identity changed"
  );
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    imageTextureKernels: await evaluationImageKernels()
  });
  const canvas = new OffscreenCanvas(1920, 1080);
  const scene = new Scene();
  const errors = [];
  let asset;
  let instance;
  let catalog;
  let framing;
  let materials;
  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    renderer.resize(1920, 1080);
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const worker = createDefaultWebCookWorker({
      maxCanonicalInputBytes: 128 * 1024 * 1024,
      maxDecodedProductBytes: 256 * 1024 * 1024,
      createWorker: () =>
        new Worker(new URL("../../.test-dist/assets/web-cook/WebCookWorkerEntrypoint.js", import.meta.url), {
          type: "module"
        })
    });
    const start = performance.now();
    asset = await loadModel(new Blob([bytes], { type: "model/gltf-binary" }), {
      cook: { worker, bootstrap: { unitCount: 1024, maxSourceBytes: 128 * 1024 * 1024 } },
      onCatalogReady: (value) => {
        catalog = value;
        framing = webCookCatalogSceneFraming(value, { fitHeight: 8, fitBase: [0, 0, 0] });
      },
      onMaterials: (value) => {
        materials = value;
      }
    });
    instance = asset.instantiate();
    instance.scale.set(framing.scale, framing.scale, framing.scale);
    instance.position.set(...framing.offset);
    scene.add(instance);
    await renderer.prepare(scene);
    await asset.whenContentReady();
    check(catalog.primitives.length === 798 && catalog.images.length === 25, "Full dungeon catalog missing");
    const expectedInstances = catalog.primitives.reduce(
      (sum, item) => sum + item.instanceNodeIndices.length,
      0
    );
    // CPU completion does not imply that every streamed Product has finished
    // device admission/material preparation. Wait for the complete world,
    // never accept the first visible cut as the full-scene baseline.
    const publicationDeadline = performance.now() + 120_000;
    let runtime;
    do {
      await renderer.prepare(scene);
      runtime = renderer.graphics.render_world.runtime(scene);
      if (runtime.instanceCount === expectedInstances && runtime.materials.length === 25) break;
      await new Promise((resolve) => setTimeout(resolve, 16));
    } while (performance.now() < publicationDeadline);
    const uploadWallMs = performance.now() - start;
    check(
      runtime.instanceCount === expectedInstances && runtime.materials.length === 25,
      `Full dungeon publication missing: ${runtime.instanceCount}/${expectedInstances} instances, ${runtime.materials.length}/25 materials`
    );
    check(materials.length === 25, "Authored material dictionary missing");
    const sources = materials.map((material) => {
      const orm = material.texture_orm?.image_source;
      const occlusion = material.texture_occlusion?.image_source;
      check(
        orm && occlusion && orm.identity === occlusion.identity,
        "Authored ORM and occlusion must retain the same complete image"
      );
      const directory = orm.directory;
      check(
        directory.width === 2048 && directory.height === 2048 && directory.mipCount === 12,
        "Dungeon image resolution or mip domain changed"
      );
      check(
        directory.items.every((item) => item.bytes <= IMAGE_TEXTURE_LIMITS.imageBytes),
        "Dungeon image bypassed the item byte budget"
      );
      return orm.identity;
    });
    // The pinned GLB has 25 image/material routes, but images 3 and 4 are
    // byte-identical. Keep both authored references and one shared GPU owner.
    check(new Set(sources).size === 24 && sources[3] === sources[4], "Dungeon content sharing changed");
    const camera = new PerspectiveCamera();
    camera.aspect = 1920 / 1080;
    camera.fovDegrees = 60;
    camera.near = 0.05;
    camera.position.set(10, 7, 12);
    camera.lookAt({ x: 0, y: 3, z: 0 });
    camera.update();
    const cpu = [];
    const firstFrame = renderer.frame_count;
    const renderDeadline = performance.now() + 120_000;
    while (renderer.frame_count - firstFrame < 50 && performance.now() < renderDeadline) {
      const before = renderer.frame_count;
      const frameStart = performance.now();
      renderer.render(scene, camera, 1 / 60);
      const renderCallMs = performance.now() - frameStart;
      await renderer.device.queue.onSubmittedWorkDone();
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (renderer.frame_count > before && renderer.frame_count - firstFrame > 20) cpu.push(renderCallMs);
    }
    check(
      renderer.frame_count - firstFrame === 50 && cpu.length === 30,
      "Full Dungeon did not submit the required 50 complete frames"
    );
    const ledger = renderer.graphics.texture_residency.evidence();
    const resident = ledger.textureLedger.filter((entry) => entry.state === "resident");
    check(
      ledger.residentTextureCount === 24 &&
        resident.length === 24 &&
        resident.every(
          (entry) =>
            sources.includes(entry.assetIdentity) &&
            entry.sourceWidth === 2048 &&
            entry.sourceHeight === 2048 &&
            entry.mipLevelCount === 12 &&
            entry.minimumResidentMip === 0
        ) &&
        resident.reduce((sum, entry) => sum + entry.refCount, 0) === 25,
      `Full texture catalog/resolution/mips missing: ${JSON.stringify(ledger)}`
    );
    await renderer.releaseScene(scene);
    await renderer.device.queue.onSubmittedWorkDone();
    await Promise.resolve();
    const afterRelease = renderer.graphics.texture_residency.evidence();
    check(
      afterRelease.residentTextureCount === 0 && afterRelease.retiringTextureCount === 0,
      "Residency did not retire"
    );
    check(errors.length === 0, errors.join("\n"));
    return {
      scope: "Full authored dungeon Renderer baseline; not T4.3 acceptance",
      sourceHash: hash,
      sourceBytes: bytes.byteLength,
      resolution: [1920, 1080],
      renderScale: 1,
      camera: [10, 7, 12, 0, 3, 0],
      uploadWallMs,
      submittedFrames: renderer.frame_count - firstFrame,
      authoredImageReferences: sources.length,
      uniqueResidentImages: new Set(sources).size,
      cpu: distribution(cpu),
      ledger,
      afterRelease,
      errors
    };
  } finally {
    renderer.destroy();
    if (instance) {
      scene.remove(instance);
      instance.dispose();
    }
    asset?.release();
    if (asset) await asset.released;
  }
}
