import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { GroundCoverLayer, GroundCoverSurface } from "../../.test-dist/render/foliage/GroundCover.js";

/**
 * M3 Real-GPU Production Oracle (`bend-sss-contact`):
 * Verifies Sony/Bend Studio Wavefront Screen-Space Contact Shadows (Scope 334)
 * integrated into both OpaqueDirectionalLight (Scope 299) and Channel B GroundCover (Scope 335).
 */

async function readTextureRgba8(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const staging = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const enc = device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([enc.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const src = new Uint8Array(staging.getMappedRange());
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      out.set(src.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
    }
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

async function encodePngBase64(pixels, width, height) {
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function stitchSideBySide(left, right, w, h) {
  const out = new Uint8Array(w * 2 * h * 4);
  for (let y = 0; y < h; y++) {
    out.set(left.subarray(y * w * 4, (y + 1) * w * 4), y * w * 2 * 4);
    out.set(right.subarray(y * w * 4, (y + 1) * w * 4), (y * w * 2 + w) * 4);
  }
  return out;
}

function boxLuma(pixels, width, x0, y0, x1, y1) {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      sum += (0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2]) / 255;
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

export async function runBendSssContactGpu() {
  const W = 512;
  const H = 384;
  const errors = [];
  const images = [];

  const renderer = new Renderer({
    autoExposure: false,
    fixedExposure: 1.5,
    enableVsm: true,
    enablePhysicalEnvironment: true,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false }
  });
  const context = new OffscreenCanvas(W, H).getContext("webgpu");
  await renderer.initialize({ context });
  renderer.device.addEventListener("uncapturederror", (e) => errors.push(`M3-BendSSS: ${e.error.message}`));
  renderer.resize(W, H);
  renderer.fsr3_enabled = false;
  renderer.bloom_enabled = false;
  renderer.temporal_jitter_enabled = false;

  const target = renderer.device.createTexture({
    label: "M3 bend sss oracle target",
    size: [W, H],
    format: "rgba8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
  });

  const scene = new Scene();
  scene.physical_environment.setSource("physical");
  scene.physical_environment.setSolarEnabled(true);
  const setSunDir = (dir, irr = [5.8, 5.5, 5.0]) => {
    const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    scene.physical_environment.setSun([dir[0] / len, dir[1] / len, dir[2] / len], irr);
  };
  setSunDir([0.86, 0.36, 0.35]);

  const floorMat = new StandardMaterial();
  floorMat.diffuse_color.set(0.68, 0.66, 0.60, 1);
  floorMat.roughness_factor = 0.85;
  const floor = new Mesh(new BoxGeometry(60, 0.2, 60), floorMat);
  floor.position.set(0, -0.1, 0);
  floor.receiveShadow = true;
  floor.castShadow = false;
  scene.add(floor);

  // Thin 6 cm rods with castShadow = false -> isolates Bend SSS contact shadow from VSM
  const rodMat = new StandardMaterial();
  rodMat.diffuse_color.set(0.22, 0.24, 0.28, 1);
  rodMat.roughness_factor = 0.5;
  const rodGeo = new BoxGeometry(0.06, 0.65, 0.06);
  for (let i = 0; i < 4; i++) {
    const rod = new Mesh(rodGeo, rodMat);
    rod.position.set(-0.6 + i * 0.75, 0.325, -0.6 + i * 0.15);
    rod.castShadow = false;
    rod.receiveShadow = true;
    scene.add(rod);
  }

  const camera = new PerspectiveCamera({ fovDegrees: 42, near: 0.1, far: 150, aspect: W / H });
  camera.position.set(0.3, 2.2, 4.4);
  camera.lookAt({ x: 0.0, y: 0.15, z: -0.4 });
  camera.update();

  const view = renderer.createView({ scene, camera, target, fixedExposure: 1.5, temporal: false });

  const renderFrames = async (frames = 2) => {
    await renderer.prepare(scene);
    const goal = renderer.frame_count + frames;
    while (renderer.frame_count < goal) {
      renderer.render(view);
      await new Promise((r) => setTimeout(r, 8));
    }
    await renderer.device.queue.onSubmittedWorkDone();
    assert.deepEqual(errors, []);
    return await readTextureRgba8(renderer.device, target, W, H);
  };

  try {
    // 1. Bend SSS OFF
    scene.contactShadows.enabled = false;
    const offPixels = await renderFrames(3);

    // 2. Bend SSS ON (off-screen raking sun, default production parameters)
    scene.contactShadows.enabled = true;
    const onPixels = await renderFrames(2);

    let shadowDarkenedPx = 0;
    let maxDrop = 0;
    for (let y = Math.floor(H * 0.38); y < Math.floor(H * 0.78); y++) {
      for (let x = Math.floor(W * 0.12); x < Math.floor(W * 0.76); x++) {
        const i = (y * W + x) * 4;
        const lOff = (0.2126 * offPixels[i] + 0.7152 * offPixels[i + 1] + 0.0722 * offPixels[i + 2]) / 255;
        const lOn = (0.2126 * onPixels[i] + 0.7152 * onPixels[i + 1] + 0.0722 * onPixels[i + 2]) / 255;
        const drop = lOff - lOn;
        if (drop > 0.08) shadowDarkenedPx++;
        if (drop > maxDrop) maxDrop = drop;
      }
    }
    assert.ok(shadowDarkenedPx > 350, `Expected crisp contact shadows (>350 darkened px), got ${shadowDarkenedPx}`);
    assert.ok(maxDrop > 0.18, `Expected strong contact shadow contrast (>0.18 luma drop), got ${maxDrop.toFixed(3)}`);

    // Open sunlit floor must have zero false striations / self-shadowing
    const openOff = boxLuma(offPixels, W, Math.floor(W * 0.76), Math.floor(H * 0.78), W - 10, H - 10);
    const openOn = boxLuma(onPixels, W, Math.floor(W * 0.76), Math.floor(H * 0.78), W - 10, H - 10);
    const openRatio = openOn / Math.max(openOff, 1e-4);
    assert.ok(openRatio >= 0.97, `Open sunlit floor darkened by false self-shadowing: ratio=${openRatio.toFixed(4)}`);

    // Screen border margin must have zero off-screen clamp artifacts
    const borderOff = boxLuma(offPixels, W, 0, Math.floor(H * 0.70), 8, H - 8);
    const borderOn = boxLuma(onPixels, W, 0, Math.floor(H * 0.70), 8, H - 8);
    const borderRatio = borderOn / Math.max(borderOff, 1e-4);
    assert.ok(borderRatio >= 0.95, `Screen left border has off-screen clamp artifact: ratio=${borderRatio.toFixed(4)}`);

    // 3. On-screen sun test
    setSunDir([0.1, 0.25, -0.96], [5.5, 5.1, 4.5]);
    const onScreenPixels = await renderFrames(2);

    // 4. Grass + Bend SSS integrated grounding test
    setSunDir([0.86, 0.36, 0.35]);
    scene.setGroundCoverSurface(
      GroundCoverSurface.flat({ y: 0, sizeX: 30, sizeZ: 30, groundColor: [0.45, 0.42, 0.36] })
    );
    scene.addGroundCoverLayer(
      new GroundCoverLayer({
        name: "contact-grass",
        cellSize: 0.16,
        bladesPerCell: 2,
        maxDistance: 20,
        fadeStartDistance: 15,
        lodDistance: 10,
        bladeWidth: 0.055,
        bladeHeight: 0.38
      })
    );
    scene.contactShadows.enabled = false;
    const grassOff = await renderFrames(2);
    scene.contactShadows.enabled = true;
    const grassOn = await renderFrames(2);

    const grassLumaOff = boxLuma(grassOff, W, 64, Math.floor(H * 0.55), W - 64, H - 20);
    const grassLumaOn = boxLuma(grassOn, W, 64, Math.floor(H * 0.55), W - 64, H - 20);
    const grassRatio = grassLumaOn / Math.max(grassLumaOff, 1e-4);
    assert.ok(
      grassRatio < 0.97,
      `Expected Bend SSS to ground procedural grass (ratio=${grassRatio.toFixed(4)})`
    );

    images.push(
      {
        name: "m3-bend-sss-off-vs-on",
        pngBase64: await encodePngBase64(stitchSideBySide(offPixels, onPixels, W, H), W * 2, H)
      },
      {
        name: "m3-bend-sss-onscreen-sun",
        pngBase64: await encodePngBase64(onScreenPixels, W, H)
      },
      {
        name: "m3-bend-sss-grass-off-vs-on",
        pngBase64: await encodePngBase64(stitchSideBySide(grassOff, grassOn, W, H), W * 2, H)
      }
    );

    return {
      passed: true,
      shadowDarkenedPx,
      maxShadowLumaDrop: Number(maxDrop.toFixed(4)),
      openFloorRatio: Number(openRatio.toFixed(4)),
      borderRatio: Number(borderRatio.toFixed(4)),
      grassLumaOff: Number(grassLumaOff.toFixed(4)),
      grassLumaOn: Number(grassLumaOn.toFixed(4)),
      grassGroundingRatio: Number(grassRatio.toFixed(4)),
      gpuErrorCount: errors.length,
      images
    };
  } finally {
    target.destroy();
    renderer.destroy();
  }
}
