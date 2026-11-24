import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { prepareRendererProfile } from "../../.test-dist/devtools/RendererInstrumentation.js";
import { readDevToolsFrames, gpuFrameIntervals } from "../../.test-dist/devtools/FrameQueries.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
export async function runWeatherDiagnosticsGpu() {
  const width = 128,
    height = 96,
    renderer = new Renderer({
      autoExposure: false,
      fixedExposure: 8,
      screenSpaceReflections: { enabled: false },
      ambientOcclusion: { enabled: false },
      globalIllumination: { enabled: false },
      imageTextureKernels: await evaluationImageKernels()
    });
  const errors = [];
  let target;
  const samples = [];
  try {
    await renderer.initialize({ context: new OffscreenCanvas(width, height).getContext("webgpu") });
    renderer.resize(width, height);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.shadowVisibilityEnabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    const scene = new Scene();
    scene.physical_environment.weather.configure({ enabled: true, coverage: 0.65, viewDivisor: 4, viewPhaseStride: 2, marchJitter: false }); // pinned: asserts 2x2 phase counts and byte-equal frames
    const material = new StandardMaterial();
    material.transparency_mode = 2;
    material.draw_side = 1;
    material.diffuse_color.set(0.2, 0.8, 0.4, 0.6);
    const box = Mesh.from(
      new BoxGeometry(500, 500, 500),
      material,
      [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 2300, -1800, 1]
    );
    scene.add(box);
    const camera = new PerspectiveCamera({ aspect: width / height });
    camera.position.set(0, 1000, 0);
    camera.lookAt({ x: 0, y: 2200, z: -3000 });
    camera.update();
    target = renderer.device.createTexture({
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING
    });
    const view = renderer.createView({ scene, camera, target, fixedExposure: 8 });
    await renderer.prepare(scene);
    const profile = (work) => {
      const r = renderer.devtools;
      r.selectProfile(
        prepareRendererProfile(r, {
          mode: "live",
          timestampEveryAttempts: 1,
          commandSpan: true,
          producerGroups: work ? ["work", "weather"] : []
        })
      );
      r.setMode("live");
    };
    const draw = async (n = 1) => {
      const end = renderer.frame_count + n,
        deadline = performance.now() + 90000;
      while (renderer.frame_count < end) {
        assert.ok(performance.now() < deadline);
        renderer.render(view);
        await renderer.device.queue.onSubmittedWorkDone();
        await new Promise((r) => setTimeout(r, 5));
      }
      await renderer.device.queue.onSubmittedWorkDone();
    };
    const capture = async () => {
      const read = renderer.device.createBuffer({
        size: width * height * 4,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      const e = renderer.device.createCommandEncoder();
      e.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: width * 4 }, [width, height]);
      renderer.device.queue.submit([e.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(read.getMappedRange().slice(0));
      read.unmap();
      read.destroy();
      return bytes;
    };
    const verify = async () => {
      await new Promise((r) => setTimeout(r, 25));
      const f = readDevToolsFrames(renderer.devtools, 1)[0];
      assert.equal(f.outcome, "submitted");
      const m = Object.fromEntries(
        f.metrics
          .filter((m) => m.status === "available")
          .map((m) => [m.metricId.replace("weather.", ""), m.value])
      );
      const sum = (names) => names.reduce((a, n) => a + m[n], 0);
      assert.equal(
        sum([
          "historyAccepted",
          "historyInvalid",
          "cameraRejected",
          "projectionRejected",
          "ageRejected",
          "endpointRejected",
          "representativeRejected"
        ]),
        m.gridPixels
      );
      assert.equal(
        sum([
          "repairNoSupport",
          "repairTransmissionRange",
          "repairLuminanceRange",
          "repairLuminanceOutside",
          "repairTransmissionOutside"
        ]),
        m.repairRays
      );
      assert.ok(m.initialRays + m.repairRays <= m.gridPixels);
      assert.equal(m.phaseRefresh, m.gridPixels / 4);
      assert.ok(m.initialEmptyRays <= m.initialRays);
      assert.ok(m.repairEmptyRays <= m.repairRays);
      assert.ok(m.initialSourceSteps <= m.initialSteps);
      assert.ok(m.repairSourceSteps <= m.repairSteps);
      assert.equal(m.resolveDepthFallback, m.resolveDirectCloud + m.resolvePrefixHit + m.resolveAirOnly);
      assert.ok(gpuFrameIntervals(renderer.devtools.catalog, f).complete);
      for (const s of [256, 257, 258, 259, 260, 261, 262, 263])
        assert.equal(f.timings.filter((t) => t.scopeId === s).length, 1);
      assert.ok(
        f.metrics.every(
          (m) => m.source.kind !== "frame" || m.source.key.attemptSerial === f.key.attemptSerial
        )
      );
      const finish = f.timings.find((t) => t.scopeId === 263);
      const resolve = f.timings.find((t) => t.scopeId === 164);
      const transparent = f.timings.find((t) => t.scopeId === 287);
      assert.ok(BigInt(finish.rawEndNs) <= BigInt(resolve.rawStartNs), "current cloud precedes resolve");
      assert.ok(
        BigInt(finish.rawEndNs) <= BigInt(transparent.rawStartNs),
        "current prefix precedes transparency"
      );
      assert.equal(m.counterOverflow, 0);
      samples.push(m);
      return m;
    };
    profile(false);
    await draw(8);
    view.invalidateHistory();
    await draw(8);
    const baseline = await capture();
    profile(true);
    view.invalidateHistory();
    await draw(8);
    const instrumented = await capture();
    assert.deepEqual(instrumented, baseline, "diagnostic variants preserve rendered bytes");
    await verify();
    // Prefix overflow, reset, motion, abort/retry and mode drain remain real command transactions.
    scene.physical_environment.weather.configure({ prefixBudgetBytes: 512 });
    await draw(4);
    let m = await verify();
    assert.ok(m.prefixAllocated > 1);
    view.invalidateHistory();
    await draw(1);
    m = await verify();
    assert.equal(m.historyInvalid, m.gridPixels);
    assert.equal(m.initialRays, m.gridPixels);
    assert.equal(m.repairRays, 0);
    camera.position.x += 10;
    camera.update();
    await draw(1);
    m = await verify();
    assert.equal(m.cameraRejected, 0, "normal movement is qualified per pixel, not a global rejection");
    assert.ok(m.historyAccepted > 0, "normal translation retains valid reprojection");
    const state = [...renderer.viewStates.values()].find((s) => s.clouds.products);
    const original = state.transparency.encode;
    state.transparency.encode = function (...args) {
      original.apply(this, args);
      throw Error("diagnostics injected abort");
    };
    const count = renderer.frame_count;
    let failure;
    try {
      renderer.render(view);
    } catch (error) {
      failure = error;
    }
    assert.ok(failure && /diagnostics injected abort/.test(failure.message));
    state.transparency.encode = original;
    assert.equal(renderer.frame_count, count);
    await draw(4);
    await verify();
    const second = renderer.createView({ scene, camera, target, fixedExposure: 8 });
    const end = renderer.frame_count + 2;
    while (renderer.frame_count < end) {
      renderer.render([view, second]);
      await renderer.device.queue.onSubmittedWorkDone();
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 25));
    m = await verifyMulti();
    second.dispose();
    async function verifyMulti() {
      const f = readDevToolsFrames(renderer.devtools, 1)[0];
      const m = Object.fromEntries(
        f.metrics
          .filter((x) => x.status === "available")
          .map((x) => [x.metricId.replace("weather.", ""), x.value])
      );
      assert.equal(m.gridPixels, Math.ceil(width / 4) * Math.ceil(height / 4) * 2);
      assert.ok(m.initialRays + m.repairRays <= m.gridPixels);
      return m;
    }
    const empty = new Scene();
    empty.physical_environment.weather.configure({ enabled: true, coverage: 0.65, viewDivisor: 4, viewPhaseStride: 2, marchJitter: false }); // pinned: asserts 2x2 phase counts and byte-equal frames
    empty.volumetrics.configureHeight({enabled:true,extinction:[.0001,.0001,.0001],
      scattering:[.00008,.00008,.00008],heightFalloff:.005,maxDistance:6000,shadows:true});
    const emptyView = renderer.createView({ scene: empty, camera, target, fixedExposure: 8 });
    const emptyEnd = renderer.frame_count + 5;
    while (renderer.frame_count < emptyEnd) {
      renderer.render(emptyView);
      await renderer.device.queue.onSubmittedWorkDone();
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 25));
    const zeroFrame = readDevToolsFrames(renderer.devtools, 1)[0];
    const zeroMetrics = Object.fromEntries(zeroFrame.metrics.filter(m=>m.status==='available')
      .map(m=>[m.metricId,m.value]));
    assert.equal(zeroMetrics['weather.prefixAllocated'],0,'fog beginning at zero never creates absent transparent demand');
    assert.ok(zeroMetrics['weather.historyAccepted']>0,'fog background accepts positive-depth optical history');
    assert.ok(
      BigInt(zeroFrame.timings.find((t) => t.scopeId === 263).rawEndNs) <=
        BigInt(zeroFrame.timings.find((t) => t.scopeId === 164).rawStartNs),
      "zero geometry current cloud precedes resolve"
    );
    const emptyState = renderer.viewStates.get(emptyView);
    assert.notEqual(
      emptyState.clouds.output[0],
      emptyState.clouds.products.luminance,
      "zero geometry consumes reconstructed role, not sparse scratch"
    );
    emptyView.dispose();
    renderer.devtoolsPort.control.mode("off");
    await draw();
    await renderer.device.queue.onSubmittedWorkDone();
    assert.deepEqual(errors, []);
    view.dispose();
    return { frames: renderer.frame_count, byteEqual: true, samples, multiView: m, errors };
  } finally {
    await renderer.device.queue.onSubmittedWorkDone();
    target?.destroy();
    renderer.destroy();
  }
}
