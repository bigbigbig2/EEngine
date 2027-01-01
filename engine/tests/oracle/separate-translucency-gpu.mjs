import assert from "node:assert/strict";
import { armCaptureTaps, captureTapRecord, clearCaptureTaps } from "../../.test-dist/devtools/CaptureTaps.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";

const W = 256;
const H = 192;

function createQuad(halfW, halfH) {
  return new Geometry({
    sourceId: `sep-quad-${halfW}x${halfH}`,
    indices: [0, 1, 2, 0, 2, 3],
    attributes: [
      {
        semantic: "position",
        componentCount: 3,
        data: new Float32Array([
          -halfW, -halfH, 0,
          halfW, -halfH, 0,
          halfW, halfH, 0,
          -halfW, halfH, 0
        ])
      },
      {
        semantic: "normal",
        componentCount: 3,
        data: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])
      }
    ]
  });
}

async function readTextureBytes(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow }, [width, height]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(buf.getMappedRange());
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    out.set(src.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
  }
  buf.unmap();
  buf.destroy();
  return out;
}

function roiMaxAbsDiff(a, b, width, x0, y0, x1, y1) {
  let maxDiff = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(a[i + c] - b[i + c]);
        if (d > maxDiff) maxDiff = d;
      }
    }
  }
  return maxDiff;
}

function roiMeanRgb(bytes, width, x0, y0, x1, y1) {
  let r = 0,
    g = 0,
    b = 0,
    n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      r += bytes[i];
      g += bytes[i + 1];
      b += bytes[i + 2];
      n++;
    }
  }
  return [r / n, g / n, b / n];
}

/**
 * Wave 5.3 Hard Gate Oracle:
 *   1. Default BLEND (`transparency_order === "separate"`) activates 0 B OIT, Post-TSR stage order, and inline temporal classify.
 *   2. Moving glass vacating a background ROI produces <= 1/255 diff vs opaque-only reference (zero TAA history contamination).
 *   3. Exact opaque depth clipping + DoubleSided front->back hollow-shell rendering at BOTH 1.00x and 0.67x renderScale.
 */
export async function runSeparateTranslucencyGpu() {
  const canvas = new OffscreenCanvas(W, H);
  const renderer = new Renderer({
    enableVsm: false,
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false }
  });
  const errors = [];
  let target;

  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    renderer.resize(W, H);
    renderer.bloom_enabled = false;
    renderer.fsr3_enabled = true;
    renderer.setToneMapping("neutral");

    target = renderer.device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });

    const camera = new PerspectiveCamera({ aspect: W / H, fov: 50 });
    camera.position.set(0, 0, 5);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();

    const drawN = async (view, n = 1) => {
      const targetCount = renderer.frame_count + n;
      const deadline = performance.now() + 30000;
      while (renderer.frame_count < targetCount) {
        if (performance.now() > deadline) throw new Error("Separate translucency oracle timeout");
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 2));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };

    const bgMat = new StandardMaterial();
    bgMat.is_unlit = true;
    bgMat.diffuse_color.set(0.55, 0.35, 0.2, 1.0);

    const blockerMat = new StandardMaterial();
    blockerMat.is_unlit = true;
    blockerMat.diffuse_color.set(0.85, 0.1, 0.1, 1.0);

    const glassMat = new StandardMaterial();
    glassMat.is_unlit = true;
    glassMat.transparency_mode = 2; // Transparent (default transparency_order === "separate")
    glassMat.draw_side = 1; // DrawSide.Double
    glassMat.diffuse_color.set(0.1, 0.75, 1.0, 0.45);
    assert.equal(glassMat.transparency_order, "separate");

    const scene = new Scene();
    scene.physical_environment.setSource("none");
    scene.physical_environment.setSolarEnabled(false);

    const bgMesh = Mesh.from(createQuad(6, 4), bgMat);
    bgMesh.position.set(0, 0, -2);
    scene.add(bgMesh);

    const glassMesh = Mesh.from(createQuad(1.2, 1.2), glassMat);
    glassMesh.position.set(0, 0, 0);
    scene.add(glassMesh);

    const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: true });

    // 1. Opaque-only baseline (move glass completely offscreen first, settle TAA history).
    glassMesh.position.set(12, 0, 0);
    await renderer.prepare(scene);
    await drawN(view, 10);
    const opaqueRef = await readTextureBytes(renderer.device, target, W, H);

    // Verify 0 OIT stages, Post-TSR separate-translucency order, and inline temporal classify unlocked!
    const graph1x = renderer.mainFrameGraphEvidence();
    const passNames = graph1x.dump.passes.filter(p => !p.culled).map(p => p.name);
    assert.equal(passNames.includes("Transparency/native layered OIT"), false, "OIT stage must be inactive");
    assert.equal(passNames.includes("Transparency/separate translucency"), true);
    assert.equal(
      passNames.includes("Temporal/Seed classification"),
      false,
      "Inline temporal classify must be unlocked when OIT is inactive"
    );
    assert.ok(
      passNames.indexOf("Transparency/separate translucency") >
        passNames.indexOf("Temporal/NativeTaa reconstruct"),
      "separate-translucency must run after native-taa"
    );
    const resourceList = Array.isArray(graph1x.resources)
      ? graph1x.resources
      : graph1x.resources && typeof graph1x.resources.values === "function"
        ? [...graph1x.resources.values()]
        : Object.values(graph1x.resources ?? {});
    const oitResources = resourceList.filter((r) =>
      /FP32 Accum|FP32 Reveal|nearest layers|temporal receiver/i.test(String(r?.name ?? r ?? ""))
    );
    assert.equal(oitResources.length, 0, `Expected 0 OIT resources, found ${oitResources.map((r) => r?.name ?? r)}`);
    assert.equal(graph1x.program.products.includes("transparency-accum"), false);
    assert.equal(graph1x.program.products.includes("transparency-layers"), false);

    // 2. Move glass to center over background for 8 frames (TAA runs every frame!).
    glassMesh.position.set(0, 0, 0);
    await drawN(view, 8);
    const withGlass1x = await readTextureBytes(renderer.device, target, W, H);
    const glassCenterRgb = roiMeanRgb(withGlass1x, W, 112, 80, 144, 112);
    const bgCenterRgb = roiMeanRgb(opaqueRef, W, 112, 80, 144, 112);
    assert.ok(
      glassCenterRgb[2] - bgCenterRgb[2] > 35,
      `Expected blue glass tint over background: glass=${glassCenterRgb} bg=${bgCenterRgb}`
    );

    // 3. Immediately vacate center ROI by moving glass offscreen -> render 1 single frame!
    // If TAA history was contaminated, vacated center would still carry strong cyan glass ghosting!
    glassMesh.position.set(12, 0, 0);
    await drawN(view, 1);
    const vacated1x = await readTextureBytes(renderer.device, target, W, H);
    const vacatedDiff1x = roiMaxAbsDiff(vacated1x, opaqueRef, W, 112, 80, 144, 112);
    assert.ok(
      vacatedDiff1x <= 1,
      `Vacated background after moving glass contaminated TAA history: maxDiff=${vacatedDiff1x}/255 > 1/255`
    );

    // 4. Add opaque red occluder IN FRONT of left side of glass + hollow double-sided cube at 1.00x AND 0.67x!
    glassMesh.position.set(0, 0, 0);
    const blocker = Mesh.from(createQuad(0.8, 1.4), blockerMat);
    blocker.position.set(-0.75, 0, 1.0);
    scene.add(blocker);

    const hollowCube = Mesh.from(new BoxGeometry(0.9, 0.9, 0.9), glassMat);
    hollowCube.position.set(1.6, 0, 0.2);
    scene.add(hollowCube);

    await renderer.prepare(scene);
    await drawN(view, 6);
    const clipped1x = await readTextureBytes(renderer.device, target, W, H);
    const leftBlocked1x = roiMeanRgb(clipped1x, W, 80, 84, 104, 108);
    const rightVisible1x = roiMeanRgb(clipped1x, W, 134, 84, 152, 108);
    // Left half occluded by red pillar must stay pure red (zero cyan glass bleed).
    assert.ok(
      leftBlocked1x[0] > 180 && leftBlocked1x[2] < 100,
      `1.00x depth clipping failed on left occluder: rgb=${leftBlocked1x}`
    );
    // Right half unoccluded must show cyan glass tint.
    assert.ok(
      rightVisible1x[2] > 160,
      `1.00x unoccluded glass missing on right half: rgb=${rightVisible1x}`
    );

    // Switch to a dedicated 0.67x upscaled view -> truly exercises Sub-pass 1 (internal separate_translucency) + Sub-pass 2 (Scope 370 composite)!
    const view067 = renderer.createView({
      scene,
      camera,
      target,
      fixedExposure: 1,
      temporal: true,
      renderScale: 0.67
    });
    await renderer.prepare(scene);
    await drawN(view067, 8);
    const upscaledViewState = [...renderer.viewStates.values()].find((v) => v.width < W);
    assert.ok(
      upscaledViewState !== undefined && upscaledViewState.width < W,
      `Expected upscaled internal width < ${W}`
    );
    const clipped067x = await readTextureBytes(renderer.device, target, W, H);
    const leftBlocked067x = roiMeanRgb(clipped067x, W, 80, 84, 104, 108);
    const rightVisible067x = roiMeanRgb(clipped067x, W, 134, 84, 152, 108);
    assert.ok(
      leftBlocked067x[0] > 180 && leftBlocked067x[2] < 100,
      `0.67x depth clipping failed on left occluder: rgb=${leftBlocked067x}`
    );
    assert.ok(
      rightVisible067x[2] > 160,
      `0.67x composite glass missing on right half: rgb=${rightVisible067x}`
    );

    // Vacated check at 0.67x on clean background (no blocker overlap)!
    scene.remove(blocker, hollowCube);
    const view067Clean = renderer.createView({
      scene,
      camera,
      target,
      fixedExposure: 1,
      temporal: true,
      renderScale: 0.67
    });
    glassMesh.position.set(12, 0, 0);
    await renderer.prepare(scene);
    await drawN(view067Clean, 10);
    const opaqueRef067x = await readTextureBytes(renderer.device, target, W, H);
    glassMesh.position.set(0, 0, 0);
    await drawN(view067Clean, 6);
    glassMesh.position.set(12, 0, 0);
    await drawN(view067Clean, 1);
    const vacated067x = await readTextureBytes(renderer.device, target, W, H);
    const vacatedDiff067x = roiMaxAbsDiff(vacated067x, opaqueRef067x, W, 112, 80, 144, 112);
    assert.ok(
      vacatedDiff067x <= 1,
      `0.67x vacated background contaminated TAA history: maxDiff=${vacatedDiff067x}/255 > 1/255`
    );

    return {
      ok: true,
      oitResourcesCount: oitResources.length,
      vacatedDiff1x,
      vacatedDiff067x,
      leftBlocked1x: leftBlocked1x.map((v) => Math.round(v)),
      rightVisible1x: rightVisible1x.map((v) => Math.round(v)),
      leftBlocked067x: leftBlocked067x.map((v) => Math.round(v)),
      rightVisible067x: rightVisible067x.map((v) => Math.round(v))
    };
  } finally {
    target?.destroy();
    renderer.destroy();
  }
}

export async function runCompositeTapGpu() {
  const canvas = new OffscreenCanvas(W, H);
  const renderer = new Renderer({ enableVsm: false, autoExposure: false, fixedExposure: 1, renderScale: 1,
    ambientOcclusion: { enabled: false }, screenSpaceReflections: { enabled: false }, globalIllumination: { enabled: false } });
  const errors = [];
  try {
    await renderer.initialize({ context: canvas.getContext("webgpu") });
    renderer.resize(W, H);
    renderer.bloom_enabled = false;
    const device = renderer.device;
    device.addEventListener("uncapturederror", event => errors.push(event.error.message));
    const camera = new PerspectiveCamera({ aspect: W / H, fovDegrees: 50 });
    camera.position.set(0, 0, 5);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();
    const scene = new Scene();
    scene.weather.setPreset("storm", { syncTimeOfDay: true });
    scene.weather.configure({ cloudsEnabled: false, fogEnabled: false, lightShaftsEnabled: false,
      lightningEnabled: false, surfaceWeatherEnabled: false, precipitationEnabled: false,
      precipitationQuality: "balanced", precipitationIntensity: 0.9, timeSpeed: 0 });
    scene.physical_environment.setSource("none");
    scene.physical_environment.setSolarEnabled(false);
    const glass = new StandardMaterial();
    glass.is_unlit = true;
    glass.transparency_mode = 2;
    glass.draw_side = 1;
    glass.diffuse_color.set(0, 0, 1, 0.5);
    scene.add(Mesh.from(createQuad(1.2, 1.2), glass));
    const back = new StandardMaterial();
    back.is_unlit = true;
    back.diffuse_color.set(0, 0, 0, 1);
    const background = Mesh.from(createQuad(6, 4), back);
    background.position.set(0, 0, -2);
    scene.add(background);
    const ids = ["taa.output", "physical.composite", "present.input"];
    armCaptureTaps(ids);
    const capture = async () => {
      await renderer.prepare(scene);
      const start = renderer.frame_count;
      const deadline = performance.now() + 15000;
      while (renderer.frame_count < start + 3) {
        if (performance.now() > deadline) throw new Error("tap capture timeout");
        scene.weather.update(1 / 60);
        renderer.render(scene, camera, 1 / 60);
        await device.queue.onSubmittedWorkDone();
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      const taps = ids.map(id => {
        const { record, reason } = captureTapRecord(id);
        assert.ok(record, reason);
        assert.equal(record.width, W);
        assert.equal(record.height, H);
        assert.equal(record.format, "rgba16float");
        return record;
      });
      assert.equal(taps[1].ownerFrame, renderer.inspectAuditProducts().frameIndex - 1);
      assert.equal(taps[1].ownerFrame, taps[2].ownerFrame);
      assert.equal(new Set(taps.map(record => record.commitSerial)).size, 3);
      const planeBytes = W * H * 8;
      const buffer = device.createBuffer({ size: planeBytes * 3, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      try {
        const encoder = device.createCommandEncoder();
        taps.forEach(({ texture }, index) => encoder.copyTextureToBuffer({ texture },
          { buffer, bytesPerRow: W * 8, offset: planeBytes * index }, [W, H]));
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const words = new Uint16Array(buffer.getMappedRange());
        const stride = planeBytes / 2;
        const center = (W * H / 2 + W / 2) * 4 + 2;
        let changed = 0;
        for (let offset = 0; offset < stride; offset += 4) {
          if ([0, 1, 2].some(channel => words[stride + offset + channel] !== words[2 * stride + offset + channel])) changed++;
        }
        return { frame: taps[1].ownerFrame, changed, blue: taps.map((_, index) => decodeFloat16(words[index * stride + center])) };
      } finally { buffer.destroy(); }
    };
    const dry = await capture();
    assert.equal(dry.blue[0], 0);
    assert.ok(dry.blue[1] > 0 && dry.blue[1] === dry.blue[2], JSON.stringify(dry));
    assert.equal(dry.changed, 0);
    scene.weather.configure({ precipitationEnabled: true });
    const rain = await capture();
    assert.ok(rain.frame > dry.frame && rain.changed > 0 && rain.blue[1] === dry.blue[1], JSON.stringify({ dry, rain }));
    assert.equal(clearCaptureTaps().stagingBytes, 0);
    assert.deepEqual(errors, []);
    return { dry, rain };
  } finally {
    clearCaptureTaps();
    renderer.destroy();
  }
}
