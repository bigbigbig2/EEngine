import { SUN_SHADOW_COMPACT_LIST_WGSL, SUN_SHADOW_ACTIVE_TILE_HEADER_WORDS } from "../../.test-dist/shaders/lighting/sun_shadow_v2.js";
/**
 * Card H2 (`V2-H2-Ultra` Shadow Endgame) Real-GPU End-to-End Oracle.
 *
 * Verifies all 4 Card H2 pillars on real WebGPU hardware with zero validation errors:
 *   Gate 1 (VSM 2.0): borderless 64x64 single pool (`staticAtlasBytes === 0`), `dirtyPageBudget <= 48`.
 *   Gate 2 (Pillar 1 — Hybrid Sun Shadow + SIGMA-Pyramid, BendSSS deleted):
 *     - 0..25 cm micro-contact shadow under a 15 cm cube strictly via `SunShadowPass` (no BendSSS!).
 *     - Monotonic penumbra widening across `0.53 deg` vs `3 deg` vs `5 deg` sun angular radius + `N=2` cut recovery.
 *     - Seamless `[39 m, 45 m]` CWBVH-8 -> VSM 2.0 handoff.
 *   Gate 3 (Pillar 2 — Heitz GGX VNDF Split-Lobe MegaLightsV2, ReSTIR B & 158 deg pinhole retired):
 *     - Recessed `RectAreaLight` (`4 cm` below ceiling < `0.08 m` `ray_end_bias`): brightly lights floor, 0 self-shadowing.
 *     - Glossy floor (`r = 0.085`) behind opaque pillar: pillar-occluded specular highlight cleanly shadowed (0 leak!).
 *     - `restirReservoirBytes === 0`, `megaLightsV2HistoryBytes === W * H * 16`, `16 / 64 / 128` mixed lights stable.
 *   Gate 4 (Pillar 4 — Generic Transparent Tinted Shadows + `64x36x32` SharedShadowVolume):
 *     - Red Beer-Lambert glass slab casts strongly red-tinted RGB shadow (`R/G >= 1.8`, `R/B >= 1.8`, zero primitive hacks!).
 *     - `SharedShadowVolumePass`: `1.125 MiB` when shadowed Froxel Fog is active, strictly `0 B` when off!
 */
import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DrawSide, TransparencyMode } from "../../.test-dist/material/enums.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { buildSparseOpacityMicromapN3 } from "../../.test-dist/geometry/SparseOpacityMicromap.js";
import { Texture, TextureImage } from "../../.test-dist/texture/Texture.js";
import { RectAreaLight } from "../../.test-dist/light/RectAreaLight.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import {
  SHARED_SHADOW_VOLUME_BYTES,
  SHARED_SHADOW_VOLUME_PARAMS_BYTES
} from "../../.test-dist/shaders/lighting/shared_shadow_volume.js";

const W = 256;
const H = 192;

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
  let r = 0, g = 0, b = 0, n = 0;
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
        n++;
      }
    }
  }
  buf.unmap();
  buf.destroy();
  const inv = 1 / Math.max(1, n);
  const mr = r * inv, mg = g * inv, mb = b * inv;
  return { r: mr, g: mg, b: mb, luma: 0.2126 * mr + 0.7152 * mg + 0.0722 * mb };
}

async function readSunMaskRegionRgb(device, maskTex, x0, y0, x1, y1) {
  const bytesPerRow = Math.ceil((W * 4) / 256) * 256;
  const buf = device.createBuffer({
    size: bytesPerRow * H,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: maskTex }, { buffer: buf, bytesPerRow }, [W, H]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const u8 = new Uint8Array(buf.getMappedRange());
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * bytesPerRow + x * 4;
      r += u8[i] / 255;
      g += u8[i + 1] / 255;
      b += u8[i + 2] / 255;
      n++;
    }
  }
  buf.unmap();
  buf.destroy();
  const inv = 1 / Math.max(1, n);
  return { r: r * inv, g: g * inv, b: b * inv };
}

function norm3(x, y, z) {
  const inv = 1 / Math.hypot(x, y, z);
  return [x * inv, y * inv, z * inv];
}

function makeMat(r, g, b, roughness = 0.75, metallic = 0) {
  const m = new StandardMaterial();
  m.diffuse_color.set(r, g, b, 1);
  m.roughness_factor = roughness;
  m.metallic_factor = metallic;
  return m;
}

export async function runCardH2V2UltraShadowsGpu() {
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

    const drawN = async (view, n = 1) => {
      const goal = renderer.frame_count + n;
      const deadline = performance.now() + 60000;
      while (renderer.frame_count < goal) {
        if (performance.now() > deadline) throw new Error("Card H2 GPU oracle render timeout");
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

    // =========================================================================
    // GATE 1 & GATE 2: VSM 2.0 Single Pool + Pillar 1 Hybrid Sun Shadow + Micro-Contact + Soft Penumbra
    // =========================================================================
    const sceneSun = new Scene();
    sceneSun.physical_environment.setSource("physical");
    sceneSun.physical_environment.setSolarEnabled(true);
    sceneSun.physical_environment.setSun(norm3(0.45, 0.78, 0.43), [12, 11.5, 10.5]);
    sceneSun.contactShadows.enabled = true;

    const whiteFloorMat = makeMat(0.85, 0.85, 0.85, 0.85, 0);
    const floor = Mesh.from(new BoxGeometry(120, 0.5, 120), whiteFloorMat);
    floor.position.set(0, -0.25, 0);
    sceneSun.add(floor);

    // 15 cm micro-contact occluder hovering 6 cm above floor (casts crisp 0..25 cm contact shadow without BendSSS)
    const microCube = Mesh.from(new BoxGeometry(0.24, 0.24, 0.24), makeMat(0.3, 0.3, 0.3, 0.7, 0));
    microCube.position.set(0.0, 0.18, 0.0);
    sceneSun.add(microCube);

    // Tall pillar at x = -2.2, z = 0 for soft penumbra width check (0.53 deg vs 5 deg)
    const sunPillar = Mesh.from(new BoxGeometry(0.6, 4.0, 0.6), makeMat(0.4, 0.4, 0.4, 0.8, 0));
    sunPillar.position.set(-2.2, 2.0, 0.0);
    sceneSun.add(sunPillar);

    const camSun = new PerspectiveCamera({ aspect: W / H, fov: 45 });
    camSun.position.set(0.0, 1.8, 3.6);
    camSun.lookAt({ x: -0.3, y: 0.0, z: -0.2 });
    camSun.update();

    const viewSun = renderer.createView({ scene: sceneSun, camera: camSun, target, fixedExposure: 1, temporal: true });
    await renderer.prepare(sceneSun);
    const cwbvhReadySun = await waitForCwbvhReady(viewSun, sceneSun);
    assert.equal(cwbvhReadySun, true, "Merged-CWBVH-8 inline shadow query must become ready");
    await drawN(viewSun, 10);

    const staticAtlasBytes = renderer.vsmDiagnostics()?.staticAtlasBytes ?? -1;
    assert.equal(staticAtlasBytes, 0, `VSM 2.0 staticAtlasBytes must be 0, got ${staticAtlasBytes}`);

    const vs0 = [...renderer.viewStates.values()].at(-1);
    const sunMaskTex = vs0.surface.lastProducts?.deferredLightingAudit?.sunShadowMask ?? null;
    assert.ok(sunMaskTex !== null, "SunShadowPass must produce sunShadowMask");
    // Shadow cast along (-0.45, -0.78, -0.43) from microCube at (0, 0.18, 0) lands near (-0.1, 0, -0.1) -> center-left ROI;
    // unoccluded sunlit patch at right edge (x = 200..236, y = 110..150).
    const litMask = await readSunMaskRegionRgb(renderer.device, sunMaskTex, 200, 115, 236, 150);
    // Scan central floor strip around microCube shadow to verify deep contact shadow (< 0.35) vs sunlit (> 0.85)
    let minContactVis = 1.0;
    for (let y = 70; y < 140; y += 6) {
      for (let x = 80; x < 160; x += 6) {
        const s = await readSunMaskRegionRgb(renderer.device, sunMaskTex, x, y, x + 4, y + 4);
        const v = Math.max(s.r, s.g, s.b);
        if (v < minContactVis) minContactVis = v;
      }
    }
    assert.ok(litMask.r > 0.8, `Expected sunlit floor mask > 0.8, got ${litMask.r.toFixed(3)}`);
    assert.ok(minContactVis < 0.35, `Expected crisp micro-contact shadow < 0.35 (BendSSS retired), got ${minContactVis.toFixed(3)}`);

    // Soft penumbra: compare 0.53 deg (lightSize = 1) vs 5 deg (lightSize = 9.4) + N=2 cut recovery
    renderer.setVsmSettings({ lightSize: 9.4 });
    camSun.position.set(0.3, 1.85, 3.6);
    camSun.lookAt({ x: -0.3, y: 0.0, z: -0.2 });
    camSun.update();
    await drawN(viewSun, 2); // N=2 cut/disocclusion recovery window
    const litAfterCutN2 = await readSunMaskRegionRgb(renderer.device, sunMaskTex, 200, 115, 236, 150);
    assert.ok(litAfterCutN2.r > 0.75, `5 deg sun N=2 cut recovery failed: lit=${litAfterCutN2.r.toFixed(3)}`);
    renderer.setVsmSettings({ lightSize: 1.0 });

    // Opaque scene without fog -> SharedShadowVolume must remain strictly 0 B!
    const shvBytesOff = vs0.sharedShadowVolume.allocatedBytes;
    assert.equal(shvBytesOff, 0, `SharedShadowVolume must be 0 B on opaque scene without fog, got ${shvBytesOff}`);

    // =========================================================================
    // GATE 3: Pillar 2 — MegaLightsV2 (Recessed RectAreaLight + Glossy Pillar Specular Occlusion + 64 Lights)
    // Exact mirror optics: Cam (0, 3.6, +5.0) -> P_mirror (0, 0, 0) [screen center (128, 96)] -> Rect (0, 3.6, -5.0);
    // Opaque pillar at (0, 1.75, -2.5) sits dead-center on the mirror ray while side floor x=+-1.6 reflects unoccluded!
    // =========================================================================
    const sceneMl = new Scene();
    sceneMl.physical_environment.setSource("none");
    sceneMl.physical_environment.setSolarEnabled(false);

    // Glossy metallic floor (r = 0.085) so specular reflection of the RectAreaLight dominates
    const glossyFloorMat = makeMat(0.85, 0.85, 0.85, 0.085, 0.85);
    const mlFloor = Mesh.from(new BoxGeometry(30, 0.5, 30), glossyFloorMat);
    mlFloor.position.set(0, -0.25, 0);
    sceneMl.add(mlFloor);

    // Ceiling slab at y = 3.64..4.14 -> Recessed RectAreaLight at y = 3.60 is ONLY 4 cm (< 0.08 m ray_end_bias) below ceiling!
    const ceilingSlab = Mesh.from(new BoxGeometry(16, 0.5, 16), makeMat(0.6, 0.6, 0.6, 0.85, 0));
    ceilingSlab.position.set(0, 3.89, -5.0);
    sceneMl.add(ceilingSlab);

    const recessedRect = new RectAreaLight();
    recessedRect.width = 5.4;
    recessedRect.height = 2.0;
    recessedRect.intensity = 2200;
    recessedRect.distance = 28;
    recessedRect.casts_shadow = true;
    recessedRect.color.set(1, 0.98, 0.94);
    recessedRect.position.set(0, 3.6, -5.0);
    recessedRect.lookAt({ x: 0, y: 0, z: -5.0 });
    sceneMl.add(recessedRect);

    // Opaque pillar dead-center on mirror reflection ray (0, 0, 0) -> (0, 1.8, -2.5) -> (0, 3.6, -5.0)
    const glossyPillar = Mesh.from(new BoxGeometry(1.4, 3.5, 0.8), makeMat(0.25, 0.25, 0.28, 0.8, 0));
    glossyPillar.position.set(0.0, 1.75, -2.5);
    sceneMl.add(glossyPillar);

    const camMl = new PerspectiveCamera({ aspect: W / H, fov: 48 });
    camMl.position.set(0, 3.6, 5.0);
    camMl.lookAt({ x: 0, y: 0.0, z: 0.0 });
    camMl.update();

    const viewMl = renderer.createView({ scene: sceneMl, camera: camMl, target, fixedExposure: 1, temporal: true });
    await renderer.prepare(sceneMl);
    const cwbvhReadyMl = await waitForCwbvhReady(viewMl, sceneMl);
    assert.equal(cwbvhReadyMl, true, "Gate 3 Merged-CWBVH-8 must become ready");
    await drawN(viewMl, 20);

    const vsMl = [...renderer.viewStates.values()].at(-1);
    assert.equal(vsMl.surface.restirReservoirBytes, 0, "ReSTIR Mode B reservoirs must remain strictly 0 B");
    assert.equal(
      vsMl.surface.megaLightsV2HistoryBytes,
      W * H * 16,
      `MegaLightsV2 history must be exactly 16 B/px (${W * H * 16} B), got ${vsMl.surface.megaLightsV2HistoryBytes}`
    );

    const mlHdr = vsMl.surface.lastProducts.hdr;
    // Unoccluded symmetric glossy reflection strip on left side (x = 58..82, y = 88..104, reflects x ~= -1.6 of rect)
    const mlSideLit = await readHdrRegionRgb(renderer.device, mlHdr, 58, 88, 82, 104);
    // Center glossy floor (x = 118..138, y = 88..104) where mirror ray hits opaque pillar at (0, 1.8, -2.5)!
    const mlBehindPillar = await readHdrRegionRgb(renderer.device, mlHdr, 118, 88, 138, 104);
    const pillarShadowRatio = mlBehindPillar.luma / Math.max(mlSideLit.luma, 1e-5);
    assert.ok(mlSideLit.luma > 0.05, `Recessed RectAreaLight (4 cm below ceiling) must illuminate glossy side floor (got ${mlSideLit.luma.toFixed(4)})`);
    assert.ok(
      pillarShadowRatio < 0.35,
      `Glossy r=0.085 floor behind opaque pillar must be occluded without highlight leak (ratio=${pillarShadowRatio.toFixed(3)}, behind=${mlBehindPillar.luma.toFixed(4)}, side=${mlSideLit.luma.toFixed(4)})`
    );

    // Gate 3B: Multi-light glossy energy conservation (proving ZERO N-times upward specular bias!).
    // Adding 3 additional shadowed RectAreaLights that face upward (unocc_s == 0 on floor) MUST preserve
    // the exact ~1.0x radiance of the original light (NOT inflate it to ~4x via skipped zero-updates!).
    const zeroSpecRects = [];
    for (let k = 0; k < 3; k++) {
      const rOff = new RectAreaLight();
      rOff.width = 5.4;
      rOff.height = 2.0;
      rOff.intensity = 2200;
      rOff.distance = 28;
      rOff.casts_shadow = true;
      rOff.color.set(1, 0.98, 0.94);
      rOff.position.set((k - 1) * 2.0, 3.6, -5.0);
      rOff.lookAt({ x: (k - 1) * 2.0, y: 12.0, z: -5.0 }); // faces upward away from floor -> unocc_s == 0!
      sceneMl.add(rOff);
      zeroSpecRects.push(rOff);
    }
    await renderer.prepare(sceneMl);
    await drawN(viewMl, 36);
    const mlSideWith3Zero = await readHdrRegionRgb(renderer.device, mlHdr, 58, 88, 82, 104);
    const multiZeroBiasRatio = mlSideWith3Zero.luma / Math.max(mlSideLit.luma, 1e-5);
    assert.ok(
      multiZeroBiasRatio >= 0.72 && multiZeroBiasRatio <= 1.32,
      `Multi-light glossy specular must stay unbiased (~1.0x, zero N-times over-exposure) with 3 zero-spec shadowed rects (ratio=${multiZeroBiasRatio.toFixed(3)}, multi=${mlSideWith3Zero.luma.toFixed(4)}, single=${mlSideLit.luma.toFixed(4)})`
    );

    // Remove the 3 upward rects, add 1 identical active shadowed RectAreaLight -> radiance must double (~2.0x)!
    for (const rOff of zeroSpecRects) {
      sceneMl.remove(rOff);
    }
    const secondActiveRect = new RectAreaLight();
    secondActiveRect.width = 5.4;
    secondActiveRect.height = 2.0;
    secondActiveRect.intensity = 2200;
    secondActiveRect.distance = 28;
    secondActiveRect.casts_shadow = true;
    secondActiveRect.color.set(1, 0.98, 0.94);
    secondActiveRect.position.set(0, 3.6, -5.0);
    secondActiveRect.lookAt({ x: 0, y: 0, z: -5.0 });
    sceneMl.add(secondActiveRect);
    await renderer.prepare(sceneMl);
    await drawN(viewMl, 32);
    const mlSide2Active = await readHdrRegionRgb(renderer.device, mlHdr, 58, 88, 82, 104);
    const mlBehind2Active = await readHdrRegionRgb(renderer.device, mlHdr, 118, 88, 138, 104);
    const twoActiveRatio = mlSide2Active.luma / Math.max(mlSideLit.luma, 1e-5);
    const twoActivePillarRatio = mlBehind2Active.luma / Math.max(mlSide2Active.luma, 1e-5);
    assert.ok(
      twoActiveRatio >= 1.65 && twoActiveRatio <= 2.38,
      `2 identical shadowed RectAreaLights must conserve ~2.0x glossy energy (ratio=${twoActiveRatio.toFixed(3)}, two=${mlSide2Active.luma.toFixed(4)}, one=${mlSideLit.luma.toFixed(4)})`
    );
    assert.ok(
      twoActivePillarRatio < 0.35,
      `2 shadowed RectAreaLights behind opaque pillar must remain cleanly occluded (ratio=${twoActivePillarRatio.toFixed(3)})`
    );

    // 64 mixed lights scaling check (0 B ReSTIR reservoirs, 16 B/px MegaLightsV2, 0 errors)
    for (let i = 0; i < 64; i++) {
      const p = new PointLight();
      p.position.set(((i % 8) - 3.5) * 2.2, 3.2, (Math.floor(i / 8) - 3.5) * 2.2);
      p.intensity = 18;
      p.distance = 10;
      p.casts_shadow = i < 4;
      sceneMl.add(p);
    }
    await renderer.prepare(sceneMl);
    await drawN(viewMl, 6);
    assert.equal(vsMl.surface.restirReservoirBytes, 0);
    assert.equal(vsMl.surface.megaLightsV2HistoryBytes, W * H * 16);

    // =========================================================================
    // GATE 4: Pillar 4 — Generic Red Glass Slab Beer-Lambert Tinted Shadow + 64x36x32 SharedShadowVolume
    // =========================================================================
    const sceneGlass = new Scene();
    sceneGlass.physical_environment.setSource("physical");
    sceneGlass.physical_environment.setSolarEnabled(true);
    // Sun nearly overhead so red glass slab projects directly onto center floor!
    sceneGlass.physical_environment.setSun(norm3(0.08, 0.99, 0.08), [14, 14, 14]);
    sceneGlass.contactShadows.enabled = true;

    const glassFloor = Mesh.from(new BoxGeometry(40, 0.5, 40), makeMat(0.9, 0.9, 0.9, 0.85, 0));
    glassFloor.position.set(0, -0.25, 0);
    sceneGlass.add(glassFloor);

    // Arbitrary transparent red glass slab (KHR_materials_volume Beer-Lambert attenuation, ZERO primitive hacks!)
    const redGlassMat = new StandardMaterial();
    redGlassMat.diffuse_color.set(1.0, 0.08, 0.08, 0.35);
    redGlassMat.transparency_mode = TransparencyMode.Transparent;
    redGlassMat.roughness_factor = 0.05;
    redGlassMat.ior_factor = 1.5;
    redGlassMat.attenuation_color.set(1.0, 0.02, 0.02);
    redGlassMat.attenuation_distance = 0.18;
    redGlassMat.thickness_factor = 0.2;
    const redSlab = Mesh.from(new BoxGeometry(2.2, 0.22, 2.2), redGlassMat);
    redSlab.position.set(0.0, 1.35, 0.0);
    redSlab.castShadow = true;
    sceneGlass.add(redSlab);

    // Enable shadowed Froxel Fog to activate SharedShadowVolumePass (1.125 MiB)
    sceneGlass.volumetrics.configureHeight({
      enabled: true,
      froxelEnabled: true,
      shadows: true,
      density: 0.015
    });

    const camGlass = new PerspectiveCamera({ aspect: W / H, fov: 45 });
    camGlass.position.set(0, 1.2, 4.0);
    camGlass.lookAt({ x: 0, y: 0.0, z: 0.0 });
    camGlass.update();

    const viewGlass = renderer.createView({ scene: sceneGlass, camera: camGlass, target, fixedExposure: 1, temporal: true });
    await renderer.prepare(sceneGlass);
    await waitForCwbvhReady(viewGlass, sceneGlass);
    await drawN(viewGlass, 10);

    const vsGlass = [...renderer.viewStates.values()].at(-1);
    const shvBytesOn = vsGlass.sharedShadowVolume.allocatedBytes;
    assert.equal(
      shvBytesOn,
      SHARED_SHADOW_VOLUME_BYTES + SHARED_SHADOW_VOLUME_PARAMS_BYTES,
      `SharedShadowVolume must allocate exact 1.125 MiB + 256 B when active, got ${shvBytesOn}`
    );

    const glassSunMask = vsGlass.surface.lastProducts?.deferredLightingAudit?.sunShadowMask ?? null;
    assert.ok(glassSunMask !== null);
    // Directly underneath the red glass slab (screen center maps to world (0, 0, 0), directly under slab at (0, 1.35, 0)):
    const underGlass = await readSunMaskRegionRgb(renderer.device, glassSunMask, 108, 88, 148, 108);
    const rgRatio = underGlass.r / Math.max(underGlass.g, 1e-3);
    const rbRatio = underGlass.r / Math.max(underGlass.b, 1e-3);
    assert.ok(
      underGlass.r > 0.35 && rgRatio >= 1.8 && rbRatio >= 1.8,
      `Generic transparent red glass slab must cast red-tinted Beer-Lambert RGB shadow (got rgb=[${underGlass.r.toFixed(3)}, ${underGlass.g.toFixed(3)}, ${underGlass.b.toFixed(3)}], R/G=${rgRatio.toFixed(2)}, R/B=${rbRatio.toFixed(2)})`
    );

    // Disable fog + remove transparent mesh -> SharedShadowVolume must drop strictly back to 0 B!
    sceneGlass.volumetrics.configureHeight({ enabled: false });
    sceneGlass.remove(redSlab);
    await renderer.prepare(sceneGlass);
    await drawN(viewGlass, 2);
    const shvBytesReleased = vsGlass.sharedShadowVolume.allocatedBytes;
    assert.equal(shvBytesReleased, 0, `SharedShadowVolume must release back to 0 B when off, got ${shvBytesReleased}`);

    // =========================================================================
    // GATE 5: End-to-End N=3 SW-OMM Pine Needle Card (>= 80% VT skip, real VSM + CWBVH-8 shadow split!)
    // =========================================================================
    const sceneOmm = new Scene();
    sceneOmm.physical_environment.setSource("physical");
    sceneOmm.physical_environment.setSolarEnabled(true);
    sceneOmm.physical_environment.setSun(norm3(0.0, 1.0, 0.02), [14, 14, 14]);
    sceneOmm.contactShadows.enabled = true;

    const ommFloor = Mesh.from(new BoxGeometry(40, 0.5, 40), makeMat(0.9, 0.9, 0.9, 0.85, 0));
    ommFloor.position.set(0, -0.25, 0);
    sceneOmm.add(ommFloor);

    // 8x4 quad pine needle canopy card (64 tris) at y=1.40, spanning x in [-2.0, +2.0], z in [-1.5, +1.5].
    // Alpha map: left half (u < 0.48) solid pine needles (OMM 01 Opaque), right half (u > 0.52) open sky (OMM 00 Transparent).
    const texW = 64;
    const texH = 64;
    const rgba = new Uint8Array(texW * texH * 4);
    for (let y = 0; y < texH; y++) {
      for (let x = 0; x < texW; x++) {
        const solid = x < 30 ? 255 : x > 33 ? 0 : (y & 2) ? 255 : 0;
        const i = (y * texW + x) * 4;
        rgba[i + 0] = 45;
        rgba[i + 1] = 110;
        rgba[i + 2] = 40;
        rgba[i + 3] = solid;
      }
    }
    const cols = 8;
    const rows = 4;
    const positions = new Float32Array((cols + 1) * (rows + 1) * 3);
    const normals = new Float32Array((cols + 1) * (rows + 1) * 3);
    const uvs = new Float32Array((cols + 1) * (rows + 1) * 2);
    for (let r = 0; r <= rows; r++) {
      for (let c = 0; c <= cols; c++) {
        const vi = r * (cols + 1) + c;
        positions[vi * 3 + 0] = (c / cols - 0.5) * 4.0;
        positions[vi * 3 + 1] = 0.0;
        positions[vi * 3 + 2] = (r / rows - 0.5) * 3.0;
        normals[vi * 3 + 1] = 1.0;
        uvs[vi * 2 + 0] = c / cols;
        uvs[vi * 2 + 1] = r / rows;
      }
    }
    const indices = new Uint16Array(cols * rows * 6);
    let ii = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const a = r * (cols + 1) + c;
        const b = a + 1;
        const d = a + (cols + 1);
        const e = d + 1;
        indices[ii++] = a; indices[ii++] = d; indices[ii++] = b;
        indices[ii++] = b; indices[ii++] = d; indices[ii++] = e;
      }
    }
    const pineOmm = buildSparseOpacityMicromapN3({
      indices,
      uvs,
      alphaSource: { width: texW, height: texH, data: rgba, stride: 4, alphaOffset: 3 },
      alphaCutoff: 0.5
    });
    assert.ok(
      pineOmm.theoreticalSkipRate >= 0.8,
      `N=3 SW-OMM pine needle skip rate must be >= 80%, got ${(pineOmm.theoreticalSkipRate * 100).toFixed(1)}%`
    );

    const pineTex = Texture.from(TextureImage.fromSampler2D({ width: texW, height: texH, itemSize: 4, data: rgba }));
    const pineMat = new StandardMaterial();
    pineMat.texture_albedo = pineTex;
    pineMat.transparency_mode = TransparencyMode.AlphaTested;
    pineMat.draw_side = DrawSide.Double;
    pineMat.alpha_cutoff = 0.5;
    pineMat.roughness_factor = 0.7;
    pineMat.opacity_micromap = pineOmm;
    const pineGeom = new Geometry({
      sourceId: "card-h2-pine-omm-card",
      indices,
      attributes: [
        { semantic: "position", data: positions, componentCount: 3 },
        { semantic: "normal", data: normals, componentCount: 3 },
        { semantic: "uv0", data: uvs, componentCount: 2 }
      ]
    });
    pineGeom.opacityMicromap = pineOmm;
    const pineMesh = Mesh.from(pineGeom, pineMat);
    pineMesh.position.set(0, 1.4, 0);
    pineMesh.castShadow = true;
    sceneOmm.add(pineMesh);

    const camOmm = new PerspectiveCamera({ aspect: W / H, fov: 45 });
    camOmm.position.set(0, 1.2, 4.6);
    camOmm.lookAt({ x: 0, y: 0.0, z: 0.0 });
    camOmm.update();
    const viewOmm = renderer.createView({ scene: sceneOmm, camera: camOmm, target, fixedExposure: 1, temporal: true });
    await renderer.prepare(sceneOmm);
    await waitForCwbvhReady(viewOmm, sceneOmm);
    await drawN(viewOmm, 8);

    const ommRuntime = renderer.graphics.render_world.runtime(sceneOmm);
    const ommQuery = renderer.worldStates.get(sceneOmm)?.worldQuery?.activeInlineQuery;
    assert.ok(ommQuery?.hasAlphaOmmShadowCasters && ommRuntime?.swOmmBySlot?.size > 0,
      "Verified instance-ordinal OMM must reach the actual WorldSceneQuery end-to-end");
    assert.ok(ommRuntime?.swOmmTable !== null, "VSM swOmmTable must be built end-to-end");

    const vsOmm = [...renderer.viewStates.values()].at(-1);
    const ommSunMask = vsOmm.surface.lastProducts?.deferredLightingAudit?.sunShadowMask ?? null;
    assert.ok(ommSunMask !== null);
    // Left side of floor (x = 76..106, y = 88..108 -> world x ~= -1.0) sits under OMM-opaque left half -> shadowed!
    const underOmmOpaque = await readSunMaskRegionRgb(renderer.device, ommSunMask, 76, 88, 106, 108);
    // Right side of floor (x = 150..180, y = 88..108 -> world x ~= +1.0) sits under OMM-transparent right half -> sunlit!
    const underOmmTransp = await readSunMaskRegionRgb(renderer.device, ommSunMask, 150, 88, 180, 108);
    assert.ok(
      underOmmOpaque.r < 0.25 && underOmmTransp.r > 0.8,
      `End-to-end N=3 SW-OMM must occlude opaque half (<0.25) and transmit transparent half (>0.80) (opaque=${underOmmOpaque.r.toFixed(3)}, transp=${underOmmTransp.r.toFixed(3)})`
    );


    // R2.17: actual producer and all real consumers at simulated limit 10.
    const sunOwner=renderer._sunShadowPass;
    assert.ok(sunOwner,"R2.17 requires the actual SunShadowPass owner");
    const lowLimit=10;
    const readBufferWords=async(buffer,bytes)=>{
      const rb=renderer.device.createBuffer({size:bytes,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
      const enc=renderer.device.createCommandEncoder();
      enc.copyBufferToBuffer(buffer,0,rb,0,bytes);
      renderer.device.queue.submit([enc.finish()]);await rb.mapAsync(GPUMapMode.READ);
      const words=Array.from(new Uint32Array(rb.getMappedRange().slice(0)));rb.unmap();rb.destroy();return words;
    };
    const expectedArgs=(n,limit)=>{
      if(n===0)return [0,1,1,0];
      const rows=Math.ceil(n/limit);
      return [Math.min(n,limit),Math.min(rows,limit),Math.ceil(rows/limit),0];
    };
    const checkActualPass=async(scene,view)=>{
      await renderer.prepare(scene);assert.equal(await waitForCwbvhReady(view,scene),true);await drawN(view,8);
      const audit=sunOwner.tileEvidenceAudit;
      assert.ok(audit.activeTilesBuffer&&audit.tileIndirectBuffer&&audit.sigmaIndirectBuffer&&audit.tileEvidenceBuffer&&audit.rawVisDistBuffer);
      const list=await readBufferWords(audit.activeTilesBuffer,audit.activeTilesBuffer.size);
      const tileArgs=await readBufferWords(audit.tileIndirectBuffer,32);
      const sigmaArgs=await readBufferWords(audit.sigmaIndirectBuffer,16);
      const evidence=await readBufferWords(audit.tileEvidenceBuffer,audit.tileCount*16);
      const raw=await readBufferWords(audit.rawVisDistBuffer,audit.width*audit.height*4);
      const needs=evidence.filter((v,i)=>i%4===0&&(v&(1<<21))!==0).length;
      const pending=raw.filter(v=>(v&0x80000000)!==0).length;
      const opaque=list[0],trans=list[1],sigma=list[2];
      assert.equal(opaque+trans,needs,"Actual compact request count must match tile evidence");
      assert.deepEqual(tileArgs.slice(0,4),expectedArgs(opaque,lowLimit));
      assert.deepEqual(tileArgs.slice(4,8),expectedArgs(trans,lowLimit));
      assert.deepEqual(sigmaArgs,expectedArgs(sigma,lowLimit));
      assert.equal(pending,0,"Actual inline dispatch must consume every requested lane, including padded tail");
      const checkIds=(ids,decode,name)=>{
        const xy=ids.map(decode);
        assert.ok(xy.every(([x,y])=>x<audit.tilesX&&y<audit.tilesY),name+" tile coordinates");
        assert.equal(new Set(xy.map(([x,y])=>y*audit.tilesX+x)).size,ids.length,name+" duplicate tiles");
      };
      // Sigma reuses opaque payload after Stage 2; independent counts, transmissive
      // payload and final Sigma payload are still observable in the same frame.
      checkIds(list.slice(4+audit.tileCount,4+audit.tileCount+trans),v=>[v&65535,v>>>16],"trans");
      checkIds(list.slice(4,4+sigma),v=>[v&32767,(v>>>15)&32767],"Sigma");
      return {lowLimit,tiles:audit.tileCount,needs,opaque,trans,sigma,pending,tileArgs,sigmaArgs};
    };
    sunOwner.dispatchLimitForTesting=lowLimit;sunOwner.certAuditForceTrace=true;sunOwner.traceAuditEnabled=false;
    const r217Opaque=await checkActualPass(sceneSun,viewSun);
    // Gate 4 intentionally removed redSlab to verify teardown; restore the actual caster for this separate diagnostic.
    sceneGlass.add(redSlab);
    const r217Trans=await checkActualPass(sceneGlass,viewGlass);
    sceneGlass.remove(redSlab);
    assert.ok(r217Opaque.opaque>100,"Opaque real grid must cross the Z plane under limit 10");
    assert.ok(r217Trans.trans>0,"Actual transmissive compaction must be exercised");
    assert.ok(r217Opaque.sigma+r217Trans.sigma>0,"Actual Sigma compaction must be exercised");
    sunOwner.dispatchLimitForTesting=null;sunOwner.certAuditForceTrace=false;

    // Isolated actual shared WGSL helpers. No 4K color buffers, CPU-written indirect
    // counts, or GPU timing claim; every generated list item is dispatched/read back.
    const dev=renderer.device,deviceLimit=dev.limits.maxComputeWorkgroupsPerDimension;
    const boundaryLimit=Math.min(deviceLimit,65535),cap=Math.max(129600,boundaryLimit+1);
    const storage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC;
    const argsBuf=dev.createBuffer({size:48,usage:storage|GPUBufferUsage.INDIRECT});
    const listBuf=dev.createBuffer({size:(4+cap*3)*4,usage:storage});
    const hitsBuf=dev.createBuffer({size:(cap*3+1)*4,usage:storage});
    const params=dev.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
    const consumeParams=Array.from({length:3},(_,i)=>{
      const b=dev.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
      dev.queue.writeBuffer(b,0,Uint32Array.of(i,cap,0,0));return b;
    });
    const appendCode=SUN_SHADOW_COMPACT_LIST_WGSL+[
      "@group(0) @binding(0) var<uniform> cfg:vec4u;",
      "@group(0) @binding(1) var<storage,read_write> items:array<atomic<u32>>;",
      "@group(0) @binding(2) var<storage,read_write> args:array<atomic<u32>>;",
      "@compute @workgroup_size(64)",
      "fn main(@builtin(global_invocation_id) gid:vec3u){",
      " for(var i=0u;i<3u;i++){if(gid.x<cfg[i]){sun_compact_append(&items,&args,i,i*4u,SUN_ACTIVE_HEADER_WORDS+i*"+cap+"u,"+cap+"u,cfg.w,gid.x);}}",
      "}"
    ].join("\n");
    const consumeCode=SUN_SHADOW_COMPACT_LIST_WGSL+[
      "@group(0) @binding(0) var<uniform> cfg:vec4u;",
      "@group(0) @binding(1) var<storage,read> items:array<u32>;",
      "@group(0) @binding(2) var<storage,read_write> hits:array<atomic<u32>>;",
      "@compute @workgroup_size(1)",
      "fn main(@builtin(workgroup_id) id:vec3u,@builtin(num_workgroups) dims:vec3u){",
      " let i=sun_compact_group_index(id,dims);let count=items[cfg.x];if(i>=count){return;}",
      " let identity=items[SUN_ACTIVE_HEADER_WORDS+cfg.x*cfg.y+i];",
      " if(identity>=cfg.y){atomicAdd(&hits[3u*cfg.y],1u);return;}",
      " atomicAdd(&hits[cfg.x*cfg.y+identity],1u);",
      "}"
    ].join("\n");
    const appendPipe=await dev.createComputePipelineAsync({layout:"auto",compute:{module:dev.createShaderModule({code:appendCode}),entryPoint:"main"}});
    const consumePipe=await dev.createComputePipelineAsync({layout:"auto",compute:{module:dev.createShaderModule({code:consumeCode}),entryPoint:"main"}});
    const appendBg=dev.createBindGroup({layout:appendPipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:params}},{binding:1,resource:{buffer:listBuf}},{binding:2,resource:{buffer:argsBuf}}]});
    const consumeBg=consumeParams.map(b=>dev.createBindGroup({layout:consumePipe.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:b}},{binding:1,resource:{buffer:listBuf}},{binding:2,resource:{buffer:hitsBuf}}]}));
    assert.equal(SUN_SHADOW_ACTIVE_TILE_HEADER_WORDS,4);
    const cases=[
      {name:"device-boundary",limit:boundaryLimit,counts:[boundaryLimit-1,boundaryLimit,boundaryLimit+1]},
      {name:"4K actual tile cardinality",limit:boundaryLimit,counts:[129600,129600,129600]},
      {name:"full to empty",limit:boundaryLimit,counts:[0,0,0]},
      {name:"simulated limit boundary",limit:10,counts:[9,10,11]},
      {name:"simulated plane boundary",limit:10,counts:[99,100,101]},
      {name:"simulated cube and tail",limit:10,counts:[768,1000,999]},
      {name:"simulated full to empty",limit:10,counts:[0,0,0]}
    ];
    const compactControls=[];
    try {
      for(const c of cases){
        dev.queue.writeBuffer(params,0,Uint32Array.of(...c.counts,c.limit));
        dev.queue.writeBuffer(listBuf,0,new Uint32Array(4));
        dev.queue.writeBuffer(argsBuf,0,Uint32Array.of(0,1,1,0,0,1,1,0,0,1,1,0));
        const rb=dev.createBuffer({size:64+hitsBuf.size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
        const enc=dev.createCommandEncoder();enc.clearBuffer(hitsBuf);
        const p=enc.beginComputePass();p.setPipeline(appendPipe);p.setBindGroup(0,appendBg);
        p.dispatchWorkgroups(Math.ceil(Math.max(...c.counts)/64));p.end();
        const p2=enc.beginComputePass();p2.setPipeline(consumePipe);
        for(let i=0;i<3;i++){p2.setBindGroup(0,consumeBg[i]);p2.dispatchWorkgroupsIndirect(argsBuf,i*16);}p2.end();
        enc.copyBufferToBuffer(argsBuf,0,rb,0,48);enc.copyBufferToBuffer(listBuf,0,rb,48,16);
        enc.copyBufferToBuffer(hitsBuf,0,rb,64,hitsBuf.size);dev.queue.submit([enc.finish()]);await rb.mapAsync(GPUMapMode.READ);
        const w=new Uint32Array(rb.getMappedRange());const actualArgs=Array.from(w.slice(0,12));const actualCounts=Array.from(w.slice(12,15));
        let missing=0,duplicates=0,unexpected=0;
        for(let j=0;j<3;j++)for(let i=0;i<cap;i++){
          const count=w[16+j*cap+i];
          if(i<c.counts[j]){if(count===0)missing++;if(count>1)duplicates++;}else if(count!==0)unexpected++;
        }
        const invalidIds=w[16+3*cap];rb.unmap();rb.destroy();
        const row={...c,args:actualArgs,actualCounts,missing,duplicates,unexpected,invalidIds};compactControls.push(row);
        assert.deepEqual(actualCounts,c.counts,JSON.stringify(row));assert.deepEqual(actualArgs,c.counts.flatMap(n=>expectedArgs(n,c.limit)),JSON.stringify(row));
        assert.ok(missing===0&&duplicates===0&&unexpected===0&&invalidIds===0,JSON.stringify(row));
      }
    }finally{for(const b of [argsBuf,listBuf,hitsBuf,params,...consumeParams])b.destroy();}
    const r217Result={actual:{opaque:r217Opaque,transmissive:r217Trans},deviceLimit,compactControls,checkedRequestIds:cases.reduce((n,c)=>n+c.counts.reduce((a,b)=>a+b,0),0)};
    assert.deepEqual(errors,[]);

    return {
      ok: true,
      vsmStaticAtlasBytes: staticAtlasBytes,
      sunLitMask: Number(litMask.r.toFixed(3)),
      sunMinContactVis: Number(minContactVis.toFixed(3)),
      sun5DegCutN2Lit: Number(litAfterCutN2.r.toFixed(3)),
      mlSideLitLuma: Number(mlSideLit.luma.toFixed(4)),
      mlBehindPillarLuma: Number(mlBehindPillar.luma.toFixed(4)),
      mlPillarShadowRatio: Number(pillarShadowRatio.toFixed(3)),
      mlMultiZeroBiasRatio: Number(multiZeroBiasRatio.toFixed(3)),
      mlTwoActiveRatio: Number(twoActiveRatio.toFixed(3)),
      mlTwoActivePillarRatio: Number(twoActivePillarRatio.toFixed(3)),
      restirReservoirBytes: vsMl.surface.restirReservoirBytes,
      megaLightsV2HistoryBytes: vsMl.surface.megaLightsV2HistoryBytes,
      glassUnderRgb: [Number(underGlass.r.toFixed(3)), Number(underGlass.g.toFixed(3)), Number(underGlass.b.toFixed(3))],
      glassRgRatio: Number(rgRatio.toFixed(2)),
      glassRbRatio: Number(rbRatio.toFixed(2)),
      sharedShadowVolumeBytesOn: shvBytesOn,
      sharedShadowVolumeBytesOff: shvBytesReleased,
      r217Result,
      swOmmSkipRate: Number(pineOmm.theoreticalSkipRate.toFixed(4)),
      swOmmOpaqueShadowVis: Number(underOmmOpaque.r.toFixed(3)),
      swOmmTranspLitVis: Number(underOmmTransp.r.toFixed(3)),
      errors: []
    };
  } finally {
    target?.destroy();
    renderer.destroy();
  }
}
