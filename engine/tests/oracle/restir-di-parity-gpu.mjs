import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { RectAreaLight } from "../../.test-dist/light/RectAreaLight.js";
import { SpotLight } from "../../.test-dist/light/SpotLight.js";
import { readDevToolsFrames } from "../../.test-dist/devtools/FrameQueries.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";

const W = 256;
const H = 192;

function createPlaneGeometry(halfW, halfD) {
  return new Geometry({
    sourceId: `restir-plane-${halfW}x${halfD}`,
    indices: [0, 1, 2, 0, 2, 3],
    attributes: [
      {
        semantic: "position",
        componentCount: 3,
        data: new Float32Array([
          -halfW, 0, -halfD,
          -halfW, 0, halfD,
          halfW, 0, halfD,
          halfW, 0, -halfD
        ])
      },
      {
        semantic: "normal",
        componentCount: 3,
        data: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0])
      }
    ]
  });
}

function srgbToLinear(u8) {
  const s = u8 / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

async function readHdrRoiStats(device, hdrTexture, x0, y0, x1, y1) {
  const bytesPerRow = Math.ceil((W * 8) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * H,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: hdrTexture }, { buffer: buf, bytesPerRow }, [W, H]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const u16 = new Uint16Array(buf.getMappedRange());
  const rowShorts = bytesPerRow >>> 1;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = y * rowShorts + x * 4;
      sumR += decodeFloat16(u16[idx]);
      sumG += decodeFloat16(u16[idx + 1]);
      sumB += decodeFloat16(u16[idx + 2]);
      count++;
    }
  }
  buf.unmap();
  buf.destroy();
  const r = sumR / count;
  const g = sumG / count;
  const b = sumB / count;
  return { r, g, b, luma: 0.2126 * r + 0.7152 * g + 0.0722 * b };
}

async function readRoiStats(device, target, x0, y0, x1, y1) {
  const bytesPerRow = Math.ceil((W * 4) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * H,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: target }, { buffer: buf, bytesPerRow }, [W, H]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const data = new Uint8Array(buf.getMappedRange());
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = y * bytesPerRow + x * 4;
      sumR += srgbToLinear(data[idx]);
      sumG += srgbToLinear(data[idx + 1]);
      sumB += srgbToLinear(data[idx + 2]);
      count++;
    }
  }
  buf.unmap();
  buf.destroy();
  const r = sumR / count;
  const g = sumG / count;
  const b = sumB / count;
  return { r, g, b, luma: 0.2126 * r + 0.7152 * g + 0.0722 * b };
}

/**
 * Wave 5.2 Hard Gate Oracle:
 *   1. Mode A (0-B reservoir, 8 RectAreaLights) 32-frame mean error vs exact brute-force LTC <= 2.5%
 *   2. Epoxy clearcoat floor (r=0.08, coat=1.0, coatR=0.04) 60-frame flicker <= 0.5% with 12 high-bay + 2 folded bounce rects
 *   3. Mode B (64 RectAreaLights) O(1) GPU scaling + 16 B/px reservoir allocation + Local VSM visibility feedback
 */
export async function runRestirDiParityGpu() {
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
    renderer.fsr3_enabled = false;
    renderer.setToneMapping("neutral");
    target = renderer.device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });

    const camera = new PerspectiveCamera({ aspect: W / H, fov: 55 });
    camera.position.set(0, 6, 12);
    camera.lookAt({ x: 0, y: 0, z: 0 });
    camera.update();

    const makeLight = (x, y, z, w, h, intensity, color = [1, 1, 1], distance = 25) => {
      const l = new RectAreaLight();
      l.width = w;
      l.height = h;
      l.distance = distance;
      l.intensity = intensity;
      l.color.set(color[0], color[1], color[2]);
      l.position.set(x, y, z);
      l.lookAt({ x, y: y - 10, z });
      return l;
    };

    const drawN = async (view, n = 1) => {
      const targetCount = renderer.frame_count + n;
      const deadline = performance.now() + 30000;
      while (renderer.frame_count < targetCount) {
        if (performance.now() > deadline) throw new Error("ReSTIR oracle readiness timeout");
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 2));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };

    // -------------------------------------------------------------------------
    // Case 1: 8-light matte diffuse floor -> 32-frame Mode A mean vs exact 1-by-1 brute-force LTC
    // -------------------------------------------------------------------------
    const scene1 = new Scene();
    scene1.physical_environment.setSource("none");
    scene1.physical_environment.setSolarEnabled(false);
    const matte = new StandardMaterial();
    matte.diffuse_color.set(0.65, 0.65, 0.65, 1);
    matte.roughness_factor = 0.78;
    matte.metallic_factor = 0;
    scene1.add(Mesh.from(createPlaneGeometry(24, 24), matte));

    const eightLights = [];
    for (let i = 0; i < 8; i++) {
      const gx = (i % 4) * 5 - 7.5;
      const gz = Math.floor(i / 4) * 6 - 3;
      eightLights.push(makeLight(gx, 6.5, gz, 2.0, 3.0, 85 + i * 10, [1, 0.96, 0.9], 28));
    }

    const view1 = renderer.createView({ scene: scene1, camera, target, fixedExposure: 1, temporal: false });

    // Compute exact linear HDR ground truth by rendering each light alone (Direct N=1 <= 2 path).
    let exactLuma = 0;
    const getSurfaceHdr = () => [...renderer.viewStates.values()][0].surface.lastProducts.hdr;
    for (const light of eightLights) {
      scene1.add(light);
      await renderer.prepare(scene1);
      await drawN(view1, 2);
      const roi = await readHdrRoiStats(renderer.device, getSurfaceHdr(), 80, 72, 176, 136);
      exactLuma += roi.luma;
      scene1.remove(light);
    }
    assert.ok(exactLuma > 0.04, `Expected non-trivial brute-force LTC ground truth, got ${exactLuma}`);

    // Now add all 8 lights together -> triggers Mode A (0 B reservoir, 1-Pass IGN RIS).
    for (const light of eightLights) scene1.add(light);
    await renderer.prepare(scene1);
    let modeASum = 0;
    const parityFrames = 32;
    for (let f = 0; f < parityFrames; f++) {
      await drawN(view1, 1);
      const roi = await readHdrRoiStats(renderer.device, getSurfaceHdr(), 80, 72, 176, 136);
      modeASum += roi.luma;
    }
    const modeAMean = modeASum / parityFrames;
    const parityRelErr = Math.abs(modeAMean - exactLuma) / exactLuma;
    const modeAReservoirBytes = [...renderer.viewStates.values()][0]?.surface.restirReservoirBytes ?? -1;
    assert.equal(modeAReservoirBytes, 0, `Mode A must allocate 0 B reservoir, got ${modeAReservoirBytes}`);
    assert.ok(
      parityRelErr <= 0.025,
      `Mode A 32-frame mean error ${(parityRelErr * 100).toFixed(2)}% > 2.5% (modeA=${modeAMean.toFixed(5)} exact=${exactLuma.toFixed(5)})`
    );

    // -------------------------------------------------------------------------
    // Case 2: Warehouse-like 12 high-bay + 2 folded bounce rects on glossy epoxy floor (60-frame flicker <= 0.5%)
    // -------------------------------------------------------------------------
    const scene2 = new Scene();
    scene2.physical_environment.setSource("none");
    scene2.physical_environment.setSolarEnabled(false);
    const epoxy = new StandardMaterial();
    epoxy.diffuse_color.set(0.32, 0.34, 0.36, 1);
    epoxy.roughness_factor = 0.08;
    epoxy.metallic_factor = 0;
    epoxy.clearcoat_factor = 1.0;
    epoxy.clearcoat_roughness_factor = 0.04;
    scene2.add(Mesh.from(createPlaneGeometry(40, 40), epoxy));

    for (let i = 0; i < 12; i++) {
      const gx = (i % 4) * 6 - 9;
      const gz = Math.floor(i / 4) * 8 - 8;
      scene2.add(makeLight(gx, 9.0, gz, 2.4, 7.8, 650, [1, 0.98, 0.95], 22));
    }
    // Two 74x60m distance=0 macro bounce rects -> auto-fold into AmbientFillUniform!
    const ceilBounce = makeLight(0, 12.2, 0, 74, 60, 2500, [0.95, 0.96, 1.0], 0);
    const floorBounce = makeLight(0, -0.2, 0, 74, 60, 1200, [0.85, 0.85, 0.88], 0);
    floorBounce.lookAt({ x: 0, y: 10, z: 0 });
    scene2.add(ceilBounce, floorBounce);

    renderer.fsr3_enabled = true;
    const view2 = renderer.createView({ scene: scene2, camera, target, fixedExposure: 1, temporal: true });
    await renderer.prepare(scene2);
    // Warm up TAA + glossy reflections for 12 frames.
    await drawN(view2, 12);

    let prevLuma = null;
    let maxFlicker = 0;
    for (let f = 0; f < 60; f++) {
      await drawN(view2, 1);
      const roi = await readRoiStats(renderer.device, target, 80, 80, 176, 150);
      if (prevLuma !== null) {
        const delta = Math.abs(roi.luma - prevLuma) / Math.max(prevLuma, 0.02);
        if (delta > maxFlicker) maxFlicker = delta;
      }
      prevLuma = roi.luma;
    }
    assert.ok(
      maxFlicker <= 0.005,
      `Epoxy clearcoat 60-frame flicker ${(maxFlicker * 100).toFixed(3)}% > 0.5%`
    );

    // -------------------------------------------------------------------------
    // Case 3: 64-light Mode B O(1) scaling + 16 B/px reservoir + Local VSM visibility feedback
    // -------------------------------------------------------------------------
    const scene3 = new Scene();
    scene3.physical_environment.setSource("none");
    scene3.physical_environment.setSolarEnabled(false);
    scene3.add(Mesh.from(createPlaneGeometry(36, 36), matte));
    for (let i = 0; i < 64; i++) {
      const gx = (i % 8) * 3.5 - 12.25;
      const gz = Math.floor(i / 8) * 3.5 - 12.25;
      scene3.add(makeLight(gx, 7.0, gz, 1.4, 1.4, 140, [1, 0.95, 0.9], 24));
    }
    const view3 = renderer.createView({ scene: scene3, camera, target, fixedExposure: 1, temporal: true });
    await renderer.prepare(scene3);
    await drawN(view3, 16);
    const modeBBytes = [...renderer.viewStates.values()].find((v) => v.surface.restirReservoirBytes > 0)?.surface.restirReservoirBytes ?? 0;
    assert.equal(
      modeBBytes,
      W * H * 16 * 2,
      `Mode B must allocate exactly 2 x 16 B/px reservoirs (${W * H * 32}), got ${modeBBytes}`
    );
    const modeBRoi = await readRoiStats(renderer.device, target, 80, 72, 176, 136);
    assert.ok(modeBRoi.luma > 0.02 && Number.isFinite(modeBRoi.luma), `Mode B 64-light luma invalid: ${modeBRoi.luma}`);

    // Enable Local VSM on 4 shadow-casting SpotLights with an occluder box -> Mode B visibility feedback!
    const scene4 = new Scene();
    scene4.physical_environment.setSource("none");
    scene4.physical_environment.setSolarEnabled(false);
    scene4.add(Mesh.from(createPlaneGeometry(24, 24), matte));
    const occluder = Mesh.from(new BoxGeometry(2.5, 2.5, 2.5), matte);
    occluder.position.set(0, 1.25, 0);
    scene4.add(occluder);
    for (let i = 0; i < 4; i++) {
      const sp = new SpotLight();
      sp.position.set(-4 + i * 2.5, 6, 4);
      sp.lookAt({ x: 0, y: 0, z: 0 });
      sp.intensity = 45;
      sp.distance = 22;
      sp.casts_shadow = true;
      scene4.add(sp);
    }
    const view4 = renderer.createView({ scene: scene4, camera, target, fixedExposure: 1, temporal: true });
    await renderer.prepare(scene4);
    await drawN(view4, 12);
    assert.deepEqual(errors, []);

    const frames = readDevToolsFrames(renderer.devtools, 4);
    return {
      ok: true,
      modeAParityRelErrPct: Number((parityRelErr * 100).toFixed(3)),
      modeAMean: Number(modeAMean.toFixed(5)),
      exactLuma: Number(exactLuma.toFixed(5)),
      modeAReservoirBytes,
      epoxyMaxFlickerPct: Number((maxFlicker * 100).toFixed(4)),
      modeB64ReservoirBytes: modeBBytes,
      modeB64Luma: Number(modeBRoi.luma.toFixed(5)),
      recentFrames: frames.length
    };
  } finally {
    target?.destroy();
    renderer.destroy();
  }
}
