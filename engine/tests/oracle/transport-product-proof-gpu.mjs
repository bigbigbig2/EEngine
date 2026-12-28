/**
 * Real GPU Transport Product Proof Oracle (`core-transport-product-proof` / `t-proof`).
 *
 * End-to-end verification across real producer -> consumer chains:
 *   1. Complete multi-lobe scene (opaque diffuse/specular/clearcoat, physical sun + VSM,
 *      shadowed local PointLight, GI + receiverCurrent, Hybrid Reflections, certified
 *      solid dielectric glass refraction + caustics, and lit forward OIT transparency):
 *      - Verifies ordinary steady-state frames keep unverified indirect GPU domains at
 *        `CPU_ENCODED` (`PARTIAL`, `gpu-indirect-unread`) rather than falsely claiming
 *        `EXACT_COMPLETE`.
 *      - Verifies explicit post-fence GPU qualification (`armOpticalQualificationReadback(true)`)
 *        upgrades active secondary domains to `COMPLETE` (`gpu-verified`, `gpuPendingCount === 0`)
 *        and produces finite positive per-lobe lighting terms + linear HDR.
 *   2. Caustics demand culling (`> 22 m` and `> 28 m`) vs true physical qualification:
 *      - Verifies heuristic range culling reports `outcome: "demand-culled"`,
 *        `qualification: "provisional-approx"`, `opticalComplete: false` (never `"no-demand"`
 *        or `"exact-complete"`), and upgrades to `"encoded"` / `"exact-complete"` when
 *        `transport.disable-caustic-demand-culling` is armed.
 *   3. Sub-50-micrometer (`20 µm`) nested solid occupancy, non-nested finite-ray-agreeing
 *      partial overlap rejection, and open-topology fail-closed rejection on real GPU
 *      `encodeSecondaryExteriorVacuum` + `SecondaryTransport.publishBounds`.
 *   4. Memory-pressure cache reclamation preflight (`Renderer.render` reclaims idle cached
 *      allocator memory and clears `vram_governor.underPressure` without deadlocking in
 *      `canRenderObservation`).
 *   5. Unbiased stochastic transport sample statistical equivalence + negative-control
 *      occlusion separation (`evaluateStochasticTransportEquivalence`).
 */
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { GeometryBuilder } from "../../.test-dist/geometry/GeometryBuilder.js";
import { Attribute } from "../../.test-dist/geometry/Attribute.js";
import { GeometryAttribute } from "../../.test-dist/geometry/GeometryAttribute.js";
import { BoxGeometry, buildBoxSourceGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide, TransparencyMode } from "../../.test-dist/material/enums.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { armCaptureOverrides, clearCaptureOverrides } from "../../.test-dist/devtools/CaptureOverrides.js";
import { setLightingTermsCapture } from "../../.test-dist/devtools/LightingTermsCapture.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { currentSecondaryMediumBounds } from "../../.test-dist/render/gi/SecondaryMediumBounds.js";
import {
  encodeSecondaryExteriorVacuum,
  prepareSecondaryExteriorVacuum
} from "../../.test-dist/render/gi/SecondaryMediumExterior.js";
import { giForwardPathBytes,giForwardPathArenaBytes } from "../../.test-dist/shaders/gi/gi_forward_incident.js";
import {
  authoredTexture,
  evaluationImageKernels,
  releaseFixtureTexture
} from "./texture-fixture.mjs";
import {
  evaluateStochasticTransportEquivalence,
  evaluateTransportProductQualification
} from "../../../tools/diagnostics/lib/transport-proof.mjs";

const W = 160;
const H = 120;
const HDR_ROW_PITCH = 256 * Math.ceil((W * 8) / 256);

function openQuadGeometry(id) {
  return new Geometry({
    sourceId: id,
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    attributes: [
      {
        semantic: "position",
        data: new Float32Array([-0.3, -0.3, 0, 0.3, -0.3, 0, 0.3, 0.3, 0, -0.3, 0.3, 0]),
        componentCount: 3
      },
      {
        semantic: "normal",
        data: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
        componentCount: 3
      }
    ]
  });
}

function squareTorusGeometry(id, ro = 0.75, ri = 0.25, hz = 0.5) {
  const outerRing = [
    [-ro, -ro],
    [ro, -ro],
    [ro, ro],
    [-ro, ro]
  ];
  const innerRing = [
    [-ri, -ri],
    [ri, -ri],
    [ri, ri],
    [-ri, ri]
  ];
  const positions = [];
  const normals = [];
  const indices = [];
  const pushQuad = (a, b, c, d) => {
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const acx = c[0] - a[0];
    const acy = c[1] - a[1];
    const acz = c[2] - a[2];
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    const base = positions.length / 3;
    for (const p of [a, b, c, d]) {
      positions.push(p[0], p[1], p[2]);
      normals.push(nx, ny, nz);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };
  for (let k = 0; k < 4; k++) {
    const n = (k + 1) % 4;
    const okTop = [outerRing[k][0], outerRing[k][1], hz];
    const onTop = [outerRing[n][0], outerRing[n][1], hz];
    const ikTop = [innerRing[k][0], innerRing[k][1], hz];
    const inTop = [innerRing[n][0], innerRing[n][1], hz];
    const okBot = [outerRing[k][0], outerRing[k][1], -hz];
    const onBot = [outerRing[n][0], outerRing[n][1], -hz];
    const ikBot = [innerRing[k][0], innerRing[k][1], -hz];
    const inBot = [innerRing[n][0], innerRing[n][1], -hz];
    pushQuad(okTop, onTop, inTop, ikTop);
    pushQuad(okBot, ikBot, inBot, onBot);
    pushQuad(okBot, onBot, onTop, okTop);
    pushQuad(ikTop, inTop, inBot, ikBot);
  }
  return new Geometry({
    sourceId: id,
    indices: new Uint16Array(indices),
    attributes: [
      {
        semantic: "position",
        data: new Float32Array(positions),
        componentCount: 3
      },
      {
        semantic: "normal",
        data: new Float32Array(normals),
        componentCount: 3
      }
    ]
  });
}

async function readBufferU32(device, buffer, byteLength = buffer.size) {
  const staging = device.createBuffer({
    size: byteLength,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(buffer, 0, staging, 0, byteLength);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const out = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

async function readRgba16FloatTextureMean(device, texture, x0, y0, x1, y1) {
  const staging = device.createBuffer({
    size: HDR_ROW_PITCH * H,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer(
      { texture },
      { buffer: staging, bytesPerRow: HDR_ROW_PITCH },
      [W, H, 1]
    );
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const view = new DataView(staging.getMappedRange());
    let sum = 0;
    let count = 0;
    let nonFinite = 0;
    let positive = 0;
    for (let y = y0; y < y1; y++) {
      const rowBase = y * HDR_ROW_PITCH;
      for (let x = x0; x < x1; x++) {
        const pxBase = rowBase + x * 8;
        const r = decodeFloat16(view.getUint16(pxBase, true));
        const g = decodeFloat16(view.getUint16(pxBase + 2, true));
        const b = decodeFloat16(view.getUint16(pxBase + 4, true));
        if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
          nonFinite++;
          continue;
        }
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        sum += lum;
        count++;
        if (lum > 1e-5) {
          positive++;
        }
      }
    }
    staging.unmap();
    return {
      meanLuminance: count > 0 ? sum / count : 0,
      count,
      nonFinite,
      positive
    };
  } finally {
    staging.destroy();
  }
}

async function stepSubmittedFrame(renderer, view, deadlineMs, stepLabel = "frame") {
  const viewFrameCount = () => renderer.viewStates.get(view)?.frameCount ?? 0;
  const v0 = viewFrameCount();
  const stepDeadline = Math.min(deadlineMs, performance.now() + 35000);
  while (viewFrameCount() === v0) {
    if (performance.now() >= stepDeadline) {
      throw new Error(
        `Renderer frame step timed out [${stepLabel}] ` +
          JSON.stringify({
            frameCount: renderer.frame_count,
            viewFrameCount: viewFrameCount(),
            lastDeferral: renderer._lastFrameDeferral,
            gate: renderer._lastPublicationGate,
            prep: renderer.pipelinePreparationEvidence(),
            firstFullOptical: renderer.startup?.firstFullOpticalCompletedAtMs ?? null,
            lastReceipt: renderer.startup?.lastOpticalReceipt ?? null,
            vram: renderer._graphics?.vram_governor?.evidence?.() ?? null
          })
      );
    }
    renderer.render(view);
    if (viewFrameCount() === v0) {
      await new Promise((r) => setTimeout(r, 6));
    }
  }
  await renderer.device.queue.onSubmittedWorkDone();
}

export async function runCoreTransportProductProofGpu() {
  const VRAM_BUDGET_BYTES = 512 * 1024 * 1024;
  const renderer = new Renderer({
    imageTextureKernels: await evaluationImageKernels(),
    vramGovernor: { budgetBytes: VRAM_BUDGET_BYTES },
    enableVsm: true,
    enablePhysicalEnvironment: true,
    autoExposure: false,
    fixedExposure: 1,
    globalIllumination: { enabled: true, profile: "performance" },
    ambientOcclusion: { enabled: true, mode: "fast" },
    screenSpaceReflections: { enabled: true, strength: 1 }
  });
  const errors = [];
  let target = null;
  let prevCreateTexture = null;

  try {
    await renderer.initialize({
      context: new OffscreenCanvas(W, H).getContext("webgpu")
    });
    const device = renderer.device;
    device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    prevCreateTexture = device.createTexture;
    device.createTexture = function (desc) {
      return prevCreateTexture.call(this, {
        ...desc,
        usage: desc.usage | GPUTextureUsage.COPY_SRC
      });
    };

    renderer.resize(W, H);
    renderer.bloom_enabled = false;
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.setToneMapping("neutral");

    target = device.createTexture({
      size: [W, H],
      format: "rgba8unorm",
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.TEXTURE_BINDING
    });

    // --- 1. Build multi-lobe producer -> all real consumers scene ---
    const scene = new Scene();
    scene.physical_environment.setSource("physical");
    const sunLen = Math.hypot(0.28, 0.88, 0.38);
    scene.physical_environment.setSun(
      [0.28 / sunLen, 0.88 / sunLen, 0.38 / sunLen],
      [7.5, 7.2, 6.8]
    );
    scene.physical_environment.setSkyLuminanceScale(0.45);

    const floorMat = new StandardMaterial();
    floorMat.diffuse_color.set(0.42, 0.4, 0.38, 1);
    floorMat.roughness_factor = 0.35;
    floorMat.clearcoat_factor = 0.45;
    floorMat.clearcoat_roughness_factor = 0.08;
    const floor = Mesh.from(new BoxGeometry(16, 0.25, 16), floorMat);
    floor.position.set(0, -0.125, 0);
    scene.add(floor);

    const backWallMat = new StandardMaterial();
    backWallMat.diffuse_color.set(0.44, 0.22, 0.18, 1);
    backWallMat.roughness_factor = 0.55;
    const backWall = Mesh.from(new BoxGeometry(10, 4.2, 0.3), backWallMat);
    backWall.position.set(0, 2.0, -4.2);
    scene.add(backWall);

    const mirrorMat = new StandardMaterial();
    mirrorMat.diffuse_color.set(0.72, 0.75, 0.78, 1);
    mirrorMat.metallic_factor = 0.85;
    mirrorMat.roughness_factor = 0.06;
    const mirror = Mesh.from(new BoxGeometry(2.2, 1.9, 0.2), mirrorMat);
    mirror.position.set(-2.4, 1.0, -1.8);
    scene.add(mirror);

    // Certified closed solid dielectric caster & refractor:
    // Centered at (0, 1.28, -0.6) so camera at (0, 1.28, 3.2) lies strictly within its
    // X/Y projection [-0.45..0.45] x [0.98..1.58], avoiding grazing 83-degree top-face
    // waveguide TIR traps (>16 internal bounces) while sun & localLight cast caustics onto floor.
    const glassMat = new StandardMaterial();
    glassMat.diffuse_color.set(0.88, 0.94, 0.98, 1);
    glassMat.roughness_factor = 0.02;
    glassMat.transmission_factor = 1.0;
    glassMat.thickness_factor = 0.16;
    glassMat.ior_factor = 1.49;
    glassMat.attenuation_color.set(0.62, 0.78, 0.88, 1);
    glassMat.attenuation_distance = 0.55;
    const glassPrism = Mesh.from(new BoxGeometry(0.9, 0.6, 0.16), glassMat);
    glassPrism.position.set(0.0, 1.28, -0.6);
    glassPrism.castShadow = true;
    scene.add(glassPrism);

    // Shadowed punctual PointLight
    const localLight = new PointLight();
    localLight.color.set(1.0, 0.88, 0.72);
    localLight.intensity = 36.0;
    localLight.distance = 14.0;
    localLight.casts_shadow = true;
    localLight.position.set(1.6, 2.4, 1.2);
    scene.add(localLight);

    const camera = new PerspectiveCamera({ aspect: W / H, fov: 55, near: 0.08, far: 80 });
    camera.position.set(0, 1.28, 3.2);
    camera.lookAt({ x: 0, y: 0.72, z: -1.2 });
    camera.update();

    const view = renderer.createView({
      scene,
      camera,
      target,
      fixedExposure: 1,
      temporal: false
    });
    await renderer.prepare(scene);

    const deadline = performance.now() + 160000;
    const warmupDeadline = performance.now() + 80000;
    // Warm up until all async PSO compilations and startup optical certification settle
    while (performance.now() < warmupDeadline) {
      await stepSubmittedFrame(renderer, view, warmupDeadline, "warmup");
      const prep = renderer.pipelinePreparationEvidence();
      if (prep.failed) {
        throw new Error(`Pipeline compilation failed: ${JSON.stringify(prep)}`);
      }
      if (
        !prep.active &&
        !prep.queued &&
        !renderer.sceneUsesBootstrapShading(scene) &&
        renderer.startup.firstFullOpticalCompletedAtMs !== null
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 16));
    }
    if (renderer.startup.firstFullOpticalCompletedAtMs === null) {
      const glassPendingBuf =
        (renderer.viewStates.get(view) ?? renderer._defaultViewState)?.solidGlassRefraction
          ?.lastOpticalPendingBuffer ?? null;
      const glassPending = glassPendingBuf ? (await readBufferU32(device, glassPendingBuf, 4))[0] : null;
      throw new Error(
        `Startup optical certification did not complete in warmup: ` +
          JSON.stringify({
            frameCount: renderer.frame_count,
            glassPendingPixels: glassPending,
            lastReceipt: renderer.startup.lastOpticalReceipt
          })
      );
    }
    // Settle GI probes/cache a few more frames
    for (let i = 0; i < 6; i++) {
      await stepSubmittedFrame(renderer, view, deadline, `settle-${i}`);
    }
    assert.equal(errors.length, 0, `GPU validation errors during warmup: ${errors.join("; ")}`);
    assert.notEqual(
      renderer.startup.firstFullOpticalCompletedAtMs,
      null,
      `Startup optical certification did not complete: ${JSON.stringify(renderer.startup.lastOpticalReceipt)}`
    );

    // --- 1A. Ordinary frame (no diagnostic readback): indirect GPU domains MUST NOT claim EXACT_COMPLETE ---
    renderer.armOpticalQualificationReadback(false);
    await stepSubmittedFrame(renderer, view, deadline);
    const ordinaryQual = renderer.lastOpticalQualification;
    assert.ok(ordinaryQual, "missing ordinary lastOpticalQualification");
    const ordinaryCheck = evaluateTransportProductQualification({
      opticalQualification: ordinaryQual
    });
    assert.equal(
      ordinaryCheck.valid,
      true,
      `ordinary frame failed task/sample qualification invariants: ${ordinaryCheck.reasons.join("; ")}`
    );
    for (const domainName of ["reflection", "glass"]) {
      const rec = ordinaryQual.secondaryDomains[domainName];
      assert.ok(rec, `expected active secondary domain '${domainName}' on ordinary frame`);
      assert.equal(
        rec.taskState,
        "cpu-encoded",
        `unexpected ordinary taskState '${rec.taskState}' on '${domainName}'`
      );
      assert.equal(rec.closure?.inCommandContinuation ?? 0, 0);
      assert.equal(rec.sampleQualification, "partial");
      assert.equal(rec.gpuWorkState, "gpu-indirect-unread");
    }
    assert.equal(
      ordinaryQual.caustics?.encoded,
      true,
      "expected active caustics on ordinary frame"
    );
    assert.equal(
      ordinaryQual.caustics?.qualification,
      "pending",
      "ordinary frame without GPU readback must not certify caustics as exact-complete"
    );
    assert.equal(ordinaryQual.caustics?.gpuVerified, false);
    assert.equal(ordinaryQual.caustics?.gpuPendingCount, null);

    // --- 1B. Post-fence GPU-verified qualification on ordinary production shaders ---
    renderer.armOpticalQualificationReadback(true);
    await stepSubmittedFrame(renderer, view, deadline);
    const verifiedQual = await renderer.awaitLastOpticalQualification();
    assert.ok(verifiedQual, "missing GPU-verified optical qualification");
    const verifiedCheck = evaluateTransportProductQualification(
      { opticalQualification: verifiedQual },
      { requireGpuVerified: true, requireExactOptical: true }
    );
    assert.equal(
      verifiedCheck.valid,
      true,
      `post-fence Transport product qualification failed: ${verifiedCheck.reasons.join("; ")}`
    );
    assert.equal(verifiedQual.gpuQualified, true);
    assert.equal(verifiedQual.opticalComplete, true);
    assert.equal(verifiedQual.caustics?.qualification, "exact-complete");
    assert.equal(verifiedQual.caustics?.gpuVerified, true);
    assert.equal(verifiedQual.caustics?.gpuPendingCount, 0);
    assert.equal(verifiedQual.giGapStats?.unresolvedGapPixels, 0);
    for (const domainName of ["reflection", "glass"]) {
      const rec = verifiedQual.secondaryDomains[domainName];
      assert.ok(rec, `expected post-fence receipt for '${domainName}'`);
      assert.equal(rec.taskState, "complete");
      assert.equal(rec.gpuWorkState, "gpu-verified");
      assert.ok(
        Number.isSafeInteger(rec.gpuActualWorkCount) &&
          rec.gpuActualWorkCount > 0 &&
          rec.gpuActualWorkCount < rec.cpuEncodedCount,
        `expected 0 < gpuActualWorkCount < cpuEncodedCount on '${domainName}', got ${JSON.stringify(rec)}`
      );
      assert.equal(rec.gpuCompletedCount, rec.gpuActualWorkCount);
      assert.equal(rec.gpuPendingCount, 0);
      assert.equal(rec.gpuContinuationCount, 0);
    }

    // --- 1C. Per-lobe producer -> consumer lighting terms attribution proof ---
    const activeSurface = (renderer.viewStates.get(view) ?? renderer._defaultViewState).surface;
    setLightingTermsCapture(true);
    let lobeTotals = null;
    try {
      // Kick lazy capture-only lightingTerms PSOs (Pass 2A + halfResGi + Pass 2B with GI=true),
      // waiting until two consecutive settled frames produce both lightingTerms buffers.
      let consecutiveReady = 0;
      while (performance.now() < deadline) {
        await stepSubmittedFrame(renderer, view, deadline, "lighting-terms-capture");
        await activeSurface.waitForPendingDeferredPipelines();
        const prep = renderer.pipelinePreparationEvidence();
        const lt = activeSurface.lastProducts?.deferredLightingAudit?.lightingTerms;
        if (!prep.active && !prep.queued && lt?.buffer && lt.extBuffer) {
          consecutiveReady++;
          if (consecutiveReady >= 2) {
            break;
          }
        } else {
          consecutiveReady = 0;
          await new Promise((r) => setTimeout(r, 16));
        }
      }

      const surfaceProducts = activeSurface.lastProducts;
      assert.ok(surfaceProducts?.hdr, "missing final surface HDR texture");
      const hdrStats = await readRgba16FloatTextureMean(device, surfaceProducts.hdr, 16, 16, W - 16, H - 16);
      assert.equal(hdrStats.nonFinite, 0, "final HDR contains NaN/Inf");
      assert.ok(hdrStats.meanLuminance > 0.01 && hdrStats.positive > 500, "final HDR lacks positive energy");

      const termsInfo = surfaceProducts.deferredLightingAudit?.lightingTerms;
      assert.ok(termsInfo?.buffer && termsInfo.extBuffer, "missing lightingTerms capture buffers");
      const termsWords = await readBufferU32(device, termsInfo.buffer);
      const extWords = await readBufferU32(device, termsInfo.extBuffer);
      let totalSum = 0;
      let sunDirectSum = 0;
      let localDirectSum = 0;
      let diffIndSum = 0;
      let specReflSum = 0;
      let sunDiffSum = 0;
      let giDiffSum = 0;
      let attributedPixels = 0;
      let nonFiniteTerms = 0;
      const nPx = termsInfo.width * termsInfo.height;
      for (let i = 0; i < nPx; i++) {
        const b = i * 15;
        // Word 7: pack2x16float(vec2f(sp.z, attributed))
        const attributed = decodeFloat16((termsWords[b + 7] >>> 16) & 0xffff);
        if (!(attributed > 0.5)) continue;
        attributedPixels++;
        const sunR = decodeFloat16((termsWords[b + 1] >>> 16) & 0xffff);
        const locR = decodeFloat16(termsWords[b + 3] & 0xffff);
        const diffIndR = decodeFloat16((termsWords[b + 4] >>> 16) & 0xffff);
        const specIndR = decodeFloat16(termsWords[b + 6] & 0xffff);
        const totR = decodeFloat16(termsWords[b + 8] & 0xffff);
        const eb = i * 9;
        const sunDR = decodeFloat16(extWords[eb] & 0xffff);
        const giDR = decodeFloat16((extWords[eb + 4] >>> 16) & 0xffff);
        if (![sunR, locR, diffIndR, specIndR, totR, sunDR, giDR].every(Number.isFinite)) {
          nonFiniteTerms++;
          continue;
        }
        totalSum += Math.max(0, totR);
        sunDirectSum += Math.max(0, sunR);
        localDirectSum += Math.max(0, locR);
        diffIndSum += Math.max(0, diffIndR);
        specReflSum += Math.max(0, specIndR);
        sunDiffSum += Math.max(0, sunDR);
        giDiffSum += Math.max(0, giDR);
      }
      assert.equal(nonFiniteTerms, 0, "per-lobe lightingTerms contained non-finite values");
      assert.ok(attributedPixels > 1000, `expected >1000 attributed opaque pixels, got ${attributedPixels}`);
      assert.ok(totalSum > 0 && sunDirectSum > 0 && sunDiffSum > 0 && localDirectSum > 0, "direct/sun/local lobes must carry positive energy");
      assert.ok(diffIndSum > 0 && giDiffSum > 0, "GI diffuse indirect lobe must carry positive energy");
      assert.ok(specReflSum > 0, "specular/reflection lobe must carry positive energy");
      lobeTotals = {
        attributedPixels,
        totalSum,
        sunDirectSum,
        sunDiffSum,
        localDirectSum,
        diffIndSum,
        giDiffSum,
        specReflSum
      };
    } finally {
      setLightingTermsCapture(false);
    }

    // --- 2. Caustics Demand Culling (>22m, >28m, and non-overlapping punctual lights) vs True Physical Qualification ---
    // Add 4 distant small-radius PointLights that do NOT physically overlap glassPrism:
    // total punctual lights = 5 (> MAX_REFRACTIVE_PUNCTUAL_LIGHTS = 3), yet zero caster-overlapping
    // lights are truncated, so caustics MUST remain "exact-complete"!
    const distantNonOverlappingLights = [
      [-6.5, 1.0, -6.5],
      [6.5, 1.0, -6.5],
      [-6.5, 1.0, 6.5],
      [6.5, 1.0, 6.5]
    ].map(([lx, ly, lz]) => {
      const l = new PointLight();
      l.color.set(0.9, 0.95, 1.0);
      l.intensity = 12.0;
      l.distance = 1.5;
      l.casts_shadow = false;
      l.position.set(lx, ly, lz);
      scene.add(l);
      return l;
    });
    try {
      await stepSubmittedFrame(renderer, view, deadline, "caustics-distant-non-overlapping-lights");
      const nonOverlapQual = await renderer.awaitLastOpticalQualification();
      assert.equal(nonOverlapQual?.caustics?.qualification, "exact-complete");
      assert.equal(nonOverlapQual?.caustics?.thresholdCulledEmitterCount, 0);
    } finally {
      for (const l of distantNonOverlappingLights) {
        scene.remove(l);
      }
    }

    // At 25.2 m from glassPrism (0, 1.28, -0.6): inside RendererCore 28m prefilter, culled by RefractiveCausticsPass 22m filter
    camera.position.set(0, 1.28, 24.6);
    camera.lookAt({ x: 0, y: 1.28, z: -0.6 });
    camera.update();
    await stepSubmittedFrame(renderer, view, deadline, "caustics-25m-culled");
    const culled25 = await renderer.awaitLastOpticalQualification();
    assert.equal(culled25?.caustics?.outcome, "demand-culled");
    assert.equal(culled25?.caustics?.qualification, "provisional-approx");
    assert.ok((culled25?.caustics?.rangeCulledCasterCount ?? 0) >= 1);
    assert.equal(culled25?.opticalComplete, false, "25m range-culled caustics must not certify opticalComplete");

    // Disable heuristic caustic demand culling at the exact same 25.2 m pose -> exact-complete!
    armCaptureOverrides(["transport.disable-caustic-demand-culling"]);
    try {
      await stepSubmittedFrame(renderer, view, deadline, "caustics-25m-unculled");
      const unculled25 = await renderer.awaitLastOpticalQualification();
      assert.equal(unculled25?.caustics?.outcome, "encoded");
      assert.equal(unculled25?.caustics?.qualification, "exact-complete");
      assert.equal(unculled25?.caustics?.rangeCulledCasterCount, 0);
    } finally {
      clearCaptureOverrides();
    }

    // At 31.5 m (> 28 m RendererCore prefilter): must still report demand-culled / provisional-approx!
    camera.position.set(0, 1.28, 30.9);
    camera.lookAt({ x: 0, y: 1.28, z: -0.6 });
    camera.update();
    await stepSubmittedFrame(renderer, view, deadline, "caustics-31m-culled");
    const culled31 = await renderer.awaitLastOpticalQualification();
    assert.equal(culled31?.caustics?.outcome, "demand-culled");
    assert.equal(culled31?.caustics?.qualification, "provisional-approx");
    assert.equal(culled31?.opticalComplete, false, "31m pre-culled caustics must not certify opticalComplete");

    // Restore near camera and prove real GPU caustics pending state (8 > GI_MAX_MASK_CONTINUATION_STEPS=6 alpha-tested layers)
    // downgrades caustics product qualification to "pending" (opticalComplete === false), then recovers on removal!
    camera.position.set(0, 1.28, 3.2);
    camera.lookAt({ x: 0, y: 0.72, z: -1.2 });
    camera.update();
    // Center-hole alpha texture: central 75% is transparent (alpha=0), outer 12.5% rim is opaque (alpha=255)
    // so SW-OMM classifies the 2 quad triangles as mixed/Unknown and invokes RFR_QUERY_ALPHA on every layer!
    const texCenterHole = await authoredTexture(
      "base-color-srgb",
      (x, y, size) => {
        const inHole = x >= size / 8 && x < (size * 7) / 8 && y >= size / 8 && y < (size * 7) / 8;
        return inHole ? [220, 220, 220, 0] : [220, 220, 220, 255];
      },
      16
    );
    const maskCutoutMat = new StandardMaterial();
    maskCutoutMat.diffuse_color.set(0.1, 0.1, 0.1, 1.0);
    maskCutoutMat.roughness_factor = 0.9;
    maskCutoutMat.texture_albedo = texCenterHole;
    maskCutoutMat.alpha_cutoff = 0.5;
    maskCutoutMat.transparency_mode = TransparencyMode.AlphaTested;
    maskCutoutMat.draw_side = DrawSide.Double;
    const cutoutBuilder = new GeometryBuilder();
    cutoutBuilder.name = "t-proof-caustic-alpha-cutout-stack";
    cutoutBuilder.index = Attribute.from(new Uint32Array([0, 2, 1, 0, 3, 2]), 1, "index");
    cutoutBuilder.addAttribute(
      Attribute.from(
        new Float32Array([-2.5, 0, -2.5, 2.5, 0, -2.5, 2.5, 0, 2.5, -2.5, 0, 2.5]),
        3,
        GeometryAttribute.Position
      )
    );
    cutoutBuilder.addAttribute(
      Attribute.from(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]), 3, GeometryAttribute.Normal)
    );
    cutoutBuilder.addAttribute(
      Attribute.from(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2, GeometryAttribute.Uv0)
    );
    cutoutBuilder.computeTangents();
    const horizontalCutoutGeo = new Geometry(
      cutoutBuilder.toSourceGeometry({ sourceId: "t-proof-caustic-alpha-cutout-stack" })
    );
    const stackedCutouts = [];
    for (let layer = 0; layer < 8; layer++) {
      const m = Mesh.from(horizontalCutoutGeo, maskCutoutMat);
      m.position.set(0, 0.12 + layer * 0.08, -0.6);
      m.castShadow = true;
      stackedCutouts.push(m);
      scene.add(m);
    }
    try {
      await renderer.prepare(scene);
      const maskWarmDeadline = Math.min(deadline, performance.now() + 45000);
      while (performance.now() < maskWarmDeadline) {
        await stepSubmittedFrame(renderer, view, maskWarmDeadline, "caustics-alpha-overflow-warmup");
        const prep = renderer.pipelinePreparationEvidence();
        const vsCur = renderer.viewStates.get(view) ?? renderer._defaultViewState;
        if (
          !prep.active &&
          !prep.queued &&
          !renderer.sceneUsesBootstrapShading(scene) &&
          vsCur?.refractiveCaustics?.lastAlphaContinuationTelemetry?.active === true
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 16));
      }
      await stepSubmittedFrame(renderer, view, deadline, "caustics-alpha-gpu-pending-verify");
      const pendingCausticQual = await renderer.awaitLastOpticalQualification();
      assert.equal(
        pendingCausticQual?.caustics?.encoded,
        true,
        `expected encoded caustics with active alpha continuation, got ${JSON.stringify(pendingCausticQual?.caustics)}`
      );
      assert.equal(pendingCausticQual?.caustics?.gpuVerified, true);
      assert.ok(
        (pendingCausticQual?.caustics?.gpuPendingCount ?? 0) > 0,
        `expected >0 caustics GPU pending photons under 8-layer (>6) alpha continuation exhaustion, got ${JSON.stringify(pendingCausticQual?.caustics)}`
      );
      assert.equal(
        pendingCausticQual?.caustics?.qualification,
        "pending",
        "non-zero caustics GPU pending count must downgrade caustics qualification to 'pending'"
      );
      assert.equal(pendingCausticQual?.startupDomainQualifications?.caustics, "pending");
      assert.equal(pendingCausticQual?.opticalComplete, false);
      assert.equal(
        evaluateTransportProductQualification(
          { opticalQualification: pendingCausticQual },
          { requireGpuVerified: true, requireExactOptical: true }
        ).valid,
        false,
        "evaluateTransportProductQualification must reject caustics with non-zero GPU pending photons"
      );
    } finally {
      for (const m of stackedCutouts) {
        scene.remove(m);
      }
      releaseFixtureTexture(texCenterHole);
    }
    await renderer.prepare(scene);
    const recoverDeadline = Math.min(deadline, performance.now() + 30000);
    while (performance.now() < recoverDeadline) {
      await stepSubmittedFrame(renderer, view, recoverDeadline, "caustics-alpha-recover");
      const prep = renderer.pipelinePreparationEvidence();
      const vsRec = renderer.viewStates.get(view) ?? renderer._defaultViewState;
      const qRec = await renderer.awaitLastOpticalQualification();
      if (
        !prep.active &&
        !prep.queued &&
        !renderer.sceneUsesBootstrapShading(scene) &&
        vsRec?.refractiveCaustics?.lastAlphaContinuationTelemetry?.active === false &&
        qRec?.caustics?.qualification === "exact-complete"
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 16));
    }
    await stepSubmittedFrame(renderer, view, deadline, "caustics-alpha-recover-verify");
    const recoveredCausticQual = await renderer.awaitLastOpticalQualification();
    assert.equal(
      recoveredCausticQual?.caustics?.qualification,
      "exact-complete",
      `caustics did not recover after alpha stack removal: ${JSON.stringify(recoveredCausticQual?.caustics)}`
    );
    assert.equal(recoveredCausticQual?.caustics?.gpuVerified, true);
    assert.equal(recoveredCausticQual?.caustics?.gpuPendingCount, 0);
    renderer.armOpticalQualificationReadback(false);

    // --- 4. Memory-Pressure Cache Reclamation Preflight Proof (Item 1) ---
    const governor = renderer._graphics.vram_governor;
    const accounting = renderer._graphics.resource_accounting;
    const bufAlloc = renderer._graphics.buffer_allocator_main;
    const beforeTotal = accounting.totalBytes;
    const spikeTotalBytes = Math.max(64 * 1024 * 1024, VRAM_BUDGET_BYTES - beforeTotal + 24 * 1024 * 1024);
    const spikeChunkBytes = 64 * 1024 * 1024;
    const spikeChunkCount = Math.ceil(spikeTotalBytes / spikeChunkBytes);
    const spikeBufs = [];
    for (let i = 0; i < spikeChunkCount; i++) {
      spikeBufs.push(
        bufAlloc.get({
          size: spikeChunkBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        })
      );
    }
    // While spikeBufs are active, tick puts governor into active underPressure = true!
    governor.tick(renderer.frame_count + 1);
    assert.equal(governor.underPressure, true, "expected governor underPressure while active bytes exceed high watermark");
    // Release spikeBufs into idle allocator cache so ONLY synchronous cache trim can clear underPressure!
    for (const b of spikeBufs) {
      bufAlloc.release(b);
    }
    assert.ok(
      bufAlloc.reclaimableCacheBytes(0) >= spikeChunkCount * spikeChunkBytes,
      "released spike buffers not in reclaimable cache"
    );
    assert.equal(governor.underPressure, true, "governor still reports underPressure prior to render() preflight reclamation");
    await stepSubmittedFrame(renderer, view, deadline, "vram-pressure-reclaim");
    assert.equal(
      governor.underPressure,
      false,
      "Renderer.render() preflight must reclaim idle cache and release VRAM pressure without circular-wait deferral"
    );

    // Also prove in-flight FrameGraph-style `releaseSubmitted(buf, fence)` reports recoverable
    // in-flight cache bytes (not permanent unsupported capability) and clears pressure once settled:
    const submittedSpikeBufs = [];
    for (let i = 0; i < spikeChunkCount; i++) {
      submittedSpikeBufs.push(
        bufAlloc.get({
          size: spikeChunkBytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
        })
      );
    }
    governor.tick(renderer.frame_count + 1);
    assert.equal(governor.underPressure, true, "expected underPressure for submitted spike buffers");
    const dummyEncoder = device.createCommandEncoder();
    device.queue.submit([dummyEncoder.finish()]);
    const submissionFence = device.queue.onSubmittedWorkDone();
    for (const b of submittedSpikeBufs) {
      bufAlloc.releaseSubmitted(b, submissionFence);
    }
    assert.ok(
      bufAlloc.inFlightCacheBytes(0) >= spikeChunkCount * spikeChunkBytes,
      "releaseSubmitted spike buffers must report positive inFlightCacheBytes while GPU fence is pending"
    );
    const inFlightHeadroom = governor.transportHeadroomSnapshot();
    assert.equal(inFlightHeadroom.hasRecoveryEvent, true);
    assert.notEqual(governor.waitForBudgetRecovery(), null);
    assert.ok(inFlightHeadroom.inFlightCacheBytes >= spikeChunkCount * spikeChunkBytes);
    assert.ok(inFlightHeadroom.recoverableAfterEventsBytes > 32 * 1024 * 1024);
    await submissionFence;
    await stepSubmittedFrame(renderer, view, deadline, "vram-pressure-submitted-reclaim");
    assert.equal(
      governor.underPressure,
      false,
      "Renderer.render() preflight must reclaim settled releaseSubmitted cache and clear underPressure"
    );

    // --- 5. Stochastic Transport Sample Statistical Equivalence + Negative-Control Occlusion ---
    renderer.temporal_jitter_enabled = true;
    const collectRoiLuminance = async (count) => {
      const samples = [];
      for (let i = 0; i < count; i++) {
        await stepSubmittedFrame(renderer, view, deadline, `stochastic-${i}`);
        const hdr = (renderer.viewStates.get(view) ?? renderer._defaultViewState).surface.lastProducts.hdr;
        // Floor receiver region illuminated by shadowed PointLight + GI
        const roi = await readRgba16FloatTextureMean(device, hdr, 84, 78, 128, 108);
        assert.equal(roi.nonFinite, 0);
        samples.push(roi.meanLuminance);
      }
      return samples;
    };
    const samplesA = await collectRoiLuminance(8);
    const samplesB = await collectRoiLuminance(8);

    // Insert opaque shadow blocker between local PointLight (1.6, 2.4, 1.2) and floor ROI
    const blockerMat = new StandardMaterial();
    blockerMat.diffuse_color.set(0.05, 0.05, 0.05, 1);
    blockerMat.roughness_factor = 0.9;
    const blocker = Mesh.from(new BoxGeometry(3.2, 0.25, 3.2), blockerMat);
    blocker.position.set(1.2, 1.35, 0.6);
    blocker.castShadow = true;
    scene.add(blocker);
    await renderer.prepare(scene);
    for (let i = 0; i < 4; i++) {
      await stepSubmittedFrame(renderer, view, deadline, `blocker-settle-${i}`);
    }
    const blockedSamples = await collectRoiLuminance(8);

    const stochasticProof = evaluateStochasticTransportEquivalence(samplesA, samplesB, {
      blockedSamples,
      relTolerance: 0.08,
      minOcclusionDropRatio: 0.12
    });
    assert.equal(
      stochasticProof.equivalent,
      true,
      `stochastic transport equivalence or blocker negative control failed: ${stochasticProof.reasons.join("; ")}`
    );

    // Retire main multi-lobe scene & view cleanly before isolated OIT and nested-medium proofs
    view.dispose();
    await renderer.releaseScene(scene);
    scene.dispose();
    renderer.temporal_jitter_enabled = false;
    renderer.armOpticalQualificationReadback(true);

    // --- 1D. Lit Forward OIT Receiver (`forward-incident` + `transparency`) positive & negative-control closure ---
    const oitScene = new Scene();
    oitScene.physical_environment.setSource("physical");
    oitScene.physical_environment.setSun(
      [0.28 / sunLen, 0.88 / sunLen, 0.38 / sunLen],
      [6.5, 6.2, 5.8]
    );
    const oitLight = new PointLight();
    oitLight.color.set(1.0, 0.9, 0.75);
    oitLight.intensity = 18.0;
    oitLight.distance = 12.0;
    oitLight.casts_shadow = true;
    oitLight.position.set(0.8, 1.2, 1.4);
    oitScene.add(oitLight);

    const oitMat = new StandardMaterial();
    oitMat.diffuse_color.set(0.25, 0.65, 0.9, 0.42);
    oitMat.roughness_factor = 0.28;
    oitMat.transparency_mode = TransparencyMode.Transparent;
    oitMat.transparency_order = "oit";
    oitMat.draw_side = DrawSide.Front;
    const oitPane = Mesh.from(openQuadGeometry("t-proof-oit-quad"), oitMat);
    oitPane.position.set(0, 0, 0);
    oitPane.castShadow = false;
    oitScene.add(oitPane);

    const oitCam = new PerspectiveCamera({ aspect: W / H, fov: 45, near: 0.05, far: 40 });
    oitCam.position.set(0, 0, 1.8);
    oitCam.lookAt({ x: 0, y: 0, z: 0 });
    oitCam.update();
    const oitView = renderer.createView({
      scene: oitScene,
      camera: oitCam,
      target,
      fixedExposure: 1,
      temporal: false
    });
    try {
      await renderer.prepare(oitScene);
      const oitWarmDeadline = Math.min(deadline, performance.now() + 45000);
      while (performance.now() < oitWarmDeadline) {
        await stepSubmittedFrame(renderer, oitView, oitWarmDeadline, "oit-warmup");
        const prep = renderer.pipelinePreparationEvidence();
        const q = await renderer.awaitLastOpticalQualification();
        if (
          !prep.active &&
          !prep.queued &&
          q?.secondaryDomains?.["forward-incident"]?.taskState === "complete"
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 16));
      }
      await stepSubmittedFrame(renderer, oitView, deadline, "oit-verify-complete");
      const oitQual = await renderer.awaitLastOpticalQualification();
      const fwdReceipt = oitQual?.secondaryDomains?.["forward-incident"];
      assert.ok(fwdReceipt, "expected forward-incident receipt when lit OIT receiver is active");
      assert.equal(
        fwdReceipt.taskState,
        "complete",
        `forward-incident did not complete: ${JSON.stringify({ fwdReceipt, oitQual })}`
      );
      assert.equal(fwdReceipt.sampleQualification, "exact-complete");
      assert.equal(fwdReceipt.gpuWorkState, "gpu-verified");
      assert.ok((fwdReceipt.gpuActualWorkCount ?? 0) > 100, "expected >100 actual OIT fragments");
      assert.equal(fwdReceipt.gpuCompletedCount, fwdReceipt.gpuActualWorkCount);
      assert.equal(fwdReceipt.gpuPendingCount, 0);
      assert.equal(oitQual?.startupDomainQualifications?.transparency, "exact-complete");

      // Negative control: insert glossy metallic occluder in front-side hemisphere of non-exact OIT scene
      // so a strict subset of actual OIT fragments remain unresolved (`gpuCompletedCount < gpuActualWorkCount < cpuEncodedCount`)
      const glossyWallMat = new StandardMaterial();
      glossyWallMat.diffuse_color.set(0.8, 0.8, 0.85, 1);
      glossyWallMat.metallic_factor = 1.0;
      glossyWallMat.roughness_factor = 0.15;
      const glossyWall = Mesh.from(new BoxGeometry(1.6, 1.6, 0.1), glossyWallMat);
      glossyWall.position.set(0.95, 0.0, 0.75);
      oitScene.add(glossyWall);
      await renderer.prepare(oitScene);
      while (performance.now() < deadline) {
        await stepSubmittedFrame(renderer, oitView, deadline, "oit-neg-warmup");
        const prep = renderer.pipelinePreparationEvidence();
        if (!prep.active && !prep.queued && !renderer.sceneUsesBootstrapShading(oitScene)) {
          break;
        }
        await new Promise((r) => setTimeout(r, 16));
      }
      await stepSubmittedFrame(renderer, oitView, deadline, "oit-neg-verify");
      const oitNegQual = await renderer.awaitLastOpticalQualification();
      const fwdNeg = oitNegQual?.secondaryDomains?.["forward-incident"];
      assert.ok(fwdNeg, "expected forward-incident receipt on partial-pending OIT negative control");
      assert.equal(fwdNeg.taskState, "wait-dependency");
      assert.equal(fwdNeg.sampleQualification, "partial");
      assert.equal(fwdNeg.gpuWorkState, "gpu-verified");
      assert.ok(
        (fwdNeg.gpuPendingCount ?? 0) > 0 &&
          (fwdNeg.gpuCompletedCount ?? 0) < (fwdNeg.gpuActualWorkCount ?? 0) &&
          (fwdNeg.gpuActualWorkCount ?? 0) < fwdNeg.cpuEncodedCount,
        `expected cpuEncodedCount > gpuActualWorkCount > gpuCompletedCount on partial OIT scene, got ${JSON.stringify(fwdNeg)}`
      );
      assert.equal(oitNegQual?.opticalComplete, false, "partial-pending forward-incident must block opticalComplete");
    } finally {
      oitView.dispose();
      await renderer.releaseScene(oitScene);
      oitScene.dispose();
    }
    renderer.armOpticalQualificationReadback(false);

    // --- 3. Sub-50µm (20 µm) Nested Solid Occupancy + Partial-Overlap Non-Nesting + Open Topology ---
    const nestedScene = new Scene();
    nestedScene.physical_environment.setSource("physical");
    nestedScene.physical_environment.setSun([0, 1, 0], [5, 5, 5]);
    const outerGlass = new StandardMaterial();
    outerGlass.transmission_factor = 1.0;
    outerGlass.thickness_factor = 1.0;
    outerGlass.ior_factor = 1.333;
    outerGlass.roughness_factor = 0.0;
    const innerGlass = new StandardMaterial();
    innerGlass.transmission_factor = 1.0;
    innerGlass.thickness_factor = 0.4;
    innerGlass.ior_factor = 1.52;
    innerGlass.roughness_factor = 0.0;
    const overlapGlass = new StandardMaterial();
    overlapGlass.transmission_factor = 1.0;
    overlapGlass.thickness_factor = 0.4;
    overlapGlass.ior_factor = 1.46;
    overlapGlass.roughness_factor = 0.0;
    const openGlass = new StandardMaterial();
    openGlass.transmission_factor = 1.0;
    openGlass.thickness_factor = 0.2;
    openGlass.ior_factor = 1.5;
    openGlass.draw_side = DrawSide.Double;

    // Nested pair centered at x = 0 with dyadic f32/V5-exact half-extents:
    // outer [-0.5..0.5]^3, inner [-0.25..0.25]^3 (0.25 = 2^-2 is bit-exact under V5 step_log2 quantization).
    const outerMesh = Mesh.from(new BoxGeometry(1.0, 1.0, 1.0), outerGlass);
    outerMesh.position.set(0, 0, 0);
    nestedScene.add(outerMesh);
    const innerMesh = Mesh.from(new BoxGeometry(0.5, 0.5, 0.5), innerGlass);
    innerMesh.position.set(0, 0, 0);
    nestedScene.add(innerMesh);

    // Partially overlapping non-nested pair centered around x = 4.0:
    // OuterB [3.5..4.5, -0.5..0.5, -0.5..0.5]; OverlapB [3.25..4.25, -0.25..0.25, -0.25..0.25]
    // At query point (4.0, 0.03, 0.04), 5 of 6 cardinal rays (+X/+Y/-Y/+Z/-Z) hit OverlapB at ~0.25
    // BEFORE OuterB at ~0.5, yet OverlapB protrudes to x = 3.25 < 3.5 (NOT strictly nested in 3D!).
    const outerMeshB = Mesh.from(new BoxGeometry(1.0, 1.0, 1.0), outerGlass);
    outerMeshB.position.set(4.0, 0, 0);
    nestedScene.add(outerMeshB);
    const overlapMeshB = Mesh.from(new BoxGeometry(1.0, 0.5, 0.5), overlapGlass);
    overlapMeshB.position.set(3.75, 0, 0);
    nestedScene.add(overlapMeshB);

    // Open single-quad mesh at x = -4.0 (topologically invalid non-closed dielectric)
    const openMesh = Mesh.from(openQuadGeometry("t-proof-open-dielectric"), openGlass);
    openMesh.position.set(-4.0, 0, 0);
    nestedScene.add(openMesh);

    // Uncertified complex solid (> 4096 triangles: 6 * 2 * 20 * 20 = 4800 tris) nested inside
    // an outer certified box at x = 8.0: must classify as "uncertified-complex" and fail closed
    // (valid = 0) on nested interior occupancy rather than silently reporting depth = 1!
    const outerMeshC = Mesh.from(new BoxGeometry(1.0, 1.0, 1.0), outerGlass);
    outerMeshC.position.set(8.0, 0, 0);
    nestedScene.add(outerMeshC);
    const complexInnerMesh = Mesh.from(
      new Geometry(buildBoxSourceGeometry(0.5, 0.5, 0.5, 20, 20, 20)),
      innerGlass
    );
    complexInnerMesh.position.set(8.0, 0, 0);
    nestedScene.add(complexInnerMesh);

    // Non-convex genus-1 square torus centered at x = 12.0 (ro = 0.75, ri = 0.25, hz = 0.5)
    // wrapping a strictly nested inner dielectric box [12.375..12.625, -0.25..0.25, -0.25..0.25]
    // inside its +X solid arm, while its central hole (11.75..12.25) x (-0.25..0.25) is vacuum
    // strictly inside the torus 3D AABB!
    const nonConvexTorusMesh = Mesh.from(
      squareTorusGeometry("t-proof-non-convex-square-torus", 0.75, 0.25, 0.5),
      outerGlass
    );
    nonConvexTorusMesh.position.set(12.0, 0, 0);
    nestedScene.add(nonConvexTorusMesh);
    const torusInnerMesh = Mesh.from(new BoxGeometry(0.25, 0.5, 0.5), innerGlass);
    torusInnerMesh.position.set(12.5, 0, 0);
    nestedScene.add(torusInnerMesh);

    // Certified high-triangle outer solid (3072 triangles: 6 * 2 * 16 * 16, between 1024 and 4096)
    // centered at x = 16.0 wrapping an inner 0.5^3 dielectric box: verifies no 1024-tri GPU cliff!
    const highTriOuterMesh = Mesh.from(
      new Geometry(buildBoxSourceGeometry(1.0, 1.0, 1.0, 16, 16, 16)),
      outerGlass
    );
    highTriOuterMesh.position.set(16.0, 0, 0);
    nestedScene.add(highTriOuterMesh);
    const highTriInnerMesh = Mesh.from(new BoxGeometry(0.5, 0.5, 0.5), innerGlass);
    highTriInnerMesh.position.set(16.0, 0, 0);
    nestedScene.add(highTriInnerMesh);

    const nestedCam = new PerspectiveCamera({ aspect: W / H, fov: 60, near: 0.05, far: 40 });
    nestedCam.position.set(6.0, 0.6, 14.0);
    nestedCam.lookAt({ x: 6.0, y: 0, z: 0 });
    nestedCam.update();
    const nestedView = renderer.createView({
      scene: nestedScene,
      camera: nestedCam,
      target,
      fixedExposure: 1,
      temporal: false
    });
    await renderer.prepare(nestedScene);
    while (performance.now() < deadline) {
      await stepSubmittedFrame(renderer, nestedView, deadline, "nested-warmup");
      const prep = renderer.pipelinePreparationEvidence();
      const wq = renderer.worldStates?.get(nestedScene)?.worldQuery?.currentSnapshot;
      if (
        wq?.ready &&
        wq.epochsConsistent &&
        wq.query?.shadowInlineReady &&
        wq.support?.pendingInstanceCount === 0 &&
        wq.support?.unrepresentedAssetCount === 0 &&
        !renderer.sceneUsesBootstrapShading(nestedScene) &&
        !prep.active &&
        !prep.queued
      ) {
        const mb = currentSecondaryMediumBounds(
          renderer._graphics.render_world.runtime(nestedScene),
          renderer._graphics.gpu_scene
        );
        if (mb.complete && mb.boxes.length === 11 && (mb.uniformSolids?.length ?? 0) === 11) {
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 16));
    }
    // Step one more frame so nestedWq snapshot carries the exact post-upgrade shadowOptics buffer
    await stepSubmittedFrame(renderer, nestedView, deadline, "nested-post-upgrade");

    const nestedRuntime = renderer._graphics.render_world.runtime(nestedScene);
    const nestedWq = renderer.worldStates.get(nestedScene).worldQuery.currentSnapshot;
    assert.ok(nestedWq?.query?.shadowInlineReady, "nested scene inline query not ready");
    const mediumBounds = currentSecondaryMediumBounds(nestedRuntime, renderer._graphics.gpu_scene);
    assert.equal(mediumBounds.complete, true, "expected complete medium bounds on nested scene");
    assert.equal(mediumBounds.boxes.length, 11, `expected 11 dielectric boxes, got ${mediumBounds.boxes.length}`);

    // Settle async packedSolidCertificateStatus on an open command context and verify all 3 topology classes
    let statuses = [];
    for (let attempt = 0; attempt < 16; attempt++) {
      const certCmd = GPUCommandContext.create(renderer._graphics, "Renderer/visibility-frame");
      try {
        statuses = (mediumBounds.uniformSolids ?? []).map((s) =>
          nestedWq.query.packedSolidCertificateStatus(certCmd, s)
        );
        certCmd.finish();
        await certCmd.gpuDone;
      } finally {
        if (!certCmd.closed) certCmd.abort();
      }
      if (statuses.length > 0 && statuses.every((st) => st.status !== "pending")) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(
      statuses.some((st) => st.status === "certified"),
      `closed boxes must classify as certified, got ${JSON.stringify(statuses.map((s) => s.status))}`
    );
    assert.ok(
      statuses.some((st) => st.status === "invalid-topology"),
      `open dielectric quad must classify as invalid-topology, got ${JSON.stringify(statuses.map((s) => s.status))}`
    );
    assert.ok(
      statuses.some((st) => st.status === "uncertified-complex"),
      `4800-triangle solid (> 4096) must classify as uncertified-complex, got ${JSON.stringify(statuses.map((s) => s.status))}`
    );

    await prepareSecondaryExteriorVacuum(device, false, nestedWq.query.hasWindGeometry).promise;
    const nestedViewState = renderer.viewStates.get(nestedView);
    const secTransport = nestedViewState.secondaryTransport;
    const lease = nestedWq.epochs.leaseSerial;
    const pathStride = giForwardPathBytes(true, false);
    const pathWords = pathStride / 4;
    // 10 probe origins:
    //   [0]: (0.24998, 0.03, 0.04, 1)   -> 20 µm (2.0e-5 < 5.0e-5) INSIDE inner boundary x = 0.25 (depth = 2)
    //   [1]: (0.25002, 0.03, 0.04, 1)   -> 20 µm (2.0e-5 < 5.0e-5) OUTSIDE inner boundary x = 0.25 (depth = 1)
    //   [2]: (0.35, 0.03, 0.04, 1)      -> inside outer [-0.5..0.5], outside inner [-0.25..0.25] (depth = 1)
    //   [3]: (4.0, 0.03, 0.04, 1)       -> inside partially overlapping non-nested pair (5/6 exit rays agree, must fail closed: valid = 0!)
    //   [4]: (-4.0, 0.0, 0.0, 1)        -> inside open-topology quad AABB (must fail closed: valid = 0!)
    //   [5]: (0.05, 0.03, 0.04, 1)      -> deep inside nested inner [-0.25..0.25] (depth = 2)
    //   [6]: (8.0, 0.03, 0.04, 1)       -> inside certified outer + uncertified-complex inner (must fail closed: valid = 0!)
    //   [7]: (12.5, 0.03, 0.04, 1)      -> inside inner box nested in non-convex genus-1 square torus (Jordan-Brouwer proof: valid = 1, depth = 2!)
    //   [8]: (12.249995, 0.03, 0.04, 1) -> 5 µm (< 8 µm) OUTSIDE inner hole glass wall x = 12.25 inside torus AABB (must resolve vacuum: valid = 1, depth = 0!)
    //   [9]: (16.05, 0.03, 0.04, 1)     -> inside inner box nested in 3072-triangle (> 1024) certified outer box (valid = 1, depth = 2!)
    const PROBE_COUNT = 10;
    const testOrigins = device.createBuffer({
      size: PROBE_COUNT * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(
      testOrigins,
      0,
      new Float32Array([
        0.24998, 0.03, 0.04, 1.0,
        0.25002, 0.03, 0.04, 1.0,
        0.35, 0.03, 0.04, 1.0,
        4.0, 0.03, 0.04, 1.0,
        -4.0, 0.0, 0.0, 1.0,
        0.05, 0.03, 0.04, 1.0,
        8.0, 0.03, 0.04, 1.0,
        12.5, 0.03, 0.04, 1.0,
        12.249995, 0.03, 0.04, 1.0,
        16.05, 0.03, 0.04, 1.0
      ])
    );
    const testPaths = device.createBuffer({
      size: giForwardPathArenaBytes(PROBE_COUNT,true,false),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(testPaths,0,Uint32Array.of(PROBE_COUNT,2,0,1+PROBE_COUNT*13));
    const testArgs = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(testArgs, 0, new Uint32Array([1, 1, 1, PROBE_COUNT]));
    const testWave = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    device.queue.writeBuffer(testWave, 0, new Uint32Array([0, PROBE_COUNT, lease, 0]));

    let nestedProof = null;
    try {
      const cmd = GPUCommandContext.create(renderer._graphics, "Renderer/visibility-frame");
      try {
        const pub = secTransport.ensureMediumBounds(cmd, mediumBounds, lease, nestedWq.query);
        assert.ok(pub, "ensureMediumBounds failed for nested medium proof");
        const ok = encodeSecondaryExteriorVacuum(
          cmd,
          nestedWq.query,
          false,
          testPaths,
          testOrigins,
          pub.buffer,
          pub.size,
          testArgs,
          testWave
        );
        assert.equal(ok, true, "encodeSecondaryExteriorVacuum returned false");
        cmd.finish();
        await cmd.gpuDone;
      } finally {
        if (!cmd.closed) cmd.abort();
      }
      const words = await readBufferU32(device, testPaths);
      const floats = new Float32Array(words.buffer);
      const readMedium = (idx) => {
        const header=4+PROBE_COUNT*16+idx*4,base=4+PROBE_COUNT*20+idx*32;
        const depth = words[header];
        const medLease = words[header+1];
        const valid = words[header+2];
        const id0 = Array.from(words.slice(base, base+4));
        const ior0 = floats[base+7];
        const id1 = Array.from(words.slice(base+8,base+12));
        const ior1 = floats[base+15];
        return { depth, medLease, valid, ior0, ior1, id0, id1 };
      };
      const p20um = readMedium(0);
      const p20umOutsideInner = readMedium(1);
      const pOuterOnly = readMedium(2);
      const pNonNestedOverlap = readMedium(3);
      const pOpenQuad = readMedium(4);
      const pDeepInner = readMedium(5);
      const pComplexNested = readMedium(6);
      const pNonConvexNested = readMedium(7);
      const p5umExteriorInAabb = readMedium(8);
      const p3072TriNested = readMedium(9);

      assert.equal(
        p20um.valid,
        1,
        `20µm nested interior point must resolve valid=1, got ${JSON.stringify({ p20um, p20umOutsideInner, pDeepInner, pOuterOnly, pNonNestedOverlap, pOpenQuad, pComplexNested, pNonConvexNested, p5umExteriorInAabb, p3072TriNested })}`
      );
      assert.equal(
        p20um.depth,
        2,
        `20µm nested interior point must resolve depth=2, got ${JSON.stringify({ p20um, p20umOutsideInner, pDeepInner, pOuterOnly, pNonNestedOverlap, pOpenQuad, pComplexNested })}`
      );
      assert.ok(Math.abs(p20um.ior0 - 1.333) < 1e-3, `outer stack slot [0] must be IOR 1.333, got ${p20um.ior0}`);
      assert.ok(Math.abs(p20um.ior1 - 1.52) < 1e-3, `inner stack slot [1] must be IOR 1.52, got ${p20um.ior1}`);
      assert.equal(p20umOutsideInner.valid, 1, `20µm outside inner boundary must resolve valid=1, got ${JSON.stringify(p20umOutsideInner)}`);
      assert.equal(p20umOutsideInner.depth, 1, `20µm outside inner boundary must resolve depth=1, got ${JSON.stringify(p20umOutsideInner)}`);
      assert.ok(Math.abs(p20umOutsideInner.ior0 - 1.333) < 1e-3);
      assert.equal(pDeepInner.valid, 1);
      assert.equal(pDeepInner.depth, 2);
      assert.equal(pOuterOnly.valid, 1);
      assert.equal(pOuterOnly.depth, 1);
      assert.equal(
        pNonNestedOverlap.valid,
        0,
        `partially overlapping non-nested boxes (even with 5/6 cardinal exit ray agreement) must fail closed (valid=0), got ${JSON.stringify(pNonNestedOverlap)}`
      );
      assert.equal(
        pOpenQuad.valid,
        0,
        `point inside open-quad AABB must fail closed (valid=0), got ${JSON.stringify(pOpenQuad)}`
      );
      assert.equal(
        pComplexNested.valid,
        0,
        `point inside certified outer + uncertified-complex inner AABB must fail closed (valid=0), got ${JSON.stringify(pComplexNested)}`
      );
      assert.equal(
        pNonConvexNested.valid,
        1,
        `non-convex genus-1 torus nested inner point must resolve valid=1 via Jordan-Brouwer proof, got ${JSON.stringify(pNonConvexNested)}`
      );
      assert.equal(pNonConvexNested.depth, 2);
      assert.ok(Math.abs(pNonConvexNested.ior0 - 1.333) < 1e-3);
      assert.ok(Math.abs(pNonConvexNested.ior1 - 1.52) < 1e-3);
      assert.equal(
        p5umExteriorInAabb.valid,
        1,
        `5µm exterior point inside non-convex torus AABB must resolve vacuum valid=1 (zero 8µm blind spot), got ${JSON.stringify(p5umExteriorInAabb)}`
      );
      assert.equal(p5umExteriorInAabb.depth, 0);
      assert.equal(
        p3072TriNested.valid,
        1,
        `3072-triangle (>1024, <=4096) certified outer box nested point must resolve valid=1, got ${JSON.stringify(p3072TriNested)}`
      );
      assert.equal(p3072TriNested.depth, 2);
      nestedProof = {
        p20um,
        p20umOutsideInner,
        pDeepInner,
        pOuterOnly,
        pNonNestedOverlap,
        pOpenQuad,
        pComplexNested,
        pNonConvexNested,
        p5umExteriorInAabb,
        p3072TriNested
      };
    } finally {
      testOrigins.destroy();
      testPaths.destroy();
      testArgs.destroy();
      testWave.destroy();
      nestedView.dispose();
      await renderer.releaseScene(nestedScene);
      nestedScene.dispose();
    }

    assert.equal(errors.length, 0, `GPU validation errors: ${errors.join("; ")}`);
    return {
      passed: true,
      lobeTotals,
      nestedProof,
      memoryPressureReclaimed: true,
      stochasticProof: {
        meanA: stochasticProof.statsA.mean,
        meanB: stochasticProof.statsB.mean,
        ci95: stochasticProof.ci95,
        blockedDropRatio: stochasticProof.negativeControl?.dropRatio ?? 0
      }
    };
  } finally {
    clearCaptureOverrides();
    setLightingTermsCapture(false);
    if (prevCreateTexture && renderer.device) {
      renderer.device.createTexture = prevCreateTexture;
    }
    target?.destroy();
    renderer.destroy();
  }
}
