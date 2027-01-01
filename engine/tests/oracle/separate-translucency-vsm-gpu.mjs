import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { Texture, TextureImage } from "../../.test-dist/texture/Texture.js";
import { Sampler2D } from "../../.test-dist/texture/Sampler2D.js";

const W = 256;
const H = 192;

function createQuad(halfW, halfH) {
  return new Geometry({
    sourceId: `sep-vsm-quad-${halfW}x${halfH}`,
    indices: [0, 1, 2, 0, 2, 3],
    attributes: [
      { semantic: "position", componentCount: 3, data: new Float32Array([-halfW, -halfH, 0, halfW, -halfH, 0, halfW, halfH, 0, -halfW, halfH, 0]) },
      { semantic: "normal", componentCount: 3, data: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]) }
    ]
  });
}

async function readTextureBytes(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const buf = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow }, [width, height]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(buf.getMappedRange());
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) out.set(src.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
  buf.unmap();
  buf.destroy();
  return out;
}

function roiMeanRgb(bytes, width, x0, y0, x1, y1) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * width + x) * 4;
    r += bytes[i]; g += bytes[i + 1]; b += bytes[i + 2]; n++;
  }
  return [r / n, g / n, b / n];
}

/**
 * Regression gate for the 2026-12-10 Cycles parity baseline P1-4: with the directional VSM active, the VSM
 * transparent receiver demand runs a selection-only pass over the transparent view geometry first. The
 * cached selection must still be routed + binned for the Separate Translucency forward draws; before the fix
 * every transparent draw count stayed zero and alpha-blend glass disappeared whenever VSM was enabled.
 */
export async function runSeparateTranslucencyVsmGpu() {
  const canvas = new OffscreenCanvas(W, H);
  const renderer = new Renderer({
    enableVsm: true,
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
        if (performance.now() > deadline) throw new Error("Separate translucency VSM oracle timeout");
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 2));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
    };

    // Lit, shadow-receiving background under an authored sun so the directional VSM (and its transparent
    // receiver demand) is part of the frame.
    const bgMat = new StandardMaterial();
    bgMat.diffuse_color.set(0.6, 0.45, 0.3, 1.0);
    bgMat.roughness_factor = 0.9;
    const glassMat = new StandardMaterial();
    glassMat.is_unlit = true;
    glassMat.transparency_mode = 2; // Transparent, default transparency_order "separate"
    glassMat.diffuse_color.set(0.1, 0.75, 1.0, 0.45);

    const scene = new Scene();
    // Authored source needs an environment map: constant linear 0.08 (half float), as in gi-lab.
    const envSampler = Sampler2D.uint16(4, 16, 16);
    envSampler.data.fill(0x2d1f);
    const envImage = TextureImage.fromSampler2D(envSampler);
    envImage.color_space = 2;
    scene.lights.environment = Texture.from(envImage);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun([0.3, 0.8, 0.52], [3, 3, 3]);
    const bgMesh = Mesh.from(createQuad(6, 4), bgMat);
    bgMesh.position.set(0, 0, -2);
    scene.add(bgMesh);
    const glassMesh = Mesh.from(createQuad(1.2, 1.2), glassMat);
    glassMesh.castShadow = false;
    glassMesh.position.set(12, 0, 0);
    scene.add(glassMesh);
    const view = renderer.createView({ scene, camera, target, fixedExposure: 1, temporal: true });

    await renderer.prepare(scene);
    await drawN(view, 12);
    const stages = renderer.mainFrameGraphEvidence().dump.passes.filter(p=>!p.culled).map(p=>p.name);
    assert.ok(stages.some(name=>/^VSM\//.test(name)), `directional VSM must be active, stages=${stages.join(",")}`);
    assert.ok(stages.includes("Transparency/separate translucency"), "separate translucency stage must be active");
    const bg = roiMeanRgb(await readTextureBytes(renderer.device, target, W, H), W, 112, 80, 144, 112);

    glassMesh.position.set(0, 0, 0);
    await drawN(view, 8);
    const glass = roiMeanRgb(await readTextureBytes(renderer.device, target, W, H), W, 112, 80, 144, 112);
    assert.ok(
      glass[2] - bg[2] > 35,
      `Separate Translucency glass missing with VSM active: glass=${glass.map(Math.round)} bg=${bg.map(Math.round)}`
    );
    return { ok: true, stages: stages.filter((s) => /vsm|translucen/i.test(s)), bg: bg.map(Math.round), glass: glass.map(Math.round) };
  } finally {
    target?.destroy();
    renderer.destroy();
  }
}
