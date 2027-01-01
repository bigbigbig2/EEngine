import { readDevToolsFrames } from "../../.test-dist/devtools/FrameQueries.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import {
  evaluationImageKernels,
  fixtureImageSource,
  fixtureTexture,
  releaseFixtureTexture,
} from "./texture-fixture.mjs";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";

export async function runTransparencyM2RendererGpu() {
  const canvas = new OffscreenCanvas(96, 64);
  const renderer = new Renderer({
    enableVsm: true,
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    virtualTextures: { promoteSmallVirtualTextures: false },
    imageTextureKernels: await evaluationImageKernels(),
  });
  const scene = new Scene();
  scene.physical_environment.setSource("none");
  scene.physical_environment.setSolarEnabled(false);
  let material = new StandardMaterial();
  material.is_unlit = true;
  material.transparency_mode = 2;
  material.transparency_order = "oit";
  material.draw_side = 1;
  material.diffuse_color.set(1, 0.1, 0.05, 0.5);
  const box = Mesh.from(new BoxGeometry(), material);
  scene.add(box);
  const errors = [],
    images = [],
    fixtureTextures = [];
  let vtFixture;
  const summaries = [];
  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.resize(96, 64);
    renderer.bloom_enabled = false;
    const target = renderer.device.createTexture({
      size: [96, 64],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const camera = new PerspectiveCamera();
    camera.position.set(0, 0, 3);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: true });
    const draw = async (count = 2) => {
      const finish = renderer.frame_count + count,
        deadline = performance.now() + 60000;
      while (renderer.frame_count < finish) {
        if (performance.now() > deadline) throw new Error("M2 frame readiness timeout");
        renderer.render(view);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };
    await renderer.prepare(scene);
    await draw(3);
    const graph = renderer.mainFrameGraphEvidence();
    assert.ok(graph.dump.passes.some(p=>!p.culled && p.name === "Transparency/native layered OIT"));
    assert.ok(graph.dump.passes.some(p=>!p.culled && /Environment/.test(p.name)));
    const row = 512;
    const buffer = renderer.device.createBuffer({
      size: row * 64,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = renderer.device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: target }, { buffer, bytesPerRow: row }, [96, 64]);
    renderer.device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(buffer.getMappedRange());
    const packed = new Uint8ClampedArray(96 * 64 * 4);
    for (let y = 0; y < 64; y++) packed.set(bytes.subarray(y * row, y * row + 96 * 4), y * 96 * 4);
    const preview = new OffscreenCanvas(96, 64);
    preview.getContext("2d").putImageData(new ImageData(packed, 96, 64), 0, 0);
    const png = new Uint8Array(await (await preview.convertToBlob({ type: "image/png" })).arrayBuffer());
    images.push({ name: "native-transparent-box", png: btoa(String.fromCharCode(...png)) });
    const center = [...bytes.slice(32 * row + 48 * 4, 32 * row + 48 * 4 + 4)];
    assert.ok(center[0] > 20, `transparent-only native renderer center ${center}`);
    buffer.unmap();
    buffer.destroy();
    material.is_unlit = false;
    const light = new PointLight();
    light.position.set(0, 0, 1);
    light.distance = 3;
    light.intensity = 10;
    scene.add(light);
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    await renderer.prepare(scene);
    await draw(3);
    // Isolate real transparent local lighting from emission/IBL/solar; compare
    // sparse union against the same production consumer's complete DIRECT list.
    scene.physical_environment.setSource("none");
    scene.physical_environment.setSolarEnabled(false);
    renderer.fsr3_enabled = false;
    await draw(2);
    const litOwner = [...renderer.viewStates.values()].find(
      (owner) => owner.transparency.state && owner.localLights,
    );
    const originalPrepare = litOwner.localLights.prepare;
    const readLight = async (mode) => {
      const outputs = [];
      litOwner.localLights.prepare = function (request) {
        return originalPrepare.call(this, { ...request, taskBudget: mode === 1 ? 1 : undefined });
      };
      const encode = litOwner.transparency.encode;
      litOwner.transparency.encode = function (command, frame) {
        encode.call(this, command, frame);
        const buffer = renderer.device.createBuffer({
          size: 256,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        command.gpu_encoder.copyTextureToBuffer(
          { texture: frame.nearColor, origin: [48, 32] },
          { buffer, bytesPerRow: 256 },
          [1, 1],
        );
        outputs.push(buffer);
      };
      await draw(2);
      litOwner.transparency.encode = encode;
      let result;
      for (const buffer of outputs) {
        await buffer.mapAsync(GPUMapMode.READ);
        result = [...new Uint16Array(buffer.getMappedRange(), 0, 4)].map(decodeFloat16);
        buffer.unmap();
        buffer.destroy();
      }
      return result;
    };
    const sparseLight = await readLight(2),
      directLight = await readLight(1);
    litOwner.localLights.prepare = originalPrepare;
    assert.ok(sparseLight[0] > 0, "transparent-only near point light contributes");
    sparseLight.forEach((value, i) =>
      assert.ok(Math.abs(value - directLight[i]) < 1e-5, `sparse vs DIRECT ${i}`),
    );
    summaries.push({ sparseLight, directLight });
    renderer.fsr3_enabled = true;
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    await draw(2);
    // Effective solar shadow consumption: an off-camera opaque caster lies
    // between transparent box and sun. Compare the same native forward shader
    // with VSM enabled/disabled, keeping sparse local-light work unchanged.
    renderer.fsr3_enabled = false;
    light.intensity = 0;
    scene.physical_environment.skyLuminanceScale = 0;
    scene.physical_environment.setSun([0, Math.SQRT1_2, Math.SQRT1_2], [1, 1, 1]);
    const blockerMaterial = new StandardMaterial();
    blockerMaterial.is_unlit = true;
    const blocker = Mesh.from(
      new BoxGeometry(3, 0.2, 3),
      blockerMaterial,
      [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1.2, 1.7, 1],
    );
    scene.add(blocker);
    await renderer.prepare(scene);
    await draw(6);
    const sampleShadow = async (enabled) => {
      renderer.shadowVisibilityEnabled = enabled;
      const outputs = [];
      const state = [...renderer.viewStates.values()].find((owner) => owner.transparency.state);
      const encode = state.transparency.encode;
      state.transparency.encode = function (command, frame) {
        encode.call(this, command, frame);
        const read = renderer.device.createBuffer({
          size: 256,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        command.gpu_encoder.copyTextureToBuffer(
          { texture: frame.nearColor, origin: [48, 32] },
          { buffer: read, bytesPerRow: 256 },
          [1, 1],
        );
        outputs.push(read);
      };
      await draw(4);
      state.transparency.encode = encode;
      let value;
      for (const read of outputs) {
        await read.mapAsync(GPUMapMode.READ);
        value = [...new Uint16Array(read.getMappedRange(), 0, 4)].map(decodeFloat16);
        read.unmap();
        read.destroy();
      }
      return value;
    };
    const shadowed = await sampleShadow(true),
      unshadowed = await sampleShadow(false);
    assert.ok(
      shadowed[0] < unshadowed[0] * 0.9,
      `transparent VSM must occlude physical sun: ${shadowed} vs ${unshadowed}`,
    );
    summaries.push({ shadowed, unshadowed });
    scene.remove(blocker);
    light.intensity = 10;
    scene.physical_environment.skyLuminanceScale = 1;
    renderer.shadowVisibilityEnabled = true;
    renderer.fsr3_enabled = true;
    await renderer.prepare(scene);
    await draw(2);
    const replacement = () => {
      const next = new StandardMaterial();
      next.diffuse_color.set(1, 0.1, 0.05, 0.5);
      next.draw_side = 1;
      next.transparency_mode = 2;
      next.transparency_order = "oit";
      next.clearcoat_factor = 0.8;
      next.clearcoat_roughness_factor = 0.2;
      return next;
    };
    material = replacement();
    box.material = material;
    material.clearcoat_factor = 0.8;
    material.clearcoat_roughness_factor = 0.2;
    const mips = [];
    for (let size = 8; ; size = Math.max(1, size / 2)) {
      const rgba = new Uint8Array(size * size * 4);
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++)
          rgba.set([x < size / 2 ? 255 : 32, 96, 48, x < size / 2 ? 192 : 64], (y * size + x) * 4);
      mips.push({
        level: mips.length,
        logicalWidth: size,
        logicalHeight: size,
        physicalWidth: size,
        physicalHeight: size,
        payload: rgba,
      });
      if (size === 1) break;
    }
    const albedo = await fixtureTexture("base-color-srgb", mips, true);
    fixtureTextures.push(albedo);
    material.texture_albedo = albedo;
    const normalMips = mips.map((mip) => ({
      ...mip,
      payload: Uint8Array.from({ length: mip.payload.length }, (_, i) => [144, 128, 253, 255][i % 4]),
    }));
    const normal = await fixtureTexture("normal-linear", normalMips);
    fixtureTextures.push(normal);
    material.texture_normal = normal;
    material.texture_clearcoat_normal = normal;
    await renderer.prepare(scene);
    await draw(3);
    summaries.push("native albedo alpha + normal-moment + coat");
    // Large logical image with protected tail: real fragment VT wanted/used,
    // owner finalization follows the transparent writer in the compiled graph.
    const inputs = [];
    for (let size = 256; ; size = Math.max(1, size / 2)) {
      const rgba = new Uint8Array(size * size * 4);
      for (let i = 0; i < rgba.length; i += 4)
        rgba.set([(i / 4) % size < size / 2 ? 160 : 80, 96, 32, 128], i);
      inputs.push({ width: size, height: size, rgba });
      if (size === 1) break;
    }
    vtFixture = await fixtureImageSource("color-rgba", inputs, { virtual: true, exactAlpha: true });
    const vt = Texture.fromImageSource(vtFixture.source);
    material = replacement();
    material.texture_albedo = vt;
    material.texture_normal = normal;
    material.texture_clearcoat_normal = normal;
    box.material = material;
    await renderer.prepare(scene);
    await draw(6);
    const vtGraph = renderer.mainFrameGraphEvidence().dump;
    const active = vtGraph.passes.filter((p) => !p.culled).map((p) => p.name);
    assert.ok(
      active.indexOf("VT/feedback finalize and delayed readback") >
        active.indexOf("Transparency/native layered OIT"),
    );
    summaries.push("virtual-texture native fragment feedback");
    material = replacement();
    material.transparency_mode = 1;
    box.material = material;
    await renderer.prepare(scene);
    await draw();
    assert.ok(!renderer.mainFrameGraphEvidence().dump.passes.some(p=>!p.culled && p.name === "Transparency/native layered OIT"));
    material.transparency_mode = 2;
    await renderer.prepare(scene);
    await draw();
    assert.ok(renderer.mainFrameGraphEvidence().dump.passes.some(p=>!p.culled && p.name === "Transparency/native layered OIT"));
    // Default screen effects must stay off with only transparent receivers.
    renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    renderer.setAmbientOcclusionSettings({ enabled: true });
    await draw(2);
    assert.ok(!renderer.mainFrameGraphEvidence().dump.passes.some(p=>!p.culled && /^XeGTAO\//.test(p.name)));
    renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    renderer.setAmbientOcclusionSettings({ enabled: false });
    // Single layer with known alpha; inspect real attachments at the encoder
    // boundary before transient pool reuse. No production hook or alternate shader.
    scene.remove(...scene.instances.nodes.filter((child) => child.isMesh));
    const triangle = new Geometry({
      sourceId: "m2-single-triangle",
      indices: [0, 1, 2],
      attributes: [
        { semantic: "position", componentCount: 3, data: new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]) },
        { semantic: "normal", componentCount: 3, data: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]) },
        { semantic: "uv0", componentCount: 2, data: new Float32Array([0, 0, 1, 0, 0.5, 1]) },
      ],
    });
    const single = new StandardMaterial();
    single.is_unlit = true;
    single.transparency_mode = 2;
    single.transparency_order = "oit";
    single.diffuse_color.set(0.8, 0.2, 0.1, 0.25);
    const singleMesh = Mesh.from(triangle, single);
    scene.add(singleMesh);
    await renderer.prepare(scene);
    await draw(2);
    const samples = [];
    const owners = [...renderer.viewStates.values()].filter((s) => s.transparency.state);
    const originals = owners.map((owner) => owner.transparency.encode);
    for (const owner of owners) {
      const encode = owner.transparency.encode;
      owner.transparency.encode = function (command, frame) {
        encode.call(this, command, frame);
        for (const [name, t, bpp] of [
          ["accum", frame.accumulation, 16],
          ["near", frame.nearColor, 8],
          ["reveal", frame.reveal, 4],
          ["depth", frame.depth, 4],
        ]) {
          const depth = name === "depth";
          const buffer = renderer.device.createBuffer({
            size: depth ? 512 * 64 : 256,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          });
          command.gpu_encoder.copyTextureToBuffer(
            { texture: t, origin: depth ? [0, 0] : [48, 32], aspect: depth ? "depth-only" : "all" },
            { buffer, bytesPerRow: depth ? 512 : 256 },
            depth ? [96, 64] : [1, 1],
          );
          samples.push({ name, buffer, bpp, offset: depth ? 32 * 512 + 48 * 4 : 0 });
        }
      };
    }
    await draw(1);
    const numeric = {};
    for (const { name, buffer, bpp, offset } of samples) {
      await buffer.mapAsync(GPUMapMode.READ);
      numeric[name] =
        name === "near"
          ? [...new Uint16Array(buffer.getMappedRange(), offset, 4)].map(decodeFloat16)
          : [...new Float32Array(buffer.getMappedRange(), offset, bpp / 4)];
      buffer.unmap();
      buffer.destroy();
    }
    owners.forEach((owner, i) => (owner.transparency.encode = originals[i]));
    assert.ok(Math.abs(numeric.reveal[0] - 0.75) < 1e-6, `single layer Reveal ${numeric.reveal}`);
    assert.equal(numeric.depth[0], 0, "BLEND never writes opaque depth");
    assert.equal(numeric.accum[3], 0, "single near layer is excluded from weighted tail");
    const source = [0.8, 0.2, 0.1],
      M = [
        [0.627404, 0.329282, 0.0433136],
        [0.069097, 0.91954, 0.0113612],
        [0.0163916, 0.0880132, 0.895595],
      ];
    const expected = M.map((row) => row.reduce((v, c, i) => v + c * source[i], 0));
    expected.forEach((v, i) =>
      assert.ok(
        Math.abs(numeric.near[i] / 0.25 - v) < 0.001,
        "native unlit numeric radiance with FP16 target rounding",
      ),
    );
    summaries.push(numeric);
    const capture = async (label, expectedReveal, expectedDepth) => {
      const copied = [];
      const current = [...renderer.viewStates.values()].filter((owner) => owner.transparency.state);
      const prior = current.map((owner) => owner.transparency.encode);
      current.forEach((owner) => {
        const encode = owner.transparency.encode;
        owner.transparency.encode = function (command, frame) {
          encode.call(this, command, frame);
          const buffer = renderer.device.createBuffer({
            size: 256,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          });
          command.gpu_encoder.copyTextureToBuffer(
            { texture: frame.reveal, origin: [48, 32] },
            { buffer, bytesPerRow: 256 },
            [1, 1],
          );
          copied.push(buffer);
        };
      });
      await draw(1);
      let value;
      for (const buffer of copied) {
        await buffer.mapAsync(GPUMapMode.READ);
        value = new Float32Array(buffer.getMappedRange())[0];
        buffer.unmap();
        buffer.destroy();
      }
      current.forEach((owner, i) => (owner.transparency.encode = prior[i]));
      assert.ok(Math.abs(value - expectedReveal) < 1e-6, `${label} ${value}`);
      summaries.push({ label, reveal: value });
    };
    single.diffuse_color.a = 0;
    await draw(2);
    await capture("alpha zero", 1);
    single.diffuse_color.a = 1;
    await draw(2);
    const alphaOneRuntime = renderer._graphics.render_world.runtime(scene);
    assert.equal(alphaOneRuntime.nativeMaterials.publication.transparentRoutes.length, 0);
    assert.equal(alphaOneRuntime.nativeMaterials.publication.bins.length, 1);
    const alphaOneOwner = [...renderer.viewStates.values()].find((owner) => !owner.stopped);
    assert.equal(alphaOneOwner.transparency.state, null, "proven alpha-one retires OIT scratch");
    const alphaOneDepth = renderer.device.createBuffer({
      size: 512 * 64,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const alphaOneCopy = renderer.device.createCommandEncoder();
    alphaOneCopy.copyTextureToBuffer(
      { texture: alphaOneOwner.targets.depthCurrent.gpu_texture, aspect: "depth-only" },
      { buffer: alphaOneDepth, bytesPerRow: 512 },
      [96, 64]
    );
    renderer.device.queue.submit([alphaOneCopy.finish()]);
    await alphaOneDepth.mapAsync(GPUMapMode.READ);
    const alphaOneZ = new Float32Array(alphaOneDepth.getMappedRange())[32 * 128 + 48];
    assert.ok(alphaOneZ > 0, "alpha-one material reaches the real opaque depth path");
    alphaOneDepth.unmap();
    alphaOneDepth.destroy();
    summaries.push({ label: "alpha one uses proven opaque coverage", depth: alphaOneZ });
    single.diffuse_color.a = 0.25;
    await draw(2);
    const opaque = new StandardMaterial();
    opaque.is_unlit = true;
    opaque.diffuse_color.set(0.1, 0.2, 0.8, 1);
    const front = Mesh.from(triangle, opaque, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0.5, 1]);
    scene.add(front);
    await renderer.prepare(scene);
    await draw(2);
    await capture("opaque in front rejects transparent", 1);
    front.setLocalMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -0.5, 1]);
    await draw(2);
    await capture("opaque behind preserves transparent", 0.75);
    const runtime = renderer._graphics.render_world.runtime(scene);
    assert.equal(
      runtime.nativeMaterials.publication.bins.length,
      1,
      "mixed opaque/BLEND keeps one dense opaque bin",
    );
    single.draw_side = 1;
    singleMesh.setLocalMatrix([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    await renderer.prepare(scene);
    await draw(2);
    await capture("mirrored double-sided", 0.75);
    singleMesh.setLocalMatrix([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    camera.position.set(0, 0, -3);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    scene.remove(front);
    await renderer.prepare(scene);
    await draw(2);
    await capture("double-sided backside", 0.75);
    camera.position.set(0, 0, 3);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    scene.add(front);
    await renderer.prepare(scene);
    await draw(2);
    renderer.devtoolsPort.control.mode("live");
    await draw(8);
    const diagnosticFrames = readDevToolsFrames(renderer.devtools, 16);
    const costs = diagnosticFrames.flatMap((frame) =>
      frame.timings
        .filter((t) => t.status === "available" && [187, 286, 287, 164].includes(t.scopeId))
        .map((t) => ({ scope: t.scopeId, ms: t.durationMs })),
    );
    summaries.push({
      diagnosticCosts: costs,
      scope: "96x64 local functional input; no frame-performance claim",
    });
    renderer.devtoolsPort.control.mode("off");
    // Abort after transparent encoding, retry reuses immutable publication and
    // does not advance frame/history. No queue submit is introduced by owner.
    const owner = [...renderer.viewStates.values()].find((owner) => owner.transparency.state);
    const encode = owner.transparency.encode,
      before = renderer.frame_count;
    owner.transparency.encode = function (command, frame) {
      encode.call(this, command, frame);
      throw new Error("M2 injected abort");
    };
    let aborted;
    try {
      renderer.render(view);
    } catch (error) {
      aborted = error;
    }
    assert.ok(aborted && /M2 injected abort/.test(aborted.message));
    assert.equal(renderer.frame_count, before);
    owner.transparency.encode = encode;
    await draw(2);
    summaries.push("abort/retry");
    renderer.fsr3_enabled = false;
    await draw(2);
    await capture("bypass opaque behind", 0.75);
    const resized = renderer.device.createTexture({
      size: [112, 80],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    view.configure({ target: resized });
    await draw(2);
    summaries.push("resize");
    single.transparency_mode = 0;
    await renderer.prepare(scene);
    await draw(2);
    assert.equal(owner.transparency.state, null, "no-BLEND retires view scratch");
    assert.ok(
      !renderer
        .mainFrameGraphEvidence()
        .dump.resources.some((resource) => /Transparency\/FP32/.test(resource.name)),
    );
    summaries.push("no-BLEND no OIT allocation");
    resized.destroy();
    target.destroy();
    return {
      center,
      errors,
      summaries,
      images,
      stages: graph.dump.passes.filter(p=>!p.culled).map(p=>p.name),
      checks: ["transparent-only", "FSR", "lit physical", "BLEND-MASK-BLEND"],
    };
  } finally {
    await renderer.device.queue.onSubmittedWorkDone();
    renderer.destroy();
    fixtureTextures.forEach(releaseFixtureTexture);
    if (vtFixture) {
      vtFixture.source.close();
      vtFixture.preparation.dispose();
    }
  }
}
