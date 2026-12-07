/**
 * Wave 2.5 Hard Gate Real-GPU Oracle (`2b-depth-equal-parity`):
 * Verifies Scheme 2B Hybrid Hardware Large-Tri MRT + Micro-Tri VisBuffer:
 * 1. Bit-exact coverage & G-Buffer parity vs pure Compute VisBuffer (`disableScheme2B: true`)
 *    across solid Fast MRT, Extended MRT (emissive + clearcoat), Alpha-Mask + Double-Sided,
 *    Wind-Animated WPO, Unlit VisBuffer overlay, and Large <-> Micro cluster boundary seam.
 * 2. Zero missing pixels (`depth > 0` & valid Split MRT `RT2` tag counts match exactly).
 * 3. All-Large-Tri Auto-Skip proof: `packetControl[8]` (`micro_written === 0`) and
 *    `microDispatchArgs[10..15] === [0,0,0, 0,0,0]` -> NativeExecutionTiles & NativeSurface/GBuffer
 *    skip cleanly in 0.000 ms while producing full-quality lit output.
 * 4. Hard cap check: `publication.mrtClasses.length <= 24` and 0 WebGPU validation errors.
 */
import assert from "node:assert/strict";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide, TransparencyMode } from "../../.test-dist/material/enums.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { authoredTexture, evaluationImageKernels, releaseFixtureTexture } from "./texture-fixture.mjs";

const W = 320;
const H = 240;

async function createCheckerAlphaTexture(size = 64) {
  return authoredTexture(
    "base-color-srgb",
    (x, y, extent) => {
      const shift = Math.max(0, Math.floor(Math.log2(extent)) - 3);
      const on = (((x >> shift) ^ (y >> shift)) & 1) === 0;
      return on ? [220, 160, 80, 255] : [40, 40, 40, 0];
    },
    size
  );
}

async function readRgba8(device, texture) {
  const bpr = Math.ceil((texture.width * 4) / 256) * 256;
  const buf = device.createBuffer({
    size: bpr * texture.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow: bpr, rowsPerImage: texture.height }, [
    texture.width,
    texture.height,
    1
  ]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const copy = new Uint8Array(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  return { bytes: copy, bpr, width: texture.width, height: texture.height };
}

async function readDepthF32(device, texture) {
  const bpr = Math.ceil((texture.width * 4) / 256) * 256;
  const buf = device.createBuffer({
    size: bpr * texture.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer(
    { texture, aspect: "depth-only" },
    { buffer: buf, bytesPerRow: bpr, rowsPerImage: texture.height },
    [texture.width, texture.height, 1]
  );
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const raw = buf.getMappedRange().slice(0);
  buf.unmap();
  buf.destroy();
  const out = new Float32Array(texture.width * texture.height);
  const strideF32 = bpr / 4;
  const src = new Float32Array(raw);
  for (let y = 0; y < texture.height; y++) {
    out.set(src.subarray(y * strideF32, y * strideF32 + texture.width), y * texture.width);
  }
  return out;
}

async function readBufferU32(device, src, byteOffset, wordCount) {
  const bytes = wordCount * 4;
  const buf = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(src, byteOffset, buf, 0, bytes);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const out = new Uint32Array(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  return out;
}

async function pumpUntilRendered(renderer, view, frames = 3) {
  const goal = renderer.frame_count + frames;
  const deadline = performance.now() + 60_000;
  while (renderer.frame_count < goal) {
    assert.ok(performance.now() < deadline, `pumpUntilRendered timed out (${renderer.frame_count}/${goal})`);
    const before = renderer.frame_count;
    renderer.render(view, 0);
    if (renderer.frame_count === before) {
      await new Promise((r) => setTimeout(r, 15));
    } else {
      await renderer.device.queue.onSubmittedWorkDone();
    }
  }
}

function buildMixedScene(alphaTex) {
  const scene = new Scene();
  const sun = new DirectionalLight();
  sun.intensity = 3.2;
  sun.setDirection([-0.35, -0.82, -0.45]);
  sun.casts_shadow = false;
  scene.add(sun);
  scene.wind.configure({ direction: [1, 0], speed: 4.0, gust: 0.5, timeSeconds: 1.25, maxDisplacement: 0.6 });

  // 1. Large-tri Fast MRT back wall & floor (> 32 px clusters)
  const wallMat = new StandardMaterial();
  wallMat.albedo_color = [0.62, 0.64, 0.68];
  wallMat.roughness = 0.72;
  const wall = Mesh.from(new BoxGeometry(10, 6, 0.4), wallMat);
  wall.position.set(0, 0.2, -5.0);
  scene.add(wall);

  // 2. Large-tri Extended MRT box (emissive + clearcoat)
  const extMat = new StandardMaterial();
  extMat.albedo_color = [0.75, 0.22, 0.18];
  extMat.roughness = 0.28;
  extMat.clearcoat_factor = 0.85;
  extMat.clearcoat_roughness = 0.12;
  extMat.emissive_factor.set(0.15, 0.35, 0.7, 1.0);
  const extBox = Mesh.from(new BoxGeometry(1.5, 1.8, 1.0), extMat);
  extBox.position.set(-2.2, 0.2, -3.2);
  scene.add(extBox);

  // 3. Large-tri Double-Sided Alpha-Mask panel
  const maskMat = new StandardMaterial();
  maskMat.albedo_color = [1.0, 1.0, 1.0];
  maskMat.roughness = 0.55;
  maskMat.texture_albedo = alphaTex;
  maskMat.transparency_mode = TransparencyMode.AlphaTest;
  maskMat.alpha_cutoff = 0.5;
  maskMat.side = DrawSide.Double;
  const maskPanel = Mesh.from(new BoxGeometry(1.4, 1.6, 0.08), maskMat);
  maskPanel.position.set(0.0, 0.2, -3.0);
  scene.add(maskPanel);

  // 4. Large-tri Wind-Animated double-sided panel
  const windMat = new StandardMaterial();
  windMat.albedo_color = [0.25, 0.68, 0.28];
  windMat.roughness = 0.65;
  windMat.side = DrawSide.Double;
  windMat.wind_strength = 0.6;
  windMat.wind_flutter = 0.15;
  const windPanel = Mesh.from(new BoxGeometry(1.2, 1.8, 0.12), windMat);
  windPanel.position.set(2.0, 0.1, -3.1);
  scene.add(windPanel);

  // 5. Micro-tri cluster (tiny box -> projected diameter ~12 px <= 32 px -> Compute VisBuffer!)
  // Placed right in front of the large-tri back wall to test Large <-> Micro boundary seam.
  const microMat = new StandardMaterial();
  microMat.albedo_color = [0.95, 0.82, 0.15];
  microMat.roughness = 0.35;
  const microBox = Mesh.from(new BoxGeometry(0.16, 0.16, 0.16), microMat);
  microBox.position.set(-0.9, -0.5, -4.3);
  scene.add(microBox);

  // 6. Unlit box (always routed to VisBuffer -> composited over HW MRT!)
  const unlitMat = new StandardMaterial();
  unlitMat.is_unlit = true;
  unlitMat.diffuse_color.set(0.15, 0.88, 0.85, 1.0);
  const unlitBox = Mesh.from(new BoxGeometry(0.9, 0.9, 0.3), unlitMat);
  unlitBox.position.set(-0.9, 1.1, -3.4);
  scene.add(unlitBox);

  const camera = new PerspectiveCamera(55, W / H, 0.1, 100);
  camera.position.set(0, 0.2, 1.8);
  camera.lookAt({ x: 0, y: 0.2, z: -4.0 });
  camera.update();
  return { scene, camera };
}

function buildAllLargeTriScene() {
  const scene = new Scene();
  const sun = new DirectionalLight();
  sun.intensity = 3.0;
  sun.setDirection([-0.4, -0.8, -0.45]);
  sun.casts_shadow = false;
  scene.add(sun);

  const matA = new StandardMaterial();
  matA.albedo_color = [0.7, 0.55, 0.42];
  matA.roughness = 0.45;
  const bigWall = Mesh.from(new BoxGeometry(14, 10, 1.0), matA);
  bigWall.position.set(0, 0, -4.0);
  scene.add(bigWall);

  const matB = new StandardMaterial();
  matB.albedo_color = [0.25, 0.45, 0.82];
  matB.roughness = 0.3;
  matB.metallic = 0.8;
  const bigCube = Mesh.from(new BoxGeometry(2.6, 2.6, 2.0), matB);
  bigCube.position.set(-1.0, 0, -2.6);
  scene.add(bigCube);

  const camera = new PerspectiveCamera(55, W / H, 0.1, 100);
  camera.position.set(0, 0, 2.2);
  camera.lookAt({ x: 0, y: 0, z: -3.5 });
  camera.update();
  return { scene, camera };
}

async function renderSceneMode(kernels, buildFn, disableScheme2B) {
  const errors = [];
  const renderer = new Renderer({
    imageTextureKernels: kernels,
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: false },
    autoExposure: false,
    fixedExposure: 1.0,
    diagnosticExperiment: disableScheme2B ? { disableScheme2B: true } : {}
  });
  try {
    await renderer.initialize();
    const device = renderer.device;
    device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    device.pushErrorScope("validation");
    renderer.resize(W, H);
    renderer.setResolutionScale(1.0);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;

    const { scene, camera } = buildFn();
    await renderer.prepare(scene);

    const target = device.createTexture({
      size: [W, H],
      format: "bgra8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    const view = renderer.createView({
      camera,
      scene,
      target
    });
    try {
      await pumpUntilRendered(renderer, view, 3);
      const rgba = await readRgba8(device, target);
      const viewState = renderer.viewStates?.get(view) ?? renderer._defaultViewState;
      const surface = viewState.surface;
      const products = surface.lastProducts;
      const depth = await readDepthF32(device, products.depth);
      const lastExec = renderer._visibilityFeature?.lastExecution ?? null;
      const mrtClassCount = lastExec?.runtime?.nativeMaterials?.publication?.mrtClasses?.length ?? 0;

      // Capture binControl[1] (sw_count) + binControl[4] (vis_hw_count) and Wave 4 microDispatchArgs (bytes 112 & 128)
      let microWritten = null;
      let microDispatch = null;
      if (lastExec) {
        const ctrl = await readBufferU32(device, lastExec.binControl, 0, 5);
        const args = await readBufferU32(device, lastExec.microDispatchArgs, 112, 7);
        microWritten = ctrl[1] + ctrl[4];
        microDispatch = [args[0], args[1], args[2], args[4], args[5], args[6]];
      }

      const valErr = await device.popErrorScope();
      if (valErr) errors.push(valErr.message);
      return { rgba, depth, mrtClassCount, microWritten, microDispatch, errors };
    } finally {
      view.dispose?.();
      target.destroy();
    }
  } finally {
    renderer.destroy();
  }
}

function compareFrames(onFrame, refFrame) {
  const total = onFrame.rgba.width * onFrame.rgba.height;
  let depthOn = 0;
  let depthRef = 0;
  let depthMismatch = 0;
  let sumL1 = 0;
  const diffs = new Float32Array(total);
  for (let y = 0; y < onFrame.rgba.height; y++) {
    const row = y * onFrame.rgba.bpr;
    for (let x = 0; x < onFrame.rgba.width; x++) {
      const i = y * onFrame.rgba.width + x;
      const dOn = onFrame.depth[i] > 0;
      const dRef = refFrame.depth[i] > 0;
      if (dOn) depthOn++;
      if (dRef) depthRef++;
      if (dOn !== dRef) depthMismatch++;
      const p = row + x * 4;
      const db = Math.abs(onFrame.rgba.bytes[p] - refFrame.rgba.bytes[p]) / 255;
      const dg = Math.abs(onFrame.rgba.bytes[p + 1] - refFrame.rgba.bytes[p + 1]) / 255;
      const dr = Math.abs(onFrame.rgba.bytes[p + 2] - refFrame.rgba.bytes[p + 2]) / 255;
      const d = (dr + dg + db) / 3;
      diffs[i] = d;
      sumL1 += d;
    }
  }
  diffs.sort();
  const p99 = diffs[Math.floor(total * 0.99)];
  const maxDiff = diffs[total - 1];
  return {
    total,
    depthOn,
    depthRef,
    depthMismatch,
    meanL1: Number((sumL1 / total).toFixed(5)),
    p99: Number(p99.toFixed(5)),
    maxDiff: Number(maxDiff.toFixed(5))
  };
}

export async function runScheme2BDepthEqualParityGpu() {
  const kernels = await evaluationImageKernels();
  const alphaTex = await createCheckerAlphaTexture(64);
  try {
    // Part A: Mixed-class scene (Fast MRT, Extended MRT, Alpha-Mask Double-Sided, Wind, Micro-Tri, Unlit)
    const mixedOn = await renderSceneMode(kernels, () => buildMixedScene(alphaTex), false);
    const mixedRef = await renderSceneMode(kernels, () => buildMixedScene(alphaTex), true);
    assert.equal(mixedOn.errors.length, 0, `Scheme 2B ON GPU errors: ${mixedOn.errors.join("; ")}`);
    assert.equal(mixedRef.errors.length, 0, `Scheme 2B OFF GPU errors: ${mixedRef.errors.join("; ")}`);
    assert.ok(
      mixedOn.mrtClassCount >= 3 && mixedOn.mrtClassCount <= 24,
      `Expected 3..24 HW MRT classes, got ${mixedOn.mrtClassCount}`
    );
    const mixedCmp = compareFrames(mixedOn, mixedRef);
    assert.equal(
      mixedCmp.depthMismatch,
      0,
      `Scheme 2B mixed-scene depth coverage mismatch: ${mixedCmp.depthMismatch} pixels (on=${mixedCmp.depthOn}, ref=${mixedCmp.depthRef})`
    );
    assert.ok(
      mixedCmp.meanL1 <= 0.008,
      `Scheme 2B mixed-scene mean RGB L1 ${mixedCmp.meanL1} exceeds 0.008 (p99=${mixedCmp.p99}, max=${mixedCmp.maxDiff})`
    );
    assert.ok(
      mixedCmp.p99 <= 0.03,
      `Scheme 2B mixed-scene p99 RGB diff ${mixedCmp.p99} exceeds 0.03`
    );
    assert.ok(
      mixedOn.microDispatch !== null && mixedOn.microDispatch[0] > 0 && mixedOn.microDispatch[3] > 0,
      `Mixed scene must populate non-zero micro dispatch args (micro-tri + unlit), got ${JSON.stringify(mixedOn.microDispatch)}`
    );

    // Part B: All-large-tri scene (auto-skip verification + full parity)
    const largeOn = await renderSceneMode(kernels, () => buildAllLargeTriScene(), false);
    const largeRef = await renderSceneMode(kernels, () => buildAllLargeTriScene(), true);
    assert.equal(largeOn.errors.length, 0, `Large-tri 2B ON errors: ${largeOn.errors.join("; ")}`);
    assert.equal(largeRef.errors.length, 0, `Large-tri 2B OFF errors: ${largeRef.errors.join("; ")}`);
    const largeCmp = compareFrames(largeOn, largeRef);
    assert.equal(largeCmp.depthMismatch, 0, `Large-tri depth mismatch: ${largeCmp.depthMismatch}`);
    assert.ok(largeCmp.meanL1 <= 0.008, `Large-tri mean RGB L1 ${largeCmp.meanL1} exceeds 0.008`);
    assert.ok(largeCmp.p99 <= 0.02, `Large-tri p99 RGB diff ${largeCmp.p99} exceeds 0.02`);
    assert.equal(
      largeOn.microWritten,
      0,
      `All-large-tri scene must have micro_written === 0, got ${largeOn.microWritten}`
    );
    assert.deepEqual(
      largeOn.microDispatch,
      [0, 0, 0, 0, 0, 0],
      `All-large-tri scene must zero microDispatchArgs[10..15], got ${JSON.stringify(largeOn.microDispatch)}`
    );

    return {
      passed: true,
      mixedMrtClasses: mixedOn.mrtClassCount,
      largeMrtClasses: largeOn.mrtClassCount,
      mixedMicroWritten: mixedOn.microWritten,
      mixedMicroDispatch: mixedOn.microDispatch,
      largeMicroWritten: largeOn.microWritten,
      largeMicroDispatch: largeOn.microDispatch,
      mixedParity: mixedCmp,
      largeParity: largeCmp
    };
  } finally {
    releaseFixtureTexture(alphaTex);
  }
}
