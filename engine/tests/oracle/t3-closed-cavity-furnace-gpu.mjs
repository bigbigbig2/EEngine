import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { NativeSurface } from "../../.test-dist/render/surface/NativeSurface.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { GeometryBuilder } from "../../.test-dist/geometry/GeometryBuilder.js";
import { Attribute } from "../../.test-dist/geometry/Attribute.js";
import { GeometryAttribute } from "../../.test-dist/geometry/GeometryAttribute.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Color } from "../../.test-dist/core/Color.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { detectClosedCavityFurnace } from "../../../tools/diagnostics/detectors/furnace.mjs";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, constantEnvironment } from "./reference/gi-scene-reference.mjs";

/**
 * T3 Real-GPU Closed-Cavity Multi-Bounce White Furnace Oracle (`t3-closed-cavity-furnace`):
 *
 * Physics / Analytic Ground Truth (Kirchhoff white-furnace equilibrium):
 *   - Sealed 10m x 6m x 10m interior box (0.8m thick walls; zero sky/sun leak; external authored
 *     environment = black [0,0,0]).
 *   - All 6 cavity walls are pure Lambertian reflectors with albedo rho = 0.5, specular_factor = 0,
 *     and uniform diffuse emission L_e = 0.5. Exact multi-bounce equilibrium radiance is:
 *       L_expected = L_e / (1 - rho) = 0.5 / (1 - 0.5) = 1.0
 *     (converges exponentially: 1 - 0.5^10 = 0.99902 in 10 bounces).
 *   - Six passive, non-emissive (L_e = 0) albedo-1.0 test spheres float inside the cavity across all
 *     3 `detectClosedCavityFurnace` roughness cohorts:
 *       mirror [0.00, 0.15): r = 0.06  (dielectric + metal)
 *       glossy [0.15, 0.45): r = 0.28  (dielectric + metal, right in SSSR <-> GI handoff zone)
 *       rough  [0.45, 1.00]: r = 0.75  (dielectric + metal)
 *     By thermodynamic equilibrium, every passive albedo-1.0 surface inside an L = 1.0 isothermal
 *     cavity must reflect exact radiance L = 1.0 regardless of roughness or metallicity.
 *
 * Evaluated with the single-source detector `tools/diagnostics/detectors/furnace.mjs#detectClosedCavityFurnace`:
 *   1. Production stack (`GI = ON [performance], SSSR = ON [low-rate], AO = ON [fast]`).
 *   2. Diagnostic ablation A (`GI = ON, SSSR = ON, AO = OFF`) — isolates AO x GI/SSSR occlusion.
 *   3. Diagnostic ablation B (`GI = ON, SSSR = OFF, AO = OFF`) — isolates pure GI specular/diffuse.
 */

const WIDTH = 512;
const HEIGHT = 320;

function rec2020ToRec709(r20, g20, b20) {
  return [
    1.660490394 * r20 - 0.587639093 * g20 - 0.072851598 * b20,
    -0.12454997 * r20 + 1.13289988 * g20 - 0.008347965 * b20,
    -0.018151119 * r20 - 0.100578725 * g20 + 1.11872983 * b20
  ];
}

function buildSphereGeometry(cols = 48, rows = 24) {
  const pos = [];
  const norm = [];
  const uv = [];
  const idx = [];
  for (let r = 0; r <= rows; r++) {
    const phi = (r / rows) * Math.PI;
    for (let c = 0; c <= cols; c++) {
      const th = (c / cols) * Math.PI * 2;
      const x = Math.sin(phi) * Math.cos(th);
      const y = Math.cos(phi);
      const z = Math.sin(phi) * Math.sin(th);
      pos.push(x, y, z);
      norm.push(x, y, z);
      uv.push(c / cols, r / rows);
    }
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      const b = a + cols + 1;
      if (r > 0) idx.push(a, a + 1, b);
      if (r < rows - 1) idx.push(a + 1, b + 1, b);
    }
  }
  const builder = new GeometryBuilder();
  builder.name = "ClosedCavityFurnaceSphere";
  builder.index = Attribute.from(new Uint32Array(idx), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(pos), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(norm), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uv), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `t3-cavity-sphere:${cols}x${rows}` }));
}

function cameraPixelRay(camera, px, py, width, height) {
  const ndcX = ((px + 0.5) / width) * 2 - 1;
  const ndcY = 1 - ((py + 0.5) / height) * 2;
  const tanHalfY = Math.tan((camera.fovDegrees * Math.PI) / 360);
  const tanHalfX = tanHalfY * camera.aspect;
  const vx = ndcX * tanHalfX;
  const vy = ndcY * tanHalfY;
  const vz = -1.0;
  const vm = camera.viewMatrix;
  const wm = camera.worldMatrix;
  const dx = vm[0] * vx + vm[1] * vy + vm[2] * vz;
  const dy = vm[4] * vx + vm[5] * vy + vm[6] * vz;
  const dz = vm[8] * vx + vm[9] * vy + vm[10] * vz;
  const len = Math.hypot(dx, dy, dz);
  return {
    origin: [wm[12], wm[13], wm[14]],
    dir: [dx / len, dy / len, dz / len]
  };
}

function raySphereT(origin, dir, center, radius) {
  const ocx = origin[0] - center[0];
  const ocy = origin[1] - center[1];
  const ocz = origin[2] - center[2];
  const b = ocx * dir[0] + ocy * dir[1] + ocz * dir[2];
  const c = ocx * ocx + ocy * ocy + ocz * ocz - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return null;
  const t = -b - Math.sqrt(disc);
  return t > 1e-4 ? t : null;
}

async function readHdrRec709(device, hdrTex) {
  assert.ok(hdrTex, "NativeSurface HDR texture was not captured");
  await device.queue.onSubmittedWorkDone();
  const pitch = Math.ceil((hdrTex.width * 8) / 256) * 256;
  const buf = device.createBuffer({
    size: pitch * hdrTex.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: hdrTex }, { buffer: buf, bytesPerRow: pitch }, [hdrTex.width, hdrTex.height]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const raw = new Uint16Array(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  const rowU16 = pitch / 2;
  const rgb = new Float32Array(hdrTex.width * hdrTex.height * 3);
  let nonFinite = 0;
  for (let y = 0; y < hdrTex.height; y++) {
    for (let x = 0; x < hdrTex.width; x++) {
      const s = y * rowU16 + x * 4;
      const d = (y * hdrTex.width + x) * 3;
      const r20 = decodeFloat16(raw[s]);
      const g20 = decodeFloat16(raw[s + 1]);
      const b20 = decodeFloat16(raw[s + 2]);
      const [r, g, b] = rec2020ToRec709(r20, g20, b20);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        nonFinite++;
      }
      rgb[d] = r;
      rgb[d + 1] = g;
      rgb[d + 2] = b;
    }
  }
  return { width: hdrTex.width, height: hdrTex.height, rgb, nonFinite };
}

function buildMasks(camera, spheres, width, height) {
  const n = width * height;
  const allMask = new Uint8Array(n);
  const dielecMask = new Uint8Array(n);
  const metalMask = new Uint8Array(n);
  const wallMask = new Uint8Array(n);
  const roughness = new Float32Array(n);
  const perSphereMasks = spheres.map(() => new Uint8Array(n));
  const innerScale = 0.82;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const ray = cameraPixelRay(camera, x, y, width, height);
      let hitAnyOuter = false;
      let hitInnerIdx = -1;
      let bestT = Infinity;
      for (let s = 0; s < spheres.length; s++) {
        const sp = spheres[s];
        const tOuter = raySphereT(ray.origin, ray.dir, sp.center, sp.radius * 1.05);
        if (tOuter !== null) hitAnyOuter = true;
        const tInner = raySphereT(ray.origin, ray.dir, sp.center, sp.radius * innerScale);
        if (tInner !== null && tInner < bestT) {
          bestT = tInner;
          hitInnerIdx = s;
        }
      }
      if (hitInnerIdx >= 0) {
        const sp = spheres[hitInnerIdx];
        allMask[idx] = 1;
        roughness[idx] = sp.roughness;
        perSphereMasks[hitInnerIdx][idx] = 1;
        if (sp.metallic >= 0.5) metalMask[idx] = 1;
        else dielecMask[idx] = 1;
      } else if (!hitAnyOuter && x >= 16 && x < width - 16 && y >= 16 && y < height - 16) {
        wallMask[idx] = 1;
        roughness[idx] = 1.0;
      }
    }
  }
  return { allMask, dielecMask, metalMask, wallMask, roughness, perSphereMasks };
}

function evaluateMode(hdr, masks, spheres) {
  const allSpheres = detectClosedCavityFurnace({
    width: hdr.width,
    height: hdr.height,
    hdr: hdr.rgb,
    evalMask: masks.allMask,
    roughness: masks.roughness,
    expectedRadiance: 1.0
  });
  const dielectricSpheres = detectClosedCavityFurnace({
    width: hdr.width,
    height: hdr.height,
    hdr: hdr.rgb,
    evalMask: masks.dielecMask,
    roughness: masks.roughness,
    expectedRadiance: 1.0
  });
  const metalSpheres = detectClosedCavityFurnace({
    width: hdr.width,
    height: hdr.height,
    hdr: hdr.rgb,
    evalMask: masks.metalMask,
    roughness: masks.roughness,
    expectedRadiance: 1.0
  });
  const cavityWalls = detectClosedCavityFurnace({
    width: hdr.width,
    height: hdr.height,
    hdr: hdr.rgb,
    evalMask: masks.wallMask,
    roughness: masks.roughness,
    expectedRadiance: 1.0
  });
  const perSphere = spheres.map((sp, i) => {
    const res = detectClosedCavityFurnace({
      width: hdr.width,
      height: hdr.height,
      hdr: hdr.rgb,
      evalMask: masks.perSphereMasks[i],
      roughness: masks.roughness,
      expectedRadiance: 1.0
    });
    return {
      name: sp.name,
      metallic: sp.metallic,
      roughness: sp.roughness,
      status: res.status,
      px: res.metrics?.px ?? 0,
      meanRatio: res.metrics?.meanRatio ?? NaN,
      p05Ratio: res.metrics?.p05Ratio ?? NaN,
      p95Ratio: res.metrics?.p95Ratio ?? NaN,
      signedRelBias: res.metrics?.signedRelBias ?? NaN
    };
  });
  return {
    nonFinitePx: hdr.nonFinite,
    allSpheres,
    dielectricSpheres,
    metalSpheres,
    cavityWalls,
    perSphere
  };
}

async function hdrToPngDataUrl(hdr) {
  const canvas = new OffscreenCanvas(hdr.width, hdr.height);
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(hdr.width, hdr.height);
  const encode = (v) => {
    const c = Math.max(0, Math.min(1, v));
    const s = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, s)) * 255);
  };
  for (let i = 0; i < hdr.width * hdr.height; i++) {
    // Map linear 0..1.25 (so expected L=1.0 maps to linear 0.8 -> sRGB ~231, leaving headroom to see energy gain!)
    img.data[i * 4] = encode(hdr.rgb[i * 3] * 0.8);
    img.data[i * 4 + 1] = encode(hdr.rgb[i * 3 + 1] * 0.8);
    img.data[i * 4 + 2] = encode(hdr.rgb[i * 3 + 2] * 0.8);
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const blob = await canvas.convertToBlob({ type: "image/png" });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return `data:image/png;base64,${btoa(bin)}`;
}

export async function runT3ClosedCavityFurnaceGpu() {
  return runFurnace(false);
}

export async function runT3OpenCavityFurnaceGpu() {
  return runFurnace(true);
}

async function runFurnace(open) {
  const kernels = await evaluationImageKernels();
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const renderer = new Renderer({
    enableVsm: false,
    enablePhysicalEnvironment: false,
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: true, mode: "fast", radiusMeters: 1, strength: 1, finalValuePower: 2.2 },
    screenSpaceReflections: { enabled: true, strength: 1.0, reflectionResolution: "low-rate" },
    globalIllumination: { enabled: true, profile: "performance" },
    imageTextureKernels: kernels
  });

  const errors = [];
  await renderer.initialize({ context });
  renderer.resize(WIDTH, HEIGHT);
  renderer.bloom_enabled = false;
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.shadowVisibilityEnabled = false;

  const device = renderer.device;
  device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));

  let latestHdrTex = null;
  const origCreateTexture = device.createTexture.bind(device);
  device.createTexture = (desc) => origCreateTexture({ ...desc, usage: desc.usage | GPUTextureUsage.COPY_SRC });

  const origEncode = NativeSurface.prototype.encode;
  const origResolve = NativeSurface.prototype.encodeDeferredResolve;
  NativeSurface.prototype.encode = function (encoder) {
    if (this.preparedState?.hdr) latestHdrTex = this.preparedState.hdr;
    return origEncode.call(this, encoder);
  };
  NativeSurface.prototype.encodeDeferredResolve = function (encoder, resolve) {
    if (this.preparedState?.hdr) latestHdrTex = this.preparedState.hdr;
    return origResolve.call(this, encoder, resolve);
  };

  // Build completely sealed 10m x 6m x 10m cavity (0.8m thick walls).
  const scene = new Scene();
  const exterior = open ? 1 : 0;
  scene.lights.environment = constantEnvironment([exterior, exterior, exterior]);
  scene.physical_environment.setSource("authored");
  scene.physical_environment.setSolarEnabled(false);

  const boxGeom = new BoxGeometry();
  const wallMat = new StandardMaterial();
  wallMat.name = "CavityWall_rho0.5_Le0.5";
  wallMat.diffuse_color = new Color(0.5, 0.5, 0.5, 1);
  wallMat.emissive_factor = new Color(0.5, 0.5, 0.5, 1);
  wallMat.metallic_factor = 0;
  wallMat.roughness_factor = 1;
  wallMat.specular_factor = 0;

  const wallBoxes = [
    [[-5.8, -3.8, -5.8], [5.8, -3.0, 5.8]], // floor
    [[-5.8, 3.0, -5.8], [5.8, 3.8, 5.8]],   // ceiling
    [[-5.8, -3.0, -5.8], [5.8, 3.0, -5.0]], // back
    [[-5.8, -3.0, 5.0], [5.8, 3.0, 5.8]],   // front (behind camera)
    [[-5.8, -3.0, -5.0], [-5.0, 3.0, 5.0]], // left
    [[5.0, -3.0, -5.0], [5.8, 3.0, 5.0]]    // right
  ];
  wallBoxes.forEach(([min, max], idx) => {
    // Remove only the wall behind the camera. A unit exterior replaces
    // unit equilibrium radiance over the opening. Camera masks stay identical.
    if (open && idx === 3) return;
    const m = boxMesh(boxGeom, wallMat, min, max);
    m.name = `CavityWall_${idx}`;
    m.castShadow = false;
    scene.add(m);
  });

  // 6 passive albedo-1.0, emissive-0 spheres covering all 3 roughness cohorts x (dielectric, metal).
  const sphereGeom = buildSphereGeometry(48, 24);
  const radius = 0.52;
  const spheres = [
    { name: "Dielectric mirror r=0.06", roughness: 0.06, metallic: 0, center: [-1.75, 0.85, 0], radius },
    { name: "Dielectric glossy r=0.28", roughness: 0.28, metallic: 0, center: [0.0, 0.85, 0], radius },
    { name: "Dielectric rough r=0.75", roughness: 0.75, metallic: 0, center: [1.75, 0.85, 0], radius },
    { name: "Metal mirror r=0.06", roughness: 0.06, metallic: 1, center: [-1.75, -0.85, 0], radius },
    { name: "Metal glossy r=0.28", roughness: 0.28, metallic: 1, center: [0.0, -0.85, 0], radius },
    { name: "Metal rough r=0.75", roughness: 0.75, metallic: 1, center: [1.75, -0.85, 0], radius }
  ];

  for (const s of spheres) {
    const mat = new StandardMaterial();
    mat.name = s.name;
    mat.diffuse_color = new Color(1, 1, 1, 1);
    mat.emissive_factor = new Color(0, 0, 0, 1);
    mat.roughness_factor = s.roughness;
    mat.metallic_factor = s.metallic;
    mat.specular_factor = 1.0;
    const mesh = Mesh.from(sphereGeom, mat);
    mesh.name = s.name;
    mesh.position.set(s.center[0], s.center[1], s.center[2]);
    mesh.localTransform.scale.set(radius, radius, radius);
    mesh.castShadow = false;
    mesh.updateMatrices();
    scene.add(mesh);
  }

  const camera = new PerspectiveCamera();
  camera.aspect = WIDTH / HEIGHT;
  camera.fovDegrees = 48;
  camera.near = 0.1;
  camera.far = 50;
  camera.position.set(0, 0, 3.8);
  camera.lookAt({ x: 0, y: 0, z: 0 });
  camera.update();

  const masks = buildMasks(camera, spheres, WIDTH, HEIGHT);

  const viewFrame = () => renderer._defaultViewState?.frameCount ?? 0;
  const tick = async (count, requireView = false) => {
    for (let k = 0; k < count; k++) {
      const before = renderer.frame_count;
      const viewBefore = viewFrame();
      for (let i = 0; i < 3000 && renderer.frame_count === before; i++) {
        if (renderer.deviceLost || errors.length) {
          throw new Error(`GPU render error: ${errors.join("; ")}`);
        }
        renderer.render(scene, camera, 1 / 60);
        if (renderer.frame_count === before) {
          await new Promise((r) => setTimeout(r, 2));
        }
      }
      assert.ok(renderer.frame_count > before, "frame did not submit");
      await device.queue.onSubmittedWorkDone();
      if (requireView) {
        assert.equal(viewFrame(), viewBefore + 1, "preparation submission in qualified furnace window");
        assert.ok(renderer.globalIlluminationEvidence(scene)?.worldReady, "lost furnace GI owner");
      }
    }
  };

  try {
    // Same eligibility as the 372/345 source diagnostic. Wait for a full
    // four-phase receiver cycle, independent of measured energy. Preparation
    // commands advance the global clock without advancing the rendered View.
    let eligible = 0;
    const deadline = performance.now() + 120000;
    while (eligible < 4) {
      const before = viewFrame();
      await tick(1);
      const ev = renderer.globalIlluminationEvidence(scene);
      const world = renderer.globalIlluminationOracleWorldState(scene);
      const ready = viewFrame() === before + 1 && ev?.worldReady && ev.screens > 0 &&
        world?.screenProbes?.ready && world.surfaceCache?.ready && ev.buildBacklog === 0;
      eligible = ready ? eligible + 1 : 0;
      if (performance.now() >= deadline) throw Error("furnace GI readiness deadline");
    }
    const start = { command: renderer.frame_count, view: viewFrame(),
      worldUpdates: renderer.globalIlluminationEvidence(scene).worldUpdates };
    const convergenceCurve = [];
    let settledFrames = 0;
    for (const step of [180, 180, 180, 180]) {
      await tick(step, true);
      settledFrames += step;
      const h = await readHdrRec709(device, latestHdrTex);
      const m = evaluateMode(h, masks, spheres);
      const wallMean = m.cavityWalls.metrics.meanRatio;
      const sphereMean = m.allSpheres.metrics.meanRatio;
      convergenceCurve.push({
        frames: settledFrames,
        view: viewFrame(), worldUpdates: renderer.globalIlluminationEvidence(scene).worldUpdates,
        wallMean,
        sphereMean,
        dielectricMean: m.dielectricSpheres.metrics.meanRatio,
        metalMean: m.metalSpheres.metrics.meanRatio
      });
    }

    const prodStages = [...(renderer._lastFrameGraph?.program?.stages ?? [])];
    assert.ok(prodStages.includes("global-illumination"), `GI stage missing: ${prodStages.join(",")}`);
    assert.ok(prodStages.includes("sssr"), `SSSR stage missing: ${prodStages.join(",")}`);
    // Card H/M5: ContactAoPass retired (0 standalone contact-ao stage; 32-bit VBAO runs inline in Pass 2B).
    assert.ok(!prodStages.includes("contact-ao"), `Retired contact-ao stage must be absent: ${prodStages.join(",")}`);
    assert.ok(renderer.ambientOcclusionSettings.enabled, "Inline 32-bit VBAO must be enabled");

    const hdrProd = await readHdrRec709(device, latestHdrTex);
    const production = evaluateMode(hdrProd, masks, spheres);
    assert.equal(viewFrame() - start.view, settledFrames);
    assert.equal(production.nonFinitePx, 0);
    assert.equal(hdrProd.width, WIDTH);
    assert.equal(hdrProd.height, HEIGHT);
    const previewPngDataUrl = await hdrToPngDataUrl(hdrProd);

    // Diagnostic Ablation A: AO OFF (isolates AO x GI/SSSR occlusion after convergence)
    renderer.setAmbientOcclusionSettings({ enabled: false });
    await tick(30);
    const hdrNoAo = await readHdrRec709(device, latestHdrTex);
    const ablationNoAo = evaluateMode(hdrNoAo, masks, spheres);

    // Diagnostic Ablation B: SSSR OFF, AO OFF (isolates pure GI multi-bounce + specular probe)
    renderer.setScreenSpaceReflectionsSettings({ enabled: false });
    await tick(30);
    const hdrGiOnly = await readHdrRec709(device, latestHdrTex);
    const ablationGiOnly = evaluateMode(hdrGiOnly, masks, spheres);

    // ABA Verification: re-enable AO + SSSR to verify zero convergence drift across ablations
    renderer.setAmbientOcclusionSettings({ enabled: true, mode: "fast", radiusMeters: 1, strength: 1, finalValuePower: 2.2 });
    renderer.setScreenSpaceReflectionsSettings({ enabled: true, strength: 1.0, reflectionResolution: "low-rate" });
    await tick(30);
    const hdrProdCheck = await readHdrRec709(device, latestHdrTex);
    const productionAbaCheck = evaluateMode(hdrProdCheck, masks, spheres);

    assert.equal(errors.length, 0, `WebGPU validation errors: ${errors.join("; ")}`);

    const summary = {
      protocol: open ? "t3-open-cavity-furnace-v2" : "t3-closed-cavity-furnace-v2",
      start,
      resolution: [WIDTH, HEIGHT],
      cavityAnalytic: { wallAlbedo: 0.5, wallEmissive: 0.5, expectedRadiance: 1.0, externalEnv: exterior },
      settledFrames,
      convergenceCurve,
      prodStages,
      production,
      ablationNoAo,
      ablationGiOnly,
      productionAbaCheck,
      previewPngDataUrl
    };
    console.log("CLOSED_CAVITY_FURNACE_JSON:" + JSON.stringify(summary));

    assert.equal(production.cavityWalls.status, "PASS", "cavity wall energy");
    assert.equal(
      production.allSpheres.status,
      "PASS",
      `Furnace FAILED under production GI+SSSR+AO: ${JSON.stringify({
        metrics: production.allSpheres.metrics,
        cohorts: production.allSpheres.cohorts,
        cavityWalls: production.cavityWalls.metrics
      })}`
    );
    return summary;
  } finally {
    NativeSurface.prototype.encode = origEncode;
    NativeSurface.prototype.encodeDeferredResolve = origResolve;
    try { await renderer.releaseScene(scene); } catch {}
    renderer.destroy();
  }
}
