import assert from "node:assert/strict";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Texture, TextureImage } from "../../.test-dist/texture/Texture.js";

/** Real Renderer, zero geometry and two independent View histories/targets.
 * Readbacks and controlled encode failure exist only in this oracle. */
export async function runEnvironmentM1RendererGpu() {
  const canvas = new OffscreenCanvas(96, 64);
  const renderer = new Renderer({
    enableVsm: false,
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false }
  });
  const scene = new Scene();
  const errors = [],
    targets = [],
    views = [],
    images = [];
  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    renderer.resize(96, 64);
    renderer.bloom_enabled = false;
    renderer.devtools.setMode("off");
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    for (const [y, exposure] of [
      [2, 1],
      [500, 0.25]
    ]) {
      const target = renderer.device.createTexture({
        size: [96, 64],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
      });
      targets.push(target);
      const camera = new PerspectiveCamera();
      camera.position.set(0, y, 0);
      camera.lookAt({ x: 0, y: y + 1, z: 2 });
      camera.near = 0.1;
      camera.update();
      views.push(renderer.createView({ scene, camera, target, fixedExposure: exposure, temporal: true }));
    }
    const draw = async (count = 2) => {
      const target = renderer.frame_count + count,
        deadline = performance.now() + 60000;
      while (renderer.frame_count < target) {
        if (performance.now() > deadline) throw new Error("M1 Renderer draw timeout");
        renderer.render(views, 1 / 60);
        if (renderer.deviceLost) throw new Error("M1 Renderer device lost");
        await new Promise((resolve) => setTimeout(resolve, 4));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };
    const read = async (texture) => {
      const row = Math.ceil((texture.width * 4) / 256) * 256;
      const buffer = renderer.device.createBuffer({
        size: row * texture.height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      const encoder = renderer.device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: row }, [texture.width, texture.height]);
      renderer.device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const data = new Uint8Array(buffer.getMappedRange()),
        out = [];
      for (let y = 0; y < texture.height; y++) out.push(...data.slice(y * row, y * row + texture.width * 4));
      buffer.unmap();
      buffer.destroy();
      return out;
    };
    const captures = [];
    const capture = async (name, pixels, width, height) => {
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
      const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
      captures.push({ name, png: btoa(String.fromCharCode(...bytes)) });
    };
    await draw();
    const physical = await Promise.all(targets.map(read));
    await capture("physical-view0", physical[0], 96, 64);
    await capture("physical-view1", physical[1], 96, 64);
    assert.ok(
      physical.every((image) => image.some((value, i) => i % 4 !== 3 && value > 0)),
      "empty physical sky visible"
    );
    assert.notDeepEqual(physical[0], physical[1], "View height/exposure do not alias");
    images.push({ source: "physical", sum: physical.map((image) => image.reduce((a, b) => a + b, 0)) });
    scene.physical_environment.setSource("none");
    await draw();
    const none = await read(targets[0]);
    assert.ok(
      none.every((value, i) => i % 4 === 3 || value === 0),
      "none clears all background color"
    );
    const image = new TextureImage();
    image.width = image.height = 4;
    image.depth = 1;
    image.data_type = "float32";
    image.color_space = 2;
    const pixels = new Float32Array(4 * 4 * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([0.25, 0.125, 0.0625, 1], i);
    image.source = pixels.buffer;
    scene.lights.environment = Texture.from(image);
    scene.physical_environment.setSource("authored");
    await draw();
    const authored = await read(targets[0]);
    assert.ok(
      authored.some((value, i) => i % 4 !== 3 && value > 0),
      "unlit/empty authored publication consumed"
    );
    await capture("authored", authored, 96, 64);
    images.push({ source: "authored", sum: authored.reduce((a, b) => a + b, 0) });
    // Abort after the real Resolve encoded, before submit; retry must preserve roles.
    const owner = renderer._environmentResolve,
      original = owner.groups.create.bind(owner.groups);
    let injected = false;
    owner.groups.create = (...args) => {
      if (!injected) {
        injected = true;
        throw new Error("M1 injected abort");
      }
      return original(...args);
    };
    const frame = renderer.frame_count;
    let failure;
    try {
      renderer.render(views);
    } catch (error) {
      failure = error;
    }
    assert.ok(failure && /M1 injected abort/.test(failure.message), "injected failure propagates");
    assert.equal(renderer.frame_count, frame);
    owner.groups.create = original;
    await draw();
    renderer.fsr3_enabled = false;
    await draw();
    const resized = renderer.device.createTexture({
      size: [112, 80],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    targets.push(resized);
    views[0].configure({ target: resized });
    await draw();
    assert.ok((await read(resized)).some((value, i) => i % 4 !== 3 && value > 0));
    // The same two Views now acquire real GPU geometry, native material and SSSR.
    const material = new StandardMaterial();
    material.roughness_factor = 0.2;
    const floorMaterial = new StandardMaterial();
    floorMaterial.roughness_factor = 0.1;
    floorMaterial.metallic_factor = 0.8;
    floorMaterial.clearcoat_factor = 1;
    floorMaterial.clearcoat_roughness = 0.1;
    scene.add(Mesh.from(new BoxGeometry(), material));
    scene.add(
      Mesh.from(new BoxGeometry(), floorMaterial, [8, 0, 0, 0, 0, 0.1, 0, 0, 0, 0, 8, 0, 0, -0.6, 0, 1])
    );
    scene.physical_environment.setSource("physical");
    views[0].camera.position.set(2, 2, 5);
    views[0].camera.lookAt({ x: 0, y: 0, z: 0 });
    views[1].camera.position.set(-2, 2, 5);
    views[1].camera.lookAt({ x: 0, y: 0, z: 0 });
    renderer.setScreenSpaceReflectionsSettings({ enabled: true });
    await renderer.prepare(scene);
    await draw(3);
    const graph = renderer.mainFrameGraphEvidence();
    assert.ok(graph.program.stages.includes("sssr"));
    assert.ok(graph.program.stages.includes("environment-resolve"));
    assert.ok(
      !graph.program.stages.some((stage) => ["physical-sky", "aerial", "authored-background"].includes(stage))
    );
    const world = renderer.worldStates.get(scene),
      ibl = world.physical.ibl;
    assert.equal(ibl.pending.length, 0);
    assert.equal(ibl.evidence.scopes, 2, "two completed View scopes");
    assert.ok(ibl.cached.length >= 1 && ibl.cached.length <= 4, "shared quantized clear-sky probe");
    await capture("geometry-physical", await read(resized), resized.width, resized.height);
    let reflectionHits = 0;
    for (const state of renderer.viewStates.values()) {
      const raw = state.reflection?.active?.raw;
      if (!raw) continue;
      const row = Math.ceil((raw.width * 8) / 256) * 256;
      const readback = renderer.device.createBuffer({
        size: row * raw.height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      const encoder = renderer.device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: raw }, { buffer: readback, bytesPerRow: row }, [
        raw.width,
        raw.height
      ]);
      renderer.device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const data = new Uint16Array(readback.getMappedRange());
      for (let y = 0; y < raw.height; y++)
        for (let x = 0; x < raw.width; x++)
          if (decodeFloat16(data[(y * row) / 2 + x * 4 + 3]) > 0) reflectionHits++;
      readback.unmap();
      readback.destroy();
    }
    assert.ok(reflectionHits > 0, "real SSSR hit branch consumes air transport");
    const sunSnapshot = scene.physical_environment.snapshot();
    scene.physical_environment.setSun([0, 0.01, Math.sqrt(1 - 0.0001)], sunSnapshot.sunIrradiance);
    await draw();
    const sunset = await read(resized);
    assert.ok(
      sunset.some((value, i) => i % 4 !== 3 && value > 0),
      "sunset finite display"
    );
    scene.physical_environment.setSource("authored");
    await draw();
    assert.ok(renderer.mainFrameGraphEvidence().program.stages.includes("sssr"));
    // Exact batch capacity is rejected before new scopes or submissions.
    scene.physical_environment.setSource("physical");
    const extra = [];
    for (let index = 0; index < 3; index++) {
      const camera = new PerspectiveCamera();
      camera.position.set(index + 20, 2, 4);
      camera.lookAt({ x: 0, y: 0, z: 0 });
      const target = renderer.device.createTexture({
        size: [96, 64],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
      });
      targets.push(target);
      extra.push(renderer.createView({ scene, camera, target, temporal: false }));
    }
    const scopesBefore = ibl.cached.length,
      frameBefore = renderer.frame_count;
    let admission;
    for (let attempt = 0; attempt < 200 && !admission; attempt++) {
      try {
        renderer.render([...views, ...extra]);
      } catch (error) {
        admission = error;
      }
      if (!admission) await new Promise((resolve) => setTimeout(resolve, 4));
    }
    extra.forEach((view) => view.dispose());
    assert.ok(admission && /four admitted/.test(admission.message), "five unique probes refused");
    assert.equal(renderer.frame_count, frameBefore);
    assert.equal(ibl.cached.length, scopesBefore);
    await draw();
    renderer.fsr3_enabled = true;
    await draw(2);
    assert.ok(renderer.mainFrameGraphEvidence().program.stages.includes("native-taa"));
    // A new device epoch reconstructs owners without old GPU handles.
    renderer.device.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(renderer.deviceLost);
    const previousDevice = renderer.device;
    await renderer.recoverAfterDeviceLoss();
    assert.notEqual(renderer.device, previousDevice);
    for (const view of views) {
      const target = renderer.device.createTexture({
        size: [96, 64],
        format: "rgba8unorm",
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
      });
      targets.push(target);
      view.configure({ target });
    }
    await draw(2);
    return {
      captures,
      deviceLossObserved: true,
      deviceRecovery: true,
      capacityAdmission: true,
      geometryAndSssr: true,
      reflectionHits,
      graphPasses: graph.dump.passes.filter((pass) => !pass.culled).map((pass) => pass.name),
      frames: renderer.frame_count,
      views: 2,
      images,
      abortRetry: true,
      fsr3AndBypass: true,
      sourceSwitch: true,
      resize: true,
      errors
    };
  } finally {
    views.forEach((view) => view.dispose());
    scene.dispose();
    await renderer.device.queue.onSubmittedWorkDone();
    renderer.destroy();
    targets.forEach((target) => target.destroy());
  }
}
