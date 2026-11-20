import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { GltfLoader } from "../../.test-dist/loaders/gltf/GltfLoader.js";
import { primitiveToGeometry } from "../../.test-dist/loaders/gltf/gltfGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import { compileMaterialProduct, instantiateMaterialProduct } from "../../.test-dist/assets/MaterialProduct.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { DrawSide, TransparencyMode } from "../../.test-dist/material/enums.js";
import { attachPineNeedleTransmission } from "../../../tools/pine-forest-pipeline/needle-material.mjs";
import { evaluationImageKernels } from "./texture-fixture.mjs";

/** Actual source geometry + native Image6/BC products in the ordinary Renderer.
 * No replacement shader, material sampler, visibility result or frame output.
 * A receiver/caster control then checks the ordinary Physical Sun VSM path.
 */
export async function runPineNeedleRendererGpu() {
  const root = new URL("/.local/pine-needle-native-v2/", location.href).href;
  const response = await fetch(root + "pilot.json");
  assert(response.ok);
  const pilot = await response.json();
  const document = await new GltfLoader().loadFromUrl(root + pilot.geometry);
  const geometry = primitiveToGeometry(document, document.meshes[0].primitives[0], "real-pine-twig-02");
  assert.equal(geometry.getIndexCount(), 4312 * 3);
  const sources = [], textures = {};
  let renderer, scene, target;
  const errors = [], images = [], results = [];
  try {
    for (const [role, product] of Object.entries(pilot.products)) {
      const source = await ImageTextureSource.open(root + product.directory, product.identity, product.byteLength);
      sources.push(source);
      textures[role] = Texture.fromImageSource(source);
    }
    let material = new StandardMaterial();
    material.texture_albedo = textures.base;
    material.texture_normal = textures.normal;
    material.texture_orm = textures.orm;
    material.ior_factor = 1.45;
    material.specular_factor = .02;
    material.metallic_factor = 0;
    material.roughness_factor = 1;
    material.transparency_mode = TransparencyMode.AlphaTested;
    material.draw_side = DrawSide.Double;
    material.alpha_cutoff = .5;
    attachPineNeedleTransmission(material, textures.mask, { compensateCoverage: true });
    const materialProduct = compileMaterialProduct([material], texture => texture.image_source.identity);
    [material] = instantiateMaterialProduct(JSON.parse(JSON.stringify(materialProduct)),
      new Map(sources.map(source => [source.identity, source])));
    scene = new Scene();
    scene.physical_environment.setSource("none");
    scene.physical_environment.setSolarEnabled(false);
    const mesh = new Mesh(geometry, material), light = new DirectionalLight();
    light.intensity = 3;
    light.casts_shadow = false;
    scene.add(mesh, light);
    renderer = new Renderer({ autoExposure: false, fixedExposure: 4, enableVsm: true,
      enablePhysicalEnvironment: true, ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false }, globalIllumination: { enabled: false },
      imageTextureKernels: await evaluationImageKernels() });
    const context = new OffscreenCanvas(512, 512).getContext("webgpu");
    await renderer.initialize({ context });
    renderer.device.addEventListener("uncapturederror", event => errors.push(event.error.message));
    renderer.resize(512, 512);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    const device = renderer.device;
    target = device.createTexture({ label: "Pine prototype final output", size: [512, 512], format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
    const bounds = geometry.bounds.box;
    const center = [0, 1, 2].map(i => (bounds[i] + bounds[i + 3]) * .5);
    const radius = Math.hypot(...[0, 1, 2].map(i => bounds[i + 3] - bounds[i])) * .5;
    const direction = [0, 1 / Math.sqrt(1.09), .3 / Math.sqrt(1.09)];
    const distance = radius * 5;
    const camera = new PerspectiveCamera({ fovDegrees: 2 * Math.atan(1.05 / 5) * 180 / Math.PI,
      near: .01, far: 10, aspect: 1 });
    camera.position.set(...center.map((v, i) => v + direction[i] * distance));
    camera.lookAt({ x: center[0], y: center[1], z: center[2] }); camera.update();
    const view = renderer.createView({ scene, camera, target, fixedExposure: 4, temporal: false });
    light.position.set(...center.map((v, i) => v + direction[i] * 4));
    light.lookAt({ x: center[0], y: center[1], z: center[2] });
    await renderer.prepare(scene);
    const draw = async () => {
      const start = performance.now(), finish = renderer.frame_count + 8;
      while (renderer.frame_count < finish) {
        if (performance.now() - start > 90000) throw new Error("Real pine prototype frame readiness timed out");
        renderer.render(view);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };
    const capture = async name => {
      await draw();
      const buffer = device.createBuffer({ label: "Pine final image observation", size: 512 * 512 * 4,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      try {
        const encoder = device.createCommandEncoder({ label: "Pine final image capture" });
        encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow: 512 * 4 }, [512, 512]);
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const pixels = new Uint8ClampedArray(buffer.getMappedRange().slice(0));
        buffer.unmap();
        let sum = 0, nonzero = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          const value = pixels[i] + pixels[i + 1] + pixels[i + 2];
          sum += value; nonzero += Number(value > 0);
        }
        const canvas = new OffscreenCanvas(512, 512);
        canvas.getContext("2d").putImageData(new ImageData(pixels, 512, 512), 0, 0);
        const png = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
        let binary = "";
        for (let offset = 0; offset < png.length; offset += 8192) binary += String.fromCharCode(...png.subarray(offset, offset + 8192));
        images.push({ name, png: btoa(binary) });
        results.push({ name, sum, nonzero });
        return { pixels, sum, nonzero };
      } finally { buffer.destroy(); }
    };
    const front = await capture("near-front");
    light.position.set(...center.map((v, i) => v - direction[i] * 4));
    light.lookAt({ x: center[0], y: center[1], z: center[2] });
    const back = await capture("backlit-independent-mask");
    material.appearance_inputs.set("translucency weight", [0]);
    const disabled = await capture("backlit-transmission-disabled");
    let changed = 0, difference = 0;
    for (let i = 0; i < back.pixels.length; i += 4) {
      const delta = Math.abs(back.pixels[i] - disabled.pixels[i]) + Math.abs(back.pixels[i + 1] - disabled.pixels[i + 1]) +
        Math.abs(back.pixels[i + 2] - disabled.pixels[i + 2]);
      changed += Number(delta > 0); difference += delta;
    }
    assert(front.nonzero > 100, "Real source geometry must render");
    assert(changed > 100 && difference > 1000, "Independent transmission must reach actual native Surface pixels");
    assert(back.sum > disabled.sum, "Backlit needle energy must respond to the independent lobe");
    material.appearance_inputs.set("translucency weight", [.4]);
    scene.remove(light);
    const receiverMaterial = new StandardMaterial();
    receiverMaterial.diffuse_color.set(.5, .5, .5, 1);
    const receiver = new Mesh(new BoxGeometry(radius * 3, .02, radius * 3), receiverMaterial);
    receiver.position.set(center[0], bounds[1] - .2, center[2]);
    receiver.castShadow = false;
    scene.add(receiver);
    scene.physical_environment.setSolarEnabled(true);
    const sun = [.25, .95, .18], length = Math.hypot(...sun);
    scene.physical_environment.setSun(sun.map(v => v / length), [3, 3, 3]);
    scene.physical_environment.setLightingDiagnostic("direct-only", false);
    // This sub-metre receiver is ~0.2 m below the twig. The default 1 m
    // world-space filter size is unsuitable for inspecting needle shadows.
    // A 2 mm diagnostic footprint is approximately the solar diameter footprint
    // at that gap; geometry error and all source instances remain unchanged.
    renderer.setVsmSettings({ lightSize: .002 });
    await renderer.prepare(scene);
    const shadow = await capture("vsm-alpha-shadow");
    mesh.castShadow = false;
    const noCaster = await capture("vsm-caster-disabled");
    mesh.castShadow = true;
    const restored = await capture("vsm-shadow-restored");
    let shadowPixels = 0, receiverDifference = 0, restoreDifference = 0;
    for (let i = 0; i < shadow.pixels.length; i += 4) {
      if (front.pixels[i] + front.pixels[i + 1] + front.pixels[i + 2] > 0) continue;
      let delta = 0;
      for (let c = 0; c < 3; c++) {
        delta += Math.abs(shadow.pixels[i + c] - noCaster.pixels[i + c]);
        restoreDifference += Math.abs(shadow.pixels[i + c] - restored.pixels[i + c]);
      }
      shadowPixels += Number(delta > 0); receiverDifference += delta;
    }
    assert(shadowPixels > 100 && receiverDifference > 1000, "Actual VSM caster must shadow receiver pixels beyond the prototype silhouette");
    assert(restoreDifference / receiverDifference < .02, "Caster re-enable must restore the original shadow");
    renderer.setVsmSettings({ filterMode: "point" });
    await capture("vsm-point-alpha-control");
    return { passed: true, triangles: 4312, results, changed, difference, images,
      shadow: { shadowPixels, receiverDifference, restoreDifference,
        filter: "stable-pcf", lightSizeWorld: .002, cameraFar: camera.far,
        shadowLodErrorTexels: renderer.vsmSettings.shadowLodErrorTexels },
      materialProduct: { schema: materialProduct.schema, definitions: materialProduct.definitions.length,
        bindings: materialProduct.bindings[0].length, independentGraph: true, coverageCompensation: true },
      textureResidency: renderer.graphics.texture_residency_if_created.evidence(),
      sourceProducts: pilot.products, frameGraph: renderer.mainFrameGraphEvidence(),
      scope: "512x512 real prototype/native Image6 BC products/Renderer NativeVisibility + NativeSurface + Physical Sun VSM caster control; no cross-engine match/temporal/full forest qualification" };
  } finally {
    if (renderer) { if (scene) await renderer.releaseScene(scene); renderer.destroy(); }
    target?.destroy();
    for (const source of sources) source.close();
  }
}
