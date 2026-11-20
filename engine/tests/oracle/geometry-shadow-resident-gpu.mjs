import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { VIEW_GEOMETRY_CONTROL_BYTES } from "../../.test-dist/gpu/ViewGeometryAbi.js";
import { fixtureTexture, evaluationImageKernels, releaseFixtureTexture } from "./texture-fixture.mjs";

/** Independent light-view caster selection through the actual VSM/Surface chain.
 * Controls change authored cast/alpha semantics; no replaced work queue, raster
 * shader or production algorithm is installed by the oracle. */
export async function runGeometryShadowViewGpuOracle() {
  const width = 384, height = 224, retained = [], errors = [];
  const renderer = new Renderer({ imageTextureKernels: await evaluationImageKernels(),
    autoExposure: false, fixedExposure: 1,
    ambientOcclusion: { enabled: false }, screenSpaceReflections: { enabled: false }, globalIllumination: { enabled: false } });
  const scene = new Scene(), camera = new PerspectiveCamera();
  const geometry = new BoxGeometry(1, 1, 1);
  const receiverMaterial = new StandardMaterial(), casterMaterial = new StandardMaterial();
  casterMaterial.transparency_mode = TransparencyMode.AlphaTested;
  const texture = await fixtureTexture("base-color-srgb", Array.from({ length: 5 }, (_, level) => {
    const size = 16 >> level, payload = new Uint8Array(size * size * 4);
    for (let i = 0; i < payload.length; i += 4) payload.set([255, 255, 255, 102], i);
    return { level, logicalWidth: size, logicalHeight: size, physicalWidth: size, physicalHeight: size, payload };
  }), true);
  casterMaterial.texture_albedo = texture;
  casterMaterial.alpha_cutoff = 0.2;
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const receiverMatrix = [...identity], casterMatrix = [...identity];
  receiverMatrix[0] = 6; receiverMatrix[5] = 6; receiverMatrix[10] = 0.1;
  casterMatrix[13] = 5; casterMatrix[14] = 3;
  const receiver = Mesh.from(geometry, receiverMaterial, receiverMatrix);
  const caster = Mesh.from(geometry, casterMaterial, casterMatrix);
  receiver.castShadow = false;
  caster.receiveShadow = false;
  scene.add(receiver, caster);
  scene.physical_environment.setSun([0, 5 / Math.hypot(5, 3), 3 / Math.hypot(5, 3)], [8, 8, 8]);
  scene.physical_environment.setSkyLuminanceScale(0);
  camera.aspect = width / height; camera.far = 64;
  camera.position.set(0, 0, 8); camera.lookAt({ x: 0, y: 0, z: 0 }); camera.update();
  let frame, prepared, capture, abort = false;
  try {
    await renderer.initialize(); renderer.resize(width, height);
    renderer.fsr3_enabled = false; renderer.bloom_enabled = false; renderer.temporal_jitter_enabled = false;
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    const visibility = renderer._visibilityFeature, prepare = visibility.prepare.bind(visibility);
    visibility.prepare = (...args) => { prepared = prepare(...args); return prepared; };
    const surface = renderer._defaultViewState.surface, prepareFrame = surface.prepareFrameNow.bind(surface);
    surface.prepareFrameNow = (value, ...args) => { frame = value; return prepareFrame(value, ...args); };
    const encode = surface.encode.bind(surface);
    surface.encode = (encoder) => {
      encode(encoder);
      if (abort) throw new Error("injected resident shadow abort");
      if (!capture || capture.read) return;
      const read = (size) => {
        const result = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        retained.push(result); return result;
      };
      const main = read(prepared.execution.refs.size);
      const shadow = read(prepared.shadowGeometry.execution.refs.size);
      const status = read(64), hdr = read(width * height * 8), keys = read(width * height * 8);
      encoder.copyBufferToBuffer(prepared.execution.refs, 0, main, 0, main.size);
      encoder.copyBufferToBuffer(prepared.shadowGeometry.execution.refs, 0, shadow, 0, shadow.size);
      encoder.copyBufferToBuffer(renderer._vsm.rasterStatus, 0, status, 0, 64);
      encoder.copyTextureToBuffer({ texture: frame.output ?? surface.hdr }, { buffer: hdr, bytesPerRow: width * 8 }, [width, height]);
      encoder.copyTextureToBuffer({ texture: frame.visibility }, { buffer: keys, bytesPerRow: width * 8 }, [width, height]);
      capture.read = { main, shadow, status, hdr, keys };
    };
    await renderer.prepare(scene);
    const inspect = async (name) => {
      capture = {};
      const began = performance.now();
      while (!capture.read && performance.now() - began < 60000) {
        renderer.render(scene, camera);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(capture.read, `${name} must submit`);
      await device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
      const reads = capture.read;
      await Promise.all(Object.values(reads).map((buffer) => buffer.mapAsync(GPUMapMode.READ)));
      const data = Object.fromEntries(Object.entries(reads).map(([key, buffer]) => [key, buffer.getMappedRange().slice(0)]));
      Object.values(reads).forEach((buffer) => buffer.unmap());
      capture = undefined;
      const selected = (bytes) => {
        const words = new Uint32Array(bytes);
        assert.equal(words[1], 0, `${name}: complete cut`);
        return [...new Set(Array.from({ length: words[0] }, (_, i) => words[VIEW_GEOMETRY_CONTROL_BYTES / 4 + i * 2]))].sort();
      };
      const status = new Uint32Array(data.status);
      assert.equal(status[0], 0, `${name}: VSM raster failure`);
      assert.equal(status[1], status[2], `${name}: all source chunks consumed`);
      const pixels = new Uint16Array(data.hdr);
      let radiance = 0;
      for (let y = height / 2 - 6; y < height / 2 + 6; y++) {
        for (let x = width / 2 - 6; x < width / 2 + 6; x++) {
          const value = decodeFloat16(pixels[(y * width + x) * 4]);
          assert.ok(Number.isFinite(value) && value >= 0); radiance += value / 144;
        }
      }
      const keys = new Uint32Array(data.keys), visibleInstances = new Set();
      for (let i = 0; i < keys.length; i += 2) {
        if (keys[i] !== 0xffffffff) visibleInstances.add(keys[i]);
      }
      assert.equal(new Uint32Array(data.main)[1], 0);
      return { name, main: [...visibleInstances].sort(), shadow: selected(data.shadow), radiance, status: Array.from(status) };
    };
    const forceDirty = () => { renderer.shadowVisibilityEnabled = false; renderer.shadowVisibilityEnabled = true; };
    const samples = [];
    samples.push(await inspect("initial"));
    const blocked = await inspect("off-camera-caster"); samples.push(blocked);
    const slots = renderer.graphics.gpu_scene.domain(renderer.graphics.render_world.runtime(scene).instanceHandle).physicalSlots;
    assert.deepEqual(blocked.main, [slots[0]], "caster must really be outside the camera");
    assert.deepEqual(blocked.shadow, [slots[1]], "independent light view must retain the caster");
    casterMaterial.alpha_cutoff = 0.8; forceDirty();
    const discarded = await inspect("alpha-discard"); samples.push(discarded);
    assert.ok(discarded.radiance > blocked.radiance * 1.2, JSON.stringify(samples));
    casterMaterial.alpha_cutoff = 0.2; forceDirty();
    abort = true;
    const history = renderer._defaultViewState.temporal.histories.state("identity").readIndex;
    let failure;
    for (let i = 0; i < 200 && !failure; i++) {
      try { renderer.render(scene, camera); } catch (error) { failure = error; }
      if (!failure) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(failure?.message.includes("injected resident shadow abort"));
    assert.equal(renderer._defaultViewState.temporal.histories.state("identity").readIndex, history);
    abort = false;
    const retry = await inspect("abort-retry"); samples.push(retry);
    assert.ok(retry.radiance < discarded.radiance * 0.8, JSON.stringify(samples));
    await renderer.releaseScene(scene);
    return { verdict: "passed", samples, offCameraCaster: true, nativeAlpha: true, abortRetry: true };
  } finally {
    renderer.destroy();
    retained.forEach((resource) => resource.destroy());
    releaseFixtureTexture(texture);
  }
}
