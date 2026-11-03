import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { compareProductionResolve } from "./reference/surfel-production-image.mjs";
import { SurfelGiScreen } from "../../.test-dist/render/gi/surfel/SurfelGiScreen.js";
import { replaySurfelIntegrate } from "./reference/surfel-integrate-replay.mjs";

/** First complete Surfel GI production closure, not a performance comparison.
 * Uses the complete existing Cornell release with Physical Sun/environment;
 * its old PointLight is not introduced into the new diffuse GI profile. */
export async function runSurfelGiIntegrateReplayGpu() {
  return runSurfelGiRendererGpu(undefined, true);
}

export async function runSurfelGiRendererGpu(_device, replay = false) {
  const width = 320,
    height = 181;
  const canvas = new OffscreenCanvas(width, height);
  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1,
    enableVsm: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    surfelGi: { enabled: true, capacity: 4096, diagnostics: true }
  });
  const scene = new Scene(),
    camera = new PerspectiveCamera(),
    errors = [];
  const originalResolve = SurfelGiScreen.prototype.resolve;
  SurfelGiScreen.prototype.resolve = function (command, input) {
    this.oracleGeometry = this.geometryGroup(input);
    return originalResolve.call(this, command, input);
  };
  let source;
  const active = [];
  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    renderer.resize(width, height);
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.bloom_enabled = false;
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.devtools.setMode("off");
    const info = await (await fetch("/.local/assets/scgi-cornell-box/scene-info.json")).json();
    source = await loadAssetRelease(
      new URL("/.local/assets/scgi-cornell-box/release.json", location.href).href
    );
    for await (const cell of source.cells()) {
      await source.activateCell(cell, scene);
      active.push(cell.key);
    }
    camera.aspect = width / height;
    camera.fovDegrees = info.camera.fovDegrees;
    camera.near = info.camera.near;
    camera.far = info.camera.far;
    camera.position.set(...info.camera.position);
    camera.lookAt({ x: info.camera.target[0], y: info.camera.target[1], z: info.camera.target[2] });
    camera.update();
    const sun = [0.2, 0.8, 0.56],
      sunLength = Math.hypot(...sun);
    scene.physical_environment.setSun(
      sun.map((value) => value / sunLength),
      [1.474, 1.8504, 1.91198]
    );
    await renderer.prepare(scene);
    const draw = async (frames) => {
      const target = renderer.frame_count + frames,
        deadline = performance.now() + 120000;
      while (renderer.frame_count < target) {
        if (performance.now() > deadline) throw new Error("Surfel GI Cornell preparation/render deadline");
        const before = renderer.frame_count;
        renderer.render(scene, camera, 0);
        if (renderer.deviceLost) throw new Error("Surfel GI Cornell device lost");
        if (renderer.frame_count === before) await new Promise((resolve) => setTimeout(resolve, 4));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };
    await draw(40);
    const world = renderer.worldStates.get(scene),
      gi = world.surfelGi;
    assert.ok(gi && gi.views.size === 1, "one Surfel owner per View, no SCGI owner");
    const state = [...gi.views.values()][0];
    const controls = renderer.device.createBuffer({
      size: 256,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    const row = Math.ceil((width * 8) / 256) * 256;
    const pixels = renderer.device.createBuffer({
      size: row * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    try {
      const encoder = renderer.device.createCommandEncoder();
      encoder.copyBufferToBuffer(state.pool.control, 0, controls, 0, 256);
      encoder.copyTextureToBuffer({ texture: state.screen.diffuse }, { buffer: pixels, bytesPerRow: row }, [
        width,
        height
      ]);
      renderer.device.queue.submit([encoder.finish()]);
      await controls.mapAsync(GPUMapMode.READ);
      const counters = Array.from(new Uint32Array(controls.getMappedRange()));
      controls.unmap();
      assert.ok(counters[1] > 0 && counters[1] <= 4096, "real scene creates bounded persistent surfels");
      assert.equal(counters[8], 0, "no pool/grid/range faults");
      await pixels.mapAsync(GPUMapMode.READ);
      const words = new Uint16Array(pixels.getMappedRange());
      let illuminated = 0,
        sum = 0,
        maximum = 0;
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const at = (y * row) / 2 + x * 4;
          const color = [0, 1, 2].map((c) => decodeFloat16(words[at + c]));
          assert.ok(color.every(Number.isFinite), "finite full-rate indirect texture");
          const energy = color.reduce((a, b) => a + b, 0);
          if (energy > 1e-5) illuminated++;
          sum += energy;
          maximum = Math.max(maximum, ...color);
        }
      pixels.unmap();
      assert.ok(illuminated > 0 && sum > 0, "actual integration -> full-res resolve is not black");
      const result = {
        pinnedResolveImage: await compareProductionResolve(renderer.device, state),
        width,
        height,
        frames: renderer.frame_count,
        active: counters[1],
        giRays: counters[20],
        probeRays: counters[21],
        sunRays: counters[22],
        failedCohorts: counters[25],
        illuminated,
        sum,
        maximum,
        errors
      };
      if (replay) {
        result.integrateReplay = await replaySurfelIntegrate(renderer.device, world);
        return result;
      }
      const diagnostic = renderer.readSurfelGiDiagnostics(scene);
      await draw(1);
      await diagnostic;
      assert.ok(
        renderer.surfelGiEvidence(scene).diagnostics[0].active > 0,
        "diagnostic copy uses the ordinary frame submit"
      );
      for (const debug of [
        "variance",
        "guiding",
        "radial-depth",
        "resolve-count",
        "guiding-atlas",
        "radial-atlas"
      ]) {
        renderer.setSurfelGiSettings({ debug });
        await draw(1);
      }
      renderer.setSurfelGiSettings({ debug: "off" });
      const resizedPool = [...gi.views.values()][0].pool;
      renderer.resize(333, 187);
      camera.aspect = 333 / 187;
      camera.update();
      await draw(2);
      assert.equal(
        [...gi.views.values()][0].pool,
        resizedPool,
        "odd resize keeps the persistent world cache"
      );
      const placement = scene.sources[0],
        snapshot = placement.snapshot();
      const moved = Float32Array.from(snapshot.transforms);
      moved[12] += 0.5;
      placement.setTransforms(new Float64Array([snapshot.ids[0]]), moved.slice(0, 16));
      await draw(2);
      const movedDiagnostic = renderer.readSurfelGiDiagnostics(scene);
      await draw(1);
      await movedDiagnostic;
      assert.equal(
        renderer.surfelGiEvidence(scene).diagnostics[0].fault,
        0,
        "rigid move refills without a pool fault"
      );
      const secondCamera = new PerspectiveCamera();
      secondCamera.position.set(1, 10, 30);
      secondCamera.lookAt({ x: 0, y: 7, z: 0 });
      const second = renderer.createView({
        scene,
        camera: secondCamera,
        target: new OffscreenCanvas(160, 90),
        temporal: false
      });
      const target = renderer.frame_count + 2,
        deadline = performance.now() + 120000;
      while (renderer.frame_count < target) {
        if (performance.now() > deadline) throw new Error("Surfel GI multi-View deadline");
        const before = renderer.frame_count;
        renderer.render([second], 0);
        if (renderer.frame_count === before) await new Promise((resolve) => setTimeout(resolve, 4));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.equal(gi.views.size, 2, "independent caches share one captured WorldRay scene");
      second.dispose();
      assert.equal(gi.views.size, 1, "disposed View retires only its cache");
      result.lifecycle = { debugViews: true, oddResize: true, rigidMove: true, multiView: true };
      renderer.setSurfelGiSettings({ enabled: false });
      await draw(1);
      assert.equal(world.surfelGi, null, "GI off retires the only production owner");
      renderer.setSurfelGiSettings({ enabled: true });
      await draw(2);
      assert.ok(world.surfelGi !== gi, "GI reenable starts a fresh owner");
      // Device recovery must start fresh cache/publication owners, not revive
      // retained buffers or a completed shader promise from the old device.
      const epoch = renderer.deviceEpoch;
      renderer.device.destroy();
      for (let attempt = 0; attempt < 1000 && !renderer.deviceLost; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      assert.equal(renderer.deviceLost, true);
      await renderer.recoverAfterDeviceLoss();
      renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
      await renderer.prepare(scene);
      await draw(2);
      assert.ok(renderer.deviceEpoch > epoch);
      assert.ok(renderer.surfelGiEvidence(scene).frames.some((frame) => frame > 0));
      result.lifecycle.deviceRecovery = true;
      return result;
    } finally {
      controls.destroy();
      pixels.destroy();
    }
  } finally {
    for (const key of active) source?.deactivateCell(key);
    await renderer.releaseScene(scene);
    await source?.close();
    // The Scene is withdrawn, then its owner retires world-only assets on the
    // captured raster fence. Observe asynchronous retirement without rendering.
    for (let attempt = 0; attempt < 100; attempt++) {
      const owners = renderer.graphics.resource_accounting.snapshot().owners;
      const names = Object.keys(owners).filter(
        (name) => name.startsWith("SurfelGI/") || name.startsWith("WorldRay/")
      );
      if (names.length === 0) break;
      if (attempt === 99) assert.fail(`GI resources survived Scene retirement: ${names}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    SurfelGiScreen.prototype.resolve = originalResolve;
    renderer.destroy();
  }
}
