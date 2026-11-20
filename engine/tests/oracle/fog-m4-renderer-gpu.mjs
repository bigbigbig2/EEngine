import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { prepareRendererProfile } from "../../.test-dist/devtools/RendererInstrumentation.js";
import { readDevToolsFrames } from "../../.test-dist/devtools/FrameQueries.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
export async function runFogM4RendererGpu() {
  const width = 256,
    height = 192,
    rowBytes = width * 4;
  const renderer = new Renderer({
    enableVsm: true,
    autoExposure: false,
    fixedExposure: 16,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    imageTextureKernels: await evaluationImageKernels()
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
    renderer.devtools.selectProfile(
      prepareRendererProfile(renderer.devtools, {
        mode: "live",
        timestampEveryAttempts: 1,
        commandSpan: true,
        producerGroups: ["work"]
      })
    );
    renderer.devtools.setMode("live");
    renderer.bloom_enabled = false;
    renderer.fsr3_enabled = false;
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    target = renderer.device.createTexture({
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    const camera = new PerspectiveCamera({ aspect: width / height });
    camera.position.set(0, 1000, 0);
    camera.lookAt({ x: 0, y: 2000, z: -3000 });
    camera.update();
    const view = renderer.createView({ scene, camera, target, fixedExposure: 16, temporal: true });
    const draw = async (n = 2, views = view) => {
      const end = renderer.frame_count + n,
        deadline = performance.now() + 240000;
      let lastLog = 0;
      while (renderer.frame_count < end) {
        if (performance.now() - lastLog > 10000) {
          lastLog = performance.now();
          console.info(
            "oracle-progress fog",
            JSON.stringify({
              frame: renderer.frame_count,
              defer: renderer._lastFrameDeferral,
              pipelines: renderer.pipelinePreparationEvidence()
            })
          );
        }
        assert.ok(performance.now() < deadline, `weather frame timeout ${renderer._lastFrameDeferral}`);
        renderer.render(views);
        await new Promise((r) => setTimeout(r, 50));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };
    const capture = async (name) => {
      const read = renderer.device.createBuffer({
        size: rowBytes * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      const encoder = renderer.device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: rowBytes }, [
        width,
        height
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
      assert.ok(
        bytes.some((v, i) => i % 4 !== 3 && v > 0),
        "nonblack production output"
      );
      samples.push({
        name,
        mean: [0, 1, 2].map(
          (c) => bytes.filter((_, i) => i % 4 === c).reduce((a, b) => a + b, 0) / (width * height)
        )
      });
      console.info(`oracle-progress fog: ${name}, submitted ${renderer.frame_count}`);
    };

    scene.volumetrics.configureHeight({
      enabled: true,
      scattering: [0.0004, 0.0002, 0.0001],
      extinction: [0.0008, 0.0006, 0.0004],
      heightFalloff: 0.001,
      maxDistance: 6000,
      g: 0.3
    });
    scene.physical_environment.weather.configure({ enabled: false });
    await renderer.prepare(scene);
    await draw(2);
    await capture("height-sky");
    const material = new StandardMaterial();
    material.roughness_factor = 0.2;
    material.diffuse_color.set(0.6, 0.6, 0.6, 1);
    scene.add(
      Mesh.from(
        new BoxGeometry(6000, 10, 6000),
        material,
        [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 800, -2000, 1]
      )
    );
    const transparent = new StandardMaterial();
    transparent.transparency_mode = 2;
    transparent.draw_side = 1;
    transparent.diffuse_color.set(0.2, 0.8, 0.5, 0.5);
    scene.add(
      Mesh.from(
        new BoxGeometry(500, 500, 500),
        transparent,
        [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1200, -1500, 1]
      )
    );
    const volume = {
      transform: {
        matrix: new Float32Array([1600, 0, 0, 0, 0, 1000, 0, 0, 0, 0, 2000, 0, 0, 1300, -1500, 1])
      },
      density: 1,
      fade_distance: 0,
      particle_spec: {
        scattering: [0.001, 0.0005, 0.0001],
        extinction: [0.002, 0.001, 0.0005],
        g: 0.5,
        radius: 0.00001
      }
    };
    scene.volumetrics.add(volume);
    await renderer.prepare(scene);
    await draw(2);
    await capture("local-transparent");
    scene.add(Mesh.from(new BoxGeometry(1000, 60, 600), material,
      [1,0,0,0,0,1,0,0,0,0,1,0,0,1600,-1300,1]));
    scene.volumetrics.configureHeight({ shadows: true });
    await renderer.prepare(scene);
    await draw(2);
    await capture("local-shadow");
    const shadowState = [...renderer.viewStates.values()].find((s) => s.fog.evidence.bytes > 0);
    const published = shadowState.fog.allocations.find((a) => !a.retired);
    const coefficientRead = renderer.device.createBuffer({size: published.buffer.size,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    const coefficientCopy = renderer.device.createCommandEncoder();
    coefficientCopy.copyBufferToBuffer(published.buffer,0,coefficientRead,0,published.buffer.size);
    renderer.device.queue.submit([coefficientCopy.finish()]);
    await coefficientRead.mapAsync(GPUMapMode.READ);
    const field = new Float32Array(coefficientRead.getMappedRange());
    const header = new Uint32Array(field.buffer,field.byteOffset,84);
    let minimumVisibility=1,maximumVisibility=0,solarEnergy=0,finite=true;
    for(let i=0;i<header[27];i++){
      const at=(header[82]+i*4)*4;
      minimumVisibility=Math.min(minimumVisibility,field[at+3]);
      maximumVisibility=Math.max(maximumVisibility,field[at+3]);
      solarEnergy+=field[at+4]+field[at+5]+field[at+6];
      finite=finite&&Array.from(field.subarray(at,at+16)).every(Number.isFinite);
    }
    coefficientRead.unmap();coefficientRead.destroy();
    assert.ok(finite && solarEnergy>0,"finite nonzero production solar incident field");
    assert.ok(minimumVisibility < .9 && maximumVisibility > .9,
      `production solar shadow contains both blocked and lit media: ${minimumVisibility}/${maximumVisibility}`);
    samples.push({name:"solar-incident-field",minimumVisibility,maximumVisibility,solarEnergy});

    const { PointLight } = await import("../../.test-dist/light/PointLight.js");
    const light = new PointLight();
    light.position.set(0, 1300, -1200);
    light.intensity = 100000;
    light.distance = 2000;
    scene.add(light);
    scene.volumetrics.configureHeight({ localLighting: true });
    await renderer.prepare(scene);
    await draw(2);
    await capture("point-light");
    volume.density = 0.2;
    volume.transform.matrix[12] = 200;
    await draw(2);
    await capture("volume-update");
    scene.physical_environment.weather.configure({ enabled: true, coverage: 0.65 });
    await renderer.prepare(scene);
    await draw(2);
    await capture("cloud-overlap");
    renderer.setScreenSpaceReflectionsSettings({ enabled: true });
    renderer.fsr3_enabled = true;
    await renderer.prepare(scene);
    await draw(3);
    await capture("fog-sssr-fsr");
    const state = [...renderer.viewStates.values()].find((s) => s.fog.evidence.bytes > 0);
    const original = state.transparency.encode;
    const before = renderer.frame_count;
    state.transparency.encode = function (command, frame) {
      original.call(this, command, frame);
      throw new Error("M4 intentional abort");
    };
    let aborted;
    try {
      renderer.render(view);
    } catch (error) {
      aborted = error;
    } finally {
      state.transparency.encode = original;
    }
    assert.ok(aborted && /M4 intentional abort/.test(aborted.message), "actual production encoding aborted");
    assert.equal(renderer.frame_count, before);
    await draw(2);
    assert.ok(state.fog.evidence.roles <= 3);
    const { SpotLight } = await import("../../.test-dist/light/SpotLight.js");
    const spot = new SpotLight();
    spot.position.set(200, 1400, -1000);
    spot.lookAt({ x: 0, y: 1100, z: -2200 });
    spot.intensity = 50000;
    spot.distance = 3000;
    scene.add(spot);
    await renderer.prepare(scene);
    await draw(2);
    await capture("spot-light");
    for (let i = 0; i < 4; i++) {
      volume.transform.matrix[12] = 200 + i * 40;
      camera.position.x = i * 2;
      camera.update();
      await draw(1);
    }
    view.invalidateHistory();
    await draw(1);
    await capture("motion-cut");
    const camera2 = new PerspectiveCamera({ aspect: width / height });
    camera2.position.set(400, 1200, 100);
    camera2.lookAt({ x: 0, y: 1200, z: -1500 });
    camera2.update();
    const target2 = renderer.device.createTexture({
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING
    });
    const second = renderer.createView({
      scene,
      camera: camera2,
      target: target2,
      temporal: true,
      fixedExposure: 16
    });
    await draw(2, [view, second]);
    second.dispose();
    await renderer.device.queue.onSubmittedWorkDone();
    target2.destroy();
    view.configure({ renderScale: 0.75 });
    await draw(2);
    await capture("fog-resize");
    view.configure({ renderScale: 1 });
    await draw(2);
    const timings = readDevToolsFrames(renderer.devtools, 32).map((frame) => ({
      outcome: frame.outcome,
      timings: frame.timings
        .filter((t) => t.status === "available" && [227, 265, 266, 267, 259, 262, 247, 301, 302, 303, 164].includes(t.scopeId))
        .map((t) => ({ scope: t.scopeId, ms: t.durationMs })),
      metrics: frame.metrics.filter((m) => m.status === "available" && m.metricId.startsWith("fog."))
    }));
    samples.push({ timings, resources: state.fog.evidence });
    scene.volumetrics.remove(volume);
    scene.volumetrics.configureHeight({ enabled: false });
    await renderer.prepare(scene);
    await draw(2);
    await capture("fog-disabled");
    assert.equal(state.fog.evidence.bytes, 0, "fog off retires all completed coefficient roles");
    assert.ok(
      samples
        .find((s) => s.name === "point-light")
        .mean.some((v, c) => Math.abs(v - samples.find((s) => s.name === "local-transparent").mean[c]) > 0.1),
      "local source visibly contributes"
    );
    assert.ok(
      samples
        .find((s) => s.name === "fog-disabled")
        .mean.some((v, c) => Math.abs(v - samples.find((s) => s.name === "cloud-overlap").mean[c]) > 0.1),
      "fog removal visibly changes transport"
    );
    return { frames: renderer.frame_count, samples, images, errors };
  } finally {
    await renderer.device.queue.onSubmittedWorkDone();
    target?.destroy();
    renderer.destroy();
  }
}
