import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { Geometry } from "../../.test-dist/geometry/Geometry.js";
import { GeometryBuilder } from "../../.test-dist/geometry/GeometryBuilder.js";
import { Attribute } from "../../.test-dist/geometry/Attribute.js";
import { GeometryAttribute } from "../../.test-dist/geometry/GeometryAttribute.js";
import { DrawSide } from "../../.test-dist/material/enums.js";
import { Texture, TextureImage, DataType } from "../../.test-dist/texture/Texture.js";
import { unpackTemporalSeedCpu } from "../../.test-dist/gpu/FinalPixelAbi.js";
import { IMPOSTOR_IDENTITY_SENTINEL } from "../../.test-dist/shaders/foliage/octahedral_impostor.js";
import { mat4Invert } from "../../.test-dist/core/math/Mat4.js";

/**
 * M2 Real-GPU Production Oracle (`foliage-impostor`):
 * Exercises the complete production Renderer (PackedVisibility dual-track cull ->
 * OctahedralImpostorPass Scope 330/329/331 -> NativeSurface -> EnvironmentResolvePass ->
 * NativeTemporalSeed) without mock shaders:
 * - M2-G3: 360-deg 8-angle + 45-deg + 80-deg top-down continuity, dynamic sun normal
 *   response, reverse-Z parallax frag_depth occlusion (front/rear VG boxes + overlapping trees)
 * - M2-G4: Dual-track VG <-> Impostor split & 0-oscillation hysteresis over +/-5% jitter
 * - M2-G5: TemporalSeed motion vector P95 <= 0.25 px, identity sentinel 0xfffffffe,
 *   and Takram aerial perspective fog attenuation with distance.
 */

function createPineTreeGeometry(segments = 18) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];

  const pushFrustum = (y0, y1, r0, r1, v0, v1, capBottom = false) => {
    const base = positions.length / 3;
    const dr = r0 - r1;
    const dh = y1 - y0;
    const len = Math.hypot(dr, dh) || 1;
    const ny = dr / len;
    const nr = dh / len;
    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const a = t * Math.PI * 2;
      const c = Math.cos(a);
      const s = Math.sin(a);
      positions.push(c * r0, y0, s * r0);
      normals.push(c * nr, ny, s * nr);
      uvs.push(t, v0);
      positions.push(c * r1, y1, s * r1);
      normals.push(c * nr, ny, s * nr);
      uvs.push(t, v1);
    }
    for (let i = 0; i < segments; i++) {
      const k = base + i * 2;
      indices.push(k, k + 1, k + 2);
      indices.push(k + 1, k + 3, k + 2);
    }
    if (capBottom && r0 > 1e-4) {
      const centerIdx = positions.length / 3;
      positions.push(0, y0, 0);
      normals.push(0, -1, 0);
      uvs.push(0.5, v0);
      const ringBase = positions.length / 3;
      for (let i = 0; i <= segments; i++) {
        const a = (i / segments) * Math.PI * 2;
        positions.push(Math.cos(a) * r0, y0, Math.sin(a) * r0);
        normals.push(0, -1, 0);
        uvs.push(i / segments, v0);
      }
      for (let i = 0; i < segments; i++) {
        indices.push(centerIdx, ringBase + i, ringBase + i + 1);
      }
    }
  };

  // Trunk (UV v in [0.05, 0.22] -> warm bark brown)
  pushFrustum(0.0, 2.5, 0.34, 0.22, 0.05, 0.22, false);
  // 3 conical pine needle tiers (UV v in [0.35, 0.95] -> rich pine green)
  pushFrustum(1.7, 4.4, 2.3, 0.35, 0.35, 0.72, true);
  pushFrustum(3.5, 6.2, 1.75, 0.25, 0.42, 0.85, true);
  pushFrustum(5.2, 8.0, 1.15, 0.04, 0.55, 0.96, true);

  const builder = new GeometryBuilder();
  builder.name = "StylizedPineTree";
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvs), 2, GeometryAttribute.Uv0));
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `m2-stylized-pine:${segments}` }));
}

function createPineAlbedoTexture() {
  // 16x32 procedural texture: v < 0.25 warm brown bark, v >= 0.25 lush pine needle green
  const w = 16;
  const h = 32;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) / h;
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const stripe = ((x + y) & 1) === 0 ? 1.0 : 0.92;
      if (v < 0.26) {
        data[i] = Math.round(115 * stripe);
        data[i + 1] = Math.round(76 * stripe);
        data[i + 2] = Math.round(48 * stripe);
        data[i + 3] = 255;
      } else {
        const tip = Math.min(1, (v - 0.26) / 0.74);
        data[i] = Math.round((42 + tip * 32) * stripe);
        data[i + 1] = Math.round((118 + tip * 56) * stripe);
        data[i + 2] = Math.round((44 + tip * 18) * stripe);
        data[i + 3] = 255;
      }
    }
  }
  const img = TextureImage.fromArrayBuffer(data, 4, DataType.Uint8, w, h, 1);
  img.color_space = 1; // sRGB (matches GPUTextureUpload / WebCookSceneSource)
  const tex = Texture.from(img);
  tex.label = "m2-pine-albedo";
  return tex;
}

function createPineMaterial() {
  const mat = new StandardMaterial();
  mat.diffuse_color.set(0.14, 0.44, 0.13, 1);
  mat.roughness_factor = 0.78;
  mat.metallic_factor = 0.0;
  mat.draw_side = DrawSide.Double;
  mat.translucency_color.set(0.32, 0.72, 0.14, 1);
  mat.translucency_weight = 0.45;
  mat.subsurface_power = 10.0;
  mat.subsurface_thickness = 0.35;
  return mat;
}

async function readTextureRgba8(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
  const staging = device.createBuffer({
    label: "M2 oracle rgba8 readback",
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder({ label: "M2 oracle rgba8 copy" });
    encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(staging.getMappedRange());
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      out.set(raw.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
    }
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

async function readTextureRg32Uint(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 8) / 256) * 256;
  const staging = device.createBuffer({
    label: "M2 oracle rg32uint readback",
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder({ label: "M2 oracle rg32uint copy" });
    encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(staging.getMappedRange());
    const out = new Uint32Array(width * height * 2);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let y = 0; y < height; y++) {
      const rowOff = y * bytesPerRow;
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 2;
        out[idx] = view.getUint32(rowOff + x * 8, true);
        out[idx + 1] = view.getUint32(rowOff + x * 8 + 4, true);
      }
    }
    staging.unmap();
    return out;
  } finally {
    staging.destroy();
  }
}

async function readTextureRgba32Uint(device, texture, width, height) {
  const bytesPerRow = Math.ceil((width * 16) / 256) * 256;
  const staging = device.createBuffer({
    label: "M2 oracle rgba32uint readback",
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const encoder = device.createCommandEncoder({ label: "M2 oracle rgba32uint copy" });
    encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, [width, height, 1]);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const raw = new Uint8Array(staging.getMappedRange());
    const out = new Uint32Array(width * height * 4);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    for (let y = 0; y < height; y++) {
      const rowOff = y * bytesPerRow;
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        out[idx] = view.getUint32(rowOff + x * 16, true);
        out[idx + 1] = view.getUint32(rowOff + x * 16 + 4, true);
        out[idx + 2] = view.getUint32(rowOff + x * 16 + 8, true);
        out[idx + 3] = view.getUint32(rowOff + x * 16 + 12, true);
      }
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
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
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

function stitchGrid(tiles, cols, rows, w, h) {
  const W = cols * w;
  const H = rows * h;
  const out = new Uint8Array(W * H * 4);
  for (let i = 0; i < tiles.length; i++) {
    const gx = i % cols;
    const gy = Math.floor(i / cols);
    const tile = tiles[i];
    for (let y = 0; y < h; y++) {
      const dst = ((gy * h + y) * W + gx * w) * 4;
      out.set(tile.subarray(y * w * 4, (y + 1) * w * 4), dst);
    }
  }
  return out;
}

function countIdentityStats(idData, width, height, x0 = 0, y0 = 0, x1 = width, y1 = height) {
  let impostor = 0;
  let vg = 0;
  let sky = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const id0 = idData[(y * width + x) * 4];
      if (id0 === 0xffffffff) sky++;
      else if (id0 === IMPOSTOR_IDENTITY_SENTINEL) impostor++;
      else if (id0 > 0) vg++;
    }
  }
  return { impostor, vg, sky };
}

function measureLumaOnImpostorHalf(pixels, idData, width, height, side) {
  let sum = 0;
  let count = 0;
  const mid = width >> 1;
  const xStart = side === "left" ? 0 : mid;
  const xEnd = side === "left" ? mid : width;
  for (let y = 0; y < height; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const idx = y * width + x;
      if (idData[idx * 4] === IMPOSTOR_IDENTITY_SENTINEL) {
        const r = pixels[idx * 4] / 255;
        const g = pixels[idx * 4 + 1] / 255;
        const b = pixels[idx * 4 + 2] / 255;
        sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        count++;
      }
    }
  }
  return { count, meanLuma: count > 0 ? sum / count : 0 };
}

function measureRgbOnImpostor(pixels, idData, width, height) {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let i = 0; i < width * height; i++) {
    if (idData[i * 4] === IMPOSTOR_IDENTITY_SENTINEL) {
      r += pixels[i * 4] / 255;
      g += pixels[i * 4 + 1] / 255;
      b += pixels[i * 4 + 2] / 255;
      count++;
    }
  }
  return {
    count,
    r: count > 0 ? r / count : 0,
    g: count > 0 ? g / count : 0,
    b: count > 0 ? b / count : 0
  };
}

function transformVec4(m, x, y, z, w) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    m[3] * x + m[7] * y + m[11] * z + m[15] * w
  ];
}

export async function runFoliageImpostorGpu() {
  const W = 256;
  const H = 256;
  const errors = [];
  const images = [];

  const createSceneRenderer = async (width, height, opts = {}) => {
    const renderer = new Renderer({
      autoExposure: false,
      fixedExposure: opts.fixedExposure ?? 1.8,
      enableVsm: opts.enableVsm ?? true,
      enablePhysicalEnvironment: true,
      ambientOcclusion: { enabled: false },
      screenSpaceReflections: { enabled: false },
      globalIllumination: { enabled: false }
    });
    const context = new OffscreenCanvas(width, height).getContext("webgpu");
    await renderer.initialize({ context });
    renderer.device.addEventListener("uncapturederror", (e) => errors.push(`M2: ${e.error.message}`));
    renderer.resize(width, height);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    renderer.temporal_jitter_enabled = false;
    const target = renderer.device.createTexture({
      label: "M2 oracle target",
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    return { renderer, target };
  };

  // =========================================================================
  // PART 1 (M2-G3): 360-deg + 45-deg + 80-deg Continuity, Sun Lighting, & Depth Occlusion
  // =========================================================================
  let g3Evidence;
  {
    const scene = new Scene();
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    const setSunDir = (dir) => {
      const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
      scene.physical_environment.setSun([dir[0] / len, dir[1] / len, dir[2] / len], [4.5, 4.3, 4.0]);
    };
    setSunDir([0.75, 0.52, 0.4]);

    const pineGeo = createPineTreeGeometry(18);
    const pineMat = createPineMaterial();
    const tree = new Mesh(pineGeo, pineMat);
    tree.position.set(0, 0, 0);
    scene.add(tree);

    const { renderer, target } = await createSceneRenderer(W, H);
    const camera = new PerspectiveCamera({ fovDegrees: 42, near: 0.2, far: 500, aspect: 1 });
    const view = renderer.createView({ scene, camera, target, fixedExposure: 1.8, temporal: false });

    const renderFrames = async (frames = 3) => {
      await renderer.prepare(scene);
      const goal = renderer.frame_count + frames;
      while (renderer.frame_count < goal) {
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 8));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
      const pixels = await readTextureRgba8(renderer.device, target, W, H);
      const viewState = renderer.viewStates.get(view);
      const idTex = viewState?.seed?.oracleIdentityTexture();
      assert.ok(idTex, "Identity texture must exist");
      const idData = await readTextureRgba32Uint(renderer.device, idTex, W, H);
      return { pixels, idData };
    };

    try {
      // Bake the pine tree into OctahedralImpostorAtlas (8x8 x 128 = 1024x1024)
      const handle = renderer.bakeOctahedralImpostor(tree, { gridSize: 8, cellSize: 128 });
      assert.equal(handle.layerIndex, 0);
      assert.equal(handle.gridSize, 8);
      assert.equal(handle.cellSize, 128);
      assert.ok(handle.mipCount >= 5, `expected >= 5 mips, got ${handle.mipCount}`);

      // First render pure VG reference (impostorSwitchPixels = 0)
      tree.impostor = handle;
      scene.impostorSwitchPixels = 0;
      camera.position.set(0, 6.2, 20.0);
      camera.lookAt({ x: 0, y: 4.0, z: 0 });
      camera.update();
      const vgRef = await renderFrames(4);
      const vgStats = countIdentityStats(vgRef.idData, W, H);
      assert.ok(vgStats.vg > 2000, `VG reference must draw > 2000 px, got ${vgStats.vg}`);
      assert.equal(vgStats.impostor, 0, "VG reference must draw 0 impostor px");

      // Now force Impostor track (impostorSwitchPixels = 2000) from exact same camera
      scene.impostorSwitchPixels = 2000;
      const impRef = await renderFrames(4);
      const impStats = countIdentityStats(impRef.idData, W, H);
      assert.equal(impStats.vg, 0, "Impostor track must exclude VG (0 double-draw)");
      assert.ok(impStats.impostor > 1500, `Impostor must draw > 1500 px, got ${impStats.impostor}`);
      const areaRatio = impStats.impostor / vgStats.vg;
      assert.ok(
        areaRatio >= 0.65 && areaRatio <= 1.35,
        `Impostor silhouette area ratio vs VG must be in [0.65, 1.35], got ${areaRatio.toFixed(3)}`
      );
      images.push({
        name: "m2-vg-vs-impostor",
        pngBase64: await encodePngBase64(stitchSideBySide(vgRef.pixels, impRef.pixels, W, H), W * 2, H)
      });

      // 360-deg 8 azimuth angles at 15 deg elev + 45 deg elev + 80 deg near top-down
      const angleSpecs = [];
      for (let i = 0; i < 8; i++) angleSpecs.push({ azDeg: i * 45, elDeg: 15 });
      angleSpecs.push({ azDeg: 30, elDeg: 45 });
      angleSpecs.push({ azDeg: 0, elDeg: 80 });

      const angleTiles = [];
      const angleCoverage = [];
      const dist = 20.0;
      for (const spec of angleSpecs) {
        const az = (spec.azDeg * Math.PI) / 180;
        const el = (spec.elDeg * Math.PI) / 180;
        camera.position.set(
          Math.sin(az) * Math.cos(el) * dist,
          4.0 + Math.sin(el) * dist,
          Math.cos(az) * Math.cos(el) * dist
        );
        camera.lookAt({ x: 0, y: 4.0, z: 0 });
        camera.update();
        const r = await renderFrames(2);
        const st = countIdentityStats(r.idData, W, H);
        assert.equal(st.vg, 0);
        assert.ok(
          st.impostor >= 800,
          `Angle az=${spec.azDeg} el=${spec.elDeg} had too few impostor pixels (${st.impostor})`
        );
        angleCoverage.push({ ...spec, pixels: st.impostor });
        if (angleTiles.length < 8) angleTiles.push(r.pixels);
      }
      images.push({
        name: "m2-angles-8way",
        pngBase64: await encodePngBase64(stitchGrid(angleTiles, 4, 2, W, H), W * 4, H * 2)
      });

      // Dynamic sun lighting response (+X sun vs -X sun)
      camera.position.set(0, 5.5, 20.0);
      camera.lookAt({ x: 0, y: 4.0, z: 0 });
      camera.update();
      scene.physical_environment.setLightingDiagnostic("direct-only", false);

      setSunDir([0.92, 0.35, 0.17]);
      const sunRight = await renderFrames(3);
      const srL = measureLumaOnImpostorHalf(sunRight.pixels, sunRight.idData, W, H, "left");
      const srR = measureLumaOnImpostorHalf(sunRight.pixels, sunRight.idData, W, H, "right");
      const rightGain = srR.meanLuma / Math.max(srL.meanLuma, 1e-4);

      setSunDir([-0.92, 0.35, 0.17]);
      const sunLeft = await renderFrames(3);
      const slL = measureLumaOnImpostorHalf(sunLeft.pixels, sunLeft.idData, W, H, "left");
      const slR = measureLumaOnImpostorHalf(sunLeft.pixels, sunLeft.idData, W, H, "right");
      const leftGain = slL.meanLuma / Math.max(slR.meanLuma, 1e-4);

      assert.ok(rightGain >= 1.35, `+X sun should light right side brighter (>=1.35x), got ${rightGain.toFixed(3)}`);
      assert.ok(leftGain >= 1.35, `-X sun should light left side brighter (>=1.35x), got ${leftGain.toFixed(3)}`);

      // Reverse-Z parallax frag_depth occlusion:
      // Front red VG box (z=+3.5) occludes tree impostor; tree impostor occludes rear blue VG box (z=-3.5);
      // plus a second overlapping impostor tree behind (z=-4.5, x=+1.4).
      scene.physical_environment.setLightingDiagnostic("all", true);
      setSunDir([0.6, 0.6, 0.5]);

      const redMat = new StandardMaterial();
      redMat.diffuse_color.set(0.95, 0.08, 0.08, 1);
      redMat.roughness_factor = 0.6;
      const frontBox = new Mesh(new BoxGeometry(1.4, 2.2, 0.8), redMat);
      frontBox.position.set(-0.6, 3.6, 3.5);
      scene.add(frontBox);

      const blueMat = new StandardMaterial();
      blueMat.diffuse_color.set(0.08, 0.15, 0.95, 1);
      blueMat.roughness_factor = 0.6;
      const rearBox = new Mesh(new BoxGeometry(3.8, 3.6, 0.8), blueMat);
      rearBox.position.set(0.0, 3.8, -3.5);
      scene.add(rearBox);

      const tree2 = new Mesh(pineGeo, pineMat);
      tree2.impostor = handle;
      tree2.position.set(1.8, 0, -4.5);
      scene.add(tree2);

      const occ = await renderFrames(4);
      // Sample pixels strictly inside frontBox center (left of center, around y~H/2)
      let frontBoxVgCount = 0;
      let frontBoxImpLeak = 0;
      for (let y = 122; y < 144; y++) {
        for (let x = 110; x < 122; x++) {
          const idx = y * W + x;
          const id0 = occ.idData[idx * 4];
          if (id0 === IMPOSTOR_IDENTITY_SENTINEL) frontBoxImpLeak++;
          else if (id0 !== 0xffffffff && id0 > 0) frontBoxVgCount++;
        }
      }
      // Sample pixels on right side of tree trunk/canopy (where rearBox sits behind tree!)
      let impOccludesRear = 0;
      let rearBoxVisibleOutside = 0;
      for (let y = 110; y < 145; y++) {
        for (let x = 128; x < 142; x++) {
          const idx = y * W + x;
          if (occ.idData[idx * 4] === IMPOSTOR_IDENTITY_SENTINEL) impOccludesRear++;
        }
        // Outside canopy edge where blue rearBox pokes out
        for (let x = 152; x < 164; x++) {
          const idx = y * W + x;
          const id0 = occ.idData[idx * 4];
          if (id0 !== 0xffffffff && id0 !== IMPOSTOR_IDENTITY_SENTINEL && id0 > 0) {
            rearBoxVisibleOutside++;
          }
        }
      }
      assert.ok(frontBoxVgCount > 150, `front red VG box must cover center (${frontBoxVgCount})`);
      assert.equal(frontBoxImpLeak, 0, `impostor must NOT leak over front VG box (${frontBoxImpLeak})`);
      assert.ok(impOccludesRear > 150, `impostor frag_depth must occlude rear VG box (${impOccludesRear})`);
      assert.ok(rearBoxVisibleOutside > 40, `rear VG box must remain visible outside impostor silhouette (${rearBoxVisibleOutside})`);

      images.push({
        name: "m2-occlusion",
        pngBase64: await encodePngBase64(occ.pixels, W, H)
      });

      g3Evidence = {
        vgPixels: vgStats.vg,
        impostorPixels: impStats.impostor,
        areaRatio: Number(areaRatio.toFixed(3)),
        angleMinPixels: Math.min(...angleCoverage.map((a) => a.pixels)),
        angleMaxPixels: Math.max(...angleCoverage.map((a) => a.pixels)),
        topDown80Pixels: angleCoverage[angleCoverage.length - 1].pixels,
        sunRightGain: Number(rightGain.toFixed(3)),
        sunLeftGain: Number(leftGain.toFixed(3)),
        frontBoxVgCount,
        frontBoxImpLeak,
        impOccludesRear,
        rearBoxVisibleOutside
      };
    } finally {
      target.destroy();
      renderer.destroy();
    }
  }

  // =========================================================================
  // PART 2 (M2-G4 & M2-G5): Dual-Track Split, 0-Oscillation Hysteresis,
  // TemporalSeed Motion Precision <= 0.25 px, & Aerial Perspective Fog
  // =========================================================================
  let g4Evidence;
  let g5Evidence;
  {
    const scene = new Scene();
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    const setSunDir2 = (dir) => {
      const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
      scene.physical_environment.setSun([dir[0] / len, dir[1] / len, dir[2] / len], [4.5, 4.3, 4.0]);
    };
    setSunDir2([0.55, 0.65, 0.52]);

    const pineGeo = createPineTreeGeometry(18);
    const pineMat = createPineMaterial();
    const nearTree = new Mesh(pineGeo, pineMat);
    nearTree.position.set(-4.5, 0, -18.0);
    scene.add(nearTree);

    const farTree = new Mesh(pineGeo, pineMat);
    farTree.position.set(16.0, 0, -90.0);
    scene.add(farTree);

    const { renderer, target } = await createSceneRenderer(W, H);
    const camera = new PerspectiveCamera({ fovDegrees: 45, near: 0.2, far: 2500, aspect: 1 });
    camera.position.set(0, 5.0, 0);
    camera.lookAt({ x: 0, y: 4.0, z: -50 });
    camera.update();
    const view = renderer.createView({ scene, camera, target, fixedExposure: 1.8, temporal: false });

    const renderAndRead = async (frames = 2) => {
      await renderer.prepare(scene);
      const goal = renderer.frame_count + frames;
      while (renderer.frame_count < goal) {
        renderer.render(view);
        await new Promise((r) => setTimeout(r, 8));
      }
      await renderer.device.queue.onSubmittedWorkDone();
      assert.deepEqual(errors, []);
      const pixels = await readTextureRgba8(renderer.device, target, W, H);
      const viewState = renderer.viewStates.get(view);
      const idTex = viewState?.seed?.oracleIdentityTexture();
      const seedTex = viewState?.seed?.oracleSeedTexture();
      const idData = await readTextureRgba32Uint(renderer.device, idTex, W, H);
      const seedData = await readTextureRg32Uint(renderer.device, seedTex, W, H);
      return { pixels, idData, seedData };
    };

    try {
      const handle = renderer.bakeOctahedralImpostor(nearTree, { gridSize: 8, cellSize: 128 });
      nearTree.impostor = handle;
      farTree.impostor = handle;

      // Threshold = 64 px, hysteresis = 0.15 -> low = 54.4 px, high = 73.6 px
      // At fov=45, H=256, r~4.4m -> projScale = 256 * 2.414 * 0.5 = 309 px:
      //   nearTree at dist=18.5m -> proj ~ 147 px >> 73.6 -> 100% VG!
      //   farTree  at dist=91.4m -> proj ~ 29.7 px << 54.4 -> 100% Impostor!
      scene.impostorSwitchPixels = 64;
      scene.impostorHysteresis = 0.15;

      const split = await renderAndRead(4);
      const leftHalf = countIdentityStats(split.idData, W, H, 0, 0, W >> 1, H);
      const rightHalf = countIdentityStats(split.idData, W, H, W >> 1, 0, W, H);
      assert.ok(leftHalf.vg > 500, `Near tree on left must render via VG (${leftHalf.vg})`);
      assert.equal(leftHalf.impostor, 0, `Near tree must have 0 impostor pixels (${leftHalf.impostor})`);
      assert.ok(rightHalf.impostor > 100, `Far tree on right must render via Impostor (${rightHalf.impostor})`);
      assert.equal(rightHalf.vg, 0, `Far tree must have 0 VG pixels (${rightHalf.vg})`);

      // Hysteresis oscillation test on a single tree placed at origin:
      scene.remove(nearTree);
      scene.remove(farTree);
      const hystTree = new Mesh(pineGeo, pineMat);
      hystTree.impostor = handle;
      hystTree.position.set(0, 0, 0);
      scene.add(hystTree);

      // Compute exact distance where proj_px == 64 px: dist64 = (2 * radius * projScale) / 64
      const projScale = H * Math.abs(camera.projectionMatrix[5]) * 0.5;
      const dist64 = (2 * handle.radius * projScale) / 64;
      // 1) Push well past low threshold (1.45 * dist64 -> ~44 px < 54.4) -> enters Impostor track
      camera.position.set(0, 4.0, dist64 * 1.45);
      camera.lookAt({ x: 0, y: 4.0, z: 0 });
      camera.update();
      const enterImp = await renderAndRead(3);
      const enterStats = countIdentityStats(enterImp.idData, W, H);
      assert.ok(enterStats.impostor > 80 && enterStats.vg === 0, `Expected pure Impostor entry: ${JSON.stringify(enterStats)}`);

      // 2) Jitter +/-5% around dist64 (proj_px in [60.9, 67.4] — strictly inside [54.4, 73.6]!) for 20 frames -> 0 flips!
      let impTrackFlips = 0;
      for (let f = 0; f < 20; f++) {
        const d = dist64 * (1.0 + Math.sin(f * 1.1) * 0.05);
        camera.position.set(0, 4.0, d);
        camera.lookAt({ x: 0, y: 4.0, z: 0 });
        camera.update();
        const r = await renderAndRead(1);
        const st = countIdentityStats(r.idData, W, H);
        if (st.vg > 0 || st.impostor === 0) impTrackFlips++;
      }
      assert.equal(impTrackFlips, 0, `Hysteresis must prevent oscillation on Impostor track (${impTrackFlips} flips)`);

      // 3) Move closer than high threshold (0.72 * dist64 -> ~89 px > 73.6) -> switches cleanly back to VG
      camera.position.set(0, 4.0, dist64 * 0.72);
      camera.lookAt({ x: 0, y: 4.0, z: 0 });
      camera.update();
      const enterVg = await renderAndRead(3);
      const enterVgStats = countIdentityStats(enterVg.idData, W, H);
      assert.ok(enterVgStats.vg > 300 && enterVgStats.impostor === 0, `Expected pure VG re-entry: ${JSON.stringify(enterVgStats)}`);

      // 4) Jitter +/-5% around dist64 on VG track for 20 frames -> 0 flips!
      let vgTrackFlips = 0;
      for (let f = 0; f < 20; f++) {
        const d = dist64 * (1.0 + Math.cos(f * 1.1) * 0.05);
        camera.position.set(0, 4.0, d);
        camera.lookAt({ x: 0, y: 4.0, z: 0 });
        camera.update();
        const r = await renderAndRead(1);
        const st = countIdentityStats(r.idData, W, H);
        if (st.impostor > 0 || st.vg === 0) vgTrackFlips++;
      }
      assert.equal(vgTrackFlips, 0, `Hysteresis must prevent oscillation on VG track (${vgTrackFlips} flips)`);

      g4Evidence = {
        nearVgPixels: leftHalf.vg,
        nearImpostorPixels: leftHalf.impostor,
        farVgPixels: rightHalf.vg,
        farImpostorPixels: rightHalf.impostor,
        impTrackFlipsOver20: impTrackFlips,
        vgTrackFlipsOver20: vgTrackFlips
      };

      // M2-G5a: TemporalSeed motion vector precision under lateral camera motion
      scene.impostorSwitchPixels = 2000; // keep on Impostor track
      camera.position.set(0.0, 5.0, 32.0);
      camera.lookAt({ x: 0.0, y: 4.0, z: 0.0 });
      camera.update();
      await renderAndRead(3);
      const prevVp = Float32Array.from(camera.viewProjectionMatrix);

      // Pure lateral camera translation by +0.8m (same forward direction -> uniform known camera motion)
      camera.position.set(0.8, 5.0, 32.0);
      camera.lookAt({ x: 0.8, y: 4.0, z: 0.0 });
      camera.update();
      const currVp = Float32Array.from(camera.viewProjectionMatrix);
      const moved = await renderAndRead(1);

      // Check every impostor pixel's TemporalSeed motion against exact analytic projection
      // Using expectedDepth from TemporalSeed (the exact eye-space depth of the parallax surface point p_world!)
      const invProj = camera.projectionMatrix; // PerspectiveCamera: x_ndc = p[0] * x_eye / (-z_eye)
      const invFx = 1 / invProj[0];
      const invFy = 1 / invProj[5];
      const invView = new Float32Array(16);
      mat4Invert(invView, camera.viewMatrix);
      const motionErrs = [];
      let skyLeakCount = 0;
      let impMotionPixels = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const idx = y * W + x;
          const id0 = moved.idData[idx * 4];
          if (id0 === IMPOSTOR_IDENTITY_SENTINEL) {
            impMotionPixels++;
            const unpacked = unpackTemporalSeedCpu(moved.seedData[idx * 2], moved.seedData[idx * 2 + 1]);
            const dEye = unpacked.expectedDepth;
            if (!(dEye > 0.1)) continue;
            // Reconstruct exact eye-space & world-space position from pixel UV + dEye
            const u = (x + 0.5) / W;
            const v = (y + 0.5) / H;
            const ndcX = u * 2 - 1;
            const ndcY = 1 - v * 2;
            const ex = ndcX * dEye * invFx;
            const ey = ndcY * dEye * invFy;
            const ez = -dEye;
            const [wx, wy, wz] = transformVec4(invView, ex, ey, ez, 1);
            const [pcx, pcy, , pcw] = transformVec4(prevVp, wx, wy, wz, 1);
            const prevU = (pcx / pcw) * 0.5 + 0.5;
            const prevV = 0.5 - (pcy / pcw) * 0.5;
            const expectedMxPx = (u - prevU) * W;
            const expectedMyPx = (v - prevV) * H;
            const actualMxPx = unpacked.motion[0] * W;
            const actualMyPx = unpacked.motion[1] * H;
            motionErrs.push(Math.hypot(actualMxPx - expectedMxPx, actualMyPx - expectedMyPx));
          } else if (id0 === 0xffffffff) {
            // Confirm no green tree pixel was left stamped as sky
            const r = moved.pixels[idx * 4] / 255;
            const g = moved.pixels[idx * 4 + 1] / 255;
            const b = moved.pixels[idx * 4 + 2] / 255;
            if (g > 0.15 && g > r + 0.08 && g > b + 0.08) skyLeakCount++;
          }
        }
      }
      motionErrs.sort((a, b) => a - b);
      const motionP95 =
        motionErrs.length > 0 ? motionErrs[Math.min(motionErrs.length - 1, Math.floor(motionErrs.length * 0.95))] : Infinity;
      assert.ok(impMotionPixels > 500, `Expected >500 impostor pixels for motion check, got ${impMotionPixels}`);
      assert.ok(motionP95 <= 0.25, `Impostor TemporalSeed motion P95 ${motionP95.toFixed(4)} px exceeded 0.25 px`);
      assert.equal(skyLeakCount, 0, `0 impostor pixels may remain stamped as sky (${skyLeakCount})`);

      // M2-G5b: Takram Aerial Perspective atmospheric fog attenuation (near 50m vs far 1,200m)
      scene.physical_environment.setLightingDiagnostic("all", true);
      setSunDir2([0.4, 0.35, -0.84]);
      hystTree.scale.set(1, 1, 1);
      hystTree.position.set(0, 0, 0);
      camera.position.set(0, 6.0, 50.0);
      camera.lookAt({ x: 0, y: 4.0, z: 0 });
      camera.update();
      const nearFog = await renderAndRead(3);
      const nearRgb = measureRgbOnImpostor(nearFog.pixels, nearFog.idData, W, H);

      // Scale tree up 24x at 1,200m (exact same projected size, 24x atmospheric optical path!)
      hystTree.scale.set(24, 24, 24);
      hystTree.position.set(0, 0, 0);
      camera.position.set(0, 144.0, 1200.0);
      camera.lookAt({ x: 0, y: 96.0, z: 0 });
      camera.update();
      const farFog = await renderAndRead(3);
      const farRgb = measureRgbOnImpostor(farFog.pixels, farFog.idData, W, H);
      assert.ok(nearRgb.count > 100 && farRgb.count > 100, "Both near and far aerial-perspective trees must render");
      // Atmospheric in-scattering raises blue channel relative to green foliage at 1.2 km!
      const nearBlueRatio = nearRgb.b / Math.max(nearRgb.g, 1e-4);
      const farBlueRatio = farRgb.b / Math.max(farRgb.g, 1e-4);
      assert.ok(
        farBlueRatio > nearBlueRatio + 0.04,
        `Aerial perspective at 1.2km must shift B/G ratio toward sky (${nearBlueRatio.toFixed(3)} -> ${farBlueRatio.toFixed(3)})`
      );
      // Causal check: disabling aerial perspective at 1.2km removes the blue haze shift.
      scene.physical_environment.setLightingDiagnostic("all", false);
      const farNoFog = await renderAndRead(2);
      const farNoFogRgb = measureRgbOnImpostor(farNoFog.pixels, farNoFog.idData, W, H);
      const farNoFogBlueRatio = farNoFogRgb.b / Math.max(farNoFogRgb.g, 1e-4);
      assert.ok(
        farBlueRatio > farNoFogBlueRatio + 0.04,
        `Aerial perspective on vs off at 1.2km must shift B/G (${farNoFogBlueRatio.toFixed(3)} -> ${farBlueRatio.toFixed(3)})`
      );
      images.push({
        name: "m2-aerial-perspective",
        pngBase64: await encodePngBase64(stitchSideBySide(nearFog.pixels, farFog.pixels, W, H), W * 2, H)
      });

      g5Evidence = {
        impMotionPixels,
        motionP95Px: Number(motionP95.toFixed(4)),
        skyLeakCount,
        nearBlueToGreen: Number(nearBlueRatio.toFixed(3)),
        farNoFogBlueToGreen: Number(farNoFogBlueRatio.toFixed(3)),
        farBlueToGreen: Number(farBlueRatio.toFixed(3)),
        farImpostorRgb: [Number(farRgb.r.toFixed(3)), Number(farRgb.g.toFixed(3)), Number(farRgb.b.toFixed(3))]
      };
    } finally {
      target.destroy();
      renderer.destroy();
    }
  }

  return {
    passed: true,
    g3: g3Evidence,
    g4: g4Evidence,
    g5: g5Evidence,
    images
  };
}
