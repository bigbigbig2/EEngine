import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { GeometryBuilder } from "../../.test-dist/geometry/GeometryBuilder.js";
import { Attribute } from "../../.test-dist/geometry/Attribute.js";
import { GeometryAttribute } from "../../.test-dist/geometry/GeometryAttribute.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { Color } from "../../.test-dist/core/Color.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { armCaptureOverrides, clearCaptureOverrides } from "../../.test-dist/devtools/CaptureOverrides.js";
import {
  GI_WORLD_TRACE_BATCH_WGSL,
  GI_WORLD_TRACE_HIT_BYTES,
  GI_WORLD_TRACE_KIND,
  GI_WORLD_TRACE_RAY_BYTES,
  GI_WORLD_TRACE_WORKGROUP,
} from "../../.test-dist/shaders/gi/gi_world_trace.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { boxMesh, constantEnvironment } from "./reference/gi-scene-reference.mjs";

/**
 * Card F Real-GPU T0 / A-B Oracle (`card-f-dynamic-m3b`):
 * Validates all six Card F deliverables directly on real WebGPU hardware against exact T0 analytic
 * ground truth and single-variable `revert.*` negative controls:
 *   - F1 (`light-toggle`): SHaRC 2.0 fast/slow dual-window 0-frame directional response, fast step
 *     convergence, 0 black squares, and smooth local-light orbit with 0 full cache clears.
 *   - F2 (`moving-point-light-pages`), F3 (`cube-face-offset`), F4 (`low-poly-terminator`):
 *     Moving shadow-casting PointLight across page edges/corners & 90° cube-face seams against T0
 *     analytic ray-box/sphere visibility + low-poly sphere backlit speckle & terminator checks.
 *   - F5 (`dynamic-large-and-thin`, `thin-object-motion`): 0-frame GPU `GI_WORLD_TRACE_BATCH_WGSL`
 *     intersection on a dynamic promoted skylight shutter, a 4 cm (< 10 cm) static thin wall, and a
 *     4 cm moving thin rod, plus negative control with `revert.gi-local-obb-sdf-f5`.
 *   - F6 (`dark-pillar-white-edge`): 1–2 px un-eroded dark foreground pillar silhouette over bright
 *     parallel sunlit courtyard wall (`nd = 1.0`), verified against `revert.half-gi-plane-upsample-f6`.
 */

const WIDTH = 512;
const HEIGHT = 288;

function matte(albedo) {
  const mat = new StandardMaterial();
  mat.roughness_factor = 1;
  mat.metallic_factor = 0;
  mat.specular_factor = 0;
  mat.diffuse_color = new Color(albedo[0], albedo[1], albedo[2], 1);
  return mat;
}

function buildLowPolySphereGeometry(radius = 0.85, segLon = 10, segLat = 6) {
  const builder = new GeometryBuilder();
  builder.name = "LowPolySphere";
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  for (let lat = 0; lat <= segLat; lat++) {
    const v = lat / segLat;
    const theta = v * Math.PI;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    for (let lon = 0; lon <= segLon; lon++) {
      const u = lon / segLon;
      const phi = u * Math.PI * 2;
      const nx = sinT * Math.cos(phi);
      const ny = cosT;
      const nz = sinT * Math.sin(phi);
      positions.push(nx * radius, ny * radius, nz * radius);
      normals.push(nx, ny, nz);
      uvs.push(u, 1 - v);
    }
  }
  const ring = segLon + 1;
  for (let lat = 0; lat < segLat; lat++) {
    for (let lon = 0; lon < segLon; lon++) {
      const a = lat * ring + lon;
      const b = (lat + 1) * ring + lon;
      const c = (lat + 1) * ring + lon + 1;
      const d = lat * ring + lon + 1;
      if (lat > 0) indices.push(a, d, b);
      if (lat < segLat - 1) indices.push(b, d, c);
    }
  }
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvs), 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(
    builder.toSourceGeometry({ sourceId: `card-f-lowpoly-sphere:${radius}:${segLon}:${segLat}` })
  );
}

function lum709(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

async function readHdrImage(device, renderer) {
  await device.queue.onSubmittedWorkDone();
  const view = renderer.defaultView;
  const tex = view?.nativeSurfaceState?.hdr ?? view?.hdrTexture ?? null;
  assert.ok(tex, "Renderer HDR texture must exist for linear readback");
  const bytesPerRow = Math.ceil((tex.width * 8) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * tex.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow }, [tex.width, tex.height]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const raw = new Uint16Array(buf.getMappedRange().slice(0));
  buf.unmap();
  buf.destroy();
  const rowU16 = bytesPerRow / 2;
  const rgb = new Float32Array(tex.width * tex.height * 3);
  let nonFinite = 0;
  for (let y = 0; y < tex.height; y++) {
    for (let x = 0; x < tex.width; x++) {
      const s = y * rowU16 + x * 4;
      const d = (y * tex.width + x) * 3;
      const r = decodeFloat16(raw[s]);
      const g = decodeFloat16(raw[s + 1]);
      const b = decodeFloat16(raw[s + 2]);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
        nonFinite++;
      }
      rgb[d] = r;
      rgb[d + 1] = g;
      rgb[d + 2] = b;
    }
  }
  return { width: tex.width, height: tex.height, rgb, nonFinite };
}

function roiStats(img, x0Frac, y0Frac, x1Frac, y1Frac) {
  const x0 = Math.floor(img.width * x0Frac);
  const x1 = Math.floor(img.width * x1Frac);
  const y0 = Math.floor(img.height * y0Frac);
  const y1 = Math.floor(img.height * y1Frac);
  let sum = 0;
  let count = 0;
  let minBlock = Infinity;
  const bx = 4;
  const by = 4;
  const bw = Math.max(1, Math.floor((x1 - x0) / bx));
  const bh = Math.max(1, Math.floor((y1 - y0) / by));
  for (let gy = 0; gy < by; gy++) {
    for (let gx = 0; gx < bx; gx++) {
      let bSum = 0;
      let bCnt = 0;
      for (let y = y0 + gy * bh; y < Math.min(y1, y0 + (gy + 1) * bh); y++) {
        for (let x = x0 + gx * bw; x < Math.min(x1, x0 + (gx + 1) * bw); x++) {
          const i = (y * img.width + x) * 3;
          const l = lum709(img.rgb[i], img.rgb[i + 1], img.rgb[i + 2]);
          if (Number.isFinite(l)) {
            bSum += l;
            bCnt++;
            sum += l;
            count++;
          }
        }
      }
      if (bCnt > 0) {
        minBlock = Math.min(minBlock, bSum / bCnt);
      }
    }
  }
  return { mean: count > 0 ? sum / count : 0, minBlock: Number.isFinite(minBlock) ? minBlock : 0 };
}

function rayAabbIntersect(origin, dir, tMax, bMin, bMax) {
  let tMin = 1e-4;
  let tHi = tMax;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(dir[a]) <= 1e-12) {
      if (origin[a] < bMin[a] || origin[a] > bMax[a]) return false;
      continue;
    }
    const inv = 1 / dir[a];
    let t0 = (bMin[a] - origin[a]) * inv;
    let t1 = (bMax[a] - origin[a]) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    tMin = Math.max(tMin, t0);
    tHi = Math.min(tHi, t1);
    if (tMin > tHi) return false;
  }
  return tMin < tHi && tMin > 1e-4 && tMin < tMax;
}

function raySphereIntersect(origin, dir, tMax, center, radius) {
  const oc = [origin[0] - center[0], origin[1] - center[1], origin[2] - center[2]];
  const b = oc[0] * dir[0] + oc[1] * dir[1] + oc[2] * dir[2];
  const c = oc[0] * oc[0] + oc[1] * oc[1] + oc[2] * oc[2] - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return null;
  const s = Math.sqrt(disc);
  const t0 = -b - s;
  if (t0 > 1e-4 && t0 < tMax) return t0;
  const t1 = -b + s;
  if (t1 > 1e-4 && t1 < tMax) return t1;
  return null;
}

function cameraPixelRay(camera, px, py, width, height) {
  const ndcX = ((px + 0.5) / width) * 2 - 1;
  const ndcY = 1 - ((py + 0.5) / height) * 2;
  const tanHalfY = Math.tan((camera.fovDegrees * Math.PI) / 360);
  const tanHalfX = tanHalfY * camera.aspect;
  const vx = ndcX * tanHalfX;
  const vy = ndcY * tanHalfY;
  const vz = -1.0;
  // Use viewMatrix rows directly (already incorporates Camera.update()'s X/Z sign convention).
  const vm = camera.viewMatrix;
  const wm = camera.worldMatrix;
  const dx = vm[0] * vx + vm[1] * vy + vm[2] * vz;
  const dy = vm[4] * vx + vm[5] * vy + vm[6] * vz;
  const dz = vm[8] * vx + vm[9] * vy + vm[10] * vz;
  const len = Math.hypot(dx, dy, dz);
  return {
    origin: [wm[12], wm[13], wm[14]],
    dir: [dx / len, dy / len, dz / len],
  };
}

async function createRendererAndStep(giEnabled, kernels, reflectionsEnabled = false) {
  const canvas = new OffscreenCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext("webgpu");
  const renderer = new Renderer({
    enableVsm: true,
    enablePhysicalEnvironment: true,
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: false },
    reflections: { enabled: reflectionsEnabled },
    imageTextureKernels: kernels,
    globalIllumination: { enabled: giEnabled, profile: "performance", contactOcclusion: 0 },
  });
  const errors = [];
  await renderer.initialize({ context });
  renderer.fsr3_enabled = false;
  renderer.temporal_jitter_enabled = false;
  renderer.bloom_enabled = false;
  renderer.resize(WIDTH, HEIGHT);
  renderer.devtools.setMode("off");
  const device = renderer.device;
  device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));

  let captureTapInstalled = false;
  let capturePending = null;
  const bytesPerRow = Math.ceil((WIDTH * 8) / 256) * 256;
  const ensureCaptureTap = () => {
    if (captureTapInstalled) return;
    const viewState = [...renderer.viewStates.values()][0];
    if (!viewState?.surface) return;
    const surface = viewState.surface;
    const origEncode = surface.encode.bind(surface);
    const origResolve = surface.encodeDeferredResolve.bind(surface);
    const captureAfter = (encoder, state) => {
      if (capturePending !== null && state?.hdr) {
        const hdrStaging = device.createBuffer({
          size: bytesPerRow * HEIGHT,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const expStaging = device.createBuffer({
          size: 16,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        encoder.copyTextureToBuffer({ texture: state.hdr }, { buffer: hdrStaging, bytesPerRow }, [WIDTH, HEIGHT]);
        encoder.copyBufferToBuffer(state.preExposure, 0, expStaging, 0, 16);
        capturePending({ hdrStaging, expStaging });
        capturePending = null;
      }
    };
    surface.encode = (encoder) => {
      const state = surface.preparedState;
      origEncode(encoder);
      captureAfter(encoder, state);
    };
    surface.encodeDeferredResolve = (encoder, resolve) => {
      const state = surface.preparedState;
      origResolve(encoder, resolve);
      captureAfter(encoder, state);
    };
    captureTapInstalled = true;
  };

  const stepFrame = async (scene, camera) => {
    const before = renderer.frame_count;
    for (let i = 0; i < 4000 && renderer.frame_count === before; i++) {
      if (renderer.deviceLost || errors.length) {
        throw new Error(`frame failed: ${errors.join("\n")}`);
      }
      renderer.render(scene, camera, 1 / 60);
      if (renderer.frame_count === before) {
        await new Promise((r) => setTimeout(r, 2));
      }
    }
    assert.ok(renderer.frame_count > before, "frame failed to advance");
    ensureCaptureTap();
  };

  /** Steps 1 frame and reads back that exact frame's linear HDR de-exposed by preExposure. */
  const stepAndCaptureHdr = async (scene, camera) => {
    ensureCaptureTap();
    let captured = null;
    capturePending = (v) => {
      captured = v;
    };
    await stepFrame(scene, camera);
    await device.queue.onSubmittedWorkDone();
    assert.ok(captured !== null, "failed to capture NativeSurface/HDR");
    await captured.hdrStaging.mapAsync(GPUMapMode.READ);
    await captured.expStaging.mapAsync(GPUMapMode.READ);
    const preExposure = Math.max(1e-6, new Float32Array(captured.expStaging.getMappedRange().slice(0))[0] || 1);
    const halves = new Uint16Array(captured.hdrStaging.getMappedRange().slice(0));
    captured.hdrStaging.unmap();
    captured.expStaging.unmap();
    captured.hdrStaging.destroy();
    captured.expStaging.destroy();
    const rowHalves = bytesPerRow / 2;
    const rgb = new Float32Array(WIDTH * HEIGHT * 3);
    let nonFinite = 0;
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const at = y * rowHalves + x * 4;
        const k = (y * WIDTH + x) * 3;
        const r = decodeFloat16(halves[at]) / preExposure;
        const g = decodeFloat16(halves[at + 1]) / preExposure;
        const b = decodeFloat16(halves[at + 2]) / preExposure;
        if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
          nonFinite++;
        }
        rgb[k] = r;
        rgb[k + 1] = g;
        rgb[k + 2] = b;
      }
    }
    return { width: WIDTH, height: HEIGHT, rgb, nonFinite };
  };

  const waitGiReady = async (scene, camera) => {
    const started = performance.now();
    for (;;) {
      await stepFrame(scene, camera);
      const s = renderer.globalIlluminationEvidence(scene);
      if (s?.worldReady && s.screens >= 1 && s.screenBytes > 0) break;
      if (performance.now() - started > 120_000) {
        throw new Error(`GI never became live: ${JSON.stringify(s)}`);
      }
    }
  };

  const waitPipelinesReady = async (scene, camera) => {
    const started = performance.now();
    for (;;) {
      await stepFrame(scene, camera);
      const ev = renderer.pipelinePreparationEvidence();
      const pending =
        (ev.renderCache?.pending ?? 0) +
        (ev.computeCache?.pending ?? 0) +
        (ev.queued ?? 0) +
        (ev.active ?? 0);
      if (pending === 0 && renderer.frame_count >= 4) break;
      if (performance.now() - started > 60_000) {
        throw new Error(`Pipelines never became ready: ${JSON.stringify(ev)}`);
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  return { renderer, device, errors, stepFrame, stepAndCaptureHdr, waitGiReady, waitPipelinesReady };
}

// ---------------------------------------------------------------------------
// F1: SHaRC 2.0 dual-window light-toggle & smooth orbit
// ---------------------------------------------------------------------------
async function runSubtestF1(kernels) {
  clearCaptureOverrides();
  const { renderer, errors, stepFrame, stepAndCaptureHdr, waitGiReady } = await createRendererAndStep(true, kernels, false);
  const geometry = new BoxGeometry();
  const scene = new Scene();
  try {
    scene.lights.environment = constantEnvironment([0.002, 0.002, 0.002]);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(false);
    renderer.setVsmSettings({
      localShadowsEnabled: true,
      localShadowFilterMode: "soft-pcss",
      localShadowNormalBias: 1.5,
    });

    // Closed matte bounce room (realistic Cornell/plaster albedos, mean rho ~0.45) with a lamp-shade baffle
    // so viewed back wall (x = -2.0) receives 100% indirect GI from the local point light.
    const grey = matte([0.42, 0.42, 0.42]);
    const warm = matte([0.60, 0.48, 0.35]);
    scene.add(boxMesh(geometry, warm, [-4, -0.2, -4], [4, 0, 4])); // floor
    scene.add(boxMesh(geometry, grey, [-4, 2.8, -4], [4, 3.0, 4])); // roof
    scene.add(boxMesh(geometry, grey, [-2.2, 0, -4], [-2.0, 2.8, 4])); // viewed back wall
    scene.add(boxMesh(geometry, warm, [2.0, 0, -4], [2.2, 2.8, 4])); // bright bounce wall
    scene.add(boxMesh(geometry, grey, [-4, 0, -4.2], [4, 2.8, -4.0])); // side wall
    scene.add(boxMesh(geometry, grey, [-4, 0, 4.0], [4, 2.8, 4.2])); // side wall
    // Lamp-shade baffle shielding the viewed back wall (x = -2.0) from direct PointLight sightline
    // (light at x = +1.3, y = 2.0) while leaving the directly-lit floor & side bounce walls visible to GI.
    scene.add(boxMesh(geometry, matte([0.1, 0.1, 0.1]), [0.75, 1.35, -1.1], [0.95, 2.65, 1.1]));

    const point = new PointLight();
    point.color = new Color(1.0, 0.9, 0.75);
    point.intensity = 90.0;
    point.distance = 10.0;
    point.casts_shadow = true;
    point.position.set(1.3, 2.0, 0.0);
    point.updateMatrices();
    point.notifyChanged();
    scene.add(point);

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(0.15, 1.35, 0.0);
    camera.lookAt({ x: -2.0, y: 1.25, z: 0.0 });
    camera.update();

    await renderer.prepare(scene);
    await waitGiReady(scene, camera);
    for (let i = 0; i < 110; i++) await stepFrame(scene, camera);

    // Lightweight read-only SHaRC 2.0 1st-hop direct E_loc probe (verifies SurfaceCache own module recovery separately
    // from 8-spp ScreenProbe temporal convergence, per AGENTS.md Rule 5). When `fixedSlots` is supplied, measures the
    // exact same steady-ON cell set so changing 50% checkerboard -> 100% full-rate direct counts cannot shift the mean.
    const readDirectElocMean = async (fixedSlots = null) => {
      const sc = renderer.worldStates?.get(scene)?.gi?.surfaceCache;
      if (!sc) return { mean: 0, fixedEloc: 0, fixedInd: 0, fixedSlots: [] };
      const lr = sc.lookupResources;
      const cap = 262144;
      const readU32 = async (buf, bytes) => {
        const st = renderer.device.createBuffer({
          size: bytes,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        });
        const enc = renderer.device.createCommandEncoder();
        enc.copyBufferToBuffer(buf, 0, st, 0, bytes);
        renderer.device.queue.submit([enc.finish()]);
        await st.mapAsync(GPUMapMode.READ);
        const out = new Uint32Array(st.getMappedRange().slice(0));
        st.unmap();
        st.destroy();
        return out;
      };
      const [keys, life, local, indirect] = await Promise.all([
        readU32(lr.keys, cap * 4),
        readU32(lr.life, cap * 4),
        readU32(lr.local, cap * 8),
        readU32(lr.indirect, cap * 16),
      ]);
      let sum = 0;
      let cnt = 0;
      let nonZero = 0;
      let debt = 0;
      let qCnt = 0;
      let qDebt = 0;
      let qIndSum = 0;
      let allReady = 0;
      let allDebt = 0;
      let allElocSum = 0;
      let allIndSum = 0;
      const capturedSlots = fixedSlots === null ? [] : null;
      for (let i = 0; i < cap; i++) {
        if (keys[i] < 3) continue;
        const lw = life[i];
        if (((lw >>> 16) & 3) !== 2) continue;
        const r = decodeFloat16(local[i * 2] & 0xffff);
        const g = decodeFloat16((local[i * 2] >>> 16) & 0xffff);
        const b = decodeFloat16(local[i * 2 + 1] & 0xffff);
        const l = lum709(r, g, b);
        const ir = decodeFloat16(indirect[i * 4] & 0xffff);
        const ig = decodeFloat16((indirect[i * 4] >>> 16) & 0xffff);
        const ib = decodeFloat16(indirect[i * 4 + 1] & 0xffff);
        const il = lum709(ir, ig, ib);
        allReady++;
        allElocSum += l;
        allIndSum += il;
        if ((lw & (1 << 23)) !== 0) allDebt++;
        if ((lw & (1 << 18)) !== 0) {
          qCnt++;
          qIndSum += il;
          if ((lw & (1 << 23)) !== 0) qDebt++;
        }
        if ((lw & ((1 << 21) | (1 << 22))) === 0) continue;
        sum += l;
        cnt++;
        if (capturedSlots !== null) capturedSlots.push(i);
        if (l > 1e-4) nonZero++;
        if ((lw & (1 << 23)) !== 0) debt++;
      }
      const evalSlots = fixedSlots ?? capturedSlots ?? [];
      let fixedElocSum = 0;
      let fixedIndSum = 0;
      let fixedCnt = 0;
      for (let k = 0; k < evalSlots.length; k++) {
        const i = evalSlots[k];
        if (keys[i] < 3) continue;
        if (((life[i] >>> 16) & 3) !== 2) continue;
        const r = decodeFloat16(local[i * 2] & 0xffff);
        const g = decodeFloat16((local[i * 2] >>> 16) & 0xffff);
        const b = decodeFloat16(local[i * 2 + 1] & 0xffff);
        const ir = decodeFloat16(indirect[i * 4] & 0xffff);
        const ig = decodeFloat16((indirect[i * 4] >>> 16) & 0xffff);
        const ib = decodeFloat16(indirect[i * 4 + 1] & 0xffff);
        fixedElocSum += lum709(r, g, b);
        fixedIndSum += lum709(ir, ig, ib);
        fixedCnt++;
      }
      return {
        mean: cnt > 0 ? sum / cnt : 0,
        fixedEloc: fixedCnt > 0 ? fixedElocSum / fixedCnt : 0,
        fixedInd: fixedCnt > 0 ? fixedIndSum / fixedCnt : 0,
        fixedCnt,
        fixedSlots: capturedSlots,
        qCnt,
        qDebt,
        qInd: qCnt > 0 ? qIndSum / qCnt : 0,
        allEloc: allReady > 0 ? allElocSum / allReady : 0,
        allInd: allReady > 0 ? allIndSum / allReady : 0,
        cnt,
        nonZero,
        debt,
        allReady,
        allDebt,
      };
    };

    const imgOn = await stepAndCaptureHdr(scene, camera);
    const onDirProbe = await readDirectElocMean(null);
    const fixedDirectSlots = onDirProbe.fixedSlots;
    const onDirEloc = onDirProbe.fixedEloc;
    const onStats = roiStats(imgOn, 0.3, 0.3, 0.7, 0.7);
    const onFloor = roiStats(imgOn, 0.2, 0.80, 0.8, 0.98).mean;
    const giEvOn = renderer.globalIlluminationEvidence(scene);
    const clears0 = giEvOn.changeCounters.clears;

    // Event A: Turn point light OFF in 1 frame
    point.intensity = 0.0;
    point.notifyChanged();
    const offCurve = [];
    let offF0Probe = null;
    let offF0DirEloc = -1;
    let minBlockOff = Infinity;
    for (let f = 0; f <= 30; f++) {
      if (f <= 6 || f === 10 || f === 30) {
        const img = await stepAndCaptureHdr(scene, camera);
        assert.equal(img.nonFinite, 0, `F1 off f${f} non-finite pixels`);
        const st = roiStats(img, 0.3, 0.3, 0.7, 0.7);
        offCurve.push({ f, mean: +st.mean.toFixed(5), minBlock: +st.minBlock.toFixed(5) });
        minBlockOff = Math.min(minBlockOff, st.minBlock);
        if (f === 0) {
          offF0Probe = await readDirectElocMean(fixedDirectSlots);
          offF0DirEloc = offF0Probe.fixedEloc;
        }
      } else {
        await stepFrame(scene, camera);
      }
    }
    const giEvOff = renderer.globalIlluminationEvidence(scene);
    const offSteady = offCurve[offCurve.length - 1].mean;
    const offJump = Math.max(onStats.mean - offSteady, 1e-6);
    const offF0DropFrac = (onStats.mean - offCurve[0].mean) / offJump;
    const offF2DropFrac = (onStats.mean - offCurve[2].mean) / offJump;
    const offF4DropFrac = (onStats.mean - offCurve[4].mean) / offJump;

    // Event B: Turn point light ON in 1 frame
    point.intensity = 90.0;
    point.notifyChanged();
    const onCurve = [];
    let onF0Probe = null;
    let onF2Probe = null;
    let onF4Probe = null;
    let onF0DirEloc = 0;
    let onF2DirEloc = 0;
    let onF4DirEloc = 0;
    for (let f = 0; f <= 30; f++) {
      if (f <= 6 || f === 10 || f === 30) {
        const img = await stepAndCaptureHdr(scene, camera);
        assert.equal(img.nonFinite, 0, `F1 on f${f} non-finite pixels`);
        const st = roiStats(img, 0.3, 0.3, 0.7, 0.7);
        const fl = roiStats(img, 0.2, 0.80, 0.8, 0.98).mean;
        onCurve.push({ f, mean: +st.mean.toFixed(5), minBlock: +st.minBlock.toFixed(5), floor: +fl.toFixed(5) });
        if (f === 0) { onF0Probe = await readDirectElocMean(fixedDirectSlots); onF0DirEloc = onF0Probe.fixedEloc; }
        if (f === 2) { onF2Probe = await readDirectElocMean(fixedDirectSlots); onF2DirEloc = onF2Probe.fixedEloc; }
        if (f === 4) { onF4Probe = await readDirectElocMean(fixedDirectSlots); onF4DirEloc = onF4Probe.fixedEloc; }
      } else {
        await stepFrame(scene, camera);
      }
    }
    const giEvOn2 = renderer.globalIlluminationEvidence(scene);
    const onSteady2 = onCurve[onCurve.length - 1].mean;
    // Strict ground-truth denominator: compare Event B against true settled ON radiance (`onStats.mean`),
    // never inflating progress by normalizing against an unconverged `onCurve[30]`!
    const trueJump = Math.max(onStats.mean - offSteady, 1e-6);
    const onF0RiseFrac = (onCurve[0].mean - offSteady) / trueJump;
    const onF1RiseFrac = (onCurve[1].mean - offSteady) / trueJump;
    const onF2RiseFrac = (onCurve[2].mean - offSteady) / trueJump;
    const onF4RiseFrac = (onCurve[4].mean - offSteady) / trueJump;
    const onF30RiseFrac = (onSteady2 - offSteady) / trueJump;
    const offF1DropFrac = (onStats.mean - offCurve[1].mean) / offJump;
    const sharcOnF0Frac = onDirEloc > 1e-5 ? onF0DirEloc / onDirEloc : 0;
    const sharcOnF2Frac = onDirEloc > 1e-5 ? onF2DirEloc / onDirEloc : 0;
    const sharcOnF4Frac = onDirEloc > 1e-5 ? onF4DirEloc / onDirEloc : 0;
    const sharcOnIndF2Frac = onDirProbe.fixedInd > 1e-5 ? (onF2Probe?.fixedInd ?? 0) / onDirProbe.fixedInd : 0;
    const sharcAllIndF2Frac = onDirProbe.allInd > 1e-5 ? (onF2Probe?.allInd ?? 0) / onDirProbe.allInd : 0;

    // Event C: Smooth local-light orbit (15 frames) -> 0 full clears, 0 black blocks
    let orbitMinBlock = Infinity;
    for (let k = 0; k < 15; k++) {
      point.position.set(1.3 + 0.15 * Math.cos(k * 0.3), 2.0, 0.6 * Math.sin(k * 0.3));
      point.updateMatrices();
      point.notifyChanged();
      if (k === 5 || k === 14) {
        const img = await stepAndCaptureHdr(scene, camera);
        assert.equal(img.nonFinite, 0, "F1 orbit non-finite pixels");
        orbitMinBlock = Math.min(orbitMinBlock, roiStats(img, 0.3, 0.3, 0.7, 0.7).minBlock);
      } else {
        await stepFrame(scene, camera);
      }
    }
    const clearsAfter = renderer.globalIlluminationEvidence(scene).changeCounters.clears;

    const checks = {
      indirectOnStrictlyBrighterThanOff: onStats.mean > offSteady * 4.0 && onStats.mean > 0.01,
      offF0SameSignDrop: offF0DropFrac > 0.75 && offF0DirEloc === 0,
      offNearCompleteByF2: offF2DropFrac >= 0.90,
      onF0SameSignRise: onF0RiseFrac > 0.35 && sharcOnF0Frac >= 0.85,
      sharcOnNearCompleteByF2:
        sharcOnF2Frac >= 0.95 &&
        sharcOnF4Frac >= 0.95 &&
        sharcAllIndF2Frac >= 0.95 &&
        sharcOnIndF2Frac >= 0.93,
      screenOnFastRecoveryByF2: onF2RiseFrac >= 0.80 && onF30RiseFrac >= 0.90,
      zeroBlackSquares: minBlockOff >= 0 && orbitMinBlock > 0.002,
      zeroFullClears: clearsAfter === clears0,
      zeroGpuErrors: errors.length === 0,
    };
    return {
      passed: Object.values(checks).every(Boolean),
      checks,
      metrics: {
        onMean: +onStats.mean.toFixed(5),
        onFloor: +onFloor.toFixed(5),
        offSteady: +offSteady.toFixed(5),
        onSteady2: +onSteady2.toFixed(5),
        offF0DropFrac: +offF0DropFrac.toFixed(4),
        offF1DropFrac: +offF1DropFrac.toFixed(4),
        offF2DropFrac: +offF2DropFrac.toFixed(4),
        offF4DropFrac: +offF4DropFrac.toFixed(4),
        onF0RiseFrac: +onF0RiseFrac.toFixed(4),
        onF1RiseFrac: +onF1RiseFrac.toFixed(4),
        onF2RiseFrac: +onF2RiseFrac.toFixed(4),
        onF4RiseFrac: +onF4RiseFrac.toFixed(4),
        onF30RiseFrac: +onF30RiseFrac.toFixed(4),
        onDirEloc: +onDirEloc.toFixed(4),
        offF0DirEloc: +offF0DirEloc.toFixed(4),
        sharcOnF0Frac: +sharcOnF0Frac.toFixed(4),
        sharcOnF2Frac: +sharcOnF2Frac.toFixed(4),
        sharcOnF4Frac: +sharcOnF4Frac.toFixed(4),
        sharcOnIndF2Frac: +sharcOnIndF2Frac.toFixed(4),
        sharcAllIndF2Frac: +sharcAllIndF2Frac.toFixed(4),
        probes: {
          onDirProbe: { ...onDirProbe, fixedSlots: undefined },
          offF0Probe,
          onF0Probe,
          onF2Probe,
          onF4Probe,
        },
        orbitMinBlock: +orbitMinBlock.toFixed(5),
        clears0,
        clearsAfter,
        lightCountOn: giEvOn.lightGrid?.lightCount,
        lightCountOff: giEvOff.lightGrid?.lightCount,
        lightCountOn2: giEvOn2.lightGrid?.lightCount,
        lightRebuildsOn: giEvOn.lightGrid?.rebuilds,
        lightRebuildsOff: giEvOff.lightGrid?.rebuilds,
        lightRebuildsOn2: giEvOn2.lightGrid?.rebuilds,
        offCurve,
        onCurve,
        errors,
      },
    };
  } finally {
    renderer.destroy();
  }
}

// ---------------------------------------------------------------------------
// F2 + F3 + F4: Moving PointLight Local VSM pages, cube seams, low-poly terminator
// ---------------------------------------------------------------------------
async function runSubtestF234(kernels) {
  clearCaptureOverrides();
  const { renderer, errors, stepFrame, stepAndCaptureHdr, waitPipelinesReady } = await createRendererAndStep(false, kernels, false);
  const boxGeo = new BoxGeometry();
  const sphereGeo = buildLowPolySphereGeometry(0.85, 10, 6);
  const scene = new Scene();
  try {
    scene.lights.environment = constantEnvironment([0.0, 0.0, 0.0]);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(false);
    renderer.setVsmSettings({
      localShadowsEnabled: true,
      localShadowFilterMode: "soft-pcss",
      localShadowNormalBias: 1.5,
    });

    const floorMat = matte([0.8, 0.8, 0.8]);
    const casterMat = matte([0.4, 0.4, 0.4]);
    const sphereMat = matte([0.75, 0.75, 0.75]);

    scene.add(boxMesh(boxGeo, floorMat, [-8, -0.2, -8], [8, 0.0, 8]));
    const casterMin = [-0.5, 0.7, -0.5];
    const casterMax = [0.5, 1.7, 0.5];
    scene.add(boxMesh(boxGeo, casterMat, casterMin, casterMax));

    const sphereCenter = [2.2, 0.85, 0.3];
    const sphereRadius = 0.85;
    const sphereMesh = new Mesh(sphereGeo, sphereMat);
    sphereMesh.position.set(sphereCenter[0], sphereCenter[1], sphereCenter[2]);
    sphereMesh.updateMatrices();
    scene.add(sphereMesh);

    const point = new PointLight();
    point.color = new Color(1.0, 1.0, 1.0);
    point.intensity = 70.0;
    point.distance = 18.0;
    point.radius = 0.08;
    point.near_clip_distance = 0.08;
    point.casts_shadow = true;
    point.position.set(-2.2, 2.8, -2.0);
    point.updateMatrices();
    point.notifyChanged();
    scene.add(point);

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 55;
    camera.near = 0.05;
    camera.far = 200;
    camera.position.set(0.6, 5.2, 6.2);
    camera.lookAt({ x: 0.7, y: 0.4, z: 0.0 });
    camera.update();

    await renderer.prepare(scene);
    await waitPipelinesReady(scene, camera);
    for (let i = 0; i < 6; i++) await stepFrame(scene, camera);

    // Sweep point light smoothly across 10 frames crossing virtual pages, diagonal corners & 90° cube seams!
    let worstUmbraLeak = 0;
    let totalUmbraSamples = 0;
    let umbraSum = 0;
    let seamVisSum = 0;
    let seamVisCount = 0;
    let clearVisSum = 0;
    let clearVisCount = 0;
    let maxBacklitSphereVis = 0;
    let backlitSphereCount = 0;
    let worstFrameUmbraMean = 0;
    let nonZeroPixels = 0;

    for (let step = 0; step < 10; step++) {
      const t = step / 9;
      const lx = -2.2 + t * 3.0;
      const ly = 2.8;
      const lz = -2.0 + t * 2.8;
      point.position.set(lx, ly, lz);
      point.updateMatrices();
      point.notifyChanged();
      const img = await stepAndCaptureHdr(scene, camera);
      assert.equal(img.nonFinite, 0, `F234 step ${step} non-finite pixels`);
      if (step === 0) {
        for (let i = 0; i < img.rgb.length; i += 3) {
          if (img.rgb[i] > 0 || img.rgb[i + 1] > 0 || img.rgb[i + 2] > 0) nonZeroPixels++;
        }
      }

      let fUmbraSum = 0;
      let fUmbraCnt = 0;
      // Sample dense grid over screen
      for (let py = 24; py < HEIGHT - 24; py += 4) {
        for (let px = 24; px < WIDTH - 24; px += 4) {
          const ray = cameraPixelRay(camera, px, py, WIDTH, HEIGHT);
          const tSph = raySphereIntersect(ray.origin, ray.dir, 50, sphereCenter, sphereRadius);
          const tFloor = ray.dir[1] < -1e-4 ? -ray.origin[1] / ray.dir[1] : null;
          const hitCaster = rayAabbIntersect(ray.origin, ray.dir, tFloor ?? 50, casterMin, casterMax);
          const pIdx = (py * WIDTH + px) * 3;
          const lum = lum709(img.rgb[pIdx], img.rgb[pIdx + 1], img.rgb[pIdx + 2]);

          // F4: Low-poly sphere backlit speckle check strictly inside the inscribed 10x6 polyhedron
          // (inradius >= R * cos(pi/10) * cos(pi/12) = 0.919 R -> check R * 0.85 so rays never graze the
          // lit floor behind a flat chord edge) and strictly past the 18-deg facet half-angle (ndl <= -0.35).
          const tSphInner = raySphereIntersect(ray.origin, ray.dir, 50, sphereCenter, sphereRadius * 0.85);
          if (tSphInner !== null && (tFloor === null || tSphInner < tFloor) && !hitCaster) {
            const hp = [
              ray.origin[0] + ray.dir[0] * tSphInner,
              ray.origin[1] + ray.dir[1] * tSphInner,
              ray.origin[2] + ray.dir[2] * tSphInner,
            ];
            const n = [
              (hp[0] - sphereCenter[0]) / (sphereRadius * 0.85),
              (hp[1] - sphereCenter[1]) / (sphereRadius * 0.85),
              (hp[2] - sphereCenter[2]) / (sphereRadius * 0.85),
            ];
            const toL = [lx - hp[0], ly - hp[1], lz - hp[2]];
            const distL = Math.hypot(toL[0], toL[1], toL[2]);
            const ndl = (n[0] * toL[0] + n[1] * toL[1] + n[2] * toL[2]) / distL;
            if (ndl <= -0.35) {
              const expectedMaxLit = (point.intensity / (distL * distL)) * (0.75 / Math.PI);
              const visRatio = lum / Math.max(expectedMaxLit, 1e-4);
              maxBacklitSphereVis = Math.max(maxBacklitSphereVis, visRatio);
              backlitSphereCount++;
            }
            continue;
          }
          if (tSph !== null && (tFloor === null || tSph < tFloor) && !hitCaster) {
            continue;
          }

          if (tFloor === null || tFloor <= 0 || hitCaster) continue;
          const wx = ray.origin[0] + ray.dir[0] * tFloor;
          const wz = ray.origin[2] + ray.dir[2] * tFloor;
          if (Math.abs(wx) > 5.5 || Math.abs(wz) > 5.5) continue;

          const toL = [lx - wx, ly, lz - wz];
          const distL = Math.hypot(toL[0], toL[1], toL[2]);
          if (distL >= 14.0 || distL < 0.5) continue;
          const lDir = [toL[0] / distL, toL[1] / distL, toL[2] / distL];
          const ndl = lDir[1];
          // Analytical unoccluded floor luminance: (I * (1 - (d/R)^4)^2 / d^2) * ndl * albedo / PI
          const rRatio = distL / point.distance;
          const win = Math.max(0, 1 - Math.pow(rRatio, 4));
          const expectedLit = ((point.intensity * win * win) / (distL * distL)) * ndl * (0.8 / Math.PI);
          if (expectedLit < 0.02) continue;
          const vis = lum / expectedLit;

          // T0 analytic occlusion with 0.22 m penumbra safety margin for deep umbra vs clean lit
          const occludedTight =
            rayAabbIntersect([wx, 0.002, wz], lDir, distL, [-0.30, 0.90, -0.30], [0.30, 1.50, 0.30]);
          const occludedWide =
            rayAabbIntersect([wx, 0.002, wz], lDir, distL, [-0.75, 0.45, -0.75], [0.75, 1.95, 0.75]) ||
            raySphereIntersect([wx, 0.002, wz], lDir, distL, sphereCenter, sphereRadius + 0.25) !== null;

          if (occludedTight) {
            worstUmbraLeak = Math.max(worstUmbraLeak, vis);
            umbraSum += vis;
            totalUmbraSamples++;
            fUmbraSum += vis;
            fUmbraCnt++;
          } else if (!occludedWide) {
            // F3: Check 90° cubemap face seams (|dx| ~ |dy|, |dz| ~ |dy|, or |dx| ~ |dz|)
            const ax = Math.abs(wx - lx);
            const ay = Math.abs(-ly);
            const az = Math.abs(wz - lz);
            const maxA = Math.max(ax, ay, az);
            const secondA = ax + ay + az - maxA - Math.min(ax, ay, az);
            const nearSeam = maxA - secondA < 0.14 * maxA;
            if (nearSeam) {
              seamVisSum += vis;
              seamVisCount++;
            } else {
              clearVisSum += vis;
              clearVisCount++;
            }
          }
        }
      }
      if (fUmbraCnt > 0) {
        worstFrameUmbraMean = Math.max(worstFrameUmbraMean, fUmbraSum / fUmbraCnt);
      }
    }

    const umbraMean = totalUmbraSamples > 0 ? umbraSum / totalUmbraSamples : 1;
    const seamMean = seamVisCount > 0 ? seamVisSum / seamVisCount : 0;
    const clearMean = clearVisCount > 0 ? clearVisSum / clearVisCount : 0;
    const seamDiff = Math.abs(seamMean - clearMean);

    const checks = {
      umbraSamplesPresent: totalUmbraSamples >= 80,
      f2ZeroMissingPageBrightFlash: worstUmbraLeak < 0.08 && worstFrameUmbraMean < 0.03,
      f3CubeSeamSamplesPresent: seamVisCount >= 50 && clearVisCount >= 100,
      f3CubeSeamContinuous: seamMean > 0.85 && seamDiff < 0.08,
      f4LowPolyBacklitZeroSpeckles: backlitSphereCount >= 40 && maxBacklitSphereVis < 0.01,
      zeroGpuErrors: errors.length === 0,
    };
    return {
      passed: Object.values(checks).every(Boolean),
      checks,
      metrics: {
        totalUmbraSamples,
        umbraMean: +umbraMean.toFixed(5),
        worstFrameUmbraMean: +worstFrameUmbraMean.toFixed(5),
        worstUmbraLeak: +worstUmbraLeak.toFixed(5),
        seamVisCount,
        seamMean: +seamMean.toFixed(4),
        clearMean: +clearMean.toFixed(4),
        seamDiff: +seamDiff.toFixed(4),
        backlitSphereCount,
        maxBacklitSphereVis: +maxBacklitSphereVis.toFixed(5),
        nonZeroPixels,
        errors,
      },
    };
  } finally {
    renderer.destroy();
  }
}

// ---------------------------------------------------------------------------
// F5: Dynamic large occluder (promoted shutter) + < 10 cm thin wall & moving rod
// ---------------------------------------------------------------------------
async function runSubtestF5(kernels) {
  clearCaptureOverrides();
  const { renderer, device, errors, stepFrame, waitGiReady } = await createRendererAndStep(true, kernels, false);
  const geometry = new BoxGeometry();
  const scene = new Scene();
  try {
    scene.lights.environment = constantEnvironment([0.3, 0.4, 0.5]);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(false);

    const grey = matte([0.5, 0.5, 0.5]);
    scene.add(boxMesh(geometry, grey, [-8, -0.2, -8], [8, 0.0, 8]));
    // Dynamic skylight shutter (4.0 x 0.18 x 4.0 m) at y = 3.0 (bottom face at y = 2.91)
    const shutter = boxMesh(geometry, grey, [-2.0, 2.91, -2.0], [2.0, 3.09, 2.0]);
    scene.add(shutter);
    // Static 4 cm (< 10 cm!) thin vertical partition at x = 2.0 (x in [1.98, 2.02])
    const thinStatic = boxMesh(geometry, grey, [1.98, 0.0, -1.5], [2.02, 2.4, 1.5]);
    scene.add(thinStatic);
    // Moving 4 cm (< 10 cm!) thin rod at z = 1.5 (x in [-1.02, -0.98], z in [1.48, 1.52])
    const thinRod = boxMesh(geometry, grey, [-1.02, 0.0, 1.48], [-0.98, 2.0, 1.52]);
    scene.add(thinRod);
    // Card F5 frame-0 stationary rigid body (1.0 x 1.5 x 1.0 m thick — NOT thin, NEVER moved during warmup!)
    const frame0Rigid = boxMesh(geometry, grey, [6.0, 0.5, -2.5], [7.0, 2.0, -1.5]);
    scene.add(frame0Rigid);

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 60;
    camera.near = 0.03;
    camera.far = 200;
    camera.position.set(0.0, 1.2, 4.5);
    camera.lookAt({ x: 0.0, y: 1.2, z: 0.0 });
    camera.update();

    await renderer.prepare(scene);
    await waitGiReady(scene, camera);

    // Promote shutter & thinRod into GiDynamicClassifier (> 65 moving frames)
    for (let i = 0; i < 68; i++) {
      shutter.position.set(-2.0 + 0.5 * Math.sin(i * 0.2), 3.0, 0.0);
      shutter.updateMatrices();
      thinRod.position.set(-1.0 + 0.2 * Math.sin(i * 0.2), 1.0, 1.5);
      thinRod.updateMatrices();
      await stepFrame(scene, camera);
    }

    const traceModule = device.createShaderModule({ label: "card-f5-trace", code: GI_WORLD_TRACE_BATCH_WGSL });
    const tracePipe = await device.createComputePipelineAsync({
      label: "card-f5-trace",
      layout: "auto",
      compute: { module: traceModule, entryPoint: "gi_world_trace_batch" },
    });

    const traceRaysNow = async (rays) => {
      let traced = null;
      const rayWords = new Float32Array((rays.length * GI_WORLD_TRACE_RAY_BYTES) / 4);
      for (let i = 0; i < rays.length; i++) {
        rayWords.set([...rays[i].origin, rays[i].tMax, ...rays[i].dir, 0], (i * GI_WORLD_TRACE_RAY_BYTES) / 4);
      }
      const rayBuf = device.createBuffer({
        size: rayWords.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(rayBuf, 0, rayWords);
      const hitBytes = rays.length * GI_WORLD_TRACE_HIT_BYTES;
      const hitBuf = device.createBuffer({
        size: hitBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      });
      const readBuf = device.createBuffer({
        size: hitBytes,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });

      renderer.setGlobalIlluminationOracleHooks(scene, {
        encodeHook: (command, res) => {
          if (traced !== null) return;
          traced = true;
          const sdf = res.worldSdf.tracingResources;
          const bg = device.createBindGroup({
            layout: tracePipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: sdf.fineTable } },
              { binding: 1, resource: { buffer: sdf.coarseTable } },
              { binding: 2, resource: sdf.fineAtlas.createView() },
              { binding: 3, resource: sdf.coarseAtlas.createView() },
              { binding: 4, resource: { buffer: sdf.window } },
              { binding: 5, resource: { buffer: rayBuf } },
              { binding: 6, resource: { buffer: hitBuf } },
              { binding: 7, resource: sdf.linearSampler },
              { binding: 8, resource: { buffer: sdf.sdfBlob } },
            ],
          });
          const pass = command.gpu_encoder.beginComputePass({ label: "card-f5-trace" });
          pass.setPipeline(tracePipe);
          pass.setBindGroup(0, bg);
          pass.dispatchWorkgroups(Math.ceil(rays.length / GI_WORLD_TRACE_WORKGROUP));
          pass.end();
          command.gpu_encoder.copyBufferToBuffer(hitBuf, 0, readBuf, 0, hitBytes);
        },
      });
      await stepFrame(scene, camera);
      renderer.setGlobalIlluminationOracleHooks(scene, { encodeHook: null });
      await device.queue.onSubmittedWorkDone();
      assert.equal(traced, true, "F5 encodeHook must execute on the exact frame");
      await readBuf.mapAsync(GPUMapMode.READ);
      const u32 = new Uint32Array(readBuf.getMappedRange().slice(0));
      const f32 = new Float32Array(u32.buffer);
      readBuf.unmap();
      rayBuf.destroy();
      hitBuf.destroy();
      readBuf.destroy();
      return rays.map((_, i) => {
        const at = (i * GI_WORLD_TRACE_HIT_BYTES) / 4;
        return {
          kind: u32[at],
          t: +f32[at + 1].toFixed(4),
          flags: Math.round(f32[at + 11]),
        };
      });
    };

    // Frame A (0th frame after snapping shutter CLOSED at x = 0, moving rod to x = -0.60,
    // and moving previously stationary 1 m thick `frame0Rigid` for the VERY FIRST TIME onto z = -2.0!)
    shutter.position.set(0.0, 3.0, 0.0);
    shutter.updateMatrices();
    thinRod.position.set(-0.6, 1.0, 1.5);
    thinRod.updateMatrices();
    frame0Rigid.position.set(0.0, 1.25, -2.0);
    frame0Rigid.updateMatrices();
    const probeRays = [
      { name: "shutter", origin: [0.0, 1.0, 0.0], dir: [0, 1, 0], tMax: 200.0 },      // exact T0 = 1.91 m
      { name: "thinStatic4cm", origin: [0.0, 1.2, 0.0], dir: [1, 0, 0], tMax: 10.0 },  // exact T0 = 1.98 m
      { name: "thinRodMoving", origin: [0.0, 1.0, 1.5], dir: [-1, 0, 0], tMax: 10.0 }, // exact T0 = 0.58 m
      { name: "frame0Rigid", origin: [0.0, 1.25, 0.0], dir: [0, 0, -1], tMax: 200.0 }, // exact T0 = 1.50 m
    ];
    const closedOut = await traceRaysNow(probeRays);

    // Frame B (exact 0th frame after snapping shutter OPEN to x = -4.2, rod to x = -1.40,
    // and snapping `frame0Rigid` back to x = 6.5 — still only 2 patches < GI_DYNAMIC_PATCH_THRESHOLD = 4!)
    shutter.position.set(-4.2, 3.0, 0.0);
    shutter.updateMatrices();
    thinRod.position.set(-1.4, 1.0, 1.5);
    thinRod.updateMatrices();
    frame0Rigid.position.set(6.5, 1.25, -2.0);
    frame0Rigid.updateMatrices();
    const openOut = await traceRaysNow(probeRays);

    // Negative control: snap shutter CLOSED, arm revert.gi-local-obb-sdf-f5, verify promoted dynamic shutter misses!
    shutter.position.set(0.0, 3.0, 0.0);
    shutter.updateMatrices();
    armCaptureOverrides(["revert.gi-local-obb-sdf-f5"]);
    const revertOut = await traceRaysNow(probeRays);
    clearCaptureOverrides();

    const dynCount = renderer.globalIlluminationEvidence(scene).dynamicClassifier.dynamicCount;
    const checks = {
      dynamicPromoted: dynCount >= 2,
      closedShutterHitAtT0:
        closedOut[0].kind === GI_WORLD_TRACE_KIND.hit &&
        Math.abs(closedOut[0].t - 1.91) < 0.06 &&
        (closedOut[0].flags & 8) !== 0,
      openShutterZeroGhostOnFrame0: openOut[0].kind === GI_WORLD_TRACE_KIND.escape,
      static4cmThinWallHitAtT0:
        closedOut[1].kind === GI_WORLD_TRACE_KIND.hit && Math.abs(closedOut[1].t - 1.98) < 0.06,
      moving4cmRodFrame0HitA:
        closedOut[2].kind === GI_WORLD_TRACE_KIND.hit &&
        Math.abs(closedOut[2].t - 0.58) < 0.06 &&
        (closedOut[2].flags & 8) !== 0,
      moving4cmRodFrame0HitB:
        openOut[2].kind === GI_WORLD_TRACE_KIND.hit &&
        Math.abs(openOut[2].t - 1.38) < 0.06 &&
        (openOut[2].flags & 8) !== 0,
      frame0StationaryRigidFirstMoveHitPlane2:
        closedOut[3].kind === GI_WORLD_TRACE_KIND.hit &&
        Math.abs(closedOut[3].t - 1.50) < 0.06 &&
        (closedOut[3].flags & 8) !== 0,
      frame0StationaryRigidSecondMoveZeroGhost: openOut[3].kind === GI_WORLD_TRACE_KIND.escape,
      revertNegativeControlMissesDynamicShutter: revertOut[0].kind !== GI_WORLD_TRACE_KIND.hit,
      zeroGpuErrors: errors.length === 0,
    };
    return {
      passed: Object.values(checks).every(Boolean),
      checks,
      metrics: { dynCount, closedOut, openOut, revertOut, errors },
    };
  } finally {
    clearCaptureOverrides();
    renderer.destroy();
  }
}

// ---------------------------------------------------------------------------
// F6: Dark foreground pillar over bright parallel sunlit courtyard (1–2 px silhouette halo)
// ---------------------------------------------------------------------------
async function runSubtestF6(kernels) {
  clearCaptureOverrides();
  const { renderer, errors, stepFrame, stepAndCaptureHdr, waitGiReady } = await createRendererAndStep(true, kernels, true);
  const geometry = new BoxGeometry();
  const scene = new Scene();
  try {
    const sunDir = [-0.2, 0.72, 0.66];
    const sLen = Math.hypot(...sunDir);
    scene.lights.environment = constantEnvironment([1.4, 1.7, 2.2]);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun(
      sunDir.map((v) => v / sLen),
      [14.0, 13.0, 12.0]
    );

    // Bright sunlit courtyard wall (z = -10, normal +Z) + floor
    const brightWall = matte([0.85, 0.85, 0.85]);
    const darkPillar = new StandardMaterial();
    darkPillar.roughness_factor = 0.45;
    darkPillar.metallic_factor = 0.0;
    darkPillar.diffuse_color = new Color(0.04, 0.04, 0.04, 1);

    scene.add(boxMesh(geometry, brightWall, [-14, -0.2, -14], [14, 0.0, 8]));
    scene.add(boxMesh(geometry, brightWall, [-14, 0.0, -10.4], [14, 9.0, -10.0]));
    // Porch roof shading the foreground pillar at z in [-3.5, 4.0] so pillar is deeply dark
    scene.add(boxMesh(geometry, matte([0.08, 0.08, 0.08]), [-6, 3.2, -3.8], [6, 3.5, 5.0]));
    // Dark foreground pillar at z in [-3.0, -2.6], x in [-0.36, 0.36] (front normal +Z, parallel to courtyard wall!)
    scene.add(boxMesh(geometry, darkPillar, [-0.36, 0.0, -3.0], [0.36, 3.2, -2.6]));
    // Card F6 1-px odd-column thin dark foreground bar (z in [-2.61, -2.60], x in [-0.946, -0.933] -> column x=199 ODD,
    // straddling 2x2 quad [198,199] whose top-left x=198 is bright sunlit courtyard!). Exercises BOTH closest-foreground
    // 2x2 representative selection AND NATIVE_GI_UNRESOLVED_SKY vs revert's top-left tap + Sky IBL white halo.
    scene.add(boxMesh(geometry, darkPillar, [-0.946, 0.0, -2.61], [-0.933, 3.2, -2.60]));

    const camera = new PerspectiveCamera();
    camera.aspect = WIDTH / HEIGHT;
    camera.fovDegrees = 55;
    camera.near = 0.05;
    camera.far = 200;
    camera.position.set(0.0, 1.5, 2.0);
    camera.lookAt({ x: 0.0, y: 1.5, z: -5.0 });
    camera.update();

    await renderer.prepare(scene);
    await waitGiReady(scene, camera);
    for (let i = 0; i < 96; i++) await stepFrame(scene, camera);

    const measureSilhouette = (img) => {
      // Find exact analytic pillar screen x-range at mid-height y = HEIGHT/2 by ray-box intersection
      const midY = Math.floor(HEIGHT * 0.5);
      const pillarCols = [];
      for (let x = 0; x < WIDTH; x++) {
        const ray = cameraPixelRay(camera, x, midY, WIDTH, HEIGHT);
        if (rayAabbIntersect(ray.origin, ray.dir, 20, [-0.36, 0.0, -3.0], [0.36, 3.2, -2.6])) {
          pillarCols.push(x);
        }
      }
      assert.ok(pillarCols.length >= 24, `pillar must span >= 24 px, got ${pillarCols.length}`);
      const leftX = pillarCols[0];
      const rightX = pillarCols[pillarCols.length - 1];
      let innerSum = 0, innerCnt = 0;
      let edgeSum = 0, edgeCnt = 0, edgeMax = 0;
      let bgSum = 0, bgCnt = 0;
      for (let y = Math.floor(HEIGHT * 0.32); y < Math.floor(HEIGHT * 0.68); y++) {
        for (let x = leftX + 6; x <= rightX - 6; x++) {
          const i = (y * WIDTH + x) * 3;
          innerSum += lum709(img.rgb[i], img.rgb[i + 1], img.rgb[i + 2]);
          innerCnt++;
        }
        // Un-eroded 1–2 px foreground pillar silhouette columns (leftX, leftX+1, rightX-1, rightX)
        for (const x of [leftX, leftX + 1, rightX - 1, rightX]) {
          const i = (y * WIDTH + x) * 3;
          const l = lum709(img.rgb[i], img.rgb[i + 1], img.rgb[i + 2]);
          edgeSum += l;
          edgeMax = Math.max(edgeMax, l);
          edgeCnt++;
        }
        // Sunlit courtyard columns 12..24 px outside pillar
        for (let x = leftX - 24; x <= leftX - 12; x++) {
          const i = (y * WIDTH + x) * 3;
          bgSum += lum709(img.rgb[i], img.rgb[i + 1], img.rgb[i + 2]);
          bgCnt++;
        }
      }
      const thinCols = [];
      for (let x = 0; x < WIDTH; x++) {
        const ray = cameraPixelRay(camera, x, midY, WIDTH, HEIGHT);
        if (rayAabbIntersect(ray.origin, ray.dir, 20, [-0.946, 0.0, -2.61], [-0.933, 3.2, -2.60])) {
          thinCols.push(x);
        }
      }
      assert.ok(thinCols.length >= 1 && thinCols.length <= 2, `thin bar must span 1-2 px, got ${thinCols.length} (${thinCols.join(",")})`);
      let thinSum = 0, thinCnt = 0, thinMax = 0;
      for (let y = Math.floor(HEIGHT * 0.32); y < Math.floor(HEIGHT * 0.68); y++) {
        for (const x of thinCols) {
          const i = (y * WIDTH + x) * 3;
          const l = lum709(img.rgb[i], img.rgb[i + 1], img.rgb[i + 2]);
          thinSum += l;
          thinMax = Math.max(thinMax, l);
          thinCnt++;
        }
      }
      const thinMean = thinSum / Math.max(thinCnt, 1);
      const innerMean = innerSum / Math.max(innerCnt, 1);
      const edgeMean = edgeSum / Math.max(edgeCnt, 1);
      const bgMean = bgSum / Math.max(bgCnt, 1);
      return {
        pillarSpanPx: pillarCols.length,
        leftX,
        rightX,
        thinCols,
        innerMean: +innerMean.toFixed(5),
        edgeMean: +edgeMean.toFixed(5),
        edgeMax: +edgeMax.toFixed(5),
        thinMean: +thinMean.toFixed(5),
        thinMax: +thinMax.toFixed(5),
        bgMean: +bgMean.toFixed(5),
        contrastRatio: +(bgMean / Math.max(innerMean, 1e-5)).toFixed(2),
        edgeToInnerRatio: +(edgeMean / Math.max(innerMean, 1e-5)).toFixed(3),
        edgeLeakFracOfBg: +((edgeMean - innerMean) / Math.max(bgMean - innerMean, 1e-5)).toFixed(5),
        thinToInnerRatio: +(thinMean / Math.max(innerMean, 1e-5)).toFixed(3),
        thinLeakFracOfBg: +((thinMean - innerMean) / Math.max(bgMean - innerMean, 1e-5)).toFixed(5),
      };
    };

    const prodImg = await stepAndCaptureHdr(scene, camera);
    assert.equal(prodImg.nonFinite, 0, "F6 prod non-finite pixels");
    const prod = measureSilhouette(prodImg);

    armCaptureOverrides(["revert.half-gi-plane-upsample-f6"]);
    for (let i = 0; i < 3; i++) await stepFrame(scene, camera);
    const revImg = await stepAndCaptureHdr(scene, camera);
    assert.equal(revImg.nonFinite, 0, "F6 revert non-finite pixels");
    const rev = measureSilhouette(revImg);
    clearCaptureOverrides();

    const checks = {
      highContrastSetup: prod.contrastRatio > 15,
      edgeBleedStrictlyControlled: prod.edgeToInnerRatio <= 1.35 && prod.edgeLeakFracOfBg < 0.004,
      thinOddBarZeroHalo: prod.thinToInnerRatio <= 1.35 && prod.thinLeakFracOfBg < 0.004,
      prodStrictlyBeatsRevertOnOddSilhouette:
        prod.thinToInnerRatio < rev.thinToInnerRatio - 0.15 &&
        prod.thinLeakFracOfBg < rev.thinLeakFracOfBg * 0.5,
      zeroGpuErrors: errors.length === 0,
    };
    return {
      passed: Object.values(checks).every(Boolean),
      checks,
      metrics: { prod, rev, errors },
    };
  } finally {
    clearCaptureOverrides();
    renderer.destroy();
  }
}

export async function runCardFDynamicM3bGpu() {
  const kernels = await evaluationImageKernels();
  const f1 = await runSubtestF1(kernels);
  const f234 = await runSubtestF234(kernels);
  const f5 = await runSubtestF5(kernels);
  const f6 = await runSubtestF6(kernels);

  const passed = f1.passed && f234.passed && f5.passed && f6.passed;
  const result = { passed, f1, f234, f5, f6 };
  assert.ok(passed, `card-f-dynamic-m3b failed: ${JSON.stringify(result)}`);
  return result;
}
