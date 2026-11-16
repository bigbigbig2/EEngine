import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

/** Three real primitives through Cooked Scene Release -> normal Renderer. */
export async function runPineForestMaterialReleaseUnshadowedGpu() {
  return runPineForestMaterialReleaseGpu(undefined, { shadows: false });
}

export async function runPineForestMaterialReleaseGpu(_device, { shadows = true } = {}) {
  const root = "/.local/pine-forest/cooked-material-pilot-v2/";
  const source = await loadAssetRelease(root + "release.json");
  const metadata = await (await fetch(root + "source-metadata.json")).json();
  const scene = new Scene(), errors = [], images = [], results = [];
  scene.physical_environment.setSource("none");
  scene.physical_environment.setSolarEnabled(true);
  const renderer = new Renderer({ imageTextureKernels: await evaluationImageKernels(),
    materialQuality: "Reference",
    autoExposure: false, fixedExposure: 4, enableVsm: shadows, enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false }, screenSpaceReflections: { enabled: false }, surfelGi: { enabled: false } });
  let attachment, target;
  try {
    attachment = await source.attach(scene);
    assert.equal(attachment.placements, 3);
    await renderer.initialize({ context: new OffscreenCanvas(512, 512).getContext("webgpu") });
    renderer.shadowVisibilityEnabled = shadows;
    renderer.device.addEventListener("uncapturederror", event => errors.push(event.error.message));
    renderer.resize(512, 512);
    renderer.fsr3_enabled = false; renderer.bloom_enabled = false; renderer.temporal_jitter_enabled = false;
    renderer.setVsmSettings({ lightSize: .002 });
    target = renderer.device.createTexture({ label: "Pine cooked prototype image", size: [512, 512], format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING });
    const camera = new PerspectiveCamera({ fovDegrees: 35, near: .01, far: 50, aspect: 1 });
    const view = renderer.createView({ scene, camera, target, fixedExposure: 4, temporal: false });
    await renderer.prepare(scene);
    for (let meshIndex = 0; meshIndex < metadata.meshes.length; meshIndex++) {
      const mesh = metadata.meshes[meshIndex], primitive = mesh.primitives[0];
      const bounds = metadata.accessors[primitive.attributes.POSITION];
      const translation = metadata.nodes[meshIndex].translation;
      const center = bounds.min.map((v, i) => (v + bounds.max[i]) * .5 + translation[i]);
      const radius = Math.max(.05, Math.hypot(...bounds.max.map((v, i) => (v - bounds.min[i]) * .5)));
      camera.position.set(center[0], center[1] + radius * .4, center[2] + radius * 3.5);
      camera.lookAt({ x: center[0], y: center[1], z: center[2] }); camera.update();
      for (const [name, direction] of [["near", [.1, .35, 1]], ["grazing", [1, .1, .12]], ["backlit", [.1, .1, -1]]]) {
        const length = Math.hypot(...direction);
        scene.physical_environment.setSun(direction.map(v => v / length), [3, 3, 3]);
        const start = performance.now(), frame = renderer.frame_count + 12;
        while (renderer.frame_count < frame) {
          assert(performance.now() - start < 60000, "Cooked material readiness timeout");
          renderer.render(view);
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        await renderer.device.queue.onSubmittedWorkDone();
        const buffer = renderer.device.createBuffer({ label: "Pine final pixel observation", size: 512 * 512 * 4,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        let pixels;
        try {
          const encoder = renderer.device.createCommandEncoder();
          encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow: 2048 }, [512, 512]);
          renderer.device.queue.submit([encoder.finish()]);
          await buffer.mapAsync(GPUMapMode.READ);
          pixels = new Uint8ClampedArray(buffer.getMappedRange().slice(0));
          buffer.unmap();
        } finally { buffer.destroy(); }
        let nonzero = 0, sum = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const energy = pixels[i] + pixels[i + 1] + pixels[i + 2];
          sum += energy; nonzero += Number(energy > 0);
        }
        // With no sky/IBL an opaque bark patch under a sun behind the surface
        // can be completely black. Require lit pixels for front/grazing cases
        // and for the translucent fir, rather than invent backlight on bark.
        if (name !== 'backlit' || mesh.name === 'fir_twig') {
          assert(nonzero > 50, `${mesh.name}/${name} must render actual material pixels`);
        }
        const canvas = new OffscreenCanvas(512, 512);
        canvas.getContext('2d').putImageData(new ImageData(pixels, 512, 512), 0, 0);
        const png = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
        let binary = '';
        for (let offset = 0; offset < png.length; offset += 8192) binary += String.fromCharCode(...png.subarray(offset, offset + 8192));
        images.push({ name: `${mesh.name}-${name}`, png: btoa(binary) });
        results.push({ material: mesh.name, case: name, nonzero, sum });
      }
    }
    const evidence = source.evidence();
    attachment.detach();
    await renderer.releaseScene(scene);
    assert.deepEqual(errors, []);
    return { placements: 3, shadows, materialQuality: renderer.graphics.materialQuality, results, images, evidence,
      scope: "Actual Cooked Scene/Material/Image/Geometry products and native pixels; qualitative prototype check, not full forest performance" };
  } finally {
    attachment?.detach();
    await renderer.releaseScene(scene);
    renderer.destroy(); target?.destroy(); await source.close();
  }
}
