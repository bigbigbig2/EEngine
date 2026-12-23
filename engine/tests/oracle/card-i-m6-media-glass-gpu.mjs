/**
 * Card I/M6 Real-GPU End-to-End Oracle (`card-i-m6-media-glass`).
 *
 * Verifies all 5 Card I/M6 runtime pillars on real WebGPU hardware with zero validation errors:
 *   Gate 1 (W2 LightShafts Retirement):
 *     - When Froxel Fog is active (`froxelEnabled = true`) even if `lightShafts.enabled = true`,
 *       screen-space `LightShaftsPass` is strictly retired (`lightShafts.allocatedBytes === 0`).
 *   Gate 2 (W3 Sealed Indoor Room Froxel Fog Leak Fix + Local Light Wall Blocking):
 *     - Sealed dark room (`6x4x6 m`, opaque walls/ceiling/floor) under bright midday sun + Froxel Fog + GI/SDF:
 *       indoor fog luminance stays dark (<= 0.08, eliminating the +28,560%..+47,177% outdoor sky leak!).
 *     - Exterior PointLight behind opaque wall is blocked by World SDF wall shadow;
 *       interior PointLight inside room illuminates indoor volumetric fog cleanly.
 *   Gate 3 (Solid Glass Dual-Interface Refraction + Beer-Lambert + 0 B Off-State):
 *     - Real curved UV-sphere triangle mesh (`transmission_factor = 1.0`, `ior = 1.5`, emerald Beer-Lambert absorption)
 *       in front of split red/blue emissive backdrop -> refracts & tints cleanly via Merged-CWBVH-8;
 *       removing glass releases `solidGlassRefraction` & `refractiveCaustics` back to `0 B`.
 *   Gate 4 (Arbitrary-Triangle-Mesh Refractive Caustics):
 *     - Real curved UV-sphere triangle mesh (`castShadow = true`, `transmission_factor = 1.0`, `ior = 1.5`)
 *       above a diffuse gray floor under bright sun -> focused caustic spot on floor markedly brighter
 *       than surrounding shadow rim / open floor (`0 B` when removed).
 *   Gate 5 (Multi-Domain `term_media` & `term_transmission` Capture-Only Accounting):
 *     - Arming `setLightingTermsCapture(true)` captures finite, non-zero `term_media` and `term_transmission`
 *       GPU buffers; disarming releases both buffers back to `null` (`0 B`).
 */
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { GeometryBuilder } from "../../.test-dist/geometry/GeometryBuilder.js";
import { Attribute } from "../../.test-dist/geometry/Attribute.js";
import { GeometryAttribute } from "../../.test-dist/geometry/GeometryAttribute.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import { setLightingTermsCapture } from "../../.test-dist/devtools/LightingTermsCapture.js";

const W = 256;
const H = 192;

function buildUvSphereGeometry(radius = 0.65, segU = 24, segV = 16) {
  const builder = new GeometryBuilder();
  builder.name = "UvSphere";
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  for (let iy = 0; iy <= segV; iy++) {
    const v = iy / segV;
    const phi = v * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let ix = 0; ix <= segU; ix++) {
      const u = ix / segU;
      const theta = u * Math.PI * 2;
      const nx = sinPhi * Math.cos(theta);
      const ny = cosPhi;
      const nz = sinPhi * Math.sin(theta);
      positions.push(nx * radius, ny * radius, nz * radius);
      normals.push(nx, ny, nz);
      uvs.push(u, 1 - v);
    }
  }
  const stride = segU + 1;
  for (let iy = 0; iy < segV; iy++) {
    for (let ix = 0; ix < segU; ix++) {
      const a = iy * stride + ix;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      if (iy > 0) {
        indices.push(a, b, d);
      }
      if (iy < segV - 1) {
        indices.push(a, d, c);
      }
    }
  }
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvs), 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `card-i-sphere:${radius}:${segU}:${segV}` }));
}

function norm3(x, y, z) {
  const inv = 1 / Math.hypot(x, y, z);
  return [x * inv, y * inv, z * inv];
}

function makeMat(r, g, b, roughness = 0.8, metallic = 0) {
  const m = new StandardMaterial();
  m.diffuse_color.set(r, g, b, 1);
  m.roughness_factor = roughness;
  m.metallic_factor = metallic;
  return m;
}

async function readHdrRegionRgb(device, hdrTex, x0, y0, x1, y1) {
  const bytesPerRow = Math.ceil((W * 8) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * H,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: hdrTex }, { buffer: buf, bytesPerRow }, [W, H]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const u16 = new Uint16Array(buf.getMappedRange());
  const stride = bytesPerRow >>> 1;
  let r = 0;
  let g = 0;
  let b = 0;
  let maxLuma = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * stride + x * 4;
      const rr = decodeFloat16(u16[i]);
      const gg = decodeFloat16(u16[i + 1]);
      const bb = decodeFloat16(u16[i + 2]);
      if (Number.isFinite(rr) && Number.isFinite(gg) && Number.isFinite(bb)) {
        r += rr;
        g += gg;
        b += bb;
        const l = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb;
        if (l > maxLuma) {
          maxLuma = l;
        }
        n++;
      }
    }
  }
  buf.unmap();
  buf.destroy();
  const inv = 1 / Math.max(1, n);
  const mr = r * inv;
  const mg = g * inv;
  const mb = b * inv;
  return { r: mr, g: mg, b: mb, luma: 0.2126 * mr + 0.7152 * mg + 0.0722 * mb, maxLuma };
}

async function readTermBufferSummary(device, buffer, width, height) {
  const totalBytes = width * height * 8;
  const read = device.createBuffer({
    size: totalBytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(buffer, 0, read, 0, totalBytes);
  device.queue.submit([enc.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const words = new Uint32Array(read.getMappedRange());
  let covered = 0;
  let nonZero = 0;
  let nonFinite = 0;
  let sumAbs = 0;
  const n = width * height;
  for (let p = 0; p < n; p++) {
    const w0 = words[p * 2];
    const w1 = words[p * 2 + 1];
    const r = decodeFloat16(w0 & 0xffff);
    const g = decodeFloat16(w0 >>> 16);
    const b = decodeFloat16(w1 & 0xffff);
    const a = decodeFloat16(w1 >>> 16);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
      nonFinite++;
      continue;
    }
    if (a > 0.5) {
      covered++;
      const mag = Math.abs(r) + Math.abs(g) + Math.abs(b);
      sumAbs += mag;
      if (mag > 1e-4) {
        nonZero++;
      }
    }
  }
  read.unmap();
  read.destroy();
  return { covered, nonZero, nonFinite, meanAbs: sumAbs / Math.max(1, covered) };
}

export async function runCardIM6MediaGlassGpu() {
  const canvas = new OffscreenCanvas(W, H);
  const renderer = new Renderer({
    enableVsm: true,
    autoExposure: false,
    fixedExposure: 1,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false },
    globalIllumination: { enabled: true }
  });
  const errors = [];
  let target;
  const summary = {};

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

    const drawN = async (view, n = 1) => {
      const goal = renderer.frame_count + n;
      const deadline = performance.now() + 60000;
      while (renderer.frame_count < goal) {
        if (performance.now() > deadline) {
          throw new Error("Card I/M6 GPU oracle render timeout");
        }
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 4));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, [], `WebGPU validation errors: ${errors.join("; ")}`);
    };

    const waitForCwbvhReady = async (view, scene) => {
      const deadline = performance.now() + 25000;
      while (performance.now() < deadline) {
        await drawN(view, 2);
        const world = renderer.worldStates?.get(scene) ?? [...(renderer.worldStates?.values() ?? [])].at(-1);
        if (world?.worldQuery?.activeInlineQuery?.shadowInlineReady) {
          return true;
        }
      }
      return false;
    };

    // ─────────────────────────────────────────────────────────────────────────
    // Gate 1 (W2 LightShafts Retirement) & Gate 2 (W3 Sealed Indoor Room Fog)
    // ─────────────────────────────────────────────────────────────────────────
    {
      const scene = new Scene();
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSolarEnabled(true);
      scene.physical_environment.setSun(norm3(0.35, 0.88, 0.32), [4.0, 3.8, 3.5]);
      scene.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: true,
        density: 0.08,
        heightFalloff: 0.02,
        baseHeight: 0.0,
        shadows: true,
        localLighting: true
      });
      // Request LightShafts simultaneously with Froxel Fog -> MUST stay retired (0 B)!
      scene.volumetrics.configureLightShafts({ enabled: true, intensity: 1.0 });

      const wallMat = makeMat(0.18, 0.18, 0.18, 0.9);
      const addWall = (w, h, d, x, y, z) => {
        const m = Mesh.from(new BoxGeometry(w, h, d), wallMat);
        m.position.set(x, y, z);
        scene.add(m);
        return m;
      };
      // Sealed dark room 6x4x6 m with thick 0.8 m opaque walls/roof/floor so SDF seals completely.
      addWall(7.6, 0.8, 7.6, 0, -0.4, 0);
      addWall(7.6, 0.8, 7.6, 0, 3.8, 0);
      addWall(0.8, 5.0, 7.6, -3.4, 1.7, 0);
      addWall(0.8, 5.0, 7.6, 3.4, 1.7, 0);
      addWall(7.6, 5.0, 0.8, 0, 1.7, -3.4);
      addWall(7.6, 5.0, 0.8, 0, 1.7, 3.4);

      const cam = new PerspectiveCamera({ aspect: W / H, fov: 55 });
      cam.position.set(0, 1.5, 2.2);
      cam.lookAt({ x: 0, y: 1.5, z: -2.5 });
      cam.update();
      const view = renderer.createView({ scene, camera: cam, target, fixedExposure: 1, temporal: true });
      await renderer.prepare(scene);
      await waitForCwbvhReady(view, scene);
      await drawN(view, 32);

      const vs = [...renderer.viewStates.values()].at(-1);
      const retiredLightShaftsBytes = vs.lightShafts?.allocatedBytes ?? 0;
      assert.equal(
        retiredLightShaftsBytes,
        0,
        `Gate 1 FAIL: LightShafts must be 0 B (physically retired) when Froxel Fog is active, got ${retiredLightShaftsBytes}`
      );
      const postFogHdr = vs.nativeTaa.lastOutputTexture;
      assert.ok(postFogHdr !== null, "Expected NativeTaa post-fog HDR output");
      const sealedDark = await readHdrRegionRgb(renderer.device, postFogHdr, 80, 60, 176, 132);

      // Exterior PointLight behind back wall (z = -4.8) -> World SDF shadow MUST block it!
      const extLight = new PointLight();
      extLight.position.set(0, 1.6, -4.8);
      extLight.intensity = 180;
      extLight.distance = 12;
      extLight.casts_shadow = true;
      extLight.color.set(1.0, 0.15, 0.15, 1);
      scene.add(extLight);
      await renderer.prepare(scene);
      await drawN(view, 18);
      const withExtLight = await readHdrRegionRgb(renderer.device, vs.nativeTaa.lastOutputTexture, 80, 60, 176, 132);

      // Interior PointLight inside sealed room (z = -0.8) -> MUST illuminate indoor fog & walls!
      const intLight = new PointLight();
      intLight.position.set(0, 1.8, -0.8);
      intLight.intensity = 65;
      intLight.distance = 8;
      intLight.casts_shadow = true;
      intLight.color.set(1.0, 0.72, 0.35, 1);
      scene.add(intLight);
      await drawN(view, 18);
      const withIntLight = await readHdrRegionRgb(renderer.device, vs.nativeTaa.lastOutputTexture, 80, 60, 176, 132);

      summary.gate1_lightShaftsRetiredBytes = retiredLightShaftsBytes;
      summary.gate2_sealedIndoorLuma = Number(sealedDark.luma.toFixed(5));
      summary.gate2_withExteriorWallBlockedLuma = Number(withExtLight.luma.toFixed(5));
      summary.gate2_withInteriorLightLuma = Number(withIntLight.luma.toFixed(5));

      assert.ok(
        sealedDark.luma < 0.08,
        `Gate 2 FAIL: Sealed indoor dark room leaked outdoor fog/sky radiance: luma=${sealedDark.luma}`
      );
      assert.ok(
        withExtLight.luma < sealedDark.luma + 0.08,
        `Gate 2 FAIL: Exterior PointLight leaked through sealed wall into indoor fog: sealed=${sealedDark.luma} ext=${withExtLight.luma}`
      );
      assert.ok(
        withIntLight.luma > sealedDark.luma + 0.15,
        `Gate 2 FAIL: Interior PointLight failed to illuminate indoor fog/room: sealed=${sealedDark.luma} int=${withIntLight.luma}`
      );
      // Gate 1 & 2 complete.
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Gate 3 (Solid Glass Dual-Interface Refraction + Beer-Lambert + 0 B Off),
    // Gate 4 (Arbitrary-Triangle-Mesh Refractive Caustics), &
    // Gate 5 (Multi-Domain `term_media` & `term_transmission` Capture)
    // ─────────────────────────────────────────────────────────────────────────
    {
      const scene = new Scene();
      scene.physical_environment.setSource("physical");
      scene.physical_environment.setSolarEnabled(true);
      scene.physical_environment.setSun(norm3(0.0, 0.96, 0.28), [4.5, 4.5, 4.5]);
      scene.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: true,
        density: 0.015,
        heightFalloff: 0.1,
        baseHeight: 0.0,
        shadows: true,
        localLighting: false
      });

      const floor = Mesh.from(new BoxGeometry(16, 0.4, 16), makeMat(0.6, 0.6, 0.6, 0.85));
      floor.position.set(0, -0.2, 0);
      scene.add(floor);

      const redMat = makeMat(0.85, 0.05, 0.05, 0.8);
      redMat.emissive_factor.set(3.5, 0.1, 0.1, 1);
      const blueMat = makeMat(0.05, 0.1, 0.85, 0.8);
      blueMat.emissive_factor.set(0.1, 0.2, 3.5, 1);
      const leftWall = Mesh.from(new BoxGeometry(4.0, 4.0, 0.3), redMat);
      leftWall.position.set(-2.0, 2.0, -3.2);
      scene.add(leftWall);
      const rightWall = Mesh.from(new BoxGeometry(4.0, 4.0, 0.3), blueMat);
      rightWall.position.set(2.0, 2.0, -3.2);
      scene.add(rightWall);

      // Real curved triangle-mesh solid glass sphere (`transmission_factor = 1.0`, emerald Beer-Lambert absorption)
      const glassMat = new StandardMaterial();
      glassMat.diffuse_color.set(1.0, 1.0, 1.0, 1.0);
      glassMat.roughness_factor = 0.04;
      glassMat.metallic_factor = 0.0;
      glassMat.ior = 1.5;
      glassMat.transmission_factor = 1.0;
      glassMat.attenuation_color.set(0.18, 0.92, 0.35, 1.0);
      glassMat.attenuation_distance = 0.9;
      glassMat.thickness_factor = 1.2;

      const glassSphere = Mesh.from(buildUvSphereGeometry(0.65, 24, 16), glassMat);
      glassSphere.position.set(0, 1.05, 0);
      glassSphere.castShadow = true;
      scene.add(glassSphere);

      const camRefr = new PerspectiveCamera({ aspect: W / H, fov: 45 });
      camRefr.position.set(0, 1.05, 3.0);
      camRefr.lookAt({ x: 0, y: 1.05, z: 0 });
      camRefr.update();
      const viewRefr = renderer.createView({ scene, camera: camRefr, target, fixedExposure: 1, temporal: true });
      await renderer.prepare(scene);
      await waitForCwbvhReady(viewRefr, scene);
      await drawN(viewRefr, 14);

      const vsRefr = [...renderer.viewStates.values()].at(-1);
      assert.ok(
        vsRefr.solidGlassRefraction.allocatedBytes > 0,
        "Gate 3 FAIL: SolidGlassRefractionPass should allocate when refractive glass is present"
      );
      const glassCenter = await readHdrRegionRgb(renderer.device, vsRefr.nativeTaa.lastOutputTexture, 114, 82, 142, 110);
      summary.gate3_glassCenterRgb = [
        Number(glassCenter.r.toFixed(4)),
        Number(glassCenter.g.toFixed(4)),
        Number(glassCenter.b.toFixed(4))
      ];
      summary.gate3_solidGlassBytesActive = vsRefr.solidGlassRefraction.allocatedBytes;
      summary.gate3_causticsBytesActive = vsRefr.refractiveCaustics.allocatedBytes;
      assert.ok(
        glassCenter.g > 0.05 && glassCenter.luma > 0.05,
        `Gate 3 FAIL: Solid glass center rendered dark/black: rgb=${JSON.stringify(summary.gate3_glassCenterRgb)}`
      );

      // Gate 5: Multi-domain `term_media` & `term_transmission` capture while Fog + Glass are active!
      setLightingTermsCapture(true);
      let mediaSum = { covered: 0, nonZero: 0, nonFinite: 0, meanAbs: 0 };
      let transSum = { covered: 0, nonZero: 0, nonFinite: 0, meanAbs: 0 };
      const termsDeadline = performance.now() + 10000;
      while (performance.now() < termsDeadline) {
        await drawN(viewRefr, 2);
        const multiTerms = renderer._environmentResolve.lastMultiDomainTerms;
        if (multiTerms !== null) {
          mediaSum = await readTermBufferSummary(
            renderer.device,
            multiTerms.mediaBuffer,
            multiTerms.width,
            multiTerms.height
          );
          transSum = await readTermBufferSummary(
            renderer.device,
            multiTerms.transmissionBuffer,
            multiTerms.width,
            multiTerms.height
          );
          if (mediaSum.covered > 100 && transSum.covered > 100) {
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(renderer._environmentResolve.lastMultiDomainTerms !== null, "Gate 5 FAIL: multiDomainTerms must be populated when armed");
      assert.equal(mediaSum.nonFinite, 0, "Gate 5 FAIL: term_media contains non-finite values");
      assert.equal(transSum.nonFinite, 0, "Gate 5 FAIL: term_transmission contains non-finite values");
      assert.ok(mediaSum.covered > 100 && mediaSum.nonZero > 50, `Gate 5 FAIL: term_media empty: ${JSON.stringify(mediaSum)}`);
      assert.ok(transSum.covered > 100 && transSum.nonZero > 50, `Gate 5 FAIL: term_transmission empty: ${JSON.stringify(transSum)}`);
      summary.gate5_mediaTerms = mediaSum;
      summary.gate5_transmissionTerms = transSum;

      setLightingTermsCapture(false);
      await drawN(viewRefr, 2);
      assert.equal(
        renderer._environmentResolve.lastMultiDomainTerms,
        null,
        "Gate 5 FAIL: multiDomainTerms must release to null (0 B) when disarmed"
      );
      // Gate 3 & 5 complete.

      // Gate 4: Elevated camera looking down at floor under curved crystal glass sphere (caustic focal spot!)
      glassMat.attenuation_color.set(0.95, 0.98, 0.96, 1.0);
      glassMat.attenuation_distance = 4.0;
      const camCaustic = new PerspectiveCamera({ aspect: W / H, fov: 48 });
      camCaustic.position.set(0.0, 2.3, 2.6);
      camCaustic.lookAt({ x: 0.0, y: 0.0, z: -0.35 });
      camCaustic.update();
      const viewCaustic = renderer.createView({ scene, camera: camCaustic, target, fixedExposure: 1, temporal: true });
      await drawN(viewCaustic, 12);

      const vsCaustic = [...renderer.viewStates.values()].at(-1);
      const causticTex = vsCaustic.nativeTaa.lastOutputTexture;
      const floorCenter = await readHdrRegionRgb(renderer.device, causticTex, 96, 84, 160, 152);
      const floorOuter = await readHdrRegionRgb(renderer.device, causticTex, 20, 120, 60, 160);
      summary.gate4_causticPeakLuma = Number(floorCenter.maxLuma.toFixed(4));
      summary.gate4_floorCenterMean = Number(floorCenter.luma.toFixed(4));
      summary.gate4_openFloorMean = Number(floorOuter.luma.toFixed(4));
      assert.ok(
        vsCaustic.refractiveCaustics.allocatedBytes > 0,
        "Gate 4 FAIL: RefractiveCausticsPass must be allocated while refractive caster is present"
      );
      assert.ok(
        floorCenter.maxLuma > floorOuter.luma * 1.15,
        `Gate 4 FAIL: Curved glass sphere did not focus caustic peak above open floor: peak=${floorCenter.maxLuma} open=${floorOuter.luma}`
      );

      // Remove glass sphere -> BOTH SolidGlassRefractionPass & RefractiveCausticsPass MUST drop to 0 B!
      scene.remove(glassSphere);
      await drawN(viewCaustic, 4);
      summary.gate3_solidGlassBytesOff = vsCaustic.solidGlassRefraction.allocatedBytes;
      summary.gate4_causticsBytesOff = vsCaustic.refractiveCaustics.allocatedBytes;
      assert.equal(
        vsCaustic.solidGlassRefraction.allocatedBytes,
        0,
        `Gate 3 FAIL: SolidGlassRefractionPass leaked ${vsCaustic.solidGlassRefraction.allocatedBytes} B after glass removal`
      );
      assert.equal(
        vsCaustic.refractiveCaustics.allocatedBytes,
        0,
        `Gate 4 FAIL: RefractiveCausticsPass leaked ${vsCaustic.refractiveCaustics.allocatedBytes} B after glass removal`
      );
      // Gate 4 complete.
    }

    return { ok: true, summary };
  } finally {
    setLightingTermsCapture(false);
    target?.destroy();
    renderer.destroy();
  }
}
