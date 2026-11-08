import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
export async function runWeatherM3RendererGpu() {
  const width = 256,
    height = 192,
    rowBytes = width * 4;
  const renderer = new Renderer({
    enableVsm: true,
    autoExposure: false,
    fixedExposure: 16,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    surfelGi: { enabled: false },
    imageTextureKernels: await evaluationImageKernels(),
  });
  const scene = new Scene();
  scene.physical_environment.weather.configure({ enabled: true, coverage: 0.8 });
  const errors = [],
    images = [],
    samples = [];
  let target;
  try {
    await renderer.initialize({ context: new OffscreenCanvas(width, height).getContext("webgpu") });
    renderer.resize(width, height);
    renderer.bloom_enabled = false;
    renderer.fsr3_enabled = false;
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    target = renderer.device.createTexture({
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const camera = new PerspectiveCamera({ aspect: width / height });
    camera.position.set(0, 1000, 0);
    camera.lookAt({ x: 0, y: 2000, z: -3000 });
    camera.update();
    const view = renderer.createView({ scene, camera, target, fixedExposure: 16, temporal: true });
    const draw = async (n = 2) => {
      const end = renderer.frame_count + n,
        deadline = performance.now() + 120000;
      while (renderer.frame_count < end) {
        assert.ok(performance.now() < deadline, "weather frame timeout");
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 5));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };
    const capture = async (name) => {
      const read = renderer.device.createBuffer({
        size: rowBytes * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const encoder = renderer.device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: rowBytes }, [
        width,
        height,
      ]);
      renderer.device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8ClampedArray(read.getMappedRange().slice(0));
      read.unmap();
      read.destroy();
      const preview = new OffscreenCanvas(width, height);
      preview.getContext("2d").putImageData(new ImageData(bytes, width, height), 0, 0);
      const png = new Uint8Array(await (await preview.convertToBlob({ type: "image/png" })).arrayBuffer());
      images.push({ name, png: btoa(String.fromCharCode(...png)) });
      samples.push({
        name,
        mean: [0, 1, 2].map(
          (c) => bytes.filter((_, i) => i % 4 === c).reduce((a, b) => a + b, 0) / (width * height),
        ),
      });
      console.info(`weather-m3-renderer: ${name}, submitted ${renderer.frame_count}`);
    };
    await renderer.prepare(scene);
    await draw();
    await capture("cloud-empty");
    const baseLayers = scene.physical_environment.weather.snapshot().layers;
    for (const [name, coverage, density] of [
      ["scattered", 0.45, 0.025],
      ["overcast", 0.95, 0.1],
    ]) {
      scene.physical_environment.weather.configure({
        coverage,
        layers: baseLayers.map((l) => ({ ...l, density })),
      });
      await draw();
      await capture(name);
    }
    scene.physical_environment.weather.configure({ coverage: 0.65, layers: baseLayers });
    await draw();
    const m = new StandardMaterial();
    m.transparency_mode = 2;
    m.draw_side = 1;
    m.diffuse_color.set(1, 0.1, 0.1, 0.7);
    const box = Mesh.from(
      new BoxGeometry(500, 500, 500),
      m,
      [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1200, -1500, 1],
    );
    scene.add(box);
    await renderer.prepare(scene);
    await draw();
    await capture("cloud-transparent");
    scene.physical_environment.setTimeSeconds(0.11);
    await draw();
    await capture("wind-tick");
    for (let i = 1; i <= 4; i++) {
      scene.physical_environment.setTimeSeconds(0.11 + i * 0.025);
      await draw(1);
    }
    await capture("wind-sequence");
    renderer.fsr3_enabled = true;
    await draw(4);
    await capture("cloud-fsr");
    // Production opaque + transparent + cloud-aware SSSR and VSM consumers.
    const opaque = new StandardMaterial();
    opaque.diffuse_color.set(0.5, 0.5, 0.5, 1);
    opaque.metallic_factor = 1;
    opaque.roughness_factor = 0.08;
    const ground = Mesh.from(
      new BoxGeometry(6000, 10, 6000),
      opaque,
      [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 800, -2000, 1],
    );
    scene.add(ground);
    renderer.setScreenSpaceReflectionsSettings({ enabled: true });
    await renderer.prepare(scene);
    await draw(3);
    await capture("cloud-sssr");
    // Current prefix hit counts are actual GPU producer output, not CPU demand guesses.
    const state = [...renderer.viewStates.values()].find((s) => s.clouds.products);
    const products = state.clouds.products;
    const pages = renderer.device.createBuffer({
      size: products.table.size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    let e = renderer.device.createCommandEncoder();
    e.copyBufferToBuffer(products.table, 0, pages, 0, pages.size);
    renderer.device.queue.submit([e.finish()]);
    await pages.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(pages.getMappedRange());
    const hits = [...words.slice(0, -1)].filter((v) => v < products.prefix.size / 512).length;
    const allocationCount = words[words.length - 1];
    pages.unmap();
    pages.destroy();
    samples.push({ prefixHits: hits, prefixAllocations: allocationCount, prefixBytes: products.prefix.size });
    assert.ok(hits > 0, "real transparent bounds request prefix rays");
    // Abort after actual cloud/transparent writes, then retry without advancing frame.
    const original = state.transparency.encode;
    state.transparency.encode = function (command, frame) {
      original.call(this, command, frame);
      throw new Error("M3 injected abort");
    };
    const count = renderer.frame_count;
    let failure;
    try {
      renderer.render(view);
    } catch (error) {
      failure = error;
    }
    state.transparency.encode = original;
    assert.ok(failure && /M3 injected abort/.test(failure.message));
    assert.equal(renderer.frame_count, count);
    await draw();
    view.invalidateHistory();
    camera.position.set(0, 2500, 0);
    camera.lookAt({ x: 0, y: 3000, z: -3000 });
    camera.update();
    await draw();
    await capture("inside-cloud-cut");
    view.configure({ renderScale: 0.75 });
    await draw(3);
    await capture("cloud-upscale");
    const camera2 = new PerspectiveCamera({ aspect: width / height });
    camera2.position.set(1500, 6000, 0);
    camera2.lookAt({ x: 1500, y: 6500, z: -3000 });
    camera2.update();
    const target2 = renderer.device.createTexture({
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const second = renderer.createView({
      scene,
      camera: camera2,
      target: target2,
      fixedExposure: 8,
      temporal: true,
    });
    const end = renderer.frame_count + 2;
    while (renderer.frame_count < end) {
      renderer.render([view, second]);
      await new Promise((r) => setTimeout(r, 5));
    }
    await renderer.device.queue.onSubmittedWorkDone();
    assert.deepEqual(errors, []);
    second.dispose();
    target2.destroy();
    view.configure({ renderScale: 1 });
    await draw();
    camera.position.set(0, 1000, 0);
    camera.lookAt({ x: 0, y: 2000, z: -3000 });
    camera.update();
    view.invalidateHistory();
    await draw();
    box.setLocalMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 3000, -6000, 1]);
    await draw();
    await capture("transparent-in-cloud");
    box.setLocalMatrix([20, 0, 0, 0, 0, 20, 0, 0, 0, 0, 1, 0, 0, 3000, -6000, 1]);
    await draw();
    renderer.devtoolsPort.control.mode("live");
    scene.physical_environment.weather.configure({ prefixBudgetBytes: 512 });
    await draw(8);
    const constrained = state.clouds.products;
    const buffer = renderer.device.createBuffer({
      size: constrained.table.size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    e = renderer.device.createCommandEncoder();
    e.copyBufferToBuffer(constrained.table, 0, buffer, 0, buffer.size);
    renderer.device.queue.submit([e.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const constrainedWords = new Uint32Array(buffer.getMappedRange());
    const constrainedHits = [...constrainedWords.slice(0, -1)].filter((v) => v === 0).length;
    samples.push({
      prefixStress: {
        pages: 1,
        hits: constrainedHits,
        requested: constrainedWords[constrainedWords.length - 1],
      },
    });
    assert.ok(constrainedWords[constrainedWords.length - 1] > 1, "real prefix overflow");
    buffer.unmap();
    buffer.destroy();
    const { readDevToolsFrames } = await import("../../.test-dist/devtools/FrameQueries.js");
    samples.push({
      timings: readDevToolsFrames(renderer.devtools, 16).flatMap((f) =>
        f.timings
          .filter((t) => t.status === "available" && [136, 164, 288, 291, 287, 256, 257, 258, 259, 260, 261, 262, 263].includes(t.scopeId))
          .map((t) => ({ scope: t.scopeId, ms: t.durationMs })),
      ),
    });
    renderer.devtoolsPort.control.mode("off");
    samples.push({
      cloudView: state.clouds.evidence,
      solar: [...renderer.worldStates.values()].map((world) => world.physical?.clouds.evidence),
    });
    // Same production full-screen cloud/transparent input, fixed clock and
    // camera. Change only complete-page capacity; all misses remain full queries.
    const cacheCosts=[];
    renderer.devtoolsPort.control.mode("live");
    for(const [name,budget] of [["all-hit",128*96*512],["half-hit",5169*512],["all-miss-except-one",512]]) {
      const before=new Set(readDevToolsFrames(renderer.devtools,256).map(f=>JSON.stringify(f.key)));
      scene.physical_environment.weather.configure({prefixBudgetBytes:budget});
      await draw(10);
      const costs=readDevToolsFrames(renderer.devtools,256).filter(f=>!before.has(JSON.stringify(f.key))).flatMap(f=>
        f.timings.filter(t=>t.status==="available"&&[287,291,164,256,257,258,259,260,261,262,263].includes(t.scopeId)).map(t=>({scope:t.scopeId,ms:t.durationMs})));
      cacheCosts.push({name,budget,costs});
      await capture(`prefix-${name}`);
    }
    samples.push({cacheCosts});
    renderer.devtoolsPort.control.mode("off");

    renderer.devtoolsPort.control.mode("live");
    for (const [name, direction] of [
      ["sunset", [0.995, 0.1, 0]],
      ["night", [0.8, -0.6, 0]],
    ]) {
      const length = Math.hypot(...direction);
      scene.physical_environment.setSun(
        direction.map((v) => v / length),
        [1.474, 1.8504, 1.91198],
      );
      await draw();
      await capture(name);
    }
    await draw(6);
    samples.push({
      updateTimings: readDevToolsFrames(renderer.devtools, 16).flatMap((f) =>
        f.timings
          .filter((t) => t.status === "available" && [136, 288].includes(t.scopeId))
          .map((t) => ({ scope: t.scopeId, ms: t.durationMs })),
      ),
    });
    renderer.devtoolsPort.control.mode("off");
    renderer.setSurfelGiSettings({
      enabled: true,
      capacity: 64,
      cascades: 1,
      baseSamples: 1,
      diagnostics: true,
    });
    await renderer.prepare(scene);
    await draw(3);
    await capture("cloud-optional-gi");
    renderer.setSurfelGiSettings({ enabled: false });
    await draw();
    scene.physical_environment.setSun([0.39036003, 0.8922514, 0.22306285], [1.474, 1.8504, 1.91198]);
    scene.physical_environment.source = "none";
    await draw();
    await capture("cloud-none-source");
    scene.physical_environment.source = "physical";
    scene.physical_environment.weather.configure({ enabled: false });
    await draw();
    await capture("cloud-disabled");
    return {
      errors,
      images,
      samples,
      frames: renderer.frame_count,
      stages: renderer.mainFrameGraphEvidence().program.stages,
    };
  } finally {
    await renderer.device.queue.onSubmittedWorkDone();
    target?.destroy();
    renderer.destroy();
  }
}
